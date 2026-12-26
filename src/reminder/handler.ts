import { getProposal } from "../approval/proposals";
import type { InboxHandler } from "../inbox/handlers";
import { getActiveJudgment } from "../judge/store";
import { logEvent } from "../log";
import { enqueueNotification } from "../outbox/outbox";
import { readReminderPayload, reminderOutboxKey } from "./types";

/** 出来事の中身が、決まった形でない。本文は持たない。 */
export class ReminderPayloadError extends Error {
  override name = "ReminderPayloadError";
}

/**
 * `reminder.due`（通知の時刻が来た）の処理。送信箱に通知を 1 件貯める。
 *
 * 貯める前に、いまの判定を読んで確かめる。予約の取り消しが間に合わなかった古い予約や、
 * 遅れて動いた予約から通知しないため。
 * - 判定が有効で「知らせる」のまま、版と timing が同じ。
 * - 予定がまだ始まっていない（処理の時点の実時刻で見る）。
 * 確かめに落ちたら、何も貯めずに終える（失敗にしない。やり直しても結果は同じ）。
 *
 * 送信箱の dedupeKey は予定・版・timing で決まる。やり直しても、並行に動いても、通知は 1 件。
 * await は無い（読んでから貯めるまで、ほかの処理が挟まらない）。
 * ログ（`reminder`）に予定の ID は出さない。
 */
export const handleReminderDue: InboxHandler = (event, context) => {
  const payload = readReminderPayload(event.payload);
  if (payload === null) throw new ReminderPayloadError();

  const { storage } = context;
  const now = new Date();
  const judgment = getActiveJudgment(storage.sql, payload.eventId);
  if (
    !judgment ||
    judgment.decision !== "notify" ||
    judgment.eventVersion !== payload.eventVersion ||
    judgment.timing !== payload.timing
  ) {
    logEvent("reminder", { result: "skipped", reason: "stale" });
    return;
  }
  if (judgment.startsAt <= now.getTime()) {
    logEvent("reminder", { result: "skipped", reason: "started" });
    return;
  }

  // 返答待ちの提案があるときだけ、承認のボタンを付ける。無ければボタン無しで通知する。
  const proposal =
    judgment.proposalId === null ? undefined : getProposal(storage.sql, judgment.proposalId);
  const proposalId = proposal?.status === "pending" ? proposal.id : undefined;

  const { created } = enqueueNotification(
    storage,
    {
      dedupeKey: reminderOutboxKey(payload),
      eventStartsAt: new Date(judgment.startsAt),
      kind: "preparation_reminder",
      ...(proposalId === undefined ? {} : { proposalId }),
    },
    now,
  );
  logEvent("reminder", {
    result: created ? "queued" : "duplicate",
    timing: payload.timing,
    buttons: proposalId !== undefined,
  });
};
