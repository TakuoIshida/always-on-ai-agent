import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import { describe, expect, it } from "vitest";
import type { AlwaysOnAgent } from "../src/agent";
import { type Migration, runMigrations } from "../src/db/migrate";
import { migrations } from "../src/db/migrations";

function tableNames(sql: SqlStorage): string[] {
  return sql
    .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
    .toArray()
    .map((row) => row.name);
}

describe("runMigrations", () => {
  it("未適用の分だけを流し、2 回目は何も流さない", async () => {
    const stub = await getAgentByName(env.AlwaysOnAgent, "migrate-once");
    await runInDurableObject(stub, (_instance: AlwaysOnAgent, state) => {
      let calls = 0;
      const extra: Migration = {
        id: migrations.length + 1,
        name: "test_extra",
        up(sql) {
          calls += 1;
          sql.exec("CREATE TABLE test_extra (id INTEGER PRIMARY KEY)");
        },
      };
      const all = [...migrations, extra];

      // 起動時に本物の分は適用済み。足した 1 件だけが流れる。
      expect(runMigrations(state.storage, all)).toEqual([extra.id]);
      expect(runMigrations(state.storage, all)).toEqual([]);
      expect(calls).toBe(1);

      const recorded = state.storage.sql
        .exec<{ id: number; name: string }>("SELECT id, name FROM schema_migrations ORDER BY id")
        .toArray();
      expect(recorded.map((row) => row.id)).toEqual(all.map((migration) => migration.id));
      expect(recorded.at(-1)?.name).toBe("test_extra");
    });
  });

  it("失敗したマイグレーションは巻き戻り、記録されない", async () => {
    const stub = await getAgentByName(env.AlwaysOnAgent, "migrate-fail");
    await runInDurableObject(stub, (_instance: AlwaysOnAgent, state) => {
      const broken: Migration = {
        id: migrations.length + 1,
        name: "test_broken",
        up(sql) {
          sql.exec("CREATE TABLE test_broken (id INTEGER PRIMARY KEY)");
          throw new Error("boom");
        },
      };

      expect(() => runMigrations(state.storage, [...migrations, broken])).toThrow("boom");
      expect(tableNames(state.storage.sql)).not.toContain("test_broken");
      const count = state.storage.sql
        .exec<{ n: number }>("SELECT count(*) AS n FROM schema_migrations")
        .one().n;
      expect(count).toBe(migrations.length);
    });
  });

  it("番号が連番でなければ、何も流さずに止まる", async () => {
    const stub = await getAgentByName(env.AlwaysOnAgent, "migrate-order");
    await runInDurableObject(stub, (_instance: AlwaysOnAgent, state) => {
      const skipped: Migration = { id: migrations.length + 2, name: "test_skipped", up() {} };
      expect(() => runMigrations(state.storage, [...migrations, skipped])).toThrow("連番");
    });
  });
});
