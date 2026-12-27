import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AGENT_NAME } from "../src/agent";
import { createProposal } from "../src/approval/proposals";
import worker from "../src/index";
import {
  type HistoryView,
  type MemoryBackend,
  memoryAdminRoutes,
  memoryConfig,
  parseHistoryDays,
  viewHistory,
} from "../src/memory";
import { enqueueNotification } from "../src/outbox/outbox";
import { inAgent, logLines, resetAgentData } from "./runlog-helpers";

afterEach(() => {
  vi.restoreAllMocks();
});

// すべて架空の値。
const TOKEN = "test-admin-token-0123456789";
const testEnv = { ...env, ADMIN_TOKEN: TOKEN } as Env;
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const NOW = Date.parse("2027-05-10T12:00:00+09:00");
const TITLE = "架空の歯医者";
const SUGGESTION = "保険証を用意する";

type Notice = {
  eventId: string;
  version: string;
  timing?: string;
  startsAt: number;
  createdAt: number;
  status?: string;
  lastError?: string;
  proposalId?: string;
};

/** 送信箱に 1 行貯め、状態を書き換える（送信の処理が書くのと同じ列）。 */
function notice(storage: DurableObjectStorage, input: Notice): number {
  const timing = input.timing ?? "one_hour_before";
  const { id } = enqueueNotification(
    storage,
    {
      dedupeKey: `reminder:${JSON.stringify([input.eventId, input.version, timing])}`,
      eventStartsAt: new Date(input.startsAt),
      kind: "preparation_reminder",
      subject: { eventId: input.eventId, timing },
      ...(input.proposalId === undefined ? {} : { proposalId: input.proposalId }),
    },
    new Date(input.createdAt),
  );
  const status = input.status ?? "sent";
  storage.sql.exec(
    "UPDATE outbox SET status = ?, sent_at = ?, last_error = ? WHERE id = ?",
    status,
    status === "sent" ? input.createdAt + 1000 : null,
    input.lastError ?? null,
    id,
  );
  return id;
}

type Proposed = {
  eventId: string;
  version: string;
  createdAt: number;
  status?: string;
  respondedAt?: number;
};

function proposal(storage: DurableObjectStorage, input: Proposed): string {
  const { id } = createProposal(
    storage,
    {
      eventId: input.eventId,
      eventVersion: input.version,
      title: TITLE,
      startsAt: new Date(NOW + DAY),
      endsAt: new Date(NOW + DAY + HOUR),
      allDay: false,
      suggestions: [SUGGESTION],
    },
    new Date(input.createdAt),
  );
  storage.sql.exec(
    "UPDATE proposals SET status = ?, responded_at = ? WHERE id = ?",
    input.status ?? "pending",
    input.respondedAt ?? null,
    id,
  );
  return id;
}

