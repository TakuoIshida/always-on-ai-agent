import { adminRoutes, handleAdminRequest, isAdminPath } from "./admin/routes";

export { AlwaysOnAgent } from "./agent";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      // 認証なし。Durable Object を呼ばず、固定の応答だけを返す。
      return Response.json({ ok: true });
    }
    if (isAdminPath(url.pathname)) {
      return handleAdminRequest(request, env, adminRoutes(env));
    }
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
