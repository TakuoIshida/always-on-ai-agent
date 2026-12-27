import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createProposal,
  getProposal,
  invalidateProposalsForEvent,
} from "../src/approval/proposals";
import { APPROVAL_RESPONDED, acceptResponse, applyResponse } from "../src/approval/respond";
import { applyCalendarSync, type SyncInput } from "../src/calendar/sync";
import { CALENDAR_EVENT_CHANGED, type CalendarEvent } from "../src/calendar/types";
import { migration as m0010 } from "../src/db/migrations/0010_prune_indexes";
import { migration as m0011 } from "../src/db/migrations/0011_judgments_prune_index";
import { migrations } from "../src/db/migrations";
import { inboxConfig } from "../src/inbox/config";
import { createInboxStep } from "../src/inbox/step";
import { claimEvent, deferEvent, enqueueEvent, finishEvent } from "../src/inbox/store";
import { createCalendarJudgeHandler } from "../src/judge/handler";
import {
  cancelJudgment,
  getActiveJudgment,
  listActiveNotifyJudgments,
  readJudgmentRow,
  saveJudgment,
} from "../src/judge/store";
import { memoryConfig, memoryStep, pruneHistory } from "../src/memory";
import { pruneJudgments, prunePrepTasks } from "../src/memory/prune";
import { outboxStep } from "../src/outbox/step";
import type { PatrolContext } from "../src/patrol/run";
import {
  createReminderStep,
  onReminderDue,
  REMINDER_DUE,
  type ReminderPayload,
  reminderKey,
  reminderTime,
} from "../src/reminder";
import { inAgent, logLines } from "./runlog-helpers";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// すべて架空の値。
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const RETENTION = 90 * DAY;
const jst = (text: string): number => Date.parse(`${text}+09:00`);
/** 通知を送る時間帯（日本時間の昼）。 */
const NOON = jst("2027-05-10T12:00:00");
/** 90 日を 1 日過ぎた時刻。 */
const OLD = NOON - RETENTION - DAY;
const V1 = "2027-01-01T00:00:00.000Z";
const iso = (ms: number): string => new Date(ms).toISOString();
/** ずれ付きの ISO 8601（カレンダーの形）。 */
const offsetIso = (ms: number): string =>
  `${new Date(ms + 9 * HOUR).toISOString().slice(0, 19)}+09:00`;

/** Agent を実時刻で起こしてから、時計を止める。 */
async function start(name: string, nowMs: number = NOON) {
  await inAgent(name, () => {});
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(nowMs);
  return log;
}

function contextFor(storage: DurableObjectStorage): PatrolContext {
  return { env, storage, now: new Date() };
}

type InboxStatus = "pending" | "processing" | "done" | "failed";

/** 受信箱に 1 行入れ、状態を書き換える。 */
function seedInbox(
  storage: DurableObjectStorage,
  input: {
    type: string;
    key: string;
    payload: unknown;
    createdAt: number;
    status?: InboxStatus;
  },
): number {
  const { id } = enqueueEvent(
    storage,
    { type: input.type, dedupeKey: input.key, payload: input.payload },
    new Date(input.createdAt),
  );
  storage.sql.exec("UPDATE inbox_events SET status = ? WHERE id = ?", input.status ?? "done", id);
  return id;
}

function calendarPayload(eventId: string, startsAt: number) {
  return {
    change: "added",
    eventId,
    title: "架空の歯医者",
    start: offsetIso(startsAt),
    end: offsetIso(startsAt + HOUR),
    allDay: false,
    updated: V1,
  };
}

function reminderPayload(eventId: string, startsAt: number): ReminderPayload {
  return {
    eventId,
    eventVersion: V1,
    timing: "one_hour_before",
    at: startsAt - HOUR,
    startsAt,
  };
}

function seedProposal(
  storage: DurableObjectStorage,
  eventId: string,
  createdAt: number,
  startsAt: number,
): string {
  return createProposal(
    storage,
    {
      eventId,
      eventVersion: V1,
      title: "架空の歯医者",
      startsAt: new Date(startsAt),
      endsAt: new Date(startsAt + HOUR),
      allDay: false,
      suggestions: ["保険証を用意する"],
    },
    new Date(createdAt),
  ).id;
}

/** 提案を作り、承認して、準備タスクを登録する（登録の時刻だけを書き換える）。 */
function seedPrepTask(
  storage: DurableObjectStorage,
  eventId: string,
  registeredAt: number,
  startsAt: number,
): string {
  // 承認は予定が始まる前にしかできないので、始まる前の時刻で承認してから、登録の時刻を合わせる。
  const approvedAt = Math.min(registeredAt, startsAt - 1);
  const proposalId = seedProposal(storage, eventId, registeredAt, startsAt);
  expect(applyResponse(storage, { proposalId, action: "approve" }, new Date(approvedAt))).toBe(
    "registered",
  );
  storage.sql.exec(
    "UPDATE prep_tasks SET registered_at = ? WHERE proposal_id = ?",
    registeredAt,
    proposalId,
  );
  return proposalId;
}

const inboxKeys = (storage: DurableObjectStorage): string[] =>
  storage.sql
    .exec<{ k: string }>("SELECT dedupe_key AS k FROM inbox_events ORDER BY id")
    .toArray()
    .map((row) => row.k);

const prepEvents = (storage: DurableObjectStorage): string[] =>
  storage.sql
    .exec<{ k: string }>("SELECT event_id AS k FROM prep_tasks ORDER BY id")
    .toArray()
    .map((row) => row.k);

const count = (storage: DurableObjectStorage, table: string): number =>
  storage.sql.exec<{ n: number }>(`SELECT count(*) AS n FROM ${table}`).one().n;

/** これ以降に SQL が読んだ・書いた行数を数える（索引の分も含む）。 */
function countRows(storage: DurableObjectStorage): () => { read: number; written: number } {
  const sql = storage.sql;
  const original = sql.exec.bind(sql);
  const rows = { read: 0, written: 0 };
  vi.spyOn(sql, "exec").mockImplementation(((query: string, ...bindings: unknown[]) => {
    const cursor = original(query, ...bindings);
    const all = cursor.toArray();
    rows.read += cursor.rowsRead;
    rows.written += cursor.rowsWritten;
    return Object.assign(cursor, { toArray: () => all, one: () => all[0] });
  }) as typeof sql.exec);
  return () => ({ ...rows });
}

/** 外への fetch（ntfy・LLM）が 1 回でも出たら分かるようにする。 */
function noFetch() {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    throw new Error("想定していない送信");
  });
}