describe("履歴を読む（viewHistory）", () => {
  it("指定した日数の通知と承認を、時刻の順に返す。範囲の外は返さない", async () => {
    await inAgent("history-window", (storage) => {
      vi.spyOn(console, "log").mockImplementation(() => {});
      const start = NOW + DAY;
      // 貯めた順と時刻の順を、わざと変えてある。
      const late = notice(storage, {
        eventId: "evt-b",
        version: "v1",
        startsAt: start,
        createdAt: NOW - HOUR,
      });
      const early = notice(storage, {
        eventId: "evt-a",
        version: "v1",
        timing: "evening_before",
        startsAt: start,
        createdAt: NOW - 3 * DAY,
        status: "expired",
        lastError: "withdrawn",
      });
      // ちょうど 7 日前は入る。それより 1 ミリ秒前は入らない。
      const edge = notice(storage, {
        eventId: "evt-c",
        version: "v1",
        startsAt: start,
        createdAt: NOW - 7 * DAY,
        status: "failed",
        lastError: "http_500",
      });
      notice(storage, {
        eventId: "evt-d",
        version: "v1",
        startsAt: start,
        createdAt: NOW - 7 * DAY - 1,
      });

      proposal(storage, { eventId: "evt-b", version: "v1", createdAt: NOW - 2 * HOUR });
      proposal(storage, {
        eventId: "evt-a",
        version: "v1",
        createdAt: NOW - 3 * DAY,
        status: "rejected",
        respondedAt: NOW - 2 * DAY,
      });
      // 作ったのは範囲の外、返答したのは範囲の中。
      proposal(storage, {
        eventId: "evt-c",
        version: "v1",
        createdAt: NOW - 10 * DAY,
        status: "approved",
        respondedAt: NOW - DAY,
      });
      proposal(storage, {
        eventId: "evt-d",
        version: "v1",
        createdAt: NOW - 10 * DAY,
        status: "approved",
        respondedAt: NOW - 8 * DAY,
      });

      const view = viewHistory(storage.sql, NOW, 7);
      expect(view).toMatchObject({
        days: 7,
        since: NOW - 7 * DAY,
        until: NOW,
        limit: memoryConfig.historyLimit,
        truncated: { notifications: false, approvals: false, duplicates: false },
        duplicates: [],
      });
      expect(view.notifications).toEqual([
        {
          id: edge,
          eventId: "evt-c",
          eventStartsAt: start,
          timing: "one_hour_before",
          status: "failed",
          withdrawn: false,
          createdAt: NOW - 7 * DAY,
          sentAt: null,
        },
        {
          id: early,
          eventId: "evt-a",
          eventStartsAt: start,
          timing: "evening_before",
          status: "expired",
          withdrawn: true,
          createdAt: NOW - 3 * DAY,
          sentAt: null,
        },
        {
          id: late,
          eventId: "evt-b",
          eventStartsAt: start,
          timing: "one_hour_before",
          status: "sent",
          withdrawn: false,
          createdAt: NOW - HOUR,
          sentAt: NOW - HOUR + 1000,
        },
      ]);
      expect(view.approvals).toEqual([
        {
          eventId: "evt-a",
          status: "rejected",
          createdAt: NOW - 3 * DAY,
          respondedAt: NOW - 2 * DAY,
          at: NOW - 2 * DAY,
        },
        {
          eventId: "evt-c",
          status: "approved",
          createdAt: NOW - 10 * DAY,
          respondedAt: NOW - DAY,
          at: NOW - DAY,
        },
        {
          eventId: "evt-b",
          status: "pending",
          createdAt: NOW - 2 * HOUR,
          respondedAt: null,
          at: NOW - 2 * HOUR,
        },
      ]);

      // 日数を変えると、範囲が変わる。
      expect(viewHistory(storage.sql, NOW, 1).notifications.map((row) => row.id)).toEqual([late]);
      expect(viewHistory(storage.sql, NOW, 90).notifications).toHaveLength(4);
      expect(viewHistory(storage.sql, NOW, 90).approvals).toHaveLength(4);
    });
  });

  it("同じ予定・同じ開始時刻・同じ timing の通知が 2 件以上ある組を、件数付きで返す", async () => {
    await inAgent("history-duplicates", (storage) => {
      vi.spyOn(console, "log").mockImplementation(() => {});
      const start = NOW + DAY;
      // 2 件とも届いた（重複）。
      notice(storage, {
        eventId: "evt-dup",
        version: "v1",
        startsAt: start,
        createdAt: NOW - 5 * HOUR,
      });
      notice(storage, {
        eventId: "evt-dup",
        version: "v2",
        startsAt: start,
        createdAt: NOW - 4 * HOUR,
      });
      // 取り下げのあとに送り直した（届いたのは 1 件）。
      notice(storage, {
        eventId: "evt-retry",
        version: "v1",
        startsAt: start,
        createdAt: NOW - 3 * HOUR,
        status: "expired",
        lastError: "withdrawn",
      });
      notice(storage, {
        eventId: "evt-retry",
        version: "v2",
        startsAt: start,
        createdAt: NOW - 2 * HOUR,
      });
      // 開始時刻が違う・timing が違う通知は、別の内容。
      notice(storage, {
        eventId: "evt-moved",
        version: "v1",
        startsAt: start,
        createdAt: NOW - HOUR,
      });
      notice(storage, {
        eventId: "evt-moved",
        version: "v2",
        startsAt: start + HOUR,
        createdAt: NOW - HOUR,
      });
      notice(storage, {
        eventId: "evt-moved",
        version: "v2",
        timing: "evening_before",
        startsAt: start,
        createdAt: NOW - HOUR,
      });
      // 範囲の外の行は数えない。
      notice(storage, {
        eventId: "evt-old",
        version: "v1",
        startsAt: start,
        createdAt: NOW - 3 * DAY,
      });
      notice(storage, {
        eventId: "evt-old",
        version: "v2",
        startsAt: start,
        createdAt: NOW - HOUR,
      });

      const view = viewHistory(storage.sql, NOW, 1);
      expect(view.duplicates).toEqual([
        { eventId: "evt-dup", eventStartsAt: start, timing: "one_hour_before", count: 2, sent: 2 },
        {
          eventId: "evt-retry",
          eventStartsAt: start,
          timing: "one_hour_before",
          count: 2,
          sent: 1,
        },
      ]);
      // 通知の一覧からも、同じ組を数えられる。
      const counts = new Map<string, number>();
      for (const row of view.notifications) {
        const key = JSON.stringify([row.eventId, row.eventStartsAt, row.timing]);
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
      expect([...counts.values()].filter((count) => count >= 2)).toHaveLength(2);
      expect(viewHistory(storage.sql, NOW, 7).duplicates.map((row) => row.eventId)).toContain(
        "evt-old",
      );
    });
  });

  it("上限を超えたら新しい側を返し、truncated で示す。重複の組は、落とした通知も数える", async () => {
    await inAgent("history-limit", (storage) => {
      vi.spyOn(console, "log").mockImplementation(() => {});
      const start = NOW + DAY;
      const ids = [5, 4, 3, 2, 1].map((hoursAgo) =>
        notice(storage, {
          eventId: "evt-many",
          version: `v${hoursAgo}`,
          startsAt: start,
          createdAt: NOW - hoursAgo * HOUR,
        }),
      );
      for (const hoursAgo of [3, 2, 1]) {
        proposal(storage, {
          eventId: `evt-${hoursAgo}`,
          version: "v1",
          createdAt: NOW - hoursAgo * HOUR,
        });
      }

      const cut = viewHistory(storage.sql, NOW, 7, { limit: 2 });
      expect(cut.limit).toBe(2);
      expect(cut.truncated).toEqual({ notifications: true, approvals: true, duplicates: false });
      expect(cut.notifications.map((row) => row.id)).toEqual(ids.slice(3));
      expect(cut.approvals.map((row) => row.eventId)).toEqual(["evt-2", "evt-1"]);
      expect(cut.duplicates).toEqual([
        { eventId: "evt-many", eventStartsAt: start, timing: "one_hour_before", count: 5, sent: 5 },
      ]);

      const exact = viewHistory(storage.sql, NOW, 7, { limit: 5 });
      expect(exact.truncated).toEqual({
        notifications: false,
        approvals: false,
        duplicates: false,
      });
      expect(exact.notifications.map((row) => row.id)).toEqual(ids);
    });
  });

  it("重複の組が上限を超えたら、truncated.duplicates が true。送れた数の多い組を残す", async () => {
    await inAgent("history-duplicates-limit", (storage) => {
      vi.spyOn(console, "log").mockImplementation(() => {});
      const start = NOW + DAY;
      // 組 a: 2 件とも送れた。組 b: 送れたのは 1 件。組 c: 3 件で、送れたのは 1 件。
      const groups: [eventId: string, statuses: string[]][] = [
        ["evt-b", ["sent", "failed"]],
        ["evt-c", ["sent", "expired", "failed"]],
        ["evt-a", ["sent", "sent"]],
      ];
      let hoursAgo = 9;
      for (const [eventId, statuses] of groups) {
        statuses.forEach((status, index) => {
          notice(storage, {
            eventId,
            version: `v${index}`,
            startsAt: start,
            createdAt: NOW - hoursAgo * HOUR,
            status,
          });
          hoursAgo -= 1;
        });
      }
      const group = (eventId: string, count: number, sent: number) => ({
        eventId,
        eventStartsAt: start,
        timing: "one_hour_before",
        count,
        sent,
      });

      const cut = viewHistory(storage.sql, NOW, 7, { limit: 2 });
      expect(cut.truncated).toEqual({ notifications: true, approvals: false, duplicates: true });
      expect(cut.duplicates).toEqual([group("evt-a", 2, 2), group("evt-c", 3, 1)]);

      // ちょうど上限の件数なら、false。
      const exact = viewHistory(storage.sql, NOW, 7, { limit: 3 });
      expect(exact.truncated.duplicates).toBe(false);
      expect(exact.duplicates).toEqual([
        group("evt-a", 2, 2),
        group("evt-c", 3, 1),
        group("evt-b", 2, 1),
      ]);
    });
  });

  it("予定名・案の本文・提案の ID・送信箱のキー・失敗の理由を返さず、書き込まず、ログに出さない", async () => {
    await inAgent("history-private", (storage) => {
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      const proposalId = proposal(storage, {
        eventId: "evt-private",
        version: "v-private",
        createdAt: NOW - HOUR,
        status: "approved",
        respondedAt: NOW - HOUR / 2,
      });
      const id = notice(storage, {
        eventId: "evt-private",
        version: "v-private",
        startsAt: NOW + DAY,
        createdAt: NOW - HOUR,
        status: "failed",
        lastError: "http_500",
        proposalId,
      });
      const sequenceId = storage.sql
        .exec<{ sequence_id: string }>("SELECT sequence_id FROM outbox WHERE id = ?", id)
        .one().sequence_id;
      log.mockClear();

      const exec = vi.spyOn(storage.sql, "exec");
      const view = viewHistory(storage.sql, NOW, 7);
      expect(
        exec.mock.results.map((result) => (result.value as SqlStorageCursor<never>).rowsWritten),
      ).toEqual([0, 0, 0]);

      const text = JSON.stringify(view);
      expect(view.notifications).toHaveLength(1);
      expect(view.approvals).toHaveLength(1);
      for (const hidden of [
        TITLE,
        SUGGESTION,
        proposalId,
        sequenceId,
        "v-private",
        "reminder:",
        "http_500",
      ]) {
        expect(text).not.toContain(hidden);
      }
      expect(new Set(Object.keys(view.notifications[0]!))).toEqual(
        new Set([
          "id",
          "eventId",
          "eventStartsAt",
          "timing",
          "status",
          "withdrawn",
          "createdAt",
          "sentAt",
        ]),
      );
      expect(new Set(Object.keys(view.approvals[0]!))).toEqual(
        new Set(["eventId", "status", "createdAt", "respondedAt", "at"]),
      );
      expect(logLines(log)).toEqual([]);
    });
  });

  it("範囲の外の days は、読まずに例外にする", async () => {
    await inAgent("history-range", (storage) => {
      for (const days of [0, 91, 1.5, Number.NaN, -1]) {
        expect(() => viewHistory(storage.sql, NOW, days)).toThrow(RangeError);
      }
    });
  });
});

const parse = (query: string) =>
  parseHistoryDays(new URL(`https://example.com/admin/history${query}`));

describe("days の読み取り（parseHistoryDays）", () => {
  it("無ければ 7、1〜90 の整数はそのまま", () => {
    expect(parse("")).toBe(7);
    expect(parse("?other=1")).toBe(7);
    expect(parse("?days=1")).toBe(1);
    expect(parse("?days=7")).toBe(7);
    expect(parse("?days=90")).toBe(90);
  });

  it("範囲の外・数字でない値は null", () => {
    for (const value of [
      "0",
      "91",
      "100",
      "-1",
      "1.5",
      "abc",
      "",
      "07",
      "+7",
      "7d",
      "1e1",
      "%207",
      "７",
    ]) {
      expect(parse(`?days=${value}`)).toBeNull();
    }
    expect(parse("?days=7&days=90")).toBeNull();
  });
});

function routes() {
  const calls: number[] = [];
  const backend: MemoryBackend = {
    getHistory: async (days) => {
      calls.push(days);
      return { days } as HistoryView;
    },
    getInstructions: async () => {
      throw new Error("呼ばれないはず");
    },
    setInstructions: async () => {
      throw new Error("呼ばれないはず");
    },
  };
  const get = (query: string) =>
    memoryAdminRoutes(backend)["GET /admin/history"]!(
      new Request(`https://example.com/admin/history${query}`),
    );
  return { calls, get };
}

describe("履歴の受け口（memoryAdminRoutes）", () => {
  it("days を Agent に渡す。無ければ 7", async () => {
    const { calls, get } = routes();
    expect((await get("")).status).toBe(200);
    expect(await (await get("?days=30")).json()).toEqual({ days: 30 });
    expect(calls).toEqual([7, 30]);
  });

  it("範囲の外・数字でない days は 400。Agent を呼ばない", async () => {
    const { calls, get } = routes();
    for (const query of ["?days=0", "?days=91", "?days=abc", "?days=", "?days=1.5"]) {
      const response = await get(query);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        error: "invalid_days",
        defaultDays: 7,
        minDays: 1,
        maxDays: 90,
      });
    }
    expect(calls).toEqual([]);
  });
});

