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
  /**
   * 巡回 1 回で、古い記録を表ごとに消す行数の上限。上限が無いと、長く止まっていたあとの 1 回が
   * 30 日分をまとめて消し、書き込み枠（10 万行/日）を使う。残りは次の巡回で消す。
   * 1 日に消せる行数（× 96 回）は、1 日に増える行数より多い:
   * - patrol_runs 2 行/回: 増えるのは巡回 1 回に 1 行。
   * - llm_calls 16 行/回 = 1,536 行/日: 増えるのは、LLM の無料枠で呼べる約 429 回 + 切り替えで失敗した
   *   分（多くて 50）+ どの提供元も使えなかった巡回の 2 行 × 96 = 約 671 行/日。429 回は 1 回 2,000 + 300
   *   トークンの見積もりなので、入力が短くて 2 倍呼べても追いつくよう、倍にしてある。
   * - control_events 2 行/回: 増えるのは、人が停止・再開した回数。
   */
  pruneLimits: { patrolRuns: 2, llmCalls: 16, controlEvents: 2 },
  /** 書き込みの行数を集計する期間（GET /admin/status の patrols.writes）。無料枠の 1 日に合わせる。 */
  writesWindowMs: DAY_MS,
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
