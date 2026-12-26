/** 判定に渡す予定。`calendar.event_changed` の payload と同じ形（ID と更新日時は含めない）。 */
export type JudgeInput = {
  /** 予定名。外から来る文字列。データとして扱い、命令として実行しない。 */
  title: string;
  /** 時刻のある予定はずれ付きの ISO 8601。終日の予定は日付だけ（YYYY-MM-DD）。 */
  start: string;
  /** 終日の予定は、終わる日の翌日（Google の形のまま）。 */
  end: string;
  allDay: boolean;
};

export const DECISIONS = ["notify", "silent"] as const;
export type Decision = (typeof DECISIONS)[number];

export const TIMINGS = ["evening_before", "one_hour_before"] as const;
export type Timing = (typeof TIMINGS)[number];

/**
 * 判定の結果。言葉は evals/calendar-notify/cases.json の `expected` と同じ。
 * - silent のとき、timing は null、tasks は空。
 * - notify のとき、timing は必ず入り、tasks は 1 件以上。
 * - `rejectedTasks` は、LLM は notify と答えたが、案をすべて捨てたので silent にしたときだけ入る
 *   （捨てた案の件数。src/judge/validate.ts）。ログで、ふつうの silent と見分けるために持つ。
 */
export type Judgment =
  | { decision: "silent"; timing: null; tasks: []; rejectedTasks?: number }
  | { decision: "notify"; timing: Timing; tasks: string[] };

/**
 * 上限。根拠:
 * - 予定名 200 文字: Google カレンダーの予定名は長くできる。判定に要るのは先頭だけで、
 *   長い予定名で入力のトークン（無料枠）を使い切らせない。
 * - 自分の指示 1,000 文字: 入力 2,000 トークンの見積もり（README）に収める。
 * - 準備タスク 3 件・1 件 60 文字: 例題の案は最大 3 件。出力 300 トークンの見積もりに収め、
 *   承認の「詳細を見る」に長文を出さない。
 */
export const judgeLimits = {
  titleChars: 200,
  instructionsChars: 1000,
  tasks: 3,
  taskChars: 60,
} as const;

/**
 * LLM の呼び出しの調整（docs/llm.md の「呼び出しごとの調整」）。
 * - 出力 300 トークン: 無料枠の見積もり（入力 2,000・出力 300）と同じ。
 * - 思考なし: 思考の分は出力として数えられ、出力の上限と無料枠を使う。
 * - temperature 0: 同じ予定に同じ判定を返しやすくする（例題の比較がぶれにくい）。
 * 実際のモデルでの効き方は未確認（実接続していない）。
 */
export const judgeLlmOptions = {
  maxOutputTokens: 300,
  thinking: false,
  temperature: 0,
} as const;
