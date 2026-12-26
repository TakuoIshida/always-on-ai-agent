import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AlwaysOnAgent } from "../src/agent";
import { proposalActions } from "../src/approval/actions";
import {
  type ApprovalBackend,
  handleApprovalRequest,
  isApprovalPath,
  REJECTED_MESSAGE,
} from "../src/approval/http";
import { escapeHtml, formatWhen, renderProposalPage } from "../src/approval/page";
import {
  createProposal,
  getProposal,
  invalidateProposalsForEvent,
  type NewProposal,
  viewProposal,
} from "../src/approval/proposals";
import {
  acceptResponse,
  APPROVAL_RESPONDED,
  applyResponse,
  createApprovalRespondedHandler,
} from "../src/approval/respond";
import { signApproval, verifyApproval } from "../src/approval/signature";
import { type ApprovalEnv, buildSignedUrl, verifySignedUrl } from "../src/approval/urls";
import { migration as m0006 } from "../src/db/migrations/0006_approval";
import { createInboxStep } from "../src/inbox/step";
import { messageFor } from "../src/outbox/messages";
import { createNtfySender } from "../src/outbox/ntfy";
import { enqueueNotification, flushOutbox } from "../src/outbox/outbox";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** 日本時間の日時（架空）を Date にする。 */
function jst(text: string): Date {
  return new Date(`${text}:00+09:00`);
}

// すべて架空の値。
const KEY = "kakuu-no-shomei-kagi-0123456789-abcdefghijklmnopqrstuvwxyz";
const OTHER_KEY = "betsu-no-kakuu-no-kagi-0123456789-abcdefghijklmnopqrstuvwxyz";
const BASE = "https://agent.example";
const APPROVAL_ENV: ApprovalEnv = { APPROVAL_SIGNING_KEY: KEY, PUBLIC_BASE_URL: BASE };
const TOPIC = "kakuu-no-topic-0000";

const NOW = jst("2026-01-10T10:00");
const STARTS = jst("2026-01-12T10:00");
const ENDS = jst("2026-01-12T11:00");
const TITLE = "架空の歯医者 <script>alert(1)</script>";
const SUGGESTIONS = ["保険証を用意する", '<img src=x onerror="alert(1)">', "問診票を書く & 持参"];

function newProposal(overrides: Partial<NewProposal> = {}): NewProposal {
  return {
    eventId: "kakuu-event-1",
    eventVersion: "2026-01-09T00:00:00.000Z",
    title: TITLE,
    startsAt: STARTS,
    endsAt: ENDS,
    allDay: false,
    suggestions: SUGGESTIONS,
    ...overrides,
  };
}

function hasTable(sql: SqlStorage, name: string): boolean {
  return (
    sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", name).toArray()
      .length > 0
  );
}

/**
 * Agent の storage で動かす。0006 が一覧に未登録のあいだは、ここで up を単体で流す
 * （登録後は起動時に流れているので、何もしない）。
 */
async function withApproval(
  name: string,
  run: (storage: DurableObjectStorage) => void | Promise<void>,
): Promise<void> {
  const stub = await getAgentByName(env.AlwaysOnAgent, name);
  await runInDurableObject(stub, async (_instance: AlwaysOnAgent, state) => {
    if (!hasTable(state.storage.sql, "proposals")) {
      state.storage.transactionSync(() => m0006.up(state.storage.sql));
    }
    await run(state.storage);
  });
}

/** Agent の代わり。確認を通った要求だけが届く。呼ばれた回数を数える。 */
function backendFor(storage: DurableObjectStorage, clock: () => Date = () => NOW) {
  let calls = 0;
  const backend: ApprovalBackend = {
    approvalView: async (id, exp) => viewProposal(storage, id, exp, clock()),
    approvalRespond: async (id, action, exp) =>
      acceptResponse(storage, { proposalId: id, action, expiresAt: exp }, clock()),
  };
  return {
    getBackend: () => {
      calls += 1;
      return backend;
    },
    calls: () => calls,
  };
}

async function signedUrl(
  proposalId: string,
  action: "view" | "approve" | "reject",
  expiresAt: number = STARTS.getTime(),
  signingEnv: ApprovalEnv = APPROVAL_ENV,
): Promise<string> {
  const url = await buildSignedUrl(signingEnv, { proposalId, action, expiresAt });
  if (!url) throw new Error("URL を作れない");
  return url;
}

function taskRows(storage: DurableObjectStorage) {
  return storage.sql
    .exec<{ proposal_id: string; event_id: string; items: string; registered_at: number }>(
      "SELECT proposal_id, event_id, items, registered_at FROM prep_tasks ORDER BY id",
    )
    .toArray();
}

function inboxRows(storage: DurableObjectStorage) {
  return storage.sql
    .exec<{ type: string; dedupe_key: string; status: string; payload: string }>(
      "SELECT type, dedupe_key, status, payload FROM inbox_events ORDER BY id",
    )
    .toArray();
}

/** 受信箱の巡回を 1 回動かす。 */
async function runInbox(storage: DurableObjectStorage, clock: () => Date = () => NOW) {
  const step = createInboxStep({ [APPROVAL_RESPONDED]: createApprovalRespondedHandler(clock) });
  await step.run({ env, storage, now: clock() });
}

function logLines(spy: { mock: { calls: unknown[][] } }): string {
  return spy.mock.calls.map((call) => String(call[0])).join("\n");
}

