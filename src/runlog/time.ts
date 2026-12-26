const JST_OFFSET_MS = 9 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** 日本時間の日付（YYYY-MM-DD）。 */
export function jstDay(ms: number): string {
  return new Date(ms + JST_OFFSET_MS).toISOString().slice(0, 10);
}

/** その時刻を含む日本時間の 1 日の始まり（ミリ秒）。 */
export function jstDayStartMs(ms: number): number {
  return Math.floor((ms + JST_OFFSET_MS) / DAY_MS) * DAY_MS - JST_OFFSET_MS;
}

export function toIso(ms: number): string {
  return new Date(ms).toISOString();
}
