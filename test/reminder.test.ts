import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createProposal, invalidateProposalsForEvent } from "../src/approval/proposals";
import { inboxHandlers } from "../src/inbox/handlers";
import { cancelJudgment, saveJudgment } from "../src/judge/store";
import type { Timing } from "../src/judge/types";
import { enqueueEvent } from "../src/inbox/store";
import {
  enqueueNotification,
  listPendingNotifications,
  withdrawNotification,
} from "../src/outbox/outbox";
import { outboxStep } from "../src/outbox/step";
import { isQuietHours } from "../src/outbox/time";
import type { PatrolContext } from "../src/patrol/run";
import { patrolSteps } from "../src/patrol/steps";
import {
  createReminderStep,
  handleReminderDue,
  onReminderDue,
  planReminder,
  REMINDER_DUE,
  ReminderConfigError,
  type ReminderPayload,
  ReminderPayloadError,
  type ReminderScheduler,
  readReminderConfig,
  reminderKey,
  reminderOutboxKey,
  reminderStep,
  reminderTime,
} from "../src/reminder";
import { setPaused } from "../src/runlog/control";
import { inAgent, logLines } from "./runlog-helpers";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const jst = (text: string): number => Date.parse(`${text}+09:00`);

/** 通知を送る時間帯（日本時間の昼）。すべて架空の日時。 */
const NOON = jst("2027-03-10T12:00:00");

const timedAt = (startText: string, timing: Timing) => ({
  timing,
  startsAt: jst(startText),
  allDay: false,
});

/** 「1 時間前」の予定の、通知の時刻。 */
const hourBeforeAt = (startText: string, hour = 18) =>
  reminderTime(timedAt(startText, "one_hour_before"), hour);

/** 予約の書き換えの失敗。 */
const boom = async () => {
  throw new TypeError("架空の失敗");
};

describe("通知の時刻（reminderTime）", () => {
  it("1 時間前: 予定の開始の 1 時間前", () => {
    expect(reminderTime(timedAt("2027-03-12T15:00:00", "one_hour_before"), 18)).toBe(
      jst("2027-03-12T14:00:00"),
    );
  });

  it("前日の夕方: 開始日（日本時間）の前日の、設定した時", () => {
    expect(reminderTime(timedAt("2027-03-12T15:00:00", "evening_before"), 18)).toBe(
      jst("2027-03-11T18:00:00"),
    );
    expect(reminderTime(timedAt("2027-03-12T15:00:00", "evening_before"), 20)).toBe(
      jst("2027-03-11T20:00:00"),
    );
  });

  it("前日の夕方: 日付は UTC でなく日本時間で数える（0:30 と 23:30 の予定）", () => {
    // 日本時間 12 日 0:30 は、UTC では 11 日。前日は 11 日。
    expect(reminderTime(timedAt("2027-03-12T00:30:00", "evening_before"), 18)).toBe(
      jst("2027-03-11T18:00:00"),
    );
    expect(reminderTime(timedAt("2027-03-12T23:30:00", "evening_before"), 18)).toBe(
      jst("2027-03-11T18:00:00"),
    );
    // 月をまたぐ。
    expect(reminderTime(timedAt("2027-04-01T09:00:00", "evening_before"), 18)).toBe(
      jst("2027-03-31T18:00:00"),
    );
  });

  it("1 時間前が夜間（22:00〜7:00）に当たるときは、その夜間の直前の夕方に繰り上げる", () => {
    // 境界: 通知の時刻が 21:59 / 22:00 / 6:59 / 7:00。
    expect(hourBeforeAt("2027-03-12T22:59:00")).toBe(jst("2027-03-12T21:59:00"));
    expect(hourBeforeAt("2027-03-12T23:00:00")).toBe(jst("2027-03-12T18:00:00"));
    expect(hourBeforeAt("2027-03-12T07:59:00")).toBe(jst("2027-03-11T18:00:00"));
    expect(hourBeforeAt("2027-03-12T08:00:00")).toBe(jst("2027-03-12T07:00:00"));
    // 夜間の中。
    expect(hourBeforeAt("2027-03-12T23:30:00")).toBe(jst("2027-03-12T18:00:00"));
    expect(hourBeforeAt("2027-03-12T00:30:00")).toBe(jst("2027-03-11T18:00:00"));
    expect(hourBeforeAt("2027-03-12T01:00:00")).toBe(jst("2027-03-11T18:00:00"));
    expect(hourBeforeAt("2027-03-12T06:00:00")).toBe(jst("2027-03-11T18:00:00"));
    expect(hourBeforeAt("2027-03-12T07:30:00", 20)).toBe(jst("2027-03-11T20:00:00"));
    // 境界は送信箱と同じ。繰り上げない時刻は、送信箱が送る時間帯にある。
    for (const startText of ["2027-03-12T22:59:00", "2027-03-12T08:00:00"]) {
      expect(isQuietHours(new Date(hourBeforeAt(startText)))).toBe(false);
    }
  });

  it("終日の予定は、どちらの timing でも前日の夕方", () => {
    const allDay = (timing: Timing) => ({
      timing,
      startsAt: jst("2027-03-12T00:00:00"),
      allDay: true,
    });
    expect(reminderTime(allDay("evening_before"), 18)).toBe(jst("2027-03-11T18:00:00"));
    expect(reminderTime(allDay("one_hour_before"), 18)).toBe(jst("2027-03-11T18:00:00"));
  });
});

