import { env } from "cloudflare:workers";
import { evictDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import { afterEach, describe, expect, it, vi } from "vitest";
import { handleAdminRequest } from "../src/admin/routes";
import { migrations } from "../src/db/migrations";
import { migration } from "../src/db/migrations/0004_runlog";
import type { PatrolContext, PatrolStep } from "../src/patrol/run";
import { runlogAdminRoutes } from "../src/runlog/admin";
import { runlogConfig } from "../src/runlog/config";
import { isPaused, setPaused } from "../src/runlog/control";
import { neuronsPerCall, recordLlmCalls, summarizeLlmCalls } from "../src/runlog/llm";
import {
  finishRun,
  pruneRunlog,
  runRecordedPatrol,
  startRun,
  type StepRecord,
} from "../src/runlog/patrol";
import { buildStatus, type StatusReport } from "../src/runlog/status";
import { inAgent, logLines } from "./runlog-helpers";

afterEach(() => {
  vi.restoreAllMocks();
});

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
const NOW = Date.parse("2026-01-10T03:00:00.000Z");
const GEMMA = "@cf/google/gemma-4-26b-a4b-it";

type RunRow = {
  id: number;
  started_at: number;
  finished_at: number | null;
  outcome: string | null;
  steps: string | null;
};

function runs(sql: SqlStorage): RunRow[] {
  return sql.exec<RunRow>("SELECT * FROM patrol_runs ORDER BY id").toArray();
}

function context(storage: DurableObjectStorage, now = new Date()): PatrolContext {
  return { env, storage, now };
}

/** 終了まで書いた巡回を 1 行入れる。 */
function addRun(sql: SqlStorage, at: number, outcome: "ok" | "failed" = "ok"): void {
  const steps: StepRecord[] =
    outcome === "ok"
      ? [{ step: "inbox", status: "ok", durationMs: 1 }]
      : [{ step: "inbox", status: "failed", error: "TypeError", durationMs: 1 }];
  finishRun(sql, startRun(sql, at), at + 1000, outcome, steps);
}

describe("マイグレーション 0004", () => {
  it("番号は 4 で一覧に入っていて、起動すると 4 つの表ができ、停止中ではない", async () => {
    expect(migration.id).toBe(4);
    expect(migrations[3]).toBe(migration);
    await inAgent("runlog-migration", (storage) => {
      const tables = storage.sql
        .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
        .toArray()
        .map((row) => row.name);
      expect(tables).toEqual(
        expect.arrayContaining(["patrol_runs", "llm_calls", "control_state", "control_events"]),
      );
      expect(isPaused(storage.sql)).toBe(false);
    });
  });
});

describe("巡回の記録", () => {
  it("巡回 1 回につき 1 行、開始・終了・結果・step ごとの成否が残る", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    await inAgent("runlog-record", async (storage) => {
      const now = new Date();
      const steps: PatrolStep[] = [
        { name: "first", run: () => {} },
        {
          name: "broken",
          run: () => {
            throw new TypeError("boom");
          },
        },
        { name: "last", run: async () => {} },
      ];
      await runRecordedPatrol(context(storage, now), steps);
      await runRecordedPatrol(context(storage, now), [steps[0]!]);

      const rows = runs(storage.sql);
      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatchObject({ started_at: now.getTime(), outcome: "failed" });
      expect(rows[0]!.finished_at).toBeGreaterThanOrEqual(now.getTime());
      expect(JSON.parse(rows[0]!.steps!)).toMatchObject([
        { step: "first", status: "ok" },
        { step: "broken", status: "failed", error: "TypeError" },
        { step: "last", status: "ok" },
      ]);
      expect(rows[1]).toMatchObject({ outcome: "ok" });
    });
  });

  it("予定名・トークン・署名付き URL・例外の本文が、記録・ログ・status に出ない", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    // どれも架空の値。
    const secrets = [
      "架空の予定「歯医者の予約」",
      "ya29.fake-access-token",
      "https://storage.example.com/file?X-Amz-Signature=deadbeef",
    ];
    const report = await inAgent("runlog-no-leak", async (storage) => {
      const named = new Error(secrets.join(" / "));
      named.name = `${secrets[0]} ${secrets[1]}`;
      const steps: PatrolStep[] = [
        {
          name: "calendar",
          run: () => {
            throw new Error(secrets.join(" / "));
          },
        },
        {
          name: "judge",
          run: () => {
            throw named;
          },
        },
        {
          name: "string",
          run: () => {
            // Error でない値を投げる。
            throw secrets[2];
          },
        },
      ];
      await runRecordedPatrol(context(storage), steps);
      recordLlmCalls(
        storage.sql,
        [{ provider: secrets[1]!, model: secrets[2]!, failure: secrets[0]!, durationMs: 5 }],
        Date.now(),
      );

      const stored = JSON.stringify([
        runs(storage.sql),
        storage.sql.exec("SELECT * FROM llm_calls").toArray(),
      ]);
      expect(JSON.parse(runs(storage.sql)[0]!.steps!)).toMatchObject([
        { step: "calendar", status: "failed", error: "Error" },
        { step: "judge", status: "failed", error: "Error" },
        { step: "string", status: "failed", error: "unknown" },
      ]);
      return { stored, status: JSON.stringify(buildStatus(storage.sql, Date.now())) };
    });

    const logged = logLines(log).join("\n");
    expect(logged).toContain('"event":"patrol"');
    for (const secret of secrets) {
      expect(report.stored).not.toContain(secret);
      expect(report.status).not.toContain(secret);
      expect(logged).not.toContain(secret);
    }
    for (const text of [report.stored, report.status, logged]) {
      expect(text).not.toMatch(/歯医者|ya29|X-Amz-Signature|deadbeef/);
    }
  });

  it("並行に 2 本走っても、それぞれ別の行に結果が残る", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    await inAgent("runlog-parallel", async (storage) => {
      const waiters: (() => void)[] = [];
      const gate = new Promise<void>((resolve) => {
        waiters.push(resolve);
      });
      let entered = 0;
      const slow: PatrolStep = {
        name: "slow",
        async run() {
          entered += 1;
          await gate;
        },
      };
      const failing: PatrolStep = {
        name: "slow",
        async run() {
          entered += 1;
          await gate;
          throw new RangeError("x");
        },
      };
      const first = runRecordedPatrol(context(storage), [slow]);
      const second = runRecordedPatrol(context(storage), [failing]);
      await vi.waitFor(() => expect(entered).toBe(2));
      // 2 本とも走っている間は、終了の無い行が 2 つ。
      expect(runs(storage.sql).map((row) => row.finished_at)).toEqual([null, null]);
      for (const release of waiters) release();
      await Promise.all([first, second]);

      const rows = runs(storage.sql);
      expect(rows.map((row) => row.outcome)).toEqual(["ok", "failed"]);
      expect(rows.every((row) => row.finished_at !== null)).toBe(true);
    });
  });

  it("途中で落ちた巡回（終了の無い行）は aborted と数え、動いている最中の行は running と数える", async () => {
    await inAgent("runlog-aborted", (storage) => {
      addRun(storage.sql, NOW - 60 * MINUTE);
      startRun(storage.sql, NOW - 45 * MINUTE); // 落ちた
      addRun(storage.sql, NOW - 30 * MINUTE);
      startRun(storage.sql, NOW - 1 * MINUTE); // いま動いている
      const { patrols } = buildStatus(storage.sql, NOW);
      expect(patrols).toMatchObject({ total: 4, ok: 2, failed: 0, aborted: 1, running: 1 });
      expect(patrols.successRate).toBeCloseTo(2 / 3, 3);
    });
  });

  it("保存期間より古い行を消す", async () => {
    await inAgent("runlog-prune", (storage) => {
      const old = NOW - runlogConfig.retentionMs - MINUTE;
      addRun(storage.sql, old);
      addRun(storage.sql, NOW - DAY);
      recordLlmCalls(
        storage.sql,
        [{ provider: "workers-ai", model: GEMMA, failure: null, durationMs: 1 }],
        old,
      );
      recordLlmCalls(
        storage.sql,
        [{ provider: "workers-ai", model: GEMMA, failure: null, durationMs: 1 }],
        NOW,
      );
      setPaused(storage.sql, true, old);
      setPaused(storage.sql, false, NOW);

      pruneRunlog(storage.sql, NOW);

      const count = (table: string) =>
        storage.sql.exec<{ n: number }>(`SELECT count(*) AS n FROM ${table}`).one().n;
      expect(count("patrol_runs")).toBe(1);
      expect(count("llm_calls")).toBe(1);
      expect(count("control_events")).toBe(1);
      expect(isPaused(storage.sql)).toBe(false);
    });
  });

  it("巡回のたびに古い行を消す", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    await inAgent("runlog-prune-on-run", async (storage) => {
      addRun(storage.sql, Date.now() - runlogConfig.retentionMs - MINUTE);
      await runRecordedPatrol(context(storage), []);
      expect(runs(storage.sql)).toHaveLength(1);
    });
  });
});

