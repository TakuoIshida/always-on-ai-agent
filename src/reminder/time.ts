import type { StoredJudgment } from "../judge/store";

/** 日本時間は UTC+9 で固定（夏時間は無い）。送信箱・判定と同じ前提。 */
const JST_OFFSET_MS = 9 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

type Target = Pick<StoredJudgment, "timing" | "startsAt" | "allDay">;

/** 「前日の夕方」で知らせる判定か。終日の予定は、timing によらず前日の夕方。 */
export function usesEveningHour(judgment: Target): boolean {
  return judgment.allDay || judgment.timing !== "one_hour_before";
}

/**
 * 通知の時刻（UNIX ミリ秒）。
 * - one_hour_before: 予定の開始の 1 時間前。
 * - evening_before: 予定の開始日（日本時間）の前日の、eveningHour 時 0 分。
 * - 終日の予定は、one_hour_before でも前日の夕方にする。終日の開始は日本時間の 0 時なので、
 *   1 時間前は前日の 23 時（通知しない時間帯）。朝 7 時まで待つと予定は始まっていて、送信箱が送らない。
 */
export function reminderTime(judgment: Target, eveningHour: number): number {
  if (!usesEveningHour(judgment)) return judgment.startsAt - HOUR_MS;
  const shifted = judgment.startsAt + JST_OFFSET_MS;
  const startOfDay = shifted - (((shifted % DAY_MS) + DAY_MS) % DAY_MS) - JST_OFFSET_MS;
  return startOfDay - DAY_MS + eveningHour * HOUR_MS;
}

export type ReminderPlan =
  /** まだ先。この時刻に予約する。 */
  | { kind: "schedule"; at: number }
  /** 通知の時刻を過ぎたが、予定はまだ始まっていない。すぐに通知する。 */
  | { kind: "due"; at: number }
  /** 通知しない。started: 予定が始まった。no_evening_hour: 夕方の時刻の設定が読めない。 */
  | { kind: "none"; reason: "started" | "no_evening_hour" };

/**
 * 判定 1 件をどう扱うかを決める。eveningHour が null（設定が読めない）のとき、
 * 前日の夕方に知らせる判定は予約しない（1 時間前の判定は、設定によらず進める）。
 *
 * 通知の時刻を過ぎていたら、予定の開始まではすぐに通知する（判定が遅れた・直前に入った予定・
 * 最初の同期・callback が動かなかった、のどれでも同じ）。「前日の夕方」を逃した予定も、
 * 当日に 1 時間前まで待たずにすぐ通知する。前日に知らせるほど準備に時間が要る予定なので、
 * 遅れた分をさらに遅らせない。夜間（22〜7 時）は、送信箱が朝 7 時に回す。
 */
export function planReminder(
  judgment: Target,
  nowMs: number,
  eveningHour: number | null,
): ReminderPlan {
  if (judgment.startsAt <= nowMs) return { kind: "none", reason: "started" };
  if (eveningHour === null && usesEveningHour(judgment)) {
    return { kind: "none", reason: "no_evening_hour" };
  }
  const at = reminderTime(judgment, eveningHour ?? 0);
  return at <= nowMs ? { kind: "due", at } : { kind: "schedule", at };
}
