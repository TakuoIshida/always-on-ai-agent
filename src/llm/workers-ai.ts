import type { LlmAiBinding, LlmFailureKind, LlmOptions, LlmPrompt, ProviderOutcome } from "./types";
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
  options: LlmOptions = {},
): Promise<ProviderOutcome> {
  let output: unknown;
  try {
    output = await ai.run(
      model,
      {
        messages: toMessages(prompt),
        response_format: { type: "json_object" },
        ...workersAiOptions(options),
      },
      { signal },
    );
  } catch (error) {
    return { ok: false, failure: classifyError(error) };
  }
  return readChatContent(output);
}

/**
 * 呼び出しごとの調整を、Workers AI の項目名にする（wrangler types の型定義で確認）。
 * - 出力の上限: `max_completion_tokens`（`max_tokens` は非推奨）
 * - 思考: `chat_template_kwargs.enable_thinking`（Gemma 4 26B と GLM-4.7-Flash の既定は true）
 */
function workersAiOptions(options: LlmOptions): Record<string, unknown> {
  return {
    ...(options.maxOutputTokens === undefined
      ? {}
      : { max_completion_tokens: options.maxOutputTokens }),
    ...(options.thinking === undefined
      ? {}
      : { chat_template_kwargs: { enable_thinking: options.thinking } }),
    ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
  };
}

/**
 * chat completions の形（choices[0].message.content）と、古い形（response）の両方から中身を取り出す。
 * - 出力が途中で切れた（`finish_reason` が "length"）: `truncated`。中身が読めそうでも使わない。
 * - 中身が null・空: `empty_response`。
 * どちらも、ほかの提供元なら答えが返りうるので、切り替えの対象（src/llm/index.ts）。
 */
export function readChatContent(output: unknown): ProviderOutcome {
  if (typeof output !== "object" || output === null) {
    return { ok: false, failure: "invalid_response" };
  }
  const record = output as { choices?: unknown; response?: unknown };
  if (Array.isArray(record.choices)) {
    const first = record.choices[0] as
      | { message?: { content?: unknown }; finish_reason?: unknown }
      | null
      | undefined;
    if (typeof first !== "object" || first === null) {
      return { ok: false, failure: "invalid_response" };
    }
    if (first.finish_reason === "length") {
      return { ok: false, failure: "truncated" };
    }
    const content = first.message?.content;
    if (isEmpty(content)) {
      return { ok: false, failure: "empty_response" };
    }
    return typeof content === "string"
      ? { ok: true, content }
      : { ok: false, failure: "invalid_response" };
  }
  if (record.response === undefined) {
    return { ok: false, failure: "invalid_response" };
  }
  if (isEmpty(record.response)) {
    return { ok: false, failure: "empty_response" };
  }
  return { ok: true, content: record.response };
}

function isEmpty(content: unknown): boolean {
  return (
    content === null ||
    content === undefined ||
    (typeof content === "string" && content.trim() === "")
  );
}
