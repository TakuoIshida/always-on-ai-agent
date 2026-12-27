import { logEvent } from "../log";
import { isNotificationKind, messageFor, type NotificationKind } from "./messages";
import type { NotificationAction, NotificationSender } from "./sender";
import { isQuietHours, startOfJstDay } from "./time";

/** 1 日（日本時間の 0 時区切り）に送る通知の上限。 */
export const DAILY_LIMIT = 3;

/**
 * 1 件の通知を送ろうとする回数の上限。
 * 巡回は 15 分ごとなので、8 回で約 2 時間。「1 時間前」の通知の猶予（巡回 4 回）を使い切れて、
 * 設定の誤りなどで直らない失敗のときに、ntfy を叩き続けない。
 */
export const MAX_ATTEMPTS = 8;

/**
 * 「送信中」のまま、この時間を過ぎた通知は、途中で落ちたとみなして送り直す。
 * 1 回の巡回で送るのは最大 3 件 × 時間切れ 10 秒なので、生きている送信はこれより短い。
 */
export const CLAIM_STALE_MS = 5 * 60 * 1000;

export type OutboxStatus = "pending" | "sending" | "sent" | "expired" | "failed";

export type EnqueueInput = {
  /** 重複を除くキー。同じキーは 1 件だけ貯まる。通知には載せない。 */
  dedupeKey: string;
  /** 対象の予定の開始時刻。これを過ぎたら送らない。 */
  eventStartsAt: Date;
  /** 文面の種類。文字列そのものは受け取らない。 */
  kind: NotificationKind;
  /**
   * 承認を求める提案の ID（src/approval/）。あれば、送るときに「詳細を見る」「承認」「却下」の
   * ボタンを付ける。無ければボタン無し。マイグレーション 0006（outbox.proposal_id）が要る。
   */
  proposalId?: string;
  /**
   * どの予定の・どの timing の通知か（src/memory/ の履歴と、繰り返しの抑止に使う）。
   * 予定に結び付かない通知は渡さない。マイグレーション 0008（outbox.event_id / timing）が要る。
   */
  subject?: { eventId: string; timing: string };
};

/**
 * 通知 1 件に付けるボタンを返す。送る直前に呼ぶ（署名付き URL を貯めない）。
 * 付けないときは undefined。
 */
export type ActionsFor = (outboxId: number, now: Date) => Promise<NotificationAction[] | undefined>;

/** 通知を送信箱に貯める。送るのは、次の巡回の flushOutbox。 */
export function enqueueNotification(
  storage: DurableObjectStorage,
  input: EnqueueInput,
  now: Date,
): { id: number; created: boolean } {
  const startsAt = input.eventStartsAt.getTime();
  if (Number.isNaN(startsAt)) throw new RangeError("eventStartsAt が日時でない");

  // 提案の ID・予定の列は、渡されたときだけ書く（渡さない呼び出しは、いままでと同じ SQL）。
  const extra: [column: string, value: string][] = [];
  if (input.proposalId !== undefined) extra.push(["proposal_id", input.proposalId]);
  if (input.subject !== undefined) {
    extra.push(["event_id", input.subject.eventId], ["timing", input.subject.timing]);
  }
  const inserted = storage.sql
    .exec<{ id: number }>(
      `INSERT INTO outbox (dedupe_key, sequence_id, kind, event_starts_at, created_at, updated_at${extra
        .map(([column]) => `, ${column}`)
        .join("")})
       VALUES (?, ?, ?, ?, ?, ?${", ?".repeat(extra.length)})
       ON CONFLICT (dedupe_key) DO NOTHING
       RETURNING id`,
      input.dedupeKey,
      crypto.randomUUID(),
      input.kind,
      startsAt,
      now.getTime(),
      now.getTime(),
      ...extra.map(([, value]) => value),
    )
    .toArray();
  const created = inserted[0];
  if (created) {
    logEvent("outbox", { id: created.id, status: "pending" });
    return { id: created.id, created: true };
  }
  const existing = storage.sql
    .exec<{ id: number }>("SELECT id FROM outbox WHERE dedupe_key = ?", input.dedupeKey)
    .one();
  return { id: existing.id, created: false };
}

/** このキーの通知が、すでに送信箱にあるか（状態によらない）。書き込まない。 */
export function hasNotification(sql: SqlStorage, dedupeKey: string): boolean {
  return sql.exec("SELECT 1 FROM outbox WHERE dedupe_key = ?", dedupeKey).toArray().length > 0;
}

/** 送信待ちの通知（始まるのが早い順）。貯めた側が、古くなった通知を取り下げるために読む。 */
export function listPendingNotifications(
  sql: SqlStorage,
): { id: number; dedupeKey: string; eventStartsAt: number }[] {
  return sql
    .exec<{ id: number; dedupe_key: string; event_starts_at: number }>(
      `SELECT id, dedupe_key, event_starts_at FROM outbox INDEXED BY outbox_status
       WHERE status = 'pending' ORDER BY event_starts_at, id`,
    )
    .toArray()
    .map((row) => ({ id: row.id, dedupeKey: row.dedupe_key, eventStartsAt: row.event_starts_at }));
}

