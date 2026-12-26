import { env, exports } from "cloudflare:workers";
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AlwaysOnAgent } from "../src/agent";
import { migrations } from "../src/db/migrations";
import { PATROL_INTERVAL_SECONDS } from "../src/patrol/run";
import { patrolSteps } from "../src/patrol/steps";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function snapshot(stub: DurableObjectStub<AlwaysOnAgent>) {
  return runInDurableObject(stub, async (instance: AlwaysOnAgent, state) => ({
    schedules: await instance.listSchedules(),
    applied: state.storage.sql
      .exec<{ id: number }>("SELECT id FROM schema_migrations ORDER BY id")
      .toArray()
      .map((row) => row.id),
  }));
}

function patrolLogs(spy: { mock: { calls: unknown[][] } }): Record<string, unknown>[] {
  return spy.mock.calls
    .map((call) => call[0])
    .filter((line): line is string => typeof line === "string" && line.startsWith("{"))
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((entry) => entry.event === "patrol");
}

describe("AlwaysOnAgent の起動", () => {
  it("最初の起動で、マイグレーションを流し、15 分ごとの巡回を 1 件だけ予約する", async () => {
    const stub = await getAgentByName(env.AlwaysOnAgent, "start-once");
    const { schedules, applied } = await snapshot(stub);

    expect(applied).toEqual(migrations.map((migration) => migration.id));
    expect(schedules).toHaveLength(1);
    expect(schedules[0]).toMatchObject({
      type: "interval",
      callback: "patrol",
      intervalSeconds: 900,
    });
    expect(PATROL_INTERVAL_SECONDS).toBe(900);
  });

  it("再起動しても、予約も適用記録も増えない", async () => {
    const stub = await getAgentByName(env.AlwaysOnAgent, "restart");
    const before = await snapshot(stub);

    await evictDurableObject(stub);
    const after = await snapshot(await getAgentByName(env.AlwaysOnAgent, "restart"));

    expect(after.schedules).toHaveLength(1);
    expect(after.schedules[0]?.id).toBe(before.schedules[0]?.id);
    expect(after.applied).toEqual(before.applied);
  });
});

describe("巡回", () => {
  it("実行のたびに、構造化ログを 1 行出す", async () => {
    const stub = await getAgentByName(env.AlwaysOnAgent, "patrol-log");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    await runInDurableObject(stub, async (instance: AlwaysOnAgent) => {
      await instance.patrol();
      await instance.patrol();
    });

    const lines = patrolLogs(log);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({ event: "patrol", steps: patrolSteps.length, failed: [] });
    expect(Number.isNaN(Date.parse(String(lines[0]?.at)))).toBe(false);
  });

  it("15 分たってアラームが鳴ると、巡回が 1 回動く", async () => {
    const stub = await getAgentByName(env.AlwaysOnAgent, "patrol-alarm");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    // 期限の前は動かない。
    await runDurableObjectAlarm(stub);
    expect(patrolLogs(log)).toHaveLength(0);

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + (PATROL_INTERVAL_SECONDS + 1) * 1000);
    await runDurableObjectAlarm(stub);
    expect(patrolLogs(log)).toHaveLength(1);
  });
});

describe("fetch", () => {
  it("GET /health は Agent を起こして ok を返す", async () => {
    const response = await exports.default.fetch("https://example.com/health");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });

    const { schedules } = await snapshot(await getAgentByName(env.AlwaysOnAgent, "main"));
    expect(schedules).toHaveLength(1);
  });

  it("ほかのパスは 404", async () => {
    const response = await exports.default.fetch("https://example.com/");
    expect(response.status).toBe(404);
  });
});
