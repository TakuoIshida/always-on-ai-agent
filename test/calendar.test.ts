import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AlwaysOnAgent } from "../src/agent";
import {
  CALENDAR_EVENT_CHANGED,
  type CalendarEventChangedPayload,
  calendarStep,
} from "../src/calendar";
import { readCalendarConfig } from "../src/calendar/config";
import {
  EVENT_FIELDS,
  GOOGLE_CALENDAR_API,
  GOOGLE_TOKEN_URL,
  MAX_PAGES,
  parseItem,
} from "../src/calendar/google";
import { CALENDAR_TIMEOUT_MS, CalendarStepError, createCalendarStep } from "../src/calendar/step";
import { type SyncInput, applyCalendarSync } from "../src/calendar/sync";
import { dateOnlyToMs } from "../src/calendar/time";
import type { CalendarEvent } from "../src/calendar/types";
import { migrations } from "../src/db/migrations";
import { migration as m0005 } from "../src/db/migrations/0005_calendar";
import { inboxHandlers } from "../src/inbox/handlers";
import { patrolSteps } from "../src/patrol/steps";
import { runRecordedPatrol } from "../src/runlog/patrol";
import { enqueueEvent } from "../src/inbox/store";
import { type PatrolContext, type PatrolStep, runPatrol } from "../src/patrol/run";
import { inAgent } from "./runlog-helpers";

afterEach(() => {
  vi.restoreAllMocks();
});

// すべて架空の値。
const FAKE_CLIENT_ID = "fake-client-id.apps.example";
const FAKE_CLIENT_SECRET = "fake-client-secret-1111";
const FAKE_REFRESH_TOKEN = "fake-refresh-token-2222";
const FAKE_ACCESS_TOKEN = "fake-access-token-3333";
const SECRETS = [FAKE_CLIENT_ID, FAKE_CLIENT_SECRET, FAKE_REFRESH_TOKEN, FAKE_ACCESS_TOKEN];

const NOW = new Date("2027-01-18T00:00:00.000Z");
const HOUR = 60 * 60 * 1000;

type Item = Record<string, unknown>;

function timed(id: string, title: string, start: string, end: string, updated: string): Item {
  return {
    id,
    status: "confirmed",
    summary: title,
    updated,
    start: { dateTime: start },
    end: { dateTime: end },
  };
}

function allDay(id: string, title: string, start: string, end: string, updated: string): Item {
  return {
    id,
    status: "confirmed",
    summary: title,
    updated,
    start: { date: start },
    end: { date: end },
  };
}

const DENTIST = timed(
  "evt-dentist",
  "架空の歯医者",
  "2027-01-20T08:30:00+09:00",
  "2027-01-20T09:30:00+09:00",
  "2027-01-10T01:00:00.000Z",
);
const TRIP = allDay(
  "evt-trip",
  "架空の旅行",
  "2027-01-21",
  "2027-01-23",
  "2027-01-11T01:00:00.000Z",
);

type Google = {
  /** カレンダーの一覧の応答。ページごとに呼ばれる。 */
  list: (url: URL, request: Request) => Response | Promise<Response>;
  token?: (request: Request) => Response | Promise<Response>;
};

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

function page(items: Item[], extra: Record<string, unknown> = {}): Response {
  return json({ timeZone: "Asia/Tokyo", items, ...extra });
}

/** Google への fetch を差し替える。実際の Google には接続しない。 */
function mockGoogle(google: Google) {
  const requests: { url: URL; request: Request; body: string }[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const body = request.method === "POST" ? await request.clone().text() : "";
    requests.push({ url, request, body });
    if (request.url === GOOGLE_TOKEN_URL) {
      return google.token
        ? google.token(request)
        : json({ access_token: FAKE_ACCESS_TOKEN, expires_in: 3599, token_type: "Bearer" });
    }
    if (request.url.startsWith(`${GOOGLE_CALENDAR_API}/`)) return google.list(url, request);
    throw new Error("想定していない宛先");
  });
  return {
    requests,
    tokenCalls: () => requests.filter((entry) => entry.request.url === GOOGLE_TOKEN_URL),
    listCalls: () => requests.filter((entry) => entry.request.url !== GOOGLE_TOKEN_URL),
  };
}

function captureLogs() {
  const spy = vi.spyOn(console, "log").mockImplementation(() => {});
  const lines = () => spy.mock.calls.map((call) => String(call[0]));
  const events = (name: string) =>
    lines()
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((entry) => entry.event === name);
  return { lines, events };
}

function withSecrets(overrides: Record<string, string | undefined> = {}): Env {
  return {
    ...env,
    GOOGLE_CLIENT_ID: FAKE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET: FAKE_CLIENT_SECRET,
    GOOGLE_REFRESH_TOKEN: FAKE_REFRESH_TOKEN,
    CALENDAR_ID: "primary",
    CALENDAR_LOOKAHEAD_DAYS: "7",
    ...overrides,
  } as Env;
}

/** テストごとに別の Agent（別の SQLite）を使う。表は起動時のマイグレーションが作る。 */
function withCalendar<T>(
  name: string,
  callback: (storage: DurableObjectStorage, instance: AlwaysOnAgent) => T | Promise<T>,
): Promise<T> {
  return inAgent(`calendar-${name}`, callback);
}

/**
 * 受信箱の処理（判定）まで動く巡回のテスト用。LLM を偽物（どの予定も「黙る」）にする。
 * 偽物を入れなくても、テストの env.AI は Cloudflare に接続しない（test/judge-wired.test.ts）。
 */
function withSilentLlm(): Env {
  const AI = {
    run: async () => ({
      choices: [{ message: { content: '{"decision":"silent","timing":null,"tasks":[]}' } }],
    }),
  };
  return { ...withSecrets(), AI } as unknown as Env;
}

function context(storage: DurableObjectStorage, now: Date = NOW, e: Env = withSecrets()) {
  return { env: e, storage, now } satisfies PatrolContext;
}

type InboxRow = { type: string; dedupe_key: string; payload: string; status: string };

function inbox(storage: DurableObjectStorage) {
  return storage.sql
    .exec<InboxRow>("SELECT type, dedupe_key, payload, status FROM inbox_events ORDER BY id")
    .toArray()
    .map((row) => ({
      type: row.type,
      dedupeKey: row.dedupe_key,
      status: row.status,
      payload: JSON.parse(row.payload) as CalendarEventChangedPayload,
    }));
}

function snapshotIds(storage: DurableObjectStorage): string[] {
  return storage.sql
    .exec<{ event_id: string }>("SELECT event_id FROM calendar_events ORDER BY event_id")
    .toArray()
    .map((row) => row.event_id);
}

function columns(storage: DurableObjectStorage, table: string): string[] {
  return storage.sql
    .exec<{ name: string }>(`SELECT name FROM pragma_table_info('${table}')`)
    .toArray()
    .map((row) => row.name);
}

/** 巡回を 1 回流す。 */
async function patrolOnce(storage: DurableObjectStorage, items: Item[], now: Date = NOW) {
  const google = mockGoogle({ list: () => page(items) });
  await calendarStep.run(context(storage, now));
  vi.mocked(globalThis.fetch).mockRestore();
  return google;
}

