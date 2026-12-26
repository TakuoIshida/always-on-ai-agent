import type { Migration } from "../migrate";

/**
 * 実行の記録と停止スイッチ。時刻はすべてミリ秒（UTC）。
 * - patrol_runs: 巡回 1 回につき 1 行。開始で入れ、終了で結果を書く。
 *   finished_at が NULL のまま残った行は、途中で落ちた巡回。
 *   steps は step ごとの成否（JSON）。エラーは種類だけで、本文は入れない。
 * - llm_calls: LLM の呼び出し 1 回につき 1 行。day は日本時間の日付（集計用）。
 * - control_state: 停止中かどうか。行は 1 つだけ。
 * - control_events: 停止と再開の記録。
 */
export const migration: Migration = {
  id: 5,
  name: "0005_runlog",
  up(sql) {
    sql.exec(`
      CREATE TABLE patrol_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        started_at INTEGER NOT NULL,
        finished_at INTEGER,
        outcome TEXT CHECK (outcome IN ('ok', 'failed', 'paused')),
        steps TEXT
      )
    `);
    sql.exec("CREATE INDEX patrol_runs_started ON patrol_runs (started_at)");
    sql.exec(`
      CREATE TABLE llm_calls (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at INTEGER NOT NULL,
        day TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        failure TEXT,
        duration_ms INTEGER NOT NULL
      )
    `);
    sql.exec("CREATE INDEX llm_calls_at ON llm_calls (at)");
    sql.exec(`
      CREATE TABLE control_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        paused INTEGER NOT NULL CHECK (paused IN (0, 1)),
        changed_at INTEGER
      )
    `);
    sql.exec("INSERT INTO control_state (id, paused, changed_at) VALUES (1, 0, NULL)");
    sql.exec(`
      CREATE TABLE control_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at INTEGER NOT NULL,
        action TEXT NOT NULL CHECK (action IN ('pause', 'resume'))
      )
    `);
  },
};
