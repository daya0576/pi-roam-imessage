import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Bindings } from "./bindings.ts";
import type { Config } from "./config.ts";
import type { IncomingRow, Messages } from "./imessage/database.ts";

function importBindings(legacy: string, project: string, bindings: Bindings) {
  const db = new DatabaseSync(legacy, { readOnly: true });
  try {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all();
    const table = tables.find(
      (t) => t.name === "bindings" || t.name === "chats",
    )?.name;
    if (!table) throw Error("Unknown legacy bindings schema");
    const rows = db.prepare(`SELECT * FROM ${table}`).all();
    for (const r of rows) {
      if (r.project && r.project !== project)
        throw Error("Legacy project mismatch");
      bindings.ensureBound(String(r.chat), String(r.session));
    }
    if (tables.some((t) => t.name === "discovery")) {
      const d = db.prepare("SELECT * FROM discovery").get();
      if (d?.project && d.project !== project)
        throw Error("Legacy project mismatch");
      if (d) return Number(d.cursor);
    }
  } finally {
    db.close();
  }
}

function importReceivers(db: DatabaseSync, prefix: string, head: number) {
  const floors = new Map<string, number>();
  for (const { chat, session } of db
    .prepare("SELECT chat,session FROM chats")
    .all()) {
    if (
      typeof session !== "string" ||
      typeof chat !== "string" ||
      !/^[\da-f-]{36}$/i.test(session)
    )
      continue;
    const path = prefix + session + ".sqlite";
    if (!existsSync(path)) continue;
    const old = new DatabaseSync(path, { readOnly: true });
    try {
      const row = old
        .prepare("SELECT cursor FROM receiver WHERE chat=?")
        .get(chat);
      if (!row) throw Error("Legacy binding mismatch");
      const floor = Number(row.cursor);
      if (!Number.isSafeInteger(floor) || floor < 0 || floor > head)
        throw Error("Invalid legacy cursor");
      floors.set(chat, floor);
      for (const item of old.prepare("SELECT * FROM outbox").all()) {
        const id = String(item.id);
        const key =
          id.startsWith("answer:") && !id.startsWith(`answer:${session}:`)
            ? `answer:${session}:${id.slice(7)}`
            : id;
        db.prepare(
          "INSERT OR IGNORE INTO outbox(id,chat,text,status,baseline) VALUES(?,?,?,?,?)",
        ).run(key, chat, item.text, item.status, item.baseline);
      }
    } finally {
      old.close();
    }
  }
  return floors;
}

// Run inside the startup transaction, before initializing the shared cursor.
export function migrateLegacy(
  { db, dir, config, bindings, messages }: {
    db: DatabaseSync;
    dir: string;
    config: Config;
    bindings: Bindings;
    messages: Messages;
  },
  head: number,
  queue: (row: Pick<IncomingRow, "chat" | "id" | "guid">) => void,
) {
  // Older shared databases may already be marked imported but lack file support.
  const columns = db.prepare("PRAGMA table_info(outbox)").all();
  for (const name of ["filename", "expected"])
    if (!columns.some((column) => column.name === name))
      db.exec(`ALTER TABLE outbox ADD COLUMN ${name} TEXT`);

  const meta = db.prepare("SELECT value FROM meta WHERE key=?");
  if (meta.get("imported")) return;
  const prefix = join(dir, config.mode + "-");
  const legacy = prefix + "bindings.sqlite";
  const discovery =
    "project" in config && existsSync(legacy)
      ? importBindings(legacy, config.project, bindings)
      : undefined;
  const floors = importReceivers(db, prefix, head);
  const previous = Number(meta.get("cursor")?.value);
  const setCursor = (id: number) =>
    db.prepare("INSERT OR REPLACE INTO meta VALUES('cursor',?)").run(String(id));
  if ("chat" in config && floors.has(config.chat))
    setCursor(Math.max(previous || config.start, floors.get(config.chat)!));
  if ("project" in config && (floors.size || discovery !== undefined)) {
    const checkpoint = Number.isFinite(previous)
      ? previous
      : (discovery ?? head);
    if (
      !Number.isSafeInteger(checkpoint) ||
      checkpoint < 0 ||
      checkpoint > head
    )
      throw Error("Invalid discovery cursor");
    // Recover lagging chats only. Never rewind a shared cursor that already admitted the same messages.
    if (!Number.isFinite(previous))
      for (const [chat, floor] of floors) {
        for (const row of messages.between(chat, floor, checkpoint))
          queue(row);
      }
    setCursor(checkpoint);
    for (const [chat, floor] of floors)
      if (floor > checkpoint)
        db.prepare("INSERT OR REPLACE INTO meta VALUES(?,?)").run(
          "floor:" + chat,
          String(floor),
        );
  }
  db.exec("INSERT INTO meta VALUES('imported','1')");
}