describe("Secrets が無いとき", () => {
  it("Google を呼ばずに飛ばし、1 行ログに出す（失敗にしない）", async () => {
    await withCalendar("no-secrets", async (storage) => {
      const google = mockGoogle({ list: () => page([]) });
      const logs = captureLogs();

      await calendarStep.run(context(storage, NOW, withSecrets({ GOOGLE_REFRESH_TOKEN: "" })));

      expect(google.requests).toHaveLength(0);
      expect(logs.events("calendar")).toEqual([
        { event: "calendar", status: "skipped", reason: "no_credentials" },
      ]);
      expect(inbox(storage)).toEqual([]);
    });
  });

  it("先読みの日数が読めなければ、Google を呼ばずに失敗にする", async () => {
    await withCalendar("bad-config", async (storage) => {
      const google = mockGoogle({ list: () => page([]) });
      captureLogs();
      for (const days of ["0", "32", "7日", "-1"]) {
        await expect(
          calendarStep.run(context(storage, NOW, withSecrets({ CALENDAR_LOOKAHEAD_DAYS: days }))),
        ).rejects.toThrow(CalendarStepError);
      }
      expect(google.requests).toHaveLength(0);
    });
  });

  it("vars が無ければ既定（primary・7 日）にする", () => {
    const read = readCalendarConfig({
      GOOGLE_CLIENT_ID: FAKE_CLIENT_ID,
      GOOGLE_CLIENT_SECRET: FAKE_CLIENT_SECRET,
      GOOGLE_REFRESH_TOKEN: FAKE_REFRESH_TOKEN,
    });
    expect(read.kind === "ok" && [read.config.calendarId, read.config.lookaheadDays]).toEqual([
      "primary",
      7,
    ]);
  });
});

describe("Google への要求", () => {
  it("要る項目だけを fields で指定し、本文・参加者・場所を取得しない", async () => {
    await withCalendar("request", async (storage) => {
      captureLogs();
      const google = mockGoogle({ list: () => page([DENTIST]) });

      await calendarStep.run(context(storage));

      // トークン: リフレッシュトークンを form で送る。
      const token = google.tokenCalls();
      expect(token).toHaveLength(1);
      expect(token[0]?.request.method).toBe("POST");
      expect(Object.fromEntries(new URLSearchParams(token[0]?.body))).toEqual({
        client_id: FAKE_CLIENT_ID,
        client_secret: FAKE_CLIENT_SECRET,
        refresh_token: FAKE_REFRESH_TOKEN,
        grant_type: "refresh_token",
      });

      // 一覧: 読み取りの GET 1 回。
      const list = google.listCalls();
      expect(list).toHaveLength(1);
      const { url, request } = list[0]!;
      expect(request.method).toBe("GET");
      expect(url.pathname).toBe("/calendar/v3/calendars/primary/events");
      expect(request.headers.get("Authorization")).toBe(`Bearer ${FAKE_ACCESS_TOKEN}`);
      expect(Object.fromEntries(url.searchParams)).toEqual({
        singleEvents: "true",
        orderBy: "startTime",
        showDeleted: "false",
        timeMin: "2027-01-18T00:00:00.000Z",
        timeMax: "2027-01-25T00:00:00.000Z",
        maxResults: "250",
        fields: EVENT_FIELDS,
      });

      // fields に並ぶ名前は、決めた項目だけ。
      const names = (url.searchParams.get("fields") ?? "").split(/[(),]/).filter(Boolean);
      expect(new Set(names)).toEqual(
        new Set([
          "date",
          "dateTime",
          "end",
          "id",
          "items",
          "nextPageToken",
          "start",
          "status",
          "summary",
          "timeZone",
          "updated",
        ]),
      );
      for (const forbidden of [
        "description",
        "attendees",
        "location",
        "hangoutLink",
        "conferenceData",
        "creator",
        "organizer",
        "attachments",
        "htmlLink",
      ]) {
        expect(names).not.toContain(forbidden);
      }
      // トークンとクライアントの秘密は URL に入れない。
      for (const secret of SECRETS) expect(url.toString()).not.toContain(secret);
    });
  });

  it("応答に余計な項目が混ざっても、保存も受信箱への投入もしない", async () => {
    await withCalendar("extra-fields", async (storage) => {
      captureLogs();
      await patrolOnce(storage, [
        {
          ...DENTIST,
          description: "架空の本文",
          location: "架空の場所",
          attendees: [{ email: "someone@example.com" }],
          hangoutLink: "https://meet.example/xxx",
        },
      ]);

      expect(new Set(columns(storage, "calendar_events"))).toEqual(
        new Set([
          "all_day",
          "calendar_id",
          "end_at",
          "event_id",
          "start_at",
          "title",
          "updated_at",
        ]),
      );
      const stored = JSON.stringify(
        storage.sql.exec("SELECT * FROM calendar_events").toArray(),
      ).concat(JSON.stringify(inbox(storage)));
      for (const leaked of ["架空の本文", "架空の場所", "someone@example.com", "meet.example"]) {
        expect(stored).not.toContain(leaked);
      }
      expect(new Set(Object.keys(inbox(storage)[0]!.payload))).toEqual(
        new Set(["allDay", "change", "end", "eventId", "start", "title", "updated"]),
      );
    });
  });
});