describe("受信箱の済んだ行を 90 日で消す", () => {
  it("ちょうど 90 日の行は残し、過ぎた行を消す。done も failed も、どの種類も消す", async () => {
    await start("prune-inbox-boundary");
    await inAgent("prune-inbox-boundary", (storage) => {
      const edge = NOON - RETENTION;
      seedInbox(storage, {
        type: CALENDAR_EVENT_CHANGED,
        key: "cal-over",
        payload: calendarPayload("evt-a", edge),
        createdAt: edge - 1,
      });
      seedInbox(storage, {
        type: CALENDAR_EVENT_CHANGED,
        key: "cal-failed",
        payload: calendarPayload("evt-b", edge),
        createdAt: edge - 1,
        status: "failed",
      });
      seedInbox(storage, {
        type: CALENDAR_EVENT_CHANGED,
        key: "cal-allday",
        payload: {
          ...calendarPayload("evt-c", edge),
          start: "2027-02-01",
          end: "2027-02-02",
          allDay: true,
        },
        createdAt: edge - 1,
      });
      seedInbox(storage, {
        type: REMINDER_DUE,
        key: "due-over",
        payload: reminderPayload("evt-a", edge),
        createdAt: edge - 1,
      });
      seedInbox(storage, {
        type: CALENDAR_EVENT_CHANGED,
        key: "cal-exact",
        payload: calendarPayload("evt-d", edge),
        createdAt: edge,
      });
      seedInbox(storage, {
        type: CALENDAR_EVENT_CHANGED,
        key: "cal-recent",
        payload: calendarPayload("evt-e", NOON - DAY),
        createdAt: NOON - 2 * DAY,
      });

      expect(pruneHistory(storage.sql, NOON)).toMatchObject({ inboxEvents: 4 });
      expect(inboxKeys(storage)).toEqual(["cal-exact", "cal-recent"]);

      // 1 ミリ秒たつと、ちょうど 90 日だった行が消える。
      expect(pruneHistory(storage.sql, NOON + 1)).toMatchObject({ inboxEvents: 1 });
      expect(inboxKeys(storage)).toEqual(["cal-recent"]);
    });
  });

  it("未処理・処理中・次の巡回へ回した行は、古くても消さない", async () => {
    await start("prune-inbox-open");
    await inAgent("prune-inbox-open", (storage) => {
      const sql = storage.sql;
      const payload = calendarPayload("evt-a", OLD + HOUR);
      const open = (key: string) =>
        seedInbox(storage, {
          type: CALENDAR_EVENT_CHANGED,
          key,
          payload,
          createdAt: OLD,
          status: "pending",
        });
      open("pending");
      // 処理中（期限内）。
      const processing = open("processing");
      expect(claimEvent(sql, processing, NOON, 5 * MINUTE, 3).kind).toBe("claimed");
      // 処理中のまま期限が過ぎた行（次の巡回が拾い直す）。
      const stale = open("stale");
      expect(claimEvent(sql, stale, NOON - HOUR, 5 * MINUTE, 3).kind).toBe("claimed");
      // 回数に数えずに、次の巡回へ回した行。
      const deferred = open("deferred");
      const claim = claimEvent(sql, deferred, NOON, 5 * MINUTE, 3);
      if (claim.kind !== "claimed") throw new Error("unreachable");
      expect(deferEvent(sql, claim.event, NOON, NOON + DAY, "JudgeLlm_unavailable")).toBe(
        "deferred",
      );
      seedInbox(storage, { type: CALENDAR_EVENT_CHANGED, key: "done", payload, createdAt: OLD });

      expect(pruneHistory(sql, NOON)).toMatchObject({ inboxEvents: 1 });
      expect(inboxKeys(storage)).toEqual(["pending", "processing", "stale", "deferred"]);

      // 処理が終われば、次の回で消える。
      expect(finishEvent(sql, { id: processing, attempts: 1 }, "done", NOON)).toBe(true);
      expect(pruneHistory(sql, NOON)).toMatchObject({ inboxEvents: 1 });
      expect(inboxKeys(storage)).toEqual(["pending", "stale", "deferred"]);
    });
  });

  it("まだ始まっていない予定の行は、古くても消さない。開始時刻を引けない行は、90 日だけで消す", async () => {
    await start("prune-inbox-future");
    await inAgent("prune-inbox-future", (storage) => {
      const sql = storage.sql;
      const future = NOON + HOUR;
      seedInbox(storage, {
        type: CALENDAR_EVENT_CHANGED,
        key: "cal-future",
        payload: calendarPayload("evt-a", future),
        createdAt: OLD,
      });
      seedInbox(storage, {
        type: CALENDAR_EVENT_CHANGED,
        key: "cal-allday-future",
        payload: {
          ...calendarPayload("evt-b", future),
          start: "2027-05-11",
          end: "2027-05-12",
          allDay: true,
        },
        createdAt: OLD,
      });
      seedInbox(storage, {
        type: REMINDER_DUE,
        key: "due-future",
        payload: reminderPayload("evt-a", future),
        createdAt: OLD,
      });
      const open = seedProposal(storage, "evt-open", OLD, future);
      seedInbox(storage, {
        type: APPROVAL_RESPONDED,
        key: open,
        payload: { proposalId: open, action: "approve" },
        createdAt: OLD,
      });
      // ちょうど開始時刻の予定は、始まっている。
      seedInbox(storage, {
        type: CALENDAR_EVENT_CHANGED,
        key: "cal-now",
        payload: calendarPayload("evt-c", NOON),
        createdAt: OLD,
      });
      // 承認の返答: 提案がもう無い・提案の予定が始まっている。
      seedInbox(storage, {
        type: APPROVAL_RESPONDED,
        key: "gone",
        payload: { proposalId: "kakuu-gone", action: "approve" },
        createdAt: OLD,
      });
      const started = seedProposal(storage, "evt-started", NOON - DAY, NOON - HOUR);
      seedInbox(storage, {
        type: APPROVAL_RESPONDED,
        key: started,
        payload: { proposalId: started, action: "reject" },
        createdAt: OLD,
      });
      // 形の読めない payload・知らない種類。
      seedInbox(storage, {
        type: CALENDAR_EVENT_CHANGED,
        key: "cal-broken",
        payload: { start: "こわれた", end: 1, allDay: "x" },
        createdAt: OLD,
        status: "failed",
      });
      seedInbox(storage, {
        type: REMINDER_DUE,
        key: "due-null",
        payload: null,
        createdAt: OLD,
        status: "failed",
      });
      seedInbox(storage, { type: "kakuu.unknown", key: "unknown", payload: {}, createdAt: OLD });
      sql.exec(
        `INSERT INTO inbox_events (type, dedupe_key, payload, status, created_at, updated_at)
         VALUES (?, 'not-json', '{', 'failed', ?, ?)`,
        CALENDAR_EVENT_CHANGED,
        iso(OLD),
        iso(OLD),
      );

      expect(pruneHistory(sql, NOON)).toMatchObject({ inboxEvents: 7 });
      expect(inboxKeys(storage)).toEqual(["cal-future", "cal-allday-future", "due-future", open]);

      // 予定が始まれば消える（終日の予定は、日本時間の 0 時に始まる）。
      expect(pruneHistory(sql, future)).toMatchObject({ inboxEvents: 3 });
      expect(inboxKeys(storage)).toEqual(["cal-allday-future"]);
      expect(pruneHistory(sql, jst("2027-05-11T00:00:00") - 1)).toMatchObject({ inboxEvents: 0 });
      expect(pruneHistory(sql, jst("2027-05-11T00:00:00"))).toMatchObject({ inboxEvents: 1 });
    });
  });
});

