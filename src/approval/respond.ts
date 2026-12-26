import type { InboxHandler } from "../inbox/handlers";
import { enqueueEvent } from "../inbox/store";
import { logEvent } from "../log";
import { getProposal } from "./proposals";

/** 承認・却下の返答を受信箱に入れるときの種類。dedupeKey は提案の ID。 */
export const APPROVAL_RESPONDED = "approval.responded";

export type ResponseAction = "approve" | "reject";

/**
 * 受け口の結果。
 * - accepted: 受信箱に入れた。
 * - duplicate: すでに返答がある（最初の返答だけが有効）。
 * - invalid: 提案が無い・無効・期限切れ・署名の期限が今の開始時刻と違う。
 */
export type AcceptResult = "accepted" | "duplicate" | "invalid";

type ResponsePayload = { proposalId: string; action: ResponseAction };

function isResponsePayload(value: unknown): value is ResponsePayload {
  if (typeof value !== "object" || value === null) return false;
  const { proposalId, action } = value as Record<string, unknown>;
  return typeof proposalId === "string" && (action === "approve" || action === "reject");
}

/**
 * 署名の確認を通った返答を受け取り、受信箱に入れる。準備タスクの登録はしない（受信箱の処理が行う）。
 * 同じ提案への 2 回目以降の返答は、受信箱で 1 件にまとまり、何も変えない。
 */
export function acceptResponse(
  storage: DurableObjectStorage,
  input: { proposalId: string; action: ResponseAction; expiresAt: number },
  now: Date = new Date(),
): AcceptResult {
  const result = storage.transactionSync((): AcceptResult => {
    const proposal = getProposal(storage.sql, input.proposalId);
    if (!proposal) return "invalid";
    if (proposal.status === "approved" || proposal.status === "rejected") return "duplicate";
    if (proposal.status !== "pending") return "invalid";
    if (proposal.startsAt !== input.expiresAt || now.getTime() >= proposal.startsAt) {
      return "invalid";
    }
    const { created } = enqueueEvent(
      storage,
      {
        type: APPROVAL_RESPONDED,
        dedupeKey: proposal.id,
        payload: { proposalId: proposal.id, action: input.action } satisfies ResponsePayload,
      },
      now,
    );
    return created ? "accepted" : "duplicate";
  });
  logEvent("approval", { proposalId: input.proposalId, action: input.action, result });
  return result;
}

/** 受信箱の処理の結果（ログに出す種類）。 */
export type ApplyResult =
  | "registered"
  | "rejected"
  /** すでに返答を反映済み。何も変えない。 */
  | "already_responded"
  /** 予定が変わって無効になっていた。 */
  | "invalidated"
  /** 予定が始まっていた。 */
  | "expired"
  | "not_found";

/**
 * 返答を提案に反映する。承認なら準備タスクを 1 件登録する。
 * 状態の確認から登録までを 1 つのトランザクションで行う。途中で落ちてやり直しても、
 * 提案が返答待ちのときだけ進み、prep_tasks.proposal_id が UNIQUE なので、準備タスクは 1 件のまま。
 */
export function applyResponse(
  storage: DurableObjectStorage,
  response: ResponsePayload,
  now: Date,
): ApplyResult {
  const nowMs = now.getTime();
  const sql = storage.sql;
  return storage.transactionSync((): ApplyResult => {
    const proposal = getProposal(sql, response.proposalId);
    if (!proposal) return "not_found";
    if (proposal.status === "approved" || proposal.status === "rejected") {
      return "already_responded";
    }
    if (proposal.status === "invalidated") return "invalidated";
    if (proposal.status === "expired") return "expired";
    if (nowMs >= proposal.startsAt) {
      sql.exec(
        "UPDATE proposals SET status = 'expired', updated_at = ? WHERE id = ? AND status = 'pending'",
        nowMs,
        proposal.id,
      );
      return "expired";
    }
    if (response.action === "reject") {
      sql.exec(
        `UPDATE proposals SET status = 'rejected', responded_at = ?, updated_at = ?
         WHERE id = ? AND status = 'pending'`,
        nowMs,
        nowMs,
        proposal.id,
      );
      return "rejected";
    }
    // 返答待ちの確認と同じトランザクションなので、ふつうは衝突しない。ON CONFLICT は二重の守り:
    // 準備タスクがあるのに提案が返答待ちの状態（手での修正など）でも、例外にせず 1 件のままにする。
    sql.exec(
      `INSERT INTO prep_tasks (proposal_id, event_id, items, registered_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (proposal_id) DO NOTHING`,
      proposal.id,
      proposal.eventId,
      JSON.stringify(proposal.suggestions),
      nowMs,
    );
    sql.exec(
      `UPDATE proposals SET status = 'approved', responded_at = ?, updated_at = ?
       WHERE id = ? AND status = 'pending'`,
      nowMs,
      nowMs,
      proposal.id,
    );
    return "registered";
  });
}

/**
 * 受信箱の処理（`approval.responded`）を作る。
 * 時刻は巡回の開始時刻でなく、処理する時点の実時刻で読む（受け付けたあとに予定が始まることがある）。
 */
export function createApprovalRespondedHandler(clock: () => Date = () => new Date()): InboxHandler {
  return (event, context) => {
    if (!isResponsePayload(event.payload)) {
      // やり直しても直らないので、例外にせず終える。
      logEvent("approval", { result: "bad_payload" });
      return;
    }
    const result = applyResponse(context.storage, event.payload, clock());
    logEvent("approval", {
      proposalId: event.payload.proposalId,
      action: event.payload.action,
      result,
    });
  };
}

/** 受信箱に登録する処理。 */
export const handleApprovalResponded: InboxHandler = createApprovalRespondedHandler();
