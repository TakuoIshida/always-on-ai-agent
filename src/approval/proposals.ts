import { logEvent } from "../log";

export type ProposalStatus = "pending" | "approved" | "rejected" | "invalidated" | "expired";

/** 提案を作るときに渡すもの。title と suggestions は外から来た文字列なので、データとしてだけ扱う。 */
export type NewProposal = {
  /** 予定の ID。 */
  eventId: string;
  /** 予定の版（カレンダーの `updated`）。 */
  eventVersion: string;
  /** 予定名。ログと通知に出さない。 */
  title: string;
  startsAt: Date;
  endsAt: Date;
  allDay: boolean;
  /** 準備タスクの案（短い文の配列）。承認されると、これが準備タスク 1 件の中身になる。 */
  suggestions: readonly string[];
};

export type Proposal = {
  id: string;
  eventId: string;
  eventVersion: string;
  title: string;
  /** UNIX ミリ秒。承認の期限でもある。 */
  startsAt: number;
  endsAt: number;
  allDay: boolean;
  suggestions: string[];
  status: ProposalStatus;
};

type ProposalRow = {
  id: string;
  event_id: string;
  event_version: string;
  title: string;
  starts_at: number;
  ends_at: number;
  all_day: number;
  suggestions: string;
  status: ProposalStatus;
};

function parseSuggestions(json: string): string[] {
  try {
    const value: unknown = JSON.parse(json);
    if (!Array.isArray(value)) return [];
    return value.filter((item): item is string => typeof item === "string");
  } catch {
    return [];
  }
}

/**
 * 提案を作る。同じ予定の同じ版には 1 件だけ（重複して呼ばれたら、何も足さずに既存の ID を返す）。
 * 新しく作ったときは、同じ予定のほかの返答待ちの提案を無効にする（古い版の提案を実行させない）。
 * 予定が変わって新しい版の提案を作る流れでは、これだけを呼べばよい
 * （先に invalidateProposalsForEvent を呼ぶ必要は無い）。
 * ID は乱数（UUID）。status は返した提案のいまの状態（既存の提案は、返答待ちとは限らない）。
 */
export function createProposal(
  storage: DurableObjectStorage,
  input: NewProposal,
  now: Date = new Date(),
): { id: string; created: boolean; status: ProposalStatus } {
  const startsAt = input.startsAt.getTime();
  const endsAt = input.endsAt.getTime();
  if (Number.isNaN(startsAt) || Number.isNaN(endsAt)) {
    throw new RangeError("startsAt / endsAt が日時でない");
  }
  if (!input.eventId || !input.eventVersion) throw new RangeError("予定の ID か版が空");
  if (
    input.suggestions.length === 0 ||
    input.suggestions.some((item) => typeof item !== "string" || item.trim() === "")
  ) {
    throw new RangeError("準備タスクの案が空");
  }

  const nowMs = now.getTime();
  return storage.transactionSync(() => {
    const inserted = storage.sql
      .exec<{ id: string }>(
        `INSERT INTO proposals
           (id, event_id, event_version, title, starts_at, ends_at, all_day, suggestions,
            created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (event_id, event_version) DO NOTHING
         RETURNING id`,
        crypto.randomUUID(),
        input.eventId,
        input.eventVersion,
        input.title,
        startsAt,
        endsAt,
        input.allDay ? 1 : 0,
        JSON.stringify(input.suggestions),
        nowMs,
        nowMs,
      )
      .toArray()[0];
    if (!inserted) {
      const existing = storage.sql
        .exec<{ id: string; status: ProposalStatus }>(
          "SELECT id, status FROM proposals WHERE event_id = ? AND event_version = ?",
          input.eventId,
          input.eventVersion,
        )
        .one();
      return { id: existing.id, created: false, status: existing.status };
    }
    const superseded = storage.sql
      .exec(
        `UPDATE proposals SET status = 'invalidated', updated_at = ?
         WHERE event_id = ? AND id <> ? AND status = 'pending'
         RETURNING id`,
        nowMs,
        input.eventId,
        inserted.id,
      )
      .toArray().length;
    logEvent("approval_proposal", { proposalId: inserted.id, result: "created", superseded });
    return { id: inserted.id, created: true, status: "pending" };
  });
}

/**
 * 予定が消えた・準備が要らなくなったときに呼ぶ。その予定の、まだ返答の無い提案を無効にする。
 * 無効にした件数を返す。承認・却下が済んだ提案は変えない。
 *
 * exceptVersion を渡すと、その版の提案は残す。「無効にする → 同じ版の提案を作る」の順で呼ぶ処理が
 * 途中で落ちてやり直されても、作ったばかりの今の版の提案を無効にしないため。
 */
export function invalidateProposalsForEvent(
  storage: DurableObjectStorage,
  eventId: string,
  now: Date = new Date(),
  options: { exceptVersion?: string } = {},
): number {
  const except = options.exceptVersion;
  const rows = storage.sql
    .exec<{ id: string }>(
      `UPDATE proposals SET status = 'invalidated', updated_at = ?
       WHERE event_id = ? AND status = 'pending'${except === undefined ? "" : " AND event_version <> ?"}
       RETURNING id`,
      now.getTime(),
      eventId,
      ...(except === undefined ? [] : [except]),
    )
    .toArray();
  for (const row of rows)
    logEvent("approval_proposal", { proposalId: row.id, result: "invalidated" });
  return rows.length;
}

export function getProposal(sql: SqlStorage, id: string): Proposal | undefined {
  const row = sql
    .exec<ProposalRow>(
      `SELECT id, event_id, event_version, title, starts_at, ends_at, all_day, suggestions, status
       FROM proposals WHERE id = ?`,
      id,
    )
    .toArray()[0];
  if (!row) return undefined;
  return {
    id: row.id,
    eventId: row.event_id,
    eventVersion: row.event_version,
    title: row.title,
    startsAt: row.starts_at,
    endsAt: row.ends_at,
    allDay: row.all_day === 1,
    suggestions: parseSuggestions(row.suggestions),
    status: row.status,
  };
}

/** 「詳細を見る」に出す中身。 */
export type ProposalView = {
  title: string;
  startsAt: number;
  endsAt: number;
  allDay: boolean;
  suggestions: string[];
};

/**
 * 「詳細を見る」の中身を返す。無効・期限切れ・署名の期限が今の開始時刻と違う提案は null。
 * 承認・却下が済んだ提案は、予定が始まるまで見られる。
 */
export function viewProposal(
  storage: DurableObjectStorage,
  proposalId: string,
  expiresAt: number,
  now: Date = new Date(),
): ProposalView | null {
  const proposal = getProposal(storage.sql, proposalId);
  const visible =
    proposal !== undefined &&
    proposal.status !== "invalidated" &&
    proposal.status !== "expired" &&
    proposal.startsAt === expiresAt &&
    now.getTime() < proposal.startsAt;
  logEvent("approval", { proposalId, action: "view", result: visible ? "shown" : "invalid" });
  if (!visible) return null;
  return {
    title: proposal.title,
    startsAt: proposal.startsAt,
    endsAt: proposal.endsAt,
    allDay: proposal.allDay,
    suggestions: proposal.suggestions,
  };
}
