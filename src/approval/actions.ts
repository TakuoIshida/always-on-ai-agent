import { logEvent } from "../log";
import type { NotificationAction } from "../outbox/sender";
import { getProposal } from "./proposals";
import { type ApprovalEnv, buildSignedUrl } from "./urls";

/** ボタンの文言。固定の文だけ（予定名を入れない）。 */
const LABELS = { view: "詳細を見る", approve: "承認", reject: "却下" } as const;

/**
 * 送信箱の通知 1 件に付けるボタンを作る。送信の直前に呼ぶ（署名付き URL を SQLite に置かない）。
 * 提案の ID が無い通知、鍵か公開 URL が未設定のとき、提案が返答待ちでない・始まっているときは、
 * undefined を返す（ボタン無しで送る）。例外は投げない。
 *
 * ntfy のボタンは 1 通知に 3 個まで。「詳細を見る」は view（URL を開く）、
 * 承認・却下は http（POST を送る）。https://docs.ntfy.sh/publish/#action-buttons
 */
export async function proposalActions(
  env: ApprovalEnv,
  storage: DurableObjectStorage,
  outboxId: number,
  now: Date,
): Promise<NotificationAction[] | undefined> {
  try {
    const row = storage.sql
      .exec<{ proposal_id: string | null }>("SELECT proposal_id FROM outbox WHERE id = ?", outboxId)
      .toArray()[0];
    const proposalId = row?.proposal_id;
    if (!proposalId) return undefined;

    const proposal = getProposal(storage.sql, proposalId);
    if (!proposal || proposal.status !== "pending" || now.getTime() >= proposal.startsAt) {
      logEvent("approval_actions", { proposalId, result: "not_pending" });
      return undefined;
    }

    const target = { proposalId, expiresAt: proposal.startsAt };
    const [view, approve, reject] = await Promise.all([
      buildSignedUrl(env, { ...target, action: "view" }),
      buildSignedUrl(env, { ...target, action: "approve" }),
      buildSignedUrl(env, { ...target, action: "reject" }),
    ]);
    if (!view || !approve || !reject) {
      logEvent("approval_actions", { proposalId, result: "not_configured" });
      return undefined;
    }
    return [
      { action: "view", label: LABELS.view, url: view },
      // 成功したら通知を消す。失敗したら残るので、押し直せる。
      { action: "http", label: LABELS.approve, url: approve, method: "POST", clear: true },
      { action: "http", label: LABELS.reject, url: reject, method: "POST", clear: true },
    ];
  } catch {
    // 例外の本文は出さない。ボタン無しで送る。
    logEvent("approval_actions", { result: "error" });
    return undefined;
  }
}
