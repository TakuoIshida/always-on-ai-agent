import { LLM_PROVIDER_NAMES } from "../llm/types";
import { llmEstimate, runlogConfig } from "./config";
import { jstDay, jstDayStartMs } from "./time";

/** `generateJson` の結果の `attempts` の 1 件と同じ形。プロンプトと応答は受け取らない。 */
export type LlmCallInput = {
  provider: string;
  model: string;
  /** 成功なら null。 */
  failure: string | null;
  durationMs: number;
};

const FAILURE_KINDS: ReadonlySet<string> = new Set([
  "rate_limit",
  "provider_error",
  "timeout",
  "invalid_response",
  "empty_response",
  "truncated",
  "not_configured",
  "config",
]);
const PROVIDERS: ReadonlySet<string> = new Set(LLM_PROVIDER_NAMES);
const MODEL_ID = /^[@A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

/**
 * LLM の呼び出しを 1 回につき 1 行残す。`generateJson` の結果の `attempts` をそのまま渡す。
 *
 *   const result = await generateJson(env, request);
 *   recordLlmCalls(storage.sql, result.attempts, Date.now());
 *
 * 決まった形でない値は "unknown" に置き換える（本文が紛れ込んでも残さない）。
 */
export function recordLlmCalls(
  sql: SqlStorage,
  attempts: readonly LlmCallInput[],
  nowMs: number,
): void {
  for (const attempt of attempts) {
    sql.exec(
      "INSERT INTO llm_calls (at, day, provider, model, failure, duration_ms) VALUES (?, ?, ?, ?, ?, ?)",
      nowMs,
      jstDay(nowMs),
      PROVIDERS.has(attempt.provider) ? attempt.provider : "unknown",
      MODEL_ID.test(attempt.model) ? attempt.model : "unknown",
      attempt.failure === null
        ? null
        : FAILURE_KINDS.has(attempt.failure)
          ? attempt.failure
          : "unknown",
      Number.isFinite(attempt.durationMs) ? Math.max(0, Math.round(attempt.durationMs)) : 0,
    );
  }
}

export type LlmProviderDay = {
  provider: string;
  /** 実際に送った回数（ok + failed）。 */
  calls: number;
  ok: number;
  failed: number;
  /** キーかモデルが無く、送らなかった回数（使用量に数えない）。 */
  notSent: number;
  /** 失敗の種類ごとの数。 */
  failures: Record<string, number>;
  models: string[];
  /** 使用量の目安（回数 × 見積もり）。単価を知らないモデルが混ざると used と ratio は null。 */
  estimate: {
    unit: "neurons" | "requests";
    used: number | null;
    freeLimit: number;
    ratio: number | null;
  } | null;
};

export type LlmDay = { day: string; providers: LlmProviderDay[] };

/** 1 回あたりの Neurons の見積もり。単価を知らないモデルは null。 */
export function neuronsPerCall(model: string): number | null {
  const rate = llmEstimate.neuronsPerMillionTokens[model];
  if (!rate) return null;
  const { input, output } = llmEstimate.tokensPerCall;
  return (input * rate.input + output * rate.output) / 1_000_000;
}

/** 日本時間の 1 日ごと・提供元ごとの集計（新しい日が先）。呼び出しの無い日は出さない。 */
export function summarizeLlmCalls(
  sql: SqlStorage,
  nowMs: number,
  days: number = runlogConfig.llmDays,
): LlmDay[] {
  const fromMs = jstDayStartMs(nowMs) - (days - 1) * 24 * 60 * 60 * 1000;
  const rows = sql
    .exec<{ day: string; provider: string; model: string; failure: string | null; n: number }>(
      `SELECT day, provider, model, failure, count(*) AS n FROM llm_calls
       WHERE at >= ? GROUP BY day, provider, model, failure ORDER BY day DESC, provider, model`,
      fromMs,
    )
    .toArray();

  const byDay = new Map<string, Map<string, LlmProviderDay & { neurons: number | null }>>();
  for (const row of rows) {
    let providers = byDay.get(row.day);
    if (!providers) {
      providers = new Map();
      byDay.set(row.day, providers);
    }
    let entry = providers.get(row.provider);
    if (!entry) {
      entry = {
        provider: row.provider,
        calls: 0,
        ok: 0,
        failed: 0,
        notSent: 0,
        failures: {},
        models: [],
        estimate: null,
        neurons: 0,
      };
      providers.set(row.provider, entry);
    }
    if (!entry.models.includes(row.model)) entry.models.push(row.model);
    if (row.failure !== null) {
      entry.failures[row.failure] = (entry.failures[row.failure] ?? 0) + row.n;
    }
    if (row.failure === "not_configured" || row.failure === "config") {
      entry.notSent += row.n;
      continue;
    }
    entry.calls += row.n;
    if (row.failure === null) entry.ok += row.n;
    else entry.failed += row.n;
    const perCall = neuronsPerCall(row.model);
    entry.neurons =
      entry.neurons === null || perCall === null ? null : entry.neurons + row.n * perCall;
  }

  return [...byDay].map(([day, providers]) => ({
    day,
    providers: [...providers.values()].map(({ neurons, ...entry }) => {
      const free = llmEstimate.freePerDay[entry.provider];
      if (!free) return entry;
      const used =
        free.unit === "requests" ? entry.calls : neurons === null ? null : round(neurons, 1);
      return {
        ...entry,
        estimate: {
          unit: free.unit,
          used,
          freeLimit: free.limit,
          ratio: used === null ? null : round(used / free.limit, 4),
        },
      };
    }),
  }));
}

function round(value: number, digits: number): number {
  const scale = 10 ** digits;
  return Math.round(value * scale) / scale;
}
