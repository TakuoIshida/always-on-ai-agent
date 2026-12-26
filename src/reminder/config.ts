import { QUIET_END_HOUR, QUIET_START_HOUR } from "../outbox/time";

/** 通知の予約が読む vars。 */
export type ReminderEnv = {
  /** 「前日の夕方」の時（日本時間、0 分）。指定が無ければ 18。 */
  REMINDER_EVENING_HOUR?: string;
};

export const DEFAULT_EVENING_HOUR = 18;

export type ReminderConfigResult =
  | { kind: "ok"; eveningHour: number }
  /**
   * 読めない値。既定値で埋めない（気づかないまま別の時刻に通知しない）。
   * - not_hour: 0〜23 の整数でない。
   * - quiet_hours: 通知しない時間帯（22〜7 時）。送信箱が朝 7 時まで止めるので、
   *   「前日の夕方」にならない（22・23 時は当日の朝、0〜6 時は前日の朝に届く）。
   */
  | { kind: "invalid"; reason: "not_hour" | "quiet_hours" };

/** 設定を読む。使える値は、通知を送る時間帯の 7〜21。 */
export function readReminderConfig(env: ReminderEnv): ReminderConfigResult {
  const raw = (env.REMINDER_EVENING_HOUR ?? "").trim();
  if (raw === "") return { kind: "ok", eveningHour: DEFAULT_EVENING_HOUR };
  if (!/^\d{1,2}$/.test(raw)) return { kind: "invalid", reason: "not_hour" };
  const hour = Number(raw);
  if (hour > 23) return { kind: "invalid", reason: "not_hour" };
  if (hour < QUIET_END_HOUR || hour >= QUIET_START_HOUR) {
    return { kind: "invalid", reason: "quiet_hours" };
  }
  return { kind: "ok", eveningHour: hour };
}
