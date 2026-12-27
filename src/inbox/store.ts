export type InboxStatus = "pending" | "processing" | "done" | "failed";

export type NewInboxEvent = {
  /** 出来事の種類。src/inbox/handlers.ts に登録した名前。 */
  type: string;
  /** 重複を除くキー。同じ type で同じキーの出来事は 1 件にまとまる。 */
  dedupeKey: string;
  /** JSON にできる値。予定名などが入りうるので、ログに出さない。 */
  payload: unknown;
};

export type InboxEvent = {
  id: number;
  type: string;
  dedupeKey: string;
  payload: unknown;
  /** 何回目の処理か（1 から）。 */
  attempts: number;
};

export type InboxCandidate = { id: number; type: string };

export type ClaimResult =
  | { kind: "claimed"; event: InboxEvent }
  /** 上限まで試した出来事。「失敗」にした。 */
  | { kind: "exhausted"; attempts: number }
  /** 次の巡回へ回し続けて、期限（defer_until）を過ぎた出来事。「失敗」にした。 */
  | { kind: "expired"; attempts: number }
  /** ほかの巡回が処理中か、すでに終わっている。 */
  | { kind: "taken" };

type EventRow = {
  id: number;
  type: string;
  dedupe_key: string;
  payload: string;
  attempts: number;
};

/**
 * 出来事を受信箱に入れる。同じ type と dedupeKey の出来事が既にあれば、何も足さずにその ID を返す
 * （中身は先に入れたほうが残る）。
 */
export function enqueueEvent(
  storage: DurableObjectStorage,
  event: NewInboxEvent,
  now: Date = new Date(),
): { id: number; created: boolean } {
  const at = now.toISOString();
  const inserted = storage.sql
    .exec<{ id: number }>(
      `INSERT INTO inbox_events (type, dedupe_key, payload, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (type, dedupe_key) DO NOTHING
       RETURNING id`,
      event.type,
      event.dedupeKey,
      JSON.stringify(event.payload ?? null),
      at,
      at,
    )
    .toArray();
  const created = inserted[0];
  if (created) return { id: created.id, created: true };
  const existing = storage.sql
    .exec<{ id: number }>(
      "SELECT id FROM inbox_events WHERE type = ? AND dedupe_key = ?",
      event.type,
      event.dedupeKey,
    )
    .one();
  return { id: existing.id, created: false };
}

/**
 * 未処理と、期限が過ぎた「処理中」を、古い順に返す。処理を登録していない種類は返さない。
 * 次の巡回へ回した出来事（defer_until あり）は、回していない出来事のあとに並べる。
 * 回した出来事が件数の上限を埋めて、承認の返答などを塞がないため。
 * 回した出来事どうしは、試して回した順番（defer_seq）の小さい順 → 古い順。
 * 試さずに回した出来事（0）が先、最後に試した出来事がいちばん後ろ。
 * 毎回同じ 1 件が最初に試されて、後ろを塞がないため。
 */
export function listRunnable(
  sql: SqlStorage,
  types: readonly string[],
  nowMs: number,
  limit: number,
): InboxCandidate[] {
  if (types.length === 0) return [];
  return sql.exec<InboxCandidate>(runnableQuery(types.length), nowMs, ...types, limit).toArray();
}

/**
 * listRunnable の SQL。引数は、いまの時刻（ミリ秒）、種類（typeCount 個）、件数の上限の順。
 * INDEXED BY で、未処理・処理中だけの索引を必ず使う。指定しないと SQLite は (type, dedupe_key) の
 * 索引を選び、完了・失敗の行まで読む。
 * 並びは索引（0012 で作り直した。回していない出来事 → 回した出来事（試した順番の小さい順）、それぞれ古い順）と同じなので、
 * 並べ替えは起きない。
 */
export function runnableQuery(typeCount: number): string {
  const placeholders = Array.from({ length: typeCount }, () => "?").join(", ");
  return `SELECT id, type FROM inbox_events INDEXED BY inbox_events_open
          WHERE status IN ('pending', 'processing')
            AND (status = 'pending' OR lease_until <= ?)
            AND type IN (${placeholders})
          ORDER BY defer_until IS NOT NULL, defer_seq, id
          LIMIT ?`;
}

/**
 * 出来事を「処理中」にする。条件付きの UPDATE 1 文なので、2 つの巡回が同じ出来事を取り合っても、
 * 取れるのは片方だけ（Durable Object の SQL は同期で、文の途中にほかの処理が挟まらない）。
 */
