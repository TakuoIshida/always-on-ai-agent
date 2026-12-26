import type { PatrolStep } from "../patrol/run";
import { flushOutbox } from "./outbox";
import { createSender } from "./sender";

/**
 * 巡回のたびに、貯まった通知を送る。
 * context.now（巡回の開始時刻）は使わない。前段の処理が長引くと古くなるので、実時刻で判定する。
 */
export const outboxStep: PatrolStep = {
  name: "outbox",
  run: (context) => flushOutbox({ storage: context.storage }, createSender(context.env)),
};
