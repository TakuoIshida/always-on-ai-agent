import { createNtfySender } from "./ntfy";

/**
 * 送信先に渡す通知。文面は messages.ts の固定の文だけ。
 * 承認ボタンなど、送信先に渡す項目を足すときは、ここに任意の項目を足す。
 */
export type OutboundNotification = {
  /** 通知ごとの乱数の ID。同じ通知を送り直したとき、端末で 1 件にまとめるのに使う。 */
  sequenceId: string;
  title: string;
  message: string;
  /** 通知のボタン。3 個まで。無ければボタン無し。 */
  actions?: NotificationAction[];
};

/**
 * 通知のボタン（ntfy の Action buttons。https://docs.ntfy.sh/publish/#action-buttons）。
 * - view: 押すと URL を開く。
 * - http: 押すと HTTP リクエストを送る（method の既定は POST）。clear は、成功したら通知を消す。
 */
export type NotificationAction =
  | { action: "view"; label: string; url: string; clear?: boolean }
  | {
      action: "http";
      label: string;
      url: string;
      method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
      headers?: Record<string, string>;
      body?: string;
      clear?: boolean;
    };

/** 失敗の種類。ログにはこれだけを出す（応答の本文や URL は出さない）。 */
export type SendFailure = "network" | "timeout" | "http_4xx" | "http_5xx";

export type SendResult = { ok: true } | { ok: false; reason: SendFailure };

/** 送信先。例外を投げず、結果を返す。 */
export type NotificationSender = {
  send: (notification: OutboundNotification) => Promise<SendResult>;
};

export type SenderEnv = {
  NTFY_SERVER_URL?: string;
  /** Secret。ログに出さない。 */
  NTFY_TOPIC?: string;
};

/**
 * 送信先の入口。通知を送る処理は、必ずここで作った送信先を使う。
 * FCM に移すときは、この関数の中身だけを差し替える。
 * 設定が足りないときは undefined を返す。
 */
export function createSender(env: SenderEnv): NotificationSender | undefined {
  if (!env.NTFY_TOPIC || !env.NTFY_SERVER_URL) return undefined;
  return createNtfySender({ serverUrl: env.NTFY_SERVER_URL, topic: env.NTFY_TOPIC });
}
