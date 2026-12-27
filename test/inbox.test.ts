import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AlwaysOnAgent } from "../src/agent";
import { migration as m0009 } from "../src/db/migrations/0009_inbox_defer";
import { migration as m0012 } from "../src/db/migrations/0012_inbox_defer_seq";
import { migrations } from "../src/db/migrations";
import { type InboxConfig, inboxConfig } from "../src/inbox/config";
import { type InboxHandlers, inboxHandlers } from "../src/inbox/handlers";
import { InboxDeferError } from "../src/inbox/defer";
import { createInboxStep } from "../src/inbox/step";
import {
  claimEvent,
  deferEvent,
  enqueueEvent,
  finishEvent,
  listRunnable,
  MAX_DEFER_SEQ_QUERY,
  runnableQuery,
} from "../src/inbox/store";
import type { PatrolContext } from "../src/patrol/run";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

type Row = {
  id: number;
  type: string;
  status: string;
  attempts: number;
  lease_until: number | null;
  last_error: string | null;
};

function rows(storage: DurableObjectStorage): Row[] {
  return storage.sql
    .exec<Row>(
      "SELECT id, type, status, attempts, lease_until, last_error FROM inbox_events ORDER BY id",
    )
    .toArray();
}

/** listRunnable の SQL が読んだ行数を測る。 */
function measureRunnable(storage: DurableObjectStorage, types: string[]) {
  const cursor = storage.sql.exec(runnableQuery(types.length), Date.now(), ...types, 20);
  const found = cursor.toArray().length;
  return { found, rowsRead: cursor.rowsRead };
}

/** テストごとに別の Agent（別の SQLite）を使う。 */
async function withInbox<T>(
  name: string,
  callback: (context: PatrolContext, instance: AlwaysOnAgent) => T | Promise<T>,
): Promise<T> {
  const stub = await getAgentByName(env.AlwaysOnAgent, `inbox-${name}`);
  return runInDurableObject(stub, (instance: AlwaysOnAgent, state) =>
    callback({ env, storage: state.storage, now: new Date() }, instance),
  );
}

/** 外から終わらせるまで止まる処理。 */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

function config(overrides: Partial<InboxConfig> = {}): InboxConfig {
  return { ...inboxConfig, ...overrides };
}

function quiet() {
  return vi.spyOn(console, "log").mockImplementation(() => {});
}

describe("受信箱に入れる", () => {
  it("出来事を「未処理」で保存する", async () => {
    await withInbox("enqueue", ({ storage }) => {
      const result = enqueueEvent(storage, {
        type: "test.note",
        dedupeKey: "a",
        payload: { title: "架空の予定" },
      });

      expect(result.created).toBe(true);
      expect(rows(storage)).toEqual([
        {
          id: result.id,
          type: "test.note",
          status: "pending",
          attempts: 0,
          lease_until: null,
          last_error: null,
        },
      ]);
    });
  });

  it("同じ出来事を 2 回入れても 1 件にまとまる", async () => {
    await withInbox("dedupe", ({ storage }) => {
      const first = enqueueEvent(storage, { type: "test.note", dedupeKey: "a", payload: 1 });
      const second = enqueueEvent(storage, { type: "test.note", dedupeKey: "a", payload: 2 });
      // キーが同じでも、種類が違えば別の出来事。
      const other = enqueueEvent(storage, { type: "test.other", dedupeKey: "a", payload: 3 });

      expect(second).toEqual({ id: first.id, created: false });
      expect(other.created).toBe(true);
      expect(rows(storage)).toHaveLength(2);
      const payload = storage.sql
        .exec<{ payload: string }>("SELECT payload FROM inbox_events WHERE id = ?", first.id)
        .one().payload;
      expect(payload).toBe("1");
    });
  });
});

