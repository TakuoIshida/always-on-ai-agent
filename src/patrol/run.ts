import { safeErrorName } from "../inbox/step";
import { logEvent } from "../log";
import type { ReminderScheduler } from "../reminder/types";

export const PATROL_INTERVAL_SECONDS = 15 * 60;

export type PatrolContext = {
  env: Env;
  storage: DurableObjectStorage;
  now: Date;
  /** 通知の予約の操作（src/reminder/）。Agent の巡回だけが渡す。無ければ、予約は変えない。 */
  reminders?: ReminderScheduler;
  /**
   * この巡回で、LLM がどの提供元も使えないと分かった（枠切れ・障害）。分かった処理が true にする。
   * 以後の処理は LLM を呼ばずに次の巡回へ回す（無料枠と CPU 時間を使い切らない）。
   * 受信箱は 1 回の処理ごとに context を写して渡すので、印は次の巡回に残らない。
   */
  llmUnavailable?: boolean;
};

export type PatrolStep = {
  name: string;
  run: (context: PatrolContext) => void | Promise<void>;
};

/**
 * 巡回を 1 回行い、構造化ログを 1 行出す。
 * ある処理が失敗しても残りは続け、失敗した処理の名前をログに残す。
 */
export async function runPatrol(
  context: PatrolContext,
  steps: readonly PatrolStep[],
): Promise<void> {
  const startedAt = Date.now();
  const failed: { step: string; error: string }[] = [];
  for (const step of steps) {
    try {
      await step.run(context);
    } catch (error) {
      failed.push({ step: step.name, error: safeErrorName(error) });
    }
  }
  logEvent("patrol", {
    at: context.now.toISOString(),
    steps: steps.length,
    failed,
    durationMs: Date.now() - startedAt,
  });
}
