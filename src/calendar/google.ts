import type { GoogleCredentials } from "./config";
import { isDateOnly, isOffsetDateTime } from "./time";
import type { CalendarEvent } from "./types";

/** https://developers.google.com/identity/protocols/oauth2/web-server#offline */
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
/** https://developers.google.com/workspace/calendar/api/v3/reference/events/list */
export const GOOGLE_CALENDAR_API = "https://www.googleapis.com/calendar/v3";

/**
 * 取得する項目。予定の ID・状態・予定名・日時・更新日時と、ページ送り・カレンダーのタイムゾーンだけ。
 * 説明・参加者・場所・会議の URL・作成者は、ここに無いので Google から返ってこない。
 */
export const EVENT_FIELDS =
  "timeZone,nextPageToken,items(id,status,summary,updated,start(date,dateTime),end(date,dateTime))";

/** 1 ページの件数（Google の既定と同じ）。 */
export const PAGE_SIZE = 250;
/**
 * ページ数の上限。カレンダーの巡回のサブリクエストは、トークン 1 回 + 4 ページ = 5 回まで。
 * 無料枠は 1 回の呼び出しで 50 回。同じ巡回で受信箱が LLM を呼び（20 件 × 提供元 2 つ = 40 回まで）、
 * 送信箱が通知を送る（3 回まで）ので、5 + 40 + 3 = 48 回に収める。
 */
export const MAX_PAGES = 4;

/**
 * 失敗の種類。ログに出すのはこれと HTTP の状態だけ（応答の本文は出さない）。
 * - invalid_grant: リフレッシュトークンが失効・取り消し。人が同意をやり直すまで直らない。
 * - invalid_client: クライアント ID か秘密が違う。Secrets を直すまで直らない。
 * - http_error: そのほかの HTTP エラー（429・5xx は一時的）
 * - network: 接続できない
 * - timeout: 時間切れ
 * - invalid_response: 応答の形が違う
 */
export type GoogleFailureReason =
  | "invalid_grant"
  | "invalid_client"
  | "http_error"
  | "network"
  | "timeout"
  | "invalid_response";

export type GoogleFailure = {
  ok: false;
  reason: GoogleFailureReason;
  httpStatus?: number;
  /** 次の巡回でやり直せば直りうるか。 */
  retryable: boolean;
};

export type TokenResult = { ok: true; accessToken: string } | GoogleFailure;

export type ListResult =
  | {
      ok: true;
      events: Map<string, CalendarEvent>;
      /** 形が読めなかった予定の ID。「消えた」とは扱わない。 */
      unreadableIds: Set<string>;
      /** カレンダーのタイムゾーン。無ければ UTC。 */
      timeZone: string;
      pages: number;
      /** すべてのページを読めたか。false なら、削除の検出をしない。 */
      complete: boolean;
    }
  | GoogleFailure;

function failure(reason: GoogleFailureReason, httpStatus?: number): GoogleFailure {
  const retryable =
    reason === "network" ||
    reason === "timeout" ||
    (reason === "http_error" &&
      (httpStatus === 408 || httpStatus === 429 || (httpStatus ?? 0) >= 500));
  return { ok: false, reason, retryable, ...(httpStatus === undefined ? {} : { httpStatus }) };
}

function thrown(signal: AbortSignal): GoogleFailure {
  return failure(signal.aborted ? "timeout" : "network");
}

/**
 * 応答の本文を JSON として読む。読めなければ null。
 * 読んでいる途中で時間切れになったら例外を投げる（呼び出し側が timeout として記録する）。
 * 本文の読み取りが signal に従わない場合でも止まるよう、signal と競わせる。
 */
async function readJson(response: Response, signal: AbortSignal): Promise<unknown> {
  let onAbort!: () => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new Error("aborted"));
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([response.json().catch(() => null), aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/**
 * リフレッシュトークンからアクセストークンを得る。例外は投げずに、失敗の種類で返す。
 * 返したトークンは呼び出し側の変数にだけ置く（保存しない・ログに出さない）。
 */
export async function fetchAccessToken(
  credentials: GoogleCredentials,
  signal: AbortSignal,
): Promise<TokenResult> {
  let response: Response;
  let body: unknown;
  try {
    response = await fetch(GOOGLE_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: credentials.clientId,
        client_secret: credentials.clientSecret,
        refresh_token: credentials.refreshToken,
        grant_type: "refresh_token",
      }).toString(),
      signal,
    });
    body = await readJson(response, signal);
  } catch {
    return thrown(signal);
  }

  if (!response.ok) {
    // 本文の error は決まった語だけを見る。error_description は読まない。
    const code = (body as { error?: unknown } | null)?.error;
    if (code === "invalid_grant" || code === "invalid_client") {
      return failure(code, response.status);
    }
    return failure("http_error", response.status);
  }
  const accessToken = (body as { access_token?: unknown } | null)?.access_token;
  if (typeof accessToken !== "string" || accessToken === "") {
    return failure("invalid_response", response.status);
  }
  return { ok: true, accessToken };
}