describe("受信箱の処理", () => {
  it("未処理 → 処理中 → 完了 と進み、中身を処理に渡す", async () => {
    quiet();
    await withInbox("lifecycle", async (context) => {
      const { storage } = context;
      enqueueEvent(storage, { type: "test.note", dedupeKey: "a", payload: { n: 1 } });
      const seen: unknown[] = [];
      const step = createInboxStep({
        "test.note": (event) => {
          seen.push({ payload: event.payload, attempts: event.attempts, during: rows(storage) });
        },
      });

      await step.run(context);

      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({
        payload: { n: 1 },
        attempts: 1,
        during: [{ status: "processing" }],
      });
      expect(rows(storage)).toMatchObject([{ status: "done", attempts: 1, lease_until: null }]);

      // 完了した出来事は、次の巡回で処理しない。
      await step.run(context);
      expect(seen).toHaveLength(1);
    });
  });

  it("巡回が並行に 2 本走っても、出来事 1 件は 1 回だけ処理される", async () => {
    quiet();
    await withInbox("concurrent", async (context) => {
      const { storage } = context;
      enqueueEvent(storage, { type: "test.slow", dedupeKey: "a", payload: null });
      enqueueEvent(storage, { type: "test.slow", dedupeKey: "b", payload: null });
      const { opened, open } = gate();
      const calls: number[] = [];
      const step = createInboxStep({
        "test.slow": async (event) => {
          calls.push(event.id);
          await opened;
        },
      });

      // 1 本目が await で止まっている間に、2 本目が始まる。
      const first = step.run(context);
      const second = step.run(context);
      await Promise.resolve();
      expect(rows(storage).map((row) => row.status)).toEqual(["processing", "processing"]);

      open();
      await Promise.all([first, second]);

      expect(calls).toEqual([1, 2]);
      expect(rows(storage)).toMatchObject([
        { status: "done", attempts: 1 },
        { status: "done", attempts: 1 },
      ]);
    });
  });

  it("並行するもう 1 本が先に終えた出来事を、あとから来た巡回は処理し直さない", async () => {
    quiet();
    await withInbox("concurrent-done", async (context) => {
      const { storage } = context;
      enqueueEvent(storage, { type: "test.slow", dedupeKey: "a", payload: null });
      enqueueEvent(storage, { type: "test.note", dedupeKey: "b", payload: null });
      const { opened, open } = gate();
      const calls: number[] = [];
      const step = createInboxStep({
        "test.slow": async (event) => {
          calls.push(event.id);
          await opened;
        },
        "test.note": (event) => void calls.push(event.id),
      });

      // 1 本目は 1 件目で止まる。2 本目は 1 件目を飛ばし、2 件目を終える。
      const first = step.run(context);
      await step.run(context);
      expect(rows(storage).map((row) => row.status)).toEqual(["processing", "done"]);

      // 1 本目が 2 件目に来たとき、もう「完了」なので取れない。
      open();
      await first;

      expect(calls).toEqual([1, 2]);
      expect(rows(storage)).toMatchObject([
        { status: "done", attempts: 1 },
        { status: "done", attempts: 1 },
      ]);
    });
  });

  it("Agent の patrol() を並行に 2 回呼んでも、出来事 1 件は 1 回だけ処理される", async () => {
    quiet();
    const { opened, open } = gate();
    let calls = 0;
    // 本物の一覧に、テスト用の種類を一時的に足す。
    inboxHandlers["test.wired"] = async () => {
      calls += 1;
      await opened;
    };
    try {
      await withInbox("wired", async ({ storage }, instance) => {
        enqueueEvent(storage, { type: "test.wired", dedupeKey: "a", payload: null });

        const first = instance.patrol();
        const second = instance.patrol();
        await Promise.resolve();
        open();
        await Promise.all([first, second]);

        expect(calls).toBe(1);
        expect(rows(storage)).toMatchObject([{ status: "done", attempts: 1 }]);
      });
    } finally {
      delete inboxHandlers["test.wired"];
    }
  });

  it("処理が期限より長引いても、動いている間は次の巡回が取り直さない", async () => {
    quiet();
    await withInbox("overrun", async (context) => {
      const { storage } = context;
      enqueueEvent(storage, { type: "test.slow", dedupeKey: "a", payload: null });
      const { opened, open } = gate();
      let calls = 0;
      const step = createInboxStep({
        "test.slow": async () => {
          calls += 1;
          await opened;
        },
      });

      const first = step.run(context);
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(Date.now() + inboxConfig.leaseMs + 1000);
      await step.run(context);
      expect(calls).toBe(1);

      open();
      await first;
      expect(rows(storage)).toMatchObject([{ status: "done", attempts: 1 }]);
    });
  });

  it("処理中に落ちた出来事は、期限が過ぎたら次の巡回で再開される", async () => {
    quiet();
    await withInbox("crash", async (context) => {
      const { storage } = context;
      const { id } = enqueueEvent(storage, { type: "test.note", dedupeKey: "a", payload: null });
      // 処理中のまま isolate が落ちた状態を作る（「処理中」と期限だけが SQLite に残る）。
      const claimed = claimEvent(storage.sql, id, Date.now(), inboxConfig.leaseMs, 3);
      expect(claimed.kind).toBe("claimed");
      const attempts: number[] = [];
      const step = createInboxStep({ "test.note": (event) => void attempts.push(event.attempts) });

      // 期限の前は拾わない。
      await step.run(context);
      expect(attempts).toEqual([]);
      expect(rows(storage)).toMatchObject([{ status: "processing", attempts: 1 }]);

      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(Date.now() + inboxConfig.leaseMs + 1000);
      await step.run(context);

      expect(attempts).toEqual([2]);
      expect(rows(storage)).toMatchObject([{ status: "done", attempts: 2 }]);
    });
  });

  it("取り直された出来事の古い結果は書かれない", async () => {
    await withInbox("fencing", ({ storage }) => {
      const { id } = enqueueEvent(storage, { type: "test.note", dedupeKey: "a", payload: null });
      const now = Date.now();
      const first = claimEvent(storage.sql, id, now, 1000, 3);
      const second = claimEvent(storage.sql, id, now + 2000, 1000, 3);
      if (first.kind !== "claimed" || second.kind !== "claimed") throw new Error("claim できない");
      // 期限の前は、ほかの巡回は取れない。
      expect(claimEvent(storage.sql, id, now + 2500, 1000, 3)).toEqual({ kind: "taken" });

      expect(finishEvent(storage.sql, first.event, "done", now + 2600)).toBe(false);
      expect(rows(storage)).toMatchObject([{ status: "processing", attempts: 2 }]);
      expect(finishEvent(storage.sql, second.event, "done", now + 2700)).toBe(true);
      expect(rows(storage)).toMatchObject([{ status: "done", attempts: 2 }]);
    });
  });

  it("決めた回数だけ失敗した出来事は「失敗」で止まり、ほかを妨げない", async () => {
    quiet();
    await withInbox("fail", async (context) => {
      const { storage } = context;
      enqueueEvent(storage, { type: "test.broken", dedupeKey: "a", payload: null });
      enqueueEvent(storage, { type: "test.note", dedupeKey: "b", payload: null });
      let broken = 0;
      let ok = 0;
      const step = createInboxStep(
        {
          "test.broken": () => {
            broken += 1;
            throw new RangeError("boom");
          },
          "test.note": () => void (ok += 1),
        },
        config({ maxAttempts: 2 }),
      );

      await step.run(context);
      // 1 回目の失敗は「未処理」に戻る。後ろの出来事は同じ巡回で処理される。
      expect(rows(storage)).toMatchObject([
        { status: "pending", attempts: 1, last_error: "RangeError" },
        { status: "done", attempts: 1 },
      ]);

      await step.run(context);
      expect(rows(storage)).toMatchObject([
        { status: "failed", attempts: 2, last_error: "RangeError", lease_until: null },
        { status: "done" },
      ]);

      // 「失敗」は、もう拾わない。
      await step.run(context);
      expect(broken).toBe(2);
      expect(ok).toBe(1);
    });
  });

  it("処理中に落ち続けた出来事も、決めた回数で「失敗」になる", async () => {
    quiet();
    await withInbox("crash-loop", async (context) => {
      const { storage } = context;
      const { id } = enqueueEvent(storage, { type: "test.note", dedupeKey: "a", payload: null });
      const now = Date.now();
      claimEvent(storage.sql, id, now, 1000, 2);
      claimEvent(storage.sql, id, now + 2000, 1000, 2);
      let calls = 0;
      const step = createInboxStep(
        { "test.note": () => void (calls += 1) },
        config({ maxAttempts: 2 }),
      );

      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(now + 10_000);
      await step.run(context);

      expect(calls).toBe(0);
      expect(rows(storage)).toMatchObject([
        { status: "failed", attempts: 2, last_error: "AttemptsExhausted" },
      ]);
    });
  });

  it("1 回の巡回で処理する件数は上限まで。残りは次の巡回で処理する", async () => {
    quiet();
    await withInbox("limit", async (context) => {
      const { storage } = context;
      for (const key of ["a", "b", "c"]) {
        enqueueEvent(storage, { type: "test.note", dedupeKey: key, payload: null });
      }
      const step = createInboxStep({ "test.note": () => {} }, config({ maxEventsPerRun: 2 }));

      await step.run(context);
      expect(rows(storage).map((row) => row.status)).toEqual(["done", "done", "pending"]);

      await step.run(context);
      expect(rows(storage).map((row) => row.status)).toEqual(["done", "done", "done"]);
    });
  });

  it("時間の上限を過ぎたら、次の出来事を始めない", async () => {
    quiet();
    await withInbox("budget", async (context) => {
      const { storage } = context;
      enqueueEvent(storage, { type: "test.note", dedupeKey: "a", payload: null });
      enqueueEvent(storage, { type: "test.note", dedupeKey: "b", payload: null });
      vi.useFakeTimers({ toFake: ["Date"] });
      const step = createInboxStep(
        { "test.note": () => void vi.setSystemTime(Date.now() + 1500) },
        config({ timeBudgetMs: 1000 }),
      );

      await step.run(context);

      expect(rows(storage).map((row) => row.status)).toEqual(["done", "pending"]);
    });
  });

  it("処理を登録していない種類は、未処理のまま残り、ほかを妨げない", async () => {
    quiet();
    await withInbox("unknown", async (context) => {
      const { storage } = context;
      enqueueEvent(storage, { type: "test.unknown", dedupeKey: "a", payload: null });
      enqueueEvent(storage, { type: "test.note", dedupeKey: "b", payload: null });
      const step = createInboxStep({ "test.note": () => {} }, config({ maxEventsPerRun: 1 }));

      await step.run(context);

      expect(rows(storage)).toMatchObject([
        { status: "pending", attempts: 0 },
        { status: "done", attempts: 1 },
      ]);
    });
  });

  it("完了が多数溜まっても、巡回が読む行数は増えない", async () => {
    quiet();
    await withInbox("rows-read", async (context) => {
      const { storage } = context;
      for (let index = 0; index < 500; index += 1) {
        enqueueEvent(storage, { type: "test.note", dedupeKey: `done-${index}`, payload: null });
      }
      storage.sql.exec("UPDATE inbox_events SET status = 'done'");
      storage.sql.exec("UPDATE inbox_events SET status = 'failed' WHERE id % 10 = 0");
      const types = ["test.note", "test.other"];

      const plan = storage.sql
        .exec<{ detail: string }>(
          `EXPLAIN QUERY PLAN ${runnableQuery(types.length)}`,
          Date.now(),
          ...types,
          20,
        )
        .toArray()
        .map((row) => row.detail);
      expect(plan).toHaveLength(1);
      expect(plan[0]).toContain("inbox_events_open");

      // 未処理が無ければ、完了・失敗の 500 件を読まない（実測 1 行）。
      const empty = measureRunnable(storage, types);
      expect(empty.found).toBe(0);
      expect(empty.rowsRead).toBeLessThanOrEqual(1);

      // 未処理が 2 件なら、読むのはその分だけ（実測 2 行）。
      enqueueEvent(storage, { type: "test.note", dedupeKey: "open-1", payload: null });
      enqueueEvent(storage, { type: "test.note", dedupeKey: "open-2", payload: null });
      const two = measureRunnable(storage, types);
      expect(two.found).toBe(2);
      expect(two.rowsRead).toBeLessThanOrEqual(2);

      // 巡回 1 回でも、完了・失敗の 500 件は読まない。
      let handled = 0;
      await createInboxStep({ "test.note": () => void (handled += 1) }).run(context);
      expect(handled).toBe(2);
    });
  });

  it("例外の name が識別子の形でなければ、ログと last_error には Error とだけ出す", async () => {
    const log = quiet();
    await withInbox("error-name", async (context) => {
      const { storage } = context;
      enqueueEvent(storage, { type: "test.broken", dedupeKey: "a", payload: null });
      const step = createInboxStep({
        "test.broken": () => {
          const error = new Error("boom");
          error.name = "架空の予定 secret-4 を含む name";
          throw error;
        },
      });

      await step.run(context);

      expect(rows(storage)).toMatchObject([{ status: "pending", last_error: "Error" }]);
      expect(log.mock.calls.map((call) => String(call[0])).join("\n")).not.toContain("secret");
    });
  });

  it("ログには ID・種類・状態・例外の種類だけを出す", async () => {
    const log = quiet();
    await withInbox("log", async (context) => {
      const { storage } = context;
      const { id } = enqueueEvent(storage, {
        type: "test.broken",
        dedupeKey: "key-secret-1",
        payload: { title: "架空の予定 secret-2" },
      });
      const handlers: InboxHandlers = {
        "test.broken": () => {
          throw new TypeError("架空の本文 secret-3");
        },
      };

      await createInboxStep(handlers).run(context);

      const lines = log.mock.calls.map((call) => String(call[0]));
      expect(lines.map((line) => JSON.parse(line) as unknown)).toEqual([
        {
          event: "inbox_event",
          id,
          type: "test.broken",
          status: "pending",
          attempts: 1,
          error: "TypeError",
        },
        {
          event: "inbox",
          picked: 1,
          done: 0,
          retry: 1,
          deferred: 0,
          failed: 0,
          skipped: 0,
          durationMs: expect.any(Number),
        },
      ]);
      expect(lines.join("\n")).not.toContain("secret");
    });
  });
});

