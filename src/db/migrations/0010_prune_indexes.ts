import type { Migration } from "../migrate";

/**
 * 90 日を過ぎた受信箱の済んだ行と、準備タスクを消すための索引（src/memory/prune.ts）。
 * - inbox_events_closed: 済んだ行（done・failed）だけを、入れた時刻（created_at。ISO 8601 の UTC なので、
 *   文字列の順が時刻の順）で引く。未処理・処理中の行は入らない。
 * - prep_tasks_registered: 準備タスクを、登録した時刻で引く。
 * どちらも、巡回のたびに古い側だけを読む。消す行が無ければ、読む行数は表の大きさによらない。
 */
export const migration: Migration = {
  id: 10,
  name: "0010_prune_indexes",
  up(sql) {
    sql.exec(`
      CREATE INDEX inbox_events_closed ON inbox_events (created_at)
      WHERE status IN ('done', 'failed')
    `);
    sql.exec("CREATE INDEX prep_tasks_registered ON prep_tasks (registered_at)");
  },
};
