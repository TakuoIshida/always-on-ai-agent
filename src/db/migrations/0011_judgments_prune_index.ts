import type { Migration } from "../migrate";

/**
 * 90 日を過ぎた判定を消すための索引（src/memory/prune.ts の pruneJudgments）。
 * - judgments_updated: 判定を、最後に書いた時刻（updated_at）で引く。有効な行も、取り消しの行も入る。
 * 巡回のたびに古い側だけを読む。消す行が無ければ、読む行数は表の大きさによらない。
 */
export const migration: Migration = {
  id: 11,
  name: "0011_judgments_prune_index",
  up(sql) {
    sql.exec("CREATE INDEX judgments_updated ON judgments (updated_at)");
  },
};
