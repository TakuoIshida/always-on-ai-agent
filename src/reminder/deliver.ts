import { safeErrorName, createInboxStep } from "../inbox/step";
import { enqueueEvent } from "../inbox/store";
import { logEvent } from "../log";
import { outboxStep } from "../outbox/step";
import type { PatrolContext } from "../patrol/run";
import { isPaused } from "../runlog/control";
import { handleReminderDue } from "./handler";
import { REMINDER_DUE, type ReminderPayload, readReminderPayload, reminderKey } from "./types";

/**
 * 受信箱のうち `reminder.due` だけを処理する。通知の時刻が来たその場で流すために持つ
 * （巡回の受信箱の処理は、判定で LLM も呼ぶ。タイマーのたびには流さない）。
 * 取り方は巡回の受信箱と同じ（条件付きの UPDATE と、処理中の ID）なので、並行に動いても 1 件は 1 回。
 */
export const dueInboxStep = createInboxStep({ [REMINDER_DUE]: handleReminderDue });

/** この通知の出来事が、すでに受信箱にあるか（状態によらない）。書き込まない。 */
export function hasDueEvent(sql: SqlStorage, payload: ReminderPayload): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM inbox_events WHERE type = ? AND dedupe_key = ?",
        REMINDER_DUE,
        reminderKey(payload),
      )
      .toArray().length > 0
  );
}

/**
 * この通知の出来事の処理が、終わっているか（`done` か `failed`）。書き込まない。
 * 未処理・処理中の出来事は、このあと受信箱の処理が通知を貯める。
 */
export function isDueEventSettled(sql: SqlStorage, payload: ReminderPayload): boolean {
  return (
    sql
      .exec(
        `SELECT 1 FROM inbox_events
         WHERE type = ? AND dedupe_key = ? AND status IN ('done', 'failed')`,
        REMINDER_DUE,
        reminderKey(payload),
      )
      .toArray().length > 0
  );
}

/** 通知の出来事を受信箱に入れる。同じ予定・版・timing は 1 件だけ。 */
export function enqueueDue(storage: DurableObjectStorage, payload: ReminderPayload): boolean {
  return enqueueEvent(storage, {
    type: REMINDER_DUE,
    dedupeKey: reminderKey(payload),
    payload,
  }).created;
}

/**
 * 予約の時刻に SDK が呼ぶ（Agent の `reminderDue`）。
 * 受信箱に入れ、その場で `reminder.due` の処理と送信箱を 1 回流す（次の巡回を待たない）。
 *
 * - 巡回の記録（`patrol_runs`）は書かない。巡回の成功率・空白時間は 15 分ごとの巡回のもの。
 *   カレンダーと判定は動かさない。
 * - 停止中は、何も貯めず、何も送らない。再開後の巡回が、間に合う分を拾う（突き合わせ）。
 * - 例外は外へ出さない。SDK は例外で数秒おきに 3 回までやり直し、そのあと予約を消す。
 *   やり直しに頼らず、受信箱に残った出来事と突き合わせを、次の巡回に任せる。
 * - 2 回呼ばれても、巡回と同時に動いても、通知は 1 件（受信箱と送信箱の dedupeKey）。
 */
export async function onReminderDue(context: PatrolContext, rawPayload: unknown): Promise<void> {
  const sql = context.storage.sql;
  try {
    const payload = readReminderPayload(rawPayload);
    if (payload === null) {
      logEvent("reminder_due", { result: "skipped", reason: "invalid_payload" });
      return;
    }
    if (isPaused(sql)) {
      logEvent("reminder_due", { result: "skipped", reason: "paused" });
      return;
    }
    const created = enqueueDue(context.storage, payload);
    await dueInboxStep.run(context);
    // 受信箱の処理の間に停止されたら、送らない。
    if (!isPaused(sql)) await outboxStep.run(context);
    logEvent("reminder_due", {
      result: created ? "handled" : "duplicate",
      lateMs: Math.max(0, Date.now() - payload.at),
    });
  } catch (error) {
    logEvent("reminder_due", { result: "failed", error: safeErrorName(error) });
  }
}
