import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createProposal, getProposal } from "../src/approval/proposals";
import { applyResponse } from "../src/approval/respond";
import { migration as m0003 } from "../src/db/migrations/0003_outbox";
import { migration as m0008 } from "../src/db/migrations/0008_memory";
import { migrations } from "../src/db/migrations";
import { buildJudgePrompt, createCalendarJudgeHandler } from "../src/judge";
import { cancelJudgment, saveJudgment } from "../src/judge/store";
import type { Timing } from "../src/judge/types";
import {
  checkInstructions,
  findNotified,
  type MemoryBackend,
  memoryAdminRoutes,
  memoryConfig,
  memoryStep,
  pruneHistory,
  readInstructions,
  viewInstructions,
  writeInstructions,
} from "../src/memory";
import { enqueueNotification } from "../src/outbox/outbox";
import { outboxStep } from "../src/outbox/step";
import type { PatrolContext } from "../src/patrol/run";
import {
  createReminderStep,
  handleReminderDue,
  onReminderDue,
  REMINDER_DUE,
  type ReminderPayload,
  type ReminderScheduler,
  reminderOutboxKey,
  reminderTime,
} from "../src/reminder";
import { enqueueDue } from "../src/reminder/deliver";
import { queueReminder } from "../src/reminder/handler";
import { inAgent, logLines } from "./runlog-helpers";

declare global {
  interface ImportMeta {
    glob<T>(
      pattern: string,
      options: { query: string; import: string; eager: true },
    ): Record<string, T>;
  }
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// すべて架空の値。止める日時は実時刻より先にする（test/reminder-wired.test.ts と同じ理由）。
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const jst = (text: string): number => Date.parse(`${text}+09:00`);
/** 通知を送る時間帯（日本時間の昼）。 */
const NOON = jst("2027-05-10T12:00:00");
const V1 = "2027-05-01T00:00:00.000Z";
const V2 = "2027-05-10T02:00:00.000Z";
const V3 = "2027-05-10T02:30:00.000Z";
const V4 = "2027-05-10T02:40:00.000Z";

function setNow(ms: number): void {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(ms);
}

/** Agent を実時刻で起こしてから、時計を止める。 */
async function start(name: string, nowMs: number = NOON) {
  await inAgent(name, () => {});
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  setNow(nowMs);
  return log;
}

type Judged = {
  eventId: string;
  version?: string;
  timing?: Timing;
  startsAt: number;
  /** 受信箱の出来事の ID の代わり。新しい版ほど大きくする。 */
  seq?: number;
  proposal?: boolean;
};

function target(input: Judged) {
  return {
    eventId: input.eventId,
    eventVersion: input.version ?? V1,
    startsAt: input.startsAt,
    endsAt: input.startsAt + HOUR,
    allDay: false,
    inboxEventId: input.seq ?? 1,
  };
}

/** 「知らせる」の判定を保存する（判定の処理が書くのと同じ行）。提案を作ると、古い版の提案は無効になる。 */
function notify(storage: DurableObjectStorage, input: Judged): ReminderPayload {
  const base = target(input);
  const timing = input.timing ?? "one_hour_before";
  let proposalId: string | null = null;
  if (input.proposal) {
    proposalId = createProposal(storage, {
      eventId: base.eventId,
      eventVersion: base.eventVersion,
      title: "架空の歯医者",
      startsAt: new Date(base.startsAt),
      endsAt: new Date(base.endsAt),
      allDay: false,
      suggestions: ["保険証を用意する"],
    }).id;
  }
  saveJudgment(storage.sql, base, { decision: "notify", timing, proposalId }, Date.now());
  return {
    eventId: base.eventId,
    eventVersion: base.eventVersion,
    timing,
    at: reminderTime({ timing, startsAt: base.startsAt, allDay: false }, 18),
    startsAt: base.startsAt,
  };
}

/** SDK の予約の代わり。同じ payload は 1 件にまとめる。 */
function fakeScheduler(): ReminderScheduler {
  const items = new Map<string, unknown>();
  let next = 0;
  return {
    list: async () => [...items].map(([id, payload]) => ({ id, payload })),
    set: async (payload) => {
      const same = [...items.values()].some(
        (item) => JSON.stringify(item) === JSON.stringify(payload),
      );
      if (!same) items.set(`s${next++}`, payload);
    },
    cancel: async (id) => {
      items.delete(id);
    },
  };
}

function contextFor(storage: DurableObjectStorage, reminders?: ReminderScheduler): PatrolContext {
  return { env, storage, now: new Date(), ...(reminders ? { reminders } : {}) };
}

type OutboxRow = {
  id: number;
  dedupe_key: string;
  status: string;
  last_error: string | null;
  event_id: string | null;
  timing: string | null;
  event_starts_at: number;
  proposal_id: string | null;
  created_at: number;
  sent_at: number | null;
};

function outboxRows(storage: DurableObjectStorage): OutboxRow[] {
  return storage.sql
    .exec<OutboxRow>(
      `SELECT id, dedupe_key, status, last_error, event_id, timing, event_starts_at, proposal_id,
              created_at, sent_at
       FROM outbox ORDER BY id`,
    )
    .toArray();
}

const dueEvent = (payload: unknown) => ({
  id: 1,
  type: REMINDER_DUE,
  dedupeKey: "k",
  payload,
  attempts: 1,
});

/** ntfy への fetch を差し替える。ほかの宛先に出たら失敗させる。 */
function ntfyMock() {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    if (new Request(input).url !== "https://ntfy.invalid/") throw new Error("想定していない宛先");
    return new Response('{"id":"x"}', { status: 200 });
  });
}

/** これ以降に SQL が読んだ・書いた行数を数える（索引の分も含む）。 */
function countRows(storage: DurableObjectStorage): () => { read: number; written: number } {
  const sql = storage.sql;
  const original = sql.exec.bind(sql);
  const rows = { read: 0, written: 0 };
  vi.spyOn(sql, "exec").mockImplementation(((query: string, ...bindings: unknown[]) => {
    const cursor = original(query, ...bindings);
    const all = cursor.toArray();
    rows.read += cursor.rowsRead;
    rows.written += cursor.rowsWritten;
    return Object.assign(cursor, { toArray: () => all, one: () => all[0] });
  }) as typeof sql.exec);
  return () => ({ ...rows });
}

/** 巡回の「予約の突き合わせ → 送信箱」を 1 回流す。 */
async function reminderAndOutbox(storage: DurableObjectStorage, scheduler: ReminderScheduler) {
  await createReminderStep().run(contextFor(storage, scheduler));
  await outboxStep.run(contextFor(storage));
}

describe("指示の確かめ（checkInstructions）", () => {
  it("空・空白だけは「指示なし」。改行は LF にそろえ、前後の空白を取る", () => {
    expect(checkInstructions("")).toEqual({ ok: true, value: "", chars: 0 });
    expect(checkInstructions(" \r\n\t ")).toEqual({ ok: true, value: "", chars: 0 });
    expect(checkInstructions("  歯医者は前日に知らせて\r\n定例は知らせない\r\n")).toEqual({
      ok: true,
      value: "歯医者は前日に知らせて\n定例は知らせない",
      chars: 20,
    });
  });

  it("上限ちょうどは通し、1 文字でも超えたら拒む（切り詰めない）。文字はコードポイントで数える", () => {
    const max = memoryConfig.instructionsMaxChars;
    expect(max).toBe(500);
    expect(checkInstructions("あ".repeat(max))).toMatchObject({ ok: true, chars: max });
    expect(checkInstructions("あ".repeat(max + 1))).toEqual({ ok: false, reason: "too_long" });
    // サロゲートペアは 1 文字。
    expect(checkInstructions("😀".repeat(max))).toMatchObject({ ok: true, chars: max });
    expect(checkInstructions("😀".repeat(max + 1))).toEqual({ ok: false, reason: "too_long" });
  });

  it("制御文字・見えない文字・向きを変える文字は拒む。改行とタブは通す", () => {
    expect(checkInstructions("a\tb\nc")).toMatchObject({ ok: true, value: "a\tb\nc" });
    for (const bad of [
      "\u0000",
      "\u0007",
      "\u001b[31m",
      "\u007f",
      "\u0085",
      "\u200b",
      "\u202e",
      "\u2028",
      "\u2029",
      "\ufeff",
      "\ue000",
      "\ud800",
    ]) {
      expect([bad, checkInstructions(`歯医者${bad}は前日`)]).toEqual([
        bad,
        { ok: false, reason: "invalid_characters" },
      ]);
    }
  });

  it("上限いっぱいの指示は、判定の側でも切られずに最後の行まで LLM に渡る", () => {
    // 箇条書きにしたときにいちばん増える形: 1 文字の行が 250 行（249 個の改行と合わせて 499 文字）。
    const lines = Array.from({ length: 250 }, (_, index) => (index === 249 ? "終" : "あ"));
    const checked = checkInstructions(lines.join("\n"));
    expect(checked).toMatchObject({ ok: true, chars: 499 });
    if (!checked.ok) throw new Error("unreachable");
    const input = {
      title: "架空の予定",
      start: "2027-05-12T10:00:00+09:00",
      end: "2027-05-12T11:00:00+09:00",
      allDay: false,
    };
    const { system } = buildJudgePrompt(input, new Date(NOON), checked.value);
    expect(system?.endsWith("- あ\n- 終")).toBe(true);
    // 1 行の指示も同じ。
    const long = `${"あ".repeat(499)}終`;
    expect(buildJudgePrompt(input, new Date(NOON), long).system?.endsWith(`- ${long}`)).toBe(true);
  });
});

