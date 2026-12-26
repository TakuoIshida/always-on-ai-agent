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
 * リンクとして働く文字列を含むか。
 *
 * 準備タスクの案は承認の「詳細を見る」に出る。LLM が予定名から写した行き先を、人に開かせない。
 * 落とすのは、そのまま開ける・貼れば開ける形だけ:
 * - スキーム付きの URL（`https://…`、`ftp://…` など）
 * - スラッシュの無いスキーム（`mailto:`、`tel:`、`sms:`、`javascript:`、`data:`）
 * - `www.` で始まるもの
 * - パス・クエリ・ポートを伴うドメイン（`example.com/login`、`example.com?x=1`、`example.com:8080`）
 *
 * 落とさないもの: 名前だけのドメインの形（`report.pdf`、`Node.js`、`example.com`）。
 * ファイル名や製品名と見分けられず、落とすと役に立つ案まで消える。「詳細を見る」は HTML を
 * エスケープして出すので、文字として残るだけならリンクにはならない。
 * 全角の英数字・記号は NFKC で半角にそろえてから見る。
 */
export function containsLink(value: string): boolean {
  const text = value.normalize("NFKC");
  return (
    /[a-z][a-z0-9+.-]*:\/\//iu.test(text) ||
    /(?<![a-z0-9])(?:mailto|tel|sms|javascript|data):\S/iu.test(text) ||
    /(?<![a-z0-9-])www\.[a-z0-9-]/iu.test(text) ||
    /(?<![a-z0-9-])[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}(?::\d+|[/?#]\S)/iu.test(text)
  );
}
