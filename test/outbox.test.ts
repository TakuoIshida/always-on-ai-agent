import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AlwaysOnAgent } from "../src/agent";
import { messageFor } from "../src/outbox/messages";
import {
  CLAIM_STALE_MS,
  DAILY_LIMIT,
  enqueueNotification,
  flushOutbox,
  MAX_ATTEMPTS,
} from "../src/outbox/outbox";
import type { NotificationSender, OutboundNotification, SendResult } from "../src/outbox/sender";
import { outboxStep } from "../src/outbox/step";
import { isQuietHours, startOfJstDay } from "../src/outbox/time";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** 日本時間の日時（架空）を Date にする。 */
function jst(text: string): Date {
  return new Date(`${text}:00+09:00`);
}

const FAR_FUTURE = jst("2026-12-31T12:00");
const MINUTE = 60 * 1000;

type Row = {
  id: number;
  dedupe_key: string;
  status: string;
  attempts: number;
  last_error: string | null;
  sent_at: number | null;
};

function rows(storage: DurableObjectStorage): Row[] {
  return storage.sql
    .exec<Row>(
      "SELECT id, dedupe_key, status, attempts, last_error, sent_at FROM outbox ORDER BY id",
    )
    .toArray();
}

function statuses(storage: DurableObjectStorage): string[] {
  return rows(storage).map((row) => row.status);
}

/** Agent の storage で、テストを動かす。送信箱の表は、起動時のマイグレーションが作る。 */
async function withOutbox(
  name: string,
  run: (storage: DurableObjectStorage) => void | Promise<void>,
): Promise<void> {
  const stub = await getAgentByName(env.AlwaysOnAgent, name);
  await runInDurableObject(stub, async (_instance: AlwaysOnAgent, state) => {
    await run(state.storage);
  });
}

function fakeSender(results: SendResult[] = []) {
  const sent: OutboundNotification[] = [];
  const sender: NotificationSender = {
    send: async (notification) => {
      sent.push(notification);
      return results.shift() ?? { ok: true };
    },
  };
  return { sender, sent };
}

function enqueue(storage: DurableObjectStorage, key: string, startsAt: Date, now: Date) {
  return enqueueNotification(
    storage,
    { dedupeKey: key, eventStartsAt: startsAt, kind: "preparation_reminder" },
    now,
  );
}

function logLines(spy: { mock: { calls: unknown[][] } }): string[] {
  return spy.mock.calls.map((call) => String(call[0]));
}

describe("日本時間の計算", () => {
  it("22:00〜6:59 は通知しない時間帯", () => {
    expect(isQuietHours(jst("2026-01-10T21:59"))).toBe(false);
    expect(isQuietHours(jst("2026-01-10T22:00"))).toBe(true);
    expect(isQuietHours(jst("2026-01-11T00:00"))).toBe(true);
    expect(isQuietHours(jst("2026-01-11T06:59"))).toBe(true);
    expect(isQuietHours(jst("2026-01-11T07:00"))).toBe(false);
  });

  it("1 日は日本時間の 0 時で区切る", () => {
    const start = jst("2026-01-10T00:00").getTime();
    expect(startOfJstDay(jst("2026-01-10T00:00"))).toBe(start);
    expect(startOfJstDay(jst("2026-01-10T08:59"))).toBe(start);
    expect(startOfJstDay(jst("2026-01-10T23:59"))).toBe(start);
    expect(startOfJstDay(jst("2026-01-11T00:00"))).toBe(start + 24 * 60 * MINUTE);
  });
});

describe("通知を貯める", () => {
  it("同じキーを 2 回貯めても 1 件", async () => {
    await withOutbox("outbox-dedupe", (storage) => {
      const now = jst("2026-01-10T10:00");
      const first = enqueue(storage, "event-a:day-before", FAR_FUTURE, now);
      const second = enqueue(storage, "event-a:day-before", FAR_FUTURE, now);
      const other = enqueue(storage, "event-a:hour-before", FAR_FUTURE, now);

      expect(first.created).toBe(true);
      expect(second).toEqual({ id: first.id, created: false });
      expect(other.created).toBe(true);
      expect(statuses(storage)).toEqual(["pending", "pending"]);
    });
  });

  it("開始時刻が日時でなければ受け取らない", async () => {
    await withOutbox("outbox-invalid", (storage) => {
      expect(() => enqueue(storage, "bad", new Date("x"), jst("2026-01-10T10:00"))).toThrow(
        RangeError,
      );
      expect(rows(storage)).toHaveLength(0);
    });
  });
});

