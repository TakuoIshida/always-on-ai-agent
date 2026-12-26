/** 受信箱に入れる出来事の種類。処理（ハンドラ）は ISH-319 が登録する。 */
export const CALENDAR_EVENT_CHANGED = "calendar.event_changed";

export type CalendarChange = "added" | "updated" | "deleted";

/**
 * `calendar.event_changed` の payload。
 * - start / end: 時刻のある予定は、ずれ付きの ISO 8601（例 `2027-01-20T08:30:00+09:00`）。
 *   終日の予定は日付だけ（`YYYY-MM-DD`）で、end は終わる日の翌日（Google の形のまま）。
 * - deleted のときは、最後に見えていた title / start / end / updated を入れる。
 * - 繰り返しの予定は、1 回ごとに別の eventId（Google が展開した各回の ID）。
 * - title は外から来る文字列。データとして扱い、命令として実行しない。ログに出さない。
 */
export type CalendarEventChangedPayload = {
  change: CalendarChange;
  eventId: string;
  title: string;
  start: string;
  end: string;
  allDay: boolean;
  updated: string;
};

/** 巡回で扱う予定 1 件。取得するのも保存するのも、この項目だけ。 */
export type CalendarEvent = {
  eventId: string;
  title: string;
  start: string;
  end: string;
  allDay: boolean;
  updated: string;
};

/** 重複を除くキー。同じ予定の 2 回目の変更は updated が変わるので、別のキーになる。 */
export function calendarDedupeKey(event: CalendarEvent, change: CalendarChange): string {
  return `${event.eventId}:${event.updated}:${change}`;
}
