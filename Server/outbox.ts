import { mkdir, realpath } from "node:fs/promises";
import { unlinkSync } from "node:fs";
import { join, basename } from "node:path";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { allowed, type Config } from "./config.ts";
import { exportFile } from "./imessage/attachments.ts";
import type { Messages } from "./imessage/database.ts";
import { renderRichText } from "./imessage/rich-text.ts";
import { createSelfEchoFilter } from "./imessage/self-echo.ts";
import { deliver, deliverAttachment } from "./imessage/sender.ts";

type Handler = (where: string, error: unknown) => void;
type Row = {
  id: string;
  chat: string;
  text: string;
  filename: string | null;
  baseline: number;
  expected: string | null;
  status: string;
};
export class Outbox {
  readonly echo = createSelfEchoFilter();
  private readonly inflight = new Map<string, Promise<void>>();
  paused = false;
  private closed = false;
  private readonly db: DatabaseSync;
  private readonly messages: Messages;
  private readonly dir: string;
  private readonly spool: string;
  private readonly config: () => Config;
  constructor(
    db: DatabaseSync,
    messages: Messages,
    dir: string,
    config: () => Config,
  ) {
    this.db = db;
    this.messages = messages;
    this.dir = dir;
    this.spool = join(dir, config().mode + "-files");
    this.config = config;
    db.exec(`CREATE TABLE IF NOT EXISTS outbox(id TEXT PRIMARY KEY,chat TEXT NOT NULL,text TEXT NOT NULL,status TEXT NOT NULL,baseline INTEGER,filename TEXT,expected TEXT);
 CREATE TABLE IF NOT EXISTS drafts(session TEXT,run TEXT,name TEXT,filename TEXT NOT NULL,PRIMARY KEY(session,run,name));`);
  }
  // Snapshot only. A tool call never sends anything, even when the turn later aborts.
  async stage(session: string, run: string, name: string) {
    if (this.closed || this.paused) throw Error("Unavailable");
    await mkdir(this.spool, { recursive: true, mode: 0o700 });
    if (
      (await realpath(this.spool)) !==
      join(await realpath(this.dir), basename(this.spool))
    )
      throw Error("Linked spool");
    const filename =
      randomUUID() + "-" + name.replace(/[^a-zA-Z0-9_.-]/g, "_").slice(-100);
    await exportFile(this.dir, session, name, join(this.spool, filename));
    try {
      if (this.closed || this.paused) throw Error("Unavailable");
      if (
        this.db
          .prepare("INSERT OR IGNORE INTO drafts VALUES(?,?,?,?)")
          .run(session, run, name, filename).changes
      )
        return;
    } catch (error) {
      this.remove(filename);
      throw error;
    }
    this.remove(filename);
  }
  private remove(filename: string) {
    if (!/^[0-9a-f-]{36}-[a-zA-Z0-9_.-]+$/.test(filename)) return;
    try {
      unlinkSync(join(this.spool, filename));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
  }
  discard(session: string, run: string) {
    const rows = this.db
      .prepare(
        "DELETE FROM drafts WHERE session=? AND run=? RETURNING filename",
      )
      .all(session, run);
    for (const row of rows) this.remove(String(row.filename));
  }
  enqueue(id: string, chat: string, text: string) {
    if (this.closed || !text.trim() || text.trim() === "NO_REPLY") return;
    this.db
      .prepare(
        "INSERT OR IGNORE INTO outbox(id,chat,text,status) VALUES(?,?,?,'pending')",
      )
      .run(id, chat, text);
  }
  reply(
    session: string,
    entry: string,
    chat: string,
    text: string,
    run: string,
  ) {
    if (this.closed) return;
    const key = `answer:${session}:${entry}`;
    if (
      !text.trim() ||
      text.trim() === "NO_REPLY" ||
      this.db.prepare("SELECT 1 FROM outbox WHERE id=?").get(key)
    )
      return this.discard(session, run);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.enqueue(key, chat, text);
      for (const file of this.db
        .prepare(
          "SELECT name,filename FROM drafts WHERE session=? AND run=? ORDER BY rowid",
        )
        .all(session, run)) {
        const name = String(file.name);
        this.db
          .prepare(
            "INSERT INTO outbox(id,chat,text,status,filename) VALUES(?,?,?,'pending',?)",
          )
          .run(`${key}:file:${name}`, chat, name, file.filename);
      }
      this.db
        .prepare("DELETE FROM drafts WHERE session=? AND run=?")
        .run(session, run);
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  drain(signal?: AbortSignal, onError?: Handler) {
    if (this.closed || this.paused || signal?.aborted) return;
    for (const row of this.db
      .prepare(
        "SELECT DISTINCT chat FROM outbox WHERE status IN ('pending','sending')",
      )
      .all()) {
      const chat = String(row.chat);
      if (this.inflight.has(chat)) continue;
      const task = this.flushChat(chat, signal, onError)
        .catch((e) => onError?.("outbox", e))
        .finally(() => this.inflight.delete(chat));
      this.inflight.set(chat, task);
    }
  }
  async flush() {
    this.drain();
    await Promise.all(this.inflight.values());
  }
  private verify(row: Row) {
    if (!row.filename)
      return this.messages.verified(
        row.chat,
        row.baseline,
        row.expected ?? row.text,
      );
    const s = this.messages.attachmentStatus(
      row.chat,
      row.baseline,
      row.filename,
    );
    return s?.transferState === 5 && s.isSent === 1 && s.error === 0;
  }
  private async flushChat(
    chat: string,
    signal?: AbortSignal,
    onError?: Handler,
  ) {
    const next = this.db.prepare(
      "SELECT * FROM outbox WHERE chat=? AND status IN ('pending','sending') ORDER BY rowid LIMIT 1",
    );
    const finish = (row: Row, status: string) => {
      this.db
        .prepare("UPDATE outbox SET status=? WHERE id=?")
        .run(status, row.id);
      if (row.filename) this.remove(row.filename);
    };
    while (!this.closed && !this.paused && !signal?.aborted) {
      const row = next.get(chat) as Row | undefined;
      if (!row) return;
      if (row.status === "sending") {
        finish(row, this.verify(row) ? "sent" : "uncertain");
        continue;
      }
      const config = this.config();
      if (!allowed(config, chat)) return;
      const rich = config.richText;
      row.expected =
        rich.enabled && rich.markdown && chat.startsWith("iMessage;-;")
          ? renderRichText(row.text).plain
          : row.text;
      if (!row.filename && chat.includes(";-;"))
        this.echo.remember(chat, row.expected);
      if (config.mode === "fixture") {
        finish(row, "simulated");
        continue;
      }
      row.baseline = this.messages.max();
      if (
        !this.db
          .prepare(
            "UPDATE outbox SET status='sending',baseline=?,expected=? WHERE id=? AND status='pending'",
          )
          .run(row.baseline, row.expected, row.id).changes
      )
        continue;
      let sent = false;
      try {
        sent = row.filename
          ? await deliverAttachment(
              this.messages,
              chat,
              row.filename,
              this.spool,
              row.baseline,
              signal,
            )
          : await deliver(this.messages, chat, row.text, row.baseline, {
              richText: rich,
              expected: row.expected,
              signal,
            });
      } catch (e) {
        if (signal?.aborted) return;
        onError?.("deliver", e);
        sent = this.verify(row);
      }
      finish(row, sent ? "sent" : "uncertain");
      if (!sent) onError?.("verify", Error("Delivery unverified"));
    }
  }
  async close() {
    this.closed = true;
    await Promise.allSettled(this.inflight.values());
  }
}