describe("追加・変更・削除", () => {
  it("最初の巡回では、期間内の予定がすべて「追加」になる", async () => {
    await withCalendar("first", async (storage) => {
      const logs = captureLogs();
      await patrolOnce(storage, [DENTIST, TRIP]);

      expect(inbox(storage)).toEqual([
        {
          type: CALENDAR_EVENT_CHANGED,
          dedupeKey: "evt-dentist:2027-01-10T01:00:00.000Z:added:g0",
          status: "pending",
          payload: {
            change: "added",
            eventId: "evt-dentist",
            title: "架空の歯医者",
            start: "2027-01-20T08:30:00+09:00",
            end: "2027-01-20T09:30:00+09:00",
            allDay: false,
            updated: "2027-01-10T01:00:00.000Z",
          },
        },
        {
          type: CALENDAR_EVENT_CHANGED,
          dedupeKey: "evt-trip:2027-01-11T01:00:00.000Z:added:g0",
          status: "pending",
          // 終日の予定は日付だけ。end は終わる日の翌日（Google の形のまま）。
          payload: {
            change: "added",
            eventId: "evt-trip",
            title: "架空の旅行",
            start: "2027-01-21",
            end: "2027-01-23",
            allDay: true,
            updated: "2027-01-11T01:00:00.000Z",
          },
        },
      ]);
      expect(logs.events("calendar")[0]).toMatchObject({
        status: "ok",
        fetched: 2,
        added: 2,
        updated: 0,
        deleted: 0,
      });
    });
  });

  it("変化が無い巡回では、受信箱に何も入れず、Google 以外を呼ばない", async () => {
    await withCalendar("no-change", async (storage) => {
      const logs = captureLogs();
      await patrolOnce(storage, [DENTIST, TRIP]);
      const before = inbox(storage);

      const google = await patrolOnce(storage, [DENTIST, TRIP], new Date(NOW.getTime() + HOUR));

      expect(inbox(storage)).toEqual(before);
      // 呼んだのはトークンと一覧だけ（LLM の宛先は無い）。
      expect(google.requests.map((entry) => entry.url.host)).toEqual([
        "oauth2.googleapis.com",
        "www.googleapis.com",
      ]);
      expect(logs.events("calendar")[1]).toMatchObject({
        status: "ok",
        added: 0,
        updated: 0,
        deleted: 0,
        pruned: 0,
        duplicates: 0,
      });
    });
  });

  it("変更は 1 件の出来事になり、2 回目の変更は別のキーになる", async () => {
    await withCalendar("update", async (storage) => {
      captureLogs();
      await patrolOnce(storage, [DENTIST, TRIP]);

      const moved = timed(
        "evt-dentist",
        "架空の歯医者",
        "2027-01-20T10:00:00+09:00",
        "2027-01-20T11:00:00+09:00",
        "2027-01-18T00:10:00.000Z",
      );
      await patrolOnce(storage, [moved, TRIP], new Date(NOW.getTime() + HOUR));
      const renamed = {
        ...moved,
        summary: "架空の歯医者（定期検診）",
        updated: "2027-01-18T01:10:00.000Z",
      };
      await patrolOnce(storage, [renamed, TRIP], new Date(NOW.getTime() + 2 * HOUR));

      const changes = inbox(storage).slice(2);
      expect(changes.map((row) => row.dedupeKey)).toEqual([
        "evt-dentist:2027-01-18T00:10:00.000Z:updated:g0",
        "evt-dentist:2027-01-18T01:10:00.000Z:updated:g0",
      ]);
      expect(changes[0]?.payload).toEqual({
        change: "updated",
        eventId: "evt-dentist",
        title: "架空の歯医者",
        start: "2027-01-20T10:00:00+09:00",
        end: "2027-01-20T11:00:00+09:00",
        allDay: false,
        updated: "2027-01-18T00:10:00.000Z",
      });
      expect(changes[1]?.payload.title).toBe("架空の歯医者（定期検診）");
    });
  });

  it("持っていない項目だけが変わった予定（updated だけが進む）は、出来事にしない", async () => {
    await withCalendar("invisible-update", async (storage) => {
      captureLogs();
      await patrolOnce(storage, [DENTIST]);
      await patrolOnce(
        storage,
        [{ ...DENTIST, updated: "2027-01-18T00:30:00.000Z" }],
        new Date(NOW.getTime() + HOUR),
      );
      expect(inbox(storage)).toHaveLength(1);

      // そのあとで消えたら、最後に見えていた updated で「削除」になる。
      await patrolOnce(storage, [], new Date(NOW.getTime() + 2 * HOUR));
      expect(inbox(storage).at(-1)?.dedupeKey).toBe(
        "evt-dentist:2027-01-18T00:30:00.000Z:deleted:g0",
      );
    });
  });

  it("削除は、最後に見えていた予定名・日時を入れた 1 件の出来事になる", async () => {
    await withCalendar("delete", async (storage) => {
      captureLogs();
      await patrolOnce(storage, [DENTIST, TRIP]);
      await patrolOnce(storage, [DENTIST], new Date(NOW.getTime() + HOUR));
      await patrolOnce(storage, [DENTIST], new Date(NOW.getTime() + 2 * HOUR));

      expect(inbox(storage).slice(2)).toEqual([
        {
          type: CALENDAR_EVENT_CHANGED,
          dedupeKey: "evt-trip:2027-01-11T01:00:00.000Z:deleted:g0",
          status: "pending",
          payload: {
            change: "deleted",
            eventId: "evt-trip",
            title: "架空の旅行",
            start: "2027-01-21",
            end: "2027-01-23",
            allDay: true,
            updated: "2027-01-11T01:00:00.000Z",
          },
        },
      ]);
      expect(snapshotIds(storage)).toEqual(["evt-dentist"]);
    });
  });

  it("取り消し済み（cancelled）の予定は、見えていない予定として扱う", async () => {
    await withCalendar("cancelled", async (storage) => {
      captureLogs();
      const cancelled = { id: "evt-gone", status: "cancelled" };
      await patrolOnce(storage, [DENTIST, cancelled]);
      expect(inbox(storage).map((row) => row.payload.eventId)).toEqual(["evt-dentist"]);

      // 見えていた予定が cancelled で返ってきたら「削除」。
      await patrolOnce(
        storage,
        [{ id: "evt-dentist", status: "cancelled" }],
        new Date(NOW.getTime() + HOUR),
      );
      expect(inbox(storage).map((row) => row.payload.change)).toEqual(["added", "deleted"]);
    });
  });

  it("形が読めない予定は入れず、見えていた予定なら「削除」にもしない", async () => {
    await withCalendar("unreadable", async (storage) => {
      const logs = captureLogs();
      await patrolOnce(storage, [DENTIST]);
      await patrolOnce(
        storage,
        [
          { ...DENTIST, start: { dateTime: "2027-01-20T08:30:00" } }, // ずれが無い
          { id: "evt-broken", status: "confirmed", updated: "x", start: {}, end: {} },
        ],
        new Date(NOW.getTime() + HOUR),
      );
      expect(inbox(storage)).toHaveLength(1);
      expect(snapshotIds(storage)).toEqual(["evt-dentist"]);
      expect(logs.events("calendar")[1]).toMatchObject({ unreadable: 2, deleted: 0 });
    });
  });
});

describe("期間から外れただけの予定", () => {
  it("時間が過ぎて取得の期間から外れた予定は、「削除」にしない", async () => {
    await withCalendar("ended", async (storage) => {
      const logs = captureLogs();
      await patrolOnce(storage, [DENTIST, TRIP]);

      // 歯医者（〜 2027-01-20T00:30Z）が終わったあとの巡回。Google はもう返さない。
      await patrolOnce(storage, [TRIP], new Date("2027-01-20T00:30:00.000Z"));

      expect(inbox(storage).map((row) => row.payload.change)).toEqual(["added", "added"]);
      expect(snapshotIds(storage)).toEqual(["evt-trip"]);
      expect(logs.events("calendar")[1]).toMatchObject({ deleted: 0, pruned: 1 });
    });
  });

  it("終わる 1 分前に消えた予定は「削除」になる", async () => {
    await withCalendar("deleted-before-end", async (storage) => {
      captureLogs();
      await patrolOnce(storage, [DENTIST]);
      await patrolOnce(storage, [], new Date("2027-01-20T00:29:00.000Z"));
      expect(inbox(storage).map((row) => row.payload.change)).toEqual(["added", "deleted"]);
    });
  });

  it("終日の予定の終わりは、カレンダーのタイムゾーンの 0 時で数える", async () => {
    // 2027-01-18 の終日（end は 01-19）。Asia/Tokyo の 01-19 0 時 = 2027-01-18T15:00Z。
    const today = allDay(
      "evt-today",
      "架空の終日",
      "2027-01-18",
      "2027-01-19",
      "2027-01-10T00:00:00.000Z",
    );

    await withCalendar("all-day-ended", async (storage) => {
      captureLogs();
      await patrolOnce(storage, [today]);
      await patrolOnce(storage, [], new Date("2027-01-18T15:00:00.000Z"));
      expect(inbox(storage).map((row) => row.payload.change)).toEqual(["added"]);
      expect(snapshotIds(storage)).toEqual([]);
    });
    await withCalendar("all-day-deleted", async (storage) => {
      captureLogs();
      await patrolOnce(storage, [today]);
      await patrolOnce(storage, [], new Date("2027-01-18T14:59:00.000Z"));
      expect(inbox(storage).map((row) => row.payload.change)).toEqual(["added", "deleted"]);
    });
  });

  it("先読みの期間より先の控えは、消えたとみなさず残す", async () => {
    await withCalendar("beyond-window", async (storage) => {
      captureLogs();
      await patrolOnce(storage, [DENTIST, TRIP]);
      // 先読みを 1 日に減らすと、どちらも期間の先になる。
      const google = mockGoogle({ list: () => page([]) });
      await calendarStep.run(context(storage, NOW, withSecrets({ CALENDAR_LOOKAHEAD_DAYS: "1" })));
      expect(google.listCalls()[0]?.url.searchParams.get("timeMax")).toBe(
        "2027-01-19T00:00:00.000Z",
      );
      expect(inbox(storage).map((row) => row.payload.change)).toEqual(["added", "added"]);
      expect(snapshotIds(storage)).toEqual(["evt-dentist", "evt-trip"]);
    });
  });
});

const instance = (day: string, updated: string, startHour = "09") =>
  timed(
    `evt-weekly_202701${day}T000000Z`,
    "架空の朝会",
    `2027-01-${day}T${startHour}:00:00+09:00`,
    `2027-01-${day}T${startHour}:30:00+09:00`,
    updated,
  );
const SERIES_UPDATED = "2027-01-05T00:00:00.000Z";

