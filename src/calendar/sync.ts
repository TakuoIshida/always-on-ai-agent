import { enqueueEvent } from "../inbox/store";
import { eventBoundsMs } from "./time";
import {
  CALENDAR_EVENT_CHANGED,
  type CalendarChange,
  type CalendarEvent,
  type CalendarEventChangedPayload,
  calendarDedupeKey,
} from "./types";

export type SyncInput = {
  calendarId: string;
  /** 期間内に見えている予定。 */
  events: ReadonlyMap<string, CalendarEvent>;
  /** 見えているが形が読めなかった予定の ID。 */
  unreadableIds: ReadonlySet<string>;
  /** すべてのページを読めたか。false なら、削除の検出をしない。 */
  complete: boolean;
  /** カレンダーのタイムゾーン（終日の予定の始まり・終わりを数える）。 */
  timeZone: string;
  /** 取得した期間（Google に渡した timeMin / timeMax）。 */
  timeMin: Date;
  timeMax: Date;
  /** この巡回が始まった時刻。取得はこのあとに行っている。 */
  startedAt: Date;
};

export type SyncResult = {
  /** より新しい巡回が先に反映していたので、何もしなかった。 */
  stale: boolean;
  added: number;
  updated: number;
  deleted: number;
  /** 終わった予定を控えから外した件数（出来事にはしない）。 */
  pruned: number;
  /** 受信箱が「既にある」と答えた件数（やり直しで起きる。二重にはならない）。 */
  duplicates: number;
  /** 控えと状態の書き込み行数（受信箱の分は含まない）。 */
  rowsWritten: number;
};

type SnapshotRow = {
  event_id: string;
  title: string;
  start_at: string;
  end_at: string;
  all_day: number;
  updated_at: string;
};

type Enqueue = typeof enqueueEvent;

function fromRow(row: SnapshotRow): CalendarEvent {
  return {
    eventId: row.event_id,
    title: row.title,
    start: row.start_at,
    end: row.end_at,
    allDay: row.all_day === 1,
    updated: row.updated_at,
  };
}

/** 控えの行と 1 文字も違わないか。 */
function identical(a: CalendarEvent, b: CalendarEvent): boolean {
  return (
    a.title === b.title &&
    a.start === b.start &&
    a.end === b.end &&
    a.allDay === b.allDay &&
    a.updated === b.updated
  );
}

/**
 * 予定名と日時が同じか。時刻のある予定は瞬間で比べる（カレンダーのタイムゾーンを変えると、
 * 同じ瞬間でもずれの表記が変わる）。終日の予定は日付の文字列で比べる。
 */
function sameContent(a: CalendarEvent, b: CalendarEvent): boolean {
  if (a.title !== b.title || a.allDay !== b.allDay) return false;
  if (a.allDay) return a.start === b.start && a.end === b.end;
  return Date.parse(a.start) === Date.parse(b.start) && Date.parse(a.end) === Date.parse(b.end);
}

/**
 * 取得した予定を控えと比べ、追加・変更・削除を受信箱に入れて、控えを更新する。
 *
 * - 全体を 1 つのトランザクションで行う。途中で落ちたら、受信箱も控えも元のまま。次の巡回がやり直す。
 * - 控えを読んでから書き終えるまで await が無い。並行する巡回は、この処理の前か後にしか入らない。
 *   あとの巡回は、更新済みの控えと比べるので、同じ変化を 2 回入れない。
 * - 自分より新しい巡回が先に反映していたら、何もしない（古い取得結果で控えを巻き戻さない）。
 * - 受信箱は (type, dedupeKey) の重複を入れない。控えが失われても、同じ変化は 2 件にならない。
 */
