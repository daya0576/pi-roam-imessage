import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Bindings } from "./bindings.ts";
import { allowed, home, type Config } from "./config.ts";
import {
  body,
  messageFile,
  Messages,
  type Attachment,
} from "./imessage/database.ts";
import { prepareAttachments, type Image } from "./imessage/attachments.ts";
import { chatTitle } from "./imessage/sender.ts";
import { Outbox } from "./outbox.ts";

export type Action = "stop" | "new" | "compact" | "status";
export type Dispatch = {
  ensureSession: (chat: string, title: string) => Promise<string>;
  send: (
    session: string,
    text: string,
    sender: string,
    key: string,
    images: Image[],
  ) => Promise<void>;
  command: (
    session: string,
    action: Action,
  ) => Promise<string | { completion: Promise<string> }>;
  onError?: (where: string, error: unknown) => void;
};
export function formatIncoming(
  text: string,
  replyTo: string | null,
  attachments: Attachment[],
) {
  const parts: string[] = [];
  if (replyTo) parts.push(`[Replying to: ${replyTo}]`);
  if (text) parts.push(text);
  if (attachments.length)
    parts.push(
      "[Attachments]\n" +
        attachments
          .map((a) =>
            a.mimeType ? `- ${a.path} (${a.mimeType})` : `- ${a.path}`,
          )
          .join("\n"),
    );
  return parts.join("\n\n");
}

export class Bridge {
  readonly db: DatabaseSync;
  readonly messages: Messages;
  readonly bindings: Bindings;
  readonly outbox: Outbox;
  readonly dir: string;
  config: Config;
  private readonly receiving = new Map<string, Promise<void>>();
  private closed = false;
  constructor(config: Config, dir = home) {
    this.config = config;
    this.dir = dir;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.messages = new Messages(messageFile(config.mode, dir));
    this.db = new DatabaseSync(join(dir, `${config.mode}.sqlite`), {
      timeout: 5000,
    });
    try {
      this.db.exec(`PRAGMA journal_mode=WAL;
 CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS inbox(id INTEGER,chat TEXT,guid TEXT NOT NULL,PRIMARY KEY(chat,id));`);
      this.bindings = new Bindings(this.db);
      this.outbox = new Outbox(this.db, this.messages, dir, () => this.config);
      const head = this.messages.max();
      this.db.exec("BEGIN IMMEDIATE");
      const put = this.db.prepare(
        "INSERT OR IGNORE INTO meta(key,value) VALUES(?,?)",
      );
      if ("project" in config) {
        put.run("project", config.project);
        if (this.meta("project") !== config.project)
          throw Error("Existing bindings belong to another project");
      } else {
        if (!this.messages.hasChat(config.chat)) throw Error("Unknown chat");
        this.bindings.ensureBound(config.chat, config.session);
      }
      put.run("cursor", String("start" in config ? config.start : head));
      if (!Number.isSafeInteger(this.cursor()) || this.cursor() > head)
        throw Error("Invalid Messages cursor");
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.close();
      this.messages.close();
      throw error;
    }
  }
  private meta(key: string) {
    return this.db.prepare("SELECT value FROM meta WHERE key=?").get(key)
      ?.value;
  }
  cursor() {
    return Number(this.meta("cursor"));
  }
  private setCursor(id: number) {
    this.db
      .prepare("INSERT OR REPLACE INTO meta VALUES('cursor',?)")
      .run(String(id));
  }
  // One atomic checkpoint for discovery. Each chat acknowledges its own rows independently.
  poll(api: Dispatch, active: () => boolean) {
    if (this.closed || !active()) return;
    const rows = this.messages.discover(this.cursor());
    if (rows.length) {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const enqueue = this.db.prepare(
          "INSERT OR IGNORE INTO inbox VALUES(?,?,?)",
        );
        for (const row of rows) {
          if (allowed(this.config, row.chat))
            enqueue.run(row.id, row.chat, row.guid);
        }
        this.setCursor(rows.at(-1)!.id);
        this.db.exec("COMMIT");
      } catch (e) {
        this.db.exec("ROLLBACK");
        throw e;
      }
    }
    for (const r of this.db.prepare("SELECT DISTINCT chat FROM inbox").all()) {
      const chat = String(r.chat);
      if (this.receiving.has(chat)) continue;
      const task = this.accept(chat, api, active)
        .catch((e) => api.onError?.("receive", e))
        .finally(() => this.receiving.delete(chat));
      this.receiving.set(chat, task);
    }
  }
  async receive(api: Dispatch, active: () => boolean) {
    this.poll(api, active);
    await Promise.all(this.receiving.values());
  }
  private async accept(chat: string, api: Dispatch, active: () => boolean) {
    const ack = this.db.prepare("DELETE FROM inbox WHERE chat=? AND id=?");
    for (const item of this.db
      .prepare("SELECT id,guid FROM inbox WHERE chat=? ORDER BY id LIMIT 25")
      .all(chat)) {
      if (this.closed || !active()) return;
      const id = Number(item.id);
      const row = this.messages.message(id, chat);
      if (!row || row.guid !== item.guid || !allowed(this.config, chat)) {
        ack.run(chat, id);
        continue;
      }
      const text = body(row);
      const files = row.hasFile ? this.messages.attachments(id) : [];
      if (
        (!text && !files.length) ||
        (row.selfChat && !files.length && this.outbox.echo.isEcho(chat, text))
      ) {
        ack.run(chat, id);
        continue;
      }
      const key = `imsg:${row.guid}`;
      if (text === "/help" && !files.length) {
        this.outbox.enqueue(
          key,
          chat,
          "Pi Roam · /status /stop /new /compact /help",
        );
        ack.run(chat, id);
        continue;
      }
      const session = await api.ensureSession(chat, chatTitle(row));
      if (this.closed || !active() || !allowed(this.config, chat)) return;
      if (
        !files.length &&
        ["/status", "/stop", "/new", "/compact"].includes(text)
      ) {
        ack.run(chat, id); // Do not replay destructive commands after a lost acknowledgment.
        const reply = (message: string) => {
          if (!this.closed && active() && allowed(this.config, chat))
            this.outbox.enqueue(key, chat, message);
        };
        const failed = (error: unknown) => {
          api.onError?.("command", error);
          reply("Could not confirm the command result. Check /status.");
        };
        try {
          const result = await api.command(session, text.slice(1) as Action);
          if (typeof result === "string") reply(result);
          else
            void result.completion.then(reply, failed).catch((error) =>
              api.onError?.("command", error),
            );
        } catch (error) {
          failed(error);
        }
        continue;
      }
      const quote = row.replyToGuid
        ? this.messages.replyToText(chat, row.replyToGuid)
        : null;
      const prepared = await prepareAttachments(
        files,
        this.dir,
        this.config.mode,
        session,
        id,
      );
      if (this.closed || !active() || !allowed(this.config, chat)) return;
      await api.send(
        session,
        formatIncoming(text, quote, prepared.files),
        row.sender?.trim() || "iMessage",
        key,
        prepared.images,
      );
      ack.run(chat, id);
    }
  }
  relay(session: string, entry: string, text: string, run: string = entry) {
    const chat = this.bindings.chatForSession(session);
    if (this.closed || !chat || !allowed(this.config, chat)) return false;
    this.outbox.reply(session, entry, chat, text, run);
    return true;
  }
  async close() {
    this.closed = true;
    await Promise.allSettled(this.receiving.values());
    await this.outbox.close();
    this.db.close();
    this.messages.close();
  }
}
