import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AGENT_NAME } from "../src/agent";
import { GOOGLE_CALENDAR_API, GOOGLE_TOKEN_URL } from "../src/calendar/google";
import { CALENDAR_EVENT_CHANGED } from "../src/calendar/types";
import worker from "../src/index";
import { inboxHandlers } from "../src/inbox/handlers";
import { getActiveJudgment, listActiveNotifyJudgments } from "../src/judge";
import type { StatusReport } from "../src/runlog/status";
import { inAgent, resetAgent } from "./runlog-helpers";

// 時計を止める前に、Agent を実時刻で起こしておく（test/approval-wired.test.ts と同じ理由）。
beforeAll(async () => {
  await inAgent(AGENT_NAME, () => {});
});

// Agent は本番と同じ名前の 1 つ。テストごとに表と予約を起こした直後に戻すので、単独でも、どの順でも通る。
// 前の段の状態が要るテストは、自分で arrange() を呼んで作る。
beforeEach(async () => {
  await inAgent(AGENT_NAME, resetAgent);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// すべて架空の値。
const TOKEN = "test-admin-token-0123456789";
const NOW = new Date("2027-01-18T09:00:00+09:00");
const MINUTE = 60 * 1000;

type Item = Record<string, unknown>;

function timed(id: string, title: string, start: string, end: string, updated: string): Item {
  return {
    id,
    status: "confirmed",
    summary: title,
    updated,
    start: { dateTime: start },
    end: { dateTime: end },
  };
}

const DENTIST_V1 = timed(
  "evt-dentist",
  "架空の歯医者",
  "2027-01-20T15:00:00+09:00",
  "2027-01-20T15:30:00+09:00",
  "2027-01-10T01:00:00.000Z",
);
const DENTIST_V2 = timed(
  "evt-dentist",
  "架空の歯医者",
  "2027-01-21T10:00:00+09:00",
  "2027-01-21T10:30:00+09:00",
  "2027-01-18T00:10:00.000Z",
);
const LUNCH = timed(
  "evt-lunch",
  "架空のランチ",
  "2027-01-19T12:00:00+09:00",
  "2027-01-19T13:00:00+09:00",
  "2027-01-10T02:00:00.000Z",
);
const SEMINAR = timed(
  "evt-seminar",
  "架空の勉強会",
  "2027-01-22T19:00:00+09:00",
  "2027-01-22T20:00:00+09:00",
  "2027-01-18T00:20:00.000Z",
);

/** 偽の Workers AI。予定名に「歯医者」があれば知らせる、ほかは黙る。 */
function fakeAi() {
  const calls: { model: string; inputs: Record<string, unknown> }[] = [];
  return {
    calls,
    AI: {
      run: async (model: string, inputs: Record<string, unknown>) => {
        calls.push({ model, inputs });
        const messages = inputs.messages as { role: string; content: string }[];
        const title = (JSON.parse(messages[1]!.content) as { event: { title: string } }).event
          .title;
        const answer = title.includes("歯医者")
          ? { decision: "notify", timing: "one_hour_before", tasks: ["診察券と保険証を持つ"] }
          : { decision: "silent", timing: null, tasks: [] };
        return { choices: [{ message: { role: "assistant", content: JSON.stringify(answer) } }] };
      },
    },
  };
}

/** Google への fetch だけを差し替える。ほかの宛先（OpenRouter・ntfy など）に出たら失敗させる。 */
function mockGoogle(items: () => Item[]) {
  const hosts: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    hosts.push(new URL(request.url).host);
    if (request.url === GOOGLE_TOKEN_URL) {
      return Response.json({ access_token: "ya29.fake", expires_in: 3599, token_type: "Bearer" });
    }
    if (request.url.startsWith(`${GOOGLE_CALENDAR_API}/`)) {
      return Response.json({ timeZone: "Asia/Tokyo", items: items() });
    }
    throw new Error("想定していない宛先");
  });
  return hosts;
}

