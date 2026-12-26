import type { Migration } from "../migrate";

/** 適用記録のテーブルを作る。 */
export const migration: Migration = {
  id: 1,
  name: "0001_init",
  up(sql) {
    sql.exec(`
      CREATE TABLE schema_migrations (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL
      )
    `);
  },
};
