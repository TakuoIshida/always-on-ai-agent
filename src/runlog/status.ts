import { PATROL_INTERVAL_SECONDS } from "../patrol/run";
import { llmEstimate, runlogConfig } from "./config";
import { type PauseState, readPauseState } from "./control";
import { type LlmDay, summarizeLlmCalls } from "./llm";
import type { StepRecord } from "./patrol";
import { toIso } from "./time";

export type StatusReport = {
  generatedAt: string;
  /** 停止中かどうか。 */
  pause: PauseState;
  /** 直近の停止・再開（新しい順、10 件まで）。 */
  controlEvents: { at: string; action: string }[];
  patrols: {
    /** 集計した期間。記録が 7 日より新しく始まったときは、最初の記録から。 */
    window: { from: string; to: string };
    expectedIntervalSeconds: number;
    /** 期間内に始まった巡回の数（停止中の行も含む）。 */
    total: number;
    ok: number;
    failed: number;
    /** 終了が書かれないまま落ちた巡回。 */
    aborted: number;
    /** 停止中だった巡回（成功率に数えない）。 */
    paused: number;
    /** いま動いている巡回（成功率に数えない）。 */
    running: number;
    /** ok ÷（ok + failed + aborted）。対象が無ければ null。 */
    successRate: number | null;
    /** 開始と開始の間でいちばん長い空白。期間の両端（期間の始まり→最初、最後→いま）も数える。 */
    longestGap: { ms: number; minutes: number; from: string; to: string };
    lastStartedAt: string | null;
    /** 失敗した step と例外の種類ごとの数。 */
    failures: { step: string; error: string; count: number }[];
    /**
     * 直近 24 時間の巡回が変えた、表の行数（追加・更新・削除。step ごとの rowsChanged の合計）。
     * 書き込み枠（10 万行/日）の使いすぎに気づくための目安。課金の行数ではない:
     * 索引の行、巡回の記録そのもの、巡回の外（通知の callback・承認・管理）の書き込みを含まない。
     */
    writes: {
      window: { from: string; to: string };
      /** 行数を記録した巡回の数（停止中の巡回と、記録の無い古い行は数えない）。 */
      runs: number;
      rowsChanged: number;
      /** 巡回 1 回でいちばん多かった行数。 */
      maxPerRun: number;
    };
  };
  llm: {
    /** 見積もりの前提。実測ではない。 */
    estimateBasis: { tokensPerCall: { input: number; output: number }; note: string };
    days: LlmDay[];
  };
};

type RunRow = {
  started_at: number;
  finished_at: number | null;
  outcome: string | null;
  steps: string | null;
};

/**
 * 直近 7 日の巡回の成功率・いちばん長い空白時間・停止中かどうか・LLM の日別の集計。
 * 返すのは数・時刻・step の名前・例外の種類だけ。payload・予定名・トークンは読まない。
 */
export function buildStatus(sql: SqlStorage, nowMs: number): StatusReport {
  const oldest = sql
    .exec<{ at: number | null }>("SELECT min(started_at) AS at FROM patrol_runs")
    .one().at;
  const windowStart = nowMs - runlogConfig.statusWindowMs;
  // 記録を始めて 7 日たっていない間は、最初の記録から数える（始める前を空白にしない）。
  const fromMs = oldest === null ? windowStart : Math.min(nowMs, Math.max(windowStart, oldest));
  const rows = sql
    .exec<RunRow>(
      `SELECT started_at, finished_at, outcome, steps FROM patrol_runs
       WHERE started_at >= ? AND started_at <= ? ORDER BY started_at, id`,
      fromMs,
      nowMs,
    )
    .toArray();

  const counts = { ok: 0, failed: 0, aborted: 0, paused: 0, running: 0 };
  const failures = new Map<string, { step: string; error: string; count: number }>();
  const writesFromMs = Math.max(fromMs, nowMs - runlogConfig.writesWindowMs);
  const writes = { runs: 0, rowsChanged: 0, maxPerRun: 0 };
  let gap = { ms: 0, from: fromMs, to: fromMs };
  let previous = fromMs;
  const edge = (to: number) => {
    if (to - previous > gap.ms) gap = { ms: to - previous, from: previous, to };
    previous = to;
  };

  for (const row of rows) {
    edge(row.started_at);
    if (row.finished_at === null) {
      if (nowMs - row.started_at > runlogConfig.staleRunMs) counts.aborted += 1;
      else counts.running += 1;
      continue;
    }
    if (row.outcome === "ok") counts.ok += 1;
    else if (row.outcome === "paused") counts.paused += 1;
    else counts.failed += 1;
    const steps = parseSteps(row.steps);
    if (row.started_at >= writesFromMs) {
      const changed = steps
        .map((step) => step.rowsChanged)
        .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
      if (changed.length > 0) {
        const total = changed.reduce((sum, value) => sum + value, 0);
        writes.runs += 1;
        writes.rowsChanged += total;
        writes.maxPerRun = Math.max(writes.maxPerRun, total);
      }
    }
    for (const step of steps) {
      if (step.status !== "failed") continue;
      const key = `${step.step}\n${step.error ?? ""}`;
      const entry = failures.get(key) ?? { step: step.step, error: step.error ?? "", count: 0 };
      entry.count += 1;
      failures.set(key, entry);
    }
  }
  edge(nowMs);

  const judged = counts.ok + counts.failed + counts.aborted;
  const events = sql
    .exec<{ at: number; action: string }>(
      "SELECT at, action FROM control_events ORDER BY id DESC LIMIT 10",
    )
    .toArray();

  return {
    generatedAt: toIso(nowMs),
    pause: readPauseState(sql),
    controlEvents: events.map((event) => ({ at: toIso(event.at), action: event.action })),
    patrols: {
      window: { from: toIso(fromMs), to: toIso(nowMs) },
      expectedIntervalSeconds: PATROL_INTERVAL_SECONDS,
      total: rows.length,
      ...counts,
      successRate: judged === 0 ? null : Math.round((counts.ok / judged) * 10_000) / 10_000,
      longestGap: {
        ms: gap.ms,
        minutes: Math.round(gap.ms / 6000) / 10,
        from: toIso(gap.from),
        to: toIso(gap.to),
      },
      lastStartedAt: rows.length === 0 ? null : toIso(rows[rows.length - 1]!.started_at),
      failures: [...failures.values()],
      writes: { window: { from: toIso(writesFromMs), to: toIso(nowMs) }, ...writes },
    },
    llm: {
      estimateBasis: {
        tokensPerCall: llmEstimate.tokensPerCall,
        note: "estimate = calls x per-call estimate; not measured",
      },
      days: summarizeLlmCalls(sql, nowMs),
    },
  };
}

function parseSteps(json: string | null): StepRecord[] {
  if (json === null) return [];
  try {
    const value: unknown = JSON.parse(json);
    return Array.isArray(value) ? (value as StepRecord[]) : [];
  } catch {
    return [];
  }
}
