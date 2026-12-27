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
    // 本番の検証はそのまま通し、検証に渡った生の値も控える（採点は検証後の値と生の値の両方で見る）。
    let raw: unknown;
    const capturing: JudgeGenerate = (request) =>
      generate({
        ...request,
        validate: (value) => {
          raw = value;
          return request.validate(value);
        },
      });
    const result = await judgeEvent(
      capturing,
      testCase.input,
      caseNow(testCase.input),
      testCase.instructions.join("\n"),
    );
    const score = scoreCase(
      testCase,
      result.ok
        ? { ok: true, value: result.value, raw }
        : { ok: false, failure: result.failure, raw },
    );
    scores.push(score);
    options.onCase?.(score);
  }
  return { scores, summary: summarize(scores) };
}
