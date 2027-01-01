import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export function messageFile(mode: "live" | "fixture", dir: string) {
  return mode === "fixture"
    ? join(dir, "fixture.db")
    : join(homedir(), "Library", "Messages", "chat.db");
}

export type MessageText = {
  text: string | null;
  attributedBody: Uint8Array | null;
};

export type Attachment = {
  path: string;
  mimeType: string | null;
};

export type IncomingRow = MessageText & {
  id: number;
  guid: string;
  chat: string;
  hasFile: number;
  service: string | null;
  displayName: string | null;
  identifier: string | null;
  sender: string | null;
  selfChat: number;
  replyToGuid: string | null;
};

export type AttachmentStatus = {
  attachmentId: number | null;
  transferState: number | null;
  isSent: number | null;
  error: number | null;
};

export function clean(text: string | null | undefined): string {
  return (text ?? "").replaceAll("\ufffc", "").trim();
}

export function normalize(text: string): string {
  return text.replace(/\r\n?/g, "\n").trim();
}

function expandPath(rawPath: string): string {
  return rawPath.startsWith("~") ? rawPath.replace(/^~/, homedir()) : rawPath;
}

/**
 * Resolve plain text from message.text or NSKeyedArchiver typedstream
 * attributedBody (ported from legacy pi-imessage watch.ts).
 */
export function body(row: MessageText): string {
  const direct = clean(row.text);
  if (direct) return direct;
  const bytes = Buffer.from(row.attributedBody ?? []);
  const tag = bytes.indexOf("NSString");
  if (tag < 0) return "";
  let pos = bytes.indexOf(43, tag + 8) + 1;
  if (!pos || pos >= bytes.length) return "";
  let length = bytes[pos++];
  if (length === 0x81) {
    if (pos + 2 > bytes.length) return "";
    length = bytes.readUInt16LE(pos);
    pos += 2;
  } else if (length === 0x82) {
    if (pos + 4 > bytes.length) return "";
    length = bytes.readUInt32LE(pos);
    pos += 4;
  }
  return pos + length <= bytes.length
    ? clean(bytes.toString("utf8", pos, pos + length))
    : "";
}

export class Messages {
  db: DatabaseSync;
  private readonly hasCaller: boolean;
  private readonly hasHandle: boolean;
  private readonly hasChatMeta: boolean;
  private readonly hasMessageMeta: boolean;
  private readonly hasAttachments: boolean;

  constructor(file: string) {
    this.db = new DatabaseSync(file, { readOnly: true, timeout: 1000 });
    const tables = new Set(
      (
        this.db
          .prepare("SELECT name FROM sqlite_master WHERE type='table'")
          .all() as { name: string }[]
      ).map((t) => t.name),
    );
    const chatCols = new Set(
      (
        this.db.prepare("PRAGMA table_info(chat)").all() as { name: string }[]
      ).map((c) => c.name),
    );
    const msgCols = new Set(
      (
        this.db.prepare("PRAGMA table_info(message)").all() as {
          name: string;
        }[]
      ).map((c) => c.name),
    );
    this.hasCaller = msgCols.has("destination_caller_id");
    this.hasHandle = tables.has("handle") && msgCols.has("handle_id");
    this.hasChatMeta =
      chatCols.has("display_name") && chatCols.has("chat_identifier");
    this.hasMessageMeta =
      msgCols.has("service") && msgCols.has("thread_originator_guid");
    this.hasAttachments =
      tables.has("attachment") && tables.has("message_attachment_join");
  }

  max(): number {
    return Number(
      this.db.prepare("SELECT coalesce(max(rowid),0) AS id FROM message").get()
        ?.id,
    );
  }

  hasChat(chat: string): boolean {
    return Boolean(
      this.db.prepare("SELECT 1 FROM chat WHERE guid=?").get(chat),
    );
  }

