import { afterEach, describe, expect, it, vi } from "vitest";
import { messageFor } from "../src/outbox/messages";
import { createNtfySender } from "../src/outbox/ntfy";
import { createSender } from "../src/outbox/sender";

afterEach(() => {
  vi.restoreAllMocks();
});

// 架空のトピック名。
const TOPIC = "kakuu-no-topic-0000";
const notification = {
  sequenceId: "00000000-0000-4000-8000-000000000000",
  ...messageFor("preparation_reminder"),
};

describe("createNtfySender", () => {
  it("公式ドキュメントの「Publish as JSON」の形で、サーバーのルートに POST する", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response('{"id":"x"}', { status: 200 }));
    const sender = createNtfySender({ serverUrl: "https://ntfy.example", topic: TOPIC });

    expect(await sender.send(notification)).toEqual({ ok: true });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    // JSON はルートに送る。トピック名は URL に入れず、本文に入れる。
    expect(url).toBe("https://ntfy.example");
    expect(String(url)).not.toContain(TOPIC);
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("Content-Type")).toBe("application/json");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.parse(String(init?.body))).toEqual({
      topic: TOPIC,
      title: notification.title,
      message: notification.message,
      sequence_id: notification.sequenceId,
    });
  });

  it.each([
    [404, "http_4xx"],
    [429, "http_4xx"],
    [500, "http_5xx"],
    [503, "http_5xx"],
  ])("HTTP %i は失敗（%s）として返す", async (status, reason) => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("error", { status }));
    const sender = createNtfySender({ serverUrl: "https://ntfy.example", topic: TOPIC });
    expect(await sender.send(notification)).toEqual({ ok: false, reason });
  });

  it("ネットワークの失敗と時間切れは、例外にせず種類だけを返す", async () => {
    const sender = createNtfySender({ serverUrl: "https://ntfy.example", topic: TOPIC });

    vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(new TypeError(`failed: ${TOPIC}`));
    expect(await sender.send(notification)).toEqual({ ok: false, reason: "network" });

    vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(
      new DOMException("The operation timed out", "TimeoutError"),
    );
    expect(await sender.send(notification)).toEqual({ ok: false, reason: "timeout" });
  });
});

describe("文面", () => {
  it("固定の文で、日付・時刻などの数字を含まない", () => {
    const { title, message } = messageFor("preparation_reminder");
    expect(title.length).toBeGreaterThan(0);
    expect(message.length).toBeGreaterThan(0);
    expect(`${title}${message}`).not.toMatch(/[0-9０-９]/);
  });
});

describe("createSender（送信先の入口）", () => {
  it("トピック名かサーバーの URL が無ければ、送信先を作らない", () => {
    expect(createSender({ NTFY_SERVER_URL: "https://ntfy.example" })).toBeUndefined();
    expect(
      createSender({ NTFY_SERVER_URL: "https://ntfy.example", NTFY_TOPIC: "" }),
    ).toBeUndefined();
    expect(createSender({ NTFY_TOPIC: TOPIC })).toBeUndefined();
    expect(
      createSender({ NTFY_SERVER_URL: "https://ntfy.example", NTFY_TOPIC: TOPIC }),
    ).toBeDefined();
  });
});
