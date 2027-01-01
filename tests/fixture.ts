import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";

export type AddOptions = {
  hasFile?: number;
  sender?: number;
  service?: string;
  replyToGuid?: string | null;
  guid?: string;
  attachment?: {
    filename: string;
    mimeType?: string | null;
    transferState?: number;
  };
};

export function fixture(dir: string) {
  const db = new DatabaseSync(join(dir, "fixture.db"));
  db.exec(`
    CREATE TABLE chat(guid TEXT, display_name TEXT DEFAULT '', chat_identifier TEXT DEFAULT '');
    INSERT INTO chat VALUES
      ('iMessage;-;fixture', '', '+15550100000'),
      ('other', 'Family', 'chat123');
    CREATE TABLE handle(id TEXT);
    INSERT INTO handle VALUES ('+15550100000'), ('+15550100001');
    CREATE TABLE message(
      guid TEXT,
      text TEXT,
      attributedBody BLOB,
      cache_has_attachments INTEGER DEFAULT 0,
      is_from_me INTEGER DEFAULT 0,
      associated_message_type INTEGER DEFAULT 0,
      item_type INTEGER DEFAULT 0,
      is_sent INTEGER DEFAULT 0,
      error INTEGER DEFAULT 0,
      service TEXT DEFAULT 'iMessage',
      handle_id INTEGER DEFAULT 1,
      destination_caller_id TEXT,
      thread_originator_guid TEXT
    );
    CREATE TABLE chat_message_join(chat_id INTEGER, message_id INTEGER);
    CREATE TABLE attachment(filename TEXT, mime_type TEXT, transfer_state INTEGER DEFAULT 5);
    CREATE TABLE message_attachment_join(message_id INTEGER, attachment_id INTEGER);
  `);
  return {
    db,
    add(
      text: string | null,
      chat = 1,
      own = 0,
      reaction = 0,
      opts: AddOptions = {},
    ) {
      const guid = opts.guid ?? crypto.randomUUID();
      const hasFile = opts.hasFile ?? (opts.attachment ? 1 : 0);
      const { lastInsertRowid } = db
        .prepare(
          `INSERT INTO message(
            guid, text, cache_has_attachments, is_from_me,
            associated_message_type, service, handle_id, thread_originator_guid
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          guid,
          text,
          hasFile,
          own,
          reaction,
          opts.service ?? "iMessage",
          opts.sender ?? 1,
          opts.replyToGuid ?? null,
        );
      db.prepare("INSERT INTO chat_message_join VALUES (?, ?)").run(
        chat,
        lastInsertRowid,
      );
      if (opts.attachment) {
        const att = db
          .prepare(
            "INSERT INTO attachment(filename, mime_type, transfer_state) VALUES (?, ?, ?)",
          )
          .run(
            opts.attachment.filename,
            opts.attachment.mimeType ?? null,
            opts.attachment.transferState ?? 5,
          );
        db.prepare("INSERT INTO message_attachment_join VALUES (?, ?)").run(
          lastInsertRowid,
          att.lastInsertRowid,
        );
      }
      return { id: Number(lastInsertRowid), guid };
    },
  };
}

export const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);
