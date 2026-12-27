import { createProposal, invalidateProposalsForEvent } from "../approval/proposals";
import { APPROVAL_RESPONDED, handleApprovalResponded } from "../approval/respond";
import { CALENDAR_EVENT_CHANGED } from "../calendar/types";
import { createCalendarJudgeHandler } from "../judge/handler";
import { readInstructions } from "../memory/instructions";
import type { PatrolContext } from "../patrol/run";
import { handleReminderDue } from "../reminder/handler";
import { REMINDER_DUE } from "../reminder/types";
import type { InboxEvent } from "./store";

/**
 * 出来事 1 件の処理。例外を投げると失敗として数え、次の巡回でやり直す。
 * `InboxDeferError`（src/inbox/defer.ts）を投げると、回数に数えずに次の巡回へ回す。
 */
export type InboxHandler = (event: InboxEvent, context: PatrolContext) => void | Promise<void>;

export type InboxHandlers = Record<string, InboxHandler>;

/**
 * 出来事の種類ごとの処理。種類を足すときは、ここに 1 行足す（例: `"calendar.changed": handleCalendarChanged,`）。
 * 登録していない種類の出来事は、未処理のまま残る。
 */
export const inboxHandlers: InboxHandlers = {
  [APPROVAL_RESPONDED]: handleApprovalResponded,
  [CALENDAR_EVENT_CHANGED]: createCalendarJudgeHandler({
    createProposal,
    invalidateProposals: invalidateProposalsForEvent,
    // 自分が書いた指示（src/memory/）。判定のたびに読むので、書き換えは次の判定から反映される。
    readInstructions: (storage) => readInstructions(storage.sql),
  }),
  [REMINDER_DUE]: handleReminderDue,
};