export function applyCalendarSync(
  storage: DurableObjectStorage,
  input: SyncInput,
  enqueue: Enqueue = enqueueEvent,
): SyncResult {
  const result: SyncResult = {
    stale: false,
    added: 0,
    updated: 0,
    deleted: 0,
    pruned: 0,
    duplicates: 0,
    rowsWritten: 0,
  };
  const sql = storage.sql;
  const startedMs = input.startedAt.getTime();
  const write = (query: string, ...bindings: (string | number)[]): void => {
    const cursor = sql.exec(query, ...bindings);
    cursor.toArray();
    result.rowsWritten += cursor.rowsWritten;
  };
  let generation = 0;
  let detectedDelete = false;
  const emit = (change: CalendarChange, event: CalendarEvent): void => {
    const payload: CalendarEventChangedPayload = { change, ...event };
    const dedupeKey = calendarDedupeKey(event, change, generation);
    const { created } = enqueue(
      storage,
      { type: CALENDAR_EVENT_CHANGED, dedupeKey, payload },
      input.startedAt,
    );
    if (created) result[change] += 1;
    else result.duplicates += 1;
  };

  storage.transactionSync(() => {
    const state = sql
      .exec<{ last_started_ms: number; generation: number }>(
        "SELECT last_started_ms, generation FROM calendar_sync_state WHERE calendar_id = ?",
        input.calendarId,
      )
      .toArray()[0];
    if (state && state.last_started_ms > startedMs) {
      result.stale = true;
      return;
    }
    generation = state?.generation ?? 0;
    if (!state || state.last_started_ms !== startedMs) {
      write(
        `INSERT INTO calendar_sync_state (calendar_id, last_started_ms) VALUES (?, ?)
         ON CONFLICT (calendar_id) DO UPDATE SET last_started_ms = excluded.last_started_ms`,
        input.calendarId,
        startedMs,
      );
    }

    const snapshot = new Map<string, CalendarEvent>();
    for (const row of sql.exec<SnapshotRow>(
      `SELECT event_id, title, start_at, end_at, all_day, updated_at
       FROM calendar_events WHERE calendar_id = ?`,
      input.calendarId,
    )) {
      snapshot.set(row.event_id, fromRow(row));
    }

    for (const event of input.events.values()) {
      const previous = snapshot.get(event.eventId);
      if (previous) {
        // 控えのほうが新しければ、触らない。
        if (Date.parse(previous.updated) > Date.parse(event.updated)) continue;
        if (identical(previous, event)) continue;
        // 持っていない項目（説明・参加者など）や、日時の表記だけが変わったときは、
        // 出来事にせず、控えだけを新しくする。
        if (!sameContent(previous, event)) emit("updated", event);
      } else {
        emit("added", event);
      }
      write(
        `INSERT INTO calendar_events
           (calendar_id, event_id, title, start_at, end_at, all_day, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (calendar_id, event_id) DO UPDATE SET
           title = excluded.title, start_at = excluded.start_at, end_at = excluded.end_at,
           all_day = excluded.all_day, updated_at = excluded.updated_at`,
        input.calendarId,
        event.eventId,
        event.title,
        event.start,
        event.end,
        event.allDay ? 1 : 0,
        event.updated,
      );
    }

    // 一部のページしか読めていないときは、「見えない」が「消えた」を意味しない。
    if (!input.complete) return;
    const timeMinMs = input.timeMin.getTime();
    const timeMaxMs = input.timeMax.getTime();
    for (const previous of snapshot.values()) {
      if (input.events.has(previous.eventId) || input.unreadableIds.has(previous.eventId)) continue;
      const { startMs, endMs } = eventBoundsMs(previous, input.timeZone);
      // 期間より先の予定（先読みの日数を減らしたとき）は、控えに残す。次に期間へ入ったとき比べる。
      if (startMs >= timeMaxMs) continue;
      // 終わった予定は、期間から外れただけ。削除にしない。
      if (endMs <= timeMinMs) {
        result.pruned += 1;
      } else {
        emit("deleted", previous);
        detectedDelete = true;
      }
      write(
        "DELETE FROM calendar_events WHERE calendar_id = ? AND event_id = ?",
        input.calendarId,
        previous.eventId,
      );
    }
    // 「削除」を入れたら世代を進める。このあと同じ版のまま戻った予定は、新しい世代の「追加」になる。
    if (detectedDelete) {
      write(
        "UPDATE calendar_sync_state SET generation = ? WHERE calendar_id = ?",
        generation + 1,
        input.calendarId,
      );
    }
  });
  return result;
}