describe("マイグレーション 0006", () => {
  it("番号は 6。提案・準備タスクの表と、送信箱の提案の ID の列を作る", async () => {
    expect(m0006.id).toBe(6);
    expect(m0006.name).toBe("0006_approval");
    await withApproval("approval-migration", (storage) => {
      expect(hasTable(storage.sql, "proposals")).toBe(true);
      expect(hasTable(storage.sql, "prep_tasks")).toBe(true);
      const columns = storage.sql
        .exec<{ name: string }>("SELECT name FROM pragma_table_info('outbox')")
        .toArray()
        .map((row) => row.name);
      expect(columns).toContain("proposal_id");
    });
  });
});

describe("署名", () => {
  const target = {
    proposalId: "00000000-0000-4000-8000-000000000001",
    action: "approve",
    expiresAt: STARTS.getTime(),
  } as const;

  it("同じ対象なら通り、提案・操作・期限・鍵のどれかが違えば通らない", async () => {
    const signature = await signApproval(KEY, target);
    expect(signature).toMatch(/^[A-Za-z0-9_-]{43}$/);
    if (!signature) throw new Error("署名が無い");

    expect(await verifyApproval(KEY, target, signature)).toBe(true);
    expect(
      await verifyApproval(
        KEY,
        { ...target, proposalId: "00000000-0000-4000-8000-000000000002" },
        signature,
      ),
    ).toBe(false);
    expect(await verifyApproval(KEY, { ...target, action: "reject" }, signature)).toBe(false);
    expect(await verifyApproval(KEY, { ...target, action: "view" }, signature)).toBe(false);
    expect(
      await verifyApproval(KEY, { ...target, expiresAt: target.expiresAt + 1 }, signature),
    ).toBe(false);
    expect(await verifyApproval(OTHER_KEY, target, signature)).toBe(false);
  });

  it("書き換えた署名と、形の違う署名は通らない", async () => {
    const signature = (await signApproval(KEY, target)) ?? "";
    const flipped = (signature.startsWith("A") ? "B" : "A") + signature.slice(1);
    expect(await verifyApproval(KEY, target, flipped)).toBe(false);
    expect(await verifyApproval(KEY, target, "")).toBe(false);
    expect(await verifyApproval(KEY, target, "!!!")).toBe(false);
    expect(await verifyApproval(KEY, target, signature.slice(0, 10))).toBe(false);
  });

  it("鍵が未設定か短いときは、署名を作らず、確認はすべて通さない", async () => {
    const signature = (await signApproval(KEY, target)) ?? "";
    for (const key of [undefined, "", "short-key"]) {
      expect(await signApproval(key, target)).toBeUndefined();
      expect(await verifyApproval(key, target, signature)).toBe(false);
    }
  });

  it("公開 URL が未設定・https でないときは、URL を作らない", async () => {
    expect(await buildSignedUrl({ APPROVAL_SIGNING_KEY: KEY }, target)).toBeUndefined();
    expect(
      await buildSignedUrl({ APPROVAL_SIGNING_KEY: KEY, PUBLIC_BASE_URL: "" }, target),
    ).toBeUndefined();
    expect(
      await buildSignedUrl(
        { APPROVAL_SIGNING_KEY: KEY, PUBLIC_BASE_URL: "http://agent.example" },
        target,
      ),
    ).toBeUndefined();
    expect(
      await buildSignedUrl({ APPROVAL_SIGNING_KEY: KEY, PUBLIC_BASE_URL: "not a url" }, target),
    ).toBeUndefined();
    expect(await buildSignedUrl({ PUBLIC_BASE_URL: BASE }, target)).toBeUndefined();

    const url = await buildSignedUrl(APPROVAL_ENV, target);
    expect(url).toMatch(
      new RegExp(
        `^${BASE}/approval/${target.proposalId}/approve\\?exp=${target.expiresAt}&sig=[A-Za-z0-9_-]{43}$`,
      ),
    );
    expect(await verifySignedUrl(APPROVAL_ENV, new URL(url ?? ""))).toEqual(target);
  });
});