  // Page by message ID so the last message of a page keeps every chat join.
  discover(after: number) {
    return this.db
      .prepare(
        `WITH batch AS (SELECT rowid AS id,guid FROM message WHERE rowid>? AND EXISTS(SELECT 1 FROM chat_message_join j WHERE j.message_id=message.rowid) AND is_from_me=0 AND coalesce(associated_message_type,0)=0 AND item_type=0 ORDER BY rowid LIMIT 25)
   SELECT m.id,m.guid,c.guid AS chat FROM batch m JOIN chat_message_join j ON j.message_id=m.id JOIN chat c ON c.rowid=j.chat_id ORDER BY m.id`,
      )
      .all(after) as Pick<IncomingRow, "chat" | "id" | "guid">[];
  }
  between(chat: string, after: number, through: number) {
    return this.db
      .prepare(
        `SELECT m.rowid AS id,m.guid,c.guid AS chat FROM message m JOIN chat_message_join j ON j.message_id=m.rowid JOIN chat c ON c.rowid=j.chat_id WHERE c.guid=? AND m.rowid>? AND m.rowid<=? AND m.is_from_me=0 AND coalesce(m.associated_message_type,0)=0 AND m.item_type=0`,
      )
      .all(chat, after, through) as Pick<IncomingRow, "chat" | "id" | "guid">[];
  }
  message(id: number, chat: string): IncomingRow | undefined {
    const selectChat = this.hasChatMeta
      ? "c.display_name AS displayName, c.chat_identifier AS identifier"
      : "NULL AS displayName, NULL AS identifier";
    const selectMsg = this.hasMessageMeta
      ? "m.service AS service, m.thread_originator_guid AS replyToGuid"
      : "NULL AS service, NULL AS replyToGuid";
    const selectHandle = this.hasHandle ? "h.id AS sender" : "NULL AS sender";
    const joinHandle = this.hasHandle
      ? "LEFT JOIN handle h ON m.handle_id=h.rowid"
      : "";
    return this.db
      .prepare(
        `SELECT m.rowid AS id, m.guid, c.guid AS chat, m.text, m.attributedBody,
          m.cache_has_attachments AS hasFile,
          ${this.hasCaller && this.hasHandle ? "(c.guid LIKE '%;-;%' AND lower(h.id)=lower(m.destination_caller_id))" : "0"} AS selfChat,
          ${selectMsg}, ${selectChat}, ${selectHandle}
        FROM message m
        JOIN chat_message_join j ON m.rowid=j.message_id
        JOIN chat c ON j.chat_id=c.rowid
        ${joinHandle}
        WHERE m.rowid=? AND c.guid=? AND m.is_from_me=0
          AND coalesce(m.associated_message_type,0)=0 AND m.item_type=0
        LIMIT 1`,
      )
      .get(id, chat) as IncomingRow | undefined;
  }

  replyToText(chat: string, guid: string): string | null {
    const row = this.db
      .prepare(
        `SELECT m.text, m.attributedBody FROM message m JOIN chat_message_join j ON m.rowid=j.message_id JOIN chat c ON c.rowid=j.chat_id WHERE c.guid=? AND m.guid=? LIMIT 1`,
      )
      .get(chat, guid) as MessageText | undefined;
    if (!row) return null;
    const text = body(row);
    return text || null;
  }

  attachments(messageId: number): Attachment[] {
    if (!this.hasAttachments) return [];
    const rows = this.db
      .prepare(
        `SELECT a.filename AS filename, a.mime_type AS mimeType
        FROM attachment a
        INNER JOIN message_attachment_join j ON a.rowid=j.attachment_id
        WHERE j.message_id=?`,
      )
      .all(messageId) as { filename: string | null; mimeType: string | null }[];
    return rows
      .filter((r) => r.filename)
      .map((r) => ({
        path: expandPath(r.filename!),
        mimeType: r.mimeType ?? null,
      }));
  }

  verified(chat: string, after: number, text: string): boolean {
    const expected = normalize(text);
    return this.db
      .prepare(
        `SELECT m.text, m.attributedBody
        FROM chat c
        JOIN chat_message_join j ON c.rowid=j.chat_id
        JOIN message m ON m.rowid=j.message_id
        WHERE c.guid=? AND m.rowid>? AND m.is_from_me=1 AND m.is_sent=1 AND m.error=0`,
      )
      .all(chat, after)
      .some((row) => normalize(body(row as MessageText)) === expected);
  }

  attachmentStatus(
    chat: string,
    after: number,
    stagedBase: string,
  ): AttachmentStatus | null {
    if (!this.hasAttachments) return null;
    const row = this.db
      .prepare(
        `SELECT a.rowid AS attachmentId, a.transfer_state AS transferState,
          m.is_sent AS isSent, m.error AS error
        FROM attachment a
        LEFT JOIN message_attachment_join j ON j.attachment_id=a.rowid
        LEFT JOIN message m ON m.rowid=j.message_id
        JOIN chat_message_join cj ON cj.message_id=m.rowid JOIN chat c ON c.rowid=cj.chat_id
        WHERE c.guid=? AND m.rowid>? AND m.is_from_me=1 AND substr(a.filename,-length(?))=?
        ORDER BY a.rowid DESC
        LIMIT 1`,
      )
      .get(chat, after, "/" + stagedBase, "/" + stagedBase) as
      | Partial<AttachmentStatus>
      | undefined;
    if (!row) return null;
    return {
      attachmentId: row.attachmentId ?? null,
      transferState: row.transferState ?? null,
      isSent: row.isSent ?? null,
      error: row.error ?? null,
    };
  }

  close() {
    this.db.close();
  }
}
