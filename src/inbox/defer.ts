/**
 * 処理が投げると、受信箱は失敗の回数に数えずに、次の巡回へ回す。
 * 出来事のせいでない失敗（LLM の枠切れ・障害など）に使う。
 *
 * - `reason`: 例外の名前になり、ログと last_error に出る。識別子の形（英数字と _）にし、本文は入れない。
 * - `untilMs`: 回し続ける期限（UNIX ミリ秒）。過ぎたら `failed` にする（last_error は `DeferExpired`）。
 *   期限の無い出来事には使わない（回り続ける）。
 * - `tried`: 処理を実際に試して回した（LLM を呼んだ）なら true。回した出来事の列の後ろへ並べ直す。
 *   次の巡回は、別の出来事から試す。試さずに回した（既定）なら、並びは変えない。
 */
export class InboxDeferError extends Error {
  readonly untilMs: number;
  readonly tried: boolean;

  constructor(reason: string, untilMs: number, options: { tried?: boolean } = {}) {
    super();
    this.name = reason;
    this.untilMs = untilMs;
    this.tried = options.tried === true;
  }
}
