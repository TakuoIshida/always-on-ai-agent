/**
 * 制御文字・書式文字・行と段落の区切り・私用領域・未割り当て。
 * 改行で別の段落に見せる、文字の向きを変えて見た目を偽る、見えない文字を混ぜる、を防ぐ。
 */
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cn}]/gu;

/** 見えない文字を空白に替え、連続する空白を 1 つにまとめ、前後の空白を取る。 */
export function cleanText(value: string): string {
  return value.replace(INVISIBLE, " ").replace(/\s+/gu, " ").trim();
}

/** 文字数（コードポイント）で切る。サロゲートペアを途中で割らない。 */
export function truncateChars(value: string, max: number): string {
  const chars = Array.from(value);
  return chars.length <= max ? value : chars.slice(0, max).join("");
}

/**
 * URL か、ドメインの形（例: example.com）を含むか。
 * 準備タスクの案は承認の画面に出る。LLM が予定名から写した行き先を、人に踏ませない。
 * 全角の英数字・記号は NFKC で半角にそろえてから見る。
 */
export function containsLink(value: string): boolean {
  const text = value.normalize("NFKC");
  return (
    /[a-z][a-z0-9+.-]*:\/\//iu.test(text) ||
    /\bwww\./iu.test(text) ||
    /(?<![a-z0-9-])[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}(?![a-z0-9-])/iu.test(text)
  );
}
