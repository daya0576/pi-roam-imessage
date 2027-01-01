import type { DatabaseSync } from "node:sqlite";

/**
 * Persists the 1-to-1 mapping between Messages chat GUIDs and Pi Roam sessions
 * inside the plugin's shared SQLite database.
 */
export class Bindings {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS chats(
        chat TEXT PRIMARY KEY,
        session TEXT NOT NULL UNIQUE
      );`,
    );
  }

  sessionForChat(chat: string): string | undefined {
    const row = this.db
      .prepare("SELECT session FROM chats WHERE chat=?")
      .get(chat);
    return row ? String(row.session) : undefined;
  }

  chatForSession(session: string): string | undefined {
    const row = this.db
      .prepare("SELECT chat FROM chats WHERE session=?")
      .get(session);
    return row ? String(row.chat) : undefined;
  }

  ensureBound(chat: string, session: string) {
    this.db
      .prepare("INSERT OR IGNORE INTO chats(chat, session) VALUES (?, ?)")
      .run(chat, session);
    if (this.sessionForChat(chat) !== session)
      throw Error("Session already bound");
  }

  bind(chat: string, session: string) {
    this.db
      .prepare(
        "INSERT INTO chats(chat, session) VALUES (?, ?) ON CONFLICT(chat) DO UPDATE SET session=excluded.session",
      )
      .run(chat, session);
  }
}
