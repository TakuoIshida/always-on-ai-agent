import type { Migration } from "../migrate";

/**
 * カレンダーの控え（前回の巡回で見えていた予定）と、巡回の状態。
 * - calendar_events: 予定の ID・予定名・日時・更新日時だけを持つ。本文・参加者・場所は持たない。
 *   start_at / end_at は Google の形のまま（時刻のある予定はずれ付きの ISO 8601、終日は YYYY-MM-DD）。
 * - calendar_sync_state: 最後に控えへ反映した巡回の開始時刻（ミリ秒）と、世代の番号。
 *   開始時刻は、並行する巡回のうち、古い取得結果で控えを巻き戻さないために使う（src/calendar/sync.ts）。
 *   世代は「削除」を入れた巡回のたびに 1 進む。重複を除くキーに入れ、消えて同じ版のまま戻った予定の
 *   「追加」が、最初の「追加」と別のキーになるようにする。
 * アクセストークンは保存しない。
 */
export const migration: Migration = {
  id: 5,
  name: "0005_calendar",
  up(sql) {
    sql.exec(`
      CREATE TABLE calendar_events (
        calendar_id TEXT NOT NULL,
        event_id TEXT NOT NULL,
        title TEXT NOT NULL,
        start_at TEXT NOT NULL,
        end_at TEXT NOT NULL,
        all_day INTEGER NOT NULL CHECK (all_day IN (0, 1)),
        updated_at TEXT NOT NULL,
        PRIMARY KEY (calendar_id, event_id)
      ) WITHOUT ROWID
    `);
    sql.exec(`
      CREATE TABLE calendar_sync_state (
        calendar_id TEXT PRIMARY KEY,
        last_started_ms INTEGER NOT NULL,
        generation INTEGER NOT NULL DEFAULT 0
      ) WITHOUT ROWID
    `);
  },
};
