import { logEvent } from "../log";
import type { PatrolStep } from "../patrol/run";
import { type CalendarEnv, readCalendarConfig } from "./config";
import { type GoogleFailure, fetchAccessToken, listEvents } from "./google";
import { applyCalendarSync } from "./sync";

/**
 * カレンダーの巡回 1 回の時間の上限（トークンの取得と、すべてのページの取得の合計）。
 * SDK は巡回が 30 秒を超えると「止まった」とみなし、同じ巡回をもう 1 本始める。
 * 後ろに続く受信箱は 20 秒まで新しい出来事を始めるので、8 + 20 = 28 秒で 30 秒の手前に収める。
 * 超えたら、この巡回のカレンダーの処理をやめる（timeout。次の巡回でやり直す）。
 */
export const CALENDAR_TIMEOUT_MS = 8_000;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * 巡回のカレンダーの処理が失敗したことを表す。
 * name と message は決まった語だけ。トークン・応答の本文・予定名を入れない。
 */
export class CalendarStepError extends Error {
  constructor(
    name:
      | "CalendarConfigError"
      | "CalendarTokenError"
      | "CalendarFetchError"
      | "CalendarTruncatedError",
  ) {
    super(name);
    this.name = name;
  }
}

function failureFields(failure: GoogleFailure): Record<string, unknown> {
  return {
    reason: failure.reason,
    retryable: failure.retryable,
    ...(failure.httpStatus === undefined ? {} : { httpStatus: failure.httpStatus }),
  };
}

/**
 * Google カレンダーを読み、前回から追加・変更・削除された予定だけを受信箱に入れる PatrolStep。
 * - Secrets が無いあいだは、Google を呼ばずに飛ばす（失敗にしない）。
 * - アクセストークンは巡回のたびに取り直し、この関数の変数にだけ置く。
 *   保存しない・ログに出さない・受信箱にも LLM にも渡さない。
 * - 失敗したら、種類だけを 1 行ログに出して例外を投げる。ほかの step は runPatrol が続ける。
 * - ページ数の上限で読み切れなかったら、読めた分の追加・変更は入れたうえで、失敗として残す
 *   （CalendarTruncatedError）。削除を検出できず、期間のうしろ側の予定も見えていない状態が、
 *   巡回の記録（成功率・失敗の内訳）で分かるようにするため。先読みの日数を減らすと直る。
 * - ログに出すのは件数・状態・失敗の種類まで。予定名・予定の ID は出さない。
 */
export function createCalendarStep(timeoutMs: number = CALENDAR_TIMEOUT_MS): PatrolStep {
  return {
    name: "calendar",
    async run(context) {
      const startedAt = Date.now();
      const env: CalendarEnv = context.env;
      const read = readCalendarConfig(env);
      if (read.kind === "no_credentials") {
        logEvent("calendar", { status: "skipped", reason: "no_credentials" });
        return;
      }
      if (read.kind === "invalid") {
        logEvent("calendar", { status: "config_error" });
        throw new CalendarStepError("CalendarConfigError");
      }
      const { config } = read;
      const signal = AbortSignal.timeout(timeoutMs);

      const token = await fetchAccessToken(config.credentials, signal);
      if (!token.ok) {
        logEvent("calendar", { status: "token_failed", ...failureFields(token) });
        throw new CalendarStepError("CalendarTokenError");
      }

      const timeMin = context.now;
      const timeMax = new Date(timeMin.getTime() + config.lookaheadDays * DAY_MS);
      const list = await listEvents(
        token.accessToken,
        config.calendarId,
        { timeMin, timeMax },
        signal,
      );
      if (!list.ok) {
        logEvent("calendar", { status: "fetch_failed", ...failureFields(list) });
        throw new CalendarStepError("CalendarFetchError");
      }

      const result = applyCalendarSync(context.storage, {
        calendarId: config.calendarId,
        events: list.events,
        unreadableIds: list.unreadableIds,
        complete: list.complete,
        timeZone: list.timeZone,
        timeMin,
        timeMax,
        startedAt: context.now,
      });
      logEvent("calendar", {
        status: result.stale ? "stale" : list.complete ? "ok" : "truncated",
        fetched: list.events.size,
        unreadable: list.unreadableIds.size,
        pages: list.pages,
        added: result.added,
        updated: result.updated,
        deleted: result.deleted,
        pruned: result.pruned,
        duplicates: result.duplicates,
        rowsWritten: result.rowsWritten,
        durationMs: Date.now() - startedAt,
      });
      if (!list.complete && !result.stale) throw new CalendarStepError("CalendarTruncatedError");
    },
  };
}

/** 巡回に入れるカレンダーの処理。 */
export const calendarStep: PatrolStep = createCalendarStep();
