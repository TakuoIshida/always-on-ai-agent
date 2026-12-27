/**
 * 処理が投げると、受信箱は失敗の回数に数えずに、次の巡回へ回す。
 * 出来事のせいでない失敗（LLM の枠切れ・障害など）に使う。
 *
 * - `reason`: 例外の名前になり、ログと last_error に出る。識別子の形（英数字と _）にし、本文は入れない。
 * - `untilMs`: 回し続ける期限（UNIX ミリ秒）。過ぎたら `failed` にする（last_error は `DeferExpired`）。
 *   期限の無い出来事には使わない（回り続ける）。
 */
export class InboxDeferError extends Error {
  readonly untilMs: number;

  constructor(reason: string, untilMs: number) {
    super();
    this.name = reason;
    this.untilMs = untilMs;
  }
}
