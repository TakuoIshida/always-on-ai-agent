import type { LlmAiBinding, LlmFailureKind, LlmPrompt, ProviderOutcome } from "./types";
import { toMessages } from "./messages";

/**
 * binding が投げた例外を分類する。
 * Workers AI のエラー表: 3036（1 日の無料枠を使い切った）と 3040（容量不足）が 429、
 * 3007（時間切れ）と 3008（中断）が 408。
 * https://developers.cloudflare.com/workers-ai/platform/errors/
 * binding が例外の文にこの番号を入れる形は、ドキュメントに無い（実接続では未確認）。
 * 分類が外れても provider_error になり、切り替えは同じように起きる。
 */
function classifyError(error: unknown): LlmFailureKind {
  const message = error instanceof Error ? error.message : "";
  if (/\b(?:3036|3040|429)\b/.test(message)) {
    return "rate_limit";
  }
  if (/\b(?:3007|3008|408)\b/.test(message)) {
    return "timeout";
  }
  return "provider_error";
}

/**
 * Workers AI を 1 回呼ぶ。例外は投げずに、失敗の種類で返す。
 * Gemma 4 26B の入出力は OpenAI の chat completions と同じ形で、
 * `response_format: { type: "json_object" }` を受け付ける（wrangler types の型定義で確認）。
 */
export async function callWorkersAi(
  ai: LlmAiBinding,
  model: string,
  prompt: LlmPrompt,
  signal: AbortSignal,
): Promise<ProviderOutcome> {
  let output: unknown;
  try {
    output = await ai.run(
      model,
      { messages: toMessages(prompt), response_format: { type: "json_object" } },
      { signal },
    );
  } catch (error) {
    return { ok: false, failure: classifyError(error) };
  }
  return readChatContent(output);
}

/** chat completions の形（choices[0].message.content）と、古い形（response）の両方から中身を取り出す。 */
export function readChatContent(output: unknown): ProviderOutcome {
  if (typeof output !== "object" || output === null) {
    return { ok: false, failure: "invalid_response" };
  }
  const record = output as { choices?: unknown; response?: unknown };
  if (Array.isArray(record.choices)) {
    const first = record.choices[0] as { message?: { content?: unknown } } | undefined;
    const content = first?.message?.content;
    return typeof content === "string"
      ? { ok: true, content }
      : { ok: false, failure: "invalid_response" };
  }
  if (record.response !== undefined && record.response !== null) {
    return { ok: true, content: record.response };
  }
  return { ok: false, failure: "invalid_response" };
}
