export type InboxConfig = {
  /** この回数だけ処理を始めて終わらなかった出来事は「失敗」で止める。 */
  maxAttempts: number;
  /** 巡回 1 回で処理する件数の上限。 */
  maxEventsPerRun: number;
  /** 巡回 1 回のうち、この時間を過ぎたら次の出来事を始めない（ミリ秒）。 */
  timeBudgetMs: number;
  /** 「処理中」の期限（ミリ秒）。過ぎた出来事は、落ちたものとして次の巡回が拾い直す。 */
  leaseMs: number;
};

/**
 * 受信箱の設定。変えるときはここを書き換える。根拠は README の「受信箱」。
 * - maxAttempts 3: 再試行は次の巡回（15 分後）なので、30 分ほどの一時的な障害を越えられる。
 *   それ以上は、無料枠の LLM の呼び出しを減らすために止める。
 * - maxEventsPerRun 20: 1 件あたり書き込みを 10 行（実測は 7 行）と多めに見て、96 回 × 20 件 × 10 行 = 19,200 行/日（枠の 19 %）。
 * - timeBudgetMs 20 秒: SDK が巡回を「止まった」とみなす 30 秒より手前で、新しい出来事を始めるのをやめる。
 * - leaseMs 5 分: timeBudgetMs より十分長く、巡回の間隔（15 分）より短い。落ちた出来事は次の巡回で再開される。
 */
export const inboxConfig: InboxConfig = {
  maxAttempts: 3,
  maxEventsPerRun: 20,
  timeBudgetMs: 20_000,
  leaseMs: 5 * 60_000,
};