/**
 * まだ送り終えていない通知（送信待ち・送信中）のボタンの行き先を、いまの提案に付け替える。
 * 版だけが変わった予定は通知を作り直さないので、残した通知に新しい版の提案を持たせる
 * （古い提案は無効になっていて、そのままだとボタンが付かない）。送信済みの通知は変えない。
 */
export function relinkNotificationProposal(
  sql: SqlStorage,
  id: number,
  proposalId: string,
  nowMs: number,
): boolean {
  return (
    sql
      .exec(
        `UPDATE outbox SET proposal_id = ?, updated_at = ?
         WHERE id = ? AND status IN ('pending', 'sending') AND proposal_id IS NOT ?
         RETURNING id`,
        proposalId,
        nowMs,
        id,
        proposalId,
      )
      .toArray().length > 0
  );
}

/**
 * 送信待ちの通知を、送らずに終える（予定が変わった・消えた）。状態は expired、理由は withdrawn。
 * 送信中・送信済みの通知は変えない。取り下げたら true。
 */
export function withdrawNotification(sql: SqlStorage, id: number, nowMs: number): boolean {
  const rows = sql
    .exec(
      `UPDATE outbox SET status = 'expired', last_error = 'withdrawn', updated_at = ?
       WHERE id = ? AND status = 'pending'
       RETURNING id`,
      nowMs,
      id,
    )
    .toArray();
  if (rows.length === 0) return false;
  logEvent("outbox", { id, status: "expired", error: "withdrawn" });
  return true;
}

/**
 * このキーの通知が、取り下げた行（`expired`・理由 `withdrawn`）か。書き込まない。
 * 予定が始まって終えた行（`expired`。理由は `withdrawn` でない）・送れた行・失敗の行は false。
 */
export function isWithdrawn(sql: SqlStorage, dedupeKey: string): boolean {
  return (
    sql
      .exec(
        `SELECT 1 FROM outbox
         WHERE dedupe_key = ? AND status = 'expired' AND last_error IS 'withdrawn'`,
        dedupeKey,
      )
      .toArray().length > 0
  );
}

/**
 * 取り下げた通知を、送信待ちに戻す。戻したら、その行の ID を返す。
 * 戻すのは、取り下げた行（`expired`・理由 `withdrawn`）で、予定がまだ始まっていないときだけ。
 * 送れた行・送信中の行・失敗の行・予定が始まって終えた行は変えない（送信済みを送り直す経路にしない）。
 * 戻してよいか（判定が有効で、版と timing が同じ）は、呼ぶ側が確かめる。
 * 確かめと書き込みは 1 つの UPDATE。2 回呼んでも、並行に動いても、戻るのは 1 回。
 * 送るときの決まり（夜間・1 日の上限・開始後は送らない・送り直しの上限）は、ほかの通知と同じ。
 * `proposalId` を渡すと、ボタンの行き先をその提案にする（渡さなければ、前のまま）。
 */
export function restoreWithdrawnNotification(
  sql: SqlStorage,
  dedupeKey: string,
  nowMs: number,
  proposalId?: string,
): number | undefined {
  const row = sql
    .exec<{ id: number }>(
      `UPDATE outbox
       SET status = 'pending', last_error = NULL, updated_at = ?,
           proposal_id = coalesce(?, proposal_id)
       WHERE dedupe_key = ? AND status = 'expired' AND last_error IS 'withdrawn'
         AND event_starts_at > ?
       RETURNING id`,
      nowMs,
      proposalId ?? null,
      dedupeKey,
      nowMs,
    )
    .toArray()[0];
  if (!row) return undefined;
  logEvent("outbox", { id: row.id, status: "pending", restored: true });
  return row.id;
}

/** 途中で落ちて「送信中」のまま残った通知を、送信待ちに戻す。上限に達していたら終える。 */
function releaseStaleClaims(sql: SqlStorage, nowMs: number): void {
  const rows = sql
    .exec<{ id: number; status: OutboxStatus }>(
      `UPDATE outbox
       SET status = CASE WHEN attempts >= ? THEN 'failed' ELSE 'pending' END,
           last_error = 'interrupted', updated_at = ?
       WHERE status = 'sending' AND claimed_at <= ?
       RETURNING id, status`,
      MAX_ATTEMPTS,
      nowMs,
      nowMs - CLAIM_STALE_MS,
    )
    .toArray();
  for (const row of rows)
    logEvent("outbox", { id: row.id, status: row.status, error: "interrupted" });
}