describe("提案を作る・無効にする", () => {
  it("同じ予定の同じ版には 1 件だけ", async () => {
    await withApproval("approval-create", (storage) => {
      const first = createProposal(storage, newProposal(), NOW);
      const second = createProposal(storage, newProposal({ title: "別の名前" }), NOW);
      expect(first.created).toBe(true);
      expect(first.id).toMatch(/^[0-9a-f-]{36}$/);
      expect(first.status).toBe("pending");
      expect(second).toEqual({ id: first.id, created: false, status: "pending" });

      const stored = getProposal(storage.sql, first.id);
      expect(stored).toMatchObject({
        eventId: "kakuu-event-1",
        title: TITLE,
        startsAt: STARTS.getTime(),
        endsAt: ENDS.getTime(),
        allDay: false,
        suggestions: SUGGESTIONS,
        status: "pending",
      });
      expect(storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM proposals").one().n).toBe(
        1,
      );
    });
  });

  it("新しい版の提案を作ると、同じ予定の古い返答待ちの提案は無効になる", async () => {
    await withApproval("approval-supersede", (storage) => {
      const old = createProposal(storage, newProposal(), NOW);
      const other = createProposal(storage, newProposal({ eventId: "kakuu-event-2" }), NOW);
      const next = createProposal(
        storage,
        newProposal({ eventVersion: "2026-01-09T12:00:00.000Z" }),
        NOW,
      );
      expect(getProposal(storage.sql, old.id)?.status).toBe("invalidated");
      expect(getProposal(storage.sql, next.id)?.status).toBe("pending");
      expect(getProposal(storage.sql, other.id)?.status).toBe("pending");
    });
  });

  it("日時でない・案が空の入力は受け取らない", async () => {
    await withApproval("approval-create-invalid", (storage) => {
      expect(() => createProposal(storage, newProposal({ startsAt: new Date("x") }), NOW)).toThrow(
        RangeError,
      );
      expect(() => createProposal(storage, newProposal({ suggestions: [] }), NOW)).toThrow(
        RangeError,
      );
      expect(() => createProposal(storage, newProposal({ suggestions: ["  "] }), NOW)).toThrow(
        RangeError,
      );
      expect(storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM proposals").one().n).toBe(
        0,
      );
    });
  });

  it("予定が変わったら、その予定の返答待ちの提案だけを無効にする", async () => {
    await withApproval("approval-invalidate", (storage) => {
      const pending = createProposal(storage, newProposal(), NOW);
      const other = createProposal(storage, newProposal({ eventId: "kakuu-event-2" }), NOW);
      const approved = createProposal(storage, newProposal({ eventId: "kakuu-event-3" }), NOW);
      applyResponse(storage, { proposalId: approved.id, action: "approve" }, NOW);

      expect(invalidateProposalsForEvent(storage, "kakuu-event-1", NOW)).toBe(1);
      expect(invalidateProposalsForEvent(storage, "kakuu-event-1", NOW)).toBe(0);
      expect(invalidateProposalsForEvent(storage, "kakuu-event-3", NOW)).toBe(0);
      expect(invalidateProposalsForEvent(storage, "無い予定", NOW)).toBe(0);

      expect(getProposal(storage.sql, pending.id)?.status).toBe("invalidated");
      expect(getProposal(storage.sql, other.id)?.status).toBe("pending");
      expect(getProposal(storage.sql, approved.id)?.status).toBe("approved");
    });
  });
});

function ntfyMock() {
  return vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () => new Response('{"id":"x"}', { status: 200 }));
}

function sentBody(fetchMock: ReturnType<typeof ntfyMock>, index = 0): Record<string, unknown> {
  const init = fetchMock.mock.calls[index]?.[1];
  return JSON.parse(String(init?.body)) as Record<string, unknown>;
}

describe("同じ版の処理し直し", () => {
  it("今の版を除いて無効にすれば、やり直しても今の版の提案は返答待ちのまま", async () => {
    await withApproval("approval-except-version", (storage) => {
      const v1 = "2026-01-09T00:00:00.000Z";
      const v2 = "2026-01-09T12:00:00.000Z";
      const old = createProposal(storage, newProposal({ eventVersion: v1 }), NOW);

      // 予定が変わった: 無効にする → 新しい版を作る。そのあとで落ちて、はじめからやり直す。
      const options = { exceptVersion: v2 };
      expect(invalidateProposalsForEvent(storage, "kakuu-event-1", NOW, options)).toBe(1);
      const next = createProposal(storage, newProposal({ eventVersion: v2 }), NOW);
      expect(invalidateProposalsForEvent(storage, "kakuu-event-1", NOW, options)).toBe(0);
      const again = createProposal(storage, newProposal({ eventVersion: v2 }), NOW);

      expect(again).toEqual({ id: next.id, created: false, status: "pending" });
      expect(getProposal(storage.sql, old.id)?.status).toBe("invalidated");
    });
  });

  it("既存の提案が返答待ちでないことは、戻り値で分かる", async () => {
    await withApproval("approval-create-status", (storage) => {
      const first = createProposal(storage, newProposal(), NOW);
      invalidateProposalsForEvent(storage, "kakuu-event-1", NOW);
      expect(createProposal(storage, newProposal(), NOW)).toEqual({
        id: first.id,
        created: false,
        status: "invalidated",
      });
    });
  });
});

