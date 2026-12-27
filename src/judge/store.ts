import type { Decision, Timing } from "./types";

/**
 * 保存した、有効な判定。通知の時刻を決める側（ISH-322）はこれを読む。
 * 予定名と準備タスクの案は持たない（提案の表が持つ。`proposalId` でたどる）。
 */
export type StoredJudgment = {
  eventId: string;
  /** 予定の版（カレンダーの `updated`）。 */
  eventVersion: string;
  decision: Decision;
  /** notify のときだけ入る。 */
  timing: Timing | null;
  /** 予定の開始と終了（UNIX ミリ秒）。終日の予定は日本時間の 0 時。 */
  startsAt: number;
  endsAt: number;
  allDay: boolean;
  /** 判定した時刻（UNIX ミリ秒）。 */
  judgedAt: number;
  /** 承認できる提案の ID。提案が無い・作れなかった・返答待ちでないときは null。 */
  proposalId: string | null;
};

/** 表の 1 行。取り消しの行も含む（判定の処理の中だけで使う）。 */
export type JudgmentRow = {
  eventId: string;
  eventVersion: string;
  status: "active" | "cancelled";
  inboxEventId: number;
};

type Row = {
  event_id: string;
  event_version: string;
  decision: Decision;
  timing: Timing | null;
  starts_at: number;
  ends_at: number;
  all_day: number;
  judged_at: number;
  proposal_id: string | null;
};

const COLUMNS =
  "event_id, event_version, decision, timing, starts_at, ends_at, all_day, judged_at, proposal_id";

function toJudgment(row: Row): StoredJudgment {
  return {
    eventId: row.event_id,
    eventVersion: row.event_version,
    decision: row.decision,
    timing: row.timing,
    startsAt: row.starts_at,
    endsAt: row.ends_at,
    allDay: row.all_day === 1,
    judgedAt: row.judged_at,
    proposalId: row.proposal_id,
  };
}

/** 予定の、いま有効な判定。無い・取り消されたときは undefined。 */
export function getActiveJudgment(sql: SqlStorage, eventId: string): StoredJudgment | undefined {
  const row = sql
    .exec<Row>(`SELECT ${COLUMNS} FROM judgments WHERE event_id = ? AND status = 'active'`, eventId)
    .toArray()[0];
  return row ? toJudgment(row) : undefined;
}

/**
 * 有効な「知らせる」の判定を、予定の開始が早い順に返す。
 * `startsAfterMs` を渡すと、それより後に始まる予定だけ（すでに始まった予定を除く）。
 */
export function listActiveNotifyJudgments(
  sql: SqlStorage,
  options: { startsAfterMs?: number; limit?: number } = {},
): StoredJudgment[] {
  return sql
    .exec<Row>(
      `SELECT ${COLUMNS} FROM judgments INDEXED BY judgments_notify
       WHERE status = 'active' AND decision = 'notify' AND starts_at > ?
       ORDER BY starts_at, event_id
       LIMIT ?`,
      options.startsAfterMs ?? Number.MIN_SAFE_INTEGER,
      options.limit ?? 100,
    )
    .toArray()
    .map(toJudgment);
}

/** 取り消しの行も含めて読む。 */
export function readJudgmentRow(sql: SqlStorage, eventId: string): JudgmentRow | undefined {
  const row = sql
    .exec<{
      event_id: string;
      event_version: string;
      status: "active" | "cancelled";
      inbox_event_id: number;
    }>(
      "SELECT event_id, event_version, status, inbox_event_id FROM judgments WHERE event_id = ?",
      eventId,
    )
    .toArray()[0];
  if (!row) return undefined;
  return {
    eventId: row.event_id,
    eventVersion: row.event_version,
    status: row.status,
    inboxEventId: row.inbox_event_id,
  };
}

export type JudgmentTarget = {
  eventId: string;
  eventVersion: string;
  startsAt: number;
  endsAt: number;
  allDay: boolean;
  /** この書き込みのもとになった受信箱の出来事の ID。 */
  inboxEventId: number;
};

