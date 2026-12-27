import type { CalendarChange, CalendarEventChangedPayload } from "../calendar/types";
import { InboxDeferError } from "../inbox/defer";
import type { InboxHandler } from "../inbox/handlers";
import { generateJson, isLlmUnavailable } from "../llm";
import type { LlmFailureKind } from "../llm/types";
import { logEvent } from "../log";
import { recordLlmCalls } from "../runlog/llm";
import { type JudgeGenerate, judgeEvent } from "./judge";
import {
  cancelJudgment,
  type JudgmentTarget,
  keepJudgment,
  readJudgmentRow,
  saveJudgment,
} from "./store";
import { judgeEventBounds } from "./time";

/** 提案を作る関数（src/approval/proposals.ts の `createProposal` と同じ形）。 */
export type CreateProposal = (
  storage: DurableObjectStorage,
  input: {
    eventId: string;
    eventVersion: string;
    title: string;
    startsAt: Date;
    endsAt: Date;
    allDay: boolean;
    suggestions: readonly string[];
  },
  now?: Date,
) => { id: string; created: boolean; status: string };

/** 提案を無効にする関数（`invalidateProposalsForEvent` と同じ形）。 */
export type InvalidateProposals = (
  storage: DurableObjectStorage,
  eventId: string,
  now?: Date,
  options?: { exceptVersion?: string },
) => number;

export type JudgeHandlerDeps = {
  /** LLM の呼び出し。既定は `generateJson(env, request)`。 */
  generate?: (env: Env) => JudgeGenerate;
  /** 自分の指示を読む（保存と書き換えは ISH-323）。既定は空。 */
  readInstructions?: (storage: DurableObjectStorage) => string | Promise<string>;
  /** 提案を作る。渡さなければ提案は作らず、判定だけを保存する。 */
  createProposal?: CreateProposal;
  /** 提案を無効にする。 */
  invalidateProposals?: InvalidateProposals;
  /** いまの時刻。巡回の開始時刻でなく、処理の時点の実時刻で見る（前段が長引きうる）。 */
  now?: () => Date;
};

/**
 * LLM が失敗した（入力が原因でありうる失敗。受信箱が回数に数える）。
 * 名前に失敗の種類だけを入れ、本文は持たない（受信箱のログに名前が出る）。
 * どの提供元も使えない失敗（枠切れ・障害）は、同じ形の名前の `InboxDeferError` にする。
 */
export class JudgeLlmError extends Error {
  constructor(failure: LlmFailureKind) {
    super();
    this.name = `JudgeLlm_${failure}`;
  }
}

/** 出来事の中身が、決まった形でない。本文は持たない。 */
export class JudgePayloadError extends Error {
  override name = "JudgePayloadError";
}

const CHANGES: readonly CalendarChange[] = ["added", "updated", "deleted"];

function readPayload(value: unknown): CalendarEventChangedPayload | null {
  if (typeof value !== "object" || value === null) return null;
  const { change, eventId, title, start, end, allDay, updated } = value as Record<string, unknown>;
  if (
    !CHANGES.includes(change as CalendarChange) ||
    typeof eventId !== "string" ||
    eventId === "" ||
    typeof title !== "string" ||
    typeof start !== "string" ||
    typeof end !== "string" ||
    typeof allDay !== "boolean" ||
    typeof updated !== "string" ||
    updated === ""
  ) {
    return null;
  }
  return { change: change as CalendarChange, eventId, title, start, end, allDay, updated };
}

