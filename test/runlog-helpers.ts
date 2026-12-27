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

/**
 * Agent の表を、起こした直後の中身に戻す。本番と同じ名前の Agent（1 つ）を使うテストが、
 * 前のテストの行を引き継がないように、テストごとに呼ぶ。SDK の表（巡回の予約）には触らない。
 */
export function resetAgentData(storage: DurableObjectStorage): void {
  const sql = storage.sql;
  for (const table of [
    "inbox_events",
    "outbox",
    "patrol_runs",
    "llm_calls",
    "control_events",
    "calendar_events",
    "calendar_sync_state",
    "prep_tasks",
    "proposals",
    "judgments",
    "instruction_changes",
  ]) {
    sql.exec(`DELETE FROM ${table}`);
  }
  // マイグレーションが入れた 1 行は、最初の値に戻す。
  sql.exec("UPDATE control_state SET paused = 0, changed_at = NULL WHERE id = 1");
  sql.exec("UPDATE instructions SET body = '', updated_at = NULL WHERE id = 1");
}
