import { LLM_PROVIDER_NAMES, type LlmEnv, type LlmProviderName } from "./types";

export type LlmConfig = {
  /** 試す順。 */
  providers: LlmProviderName[];
  /** 提供元ごとのモデル ID。空なら、その提供元は呼ばない。 */
  models: Record<LlmProviderName, string>;
  /** 提供元 1 つあたりの時間切れ。 */
  timeoutMs: number;
  /**
   * OpenRouter に思考の指定（`reasoning`）を送るか。指定が無ければ "omit"（送らない）。
   * 根拠は docs/llm.md の「OpenRouter と思考の指定」。
   */
  openRouterReasoning?: OpenRouterReasoning;
};

export const OPENROUTER_REASONING = ["omit", "send"] as const;
export type OpenRouterReasoning = (typeof OPENROUTER_REASONING)[number];

/**
 * 時間切れの上限（秒）。巡回のアラームは 1 回 15 分までで、提供元は 2 つある。
 * 上限が無いと、大きすぎる値で setTimeout があふれ、すぐ時間切れになる。
 */
export const MAX_TIMEOUT_SECONDS = 600;

function isProviderName(value: string): value is LlmProviderName {
  return (LLM_PROVIDER_NAMES as readonly string[]).includes(value);
}

/**
 * vars から設定を読む。読めなければ null。
 * 知らない提供元の名前や、順番の指定なしを既定値で埋めない
 * （意図しない送信先に予定名を送らないため）。
 */
export function readLlmConfig(env: LlmEnv): LlmConfig | null {
  const names = (env.LLM_PROVIDERS ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "");
  if (names.length === 0 || new Set(names).size !== names.length) {
    return null;
  }
  const providers: LlmProviderName[] = [];
  for (const name of names) {
    if (!isProviderName(name)) {
      return null;
    }
    providers.push(name);
  }

  const timeoutSeconds = Number(env.LLM_TIMEOUT_SECONDS);
  if (
    !Number.isFinite(timeoutSeconds) ||
    timeoutSeconds <= 0 ||
    timeoutSeconds > MAX_TIMEOUT_SECONDS
  ) {
    return null;
  }

  const reasoning = (env.LLM_OPENROUTER_REASONING ?? "").trim() || "omit";
  const openRouterReasoning = OPENROUTER_REASONING.find((name) => name === reasoning);
  if (openRouterReasoning === undefined) {
    return null;
  }

  return {
    providers,
    models: {
      "workers-ai": (env.LLM_WORKERS_AI_MODEL ?? "").trim(),
      openrouter: (env.LLM_OPENROUTER_MODEL ?? "").trim(),
    },
    timeoutMs: timeoutSeconds * 1000,
    openRouterReasoning,
  };
}