describe("回数に数えずに次の巡回へ回す（ISH-327）", () => {
  const FAR = Date.now() + 7 * 24 * 60 * 60_000;

  it("InboxDeferError は回数に数えず、上限の回数を超えても「未処理」のまま。直れば完了する", async () => {
    const log = quiet();
    await withInbox("defer", async (context) => {
      const { storage } = context;
      enqueueEvent(storage, { type: "test.note", dedupeKey: "a", payload: null });
      let down = true;
      let calls = 0;
      const step = createInboxStep(
        {
          "test.note": () => {
            calls += 1;
            if (down) throw new InboxDeferError("Test_unavailable", FAR);
          },
        },
        config({ maxAttempts: 2 }),
      );

      for (let round = 0; round < 5; round += 1) await step.run(context);
      expect(calls).toBe(5);
      expect(rows(storage)).toMatchObject([
        { status: "pending", attempts: 0, lease_until: null, last_error: "Test_unavailable" },
      ]);
      const lines = log.mock.calls.map((call) => JSON.parse(String(call[0])));
      expect(lines.filter((line) => line.event === "inbox_event").at(-1)).toEqual({
        event: "inbox_event",
        id: 1,
        type: "test.note",
        status: "deferred",
        attempts: 0,
        error: "Test_unavailable",
      });
      expect(lines.filter((line) => line.event === "inbox").at(-1)).toMatchObject({
        deferred: 1,
        retry: 0,
        failed: 0,
      });

      down = false;
      await step.run(context);
      expect(rows(storage)).toMatchObject([{ status: "done", attempts: 1, last_error: null }]);
    });
  });

  it("ふつうの例外は、回したあとでも今までどおり回数に数える", async () => {
    quiet();
    await withInbox("defer-then-fail", async (context) => {
      const { storage } = context;
      enqueueEvent(storage, { type: "test.note", dedupeKey: "a", payload: null });
      let defer = true;
      const step = createInboxStep(
        {
          "test.note": () => {
            if (defer) throw new InboxDeferError("Test_unavailable", FAR);
            throw new RangeError("boom");
          },
        },
        config({ maxAttempts: 2 }),
      );

      await step.run(context);
      await step.run(context);
      defer = false;
      await step.run(context);
      expect(rows(storage)).toMatchObject([{ status: "pending", attempts: 1 }]);
      await step.run(context);
      expect(rows(storage)).toMatchObject([
        { status: "failed", attempts: 2, last_error: "RangeError" },
      ]);
    });
  });

  it("期限を過ぎた出来事は、処理を呼ばずに「失敗」にする", async () => {
    quiet();
    await withInbox("defer-expired", async (context) => {
      const { storage } = context;
      enqueueEvent(storage, { type: "test.note", dedupeKey: "a", payload: null });
      const now = Date.now();
      let calls = 0;
      const step = createInboxStep({
        "test.note": () => {
          calls += 1;
          throw new InboxDeferError("Test_unavailable", now + 60_000);
        },
      });

      await step.run(context);
      expect(rows(storage)).toMatchObject([{ status: "pending", attempts: 0 }]);

      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(now + 60_000);
      await step.run(context);

      expect(calls).toBe(1);
      expect(rows(storage)).toMatchObject([
        { status: "failed", attempts: 0, lease_until: null, last_error: "DeferExpired" },
      ]);
    });
  });

  it("投げた時点で期限を過ぎていたら、回さずに「失敗」にする", async () => {
    quiet();
    await withInbox("defer-past", async (context) => {
      const { storage } = context;
      enqueueEvent(storage, { type: "test.note", dedupeKey: "a", payload: null });
      const step = createInboxStep({
        "test.note": () => {
          throw new InboxDeferError("Test_unavailable", Date.now() - 1);
        },
      });

      await step.run(context);

      expect(rows(storage)).toMatchObject([
        { status: "failed", attempts: 1, last_error: "DeferExpired" },
      ]);
    });
  });

  it("回した出来事が件数の上限を埋めても、あとから入った出来事は同じ巡回で処理される", async () => {
    quiet();
    await withInbox("defer-order", async (context) => {
      const { storage } = context;
      for (let index = 0; index < 4; index += 1) {
        enqueueEvent(storage, { type: "test.wait", dedupeKey: `w${index}`, payload: null });
      }
      let notes = 0;
      const step = createInboxStep(
        {
          "test.wait": () => {
            throw new InboxDeferError("Test_unavailable", FAR);
          },
          "test.note": () => void (notes += 1),
        },
        config({ maxEventsPerRun: 2 }),
      );
      await step.run(context);
      await step.run(context);
      enqueueEvent(storage, { type: "test.note", dedupeKey: "n", payload: null });

      await step.run(context);

      expect(notes).toBe(1);
      expect(rows(storage).map((row) => row.status)).toEqual([
        "pending",
        "pending",
        "pending",
        "pending",
        "done",
      ]);
    });
  });
});

