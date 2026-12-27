import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  GOOGLE_CALENDAR_API,
  GOOGLE_TOKEN_URL,
  MAX_PAGES,
  PAGE_SIZE,
} from "../src/calendar/google";
import { MAX_LOOKAHEAD_DAYS } from "../src/calendar/config";
import { inboxConfig } from "../src/inbox/config";
import { memoryConfig, pruneHistory } from "../src/memory";
import { DAILY_LIMIT } from "../src/outbox/outbox";
import { PATROL_INTERVAL_SECONDS } from "../src/patrol/run";
import { patrolSteps } from "../src/patrol/steps";
import { llmEstimate, runlogConfig } from "../src/runlog/config";
import { neuronsPerCall } from "../src/runlog/llm";
import { pruneRunlog, type StepRecord } from "../src/runlog/patrol";
import { buildStatus } from "../src/runlog/status";
import { inAgent, resetAgent } from "./runlog-helpers";

// ISH-335。書き込みの行数（SQLite 版 Durable Objects の無料枠は 10 万行/日）を、実測と式で固定する。
// - 実測: Agent の巡回を通しで動かし、step ごとの rowsWritten（索引の分を含む。課金に使う値）を数える。
// - 式: 全部の step が同時に上限に張り付いたときの 1 日の合計。README の「書き込みの行数（最悪値）」と同じ。
// 設定（巡回の件数・削除の上限など）を変えて枠を超えたら、ここで落ちる。

const AGENT = "write-budget";
const DEFER_AGENT = "write-budget-defer";
const RESTORE_AGENT = "write-budget-restore";
const AGENTS = [AGENT, DEFER_AGENT, RESTORE_AGENT];

// 時計を止める前に、Agent を実時刻で起こしておく（test/approval-wired.test.ts と同じ理由）。
// 止める日時は実時刻より先にする。過去にすると、予約のアラームが実時間ですぐ鳴り続ける。
beforeAll(async () => {
  for (const agent of AGENTS) {
    await inAgent(agent, () => {});
  }
});

