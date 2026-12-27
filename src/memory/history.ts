import { logEvent } from "../log";
import { memoryConfig } from "./config";
import { pruneInboxEvents, pruneJudgments, prunePrepTasks } from "./prune";

/**
 * 履歴。新しい表は持たず、いまある行をそのまま履歴として扱う。
 * - 通知の履歴 = 送信箱（outbox）の行。どの予定に（event_id）・いつの開始の予定として
 *   （event_starts_at）・どの timing で（timing）・いつ貯めたか（created_at）・送れたか（status = sent、
 *   sent_at）・取り下げ / 期限切れか（status = expired。取り下げは last_error = withdrawn）。
 * - 承認の履歴 = 提案（proposals）の行。どの提案に（id）・承認 / 却下が（status）・いつ（responded_at）。
 * - 指示の書き換えの記録 = instruction_changes。
 * 外から見るのは viewHistory（GET /admin/history）。予定名・案の本文は返さない。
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
  /** 判定（有効な行と、取り消しの行）。 */
  judgments: number;
};

/**
 * 保存期間（90 日）を過ぎた履歴を消す。巡回のたびに呼ぶ。
 *
 * - 消すのは、記録してから 90 日を**過ぎた**行（ちょうど 90 日の行は残す）。古い順に、表ごとに
 *   `limit` 件まで、6 つの表を合わせて `total` 件まで。残りは次の巡回で消す。
 *   合計の上限は、書き込み枠（10 万行/日）に収めるため（src/memory/config.ts の pruneTotalPerRun）。
 *   受信箱 → 準備タスク → 提案 → 送信箱 → 判定 → 指示の書き換えの記録の順に使い、使い切ったら、
 *   後ろの表は読まずに次の巡回へ回す。予定名・案を持つ表（受信箱・準備タスク・提案）を先にする。
 * - 通知と提案は、予定がすでに始まっている行だけを消す。始まっていない予定の行は、重複の抑止と
 *   承認に使うので、古くても残す（先読みは最長 31 日なので、ふつうは起きない）。
 *   始まった予定は、通知も承認もされない。消しても動きは変わらない。
 * - 受信箱の済んだ行（done・failed）と、登録した準備タスクも、同じ条件で消す（src/memory/prune.ts）。
 *   未処理・処理中の行は消さない。予定の開始時刻を引けない行は、90 日だけで消す。
 *   どちらも提案の開始時刻を見るので、提案より先に消す。
 * - 判定（judgments）も、同じ条件で消す（最後に書いてから 90 日を過ぎ、予定が始まっている）。
 *   予定名も案も持たないが、予定 1 件につき 1 行が残り続けるため。
 * - 読むのは、時刻の索引（outbox_created / proposals_created / instruction_changes_at /
 *   inbox_events_closed / prep_tasks_registered / judgments_updated）の古い側だけ。
 *   消す行が無ければ、何も書かない。
 * - 指示そのもの（instructions）は消さない。
 */
export function pruneHistory(
  sql: SqlStorage,
  nowMs: number,
  options: { retentionMs?: number; limit?: number; total?: number } = {},
): PruneCounts {
  const before = nowMs - (options.retentionMs ?? memoryConfig.retentionMs);
  const limit = options.limit ?? memoryConfig.pruneLimit;
  let remaining = options.total ?? memoryConfig.pruneTotalPerRun;
  // 表 1 つを消す。合計の残りが無ければ、読まずに 0 を返す。
  const take = (prune: (tableLimit: number) => number): number => {
    const tableLimit = Math.min(limit, remaining);
    if (tableLimit <= 0) return 0;
    const deleted = prune(tableLimit);
    remaining -= deleted;
    return deleted;
  };
  const inboxEvents = take((tableLimit) => pruneInboxEvents(sql, nowMs, before, tableLimit));
  const prepTasks = take((tableLimit) => prunePrepTasks(sql, nowMs, before, tableLimit));
  const approvals = take(
    (tableLimit) =>
      sql
        .exec(
          `DELETE FROM proposals WHERE id IN (
             SELECT id FROM proposals INDEXED BY proposals_created
             WHERE created_at < ? AND starts_at <= ?
             ORDER BY created_at LIMIT ?)
           RETURNING id`,
          before,
          nowMs,
          tableLimit,
        )
        .toArray().length,
  );
  const notifications = take(
    (tableLimit) =>
      sql
        .exec(
          `DELETE FROM outbox WHERE id IN (
             SELECT id FROM outbox INDEXED BY outbox_created
             WHERE created_at < ? AND event_starts_at <= ?
             ORDER BY created_at LIMIT ?)
           RETURNING id`,
          before,
          nowMs,
          tableLimit,
        )
        .toArray().length,
  );
  // 判定は予定名も案も持たない。個人の情報を持つ表（上の 4 つ）のあとに、残りで消す。
  const judgments = take((tableLimit) => pruneJudgments(sql, nowMs, before, tableLimit));
  const instructionChanges = take(
    (tableLimit) =>
      sql
        .exec(
          `DELETE FROM instruction_changes WHERE id IN (
             SELECT id FROM instruction_changes INDEXED BY instruction_changes_at
             WHERE at < ? ORDER BY at LIMIT ?)
           RETURNING id`,
          before,
          tableLimit,
        )
        .toArray().length,
  );
  const counts = {
    notifications,
    approvals,
    instructionChanges,
    inboxEvents,
    prepTasks,
    judgments,
  };
  if (Object.values(counts).some((count) => count > 0)) {
    logEvent("memory_prune", counts);
  }
  return counts;
}