describe("成功率と空白時間", () => {
  it("直近 7 日の回数・成功率・いちばん長い空白を出す。8 日前の行は数えない", async () => {
    await inAgent("runlog-status", (storage) => {
      addRun(storage.sql, NOW - 8 * DAY);
      addRun(storage.sql, NOW - 3 * DAY);
      addRun(storage.sql, NOW - 3 * DAY + 15 * MINUTE, "failed");
      addRun(storage.sql, NOW - 3 * DAY + 30 * MINUTE);
      // ここから 100 分あく。
      addRun(storage.sql, NOW - 3 * DAY + 130 * MINUTE);
      addRun(storage.sql, NOW - 10 * MINUTE);

      const { patrols } = buildStatus(storage.sql, NOW);
      expect(patrols.window).toEqual({
        from: new Date(NOW - 7 * DAY).toISOString(),
        to: new Date(NOW).toISOString(),
      });
      expect(patrols).toMatchObject({ total: 5, ok: 4, failed: 1, aborted: 0, paused: 0 });
      expect(patrols.successRate).toBe(0.8);
      expect(patrols.failures).toEqual([{ step: "inbox", error: "TypeError", count: 1 }]);
      // 期間の始まり → 最初の巡回（4 日）がいちばん長い。
      expect(patrols.longestGap).toEqual({
        ms: 4 * DAY,
        minutes: 4 * 24 * 60,
        from: new Date(NOW - 7 * DAY).toISOString(),
        to: new Date(NOW - 3 * DAY).toISOString(),
      });
      expect(patrols.lastStartedAt).toBe(new Date(NOW - 10 * MINUTE).toISOString());
    });
  });

  it("記録を始めて 7 日たっていなければ、最初の記録から数える", async () => {
    await inAgent("runlog-status-young", (storage) => {
      addRun(storage.sql, NOW - 120 * MINUTE);
      addRun(storage.sql, NOW - 105 * MINUTE);
      // ここから 50 分あく。
      addRun(storage.sql, NOW - 55 * MINUTE);
      addRun(storage.sql, NOW - 40 * MINUTE);

      const { patrols } = buildStatus(storage.sql, NOW);
      expect(patrols.window.from).toBe(new Date(NOW - 120 * MINUTE).toISOString());
      expect(patrols.longestGap).toMatchObject({ ms: 50 * MINUTE, minutes: 50 });
    });
  });

  it("最後の巡回からいままでの空白も数える（止まったままなら伸び続ける）", async () => {
    await inAgent("runlog-status-tail", (storage) => {
      addRun(storage.sql, NOW - 200 * MINUTE);
      addRun(storage.sql, NOW - 185 * MINUTE);
      const { patrols } = buildStatus(storage.sql, NOW);
      expect(patrols.longestGap).toEqual({
        ms: 185 * MINUTE,
        minutes: 185,
        from: new Date(NOW - 185 * MINUTE).toISOString(),
        to: new Date(NOW).toISOString(),
      });
    });
  });

  it("記録が 1 件も無ければ、期間の全部が空白", async () => {
    await inAgent("runlog-status-empty", (storage) => {
      const { patrols } = buildStatus(storage.sql, NOW);
      expect(patrols).toMatchObject({ total: 0, successRate: null, lastStartedAt: null });
      expect(patrols.longestGap.ms).toBe(7 * DAY);
    });
  });
});