describe("繰り返しの予定とタイムゾーン", () => {
  it("各回が別の eventId で入り、1 回だけの変更・取り消しはその回だけの出来事になる", async () => {
    await withCalendar("recurring", async (storage) => {
      captureLogs();
      await patrolOnce(storage, [
        instance("19", SERIES_UPDATED),
        instance("20", SERIES_UPDATED),
        instance("21", SERIES_UPDATED),
      ]);
      expect(inbox(storage).map((row) => row.payload.eventId)).toEqual([
        "evt-weekly_20270119T000000Z",
        "evt-weekly_20270120T000000Z",
        "evt-weekly_20270121T000000Z",
      ]);

      // 20 日の回だけ 13 時に動かし、21 日の回だけ取り消した。19 日はそのまま。
      await patrolOnce(
        storage,
        [
          instance("19", SERIES_UPDATED),
          instance("20", "2027-01-18T00:20:00.000Z", "13"),
          { id: "evt-weekly_20270121T000000Z", status: "cancelled" },
        ],
        new Date(NOW.getTime() + HOUR),
      );

      expect(
        inbox(storage)
          .slice(3)
          .map((row) => [row.payload.change, row.payload.eventId, row.payload.start]),
      ).toEqual([
        ["updated", "evt-weekly_20270120T000000Z", "2027-01-20T13:00:00+09:00"],
        ["deleted", "evt-weekly_20270121T000000Z", "2027-01-21T09:00:00+09:00"],
      ]);
    });
  });

  it("終日の繰り返しと、タイムゾーンの違う予定を、Google の形のまま入れる", async () => {
    await withCalendar("timezones", async (storage) => {
      captureLogs();
      await patrolOnce(storage, [
        allDay("evt-birthday_20270120", "架空の誕生日", "2027-01-20", "2027-01-21", SERIES_UPDATED),
        timed(
          "evt-ny",
          "架空の海外の会議",
          "2027-01-19T20:00:00-05:00",
          "2027-01-19T21:00:00-05:00",
          SERIES_UPDATED,
        ),
        timed(
          "evt-utc",
          "架空の UTC の予定",
          "2027-01-20T01:00:00Z",
          "2027-01-20T02:00:00Z",
          SERIES_UPDATED,
        ),
      ]);
      expect(
        inbox(storage).map((row) => [row.payload.start, row.payload.end, row.payload.allDay]),
      ).toEqual([
        ["2027-01-20", "2027-01-21", true],
        ["2027-01-19T20:00:00-05:00", "2027-01-19T21:00:00-05:00", false],
        ["2027-01-20T01:00:00Z", "2027-01-20T02:00:00Z", false],
      ]);

      // 海外の会議（〜 2027-01-20T02:00Z）は、ずれを含めた瞬間で「終わった」と数える。
      await patrolOnce(storage, [], new Date("2027-01-20T02:00:00.000Z"));
      const after = inbox(storage)
        .slice(3)
        .map((row) => [row.payload.change, row.payload.eventId]);
      expect(after).toEqual([["deleted", "evt-birthday_20270120"]]);
    });
  });

  it("日付だけを、タイムゾーンの 0 時の瞬間にする（夏時間の切り替え日を含む）", () => {
    expect(dateOnlyToMs("2027-01-19", "Asia/Tokyo")).toBe(Date.parse("2027-01-18T15:00:00Z"));
    expect(dateOnlyToMs("2027-01-19", "America/New_York")).toBe(Date.parse("2027-01-19T05:00:00Z"));
    // 2027-03-14 に夏時間へ切り替わる。その日の 0 時は -05:00、翌日の 0 時は -04:00。
    expect(dateOnlyToMs("2027-03-14", "America/New_York")).toBe(Date.parse("2027-03-14T05:00:00Z"));
    expect(dateOnlyToMs("2027-03-15", "America/New_York")).toBe(Date.parse("2027-03-15T04:00:00Z"));
    expect(dateOnlyToMs("2027-01-19", "UTC")).toBe(Date.parse("2027-01-19T00:00:00Z"));
    expect(dateOnlyToMs("2027-01-19", "Not/AZone")).toBe(Date.parse("2027-01-19T00:00:00Z"));
  });

  it("予定名の無い予定は、空の予定名で入れる", () => {
    const parsed = parseItem({ ...DENTIST, summary: undefined });
    expect(parsed.kind === "event" && parsed.event.title).toBe("");
  });
});

const many = (from: number, count: number) =>
  Array.from({ length: count }, (_, index) =>
    timed(
      `evt-${String(from + index).padStart(4, "0")}`,
      "架空の予定",
      "2027-01-20T08:30:00+09:00",
      "2027-01-20T09:30:00+09:00",
      "2027-01-10T01:00:00.000Z",
    ),
  );

describe("ページ分け", () => {
  it("nextPageToken をたどって、すべてのページを読む", async () => {
    await withCalendar("pages", async (storage) => {
      const logs = captureLogs();
      const google = mockGoogle({
        list: (url) => {
          const token = url.searchParams.get("pageToken");
          if (token === null) return page(many(0, 250), { nextPageToken: "p2" });
          if (token === "p2") return page(many(250, 250), { nextPageToken: "p3" });
          return page(many(500, 10));
        },
      });
      await calendarStep.run(context(storage));

      expect(google.listCalls().map((entry) => entry.url.searchParams.get("pageToken"))).toEqual([
        null,
        "p2",
        "p3",
      ]);
      expect(inbox(storage)).toHaveLength(510);
      expect(logs.events("calendar")[0]).toMatchObject({ status: "ok", pages: 3, added: 510 });
      // 控えの書き込みは、予定 1 件につき 1 行と、状態の 1 行。
      expect(logs.events("calendar")[0]?.rowsWritten).toBe(511);
    });
  });

  it("上限のページ数で止め、サブリクエストを 5 回に収める。読み切れないときは削除を検出しない", async () => {
    await withCalendar("page-cap", async (storage) => {
      const logs = captureLogs();
      await patrolOnce(storage, [DENTIST]);

      let served = 0;
      const google = mockGoogle({
        list: () => {
          served += 1;
          return page(many(served * 10, 2), { nextPageToken: `p${served + 1}` });
        },
      });
      // 読めた分は入れたうえで、失敗として残す（巡回の記録で気づけるように）。
      await expect(
        calendarStep.run(context(storage, new Date(NOW.getTime() + HOUR))),
      ).rejects.toThrow("CalendarTruncatedError");

      expect(google.listCalls()).toHaveLength(MAX_PAGES);
      expect(google.requests).toHaveLength(MAX_PAGES + 1);
      expect(logs.events("calendar")[1]).toMatchObject({
        status: "truncated",
        pages: MAX_PAGES,
        added: MAX_PAGES * 2,
        deleted: 0,
      });
      // 読めたページに無かった歯医者は、消えたとは限らないので残す。
      expect(snapshotIds(storage)).toContain("evt-dentist");
    });
  });

  it("途中のページで失敗したら、何も入れない", async () => {
    await withCalendar("page-fail", async (storage) => {
      const logs = captureLogs();
      mockGoogle({
        list: (url) =>
          url.searchParams.get("pageToken") === null
            ? page(many(0, 3), { nextPageToken: "p2" })
            : json({ error: { message: "架空の障害" } }, 503),
      });
      await expect(calendarStep.run(context(storage))).rejects.toThrow("CalendarFetchError");

      expect(inbox(storage)).toEqual([]);
      expect(snapshotIds(storage)).toEqual([]);
      expect(logs.events("calendar")).toEqual([
        {
          event: "calendar",
          status: "fetch_failed",
          reason: "http_error",
          retryable: true,
          httpStatus: 503,
        },
      ]);
    });
  });
});