describe("試して回した出来事は、回した列の後ろへ並べ直す（ISH-332）", () => {
  const FAR = Date.now() + 7 * 24 * 60 * 60_000;

  it("tried の出来事は後ろへ回る。試さずに回した出来事と、回していない出来事の順は変わらない", async () => {
    quiet();
    await withInbox("defer-tried", async (context) => {
      const { storage } = context;
      for (const key of ["a", "b", "c"]) {
        enqueueEvent(storage, { type: "test.wait", dedupeKey: key, payload: null });
      }
      const order: string[] = [];
      let waits = 0;
      const step = createInboxStep({
        "test.wait": (event) => {
          order.push(event.dedupeKey);
          waits += 1;
          // 巡回ごとに、最初の 1 件だけが「試して回した」。
          throw new InboxDeferError("Test_unavailable", FAR, { tried: waits % 3 === 1 });
        },
        "test.note": (event) => void order.push(event.dedupeKey),
      });

      await step.run(context);
      await step.run(context);
      enqueueEvent(storage, { type: "test.note", dedupeKey: "new", payload: null });
      await step.run(context);
      await step.run(context);

      expect(order).toEqual(
        [
          ["a", "b", "c"],
          ["b", "c", "a"],
          // 回していない出来事が先。
          ["new", "c", "a", "b"],
          // 最後に試した出来事（c）が、いちばん後ろ。
          ["a", "b", "c"],
        ].flat(),
      );
      expect(rows(storage).map((row) => [row.status, row.attempts])).toEqual([
        ["pending", 0],
        ["pending", 0],
        ["pending", 0],
        ["done", 1],
      ]);
    });
  });

  it("並びは索引のとおりで、並べ替えは起きない", async () => {
    quiet();
    await withInbox("defer-tried-plan", ({ storage }) => {
      const sql = storage.sql;
      for (const key of ["a", "b", "c", "d"]) {
        enqueueEvent(storage, { type: "test.note", dedupeKey: key, payload: null });
      }
      const now = Date.now();
      const defer = (id: number, tried: boolean) => {
        const claim = claimEvent(sql, id, now, 60_000, 3);
        if (claim.kind !== "claimed") throw new Error("unreachable");
        expect(deferEvent(sql, claim.event, now, FAR, "Test_unavailable", tried)).toBe("deferred");
      };
      defer(1, true);
      defer(1, true);
      defer(2, true);
      defer(3, false);

      expect(listRunnable(sql, ["test.note"], now, 20).map((row) => row.id)).toEqual([4, 3, 1, 2]);
      const plan = sql
        .exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${runnableQuery(1)}`, now, "test.note", 20)
        .toArray()
        .map((row) => row.detail);
      expect(plan).toHaveLength(1);
      expect(plan[0]).toContain("inbox_events_open");
      expect(
        sql
          .exec<{ id: number; defer_seq: number }>("SELECT id, defer_seq FROM inbox_events")
          .toArray(),
      ).toEqual([
        { id: 1, defer_seq: 2 },
        { id: 2, defer_seq: 3 },
        { id: 3, defer_seq: 0 },
        { id: 4, defer_seq: 0 },
      ]);
    });
  });

  it("最大値は索引の後ろから 1 行だけ読んで取る。開いている出来事が多くても、読む行数は増えない", async () => {
    quiet();
    await withInbox("defer-seq-max", ({ storage }) => {
      const sql = storage.sql;
      const now = Date.now();
      const maxSeq = () => {
        const cursor = sql.exec<{ defer_seq: number }>(MAX_DEFER_SEQ_QUERY);
        const found = cursor.toArray()[0]?.defer_seq;
        return { found, rowsRead: cursor.rowsRead };
      };
      // 回した出来事が無ければ、行を返さない。回していない出来事は読まない。
      for (let index = 0; index < 30; index += 1) {
        enqueueEvent(storage, { type: "test.note", dedupeKey: `new-${index}`, payload: null });
      }
      expect(maxSeq().found).toBeUndefined();

      const defer = (id: number, tried: boolean) => {
        const claim = claimEvent(sql, id, now, 60_000, 3);
        if (claim.kind !== "claimed") throw new Error("unreachable");
        const cursorBefore = maxSeq().found ?? 0;
        expect(deferEvent(sql, claim.event, now, FAR, "Test_unavailable", tried)).toBe("deferred");
        return cursorBefore;
      };
      for (let id = 1; id <= 20; id += 1) defer(id, id % 2 === 0);
      // 済んだ出来事の値は見ない（開いている出来事の最大値 + 1）。
      const plan = sql
        .exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${MAX_DEFER_SEQ_QUERY}`)
        .toArray()
        .map((row) => row.detail);
      expect(plan).toHaveLength(1);
      expect(plan[0]).toContain("inbox_events_open");
      expect(maxSeq()).toEqual({ found: 10, rowsRead: 1 });

      // 同じ出来事を続けて試しても、ほかの出来事を試しても、値は毎回いちばん大きくなる（重ならない）。
      expect(defer(2, true)).toBe(10);
      expect(defer(1, true)).toBe(11);
      expect(defer(2, true)).toBe(12);
      const seqs = sql
        .exec<{ defer_seq: number }>(
          "SELECT defer_seq FROM inbox_events WHERE defer_seq > 0 ORDER BY defer_seq",
        )
        .toArray()
        .map((row) => row.defer_seq);
      expect(new Set(seqs).size).toBe(seqs.length);
      expect(seqs.at(-1)).toBe(13);

      // 回した出来事がすべて済めば、最大値は残らない（値は増え続けない）。
      sql.exec("UPDATE inbox_events SET status = 'done' WHERE defer_until IS NOT NULL");
      expect(maxSeq().found).toBeUndefined();
    });
  });
});

