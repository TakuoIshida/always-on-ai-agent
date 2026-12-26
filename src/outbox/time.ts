/** 日本時間は UTC+9 で固定（夏時間は無い）。 */
const JST_OFFSET_MS = 9 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** 通知しない時間帯（日本時間）。22:00 から 7:00 の手前まで。 */
export const QUIET_START_HOUR = 22;
export const QUIET_END_HOUR = 7;

/** 日本時間で 22:00〜6:59 なら true。 */
export function isQuietHours(now: Date): boolean {
  const hour = new Date(now.getTime() + JST_OFFSET_MS).getUTCHours();
  return hour >= QUIET_START_HOUR || hour < QUIET_END_HOUR;
}

/** その時刻を含む日本時間の 1 日が始まる時刻（0:00 JST）を UNIX ミリ秒で返す。 */
export function startOfJstDay(now: Date): number {
  const shifted = now.getTime() + JST_OFFSET_MS;
  return shifted - (shifted % DAY_MS) - JST_OFFSET_MS;
}