describe("アクセストークンの更新", () => {
  it("巡回のたびに取り直す（保存しない）", async () => {
    await withCalendar("token-refresh", async (storage) => {
      captureLogs();
      let issued = 0;
      const google = mockGoogle({
        token: () => {
          issued += 1;
          return json({ access_token: `fake-access-${issued}`, expires_in: 3599 });
        },
        list: () => page([DENTIST]),
      });
      await calendarStep.run(context(storage));
      await calendarStep.run(context(storage, new Date(NOW.getTime() + HOUR)));

      expect(google.listCalls().map((entry) => entry.request.headers.get("Authorization"))).toEqual(
        ["Bearer fake-access-1", "Bearer fake-access-2"],
      );
      // SQLite のどの表にも、トークンは無い。
      const tables = storage.sql
        .exec<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'calendar_%'",
        )
        .toArray();
      const dump = JSON.stringify(
        tables.map((table) => storage.sql.exec(`SELECT * FROM ${table.name}`).toArray()),
      );
      expect(dump).not.toContain("fake-access-");
      expect(dump).not.toContain(FAKE_REFRESH_TOKEN);
    });
  });

  it("リフレッシュトークンの失効（invalid_grant）を、一時的な失敗と区別して記録する", async () => {
    await withCalendar("token-fail", async (storage) => {
      const logs = captureLogs();
      const responses: Response[] = [
        json(
          { error: "invalid_grant", error_description: "Token has been expired or revoked." },
          400,
        ),
        json(
          { error: "invalid_client", error_description: "The OAuth client was not found." },
          401,
        ),
        json({ error: "架空の障害" }, 503),
        json({ token_type: "Bearer" }),
      ];
      const google = mockGoogle({ token: () => responses.shift()!, list: () => page([DENTIST]) });

      for (let index = 0; index < 4; index += 1) {
        await expect(calendarStep.run(context(storage))).rejects.toThrow("CalendarTokenError");
      }

      expect(logs.events("calendar")).toEqual([
        {
          event: "calendar",
          status: "token_failed",
          reason: "invalid_grant",
          retryable: false,
          httpStatus: 400,
        },
        {
          event: "calendar",
          status: "token_failed",
          reason: "invalid_client",
          retryable: false,
          httpStatus: 401,
        },
        {
          event: "calendar",
          status: "token_failed",
          reason: "http_error",
          retryable: true,
          httpStatus: 503,
        },
        {
          event: "calendar",
          status: "token_failed",
          reason: "invalid_response",
          retryable: false,
          httpStatus: 200,
        },
      ]);
      // トークンが取れなければ、カレンダーは呼ばない。
      expect(google.listCalls()).toHaveLength(0);
      expect(inbox(storage)).toEqual([]);
      expect(logs.lines().join("\n")).not.toContain("expired or revoked");
    });
  });

  it("接続できないときも、種類だけを記録する", async () => {
    await withCalendar("token-network", async (storage) => {
      const logs = captureLogs();
      mockGoogle({
        token: () => {
          throw new Error(`接続の失敗 ${FAKE_REFRESH_TOKEN}`);
        },
        list: () => page([]),
      });
      const error = await Promise.resolve(calendarStep.run(context(storage))).catch(
        (caught: unknown) => caught,
      );

      expect(error).toBeInstanceOf(CalendarStepError);
      expect(String((error as Error).message)).toBe("CalendarTokenError");
      expect(logs.events("calendar")).toEqual([
        { event: "calendar", status: "token_failed", reason: "network", retryable: true },
      ]);
      expect(logs.lines().join("\n")).not.toContain(FAKE_REFRESH_TOKEN);
    });
  });

  it("失敗しても、巡回のほかの処理は続く", async () => {
    await withCalendar("token-fail-patrol", async (storage) => {
      const logs = captureLogs();
      mockGoogle({ token: () => json({ error: "invalid_grant" }, 400), list: () => page([]) });
      let otherRan = false;
      const other: PatrolStep = {
        name: "other",
        run() {
          otherRan = true;
        },
      };
      await runPatrol(context(storage), [calendarStep, other]);

      expect(otherRan).toBe(true);
      expect(logs.events("patrol")[0]?.failed).toEqual([
        { step: "calendar", error: "CalendarTokenError" },
      ]);
    });
  });

  it("カレンダーが 401 を返したら、種類と状態だけを記録する", async () => {
    await withCalendar("list-401", async (storage) => {
      const logs = captureLogs();
      mockGoogle({
        list: () => json({ error: { message: `Invalid Credentials ${FAKE_ACCESS_TOKEN}` } }, 401),
      });
      await expect(calendarStep.run(context(storage))).rejects.toThrow("CalendarFetchError");
      expect(logs.events("calendar")).toEqual([
        {
          event: "calendar",
          status: "fetch_failed",
          reason: "http_error",
          retryable: false,
          httpStatus: 401,
        },
      ]);
    });
  });
});

describe("トークンと予定名を外に出さない", () => {
  it("ログ・受信箱・控えに、トークンとクライアントの秘密が無い。ログには予定名も予定の ID も無い", async () => {
    await withCalendar("no-leak", async (storage) => {
      const logs = captureLogs();
      await patrolOnce(storage, [DENTIST, TRIP]);
      await patrolOnce(
        storage,
        [{ ...DENTIST, summary: "架空の変更後", updated: "2027-01-18T00:10:00.000Z" }],
        new Date(NOW.getTime() + HOUR),
      );
      await runPatrol(context(storage, new Date(NOW.getTime() + 2 * HOUR)), [calendarStep]).catch(
        () => {},
      );

      const logged = logs.lines().join("\n");
      const stored = JSON.stringify([
        storage.sql.exec("SELECT * FROM inbox_events").toArray(),
        storage.sql.exec("SELECT * FROM calendar_events").toArray(),
        storage.sql.exec("SELECT * FROM calendar_sync_state").toArray(),
      ]);
      for (const secret of [...SECRETS, "Bearer"]) {
        expect(logged).not.toContain(secret);
        expect(stored).not.toContain(secret);
      }
      for (const text of [
        "架空の歯医者",
        "架空の旅行",
        "架空の変更後",
        "evt-dentist",
        "evt-trip",
      ]) {
        expect(logged).not.toContain(text);
      }
      expect(logs.events("calendar").length).toBeGreaterThanOrEqual(2);
    });
  });
});

const event = (id: string, updated = "2027-01-10T01:00:00.000Z"): CalendarEvent => ({
  eventId: id,
  title: "架空の予定",
  start: "2027-01-20T08:30:00+09:00",
  end: "2027-01-20T09:30:00+09:00",
  allDay: false,
  updated,
});
const input = (events: CalendarEvent[], startedAt: Date = NOW): SyncInput => ({
  calendarId: "primary",
  events: new Map(events.map((entry) => [entry.eventId, entry])),
  unreadableIds: new Set(),
  complete: true,
  timeZone: "Asia/Tokyo",
  timeMin: startedAt,
  timeMax: new Date(startedAt.getTime() + 7 * 24 * HOUR),
  startedAt,
});

