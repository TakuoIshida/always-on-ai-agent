import { logEvent } from "../log";
import { memoryConfig } from "./config";
import { pruneInboxEvents, prunePrepTasks } from "./prune";

/**
 * 履歴。新しい表は持たず、いまある行をそのまま履歴として扱う。
 * - 通知の履歴 = 送信箱（outbox）の行。どの予定に（event_id）・いつの開始の予定として
 *   （event_starts_at）・どの timing で（timing）・いつ貯めたか（created_at）・送れたか（status = sent、
 *   sent_at）・取り下げ / 期限切れか（status = expired。取り下げは last_error = withdrawn）。
 * - 承認の履歴 = 提案（proposals）の行。どの提案に（id）・承認 / 却下が（status）・いつ（responded_at）。
 * - 指示の書き換えの記録 = instruction_changes。
 * 履歴を判定の入力には使わない（自動学習はしない）。ここの関数を src/judge/ から呼ばない。
 */

/** 通知の中身。同じ予定・同じ開始時刻・同じ timing なら、同じ内容の通知。版（更新日時）は含めない。 */
export type NotificationSubject = {
  eventId: string;
  /** 予定の開始（UNIX ミリ秒）。 */
  startsAt: number;
  timing: string;
};

export type NotifiedRow = { id: number; status: "pending" | "sending" | "sent" };

/**
 * この内容で、すでに通知したか（ほかの版の通知で）。索引 outbox_subject を 1 回読む。
 *
 * 「通知した」に数える状態:
 * - sent（送れた）・sending（送信中）・pending（送信待ち。このあと送る）。
 * 数えない状態:
 * - expired（期限切れ・取り下げ）: 届いていない。
 * - failed（送り直しの上限）: 届いたと確かめられていない。版が変わったら、もう一度送ってよい。
 *
 * `exceptDedupeKey`（いまの版の通知のキー）の行は除く。いまの版の行があるときの扱いは、
 * 送信箱の dedupe_key（同じキーは 1 件）が決める。
 */
export function findNotified(
  sql: SqlStorage,
  subject: NotificationSubject,
  exceptDedupeKey: string,
): NotifiedRow | undefined {
  return sql
    .exec<NotifiedRow>(
      `SELECT id, status FROM outbox INDEXED BY outbox_subject
       WHERE event_id = ? AND event_starts_at = ? AND timing = ?
         AND status IN ('pending', 'sending', 'sent') AND dedupe_key <> ?
       ORDER BY id LIMIT 1`,
      subject.eventId,
      subject.startsAt,
      subject.timing,
      exceptDedupeKey,
    )
    .toArray()[0];
}

export type PruneCounts = {
  notifications: number;
  approvals: number;
  instructionChanges: number;
  /** 受信箱の済んだ行（done・failed）。 */
  inboxEvents: number;
  /** 登録した準備タスク。 */
  prepTasks: number;
};

/**
 * 保存期間（90 日）を過ぎた履歴を消す。巡回のたびに呼ぶ。
 *
 * - 消すのは、記録してから 90 日を**過ぎた**行（ちょうど 90 日の行は残す）。古い順に、表ごとに
 *   `limit` 件まで。残りは次の巡回で消す。
 * - 通知と提案は、予定がすでに始まっている行だけを消す。始まっていない予定の行は、重複の抑止と
 *   承認に使うので、古くても残す（先読みは最長 31 日なので、ふつうは起きない）。
 *   始まった予定は、通知も承認もされない。消しても動きは変わらない。
 * - 受信箱の済んだ行（done・failed）と、登録した準備タスクも、同じ条件で消す（src/memory/prune.ts）。
 *   未処理・処理中の行は消さない。予定の開始時刻を引けない行は、90 日だけで消す。
 *   どちらも提案の開始時刻を見るので、提案より先に消す。
 * - 読むのは、時刻の索引（outbox_created / proposals_created / instruction_changes_at /
 *   inbox_events_closed / prep_tasks_registered）の古い側だけ。消す行が無ければ、何も書かない。
 * - 指示そのもの（instructions）と、判定（judgments。予定名も案も持たない）は消さない。
 */
export function pruneHistory(
  sql: SqlStorage,
  nowMs: number,
  options: { retentionMs?: number; limit?: number } = {},
): PruneCounts {
  const before = nowMs - (options.retentionMs ?? memoryConfig.retentionMs);
  const limit = options.limit ?? memoryConfig.pruneLimit;
  const inboxEvents = pruneInboxEvents(sql, nowMs, before, limit);
  const prepTasks = prunePrepTasks(sql, nowMs, before, limit);
  const notifications = sql
    .exec(
      `DELETE FROM outbox WHERE id IN (
         SELECT id FROM outbox INDEXED BY outbox_created
         WHERE created_at < ? AND event_starts_at <= ?
         ORDER BY created_at LIMIT ?)
       RETURNING id`,
      before,
      nowMs,
      limit,
    )
    .toArray().length;
  const approvals = sql
    .exec(
      `DELETE FROM proposals WHERE id IN (
         SELECT id FROM proposals INDEXED BY proposals_created
         WHERE created_at < ? AND starts_at <= ?
         ORDER BY created_at LIMIT ?)
       RETURNING id`,
      before,
      nowMs,
      limit,
    )
    .toArray().length;
  const instructionChanges = sql
    .exec(
      `DELETE FROM instruction_changes WHERE id IN (
         SELECT id FROM instruction_changes INDEXED BY instruction_changes_at
         WHERE at < ? ORDER BY at LIMIT ?)
       RETURNING id`,
      before,
      limit,
    )
    .toArray().length;
  const counts = { notifications, approvals, instructionChanges, inboxEvents, prepTasks };
  if (notifications + approvals + instructionChanges + inboxEvents + prepTasks > 0) {
    logEvent("memory_prune", counts);
  }
  return counts;
}
