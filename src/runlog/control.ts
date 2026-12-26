import { logEvent } from "../log";
import { toIso } from "./time";

export type PauseState = {
  paused: boolean;
  /** 最後に切り替えた時刻。一度も切り替えていなければ null。 */
  changedAt: string | null;
};

/**
 * 停止中かどうか。巡回の外から動く処理（承認の受け口など）は、外へ何かする前にこれを確かめる。
 * 状態は Agent の SQLite にあり、再起動しても保たれる。
 */
export function isPaused(sql: SqlStorage): boolean {
  return readPauseState(sql).paused;
}

export function readPauseState(sql: SqlStorage): PauseState {
  const row = sql
    .exec<{ paused: number; changed_at: number | null }>(
      "SELECT paused, changed_at FROM control_state WHERE id = 1",
    )
    .one();
  return {
    paused: row.paused === 1,
    changedAt: row.changed_at === null ? null : toIso(row.changed_at),
  };
}

/**
 * 停止・再開を切り替える。実際に変わったときだけ、記録（control_events）とログを残す。
 * 同じ状態への要求は何も書かない（繰り返し呼んでも増えない）。
 */
export function setPaused(sql: SqlStorage, paused: boolean, nowMs: number): PauseState {
  const changed = sql.exec(
    "UPDATE control_state SET paused = ?, changed_at = ? WHERE id = 1 AND paused != ?",
    paused ? 1 : 0,
    nowMs,
    paused ? 1 : 0,
  ).rowsWritten;
  if (changed > 0) {
    const action = paused ? "pause" : "resume";
    sql.exec("INSERT INTO control_events (at, action) VALUES (?, ?)", nowMs, action);
    logEvent("control", { action, at: toIso(nowMs) });
  }
  return readPauseState(sql);
}