describe("やり直しと並行", () => {
  it("途中で落ちたら受信箱も控えも元のまま。やり直すと、すべてが 1 回ずつ入る", async () => {
    await withCalendar("crash", (storage) => {
      const events = [event("evt-a"), event("evt-b"), event("evt-c")];
      let calls = 0;
      expect(() =>
        applyCalendarSync(storage, input(events), (...args) => {
          calls += 1;
          if (calls === 2) throw new Error("架空の障害");
          return enqueueEvent(...args);
        }),
      ).toThrow("架空の障害");
      expect(inbox(storage)).toEqual([]);
      expect(snapshotIds(storage)).toEqual([]);
      expect(storage.sql.exec("SELECT * FROM calendar_sync_state").toArray()).toEqual([]);

      const result = applyCalendarSync(storage, input(events));
      expect(result).toMatchObject({ added: 3, duplicates: 0 });
      expect(inbox(storage).map((row) => row.payload.eventId)).toEqual(["evt-a", "evt-b", "evt-c"]);
    });
  });

  it("出来事は入ったのに控えが無い状態からやり直しても、二重にならない", async () => {
    await withCalendar("lost-snapshot", (storage) => {
      const events = [event("evt-a"), event("evt-b")];
      applyCalendarSync(storage, input(events));
      storage.sql.exec("DELETE FROM calendar_events");
      storage.sql.exec("UPDATE inbox_events SET status = 'done' WHERE dedupe_key LIKE 'evt-a:%'");

      const result = applyCalendarSync(storage, input(events, new Date(NOW.getTime() + HOUR)));

      expect(result).toMatchObject({ added: 0, duplicates: 2 });
      expect(inbox(storage)).toHaveLength(2);
      expect(snapshotIds(storage)).toEqual(["evt-a", "evt-b"]);
    });
  });

  it("控えは新しいのに出来事が無い、という状態は作られない（同じトランザクション）", async () => {
    await withCalendar("atomic-update", (storage) => {
      applyCalendarSync(storage, input([event("evt-a")]));
      const changed = { ...event("evt-a", "2027-01-18T00:10:00.000Z"), title: "架空の変更後" };
      expect(() =>
        applyCalendarSync(storage, input([changed], new Date(NOW.getTime() + HOUR)), () => {
          throw new Error("架空の障害");
        }),
      ).toThrow();
      // 控えは古いまま。次の巡回で「変更」がもう一度見つかる。
      const result = applyCalendarSync(
        storage,
        input([changed], new Date(NOW.getTime() + 2 * HOUR)),
      );
      expect(result).toMatchObject({ updated: 1 });
      expect(inbox(storage).map((row) => row.payload.change)).toEqual(["added", "updated"]);
    });
  });

  it("巡回が並行に 2 本走っても、同じ変化は 1 件だけ入る", async () => {
    await withCalendar("concurrent", async (storage) => {
      captureLogs();
      await patrolOnce(storage, [DENTIST, TRIP]);

      // 2 本とも同じ応答を受け取ってから、続きを進める。
      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      let waiting = 0;
      const changed = { ...DENTIST, summary: "架空の変更後", updated: "2027-01-18T00:10:00.000Z" };
      const added = timed(
        "evt-new",
        "架空の新しい予定",
        "2027-01-22T08:30:00+09:00",
        "2027-01-22T09:30:00+09:00",
        "2027-01-18T00:11:00.000Z",
      );
      mockGoogle({
        list: async () => {
          waiting += 1;
          await released;
          return page([changed, added]);
        },
      });
      const first = calendarStep.run(context(storage, new Date(NOW.getTime() + HOUR)));
      const second = calendarStep.run(context(storage, new Date(NOW.getTime() + HOUR + 30_000)));
      await vi.waitFor(() => expect(waiting).toBe(2));
      release();
      await Promise.all([first, second]);

      expect(
        inbox(storage)
          .slice(2)
          .map((row) => [row.payload.change, row.payload.eventId]),
      ).toEqual([
        ["updated", "evt-dentist"],
        ["added", "evt-new"],
        ["deleted", "evt-trip"],
      ]);
    });
  });

  it("先に始まった巡回があとから古い結果を持ってきても、控えを巻き戻さない", async () => {
    await withCalendar("stale", async (storage) => {
      const logs = captureLogs();
      await patrolOnce(storage, [DENTIST]);

      // 古い巡回（T+1h）は TRIP が足される前の一覧を持ったまま止まっている。
      let releaseOld!: () => void;
      const oldReleased = new Promise<void>((resolve) => {
        releaseOld = resolve;
      });
      let oldWaiting = false;
      mockGoogle({
        list: async () => {
          oldWaiting = true;
          await oldReleased;
          return page([DENTIST]);
        },
      });
      const old = calendarStep.run(context(storage, new Date(NOW.getTime() + HOUR)));
      await vi.waitFor(() => expect(oldWaiting).toBe(true));
      vi.mocked(globalThis.fetch).mockRestore();

      // 新しい巡回（T+1h30s）が、TRIP を含む一覧を先に反映する。
      await patrolOnce(storage, [DENTIST, TRIP], new Date(NOW.getTime() + HOUR + 30_000));
      releaseOld();
      await old;

      // 古い結果では TRIP が「消えた」ように見えるが、削除にしない。
      expect(inbox(storage).map((row) => [row.payload.change, row.payload.eventId])).toEqual([
        ["added", "evt-dentist"],
        ["added", "evt-trip"],
      ]);
      expect(snapshotIds(storage)).toEqual(["evt-dentist", "evt-trip"]);
      expect(logs.events("calendar").map((entry) => entry.status)).toEqual(["ok", "ok", "stale"]);
    });
  });
});

describe("マイグレーション 0005", () => {
  it("控えと状態の表を作る（番号は 5）", async () => {
    expect(m0005.id).toBe(5);
    expect(m0005.name).toBe("0005_calendar");
    await withCalendar("migration", (storage) => {
      expect(columns(storage, "calendar_events")).toEqual([
        "calendar_id",
        "event_id",
        "title",
        "start_at",
        "end_at",
        "all_day",
        "updated_at",
      ]);
      expect(columns(storage, "calendar_sync_state")).toEqual([
        "calendar_id",
        "last_started_ms",
        "generation",
      ]);
    });
  });
});

describe("配線した状態（Agent の巡回）", () => {
  type RunRow = { outcome: string | null; steps: string | null };
  const runs = (storage: DurableObjectStorage) =>
    storage.sql
      .exec<RunRow>("SELECT outcome, steps FROM patrol_runs ORDER BY id")
      .toArray()
      .map((row) => ({ outcome: row.outcome, steps: JSON.parse(row.steps ?? "[]") as unknown }));

  it("0005 が一覧に入り、calendarStep が受信箱の前で呼ばれる", () => {
    // 0005 は 5 番目（あとに 0006 以降が続く）。
    expect(migrations[4]).toBe(m0005);
    expect(patrolSteps.map((step) => step.name)).toEqual([
      "calendar",
      "inbox",
      "reminder",
      "outbox",
      "memory",
    ]);
    // 処理（判定）は ISH-319 が登録した。
    expect(Object.keys(inboxHandlers)).toContain(CALENDAR_EVENT_CHANGED);
  });

  it("Secrets の無い既定の状態では、Agent の巡回は Google を呼ばずに飛ばす", async () => {
    await withCalendar("wired-default", async (storage, agent) => {
      const logs = captureLogs();
      const fetchSpy = vi.spyOn(globalThis, "fetch");

      await agent.patrol();

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(logs.events("calendar")).toEqual([
        { event: "calendar", status: "skipped", reason: "no_credentials" },
      ]);
      expect(runs(storage).at(-1)).toMatchObject({
        outcome: "ok",
        steps: [
          { step: "calendar", status: "ok" },
          { step: "inbox" },
          { step: "reminder" },
          { step: "outbox" },
          { step: "memory" },
        ],
      });
    });
  });

  it("巡回 1 回で変化が受信箱に入り、同じ巡回の受信箱の処理（判定）が済ませる", async () => {
    await withCalendar("wired-patrol", async (storage) => {
      captureLogs();
      const google = mockGoogle({ list: () => page([DENTIST, TRIP]) });
      // Agent の patrol() と同じ枠・同じ step の一覧。Secrets と偽の LLM だけを env に足す。
      // 予定を「これから始まる」ものにするため、時計を NOW に合わせる。
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(NOW);
      try {
        await runRecordedPatrol(context(storage, NOW, withSilentLlm()), patrolSteps);
      } finally {
        vi.useRealTimers();
      }

      expect(google.requests.map((entry) => entry.url.host)).toEqual([
        "oauth2.googleapis.com",
        "www.googleapis.com",
      ]);
      expect(inbox(storage).map((row) => [row.type, row.payload.eventId, row.status])).toEqual([
        [CALENDAR_EVENT_CHANGED, "evt-dentist", "done"],
        [CALENDAR_EVENT_CHANGED, "evt-trip", "done"],
      ]);
      expect(runs(storage)).toMatchObject([
        {
          outcome: "ok",
          steps: [
            { step: "calendar", status: "ok" },
            { step: "inbox", status: "ok" },
            { step: "reminder", status: "ok" },
            { step: "outbox", status: "ok" },
            { step: "memory", status: "ok" },
          ],
        },
      ]);
    });
  });

  it("失敗は例外の種類（CalendarTokenError）で記録に残り、ほかの step は動く", async () => {
    await withCalendar("wired-fail", async (storage) => {
      captureLogs();
      mockGoogle({ token: () => json({ error: "invalid_grant" }, 400), list: () => page([]) });

      await runRecordedPatrol(context(storage), patrolSteps);

      expect(runs(storage)).toMatchObject([
        {
          outcome: "failed",
          steps: [
            { step: "calendar", status: "failed", error: "CalendarTokenError" },
            { step: "inbox", status: "ok" },
            { step: "reminder", status: "ok" },
            { step: "outbox", status: "ok" },
            { step: "memory", status: "ok" },
          ],
        },
      ]);
    });
  });

  it("停止中は、カレンダーの step が呼ばれない", async () => {
    await withCalendar("wired-paused", async (storage, agent) => {
      captureLogs();
      const google = mockGoogle({ list: () => page([DENTIST]) });
      agent.adminSetPaused(true);

      await runRecordedPatrol(context(storage), patrolSteps);

      expect(google.requests).toHaveLength(0);
      expect(inbox(storage)).toEqual([]);
      expect(runs(storage)).toMatchObject([{ outcome: "paused", steps: [] }]);
    });
  });
});