/**
 * `calendar.event_changed` の処理を作る。
 *
 * 流れ: 判定する → 結果を保存する → 「知らせる」なら提案を作り、「黙る」なら返答待ちの提案を無効にする。
 * 通知の時刻の計算と予約はしない（ISH-322 が、保存した判定を読んで行う）。
 *
 * やり直し・並行でも、判定と提案は予定 1 件につき 1 件のまま:
 * - await は、指示の読み出しと LLM の呼び出しだけ。その前後の読み書きは、それぞれ同期のひとかたまり。
 * - LLM のあとの「提案を作る・無効にする → 判定を保存する」は、1 つのトランザクションで行う。
 *   途中で落ちれば両方とも巻き戻り、やり直しで作り直す（提案は同じ予定の同じ版に 1 件だけ）。
 * - 行に受信箱の出来事の ID を残し、より新しい出来事が書いたあとは、古い出来事は何も変えない。
 *   並行する巡回が同じ予定の別の出来事を進めても、新しいほうが残る。
 *
 * LLM を呼ばない場合: 削除、すでに始まった予定、古い出来事、この出来事で判定を保存済みのやり直し、
 * 同じ巡回で LLM が使えないと分かったあと、同じ版の有効な判定がある「追加」。
 *
 * 同じ版の「追加」（据え置き）: カレンダーの控えを失うと、判定済みの予定が「追加」として入り直す。
 * 版・開始・終了・終日かどうかが同じ有効な判定があれば、取り消さず、LLM も呼ばない（枠も使わない）。
 * 判定し直すと LLM が違う timing を答えうる。送信済みの通知と別の内容になり、2 件目が届く。
 * 「変更」と、版か日時が違う「追加」は、今までどおり判定し直す。消えた予定は「削除」が判定を
 * 取り消しているので、同じ版で戻っても判定し直す。
 *
 * LLM の失敗:
 * - どの提供元も使えない（枠切れ・障害。`isLlmUnavailable`）: `InboxDeferError` を投げ、回数に数えずに
 *   次の巡回へ回す。期限は予定の開始時刻。同じ巡回の残りの出来事では LLM を呼ばない。
 *   呼んで回した出来事は、回した列の後ろへ並べ直す（次の巡回は別の出来事から試す）。
 *   ある出来事だけが毎回この失敗になっても、回数には数えない（障害と見分けられない）。
 *   後ろへ回るので、ほかの出来事は塞がない。その出来事は開始時刻まで回り続ける。
 * - それ以外（形の崩れた応答など）: `JudgeLlmError` を投げ、受信箱のやり直しに任せる（3 回で `failed`）。
 *
 * ログ（`judge`）に出すのは、結果の種類・decision・timing・案の件数・提案の扱いだけ。
 * 予定の ID・予定名・準備タスクの案は出さない（カレンダーの巡回のログと同じ方針）。
 */
