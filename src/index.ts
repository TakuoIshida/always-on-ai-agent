import { getAgentByName } from "agents";
import { AGENT_NAME } from "./agent";

export { AlwaysOnAgent } from "./agent";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      // Agent を起こす。最初の 1 回で、マイグレーションと巡回の予約が行われる。
      await getAgentByName(env.AlwaysOnAgent, AGENT_NAME);
      return Response.json({ ok: true });
    }
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
