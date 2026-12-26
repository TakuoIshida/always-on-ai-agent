/** 管理用のトークン（Secret）。未設定なら、管理用の受け口はすべて拒む。 */
export type AdminSecrets = { ADMIN_TOKEN?: string };

async function sha256(text: string): Promise<ArrayBuffer> {
  return crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
}

/**
 * `Authorization: Bearer <ADMIN_TOKEN>` を確かめる。
 * - 両方を SHA-256 にしてから、時間が一定の比較（timingSafeEqual）をする。長さの違いも漏れない。
 * - ADMIN_TOKEN が未設定・空のときは、何が来ても false（比較そのものは同じように行う）。
 */
export async function isAuthorized(request: Request, secrets: AdminSecrets): Promise<boolean> {
  const expected = secrets.ADMIN_TOKEN ?? "";
  const header = request.headers.get("Authorization") ?? "";
  const presented = /^Bearer +(\S+)$/i.exec(header)?.[1] ?? "";
  const [left, right] = await Promise.all([sha256(presented), sha256(expected)]);
  const same = crypto.subtle.timingSafeEqual(left, right);
  return same && expected.trim() !== "" && presented !== "";
}
