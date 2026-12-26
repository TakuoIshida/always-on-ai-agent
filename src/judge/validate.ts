import type { LlmValidation } from "../llm/types";
import { cleanText, containsLink, truncateChars } from "./text";
import { type Judgment, judgeLimits, TIMINGS, type Timing } from "./types";

function isTiming(value: unknown): value is Timing {
  return (TIMINGS as readonly unknown[]).includes(value);
}

/**
 * 準備タスクの案を、外へ出せる形にする。文字列の配列でなければ null。
 * - 見えない文字を落とし、空白をまとめる。
 * - URL やドメインの形を含む案は、案ごと捨てる（行き先だけ消すと、意味の変わった文が残る）。
 * - 長さと件数を上限で切る。同じ文は 1 件にする。
 */
export function sanitizeTasks(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const tasks: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") return null;
    const text = cleanText(item);
    if (text === "" || containsLink(text)) continue;
    const task = truncateChars(text, judgeLimits.taskChars);
    if (!tasks.includes(task)) tasks.push(task);
  }
  return tasks.slice(0, judgeLimits.tasks);
}

/**
 * LLM の出力を確かめ、決まった形の値だけを返す（`generateJson` の `validate` に渡す）。
 *
 * - 使うのは decision・timing・tasks の 3 つだけ。ほかの項目（道具の呼び出しや操作の指定など）は
 *   読まずに捨てる。返す値は新しく作るので、LLM の出力の項目が混ざらない。
 * - silent: timing は null、tasks は空にそろえる（何が書かれていても使わない）。
 * - notify: timing が決まった 2 つのどちらかで、tasks が 1 件以上の文字列の配列であること。
 *   どれかが欠けたら「形が違う」（準備が要るから知らせるので、案の無い notify は成り立たない）。
 * - notify で、案はあったが掃除ですべて捨てた（リンクだけ・空白だけ）ときは、silent にする
 *   （`rejectedTasks` に捨てた件数を入れる）。迷ったら黙る。案が全部リンクだった応答は、
 *   予定名の命令に引かれた疑いが強く、そのまま知らせると、他人が予定名を書くだけで通知を
 *   1 件出させられる（1 日 3 件の枠も使う）。形は合っているので、形の崩れ（失敗）にはしない。
 *   一部だけ捨てて案が残ったときは、残った案で notify のまま。
 */
export function validateJudgment(value: unknown): LlmValidation<Judgment> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return { ok: false };
  const { decision, timing, tasks } = value as Record<string, unknown>;

  if (decision === "silent") {
    return { ok: true, value: { decision: "silent", timing: null, tasks: [] } };
  }
  if (decision !== "notify" || !isTiming(timing)) return { ok: false };
  if (!Array.isArray(tasks) || tasks.length === 0) return { ok: false };
  const cleaned = sanitizeTasks(tasks);
  if (cleaned === null) return { ok: false };
  if (cleaned.length === 0) {
    return {
      ok: true,
      value: { decision: "silent", timing: null, tasks: [], rejectedTasks: tasks.length },
    };
  }
  return { ok: true, value: { decision: "notify", timing, tasks: cleaned } };
}
