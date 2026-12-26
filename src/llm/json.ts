export type JsonParse = { ok: true; value: unknown } | { ok: false };

// 応答の全体を 1 つだけ包むコードフェンス（```json ... ```）。
const WHOLE_FENCE = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i;

/**
 * 応答の文字列を JSON として読む。
 *
 * 許すのは 2 つだけ。
 * - 前後の空白
 * - 応答の全体を包むコードフェンス 1 つ（Gemma は JSON モードでも付けることがある。
 *   機械的に外せて、どれが答えかで迷わない）
 *
 * 前後に文章が付いた JSON は失敗にする。文章の中から JSON を探すと、
 * 例示や途中の案を答えとして拾いうるため。
 */
export function parseJsonStrict(text: string): JsonParse {
  const trimmed = text.trim();
  const fenced = WHOLE_FENCE.exec(trimmed);
  const body = fenced?.[1] ?? trimmed;
  try {
    return { ok: true, value: JSON.parse(body) as unknown };
  } catch {
    return { ok: false };
  }
}