describe("指示の保存（writeInstructions / readInstructions）", () => {
  it("最初は指示なし。書くと読め、書き換えの記録（時刻と文字数）が残る。本文はログに出ない", async () => {
    const log = await start("memory-instructions-write");
    await inAgent("memory-instructions-write", (storage) => {
      const sql = storage.sql;
      expect(readInstructions(sql)).toBe("");
      expect(viewInstructions(sql)).toEqual({
        instructions: "",
        chars: 0,
        maxChars: 500,
        updatedAt: null,
      });

      const first = writeInstructions(sql, "歯医者は前日に知らせて\r\n", NOON);
      expect(first).toEqual({
        ok: true,
        changed: true,
        chars: 11,
        maxChars: 500,
        updatedAt: new Date(NOON).toISOString(),
      });
      expect(readInstructions(sql)).toBe("歯医者は前日に知らせて");

      // 同じ本文は、何も書かない。
      const count = countRows(storage);
      expect(writeInstructions(sql, "歯医者は前日に知らせて", NOON + MINUTE)).toMatchObject({
        ok: true,
        changed: false,
        updatedAt: new Date(NOON).toISOString(),
      });
      expect(count().written).toBe(0);
      vi.mocked(sql.exec).mockRestore();

      // 空にすれば、指示なし。
      expect(writeInstructions(sql, "", NOON + 2 * MINUTE)).toMatchObject({
        changed: true,
        chars: 0,
      });
      expect(readInstructions(sql)).toBe("");

      expect(sql.exec("SELECT at, chars FROM instruction_changes ORDER BY id").toArray()).toEqual([
        { at: NOON, chars: 11 },
        { at: NOON + 2 * MINUTE, chars: 0 },
      ]);
      expect(sql.exec("SELECT count(*) AS n FROM instructions").one()).toEqual({ n: 1 });
    });
    const lines = logLines(log).filter((line) => line.includes('"event":"instructions"'));
    expect(lines.map((line) => JSON.parse(line))).toEqual([
      { event: "instructions", result: "updated", chars: 11 },
      { event: "instructions", result: "updated", chars: 0 },
    ]);
    expect(logLines(log).join("\n")).not.toContain("歯医者");
  });

  it("上限を超えた・入れられない文字のある書き込みは、何も変えない（切り詰めて保存しない）", async () => {
    await start("memory-instructions-reject");
    await inAgent("memory-instructions-reject", (storage) => {
      const sql = storage.sql;
      writeInstructions(sql, "定例は知らせない", NOON);
      expect(writeInstructions(sql, "あ".repeat(501), NOON + MINUTE)).toEqual({
        ok: false,
        reason: "too_long",
        maxChars: 500,
      });
      expect(writeInstructions(sql, "歯医者\u202eは前日", NOON + MINUTE)).toEqual({
        ok: false,
        reason: "invalid_characters",
        maxChars: 500,
      });
      expect(readInstructions(sql)).toBe("定例は知らせない");
      expect(sql.exec("SELECT count(*) AS n FROM instruction_changes").one()).toEqual({ n: 1 });
    });
  });
});

function routes() {
  const calls: string[] = [];
  const backend: MemoryBackend = {
    getHistory: async () => {
      throw new Error("呼ばれないはず");
    },
    getInstructions: async () => ({
      instructions: "",
      chars: 0,
      maxChars: 500,
      updatedAt: null,
    }),
    setInstructions: async (text) => {
      calls.push(text);
      return { ok: true, changed: true, chars: text.length, maxChars: 500, updatedAt: null };
    },
  };
  const put = (body: BodyInit, headers: Record<string, string> = {}) =>
    memoryAdminRoutes(backend)["PUT /admin/instructions"]!(
      new Request("https://example.com/admin/instructions", { method: "PUT", body, headers }),
    );
  return { calls, put };
}

describe("指示の受け口（memoryAdminRoutes）", () => {
  it("通る本文だけが Agent に渡る", async () => {
    const { calls, put } = routes();
    const response = await put("歯医者は前日に知らせて");
    expect(response.status).toBe(200);
    expect(calls).toEqual(["歯医者は前日に知らせて"]);
  });

  it("上限を超えた本文は 413、入れられない文字・UTF-8 でない本文は 400。Agent を呼ばない", async () => {
    const { calls, put } = routes();
    const tooLong = await put("あ".repeat(501));
    expect(tooLong.status).toBe(413);
    expect(await tooLong.json()).toEqual({ error: "too_long", maxChars: 500 });

    const huge = await put("a".repeat(memoryConfig.instructionsMaxBytes + 1));
    expect(huge.status).toBe(413);

    const control = await put("歯医者\u0000は前日");
    expect(control.status).toBe(400);
    expect(await control.json()).toEqual({ error: "invalid_characters", maxChars: 500 });

    const notUtf8 = await put(new Uint8Array([0xe3, 0x81]));
    expect(notUtf8.status).toBe(400);
    expect(await notUtf8.json()).toEqual({ error: "invalid_encoding", maxChars: 500 });

    expect(calls).toEqual([]);
  });
});

const sources = import.meta.glob<string>("../src/**/*.ts", {
  query: "?raw",
  import: "default",
  eager: true,
});
/** コメントを除いたコード。 */
const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gmu, "");
const filesWith = (pattern: RegExp) =>
  Object.entries(sources)
    .filter(([, text]) => pattern.test(code(text)))
    .map(([path]) => path.replace("../src/", ""));