describe("登録した準備タスクを 90 日で消す", () => {
  it("90 日を過ぎ、予定が始まっている行を消す。ちょうど 90 日・始まっていない予定の行は残す", async () => {
    await start("prune-prep");
    await inAgent("prune-prep", (storage) => {
      const sql = storage.sql;
      const edge = NOON - RETENTION;
      seedPrepTask(storage, "over", edge - 1, edge + HOUR);
      seedPrepTask(storage, "exact", edge, edge + HOUR);
      seedPrepTask(storage, "recent", NOON - DAY, NOON - HOUR);
      const future = seedPrepTask(storage, "future", edge - 1, NOON + HOUR);
      // 提案がもう無い準備タスク（提案は、始まった予定の分だけ消える）。
      const orphan = seedPrepTask(storage, "orphan", edge - 1, NOON + HOUR);
      sql.exec("DELETE FROM proposals WHERE id = ?", orphan);

      // 同じ回で、準備タスクと、そのもとの提案（over）がどちらも消える。
      expect(pruneHistory(sql, NOON)).toMatchObject({ prepTasks: 2, approvals: 1 });
      expect(prepEvents(storage)).toEqual(["exact", "recent", "future"]);
      // 始まっていない予定は、提案も準備タスクも残る。
      expect(getProposal(sql, future)?.status).toBe("approved");

      expect(pruneHistory(sql, NOON + HOUR + 1)).toMatchObject({ prepTasks: 2 });
      expect(prepEvents(storage)).toEqual(["recent"]);
    });
  });
});

describe("1 回に消す件数の上限", () => {
  it("受信箱も準備タスクも、表ごとに上限まで。古い順に消し、残りは次の回に消す", async () => {
    const log = await start("prune-limit");
    await inAgent("prune-limit", (storage) => {
      for (let index = 0; index < 7; index += 1) {
        seedInbox(storage, {
          type: CALENDAR_EVENT_CHANGED,
          // 入れた順（ID の順）と、時刻の順を逆にする。古い順は時刻で決まる。
          key: `i-${index}`,
          payload: calendarPayload(`evt-${index}`, OLD + HOUR),
          createdAt: OLD - index,
        });
        seedPrepTask(storage, `p-${index}`, OLD + index, OLD + 2 * HOUR);
      }
      expect(pruneHistory(storage.sql, NOON, { limit: 5 })).toMatchObject({
        inboxEvents: 5,
        prepTasks: 5,
      });
      expect(inboxKeys(storage)).toEqual(["i-0", "i-1"]);
      expect(prepEvents(storage)).toEqual(["p-5", "p-6"]);
      expect(pruneHistory(storage.sql, NOON, { limit: 5 })).toMatchObject({
        inboxEvents: 2,
        prepTasks: 2,
      });
      expect(pruneHistory(storage.sql, NOON, { limit: 5 })).toMatchObject({
        notifications: 0,
        approvals: 0,
        instructionChanges: 0,
        inboxEvents: 0,
        prepTasks: 0,
        judgments: 0,
      });
    });
    // 表ごとに 25 行、6 表の合計で 60 行まで（ISH-335）。60 行 × 多めに 6 行 = 360 行/回。
    // 96 回で 34,560 行/日。ほかの書き込みと合わせた計算は test/write-budget.test.ts。
    expect(memoryConfig.pruneLimit).toBe(25);
    expect(memoryConfig.pruneTotalPerRun).toBe(60);
    expect(memoryConfig.pruneTotalPerRun * 6).toBeLessThanOrEqual(360);
    expect(memoryConfig.pruneTotalPerRun * 6 * 96).toBeLessThanOrEqual(34_560);
    // 1 日に消せる行数は、受信箱に入る上限より多い（溜まり続けない）。
    expect(memoryConfig.pruneLimit * 96).toBeGreaterThan(inboxConfig.maxEventsPerRun * 96);
    const lines = logLines(log).filter((line) => line.includes('"event":"memory_prune"'));
    // ログは件数だけ（予定名・ID を出さない）。
    expect(lines.map((line) => JSON.parse(line))).toEqual([
      {
        event: "memory_prune",
        notifications: 0,
        approvals: 5,
        instructionChanges: 0,
        inboxEvents: 5,
        prepTasks: 5,
        judgments: 0,
      },
      {
        event: "memory_prune",
        notifications: 0,
        approvals: 2,
        instructionChanges: 0,
        inboxEvents: 2,
        prepTasks: 2,
        judgments: 0,
      },
    ]);
  });

  it("消す行が無ければ、何も書かない。読む行数は、新しい行が溜まっていても増えない", async () => {
    await start("prune-noop");
    await inAgent("prune-noop", (storage) => {
      for (let index = 0; index < 200; index += 1) {
        seedInbox(storage, {
          type: CALENDAR_EVENT_CHANGED,
          key: `n-${index}`,
          payload: calendarPayload(`evt-${index}`, NOON - DAY),
          createdAt: NOON - DAY - index,
          status: index % 2 === 0 ? "done" : "failed",
        });
      }
      for (let index = 0; index < 40; index += 1) {
        seedPrepTask(storage, `p-${index}`, NOON - 2 * DAY - index, NOON - DAY);
      }
      const rows = countRows(storage);
      expect(pruneHistory(storage.sql, NOON)).toMatchObject({
        notifications: 0,
        approvals: 0,
        instructionChanges: 0,
        inboxEvents: 0,
        prepTasks: 0,
        judgments: 0,
      });
      expect(rows().written).toBe(0);
      // 実測 17 行（表の大きさによらない）。
      expect(rows().read).toBeLessThanOrEqual(17);
    });
  });

  it("巡回の step（memory）が、実時刻で消す", async () => {
    await start("prune-step");
    await inAgent("prune-step", async (storage) => {
      seedInbox(storage, {
        type: REMINDER_DUE,
        key: "old",
        payload: reminderPayload("evt-a", OLD + HOUR),
        createdAt: NOON - RETENTION - 1,
      });
      seedInbox(storage, {
        type: REMINDER_DUE,
        key: "new",
        payload: reminderPayload("evt-b", OLD + HOUR),
        createdAt: NOON - RETENTION,
      });
      seedPrepTask(storage, "old", NOON - RETENTION - 1, NOON - DAY);
      seedPrepTask(storage, "new", NOON - RETENTION, NOON - DAY);
      await memoryStep.run(contextFor(storage));
      expect(inboxKeys(storage)).toEqual(["new"]);
      expect(prepEvents(storage)).toEqual(["new"]);
    });
  });
});