/** signal が切れるまで返らない fetch（切れたら、実際の fetch と同じく例外になる）。 */
function hang(request: Request): Promise<Response> {
  return new Promise((_resolve, reject) => {
    request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true });
  });
}
/** ヘッダは返るが、本文が終わらない応答。 */
function stalledBody(): Response {
  return new Response(new ReadableStream({ start() {} }), {
    headers: { "Content-Type": "application/json" },
  });
}

describe("レビューで見つかった場合", () => {
  it("消えて同じ updated のまま戻った予定は、もう一度「追加」になる。次の「削除」も入る", async () => {
    await withCalendar("gone-and-back", async (storage) => {
      captureLogs();
      await patrolOnce(storage, [DENTIST, TRIP]);
      // Google が TRIP を欠いた一覧を返し、次の巡回で同じ版のまま戻り、そのあと本当に消えた。
      await patrolOnce(storage, [DENTIST], new Date(NOW.getTime() + HOUR));
      await patrolOnce(storage, [DENTIST, TRIP], new Date(NOW.getTime() + 2 * HOUR));
      await patrolOnce(storage, [DENTIST, TRIP], new Date(NOW.getTime() + 3 * HOUR));
      await patrolOnce(storage, [DENTIST], new Date(NOW.getTime() + 4 * HOUR));

      const trip = inbox(storage).filter((row) => row.payload.eventId === "evt-trip");
      expect(trip.map((row) => row.dedupeKey)).toEqual([
        "evt-trip:2027-01-11T01:00:00.000Z:added:g0",
        "evt-trip:2027-01-11T01:00:00.000Z:deleted:g0",
        "evt-trip:2027-01-11T01:00:00.000Z:added:g1",
        "evt-trip:2027-01-11T01:00:00.000Z:deleted:g1",
      ]);
      // payload の形は変わらない。
      expect(trip[2]?.payload).toEqual({ ...trip[0]?.payload, change: "added" });
      expect(inbox(storage).filter((row) => row.payload.eventId === "evt-dentist")).toHaveLength(1);
    });
  });

  it("「削除」の途中で落ちたら世代も巻き戻り、やり直しは同じキーになる（二重にならない）", async () => {
    await withCalendar("generation-rollback", (storage) => {
      applyCalendarSync(storage, input([event("evt-a"), event("evt-b")]));
      const later = new Date(NOW.getTime() + HOUR);
      expect(() =>
        applyCalendarSync(storage, input([], later), (...args) => {
          const result = enqueueEvent(...args);
          if (args[1].dedupeKey.startsWith("evt-b:")) throw new Error("架空の障害");
          return result;
        }),
      ).toThrow();
      expect(inbox(storage)).toHaveLength(2);

      applyCalendarSync(storage, input([], new Date(NOW.getTime() + 2 * HOUR)));
      applyCalendarSync(storage, input([], new Date(NOW.getTime() + 3 * HOUR)));
      expect(inbox(storage).map((row) => row.dedupeKey)).toEqual([
        "evt-a:2027-01-10T01:00:00.000Z:added:g0",
        "evt-b:2027-01-10T01:00:00.000Z:added:g0",
        "evt-a:2027-01-10T01:00:00.000Z:deleted:g0",
        "evt-b:2027-01-10T01:00:00.000Z:deleted:g0",
      ]);
    });
  });

  it("タイムゾーンの表記だけが変わった予定は「変更」にしない（瞬間で比べる）", async () => {
    await withCalendar("offset-notation", async (storage) => {
      captureLogs();
      await patrolOnce(storage, [DENTIST, TRIP]);

      // カレンダーのタイムゾーンを変えた。同じ瞬間が別のずれで返る。
      const sameInstant = {
        ...DENTIST,
        start: { dateTime: "2027-01-19T23:30:00Z" },
        end: { dateTime: "2027-01-19T18:30:00-06:00" },
      };
      await patrolOnce(storage, [sameInstant, TRIP], new Date(NOW.getTime() + HOUR));
      expect(inbox(storage)).toHaveLength(2);
      // 控えは新しい表記になる（このあとの「削除」に入る）。
      expect(
        storage.sql
          .exec("SELECT start_at FROM calendar_events WHERE event_id = 'evt-dentist'")
          .one(),
      ).toEqual({ start_at: "2027-01-19T23:30:00Z" });

      // 瞬間が変われば「変更」。終日の日付が変わっても「変更」。
      const moved = {
        ...sameInstant,
        start: { dateTime: "2027-01-19T23:00:00Z" },
        updated: "2027-01-18T01:10:00.000Z",
      };
      const longer = { ...TRIP, end: { date: "2027-01-24" }, updated: "2027-01-18T01:11:00.000Z" };
      await patrolOnce(storage, [moved, longer], new Date(NOW.getTime() + 2 * HOUR));
      expect(
        inbox(storage)
          .slice(2)
          .map((row) => [row.payload.change, row.payload.eventId]),
      ).toEqual([
        ["updated", "evt-dentist"],
        ["updated", "evt-trip"],
      ]);
    });
  });

  it("時間の上限は 8 秒（受信箱の 20 秒と合わせて 30 秒の手前）", () => {
    expect(CALENDAR_TIMEOUT_MS).toBe(8_000);
  });

  it("時間切れは、どこで切れても timeout（やり直せる失敗）として記録する", async () => {
    await withCalendar("timeout", async (storage) => {
      const logs = captureLogs();
      const step = createCalendarStep(30);

      // トークンの応答が来ない。
      mockGoogle({ token: hang, list: () => page([DENTIST]) });
      await expect(step.run(context(storage))).rejects.toThrow("CalendarTokenError");
      vi.mocked(globalThis.fetch).mockRestore();

      // トークンの本文が終わらない。
      mockGoogle({ token: stalledBody, list: () => page([DENTIST]) });
      await expect(step.run(context(storage))).rejects.toThrow("CalendarTokenError");
      vi.mocked(globalThis.fetch).mockRestore();

      // 一覧の応答が来ない。
      mockGoogle({ list: (_url, request) => hang(request) });
      await expect(step.run(context(storage))).rejects.toThrow("CalendarFetchError");
      vi.mocked(globalThis.fetch).mockRestore();

      // 一覧の本文が終わらない。
      mockGoogle({ list: stalledBody });
      await expect(step.run(context(storage))).rejects.toThrow("CalendarFetchError");
      vi.mocked(globalThis.fetch).mockRestore();

      // 2 ページ目で切れる（トークンと 1 ページ目で時間を使った）。途中までの結果は入れない。
      mockGoogle({
        list: (url, request) =>
          url.searchParams.get("pageToken") === null
            ? page([DENTIST], { nextPageToken: "p2" })
            : hang(request),
      });
      await expect(step.run(context(storage))).rejects.toThrow("CalendarFetchError");

      expect(logs.events("calendar")).toEqual([
        { event: "calendar", status: "token_failed", reason: "timeout", retryable: true },
        { event: "calendar", status: "token_failed", reason: "timeout", retryable: true },
        { event: "calendar", status: "fetch_failed", reason: "timeout", retryable: true },
        { event: "calendar", status: "fetch_failed", reason: "timeout", retryable: true },
        { event: "calendar", status: "fetch_failed", reason: "timeout", retryable: true },
      ]);
      expect(inbox(storage)).toEqual([]);
      expect(snapshotIds(storage)).toEqual([]);
    });
  });

  it("読み切れない巡回は、巡回の記録に CalendarTruncatedError として残る", async () => {
    await withCalendar("truncated-recorded", async (storage) => {
      const logs = captureLogs();
      let served = 0;
      mockGoogle({
        list: () => {
          served += 1;
          return page(many(served * 10, 1), { nextPageToken: `p${served + 1}` });
        },
      });
      await runRecordedPatrol(context(storage, NOW, withSilentLlm()), patrolSteps);

      expect(logs.events("calendar")[0]).toMatchObject({ status: "truncated", added: MAX_PAGES });
      expect(inbox(storage)).toHaveLength(MAX_PAGES);
      const run = storage.sql
        .exec<{ outcome: string; steps: string }>("SELECT outcome, steps FROM patrol_runs")
        .one();
      expect(run.outcome).toBe("failed");
      expect(JSON.parse(run.steps)).toMatchObject([
        { step: "calendar", status: "failed", error: "CalendarTruncatedError" },
        { step: "inbox", status: "ok" },
        { step: "reminder", status: "ok" },
        { step: "outbox", status: "ok" },
        { step: "memory", status: "ok" },
      ]);
    });
  });
});

