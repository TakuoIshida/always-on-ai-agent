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
 */
const SWITCH_ON: ReadonlySet<LlmFailureKind> = new Set<LlmFailureKind>([
  "rate_limit",
  "provider_error",
  "timeout",
  "not_configured",
]);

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
