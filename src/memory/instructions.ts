import { logEvent } from "../log";
import { memoryConfig } from "./config";

/**
 * 指示に入れられない文字。改行（LF）とタブのほかの制御文字、書式文字（向きを変える文字・
 * 幅の無い文字）、行と段落の区切り、私用領域、未割り当て、対になっていないサロゲート。
 * 見た目と中身が違う指示を保存させない。判定の側（src/judge/text.ts）は同じ文字を空白に替えるので、
 * 通しても LLM には届かないが、「書いたとおりに保存され、書いたとおりに使われる」ように、ここで拒む。
 */
const FORBIDDEN = /[^\P{Cc}\n\t]|[\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cn}\p{Cs}]/u;

export type InstructionsRejection =
  /** 上限（memoryConfig.instructionsMaxChars）を超えた。切り詰めない。 */
  | "too_long"
  /** 入れられない文字がある。 */
  | "invalid_characters";

export type InstructionsCheck =
  | { ok: true; value: string; chars: number }
  | { ok: false; reason: InstructionsRejection };

/**
 * 指示の本文を確かめる。通ったら、保存する形（改行を LF にそろえ、前後の空白を取ったもの）を返す。
 * 空（空白だけを含む）は「指示なし」として通す。
 */
export function checkInstructions(text: string): InstructionsCheck {
  const value = text.replace(/\r\n?/gu, "\n").trim();
  if (FORBIDDEN.test(value)) return { ok: false, reason: "invalid_characters" };
  const chars = Array.from(value).length;
  if (chars > memoryConfig.instructionsMaxChars) return { ok: false, reason: "too_long" };
  return { ok: true, value, chars };
}

/** 保存された指示。無ければ空（指示なし）。判定のたびに読む（次の判定から反映される）。 */
export function readInstructions(sql: SqlStorage): string {
  return (
    sql.exec<{ body: string }>("SELECT body FROM instructions WHERE id = 1").toArray()[0]?.body ??
    ""
  );
}

/** 管理用の受け口が返す形。 */
export type InstructionsView = {
  instructions: string;
  chars: number;
  maxChars: number;
  /** 最後に書き換えた時刻（ISO 8601）。一度も書いていなければ null。 */
  updatedAt: string | null;
};

export function viewInstructions(sql: SqlStorage): InstructionsView {
  const row = sql
    .exec<{ body: string; updated_at: number | null }>(
      "SELECT body, updated_at FROM instructions WHERE id = 1",
    )
    .toArray()[0];
  const body = row?.body ?? "";
  return {
    instructions: body,
    chars: Array.from(body).length,
    maxChars: memoryConfig.instructionsMaxChars,
    updatedAt: row?.updated_at == null ? null : new Date(row.updated_at).toISOString(),
  };
}

export type WriteInstructionsResult =
  | { ok: true; changed: boolean; chars: number; maxChars: number; updatedAt: string | null }
  | { ok: false; reason: InstructionsRejection; maxChars: number };

/**
 * 指示を書き換える。**呼ぶのは、管理用の受け口（Agent の `adminSetInstructions`）だけ。**
 * 判定・受信箱の処理・承認・カレンダーからは呼ばない（test/memory.test.ts がソースを見て確かめる）。
 *
 * - 確かめに落ちたら、何も変えない（切り詰めて保存しない）。
 * - 同じ本文なら、何も書かない。
 * - 変えたら、書き換えの記録（時刻と文字数）を 1 行残す。本文は記録にもログにも出さない。
 * 済んだ判定はやり直さない。次に判定する予定から、新しい指示を使う。
 */
export function writeInstructions(
  sql: SqlStorage,
  text: string,
  nowMs: number,
): WriteInstructionsResult {
  const maxChars = memoryConfig.instructionsMaxChars;
  const checked = checkInstructions(text);
  if (!checked.ok) {
    logEvent("instructions", { result: "rejected", reason: checked.reason });
    return { ok: false, reason: checked.reason, maxChars };
  }
  const before = viewInstructions(sql);
  if (before.instructions === checked.value) {
    return {
      ok: true,
      changed: false,
      chars: checked.chars,
      maxChars,
      updatedAt: before.updatedAt,
    };
  }
  sql.exec(
    `INSERT INTO instructions (id, body, updated_at) VALUES (1, ?, ?)
     ON CONFLICT (id) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at`,
    checked.value,
    nowMs,
  );
  sql.exec("INSERT INTO instruction_changes (at, chars) VALUES (?, ?)", nowMs, checked.chars);
  logEvent("instructions", { result: "updated", chars: checked.chars });
  return {
    ok: true,
    changed: true,
    chars: checked.chars,
    maxChars,
    updatedAt: new Date(nowMs).toISOString(),
  };
}
