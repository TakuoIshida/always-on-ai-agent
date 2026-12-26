/** 署名付き URL でできる操作。 */
export type ApprovalAction = "view" | "approve" | "reject";

export const APPROVAL_ACTIONS: readonly ApprovalAction[] = ["view", "approve", "reject"];

export function isApprovalAction(value: string): value is ApprovalAction {
  return (APPROVAL_ACTIONS as readonly string[]).includes(value);
}

/** 署名の対象。どれか 1 つでも違えば、署名は合わない。 */
export type SignedTarget = {
  /** 提案の ID。 */
  proposalId: string;
  action: ApprovalAction;
  /** 期限（予定の開始時刻）。UNIX ミリ秒。 */
  expiresAt: number;
};

/** これより短い鍵は、未設定として扱う（推測されやすい鍵で署名しない）。 */
export const MIN_SIGNING_KEY_LENGTH = 32;

const encoder = new TextEncoder();

/** 鍵が未設定か短すぎるときは undefined。 */
async function importKey(secret: string | undefined): Promise<CryptoKey | undefined> {
  if (!secret || secret.length < MIN_SIGNING_KEY_LENGTH) return undefined;
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

/** 署名する文字列。提案の ID・操作に改行は入らない（呼ぶ前に形を確かめる）。 */
function signedMessage(target: SignedTarget): Uint8Array {
  return encoder.encode(`approval:v1\n${target.proposalId}\n${target.action}\n${target.expiresAt}`);
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function fromBase64Url(text: string): Uint8Array | undefined {
  if (!/^[A-Za-z0-9_-]+$/.test(text)) return undefined;
  try {
    const binary = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
    return Uint8Array.from(binary, (char) => char.charCodeAt(0));
  } catch {
    return undefined;
  }
}

export function isSigningConfigured(secret: string | undefined): secret is string {
  return !!secret && secret.length >= MIN_SIGNING_KEY_LENGTH;
}

/** HMAC-SHA-256 の署名（base64url）。鍵が未設定なら undefined。 */
export async function signApproval(
  secret: string | undefined,
  target: SignedTarget,
): Promise<string | undefined> {
  const key = await importKey(secret);
  if (!key) return undefined;
  const signature = await crypto.subtle.sign("HMAC", key, signedMessage(target));
  return toBase64Url(new Uint8Array(signature));
}

/**
 * 署名を確かめる。鍵が未設定なら常に false。
 * 比較は Web Crypto の verify に任せる（時間が一定の比較）。
 */
export async function verifyApproval(
  secret: string | undefined,
  target: SignedTarget,
  signature: string,
): Promise<boolean> {
  const key = await importKey(secret);
  if (!key) return false;
  const bytes = fromBase64Url(signature);
  if (!bytes) return false;
  return crypto.subtle.verify("HMAC", key, bytes, signedMessage(target));
}
