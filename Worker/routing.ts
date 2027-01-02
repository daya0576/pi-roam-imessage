import { inputAuthor } from "@earendil-works/pi-roam/v1/harness";
import { CompactionEntry, type RunEnd, type RunEndApi } from "@earendil-works/pi-roam/v1/worker";
import type { Context } from "@earendil-works/pi-roam/v1";

export type Author = { kind: string; plugin?: string; name?: string };

function fromChat(author: Author, plugin: string) {
  return author.kind === "plugin" && author.plugin === plugin;
}
function audible(text: string) {
  return text.trim() !== "" && text.trim() !== "NO_REPLY";
}
export function eligible(authors: Author[], plugin: string, text?: string) {
  return (
    authors.length > 0 &&
    authors.every((a) => fromChat(a, plugin)) &&
    (text === undefined || audible(text))
  );
}

export async function onlyChat(
  read: (
    cursor: Parameters<RunEndApi["entries"]>[2],
  ) => ReturnType<RunEndApi["entries"]>,
  plugin: string,
) {
  const authors: Author[] = [];
  let cursor: Parameters<RunEndApi["entries"]>[2];
  for (let i = 0; i < 50; i++) {
    const page = await read(cursor);
    for (const entry of page.items) {
      const author = inputAuthor(entry);
      if (author) {
        authors.push(author);
      } else if (entry.kind === CompactionEntry.kind) {
        // A summary is rendered as a user message but introduces no sender.
        continue;
      } else if (
        entry.kind === "pi.user" ||
        entry.model?.some((m) => m.role === "user")
      )
        return false;
    }
    cursor = page.next;
    if (cursor === undefined) return eligible(authors, plugin);
  }
  return false;
}
export async function safetyNotice(
  failure: { reason: string; detail?: string } | undefined,
  read: Parameters<typeof onlyChat>[0],
  plugin: string,
) {
  if (
    failure?.reason !== "model_error" ||
    !failure.detail?.includes("This request was blocked by our safety systems") ||
    !(await onlyChat(read, plugin))
  )
    return "";
  // Never forward provider details or the failed input to the chat.
  return "\nThe previous request was blocked by the model’s safety checks. Use /new to start a fresh context without losing chat history.";
}

export async function finalReply(
  end: RunEnd,
  api: RunEndApi,
  context: Context,
  plugin: string,
) {
  if (end.kind !== "answered" || end.cut || end.reason !== "answer") return;
  const reply = (await api.entry(end.answer, context))?.model?.[0];
  if (reply?.role !== "assistant") return;
  const text = reply.content
    .map((p) => (p.type === "text" ? p.text : ""))
    .join("")
    .trim();
  if (!audible(text)) return;
  if (
    await onlyChat(
      (cursor) =>
        api.entries(
          { minEntryId: end.first, maxEntryId: end.last, order: "ascending" },
          100,
          cursor,
          context,
        ),
      plugin,
    )
  )
    return text;
}