describe("通知のボタン（完了条件 1）", () => {
  it("提案の ID がある通知に、公式ドキュメントの形で 3 つのボタンを付ける", async () => {
    await withApproval("approval-buttons", async (storage) => {
      const fetchMock = ntfyMock();
      const { id } = createProposal(storage, newProposal(), NOW);
      enqueueNotification(
        storage,
        { dedupeKey: "p1", eventStartsAt: STARTS, kind: "preparation_reminder", proposalId: id },
        NOW,
      );

      await flushOutbox(
        {
          storage,
          clock: () => NOW,
          actionsFor: (outboxId, now) => proposalActions(APPROVAL_ENV, storage, outboxId, now),
        },
        createNtfySender({ serverUrl: "https://ntfy.invalid", topic: TOPIC }),
      );

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const body = sentBody(fetchMock);
      const exp = STARTS.getTime();
      const sig = "[A-Za-z0-9_-]{43}";
      // https://docs.ntfy.sh/publish/#action-buttons （JSON の actions。view / http。3 個まで）
      expect(body).toEqual({
        topic: TOPIC,
        ...messageFor("preparation_reminder"),
        sequence_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
        actions: [
          {
            action: "view",
            label: "詳細を見る",
            url: expect.stringMatching(
              new RegExp(`^${BASE}/approval/${id}/view\\?exp=${exp}&sig=${sig}$`),
            ),
          },
          {
            action: "http",
            label: "承認",
            method: "POST",
            clear: true,
            url: expect.stringMatching(
              new RegExp(`^${BASE}/approval/${id}/approve\\?exp=${exp}&sig=${sig}$`),
            ),
          },
          {
            action: "http",
            label: "却下",
            method: "POST",
            clear: true,
            url: expect.stringMatching(
              new RegExp(`^${BASE}/approval/${id}/reject\\?exp=${exp}&sig=${sig}$`),
            ),
          },
        ],
      });

      // 通知に予定の詳細を書かない。
      const raw = JSON.stringify(body);
      expect(raw).not.toContain("歯医者");
      expect(raw).not.toContain("保険証");
      expect(raw).not.toContain("kakuu-event-1");

      // ボタンの URL は、そのまま受け口の確認を通る。
      const actions = body.actions as { url: string }[];
      for (const [index, action] of (["view", "approve", "reject"] as const).entries()) {
        expect(await verifySignedUrl(APPROVAL_ENV, new URL(actions[index]?.url ?? ""))).toEqual({
          proposalId: id,
          action,
          expiresAt: exp,
        });
      }

      // 署名付き URL は SQLite に置かない。
      const stored = JSON.stringify(storage.sql.exec("SELECT * FROM outbox").toArray());
      expect(stored).not.toContain("sig=");
      expect(stored).not.toContain("/approval/");
    });
  });

  it("提案の ID が無い通知は、いままでどおりボタン無し", async () => {
    await withApproval("approval-buttons-none", async (storage) => {
      const fetchMock = ntfyMock();
      enqueueNotification(
        storage,
        { dedupeKey: "plain", eventStartsAt: STARTS, kind: "preparation_reminder" },
        NOW,
      );
      await flushOutbox(
        {
          storage,
          clock: () => NOW,
          actionsFor: (outboxId, now) => proposalActions(APPROVAL_ENV, storage, outboxId, now),
        },
        createNtfySender({ serverUrl: "https://ntfy.invalid", topic: TOPIC }),
      );
      expect(sentBody(fetchMock)).toEqual({
        topic: TOPIC,
        ...messageFor("preparation_reminder"),
        sequence_id: expect.any(String),
      });
    });
  });

  it("鍵か公開 URL が未設定・提案が返答待ちでないときは、ボタンを付けない", async () => {
    await withApproval("approval-buttons-off", async (storage) => {
      const { id } = createProposal(storage, newProposal(), NOW);
      const outbox = enqueueNotification(
        storage,
        { dedupeKey: "p1", eventStartsAt: STARTS, kind: "preparation_reminder", proposalId: id },
        NOW,
      );

      expect(await proposalActions(APPROVAL_ENV, storage, outbox.id, NOW)).toHaveLength(3);
      expect(await proposalActions({ PUBLIC_BASE_URL: BASE }, storage, outbox.id, NOW)).toBe(
        undefined,
      );
      expect(
        await proposalActions({ APPROVAL_SIGNING_KEY: KEY }, storage, outbox.id, NOW),
      ).toBeUndefined();
      // 予定が始まった。
      expect(await proposalActions(APPROVAL_ENV, storage, outbox.id, STARTS)).toBeUndefined();
      // 予定が変わった。
      invalidateProposalsForEvent(storage, "kakuu-event-1", NOW);
      expect(await proposalActions(APPROVAL_ENV, storage, outbox.id, NOW)).toBeUndefined();
    });
  });

  it("ボタンを作る処理が失敗しても、ボタン無しで送る", async () => {
    await withApproval("approval-buttons-error", async (storage) => {
      const fetchMock = ntfyMock();
      enqueueNotification(
        storage,
        { dedupeKey: "plain", eventStartsAt: STARTS, kind: "preparation_reminder" },
        NOW,
      );
      await flushOutbox(
        { storage, clock: () => NOW, actionsFor: () => Promise.reject(new Error("boom")) },
        createNtfySender({ serverUrl: "https://ntfy.invalid", topic: TOPIC }),
      );
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(sentBody(fetchMock)).not.toHaveProperty("actions");
    });
  });
});

