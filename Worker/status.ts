import {
  CompactionEntry,
  type ContextView,
  type Message,
} from "@earendil-works/pi-roam/v1/worker";

export type ContextSummary = {
  userMessages: number;
  inputTokens: number;
  outputTokens: number;
  contextTokens: number | null;
};

export type StatusStats = ContextSummary & {
  contextWindow?: number;
  modelLabel?: string;
  thinkingLevel?: string;
  running?: boolean;
  queued?: number;
};

export function formatTokenCount(tokens: number): string {
  if (tokens === 0) return "0";
  if (tokens < 1_000) return String(tokens);
  if (tokens < 10_000) return `${(tokens / 1_000).toFixed(1)}k`;
  if (tokens < 1_000_000) return `${Math.round(tokens / 1_000)}k`;
  return `${(tokens / 1_000_000).toFixed(1)}M`;
}

function promptTokens(usage: {
  input: number;
  cacheRead: number;
  cacheWrite: number;
}): number {
  return usage.input + usage.cacheRead + usage.cacheWrite;
}

function estimateMessages(messages: readonly Message[]): number {
  let chars = 0;
  let images = 0;
  for (const message of messages) {
    if (message.role === "system") {
      if (typeof message.content === "string") {
        chars += message.content.length;
      } else {
        for (const part of message.content) chars += part.text.length;
      }
      for (const text of Object.values(message.sections ?? {})) {
        if (text) chars += text.length;
      }
    } else if (message.role === "user") {
      if (typeof message.content === "string") {
        chars += message.content.length;
      } else {
        for (const part of message.content) {
          if (part.type === "text") chars += part.text.length;
          else images++;
        }
      }
    } else if (message.role === "assistant") {
      for (const part of message.content) {
        if (part.type === "text") chars += part.text.length;
        else if (part.type === "thinking") chars += part.thinking.length;
        else chars += JSON.stringify(part.arguments).length;
      }
    } else if (message.role === "toolResult") {
      for (const part of message.content) {
        if (part.type === "text") chars += part.text.length;
        else images++;
      }
    }
  }
  return Math.ceil(chars / 4) + images * 1200;
}

export function summarizeContext(
  view:
    | Pick<ContextView, "head" | "entries" | "contributions" | "messages">
    | undefined,
): ContextSummary {
  if (!view) {
    return {
      userMessages: 0,
      inputTokens: 0,
      outputTokens: 0,
      contextTokens: 0,
    };
  }
  let userMessages = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  for (let i = 0; i < view.entries.length; i++) {
    const entry = view.entries[i]!;
    const messages = view.contributions[i] ?? [];
    for (const message of messages) {
      if (message.role === "user" && entry.kind !== CompactionEntry.kind) {
        userMessages++;
      } else if (message.role === "assistant") {
        inputTokens += message.usage.input;
        outputTokens += message.usage.output;
      } else if (message.role === "toolResult" && message.usage) {
        inputTokens += message.usage.input;
        outputTokens += message.usage.output;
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
      if (message.role === "assistant" && promptTokens(message.usage) > 0) {
        measured = message;
        break;
      }
    }
  }
  let contextTokens: number | null;
  if (measured) {
    const idx = view.messages.lastIndexOf(measured);
    const trailing = idx >= 0 ? view.messages.slice(idx + 1) : [];
    contextTokens =
      promptTokens(measured.usage) + estimateMessages(trailing);
  } else if (view.head?.kind === CompactionEntry.kind) {
    contextTokens = null;
  } else if (userMessages === 0 && inputTokens === 0 && outputTokens === 0) {
    contextTokens = 0;
  } else {
    contextTokens = estimateMessages(view.messages);
  }
  return { userMessages, inputTokens, outputTokens, contextTokens };
}

export function formatStatus(stats: StatusStats): string {
  const line1Parts = [
    `💬 ${stats.userMessages} msgs`,
    `↑${formatTokenCount(stats.inputTokens)}`,
    `↓${formatTokenCount(stats.outputTokens)}`,
  ];
  if (stats.contextWindow && stats.contextWindow > 0) {
    const percent =
      stats.contextTokens !== null
        ? `${((stats.contextTokens / stats.contextWindow) * 100).toFixed(1)}%`
        : "?%";
    line1Parts.push(`${percent}/${formatTokenCount(stats.contextWindow)}`);
  }
  const line1 = `${line1Parts[0]} - ${line1Parts.slice(1).join(" ")}`;
  const stateParts: string[] = [];
  if (stats.running) stateParts.push("运行中");
  if (stats.queued && stats.queued > 0) stateParts.push(`排队 ${stats.queued}`);
  const line2 =
    `🤖 ${stats.modelLabel || "default"} • 💭 ${stats.thinkingLevel ?? "off"}` +
    (stateParts.length ? ` • ${stateParts.join(" · ")}` : "");
  return `${line1}\n${line2}`;
}