const TZ = "Asia/Tokyo";
/** 長く続く予定。90 日より前に始まり、まだ終わっていない（カレンダーの取得に出続ける）。 */
const longEvent = (startsAt: number): CalendarEvent => ({
  eventId: "evt-long",
  title: "架空の長期出張",
  start: offsetIso(startsAt),
  end: offsetIso(startsAt + 200 * DAY),
  allDay: false,
  updated: V1,
});
const syncInput = (events: CalendarEvent[], nowMs: number): SyncInput => ({
  calendarId: "primary",
  events: new Map(events.map((event) => [event.eventId, event])),
  unreadableIds: new Set(),
  complete: true,
  timeZone: TZ,
  timeMin: new Date(nowMs),
  timeMax: new Date(nowMs + 7 * DAY),
  startedAt: new Date(nowMs),
});
/** 判定の処理。LLM を呼んだら失敗させる。 */
const judgeStep = () => {
  const generate = vi.fn(async () => {
    throw new Error("LLM を呼んだ");
  });
  const step = createInboxStep({
    [CALENDAR_EVENT_CHANGED]: createCalendarJudgeHandler({
      generate: () => generate as never,
      createProposal,
      invalidateProposals: invalidateProposalsForEvent,
    }),
  });
  return { step, generate };
};

describe("消したあとも、同じ予定に通知を繰り返さない", () => {
  it("カレンダー: 控えがあれば、消した出来事は入り直さない。控えを失って入り直しても、始まった予定は判定も通知もしない", async () => {
    const T0 = NOON - RETENTION - 2 * DAY;
    await start("prune-repeat-calendar", T0);
    await inAgent("prune-repeat-calendar", async (storage) => {
      const sql = storage.sql;
      const fetchSpy = noFetch();
      const event = longEvent(T0 + DAY);

      // 90 日より前: 予定が見え、受信箱に入り、判定が済んだ（「知らせる」）。
      expect(applyCalendarSync(storage, syncInput([event], T0))).toMatchObject({ added: 1 });
      const first = sql.exec<{ id: number }>("SELECT id FROM inbox_events").one().id;
      sql.exec("UPDATE inbox_events SET status = 'done' WHERE id = ?", first);
      saveJudgment(
        sql,
        {
          eventId: event.eventId,
          eventVersion: V1,
          startsAt: T0 + DAY,
          endsAt: T0 + 201 * DAY,
          allDay: false,
          inboxEventId: first,
        },
        { decision: "notify", timing: "one_hour_before", proposalId: null },
        T0,
      );

      // 90 日後: 受信箱の行も、判定の行も消える。
      vi.setSystemTime(NOON);
      expect(pruneHistory(sql, NOON)).toMatchObject({ inboxEvents: 1, judgments: 1 });
      expect(count(storage, "inbox_events")).toBe(0);
      expect(count(storage, "judgments")).toBe(0);

      // 予定は続いているので、取得に出る。控えと同じなので、出来事は入らない。
      expect(applyCalendarSync(storage, syncInput([event], NOON))).toMatchObject({
        added: 0,
        updated: 0,
        duplicates: 0,
      });
      expect(count(storage, "inbox_events")).toBe(0);

      // 控えを失うと、同じ出来事が「追加」としてもう一度入る（受信箱の重複排除の鍵は、行ごと消えている）。
      sql.exec("DELETE FROM calendar_events");
      vi.setSystemTime(NOON + MINUTE);
      expect(applyCalendarSync(storage, syncInput([event], NOON + MINUTE))).toMatchObject({
        added: 1,
      });
      const second = sql.exec<{ id: number }>("SELECT id FROM inbox_events").one().id;
      // 受信箱の ID は、消したあとも使い回さない（判定の「新しい出来事が勝つ」が崩れない）。
      expect(second).toBeGreaterThan(first);

      // 入り直した出来事を処理しても、始まった予定なので LLM を呼ばず、判定も提案も作らない。
      const { step, generate } = judgeStep();
      await step.run(contextFor(storage));
      expect(generate).not.toHaveBeenCalled();
      expect(sql.exec("SELECT status FROM inbox_events").one()).toEqual({ status: "done" });
      expect(getActiveJudgment(sql, event.eventId)).toBeUndefined();
      expect(readJudgmentRow(sql, event.eventId)).toMatchObject({
        status: "cancelled",
        inboxEventId: second,
      });
      expect(count(storage, "proposals")).toBe(0);

      // 通知の突き合わせと送信箱を流しても、通知は貯まらず、送られない。
      await createReminderStep().run(contextFor(storage));
      await outboxStep.run(contextFor(storage));
      expect(count(storage, "outbox")).toBe(0);
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });

  it("通知: 受信箱と送信箱の行が消えたあと、同じ予約が遅れて動いても、通知を貯めない", async () => {
    const startsAt = NOON - RETENTION - DAY;
    const T0 = startsAt - 30 * MINUTE;
    await start("prune-repeat-reminder", T0);
    await inAgent("prune-repeat-reminder", async (storage) => {
      const sql = storage.sql;
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        if (new Request(input).url !== "https://ntfy.invalid/") {
          throw new Error("想定していない宛先");
        }
        return new Response('{"id":"x"}', { status: 200 });
      });
      saveJudgment(
        sql,
        {
          eventId: "evt-a",
          eventVersion: V1,
          startsAt,
          endsAt: startsAt + HOUR,
          allDay: false,
          inboxEventId: 1,
        },
        { decision: "notify", timing: "one_hour_before", proposalId: null },
        T0,
      );
      const payload: ReminderPayload = {
        eventId: "evt-a",
        eventVersion: V1,
        timing: "one_hour_before",
        at: reminderTime({ timing: "one_hour_before", startsAt, allDay: false }, 18),
        startsAt,
      };

      // 予定の前: 予約が動き、通知が 1 件送られる。
      await onReminderDue(contextFor(storage), payload);
      expect(sql.exec("SELECT status FROM outbox").toArray()).toEqual([{ status: "sent" }]);
      expect(sql.exec("SELECT type, dedupe_key, status FROM inbox_events").toArray()).toEqual([
        { type: REMINDER_DUE, dedupe_key: reminderKey(payload), status: "done" },
      ]);
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      // 90 日後: 受信箱の行も、送信箱の行も消える（重複排除の鍵が、どちらも無くなる）。
      vi.setSystemTime(NOON);
      expect(pruneHistory(sql, NOON)).toMatchObject({
        inboxEvents: 1,
        notifications: 1,
        judgments: 1,
      });
      expect(count(storage, "inbox_events") + count(storage, "outbox")).toBe(0);
      expect(count(storage, "judgments")).toBe(0);

      // 同じ予約がもう一度動く。出来事は入り直すが、始まった予定なので何も貯めない。
      await onReminderDue(contextFor(storage), payload);
      expect(sql.exec("SELECT status FROM inbox_events").toArray()).toEqual([{ status: "done" }]);
      // 巡回の突き合わせも、始まった予定は読まない。
      await createReminderStep().run(contextFor(storage));
      await outboxStep.run(contextFor(storage));
      expect(count(storage, "outbox")).toBe(0);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });
  });

  it("承認: 受信箱の行と準備タスクが消えたあと、同じ返答が来ても、準備タスクを登録し直さない", async () => {
    const startsAt = NOON - RETENTION + DAY;
    const T0 = NOON - RETENTION - DAY;
    await start("prune-repeat-approval", T0);
    await inAgent("prune-repeat-approval", async (storage) => {
      const sql = storage.sql;
      const proposalId = seedProposal(storage, "evt-a", T0, startsAt);
      const respond = () =>
        acceptResponse(storage, { proposalId, action: "approve", expiresAt: startsAt });
      const inbox = createInboxStep({
        [APPROVAL_RESPONDED]: (event, context) => {
          applyResponse(
            context.storage,
            event.payload as { proposalId: string; action: "approve" },
            new Date(),
          );
        },
      });
      expect(respond()).toBe("accepted");
      await inbox.run(contextFor(storage));
      expect(count(storage, "prep_tasks")).toBe(1);

      // 受信箱の行だけが先に無くなっても、提案の状態（承認済み）で 2 回目を拒む。
      sql.exec("DELETE FROM inbox_events");
      expect(respond()).toBe("duplicate");
      expect(count(storage, "inbox_events")).toBe(0);

      // 90 日後: 準備タスクと提案が消える。
      vi.setSystemTime(NOON);
      expect(pruneHistory(sql, NOON)).toMatchObject({ prepTasks: 1, approvals: 1 });
      // 同じ返答は、提案が無いので受け付けない。
      expect(respond()).toBe("invalid");
      await inbox.run(contextFor(storage));
      expect(count(storage, "inbox_events")).toBe(0);
      expect(count(storage, "prep_tasks")).toBe(0);
    });
  });
});

