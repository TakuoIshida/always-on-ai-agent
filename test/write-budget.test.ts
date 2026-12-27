import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  GOOGLE_CALENDAR_API,
  GOOGLE_TOKEN_URL,
  MAX_PAGES,
  PAGE_SIZE,
} from "../src/calendar/google";
import { inboxConfig } from "../src/inbox/config";
import { memoryConfig, pruneHistory } from "../src/memory";
import { PATROL_INTERVAL_SECONDS } from "../src/patrol/run";
import { patrolSteps } from "../src/patrol/steps";
import { llmEstimate, runlogConfig } from "../src/runlog/config";
import { neuronsPerCall } from "../src/runlog/llm";
import { pruneRunlog, type StepRecord } from "../src/runlog/patrol";
import { buildStatus } from "../src/runlog/status";
import { inAgent } from "./runlog-helpers";

// ISH-335。書き込みの行数（SQLite 版 Durable Objects の無料枠は 10 万行/日）を、実測と式で固定する。
// - 実測: Agent の巡回を通しで動かし、step ごとの rowsWritten（索引の分を含む。課金に使う値）を数える。
// - 式: 全部の step が同時に上限に張り付いたときの 1 日の合計。README の「書き込みの行数（最悪値）」と同じ。
// 設定（巡回の件数・削除の上限など）を変えて枠を超えたら、ここで落ちる。

const AGENT = "write-budget";

