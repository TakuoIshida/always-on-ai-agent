import type { Migration } from "../migrate";

/**
 * 回した出来事の順番を回す（ISH-332）。
 * - defer_tries: 処理を実際に試して（LLM を呼んで）回した回数。試さずに回したときは増えない。
 *   上限には使わない（長い障害では全件が何十回も回る）。並び順にだけ使う。
 * - inbox_events_open: 回した出来事は、試した回数の少ない順 → 古い順に読む。
 *   毎回同じ 1 件が最初に LLM を呼んで、後ろの出来事を塞がないため。
 *   未処理・処理中だけの索引のままなので、作り直しで読む行は開いている出来事の分だけ。
 */
export const migration: Migration = {
  id: 11,
  name: "0011_inbox_defer_tries",
  up(sql) {
    sql.exec("ALTER TABLE inbox_events ADD COLUMN defer_tries INTEGER NOT NULL DEFAULT 0");
    sql.exec("DROP INDEX inbox_events_open");
    sql.exec(`
      CREATE INDEX inbox_events_open ON inbox_events ((defer_until IS NOT NULL), defer_tries, id)
      WHERE status IN ('pending', 'processing')
    `);
  },
};