export function createCalendarJudgeHandler(deps: JudgeHandlerDeps = {}): InboxHandler {
  const generateFor = deps.generate ?? ((env: Env) => (request) => generateJson(env, request));
  const readInstructions = deps.readInstructions ?? (() => "");
  const clock = deps.now ?? (() => new Date());

  return async (event, context) => {
    const { storage } = context;
    const sql = storage.sql;
    const payload = readPayload(event.payload);
    const bounds = payload === null ? null : judgeEventBounds(payload);
    if (payload === null || bounds === null) throw new JudgePayloadError();

    const target: JudgmentTarget = {
      eventId: payload.eventId,
      eventVersion: payload.updated,
      startsAt: bounds.startMs,
      endsAt: bounds.endMs,
      allDay: payload.allDay,
      inboxEventId: event.id,
    };

    // ここから LLM の前まで、await は無い。
    const before = readJudgmentRow(sql, payload.eventId);
    if (before && before.inboxEventId > event.id) {
      logEvent("judge", { result: "skipped", reason: "stale" });
      return;
    }
    if (before && before.inboxEventId === event.id && before.status === "active") {
      // 前の回が判定を保存したあと、受信箱に結果を書く前に落ちた。
      logEvent("judge", { result: "skipped", reason: "already_judged" });
      return;
    }

    // 同じ版の有効な判定がある「追加」は、据え置く（控えを失って入り直した予定）。
    // やり直しは、上の already_judged で終わる（据え置きが、この出来事の ID を行に残す）。
    if (payload.change === "added" && keepJudgment(sql, target)) {
      logEvent("judge", { result: "skipped", reason: "same_version" });
      return;
    }

    // 予定が変わった・消えた時点で、前の版の判定と提案を取り消す（予定が変わったら無効）。
    // このあと LLM が失敗しても、古い版の時刻で通知したり、古い版を承認させたりしない。
    const startedAt = clock();
    storage.transactionSync(() => {
      cancelJudgment(sql, target, startedAt.getTime());
      deps.invalidateProposals?.(
        storage,
        payload.eventId,
        startedAt,
        payload.change === "deleted" ? {} : { exceptVersion: payload.updated },
      );
    });
    if (payload.change === "deleted") {
      logEvent("judge", { result: "cancelled", reason: "deleted" });
      return;
    }
    if (bounds.startMs <= startedAt.getTime()) {
      logEvent("judge", { result: "skipped", reason: "started" });
      return;
    }

    // この巡回で、LLM が使えないと分かっている。呼ばずに、回数に数えず次の巡回へ回す。
    // 期限は予定の開始時刻。過ぎたら受信箱が `failed` にする。
    if (context.llmUnavailable === true) {
      logEvent("judge", { result: "deferred", reason: "llm_unavailable", called: false });
      throw new InboxDeferError("JudgeLlm_unavailable", bounds.startMs);
    }

    const instructions = await readInstructions(storage);
    const result = await judgeEvent(
      generateFor(context.env),
      { title: payload.title, start: payload.start, end: payload.end, allDay: payload.allDay },
      startedAt,
      instructions,
    );
    recordLlmCalls(sql, result.attempts, Date.now());
    if (!result.ok) {
      if (isLlmUnavailable(result)) {
        context.llmUnavailable = true;
        logEvent("judge", {
          result: "deferred",
          reason: "llm_unavailable",
          called: true,
          failure: result.failure,
        });
        throw new InboxDeferError(`JudgeLlm_${result.failure}`, bounds.startMs, { tried: true });
      }
      logEvent("judge", { result: "failed", failure: result.failure });
      throw new JudgeLlmError(result.failure);
    }

    // ここから終わりまで、await は無い。
    const judgment = result.value;
    const finishedAt = clock();
    const outcome = storage.transactionSync(() => {
      const current = readJudgmentRow(sql, payload.eventId);
      // LLM を待つ間に、より新しい出来事がこの予定を書いた（削除・変更・始まった予定）。
      // 新しい側が取り消しの行を残しただけでも、ここで止める（消えた予定に提案を作らない）。
      if (!current || current.inboxEventId !== event.id) return { saved: false as const };
      // 同じ出来事のもう 1 本が、先に判定を保存した。あとの答えで上書きしない。
      if (current.status === "active") return { saved: false as const };

      let proposalId: string | null = null;
      let proposal: "created" | "existing" | "closed" | "failed" | "not_wired" | "none" = "none";
      if (judgment.decision === "silent") {
        deps.invalidateProposals?.(storage, payload.eventId, finishedAt);
      } else if (!deps.createProposal) {
        proposal = "not_wired";
      } else {
        try {
          const made = deps.createProposal(
            storage,
            {
              eventId: payload.eventId,
              eventVersion: payload.updated,
              title: payload.title,
              startsAt: new Date(bounds.startMs),
              endsAt: new Date(bounds.endMs),
              allDay: payload.allDay,
              suggestions: judgment.tasks,
            },
            finishedAt,
          );
          // 同じ版の提案がすでに無効・却下・期限切れなら、承認はできない。判定だけを残す。
          const open = made.status === "pending" || made.status === "approved";
          proposalId = open ? made.id : null;
          proposal = !open ? "closed" : made.created ? "created" : "existing";
        } catch {
          // 提案を作れなくても、「知らせる」の判定は残す（通知のほうが、承認より先に要る）。
          // ログには proposal: "failed" とだけ出す。
          proposal = "failed";
        }
      }
      saveJudgment(
        sql,
        target,
        { decision: judgment.decision, timing: judgment.timing, proposalId },
        finishedAt.getTime(),
      );
      return { saved: true as const, proposal };
    });

    if (!outcome.saved) {
      logEvent("judge", { result: "skipped", reason: "superseded" });
      return;
    }
    logEvent("judge", {
      result: "judged",
      decision: judgment.decision,
      timing: judgment.timing,
      tasks: judgment.tasks.length,
      proposal: outcome.proposal,
      // LLM は「知らせる」と答えたが、案をすべて捨てたので「黙る」にした（件数だけ出す）。
      ...(judgment.decision === "silent" && judgment.rejectedTasks !== undefined
        ? { reason: "tasks_rejected", rejectedTasks: judgment.rejectedTasks }
        : {}),
    });
  };
}
