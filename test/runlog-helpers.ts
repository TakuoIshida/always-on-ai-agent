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

/** テストごとに空にする表（自前の表のうち、起こした直後に行が無いもの）。 */
export const CLEARED_TABLES = [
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
] as const;

/** マイグレーションが 1 行を入れる表。消さずに、最初の値に戻す。 */
export const SINGLE_ROW_TABLES = ["control_state", "instructions"] as const;

/** 戻さない表。適用済みのマイグレーションの記録。 */
export const KEPT_TABLES = ["schema_migrations"] as const;

/**
 * 自前の表の名前（SDK の表 `cf_*` / `_cf_*` と、SQLite の表を除く）。
 * 表を足したのに上の一覧に入れ忘れたら、test/runlog-helpers.test.ts が落ちる。
 */
export function ownTables(sql: SqlStorage): string[] {
  return sql
    .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .toArray()
    .map((row) => row.name)
    .filter((name) => !/^(cf_|_cf_|sqlite_)/.test(name));
}

/**
 * Agent の表を、起こした直後の中身に戻す。本番と同じ名前の Agent（1 つ）を使うテストが、
 * 前のテストの行を引き継がないように、テストごとに呼ぶ。SDK の表（巡回の予約）には触らない。
 */
export function resetAgentData(storage: DurableObjectStorage): void {
  const sql = storage.sql;
  for (const table of CLEARED_TABLES) {
    sql.exec(`DELETE FROM ${table}`);
  }
  // マイグレーションが入れた 1 行は、最初の値に戻す。
  sql.exec("UPDATE control_state SET paused = 0, changed_at = NULL WHERE id = 1");
  sql.exec("UPDATE instructions SET body = '', updated_at = NULL WHERE id = 1");
}

/**
 * 表に加えて、SDK が持つ予約も、起こした直後に戻す。予約（通知の予約・巡回の次の時刻）を
 * 使うテストが、前のテストの予約を引き継がないように、テストごとに呼ぶ。
 * - SDK の表は直に触らない。予約は cancelSchedule で消し、巡回の予約は onStart で作り直す
 *   （次の巡回は、呼んだ時刻の 15 分後になる）。時計を止める前（実時刻）に呼ぶ。
 */
export async function resetAgent(
  storage: DurableObjectStorage,
  instance: AlwaysOnAgent,
): Promise<void> {
  resetAgentData(storage);
  for (const schedule of await instance.listSchedules()) {
    await instance.cancelSchedule(schedule.id);
  }
  await instance.onStart();
}