/**
 * 同じ版の有効な判定を、そのまま残す（据え置く）。残したら true。
 * 版（`updated`）・開始・終了・終日かどうかが、どれも同じ有効な判定があるときだけ。
 * 控えを失って入り直した「追加」を、判定し直さないために使う（timing を変えない）。
 * 書くのは `inbox_event_id` だけ。この出来事より古い出来事（やり直しで順番が前後した「削除」など）が、
 * あとから判定を取り消さないようにする。確かめと書き込みは 1 つの UPDATE。
 */
export function keepJudgment(sql: SqlStorage, target: JudgmentTarget): boolean {
  return (
    sql
      .exec(
        `UPDATE judgments SET inbox_event_id = ?
         WHERE event_id = ? AND status = 'active' AND event_version = ?
           AND starts_at = ? AND ends_at = ? AND all_day = ? AND inbox_event_id < ?
         RETURNING event_id`,
        target.inboxEventId,
        target.eventId,
        target.eventVersion,
        target.startsAt,
        target.endsAt,
        target.allDay ? 1 : 0,
        target.inboxEventId,
      )
      .toArray().length === 1
  );
}

/**
 * 予定の判定を取り消しにする（行が無ければ、取り消しの行を作る）。
 * より新しい出来事がすでに書いていたら、何も変えずに false を返す。
 * 取り消しの行を残すのは、やり直しで順番が前後した古い出来事が、あとから判定を作らないため。
 */
export function cancelJudgment(sql: SqlStorage, target: JudgmentTarget, nowMs: number): boolean {
  const written = sql
    .exec(
      `INSERT INTO judgments
         (event_id, event_version, status, starts_at, ends_at, all_day, inbox_event_id, updated_at)
       VALUES (?, ?, 'cancelled', ?, ?, ?, ?, ?)
       ON CONFLICT (event_id) DO UPDATE SET
         event_version = excluded.event_version,
         status = 'cancelled',
         decision = NULL,
         timing = NULL,
         judged_at = NULL,
         proposal_id = NULL,
         starts_at = excluded.starts_at,
         ends_at = excluded.ends_at,
         all_day = excluded.all_day,
         inbox_event_id = excluded.inbox_event_id,
         updated_at = excluded.updated_at
       WHERE judgments.inbox_event_id <= excluded.inbox_event_id
       RETURNING event_id`,
      target.eventId,
      target.eventVersion,
      target.startsAt,
      target.endsAt,
      target.allDay ? 1 : 0,
      target.inboxEventId,
      nowMs,
    )
    .toArray();
  return written.length === 1;
}

/**
 * 判定を有効にして保存する。同じ予定の前の行は置き換える（有効な判定は 1 件だけ）。
 * より新しい出来事がすでに書いていたら、何も変えずに false を返す。
 */
export function saveJudgment(
  sql: SqlStorage,
  target: JudgmentTarget,
  judgment: { decision: Decision; timing: Timing | null; proposalId: string | null },
  nowMs: number,
): boolean {
  const written = sql
    .exec(
      `INSERT INTO judgments
         (event_id, event_version, status, decision, timing, starts_at, ends_at, all_day,
          judged_at, proposal_id, inbox_event_id, updated_at)
       VALUES (?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (event_id) DO UPDATE SET
         event_version = excluded.event_version,
         status = 'active',
         decision = excluded.decision,
         timing = excluded.timing,
         starts_at = excluded.starts_at,
         ends_at = excluded.ends_at,
         all_day = excluded.all_day,
         judged_at = excluded.judged_at,
         proposal_id = excluded.proposal_id,
         inbox_event_id = excluded.inbox_event_id,
         updated_at = excluded.updated_at
       WHERE judgments.inbox_event_id <= excluded.inbox_event_id
       RETURNING event_id`,
      target.eventId,
      target.eventVersion,
      judgment.decision,
      judgment.timing,
      target.startsAt,
      target.endsAt,
      target.allDay ? 1 : 0,
      nowMs,
      judgment.proposalId,
      target.inboxEventId,
      nowMs,
    )
    .toArray();
  return written.length === 1;
}