describe("通知を送る", () => {
  it("保存してから送り、送信済みにする。文面は固定の文だけ", async () => {
    await withOutbox("outbox-send", async (storage) => {
      const now = jst("2026-01-10T10:00");
      enqueue(storage, "架空の歯医者:day-before", FAR_FUTURE, now);
      expect(statuses(storage)).toEqual(["pending"]);

      const { sender, sent } = fakeSender();
      await flushOutbox({ storage, now }, sender);

      expect(sent).toHaveLength(1);
      expect(sent[0]).toEqual({
        sequenceId: expect.stringMatching(/^[0-9a-f-]{36}$/),
        ...messageFor("preparation_reminder"),
      });
      // 重複を除くキー（予定の ID などが入りうる）は、通知に載せない。
      expect(JSON.stringify(sent[0])).not.toContain("歯医者");
      expect(rows(storage)[0]).toMatchObject({
        status: "sent",
        attempts: 1,
        sent_at: now.getTime(),
      });

      // 次の巡回では送り直さない。
      await flushOutbox({ storage, now: new Date(now.getTime() + 15 * MINUTE) }, sender);
      expect(sent).toHaveLength(1);
    });
  });

  it("失敗したら送信待ちに戻し、次の巡回で送り直す", async () => {
    await withOutbox("outbox-retry", async (storage) => {
      const now = jst("2026-01-10T10:00");
      enqueue(storage, "a", FAR_FUTURE, now);
      const { sender, sent } = fakeSender([{ ok: false, reason: "http_5xx" }]);

      await flushOutbox({ storage, now }, sender);
      expect(rows(storage)[0]).toMatchObject({
        status: "pending",
        attempts: 1,
        last_error: "http_5xx",
        sent_at: null,
      });

      await flushOutbox({ storage, now: new Date(now.getTime() + 15 * MINUTE) }, sender);
      expect(sent).toHaveLength(2);
      // 送り直しても、端末で 1 件にまとまるよう、同じ sequenceId を使う。
      expect(sent[1]?.sequenceId).toBe(sent[0]?.sequenceId);
      expect(rows(storage)[0]).toMatchObject({ status: "sent", attempts: 2, last_error: null });
    });
  });

  it(`${MAX_ATTEMPTS} 回失敗したら、failed にして送り直さない`, async () => {
    await withOutbox("outbox-give-up", async (storage) => {
      const start = jst("2026-01-10T10:00");
      enqueue(storage, "a", FAR_FUTURE, start);
      const failures = Array.from({ length: MAX_ATTEMPTS + 1 }, () => ({
        ok: false as const,
        reason: "http_4xx" as const,
      }));
      const { sender, sent } = fakeSender(failures);

      for (let i = 0; i < MAX_ATTEMPTS + 1; i += 1) {
        await flushOutbox({ storage, now: new Date(start.getTime() + i * 15 * MINUTE) }, sender);
      }

      expect(sent).toHaveLength(MAX_ATTEMPTS);
      expect(rows(storage)[0]).toMatchObject({
        status: "failed",
        attempts: MAX_ATTEMPTS,
        last_error: "http_4xx",
      });
    });
  });

  it("失敗は 1 日の件数に数えない", async () => {
    await withOutbox("outbox-fail-not-counted", async (storage) => {
      const now = jst("2026-01-10T10:00");
      for (const key of ["a", "b", "c"]) enqueue(storage, key, FAR_FUTURE, now);
      const { sender } = fakeSender([
        { ok: false, reason: "network" },
        { ok: false, reason: "timeout" },
        { ok: false, reason: "http_5xx" },
      ]);

      await flushOutbox({ storage, now }, sender);
      expect(statuses(storage)).toEqual(["pending", "pending", "pending"]);
      await flushOutbox({ storage, now: new Date(now.getTime() + 15 * MINUTE) }, sender);
      expect(statuses(storage)).toEqual(["sent", "sent", "sent"]);
    });
  });

  it("送信先の設定が無ければ、貯めたままにして回数も使わない", async () => {
    await withOutbox("outbox-not-configured", async (storage) => {
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      const now = jst("2026-01-10T10:00");
      enqueue(storage, "a", FAR_FUTURE, now);

      await flushOutbox({ storage, now }, undefined);

      expect(rows(storage)[0]).toMatchObject({ status: "pending", attempts: 0 });
      expect(logLines(log).some((line) => line.includes("not_configured"))).toBe(true);
    });
  });
});