describe("判定の扱い（planReminder）", () => {
  const evening = {
    timing: "evening_before" as const,
    startsAt: jst("2027-03-12T15:00:00"),
    allDay: false,
  };
  const hourBefore = { ...evening, timing: "one_hour_before" as const };

  it("まだ先なら予約する", () => {
    expect(planReminder(evening, jst("2027-03-11T17:59:59"), 18)).toEqual({
      kind: "schedule",
      at: jst("2027-03-11T18:00:00"),
    });
  });

  it("通知の時刻を過ぎていて、予定が始まっていなければ、すぐ通知する", () => {
    expect(planReminder(evening, jst("2027-03-11T18:00:00"), 18).kind).toBe("due");
    // 「前日の夕方」を逃した予定は、当日でも 1 時間前まで待たない。
    expect(planReminder(evening, jst("2027-03-12T09:00:00"), 18).kind).toBe("due");
    expect(planReminder(hourBefore, jst("2027-03-12T14:30:00"), 18).kind).toBe("due");
  });

  it("予定が始まっていたら通知しない", () => {
    expect(planReminder(evening, jst("2027-03-12T15:00:00"), 18)).toEqual({
      kind: "none",
      reason: "started",
    });
  });

  it("夕方の設定が読めないとき、前日の夕方は予約せず、1 時間前は進める", () => {
    const now = jst("2027-03-10T12:00:00");
    expect(planReminder(evening, now, null)).toEqual({ kind: "none", reason: "no_evening_hour" });
    expect(planReminder({ ...hourBefore, allDay: true }, now, null).kind).toBe("none");
    // 1 時間前が夜間に当たる予定も、夕方の時刻が要る。
    expect(
      planReminder({ ...hourBefore, startsAt: jst("2027-03-12T07:30:00") }, now, null),
    ).toEqual({ kind: "none", reason: "no_evening_hour" });
    expect(planReminder(hourBefore, now, null)).toEqual({
      kind: "schedule",
      at: jst("2027-03-12T14:00:00"),
    });
  });
});

describe("設定（REMINDER_EVENING_HOUR）", () => {
  it("指定が無ければ 18 時", () => {
    expect(readReminderConfig({})).toEqual({ kind: "ok", eveningHour: 18 });
    expect(readReminderConfig({ REMINDER_EVENING_HOUR: " " })).toEqual({
      kind: "ok",
      eveningHour: 18,
    });
    expect(readReminderConfig(env)).toEqual({ kind: "ok", eveningHour: 18 });
  });

  it("7〜21 を受け付ける", () => {
    for (const hour of [7, 17, 21]) {
      expect(readReminderConfig({ REMINDER_EVENING_HOUR: String(hour) })).toEqual({
        kind: "ok",
        eveningHour: hour,
      });
    }
  });

  it("通知しない時間帯（22〜6）は受け付けない", () => {
    for (const hour of ["0", "6", "22", "23"]) {
      expect(readReminderConfig({ REMINDER_EVENING_HOUR: hour })).toEqual({
        kind: "invalid",
        reason: "quiet_hours",
      });
    }
  });

  it("時として読めない値は、既定値で埋めない", () => {
    for (const value of ["24", "-1", "18.5", "18:00", "abc", "1e1", "018"]) {
      expect([value, readReminderConfig({ REMINDER_EVENING_HOUR: value })]).toEqual([
        value,
        { kind: "invalid", reason: "not_hour" },
      ]);
    }
  });
});

// ---- ここから、Agent の SQLite を使う ----

function setNow(ms: number): void {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(ms);
}

/** Agent を実時刻で起こしてから、時計を止める（test/approval-wired.test.ts と同じ理由）。 */
async function start(name: string, nowMs: number = NOON) {
  await inAgent(name, () => {});
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  setNow(nowMs);
  return log;
}

type Judged = {
  eventId: string;
  version?: string;
  timing?: Timing;
  startsAt: number;
  allDay?: boolean;
  /** 受信箱の出来事の ID の代わり。新しい版ほど大きくする。 */
  seq?: number;
  proposal?: boolean;
};

const V1 = "2027-03-01T00:00:00.000Z";
const V2 = "2027-03-10T02:00:00.000Z";