function call(path: string, token: string | null = TOKEN): Promise<Response> {
  return worker.fetch(
    new Request(`https://example.com${path}`, {
      headers: token === null ? {} : { Authorization: `Bearer ${token}` },
    }),
    testEnv,
  );
}

async function history(): Promise<HistoryView> {
  const response = await call("/admin/history");
  expect(response.status).toBe(200);
  return response.json();
}

// Worker の入口 → Agent（名前は本番と同じ）まで通す。
describe("配線した状態（GET /admin/history）", () => {
  // Agent は本番と同じ名前の 1 つ。テストごとに表を空に戻すので、単独でも、どの順でも通る。
  beforeEach(async () => {
    await inAgent(AGENT_NAME, resetAgentData);
  });

  it("トークン無し・誤りは 401。Durable Object を呼ばない", async () => {
    const get = vi.spyOn(env.AlwaysOnAgent, "get");
    const getByName = vi.spyOn(env.AlwaysOnAgent, "getByName");
    for (const path of ["/admin/history", "/admin/history?days=7", "/admin/history?days=abc"]) {
      for (const token of [null, "wrong", ""]) {
        const response = await call(path, token);
        expect(response.status).toBe(401);
        expect(await response.json()).toEqual({ error: "unauthorized" });
      }
    }
    // ADMIN_TOKEN が未設定なら、何が来ても 401。
    const unset = await worker.fetch(
      new Request("https://example.com/admin/history", {
        headers: { Authorization: `Bearer ${TOKEN}` },
      }),
      { ...env, ADMIN_TOKEN: "" } as Env,
    );
    expect(unset.status).toBe(401);
    expect(get).not.toHaveBeenCalled();
    expect(getByName).not.toHaveBeenCalled();
  });

  it("days が範囲の外なら 400。Durable Object を呼ばない", async () => {
    const get = vi.spyOn(env.AlwaysOnAgent, "get");
    const getByName = vi.spyOn(env.AlwaysOnAgent, "getByName");
    for (const query of ["?days=0", "?days=91", "?days=x"]) {
      const response = await call(`/admin/history${query}`);
      expect(response.status).toBe(400);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
    }
    expect(get).not.toHaveBeenCalled();
    expect(getByName).not.toHaveBeenCalled();
  });

  it("通知と承認の履歴が返る。予定名・案・提案の ID は応答にもログにも出ない", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const now = Date.now();
    const { noticeId, proposalId } = await inAgent(AGENT_NAME, (storage) => {
      const approved = proposal(storage, {
        eventId: "evt-wired",
        version: "v1",
        createdAt: now - 2 * HOUR,
        status: "approved",
        respondedAt: now - HOUR,
      });
      const sent = notice(storage, {
        eventId: "evt-wired",
        version: "v1",
        startsAt: now + DAY,
        createdAt: now - 2 * HOUR,
        proposalId: approved,
      });
      notice(storage, {
        eventId: "evt-wired-old",
        version: "v1",
        startsAt: now + DAY,
        createdAt: now - 8 * DAY,
      });
      return { noticeId: sent, proposalId: approved };
    });
    log.mockClear();

    const response = await call("/admin/history");
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const text = await response.text();
    const view = JSON.parse(text) as HistoryView;
    expect(view.days).toBe(7);
    expect(view.notifications).toEqual([
      {
        id: noticeId,
        eventId: "evt-wired",
        eventStartsAt: now + DAY,
        timing: "one_hour_before",
        status: "sent",
        withdrawn: false,
        createdAt: now - 2 * HOUR,
        sentAt: now - 2 * HOUR + 1000,
      },
    ]);
    expect(view.approvals).toEqual([
      {
        eventId: "evt-wired",
        status: "approved",
        createdAt: now - 2 * HOUR,
        respondedAt: now - HOUR,
        at: now - HOUR,
      },
    ]);
    for (const hidden of [TITLE, SUGGESTION, proposalId, "/approval/", "sig", TOKEN]) {
      expect(text).not.toContain(hidden);
    }
    // 応答の中身（予定の ID など）は、ログに出ない。
    expect(logLines(log).join("\n")).not.toContain("evt-wired");

    const wide = (await (await call("/admin/history?days=90")).json()) as HistoryView;
    expect(wide.days).toBe(90);
    expect(wide.notifications.map((row) => row.eventId)).toEqual(["evt-wired-old", "evt-wired"]);
  });
  it("重複の組が既定の上限（500 組）を超えたら、受け口の応答の truncated.duplicates が true", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const limit = memoryConfig.historyLimit;
    expect(limit).toBe(500);
    const now = Date.now();
    /** 同じ予定・同じ開始時刻・同じ timing の通知を 2 件（版だけが違う）貯める。 */
    const addGroups = (from: number, to: number) =>
      inAgent(AGENT_NAME, (storage) => {
        for (let index = from; index < to; index += 1) {
          for (const version of ["v1", "v2"]) {
            notice(storage, {
              eventId: `evt-dup-${String(index).padStart(3, "0")}`,
              version,
              startsAt: now + DAY,
              createdAt: now - HOUR - index,
            });
          }
        }
      });
    // ちょうど上限の組数なら、false。すべての組が返る。
    await addGroups(0, limit);
    const exact = await history();
    expect(exact.limit).toBe(limit);
    expect(exact.truncated).toEqual({ notifications: true, approvals: false, duplicates: false });
    expect(exact.duplicates).toHaveLength(limit);
    expect(exact.notifications).toHaveLength(limit);

    // 1 組増えると、true。返る組は上限まで。
    await addGroups(limit, limit + 1);
    const cut = await history();
    expect(cut.limit).toBe(limit);
    expect(cut.truncated).toEqual({ notifications: true, approvals: false, duplicates: true });
    expect(cut.duplicates).toHaveLength(limit);
    expect(cut.duplicates.every((row) => row.count === 2 && row.sent === 2)).toBe(true);
    // 同じ件数どうしなら、古い側を残す（いちばん新しい組が落ちる）。
    const returned = new Set(cut.duplicates.map((row) => row.eventId));
    expect(returned.has("evt-dup-500")).toBe(true);
    expect(returned.has("evt-dup-000")).toBe(false);
  });
});
