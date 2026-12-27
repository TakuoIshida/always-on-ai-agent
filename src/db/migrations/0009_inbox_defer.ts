import type { Migration } from "../migrate";

/**
 * 受信箱の「回数に数えずに次の巡回へ回す」（src/inbox/defer.ts）。
 * - defer_until: 回し続ける期限（UNIX ミリ秒）。回したことが無い出来事は NULL。
 *   過ぎた出来事は、次に取るときに処理を呼ばずに `failed` にする。
 * - inbox_events_open: 巡回は「回していない出来事 → 回した出来事」の順に読む（回した出来事が
 *   件数の上限を埋めて、ほかを塞がないため）。その順で読めるように、索引を作り直す。
 *   未処理・処理中だけの索引のままなので、作り直しで読む行は開いている出来事の分だけ。
 */
export const migration: Migration = {
  id: 9,
  name: "0009_inbox_defer",
  up(sql) {
    sql.exec("ALTER TABLE inbox_events ADD COLUMN defer_until INTEGER");
    sql.exec("DROP INDEX inbox_events_open");
    sql.exec(`
      CREATE INDEX inbox_events_open ON inbox_events ((defer_until IS NOT NULL), id)
      WHERE status IN ('pending', 'processing')
    `);
  },
};
