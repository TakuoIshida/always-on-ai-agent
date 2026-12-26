import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readCalendarConfig } from "../src/calendar/config";
import { inAgent } from "./runlog-helpers";

afterEach(() => {
  vi.restoreAllMocks();
});

/** テストで空にしておく Secrets（vitest.config.ts の miniflare.bindings）。 */
const BLANKED = [
  "GOOGLE_CLIENT_ID",
  "GOOGLE_CLIENT_SECRET",
  "GOOGLE_REFRESH_TOKEN",
  "OPENROUTER_API_KEY",
  "APPROVAL_SIGNING_KEY",
  "PUBLIC_BASE_URL",
] as const;

// `.dev.vars` に本物の Secrets があっても、テストが外へ接続しないことの守り。
describe("テストの Secrets", () => {
  it("Google と OpenRouter の Secrets は、テストの env では空", () => {
    const values = env as unknown as Record<string, unknown>;
    for (const name of BLANKED) {
      expect([name, values[name]]).toEqual([name, ""]);
    }
    expect(readCalendarConfig(env).kind).toBe("no_credentials");
  });

  it("Agent の中の env でも空で、素の巡回は fetch を呼ばない", async () => {
    await inAgent("test-secrets", async (_storage, instance) => {
      vi.spyOn(console, "log").mockImplementation(() => {});
      const fetchSpy = vi.spyOn(globalThis, "fetch");
      const values = (instance as unknown as { env: Record<string, unknown> }).env;
      for (const name of BLANKED) {
        expect([name, values[name]]).toEqual([name, ""]);
      }

      await instance.patrol();

      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });
});
