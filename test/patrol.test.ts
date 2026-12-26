import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type PatrolContext, type PatrolStep, runPatrol } from "../src/patrol/run";

afterEach(() => {
  vi.restoreAllMocks();
});

// 巡回の処理は storage を使わないので、ここでは渡さない。
const context = { env, now: new Date("2026-01-01T00:00:00.000Z") } as PatrolContext;

describe("runPatrol", () => {
  it("処理を順に呼び、失敗した処理があっても残りを続けて、ログを 1 行出す", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const called: string[] = [];
    const steps: PatrolStep[] = [
      { name: "first", run: () => void called.push("first") },
      {
        name: "broken",
        run: () => {
          throw new TypeError("架空のトークン abc123 を含む文");
        },
      },
      { name: "last", run: async () => void called.push("last") },
    ];

    await runPatrol(context, steps);

    expect(called).toEqual(["first", "last"]);
    expect(log).toHaveBeenCalledTimes(1);
    const line = String(log.mock.calls[0]?.[0]);
    expect(JSON.parse(line)).toMatchObject({
      event: "patrol",
      at: "2026-01-01T00:00:00.000Z",
      steps: 3,
      failed: [{ step: "broken", error: "TypeError" }],
    });
    // 例外の本文はログに出さない（キー・トークンが混ざりうる）。
    expect(line).not.toContain("abc123");
  });
});