/** 予定が始まった通知は、送らずに終える。 */
function expireStarted(sql: SqlStorage, nowMs: number): void {
  const rows = sql
    .exec<{ id: number }>(
      `UPDATE outbox SET status = 'expired', updated_at = ?
       WHERE status = 'pending' AND event_starts_at <= ?
       RETURNING id`,
      nowMs,
      nowMs,
    )
    .toArray();
  for (const row of rows) logEvent("outbox", { id: row.id, status: "expired" });
}

/**
 * 通知 1 件を「送信中」にする。取れたら、その行を返す。
 * 送信待ちであること・予定が始まっていないこと・今日の件数が上限より少ないことを、
 * 1 つの UPDATE で確かめる。巡回が並行に 2 本動いても、同じ通知を 2 回取れず、上限も超えない。
 * 件数には、送信済みに加えて送信中も数える。
 */
function claim(
  sql: SqlStorage,
  id: number,
  now: Date,
): { sequence_id: string; kind: string; attempts: number } | undefined {
  const nowMs = now.getTime();
  return sql
    .exec<{ sequence_id: string; kind: string; attempts: number }>(
      `UPDATE outbox
       SET status = 'sending', claimed_at = ?, attempts = attempts + 1, updated_at = ?
       WHERE id = ? AND status = 'pending' AND event_starts_at > ?
         AND (SELECT count(*) FROM outbox
              WHERE status = 'sending' OR (status = 'sent' AND sent_at >= ?)) < ?
       RETURNING sequence_id, kind, attempts`,
      nowMs,
      nowMs,
      id,
      nowMs,
      startOfJstDay(now),
      DAILY_LIMIT,
    )
    .toArray()[0];
}

/**
 * 貯まった通知を送る。巡回のたびに呼ぶ。
 * - 22:00〜7:00（日本時間）は送らない。7:00 以降の最初の巡回で送る。
 * - 予定が始まっていたら、送らずに expired にする。
 * - 送信に成功した通知が今日（日本時間）3 件に達したら、残りは次の日に持ち越す。
 * - 失敗したら pending に戻し、次の巡回で送り直す。MAX_ATTEMPTS 回で failed にする。
 *
 * 時刻は、巡回の開始時刻でなく、ここが動く時点の実時刻（clock）で読む。
 * 巡回の前段（受信箱）や先の送信が長引いても、送る直前の時刻で判定するため。
 */
export async function flushOutbox(
  context: { storage: DurableObjectStorage; clock?: () => Date; actionsFor?: ActionsFor },
  sender: NotificationSender | undefined,
): Promise<void> {
  const sql = context.storage.sql;
  const clock = context.clock ?? (() => new Date());
  const startedAt = clock();

  releaseStaleClaims(sql, startedAt.getTime());
  expireStarted(sql, startedAt.getTime());
  if (isQuietHours(startedAt)) return;

  // 始まるのが早い予定から。1 回の巡回で試すのは、1 日の上限の件数まで。
  const candidates = sql
    .exec<{ id: number }>(
      "SELECT id FROM outbox WHERE status = 'pending' ORDER BY event_starts_at, id LIMIT ?",
      DAILY_LIMIT,
    )
    .toArray();
  if (candidates.length === 0) return;
  if (!sender) {
    // 送信先の設定が無い。送ろうとした回数に数えず、貯めたままにする。
    logEvent("outbox_skipped", { reason: "not_configured" });
    return;
  }

  for (const { id } of candidates) {
    // 1 件ごとに、送る直前の時刻で判定する。先の送信の間に 22:00 や予定の開始をまたいだら送らない。
    const now = clock();
    if (isQuietHours(now)) break;
    const nowMs = now.getTime();
    const claimed = claim(sql, id, now);
    if (!claimed) continue;

    // ボタンは送る直前に作る。作れなければ、ボタン無しで送る。
    const actions = await context.actionsFor?.(id, now).catch(() => undefined);

    const result = isNotificationKind(claimed.kind)
      ? await sender.send({
          sequenceId: claimed.sequence_id,
          ...messageFor(claimed.kind),
          ...(actions?.length ? { actions } : {}),
        })
      : ({ ok: false, reason: "unknown_kind" } as const);

    if (result.ok) {
      // 届いた事実を残す。送信中のあいだに状態が変わっていても、送信済みにする。
      sql.exec(
        `UPDATE outbox SET status = 'sent', sent_at = ?, last_error = NULL, updated_at = ?
         WHERE id = ?`,
        nowMs,
        nowMs,
        id,
      );
      logEvent("outbox", { id, status: "sent" });
      continue;
    }
    const giveUp = claimed.attempts >= MAX_ATTEMPTS || result.reason === "unknown_kind";
    const status: OutboxStatus = giveUp ? "failed" : "pending";
    // 送信中のあいだに別の巡回が状態を変えていたら、上書きしない。
    sql.exec(
      `UPDATE outbox SET status = ?, last_error = ?, updated_at = ?
       WHERE id = ? AND status = 'sending'`,
      status,
      result.reason,
      nowMs,
      id,
    );
    logEvent("outbox", { id, status, error: result.reason, attempts: claimed.attempts });
  }
}
