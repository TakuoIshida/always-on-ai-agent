import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import type { AlwaysOnAgent } from "../src/agent";
import { migration as runlogMigration } from "../src/db/migrations/0005_runlog";

/** 0005 の表が無ければ、0005 の up を単体で流す（一覧に登録されたあとは何もしない）。 */
export function ensureRunlogTables(sql: SqlStorage): void {
  const exists = sql
    .exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'patrol_runs'")
    .toArray();
  if (exists.length === 0) runlogMigration.up(sql);
}

/** 名前ごとに別の Agent を起こし、0005 の表を用意して、その中で処理を動かす。 */
export async function inAgent<T>(
  name: string,
  run: (storage: DurableObjectStorage) => T | Promise<T>,
): Promise<T> {
  const stub = await getAgentByName(env.AlwaysOnAgent, name);
  return runInDurableObject(stub, async (_instance: AlwaysOnAgent, state) => {
    ensureRunlogTables(state.storage.sql);
    return run(state.storage);
  });
}

/** console.log に出た構造化ログ（JSON の行）を、文字列のまま返す。 */
export function logLines(spy: { mock: { calls: unknown[][] } }): string[] {
  return spy.mock.calls.map((call) => String(call[0]));
}
