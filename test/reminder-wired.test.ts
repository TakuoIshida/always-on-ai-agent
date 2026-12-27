import { env } from "cloudflare:workers";
import { runDurableObjectAlarm } from "cloudflare:test";
import { getAgentByName } from "agents";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AGENT_NAME } from "../src/agent";
import { GOOGLE_CALENDAR_API, GOOGLE_TOKEN_URL } from "../src/calendar/google";
import { messageFor } from "../src/outbox/messages";
import { REMINDER_CALLBACK, type ReminderPayload } from "../src/reminder";
import { inAgent, logLines, resetAgent } from "./runlog-helpers";

// 時計を止める前に、Agent を実時刻で起こしておく（test/approval-wired.test.ts と同じ理由）。
// 止める日時は実時刻より先にする。過去にすると、予約のアラームが実時間ですぐ鳴り続ける。
beforeAll(async () => {
  await inAgent(AGENT_NAME, () => {});
});

// Agent は本番と同じ名前の 1 つ。テストごとに表と SDK の予約（通知の予約・巡回の次の時刻）を
// 起こした直後に戻すので、単独でも、どの順でも通る。
// 前の段の状態が要るテストは、自分で arrange…() を呼んで作る。
beforeEach(async () => {
  await inAgent(AGENT_NAME, resetAgent);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// すべて架空の値。
const MINUTE = 60 * 1000;
const jst = (text: string): number => Date.parse(`${text}+09:00`);
const NTFY = "https://ntfy.invalid";

type Item = Record<string, unknown>;

function timed(id: string, title: string, start: string, updated: string): Item {
  return {
    id,
    status: "confirmed",
    summary: title,
    updated,
    start: { dateTime: `${start}+09:00` },
    end: { dateTime: new Date(jst(start) + 30 * MINUTE).toISOString().replace(".000Z", "Z") },
  };
}

function allDay(id: string, title: string, date: string, endDate: string, updated: string): Item {
  return {
    id,
    status: "confirmed",
    summary: title,
    updated,
    start: { date },
    end: { date: endDate },
  };
}

const DENTIST = timed(
  "evt-dentist",
  "架空の歯医者",
  "2027-03-10T15:00:00",
  "2027-03-01T01:00:00.000Z",
);
const TRIP_V1 = allDay(
  "evt-trip",
  "架空の旅行",
  "2027-03-12",
  "2027-03-13",
  "2027-03-01T02:00:00.000Z",
);
const TRIP_V2 = allDay(
  "evt-trip",
  "架空の旅行",
  "2027-03-13",
  "2027-03-14",
  "2027-03-10T03:00:00.000Z",
);
const LUNCH = timed("evt-lunch", "架空のランチ", "2027-03-11T12:00:00", "2027-03-01T03:00:00.000Z");
const SUDDEN = timed(
  "evt-sudden",
  "架空の歯医者（急）",
  "2027-03-11T10:40:00",
  "2027-03-11T00:55:00.000Z",
);
const CHECKUP = timed(
  "evt-checkup",
  "架空の歯医者（検診）",
  "2027-03-12T11:00:00",
  "2027-03-11T01:10:00.000Z",
);

/** 偽の Workers AI。「歯医者」は 1 時間前、「旅行」は前日の夕方、ほかは黙る。 */
function fakeAi() {
  const calls: string[] = [];
  return {
    calls,
    AI: {
      run: async (_model: string, inputs: Record<string, unknown>) => {
        const messages = inputs.messages as { role: string; content: string }[];
        const title = (JSON.parse(messages[1]!.content) as { event: { title: string } }).event
          .title;
        calls.push(title);
        const answer = title.includes("歯医者")
          ? { decision: "notify", timing: "one_hour_before", tasks: ["診察券を持つ"] }
          : title.includes("旅行")
            ? { decision: "notify", timing: "evening_before", tasks: ["荷物をまとめる"] }
            : { decision: "silent", timing: null, tasks: [] };
        return { choices: [{ message: { role: "assistant", content: JSON.stringify(answer) } }] };
      },
    },
  };
}

/** Google と ntfy への fetch を差し替える。ほかの宛先に出たら失敗させる。ntfy に送った本文を返す。 */
function mockFetch(items: () => Item[] = () => []) {
  const sent: Record<string, unknown>[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    if (request.url === GOOGLE_TOKEN_URL) {
      return Response.json({ access_token: "ya29.fake", expires_in: 3599, token_type: "Bearer" });
    }
    if (request.url.startsWith(`${GOOGLE_CALENDAR_API}/`)) {
      return Response.json({ timeZone: "Asia/Tokyo", items: items() });
    }
    if (request.url === `${NTFY}/`) {
      sent.push((await request.json()) as Record<string, unknown>);
      return new Response('{"id":"x"}', { status: 200 });
    }
    throw new Error("想定していない宛先");
  });
  return sent;
}

function setNow(ms: number): void {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(ms);
}

/** Agent の巡回を 1 回動かす。Agent の中の env にだけ、Google の Secrets（架空）と偽の LLM を入れる。 */
function patrolOnce(ai = fakeAi()): Promise<void> {
  return inAgent(AGENT_NAME, async (_storage, instance) => {
    const holder = instance as unknown as { env: Env };
    const original = holder.env;
    holder.env = {
      ...original,
      GOOGLE_CLIENT_ID: "fake-client-id",
      GOOGLE_CLIENT_SECRET: "fake-client-secret",
      GOOGLE_REFRESH_TOKEN: "fake-refresh-token",
      AI: ai.AI,
    } as unknown as Env;
    try {
      await instance.patrol();
    } finally {
      holder.env = original;
    }
  });
}

/** アラームを鳴らす（SDK が、期限の来た予約を実行する）。 */
async function fireAlarm(): Promise<void> {
  await runDurableObjectAlarm(await getAgentByName(env.AlwaysOnAgent, AGENT_NAME));
}

type Reminder = { id: string; time: number; payload: ReminderPayload };

/** SDK が持っている、通知の予約（SDK は時刻の早い順に返す）。time は UNIX 秒。 */
function reminders(): Promise<Reminder[]> {
  return inAgent(AGENT_NAME, async (_storage, instance) =>
    (await instance.listSchedules())
      .filter((schedule) => schedule.callback === REMINDER_CALLBACK)
      .map(({ id, time, payload }) => ({ id, time, payload: payload as ReminderPayload })),
  );
}

function outbox() {
  return inAgent(AGENT_NAME, (storage) =>
    storage.sql
      .exec<{ status: string; buttons: number }>(
        "SELECT status, proposal_id IS NOT NULL AS buttons FROM outbox ORDER BY id",
      )
      .toArray(),
  );
}

/** 歯医者（1 時間前）と旅行（前日の夕方）の通知を予約した状態にする。 */
async function arrangeScheduled(): Promise<void> {
  setNow(jst("2027-03-10T09:00:00"));
  mockFetch(() => [DENTIST, TRIP_V1, LUNCH]);
  await patrolOnce();
}

/** そのあと、歯医者の通知がアラームで送られた状態にする。旅行の予約は残る。 */
async function arrangeDentistSent(): Promise<void> {
  await arrangeScheduled();
  setNow(jst("2027-03-10T14:00:01"));
  await fireAlarm();
}

/** そのあと、旅行の日付が変わり、予約し直した状態にする。 */
async function arrangeTripMoved(): Promise<void> {
  await arrangeDentistSent();
  setNow(jst("2027-03-10T14:20:00"));
  mockFetch(() => [DENTIST, TRIP_V2, LUNCH]);
  await patrolOnce();
}

// カレンダー → 判定 → 予約（SDK の schedule）→ アラーム → 受信箱 → 送信箱 → ntfy、を Agent で通す。
describe("通知の予約を配線した状態（Agent と SDK の予約）", () => {
  it("判定した巡回のうちに、通知の時刻で予約する（1 時間前 / 前日の夕方）", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    setNow(jst("2027-03-10T09:00:00"));
    const sent = mockFetch(() => [DENTIST, TRIP_V1, LUNCH]);

    await patrolOnce();

    const scheduled = await reminders();
    expect(scheduled.map(({ time, payload }) => [payload.eventId, payload.timing, time])).toEqual([
      ["evt-dentist", "one_hour_before", jst("2027-03-10T14:00:00") / 1000],
      ["evt-trip", "evening_before", jst("2027-03-11T18:00:00") / 1000],
    ]);
    expect(scheduled[0]?.payload).toEqual({
      eventId: "evt-dentist",
      eventVersion: "2027-03-01T01:00:00.000Z",
      timing: "one_hour_before",
      at: jst("2027-03-10T14:00:00"),
      startsAt: jst("2027-03-10T15:00:00"),
    });
    expect(sent).toEqual([]);

    // 変化の無い巡回では、予約は同じまま（ID も変わらない）。
    vi.setSystemTime(jst("2027-03-10T09:15:00"));
    await patrolOnce();
    expect((await reminders()).map((item) => item.id)).toEqual(scheduled.map((item) => item.id));
  });

  it("時刻が来たら、アラームの中で送信まで終える（次の巡回を待たない）。同じ予約から 2 回送らない", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await arrangeScheduled();
    const sent = mockFetch(() => [DENTIST, TRIP_V1, LUNCH]);
    // 巡回のアラームを先に済ませ、次の巡回を 14:05 にする。
    setNow(jst("2027-03-10T13:50:00"));
    await fireAlarm();
    expect(sent).toEqual([]);
    const patrolsBefore = logLines(log).filter((line) => line.includes('"event":"patrol"')).length;
    // arrangeScheduled の巡回と、いまのアラームの巡回。
    expect(patrolsBefore).toBe(2);

    // 予約の 1 秒後。巡回はまだ来ない。
    setNow(jst("2027-03-10T14:00:01"));
    await fireAlarm();

    expect(logLines(log).filter((line) => line.includes('"event":"patrol"'))).toHaveLength(
      patrolsBefore,
    );
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject(messageFor("preparation_reminder"));
    expect(JSON.stringify(sent[0])).not.toContain("歯医者");
    expect(JSON.stringify(sent[0])).not.toContain("evt-dentist");
    const due = logLines(log)
      .filter((line) => line.includes('"event":"reminder_due"'))
      .map((line) => JSON.parse(line) as { result: string; lateMs: number });
    expect(due).toEqual([{ event: "reminder_due", result: "handled", lateMs: 1000 }]);
    expect(logLines(log).join("\n")).not.toContain("evt-dentist");
    // 実行した予約は SDK が消す。前日の夕方の予約は残る。
    expect((await reminders()).map((item) => item.payload.eventId)).toEqual(["evt-trip"]);
    expect(await outbox()).toEqual([{ status: "sent", buttons: 1 }]);

    // もう一度アラームが鳴っても、巡回しても、増えない。
    await fireAlarm();
    setNow(jst("2027-03-10T14:05:01"));
    await fireAlarm();
    await patrolOnce();
    expect(sent).toHaveLength(1);
    expect(await outbox()).toHaveLength(1);
  });

  it("予定が変わると、古い予約を取り消して新しい時刻で予約し直す。古い予約の中身では通知しない", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    await arrangeDentistSent();
    setNow(jst("2027-03-10T14:20:00"));
    const sent = mockFetch(() => [DENTIST, TRIP_V2, LUNCH]);
    const [old, ...rest] = await reminders();
    if (!old) throw new Error("予約が無い");
    expect([old.payload.eventId, rest]).toEqual(["evt-trip", []]);

    await patrolOnce();

    const scheduled = await reminders();
    expect(scheduled.map(({ time, payload }) => [payload.eventVersion, time])).toEqual([
      ["2027-03-10T03:00:00.000Z", jst("2027-03-12T18:00:00") / 1000],
    ]);
    expect(scheduled[0]?.id).not.toBe(old.id);

    // 取り消しが間に合わずに古い予約が動いた場合と同じ呼び出し。
    setNow(jst("2027-03-11T18:00:01"));
    await inAgent(AGENT_NAME, (_storage, instance) => instance.reminderDue(old.payload));
    expect(sent).toEqual([]);
    expect(await outbox()).toHaveLength(1);
  });

  it("予定が消えると、予約を取り消す", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    await arrangeTripMoved();
    expect((await reminders()).map((item) => item.payload.eventId)).toEqual(["evt-trip"]);
    setNow(jst("2027-03-11T09:00:00"));
    mockFetch(() => [LUNCH]);

    await patrolOnce();

    expect(await reminders()).toEqual([]);
  });

  it("通知の時刻を過ぎて判定した予定は、同じ巡回で送る（予約はしない）", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    // 開始の 40 分前に見つかった予定。1 時間前（9:40）は過ぎている。
    setNow(jst("2027-03-11T10:00:00"));
    const sent = mockFetch(() => [LUNCH, SUDDEN]);

    await patrolOnce();

    expect(sent).toHaveLength(1);
    expect(await reminders()).toEqual([]);

    vi.setSystemTime(jst("2027-03-11T10:15:00"));
    await patrolOnce();
    expect(sent).toHaveLength(1);
  });

  it("予約が実行されずに消えても、次の巡回が拾って送る", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    // 急な予定の通知は、前の巡回で送り終えている。
    setNow(jst("2027-03-11T10:00:00"));
    const before = mockFetch(() => [LUNCH, SUDDEN]);
    await patrolOnce();
    expect(before).toHaveLength(1);
    setNow(jst("2027-03-11T10:30:00"));
    const sent = mockFetch(() => [LUNCH, SUDDEN, CHECKUP]);
    await patrolOnce();
    const [scheduled] = await reminders();
    expect(scheduled?.time).toBe(jst("2027-03-12T10:00:00") / 1000);

    // 予約が失われた（実行されなかった）ことにする。
    await inAgent(AGENT_NAME, async (_storage, instance) => {
      await instance.cancelSchedule(scheduled?.id ?? "");
    });
    setNow(jst("2027-03-12T10:14:00"));
    expect(sent).toEqual([]);
    await patrolOnce();

    expect(sent).toHaveLength(1);
    expect(await reminders()).toEqual([]);
  });
});
