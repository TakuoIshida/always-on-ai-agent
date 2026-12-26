import type { Migration } from "../migrate";

/**
 * 判定の結果（src/judge/）。予定 1 件につき 1 行で、新しい版の判定が古い版を置き換える。
 * - status: active（有効な判定）/ cancelled（取り消し。予定が消えた・変わった・判定がまだ無い）
 * - decision / timing / judged_at: 有効な判定のときだけ入る。notify なら timing も入る。
 * - starts_at / ends_at: 予定の開始と終了（UNIX ミリ秒）。終日の予定は日本時間の 0 時。
 * - proposal_id: 承認できる提案（proposals.id）。無ければ NULL。
 * - inbox_event_id: この行を最後に書いた受信箱の出来事。受信箱の ID は入った順に増えるので、
 *   これより古い出来事（古い版・やり直しで順番が前後した分）を見分けるのに使う。
 * 予定名と準備タスクの案は持たない（提案の表が持つ）。
 * 通知の時刻を決める側（ISH-322）は、有効な notify を開始の早い順に読む（judgments_notify）。
 */
export const migration: Migration = {
  id: 7,
  name: "0007_judgments",
  up(sql) {
    sql.exec(`
      CREATE TABLE judgments (
        event_id TEXT PRIMARY KEY,
        event_version TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('active', 'cancelled')),
        decision TEXT CHECK (decision IN ('notify', 'silent')),
        timing TEXT CHECK (timing IN ('evening_before', 'one_hour_before')),
        starts_at INTEGER NOT NULL,
        ends_at INTEGER NOT NULL,
        all_day INTEGER NOT NULL CHECK (all_day IN (0, 1)),
        judged_at INTEGER,
        proposal_id TEXT,
        inbox_event_id INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        CHECK (status = 'cancelled' OR (decision IS NOT NULL AND judged_at IS NOT NULL)),
        CHECK ((decision IS 'notify') = (timing IS NOT NULL))
      ) WITHOUT ROWID
    `);
    sql.exec(`
      CREATE INDEX judgments_notify ON judgments (starts_at)
      WHERE status = 'active' AND decision = 'notify'
    `);
  },
};
