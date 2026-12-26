import type { NotificationSender, SendResult } from "./sender";

/** 1 回の送信を待つ上限。巡回（15 分ごと）を長く止めない。 */
export const NTFY_TIMEOUT_MS = 10_000;

export type NtfyConfig = {
  /** 例: https://ntfy.sh */
  serverUrl: string;
  /** Secret。URL にもログにも出さない。 */
  topic: string;
};

/**
 * ntfy に JSON で送る（https://docs.ntfy.sh/publish/#publish-as-json）。
 * JSON はサーバーのルートに POST し、トピック名は本文に入れる。URL にトピック名が入らない。
 * sequence_id が同じ通知は、端末で前の通知と置き換わる。
 */
export function createNtfySender(config: NtfyConfig): NotificationSender {
  return {
    async send(notification): Promise<SendResult> {
      let response: Response;
      try {
        response = await fetch(config.serverUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            topic: config.topic,
            title: notification.title,
            message: notification.message,
            sequence_id: notification.sequenceId,
            ...(notification.actions?.length ? { actions: notification.actions } : {}),
          }),
          signal: AbortSignal.timeout(NTFY_TIMEOUT_MS),
        });
      } catch (error) {
        // 例外の本文には URL が入りうるので、種類だけを返す。
        const timedOut = error instanceof Error && error.name === "TimeoutError";
        return { ok: false, reason: timedOut ? "timeout" : "network" };
      }
      // 本文は使わない。接続を残さないために捨てる。捨てるのに失敗しても、結果は変えない。
      await response.body?.cancel().catch(() => {});
      if (response.ok) return { ok: true };
      return { ok: false, reason: response.status >= 500 ? "http_5xx" : "http_4xx" };
    },
  };
}
