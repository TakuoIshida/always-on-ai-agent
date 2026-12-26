import type { Migration } from "../migrate";

/**
 * 送信箱。通知を貯めてから送る。
 * status: pending（送信待ち） / sending（送信中） / sent（送信済み）
 *         / expired（予定が始まったので送らなかった） / failed（送り直しの上限に達した）
 * 時刻はすべて UNIX ミリ秒。予定名などの詳細は持たない。
 */
export const migration: Migration = {
  id: 3,
  name: "0003_outbox",
  up(sql) {
    sql.exec(`
      CREATE TABLE outbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        dedupe_key TEXT NOT NULL UNIQUE,
        sequence_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        event_starts_at INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK (status IN ('pending', 'sending', 'sent', 'expired', 'failed')),
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        claimed_at INTEGER,
        sent_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `);
    sql.exec("CREATE INDEX outbox_status ON outbox (status, event_starts_at)");
  },
};
