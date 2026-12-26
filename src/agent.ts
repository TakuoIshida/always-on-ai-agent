import { Agent } from "agents";
import { runMigrations } from "./db/migrate";
import { migrations } from "./db/migrations";
import { PATROL_INTERVAL_SECONDS, runPatrol } from "./patrol/run";
import { patrolSteps } from "./patrol/steps";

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
    await runPatrol({ env: this.env, storage: this.ctx.storage, now: new Date() }, patrolSteps);
  }
}