describe("停止スイッチ", () => {
  it("停止中は step を 1 つも呼ばず、「停止中」の行を残す。再開すると動く", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await inAgent("runlog-pause", async (storage) => {
      let called = 0;
      const step: PatrolStep = { name: "inbox", run: () => void (called += 1) };

      expect(setPaused(storage.sql, true, NOW)).toEqual({
        paused: true,
        changedAt: new Date(NOW).toISOString(),
      });
      await runRecordedPatrol(context(storage), [step]);
      await runRecordedPatrol(context(storage), [step]);
      expect(called).toBe(0);
      expect(runs(storage.sql).map((row) => row.outcome)).toEqual(["paused", "paused"]);
      expect(runs(storage.sql).every((row) => row.finished_at !== null)).toBe(true);

      setPaused(storage.sql, false, NOW + MINUTE);
      await runRecordedPatrol(context(storage), [step]);
      expect(called).toBe(1);
      expect(runs(storage.sql).map((row) => row.outcome)).toEqual(["paused", "paused", "ok"]);

      // 停止中の行は、空白にも成功率にも数えない。
      const { patrols, pause } = buildStatus(storage.sql, Date.now());
      expect(patrols).toMatchObject({ total: 3, ok: 1, paused: 2, successRate: 1 });
      expect(pause.paused).toBe(false);
    });
    const patrolLogs = logLines(log).filter((line) => line.includes('"event":"patrol"'));
    expect(JSON.parse(patrolLogs[0]!)).toMatchObject({ paused: true, steps: 0 });
  });

  it("停止と再開を記録する。同じ状態への要求は記録を増やさない", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await inAgent("runlog-control-events", (storage) => {
      setPaused(storage.sql, true, NOW);
      setPaused(storage.sql, true, NOW + 1);
      setPaused(storage.sql, false, NOW + 2);
      setPaused(storage.sql, false, NOW + 3);
      expect(buildStatus(storage.sql, NOW + 4).controlEvents).toEqual([
        { at: new Date(NOW + 2).toISOString(), action: "resume" },
        { at: new Date(NOW).toISOString(), action: "pause" },
      ]);
    });
    const control = logLines(log).filter((line) => line.includes('"event":"control"'));
    expect(control.map((line) => JSON.parse(line).action)).toEqual(["pause", "resume"]);
  });

  it("再起動しても停止のまま", async () => {
    await inAgent("runlog-pause-restart", (storage) => {
      setPaused(storage.sql, true, NOW);
    });
    await evictDurableObject(await getAgentByName(env.AlwaysOnAgent, "runlog-pause-restart"));
    await inAgent("runlog-pause-restart", (storage) => {
      expect(isPaused(storage.sql)).toBe(true);
    });
  });

  it("巡回の途中で停止されたら、残りの step を呼ばない", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    await inAgent("runlog-pause-midway", async (storage) => {
      const called: string[] = [];
      const steps: PatrolStep[] = [
        {
          name: "first",
          run: () => {
            called.push("first");
            setPaused(storage.sql, true, Date.now());
          },
        },
        { name: "second", run: () => void called.push("second") },
      ];
      await runRecordedPatrol(context(storage), steps);
      expect(called).toEqual(["first"]);
      const row = runs(storage.sql)[0]!;
      expect(row.outcome).toBe("paused");
      expect(JSON.parse(row.steps!)).toMatchObject([
        { step: "first", status: "ok" },
        { step: "second", status: "skipped" },
      ]);
    });
  });
});