describe("指示を書き換える経路（ソースを見る）", () => {
  it("ソースを読めている", () => {
    expect(Object.keys(sources).length).toBeGreaterThan(50);
    expect(sources["../src/memory/instructions.ts"]).toContain("export function writeInstructions");
  });

  it("writeInstructions を呼ぶのは、Agent の adminSetInstructions だけ", () => {
    expect(new Set(filesWith(/\bwriteInstructions\b/u))).toEqual(
      new Set(["agent.ts", "memory/index.ts", "memory/instructions.ts"]),
    );
    const agent = sources["../src/agent.ts"]!;
    expect(agent.match(/\bwriteInstructions\(/gu)).toHaveLength(1);
    expect(agent).toMatch(
      /adminSetInstructions\(text: string\): WriteInstructionsResult \{\s*return writeInstructions\(/u,
    );
    // src/memory/index.ts は名前を出すだけ。ここから取り込んで呼ぶファイルも無い。
    expect(sources["../src/memory/index.ts"]).not.toMatch(/writeInstructions\(/u);
  });

  it("adminSetInstructions を呼ぶのは、管理用の受け口（認証のあと）だけ", () => {
    expect(new Set(filesWith(/\badminSetInstructions\b/u))).toEqual(
      new Set(["admin/routes.ts", "agent.ts"]),
    );
    expect(new Set(filesWith(/\bsetInstructions\b/u))).toEqual(
      new Set(["admin/routes.ts", "memory/admin.ts"]),
    );
  });

  it("instructions の表に書く SQL は、src/memory/instructions.ts とマイグレーションにしか無い", () => {
    expect(new Set(filesWith(/(?:INTO|UPDATE|FROM)\s+instructions\b/u))).toEqual(
      new Set(["db/migrations/0008_memory.ts", "memory/instructions.ts"]),
    );
    expect(new Set(filesWith(/\binstruction_changes\b/u))).toEqual(
      new Set(["db/migrations/0008_memory.ts", "memory/history.ts", "memory/instructions.ts"]),
    );
  });

  it("判定・受信箱・承認・カレンダー・通知は、指示を書く関数も履歴も取り込まない", () => {
    for (const [path, text] of Object.entries(sources)) {
      if (
        !/^\.\.\/src\/(?:judge|approval|calendar|llm|outbox|reminder|inbox|patrol)\//u.test(path)
      ) {
        continue;
      }
      expect([path, /writeInstructions|adminSetInstructions|memory\/admin/u.test(text)]).toEqual([
        path,
        false,
      ]);
    }
    // 自動学習はしない: 判定（src/judge/）と LLM（src/llm/）は、履歴（src/memory/）・送信箱・提案を読まない。
    for (const [path, text] of Object.entries(sources)) {
      if (!/^\.\.\/src\/(?:judge|llm)\//u.test(path)) continue;
      expect([path, /from "\.\.\/(?:memory|outbox|approval)\//u.test(text)]).toEqual([path, false]);
      expect([path, /\b(?:outbox|proposals|prep_tasks)\b/u.test(code(text))]).toEqual([
        path,
        false,
      ]);
    }
  });
});

describe("すでに通知したか（findNotified）", () => {
  it("送れた・送信中・送信待ちは数える。期限切れ・取り下げ・失敗は数えない。索引を 1 回読む", async () => {
    await start("memory-find-notified");
    await inAgent("memory-find-notified", (storage) => {
      const sql = storage.sql;
      const startsAt = NOON + 2 * HOUR;
      const subject = { eventId: "evt-a", startsAt, timing: "one_hour_before" };
      const { id } = enqueueNotification(
        storage,
        {
          dedupeKey: "kakuu:v1",
          eventStartsAt: new Date(startsAt),
          kind: "preparation_reminder",
          subject: { eventId: "evt-a", timing: "one_hour_before" },
        },
        new Date(),
      );
      // 関係の無い通知がたくさんあっても、読む行数は増えない。
      for (let index = 0; index < 100; index += 1) {
        enqueueNotification(
          storage,
          {
            dedupeKey: `kakuu:other:${index}`,
            eventStartsAt: new Date(startsAt),
            kind: "preparation_reminder",
            subject: { eventId: `evt-other-${index}`, timing: "one_hour_before" },
          },
          new Date(),
        );
      }

      const expected: Record<string, boolean> = {
        pending: true,
        sending: true,
        sent: true,
        expired: false,
        failed: false,
      };
      for (const [status, counted] of Object.entries(expected)) {
        sql.exec("UPDATE outbox SET status = ? WHERE id = ?", status, id);
        const found = findNotified(sql, subject, "kakuu:v2");
        expect([status, found !== undefined]).toEqual([status, counted]);
      }

      sql.exec("UPDATE outbox SET status = 'sent' WHERE id = ?", id);
      const count = countRows(storage);
      expect(findNotified(sql, subject, "kakuu:v2")).toEqual({ id, status: "sent" });
      expect(count().read).toBeLessThanOrEqual(2);
      expect(count().written).toBe(0);

      // 開始時刻・timing・予定が違えば、別の内容。自分の版のキーの行は数えない。
      expect(findNotified(sql, { ...subject, startsAt: startsAt + 1 }, "kakuu:v2")).toBeUndefined();
      expect(findNotified(sql, { ...subject, timing: "evening_before" }, "k")).toBeUndefined();
      expect(findNotified(sql, { ...subject, eventId: "evt-b" }, "kakuu:v2")).toBeUndefined();
      expect(findNotified(sql, subject, "kakuu:v1")).toBeUndefined();
    });
  });
});

describe("同じ内容を繰り返し通知しない（版だけが変わった予定）", () => {
  it("通知を送ったあとに版だけが変わっても、もう通知しない。開始時刻か timing が変われば通知する", async () => {
    const log = await start("memory-repeat-sent");
    const fetchMock = ntfyMock();
    await inAgent("memory-repeat-sent", async (storage) => {
      const scheduler = fakeScheduler();
      const startsAt = NOON + 30 * MINUTE;

      notify(storage, { eventId: "evt-a", startsAt, proposal: true });
      await reminderAndOutbox(storage, scheduler);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // 予定名の言い回しだけを直した（更新日時が進み、開始時刻と timing は同じ）。
      vi.setSystemTime(NOON + 5 * MINUTE);
      notify(storage, { eventId: "evt-a", startsAt, version: V2, seq: 2, proposal: true });
      await reminderAndOutbox(storage, scheduler);
      // やり直しても同じ。
      await reminderAndOutbox(storage, scheduler);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(outboxRows(storage)).toMatchObject([
        {
          status: "sent",
          event_id: "evt-a",
          timing: "one_hour_before",
          event_starts_at: startsAt,
          created_at: NOON,
          sent_at: NOON,
        },
      ]);

      // 開始時刻が変わった: 新しい内容として通知する。
      vi.setSystemTime(NOON + 10 * MINUTE);
      const moved = NOON + 45 * MINUTE;
      notify(storage, { eventId: "evt-a", startsAt: moved, version: V3, seq: 3 });
      await reminderAndOutbox(storage, scheduler);
      expect(fetchMock).toHaveBeenCalledTimes(2);

      // timing が変わった: 新しい内容として通知する。
      vi.setSystemTime(NOON + 15 * MINUTE);
      notify(storage, {
        eventId: "evt-a",
        startsAt: moved,
        version: V4,
        seq: 4,
        timing: "evening_before",
      });
      await reminderAndOutbox(storage, scheduler);
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(
        outboxRows(storage).map((row) => [row.status, row.event_starts_at, row.timing]),
      ).toEqual([
        ["sent", startsAt, "one_hour_before"],
        ["sent", moved, "one_hour_before"],
        ["sent", moved, "evening_before"],
      ]);
    });
    const skipped = logLines(log).filter((line) => line.includes('"result":"already_notified"'));
    expect(skipped.map((line) => JSON.parse(line))).toEqual([
      {
        event: "reminder",
        result: "already_notified",
        timing: "one_hour_before",
        earlier: "sent",
        relinked: false,
      },
    ]);
    // ログに予定の ID を出さない。
    expect(logLines(log).join("\n")).not.toContain("evt-a");
  });

  it("前の版の通知が届いていない（期限切れ・取り下げ・失敗）なら、新しい版で通知する", async () => {
    await start("memory-repeat-undelivered");
    await inAgent("memory-repeat-undelivered", async (storage) => {
      const startsAt = NOON + 30 * MINUTE;
      for (const status of ["expired", "failed"] as const) {
        const eventId = `evt-${status}`;
        const v1 = notify(storage, { eventId, startsAt });
        await handleReminderDue(dueEvent(v1), contextFor(storage));
        storage.sql.exec(
          "UPDATE outbox SET status = ? WHERE dedupe_key = ?",
          status,
          reminderOutboxKey(v1),
        );
        const v2 = notify(storage, { eventId, startsAt, version: V2, seq: 2 });
        await handleReminderDue(dueEvent(v2), contextFor(storage));
        expect(
          outboxRows(storage)
            .filter((row) => row.event_id === eventId)
            .map((row) => [row.status, row.dedupe_key]),
        ).toEqual([
          [status, reminderOutboxKey(v1)],
          ["pending", reminderOutboxKey(v2)],
        ]);
      }
    });
  });

  it("送信待ちのまま版だけが変わったら、通知は 1 件のまま。取り下げず、ボタンは新しい版の提案に付け替える", async () => {
    await start("memory-repeat-pending");
    const fetchMock = ntfyMock();
    await inAgent("memory-repeat-pending", async (storage) => {
      const scheduler = fakeScheduler();
      const startsAt = NOON + 30 * MINUTE;
      const v1 = notify(storage, { eventId: "evt-a", startsAt, proposal: true });
      // 送信箱を流さない（夜間や 1 日の上限で持ち越した、と同じ状態）。
      await createReminderStep().run(contextFor(storage, scheduler));
      const oldProposal = outboxRows(storage)[0]?.proposal_id;
      expect(outboxRows(storage).map((row) => row.status)).toEqual(["pending"]);

      vi.setSystemTime(NOON + 5 * MINUTE);
      notify(storage, { eventId: "evt-a", startsAt, version: V2, seq: 2, proposal: true });
      await createReminderStep().run(contextFor(storage, scheduler));
      await createReminderStep().run(contextFor(storage, scheduler));

      const rows = outboxRows(storage);
      expect(rows.map((row) => [row.status, row.dedupe_key])).toEqual([
        ["pending", reminderOutboxKey(v1)],
      ]);
      // 古い提案は無効。通知は、返答待ちの新しい提案を指す。
      const newProposal = rows[0]?.proposal_id;
      expect(newProposal).not.toBe(oldProposal);
      expect(getProposal(storage.sql, oldProposal!)?.status).toBe("invalidated");
      expect(getProposal(storage.sql, newProposal!)).toMatchObject({
        status: "pending",
        eventVersion: V2,
      });

      await outboxStep.run(contextFor(storage));
      await reminderAndOutbox(storage, scheduler);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(outboxRows(storage).map((row) => row.status)).toEqual(["sent"]);
    });
  });

  it("送信待ちのまま開始時刻が変わったら、古い通知を取り下げて、新しい内容で 1 件だけ通知する", async () => {
    await start("memory-repeat-moved");
    const fetchMock = ntfyMock();
    await inAgent("memory-repeat-moved", async (storage) => {
      const scheduler = fakeScheduler();
      notify(storage, { eventId: "evt-a", startsAt: NOON + 30 * MINUTE });
      await createReminderStep().run(contextFor(storage, scheduler));

      notify(storage, { eventId: "evt-a", startsAt: NOON + 40 * MINUTE, version: V2, seq: 2 });
      await reminderAndOutbox(storage, scheduler);

      expect(outboxRows(storage).map((row) => [row.status, row.last_error])).toEqual([
        ["expired", "withdrawn"],
        ["sent", null],
      ]);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  it("送信中に版だけが変わり、その送信が失敗して送信待ちに戻っても、通知は失われず 1 件", async () => {
    await start("memory-repeat-sending");
    const fetchMock = ntfyMock();
    await inAgent("memory-repeat-sending", async (storage) => {
      const scheduler = fakeScheduler();
      const startsAt = NOON + 30 * MINUTE;
      const v1 = notify(storage, { eventId: "evt-a", startsAt });
      await createReminderStep().run(contextFor(storage, scheduler));
      storage.sql.exec("UPDATE outbox SET status = 'sending', claimed_at = ?, attempts = 1", NOON);

      notify(storage, { eventId: "evt-a", startsAt, version: V2, seq: 2 });
      await createReminderStep().run(contextFor(storage, scheduler));
      expect(outboxRows(storage).map((row) => row.status)).toEqual(["sending"]);

      // 送信が失敗して、送信待ちに戻った。
      storage.sql.exec("UPDATE outbox SET status = 'pending', last_error = 'network'");
      vi.setSystemTime(NOON + 15 * MINUTE);
      await reminderAndOutbox(storage, scheduler);

      expect(outboxRows(storage).map((row) => [row.status, row.dedupe_key])).toEqual([
        ["sent", reminderOutboxKey(v1)],
      ]);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  it("抑止したあとで前の版の通知が失敗で終わったら、いまの版で貯め直し、復旧後に 1 件だけ届く", async () => {
    // 18:30。翌日 10:00 開始、前日の夕方（18:00）に知らせる予定。ntfy は失敗し続けている。
    const now = jst("2027-05-10T18:30:00");
    const log = await start("memory-repeat-failed-after", now);
    let ntfyOk = false;
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () =>
        ntfyOk ? new Response('{"id":"x"}', { status: 200 }) : new Response("x", { status: 500 }),
      );
    await inAgent("memory-repeat-failed-after", async (storage) => {
      const scheduler = fakeScheduler();
      const startsAt = jst("2027-05-11T10:00:00");
      const v1 = notify(storage, { eventId: "evt-a", startsAt, timing: "evening_before" });
      await createReminderStep().run(contextFor(storage, scheduler));
      storage.sql.exec("UPDATE outbox SET attempts = 7");

      // 版だけが変わる。この巡回で、v2 は抑止され、v1 は 8 回目も失敗して failed になる。
      const v2 = notify(storage, {
        eventId: "evt-a",
        startsAt,
        timing: "evening_before",
        version: V2,
        seq: 2,
      });
      await reminderAndOutbox(storage, scheduler);
      expect(outboxRows(storage).map((row) => [row.status, row.dedupe_key])).toEqual([
        ["failed", reminderOutboxKey(v1)],
      ]);
      expect(
        storage.sql
          .exec("SELECT status FROM inbox_events WHERE type = ? ORDER BY id", REMINDER_DUE)
          .toArray(),
      ).toEqual([{ status: "done" }, { status: "done" }]);
      const failedCalls = fetchMock.mock.calls.length;

      // ntfy が直る。次の巡回が、いまの版で貯め直して送る。
      ntfyOk = true;
      for (let round = 1; round <= 6; round += 1) {
        vi.setSystemTime(now + round * 15 * MINUTE);
        await Promise.all([
          createReminderStep().run(contextFor(storage, scheduler)),
          createReminderStep().run(contextFor(storage, scheduler)),
        ]);
        await outboxStep.run(contextFor(storage));
      }
      expect(fetchMock.mock.calls.length - failedCalls).toBe(1);
      expect(outboxRows(storage).map((row) => [row.status, row.dedupe_key])).toEqual([
        ["failed", reminderOutboxKey(v1)],
        ["sent", reminderOutboxKey(v2)],
      ]);
      // 受信箱の出来事は増えない。
      expect(
        storage.sql
          .exec("SELECT count(*) AS n FROM inbox_events WHERE type = ?", REMINDER_DUE)
          .one(),
      ).toEqual({ n: 2 });
    });
    const requeued = logLines(log)
      .filter((line) => line.includes('"event":"reminder_sync"'))
      .map((line) => (JSON.parse(line) as { requeued: number }).requeued);
    expect(requeued.reduce((sum, n) => sum + n, 0)).toBe(1);
  });

  it("貯め直した通知も失敗で終わったら、それ以上は繰り返さない。予定が始まったあとは貯め直さない", async () => {
    const now = jst("2027-05-10T18:30:00");
    await start("memory-repeat-failed-bounded", now);
    vi.spyOn(globalThis, "fetch").mockImplementation(
      async () => new Response("x", { status: 500 }),
    );
    await inAgent("memory-repeat-failed-bounded", async (storage) => {
      const scheduler = fakeScheduler();
      const startsAt = jst("2027-05-10T20:00:00");
      // 予定 A: v1 が failed、v2 は抑止済み → 貯め直す → それも failed にする。
      notify(storage, { eventId: "evt-a", startsAt, timing: "evening_before" });
      await createReminderStep().run(contextFor(storage, scheduler));
      notify(storage, {
        eventId: "evt-a",
        startsAt,
        timing: "evening_before",
        version: V2,
        seq: 2,
      });
      await createReminderStep().run(contextFor(storage, scheduler));
      storage.sql.exec("UPDATE outbox SET status = 'failed'");
      await createReminderStep().run(contextFor(storage, scheduler));
      expect(outboxRows(storage).map((row) => row.status)).toEqual(["failed", "pending"]);
      storage.sql.exec("UPDATE outbox SET status = 'failed'");

      const count = countRows(storage);
      await createReminderStep().run(contextFor(storage, scheduler));
      await createReminderStep().run(contextFor(storage, scheduler));
      expect(count().written).toBe(0);
      vi.mocked(storage.sql.exec).mockRestore();
      expect(outboxRows(storage)).toHaveLength(2);

      // 予定 B: v1 が failed、v2 は抑止済み。貯め直す前に予定が始まった。
      const startsB = jst("2027-05-10T19:00:00");
      notify(storage, { eventId: "evt-b", startsAt: startsB, timing: "evening_before" });
      await createReminderStep().run(contextFor(storage, scheduler));
      notify(storage, {
        eventId: "evt-b",
        startsAt: startsB,
        timing: "evening_before",
        version: V2,
        seq: 2,
      });
      await createReminderStep().run(contextFor(storage, scheduler));
      storage.sql.exec("UPDATE outbox SET status = 'failed' WHERE event_id = 'evt-b'");
      vi.setSystemTime(startsB);
      await createReminderStep().run(contextFor(storage, scheduler));
      expect(outboxRows(storage).filter((row) => row.event_id === "evt-b")).toHaveLength(1);
    });
  });

  it("通知したあとに消えて、同じ ID で戻った予定（版が進み、開始時刻は同じ）には、もう通知しない", async () => {
    await start("memory-repeat-returned-sent");
    const fetchMock = ntfyMock();
    await inAgent("memory-repeat-returned-sent", async (storage) => {
      const scheduler = fakeScheduler();
      const startsAt = NOON + 30 * MINUTE;
      notify(storage, { eventId: "evt-a", startsAt });
      await reminderAndOutbox(storage, scheduler);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      cancelJudgment(storage.sql, target({ eventId: "evt-a", startsAt, seq: 2 }), Date.now());
      await reminderAndOutbox(storage, scheduler);
      notify(storage, { eventId: "evt-a", startsAt, version: V2, seq: 3 });
      await reminderAndOutbox(storage, scheduler);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(outboxRows(storage).map((row) => row.status)).toEqual(["sent"]);
    });
  });

  it("送る前に消えて取り下げた予定が、新しい版で戻ったら、通知する（届いていないので）", async () => {
    await start("memory-repeat-returned-withdrawn");
    const fetchMock = ntfyMock();
    await inAgent("memory-repeat-returned-withdrawn", async (storage) => {
      const scheduler = fakeScheduler();
      const startsAt = NOON + 30 * MINUTE;
      notify(storage, { eventId: "evt-a", startsAt });
      await createReminderStep().run(contextFor(storage, scheduler));

      cancelJudgment(storage.sql, target({ eventId: "evt-a", startsAt, seq: 2 }), Date.now());
      await reminderAndOutbox(storage, scheduler);
      expect(fetchMock).toHaveBeenCalledTimes(0);

      notify(storage, { eventId: "evt-a", startsAt, version: V2, seq: 3 });
      await reminderAndOutbox(storage, scheduler);

      expect(outboxRows(storage).map((row) => [row.status, row.last_error])).toEqual([
        ["expired", "withdrawn"],
        ["sent", null],
      ]);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  it("並行する巡回 2 本と、予約の callback が同時に動いても、通知は増えない", async () => {
    await start("memory-repeat-parallel");
    const fetchMock = ntfyMock();
    await inAgent("memory-repeat-parallel", async (storage) => {
      const scheduler = fakeScheduler();
      const startsAt = NOON + 30 * MINUTE;
      notify(storage, { eventId: "evt-a", startsAt });
      await reminderAndOutbox(storage, scheduler);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      const v2 = notify(storage, { eventId: "evt-a", startsAt, version: V2, seq: 2 });
      const step = createReminderStep();
      await Promise.all([
        step.run(contextFor(storage, scheduler)),
        step.run(contextFor(storage, scheduler)),
        onReminderDue(contextFor(storage), v2),
        onReminderDue(contextFor(storage), v2),
      ]);
      await outboxStep.run(contextFor(storage));

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(outboxRows(storage)).toHaveLength(1);
    });
  });

  it("送ったことのない版どうしが同時に動いても、通知は 1 件", async () => {
    await start("memory-repeat-parallel-new");
    const fetchMock = ntfyMock();
    await inAgent("memory-repeat-parallel-new", async (storage) => {
      const startsAt = NOON + 30 * MINUTE;
      const v1 = notify(storage, { eventId: "evt-a", startsAt });
      // v1 の予約が動く直前に、判定が v2 になった。v1 の callback は古いので止まる。
      const v2 = notify(storage, { eventId: "evt-a", startsAt, version: V2, seq: 2 });
      await Promise.all([
        onReminderDue(contextFor(storage), v1),
        onReminderDue(contextFor(storage), v2),
        onReminderDue(contextFor(storage), v2),
        createReminderStep().run(contextFor(storage, fakeScheduler())),
      ]);
      await outboxStep.run(contextFor(storage));

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(outboxRows(storage).map((row) => row.dedupe_key)).toEqual([reminderOutboxKey(v2)]);
    });
  });
});

describe("履歴の持ち方", () => {
  it("通知の履歴は送信箱の行、承認の履歴は提案の行。送信箱に予定名と案は入らない", async () => {
    await start("memory-history-shape");
    await inAgent("memory-history-shape", async (storage) => {
      const startsAt = NOON + 30 * MINUTE;
      const payload = notify(storage, { eventId: "evt-a", startsAt, proposal: true });
      await handleReminderDue(dueEvent(payload), contextFor(storage));

      const row = storage.sql.exec("SELECT * FROM outbox").one();
      expect(new Set(Object.keys(row))).toEqual(
        new Set([
          "attempts",
          "claimed_at",
          "created_at",
          "dedupe_key",
          "event_id",
          "event_starts_at",
          "id",
          "kind",
          "last_error",
          "proposal_id",
          "sent_at",
          "sequence_id",
          "status",
          "timing",
          "updated_at",
        ]),
      );
      const text = JSON.stringify(row);
      expect(text).not.toContain("歯医者");
      expect(text).not.toContain("保険証");

      // 承認: どの提案に・承認 / 却下が・いつ。
      const proposalId = outboxRows(storage)[0]!.proposal_id!;
      vi.setSystemTime(NOON + 3 * MINUTE);
      expect(applyResponse(storage, { proposalId, action: "approve" }, new Date())).toBe(
        "registered",
      );
      expect(
        storage.sql
          .exec("SELECT status, responded_at FROM proposals WHERE id = ?", proposalId)
          .one(),
      ).toEqual({ status: "approved", responded_at: NOON + 3 * MINUTE });
    });
  });

  it("予定に結び付かない通知（subject なし）は、いままでと同じに貯まる", async () => {
    await start("memory-history-plain");
    await inAgent("memory-history-plain", (storage) => {
      enqueueNotification(
        storage,
        {
          dedupeKey: "kakuu:plain",
          eventStartsAt: new Date(NOON + HOUR),
          kind: "preparation_reminder",
        },
        new Date(),
      );
      expect(outboxRows(storage)).toMatchObject([{ event_id: null, timing: null }]);
    });
  });
});

function seedOutbox(
  storage: DurableObjectStorage,
  key: string,
  createdAt: number,
  startsAt: number,
) {
  const { id } = enqueueNotification(
    storage,
    {
      dedupeKey: key,
      eventStartsAt: new Date(startsAt),
      kind: "preparation_reminder",
      subject: { eventId: key, timing: "one_hour_before" },
    },
    new Date(createdAt),
  );
  storage.sql.exec("UPDATE outbox SET status = 'sent', sent_at = ? WHERE id = ?", createdAt, id);
}

function seedProposal(
  storage: DurableObjectStorage,
  key: string,
  createdAt: number,
  startsAt: number,
) {
  return createProposal(
    storage,
    {
      eventId: key,
      eventVersion: V1,
      title: "架空の歯医者",
      startsAt: new Date(startsAt),
      endsAt: new Date(startsAt + HOUR),
      allDay: false,
      suggestions: ["保険証を用意する"],
    },
    new Date(createdAt),
  ).id;
}

const keys = (storage: DurableObjectStorage, table: "outbox" | "proposals") =>
  storage.sql
    .exec<{ k: string }>(
      `SELECT ${table === "outbox" ? "dedupe_key" : "event_id"} AS k FROM ${table} ORDER BY created_at`,
    )
    .toArray()
    .map((row) => row.k);

describe("90 日を過ぎた履歴を消す（pruneHistory）", () => {
  const RETENTION = 90 * DAY;

  it("保存期間は 90 日", () => {
    expect(memoryConfig.retentionMs).toBe(RETENTION);
  });

  it("ちょうど 90 日の行は残し、90 日を 1 ミリ秒でも過ぎた行を消す（通知・承認・書き換えの記録）", async () => {
    await start("memory-prune-boundary");
    await inAgent("memory-prune-boundary", (storage) => {
      const sql = storage.sql;
      const edge = NOON - RETENTION;
      for (const [key, createdAt] of [
        ["over", edge - 1],
        ["exact", edge],
        ["recent", NOON - DAY],
      ] as const) {
        seedOutbox(storage, key, createdAt, createdAt + HOUR);
        seedProposal(storage, key, createdAt, createdAt + HOUR);
        sql.exec("INSERT INTO instruction_changes (at, chars) VALUES (?, 1)", createdAt);
      }
      writeInstructions(sql, "歯医者は前日に知らせて", edge - DAY);
      sql.exec("DELETE FROM instruction_changes WHERE at = ?", edge - DAY);

      expect(pruneHistory(sql, NOON)).toEqual({
        notifications: 1,
        approvals: 1,
        instructionChanges: 1,
        inboxEvents: 0,
        prepTasks: 0,
        judgments: 0,
      });
      expect(keys(storage, "outbox")).toEqual(["exact", "recent"]);
      expect(keys(storage, "proposals")).toEqual(["exact", "recent"]);
      expect(sql.exec("SELECT at FROM instruction_changes ORDER BY at").toArray()).toEqual([
        { at: edge },
        { at: NOON - DAY },
      ]);
      // 指示そのものは、古くても消えない。
      expect(readInstructions(sql)).toBe("歯医者は前日に知らせて");

      // 1 ミリ秒たつと、ちょうど 90 日だった行が消える。
      expect(pruneHistory(sql, NOON + 1)).toEqual({
        notifications: 1,
        approvals: 1,
        instructionChanges: 1,
        inboxEvents: 0,
        prepTasks: 0,
        judgments: 0,
      });
      expect(keys(storage, "outbox")).toEqual(["recent"]);
    });
  });

  it("消す行が無ければ、何も書かない。読む行数は、新しい行が溜まっていても増えない", async () => {
    await start("memory-prune-noop");
    await inAgent("memory-prune-noop", (storage) => {
      for (let index = 0; index < 200; index += 1) {
        seedOutbox(storage, `n-${index}`, NOON - DAY - index, NOON - DAY);
        seedProposal(storage, `n-${index}`, NOON - DAY - index, NOON - DAY);
      }
      const count = countRows(storage);
      expect(pruneHistory(storage.sql, NOON)).toEqual({
        notifications: 0,
        approvals: 0,
        instructionChanges: 0,
        inboxEvents: 0,
        prepTasks: 0,
        judgments: 0,
      });
      expect(count().written).toBe(0);
      // 実測 17 行（表の大きさによらない）。
      expect(count().read).toBeLessThanOrEqual(17);
    });
  });

  it("1 回に消すのは表ごとに上限まで。古い順に消し、残りは次の回に消す", async () => {
    const log = await start("memory-prune-limit");
    await inAgent("memory-prune-limit", (storage) => {
      const old = NOON - RETENTION - DAY;
      for (let index = 0; index < 7; index += 1) {
        seedOutbox(storage, `o-${index}`, old + index, old + HOUR);
        seedProposal(storage, `o-${index}`, old + index, old + HOUR);
      }
      expect(pruneHistory(storage.sql, NOON, { limit: 5 })).toMatchObject({
        notifications: 5,
        approvals: 5,
      });
      expect(keys(storage, "outbox")).toEqual(["o-5", "o-6"]);
      expect(keys(storage, "proposals")).toEqual(["o-5", "o-6"]);
      expect(pruneHistory(storage.sql, NOON, { limit: 5 })).toMatchObject({
        notifications: 2,
        approvals: 2,
      });
      expect(pruneHistory(storage.sql, NOON, { limit: 5 })).toMatchObject({
        notifications: 0,
        approvals: 0,
      });
    });
    expect(memoryConfig.pruneLimit).toBe(25);
    const lines = logLines(log).filter((line) => line.includes('"event":"memory_prune"'));
    expect(lines.map((line) => JSON.parse(line))).toEqual([
      {
        event: "memory_prune",
        notifications: 5,
        approvals: 5,
        instructionChanges: 0,
        inboxEvents: 0,
        prepTasks: 0,
        judgments: 0,
      },
      {
        event: "memory_prune",
        notifications: 2,
        approvals: 2,
        instructionChanges: 0,
        inboxEvents: 0,
        prepTasks: 0,
        judgments: 0,
      },
    ]);
  });

  it("まだ始まっていない予定の行は、古くても消さない（重複の抑止と承認に使う）", async () => {
    await start("memory-prune-future");
    await inAgent("memory-prune-future", (storage) => {
      const old = NOON - RETENTION - DAY;
      seedOutbox(storage, "future", old, NOON + HOUR);
      const proposalId = seedProposal(storage, "future", old, NOON + HOUR);
      seedOutbox(storage, "started", old, NOON);
      seedProposal(storage, "started", old, NOON);

      expect(pruneHistory(storage.sql, NOON)).toMatchObject({ notifications: 1, approvals: 1 });
      expect(keys(storage, "outbox")).toEqual(["future"]);
      expect(getProposal(storage.sql, proposalId)?.status).toBe("pending");
      expect(
        findNotified(
          storage.sql,
          { eventId: "future", startsAt: NOON + HOUR, timing: "one_hour_before" },
          "k",
        ),
      ).toMatchObject({ status: "sent" });
    });
  });

  it("指示・未処理の受信箱は消さない。判定・準備タスク・受信箱の済んだ行は、同じ条件で消す", async () => {
    await start("memory-prune-scope");
    await inAgent("memory-prune-scope", (storage) => {
      const sql = storage.sql;
      const old = NOON - RETENTION - DAY;
      vi.setSystemTime(old);
      const payload = notify(storage, { eventId: "evt-a", startsAt: old + HOUR, proposal: true });
      handleReminderDue(dueEvent(payload), contextFor(storage));
      const proposalId = outboxRows(storage)[0]!.proposal_id!;
      applyResponse(storage, { proposalId, action: "approve" }, new Date(old));
      const at = new Date(old).toISOString();
      for (const status of ["done", "pending"]) {
        sql.exec(
          "INSERT INTO inbox_events (type, dedupe_key, payload, status, created_at, updated_at) VALUES ('x', ?, '{}', ?, ?, ?)",
          status,
          status,
          at,
          at,
        );
      }
      vi.setSystemTime(NOON);
      const before = (table: string) =>
        sql.exec<{ n: number }>(`SELECT count(*) AS n FROM ${table}`).one().n;
      const counts = Object.fromEntries(["instructions"].map((t) => [t, before(t)]));
      expect(before("prep_tasks")).toBe(1);
      expect(before("judgments")).toBe(1);

      expect(pruneHistory(sql, NOON)).toEqual({
        notifications: 1,
        approvals: 1,
        instructionChanges: 0,
        inboxEvents: 1,
        prepTasks: 1,
        judgments: 1,
      });

      for (const [table, n] of Object.entries(counts))
        expect([table, before(table)]).toEqual([table, n]);
      expect(before("prep_tasks")).toBe(0);
      expect(before("judgments")).toBe(0);
      expect(sql.exec("SELECT dedupe_key AS k FROM inbox_events").toArray()).toEqual([
        { k: "pending" },
      ]);
      expect(getProposal(sql, proposalId)).toBeUndefined();
    });
  });

  it("巡回の step（memory）が、実時刻で消す", async () => {
    await start("memory-prune-step");
    await inAgent("memory-prune-step", async (storage) => {
      const old = NOON - RETENTION - 1;
      seedOutbox(storage, "old", old, old + HOUR);
      seedOutbox(storage, "new", NOON - RETENTION, NOON - RETENTION + HOUR);
      expect(memoryStep.name).toBe("memory");
      await memoryStep.run(contextFor(storage));
      expect(keys(storage, "outbox")).toEqual(["new"]);
    });
  });
});

describe("マイグレーション 0008", () => {
  it("一覧の 8 番目に入っている", () => {
    expect(migrations[7]).toBe(m0008);
    expect(migrations.length).toBeGreaterThanOrEqual(8);
  });

  it("いままでの送信箱の行に、予定の ID と timing を埋める（形の合わない行は NULL のまま）", async () => {
    await start("memory-migrate-backfill");
    await inAgent("memory-migrate-backfill", (storage) => {
      const sql = storage.sql;
      // 0007 までの形に戻す（0008 が足した表・列・索引を外す）。
      sql.exec("DROP TABLE instructions");
      sql.exec("DROP TABLE instruction_changes");
      sql.exec("DROP INDEX proposals_created");
      sql.exec("DROP TABLE outbox");
      m0003.up(sql);
      sql.exec("ALTER TABLE outbox ADD COLUMN proposal_id TEXT");

      const insert = (key: string, status: string) =>
        sql.exec(
          `INSERT INTO outbox (dedupe_key, sequence_id, kind, event_starts_at, status, created_at, updated_at)
           VALUES (?, ?, 'preparation_reminder', ?, ?, ?, ?)`,
          key,
          crypto.randomUUID(),
          NOON + HOUR,
          status,
          NOON,
          NOON,
        );
      const v1 = { eventId: 'evt-"a"', eventVersion: V1, timing: "one_hour_before" as const };
      // main では、版が違えば同じ予定に 2 件送れていた。重複があっても、マイグレーションは通る。
      insert(reminderOutboxKey(v1), "sent");
      insert(reminderOutboxKey({ ...v1, eventVersion: V2 }), "sent");
      insert(reminderOutboxKey({ ...v1, eventId: "evt-b", timing: "evening_before" }), "expired");
      insert("kakuu-event-1:reminder", "sent");
      insert("reminder:こわれた", "sent");
      insert('reminder:["evt-c","v","いつか"]', "sent");
      insert('reminder:[1,"v","one_hour_before"]', "sent");
      insert("reminder:[", "sent");
      insert('reminder:{"a":1}', "sent");

      m0008.up(sql);

      expect(sql.exec("SELECT event_id, timing FROM outbox ORDER BY id").toArray()).toEqual([
        { event_id: 'evt-"a"', timing: "one_hour_before" },
        { event_id: 'evt-"a"', timing: "one_hour_before" },
        { event_id: "evt-b", timing: "evening_before" },
        { event_id: null, timing: null },
        { event_id: null, timing: null },
        { event_id: null, timing: null },
        { event_id: null, timing: null },
        { event_id: null, timing: null },
        { event_id: null, timing: null },
      ]);
      // 埋めた行で、繰り返しの抑止が効く。
      expect(
        findNotified(
          sql,
          { eventId: 'evt-"a"', startsAt: NOON + HOUR, timing: "one_hour_before" },
          reminderOutboxKey({ ...v1, eventVersion: V3 }),
        ),
      ).toMatchObject({ status: "sent" });
      expect(readInstructions(sql)).toBe("");
    });
  });
});

describe("無料枠（書き込みの行数）", () => {
  it("通知 1 件・承認 1 件・削除の書き込みは、README の概算に収まる", async () => {
    await start("memory-rows");
    await inAgent("memory-rows", (storage) => {
      const sql = storage.sql;
      const startsAt = NOON + 30 * MINUTE;
      const measure = (run: () => void) => {
        const count = countRows(storage);
        run();
        const result = count();
        vi.mocked(sql.exec).mockRestore();
        return result;
      };

      const plain = measure(() =>
        enqueueNotification(
          storage,
          {
            dedupeKey: "kakuu:plain",
            eventStartsAt: new Date(startsAt),
            kind: "preparation_reminder",
          },
          new Date(),
        ),
      );
      const withSubject = measure(() =>
        enqueueNotification(
          storage,
          {
            dedupeKey: "kakuu:subject",
            eventStartsAt: new Date(startsAt),
            kind: "preparation_reminder",
            subject: { eventId: "evt-a", timing: "one_hour_before" },
          },
          new Date(),
        ),
      );
      const proposal = measure(() =>
        createProposal(storage, {
          eventId: "evt-a",
          eventVersion: V1,
          title: "架空の歯医者",
          startsAt: new Date(startsAt),
          endsAt: new Date(startsAt + HOUR),
          allDay: false,
          suggestions: ["保険証を用意する"],
        }),
      );
      const lookup = measure(() =>
        findNotified(sql, { eventId: "evt-a", startsAt, timing: "one_hour_before" }, "k"),
      );
      const prune = measure(() => pruneHistory(sql, startsAt + 90 * DAY + HOUR));
      const pruneNothing = measure(() => pruneHistory(sql, startsAt + 90 * DAY + HOUR));

      // 実測（索引の分を含む）。0008 が足した索引の分は、通知 +2 行（outbox_created・outbox_subject）、
      // 提案 +1 行（proposals_created）。
      expect(plain.written).toBe(5);
      expect(withSubject.written).toBe(6);
      expect(proposal.written).toBe(4);
      expect(lookup).toEqual({ read: 1, written: 0 });
      // 通知 2 件と提案 1 件の削除。SQLite が数えるのは 1 件 1 行（README では索引の分を多めに見る）。
      expect(prune.written).toBe(3);
      expect(pruneNothing).toEqual({ read: 17, written: 0 });
    });
  });
});

// ISH-330・ISH-333。判定し直し = 同じ版の予定に、新しい出来事（受信箱の ID が大きい）で判定を書き直すこと。
// 消えて（「削除」で判定を取り消して）同じ版のまま戻った「追加」で起きる。
// 控えが丸ごと失われた「追加」は、有効な判定を据え置くので、判定し直しにならない（ISH-333）。
/** 同じ版（V1）のまま、前の判定を取り消す（判定の処理が LLM の前に書く行）。 */
const cancelSameVersion = (storage: DurableObjectStorage, startsAt: number, seq: number) =>
  cancelJudgment(storage.sql, target({ eventId: "evt-a", startsAt, seq }), Date.now());

/** 送信箱の行を、状態だけ書き換える（送れた・失敗・始まって終えた行を作る）。 */
const setOutbox = (storage: DurableObjectStorage, status: string, lastError: string | null) =>
  storage.sql.exec("UPDATE outbox SET status = ?, last_error = ?", status, lastError);

/** 通知を貯めて（送信待ち）、予定が消えて取り下げたところまで進める。 */
const withdrawn = async (
  storage: DurableObjectStorage,
  scheduler: ReminderScheduler,
  startsAt: number,
) => {
  // 通知を貯めたが、まだ送っていない（夜間・1 日の上限・送信の失敗で持ち越した状態）。
  notify(storage, { eventId: "evt-a", startsAt });
  await createReminderStep().run(contextFor(storage, scheduler));
  expect(outboxRows(storage).map((row) => row.status)).toEqual(["pending"]);
  // 予定が消えた。送信待ちの通知を取り下げる。
  cancelSameVersion(storage, startsAt, 2);
  await reminderAndOutbox(storage, scheduler);
  expect(outboxRows(storage).map((row) => [row.status, row.last_error])).toEqual([
    ["expired", "withdrawn"],
  ]);
};

describe("同じ版の判定し直しと通知", () => {
  it("送れたあとに、同じ版・同じ timing で判定し直しても、通知は増えない（送信箱のキーで止まる）", async () => {
    await start("rejudge-same-sent");
    const fetchMock = ntfyMock();
    await inAgent("rejudge-same-sent", async (storage) => {
      const scheduler = fakeScheduler();
      const startsAt = NOON + 30 * MINUTE;
      notify(storage, { eventId: "evt-a", startsAt });
      await reminderAndOutbox(storage, scheduler);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // 取り消しと判定し直しの間に巡回が挟まっても（LLM が使えず、次の巡回へ回した場合）、同じ。
      cancelSameVersion(storage, startsAt, 2);
      await reminderAndOutbox(storage, scheduler);
      notify(storage, { eventId: "evt-a", startsAt, seq: 2 });
      await reminderAndOutbox(storage, scheduler);
      vi.setSystemTime(NOON + 15 * MINUTE);
      await reminderAndOutbox(storage, scheduler);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(outboxRows(storage).map((row) => row.status)).toEqual(["sent"]);
      expect(
        storage.sql
          .exec("SELECT count(*) AS n FROM inbox_events WHERE type = ?", REMINDER_DUE)
          .one(),
      ).toEqual({ n: 1 });
    });
  });

  it("通知の時刻より前に判定し直しても、通知は 1 件", async () => {
    await start("rejudge-same-before-due");
    const fetchMock = ntfyMock();
    await inAgent("rejudge-same-before-due", async (storage) => {
      const scheduler = fakeScheduler();
      const startsAt = NOON + 2 * HOUR;
      notify(storage, { eventId: "evt-a", startsAt });
      await reminderAndOutbox(storage, scheduler);
      cancelSameVersion(storage, startsAt, 2);
      await reminderAndOutbox(storage, scheduler);
      const again = notify(storage, { eventId: "evt-a", startsAt, seq: 2 });
      await reminderAndOutbox(storage, scheduler);
      expect(fetchMock).toHaveBeenCalledTimes(0);
      expect((await scheduler.list()).map((item) => item.payload)).toEqual([again]);

      vi.setSystemTime(again.at);
      await onReminderDue(contextFor(storage), again);
      await reminderAndOutbox(storage, scheduler);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(outboxRows(storage).map((row) => row.status)).toEqual(["sent"]);
    });
  });

  it("控えを失って同じ版の「追加」が入り直しても、LLM を呼ばず timing は変わらない。2 件目は届かない", async () => {
    // 翌日 10:00 開始の予定を、前日の夕方に通知済み。判定し直せば、LLM は「1 時間前」と答える。
    const now = jst("2027-05-10T18:30:00");
    await start("readded-other-timing", now);
    const fetchMock = ntfyMock();
    await inAgent("readded-other-timing", async (storage) => {
      const scheduler = fakeScheduler();
      const startsAt = jst("2027-05-11T10:00:00");
      notify(storage, { eventId: "evt-a", startsAt, timing: "evening_before" });
      await reminderAndOutbox(storage, scheduler);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      const generate = vi.fn(async () => {
        throw new Error("LLM を呼んではいけない");
      });
      const handle = createCalendarJudgeHandler({ generate: () => generate });
      const payload = {
        change: "added",
        eventId: "evt-a",
        title: "架空の歯医者",
        start: new Date(startsAt).toISOString(),
        end: new Date(startsAt + HOUR).toISOString(),
        allDay: false,
        updated: V1,
      };
      await handle(
        { id: 2, type: "calendar.event_changed", dedupeKey: "k", payload, attempts: 1 },
        contextFor(storage),
      );
      expect(generate).not.toHaveBeenCalled();

      await reminderAndOutbox(storage, scheduler);
      // 「1 時間前」の時刻になっても、通知は増えない。
      vi.setSystemTime(startsAt - HOUR);
      await reminderAndOutbox(storage, scheduler);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(outboxRows(storage).map((row) => [row.status, row.timing])).toEqual([
        ["sent", "evening_before"],
      ]);
      expect(await scheduler.list()).toEqual([]);
    });
  });

  it("【残る制限】消えた予定が同じ版で戻り、判定し直しで timing が変わると、もう 1 件届く", async () => {
    // 「削除」が判定を取り消したあとは、前の timing が残らない。LLM が違う timing を答えると、別の内容になる。
    const now = jst("2027-05-10T18:30:00");
    await start("rejudge-other-timing", now);
    const fetchMock = ntfyMock();
    await inAgent("rejudge-other-timing", async (storage) => {
      const scheduler = fakeScheduler();
      const startsAt = jst("2027-05-11T10:00:00");
      notify(storage, { eventId: "evt-a", startsAt, timing: "evening_before" });
      await reminderAndOutbox(storage, scheduler);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      cancelSameVersion(storage, startsAt, 2);
      const again = notify(storage, {
        eventId: "evt-a",
        startsAt,
        timing: "one_hour_before",
        seq: 3,
      });
      await reminderAndOutbox(storage, scheduler);
      vi.setSystemTime(again.at);
      await reminderAndOutbox(storage, scheduler);

      // timing が違う通知は「別の内容」として扱う（findNotified は timing まで見る）。
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(outboxRows(storage).map((row) => [row.status, row.timing])).toEqual([
        ["sent", "evening_before"],
        ["sent", "one_hour_before"],
      ]);
    });
  });

  it("送る前に取り下げた通知は、同じ版で予定が戻ったら、送信待ちに戻して送る（1 件だけ）", async () => {
    const log = await start("restore-withdrawn");
    const fetchMock = ntfyMock();
    await inAgent("restore-withdrawn", async (storage) => {
      const scheduler = fakeScheduler();
      const startsAt = NOON + 30 * MINUTE;
      await withdrawn(storage, scheduler, startsAt);

      // 同じ版のまま戻り、「知らせる」になった。
      notify(storage, { eventId: "evt-a", startsAt, seq: 3 });
      await reminderAndOutbox(storage, scheduler);
      // 行は増やさない。同じ行を戻して送る。
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(outboxRows(storage).map((row) => [row.id, row.status, row.last_error])).toEqual([
        [1, "sent", null],
      ]);

      // 巡回を重ねても、送信済みの行は戻さない。
      vi.setSystemTime(NOON + 15 * MINUTE);
      await reminderAndOutbox(storage, scheduler);
      await reminderAndOutbox(storage, scheduler);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(
        storage.sql
          .exec("SELECT count(*) AS n FROM inbox_events WHERE type = ?", REMINDER_DUE)
          .one(),
      ).toEqual({ n: 1 });
    });
    expect(requeuedTotal(log)).toBe(1);
    expect(logLines(log).filter((line) => line.includes('"result":"restored"'))).toHaveLength(1);
  });

  it("戻すのと送るのが別の巡回でも、並行に 2 本動いても、戻るのは 1 回", async () => {
    await start("restore-twice");
    const fetchMock = ntfyMock();
    await inAgent("restore-twice", async (storage) => {
      const scheduler = fakeScheduler();
      const startsAt = NOON + 30 * MINUTE;
      await withdrawn(storage, scheduler, startsAt);
      notify(storage, { eventId: "evt-a", startsAt, seq: 3 });

      // 突き合わせだけが 2 本並んで動き、送信箱の前に落ちた。
      await Promise.all([
        createReminderStep().run(contextFor(storage, scheduler)),
        createReminderStep().run(contextFor(storage, scheduler)),
      ]);
      expect(outboxRows(storage).map((row) => row.status)).toEqual(["pending"]);

      await reminderAndOutbox(storage, scheduler);
      await reminderAndOutbox(storage, scheduler);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(outboxRows(storage).map((row) => row.status)).toEqual(["sent"]);
    });
  });

  it("消えたままの予定・「黙る」で戻った予定の通知は、取り下げたまま", async () => {
    await start("restore-not-back");
    const fetchMock = ntfyMock();
    await inAgent("restore-not-back", async (storage) => {
      const scheduler = fakeScheduler();
      const startsAt = NOON + 30 * MINUTE;
      await withdrawn(storage, scheduler, startsAt);

      // 消えたまま（判定は取り消し）。
      vi.setSystemTime(NOON + 5 * MINUTE);
      await reminderAndOutbox(storage, scheduler);
      // 同じ版で戻ったが、「黙る」になった。
      saveJudgment(
        storage.sql,
        target({ eventId: "evt-a", startsAt, seq: 3 }),
        { decision: "silent", timing: null, proposalId: null },
        Date.now(),
      );
      await reminderAndOutbox(storage, scheduler);

      expect(fetchMock).toHaveBeenCalledTimes(0);
      expect(outboxRows(storage).map((row) => [row.status, row.last_error])).toEqual([
        ["expired", "withdrawn"],
      ]);
    });
  });

  it("戻したときに予定が始まっていたら、送らない（遅れて動いた予約と同じ）", async () => {
    await start("restore-started");
    const fetchMock = ntfyMock();
    await inAgent("restore-started", async (storage) => {
      const scheduler = fakeScheduler();
      const startsAt = NOON + 30 * MINUTE;
      await withdrawn(storage, scheduler, startsAt);

      notify(storage, { eventId: "evt-a", startsAt, seq: 3 });
      vi.setSystemTime(startsAt);
      await reminderAndOutbox(storage, scheduler);
      // 突き合わせを通さずに、遅れた予約が直に動いても同じ。
      handleReminderDue(
        dueEvent({
          eventId: "evt-a",
          eventVersion: V1,
          timing: "one_hour_before",
          at: startsAt - HOUR,
          startsAt,
        }),
        contextFor(storage),
      );
      await outboxStep.run(contextFor(storage));

      expect(fetchMock).toHaveBeenCalledTimes(0);
      expect(outboxRows(storage).map((row) => [row.status, row.last_error])).toEqual([
        ["expired", "withdrawn"],
      ]);
    });
  });

  it("戻した通知も、夜間は送らず、1 日 3 件の上限に数える", async () => {
    // 21:50 に戻し、22:00 を過ぎてから送信箱が動く。翌朝 7:00 に送る。
    const evening = jst("2027-05-10T21:40:00");
    await start("restore-rules", evening);
    const fetchMock = ntfyMock();
    await inAgent("restore-rules", async (storage) => {
      const scheduler = fakeScheduler();
      const startsAt = jst("2027-05-11T09:00:00");
      notify(storage, { eventId: "evt-a", startsAt, timing: "evening_before" });
      await createReminderStep().run(contextFor(storage, scheduler));
      cancelSameVersion(storage, startsAt, 2);
      await createReminderStep().run(contextFor(storage, scheduler));
      expect(outboxRows(storage).map((row) => row.last_error)).toEqual(["withdrawn"]);
      notify(storage, { eventId: "evt-a", startsAt, timing: "evening_before", seq: 3 });

      vi.setSystemTime(jst("2027-05-10T22:05:00"));
      await reminderAndOutbox(storage, scheduler);
      expect(fetchMock).toHaveBeenCalledTimes(0);
      expect(outboxRows(storage).map((row) => row.status)).toEqual(["pending"]);

      // 翌朝。今日の分がすでに 3 件送れていたら、戻した通知は送らない（持ち越す）。
      const morning = jst("2027-05-11T07:05:00");
      vi.setSystemTime(morning);
      for (const key of ["kakuu:1", "kakuu:2", "kakuu:3"]) {
        enqueueNotification(
          storage,
          { dedupeKey: key, eventStartsAt: new Date(startsAt), kind: "preparation_reminder" },
          new Date(),
        );
        storage.sql.exec(
          "UPDATE outbox SET status = 'sent', sent_at = ? WHERE dedupe_key = ?",
          morning,
          key,
        );
      }
      await reminderAndOutbox(storage, scheduler);
      expect(fetchMock).toHaveBeenCalledTimes(0);
      expect(outboxRows(storage)[0]).toMatchObject({ status: "pending" });
    });
  });

  it.each([
    ["送れた行", "sent", null],
    ["送信中の行", "sending", null],
    ["失敗の行", "failed", "http_500"],
    ["予定が始まって終えた行（理由が withdrawn でない expired）", "expired", null],
  ])("%s は、同じ版で判定し直しても戻さない", async (_label, status, lastError) => {
    const name = `restore-never-${status}-${lastError ?? "none"}`;
    await start(name);
    const fetchMock = ntfyMock();
    await inAgent(name, async (storage) => {
      const scheduler = fakeScheduler();
      const startsAt = NOON + 30 * MINUTE;
      const payload = notify(storage, { eventId: "evt-a", startsAt });
      await createReminderStep().run(contextFor(storage, scheduler));
      setOutbox(storage, status, lastError);
      storage.sql.exec("UPDATE outbox SET claimed_at = ?, sent_at = ?", Date.now(), Date.now());

      cancelSameVersion(storage, startsAt, 2);
      await createReminderStep().run(contextFor(storage, scheduler));
      notify(storage, { eventId: "evt-a", startsAt, seq: 3 });
      await createReminderStep().run(contextFor(storage, scheduler));
      // 突き合わせを通さない呼び出しでも、戻さない。
      expect(queueReminder(storage, payload)).toBe(false);

      expect(outboxRows(storage).map((row) => [row.status, row.last_error])).toEqual([
        [status, lastError],
      ]);
      expect(fetchMock).toHaveBeenCalledTimes(0);
    });
  });

  it("戻すとき、ボタンの行き先を、いまの判定の提案に付け替える", async () => {
    await start("restore-relink");
    ntfyMock();
    await inAgent("restore-relink", async (storage) => {
      const scheduler = fakeScheduler();
      const startsAt = NOON + 30 * MINUTE;
      notify(storage, { eventId: "evt-a", startsAt, proposal: true });
      await createReminderStep().run(contextFor(storage, scheduler));
      const first = outboxRows(storage)[0]!.proposal_id;
      expect(first).not.toBeNull();
      cancelSameVersion(storage, startsAt, 2);
      await createReminderStep().run(contextFor(storage, scheduler));

      // 版は同じまま、提案だけが新しい（架空の ID の代わりに、別の版の提案を作って結ぶ）。
      const other = createProposal(storage, {
        eventId: "evt-b",
        eventVersion: V1,
        title: "架空の面談",
        startsAt: new Date(startsAt),
        endsAt: new Date(startsAt + HOUR),
        allDay: false,
        suggestions: ["資料を読む"],
      }).id;
      saveJudgment(
        storage.sql,
        target({ eventId: "evt-a", startsAt, seq: 3 }),
        { decision: "notify", timing: "one_hour_before", proposalId: other },
        Date.now(),
      );
      await createReminderStep().run(contextFor(storage, scheduler));

      expect(outboxRows(storage).map((row) => [row.status, row.proposal_id])).toEqual([
        ["pending", other],
      ]);
    });
  });
});

const requeuedTotal = (log: { mock: { calls: unknown[][] } }) =>
  logLines(log)
    .filter((line) => line.includes('"event":"reminder_sync"'))
    .map((line) => (JSON.parse(line) as { requeued: number }).requeued)
    .reduce((sum, n) => sum + n, 0);

describe("reminder_sync の requeued（ISH-330）", () => {
  it("未処理の reminder.due が残っている予定は、貯め直しに数えない（通知は 1 件）", async () => {
    const log = await start("requeued-open-due");
    const fetchMock = ntfyMock();
    await inAgent("requeued-open-due", async (storage) => {
      const scheduler = fakeScheduler();
      const startsAt = NOON + 30 * MINUTE;
      const payload = notify(storage, { eventId: "evt-a", startsAt });
      // 予約の callback が受信箱に入れたあと、処理の前に止まった。
      expect(enqueueDue(storage, payload)).toBe(true);

      await reminderAndOutbox(storage, scheduler);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(outboxRows(storage).map((row) => row.status)).toEqual(["sent"]);
      expect(
        storage.sql
          .exec("SELECT status, attempts FROM inbox_events WHERE type = ?", REMINDER_DUE)
          .toArray(),
      ).toEqual([{ status: "done", attempts: 1 }]);
    });
    expect(requeuedTotal(log)).toBe(0);
    expect(logLines(log).filter((line) => line.includes('"result":"duplicate"'))).toEqual([]);
  });

  it("ほかの巡回が処理中の reminder.due も、貯め直しに数えない。失敗で終わったら貯め直す", async () => {
    const log = await start("requeued-processing-due");
    const fetchMock = ntfyMock();
    await inAgent("requeued-processing-due", async (storage) => {
      const scheduler = fakeScheduler();
      const startsAt = NOON + 30 * MINUTE;
      const payload = notify(storage, { eventId: "evt-a", startsAt });
      enqueueDue(storage, payload);
      storage.sql.exec(
        "UPDATE inbox_events SET status = 'processing', attempts = 1, lease_until = ?",
        NOON + 10 * MINUTE,
      );

      await reminderAndOutbox(storage, scheduler);
      expect(outboxRows(storage)).toEqual([]);
      expect(requeuedTotal(log)).toBe(0);

      // 処理が通知を貯めないまま「失敗」で終わった。受信箱には二度と入らないので、貯め直す。
      storage.sql.exec("UPDATE inbox_events SET status = 'failed', lease_until = NULL");
      await reminderAndOutbox(storage, scheduler);
      await reminderAndOutbox(storage, scheduler);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(outboxRows(storage).map((row) => row.status)).toEqual(["sent"]);
    });
    expect(requeuedTotal(log)).toBe(1);
  });
});