describe("詳細を見る（完了条件 2）", () => {
  it("予定と準備タスクの案を、エスケープした HTML で返す", async () => {
    await withApproval("approval-view", async (storage) => {
      const { id } = createProposal(storage, newProposal(), NOW);
      const { getBackend } = backendFor(storage);

      const response = await handleApprovalRequest(
        new Request(await signedUrl(id, "view")),
        APPROVAL_ENV,
        getBackend,
        NOW,
      );

      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(response.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
      expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");

      const html = await response.text();
      expect(html).toContain("架空の歯医者 &lt;script&gt;alert(1)&lt;/script&gt;");
      expect(html).toContain("<li>保険証を用意する</li>");
      expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
      expect(html).toContain("問診票を書く &amp; 持参");
      expect(html).toContain("2026年1月12日(月) 10:00〜11:00");
      // 外から来た文字列が、タグとして入っていない。
      expect(html).not.toContain("<script");
      expect(html).not.toContain("<img");
      // 見るだけでは、何も登録しない。
      expect(inboxRows(storage)).toHaveLength(0);
      expect(taskRows(storage)).toHaveLength(0);
    });
  });

  it("無効・期限切れの提案では、中身を出さない", async () => {
    await withApproval("approval-view-invalid", async (storage) => {
      const { id } = createProposal(storage, newProposal(), NOW);
      const url = await signedUrl(id, "view");

      // Agent の側の時計だけが開始時刻を過ぎた場合。
      const late = backendFor(storage, () => STARTS);
      const expired = await handleApprovalRequest(
        new Request(url),
        APPROVAL_ENV,
        late.getBackend,
        NOW,
      );
      expect(expired.status).toBe(403);
      expect(await expired.text()).toBe(REJECTED_MESSAGE);

      invalidateProposalsForEvent(storage, "kakuu-event-1", NOW);
      const { getBackend } = backendFor(storage);
      const invalidated = await handleApprovalRequest(
        new Request(url),
        APPROVAL_ENV,
        getBackend,
        NOW,
      );
      expect(invalidated.status).toBe(403);
      const body = await invalidated.text();
      expect(body).toBe(REJECTED_MESSAGE);
      expect(body).not.toContain("歯医者");
    });
  });

  it("署名の期限が今の開始時刻と違えば、中身を出さない", async () => {
    await withApproval("approval-view-exp-mismatch", (storage) => {
      const { id } = createProposal(storage, newProposal(), NOW);
      expect(viewProposal(storage, id, STARTS.getTime(), NOW)).not.toBeNull();
      expect(viewProposal(storage, id, STARTS.getTime() + 60_000, NOW)).toBeNull();
      expect(viewProposal(storage, id, STARTS.getTime() - 60_000, NOW)).toBeNull();
    });
  });

  it("日時の表示", () => {
    expect(escapeHtml(`&<>"'`)).toBe("&amp;&lt;&gt;&quot;&#39;");
    expect(
      formatWhen({
        startsAt: jst("2026-01-12T23:00").getTime(),
        endsAt: jst("2026-01-13T01:00").getTime(),
        allDay: false,
      }),
    ).toBe("2026年1月12日(月) 23:00〜2026年1月13日(火) 01:00");
    expect(
      formatWhen({
        startsAt: jst("2026-01-12T00:00").getTime(),
        endsAt: jst("2026-01-13T00:00").getTime(),
        allDay: true,
      }),
    ).toBe("2026年1月12日(月)（終日）");
    expect(
      formatWhen({
        startsAt: jst("2026-01-12T00:00").getTime(),
        endsAt: jst("2026-01-15T00:00").getTime(),
        allDay: true,
      }),
    ).toBe("2026年1月12日(月)〜2026年1月14日(水)（終日）");
    expect(
      renderProposalPage({
        title: "</title><script>x</script>",
        startsAt: STARTS.getTime(),
        endsAt: ENDS.getTime(),
        allDay: false,
        suggestions: [],
      }),
    ).not.toContain("<script");
  });
});

describe("承認・却下（完了条件 3・6）", () => {
  it("承認は受信箱に入り、巡回の処理で準備タスクが 1 件登録される", async () => {
    await withApproval("approval-approve", async (storage) => {
      const { id } = createProposal(storage, newProposal(), NOW);
      const { getBackend } = backendFor(storage);

      const response = await handleApprovalRequest(
        new Request(await signedUrl(id, "approve"), { method: "POST" }),
        APPROVAL_ENV,
        getBackend,
        NOW,
      );
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("受け付けました。");
      expect(response.headers.get("Cache-Control")).toBe("no-store");

      // 受け口は受信箱に入れるだけ。まだ登録していない。
      expect(inboxRows(storage)).toEqual([
        {
          type: "approval.responded",
          dedupe_key: id,
          status: "pending",
          payload: JSON.stringify({ proposalId: id, action: "approve" }),
        },
      ]);
      expect(taskRows(storage)).toHaveLength(0);
      expect(getProposal(storage.sql, id)?.status).toBe("pending");

      await runInbox(storage);

      expect(inboxRows(storage)[0]?.status).toBe("done");
      expect(taskRows(storage)).toEqual([
        {
          proposal_id: id,
          event_id: "kakuu-event-1",
          items: JSON.stringify(SUGGESTIONS),
          registered_at: NOW.getTime(),
        },
      ]);
      expect(getProposal(storage.sql, id)?.status).toBe("approved");
    });
  });

  it("2 回押しても、処理の前でも後でも、準備タスクは 1 件のまま", async () => {
    await withApproval("approval-twice", async (storage) => {
      const { id } = createProposal(storage, newProposal(), NOW);
      const { getBackend } = backendFor(storage);
      const url = await signedUrl(id, "approve");
      const press = async () => {
        const response = await handleApprovalRequest(
          new Request(url, { method: "POST" }),
          APPROVAL_ENV,
          getBackend,
          NOW,
        );
        return [response.status, await response.text()];
      };

      expect(await press()).toEqual([200, "受け付けました。"]);
      expect(await press()).toEqual([200, "すでに返答を受け付けています。"]);
      expect(inboxRows(storage)).toHaveLength(1);

      await runInbox(storage);
      expect(taskRows(storage)).toHaveLength(1);

      expect(await press()).toEqual([200, "すでに返答を受け付けています。"]);
      await runInbox(storage);
      expect(inboxRows(storage)).toHaveLength(1);
      expect(taskRows(storage)).toHaveLength(1);
    });
  });

  it("同時に来た 2 つの承認でも、準備タスクは 1 件", async () => {
    await withApproval("approval-concurrent", async (storage) => {
      const { id } = createProposal(storage, newProposal(), NOW);
      const { getBackend } = backendFor(storage);
      const url = await signedUrl(id, "approve");
      const responses = await Promise.all(
        [1, 2, 3].map(() =>
          handleApprovalRequest(
            new Request(url, { method: "POST" }),
            APPROVAL_ENV,
            getBackend,
            NOW,
          ),
        ),
      );
      expect(responses.map((response) => response.status)).toEqual([200, 200, 200]);
      expect(inboxRows(storage)).toHaveLength(1);

      // 巡回が並行に 2 本走る。
      await Promise.all([runInbox(storage), runInbox(storage)]);
      expect(taskRows(storage)).toHaveLength(1);
      expect(getProposal(storage.sql, id)?.status).toBe("approved");
    });
  });

  it("処理が途中からやり直されても、準備タスクは 1 件のまま", async () => {
    await withApproval("approval-replay", (storage) => {
      const { id } = createProposal(storage, newProposal(), NOW);
      const response = { proposalId: id, action: "approve" } as const;
      expect(applyResponse(storage, response, NOW)).toBe("registered");
      expect(applyResponse(storage, response, NOW)).toBe("already_responded");
      expect(applyResponse(storage, { proposalId: id, action: "reject" }, NOW)).toBe(
        "already_responded",
      );
      expect(taskRows(storage)).toHaveLength(1);
      expect(getProposal(storage.sql, id)?.status).toBe("approved");
    });
  });

  it("準備タスクが既にあるのに提案が返答待ちでも、例外にせず 1 件のまま", async () => {
    await withApproval("approval-task-conflict", (storage) => {
      const { id } = createProposal(storage, newProposal(), NOW);
      storage.sql.exec(
        "INSERT INTO prep_tasks (proposal_id, event_id, items, registered_at) VALUES (?, ?, ?, ?)",
        id,
        "kakuu-event-1",
        "[]",
        NOW.getTime(),
      );
      expect(applyResponse(storage, { proposalId: id, action: "approve" }, NOW)).toBe("registered");
      expect(taskRows(storage)).toHaveLength(1);
      expect(getProposal(storage.sql, id)?.status).toBe("approved");
    });
  });

  it("却下は準備タスクを登録しない。却下のあとの承認は何も変えない", async () => {
    await withApproval("approval-reject", async (storage) => {
      const { id } = createProposal(storage, newProposal(), NOW);
      const { getBackend } = backendFor(storage);

      const rejectedResponse = await handleApprovalRequest(
        new Request(await signedUrl(id, "reject"), { method: "POST" }),
        APPROVAL_ENV,
        getBackend,
        NOW,
      );
      expect(rejectedResponse.status).toBe(200);
      const approve = await handleApprovalRequest(
        new Request(await signedUrl(id, "approve"), { method: "POST" }),
        APPROVAL_ENV,
        getBackend,
        NOW,
      );
      expect(await approve.text()).toBe("すでに返答を受け付けています。");

      await runInbox(storage);
      expect(taskRows(storage)).toHaveLength(0);
      expect(getProposal(storage.sql, id)?.status).toBe("rejected");

      const later = await handleApprovalRequest(
        new Request(await signedUrl(id, "approve"), { method: "POST" }),
        APPROVAL_ENV,
        getBackend,
        NOW,
      );
      expect(await later.text()).toBe("すでに返答を受け付けています。");
      await runInbox(storage);
      expect(taskRows(storage)).toHaveLength(0);
    });
  });

  it("中身が壊れた出来事は、登録せずに終える", async () => {
    await withApproval("approval-bad-payload", async (storage) => {
      const handler = createApprovalRespondedHandler(() => NOW);
      await handler(
        {
          id: 1,
          type: APPROVAL_RESPONDED,
          dedupeKey: "x",
          payload: { action: "approve" },
          attempts: 1,
        },
        { env, storage, now: NOW },
      );
      await handler(
        {
          id: 2,
          type: APPROVAL_RESPONDED,
          dedupeKey: "y",
          payload: { proposalId: "00000000-0000-4000-8000-000000000009", action: "approve" },
          attempts: 1,
        },
        { env, storage, now: NOW },
      );
      expect(taskRows(storage)).toHaveLength(0);
    });
  });
});

describe("拒む要求（完了条件 4）", () => {
  it("署名が違う・使い回した要求は、Agent を呼ばずに同じ応答で拒む", async () => {
    await withApproval("approval-reject-requests", async (storage) => {
      const a = createProposal(storage, newProposal(), NOW);
      const b = createProposal(storage, newProposal({ eventId: "kakuu-event-2" }), NOW);
      const counter = backendFor(storage);
      const exp = STARTS.getTime();

      const approveA = new URL(await signedUrl(a.id, "approve"));
      const viewA = new URL(await signedUrl(a.id, "view"));
      const sigApproveA = approveA.searchParams.get("sig") ?? "";
      const sigViewA = viewA.searchParams.get("sig") ?? "";
      const withSig = (path: string, sig: string, expiresAt = exp) =>
        `${BASE}/approval/${path}?exp=${expiresAt}&sig=${sig}`;

      const requests: [string, Request][] = [
        [
          "署名なし",
          new Request(`${BASE}/approval/${a.id}/approve?exp=${exp}`, { method: "POST" }),
        ],
        [
          "期限なし",
          new Request(`${BASE}/approval/${a.id}/approve?sig=${sigApproveA}`, { method: "POST" }),
        ],
        [
          "でたらめな署名",
          new Request(withSig(`${a.id}/approve`, "A".repeat(43)), { method: "POST" }),
        ],
        [
          "別の提案に使い回し",
          new Request(withSig(`${b.id}/approve`, sigApproveA), { method: "POST" }),
        ],
        [
          "別の操作に使い回し（詳細→承認）",
          new Request(withSig(`${a.id}/approve`, sigViewA), { method: "POST" }),
        ],
        [
          "別の操作に使い回し（承認→却下）",
          new Request(withSig(`${a.id}/reject`, sigApproveA), { method: "POST" }),
        ],
        [
          "期限を延ばした",
          new Request(withSig(`${a.id}/approve`, sigApproveA, exp + 60_000), { method: "POST" }),
        ],
        [
          "別の鍵の署名",
          new Request(
            await signedUrl(a.id, "approve", exp, {
              APPROVAL_SIGNING_KEY: OTHER_KEY,
              PUBLIC_BASE_URL: BASE,
            }),
            { method: "POST" },
          ),
        ],
        ["承認を GET で", new Request(approveA)],
        ["却下を GET で", new Request(await signedUrl(a.id, "reject"))],
        ["詳細を POST で", new Request(viewA, { method: "POST" })],
        ["知らない操作", new Request(withSig(`${a.id}/delete`, sigApproveA), { method: "POST" })],
        ["ID の形が違う", new Request(withSig("1/approve", sigApproveA), { method: "POST" })],
        ["余分なパス", new Request(withSig(`${a.id}/approve/x`, sigApproveA), { method: "POST" })],
        ["パスだけ", new Request(`${BASE}/approval/`, { method: "POST" })],
      ];

      for (const [label, request] of requests) {
        const response = await handleApprovalRequest(
          request,
          APPROVAL_ENV,
          counter.getBackend,
          NOW,
        );
        expect([label, response.status]).toEqual([label, 403]);
        expect(await response.text()).toBe(REJECTED_MESSAGE);
        expect(response.headers.get("Cache-Control")).toBe("no-store");
      }
      // でたらめな要求で、Durable Object を呼んでいない。
      expect(counter.calls()).toBe(0);
      expect(inboxRows(storage)).toHaveLength(0);
      expect(taskRows(storage)).toHaveLength(0);
    });
  });

  it("鍵が未設定・短いときは、正しい署名の要求もすべて拒む", async () => {
    await withApproval("approval-no-key", async (storage) => {
      const { id } = createProposal(storage, newProposal(), NOW);
      const counter = backendFor(storage);
      const url = await signedUrl(id, "approve");
      for (const key of [undefined, "", "short-key"]) {
        const response = await handleApprovalRequest(
          new Request(url, { method: "POST" }),
          { APPROVAL_SIGNING_KEY: key, PUBLIC_BASE_URL: BASE },
          counter.getBackend,
          NOW,
        );
        expect(response.status).toBe(403);
      }
      expect(counter.calls()).toBe(0);
    });
  });

  it("受け口のパスだけを見分ける", () => {
    expect(isApprovalPath("/approval/x/approve")).toBe(true);
    expect(isApprovalPath("/health")).toBe(false);
    expect(isApprovalPath("/approvals")).toBe(false);
  });

  it("Agent の呼び出しが失敗したら 503 を返し、例外の中身を出さない", async () => {
    const response = await handleApprovalRequest(
      new Request(await signedUrl("00000000-0000-4000-8000-000000000001", "approve"), {
        method: "POST",
      }),
      APPROVAL_ENV,
      () => Promise.reject(new Error("秘密の中身")),
      NOW,
    );
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain("秘密");
  });
});

describe("期限と予定の変更（完了条件 5）", () => {
  it("予定の開始後は、入口で拒む（Agent を呼ばない）", async () => {
    await withApproval("approval-expired-entry", async (storage) => {
      const { id } = createProposal(storage, newProposal(), NOW);
      const counter = backendFor(storage);
      for (const at of [STARTS, new Date(STARTS.getTime() + 60_000)]) {
        const response = await handleApprovalRequest(
          new Request(await signedUrl(id, "approve"), { method: "POST" }),
          APPROVAL_ENV,
          counter.getBackend,
          at,
        );
        expect(response.status).toBe(403);
        expect(await response.text()).toBe(REJECTED_MESSAGE);
      }
      expect(counter.calls()).toBe(0);

      // 開始の直前は通る。
      const before = await handleApprovalRequest(
        new Request(await signedUrl(id, "approve"), { method: "POST" }),
        APPROVAL_ENV,
        counter.getBackend,
        new Date(STARTS.getTime() - 1),
      );
      expect(before.status).toBe(200);
    });
  });

  it("提案のあとに予定が変わったら、古い提案への返答を拒む", async () => {
    await withApproval("approval-changed", async (storage) => {
      const old = createProposal(storage, newProposal(), NOW);
      const oldUrl = await signedUrl(old.id, "approve");
      const { getBackend } = backendFor(storage);

      // 予定が変わった（判定が無効にする）。新しい版の提案ができる。
      invalidateProposalsForEvent(storage, "kakuu-event-1", NOW);
      const next = createProposal(
        storage,
        newProposal({
          eventVersion: "2026-01-10T00:00:00.000Z",
          startsAt: jst("2026-01-13T10:00"),
          endsAt: jst("2026-01-13T11:00"),
        }),
        NOW,
      );

      const response = await handleApprovalRequest(
        new Request(oldUrl, { method: "POST" }),
        APPROVAL_ENV,
        getBackend,
        NOW,
      );
      expect(response.status).toBe(403);
      expect(await response.text()).toBe(REJECTED_MESSAGE);
      expect(inboxRows(storage)).toHaveLength(0);

      // 古い期限の署名は、新しい提案にも使えない。
      expect(
        acceptResponse(
          storage,
          { proposalId: next.id, action: "approve", expiresAt: STARTS.getTime() },
          NOW,
        ),
      ).toBe("invalid");
      await runInbox(storage);
      expect(taskRows(storage)).toHaveLength(0);
    });
  });

  it("受け付けたあと、処理までに予定が変わったら、登録せずに終える", async () => {
    await withApproval("approval-changed-after-accept", async (storage) => {
      const { id } = createProposal(storage, newProposal(), NOW);
      const { getBackend } = backendFor(storage);
      const response = await handleApprovalRequest(
        new Request(await signedUrl(id, "approve"), { method: "POST" }),
        APPROVAL_ENV,
        getBackend,
        NOW,
      );
      expect(response.status).toBe(200);

      invalidateProposalsForEvent(storage, "kakuu-event-1", NOW);
      await runInbox(storage);

      expect(inboxRows(storage)[0]?.status).toBe("done");
      expect(taskRows(storage)).toHaveLength(0);
      expect(getProposal(storage.sql, id)?.status).toBe("invalidated");
    });
  });

  it("受け付けたあと、処理までに予定が始まったら、登録せずに期限切れにする", async () => {
    await withApproval("approval-started-after-accept", async (storage) => {
      const { id } = createProposal(storage, newProposal(), NOW);
      const { getBackend } = backendFor(storage, () => new Date(STARTS.getTime() - 1));
      const response = await handleApprovalRequest(
        new Request(await signedUrl(id, "approve"), { method: "POST" }),
        APPROVAL_ENV,
        getBackend,
        new Date(STARTS.getTime() - 1),
      );
      expect(response.status).toBe(200);

      await runInbox(storage, () => STARTS);

      expect(inboxRows(storage)[0]?.status).toBe("done");
      expect(taskRows(storage)).toHaveLength(0);
      expect(getProposal(storage.sql, id)?.status).toBe("expired");
    });
  });

  it("Agent の側でも期限を確かめる（入口を通ったあとに始まった場合）", async () => {
    await withApproval("approval-expired-backend", (storage) => {
      const { id } = createProposal(storage, newProposal(), NOW);
      const input = { proposalId: id, action: "approve", expiresAt: STARTS.getTime() } as const;
      expect(acceptResponse(storage, input, STARTS)).toBe("invalid");
      expect(
        acceptResponse(
          storage,
          { ...input, proposalId: "00000000-0000-4000-8000-000000000009" },
          NOW,
        ),
      ).toBe("invalid");
      expect(inboxRows(storage)).toHaveLength(0);
      expect(acceptResponse(storage, input, NOW)).toBe("accepted");
    });
  });
});

describe("ログ", () => {
  it("予定名・案・署名・署名付き URL・鍵を出さない", async () => {
    await withApproval("approval-logs", async (storage) => {
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("{}"));

      const { id } = createProposal(storage, newProposal(), NOW);
      enqueueNotification(
        storage,
        { dedupeKey: "p1", eventStartsAt: STARTS, kind: "preparation_reminder", proposalId: id },
        NOW,
      );
      await flushOutbox(
        {
          storage,
          clock: () => NOW,
          actionsFor: (outboxId, now) => proposalActions(APPROVAL_ENV, storage, outboxId, now),
        },
        createNtfySender({ serverUrl: "https://ntfy.invalid", topic: TOPIC }),
      );
      const { getBackend } = backendFor(storage);
      const approveUrl = await signedUrl(id, "approve");
      const sig = new URL(approveUrl).searchParams.get("sig") ?? "";
      await handleApprovalRequest(
        new Request(await signedUrl(id, "view")),
        APPROVAL_ENV,
        getBackend,
        NOW,
      );
      await handleApprovalRequest(new Request(approveUrl), APPROVAL_ENV, getBackend, NOW);
      await handleApprovalRequest(
        new Request(`${BASE}/approval/${id}/approve?exp=1&sig=${"A".repeat(43)}`, {
          method: "POST",
        }),
        APPROVAL_ENV,
        getBackend,
        NOW,
      );
      await handleApprovalRequest(
        new Request(approveUrl, { method: "POST" }),
        APPROVAL_ENV,
        getBackend,
        NOW,
      );
      await runInbox(storage);
      invalidateProposalsForEvent(storage, "kakuu-event-1", NOW);

      const lines = logLines(log);
      expect(lines).toContain('"event":"approval"');
      expect(lines).toContain('"result":"registered"');
      expect(lines).toContain(id);
      for (const secret of ["歯医者", "保険証", "問診票", sig, "sig=", "/approval/", KEY, BASE]) {
        expect(lines).not.toContain(secret);
      }
    });
  });
});