// ISH-330: 控えが丸ごと失われたとき（表の行が消えた・CALENDAR_ID を同じカレンダーの別の書き方に変えた）。
// 受信箱の重複の抑止で止まるのは、最初の「追加」と同じキーになる予定だけ。
// 止まらない分は「追加」がもう 1 件入る。判定の処理が、同じ版の有効な判定を据え置く
// （ISH-333。test/judge.test.ts の「同じ版の「追加」は判定し直さない」）。
const hoursLater = (hours: number) => new Date(NOW.getTime() + hours * HOUR);
const loseSnapshot = (storage: DurableObjectStorage) => {
  storage.sql.exec("DELETE FROM calendar_events");
  storage.sql.exec("DELETE FROM calendar_sync_state");
};

describe("控えが丸ごと失われたとき", () => {
  it("世代 0 で「追加」として入った予定は、受信箱が止める（出来事は増えない）", async () => {
    await withCalendar("lost-all-added", (storage) => {
      const events = [event("evt-a"), event("evt-b")];
      applyCalendarSync(storage, input(events));
      loseSnapshot(storage);

      const result = applyCalendarSync(storage, input(events, hoursLater(1)));

      expect(result).toMatchObject({ added: 0, duplicates: 2 });
      expect(inbox(storage)).toHaveLength(2);
    });
  });

  it("「変更」で入った版と、世代が進んでから入った予定は、受信箱で止まらず「追加」がもう 1 件入る", async () => {
    await withCalendar("lost-all-readded", (storage) => {
      const v2 = "2027-01-18T00:10:00.000Z";
      // evt-a は v1 で追加 → v2 に変更。evt-gone が消えて世代が 1 に進み、そのあと evt-c が入る。
      applyCalendarSync(storage, input([event("evt-a"), event("evt-gone")]));
      applyCalendarSync(
        storage,
        input([{ ...event("evt-a", v2), title: "架空の変更後" }, event("evt-gone")], hoursLater(1)),
      );
      applyCalendarSync(
        storage,
        input([{ ...event("evt-a", v2), title: "架空の変更後" }], hoursLater(2)),
      );
      const current = [{ ...event("evt-a", v2), title: "架空の変更後" }, event("evt-c")];
      applyCalendarSync(storage, input(current, hoursLater(3)));
      const before = inbox(storage).map((row) => row.dedupeKey);
      expect(before).toEqual([
        "evt-a:2027-01-10T01:00:00.000Z:added:g0",
        "evt-gone:2027-01-10T01:00:00.000Z:added:g0",
        `evt-a:${v2}:updated:g0`,
        "evt-gone:2027-01-10T01:00:00.000Z:deleted:g0",
        "evt-c:2027-01-10T01:00:00.000Z:added:g1",
      ]);
      loseSnapshot(storage);

      const result = applyCalendarSync(storage, input(current, hoursLater(4)));

      // 世代が 0 に戻るので、どちらも前のキーとぶつからない。
      expect(result).toMatchObject({ added: 2, duplicates: 0 });
      expect(
        inbox(storage)
          .map((row) => row.dedupeKey)
          .slice(before.length),
      ).toEqual([`evt-a:${v2}:added:g0`, "evt-c:2027-01-10T01:00:00.000Z:added:g0"]);

      // 次の巡回からは、控えがあるので増えない。
      expect(applyCalendarSync(storage, input(current, hoursLater(5)))).toMatchObject({
        added: 0,
        duplicates: 0,
      });
    });
  });

  it("CALENDAR_ID を同じカレンダーの別の書き方に変えると、控えを失ったときと同じ「追加」が入る。「削除」は入らない", async () => {
    await withCalendar("lost-other-calendar-id", (storage) => {
      const v2 = "2027-01-18T00:10:00.000Z";
      const changed = { ...event("evt-a", v2), title: "架空の変更後" };
      applyCalendarSync(storage, input([event("evt-a"), event("evt-b")]));
      applyCalendarSync(storage, input([changed, event("evt-b")], hoursLater(1)));
      const before = inbox(storage).length;

      // 控えと世代は、カレンダーの ID ごとに持つ。別の書き方（架空のアドレス）は、空の控えから始まる。
      const other = {
        ...input([changed, event("evt-b")], hoursLater(2)),
        calendarId: "kakuu@example.com",
      };
      const result = applyCalendarSync(storage, other);

      // 世代 0 の「追加」で入っていた evt-b は受信箱が止め、「変更」で入った版の evt-a は入り直す。
      // 入り直した「追加」は、判定の処理が据え置く（test/judge.test.ts の「同じ版の「追加」」）。
      expect(result).toMatchObject({ added: 1, updated: 0, deleted: 0, duplicates: 1 });
      expect(
        inbox(storage)
          .map((row) => row.dedupeKey)
          .slice(before),
      ).toEqual([`evt-a:${v2}:added:g0`]);
      // 前の書き方の控えは残るが、読まないので「削除」にならない。
      expect(applyCalendarSync(storage, { ...other, startedAt: hoursLater(3) })).toMatchObject({
        added: 0,
        deleted: 0,
        duplicates: 0,
      });
    });
  });
});