describe("巡回の context（llmUnavailable の印）", () => {
  it("同じ context で 2 回 run しても、処理が書いた印は次の回に残らない", async () => {
    quiet();
    await withInbox("context-copy", async (context) => {
      const { storage } = context;
      enqueueEvent(storage, { type: "test.note", dedupeKey: "a", payload: null });
      enqueueEvent(storage, { type: "test.note", dedupeKey: "b", payload: null });
      const seen: (boolean | undefined)[] = [];
      const step = createInboxStep({
        "test.note": (_event, handlerContext) => {
          seen.push(handlerContext.llmUnavailable);
          handlerContext.llmUnavailable = true;
        },
      });

      await step.run(context);
      enqueueEvent(storage, { type: "test.note", dedupeKey: "c", payload: null });
      await step.run(context);

      // 1 回の run の中では、前の出来事の印が次の出来事に見える。次の run には持ち越さない。
      expect(seen).toEqual([undefined, true, undefined]);
      expect(context.llmUnavailable).toBeUndefined();
    });
  });
});

describe("マイグレーション 0009（行が入った DB に当てる）", () => {
  it("0009 は 9 番目。未処理・処理中・完了・失敗の行を残したまま、列と索引を足す", async () => {
    expect(migrations[8]).toBe(m0009);
    expect(m0009.id).toBe(9);
    await withInbox("migration-0009", ({ storage }) => {
      const sql = storage.sql;
      // 0008 までの形に戻す（0002 が作った索引と、defer_until・defer_seq の無い表）。
      sql.exec("DROP INDEX inbox_events_open");
      sql.exec("ALTER TABLE inbox_events DROP COLUMN defer_until");
      sql.exec("ALTER TABLE inbox_events DROP COLUMN defer_seq");
      sql.exec(
        "CREATE INDEX inbox_events_open ON inbox_events (id) WHERE status IN ('pending', 'processing')",
      );
      const now = Date.now();
      const insert = (
        key: string,
        status: string,
        attempts: number,
        leaseUntil: number | null,
        lastError: string | null,
      ) =>
        sql.exec(
          `INSERT INTO inbox_events
             (type, dedupe_key, payload, status, attempts, lease_until, last_error, created_at, updated_at)
           VALUES ('test.note', ?, '{"n":1}', ?, ?, ?, ?, '2027-01-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z')`,
          key,
          status,
          attempts,
          leaseUntil,
          lastError,
        );
      insert("done", "done", 1, null, null);
      insert("pending", "pending", 1, null, "TypeError");
      insert("failed", "failed", 3, null, "TypeError");
      insert("processing-expired", "processing", 1, now - 1, null);
      insert("processing-live", "processing", 1, now + 60_000, null);
      const before = rows(storage);

      m0009.up(sql);

      // 行はそのまま。足した列は NULL（回していない出来事）。
      expect(rows(storage)).toEqual(before);
      expect(
        sql
          .exec<{ dedupe_key: string; payload: string; defer_until: number | null }>(
            "SELECT dedupe_key, payload, defer_until FROM inbox_events ORDER BY id",
          )
          .toArray(),
      ).toEqual(
        ["done", "pending", "failed", "processing-expired", "processing-live"].map((key) => ({
          dedupe_key: key,
          payload: '{"n":1}',
          defer_until: null,
        })),
      );
      const index = sql
        .exec<{ sql: string }>("SELECT sql FROM sqlite_master WHERE name = 'inbox_events_open'")
        .one().sql;
      expect(index).toContain("defer_until IS NOT NULL");

      // いまの問い合わせは 0012 の列と索引を使うので、0012 も当ててから読む。
      m0012.up(sql);

      // 作り直した索引で、開いている行だけを古い順に読める（完了・失敗は読まない）。
      const cursor = sql.exec<{ id: number }>(runnableQuery(1), now, "test.note", 20);
      const runnable = cursor.toArray().map((row) => row.id);
      expect(runnable).toEqual([before[1]!.id, before[3]!.id]);
      expect(cursor.rowsRead).toBe(3);

      // 当てたあとも、取る・終える・重複を除く、が動く。
      const claim = claimEvent(sql, before[1]!.id, now, 60_000, 3);
      expect(claim).toMatchObject({ kind: "claimed", event: { attempts: 2, payload: { n: 1 } } });
      if (claim.kind !== "claimed") throw new Error("unreachable");
      expect(finishEvent(sql, claim.event, "done", now, null)).toBe(true);
      expect(
        enqueueEvent(storage, { type: "test.note", dedupeKey: "failed", payload: null }),
      ).toEqual({ id: before[2]!.id, created: false });
    });
  });
});