// 時計を止める前に、Agent を実時刻で起こしておく（test/approval-wired.test.ts と同じ理由）。
// 止める日時は実時刻より先にする。過去にすると、予約のアラームが実時間ですぐ鳴り続ける。
beforeAll(async () => {
  await inAgent(AGENT, () => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// ---- 式（README の「書き込みの行数（最悪値）」と同じ） ----

const FREE_ROWS_WRITTEN_PER_DAY = 100_000;
/** 余裕 2 割の目安。 */
const TARGET_ROWS_PER_DAY = 80_000;
const RUNS_PER_DAY = (24 * 60 * 60) / PATROL_INTERVAL_SECONDS;

/**
 * 1 回あたりの行数。「実測」は下のテストが同じ値を確かめる。「概算」は SDK の中の書き込みで、
 * 手元で数えられない分（アラームの設定は SQL を通らない）。README の「通知の予約」の数字。
 */
const ROWS = {
  /** 実測。巡回の記録: 開始 3（行・索引・AUTOINCREMENT）+ 終了 1。 */
  runlog: 4,
  /** 概算（未実測・多め）。巡回そのものの予約: 実行中の印・次の時刻・アラームの設定・予備のアラーム。 */
  sdkPatrol: 10,
  /** 実測。カレンダーの状態（最後に反映した巡回の時刻）。 */
  calendarState: 1,
  /** 実測。予定の変化 1 件: 控え 1 + 受信箱に入れる 4。 */
  calendarChange: 5,
  /** 実測。受信箱の 1 件を取る 2 + 結果を書く 2。 */
  inboxClaimFinish: 4,
  /** 実測（README の「無料枠（概算）」）。判定の取り消し。LLM を呼ばない出来事（削除・始まった予定）も書く。 */
  judgmentCancel: 2,
  /** 実測。LLM で判定した 1 件: 判定の保存 + LLM の記録 3 + 提案 4（取り消しの 2 行を除く）。 */
  judged: 9,
  /** 実測（LLM の記録 1 回 3 行）。提供元を切り替えたときの 2 回目。 */
  llmSecondAttempt: 3,
  /** 概算。予約を作る 2（実測は SQL の 1 行。アラームの設定 1 行は数えられない）。 */
  scheduleCreate: 2,
  /** 概算（未実測）。予約の実行。取り消し（2 行）より多いので、こちらで数える。 */
  scheduleRun: 5,
  /** 実測。通知の時刻の出来事: 入れる 4 + 取る 2 + 結果 2。 */
  reminderDue: 8,
  /** 実測。通知を送信箱に貯める。 */
  outboxQueue: 6,
  /** 実測。送信（送信中にする 2 + 送れた 2）。期限切れ・取り下げはこれより少ない。 */
  outboxSettle: 4,
  /** 実測。承認の返答を受信箱に入れる。 */
  approvalEnqueue: 4,
  /** 実測。承認の反映: 提案の状態 + 準備タスクの登録（取る・結果の 4 行は受信箱の件数に入れてある）。 */
  approvalApply: 4,
} as const;

/** 削除 1 行を、多めに何行と数えるか。実測は 1 行。表の行 1 + 索引の数は、どの表も 6 以下（下のテスト）。 */
const DELETE_ROWS_PESSIMISTIC = 6;

/** LLM の無料枠で 1 日に判定できる件数の見積もり（Workers AI 約 379 回 + OpenRouter 50 回）。 */
function llmCallsPerDay(): number {
  const neurons = neuronsPerCall("@cf/google/gemma-4-26b-a4b-it");
  if (neurons === null) throw new Error("単価が無い");
  return (
    Math.floor(llmEstimate.freePerDay["workers-ai"]!.limit / neurons) +
    llmEstimate.freePerDay.openrouter!.limit
  );
}

/** 表ごとの、表の行 1 + 索引の数（削除 1 行で書きうる行数の、構造上の上限）。下のテストが実際の表と比べる。 */
const DELETE_ROWS_BY_TABLE = {
  inbox_events: 4,
  prep_tasks: 3,
  judgments: 3,
  outbox: 5,
  proposals: 4,
  instruction_changes: 2,
  patrol_runs: 2,
  llm_calls: 2,
  control_events: 1,
} as const;

/** 履歴の 6 表を、合計の上限まで消したときの行数。1 行あたりが多い表から、表ごとの上限まで詰める。 */
function historyPruneRowsStructural(): number {
  // 1 行あたりが多い順に並べてある。
  const perRow = [
    DELETE_ROWS_BY_TABLE.outbox,
    DELETE_ROWS_BY_TABLE.inbox_events,
    DELETE_ROWS_BY_TABLE.proposals,
    DELETE_ROWS_BY_TABLE.prep_tasks,
    DELETE_ROWS_BY_TABLE.judgments,
    DELETE_ROWS_BY_TABLE.instruction_changes,
  ];
  if (perRow.some((cost, index) => index > 0 && cost > perRow[index - 1]!)) {
    throw new Error("多い順に並んでいない");
  }
  let remaining = memoryConfig.pruneTotalPerRun;
  let rows = 0;
  for (const cost of perRow) {
    const take = Math.min(memoryConfig.pruneLimit, remaining);
    rows += take * cost;
    remaining -= take;
  }
  return rows;
}

/**
 * 全部の step が同時に上限に張り付いた 1 日の、書き込みの行数。
 * `deleteRows`: 削除 1 行の数え方。"measured" = 1 行（手元の実測）、"structural" = 表の行 + 索引の数、
 * "pessimistic" = 一律 6 行。
 */
function worstRowsPerDay(deleteRows: "measured" | "structural" | "pessimistic") {
  const slots = inboxConfig.maxEventsPerRun * RUNS_PER_DAY;
  const judged = llmCallsPerDay();
  const { patrolRuns, llmCalls, controlEvents } = runlogConfig.pruneLimits;
  const runlogDeletes = patrolRuns + llmCalls + controlEvents;
  const pruneRowsPerRun =
    deleteRows === "measured"
      ? memoryConfig.pruneTotalPerRun + runlogDeletes
      : deleteRows === "pessimistic"
        ? (memoryConfig.pruneTotalPerRun + runlogDeletes) * DELETE_ROWS_PESSIMISTIC
        : historyPruneRowsStructural() +
          patrolRuns * DELETE_ROWS_BY_TABLE.patrol_runs +
          llmCalls * DELETE_ROWS_BY_TABLE.llm_calls +
          controlEvents * DELETE_ROWS_BY_TABLE.control_events;
  const parts = {
    /** 巡回ごとに必ず書く分。 */
    fixed: RUNS_PER_DAY * (ROWS.runlog + ROWS.sdkPatrol + ROWS.calendarState),
    /** 受信箱が毎回 20 件を処理する。どの出来事も、予定の変化として入り、判定の取り消しを書く。 */
    inbox: slots * (ROWS.calendarChange + ROWS.inboxClaimFinish + ROWS.judgmentCancel),
    /** LLM の無料枠いっぱいまで判定し、全部が「知らせる」で、通知して、承認される。 */
    judged:
      judged *
      (ROWS.judged +
        ROWS.llmSecondAttempt +
        ROWS.scheduleCreate +
        ROWS.scheduleRun +
        ROWS.reminderDue +
        ROWS.outboxQueue +
        ROWS.outboxSettle +
        ROWS.approvalEnqueue +
        ROWS.approvalApply),
    /** 削除が毎回、上限まで消す（履歴の 6 表の合計 + 記録の 3 表）。 */
    prune: RUNS_PER_DAY * pruneRowsPerRun,
    /** カレンダーを 1 回、上限まで読み直す（最初の同期・控えを失ったとき）。受信箱の件数とは別に入る。 */
    calendarResync: MAX_PAGES * PAGE_SIZE * ROWS.calendarChange,
  };
  return { ...parts, total: Object.values(parts).reduce((sum, rows) => sum + rows, 0) };
}

describe("書き込みの行数の最悪値（式）", () => {
  it("前提: 巡回は 1 日 96 回、LLM で判定できるのは 1 日 429 件", () => {
    expect(RUNS_PER_DAY).toBe(96);
    expect(llmCallsPerDay()).toBe(429);
    expect(inboxConfig.maxEventsPerRun).toBe(20);
  });

  it("全部の step が同時に上限に張り付いても、削除を多めに 1 件 6 行と数えても、10 万行/日を超えない", () => {
    // README・docs/free-tier.md の表と同じ数字。設定を変えたら、文書も直す。
    expect(worstRowsPerDay("pessimistic")).toEqual({
      fixed: 1_440,
      inbox: 21_120,
      judged: 19_305,
      prune: 41_472,
      calendarResync: 5_000,
      total: 88_337,
    });
    expect(worstRowsPerDay("pessimistic").total).toBeLessThanOrEqual(FREE_ROWS_WRITTEN_PER_DAY);
  });

  it("削除を、表の行 + 索引の数（構造上の上限）で数えると、8 万行/日（余裕 2 割）に収まる", () => {
    expect(historyPruneRowsStructural()).toBe(265);
    expect(worstRowsPerDay("structural")).toMatchObject({ prune: 27_552, total: 74_417 });
    expect(worstRowsPerDay("structural").total).toBeLessThanOrEqual(TARGET_ROWS_PER_DAY);
  });

  it("削除を手元の実測（1 件 1 行）で数えると、約 5.4 万行/日", () => {
    expect(worstRowsPerDay("measured")).toMatchObject({ prune: 6_912, total: 53_777 });
  });

  it("削除は流入に追いつく（1 日に消せる行数 ≧ 1 日に増える行数の上限）", () => {
    const slots = inboxConfig.maxEventsPerRun * RUNS_PER_DAY;
    const judged = llmCallsPerDay();
    const perTable = memoryConfig.pruneLimit * RUNS_PER_DAY;
    const total = memoryConfig.pruneTotalPerRun * RUNS_PER_DAY;
    expect(perTable).toBe(2_400);
    expect(total).toBe(5_760);
    // 受信箱の済んだ行: 巡回が処理する 20 件 × 96 回 + 通知の時刻の出来事（判定 1 件につき多くて 1 件。別枠で処理する）。
    const inbox = slots + judged;
    // 判定: 予定 1 件につき 1 行。増えるのは、受信箱の出来事 1 件につき多くて 1 行。
    const judgments = slots;
    // 送信箱・提案・準備タスク: 判定 1 件につき多くて 1 行ずつ。
    const perJudged = judged;
    expect(inbox).toBe(2_349);
    expect(perTable).toBeGreaterThanOrEqual(inbox);
    expect(perTable).toBeGreaterThanOrEqual(judgments);
    // 指示の書き換えの記録は人が変えた回数だけ（数に入れない）。
    expect(inbox + judgments + 3 * perJudged).toBe(5_556);
    expect(total).toBeGreaterThanOrEqual(inbox + judgments + 3 * perJudged);

    // 巡回と LLM の記録（30 日で消す）。
    const { patrolRuns, llmCalls } = runlogConfig.pruneLimits;
    expect(patrolRuns * RUNS_PER_DAY).toBeGreaterThanOrEqual(RUNS_PER_DAY);
    // LLM の記録: 成功 429 + 切り替えの前の失敗（OpenRouter の 50 回まで）+ どこも使えなかった巡回の 2 行。
    const llmRows = judged + llmEstimate.freePerDay.openrouter!.limit + 2 * RUNS_PER_DAY;
    expect(llmRows).toBe(671);
    expect(llmCalls * RUNS_PER_DAY).toBeGreaterThanOrEqual(llmRows);
  });
});

// ---- 実測 ----

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
const jst = (text: string): number => Date.parse(`${text}+09:00`);
const EVENTS = 20;

type Item = Record<string, unknown>;

// すべて架空の予定。
const ITEMS: Item[] = Array.from({ length: EVENTS }, (_, index) => {
  const start = jst(`2027-03-10T15:${String(index).padStart(2, "0")}:00`);
  return {
    id: `evt-${index}`,
    status: "confirmed",
    summary: `架空の予定 ${index}`,
    updated: "2027-03-01T01:00:00.000Z",
    start: { dateTime: new Date(start).toISOString() },
    end: { dateTime: new Date(start + 30 * MINUTE).toISOString() },
  };
});

/** 偽の Workers AI。どの予定も「1 時間前に知らせる」。 */
const fakeAi = {
  run: async () => ({
    choices: [
      {
        message: {
          role: "assistant",
          content: JSON.stringify({
            decision: "notify",
            timing: "one_hour_before",
            tasks: ["架空の準備"],
          }),
        },
      },
    ],
  }),
};

/** Google と ntfy（架空の宛先）への fetch を差し替える。外には出ない。 */
function mockFetch(): void {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    if (request.url === GOOGLE_TOKEN_URL) {
      return Response.json({ access_token: "ya29.fake", expires_in: 3599, token_type: "Bearer" });
    }
    if (request.url.startsWith(`${GOOGLE_CALENDAR_API}/`)) {
      return Response.json({ timeZone: "Asia/Tokyo", items: ITEMS });
    }
    if (new URL(request.url).host === "ntfy.invalid") {
      return new Response('{"id":"x"}', { status: 200 });
    }
    throw new Error("想定していない宛先");
  });
}

function setNow(ms: number): void {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(ms));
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
    return Object.assign(cursor, {
      toArray: () => all,
      one: () => all[0],
      [Symbol.iterator]: () => all[Symbol.iterator](),
    });
  }) as typeof sql.exec);
  return () => ({ ...rows });
}