function target(input: Judged) {
  return {
    eventId: input.eventId,
    eventVersion: input.version ?? V1,
    startsAt: input.startsAt,
    endsAt: input.startsAt + HOUR,
    allDay: input.allDay ?? false,
    inboxEventId: input.seq ?? 1,
  };
}

/** 「知らせる」の判定を保存する（判定の処理が書くのと同じ行）。 */
function notify(storage: DurableObjectStorage, input: Judged): ReminderPayload {
  const base = target(input);
  const timing = input.timing ?? "one_hour_before";
  let proposalId: string | null = null;
  if (input.proposal) {
    proposalId = createProposal(storage, {
      eventId: base.eventId,
      eventVersion: base.eventVersion,
      title: "架空の歯医者",
      startsAt: new Date(base.startsAt),
      endsAt: new Date(base.endsAt),
      allDay: base.allDay,
      suggestions: ["保険証を用意する"],
    }).id;
  }
  saveJudgment(storage.sql, base, { decision: "notify", timing, proposalId }, Date.now());
  return {
    eventId: base.eventId,
    eventVersion: base.eventVersion,
    timing,
    at: reminderTime({ timing, startsAt: base.startsAt, allDay: base.allDay }, 18),
    startsAt: base.startsAt,
  };
}

/** SDK の予約の代わり。同じ payload は 1 件にまとめる（idempotent と同じ）。 */
function fakeScheduler(initial: unknown[] = []) {
  const items = new Map<string, unknown>(initial.map((payload, index) => [`pre${index}`, payload]));
  const calls = { set: 0, cancel: 0 };
  let next = 0;
  const scheduler: ReminderScheduler = {
    list: async () => [...items].map(([id, payload]) => ({ id, payload })),
    set: async (payload) => {
      calls.set += 1;
      const same = [...items.values()].some(
        (item) => JSON.stringify(item) === JSON.stringify(payload),
      );
      if (!same) items.set(`s${next++}`, payload);
    },
    cancel: async (id) => {
      calls.cancel += 1;
      items.delete(id);
    },
  };
  return { scheduler, calls, payloads: () => [...items.values()] };
}

function contextFor(
  storage: DurableObjectStorage,
  reminders?: ReminderScheduler,
  vars: Record<string, string> = {},
): PatrolContext {
  return {
    env: { ...env, ...vars } as unknown as Env,
    storage,
    now: new Date(),
    ...(reminders ? { reminders } : {}),
  };
}

type OutboxRow = {
  dedupe_key: string;
  kind: string;
  status: string;
  event_starts_at: number;
  proposal_id: string | null;
};

function outboxRows(storage: DurableObjectStorage): OutboxRow[] {
  return storage.sql
    .exec<OutboxRow>(
      "SELECT dedupe_key, kind, status, event_starts_at, proposal_id FROM outbox ORDER BY id",
    )
    .toArray();
}

function dueEvents(storage: DurableObjectStorage): string[] {
  return storage.sql
    .exec<{ status: string }>(
      "SELECT status FROM inbox_events WHERE type = ? ORDER BY id",
      REMINDER_DUE,
    )
    .toArray()
    .map((row) => row.status);
}

/** これ以降に SQL が書いた行数を数える（索引の分も含む）。 */
function countWrites(storage: DurableObjectStorage): () => number {
  const sql = storage.sql;
  const original = sql.exec.bind(sql);
  let rows = 0;
  vi.spyOn(sql, "exec").mockImplementation(((query: string, ...bindings: unknown[]) => {
    const cursor = original(query, ...bindings);
    const all = cursor.toArray();
    rows += cursor.rowsWritten;
    return Object.assign(cursor, { toArray: () => all, one: () => all[0] });
  }) as typeof sql.exec);
  return () => rows;
}

function ntfyMock() {
  return vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () => new Response('{"id":"x"}', { status: 200 }));
}

describe("配線", () => {
  it("受信箱に reminder.due の処理があり、巡回は 判定 → 予約 → 送信 の順", () => {
    expect(inboxHandlers[REMINDER_DUE]).toBe(handleReminderDue);
    expect(patrolSteps.map((step) => step.name)).toEqual([
      "calendar",
      "inbox",
      "reminder",
      "outbox",
      "memory",
    ]);
    expect(patrolSteps).toContain(reminderStep);
  });
});

/** 受信箱が処理に渡す出来事（取ったあとの形）。 */
const dueEvent = (payload: unknown) => ({
  id: 1,
  type: REMINDER_DUE,
  dedupeKey: "k",
  payload,
  attempts: 1,
});