describe("1 日 3 件まで（日本時間）", () => {
  it("4 件目からは持ち越し、日本時間の次の日に送る", async () => {
    await withOutbox("outbox-daily-limit", async (storage) => {
      // 8:00 JST は UTC では前の日。UTC で数えていたら、10:00 JST に 4 件目が出てしまう。
      const morning = jst("2026-01-10T08:00");
      for (const key of ["a", "b", "c", "d", "e"]) enqueue(storage, key, FAR_FUTURE, morning);
      const { sender, sent } = fakeSender();

      await flushOutbox({ storage, now: morning }, sender);
      expect(sent).toHaveLength(DAILY_LIMIT);
      expect(statuses(storage)).toEqual(["sent", "sent", "sent", "pending", "pending"]);

      await flushOutbox({ storage, now: jst("2026-01-10T10:00") }, sender);
      await flushOutbox({ storage, now: jst("2026-01-10T21:59") }, sender);
      expect(sent).toHaveLength(DAILY_LIMIT);

      await flushOutbox({ storage, now: jst("2026-01-11T07:00") }, sender);
      expect(sent).toHaveLength(5);
      expect(statuses(storage)).toEqual(["sent", "sent", "sent", "sent", "sent"]);
    });
  });

  it("始まるのが早い予定から送り、持ち越した通知は予定が始まったら送らずに終える", async () => {
    await withOutbox("outbox-limit-expire", async (storage) => {
      const now = jst("2026-01-10T10:00");
      enqueue(storage, "late", jst("2026-01-10T20:00"), now);
      enqueue(storage, "soon-1", jst("2026-01-10T11:00"), now);
      enqueue(storage, "soon-2", jst("2026-01-10T12:00"), now);
      enqueue(storage, "soon-3", jst("2026-01-10T13:00"), now);
      const { sender, sent } = fakeSender();

      await flushOutbox({ storage, now }, sender);
      expect(statuses(storage)).toEqual(["pending", "sent", "sent", "sent"]);

      await flushOutbox({ storage, now: jst("2026-01-10T20:00") }, sender);
      expect(statuses(storage)).toEqual(["expired", "sent", "sent", "sent"]);
      expect(sent).toHaveLength(3);
    });
  });
});

describe("22〜7 時は送らない（日本時間）", () => {
  it.each([
    ["2026-01-10T21:59", true],
    ["2026-01-10T22:00", false],
    ["2026-01-11T06:59", false],
    ["2026-01-11T07:00", true],
  ])("%s に巡回したとき、送るか: %s", async (at, sends) => {
    await withOutbox(`outbox-quiet-${at}`, async (storage) => {
      const now = jst(at);
      enqueue(storage, "a", FAR_FUTURE, now);
      const { sender, sent } = fakeSender();

      await flushOutbox({ storage, now }, sender);

      expect(sent).toHaveLength(sends ? 1 : 0);
      expect(rows(storage)[0]).toMatchObject(
        sends ? { status: "sent", attempts: 1 } : { status: "pending", attempts: 0 },
      );
    });
  });

  it("夜に貯まった通知は朝に送る。予定が始まっていたら、送らずに expired にする", async () => {
    await withOutbox("outbox-morning", async (storage) => {
      const night = jst("2026-01-10T23:00");
      enqueue(storage, "started", jst("2026-01-11T06:30"), night);
      enqueue(storage, "starts-at-7", jst("2026-01-11T07:00"), night);
      enqueue(storage, "later", jst("2026-01-11T09:00"), night);
      const { sender, sent } = fakeSender();

      await flushOutbox({ storage, now: night }, sender);
      await flushOutbox({ storage, now: jst("2026-01-11T06:45") }, sender);
      expect(sent).toHaveLength(0);
      // 夜のうちに始まった予定は、夜のうちに expired になる。
      expect(statuses(storage)).toEqual(["expired", "pending", "pending"]);

      await flushOutbox({ storage, now: jst("2026-01-11T07:00") }, sender);
      expect(sent).toHaveLength(1);
      // 開始時刻ちょうどは「始まっている」とみなす。
      expect(statuses(storage)).toEqual(["expired", "expired", "sent"]);
    });
  });
});

/** 送信が終わらないまま止まる送信先。release() で終わらせる。 */
function blockingSender() {
  const sent: OutboundNotification[] = [];
  const resolvers: (() => void)[] = [];
  const gate = new Promise<void>((resolve) => {
    resolvers.push(resolve);
  });
  const sender: NotificationSender = {
    send: async (notification) => {
      sent.push(notification);
      await gate;
      return { ok: true };
    },
  };
  return { sender, sent, release: () => resolvers.forEach((resolve) => resolve()) };
}

