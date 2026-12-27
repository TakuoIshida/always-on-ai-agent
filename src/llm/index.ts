import { logEvent } from "../log";
import { type LlmConfig, readLlmConfig } from "./config";
import { parseJsonStrict } from "./json";
import { callOpenRouter } from "./openrouter";
import type {
  LlmAttempt,
  LlmEnv,
  LlmFailureKind,
  LlmProviderName,
  LlmRequest,
  LlmResult,
  ProviderOutcome,
} from "./types";
import { callWorkersAi } from "./workers-ai";

export type { LlmConfig } from "./config";
export type * from "./types";

/**
 * 次の提供元に切り替える失敗。
 * invalid_response では切り替えない。OpenRouter の無料枠は 50 回/日で、
 * 形の崩れた応答のたびに使うと半日で尽きる。次の巡回で試し直す。
 * empty_response（中身が null・空）と truncated（出力切れ）は切り替える。
 * 答えそのものが無いので、同じ提供元を次の巡回で試しても同じになりやすい。
 */
const SWITCH_ON: ReadonlySet<LlmFailureKind> = new Set<LlmFailureKind>([
  "rate_limit",
  "provider_error",
  "timeout",
  "not_configured",
  "empty_response",
  "truncated",
]);

/** 提供元の側の失敗（枠切れ・障害・時間切れ）。入力を変えなくても、待てば直りうる。 */
const OUTAGE: ReadonlySet<LlmFailureKind> = new Set<LlmFailureKind>([
  "rate_limit",
  "provider_error",
  "timeout",
]);

/** 「使えなかった」に数える失敗。未設定の提供元は、呼べないので使えないのと同じ。 */
const UNAVAILABLE: ReadonlySet<LlmFailureKind> = new Set<LlmFailureKind>([
  ...OUTAGE,
  "not_configured",
]);

/**
 * 「どの提供元も使えなかった」失敗か。入力が原因の失敗と分けるために使う。
 * - 試した提供元がすべて、枠切れ・障害・時間切れ・未設定で終わり、
 * - そのうち 1 つ以上が、実際に呼んで枠切れ・障害・時間切れだった。
 * 応答が返った提供元が 1 つでもあれば（形の崩れ・空・出力切れ）、入力が原因の失敗として扱う。
 * 設定が読めない（config）・どこも設定していない（not_configured だけ）は、待っても直らないので含めない。
 */
export function isLlmUnavailable(result: Pick<LlmResult<unknown>, "ok" | "attempts">): boolean {
  if (result.ok) return false;
  const failures = result.attempts.map((entry) => entry.failure);
  return (
    failures.every((failure) => failure !== null && UNAVAILABLE.has(failure)) &&
    failures.some((failure) => failure !== null && OUTAGE.has(failure))
  );
}

/**
 * LLM を呼び、検証済みの値か、失敗（種類つき）を返す。例外は投げない。
 * 提供元とモデルは `wrangler.jsonc` の vars で決まる。呼び出し側は意識しない。
 * 失敗しても通知はしない。構造化ログを 1 行出すだけ。
 */
export async function generateJson<T>(env: LlmEnv, request: LlmRequest<T>): Promise<LlmResult<T>> {
  const config = readLlmConfig(env);
  if (config === null) {
    return finish({ ok: false, failure: "config", attempts: [] });
  }
  return generateJsonWith(env, config, request);
}

/** 設定を直に渡す版。複数のモデルを比べるときに使う。 */
export async function generateJsonWith<T>(
  env: Pick<LlmEnv, "AI" | "OPENROUTER_API_KEY">,
  config: LlmConfig,
  request: LlmRequest<T>,
): Promise<LlmResult<T>> {
  const attempts: LlmAttempt[] = [];
  let failure: LlmFailureKind = "config";

  for (const provider of config.providers) {
    const model = config.models[provider];
    const startedAt = Date.now();
    const outcome = await attempt(env, provider, model, config, request);
    const durationMs = Date.now() - startedAt;

    if (outcome.ok) {
      attempts.push({ provider, model, failure: null, durationMs });
      return finish({ ok: true, value: outcome.value, provider, model, attempts });
    }
    failure = outcome.failure;
    attempts.push({ provider, model, failure, durationMs });
    if (!SWITCH_ON.has(failure)) {
      break;
    }
  }
  return finish({ ok: false, failure, attempts });
}

type AttemptOutcome<T> = { ok: true; value: T } | { ok: false; failure: LlmFailureKind };

async function attempt<T>(
  env: Pick<LlmEnv, "AI" | "OPENROUTER_API_KEY">,
  provider: LlmProviderName,
  model: string,
  config: LlmConfig,
  request: LlmRequest<T>,
): Promise<AttemptOutcome<T>> {
  const apiKey = env.OPENROUTER_API_KEY ?? "";
  if (model === "" || (provider === "openrouter" && apiKey === "")) {
    return { ok: false, failure: "not_configured" };
  }

  const outcome = await withTimeout(config.timeoutMs, (signal) =>
    provider === "workers-ai"
      ? callWorkersAi(env.AI, model, request.prompt, signal, request.options)
      : callOpenRouter(
          apiKey,
          model,
          request.prompt,
          signal,
          request.options,
          config.openRouterReasoning ?? "omit",
        ),
  );
  if (!outcome.ok) {
    return outcome;
  }

  let value: unknown = outcome.content;
  if (typeof value === "string") {
    const parsed = parseJsonStrict(value);
    if (!parsed.ok) {
      return { ok: false, failure: "invalid_response" };
    }
    value = parsed.value;
  }
  try {
    const validated = request.validate(value);
    return validated.ok ? validated : { ok: false, failure: "invalid_response" };
  } catch {
    return { ok: false, failure: "invalid_response" };
  }
}

/** 時間切れで signal を中断し、呼び出しが戻らなくても timeout を返す。 */
async function withTimeout(
  timeoutMs: number,
  run: (signal: AbortSignal) => Promise<ProviderOutcome>,
): Promise<ProviderOutcome> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<ProviderOutcome>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve({ ok: false, failure: "timeout" });
    }, timeoutMs);
  });
  const call = run(controller.signal).catch((): ProviderOutcome => ({
    ok: false,
    failure: "provider_error",
  }));
  try {
    return await Promise.race([call, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

/** ログを 1 行出して、結果をそのまま返す。プロンプト・応答の本文・キーは出さない。 */
function finish<T>(result: LlmResult<T>): LlmResult<T> {
  const last = result.attempts.at(-1);
  logEvent("llm", {
    ok: result.ok,
    provider: last?.provider ?? null,
    model: last?.model ?? null,
    failure: result.ok ? null : result.failure,
    durationMs: result.attempts.reduce((sum, entry) => sum + entry.durationMs, 0),
    attempts: result.attempts,
  });
  return result;
}
