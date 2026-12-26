/**
 * 通知の文面。ここにある固定の文だけを送る。
 * ntfy はトピック名を知っている人が通知を読めるので、予定名・時刻・場所などの詳細を書かない。
 * 呼び出し側は種類（kind）だけを選び、文字列を渡せない。
 */
const MESSAGES = {
  preparation_reminder: {
    title: "予定のお知らせ",
    message: "準備が要る予定があります。カレンダーを確認してください。",
  },
} as const satisfies Record<string, { title: string; message: string }>;

export type NotificationKind = keyof typeof MESSAGES;

export function isNotificationKind(value: string): value is NotificationKind {
  return Object.hasOwn(MESSAGES, value);
}

export function messageFor(kind: NotificationKind): { title: string; message: string } {
  return MESSAGES[kind];
}
