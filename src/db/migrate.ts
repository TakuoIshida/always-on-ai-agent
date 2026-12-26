export type Migration = {
  /** 1 から始まる連番。一度流したものは変えない。 */
  id: number;
  name: string;
  up: (sql: SqlStorage) => void;
};

const RECORD_TABLE = "schema_migrations";

function appliedIds(sql: SqlStorage): Set<number> {
  const exists = sql
    .exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", RECORD_TABLE)
    .toArray();
  if (exists.length === 0) return new Set();
  const rows = sql.exec<{ id: number }>(`SELECT id FROM ${RECORD_TABLE}`).toArray();
  return new Set(rows.map((row) => row.id));
}

/**
 * 未適用のマイグレーションだけを番号順に流し、流した番号を返す。
 * 1 件ごとにトランザクションで包む（失敗したら、その 1 件は記録ごと巻き戻る）。
 * 適用記録のテーブルは 0001 が作る。
 */
export function runMigrations(
  storage: DurableObjectStorage,
  migrations: readonly Migration[],
): number[] {
  migrations.forEach((migration, index) => {
    if (migration.id !== index + 1) {
      throw new Error(
        `migration の番号が連番でない: ${index + 1} 番目が ${migration.id} (${migration.name})`,
      );
    }
  });

  const applied = appliedIds(storage.sql);
  const ran: number[] = [];
  for (const migration of migrations) {
    if (applied.has(migration.id)) continue;
    storage.transactionSync(() => {
      migration.up(storage.sql);
      storage.sql.exec(
        `INSERT INTO ${RECORD_TABLE} (id, name, applied_at) VALUES (?, ?, ?)`,
        migration.id,
        migration.name,
        new Date().toISOString(),
      );
    });
    ran.push(migration.id);
  }
  return ran;
}
