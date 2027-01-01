import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const home = join(homedir(), ".config", "pi-roam-imessage");

export type Policy = { whitelist: string[]; blacklist: string[] };
export type RichTextSettings = { enabled: boolean; markdown: boolean };

export type Binding = {
  mode: "fixture" | "live";
  chat: string;
  session: string;
  start: number;
  richText: RichTextSettings;
};

export type Network = {
  mode: Binding["mode"];
  project: string;
  chatAllowlist: Policy;
  richText: RichTextSettings;
};

export type Config = Network | Binding;

const DEFAULT_RICH_TEXT: RichTextSettings = { enabled: false, markdown: true };
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const chatPattern = /^(?:iMessage|SMS);[+-];[^;\s]+$/;

/**
 * Legacy pi-imessage reply allowlist evaluation:
 *   blacklist[chat] > whitelist[chat] > blacklist["*"] > whitelist["*"]
 */
export function enabled({ whitelist, blacklist }: Policy, chat: string) {
  if (blacklist.includes(chat)) return false;
  if (whitelist.includes(chat)) return true;
  return !blacklist.includes("*") && whitelist.includes("*");
}

export function allowed(config: Config, chat: string): boolean {
  if ("chat" in config) return chat === config.chat;
  return chatPattern.test(chat) && enabled(config.chatAllowlist, chat);
}

function list(value: unknown, fallback: string[]): string[] {
  if (value === undefined) return fallback;
  if (
    !Array.isArray(value) ||
    !value.every(
      (id) => typeof id === "string" && id.trim() === id && id.length,
    )
  )
    throw Error("Invalid chatAllowlist");
  return value;
}

function parseRichText(raw: unknown): RichTextSettings {
  if (raw === undefined) return { ...DEFAULT_RICH_TEXT };
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw Error("Invalid richText configuration");
  const r = raw as Record<string, unknown>;
  return {
    enabled:
      typeof r.enabled === "boolean" ? r.enabled : DEFAULT_RICH_TEXT.enabled,
    markdown:
      typeof r.markdown === "boolean" ? r.markdown : DEFAULT_RICH_TEXT.markdown,
  };
}

export function configuration(dir = home): Config | undefined {
  const path = join(dir, "config.json");
  if (!existsSync(path)) return;
  const c = JSON.parse(readFileSync(path, "utf8"));
  if (c.mode === "off") return;
  const richText = parseRichText(c.richText);
  if ("chatAllowlist" in c) {
    const policy = c.chatAllowlist;
    const mode = c.mode === undefined ? "live" : c.mode;
    if (
      !policy ||
      typeof policy !== "object" ||
      Array.isArray(policy) ||
      !["fixture", "live"].includes(mode) ||
      "chat" in c ||
      "session" in c ||
      "start" in c
    )
      throw Error("Invalid chatAllowlist configuration");
    const chatAllowlist = {
      whitelist: list(policy.whitelist, []),
      blacklist: list(policy.blacklist, ["*"]),
    };
    const project = readFileSync(join(dir, "project"), "utf8").trim();
    if (!uuid.test(project)) throw Error("Invalid iMessage project ID");
    return { mode, project, chatAllowlist, richText };
  }
  if (
    !["fixture", "live"].includes(c.mode) ||
    typeof c.chat !== "string" ||
    !/^(?:iMessage|SMS);-;[^;\s]+$/.test(c.chat) ||
    typeof c.session !== "string" ||
    !uuid.test(c.session) ||
    !Number.isSafeInteger(c.start) ||
    c.start < 0
  )
    throw Error("Invalid binding");
  return {
    mode: c.mode,
    chat: c.chat,
    session: c.session,
    start: c.start,
    richText,
  };
}

export function sameStorage(a: Config, b?: Config): boolean {
  if (!b || a.mode !== b.mode) return false;
  if ("project" in a) return "project" in b && a.project === b.project;
  return (
    "chat" in b &&
    a.chat === b.chat &&
    a.session === b.session &&
    a.start === b.start
  );
}