describe("マイグレーション 0010", () => {
  it("一覧の 10 番目に入っている。索引だけを足し、いままでの行はそのまま", async () => {
    expect(migrations[9]).toBe(m0010);
    await start("prune-migrate");
    await inAgent("prune-migrate", (storage) => {
      const sql = storage.sql;
      // 0009 までの形に戻し、行がある状態で流す。
      sql.exec("DROP INDEX inbox_events_closed");
      sql.exec("DROP INDEX prep_tasks_registered");
      seedInbox(storage, {
        type: REMINDER_DUE,
        key: "old",
        payload: reminderPayload("evt-a", OLD + HOUR),
        createdAt: OLD,
      });
      seedInbox(storage, {
        type: REMINDER_DUE,
        key: "open",
        payload: reminderPayload("evt-b", OLD + HOUR),
        createdAt: OLD,
        status: "pending",
      });
      seedPrepTask(storage, "old", OLD, OLD + HOUR);
      m0010.up(sql);
      expect(count(storage, "inbox_events")).toBe(2);
      expect(pruneHistory(sql, NOON)).toMatchObject({ inboxEvents: 1, prepTasks: 1 });
      expect(inboxKeys(storage)).toEqual(["open"]);
    });
  });
});

describe("準備タスクの削除の境目（prunePrepTasks）", () => {
  it("開始時刻ちょうどの行は消える。1 ms 後に始まる行は残る", async () => {
    await start("prune-prep-boundary");
    await inAgent("prune-prep-boundary", (storage) => {
      const sql = storage.sql;
      // どちらも、登録してから 90 日を過ぎている。違うのは予定の開始時刻だけ。
      seedPrepTask(storage, "evt-now", OLD, NOON);
      seedPrepTask(storage, "evt-next-ms", OLD, NOON + 1);

      expect(prunePrepTasks(sql, NOON, NOON - RETENTION, 10)).toBe(1);
      expect(prepEvents(storage)).toEqual(["evt-next-ms"]);

      // 1 ms 進めば、残した行も消える。
      expect(prunePrepTasks(sql, NOON + 1, NOON + 1 - RETENTION, 10)).toBe(1);
      expect(prepEvents(storage)).toEqual([]);
    });
  });
});

type SeedJudgment = {
  eventId: string;
  startsAt: number;
  /** 最後に書いた時刻。 */
  updatedAt: number;
  kind?: "notify" | "silent" | "cancelled";
  inboxEventId?: number;
  version?: string;
  proposalId?: string | null;
};

/** 判定を 1 行入れる（有効な「知らせる」・「黙る」、または取り消し）。 */
function seedJudgment(storage: DurableObjectStorage, input: SeedJudgment): void {
  const target = {
    eventId: input.eventId,
    eventVersion: input.version ?? V1,
    startsAt: input.startsAt,
    endsAt: input.startsAt + HOUR,
    allDay: false,
    inboxEventId: input.inboxEventId ?? 1,
  };
  const kind = input.kind ?? "notify";
  const written =
    kind === "cancelled"
      ? cancelJudgment(storage.sql, target, input.updatedAt)
      : saveJudgment(
          storage.sql,
          target,
          {
            decision: kind,
            timing: kind === "notify" ? "one_hour_before" : null,
            proposalId: input.proposalId ?? null,
          },
          input.updatedAt,
        );
  expect(written).toBe(true);
}

const judgmentIds = (storage: DurableObjectStorage): string[] =>
  storage.sql
    .exec<{ k: string }>("SELECT event_id AS k FROM judgments ORDER BY event_id")
    .toArray()
    .map((row) => row.k);

/** 判定の処理。LLM は、いつも「1 時間前に知らせる」と答える。 */
const notifyJudgeStep = () => {
  const attempt = { provider: "workers-ai", model: "@cf/fake/model", durationMs: 5 } as const;
  const generate = vi.fn(
    async (request: { validate: (raw: unknown) => { ok: boolean; value?: unknown } }) => ({
      ok: true,
      value: request.validate({
        decision: "notify",
        timing: "one_hour_before",
        tasks: ["保険証を用意する"],
      }).value,
      provider: attempt.provider,
      model: attempt.model,
      attempts: [{ ...attempt, failure: null }],
    }),
  );
  const step = createInboxStep({
    [CALENDAR_EVENT_CHANGED]: createCalendarJudgeHandler({
      generate: () => generate as never,
      createProposal,
      invalidateProposals: invalidateProposalsForEvent,
    }),
  });
  return { step, generate };
};

/** ntfy への送信だけを通す。 */
const ntfyOnly = () =>
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    if (new Request(input).url !== "https://ntfy.invalid/") throw new Error("想定していない宛先");
    return new Response('{"id":"x"}', { status: 200 });
  });

