import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AGENT_NAME } from "../src/agent";
import { calendarStep } from "../src/calendar";
import worker from "../src/index";
import { inboxStep } from "../src/inbox/step";
import { memoryStep } from "../src/memory";
import { outboxStep } from "../src/outbox/step";
import { patrolSteps } from "../src/patrol/steps";
import { reminderStep } from "../src/reminder";
import type { StatusReport } from "../src/runlog/status";
import { inAgent, resetAgentData } from "./runlog-helpers";

// Agent は本番と同じ名前の 1 つ。テストごとに表を空に戻すので、単独でも、どの順でも通る。
beforeEach(async () => {
  await inAgent(AGENT_NAME, resetAgentData);
});

afterEach(() => {
  vi.restoreAllMocks();
});

// 架空のトークン。
const TOKEN = "test-admin-token-0123456789";
const testEnv = { ...env, ADMIN_TOKEN: TOKEN } as Env;

function call(method: string, path: string, token: string | null = TOKEN): Promise<Response> {
  return worker.fetch(
    new Request(`https://example.com${path}`, {
      method,
      headers: token === null ? {} : { Authorization: `Bearer ${token}` },
    }),
    testEnv,
  );
}

async function status(): Promise<StatusReport> {
  const response = await call("GET", "/admin/status");
  expect(response.status).toBe(200);
  return response.json();
}

function patrolOnce(): Promise<void> {
  return inAgent(AGENT_NAME, (_storage, instance) => instance.patrol());
}

type RunRow = { finished_at: number | null; outcome: string | null; steps: string | null };

function runRows(): Promise<RunRow[]> {
  return inAgent(AGENT_NAME, (storage) =>
    storage.sql
      .exec<RunRow>("SELECT finished_at, outcome, steps FROM patrol_runs ORDER BY id")
      .toArray(),
  );
}

// Worker の入口 → Agent（名前は本番と同じ）まで通す。
describe("配線した状態（Worker の入口から）", () => {
  it("巡回 1 回が 1 行として残り、/admin/status の成功率に出る", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    expect(patrolSteps).toEqual([calendarStep, inboxStep, reminderStep, outboxStep, memoryStep]);
    // Google の Secrets は無い。カレンダーの step は Google を呼ばずに飛ばす。
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    await patrolOnce();

    const rows = await runRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.outcome).toBe("ok");
    expect(rows[0]!.finished_at).not.toBeNull();
    // main の step（受信箱・送信箱）を、そのまま包んで動かせている。
    expect(JSON.parse(rows[0]!.steps!)).toMatchObject([
      { step: "calendar", status: "ok" },
      { step: "inbox", status: "ok" },
      { step: "reminder", status: "ok" },
      { step: "outbox", status: "ok" },
      { step: "memory", status: "ok" },
    ]);
    expect(fetchSpy.mock.calls.map((args) => new Request(args[0]).url)).not.toEqual(
      expect.arrayContaining([expect.stringContaining("google")]),
    );

    const report = await status();
    expect(report.pause.paused).toBe(false);
    expect(report.patrols).toMatchObject({ total: 1, ok: 1, failed: 0, successRate: 1 });
  });

  it("停止 → 巡回しても step が呼ばれず「停止中」の行が残る → status に出る → 再開で戻る", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    await patrolOnce();
    const inbox = vi.spyOn(inboxStep, "run");
    const outbox = vi.spyOn(outboxStep, "run");
    const calendar = vi.spyOn(calendarStep, "run");

    const paused = await call("POST", "/admin/pause");
    expect(paused.status).toBe(200);
    expect(await paused.json()).toMatchObject({ paused: true });

    await patrolOnce();
    expect(inbox).not.toHaveBeenCalled();
    expect(outbox).not.toHaveBeenCalled();
    expect(calendar).not.toHaveBeenCalled();
    expect((await runRows()).map((row) => row.outcome)).toEqual(["ok", "paused"]);

    const whilePaused = await status();
    expect(whilePaused.pause.paused).toBe(true);
    expect(whilePaused.patrols).toMatchObject({ total: 2, ok: 1, paused: 1, successRate: 1 });
    expect(whilePaused.controlEvents.map((event) => event.action)).toEqual(["pause"]);

    const resumed = await call("POST", "/admin/resume");
    expect(await resumed.json()).toMatchObject({ paused: false });

    await patrolOnce();
    expect(inbox).toHaveBeenCalledTimes(1);
    expect(outbox).toHaveBeenCalledTimes(1);
    expect(calendar).toHaveBeenCalledTimes(1);
    expect((await runRows()).map((row) => row.outcome)).toEqual(["ok", "paused", "ok"]);

    const after = await status();
    expect(after.pause.paused).toBe(false);
    expect(after.patrols).toMatchObject({ total: 3, ok: 2, paused: 1, successRate: 1 });
    expect(after.controlEvents.map((event) => event.action)).toEqual(["resume", "pause"]);
  });

  it("失敗した step は、成功率と失敗の内訳に出る（本文は出ない）", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    await patrolOnce();
    vi.spyOn(outboxStep, "run").mockRejectedValue(new TypeError("架空の予定「歯医者」"));

    await patrolOnce();

    const response = await call("GET", "/admin/status");
    const text = await response.text();
    const report = JSON.parse(text) as StatusReport;
    expect(report.patrols).toMatchObject({ total: 2, ok: 1, failed: 1, successRate: 0.5 });
    expect(report.patrols.failures).toEqual([{ step: "outbox", error: "TypeError", count: 1 }]);
    expect(text).not.toContain("歯医者");
  });

  it("認証なし・違うトークンの /admin/* は、Durable Object を呼ばずに 401 になる", async () => {
    const get = vi.spyOn(env.AlwaysOnAgent, "get");
    const getByName = vi.spyOn(env.AlwaysOnAgent, "getByName");
    for (const [method, path] of [
      ["GET", "/admin/status"],
      ["POST", "/admin/pause"],
      ["POST", "/admin/resume"],
      ["POST", "/admin/wake"],
    ] as const) {
      for (const token of [null, "wrong"]) {
        const response = await call(method, path, token);
        expect(response.status).toBe(401);
        expect(await response.json()).toEqual({ error: "unauthorized" });
      }
    }
    expect(get).not.toHaveBeenCalled();
    expect(getByName).not.toHaveBeenCalled();

    // 状態も変わっていない。
    expect((await status()).pause.paused).toBe(false);
    expect(get.mock.calls.length + getByName.mock.calls.length).toBeGreaterThan(0);
  });
});
