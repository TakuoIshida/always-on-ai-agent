import type { Migration } from "../migrate";

/**
 * 回した出来事の順番を回す（ISH-332）。
 * - defer_seq: 処理を実際に試して（LLM を呼んで）回した順番。試して回すたびに、
 *   開いている出来事（未処理・処理中）の最大値 + 1 を入れる。試さずに回したとき・回していないときは 0 のまま。
 *   回数ではない。上限には使わず、並び順にだけ使う。
 * - inbox_events_open: 回した出来事は、defer_seq の小さい順 → 古い順に読む。
 *   最後に試した出来事がいちばん後ろになり、毎回同じ 1 件が最初に LLM を呼んで後ろの出来事を塞がない。
 *   未処理・処理中だけの索引のままなので、作り直しで読む行は開いている出来事の分だけ。
 */
export const migration: Migration = {
  id: 12,
  name: "0012_inbox_defer_seq",
  up(sql) {
    sql.exec("ALTER TABLE inbox_events ADD COLUMN defer_seq INTEGER NOT NULL DEFAULT 0");
    sql.exec("DROP INDEX inbox_events_open");
    sql.exec(`
      CREATE INDEX inbox_events_open ON inbox_events ((defer_until IS NOT NULL), defer_seq, id)
      WHERE status IN ('pending', 'processing')
    `);
  },
};
