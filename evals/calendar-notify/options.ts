import {
  MAX_TIMEOUT_SECONDS,
  OPENROUTER_REASONING,
  type OpenRouterReasoning,
} from "../../src/llm/config";
import { LLM_PROVIDER_NAMES, type LlmProviderName } from "../../src/llm/types";

/** `pnpm eval` の設定。環境変数から読む（名前は README の「実際のモデルで流す」）。 */
export type EvalOptions = {
  provider: LlmProviderName;
  model: string;
  timeoutSeconds: number;
  /** 思考を使うか。null なら本番の設定（src/judge/types.ts の judgeLlmOptions）のまま。 */
  thinking: boolean | null;
  /** 出力の上限（トークン）。null なら本番の設定のまま。 */
  maxOutputTokens: number | null;
  /** OpenRouter に思考の指定を送るか。既定は本番と同じ "omit"。 */
  openRouterReasoning: OpenRouterReasoning;
  /** 例題と例題の間に待つ時間（ミリ秒）。 */
  delayMs: number;
  /** 結果を results/ に保存するか。 */
  save: boolean;
  /** 実際の LLM に接続せず、正解をそのまま返す偽物で通す（コマンドと表の確認用）。 */
  dryRun: boolean;
  /** 保存するファイル名に付ける目印（プロンプトの案の名前など）。 */
  label: string | null;
  credentials:
    | { provider: "workers-ai"; accountId: string; apiToken: string }
    | { provider: "openrouter"; apiKey: string }
    | null;
};

export type EvalOptionsResult =
  | { ok: true; options: EvalOptions }
  /** 読めなかった環境変数の名前と理由。値は入れない。 */
  | { ok: false; errors: string[] };

/** 既定のモデル。wrangler.jsonc の vars と同じ（test/judge-eval.test.ts で一致を確かめる）。 */
export const DEFAULT_EVAL_MODELS: Record<LlmProviderName, string> = {
  "workers-ai": "@cf/google/gemma-4-26b-a4b-it",
  openrouter: "google/gemma-4-26b-a4b-it:free",
};

/**
 * OpenRouter の無料モデルは 20 回/分（docs/llm.md）。3.1 秒あければ超えない。
 * Workers AI は待たない。
 */
const DEFAULT_DELAY_MS: Record<LlmProviderName, number> = { "workers-ai": 0, openrouter: 3100 };

const MODEL_ID = /^[@A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const LABEL = /^[a-z0-9][a-z0-9-]{0,31}$/;

type EnvVars = Readonly<Record<string, string | undefined>>;

function filled(env: EnvVars, name: string): string | null {
  const value = (env[name] ?? "").trim();
  return value === "" ? null : value;
}

function flag(env: EnvVars, name: string, errors: string[]): boolean {
  const value = filled(env, name);
  if (value === null || value === "0") return false;
  if (value === "1") return true;
  errors.push(`${name} は 1 か 0`);
  return false;
}

function integer(
  env: EnvVars,
  name: string,
  range: { min: number; max: number },
  errors: string[],
): number | null {
  const value = filled(env, name);
  if (value === null) return null;
  const parsed = Number(value);
  if (!/^\d{1,7}$/.test(value) || parsed < range.min || parsed > range.max) {
    errors.push(`${name} は ${range.min}〜${range.max} の整数`);
    return null;
  }
  return parsed;
}

/** 環境変数を読む。読めない値を既定値で埋めない（意図しないモデルに流さないため）。 */
export function parseEvalOptions(env: EnvVars): EvalOptionsResult {
  const errors: string[] = [];

  const providerName = filled(env, "EVAL_PROVIDER") ?? "workers-ai";
  const provider = LLM_PROVIDER_NAMES.find((name) => name === providerName);
  if (provider === undefined) {
    return { ok: false, errors: [`EVAL_PROVIDER は ${LLM_PROVIDER_NAMES.join(" か ")}`] };
  }

  const model = filled(env, "EVAL_MODEL") ?? DEFAULT_EVAL_MODELS[provider];
  if (!MODEL_ID.test(model)) errors.push("EVAL_MODEL がモデル ID の形でない");

  const thinkingText = filled(env, "EVAL_THINKING");
  if (thinkingText !== null && thinkingText !== "on" && thinkingText !== "off") {
    errors.push("EVAL_THINKING は on か off");
  }
  const label = filled(env, "EVAL_LABEL");
  if (label !== null && !LABEL.test(label)) {
    errors.push("EVAL_LABEL は英小文字・数字・ハイフンで 32 文字まで");
  }

  const reasoningText = filled(env, "EVAL_OPENROUTER_REASONING") ?? "omit";
  const openRouterReasoning = OPENROUTER_REASONING.find((name) => name === reasoningText);
  if (openRouterReasoning === undefined) {
    errors.push(`EVAL_OPENROUTER_REASONING は ${OPENROUTER_REASONING.join(" か ")}`);
  }

  const timeoutSeconds = integer(
    env,
    "EVAL_TIMEOUT_SECONDS",
    { min: 1, max: MAX_TIMEOUT_SECONDS },
    errors,
  );
  const maxOutputTokens = integer(env, "EVAL_MAX_OUTPUT_TOKENS", { min: 1, max: 8192 }, errors);
  const delayMs = integer(env, "EVAL_DELAY_MS", { min: 0, max: 60_000 }, errors);
  const save = flag(env, "EVAL_SAVE", errors);
  const dryRun = flag(env, "EVAL_DRY_RUN", errors);

  let credentials: EvalOptions["credentials"] = null;
  if (!dryRun) {
    if (provider === "workers-ai") {
      const accountId = filled(env, "CLOUDFLARE_ACCOUNT_ID");
      const apiToken = filled(env, "CLOUDFLARE_API_TOKEN");
      if (accountId === null) errors.push("CLOUDFLARE_ACCOUNT_ID が無い");
      else if (!/^[0-9a-f]{32}$/i.test(accountId)) {
        errors.push("CLOUDFLARE_ACCOUNT_ID がアカウント ID の形でない");
      }
      if (apiToken === null) errors.push("CLOUDFLARE_API_TOKEN が無い");
      if (accountId !== null && apiToken !== null) {
        credentials = { provider, accountId, apiToken };
      }
    } else {
      const apiKey = filled(env, "OPENROUTER_API_KEY");
      if (apiKey === null) errors.push("OPENROUTER_API_KEY が無い");
      else credentials = { provider, apiKey };
    }
  }

  if (errors.length > 0 || openRouterReasoning === undefined) return { ok: false, errors };
  return {
    ok: true,
    options: {
      provider,
      model,
      timeoutSeconds: timeoutSeconds ?? 30,
      thinking: thinkingText === null ? null : thinkingText === "on",
      maxOutputTokens,
      openRouterReasoning,
      delayMs: delayMs ?? DEFAULT_DELAY_MS[provider],
      save,
      dryRun,
      label,
      credentials,
    },
  };
}
