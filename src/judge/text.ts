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
 * - パス・クエリ・ポートを伴うドメイン（`example.com/login`、`example.com?x=1`、`example.com:8080`）。
 *   ドメインの名前は日本語でもよい（`例え.jp/login`）。区切りは `\` も見る（ブラウザが `/` に直す）
 * - 4 つ組の IPv4 アドレス（`192.168.0.1`、`192.168.0.1/admin`、`10.0.0.1:8080`）
 * - パス・ポートを伴う、角かっこの IPv6 アドレス（`[::1]/admin`、`[2001:db8::1]:8080`）
 * - パス・クエリ・ポートを伴う `localhost`（`localhost:3000`、`localhost/admin`）
 *
 * 落とさないもの:
 * - 名前だけのドメインの形（`report.pdf`、`Node.js`、`example.com`）。ファイル名や製品名と
 *   見分けられず、落とすと役に立つ案まで消える。「詳細を見る」は HTML をエスケープして出すので、
 *   文字として残るだけならリンクにはならない。
 * - 点の無い名前とパス（`A/B テスト`、`intranet/login`）、数字とスラッシュ（`10/15`）、小数や
 *   3 つ組までの版（`3.5 時間`、`v1.2`、`1.2.3`）。ふつうの文と見分けられない。
 *
 * 全角の英数字・記号は NFKC で半角にそろえてから見る。英数字にはさまれた句点（`example。com`。
 * ブラウザは点として読む）も点にする。文の終わりの句点（`確認する。OK/NG を決める`）は変えない。
 */
export function containsLink(value: string): boolean {
  const text = value.normalize("NFKC").replace(/(?<=[a-z0-9])\u3002(?=[a-z0-9])/giu, ".");
  return (
    /[a-z][a-z0-9+.-]*:\/\//iu.test(text) ||
    /(?<![a-z0-9])(?:mailto|tel|sms|javascript|data):\S/iu.test(text) ||
    /(?<![a-z0-9-])www\.[a-z0-9-]/iu.test(text) ||
    /[\p{L}\p{N}-]\.(?:[a-z]{2,}|xn--[a-z0-9-]+)(?::\d+|[/?#\\]\S)/iu.test(text) ||
    /(?<![a-z0-9.-])(?:\d{1,3}\.){3}\d{1,3}(?!\d|\.\d)/iu.test(text) ||
    /\[(?=[^\]]*:[^\]]*:)[0-9a-f:.]+\][:/]/iu.test(text) ||
    /(?<![a-z0-9.-])localhost(?::\d+|[/?#\\]\S)/iu.test(text)
  );
}
