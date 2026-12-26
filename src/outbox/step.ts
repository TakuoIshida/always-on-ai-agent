import type { PatrolStep } from "../patrol/run";
import { flushOutbox } from "./outbox";
import { createSender } from "./sender";

/** 巡回のたびに、貯まった通知を送る。 */
export const outboxStep: PatrolStep = {
  name: "outbox",
  run: (context) => flushOutbox(context, createSender(context.env)),
};
