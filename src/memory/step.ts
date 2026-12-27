import type { PatrolStep } from "../patrol/run";
import { pruneHistory } from "./history";

/** 巡回のたびに、90 日を過ぎた履歴（通知・承認・受信箱の済んだ行・準備タスク・判定）を消す。消す行が無ければ、何も書かない。 */
export const memoryStep: PatrolStep = {
  name: "memory",
  run(context) {
    pruneHistory(context.storage.sql, Date.now());
  },
};
