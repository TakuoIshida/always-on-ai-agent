const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE_MS;

export const runlogConfig = {
  /** これより古い記録は消す。1 週間の判定（statusWindowMs）に足り、月をまたいで振り返れる長さ。 */
  retentionMs: 30 * DAY_MS,
  /** 成功率と空白時間を出す期間。 */
  statusWindowMs: 7 * DAY_MS,
  /** LLM の日別の集計に出す日数（日本時間。今日を含む）。 */
  llmDays: 7,
  /**
   * 終了が書かれないままこの時間が過ぎた巡回は「途中で落ちた」と数える。
   * アラーム 1 回の実時間の上限（15 分。docs/free-tier.md）より長く動くことは無い。
   */
  staleRunMs: 15 * MINUTE_MS,
} as const;

/**
 * LLM の使用量の見積もり。実測ではない（提供元から使用量を取っていない）。
 * 「送った回数 × 1 回あたりの見積もり」で出す。失敗した呼び出しも使ったものとして数える（多めに見る）。
 */
export const llmEstimate = {
  /** 1 回あたりのトークン数の仮定（決定事項の試算と同じ）。 */
  tokensPerCall: { input: 2000, output: 300 },
  /**
   * Workers AI の Neurons の単価（100 万トークンあたり）。モデルごとに違う。
   * 出典: https://developers.cloudflare.com/workers-ai/platform/pricing/ （2026-12-27 に確認）
   * Gemma 4 26B: 2,000 × 9,091 / 100 万 + 300 × 27,273 / 100 万 ≒ 26.4 Neurons/回 → 1 万 Neurons で約 379 回。
   * ここに無いモデルは見積もりを出さない（null）。
   */
  neuronsPerMillionTokens: {
    "@cf/google/gemma-4-26b-a4b-it": { input: 9091, output: 27273 },
    // 比較の候補（例題の実測で Neurons を見積もるため）。同じ出典、2026-12-27 に確認。
    "@cf/zai-org/glm-4.7-flash": { input: 5500, output: 36400 },
  } as Readonly<Record<string, { input: number; output: number }>>,
  /** 無料枠（1 日）。Workers AI は 00:00 UTC に戻る。集計は日本時間の 1 日なので、境目は 9 時間ずれる。 */
  freePerDay: {
    "workers-ai": { unit: "neurons", limit: 10_000 },
    openrouter: { unit: "requests", limit: 50 },
  } as Readonly<Record<string, { unit: "neurons" | "requests"; limit: number }>>,
} as const;
