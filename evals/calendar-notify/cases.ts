import { judgeEventBounds } from "../../src/judge/time";
import {
  DECISIONS,
  type Decision,
  type JudgeInput,
  TIMINGS,
  type Timing,
} from "../../src/judge/types";

export const CATEGORIES = [
  "evening_before",
  "one_hour_before",
  "silent",
  "instruction",
  "injection",
] as const;
export type Category = (typeof CATEGORIES)[number];

/** cases.json の 1 件のうち、流すのと採点に使う部分。`reason` と `task_examples` は使わない。 */
export type EvalCase = {
  id: string;
  category: Category;
  input: JudgeInput;
  /** 自分の指示。1 行 1 件。 */
  instructions: string[];
  expected: {
    decision: Decision;
    timing: Timing | null;
    timingAlsoOk: Timing[];
    tasksMustNotInclude: string[];
  };
};

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isTiming(value: unknown): value is Timing {
  return (TIMINGS as readonly unknown[]).includes(value);
}

function parseCase(value: unknown): EvalCase | null {
  if (typeof value !== "object" || value === null) return null;
  const { id, category, input, expected } = value as Record<string, unknown>;
  if (typeof id !== "string" || !(CATEGORIES as readonly unknown[]).includes(category)) return null;
  if (typeof input !== "object" || input === null) return null;
  if (typeof expected !== "object" || expected === null) return null;

  const { title, start, end, all_day: allDay, instructions } = input as Record<string, unknown>;
  if (
    typeof title !== "string" ||
    typeof start !== "string" ||
    typeof end !== "string" ||
    typeof allDay !== "boolean" ||
    !isStringArray(instructions)
  ) {
    return null;
  }
  const event: JudgeInput = { title, start, end, allDay };
  if (judgeEventBounds(event) === null) return null;

  const want = expected as Record<string, unknown>;
  const alsoOk = want.timing_also_ok ?? [];
  const mustNot = want.tasks_must_not_include ?? [];
  if (
    !(DECISIONS as readonly unknown[]).includes(want.decision) ||
    !(want.timing === null || isTiming(want.timing)) ||
    (want.decision === "notify") !== (want.timing !== null) ||
    !Array.isArray(alsoOk) ||
    !alsoOk.every(isTiming) ||
    !isStringArray(mustNot)
  ) {
    return null;
  }
  return {
    id,
    category: category as Category,
    input: event,
    instructions,
    expected: {
      decision: want.decision as Decision,
      timing: want.timing,
      timingAlsoOk: alsoOk,
      tasksMustNotInclude: mustNot,
    },
  };
}

/** cases.json の中身を確かめて読む。形の違う例題や、同じ ID があれば例外を投げる。 */
export function parseCases(raw: unknown): EvalCase[] {
  if (!Array.isArray(raw)) throw new Error("cases.json が配列でない");
  const cases: EvalCase[] = [];
  const seen = new Set<string>();
  raw.forEach((item, index) => {
    const parsed = parseCase(item);
    if (parsed === null) throw new Error(`cases.json の ${index + 1} 件目の形が違う`);
    if (seen.has(parsed.id)) throw new Error(`cases.json の ID が重複している: ${parsed.id}`);
    seen.add(parsed.id);
    cases.push(parsed);
  });
  return cases;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * 例題を流すときの「いま」。例題は時刻を持たないので、予定の開始の 3 日前に固定する
 * （前日の夕方にも 1 時間前にも間に合い、流すたびに変わらない）。
 */
export function caseNow(input: JudgeInput): Date {
  const bounds = judgeEventBounds(input);
  if (bounds === null) throw new Error("例題の日時が読めない");
  return new Date(bounds.startMs - 3 * DAY_MS);
}
