import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AGENT_NAME } from "../src/agent";
import { REJECTED_MESSAGE } from "../src/approval/http";
import { createProposal, getProposal } from "../src/approval/proposals";
import worker from "../src/index";
import { messageFor } from "../src/outbox/messages";
import { enqueueNotification } from "../src/outbox/outbox";
import { inAgent, resetAgentData } from "./runlog-helpers";

// 時計を止める前に、Agent を実時刻で起こしておく。止めた時計（過去の日時）で起こすと、
// 15 分ごとの巡回の予約がその日時になり、テストが時計を進めたときにアラームの巡回が割り込む。
beforeAll(async () => {
  await inAgent(AGENT_NAME, () => {});
});

// Agent は本番と同じ名前の 1 つ。テストごとに表を空に戻すので、単独でも、どの順でも通る
// （通知の 1 日の上限も、前のテストの分を数えない）。
beforeEach(async () => {
  await inAgent(AGENT_NAME, resetAgentData);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// すべて架空の値。テストの env の既定は空なので、ここで直に渡す。
const KEY = "kakuu-no-shomei-kagi-0123456789-abcdefghijklmnopqrstuvwxyz";
const BASE = "https://agent.example";
const TOPIC = "kakuu-no-topic-0000";
const approvalEnv = { APPROVAL_SIGNING_KEY: KEY, PUBLIC_BASE_URL: BASE };
const testEnv = { ...env, ...approvalEnv } as unknown as Env;

/** 通知を送る時間帯（日本時間の昼）に時計を合わせる。 */
const NOON = new Date("2026-01-10T12:00:00+09:00");
const HOUR = 60 * 60 * 1000;

function setNow(date: Date): void {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(date);
}

function call(url: string, method = "GET"): Promise<Response> {
  return worker.fetch(new Request(url, { method }), testEnv);
}

/** 巡回を 1 回動かす。Agent の中の env にだけ、承認の設定（架空）を入れる。 */
function patrolOnce(): Promise<void> {
  return inAgent(AGENT_NAME, async (_storage, instance) => {
    const holder = instance as unknown as { env: Env };
    const original = holder.env;
    holder.env = { ...original, ...approvalEnv } as unknown as Env;
    try {
      await instance.patrol();
    } finally {
      holder.env = original;
    }
  });
}

function setPaused(paused: boolean): Promise<void> {
  return inAgent(AGENT_NAME, (_storage, instance) => {
    instance.adminSetPaused(paused);
  });
}

/** 提案を作り、提案の ID 付きの通知を貯める。 */
function propose(eventId: string, startsAt: Date): Promise<string> {
  return inAgent(AGENT_NAME, (storage) => {
    const { id } = createProposal(storage, {
      eventId,
      eventVersion: "2026-01-09T00:00:00.000Z",
      title: "架空の歯医者 <b>太字</b>",
      startsAt,
      endsAt: new Date(startsAt.getTime() + HOUR),
      allDay: false,
      suggestions: ["保険証を用意する"],
    });
    enqueueNotification(
      storage,
      {
        dedupeKey: `${eventId}:reminder`,
        eventStartsAt: startsAt,
        kind: "preparation_reminder",
        proposalId: id,
      },
      new Date(),
    );
    return id;
  });
}

function state(proposalId: string) {
  return inAgent(AGENT_NAME, (storage) => ({
    status: getProposal(storage.sql, proposalId)?.status,
    tasks: storage.sql
      .exec<{ n: number }>("SELECT count(*) AS n FROM prep_tasks WHERE proposal_id = ?", proposalId)
      .one().n,
    inbox: storage.sql
      .exec<{ status: string }>(
        "SELECT status FROM inbox_events WHERE type = 'approval.responded' AND dedupe_key = ?",
        proposalId,
      )
      .toArray()
      .map((row) => row.status),
  }));
}

type SentAction = { action: string; label: string; url: string; method?: string };

function ntfyMock() {
  return vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () => new Response('{"id":"x"}', { status: 200 }));
}

/** ntfy への要求（モック）の本文から、ボタンを取り出す。 */
function sentActions(fetchMock: ReturnType<typeof ntfyMock>): SentAction[] {
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [url, init] = fetchMock.mock.calls[0] ?? [];
  expect(String(url)).toBe("https://ntfy.invalid");
  const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
  expect(body).toMatchObject({ topic: TOPIC, ...messageFor("preparation_reminder") });
  expect(JSON.stringify(body)).not.toContain("歯医者");
  return body.actions as SentAction[];
}

// Worker の入口 → Agent（名前は本番と同じ）→ 巡回まで通す。
describe("承認を配線した状態（Worker の入口から）", () => {
  it("巡回でボタン 3 つ付きの通知を送り、詳細 → 承認 → 次の巡回で準備タスクが 1 件", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    setNow(NOON);
    const fetchMock = ntfyMock();
    const id = await propose("kakuu-event-1", new Date(NOON.getTime() + 24 * HOUR));

    await patrolOnce();

    const actions = sentActions(fetchMock);
    expect(actions.map(({ action, label, method }) => ({ action, label, method }))).toEqual([
      { action: "view", label: "詳細を見る", method: undefined },
      { action: "http", label: "承認", method: "POST" },
      { action: "http", label: "却下", method: "POST" },
    ]);
    const [view, approve] = actions.map((action) => action.url);
    if (!view || !approve) throw new Error("ボタンの URL が無い");
    expect(view.startsWith(`${BASE}/approval/${id}/view?`)).toBe(true);

    const page = await call(view);
    expect(page.status).toBe(200);
    expect(page.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
    const html = await page.text();
    expect(html).toContain("架空の歯医者 &lt;b&gt;太字&lt;/b&gt;");
    expect(html).toContain("<li>保険証を用意する</li>");

    // 承認の URL を GET で開いても、何も起きない。
    expect((await call(approve)).status).toBe(403);
    expect(await state(id)).toEqual({ status: "pending", tasks: 0, inbox: [] });

    const accepted = await call(approve, "POST");
    expect([accepted.status, await accepted.text()]).toEqual([200, "受け付けました。"]);
    expect(await state(id)).toEqual({ status: "pending", tasks: 0, inbox: ["pending"] });

    await patrolOnce();
    expect(await state(id)).toEqual({ status: "approved", tasks: 1, inbox: ["done"] });

    // もう一度押しても、巡回しても、増えない。
    const again = await call(approve, "POST");
    expect(await again.text()).toBe("すでに返答を受け付けています。");
    await patrolOnce();
    expect(await state(id)).toEqual({ status: "approved", tasks: 1, inbox: ["done"] });
  });

  it("署名が違う要求と、鍵が未設定の入口は、Agent を呼ばずに 403 になる", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    setNow(NOON);
    const fetchMock = ntfyMock();
    const id = await propose("kakuu-event-2", new Date(NOON.getTime() + 24 * HOUR));
    await patrolOnce();
    const approve = sentActions(fetchMock)[1]?.url ?? "";

    const get = vi.spyOn(env.AlwaysOnAgent, "get");
    const getByName = vi.spyOn(env.AlwaysOnAgent, "getByName");
    const tampered = new URL(approve);
    const sig = tampered.searchParams.get("sig") ?? "";
    tampered.searchParams.set("sig", (sig.startsWith("A") ? "B" : "A") + sig.slice(1));
    const other = approve.replace(id, "00000000-0000-4000-8000-000000000001");

    for (const url of [tampered.toString(), other, approve.replace("/approve?", "/reject?")]) {
      const response = await call(url, "POST");
      expect(response.status).toBe(403);
      expect(await response.text()).toBe(REJECTED_MESSAGE);
    }
    // テストの env の既定（鍵が空）では、正しい署名の要求も拒む。
    const unconfigured = await worker.fetch(new Request(approve, { method: "POST" }), env);
    expect(unconfigured.status).toBe(403);

    expect(get).not.toHaveBeenCalled();
    expect(getByName).not.toHaveBeenCalled();
    vi.restoreAllMocks();
    expect(await state(id)).toEqual({ status: "pending", tasks: 0, inbox: [] });
  });

  it("停止中も承認を受け付け、再開後の巡回で 1 件登録する", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    setNow(NOON);
    const fetchMock = ntfyMock();
    const id = await propose("kakuu-event-3", new Date(NOON.getTime() + 24 * HOUR));
    await patrolOnce();
    const [view, approve] = sentActions(fetchMock).map((action) => action.url);
    if (!view || !approve) throw new Error("ボタンの URL が無い");

    await setPaused(true);
    expect((await call(view)).status).toBe(200);
    const accepted = await call(approve, "POST");
    expect([accepted.status, await accepted.text()]).toEqual([200, "受け付けました。"]);

    // 停止中の巡回は、受信箱を処理しない。
    await patrolOnce();
    expect(await state(id)).toEqual({ status: "pending", tasks: 0, inbox: ["pending"] });

    await setPaused(false);
    await patrolOnce();
    expect(await state(id)).toEqual({ status: "approved", tasks: 1, inbox: ["done"] });
  });

  it("停止中に承認しても、再開までに予定が始まっていたら登録しない", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    setNow(NOON);
    const fetchMock = ntfyMock();
    const startsAt = new Date(NOON.getTime() + 2 * HOUR);
    const id = await propose("kakuu-event-4", startsAt);
    await patrolOnce();
    const approve = sentActions(fetchMock)[1]?.url ?? "";

    await setPaused(true);
    expect((await call(approve, "POST")).status).toBe(200);

    // 予定が始まってから再開する。
    vi.setSystemTime(new Date(startsAt.getTime() + 1));
    await setPaused(false);
    await patrolOnce();

    expect(await state(id)).toEqual({ status: "expired", tasks: 0, inbox: ["done"] });
  });
});
