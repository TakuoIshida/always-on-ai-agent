import type { Migration } from "../migrate";

/**
 * 承認（src/approval/）。
 * - proposals: 準備タスクの提案。同じ予定（event_id）の同じ版（event_version）には 1 件だけ。
 *   status: pending（返答待ち） / approved（承認） / rejected（却下）
 *           / invalidated（予定が変わった） / expired（予定が始まった）
 *   title と suggestions は外から来た文字列（予定名と LLM の出力）。ログに出さない。
 * - prep_tasks: 承認されて登録した準備タスク。提案 1 件につき 1 件だけ（proposal_id が UNIQUE）。
 * - outbox.proposal_id: 通知にボタンを付ける提案の ID。無ければボタン無し。
 * 時刻はすべて UNIX ミリ秒。
 */
export const migration: Migration = {
  id: 6,
  name: "0006_approval",
  up(sql) {
    sql.exec(`
      CREATE TABLE proposals (
        id TEXT PRIMARY KEY,
        event_id TEXT NOT NULL,
        event_version TEXT NOT NULL,
        title TEXT NOT NULL,
        starts_at INTEGER NOT NULL,
        ends_at INTEGER NOT NULL,
        all_day INTEGER NOT NULL CHECK (all_day IN (0, 1)),
        suggestions TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK (status IN ('pending', 'approved', 'rejected', 'invalidated', 'expired')),
        responded_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE (event_id, event_version)
      )
    `);
    sql.exec(`
      CREATE TABLE prep_tasks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        proposal_id TEXT NOT NULL UNIQUE,
        event_id TEXT NOT NULL,
        items TEXT NOT NULL,
        registered_at INTEGER NOT NULL
      )
    `);
    sql.exec("ALTER TABLE outbox ADD COLUMN proposal_id TEXT");
  },
};
