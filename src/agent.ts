import { Agent } from "agents";
import { type ProposalView, viewProposal } from "./approval/proposals";
import { type AcceptResult, acceptResponse, type ResponseAction } from "./approval/respond";
import { runMigrations } from "./db/migrate";
import { migrations } from "./db/migrations";
import { PATROL_INTERVAL_SECONDS } from "./patrol/run";
import { patrolSteps } from "./patrol/steps";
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
      { env: this.env, storage: this.ctx.storage, now: new Date() },
      patrolSteps,
    );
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
}
