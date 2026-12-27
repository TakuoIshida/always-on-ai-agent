import { getAgentByName } from "agents";
import { AGENT_NAME } from "../agent";
import { safeErrorName } from "../inbox/step";
import { logEvent } from "../log";
import { memoryAdminRoutes } from "../memory/admin";
import { runlogAdminRoutes } from "../runlog/admin";
import { type AdminSecrets, isAuthorized } from "./auth";

/** 「メソッド パス」ごとの処理。例: `"GET /admin/status"`。 */
export type AdminRoutes = Readonly<Record<string, (request: Request) => Promise<Response>>>;

export type AdminEnv = Pick<Env, "AlwaysOnAgent"> & AdminSecrets;

const NO_STORE = { "Cache-Control": "no-store" };

export function isAdminPath(pathname: string): boolean {
  return pathname === "/admin" || pathname.startsWith("/admin/");
}

/**
 * 管理用の受け口。Worker の入口で認証し、通ったものだけが Agent（Durable Object）を呼ぶ。
 * 認証に失敗した要求は、理由にかかわらず同じ 401 を返す（パスが在るかどうかも答えない）。
 */
export async function handleAdminRequest(
  request: Request,
  env: AdminEnv,
  routes: AdminRoutes,
): Promise<Response> {
  if (!(await isAuthorized(request, env))) {
    return Response.json({ error: "unauthorized" }, { status: 401, headers: NO_STORE });
  }
  const key = `${request.method} ${new URL(request.url).pathname}`;
  const route = Object.hasOwn(routes, key) ? routes[key] : undefined;
  if (!route) {
    return Response.json({ error: "not_found" }, { status: 404, headers: NO_STORE });
  }
  try {
    const response = await route(request);
    return new Response(response.body, {
      status: response.status,
      headers: { ...Object.fromEntries(response.headers), ...NO_STORE },
    });
  } catch (error) {
    // 例外の本文は、応答にもログにも出さない。
    logEvent("admin_error", { route: key, error: safeErrorName(error) });
    return Response.json({ error: "internal" }, { status: 500, headers: NO_STORE });
  }
}

/** 管理用の受け口の一覧。足すときは、ここに 1 行足す。 */
export function adminRoutes(env: AdminEnv): AdminRoutes {
  const agent = () => getAgentByName(env.AlwaysOnAgent, AGENT_NAME);
  return {
    // Agent を起こす。最初の 1 回で、マイグレーションと巡回の予約が行われる。
    "POST /admin/wake": async () => {
      await agent();
      return Response.json({ ok: true });
    },
    ...runlogAdminRoutes({
      status: async () => (await agent()).adminStatus(),
      setPaused: async (paused) => (await agent()).adminSetPaused(paused),
    }),
    ...memoryAdminRoutes({
      getHistory: async (days) => (await agent()).adminHistory(days),
      getInstructions: async () => (await agent()).adminGetInstructions(),
      setInstructions: async (text) => (await agent()).adminSetInstructions(text),
    }),
  };
}
