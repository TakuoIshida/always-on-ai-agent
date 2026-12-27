import { describe, expect, it, vi } from "vitest";
import { createProposal } from "../src/approval/proposals";
import { enqueueNotification } from "../src/outbox/outbox";
import { REMINDER_CALLBACK } from "../src/reminder";
import {
  CLEARED_TABLES,
  inAgent,
  KEPT_TABLES,
  ownTables,
  resetAgent,
  SINGLE_ROW_TABLES,
} from "./runlog-helpers";

// すべて架空の値。
const HOUR = 60 * 60 * 1000;

/** 自前の表（マイグレーションの記録を除く）の中身と、SDK の予約の形。 */
function dump(name: string) {
  return inAgent(name, async (storage, instance) => ({
    tables: Object.fromEntries(
      ownTables(storage.sql)
        .filter((table) => !(KEPT_TABLES as readonly string[]).includes(table))
        .map((table) => [table, storage.sql.exec(`SELECT * FROM ${table}`).toArray()]),
    ),
    schedules: (await instance.listSchedules()).map((schedule) => ({
      callback: schedule.callback,
      type: schedule.type,
      payload: schedule.payload,
      intervalSeconds: schedule.type === "interval" ? schedule.intervalSeconds : null,
    })),
  }));
}

describe("テストの片付け（resetAgent）", () => {
  it("自前の表は、すべて「空にする」「最初の値に戻す」「戻さない」のどれかに入っている", async () => {
    const tables = await inAgent("reset-tables", (storage) => ownTables(storage.sql));
    const listed = [...CLEARED_TABLES, ...SINGLE_ROW_TABLES, ...KEPT_TABLES];

    // 表を足したら、test/runlog-helpers.ts の一覧にも足す。
    expect(new Set(tables)).toEqual(new Set(listed));
    expect(tables).toHaveLength(listed.length);
  });

  it("行と予約を作ってから戻すと、起こした直後の Agent と同じ中身になる", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const fresh = await dump("reset-fresh");
    await inAgent("reset-dirty", async (storage, instance) => {
      const startsAt = new Date(Date.now() + 24 * HOUR);
      const { id } = createProposal(storage, {
        eventId: "evt-kakuu",
        eventVersion: "2027-01-01T00:00:00.000Z",
        title: "架空の予定",
        startsAt,
        endsAt: new Date(startsAt.getTime() + HOUR),
        allDay: false,
        suggestions: ["架空の準備"],
      });
      enqueueNotification(
        storage,
        {
          dedupeKey: "kakuu-reset",
          eventStartsAt: startsAt,
          kind: "preparation_reminder",
          proposalId: id,
        },
        new Date(),
      );
      instance.adminSetPaused(true);
      instance.adminSetInstructions("架空の指示");
      await instance.patrol();
      await instance.schedule(startsAt, REMINDER_CALLBACK, { kakuu: true });
    });
    const dirty = await dump("reset-dirty");
    // 片付ける前は、違っている（作った行と予約が、実際にある）。
    for (const table of [
      "proposals",
      "outbox",
      "control_events",
      "instruction_changes",
      "patrol_runs",
    ]) {
      expect([table, dirty.tables[table]?.length]).toEqual([table, 1]);
    }
    expect(dirty.tables.control_state).not.toEqual(fresh.tables.control_state);
    expect(dirty.tables.instructions).not.toEqual(fresh.tables.instructions);
    expect(dirty.schedules).toHaveLength(2);

    await inAgent("reset-dirty", resetAgent);

    expect(await dump("reset-dirty")).toEqual(fresh);
    expect(fresh.schedules).toEqual([
      { callback: "patrol", type: "interval", payload: undefined, intervalSeconds: 900 },
    ]);
  });

  it("巡回の予約は、戻した時刻の 15 分後に作り直す（前のテストが進めた時刻を引き継がない）", async () => {
    await inAgent("reset-interval", async (storage, instance) => {
      const [before] = await instance.listSchedules();
      await resetAgent(storage, instance);
      const after = await instance.listSchedules();

      expect(after).toHaveLength(1);
      expect(after[0]!.id).not.toBe(before!.id);
      const inSeconds = after[0]!.time - Date.now() / 1000;
      expect(inSeconds).toBeGreaterThan(890);
      expect(inSeconds).toBeLessThanOrEqual(901);
    });
  });
});