export type HistoryNotification = {
  id: number;
  /** 予定の ID。予定に結び付かない通知は null。 */
  eventId: string | null;
  /** 予定の開始（UNIX ミリ秒）。 */
  eventStartsAt: number;
  timing: string | null;
  status: string;
  /** 取り下げ（予定が変わった・消えた）で送らずに終えたか。 */
  withdrawn: boolean;
  /** 貯めた時刻（UNIX ミリ秒）。並びはこの順。 */
  createdAt: number;
  sentAt: number | null;
};

export type HistoryApproval = {
  eventId: string;
  /** 結果。pending / approved / rejected / invalidated / expired。 */
  status: string;
  createdAt: number;
  respondedAt: number | null;
  /** 返答した時刻。返答が無ければ、提案を作った時刻。並びはこの順。 */
  at: number;
};

/** 同じ内容（予定の ID・開始時刻・timing）の通知が 2 件以上ある組。 */
export type HistoryDuplicate = {
  eventId: string;
  eventStartsAt: number;
  timing: string;
  /** 送信箱の行の数（状態によらない）。 */
  count: number;
  /** そのうち送れた数。2 以上なら、同じ通知が重複して届いている。 */
  sent: number;
};

export type HistoryView = {
  days: number;
  /** 見た範囲（UNIX ミリ秒）。since 以上の時刻の行を返す。 */
  since: number;
  until: number;
  /** 通知・承認・重複の組の、それぞれの件数の上限。 */
  limit: number;
  /** 上限を超えて、古い側（重複の組は、件数の少ない側）を落としたか。 */
  truncated: { notifications: boolean; approvals: boolean; duplicates: boolean };
  notifications: HistoryNotification[];
  approvals: HistoryApproval[];
  duplicates: HistoryDuplicate[];
};

/** 上限より 1 件多く読んだ行（古い順）を、新しい側の上限までに切る。 */
function newest<T>(rows: T[], limit: number): { rows: T[]; truncated: boolean } {
  return { rows: rows.slice(Math.max(0, rows.length - limit)), truncated: rows.length > limit };
}

/**
 * 直近 `days` 日の通知と承認の履歴を返す。読むだけで、何も書かない。ログにも出さない。
 *
 * - 返すのは ID・timing・状態・時刻だけ。予定名・準備タスクの案（proposals.title / suggestions）と、
 *   承認の URL を作る材料（提案の ID）、送信箱の内部のキー（dedupe_key / sequence_id）、
 *   失敗の理由（last_error）は読まない。
 * - 通知: 貯めた時刻（created_at）が範囲に入る行。古い順。
 * - 承認: 返答した時刻（無ければ作った時刻）が範囲に入る行。古い順。
 * - 上限（limit）を超えたら、新しい側を残して `truncated` で示す。
 * - 重複の組は、範囲の通知の全体から数える（上限で落とした通知も含む）。
 */
export function viewHistory(
  sql: SqlStorage,
  nowMs: number,
  days: number,
  options: { limit?: number } = {},
): HistoryView {
  if (!Number.isInteger(days) || days < 1 || days > memoryConfig.historyMaxDays) {
    throw new RangeError("days が範囲の外");
  }
  const limit = options.limit ?? memoryConfig.historyLimit;
  const since = nowMs - days * 24 * 60 * 60 * 1000;

  const notifications = newest(
    sql
      .exec<{
        id: number;
        eventId: string | null;
        eventStartsAt: number;
        timing: string | null;
        status: string;
        withdrawn: number;
        createdAt: number;
        sentAt: number | null;
      }>(
        `SELECT * FROM (
           SELECT id, event_id AS eventId, event_starts_at AS eventStartsAt, timing, status,
                  (status = 'expired' AND last_error IS 'withdrawn') AS withdrawn,
                  created_at AS createdAt, sent_at AS sentAt
           FROM outbox INDEXED BY outbox_created
           WHERE created_at >= ?
           ORDER BY created_at DESC, id DESC LIMIT ?)
         ORDER BY createdAt, id`,
        since,
        limit + 1,
      )
      .toArray(),
    limit,
  );

  // 提案は、返答した時刻で範囲に入ることがあるので、作った時刻の索引は使わない
  // （行は 90 日で消えるので、表は小さい）。
  const approvals = newest(
    sql
      .exec<HistoryApproval>(
        `SELECT eventId, status, createdAt, respondedAt, at FROM (
           SELECT id, event_id AS eventId, status, created_at AS createdAt,
                  responded_at AS respondedAt, COALESCE(responded_at, created_at) AS at
           FROM proposals
           WHERE COALESCE(responded_at, created_at) >= ?
           ORDER BY at DESC, created_at DESC, id DESC LIMIT ?)
         ORDER BY at, createdAt, id`,
        since,
        limit + 1,
      )
      .toArray(),
    limit,
  );

  const duplicateRows = sql
    .exec<HistoryDuplicate>(
      `SELECT event_id AS eventId, event_starts_at AS eventStartsAt, timing,
              COUNT(*) AS count, SUM(status = 'sent') AS sent
       FROM outbox INDEXED BY outbox_created
       WHERE created_at >= ? AND event_id IS NOT NULL AND timing IS NOT NULL
       GROUP BY event_id, event_starts_at, timing
       HAVING COUNT(*) >= 2
       ORDER BY sent DESC, count DESC, MIN(created_at), event_id LIMIT ?`,
      since,
      limit + 1,
    )
    .toArray();

  return {
    days,
    since,
    until: nowMs,
    limit,
    truncated: {
      notifications: notifications.truncated,
      approvals: approvals.truncated,
      duplicates: duplicateRows.length > limit,
    },
    notifications: notifications.rows.map((row) => ({ ...row, withdrawn: row.withdrawn === 1 })),
    approvals: approvals.rows,
    duplicates: duplicateRows.slice(0, limit),
  };
}