function setNow(date: Date): void {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(date);
}

/** Agent の巡回を 1 回動かす。Agent の中の env にだけ、Google の Secrets（架空）と偽の LLM を入れる。 */
function patrolOnce(ai: ReturnType<typeof fakeAi>): Promise<void> {
  return inAgent(AGENT_NAME, async (_storage, instance) => {
    const holder = instance as unknown as { env: Env };
    const original = holder.env;
    holder.env = {
      ...original,
      GOOGLE_CLIENT_ID: "fake-client-id",
      GOOGLE_CLIENT_SECRET: "fake-client-secret",
      GOOGLE_REFRESH_TOKEN: "fake-refresh-token",
      AI: ai.AI,
    } as unknown as Env;
    try {
      await instance.patrol();
    } finally {
      holder.env = original;
    }
  });
}

/**
 * 筋書きの巡回。arrange(n) が、先頭から n 段を順に流す（時刻は NOW からの分）。
 * 追加 → 変更 → 勉強会の追加 → 削除。
 */
const STORY: readonly { minutes: number; items: Item[] }[] = [
  { minutes: 0, items: [DENTIST_V1, LUNCH] },
  { minutes: 30, items: [DENTIST_V2, LUNCH] },
  { minutes: 45, items: [DENTIST_V2, LUNCH, SEMINAR] },
  { minutes: 60, items: [LUNCH, SEMINAR] },
];

/** 筋書きの先頭から `stages` 段を流す。LLM を呼んだ回数を返す。 */
async function arrange(stages: number): Promise<number> {
  const ai = fakeAi();
  for (const { minutes, items } of STORY.slice(0, stages)) {
    setNow(new Date(NOW.getTime() + minutes * MINUTE));
    mockGoogle(() => items);
    await patrolOnce(ai);
  }
  return ai.calls.length;
}

type ProposalRow = { event_id: string; event_version: string; status: string; suggestions: string };

function snapshot() {
  return inAgent(AGENT_NAME, (storage) => ({
    inbox: storage.sql
      .exec<{ type: string; status: string }>("SELECT type, status FROM inbox_events ORDER BY id")
      .toArray(),
    proposals: storage.sql
      .exec<ProposalRow>(
        "SELECT event_id, event_version, status, suggestions FROM proposals ORDER BY created_at, rowid",
      )
      .toArray(),
    dentist: getActiveJudgment(storage.sql, "evt-dentist"),
    lunch: getActiveJudgment(storage.sql, "evt-lunch"),
    seminar: getActiveJudgment(storage.sql, "evt-seminar"),
    notify: listActiveNotifyJudgments(storage.sql).map((row) => row.eventId),
    judgmentRows: storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM judgments").one().n,
  }));
}

async function status(): Promise<StatusReport> {
  const response = await worker.fetch(
    new Request("https://example.com/admin/status", {
      headers: { Authorization: `Bearer ${TOKEN}` },
    }),
    { ...env, ADMIN_TOKEN: TOKEN } as Env,
  );
  expect(response.status).toBe(200);
  return response.json();
}

describe("テストの LLM", () => {
  it("テストの env.AI は Cloudflare に接続しない（remoteBindings: false）", async () => {
    // 巡回を動かすテストが偽物を入れ忘れても、実際の Workers AI は呼ばれない。
    const ai = env.AI as unknown as { run: (model: string, inputs: unknown) => Promise<unknown> };
    await expect(
      ai.run("@cf/google/gemma-4-26b-a4b-it", { messages: [{ role: "user", content: "x" }] }),
    ).rejects.toThrow("needs to be run remotely");
  });
});