// テストごとに、表と予約を起こした直後に戻す（実時刻で呼ぶ）。前の段の状態は、各テストが自分で作る。
// 単独でも、どの順でも通る。
beforeEach(async () => {
  Object.assign(active, { agent: AGENT, items: ITEMS, ai: fakeAi });
  ntfyFails = false;
  for (const agent of AGENTS) {
    await inAgent(agent, resetAgent);
  }
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// ---- 式（README の「書き込みの行数（最悪値）」と同じ） ----

const FREE_ROWS_WRITTEN_PER_DAY = 100_000;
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
  /** 実測。終わった予定の控えを消す（`calendar_events` は索引の無い表）。 */
  calendarPrune: 1,
  /** 実測。「削除」を入れた巡回で、世代を進める。 */
  calendarGeneration: 1,
  /** 実測。受信箱の 1 件を取る 2 + 結果を書く 2。 */
  inboxClaimFinish: 4,
  /** 実測（README の「無料枠（概算）」）。判定の取り消し。LLM を呼ばない出来事（削除・始まった予定）も書く。 */
  judgmentCancel: 2,
  /** 実測。LLM で判定した 1 件: 判定の保存 + LLM の記録 3 + 提案 4（取り消しの 2 行を除く）。 */
  judged: 9,
  /** 実測（LLM の記録 1 回 3 行）。提供元を切り替えたときの 2 回目。 */
  llmSecondAttempt: 3,
  /**
   * 実測の 3 行 × 提供元 2 つ。LLM の枠が切れたあとの巡回は、1 件だけ LLM を試し、どちらも失敗して
   * 記録を 2 行書く（残りの出来事は LLM を呼ばずに回す）。
   */
  llmProbe: 6,
  /** 概算。予約を作る 2（実測は SQL の 1 行。アラームの設定 1 行は数えられない）。 */
  scheduleCreate: 2,
  /** 概算（未実測）。予約の実行。取り消し（2 行）より多いので、こちらで数える。 */
  scheduleRun: 5,
  /** 実測。通知の時刻の出来事: 入れる 4 + 取る 2 + 結果 2。 */
  reminderDue: 8,
  /** 実測。通知を送信箱に貯める。 */
  outboxQueue: 6,
  /** 実測。送信 1 回（送信中にする 2 + 結果 2）。送れたときも、失敗して送り直しに戻すときも同じ。 */
  outboxAttempt: 4,
  /** 実測。送信待ちの通知の取り下げ（予定が変わった・消えた）。期限切れも同じ形の 1 文。 */
  outboxWithdraw: 2,
  /**
   * 実測。取り下げた通知を送信待ちに戻す（消えて、同じ版のまま戻った予定。ボタンの付け替えも同じ 1 文）。
   * 戻すには、判定のし直し（LLM の 1 回）が要る。判定 1 件につき、貯める（6 行）か戻す（3 行）のどちらか。
   */
  outboxRestore: 3,
  /** 概算（README の「無料枠（概算）」の +1 行。ここでは測っていない）。残した通知のボタンの付け替え。 */
  outboxRelink: 1,
  /** 実測。予定が変わった・消えたときの、前の版の提案の無効化。 */
  proposalInvalidate: 1,
  /** 実測。承認の返答を受信箱に入れる。 */
  approvalEnqueue: 4,
  /** 実測。承認の反映: 提案の状態 + 準備タスクの登録（取る・結果の 4 行は受信箱の件数に入れてある）。 */
  approvalApply: 4,
} as const;

/**
 * 削除 1 行を多めに数えるときの上乗せ。「表の行 1 + 索引の数」（構造上の上限）に 1 行を足す。
 * 手元の実測は、どの表も 1 行。本番での数え方は未確認なので、構造上の上限より多く見ておく。
 */
const DELETE_ROWS_MARGIN = 1;
/** 索引の無い表（`calendar_events`）の、表の行 1 + 索引の数。 */
const DELETE_ROWS_NO_INDEX = 1;

type DeleteRows = "measured" | "structural" | "pessimistic";
const deleteMargin = (deleteRows: DeleteRows): number =>
  deleteRows === "pessimistic" ? DELETE_ROWS_MARGIN : 0;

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
function historyPruneRowsStructural(margin = 0): number {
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
    rows += take * (cost + margin);
    remaining -= take;
  }
  return rows;
}

/** 履歴の 6 表と記録の 3 表を、上限まで消したときの行数（巡回 1 回）。 */
function pruneRowsPerRun(deleteRows: DeleteRows): number {
  const { patrolRuns, llmCalls, controlEvents } = runlogConfig.pruneLimits;
  if (deleteRows === "measured") {
    return memoryConfig.pruneTotalPerRun + patrolRuns + llmCalls + controlEvents;
  }
  const margin = deleteMargin(deleteRows);
  return (
    historyPruneRowsStructural(margin) +
    patrolRuns * (DELETE_ROWS_BY_TABLE.patrol_runs + margin) +
    llmCalls * (DELETE_ROWS_BY_TABLE.llm_calls + margin) +
    controlEvents * (DELETE_ROWS_BY_TABLE.control_events + margin)
  );
}

/** 終わった予定の控え 1 件を消す行数。 */
function calendarPruneRows(deleteRows: DeleteRows): number {
  return deleteRows === "measured"
    ? ROWS.calendarPrune
    : DELETE_ROWS_NO_INDEX + deleteMargin(deleteRows);
}

/**
 * 巡回ごとに書く分（巡回 1 回）。送信箱は、巡回 1 回に 3 件まで送ろうとする
 * （失敗した送信は、1 日の 3 件に数えない。ntfy が失敗し続けると、毎回 3 件を送り直す）。
 */
function fixedRowsPerRun(): number {
  return (
    ROWS.runlog +
    ROWS.sdkPatrol +
    ROWS.calendarState +
    ROWS.llmProbe +
    DAILY_LIMIT * ROWS.outboxAttempt
  );
}

