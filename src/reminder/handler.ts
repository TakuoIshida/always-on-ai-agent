import { getProposal } from "../approval/proposals";
import type { InboxHandler } from "../inbox/handlers";
import { getActiveJudgment } from "../judge/store";
import { logEvent } from "../log";
import { findNotified } from "../memory/history";
import {
  enqueueNotification,
  relinkNotificationProposal,
  restoreWithdrawnNotification,
} from "../outbox/outbox";
import { type ReminderPayload, readReminderPayload, reminderOutboxKey } from "./types";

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
 *
 * 版だけが変わった予定（同じ予定・同じ開始時刻・同じ timing）に、すでに通知がある（送れた・送信中・
 * 送信待ち）なら、もう貯めない（src/memory/history.ts の `findNotified`）。同じ内容を繰り返し通知しない。
 * 残した通知がまだ送り終えていなければ、ボタンの行き先だけを、いまの版の提案に付け替える。
 * 開始時刻か timing が変わった予定は、別の内容として通知する。
 * 確かめてから貯めるまで await は無いので、並行に動いても、この確かめをすり抜けない。
 * await は無い（読んでから貯めるまで、ほかの処理が挟まらない）。
 * ログ（`reminder`）に予定の ID は出さない。
 */
export const handleReminderDue: InboxHandler = (event, context) => {
  const payload = readReminderPayload(event.payload);
  if (payload === null) throw new ReminderPayloadError();
  queueReminder(context.storage, payload);
};

/**
 * 通知 1 件を、確かめてから送信箱に貯める（handleReminderDue の中身）。
 * 突き合わせ（src/reminder/step.ts）も、抑止したあとで前の版の通知が届かずに終わった予定を
 * 貯め直すために、直に呼ぶ。await は無く、何回呼んでも通知は 1 件。
 * いまの版の行が取り下げ済み（`withdrawn`）なら、行を足さずに送信待ちに戻す（同じ版のまま戻った予定）。
 * 返すのは、この呼び出しで送信箱に行を足したか・送信待ちに戻したか。
 */
export function queueReminder(storage: DurableObjectStorage, payload: ReminderPayload): boolean {
  const now = new Date();
  const judgment = getActiveJudgment(storage.sql, payload.eventId);
  if (
    !judgment ||
    judgment.decision !== "notify" ||
    judgment.eventVersion !== payload.eventVersion ||
    judgment.timing !== payload.timing
  ) {
    logEvent("reminder", { result: "skipped", reason: "stale" });
    return false;
  }
  if (judgment.startsAt <= now.getTime()) {
    logEvent("reminder", { result: "skipped", reason: "started" });
    return false;
  }

  // 返答待ちの提案があるときだけ、承認のボタンを付ける。無ければボタン無しで通知する。
  const proposal =
    judgment.proposalId === null ? undefined : getProposal(storage.sql, judgment.proposalId);
  const proposalId = proposal?.status === "pending" ? proposal.id : undefined;

  const dedupeKey = reminderOutboxKey(payload);
  const notified = findNotified(
    storage.sql,
    { eventId: payload.eventId, startsAt: judgment.startsAt, timing: payload.timing },
    dedupeKey,
  );
  if (notified) {
    const relinked =
      proposalId !== undefined &&
      relinkNotificationProposal(storage.sql, notified.id, proposalId, now.getTime());
    logEvent("reminder", {
      result: "already_notified",
      timing: payload.timing,
      earlier: notified.status,
      relinked,
    });
    return false;
  }

  const { created } = enqueueNotification(
    storage,
    {
      dedupeKey,
      eventStartsAt: new Date(judgment.startsAt),
      kind: "preparation_reminder",
      ...(proposalId === undefined ? {} : { proposalId }),
      subject: { eventId: payload.eventId, timing: payload.timing },
    },
    now,
  );
  // いまの版の行が「取り下げ」なら、送信待ちに戻す（消えて、同じ版のまま戻った予定）。
  // ここまでで、判定が有効で「知らせる」のまま・版と timing が同じ・予定が始まっていない・
  // 同じ内容の通知がほかに無い、を確かめている。送れた行・失敗の行・始まって終えた行は戻さない。
  const restored =
    !created &&
    restoreWithdrawnNotification(storage.sql, dedupeKey, now.getTime(), proposalId) !== undefined;
  logEvent("reminder", {
    result: created ? "queued" : restored ? "restored" : "duplicate",
    timing: payload.timing,
    buttons: proposalId !== undefined,
  });
  return created || restored;
}
