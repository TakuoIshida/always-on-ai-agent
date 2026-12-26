import { type Timing, TIMINGS } from "../judge/types";

/** 受信箱の出来事の種類。通知の時刻が来た。 */
export const REMINDER_DUE = "reminder.due";

/** schedule() に渡す、Agent のメソッド名。 */
export const REMINDER_CALLBACK = "reminderDue";

/**
 * 予約と受信箱の出来事の中身。どの予定の・どの版の・どの timing の通知かを持つ。
 * 予定名は持たない。予定の ID が入るので、ログに出さない。
 */
export type ReminderPayload = {
  eventId: string;
  /** 予定の版（カレンダーの `updated`）。版が変わったら、この予約は古い。 */
  eventVersion: string;
  timing: Timing;
  /** 通知の時刻（UNIX ミリ秒）。夕方の時刻の設定を変えたら、予約し直すために持つ。 */
  at: number;
  /** 予定の開始（UNIX ミリ秒）。 */
  startsAt: number;
};

/** 決まった形のときだけ返す。 */
export function readReminderPayload(value: unknown): ReminderPayload | null {
  if (typeof value !== "object" || value === null) return null;
  const { eventId, eventVersion, timing, at, startsAt } = value as Record<string, unknown>;
  if (
    typeof eventId !== "string" ||
    eventId === "" ||
    typeof eventVersion !== "string" ||
    eventVersion === "" ||
    !TIMINGS.includes(timing as Timing) ||
    typeof at !== "number" ||
    !Number.isFinite(at) ||
    typeof startsAt !== "number" ||
    !Number.isFinite(startsAt)
  ) {
    return null;
  }
  return { eventId, eventVersion, timing: timing as Timing, at, startsAt };
}

/**
 * 同じ予定・同じ版・同じ timing を 1 つにまとめるキー。受信箱と送信箱の dedupeKey に使う。
 * 通知の時刻（at）は含めない（設定を変えて予約し直しても、通知は 1 件のまま）。
 */
export function reminderKey(
  target: Pick<ReminderPayload, "eventId" | "eventVersion" | "timing">,
): string {
  return JSON.stringify([target.eventId, target.eventVersion, target.timing]);
}

const OUTBOX_PREFIX = "reminder:";

/** 送信箱の dedupeKey。 */
export function reminderOutboxKey(
  target: Pick<ReminderPayload, "eventId" | "eventVersion" | "timing">,
): string {
  return OUTBOX_PREFIX + reminderKey(target);
}

/** 送信箱の dedupeKey から、どの予定の・どの版の・どの timing の通知かを読む。ほかの通知なら null。 */
export function readReminderOutboxKey(
  dedupeKey: string,
): Pick<ReminderPayload, "eventId" | "eventVersion" | "timing"> | null {
  if (!dedupeKey.startsWith(OUTBOX_PREFIX)) return null;
  try {
    const value: unknown = JSON.parse(dedupeKey.slice(OUTBOX_PREFIX.length));
    if (!Array.isArray(value) || value.length !== 3) return null;
    const [eventId, eventVersion, timing] = value as unknown[];
    if (typeof eventId !== "string" || typeof eventVersion !== "string") return null;
    if (!TIMINGS.includes(timing as Timing)) return null;
    return { eventId, eventVersion, timing: timing as Timing };
  } catch {
    return null;
  }
}

/** SDK の予約 1 件（通知の分だけ）。 */
export type ScheduledReminder = { id: string; payload: unknown };

/**
 * 予約の操作。Agent が SDK の schedule() / listSchedules() / cancelSchedule() につなぐ。
 * 予約そのもの（時刻・payload）は SDK が持つ。自作の表は無い。
 */
export type ReminderScheduler = {
  /** 通知の予約をすべて返す（巡回の予約は含めない）。 */
  list: () => Promise<ScheduledReminder[]>;
  /** payload.at の時刻に予約する。同じ payload の予約がすでにあれば、増やさない。 */
  set: (payload: ReminderPayload) => Promise<void>;
  cancel: (id: string) => Promise<void>;
};