export function claimEvent(
  sql: SqlStorage,
  id: number,
  nowMs: number,
  leaseMs: number,
  maxAttempts: number,
): ClaimResult {
  const at = new Date(nowMs).toISOString();

  // 次の巡回へ回し続けて、期限を過ぎた出来事は、処理を呼ばずにここで止める。
  const expired = sql
    .exec<{ attempts: number }>(
      `UPDATE inbox_events
       SET status = 'failed', lease_until = NULL, last_error = 'DeferExpired', updated_at = ?
       WHERE id = ? AND defer_until IS NOT NULL AND defer_until <= ?
         AND (status = 'pending' OR (status = 'processing' AND lease_until <= ?))
       RETURNING attempts`,
      at,
      id,
      nowMs,
      nowMs,
    )
    .toArray()[0];
  if (expired) return { kind: "expired", attempts: expired.attempts };

  const claimed = sql
    .exec<EventRow>(
      `UPDATE inbox_events
       SET status = 'processing', attempts = attempts + 1, lease_until = ?, updated_at = ?
       WHERE id = ? AND attempts < ?
         AND (status = 'pending' OR (status = 'processing' AND lease_until <= ?))
       RETURNING id, type, dedupe_key, payload, attempts`,
      nowMs + leaseMs,
      at,
      id,
      maxAttempts,
      nowMs,
    )
    .toArray()[0];
  if (claimed) {
    return {
      kind: "claimed",
      event: {
        id: claimed.id,
        type: claimed.type,
        dedupeKey: claimed.dedupe_key,
        payload: JSON.parse(claimed.payload) as unknown,
        attempts: claimed.attempts,
      },
    };
  }

  // 上限まで試して、まだ終わっていない（処理中に落ち続けた）出来事は、ここで止める。
  const exhausted = sql
    .exec<{ attempts: number }>(
      `UPDATE inbox_events
       SET status = 'failed', lease_until = NULL, last_error = 'AttemptsExhausted', updated_at = ?
       WHERE id = ? AND attempts >= ?
         AND (status = 'pending' OR (status = 'processing' AND lease_until <= ?))
       RETURNING attempts`,
      at,
      id,
      maxAttempts,
      nowMs,
    )
    .toArray()[0];
  if (exhausted) return { kind: "exhausted", attempts: exhausted.attempts };
  return { kind: "taken" };
}

/**
 * 処理の結果を書く。自分が取った回（attempts）のまま「処理中」のときだけ書ける。
 * 期限が過ぎてほかの巡回に取り直されていたら、何も書かずに false を返す。
 */
export function finishEvent(
  sql: SqlStorage,
  event: Pick<InboxEvent, "id" | "attempts">,
  status: Exclude<InboxStatus, "processing">,
  nowMs: number,
  errorName: string | null = null,
): boolean {
  const updated = sql
    .exec(
      `UPDATE inbox_events
       SET status = ?, lease_until = NULL, last_error = ?, updated_at = ?
       WHERE id = ? AND status = 'processing' AND attempts = ?
       RETURNING id`,
      status,
      errorName,
      new Date(nowMs).toISOString(),
      event.id,
      event.attempts,
    )
    .toArray();
  return updated.length === 1;
}

/**
 * 回した出来事（defer_until あり）の defer_seq の最大値を返す問い合わせ。1 件も無ければ行を返さない。
 * 索引 inbox_events_open を後ろから 1 行だけ読む（開いている出来事の数によらない）。
 * 回していない出来事の defer_seq は 0 なので、見なくてよい。
 */
export const MAX_DEFER_SEQ_QUERY = `SELECT defer_seq FROM inbox_events INDEXED BY inbox_events_open
          WHERE status IN ('pending', 'processing') AND (defer_until IS NOT NULL) = 1
          ORDER BY defer_seq DESC LIMIT 1`;

const NEXT_DEFER_SEQ = `COALESCE((${MAX_DEFER_SEQ_QUERY}), 0) + 1`;

/**
 * 失敗の回数に数えずに、次の巡回へ回す。取ったときに足した回数を戻し、「未処理」にする。
 * 期限（untilMs）を過ぎていたら、回さずに「失敗」にする。
 * finishEvent と同じく、自分が取った回のまま「処理中」のときだけ書ける。
 * `tried`（処理を実際に試して回した）なら、defer_seq に「開いている出来事の最大値 + 1」を入れ、
 * 回した出来事の列のいちばん後ろへ並べ直す。試さずに回したときは、defer_seq を変えない。
 * 値を取るのと書くのは同じ 1 文なので、並行する巡回が同時に回しても、同じ値にならない。
 */
export function deferEvent(
  sql: SqlStorage,
  event: Pick<InboxEvent, "id" | "attempts">,
  nowMs: number,
  untilMs: number,
  errorName: string,
  tried = false,
): "deferred" | "expired" | "superseded" {
  if (!(untilMs > nowMs)) {
    return finishEvent(sql, event, "failed", nowMs, "DeferExpired") ? "expired" : "superseded";
  }
  const updated = sql
    .exec(
      `UPDATE inbox_events
       SET status = 'pending', attempts = attempts - 1, lease_until = NULL,
           last_error = ?, defer_until = ?, defer_seq = CASE WHEN ? THEN ${NEXT_DEFER_SEQ} ELSE defer_seq END,
           updated_at = ?
       WHERE id = ? AND status = 'processing' AND attempts = ?
       RETURNING id`,
      errorName,
      untilMs,
      tried ? 1 : 0,
      new Date(nowMs).toISOString(),
      event.id,
      event.attempts,
    )
    .toArray();
  return updated.length === 1 ? "deferred" : "superseded";
}
