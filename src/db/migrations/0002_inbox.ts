import type { Migration } from "../migrate";

/**
 * 受信箱。出来事を 1 行ずつ、状態付きで持つ。
 * - (type, dedupe_key) が同じ出来事は 1 件にまとまる。
 * - lease_until は「処理中」の期限（ミリ秒）。過ぎたら、次の巡回が拾い直す。
 * - 巡回は未処理と処理中だけを見るので、その 2 つだけの索引を作る。
 *   巡回の問い合わせは INDEXED BY でこの索引を指定する（src/inbox/store.ts の runnableQuery）。
 *   指定しないと SQLite は UNIQUE の索引を選び、完了・失敗の行まで読む。
 */
export const migration: Migration = {
  id: 2,
  name: "0002_inbox",
  up(sql) {
    sql.exec(`
      CREATE TABLE inbox_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        type TEXT NOT NULL,
        dedupe_key TEXT NOT NULL,
        payload TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK (status IN ('pending', 'processing', 'done', 'failed')),
        attempts INTEGER NOT NULL DEFAULT 0,
        lease_until INTEGER,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (type, dedupe_key)
      )
    `);
    sql.exec(`
      CREATE INDEX inbox_events_open ON inbox_events (id)
      WHERE status IN ('pending', 'processing')
    `);
  },
};
