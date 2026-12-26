import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import type { AlwaysOnAgent } from "../src/agent";

/** 名前ごとに別の Agent を起こし（起動時にマイグレーションが流れる）、その中で処理を動かす。 */
export async function inAgent<T>(
  name: string,
  run: (storage: DurableObjectStorage, instance: AlwaysOnAgent) => T | Promise<T>,
): Promise<T> {
  const stub = await getAgentByName(env.AlwaysOnAgent, name);
  return runInDurableObject(stub, async (instance: AlwaysOnAgent, state) =>
    run(state.storage, instance),
  );
}

/** console.log に出た構造化ログ（JSON の行）を、文字列のまま返す。 */
export function logLines(spy: { mock: { calls: unknown[][] } }): string[] {
  return spy.mock.calls.map((call) => String(call[0]));
}
