import { proposalActions } from "../approval/actions";
import type { PatrolStep } from "../patrol/run";
import { flushOutbox } from "./outbox";
import { createSender } from "./sender";

/**
 * 巡回のたびに、貯まった通知を送る。
 * context.now（巡回の開始時刻）は使わない。前段の処理が長引くと古くなるので、実時刻で判定する。
 */
export const outboxStep: PatrolStep = {
  name: "outbox",
  run: (context) =>
    flushOutbox(
      {
        storage: context.storage,
        // 提案の ID がある通知には、送る直前に承認のボタンを付ける（src/approval/）。
        actionsFor: (id, now) => proposalActions(context.env, context.storage, id, now),
      },
      createSender(context.env),
    ),
};
