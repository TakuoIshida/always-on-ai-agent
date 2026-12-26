import type { Migration } from "../migrate";

/**
 * 記憶（src/memory/）。自分が書いた指示と、通知・承認の履歴。
 *
 * 指示:
 * - instructions: 自分が書いた指示。行は 1 つだけ。body が空なら「指示なし」。
 *   書き換えるのは管理用の受け口だけ（PUT /admin/instructions）。
 * - instruction_changes: 書き換えの記録（いつ・何文字か）。本文は持たない。
 *
 * 履歴（新しい表は作らない。送信箱と提案の行を、そのまま履歴として扱う）:
 * - outbox.event_id / outbox.timing: どの予定の・どの timing の通知か。予定に結び付かない通知は NULL。
 *   いままでの行は、dedupe_key（`reminder:["予定の ID","版","timing"]`）から埋める。
 * - outbox_subject: 「同じ予定・同じ開始時刻・同じ timing で、すでに通知したか」を 1 回で引く索引。
 *   版が変わっても同じ通知を繰り返さないために使う。いままでの行に重複がありうるので、
 *   UNIQUE にはしない（重複の確認と書き込みは、await を挟まない同期のひとかたまりで行う）。
 * - outbox_created / proposals_created: 90 日を過ぎた履歴を、巡回のたびに古い順に消すための索引。
 * 時刻はすべて UNIX ミリ秒。
 */
export const migration: Migration = {
  id: 8,
  name: "0008_memory",
  up(sql) {
    sql.exec(`
      CREATE TABLE instructions (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        body TEXT NOT NULL,
        updated_at INTEGER
      )
    `);
    sql.exec("INSERT INTO instructions (id, body, updated_at) VALUES (1, '', NULL)");
    sql.exec(`
      CREATE TABLE instruction_changes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at INTEGER NOT NULL,
        chars INTEGER NOT NULL
      )
    `);
    sql.exec("CREATE INDEX instruction_changes_at ON instruction_changes (at)");

    sql.exec("ALTER TABLE outbox ADD COLUMN event_id TEXT");
    sql.exec(`
      ALTER TABLE outbox ADD COLUMN timing TEXT
        CHECK (timing IS NULL OR timing IN ('evening_before', 'one_hour_before'))
    `);
    // 既存の行を埋める。SQL の json_* は、条件の評価順によって壊れた JSON でエラーになりうるので、
    // ここで 1 行ずつ読んで確かめる（マイグレーションが落ちると、Agent が起きない）。
    // 形が合わない行は NULL のまま。
    const PREFIX = "reminder:";
    const rows = sql
      .exec<{ id: number; dedupe_key: string }>(
        "SELECT id, dedupe_key FROM outbox WHERE substr(dedupe_key, 1, 9) = ?",
        PREFIX,
      )
      .toArray();
    for (const row of rows) {
      let value: unknown;
      try {
        value = JSON.parse(row.dedupe_key.slice(PREFIX.length));
      } catch {
        continue;
      }
      if (!Array.isArray(value) || value.length !== 3) continue;
      const [eventId, , timing] = value as unknown[];
      if (typeof eventId !== "string" || eventId === "") continue;
      if (timing !== "evening_before" && timing !== "one_hour_before") continue;
      sql.exec("UPDATE outbox SET event_id = ?, timing = ? WHERE id = ?", eventId, timing, row.id);
    }
    sql.exec(`
      CREATE INDEX outbox_subject ON outbox (event_id, event_starts_at, timing)
      WHERE event_id IS NOT NULL
    `);
    sql.exec("CREATE INDEX outbox_created ON outbox (created_at)");
    sql.exec("CREATE INDEX proposals_created ON proposals (created_at)");
  },
};
