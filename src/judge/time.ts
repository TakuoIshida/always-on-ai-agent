import { dateOnlyToMs, isDateOnly, isOffsetDateTime } from "../calendar/time";
import type { JudgeInput } from "./types";

/** 日本時間は UTC+9 で固定（夏時間は無い）。src/outbox/time.ts と同じ前提。 */
const JST_OFFSET_MS = 9 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const JST = "Asia/Tokyo";
const WEEKDAYS = ["日", "月", "火", "水", "木", "金", "土"] as const;

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

/** UTC として読んだ Date の日付を `YYYY-MM-DD (曜)` にする。 */
function formatDay(shifted: Date): string {
  const day = `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}`;
  return `${day} (${WEEKDAYS[shifted.getUTCDay()]})`;
}

/** 瞬間（ミリ秒）を、日本時間の `YYYY-MM-DD (曜) HH:MM` にする。 */
export function formatJstDateTime(ms: number): string {
  const shifted = new Date(ms + JST_OFFSET_MS);
  return `${formatDay(shifted)} ${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}`;
}

/** 日付だけ（YYYY-MM-DD）を `YYYY-MM-DD (曜)` にする。daysOffset で日をずらす。 */
export function formatDateOnly(date: string, daysOffset = 0): string {
  return formatDay(new Date(Date.parse(`${date}T00:00:00Z`) + daysOffset * DAY_MS));
}

export type EventBounds = { startMs: number; endMs: number };

/**
 * 予定の始まりと終わりの瞬間（ミリ秒）。形が読めなければ null。
 * 終日の予定は、日本時間の 0 時で数える（通知の時間帯・1 日の件数と同じ、日本時間の前提）。
 */
export function judgeEventBounds(
  event: Pick<JudgeInput, "start" | "end" | "allDay">,
): EventBounds | null {
  if (event.allDay) {
    if (!isDateOnly(event.start) || !isDateOnly(event.end)) return null;
    return { startMs: dateOnlyToMs(event.start, JST), endMs: dateOnlyToMs(event.end, JST) };
  }
  if (!isOffsetDateTime(event.start) || !isOffsetDateTime(event.end)) return null;
  return { startMs: Date.parse(event.start), endMs: Date.parse(event.end) };
}
