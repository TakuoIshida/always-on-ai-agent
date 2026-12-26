/** 構造化ログを 1 行（JSON）で出す。キー・トークン・予定の本文は渡さない。 */
export function logEvent(event: string, fields: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ event, ...fields }));
}
