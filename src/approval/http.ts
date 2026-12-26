import { logEvent } from "../log";
import { renderProposalPage } from "./page";
import type { ProposalView } from "./proposals";
import type { AcceptResult, ResponseAction } from "./respond";
import { APPROVAL_PATH_PREFIX, type ApprovalEnv, verifySignedUrl } from "./urls";

/**
 * 署名と期限の確認を通った要求だけが届く先（Agent）。
 * Agent のクラスに同じ名前のメソッドを置き、スタブをそのまま渡す。
 */
export type ApprovalBackend = {
  approvalView: (proposalId: string, expiresAt: number) => Promise<ProposalView | null>;
  approvalRespond: (
    proposalId: string,
    action: ResponseAction,
    expiresAt: number,
  ) => Promise<AcceptResult>;
};

/** 応答はキャッシュさせない。URL に署名が入るので、参照元として外へ出さない。 */
const BASE_HEADERS = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Robots-Tag": "noindex",
} as const;

const TEXT_HEADERS = { ...BASE_HEADERS, "Content-Type": "text/plain; charset=utf-8" } as const;

const HTML_HEADERS = {
  ...BASE_HEADERS,
  "Content-Type": "text/html; charset=utf-8",
  // スクリプトも外部の読み込みも、すべて止める。
  "Content-Security-Policy":
    "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "X-Frame-Options": "DENY",
} as const;

/** 失敗の応答。理由（形・署名・期限・提案の状態・メソッド）を区別しない。 */
export const REJECTED_MESSAGE = "この操作は無効です。";

function rejected(): Response {
  return new Response(REJECTED_MESSAGE, { status: 403, headers: TEXT_HEADERS });
}

function text(message: string, status = 200): Response {
  return new Response(message, { status, headers: TEXT_HEADERS });
}

export function isApprovalPath(pathname: string): boolean {
  return pathname.startsWith(APPROVAL_PATH_PREFIX);
}

/**
 * 承認の受け口（Worker の入口で呼ぶ）。
 * 形・メソッド・署名・期限をここで確かめ、通った要求だけ Agent（Durable Object）に渡す。
 * でたらめな要求では getBackend を呼ばない（Durable Object のリクエスト枠を使わせない）。
 * - 「詳細を見る」は GET、承認・却下は POST だけ（リンクの先読みや誤タップで実行させない）。
 * - ログには、提案の ID・操作・結果の種類だけを出す。要求の URL と署名は出さない。
 */
export async function handleApprovalRequest(
  request: Request,
  env: ApprovalEnv,
  getBackend: () => ApprovalBackend | Promise<ApprovalBackend>,
  now: Date = new Date(),
): Promise<Response> {
  const target = await verifySignedUrl(env, new URL(request.url));
  if (!target) {
    logEvent("approval_request", { result: "bad_signature" });
    return rejected();
  }
  const { proposalId, action, expiresAt } = target;
  const expectedMethod = action === "view" ? "GET" : "POST";
  if (request.method !== expectedMethod) {
    logEvent("approval_request", { proposalId, action, result: "bad_method" });
    return rejected();
  }
  if (now.getTime() >= expiresAt) {
    logEvent("approval_request", { proposalId, action, result: "expired" });
    return rejected();
  }

  try {
    const backend = await getBackend();
    if (action === "view") {
      const view = await backend.approvalView(proposalId, expiresAt);
      if (!view) return rejected();
      return new Response(renderProposalPage(view), { status: 200, headers: HTML_HEADERS });
    }
    const result = await backend.approvalRespond(proposalId, action, expiresAt);
    if (result === "invalid") return rejected();
    return text(result === "accepted" ? "受け付けました。" : "すでに返答を受け付けています。");
  } catch {
    // 例外の本文は出さない。失敗を返すので、通知のボタンから押し直せる。
    logEvent("approval_request", { proposalId, action, result: "error" });
    return text("いまは処理できません。あとでもう一度お試しください。", 503);
  }
}