type Measured = {
  /** step ごとの rowsWritten（索引の分を含む）。 */
  steps: Record<string, number>;
  total: { read: number; written: number };
  /** 巡回の記録に残った、step ごとの rowsChanged。 */
  recorded: Record<string, number | undefined>;
};

/** Agent の巡回を 1 回動かし、step ごとの書き込みの行数を数える。 */
function patrolMeasured(atMs: number): Promise<Measured> {
  // 前の回に掛けた差し替え（step・SQL・fetch）を外してから、掛け直す。
  vi.restoreAllMocks();
  vi.spyOn(console, "log").mockImplementation(() => {});
  setNow(atMs);
  mockFetch();
  return inAgent(AGENT, async (storage, instance) => {
    const count = countRows(storage);
    const steps: Record<string, number> = {};
    for (const step of patrolSteps) {
      const run = step.run.bind(step);
      vi.spyOn(step, "run").mockImplementation(async (context) => {
        const before = count().written;
        try {
          await run(context);
        } finally {
          steps[step.name] = count().written - before;
        }
      });
    }
    const holder = instance as unknown as { env: Env };
    const original = holder.env;
    holder.env = {
      ...original,
      GOOGLE_CLIENT_ID: "fake-client-id",
      GOOGLE_CLIENT_SECRET: "fake-client-secret",
      GOOGLE_REFRESH_TOKEN: "fake-refresh-token",
      AI: fakeAi,
    } as unknown as Env;
    try {
      await instance.patrol();
    } finally {
      holder.env = original;
    }
    const total = count();
    vi.mocked(storage.sql.exec).mockRestore();
    const row = storage.sql
      .exec<{ steps: string }>("SELECT steps FROM patrol_runs ORDER BY id DESC LIMIT 1")
      .one();
    const recorded = Object.fromEntries(
      (JSON.parse(row.steps) as StepRecord[]).map((step) => [step.step, step.rowsChanged]),
    );
    return { steps, total, recorded };
  });
}

