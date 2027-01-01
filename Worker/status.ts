import {
  CompactionEntry,
  getCurrentSystemMessage,
  type ContextView,
  type Message,
} from "@earendil-works/pi-roam/v1/worker";

const CHARS_PER_TOKEN = 3.5;
const ESTIMATED_IMAGE_CHARS = 4800;

export type ContextSummary = {
  userMessages: number;
  contextTokens: number;
  estimated: boolean;
};

export type StatusStats = ContextSummary & {
  contextWindow?: number;
  modelLabel?: string;
  thinkingLevel?: string;
};

export function formatWindow(tokens: number): string {
  return tokens >= 1_000 ? `${Math.round(tokens / 1_000)}k` : String(tokens);
}

function calculateContextTokens(usage: {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
}): number {
  return (
    usage.totalTokens ||
    usage.input + usage.output + usage.cacheRead + usage.cacheWrite
  );
}

function safeJsonLength(value: unknown): number {
  try {
    return (JSON.stringify(value) ?? "").length;
  } catch {
    return 0;
  }
}

function estimateContentChars(
  content:
    | string
    | readonly ({ type: "text"; text: string } | { type: string })[],
): number {
  if (typeof content === "string") return content.length;
  let chars = 0;
  for (const part of content) {
    chars +=
      part.type === "text" && "text" in part
        ? part.text.length
        : ESTIMATED_IMAGE_CHARS;
  }
  return chars;
}

function estimateMessages(messages: readonly Message[]): number {
  let chars = 0;
  for (const message of messages) {
    if (message.role === "system") {
      chars += estimateContentChars(message.content);
      for (const text of Object.values(message.sections ?? {})) {
        if (text) chars += text.length;
      }
      if (message.toolsAdded?.length)
        chars += safeJsonLength(message.toolsAdded);
      if (message.toolsRemoved?.length)
        chars += safeJsonLength(message.toolsRemoved);
    } else if (message.role === "user" || message.role === "toolResult") {
      chars += estimateContentChars(message.content);
    } else if (message.role === "assistant") {
      for (const part of message.content) {
        if (part.type === "text") chars += part.text.length;
        else if (part.type === "thinking") chars += part.thinking.length;
        else chars += part.name.length + safeJsonLength(part.arguments);
      }
    }
  }
  return Math.ceil(chars / CHARS_PER_TOKEN);
}

export function summarizeContext(
  view:
    | Pick<ContextView, "head" | "entries" | "contributions" | "messages">
    | undefined,
  fallbackSystem?: Message,
): ContextSummary {
  if (!view) {
    return {
      userMessages: 0,
      contextTokens: 0,
      estimated: true,
    };
  }
  let userMessages = 0;
  for (let i = 0; i < view.entries.length; i++) {
    const entry = view.entries[i]!;
    const messages = view.contributions[i] ?? [];
    for (const message of messages) {
      if (message.role === "user" && entry.kind !== CompactionEntry.kind) {
        userMessages++;
      }
    }
  }
  const after = view.head?.id ?? Number.NEGATIVE_INFINITY;
  let measured: Extract<Message, { role: "assistant" }> | undefined;
  for (let i = view.entries.length - 1; i >= 0 && !measured; i--) {
    if (view.entries[i]!.id <= after) continue;
    const messages = view.contributions[i] ?? [];
    for (let j = messages.length - 1; j >= 0; j--) {
      const message = messages[j]!;
      if (
        message.role === "assistant" &&
        message.stopReason !== "aborted" &&
        message.stopReason !== "error" &&
        calculateContextTokens(message.usage) > 0
      ) {
        measured = message;
        break;
      }
    }
  }
  if (measured) {
    const idx = view.messages.lastIndexOf(measured);
    const trailing = idx >= 0 ? view.messages.slice(idx + 1) : [];
    return {
      userMessages,
      contextTokens:
        calculateContextTokens(measured.usage) + estimateMessages(trailing),
      estimated: false,
    };
  }
  const system = getCurrentSystemMessage(view.messages) ?? fallbackSystem;
  const nonSystem = view.messages.filter((m) => m.role !== "system");
  const contextTokens =
    estimateMessages(nonSystem) + (system ? estimateMessages([system]) : 0);
  return {
    userMessages,
    contextTokens,
    estimated: true,
  };
}

export function formatStatus(stats: StatusStats): string {
  const line1Parts = [`${stats.userMessages} msgs`];
  if (stats.contextWindow && stats.contextWindow > 0) {
    const percent = ((stats.contextTokens / stats.contextWindow) * 100).toFixed(
      1,
    );
    line1Parts.push(
      `${stats.estimated ? "~" : ""}${percent}% / ${formatWindow(stats.contextWindow)}`,
    );
  }
  const line1 = line1Parts.join(" · ");
  const line2 = `${stats.modelLabel || "unset"} · ${stats.thinkingLevel ?? "off"}`;
  return `${line1}\n${line2}`;
}
