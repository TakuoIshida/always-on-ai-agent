import { judgeLimits } from "../judge/types";

const DAY_MS = 24 * 60 * 60 * 1000;

export const memoryConfig = {
  /**
   * 自分の指示の上限（文字数。コードポイントで数える）。超えた書き込みは、切り詰めずに拒む。
   * 根拠:
   * - LLM の入力は 2,000 トークン前後の見積もり（src/runlog/config.ts）。判定の決まり（system の
   *   変わらない部分）が約 1,350 文字、予定の JSON が約 150 文字あり、指示に使えるのは 500 文字ほど。
   * - 判定の側は、指示を 1 行ずつ「- 」付きの箇条書きにしてから 1,000 文字で切る（src/judge/prompt.ts）。
   *   500 文字なら、いちばん増える形（1 文字の行が 250 行）でも 999 文字で、切られない。
   *   保存した指示が、黙って途中までしか使われないことが無い。
   */
  instructionsMaxChars: 500,
  /**
   * PUT の本文の上限（バイト）。UTF-8 は 1 文字 4 バイトまでなので、500 文字は 2,000 バイトに収まる。
   * 改行の違い（CRLF）と前後の空白の分を見て、倍にした。
   */
  instructionsMaxBytes: 4096,
  /** 履歴（通知・承認・指示の書き換えの記録・受信箱の済んだ行・準備タスク）を残す期間。決定事項の 90 日。 */
  retentionMs: 90 * DAY_MS,
  /**
   * 巡回 1 回で、表ごとに消す行数の上限。ふだん消えるのは 1 日に数件〜数十件。
   * 溜まった分を消すときも、1 回の書き込みを 30 行 × 5 表 × 多めに 6 行 = 900 行までに抑える
   * （96 回で 86,400 行/日。書き込み枠 10 万行を超えない）。
   * 表は、送信箱・提案・指示の書き換えの記録・受信箱・準備タスク。
   * 1 日に消せるのは表ごとに 2,880 行で、受信箱に入る上限（20 件 × 96 回 = 1,920 行/日）より多い。
   */
  pruneLimit: 30,
  /** 履歴を見る受け口（GET /admin/history）の `days` の既定値。 */
  historyDefaultDays: 7,
  /** `days` の上限。保存期間（90 日）より前の行は無いので、それ以上は受けない。 */
  historyMaxDays: 90,
  /**
   * 履歴を見る受け口が 1 回で返す件数の上限（通知・承認・重複の組のそれぞれ）。
   * 通知は 1 日 3 件までなので、90 日でも約 270 件で収まる見込み。超えたら新しい側を返し、
   * `truncated` で示す。1 件は 200 バイト弱で、上限いっぱいでも応答は 250 KB ほど。
   */
  historyLimit: 500,
} as const;

// 指示の上限は、判定の側が切る長さ（箇条書きにしたあと）に必ず収まる。設定を変えたら、ここで気づく。
const worstFormatted = memoryConfig.instructionsMaxChars * 2;
if (worstFormatted > judgeLimits.instructionsChars) {
  throw new RangeError("instructionsMaxChars が、判定の側の上限に収まらない");
}