const sum = (values: Record<string, number | undefined>): number =>
  Object.values(values).reduce<number>((total, value) => total + (value ?? 0), 0);

// 状態を引き継ぐので、順に流す。
describe("書き込みの行数の実測（Agent の巡回）", () => {
  const T0 = jst("2027-03-10T09:00:00");
  const recordedTotals: number[] = [];

  it("予定 20 件の追加と判定: カレンダー 1 + 20 × 5 行、受信箱 20 × 15 行、巡回の記録 4 行", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const first = await patrolMeasured(T0);

    expect(first.steps.calendar).toBe(ROWS.calendarState + EVENTS * ROWS.calendarChange);
    // 1 件 15 行 = 取る・結果 4 + 判定（取り消し 2 と数える分を含む）11。
    expect(first.steps.inbox).toBe(
      EVENTS * (ROWS.inboxClaimFinish + ROWS.judgmentCancel + ROWS.judged),
    );
    // 予約を作る。SQL は 1 件 1 行（アラームの設定は SQL を通らないので、ここでは数えられない）。
    expect(first.steps.reminder).toBe(EVENTS);
    expect(first.steps.reminder).toBeLessThanOrEqual(EVENTS * ROWS.scheduleCreate);
    expect(first.steps.outbox).toBe(0);
    expect(first.steps.memory).toBe(0);
    expect(first.total.written - sum(first.steps)).toBe(ROWS.runlog);

    // 巡回の記録に残る rowsChanged は、表の行だけ（索引の行を含まない）。課金の行数はその 3 倍以内。
    expect(first.recorded).toEqual({
      calendar: 41,
      inbox: 120,
      reminder: 21,
      outbox: 0,
      memory: 0,
    });
    expect(first.steps.calendar! + first.steps.inbox!).toBeLessThanOrEqual(
      3 * (first.recorded.calendar! + first.recorded.inbox!),
    );
    recordedTotals.push(sum(first.recorded));
  });

  it("承認 1 件: 返答を入れる 4 行。次の巡回の反映は、取る・結果 4 + 4 行。変化の無い巡回は 5 行", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    setNow(T0 + 5 * MINUTE);
    const respond = await inAgent(AGENT, (storage, instance) => {
      const proposal = storage.sql
        .exec<{ id: string; starts_at: number }>(
          "SELECT id, starts_at FROM proposals ORDER BY starts_at LIMIT 1",
        )
        .one();
      const count = countRows(storage);
      const result = instance.approvalRespond(proposal.id, "approve", proposal.starts_at);
      const written = count().written;
      vi.mocked(storage.sql.exec).mockRestore();
      return { result, written };
    });
    expect(respond).toEqual({ result: "accepted", written: ROWS.approvalEnqueue });

    const second = await patrolMeasured(T0 + 15 * MINUTE);
    expect(second.steps.calendar).toBe(ROWS.calendarState);
    expect(second.steps.inbox).toBe(ROWS.inboxClaimFinish + ROWS.approvalApply);
    recordedTotals.push(sum(second.recorded));

    // 変化の無い巡回: カレンダーの状態 1 + 巡回の記録 4。
    const idle = await patrolMeasured(T0 + 30 * MINUTE);
    expect(idle.steps).toEqual({ calendar: 1, inbox: 0, reminder: 0, outbox: 0, memory: 0 });
    expect(idle.total.written).toBe(ROWS.calendarState + ROWS.runlog);
    // 読み取りは増えない（実測 125 行。行数の記録に使う total_changes() は行を読まない）。
    expect(idle.total.read).toBeLessThanOrEqual(130);
    recordedTotals.push(sum(idle.recorded));
  });

  it("通知の時刻: 1 件につき、出来事 8 + 貯める 6 行。送信は 1 件 4 行（1 日 3 件まで）", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const due = await patrolMeasured(jst("2027-03-10T14:30:00"));

    expect(due.steps.reminder).toBe(EVENTS * (ROWS.reminderDue + ROWS.outboxQueue));
    expect(due.steps.outbox).toBe(3 * ROWS.outboxSettle);
    recordedTotals.push(sum(due.recorded));
  });

  it("GET /admin/status の patrols.writes に、直近 24 時間の巡回が変えた行数が出る", async () => {
    const now = jst("2027-03-10T14:31:00");
    setNow(now);
    const status = await inAgent(AGENT, (storage) => buildStatus(storage.sql, now));

    expect(recordedTotals).toHaveLength(4);
    expect(status.patrols.writes).toEqual({
      window: { from: new Date(T0).toISOString(), to: new Date(now).toISOString() },
      runs: 4,
      rowsChanged: recordedTotals.reduce((total, rows) => total + rows, 0),
      maxPerRun: Math.max(...recordedTotals),
    });
    // 24 時間より前の巡回は数えない。
    const later = await inAgent(AGENT, (storage) => buildStatus(storage.sql, T0 + DAY + MINUTE));
    expect(later.patrols.writes).toMatchObject({ runs: 3 });
  });

  it("削除: 1 回に消すのは 6 表の合計で 60 行まで。前の表から使う。実測は 1 件 1 行", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    // 90 日を過ぎ、どの予定も始まっている。受信箱 41 行・判定 20 行・送信箱 20 行・提案 20 行・準備タスク 1 行。
    const later = jst("2027-03-10T15:00:00") + 200 * DAY;
    await inAgent(AGENT, (storage) => {
      const sql = storage.sql;
      const measure = () => {
        const count = countRows(storage);
        const counts = pruneHistory(sql, later);
        const rows = count();
        vi.mocked(sql.exec).mockRestore();
        return { counts, written: rows.written };
      };
      const first = measure();
      expect(first.counts).toEqual({
        inboxEvents: 25,
        prepTasks: 1,
        judgments: 20,
        notifications: 14,
        approvals: 0,
        instructionChanges: 0,
      });
      expect(first.written).toBe(memoryConfig.pruneTotalPerRun);

      const second = measure();
      expect(second.counts).toEqual({
        inboxEvents: 16,
        prepTasks: 0,
        judgments: 0,
        notifications: 6,
        approvals: 20,
        instructionChanges: 0,
      });
      expect(second.written).toBe(42);
      expect(measure()).toMatchObject({ written: 0 });
    });
  });

  it("巡回と LLM の記録の削除も、表ごとの上限まで。残りは次の巡回で消す", async () => {
    await inAgent(AGENT, (storage) => {
      const sql = storage.sql;
      const rows = (table: string) =>
        sql.exec<{ n: number }>(`SELECT count(*) AS n FROM ${table}`).one().n;
      // 巡回 4 行・LLM の記録 20 行。
      expect([rows("patrol_runs"), rows("llm_calls")]).toEqual([4, 20]);
      const later = jst("2027-03-10T15:00:00") + 200 * DAY;
      const count = countRows(storage);
      pruneRunlog(sql, later);
      expect(count().written).toBe(
        runlogConfig.pruneLimits.patrolRuns + runlogConfig.pruneLimits.llmCalls,
      );
      vi.mocked(sql.exec).mockRestore();
      expect([rows("patrol_runs"), rows("llm_calls")]).toEqual([2, 12]);
      pruneRunlog(sql, later);
      pruneRunlog(sql, later);
      expect([rows("patrol_runs"), rows("llm_calls")]).toEqual([0, 0]);
    });
  });

  it("削除 1 行で書きうる行数（表の行 + 索引の数）は、どの表も多めの見積もりの 6 行以下", async () => {
    await inAgent(AGENT, (storage) => {
      for (const [table, expected] of Object.entries(DELETE_ROWS_BY_TABLE)) {
        const indexes = storage.sql
          .exec<{ n: number }>(
            "SELECT count(*) AS n FROM sqlite_master WHERE type = 'index' AND tbl_name = ?",
            table,
          )
          .one().n;
        // 主キー・UNIQUE が作る索引（sqlite_autoindex_*）も数える。WITHOUT ROWID の表は、主キーが表そのもの。
        const rows = 1 + indexes;
        expect([table, rows]).toEqual([table, expected]);
        expect(rows).toBeLessThanOrEqual(DELETE_ROWS_PESSIMISTIC);
      }
    });
  });
});
