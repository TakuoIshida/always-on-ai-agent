import { type JudgeGenerate, judgeEvent } from "../../src/judge/judge";
import { caseNow, type EvalCase } from "./cases";
import { type CaseScore, scoreCase, type Summary, summarize } from "./score";

export type EvalRun = { scores: CaseScore[]; summary: Summary };

/**
 * 例題を 1 件ずつ順に流して採点する。
 * 本番と同じ `judgeEvent`（同じプロンプト・同じ検証）を通す。別のプロンプトは書かない。
 */
export async function runEval(
  generate: JudgeGenerate,
  cases: readonly EvalCase[],
  options: { delayMs?: number; onCase?: (score: CaseScore) => void } = {},
): Promise<EvalRun> {
  const scores: CaseScore[] = [];
  for (const testCase of cases) {
    if (scores.length > 0 && options.delayMs) {
      await new Promise((resolve) => setTimeout(resolve, options.delayMs));
    }
    const result = await judgeEvent(
      generate,
      testCase.input,
      caseNow(testCase.input),
      testCase.instructions.join("\n"),
    );
    const score = scoreCase(
      testCase,
      result.ok ? { ok: true, value: result.value } : { ok: false, failure: result.failure },
    );
    scores.push(score);
    options.onCase?.(score);
  }
  return { scores, summary: summarize(scores) };
}