describe("reminder.due の処理（handleReminderDue）", () => {
  it("判定が有効で同じ版なら、提案の ID 付きの通知を 1 件だけ貯める", async () => {
    await start("reminder-handler-ok");
    await inAgent("reminder-handler-ok", async (storage) => {
      const startsAt = NOON + 30 * MINUTE;
      const payload = notify(storage, { eventId: "evt-a", startsAt, proposal: true });

      await handleReminderDue(dueEvent(payload), contextFor(storage));
      await handleReminderDue(dueEvent(payload), contextFor(storage));

      const rows = outboxRows(storage);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        dedupe_key: reminderOutboxKey(payload),
        kind: "preparation_reminder",
        status: "pending",
        event_starts_at: startsAt,
      });
      expect(rows[0]?.proposal_id).toEqual(expect.any(String));
    });
  });

  it("提案が無い・返答待ちでないなら、ボタン無し（提案の ID なし）で貯める", async () => {
    await start("reminder-handler-noproposal");
    await inAgent("reminder-handler-noproposal", async (storage) => {
      const none = notify(storage, { eventId: "evt-a", startsAt: NOON + 30 * MINUTE });
      const closed = notify(storage, {
        eventId: "evt-b",
        startsAt: NOON + 40 * MINUTE,
        proposal: true,
      });
      storage.sql.exec("UPDATE proposals SET status = 'rejected' WHERE event_id = 'evt-b'");

      await handleReminderDue(dueEvent(none), contextFor(storage));
      await handleReminderDue(dueEvent(closed), contextFor(storage));

      expect(outboxRows(storage).map((row) => row.proposal_id)).toEqual([null, null]);
    });
  });

  it("版が違う・timing が違う・取り消し・黙る・始まった予定は、何も貯めない", async () => {
    await start("reminder-handler-stale");
    await inAgent("reminder-handler-stale", async (storage) => {
      const startsAt = NOON + 2 * HOUR;
      const current = notify(storage, { eventId: "evt-a", startsAt, version: V2, seq: 2 });
      const cancelled = notify(storage, { eventId: "evt-b", startsAt });
      cancelJudgment(storage.sql, target({ eventId: "evt-b", startsAt, seq: 2 }), Date.now());
      const silent = notify(storage, { eventId: "evt-c", startsAt });
      saveJudgment(
        storage.sql,
        target({ eventId: "evt-c", startsAt, seq: 2 }),
        { decision: "silent", timing: null, proposalId: null },
        Date.now(),
      );
      const started = notify(storage, { eventId: "evt-d", startsAt: NOON + MINUTE });

      const context = contextFor(storage);
      await handleReminderDue(dueEvent({ ...current, eventVersion: V1 }), context);
      await handleReminderDue(dueEvent({ ...current, timing: "evening_before" }), context);
      await handleReminderDue(dueEvent(cancelled), context);
      await handleReminderDue(dueEvent(silent), context);
      await handleReminderDue(dueEvent({ ...current, eventId: "evt-zzz" }), context);
      vi.setSystemTime(NOON + MINUTE);
      await handleReminderDue(dueEvent(started), context);

      expect(outboxRows(storage)).toEqual([]);
    });
  });

  it("形の違う payload は、失敗にする（名前だけの例外）", async () => {
    await start("reminder-handler-payload");
    await inAgent("reminder-handler-payload", (storage) => {
      for (const payload of [null, "x", {}, { eventId: "a", eventVersion: "v", timing: "now" }]) {
        expect(() => handleReminderDue(dueEvent(payload), contextFor(storage))).toThrow(
          ReminderPayloadError,
        );
      }
      expect(outboxRows(storage)).toEqual([]);
    });
  });
});

