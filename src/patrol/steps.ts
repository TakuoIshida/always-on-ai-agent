import { calendarStep } from "../calendar";
import { inboxStep } from "../inbox/step";
import { outboxStep } from "../outbox/step";
import type { PatrolStep } from "./run";

/** 15 分ごとの巡回で順に呼ぶ処理。機能を足すときは、ここに 1 行足す。 */
export const patrolSteps: readonly PatrolStep[] = [calendarStep, inboxStep, outboxStep];