describe("マイグレーション 0012（行が入った DB に当てる）", () => {
  it("0012 は 12 番目。回した行・回していない行を残したまま、列と索引を足す", async () => {
    expect(migrations[11]).toBe(m0012);
    expect(m0012.id).toBe(12);
    await withInbox("migration-0012", ({ storage }) => {
      const sql = storage.sql;
      // 0011 までの形に戻す（0009 が作った索引と、defer_seq の無い表）。
      sql.exec("DROP INDEX inbox_events_open");
      sql.exec("ALTER TABLE inbox_events DROP COLUMN defer_seq");
      sql.exec(
        `CREATE INDEX inbox_events_open ON inbox_events ((defer_until IS NOT NULL), id)
         WHERE status IN ('pending', 'processing')`,
      );
      const now = Date.now();
      const insert = (key: string, status: string, deferUntil: number | null) =>
        sql.exec(
          `INSERT INTO inbox_events
             (type, dedupe_key, payload, status, attempts, defer_until, created_at, updated_at)
           VALUES ('test.note', ?, '{"n":1}', ?, 0, ?, '2027-01-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z')`,
          key,
          status,
          deferUntil,
        );
      insert("deferred-1", "pending", now + 60_000);
      insert("done", "done", null);
      insert("deferred-2", "pending", now + 60_000);
      insert("pending", "pending", null);
      insert("failed", "failed", now - 1);
      const before = rows(storage);

      m0012.up(sql);

      // 行はそのまま。足した列は 0。
      expect(rows(storage)).toEqual(before);
      expect(
        sql
          .exec<{ defer_seq: number }>("SELECT defer_seq FROM inbox_events ORDER BY id")
          .toArray()
          .map((row) => row.defer_seq),
      ).toEqual([0, 0, 0, 0, 0]);
      const index = sql
        .exec<{ sql: string }>("SELECT sql FROM sqlite_master WHERE name = 'inbox_events_open'")
        .one().sql;
      expect(index).toContain("defer_seq");

      // 作り直した索引で、開いている行だけを、今までの順（回していない → 回した、古い順）に読める。
      const cursor = sql.exec<{ id: number }>(runnableQuery(1), now, "test.note", 20);
      expect(cursor.toArray().map((row) => row.id)).toEqual([
        before[3]!.id,
        before[0]!.id,
        before[2]!.id,
      ]);
      expect(cursor.rowsRead).toBe(3);

      // 当てたあとも、取る・回す・終える、が動く。
      const claim = claimEvent(sql, before[0]!.id, now, 60_000, 3);
      if (claim.kind !== "claimed") throw new Error("unreachable");
      expect(deferEvent(sql, claim.event, now, now + 60_000, "Test_unavailable", true)).toBe(
        "deferred",
      );
      expect(listRunnable(sql, ["test.note"], now, 20).map((row) => row.id)).toEqual([
        before[3]!.id,
        before[2]!.id,
        before[0]!.id,
      ]);
      const next = claimEvent(sql, before[2]!.id, now, 60_000, 3);
      if (next.kind !== "claimed") throw new Error("unreachable");
      expect(finishEvent(sql, next.event, "done", now, null)).toBe(true);
    });
  });
});