describe("判定（judgments）を 90 日で消す", () => {
  it("90 日を過ぎ、予定が始まっている行を消す。有効な行も、取り消しの行も。ちょうど 90 日の行は残す", async () => {
    await start("prune-judgments-boundary");
    await inAgent("prune-judgments-boundary", (storage) => {
      const sql = storage.sql;
      const edge = NOON - RETENTION;
      seedJudgment(storage, { eventId: "over-notify", startsAt: edge, updatedAt: edge - 1 });
      seedJudgment(storage, {
        eventId: "over-silent",
        startsAt: edge,
        updatedAt: edge - 1,
        kind: "silent",
      });
      seedJudgment(storage, {
        eventId: "over-cancelled",
        startsAt: edge,
        updatedAt: edge - 1,
        kind: "cancelled",
      });
      // ちょうど開始時刻の予定は、始まっている。
      seedJudgment(storage, { eventId: "over-now", startsAt: NOON, updatedAt: edge - 1 });
      seedJudgment(storage, { eventId: "exact", startsAt: edge, updatedAt: edge });
      seedJudgment(storage, { eventId: "recent", startsAt: NOON - DAY, updatedAt: NOON - 2 * DAY });

      expect(pruneHistory(sql, NOON)).toEqual({
        notifications: 0,
        approvals: 0,
        instructionChanges: 0,
        inboxEvents: 0,
        prepTasks: 0,
        judgments: 4,
      });
      expect(judgmentIds(storage)).toEqual(["exact", "recent"]);

      // 1 ミリ秒たつと、ちょうど 90 日だった行が消える。
      expect(pruneHistory(sql, NOON + 1)).toMatchObject({ judgments: 1 });
      expect(judgmentIds(storage)).toEqual(["recent"]);
    });
  });

  it("まだ始まっていない予定の行は、古くても消さない（有効な行も、取り消しの行も）。始まれば消える", async () => {
    await start("prune-judgments-future");
    await inAgent("prune-judgments-future", (storage) => {
      const sql = storage.sql;
      seedJudgment(storage, { eventId: "notify", startsAt: NOON + 1, updatedAt: OLD });
      seedJudgment(storage, {
        eventId: "silent",
        startsAt: NOON + HOUR,
        updatedAt: OLD,
        kind: "silent",
      });
      seedJudgment(storage, {
        eventId: "cancelled",
        startsAt: NOON + HOUR,
        updatedAt: OLD,
        kind: "cancelled",
      });

      expect(pruneJudgments(sql, NOON, NOON - RETENTION, 10)).toBe(0);
      expect(judgmentIds(storage)).toEqual(["cancelled", "notify", "silent"]);
      // 通知の突き合わせが読む行（まだ始まっていない「知らせる」）は、そのまま読める。
      expect(
        listActiveNotifyJudgments(sql, { startsAfterMs: NOON }).map((row) => row.eventId),
      ).toEqual(["notify"]);

      // 1 ms 後に始まる予定は、1 ms 進めば消える。
      expect(pruneJudgments(sql, NOON + 1, NOON + 1 - RETENTION, 10)).toBe(1);
      expect(judgmentIds(storage)).toEqual(["cancelled", "silent"]);
      expect(pruneHistory(sql, NOON + HOUR)).toMatchObject({ judgments: 2 });
      expect(count(storage, "judgments")).toBe(0);
    });
  });

  it("書き直した行は、書き直した時刻から 90 日残る", async () => {
    await start("prune-judgments-rewrite");
    await inAgent("prune-judgments-rewrite", (storage) => {
      const sql = storage.sql;
      seedJudgment(storage, { eventId: "evt-a", startsAt: OLD + HOUR, updatedAt: OLD });
      // 始まった予定（長く続く予定）が変わり、取り消しの行に書き直した。
      seedJudgment(storage, {
        eventId: "evt-a",
        startsAt: OLD + HOUR,
        updatedAt: NOON - DAY,
        kind: "cancelled",
        inboxEventId: 2,
      });
      expect(pruneHistory(sql, NOON)).toMatchObject({ judgments: 0 });
      expect(pruneHistory(sql, NOON - DAY + RETENTION)).toMatchObject({ judgments: 0 });
      expect(pruneHistory(sql, NOON - DAY + RETENTION + 1)).toMatchObject({ judgments: 1 });
    });
  });

  it("1 回に消すのは上限まで。古い順に消し、残りは次の回に消す。ログは件数だけ", async () => {
    const log = await start("prune-judgments-limit");
    await inAgent("prune-judgments-limit", (storage) => {
      for (let index = 0; index < 7; index += 1) {
        // 予定の ID の順（主キーの順）と、時刻の順を逆にする。古い順は、書いた時刻で決まる。
        seedJudgment(storage, {
          eventId: `j-${index}`,
          startsAt: OLD + HOUR,
          updatedAt: OLD - index,
        });
      }
      expect(pruneHistory(storage.sql, NOON, { limit: 5 })).toMatchObject({ judgments: 5 });
      expect(judgmentIds(storage)).toEqual(["j-0", "j-1"]);
      expect(pruneHistory(storage.sql, NOON, { limit: 5 })).toMatchObject({ judgments: 2 });
      expect(pruneHistory(storage.sql, NOON, { limit: 5 })).toMatchObject({ judgments: 0 });
    });
    const lines = logLines(log).filter((line) => line.includes('"event":"memory_prune"'));
    expect(lines.map((line) => JSON.parse(line))).toEqual([
      {
        event: "memory_prune",
        notifications: 0,
        approvals: 0,
        instructionChanges: 0,
        inboxEvents: 0,
        prepTasks: 0,
        judgments: 5,
      },
      {
        event: "memory_prune",
        notifications: 0,
        approvals: 0,
        instructionChanges: 0,
        inboxEvents: 0,
        prepTasks: 0,
        judgments: 2,
      },
    ]);
  });

  it("6 表の合計は 60 行まで。受信箱 → 準備タスク → 提案 → 送信箱 → 判定の順に使い、後ろの表は残りで消す", async () => {
    await start("prune-total-order");
    await inAgent("prune-total-order", (storage) => {
      // どの表も、表ごとの上限（25 行）より多い 30 行。準備タスク 30 件は、提案 30 件を伴う。
      for (let index = 0; index < 30; index += 1) {
        seedInbox(storage, {
          type: CALENDAR_EVENT_CHANGED,
          key: `t-${index}`,
          payload: calendarPayload(`evt-${index}`, OLD + HOUR),
          createdAt: OLD + index,
        });
        seedPrepTask(storage, `t-${index}`, OLD + index, OLD + 2 * HOUR);
        seedJudgment(storage, {
          eventId: `t-${index}`,
          startsAt: OLD + HOUR,
          updatedAt: OLD + index,
        });
      }
      const none = { notifications: 0, instructionChanges: 0 };
      // 1 回目: 受信箱 25 + 準備タスク 25 で 50 行。提案は残りの 10 行。判定には回らない。
      expect(pruneHistory(storage.sql, NOON)).toEqual({
        ...none,
        inboxEvents: 25,
        prepTasks: 25,
        approvals: 10,
        judgments: 0,
      });
      // 2 回目: 前の表が減ったので、判定に 25 行（表ごとの上限）が回る。
      expect(pruneHistory(storage.sql, NOON)).toEqual({
        ...none,
        inboxEvents: 5,
        prepTasks: 5,
        approvals: 20,
        judgments: 25,
      });
      expect(pruneHistory(storage.sql, NOON)).toEqual({
        ...none,
        inboxEvents: 0,
        prepTasks: 0,
        approvals: 0,
        judgments: 5,
      });
      // 合計の上限を渡すと、その行数まで。
      seedJudgment(storage, { eventId: "t-x", startsAt: OLD + HOUR, updatedAt: OLD });
      expect(pruneHistory(storage.sql, NOON, { total: 0 })).toMatchObject({ judgments: 0 });
      expect(pruneHistory(storage.sql, NOON, { total: 1 })).toMatchObject({ judgments: 1 });
    });
  });

  it("削除は流入に追いつく。1 回の書き込みは 360 行を超えない", () => {
    // 6 表（送信箱・提案・指示の書き換えの記録・受信箱・準備タスク・判定）の合計の上限 × 多めに 6 行（ISH-335）。
    expect(memoryConfig.pruneTotalPerRun * 6).toBeLessThanOrEqual(360);
    // 判定の行が増えるのは、受信箱の出来事 1 件につき多くて 1 行。受信箱に入る上限より多く消せる。
    expect(memoryConfig.pruneLimit * 96).toBeGreaterThan(inboxConfig.maxEventsPerRun * 96);
  });

  it("消す行が無ければ、何も書かない。読む行数は、判定が溜まっていても増えない", async () => {
    await start("prune-judgments-noop");
    await inAgent("prune-judgments-noop", (storage) => {
      const measure = () => {
        const rows = countRows(storage);
        expect(pruneJudgments(storage.sql, NOON, NOON - RETENTION, 25)).toBe(0);
        const result = rows();
        vi.mocked(storage.sql.exec).mockRestore();
        return result;
      };
      const empty = measure();
      for (let index = 0; index < 200; index += 1) {
        seedJudgment(storage, {
          eventId: `n-${index}`,
          startsAt: NOON - DAY,
          updatedAt: NOON - 2 * DAY - index,
          kind: index % 2 === 0 ? "notify" : "cancelled",
        });
      }
      const filled = measure();
      expect(empty.written).toBe(0);
      expect(filled).toEqual(empty);
    });
  });

  it("書き込みの行数（実測）: 索引 judgments_updated の分は、判定の書き込み 1 回につき +1 行", async () => {
    await start("prune-judgments-rows");
    await inAgent("prune-judgments-rows", (storage) => {
      const sql = storage.sql;
      const measure = (run: () => void) => {
        const rows = countRows(storage);
        run();
        const result = rows();
        vi.mocked(sql.exec).mockRestore();
        return result.written;
      };
      const write = (eventId: string, seq: number) => {
        const startsAt = OLD + HOUR;
        const cancel = measure(() =>
          seedJudgment(storage, {
            eventId,
            startsAt,
            updatedAt: OLD + seq,
            kind: "cancelled",
            inboxEventId: seq,
          }),
        );
        const save = measure(() =>
          seedJudgment(storage, { eventId, startsAt, updatedAt: OLD + seq + 1, inboxEventId: seq }),
        );
        return { cancel, save };
      };
      const withIndex = write("evt-a", 1);
      const removeWithIndex = measure(() => pruneJudgments(sql, NOON, NOON - RETENTION, 25));
      sql.exec("DROP INDEX judgments_updated");
      const without = write("evt-b", 3);
      m0011.up(sql);

      // 判定の処理は、LLM の前に取り消しの行を書き、LLM のあとに有効な行へ書き直す。
      expect(without).toEqual({ cancel: 1, save: 2 });
      expect(withIndex).toEqual({ cancel: 2, save: 3 });
      // 削除: SQLite が数えるのは 1 件 1 行（README では索引の分を多めに 6 行と見る）。
      expect(removeWithIndex).toBe(1);
    });
  });

  it("巡回の step（memory）が、実時刻で消す", async () => {
    await start("prune-judgments-step");
    await inAgent("prune-judgments-step", async (storage) => {
      seedJudgment(storage, {
        eventId: "old",
        startsAt: OLD + HOUR,
        updatedAt: NOON - RETENTION - 1,
      });
      seedJudgment(storage, { eventId: "new", startsAt: OLD + HOUR, updatedAt: NOON - RETENTION });
      await memoryStep.run(contextFor(storage));
      expect(judgmentIds(storage)).toEqual(["new"]);
    });
  });
});

