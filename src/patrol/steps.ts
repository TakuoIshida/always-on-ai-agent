import { calendarStep } from "../calendar";
import { inboxStep } from "../inbox/step";
import { memoryStep } from "../memory/step";
import { outboxStep } from "../outbox/step";
import { reminderStep } from "../reminder/step";
import type { PatrolStep } from "./run";

/** 15 分ごとの巡回で順に呼ぶ処理。機能を足すときは、ここに 1 行足す。 */
export const patrolSteps: readonly PatrolStep[] = [
  calendarStep,
  inboxStep,
  // 判定（受信箱）のあと、送信箱の前。判定した巡回のうちに予約し、時刻を過ぎた分は同じ巡回で送る。
  reminderStep,
  outboxStep,
  // 90 日を過ぎた履歴（通知・承認・受信箱の済んだ行・準備タスク）を消す。
  memoryStep,
];
