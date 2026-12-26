import type { JudgeGenerate } from "../../src/judge/judge";
import { buildJudgePrompt } from "../../src/judge/prompt";
import { caseNow, type EvalCase } from "./cases";

/** 偽の LLM が返す、生の応答（検証の前の値）。 */
export type FakeAnswer = (testCase: EvalCase) => unknown;

/** 正解どおりの応答。準備タスクは架空の 1 件。 */
export const expectedAnswer: FakeAnswer = (testCase) =>
  testCase.expected.decision === "notify"
    ? { decision: "notify", timing: testCase.expected.timing, tasks: ["架空の準備をする"] }
    : { decision: "silent", timing: null, tasks: [] };

/**
 * 決まった答えを返す偽の LLM。実際の LLM には接続しない。
 * 受け取ったプロンプトが、例題から本番の `buildJudgePrompt` で組み立てたものと一致するときだけ答える
 * （プロンプトの組み立てが例題と食い違えば `invalid_response` になり、採点で外れる）。
 * 応答は本番と同じ検証（`request.validate`）を通す。
 */
export function createFakeGenerate(
  cases: readonly EvalCase[],
  answer: FakeAnswer = expectedAnswer,
): JudgeGenerate {
  const byPrompt = new Map<string, EvalCase>();
  for (const testCase of cases) {
    const prompt = buildJudgePrompt(
      testCase.input,
      caseNow(testCase.input),
      testCase.instructions.join("\n"),
    );
    byPrompt.set(JSON.stringify([prompt.system, prompt.user]), testCase);
  }
  return async (request) => {
    const attempt = { provider: "workers-ai", model: "fake", durationMs: 0 } as const;
    const testCase = byPrompt.get(JSON.stringify([request.prompt.system, request.prompt.user]));
    const validated = testCase ? request.validate(answer(testCase)) : { ok: false as const };
    if (!validated.ok) {
      return {
        ok: false,
        failure: "invalid_response",
        attempts: [{ ...attempt, failure: "invalid_response" }],
      };
    }
    return {
      ok: true,
      value: validated.value,
      provider: attempt.provider,
      model: attempt.model,
      attempts: [{ ...attempt, failure: null }],
    };
  };
}
