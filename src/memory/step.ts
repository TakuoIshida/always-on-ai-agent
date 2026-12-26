import type { PatrolStep } from "../patrol/run";
import { pruneHistory } from "./history";

/** 巡回のたびに、90 日を過ぎた履歴を消す。消す行が無ければ、何も書かない。 */
export const memoryStep: PatrolStep = {
  name: "memory",
  run(context) {
    pruneHistory(context.storage.sql, Date.now());
  },
};
