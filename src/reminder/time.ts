import type { StoredJudgment } from "../judge/store";
import { isQuietHours, QUIET_END_HOUR } from "../outbox/time";

/** 日本時間は UTC+9 で固定（夏時間は無い）。送信箱・判定と同じ前提。 */
const JST_OFFSET_MS = 9 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

type Target = Pick<StoredJudgment, "timing" | "startsAt" | "allDay">;

/** その時刻を含む日本時間の 1 日が始まる時刻。 */
function startOfJstDay(ms: number): number {
  const shifted = ms + JST_OFFSET_MS;
  return shifted - (((shifted % DAY_MS) + DAY_MS) % DAY_MS) - JST_OFFSET_MS;
}

/** 開始の 1 時間前が、通知しない時間帯（22〜7 時）に当たるか。境界は送信箱の isQuietHours と同じ。 */
function hourBeforeIsQuiet(judgment: Target): boolean {
  return isQuietHours(new Date(judgment.startsAt - HOUR_MS));
}

/**
 * 夕方の時刻（eveningHour）で知らせる判定か。
 * 終日の予定と、1 時間前が夜間に当たる予定は、timing によらず夕方の時刻に知らせる。
 */
export function usesEveningHour(judgment: Target): boolean {
  return judgment.allDay || judgment.timing !== "one_hour_before" || hourBeforeIsQuiet(judgment);
}

/**
 * 通知の時刻（UNIX ミリ秒）。
 * - one_hour_before: 予定の開始の 1 時間前。
 * - evening_before: 予定の開始日（日本時間）の前日の、eveningHour 時 0 分。
 * - 終日の予定は、one_hour_before でも前日の夕方にする。終日の開始は日本時間の 0 時なので、
 *   1 時間前は前日の 23 時（通知しない時間帯）。朝 7 時まで待つと予定は始まっていて、送信箱が送らない。
 * - one_hour_before の 1 時間前が夜間（22〜7 時）に当たるときは、その夜間の直前の eveningHour 時に
 *   繰り上げる（7:30 開始 → 前日の夕方。23:30 開始 → 当日の夕方）。夜間は送信箱が送らないので、
 *   そのままだと届かないか、開始の直前まで遅れる。
 */
export function reminderTime(judgment: Target, eveningHour: number): number {
  if (!usesEveningHour(judgment)) return judgment.startsAt - HOUR_MS;
  if (!judgment.allDay && judgment.timing === "one_hour_before") {
    // 夜間は 22 時から翌 7 時。0〜7 時なら、夜間が始まったのは前の日。
    const hourBefore = judgment.startsAt - HOUR_MS;
    const dayStart = startOfJstDay(hourBefore);
    const afterMidnight = hourBefore - dayStart < QUIET_END_HOUR * HOUR_MS;
    return dayStart - (afterMidnight ? DAY_MS : 0) + eveningHour * HOUR_MS;
  }
  return startOfJstDay(judgment.startsAt) - DAY_MS + eveningHour * HOUR_MS;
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
 * 夕方の時刻に知らせる判定は予約しない（夜間に当たらない 1 時間前の判定は、設定によらず進める）。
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