// カレンダー → 受信箱 → 判定 → 判定の保存と提案、を Agent の巡回で通す。
describe("配線した状態（Agent の巡回）", () => {
  it("calendar.event_changed の処理が登録されている", () => {
    expect(Object.keys(inboxHandlers)).toContain(CALENDAR_EVENT_CHANGED);
  });

  it("予定の追加 → 同じ巡回で判定 → 判定を保存し、「知らせる」なら提案が 1 件できる", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    setNow(NOW);
    const ai = fakeAi();
    const hosts = mockGoogle(() => [DENTIST_V1, LUNCH]);

    await patrolOnce(ai);

    expect(hosts).toEqual(["oauth2.googleapis.com", "www.googleapis.com"]);
    expect(ai.calls).toHaveLength(2);
    expect(ai.calls[0]!.model).toBe("@cf/google/gemma-4-26b-a4b-it");
    // LLM に渡るのは決まった項目だけ。道具は渡さない。予定の ID は入らない。
    expect(new Set(Object.keys(ai.calls[0]!.inputs))).toEqual(
      new Set([
        "chat_template_kwargs",
        "max_completion_tokens",
        "messages",
        "response_format",
        "temperature",
      ]),
    );
    expect(JSON.stringify(ai.calls.map((call) => call.inputs))).not.toContain("evt-");

    const after = await snapshot();
    expect(after.inbox).toEqual([
      { type: CALENDAR_EVENT_CHANGED, status: "done" },
      { type: CALENDAR_EVENT_CHANGED, status: "done" },
    ]);
    expect(after.proposals).toEqual([
      {
        event_id: "evt-dentist",
        event_version: "2027-01-10T01:00:00.000Z",
        status: "pending",
        suggestions: JSON.stringify(["診察券と保険証を持つ"]),
      },
    ]);
    expect(after.dentist).toMatchObject({
      decision: "notify",
      timing: "one_hour_before",
      startsAt: Date.parse("2027-01-20T15:00:00+09:00"),
      allDay: false,
    });
    expect(after.dentist?.proposalId).toEqual(expect.any(String));
    expect(after.lunch).toMatchObject({ decision: "silent", timing: null, proposalId: null });
    expect(after.notify).toEqual(["evt-dentist"]);
  });

  it("変化の無い巡回では、LLM を呼ばない", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await arrange(1)).toBe(2);
    setNow(new Date(NOW.getTime() + 15 * MINUTE));
    const ai = fakeAi();
    mockGoogle(() => [DENTIST_V1, LUNCH]);

    await patrolOnce(ai);

    expect(ai.calls).toHaveLength(0);
    expect((await snapshot()).proposals).toHaveLength(1);
  });

  it("予定の変更 → 古い提案が無効になり、新しい提案ができる。判定は 1 件のまま", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await arrange(1)).toBe(2);
    setNow(new Date(NOW.getTime() + 30 * MINUTE));
    const ai = fakeAi();
    mockGoogle(() => [DENTIST_V2, LUNCH]);

    await patrolOnce(ai);

    expect(ai.calls).toHaveLength(1);
    const after = await snapshot();
    expect(after.proposals.map((row) => [row.event_version, row.status])).toEqual([
      ["2027-01-10T01:00:00.000Z", "invalidated"],
      ["2027-01-18T00:10:00.000Z", "pending"],
    ]);
    expect(after.dentist).toMatchObject({
      eventVersion: "2027-01-18T00:10:00.000Z",
      decision: "notify",
      startsAt: Date.parse("2027-01-21T10:00:00+09:00"),
    });
    expect(after.judgmentRows).toBe(2);
  });

  it("LLM の呼び出しが /admin/status の集計に出る", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    // 追加で 2 回、変更で 1 回、LLM を呼んでいる。
    expect(await arrange(2)).toBe(3);
    setNow(new Date(NOW.getTime() + 31 * MINUTE));

    const report = await status();

    expect(report.llm.days).toHaveLength(1);
    expect(report.llm.days[0]).toMatchObject({
      day: "2027-01-18",
      providers: [
        {
          provider: "workers-ai",
          calls: 3,
          ok: 3,
          failed: 0,
          models: ["@cf/google/gemma-4-26b-a4b-it"],
        },
      ],
    });
    // 予定名・準備タスクの案は含まない。
    const text = JSON.stringify(report);
    expect(text).not.toContain("歯医者");
    expect(text).not.toContain("診察券");
  });

  it("停止中は、予定が増えていても LLM を呼ばない。再開すると判定する", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    await arrange(2);
    setNow(new Date(NOW.getTime() + 45 * MINUTE));
    const ai = fakeAi();
    const hosts = mockGoogle(() => [DENTIST_V2, LUNCH, SEMINAR]);
    await inAgent(AGENT_NAME, (_storage, instance) => {
      instance.adminSetPaused(true);
    });

    await patrolOnce(ai);

    expect(ai.calls).toHaveLength(0);
    expect(hosts).toEqual([]);
    expect((await snapshot()).seminar).toBeUndefined();

    await inAgent(AGENT_NAME, (_storage, instance) => {
      instance.adminSetPaused(false);
    });
    await patrolOnce(ai);

    expect(ai.calls).toHaveLength(1);
    expect((await snapshot()).seminar).toMatchObject({ decision: "silent" });
  });

  it("予定の削除 → LLM を呼ばず、判定を取り消し、提案を無効にする", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    await arrange(3);
    expect((await snapshot()).notify).toEqual(["evt-dentist"]);
    setNow(new Date(NOW.getTime() + 60 * MINUTE));
    const ai = fakeAi();
    mockGoogle(() => [LUNCH, SEMINAR]);

    await patrolOnce(ai);

    expect(ai.calls).toHaveLength(0);
    const after = await snapshot();
    expect(after.dentist).toBeUndefined();
    expect(after.notify).toEqual([]);
    expect(after.proposals.map((row) => row.status)).toEqual(["invalidated", "invalidated"]);
    expect(after.lunch).toMatchObject({ decision: "silent" });
    expect(after.inbox.every((row) => row.status === "done")).toBe(true);
  });

  it("LLM が失敗した巡回は、出来事をやり直しに残し、判定を作らない（黙るに倒さない）", async () => {
    const logs = vi.spyOn(console, "log").mockImplementation(() => {});
    // 歯医者の予定は、いちど消えている。
    await arrange(4);
    expect((await snapshot()).dentist).toBeUndefined();
    setNow(new Date(NOW.getTime() + 75 * MINUTE));
    mockGoogle(() => [LUNCH, SEMINAR, DENTIST_V2]);
    const failing = {
      calls: [] as { model: string; inputs: Record<string, unknown> }[],
      AI: {
        run: async (model: string, inputs: Record<string, unknown>) => {
          failing.calls.push({ model, inputs });
          throw new Error("3036 架空の上限到達");
        },
      },
    };

    await patrolOnce(failing);

    // Workers AI が上限到達 → OpenRouter はキーが無いので送らない。
    expect(failing.calls).toHaveLength(1);
    const after = await snapshot();
    expect(after.inbox.at(-1)).toEqual({ type: CALENDAR_EVENT_CHANGED, status: "pending" });
    expect(after.dentist).toBeUndefined();
    const lines = logs.mock.calls.map((call) => String(call[0]));
    expect(lines.some((line) => line.includes('"error":"JudgeLlm_not_configured"'))).toBe(true);
    expect(lines.join("\n")).not.toContain("架空の上限到達");

    // 次の巡回で LLM が戻れば、判定と提案ができる。
    const ai = fakeAi();
    setNow(new Date(NOW.getTime() + 90 * MINUTE));
    await patrolOnce(ai);
    expect(ai.calls).toHaveLength(1);
    const recovered = await snapshot();
    expect(recovered.dentist).toMatchObject({ decision: "notify" });
    expect(recovered.inbox.every((row) => row.status === "done")).toBe(true);
  });
});
