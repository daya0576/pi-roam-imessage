/**
 * Send iMessage/SMS text and attachments via macOS Messages.app
 * (ported from legacy pi-imessage send.ts with argv-safe AppleScript).
 */

import { execFile } from "node:child_process";

import { constants } from "node:fs";
import { mkdir, unlink, copyFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { promisify } from "node:util";
import type { RichTextSettings } from "../config.ts";
import type { IncomingRow, Messages } from "./database.ts";
import { sendRichTextMessage } from "./rich-text.ts";

const run = promisify(execFile);
const SCRIPT_TIMEOUT_MS = 30_000;
const ATTACHMENT_VERIFY_TIMEOUT_MS = 30_000;
const ATTACHMENTS_ROOT = join(homedir(), "Library", "Messages", "Attachments");
const STAGING_DIR = join(ATTACHMENTS_ROOT, "pi-roam-imessage");

export async function checkAutomation() {
  const result = await run(
    "/usr/bin/osascript",
    [
      "-e",
      'tell application "Messages" to count (services whose service type = iMessage and enabled is true)',
    ],
    { timeout: 10_000 },
  );
  if (!(Number(result.stdout) > 0)) throw Error("No iMessage account");
}

// Arguments stay data, even when a reply contains AppleScript syntax.
const sendTextScript = `on run argv
 set recipientId to item 1 of argv
 set replyText to item 2 of argv
 set targetKind to item 3 of argv
 tell application "Messages"
  if targetKind is "group" then
   set targetChat to chat id recipientId
   send replyText to targetChat
  else if targetKind is "sms" then
   set targetService to first service whose service type = SMS
   send replyText to buddy recipientId of targetService
  else
   set targetService to first service whose service type = iMessage and enabled is true
   send replyText to buddy recipientId of targetService
  end if
 end tell
end run`;

const sendFileScript = `on run argv
 set recipientId to item 1 of argv
 set filePath to item 2 of argv
 set targetKind to item 3 of argv
 tell application "Messages"
  if targetKind is "group" then
   set targetChat to chat id recipientId
   send POSIX file filePath to targetChat
  else if targetKind is "sms" then
   set targetService to first service whose service type = SMS
   send POSIX file filePath to buddy recipientId of targetService
  else
   set targetService to first service whose service type = iMessage and enabled is true
   send POSIX file filePath to buddy recipientId of targetService
  end if
 end tell
end run`;

export function destination(chat: string): {
  kind: "direct" | "group" | "sms";
  id: string;
} {
  const match = /^(iMessage|SMS);([-+]);([^;\s]+)$/.exec(chat);
  if (!match) throw Error("Unsupported Messages chat");
  if (match[2] === "+") return { kind: "group", id: chat };
  return { kind: match[1] === "SMS" ? "sms" : "direct", id: match[3] };
}

export function chatTitle(
  row: Pick<IncomingRow, "chat" | "displayName" | "identifier">,
): string {
  const fallback = row.chat.includes(";+;")
    ? "iMessage · Group"
    : "iMessage · Direct";
  return (row.displayName?.trim() || row.identifier?.trim() || fallback).slice(
    0,
    120,
  );
}

export async function deliver(
  messages: Messages,
  chat: string,
  text: string,
  after: number,
  options?: {
    richText?: RichTextSettings;
    expected?: string;
    signal?: AbortSignal;
  },
): Promise<boolean> {
  const recipient = destination(chat);
  const signal = options?.signal;
  const richSent =
    options?.richText?.enabled &&
    recipient.kind === "direct" &&
    (await sendRichTextMessage(
      chat,
      text,
      { markdown: options.richText.markdown },
      signal,
    ));
  if (!richSent) {
    await run(
      "/usr/bin/osascript",
      [
        "-e",
        sendTextScript,
        "--",
        recipient.id,
        options?.expected ?? text,
        recipient.kind,
      ],
      { timeout: SCRIPT_TIMEOUT_MS, signal },
    );
  }
  for (let i = 0; i < 40; i++) {
    if (messages.verified(chat, after, options?.expected ?? text)) return true;
    await wait(500, undefined, { signal });
  }
  return false;
}

export async function deliverAttachment(
  messages: Messages,
  chat: string,
  name: string,
  spool: string,
  after: number,
  signal?: AbortSignal,
) {
  const recipient = destination(chat);
  await mkdir(STAGING_DIR, { recursive: true, mode: 0o700 });
  const path = join(STAGING_DIR, name);
  if (!/^[0-9a-f-]{36}-[a-zA-Z0-9_.-]+$/.test(name))
    throw Error("Invalid staged filename");
  const source = join(await realpath(spool), name);
  if ((await realpath(source)) !== source) throw Error("Linked snapshot");
  await copyFile(source, path, constants.COPYFILE_EXCL);
  try {
    await run(
      "/usr/bin/osascript",
      ["-e", sendFileScript, "--", recipient.id, path, recipient.kind],
      { timeout: SCRIPT_TIMEOUT_MS, signal },
    );
    const deadline = Date.now() + ATTACHMENT_VERIFY_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const status = messages.attachmentStatus(chat, after, name);
      if (status?.error || status?.transferState === 6) return false;
      if (
        status?.transferState === 5 &&
        status.isSent === 1 &&
        status.error === 0
      )
        return true;
      await wait(500, undefined, { signal });
    }
    return false;
  } finally {
    setTimeout(() => {
      void unlink(path).catch(() => {});
    }, 60000).unref();
  }
}