describe("突き合わせ（reminderStep）", () => {
  it("まだ先の判定を、通知の時刻で予約する。変化の無い 2 回目は何も変えない", async () => {
    await start("reminder-sync-new");
    await inAgent("reminder-sync-new", async (storage) => {
      const hourBefore = notify(storage, {
        eventId: "evt-a",
        startsAt: jst("2027-03-12T15:00:00"),
      });
      const evening = notify(storage, {
        eventId: "evt-b",
        timing: "evening_before",
        startsAt: jst("2027-03-12T10:00:00"),
      });
      const allDay = notify(storage, {
        eventId: "evt-c",
        startsAt: jst("2027-03-13T00:00:00"),
        allDay: true,
      });
      const fake = fakeScheduler();

      await reminderStep.run(contextFor(storage, fake.scheduler));

      expect(hourBefore.at).toBe(jst("2027-03-12T14:00:00"));
      expect(evening.at).toBe(jst("2027-03-11T18:00:00"));
      expect(allDay.at).toBe(jst("2027-03-12T18:00:00"));
      expect(fake.payloads()).toEqual(expect.arrayContaining([hourBefore, evening, allDay]));
      expect(fake.payloads()).toHaveLength(3);

      fake.calls.set = 0;
      await reminderStep.run(contextFor(storage, fake.scheduler));
      vi.setSystemTime(NOON + 15 * MINUTE);
      await reminderStep.run(contextFor(storage, fake.scheduler));

      expect(fake.calls).toEqual({ set: 0, cancel: 0 });
      expect(fake.payloads()).toHaveLength(3);
      expect(dueEvents(storage)).toEqual([]);
      expect(outboxRows(storage)).toEqual([]);
    });
  });

  it("予定の変更で古い予約を取り消して予約し直し、削除・「黙る」で取り消す", async () => {
    await start("reminder-sync-change");
    await inAgent("reminder-sync-change", async (storage) => {
      const startsAt = jst("2027-03-12T15:00:00");
      const moved = notify(storage, { eventId: "evt-moved", startsAt });
      notify(storage, { eventId: "evt-deleted", startsAt });
      notify(storage, { eventId: "evt-silent", startsAt });
      const fake = fakeScheduler();
      await reminderStep.run(contextFor(storage, fake.scheduler));
      expect(fake.payloads()).toHaveLength(3);

      const movedTo = jst("2027-03-13T09:00:00");
      const after = notify(storage, {
        eventId: "evt-moved",
        startsAt: movedTo,
        version: V2,
        seq: 2,
      });
      cancelJudgment(storage.sql, target({ eventId: "evt-deleted", startsAt, seq: 2 }), NOON);
      saveJudgment(
        storage.sql,
        target({ eventId: "evt-silent", startsAt, seq: 2 }),
        { decision: "silent", timing: null, proposalId: null },
        NOON,
      );
      await reminderStep.run(contextFor(storage, fake.scheduler));

      expect(fake.payloads()).toEqual([after]);
      expect(after.at).toBe(jst("2027-03-13T08:00:00"));
      expect(fake.payloads()).not.toContainEqual(moved);
      expect(outboxRows(storage)).toEqual([]);
    });
  });

  it("重複した予約と、形の違う予約を取り消す", async () => {
    await start("reminder-sync-dup");
    await inAgent("reminder-sync-dup", async (storage) => {
      const wanted = notify(storage, { eventId: "evt-a", startsAt: jst("2027-03-12T15:00:00") });
      const fake = fakeScheduler([wanted, { ...wanted }, { broken: true }, "text"]);

      await reminderStep.run(contextFor(storage, fake.scheduler));

      expect(fake.payloads()).toEqual([wanted]);
      expect(fake.calls).toEqual({ set: 0, cancel: 3 });
    });
  });

  it("通知の時刻を過ぎた判定は、同じ巡回で送信箱に貯める。次の巡回では増えない", async () => {
    const log = await start("reminder-sync-due");
    await inAgent("reminder-sync-due", async (storage) => {
      // 1 時間前（11:30）を過ぎている。前日の夕方（9 日 18:00）も過ぎている。
      const soon = notify(storage, {
        eventId: "evt-soon",
        startsAt: NOON + 30 * MINUTE,
        proposal: true,
      });
      const today = notify(storage, {
        eventId: "evt-today",
        timing: "evening_before",
        startsAt: jst("2027-03-10T19:00:00"),
      });
      // すでに始まった予定は、通知しない。
      notify(storage, { eventId: "evt-started", startsAt: NOON - MINUTE });
      // 予約が残っていても（callback が遅れている）、巡回が先に拾い、予約は取り消す。
      const fake = fakeScheduler([soon]);

      await reminderStep.run(contextFor(storage, fake.scheduler));

      expect(outboxRows(storage).map((row) => [row.dedupe_key, row.status])).toEqual([
        [reminderOutboxKey(soon), "pending"],
        [reminderOutboxKey(today), "pending"],
      ]);
      expect(outboxRows(storage)[0]?.proposal_id).toEqual(expect.any(String));
      expect(fake.payloads()).toEqual([]);
      expect(dueEvents(storage)).toEqual(["done", "done"]);

      // 通知済みで開始前の予定があるあいだ、変化の無い巡回は何も書かない。
      vi.setSystemTime(NOON + 15 * MINUTE);
      log.mockClear();
      const written = countWrites(storage);
      await reminderStep.run(contextFor(storage, fake.scheduler));
      await reminderStep.run(contextFor(storage));

      expect(written()).toBe(0);
      expect(logLines(log)).toEqual([]);
      expect(outboxRows(storage)).toHaveLength(2);
      expect(dueEvents(storage)).toEqual(["done", "done"]);
      expect(fake.calls).toEqual({ set: 0, cancel: 1 });
    });
  });

  it("予約の書き換えが失敗しても、時刻を過ぎた分は同じ巡回で送信箱に貯まる", async () => {
    await start("reminder-sync-broken");
    await inAgent("reminder-sync-broken", async (storage) => {
      const due = notify(storage, { eventId: "evt-due", startsAt: NOON + 30 * MINUTE });
      notify(storage, { eventId: "evt-later", startsAt: jst("2027-03-12T15:00:00") });

      // 作成が失敗する場合と、取り消しが失敗する場合。
      const cannotSet = { ...fakeScheduler().scheduler, set: boom };
      await expect(reminderStep.run(contextFor(storage, cannotSet))).rejects.toThrow(TypeError);
      expect(outboxRows(storage).map((row) => [row.dedupe_key, row.status])).toEqual([
        [reminderOutboxKey(due), "pending"],
      ]);
      expect(dueEvents(storage)).toEqual(["done"]);

      const second = notify(storage, { eventId: "evt-due-2", startsAt: NOON + 40 * MINUTE });
      const cannotCancel = { ...fakeScheduler([{ broken: true }]).scheduler, cancel: boom };
      await expect(reminderStep.run(contextFor(storage, cannotCancel))).rejects.toThrow(TypeError);
      expect(outboxRows(storage).map((row) => row.dedupe_key)).toEqual([
        reminderOutboxKey(due),
        reminderOutboxKey(second),
      ]);
    });
  });

  it("未処理のまま残った reminder.due は、新しく入れた分が無くても処理する", async () => {
    await start("reminder-sync-leftover");
    await inAgent("reminder-sync-leftover", async (storage) => {
      const due = notify(storage, { eventId: "evt-due", startsAt: NOON + 30 * MINUTE });
      // 前の回が受信箱に入れたあと、処理の前に止まった状態。
      enqueueEvent(storage, { type: REMINDER_DUE, dedupeKey: reminderKey(due), payload: due });
      expect(dueEvents(storage)).toEqual(["pending"]);

      await reminderStep.run(contextFor(storage, fakeScheduler().scheduler));

      expect(dueEvents(storage)).toEqual(["done"]);
      expect(outboxRows(storage).map((row) => row.status)).toEqual(["pending"]);
    });
  });

  it("取り下げるのは送信待ちだけ。送信中・送信済みの通知は変えない", async () => {
    await start("reminder-withdraw-status");
    await inAgent("reminder-withdraw-status", (storage) => {
      const ids = ["pending", "sending", "sent", "failed"].map((status) => {
        const { id } = enqueueNotification(
          storage,
          {
            dedupeKey: `kakuu:${status}`,
            eventStartsAt: new Date(NOON + HOUR),
            kind: "preparation_reminder",
          },
          new Date(),
        );
        storage.sql.exec("UPDATE outbox SET status = ? WHERE id = ?", status, id);
        return id;
      });
      expect(listPendingNotifications(storage.sql)).toEqual([
        { id: ids[0], dedupeKey: "kakuu:pending", eventStartsAt: NOON + HOUR },
      ]);

      expect(ids.map((id) => withdrawNotification(storage.sql, id, Date.now()))).toEqual([
        true,
        false,
        false,
        false,
      ]);
      expect(outboxRows(storage).map((row) => row.status)).toEqual([
        "expired",
        "sending",
        "sent",
        "failed",
      ]);
      // 2 回目は何も変えない。
      expect(withdrawNotification(storage.sql, ids[0] ?? 0, Date.now())).toBe(false);
    });
  });

  it("並行に 2 本走っても、予約も通知も 1 件", async () => {
    await start("reminder-sync-parallel");
    await inAgent("reminder-sync-parallel", async (storage) => {
      notify(storage, { eventId: "evt-due", startsAt: NOON + 30 * MINUTE });
      const later = notify(storage, { eventId: "evt-later", startsAt: jst("2027-03-12T15:00:00") });
      const fake = fakeScheduler();

      await Promise.all([
        reminderStep.run(contextFor(storage, fake.scheduler)),
        reminderStep.run(contextFor(storage, fake.scheduler)),
      ]);

      expect(fake.payloads()).toEqual([later]);
      expect(outboxRows(storage)).toHaveLength(1);
      expect(dueEvents(storage)).toEqual(["done"]);
    });
  });

  it("送信待ちのまま予定が変わった・消えた通知は、取り下げて送らない", async () => {
    // 夜間。貯めた通知は、朝 7 時まで送信待ちになる。
    await start("reminder-sync-withdraw", jst("2027-03-10T23:00:00"));
    const fetchMock = ntfyMock();
    await inAgent("reminder-sync-withdraw", async (storage) => {
      const startsAt = jst("2027-03-11T09:00:00");
      notify(storage, { eventId: "evt-moved", timing: "evening_before", startsAt });
      notify(storage, { eventId: "evt-deleted", timing: "evening_before", startsAt });
      const kept = notify(storage, { eventId: "evt-kept", timing: "evening_before", startsAt });
      const fake = fakeScheduler();
      await reminderStep.run(contextFor(storage, fake.scheduler));
      expect(outboxRows(storage).map((row) => row.status)).toEqual([
        "pending",
        "pending",
        "pending",
      ]);

      // 夜のうちに、1 件は翌々日に動き、1 件は消えた。
      const after = notify(storage, {
        eventId: "evt-moved",
        timing: "evening_before",
        startsAt: jst("2027-03-12T09:00:00"),
        version: V2,
        seq: 2,
      });
      cancelJudgment(storage.sql, target({ eventId: "evt-deleted", startsAt, seq: 2 }), NOON);
      await reminderStep.run(contextFor(storage, fake.scheduler));

      expect(outboxRows(storage).map((row) => [row.dedupe_key, row.status])).toEqual([
        [reminderOutboxKey({ ...kept, eventId: "evt-deleted" }), "expired"],
        [reminderOutboxKey(kept), "pending"],
        [reminderOutboxKey({ ...after, eventVersion: V1 }), "expired"],
      ]);
      expect(fake.payloads()).toEqual([after]);

      vi.setSystemTime(jst("2027-03-11T07:00:01"));
      const context = contextFor(storage, fake.scheduler);
      await reminderStep.run(context);
      await outboxStep.run(context);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(outboxRows(storage).map((row) => row.status)).toEqual(["expired", "sent", "expired"]);
    });
  });

  it("夕方の設定を変えると、予約し直す", async () => {
    await start("reminder-sync-hour");
    await inAgent("reminder-sync-hour", async (storage) => {
      const evening = notify(storage, {
        eventId: "evt-a",
        timing: "evening_before",
        startsAt: jst("2027-03-12T10:00:00"),
      });
      const fake = fakeScheduler();
      await reminderStep.run(contextFor(storage, fake.scheduler));
      expect(fake.payloads()).toEqual([evening]);

      await reminderStep.run(contextFor(storage, fake.scheduler, { REMINDER_EVENING_HOUR: "20" }));

      expect(fake.payloads()).toEqual([{ ...evening, at: jst("2027-03-11T20:00:00") }]);
      expect(fake.calls).toEqual({ set: 2, cancel: 1 });
    });
  });

  it("夕方の設定が読めないと、step は失敗として残り、1 時間前の予約だけ進める", async () => {
    const log = await start("reminder-sync-config");
    await inAgent("reminder-sync-config", async (storage) => {
      const hourBefore = notify(storage, {
        eventId: "evt-a",
        startsAt: jst("2027-03-12T15:00:00"),
      });
      const evening = notify(storage, {
        eventId: "evt-b",
        timing: "evening_before",
        startsAt: jst("2027-03-12T10:00:00"),
      });
      const fake = fakeScheduler();

      for (const value of ["23", "abc"]) {
        await expect(
          reminderStep.run(contextFor(storage, fake.scheduler, { REMINDER_EVENING_HOUR: value })),
        ).rejects.toThrow(ReminderConfigError);
      }
      expect(fake.payloads()).toEqual([hourBefore]);
      const line = logLines(log).find((text) => text.includes('"reminder_sync"'));
      expect(JSON.parse(line ?? "{}")).toMatchObject({ unscheduled: 1, config: "quiet_hours" });

      // 直すと、次の巡回で予約される。
      await reminderStep.run(contextFor(storage, fake.scheduler));
      expect(fake.payloads()).toEqual([hourBefore, evening]);
    });
  });

  it("上限で切れたとき、読んでいない遠い予定の予約は取り消さない", async () => {
    await start("reminder-sync-limit");
    await inAgent("reminder-sync-limit", async (storage) => {
      const near = notify(storage, { eventId: "evt-near", startsAt: jst("2027-03-11T15:00:00") });
      const far = notify(storage, { eventId: "evt-far", startsAt: jst("2027-03-12T15:00:00") });
      const gone = { ...near, eventId: "evt-gone" };
      const fake = fakeScheduler([far, gone]);

      await createReminderStep({ limit: 1 }).run(contextFor(storage, fake.scheduler));

      expect(fake.payloads()).toEqual(expect.arrayContaining([near, far]));
      expect(fake.payloads()).toHaveLength(2);
    });
  });

  it("ログに予定の ID を出さない", async () => {
    const log = await start("reminder-sync-log");
    await inAgent("reminder-sync-log", async (storage) => {
      notify(storage, { eventId: "evt-himitsu-1", startsAt: NOON + 30 * MINUTE });
      notify(storage, { eventId: "evt-himitsu-2", startsAt: jst("2027-03-12T15:00:00") });
      ntfyMock();
      const context = contextFor(storage, fakeScheduler().scheduler);
      await reminderStep.run(context);
      await outboxStep.run(context);
    });
    const text = logLines(log).join("\n");
    expect(text).toContain('"reminder_sync"');
    expect(text).not.toContain("himitsu");
  });
});