describe("巡回が並行に動いたとき", () => {
  it("同じ通知を 2 回送らない", async () => {
    await withOutbox("outbox-concurrent", async (storage) => {
      const now = jst("2026-01-10T10:00");
      enqueue(storage, "a", FAR_FUTURE, now);
      const slow = blockingSender();
      const other = fakeSender();

      const first = flushOutbox({ storage, now }, slow.sender);
      // 1 本目が送信中のあいだに、2 本目が始まる。
      await flushOutbox({ storage, now: new Date(now.getTime() + 30 * 1000) }, other.sender);
      expect(statuses(storage)).toEqual(["sending"]);
      slow.release();
      await first;

      expect(slow.sent).toHaveLength(1);
      expect(other.sent).toHaveLength(0);
      expect(rows(storage)[0]).toMatchObject({ status: "sent", attempts: 1 });
    });
  });

  it("送信中の通知も数えて、1 日 3 件を超えない", async () => {
    await withOutbox("outbox-concurrent-limit", async (storage) => {
      const now = jst("2026-01-10T10:00");
      for (const key of ["a", "b"]) enqueue(storage, key, FAR_FUTURE, now);
      await flushOutbox({ storage, now }, fakeSender().sender);
      for (const key of ["c", "d"]) enqueue(storage, key, FAR_FUTURE, now);
      const slow = blockingSender();
      const other = fakeSender();

      const first = flushOutbox({ storage, now }, slow.sender);
      await flushOutbox({ storage, now: new Date(now.getTime() + 30 * 1000) }, other.sender);
      slow.release();
      await first;

      expect(slow.sent).toHaveLength(1);
      expect(other.sent).toHaveLength(0);
      expect(statuses(storage)).toEqual(["sent", "sent", "sent", "pending"]);
    });
  });

  it("送信中のまま落ちた通知は、時間をおいて送り直す", async () => {
    await withOutbox("outbox-stale", async (storage) => {
      const now = jst("2026-01-10T10:00");
      enqueue(storage, "a", FAR_FUTURE, now);
      // 送ったあと、送信済みを記録する前に落ちた状態を作る。
      void flushOutbox({ storage, now }, blockingSender().sender);
      expect(statuses(storage)).toEqual(["sending"]);
      const { sender, sent } = fakeSender();

      await flushOutbox({ storage, now: new Date(now.getTime() + CLAIM_STALE_MS - 1) }, sender);
      expect(sent).toHaveLength(0);

      await flushOutbox({ storage, now: new Date(now.getTime() + CLAIM_STALE_MS) }, sender);
      expect(sent).toHaveLength(1);
      expect(rows(storage)[0]).toMatchObject({ status: "sent", attempts: 2 });
    });
  });
});

describe("巡回の処理（outboxStep）", () => {
  it("ntfy に送り、トピック名も重複を除くキーもログに出さない", async () => {
    await withOutbox("outbox-step", async (storage) => {
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      const fetchMock = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(new Response('{"id":"x"}', { status: 200 }));
      const now = jst("2026-01-10T10:00");
      enqueue(storage, "架空の予定ID-123", FAR_FUTURE, now);

      expect(outboxStep.name).toBe("outbox");
      await outboxStep.run({ env, storage, now });

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(statuses(storage)).toEqual(["sent"]);
      const lines = logLines(log).join("\n");
      expect(lines).toContain('"status":"sent"');
      expect(lines).not.toContain("kakuu-no-topic-0000");
      expect(lines).not.toContain("架空の予定ID-123");
    });
  });

  it("NTFY_TOPIC が無ければ、送らずに貯めたままにする", async () => {
    await withOutbox("outbox-step-no-topic", async (storage) => {
      vi.spyOn(console, "log").mockImplementation(() => {});
      const fetchMock = vi.spyOn(globalThis, "fetch");
      const now = jst("2026-01-10T10:00");
      enqueue(storage, "a", FAR_FUTURE, now);

      const noTopicEnv = { ...env, NTFY_TOPIC: "" };
      await outboxStep.run({ env: noTopicEnv, storage, now });

      expect(fetchMock).not.toHaveBeenCalled();
      expect(statuses(storage)).toEqual(["pending"]);
    });
  });
});

describe("Agent の巡回", () => {
  it("貯めた通知が、巡回（patrol）で ntfy に送られる", async () => {
    const stub = await getAgentByName(env.AlwaysOnAgent, "outbox-agent-patrol");
    vi.spyOn(console, "log").mockImplementation(() => {});
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      // 応答は Agent（Durable Object）の中で作る。外で作った本文は、中から読めない。
      .mockImplementation(async () => new Response('{"id":"x"}', { status: 200 }));
    // 巡回は現在時刻で動く。通知してよい時間帯（日本時間 10:00）にする。
    const now = jst("2026-01-10T10:00");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);

    await runInDurableObject(stub, async (instance: AlwaysOnAgent, state) => {
      // 表は、起動時のマイグレーション（0003）が作っている。
      enqueue(state.storage, "架空の予定ID-456", jst("2026-01-10T11:00"), now);
      await instance.patrol();
      await instance.patrol();

      expect(rows(state.storage)[0]).toMatchObject({ status: "sent", attempts: 1 });
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe(env.NTFY_SERVER_URL);
    expect(JSON.parse(String(init?.body))).toMatchObject({
      topic: "kakuu-no-topic-0000",
      ...messageFor("preparation_reminder"),
    });
    expect(String(init?.body)).not.toContain("架空の予定ID-456");
  });
});