type RawItem = {
  id?: unknown;
  status?: unknown;
  summary?: unknown;
  updated?: unknown;
  start?: { date?: unknown; dateTime?: unknown } | null;
  end?: { date?: unknown; dateTime?: unknown } | null;
};

type Parsed =
  | { kind: "event"; event: CalendarEvent }
  /** 取り消し済み。見えていない予定として扱う。 */
  | { kind: "cancelled" }
  | { kind: "unreadable"; id: string | null };

/** Google の予定 1 件を読む。渡された項目のうち、使うものだけを写す。 */
export function parseItem(raw: unknown): Parsed {
  const item = (typeof raw === "object" && raw !== null ? raw : {}) as RawItem;
  const id = typeof item.id === "string" && item.id !== "" ? item.id : null;
  if (item.status === "cancelled") return { kind: "cancelled" };
  if (id === null) return { kind: "unreadable", id };
  if (typeof item.updated !== "string" || Number.isNaN(Date.parse(item.updated))) {
    return { kind: "unreadable", id };
  }
  const title = typeof item.summary === "string" ? item.summary : "";
  const base = { eventId: id, title, updated: item.updated };
  const start = item.start ?? {};
  const end = item.end ?? {};
  if (isDateOnly(start.date) && isDateOnly(end.date)) {
    return { kind: "event", event: { ...base, start: start.date, end: end.date, allDay: true } };
  }
  if (isOffsetDateTime(start.dateTime) && isOffsetDateTime(end.dateTime)) {
    return {
      kind: "event",
      event: { ...base, start: start.dateTime, end: end.dateTime, allDay: false },
    };
  }
  return { kind: "unreadable", id };
}

/**
 * 予定の一覧の URL。繰り返しの予定は各回に展開し、削除済みは含めない。
 * 始まりの早い順に読む（orderBy=startTime は singleEvents=true のときだけ使える）。
 * ページ数の上限で止めたとき、読めないのは期間のうしろ側の予定になる。
 */
export function eventsListUrl(
  calendarId: string,
  window: { timeMin: Date; timeMax: Date },
  pageToken?: string,
): string {
  const params = new URLSearchParams({
    singleEvents: "true",
    orderBy: "startTime",
    showDeleted: "false",
    timeMin: window.timeMin.toISOString(),
    timeMax: window.timeMax.toISOString(),
    maxResults: String(PAGE_SIZE),
    fields: EVENT_FIELDS,
  });
  if (pageToken !== undefined) params.set("pageToken", pageToken);
  return `${GOOGLE_CALENDAR_API}/calendars/${encodeURIComponent(calendarId)}/events?${params.toString()}`;
}

/**
 * 期間内の予定を、ページを送りながら読む。例外は投げずに、失敗の種類で返す。
 * 途中のページで失敗したら、全体を失敗にする（一部だけの結果で差分を取らない）。
 */
export async function listEvents(
  accessToken: string,
  calendarId: string,
  window: { timeMin: Date; timeMax: Date },
  signal: AbortSignal,
  maxPages: number = MAX_PAGES,
): Promise<ListResult> {
  const events = new Map<string, CalendarEvent>();
  const unreadableIds = new Set<string>();
  let timeZone = "UTC";
  let pageToken: string | undefined;
  let pages = 0;

  do {
    let response: Response;
    let body: unknown;
    try {
      response = await fetch(eventsListUrl(calendarId, window, pageToken), {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal,
      });
      if (!response.ok) {
        await response.body?.cancel();
        return failure("http_error", response.status);
      }
      body = await readJson(response, signal);
    } catch {
      return thrown(signal);
    }
    pages += 1;

    const page = body as { items?: unknown; nextPageToken?: unknown; timeZone?: unknown } | null;
    if (typeof page !== "object" || page === null) return failure("invalid_response");
    if (page.items !== undefined && !Array.isArray(page.items)) return failure("invalid_response");
    if (typeof page.timeZone === "string" && page.timeZone !== "") timeZone = page.timeZone;

    for (const raw of (page.items as unknown[] | undefined) ?? []) {
      const parsed = parseItem(raw);
      if (parsed.kind === "event") events.set(parsed.event.eventId, parsed.event);
      else if (parsed.kind === "unreadable" && parsed.id !== null) unreadableIds.add(parsed.id);
    }
    pageToken =
      typeof page.nextPageToken === "string" && page.nextPageToken !== ""
        ? page.nextPageToken
        : undefined;
  } while (pageToken !== undefined && pages < maxPages);

  return { ok: true, events, unreadableIds, timeZone, pages, complete: pageToken === undefined };
}