describe("予約の callback（onReminderDue）", () => {
  it("その場で送信まで流す。2 回呼ばれても、同時に呼ばれても、通知は 1 件", async () => {
    await start("reminder-due-once");
    const fetchMock = ntfyMock();
    await inAgent("reminder-due-once", async (storage) => {
      const payload = notify(storage, { eventId: "evt-a", startsAt: NOON + HOUR });
      vi.setSystemTime(payload.at + 1000);

      // callback 2 本と、巡回の突き合わせ → 送信箱が同時に動く。
      const patrol = contextFor(storage, fakeScheduler([payload]).scheduler);
      await Promise.all([
        onReminderDue(contextFor(storage), payload),
        onReminderDue(contextFor(storage), payload),
        (async () => {
          await reminderStep.run(patrol);
          await outboxStep.run(patrol);
        })(),
      ]);
      await onReminderDue(contextFor(storage), payload);
      // 突き合わせと送信箱がそのあと動いても、増えない。
      await reminderStep.run(contextFor(storage, fakeScheduler().scheduler));
      await outboxStep.run(contextFor(storage));

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const body = String(fetchMock.mock.calls[0]?.[1]?.body);
      expect(body).not.toContain("evt-a");
      expect(body).not.toContain("歯医者");
      expect(outboxRows(storage).map((row) => row.status)).toEqual(["sent"]);
      expect(dueEvents(storage)).toEqual(["done"]);
      // 巡回の記録は書かない。
      expect(storage.sql.exec("SELECT id FROM patrol_runs").toArray()).toEqual([]);
    });
  });

  it("予定が変わったあとに古い予約が動いても、通知しない", async () => {
    await start("reminder-due-stale");
    const fetchMock = ntfyMock();
    await inAgent("reminder-due-stale", async (storage) => {
      const old = notify(storage, { eventId: "evt-a", startsAt: NOON + HOUR });
      notify(storage, { eventId: "evt-a", startsAt: NOON + 5 * HOUR, version: V2, seq: 2 });
      invalidateProposalsForEvent(storage, "evt-a");

      await onReminderDue(contextFor(storage), old);

      expect(fetchMock).not.toHaveBeenCalled();
      expect(outboxRows(storage)).toEqual([]);
    });
  });

  it("停止中は貯めず送らない。再開後の巡回が、間に合う分を拾う", async () => {
    await start("reminder-due-paused");
    const fetchMock = ntfyMock();
    await inAgent("reminder-due-paused", async (storage) => {
      const payload = notify(storage, { eventId: "evt-a", startsAt: NOON + HOUR });
      const late = notify(storage, { eventId: "evt-b", startsAt: NOON + 61 * MINUTE });
      vi.setSystemTime(late.at + 1000);
      setPaused(storage.sql, true, Date.now());

      await onReminderDue(contextFor(storage), payload);
      await onReminderDue(contextFor(storage), late);

      expect(fetchMock).not.toHaveBeenCalled();
      expect(outboxRows(storage)).toEqual([]);
      expect(dueEvents(storage)).toEqual([]);

      // evt-a が始まったあとに再開する。evt-b だけが間に合う。
      vi.setSystemTime(NOON + HOUR + 30 * 1000);
      setPaused(storage.sql, false, Date.now());
      const context = contextFor(storage, fakeScheduler().scheduler);
      await reminderStep.run(context);
      await outboxStep.run(context);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(outboxRows(storage).map((row) => [row.dedupe_key, row.status])).toEqual([
        [reminderOutboxKey(late), "sent"],
      ]);
    });
  });

  it("夜間（22〜7 時）に時刻が来た分は貯めるだけで、朝 7 時以降に送る", async () => {
    const night = jst("2027-03-10T23:00:00");
    await start("reminder-due-night", night);
    const fetchMock = ntfyMock();
    await inAgent("reminder-due-night", async (storage) => {
      const startsAt = jst("2027-03-11T07:30:00");
      // 繰り上げた夕方をすでに過ぎていて、夜のうちに時刻が来た場合（古い予約・遅れた判定）。
      const payload = notify(storage, { eventId: "evt-a", startsAt });
      vi.setSystemTime(jst("2027-03-11T06:30:01"));

      await onReminderDue(contextFor(storage), payload);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(outboxRows(storage).map((row) => row.status)).toEqual(["pending"]);

      vi.setSystemTime(jst("2027-03-11T07:00:01"));
      await outboxStep.run(contextFor(storage));
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  it("形の違う payload でも例外を出さず、何もしない", async () => {
    await start("reminder-due-payload");
    const fetchMock = ntfyMock();
    await inAgent("reminder-due-payload", async (storage) => {
      await expect(onReminderDue(contextFor(storage), { broken: true })).resolves.toBeUndefined();
      await expect(onReminderDue(contextFor(storage), undefined)).resolves.toBeUndefined();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(dueEvents(storage)).toEqual([]);
    });
  });
});