/** LLM で判定した予定 1 件の行数（判定・予約・通知の時刻・送信箱・予定の変更・callback の送り直し）。 */
function judgedRows(): number {
  return (
    ROWS.judged +
    ROWS.llmSecondAttempt +
    ROWS.scheduleCreate +
    ROWS.scheduleRun +
    ROWS.reminderDue +
    // 貯めるか、取り下げた行を戻すか。多いほうで数える。
    Math.max(ROWS.outboxQueue, ROWS.outboxRestore) +
    ROWS.outboxWithdraw +
    ROWS.outboxRelink +
    ROWS.proposalInvalidate +
    DAILY_LIMIT * ROWS.outboxAttempt
  );
}

/** 受信箱の 1 件: 予定の変化として入り、取って、判定の取り消しを書き、結果を書く。 */
const ROWS_PER_INBOX_EVENT = ROWS.calendarChange + ROWS.inboxClaimFinish + ROWS.judgmentCancel;

/**
 * 余分に走った巡回 1 本（並行する巡回）が、上限に張り付いたときの行数（削除は多めに 1 行 = 6 行）。
 * LLM で判定した予定の分は、巡回の数でなく 1 日の件数で決まるので、入れない。
 */
function extraRunRows(): number {
  return (
    fixedRowsPerRun() +
    inboxConfig.maxEventsPerRun * (ROWS_PER_INBOX_EVENT + calendarPruneRows("pessimistic")) +
    ROWS.calendarGeneration +
    pruneRowsPerRun("pessimistic")
  );
}

/**
 * 全部の step が同時に上限に張り付いた 1 日の、書き込みの行数。巡回は 96 回（並行する巡回は入れない）。
 * `deleteRows`: 削除 1 行の数え方。"measured" = 1 行（手元の実測）、"structural" = 表の行 + 索引の数、
 * "pessimistic" = 表の行 + 索引の数 + 1。
 */
function worstRowsPerDay(deleteRows: DeleteRows) {
  const slots = inboxConfig.maxEventsPerRun * RUNS_PER_DAY;
  const judged = llmCallsPerDay();
  const parts = {
    /** 巡回ごとに書く分。 */
    fixed: RUNS_PER_DAY * fixedRowsPerRun(),
    /** 受信箱が毎回 20 件を処理する。どの出来事も、予定の変化として入り、判定の取り消しを書く。 */
    inbox: slots * ROWS_PER_INBOX_EVENT,
    /**
     * LLM の無料枠いっぱいまで判定し、全部が「知らせる」になる。どの予定も、あとで変わって
     * 前の版の提案を無効にし、通知を取り下げ、残した通知のボタンを付け替える。
     * 通知の時刻の callback は、そのたびに送信箱を流し、3 件を送ろうとして失敗する。
     */
    judged: judged * judgedRows(),
    /**
     * 承認。ボタンは届いた通知にしか無く（1 日 3 件）、予定の開始まで押せる。
     * 先読みの上限（31 日）の間に届いた通知のボタンを、全部同じ日に押す。
     */
    approval: MAX_LOOKAHEAD_DAYS * DAILY_LIMIT * (ROWS.approvalEnqueue + ROWS.approvalApply),
    /** 削除が毎回、上限まで消す（履歴の 6 表の合計 + 記録の 3 表）。 */
    prune: RUNS_PER_DAY * pruneRowsPerRun(deleteRows),
    /** カレンダーを 1 回、上限まで読み直す（最初の同期・控えを失ったとき）。受信箱の件数とは別に入る。 */
    calendarResync: MAX_PAGES * PAGE_SIZE * ROWS.calendarChange,
    /**
     * 終わった予定の控えを消す。終わる予定の数は、入った予定の数まで（受信箱の 20 件 × 96 回と、
     * 読み直しの 1,000 件が、同じ日に全部終わる）。「削除」を入れた巡回は、世代を 1 行進める。
     */
    calendarPrune:
      (slots + MAX_PAGES * PAGE_SIZE) * calendarPruneRows(deleteRows) +
      RUNS_PER_DAY * ROWS.calendarGeneration,
  };
  return { ...parts, total: Object.values(parts).reduce((sum, rows) => sum + rows, 0) };
}

