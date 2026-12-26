import type { LlmRequest, LlmResult } from "../llm/types";
import { buildJudgePrompt } from "./prompt";
import { type JudgeInput, type Judgment, judgeLlmOptions } from "./types";
import { validateJudgment } from "./validate";

/**
 * LLM の呼び出し。本番は `(request) => generateJson(env, request)`、
 * モデルを比べるときは `generateJsonWith`、テストは偽物を渡す。
 */
export type JudgeGenerate = (request: LlmRequest<Judgment>) => Promise<LlmResult<Judgment>>;

/**
 * 予定 1 件を判定する。LLM は案を返すだけで、ここでは何も送らず、何も登録しない。
 *
 * - LLM に渡すのは `buildJudgePrompt` の戻り値だけ。道具（tool）は渡さない。
 * - LLM の出力は `validateJudgment` を通った decision・timing・tasks だけを使う。
 * - 失敗（上限到達・時間切れ・形の崩れた応答など）は、種類つきでそのまま返す。黙るには倒さない。
 * - 予定の日時が読めないときは `JudgeInputError` を投げる（LLM を呼ばない）。
 */
export async function judgeEvent(
  generate: JudgeGenerate,
  input: JudgeInput,
  now: Date,
  instructions = "",
): Promise<LlmResult<Judgment>> {
  return generate({
    prompt: buildJudgePrompt(input, now, instructions),
    validate: validateJudgment,
    options: judgeLlmOptions,
  });
}
