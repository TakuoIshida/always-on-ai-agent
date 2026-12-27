import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type AdminEnv, adminRoutes, handleAdminRequest } from "../src/admin/routes";
import type { AlwaysOnAgent } from "../src/agent";
import worker from "../src/index";
import { logLines } from "./runlog-helpers";

afterEach(() => {
  vi.restoreAllMocks();
});

// 架空のトークン。
const TOKEN = "test-admin-token-0123456789";

/** 触ると例外になる Durable Object の namespace。「呼んでいない」ことを確かめるために使う。 */
const untouchable = new Proxy(
  {},
  {
    get() {
      throw new Error("Durable Object を呼んだ");
    },
  },
) as Env["AlwaysOnAgent"];

function envWith(token: string | undefined, namespace = untouchable): Env {
  return { ...env, AlwaysOnAgent: namespace, ADMIN_TOKEN: token } as Env;
}

function request(path: string, init: { method?: string; authorization?: string } = {}): Request {
  return new Request(`https://example.com${path}`, {
    method: init.method ?? "GET",
    headers: init.authorization === undefined ? {} : { Authorization: init.authorization },
  });
}

async function snapshot(response: Response) {
  return {
    status: response.status,
    headers: Object.fromEntries(response.headers),
    body: await response.text(),
  };
}

describe("GET /health", () => {
  it("認証なしで固定の応答を返し、Durable Object を呼ばない", async () => {
    const response = await worker.fetch(request("/health"), envWith(TOKEN));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  });
});

describe("管理用の受け口の認証", () => {
  it("ADMIN_TOKEN が未設定・空なら、何が来ても拒む", async () => {
    for (const token of [undefined, "", "   "]) {
      for (const authorization of [undefined, "Bearer ", "Bearer undefined", `Bearer ${TOKEN}`]) {
        const response = await worker.fetch(
          request("/admin/wake", { method: "POST", authorization }),
          envWith(token),
        );
        expect(response.status).toBe(401);
      }
    }
  });

  it("ADMIN_TOKEN の前後の空白・改行は落として比べる。送られてきた側は緩めない", async () => {
    const routes = { "GET /admin/ping": async () => Response.json({ ok: true }) };
    const status = async (token: string, authorization: string) =>
      (await handleAdminRequest(request("/admin/ping", { authorization }), envWith(token), routes))
        .status;

    // Secrets に貼るときに付きやすい、末尾の改行・前後の空白。
    for (const token of [`${TOKEN}\n`, `${TOKEN}\r\n`, `  ${TOKEN}  `, `\t${TOKEN}\n\n`]) {
      expect([token, await status(token, `Bearer ${TOKEN}`)]).toEqual([token, 200]);
      expect(await status(token, "Bearer wrong")).toBe(401);
      expect(await status(token, `Bearer ${TOKEN}x`)).toBe(401);
      expect(await status(token, `Bearer ${TOKEN.slice(0, -1)}`)).toBe(401);
    }
    // 送られてきた側: 余分な語が続くもの・途中に空白があるものは拒む。
    expect(await status(TOKEN, `Bearer ${TOKEN} extra`)).toBe(401);
    expect(await status(TOKEN, `Bearer ${TOKEN.slice(0, 5)} ${TOKEN.slice(5)}`)).toBe(401);
    // 途中に空白のある設定値は、どの要求とも一致しない（途中の空白は落とさない）。
    expect(await status("ab cd", "Bearer ab cd")).toBe(401);
    expect(await status("ab cd", "Bearer abcd")).toBe(401);
    expect(await status("ab cd", "Bearer ab")).toBe(401);
  });

  it("本番と同じ設定（Secret なし）の入口も拒む", async () => {
    const response = await exports.default.fetch("https://example.com/admin/status", {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    expect(response.status).toBe(401);
  });

  it("失敗の応答は理由によらず同じで、Durable Object を呼ばない", async () => {
    const cases: [Env, Request][] = [
      [envWith(undefined), request("/admin/wake", { method: "POST" })],
      [envWith(TOKEN), request("/admin/wake", { method: "POST" })],
      [envWith(TOKEN), request("/admin/wake", { method: "POST", authorization: "Bearer wrong" })],
      [envWith(TOKEN), request("/admin/wake", { method: "POST", authorization: `Basic ${TOKEN}` })],
      [envWith(TOKEN), request("/admin/wake", { method: "POST", authorization: TOKEN })],
      [
        envWith(TOKEN),
        request("/admin/wake", { method: "POST", authorization: `Bearer ${TOKEN}x` }),
      ],
      [envWith(TOKEN), request("/admin/no-such-path", { authorization: "Bearer wrong" })],
      [envWith(TOKEN), request("/admin")],
    ];
    const results = [];
    for (const [testEnv, testRequest] of cases) {
      results.push(await snapshot(await worker.fetch(testRequest, testEnv)));
    }
    for (const result of results) {
      expect(result).toEqual(results[0]);
      expect(result.status).toBe(401);
      expect(result.body).not.toContain(TOKEN);
    }
  });

  it("正しいトークンなら POST /admin/wake が Agent を起こす", async () => {
    const response = await worker.fetch(
      request("/admin/wake", { method: "POST", authorization: `Bearer ${TOKEN}` }),
      envWith(TOKEN, env.AlwaysOnAgent),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(response.headers.get("Cache-Control")).toBe("no-store");

    const stub = await getAgentByName(env.AlwaysOnAgent, "main");
    const schedules = await runInDurableObject(stub, (instance: AlwaysOnAgent) =>
      instance.listSchedules(),
    );
    expect(schedules).toHaveLength(1);
  });

  it("正しいトークンでも、無いパス・違うメソッドは 404", async () => {
    for (const testRequest of [
      request("/admin/wake", { authorization: `Bearer ${TOKEN}` }),
      request("/admin/no-such-path", { authorization: `Bearer ${TOKEN}` }),
      request("/admin/constructor", { authorization: `Bearer ${TOKEN}` }),
    ]) {
      const response = await worker.fetch(testRequest, envWith(TOKEN));
      expect(response.status).toBe(404);
    }
  });

  it("処理が例外を投げても、本文を応答にもログにも出さない", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const testEnv: AdminEnv = envWith(TOKEN);
    const response = await handleAdminRequest(
      request("/admin/status", { authorization: `Bearer ${TOKEN}` }),
      testEnv,
      {
        ...adminRoutes(testEnv),
        "GET /admin/status": async () => {
          throw new RangeError("架空の予定名「歯医者」 token=abc123");
        },
      },
    );
    expect(response.status).toBe(500);
    const body = await response.text();
    const logged = logLines(log).join("\n");
    expect(JSON.parse(body)).toEqual({ error: "internal" });
    expect(logged).toContain('"error":"RangeError"');
    for (const secret of ["歯医者", "abc123", TOKEN]) {
      expect(body).not.toContain(secret);
      expect(logged).not.toContain(secret);
    }
  });
});