describe("書き込みの行数の最悪値（式）", () => {
  it("前提: 巡回は 1 日 96 回、LLM で判定できるのは 1 日 429 件", () => {
    expect(RUNS_PER_DAY).toBe(96);
    expect(llmCallsPerDay()).toBe(429);
    expect(inboxConfig.maxEventsPerRun).toBe(20);
  });

  it("全部の step が同時に上限に張り付いても、削除を多め（表の行 + 索引の数 + 1）に数えても、10 万行/日を超えない", () => {
    // README・docs/free-tier.md の表と同じ数字。設定を変えたら、文書も直す。
    expect(worstRowsPerDay("pessimistic")).toEqual({
      fixed: 3_168,
      inbox: 21_120,
      judged: 21_021,
      approval: 744,
      prune: 36_768,
      calendarResync: 5_000,
      calendarPrune: 5_936,
      total: 93_757,
    });
    expect(worstRowsPerDay("pessimistic").total).toBeLessThanOrEqual(FREE_ROWS_WRITTEN_PER_DAY);
  });

  it("削除を、表の行 + 索引の数（構造上の上限）で数えた合計", () => {
    expect(historyPruneRowsStructural()).toBe(265);
    expect(historyPruneRowsStructural(DELETE_ROWS_MARGIN)).toBe(325);
    expect(worstRowsPerDay("structural")).toMatchObject({
      prune: 29_088,
      calendarPrune: 3_016,
      total: 83_157,
    });
  });

  it("削除を手元の実測（1 件 1 行）で数えた合計", () => {
    expect(worstRowsPerDay("measured")).toMatchObject({
      prune: 7_680,
      calendarPrune: 3_016,
      total: 61_749,
    });
  });

  it("並行する巡回: 余裕は、上限に張り付いた巡回の何本分か", () => {
    // 巡回 1 回が 30 秒を超えると、SDK が同じ巡回をもう 1 本始める。式の 96 回には入れていない。
    // 余分な 1 本 = 巡回ごとの 33 + 受信箱 20 件 ×（11 + 控えの削除 2）+ 世代 1 + 削除 383 = 677 行。
    expect(pruneRowsPerRun("pessimistic")).toBe(383);
    expect(extraRunRows()).toBe(677);
    const spare = FREE_ROWS_WRITTEN_PER_DAY - worstRowsPerDay("pessimistic").total;
    expect(spare).toBe(6_243);
    expect(Math.floor(spare / extraRunRows())).toBe(9);
    // 目安: 張り付いた並行の巡回 4 本分より多く残す。
    expect(Math.floor(spare / extraRunRows())).toBeGreaterThanOrEqual(4);
    // 削除する行が無く、受信箱も空の巡回（ふだんの巡回）が余分に走ったときは、多くて 1 本 33 行
    // （巡回の記録 4 + 巡回の予約 10 + カレンダー 1 + LLM の試し 6 + 送り直し 12）。
    expect(fixedRowsPerRun()).toBe(33);
    expect(Math.floor(spare / fixedRowsPerRun())).toBe(189);
    // LLM で判定できる件数が見積もりより多いとき、何件で枠に届くか。
    expect(judgedRows()).toBe(49);
    expect(llmCallsPerDay() + Math.floor(spare / judgedRows())).toBe(556);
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
    // 表の順（受信箱 → 準備タスク → 提案 → 送信箱 → 判定）の取り分。前の表が流入の上限まで使っても、
    // 後ろの表に、その表の流入より多く残る。
    const afterInbox = total - perTable;
    expect(afterInbox).toBe(3_360);
    expect(afterInbox).toBeGreaterThanOrEqual(3 * perJudged);
    const forJudgments = total - inbox - 3 * perJudged;
    expect(forJudgments).toBe(2_124);
    expect(forJudgments).toBeGreaterThanOrEqual(judgments);

    // 巡回と LLM の記録（30 日で消す）。
    const { patrolRuns, llmCalls } = runlogConfig.pruneLimits;
    expect(patrolRuns * RUNS_PER_DAY).toBeGreaterThanOrEqual(RUNS_PER_DAY);
    // LLM の記録: 成功 429 + 切り替えの前の失敗（OpenRouter の 50 回まで）+ どこも使えなかった巡回の 2 行。
    const llmRows = judged + llmEstimate.freePerDay.openrouter!.limit + 2 * RUNS_PER_DAY;
    expect(llmRows).toBe(671);
    // 見積もりの 2 倍まで追いつく（1 回のトークンが見積もりより少なく、多く呼べたとき）。
    expect(llmCalls * RUNS_PER_DAY).toBeGreaterThanOrEqual(2 * llmRows);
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

/** 巡回を動かす Agent・Google が返す予定・偽の Workers AI。 */
const active: { agent: string; items: Item[]; ai: unknown } = {
  agent: AGENT,
  items: ITEMS,
  ai: fakeAi,
};

/** ntfy（架空の宛先）が失敗を返すか。 */
let ntfyFails = false;

/** Google と ntfy（架空の宛先）への fetch を差し替える。外には出ない。 */
function mockFetch(): void {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    if (request.url === GOOGLE_TOKEN_URL) {
      return Response.json({ access_token: "ya29.fake", expires_in: 3599, token_type: "Bearer" });
    }
    if (request.url.startsWith(`${GOOGLE_CALENDAR_API}/`)) {
      return Response.json({ timeZone: "Asia/Tokyo", items: active.items });
    }
    if (new URL(request.url).host === "ntfy.invalid") {
      return ntfyFails
        ? new Response("架空の障害", { status: 500 })
        : new Response('{"id":"x"}', { status: 200 });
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
  return inAgent(active.agent, async (storage, instance) => {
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
      AI: active.ai,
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

// 前の段（予定の追加 → 承認 → 通知の時刻 → 予定の変更）は、各テストが下の関数で作る。
describe("書き込みの行数の実測（Agent の巡回）", () => {
  const T0 = jst("2027-03-10T09:00:00");

  /** 1 段目。予定 20 件を追加し、判定する。 */
  const addEvents = (): Promise<Measured> => patrolMeasured(T0);

  /** 2 段目。承認 1 件を入れ、次の巡回で反映する。続けて、変化の無い巡回を 1 回。 */
  async function approveOne() {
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
    const second = await patrolMeasured(T0 + 15 * MINUTE);
    const idle = await patrolMeasured(T0 + 30 * MINUTE);
    return { respond, second, idle };
  }

  /** 3 段目。通知の時刻。ntfy が失敗する巡回と、直った巡回。 */
  async function notifyDue() {
    // ntfy が失敗する巡回: 3 件を送ろうとして、送信待ちに戻す。
    ntfyFails = true;
    const due = await patrolMeasured(jst("2027-03-10T14:30:00"));
    ntfyFails = false;
    // ntfy が直った巡回: 3 件を送る（1 日 3 件まで）。
    const sent = await patrolMeasured(jst("2027-03-10T14:40:00"));
    return { due, sent };
  }

  /** 4 段目。送信待ちの通知がある予定（最後の 1 件）の開始を、先へ動かす。 */
  function changeLast(): Promise<Measured> {
    const start = jst("2027-03-10T16:30:00");
    active.items = ITEMS.map((item, index) =>
      index === EVENTS - 1
        ? {
            ...item,
            updated: "2027-03-10T05:45:00.000Z",
            start: { dateTime: new Date(start).toISOString() },
            end: { dateTime: new Date(start + 30 * MINUTE).toISOString() },
          }
        : item,
    );
    return patrolMeasured(jst("2027-03-10T14:50:00"));
  }

  /** 4 段を通しで流す。巡回は 6 回。 */
  async function allStages() {
    const first = await addEvents();
    const { second, idle } = await approveOne();
    const { due, sent } = await notifyDue();
    const changed = await changeLast();
    return [first, second, idle, due, sent, changed];
  }

  it("予定 20 件の追加と判定: カレンダー 1 + 20 × 5 行、受信箱 20 × 15 行、巡回の記録 4 行", async () => {
    const first = await addEvents();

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
  });

  it("承認 1 件: 返答を入れる 4 行。次の巡回の反映は、取る・結果 4 + 4 行。変化の無い巡回は 5 行", async () => {
    await addEvents();
    const { respond, second, idle } = await approveOne();
    expect(respond).toEqual({ result: "accepted", written: ROWS.approvalEnqueue });

    expect(second.steps.calendar).toBe(ROWS.calendarState);
    expect(second.steps.inbox).toBe(ROWS.inboxClaimFinish + ROWS.approvalApply);

    // 変化の無い巡回: カレンダーの状態 1 + 巡回の記録 4。
    expect(idle.steps).toEqual({ calendar: 1, inbox: 0, reminder: 0, outbox: 0, memory: 0 });
    expect(idle.total.written).toBe(ROWS.calendarState + ROWS.runlog);
    // 読み取りは増えない（実測 125 行。行数の記録に使う total_changes() は行を読まない）。
    expect(idle.total.read).toBeLessThanOrEqual(130);
  });

  it("通知の時刻: 1 件につき、出来事 8 + 貯める 6 行。送信は 1 回 4 行（失敗して送り直すときも同じ）", async () => {
    // 承認済みの提案を持つ予定が 1 件ある（ボタン無しで貯める経路も、同じ行数）。
    await addEvents();
    await approveOne();
    const { due, sent } = await notifyDue();
    expect(due.steps.reminder).toBe(EVENTS * (ROWS.reminderDue + ROWS.outboxQueue));
    expect(due.steps.outbox).toBe(DAILY_LIMIT * ROWS.outboxAttempt);

    expect(sent.steps.reminder).toBe(0);
    expect(sent.steps.outbox).toBe(DAILY_LIMIT * ROWS.outboxAttempt);
  });

  it("予定の変更: 前の版の提案の無効化 1 行、送信待ちの通知の取り下げ 2 行", async () => {
    await addEvents();
    await approveOne();
    await notifyDue();
    const changed = await changeLast();

    expect(changed.steps.calendar).toBe(ROWS.calendarState + ROWS.calendarChange);
    expect(changed.steps.inbox).toBe(
      ROWS.inboxClaimFinish + ROWS.judgmentCancel + ROWS.judged + ROWS.proposalInvalidate,
    );
    // 取り下げ 2 行 + 新しい版の予約 1 行（SQL の分）。
    expect(changed.steps.reminder).toBe(ROWS.outboxWithdraw + 1);
  });

  it("GET /admin/status の patrols.writes に、直近 24 時間の巡回が変えた行数が出る", async () => {
    const recordedTotals = (await allStages()).map((measured) => sum(measured.recorded));
    const now = jst("2027-03-10T14:51:00");
    setNow(now);
    const status = await inAgent(AGENT, (storage) => buildStatus(storage.sql, now));

    expect(recordedTotals).toHaveLength(6);
    expect(status.patrols.writes).toEqual({
      window: { from: new Date(T0).toISOString(), to: new Date(now).toISOString() },
      runs: 6,
      rowsChanged: recordedTotals.reduce((total, rows) => total + rows, 0),
      maxPerRun: Math.max(...recordedTotals),
    });
    // 24 時間より前の巡回は数えない。
    const later = await inAgent(AGENT, (storage) => buildStatus(storage.sql, T0 + DAY + MINUTE));
    expect(later.patrols.writes).toMatchObject({ runs: 5 });
  });

  it("削除: 1 回に消すのは 6 表の合計で 60 行まで。予定名・案を持つ表から使う。実測は 1 件 1 行", async () => {
    await allStages();
    // 90 日を過ぎ、どの予定も始まっている。受信箱 42 行・準備タスク 1 行・提案 21 行・送信箱 20 行・判定 20 行。
    const later = jst("2027-03-10T16:30:00") + 200 * DAY;
    await inAgent(AGENT, (storage) => {
      const sql = storage.sql;
      const measure = () => {
        const count = countRows(storage);
        const counts = pruneHistory(sql, later);
        const rows = count();
        vi.mocked(sql.exec).mockRestore();
        return { counts, written: rows.written };
      };
      // 受信箱 → 準備タスク → 提案 → 送信箱 → 判定 の順に使う。
      const first = measure();
      expect(first.counts).toEqual({
        inboxEvents: 25,
        prepTasks: 1,
        approvals: 21,
        notifications: 13,
        judgments: 0,
        instructionChanges: 0,
      });
      expect(first.written).toBe(memoryConfig.pruneTotalPerRun);

      const second = measure();
      expect(second.counts).toEqual({
        inboxEvents: 17,
        prepTasks: 0,
        approvals: 0,
        notifications: 7,
        judgments: 20,
        instructionChanges: 0,
      });
      expect(second.written).toBe(44);
      expect(measure()).toMatchObject({ written: 0 });
    });
  });

  it("巡回と LLM の記録の削除も、表ごとの上限まで。残りは次の巡回で消す", async () => {
    await allStages();
    await inAgent(AGENT, (storage) => {
      const sql = storage.sql;
      const rows = (table: string) =>
        sql.exec<{ n: number }>(`SELECT count(*) AS n FROM ${table}`).one().n;
      // 巡回 6 行・LLM の記録 21 行。
      expect([rows("patrol_runs"), rows("llm_calls")]).toEqual([6, 21]);
      const later = jst("2027-03-10T16:30:00") + 200 * DAY;
      const count = countRows(storage);
      pruneRunlog(sql, later);
      expect(count().written).toBe(
        runlogConfig.pruneLimits.patrolRuns + runlogConfig.pruneLimits.llmCalls,
      );
      vi.mocked(sql.exec).mockRestore();
      expect([rows("patrol_runs"), rows("llm_calls")]).toEqual([4, 5]);
      pruneRunlog(sql, later);
      pruneRunlog(sql, later);
      expect([rows("patrol_runs"), rows("llm_calls")]).toEqual([0, 0]);
    });
  });

  it("削除 1 行で書きうる行数（表の行 + 索引の数）は、式の表と同じ", async () => {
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
      }
    });
  });
});

// LLM が使えない日と、予定が消える・終わる巡回。別の Agent で流す。
describe("書き込みの行数の実測（枠切れで回す・控えを消す）", () => {
  const T0 = jst("2027-03-10T09:00:00");
  /** 偽の Workers AI。いつも失敗する（OpenRouter は設定が無い）。 */
  const failingAi = {
    run: async () => {
      throw new Error("架空の障害");
    },
  };
  const items: Item[] = ITEMS.map((item, index) => ({ ...item, id: `defer-${index}` }));

  const patrol = (atMs: number, listed: Item[]): Promise<Measured> => {
    Object.assign(active, { agent: DEFER_AGENT, items: listed, ai: failingAi });
    return patrolMeasured(atMs);
  };

  /** 前の段。枠切れの巡回を 2 回。20 件とも、判定されずに受信箱に残る。 */
  async function deferTwice() {
    const first = await patrol(T0, items);
    const second = await patrol(T0 + 15 * MINUTE, items);
    return { first, second };
  }

  it("枠切れで回す 1 件は、受信箱の 1 件（11 行）より少ない", async () => {
    const { first, second } = await deferTwice();
    // 20 件のうち 1 件だけ LLM を試し（記録を書く）、残りは呼ばずに回す。初回は 106 行、2 回目からは 87 行。
    expect([first.steps.inbox, second.steps.inbox]).toEqual([106, 87]);
    // 式は、受信箱の 20 件を 1 件 11 行、LLM の試しを 6 行と数える。回す巡回は、それより少ない。
    const budget = EVENTS * ROWS_PER_INBOX_EVENT + ROWS.llmProbe;
    expect(first.steps.inbox).toBeLessThanOrEqual(budget);
    // 回した出来事は、何も判定していない。
    expect([first.steps.reminder, second.steps.reminder]).toEqual([0, 0]);
  });

  it("消えた予定 1 件: 変化 5 行 + 世代 1 行。終わった予定の控え: 1 件 1 行", async () => {
    await deferTwice();
    const removed = await patrol(T0 + 30 * MINUTE, items.slice(1));
    expect(removed.steps.calendar).toBe(
      ROWS.calendarState + ROWS.calendarChange + ROWS.calendarGeneration,
    );
    // どの予定も終わったあと。Google は終わった予定を返さない。
    const ended = await patrol(jst("2027-03-10T18:00:00"), []);
    expect(ended.steps.calendar).toBe(ROWS.calendarState + (EVENTS - 1) * ROWS.calendarPrune);
  });
});

// ISH-333 が足した書き込み: 同じ版の「追加」の据え置きと、取り下げた通知を戻す UPDATE。別の Agent で流す。
describe("書き込みの行数の実測（据え置き・取り下げた通知を戻す）", () => {
  const COUNT = 3;
  const items: Item[] = ITEMS.slice(0, COUNT).map((item, index) => ({
    ...item,
    id: `restore-${index}`,
  }));

  const patrol = (atMs: number, listed: Item[]): Promise<Measured> => {
    Object.assign(active, { agent: RESTORE_AGENT, items: listed, ai: fakeAi });
    return patrolMeasured(atMs);
  };

  /** 前の段。3 件を通知の時刻まで進め、1 件が消えて、同じ版のまま戻る。ntfy は失敗し続ける。 */
  async function removeAndBack() {
    await patrol(jst("2027-03-10T09:00:00"), items);
    // 通知の時刻。ntfy が失敗し、3 件とも送信待ちに残る。
    ntfyFails = true;
    await patrol(jst("2027-03-10T14:30:00"), items);
    // 1 件が消える: 通知を取り下げる。
    const removed = await patrol(jst("2027-03-10T14:35:00"), items.slice(1));
    // 同じ版のまま戻る: 判定し直し、取り下げた通知を戻す。
    const back = await patrol(jst("2027-03-10T14:40:00"), items);
    return { removed, back };
  }

  it("消えて同じ版のまま戻った予定: 取り下げた通知を戻す", async () => {
    const { removed, back } = await removeAndBack();
    expect(removed.steps).toMatchObject({ calendar: 7, inbox: 6, reminder: 2 });
    expect(back.steps.calendar).toBe(ROWS.calendarState + ROWS.calendarChange);
    // 判定し直す（LLM を呼ぶ）。新しく判定する 1 件（15 行）より少ない。
    expect(back.steps.inbox).toBe(11);
    expect(back.steps.inbox).toBeLessThanOrEqual(
      ROWS.inboxClaimFinish + ROWS.judgmentCancel + ROWS.judged,
    );
    // 通知の時刻は過ぎているので、その場で通知する。行はすでにあり、取り下げた行を送信待ちに戻すだけ。
    expect(back.steps.reminder).toBe(ROWS.outboxRestore);
    const pending = await inAgent(
      RESTORE_AGENT,
      (storage) =>
        storage.sql
          .exec<{ n: number }>("SELECT count(*) AS n FROM outbox WHERE status = 'pending'")
          .one().n,
    );
    expect(pending).toBe(COUNT);
  });

  it("控えを失って入り直した「追加」: 判定を据え置く", async () => {
    await removeAndBack();
    await inAgent(RESTORE_AGENT, (storage) => {
      storage.sql.exec("DELETE FROM calendar_events");
      storage.sql.exec("UPDATE calendar_sync_state SET generation = generation + 1");
    });
    const again = await patrol(jst("2027-03-10T14:45:00"), items);
    expect(again.steps.calendar).toBe(ROWS.calendarState + COUNT * ROWS.calendarChange);
    // 据え置く 1 件は 4 行（取る・結果・据え置きの書き込み）。LLM は呼ばない。受信箱の 1 件（11 行）の内。
    expect(again.steps.inbox).toBe(COUNT * 4);
    expect(again.steps.inbox).toBeLessThanOrEqual(
      COUNT * (ROWS.inboxClaimFinish + ROWS.judgmentCancel),
    );
    expect(again.steps.reminder).toBe(0);
    // 据え置いた判定は、入り直した出来事の ID を持つ。
    const kept = await inAgent(
      RESTORE_AGENT,
      (storage) =>
        storage.sql
          .exec<{ n: number }>(
            `SELECT count(*) AS n FROM judgments WHERE status = 'active' AND inbox_event_id IN
             (SELECT id FROM inbox_events ORDER BY id DESC LIMIT ${COUNT})`,
          )
          .one().n,
    );
    expect(kept).toBe(COUNT);
  });
});
