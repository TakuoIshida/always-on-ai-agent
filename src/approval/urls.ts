import {
  type ApprovalAction,
  isApprovalAction,
  signApproval,
  type SignedTarget,
  verifyApproval,
} from "./signature";

/** 承認の受け口が使う設定。 */
export type ApprovalEnv = {
  /** Secret。署名の鍵。ログに出さない。無ければボタンを付けず、受け口はすべて拒む。 */
  APPROVAL_SIGNING_KEY?: string;
  /** この Worker の公開 URL の土台（例: https://example.workers.dev）。無ければボタンを付けない。 */
  PUBLIC_BASE_URL?: string;
};

export const APPROVAL_PATH_PREFIX = "/approval/";

const PROPOSAL_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const EXPIRES_AT = /^[1-9][0-9]{0,14}$/;
/** HMAC-SHA-256（32 バイト）の base64url。 */
const SIGNATURE = /^[A-Za-z0-9_-]{43}$/;

/** 公開 URL の土台を確かめる。https だけ（手元の確認用に localhost の http は通す）。 */
function parseBaseUrl(value: string | undefined): URL | undefined {
  if (!value) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) return undefined;
  if (url.username || url.password || url.search || url.hash) return undefined;
  return url;
}

/**
 * 署名付き URL を作る。形は `/approval/<提案の ID>/<操作>?exp=<期限>&sig=<署名>`。
 * 鍵か公開 URL が未設定なら undefined。
 */
export async function buildSignedUrl(
  env: ApprovalEnv,
  target: SignedTarget,
): Promise<string | undefined> {
  const base = parseBaseUrl(env.PUBLIC_BASE_URL);
  if (!base) return undefined;
  const signature = await signApproval(env.APPROVAL_SIGNING_KEY, target);
  if (!signature) return undefined;
  const url = new URL(
    `${APPROVAL_PATH_PREFIX}${target.proposalId}/${target.action}`,
    `${base.origin}/`,
  );
  url.searchParams.set("exp", String(target.expiresAt));
  url.searchParams.set("sig", signature);
  return url.toString();
}

/**
 * 要求の URL から署名の対象を読み、署名を確かめる。形か署名が違えば undefined。
 * 期限が過ぎているかは、ここでは見ない。
 */
export async function verifySignedUrl(
  env: ApprovalEnv,
  url: URL,
): Promise<SignedTarget | undefined> {
  if (!url.pathname.startsWith(APPROVAL_PATH_PREFIX)) return undefined;
  const parts = url.pathname.slice(APPROVAL_PATH_PREFIX.length).split("/");
  const [proposalId, action] = parts;
  const exp = url.searchParams.get("exp");
  const sig = url.searchParams.get("sig");
  if (parts.length !== 2 || !proposalId || !action || !exp || !sig) return undefined;
  if (!PROPOSAL_ID.test(proposalId) || !isApprovalAction(action)) return undefined;
  if (!EXPIRES_AT.test(exp) || !SIGNATURE.test(sig)) return undefined;
  const target: SignedTarget = { proposalId, action, expiresAt: Number(exp) };
  return (await verifyApproval(env.APPROVAL_SIGNING_KEY, target, sig)) ? target : undefined;
}

export type { ApprovalAction };