describe("判定を消したあとも、ほかの処理が壊れない", () => {
  it("古い出来事の見分け: 消した予定の古い出来事が残っていても、判定も提案も作らない。新しい出来事は、初めての予定と同じに判定する", async () => {
    const T0 = NOON - RETENTION - 2 * DAY;
    await start("prune-judgments-stale", T0);
    await inAgent("prune-judgments-stale", async (storage) => {
      const sql = storage.sql;
      const startsAt = T0 + DAY;
      const enqueue = (key: string, payload: unknown) =>
        enqueueEvent(storage, { type: CALENDAR_EVENT_CHANGED, dedupeKey: key, payload }).id;

      // 90 日より前: 古い版の出来事（未処理のまま残った、とする）と、新しい版の出来事。
      const stale = enqueue("v0", { ...calendarPayload("evt-a", startsAt), updated: "v0" });
      const newer = enqueue("v1", calendarPayload("evt-a", startsAt));
      sql.exec("UPDATE inbox_events SET status = 'done' WHERE id = ?", newer);
      seedJudgment(storage, { eventId: "evt-a", startsAt, updatedAt: T0, inboxEventId: newer });

      // 消す前: 古い出来事は、ID の大小で見分けて、何も変えない。
      expect(readJudgmentRow(sql, "evt-a")).toMatchObject({ inboxEventId: newer });
      expect(stale).toBeLessThan(newer);

      // 90 日後: 判定の行が消える。
      vi.setSystemTime(NOON);
      expect(pruneHistory(sql, NOON)).toMatchObject({ judgments: 1 });
      expect(readJudgmentRow(sql, "evt-a")).toBeUndefined();

      // 残っていた古い出来事を処理する。比べる行は無いが、始まった予定なので LLM を呼ばない。
      const first = notifyJudgeStep();
      await first.step.run(contextFor(storage));
      expect(first.generate).not.toHaveBeenCalled();
      expect(getActiveJudgment(sql, "evt-a")).toBeUndefined();
      expect(count(storage, "proposals")).toBe(0);
      expect(listActiveNotifyJudgments(sql, { startsAfterMs: NOON })).toEqual([]);

      // 同じ予定が先の日時へ動いた（新しい出来事。受信箱の ID は、消したあとも使い回さない）。
      const moved = enqueue("v2", {
        ...calendarPayload("evt-a", NOON + 2 * HOUR),
        change: "updated",
        updated: "v2",
      });
      expect(moved).toBeGreaterThan(newer);
      const second = notifyJudgeStep();
      await second.step.run(contextFor(storage));
      expect(second.generate).toHaveBeenCalledTimes(1);
      expect(getActiveJudgment(sql, "evt-a")).toMatchObject({
        eventVersion: "v2",
        decision: "notify",
        startsAt: NOON + 2 * HOUR,
      });
      expect(readJudgmentRow(sql, "evt-a")).toMatchObject({ inboxEventId: moved });
      expect(count(storage, "proposals")).toBe(1);
    });
  });

  it("古い出来事の見分け: 残した行（まだ始まっていない予定）は、ID の大小・一致の比較がそのまま効く", async () => {
    await start("prune-judgments-compare", OLD);
    await inAgent("prune-judgments-compare", async (storage) => {
      const sql = storage.sql;
      const startsAt = NOON + 2 * HOUR;
      const enqueue = (key: string, updated: string) =>
        enqueueEvent(storage, {
          type: CALENDAR_EVENT_CHANGED,
          dedupeKey: key,
          payload: { ...calendarPayload("evt-a", startsAt), updated },
        }).id;
      const stale = enqueue("v0", "v0");
      const current = enqueue("v1", V1);
      seedJudgment(storage, { eventId: "evt-a", startsAt, updatedAt: OLD, inboxEventId: current });

      vi.setSystemTime(NOON);
      expect(pruneHistory(sql, NOON)).toMatchObject({ judgments: 0 });

      // 古い出来事（ID が小さい）も、同じ出来事のやり直し（ID が同じ）も、LLM を呼ばず、何も変えない。
      const { step, generate } = notifyJudgeStep();
      await step.run(contextFor(storage));
      expect(generate).not.toHaveBeenCalled();
      expect(sql.exec("SELECT id, status FROM inbox_events ORDER BY id").toArray()).toEqual([
        { id: stale, status: "done" },
        { id: current, status: "done" },
      ]);
      expect(getActiveJudgment(sql, "evt-a")).toMatchObject({
        eventVersion: V1,
        judgedAt: OLD,
        startsAt,
      });
      expect(readJudgmentRow(sql, "evt-a")).toMatchObject({ inboxEventId: current });
    });
  });

  it("通知の突き合わせと重複の抑止: 残した判定は通知され、版が変わっても同じ通知を繰り返さない。消した判定は通知されない", async () => {
    await start("prune-judgments-reminder", OLD);
    await inAgent("prune-judgments-reminder", async (storage) => {
      const sql = storage.sql;
      const fetchSpy = ntfyOnly();
      const startsAt = NOON + 30 * MINUTE;
      // 90 日より前に判定した、まだ始まっていない予定と、始まった予定。
      seedJudgment(storage, { eventId: "future", startsAt, updatedAt: OLD });
      seedJudgment(storage, { eventId: "started", startsAt: OLD + HOUR, updatedAt: OLD });

      vi.setSystemTime(NOON);
      expect(pruneHistory(sql, NOON)).toMatchObject({ judgments: 1 });
      expect(judgmentIds(storage)).toEqual(["future"]);

      // 通知の時刻（1 時間前）を過ぎているので、残した判定の通知が 1 件だけ送られる。
      const cycle = async () => {
        await createReminderStep().run(contextFor(storage));
        await outboxStep.run(contextFor(storage));
      };
      await cycle();
      expect(sql.exec("SELECT event_id, event_starts_at, status FROM outbox").toArray()).toEqual([
        { event_id: "future", event_starts_at: startsAt, status: "sent" },
      ]);
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      // 版だけが変わった（開始時刻と timing は同じ）。同じ内容の通知は繰り返さない。
      vi.setSystemTime(NOON + 5 * MINUTE);
      seedJudgment(storage, {
        eventId: "future",
        startsAt,
        updatedAt: NOON + 5 * MINUTE,
        version: "v2",
        inboxEventId: 2,
      });
      await cycle();
      await cycle();
      expect(sql.exec("SELECT status FROM outbox WHERE status = 'sent'").toArray()).toHaveLength(1);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      // 消した判定の予定には、何も貯まっていない。
      expect(sql.exec("SELECT count(*) AS n FROM outbox WHERE event_id = 'started'").one()).toEqual(
        { n: 0 },
      );
    });
  });

  it("承認: 残した判定の提案は承認できる。判定を消した予定の提案は、もとから承認できない（始まっている）", async () => {
    await start("prune-judgments-approval", OLD);
    await inAgent("prune-judgments-approval", async (storage) => {
      const sql = storage.sql;
      const future = seedProposal(storage, "future", OLD, NOON + HOUR);
      const started = seedProposal(storage, "started", NOON - DAY, NOON - HOUR);
      seedJudgment(storage, {
        eventId: "future",
        startsAt: NOON + HOUR,
        updatedAt: OLD,
        proposalId: future,
      });
      seedJudgment(storage, {
        eventId: "started",
        startsAt: NOON - HOUR,
        updatedAt: OLD,
        proposalId: started,
      });

      vi.setSystemTime(NOON);
      // 判定だけが消える（提案は、作ってから 90 日たっていない）。
      expect(pruneHistory(sql, NOON)).toMatchObject({ judgments: 1, approvals: 0 });
      expect(judgmentIds(storage)).toEqual(["future"]);
      expect(getActiveJudgment(sql, "future")).toMatchObject({ proposalId: future });

      const inbox = createInboxStep({
        [APPROVAL_RESPONDED]: (event, context) => {
          applyResponse(
            context.storage,
            event.payload as { proposalId: string; action: "approve" },
            new Date(),
          );
        },
      });
      expect(
        acceptResponse(storage, { proposalId: future, action: "approve", expiresAt: NOON + HOUR }),
      ).toBe("accepted");
      await inbox.run(contextFor(storage));
      expect(getProposal(sql, future)?.status).toBe("approved");
      expect(prepEvents(storage)).toEqual(["future"]);

      // 判定の行が無くても、承認は提案の行だけで決まる（始まった予定は、期限切れで拒む）。
      expect(applyResponse(storage, { proposalId: started, action: "approve" }, new Date())).toBe(
        "expired",
      );
      expect(prepEvents(storage)).toEqual(["future"]);
    });
  });
});

describe("マイグレーション 0011", () => {
  it("一覧の 11 番目に入っている。索引だけを足し、いままでの行はそのまま", async () => {
    expect(migrations[10]).toBe(m0011);
    await start("prune-judgments-migrate");
    await inAgent("prune-judgments-migrate", (storage) => {
      const sql = storage.sql;
      // 0010 までの形に戻し、行がある状態で流す。
      sql.exec("DROP INDEX judgments_updated");
      seedJudgment(storage, { eventId: "old", startsAt: OLD + HOUR, updatedAt: OLD });
      seedJudgment(storage, { eventId: "future", startsAt: NOON + HOUR, updatedAt: OLD });
      seedJudgment(storage, {
        eventId: "cancelled",
        startsAt: OLD + HOUR,
        updatedAt: NOON - DAY,
        kind: "cancelled",
      });
      m0011.up(sql);
      expect(count(storage, "judgments")).toBe(3);
      expect(pruneHistory(sql, NOON)).toMatchObject({ judgments: 1 });
      expect(judgmentIds(storage)).toEqual(["cancelled", "future"]);
    });
  });
});
