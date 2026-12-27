import { safeErrorName } from "../inbox/step";
import { logEvent } from "../log";
import { type PatrolContext, type PatrolStep, runPatrol } from "../patrol/run";
import { runlogConfig } from "./config";
import { isPaused } from "./control";

export type RunOutcome = "ok" | "failed" | "paused";

/** step 1 つの結果。error は例外の種類だけ（本文は持たない）。 */
export type StepRecord = {
  step: string;
  status: "ok" | "failed" | "skipped";
  error?: string;
  durationMs: number;
  /**
   * この step の間に、表の行が何行変わったか（追加・更新・削除。SQLite の total_changes() の差）。
   * 索引の行は数えない。課金の行数（索引を含む）は、これより多い。
   * step が待っている間に動いたほかの処理（通知の callback・承認）の分も入る。
   */
  rowsChanged?: number;
};

/** この接続で、表の行が変わった数の累計。行を読まない。接続を開き直すと 0 に戻るので、差だけを使う。 */
function totalChanges(sql: SqlStorage): number {
  return sql.exec<{ n: number }>("SELECT total_changes() AS n").one().n;
}

/** 巡回の開始を 1 行入れ、その ID を返す。並行する巡回は、それぞれ別の行になる。 */
export function startRun(sql: SqlStorage, nowMs: number): number {
  return sql
    .exec<{ id: number }>("INSERT INTO patrol_runs (started_at) VALUES (?) RETURNING id", nowMs)
    .one().id;
}

/** 巡回の終了と結果を書く。すでに終了が書かれた行は変えない。 */
export function finishRun(
  sql: SqlStorage,
  id: number,
  nowMs: number,
  outcome: RunOutcome,
  steps: readonly StepRecord[],
): void {
  sql.exec(
    "UPDATE patrol_runs SET finished_at = ?, outcome = ?, steps = ? WHERE id = ? AND finished_at IS NULL",
    nowMs,
    outcome,
    JSON.stringify(steps),
    id,
  );
}

/** 停止中に来た巡回を 1 行で残す（何も動かしていない。空白時間と区別するため）。 */
export function recordPausedRun(sql: SqlStorage, nowMs: number): void {
  sql.exec(
    "INSERT INTO patrol_runs (started_at, finished_at, outcome, steps) VALUES (?, ?, 'paused', '[]')",
    nowMs,
    nowMs,
  );
}

/**
 * 保存期間より古い記録を消す。古い順に、表ごとに上限まで（runlogConfig.pruneLimits）。
 * 残りは次の巡回で消す。
 */
export function pruneRunlog(
  sql: SqlStorage,
  nowMs: number,
  retentionMs: number = runlogConfig.retentionMs,
  limits: {
    patrolRuns: number;
    llmCalls: number;
    controlEvents: number;
  } = runlogConfig.pruneLimits,
): void {
  const before = nowMs - retentionMs;
  sql.exec(
    `DELETE FROM patrol_runs WHERE id IN (
       SELECT id FROM patrol_runs WHERE started_at < ? ORDER BY started_at LIMIT ?)`,
    before,
    limits.patrolRuns,
  );
  sql.exec(
    `DELETE FROM llm_calls WHERE id IN (
       SELECT id FROM llm_calls WHERE at < ? ORDER BY at LIMIT ?)`,
    before,
    limits.llmCalls,
  );
  // 索引は無い。停止・再開は人の操作で、行は数えるほどしか無い。ID の順は、時刻の順と同じ。
  sql.exec(
    `DELETE FROM control_events WHERE id IN (
       SELECT id FROM control_events WHERE at < ? ORDER BY id LIMIT ?)`,
    before,
    limits.controlEvents,
  );
}

/**
 * 巡回を 1 回行い、開始・終了・結果・step ごとの成否を残す。
 * - 停止中なら step を 1 つも呼ばず、「停止中」の行だけを残す。
 * - 巡回の途中で停止されたら、残りの step を呼ばない（skipped）。
 * - 途中で isolate が落ちると、終了の無い行が残る（集計で「途中で落ちた」と数える）。
 */
export async function runRecordedPatrol(
  context: PatrolContext,
  steps: readonly PatrolStep[],
): Promise<void> {
  const sql = context.storage.sql;
  const startedMs = context.now.getTime();

  if (isPaused(sql)) {
    recordPausedRun(sql, startedMs);
    pruneRunlog(sql, startedMs);
    logEvent("patrol", {
      at: context.now.toISOString(),
      steps: 0,
      failed: [],
      durationMs: 0,
      paused: true,
    });
    return;
  }

  const runId = startRun(sql, startedMs);
  const records: StepRecord[] = [];
  const recorded = steps.map((step): PatrolStep => ({
    name: step.name,
    async run(stepContext) {
      if (isPaused(sql)) {
        records.push({ step: step.name, status: "skipped", durationMs: 0 });
        return;
      }
      const stepStartedMs = Date.now();
      const changesBefore = totalChanges(sql);
      try {
        await step.run(stepContext);
        records.push({
          step: step.name,
          status: "ok",
          durationMs: Date.now() - stepStartedMs,
          rowsChanged: totalChanges(sql) - changesBefore,
        });
      } catch (error) {
        records.push({
          step: step.name,
          status: "failed",
          error: safeErrorName(error),
          durationMs: Date.now() - stepStartedMs,
          rowsChanged: totalChanges(sql) - changesBefore,
        });
        throw error;
      }
    },
  }));

  await runPatrol(context, recorded);

  const outcome: RunOutcome = records.some((record) => record.status === "failed")
    ? "failed"
    : records.some((record) => record.status === "skipped")
      ? "paused"
      : "ok";
  const finishedMs = Date.now();
  finishRun(sql, runId, finishedMs, outcome, records);
  pruneRunlog(sql, finishedMs);
}
