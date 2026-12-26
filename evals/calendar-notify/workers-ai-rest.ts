import type { LlmAiBinding } from "../../src/llm/types";

export const CLOUDFLARE_API = "https://api.cloudflare.com/client/v4";

/** 1 回の呼び出しで使ったトークン数（応答の `usage`）。 */
export type TokenUsage = { promptTokens: number; completionTokens: number };

function readUsage(result: unknown): TokenUsage | null {
  const usage = (result as { usage?: unknown } | null)?.usage as
    | { prompt_tokens?: unknown; completion_tokens?: unknown }
    | undefined;
  if (typeof usage?.prompt_tokens !== "number" || typeof usage.completion_tokens !== "number") {
    return null;
  }
  return { promptTokens: usage.prompt_tokens, completionTokens: usage.completion_tokens };
}

/** 応答の `errors[].code` を集める。本文（message）は読まない。 */
function errorCodes(body: unknown): number[] {
  const errors = (body as { errors?: unknown } | null)?.errors;
  if (!Array.isArray(errors)) return [];
  return errors
    .map((entry) => (entry as { code?: unknown } | null)?.code)
    .filter((code): code is number => typeof code === "number");
}

/**
 * 手元から Workers AI を呼ぶための、binding と同じ形の入れ物。
 * 本番の binding（`env.AI.run`）の代わりに、REST API
 * `POST /accounts/{account_id}/ai/run/{model}` を呼ぶ。
 * https://developers.cloudflare.com/workers-ai/get-started/rest-api/
 *
 * - 応答は `{ result, success, errors }` で包まれている。`result` を取り出して返すので、
 *   切り替え層（src/llm/workers-ai.ts）から見た形は binding と同じになる。
 * - 失敗は、HTTP の状態と `errors[].code` の数字だけを入れた例外にする
 *   （切り替え層が 429 / 3036 / 3040 を上限到達、408 / 3007 / 3008 を時間切れと読む）。
 * - トークンと応答の本文は、例外にもログにも入れない。
 */
export function createRestAi(
  credentials: { accountId: string; apiToken: string },
  onUsage: (usage: TokenUsage | null) => void = () => {},
): LlmAiBinding {
  return {
    async run(model, inputs, options) {
      const response = await fetch(
        `${CLOUDFLARE_API}/accounts/${credentials.accountId}/ai/run/${model}`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${credentials.apiToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(inputs),
          signal: options?.signal,
        },
      );
      let body: unknown = null;
      try {
        body = await response.json();
      } catch {
        // JSON でない応答。下で状態だけを見る。
      }
      const success = (body as { success?: unknown } | null)?.success === true;
      if (!response.ok || !success) {
        throw new Error(`workers-ai rest ${[response.status, ...errorCodes(body)].join(" ")}`);
      }
      const result = (body as { result?: unknown }).result;
      onUsage(readUsage(result));
      return result;
    },
  };
}
