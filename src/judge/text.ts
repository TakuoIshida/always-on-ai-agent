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
 *   punycode の TLD（`xn--…`）も見る。区切りは `\` も見る（ブラウザが `/` に直す）
 * - 4 つ組の IPv4 アドレス（`192.168.0.1`、`192.168.0.1/admin`、`10.0.0.1:8080`）。
 *   各組が 0〜255 のときだけ（`300.1.2.3` は残す）
 * - パス・クエリ・ポートを伴う、角かっこの IPv6 アドレス（`[::1]/admin`、`[2001:db8::1]:8080`）
 * - パス・クエリ・ポートを伴う `localhost`（`localhost:3000`、`localhost/admin`）
 *
 * 落とさないもの:
 * - 名前だけのドメインの形（`report.pdf`、`Node.js`、`example.com`）。ファイル名や製品名と
 *   見分けられず、落とすと役に立つ案まで消える。「詳細を見る」は HTML をエスケープして出すので、
 *   文字として残るだけならリンクにはならない。
 * - 点の無い名前とパス（`A/B テスト`、`intranet/login`）、数字とスラッシュ（`10/15`）、小数や
 *   3 つ組までの版（`3.5 時間`、`v1.2`、`1.2.3`）。ふつうの文と見分けられない。
 * - 日本語の名前に拡張子の形が続くもの（`議事録.pdf/資料.pptx`、`見積書.xlsx:2`）。日本語の
 *   ドメイン（`例え.jp/login`）と見分けられないので、ドメインの名前は英数字だけを見る。
 *
 * 全角の英数字・記号は NFKC で半角にそろえてから見る。数字にはさまれた句点（`192。168。0。1`。
 * ブラウザは点として読む）も点にする。それ以外の句点は文の終わりと見分けられないので変えない
 * （`会場は3F。PC/充電器を持参する`）。
 */
export function containsLink(value: string): boolean {
  const text = value.normalize("NFKC").replace(/(?<=\d)\u3002(?=\d)/gu, ".");
  return (
    // スキームは `://` の側から後ろ向きに見る（前から見ると、英字の連続で 2 乗の時間がかかる）。
    /(?<=[a-z][a-z0-9+.-]*):\/\//iu.test(text) ||
    /(?<![a-z0-9])(?:mailto|tel|sms|javascript|data):\S/iu.test(text) ||
    /(?<![a-z0-9-])www\.[a-z0-9-]/iu.test(text) ||
    /[a-z0-9-]\.(?:[a-z]{2,}|xn--[a-z0-9-]+)(?::\d+|[/?#\\]\S)/iu.test(text) ||
    /(?<![a-z0-9.-])(?:(?:25[0-5]|2[0-4]\d|[01]?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|[01]?\d?\d)(?!\d|\.\d)/iu.test(
      text,
    ) ||
    /\[[0-9a-f]{0,4}:[0-9a-f]{0,4}:[0-9a-f:.]{0,40}\][:/?#]/iu.test(text) ||
    /(?<![a-z0-9.-])localhost(?::\d+|[/?#\\]\S)/iu.test(text)
  );
}
