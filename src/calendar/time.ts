import type { CalendarEvent } from "./types";

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

export function isDateOnly(value: unknown): value is string {
  return typeof value === "string" && DATE_ONLY.test(value) && !Number.isNaN(Date.parse(value));
}

/** ずれ（Z か ±hh:mm）付きの日時か。 */
export function isOffsetDateTime(value: unknown): value is string {
  return typeof value === "string" && DATE_TIME.test(value) && !Number.isNaN(Date.parse(value));
}

/** その瞬間の、タイムゾーンのずれ（ミリ秒。東が正）。 */
function offsetMs(timeZone: string, atMs: number): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  }).formatToParts(new Date(atMs));
  const get = (type: string): number => Number(parts.find((part) => part.type === type)?.value);
  const wall = Date.UTC(
    get("year"),
    get("month") - 1,
    get("day"),
    get("hour"),
    get("minute"),
    get("second"),
  );
  return wall - Math.floor(atMs / 1000) * 1000;
}

/**
 * 日付だけ（YYYY-MM-DD）を、そのタイムゾーンの 0 時の瞬間（ミリ秒）にする。
 * タイムゾーンが読めなければ UTC として扱う。
 */
export function dateOnlyToMs(date: string, timeZone: string): number {
  const match = DATE_ONLY.exec(date);
  if (!match) return Number.NaN;
  const wall = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  try {
    // ずれは瞬間で決まるので、1 回目の見積もりで求めたずれを、もう 1 回確かめる（夏時間の切り替え日）。
    const first = wall - offsetMs(timeZone, wall);
    return wall - offsetMs(timeZone, first);
  } catch {
    return wall;
  }
}

/** 予定の始まりと終わりの瞬間（ミリ秒）。終日の予定は、カレンダーのタイムゾーンの 0 時で数える。 */
export function eventBoundsMs(
  event: Pick<CalendarEvent, "start" | "end" | "allDay">,
  calendarTimeZone: string,
): { startMs: number; endMs: number } {
  if (event.allDay) {
    return {
      startMs: dateOnlyToMs(event.start, calendarTimeZone),
      endMs: dateOnlyToMs(event.end, calendarTimeZone),
    };
  }
  return { startMs: Date.parse(event.start), endMs: Date.parse(event.end) };
}
