import { toMessages } from "./messages";
import type { LlmFailureKind, LlmOptions, LlmPrompt, ProviderOutcome } from "./types";
import { readChatContent } from "./workers-ai";

export const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";

function failureForStatus(status: number): LlmFailureKind {
  if (status === 429) {
    return "rate_limit";
  }
  if (status === 408) {
    return "timeout";
  }
  return "provider_error";
}

/**
 * OpenRouter を 1 回呼ぶ。例外は投げずに、失敗の種類で返す。
 *
 * `provider.data_collection: "deny"` は常に付ける（設定で外せない）。
 * 入力を保存・学習に使う提供元には回されず、条件に合う提供元が無ければ
 * OpenRouter がエラーを返す（503）。
 * https://openrouter.ai/docs/guides/routing/provider-selection
 */
export async function callOpenRouter(
  apiKey: string,
  model: string,
  prompt: LlmPrompt,
  signal: AbortSignal,
  options: LlmOptions = {},
): Promise<ProviderOutcome> {
  let response: Response;
  let body: unknown;
  try {
    response = await fetch(OPENROUTER_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        messages: toMessages(prompt),
        response_format: { type: "json_object" },
        provider: { data_collection: "deny" },
        ...openRouterOptions(options),
      }),
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      return { ok: false, failure: failureForStatus(response.status) };
    }
    body = await response.json();
  } catch {
    return { ok: false, failure: signal.aborted ? "timeout" : "provider_error" };
  }

  // 提供元が受け付けたあとの失敗は、200 のまま本文の error で返る。
  // https://openrouter.ai/docs/api/reference/errors-and-debugging
  const error = topLevelError(body) ?? firstChoiceError(body);
  if (error !== undefined) {
    return { ok: false, failure: failureForStatus(error) };
  }
  return readChatContent(body);
}

/**
 * 呼び出しごとの調整を、OpenRouter の項目名にする。
 * - 出力の上限: `max_tokens`（思考の分も含む）
 * - 思考: `reasoning.enabled`
 * https://openrouter.ai/docs/api/reference/parameters
 * https://openrouter.ai/docs/guides/best-practices/reasoning-tokens
 */
function openRouterOptions(options: LlmOptions): Record<string, unknown> {
  return {
    ...(options.maxOutputTokens === undefined ? {} : { max_tokens: options.maxOutputTokens }),
    ...(options.thinking === undefined ? {} : { reasoning: { enabled: options.thinking } }),
    ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
  };
}

function errorCode(value: unknown): number | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const code = (value as { code?: unknown }).code;
  return typeof code === "number" ? code : 0;
}

function topLevelError(body: unknown): number | undefined {
  return errorCode((body as { error?: unknown } | null)?.error);
}

function firstChoiceError(body: unknown): number | undefined {
  const choices = (body as { choices?: unknown } | null)?.choices;
  if (!Array.isArray(choices)) {
    return undefined;
  }
  return errorCode((choices[0] as { error?: unknown } | undefined)?.error);
}