describe("LLM の呼び出しの記録", () => {
  it("日本時間の 1 日ごと・提供元ごとに、回数・成功と失敗・無料枠に対する割合を出す", async () => {
    await inAgent("runlog-llm", (storage) => {
      const sql = storage.sql;
      // 2026-01-09 23:30 JST（= 14:30 UTC）と、2026-01-10 00:30 JST（= 15:30 UTC）。
      const yesterday = Date.parse("2026-01-09T14:30:00.000Z");
      const today = Date.parse("2026-01-09T15:30:00.000Z");
      const ok = { provider: "workers-ai", model: GEMMA, failure: null, durationMs: 800 };
      recordLlmCalls(sql, [ok], yesterday);
      for (let i = 0; i < 9; i += 1) recordLlmCalls(sql, [ok], today);
      // 上限到達で OpenRouter に切り替わった 1 回（generateJson の attempts の形）。
      recordLlmCalls(
        sql,
        [
          { provider: "workers-ai", model: GEMMA, failure: "rate_limit", durationMs: 120 },
          {
            provider: "openrouter",
            model: "google/gemma-4-26b-a4b-it:free",
            failure: null,
            durationMs: 900,
          },
        ],
        today,
      );
      // キーが無く、送らなかった 1 回。
      recordLlmCalls(
        sql,
        [
          {
            provider: "openrouter",
            model: "google/gemma-4-26b-a4b-it:free",
            failure: "not_configured",
            durationMs: 0,
          },
        ],
        today,
      );

      const days = summarizeLlmCalls(sql, NOW);
      expect(days.map((day) => day.day)).toEqual(["2026-01-10", "2026-01-09"]);

      const [workersAi, openrouter] = [days[0]!.providers[1]!, days[0]!.providers[0]!];
      expect(workersAi).toMatchObject({
        provider: "workers-ai",
        calls: 10,
        ok: 9,
        failed: 1,
        notSent: 0,
        failures: { rate_limit: 1 },
        models: [GEMMA],
      });
      // 10 回 × 26.36 Neurons。
      expect(workersAi.estimate).toEqual({
        unit: "neurons",
        used: 263.6,
        freeLimit: 10_000,
        ratio: 0.0264,
      });
      expect(openrouter).toMatchObject({
        provider: "openrouter",
        calls: 1,
        ok: 1,
        failed: 0,
        notSent: 1,
      });
      expect(openrouter.estimate).toEqual({
        unit: "requests",
        used: 1,
        freeLimit: 50,
        ratio: 0.02,
      });
      expect(days[1]!.providers).toMatchObject([{ provider: "workers-ai", calls: 1, ok: 1 }]);

      const row = sql
        .exec("SELECT provider, model, failure, duration_ms, day FROM llm_calls LIMIT 1")
        .one();
      expect(row).toEqual({
        provider: "workers-ai",
        model: GEMMA,
        failure: null,
        duration_ms: 800,
        day: "2026-01-09",
      });
    });
  });

  it("見積もりは決定事項の試算（1 万 Neurons で約 379 回）と合う", () => {
    const perCall = neuronsPerCall(GEMMA)!;
    expect(perCall).toBeCloseTo(26.36, 2);
    expect(Math.floor(10_000 / perCall)).toBe(379);
    expect(neuronsPerCall("@cf/unknown/model")).toBeNull();
  });

  it("単価を知らないモデルは、見積もりを出さない", async () => {
    await inAgent("runlog-llm-unknown", (storage) => {
      recordLlmCalls(
        storage.sql,
        [{ provider: "workers-ai", model: "@cf/unknown/model", failure: null, durationMs: 1 }],
        NOW,
      );
      const provider = summarizeLlmCalls(storage.sql, NOW)[0]!.providers[0]!;
      expect(provider.estimate).toEqual({
        unit: "neurons",
        used: null,
        freeLimit: 10_000,
        ratio: null,
      });
    });
  });

  it("集計に出すのは、今日を含む 7 日分", async () => {
    await inAgent("runlog-llm-window", (storage) => {
      const call = [{ provider: "workers-ai", model: GEMMA, failure: null, durationMs: 1 }];
      recordLlmCalls(storage.sql, call, NOW - 6 * DAY);
      recordLlmCalls(storage.sql, call, NOW - 7 * DAY);
      expect(summarizeLlmCalls(storage.sql, NOW).map((day) => day.day)).toEqual(["2026-01-04"]);
    });
  });
});

