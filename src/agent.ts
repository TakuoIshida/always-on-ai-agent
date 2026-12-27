import { Agent } from "agents";
import { type ProposalView, viewProposal } from "./approval/proposals";
import { type AcceptResult, acceptResponse, type ResponseAction } from "./approval/respond";
import { runMigrations } from "./db/migrate";
import { migrations } from "./db/migrations";
import { type HistoryView, viewHistory } from "./memory/history";
import {
  type InstructionsView,
  viewInstructions,
  type WriteInstructionsResult,
  writeInstructions,
} from "./memory/instructions";
import { PATROL_INTERVAL_SECONDS } from "./patrol/run";
import { patrolSteps } from "./patrol/steps";
import { onReminderDue } from "./reminder/deliver";
import { REMINDER_CALLBACK, type ReminderScheduler } from "./reminder/types";
import { type PauseState, setPaused } from "./runlog/control";
import { runRecordedPatrol } from "./runlog/patrol";
import { buildStatus, type StatusReport } from "./runlog/status";

/** Agent は 1 個だけ。この名前で呼ぶ。 */
export const AGENT_NAME = "main";

/** 常駐する Agent（Durable Object 1 個）。機能は src/<機能>/ に置き、ここは薄く保つ。 */
export class AlwaysOnAgent extends Agent<Env> {
  /** 起動のたびに呼ばれる。どちらも 2 回目からは何も増やさない。 */
  async onStart(): Promise<void> {
    runMigrations(this.ctx.storage, migrations);
    await this.scheduleEvery(PATROL_INTERVAL_SECONDS, "patrol");
  }

  /** scheduleEvery() が 15 分ごとに呼ぶ。 */
  async patrol(): Promise<void> {
    await runRecordedPatrol(
      {
        env: this.env,
        storage: this.ctx.storage,
        now: new Date(),
        reminders: this.reminderScheduler(),
      },
      patrolSteps,
    );
  }

  /**
   * schedule() が、通知の時刻（前日の夕方 / 1 時間前）に呼ぶ。payload は予約したときのもの。
   * 受信箱に入れ、その場で送信箱まで流す（src/reminder/deliver.ts）。
   */
  async reminderDue(payload: unknown): Promise<void> {
    await onReminderDue({ env: this.env, storage: this.ctx.storage, now: new Date() }, payload);
  }

  /** 通知の予約を、SDK の予約（schedule / listSchedules / cancelSchedule）につなぐ。 */
  private reminderScheduler(): ReminderScheduler {
    return {
      list: async () =>
        (await this.listSchedules({ type: "scheduled" }))
          .filter((schedule) => schedule.callback === REMINDER_CALLBACK)
          .map(({ id, payload }) => ({ id, payload })),
      // idempotent: 同じ callback と payload の予約があれば、増やさずにそれを返す。
      set: async (payload) => {
        await this.schedule(new Date(payload.at), REMINDER_CALLBACK, payload, { idempotent: true });
      },
      cancel: async (id) => {
        await this.cancelSchedule(id);
      },
    };
  }

  /**
   * 承認の受け口（GET /approval/<ID>/view）から呼ぶ。署名と期限の確認は Worker の入口で済んでいる。
   * 停止中も見られる（外へ何もしない）。
   */
  approvalView(proposalId: string, expiresAt: number): ProposalView | null {
    return viewProposal(this.ctx.storage, proposalId, expiresAt);
  }

  /**
   * 承認の受け口（POST /approval/<ID>/approve・reject）から呼ぶ。返答を受信箱に入れるだけ。
   * 停止中も受け付ける（押した操作を失わない）。準備タスクの登録は、再開後の巡回が行う。
   */
  approvalRespond(proposalId: string, action: ResponseAction, expiresAt: number): AcceptResult {
    return acceptResponse(this.ctx.storage, { proposalId, action, expiresAt });
  }

  /** 管理用の受け口（GET /admin/status）から呼ぶ。認証は Worker の入口で済んでいる。 */
  adminStatus(): StatusReport {
    return buildStatus(this.ctx.storage.sql, Date.now());
  }

  /** 管理用の受け口（POST /admin/pause・/admin/resume）から呼ぶ。 */
  adminSetPaused(paused: boolean): PauseState {
    return setPaused(this.ctx.storage.sql, paused, Date.now());
  }

  /**
   * 管理用の受け口（GET /admin/history）から呼ぶ。読むだけ。停止中も見られる。
   * 予定名・案の本文・承認の URL の材料は返さない（src/memory/history.ts）。
   */
  adminHistory(days: number): HistoryView {
    return viewHistory(this.ctx.storage.sql, Date.now(), days);
  }

  /** 管理用の受け口（GET /admin/instructions）から呼ぶ。 */
  adminGetInstructions(): InstructionsView {
    return viewInstructions(this.ctx.storage.sql);
  }

  /**
   * 管理用の受け口（PUT /admin/instructions）から呼ぶ。指示を書き換える経路は、ここだけ。
   * 停止中も受け付ける（外へ何もしない）。
   */
  adminSetInstructions(text: string): WriteInstructionsResult {
    return writeInstructions(this.ctx.storage.sql, text, Date.now());
  }
}