const runlogRoutes = (name: string) =>
  runlogAdminRoutes({
    status: () => inAgent(name, (storage) => buildStatus(storage.sql, Date.now())),
    setPaused: (paused) => inAgent(name, (storage) => setPaused(storage.sql, paused, Date.now())),
  });

describe("管理用の受け口（記録と停止）", () => {
  // 架空のトークン。
  const TOKEN = "test-admin-token-0123456789";
  const testEnv = { ...env, ADMIN_TOKEN: TOKEN } as Env;
  const call = (name: string, method: string, path: string, token = TOKEN) =>
    handleAdminRequest(
      new Request(`https://example.com${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}` },
      }),
      testEnv,
      runlogRoutes(name),
    );

  it("GET /admin/status 1 つで、成功率・空白時間・停止中かどうか・LLM の集計を返す", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    await inAgent("runlog-admin-status", async (storage) => {
      await runRecordedPatrol(context(storage), [{ name: "inbox", run: () => {} }]);
      recordLlmCalls(
        storage.sql,
        [{ provider: "workers-ai", model: GEMMA, failure: null, durationMs: 1 }],
        Date.now(),
      );
    });

    const response = await call("runlog-admin-status", "GET", "/admin/status");
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const body = (await response.json()) as StatusReport;
    expect(body.pause).toEqual({ paused: false, changedAt: null });
    expect(body.patrols).toMatchObject({ total: 1, ok: 1, successRate: 1 });
    expect(typeof body.patrols.longestGap.ms).toBe("number");
    expect(body.llm.days[0]!.providers[0]).toMatchObject({ provider: "workers-ai", calls: 1 });
  });

  it("POST /admin/pause と /admin/resume で切り替わり、status に出る", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const name = "runlog-admin-pause";
    const paused = await call(name, "POST", "/admin/pause");
    expect(paused.status).toBe(200);
    expect(await paused.json()).toMatchObject({ paused: true });
    expect(
      ((await (await call(name, "GET", "/admin/status")).json()) as StatusReport).pause.paused,
    ).toBe(true);
    await inAgent(name, (storage) => expect(isPaused(storage.sql)).toBe(true));

    const resumed = await call(name, "POST", "/admin/resume");
    expect(await resumed.json()).toMatchObject({ paused: false });
    await inAgent(name, (storage) => expect(isPaused(storage.sql)).toBe(false));
  });

  it("トークンが違えば、停止も status も拒む（状態は変わらない）", async () => {
    const name = "runlog-admin-denied";
    for (const [method, path] of [
      ["GET", "/admin/status"],
      ["POST", "/admin/pause"],
      ["GET", "/admin/pause"],
    ] as const) {
      const response = await call(name, method, path, "wrong");
      expect(response.status).toBe(401);
    }
    await inAgent(name, (storage) => expect(isPaused(storage.sql)).toBe(false));
  });
});
