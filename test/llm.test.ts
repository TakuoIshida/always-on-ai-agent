import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { generateJson, generateJsonWith, isLlmUnavailable } from "../src/llm";
import type { LlmAiBinding, LlmEnv, LlmValidator } from "../src/llm";
import { readLlmConfig } from "../src/llm/config";
import { parseJsonStrict } from "../src/llm/json";
import { OPENROUTER_URL } from "../src/llm/openrouter";

afterEach(() => {
  vi.restoreAllMocks();
});

// 実際の Env を、そのまま切り替え層に渡せる（型の確認だけ。env.AI は呼ばない）。
const envIsUsable: LlmEnv = env;
void envIsUsable;

// すべて架空の値。
const FAKE_KEY = "sk-or-fake-0000";
const PROMPT = { system: "架空の指示", user: "架空の予定: 歯医者 2026-01-05 10:00" };
const WORKERS_MODEL = "@cf/google/gemma-4-26b-a4b-it";
const OPENROUTER_MODEL = "google/gemma-4-26b-a4b-it:free";

type Verdict = { notify: boolean };

const validate: LlmValidator<Verdict> = (value) => {
  if (typeof value === "object" && value !== null && "notify" in value) {
    const { notify } = value as { notify: unknown };
    if (typeof notify === "boolean") {
      return { ok: true, value: { notify } };
    }
  }
  return { ok: false };
};

function chat(content: string | null): unknown {
  return { choices: [{ index: 0, message: { role: "assistant", content } }] };
}

function fakeAi(run: LlmAiBinding["run"]): { AI: LlmAiBinding; run: ReturnType<typeof vi.fn> } {
  const spy = vi.fn(run);
  return { AI: { run: spy as unknown as LlmAiBinding["run"] }, run: spy };
}

function makeEnv(ai: LlmAiBinding, overrides: Partial<LlmEnv> = {}): LlmEnv {
  return {
    AI: ai,
    OPENROUTER_API_KEY: FAKE_KEY,
    LLM_PROVIDERS: "workers-ai,openrouter",
    LLM_WORKERS_AI_MODEL: WORKERS_MODEL,
    LLM_OPENROUTER_MODEL: OPENROUTER_MODEL,
    LLM_TIMEOUT_SECONDS: "5",
    ...overrides,
  };
}

function mockFetch(respond: (request: Request) => Response | Promise<Response>) {
  return vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (input, init) => respond(new Request(input, init)));
}

function silenceLog() {
  return vi.spyOn(console, "log").mockImplementation(() => {});
}

function llmLogs(spy: { mock: { calls: unknown[][] } }): string[] {
  return spy.mock.calls
    .map((call) => String(call[0]))
    .filter((line) => line.startsWith("{") && JSON.parse(line).event === "llm");
}

describe("設定での切り替え（完了条件 1）", () => {
  it("既定では Workers AI を呼び、使った提供元とモデルを結果に含める", async () => {
    silenceLog();
    const fetchSpy = mockFetch(() => Response.json(chat('{"notify":false}')));
    const ai = fakeAi(async () => chat('{"notify":true}'));

    const result = await generateJson(makeEnv(ai.AI), { prompt: PROMPT, validate });

    expect(result).toMatchObject({
      ok: true,
      value: { notify: true },
      provider: "workers-ai",
      model: WORKERS_MODEL,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(ai.run).toHaveBeenCalledTimes(1);
    const [model, inputs] = ai.run.mock.calls[0] as [string, Record<string, unknown>];
    expect(model).toBe(WORKERS_MODEL);
    expect(inputs).toEqual({
      messages: [
        { role: "system", content: PROMPT.system },
        { role: "user", content: PROMPT.user },
      ],
      response_format: { type: "json_object" },
    });
  });

  it("vars を変えるだけで、提供元とモデルが変わる", async () => {
    silenceLog();
    const fetchSpy = mockFetch(() => Response.json(chat('{"notify":false}')));
    const ai = fakeAi(async () => chat('{"notify":true}'));

    const viaOpenRouter = await generateJson(
      makeEnv(ai.AI, { LLM_PROVIDERS: "openrouter", LLM_OPENROUTER_MODEL: "example/other:free" }),
      { prompt: PROMPT, validate },
    );
    expect(viaOpenRouter).toMatchObject({
      ok: true,
      value: { notify: false },
      provider: "openrouter",
      model: "example/other:free",
    });
    expect(ai.run).not.toHaveBeenCalled();
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const otherModel = await generateJson(
      makeEnv(ai.AI, { LLM_WORKERS_AI_MODEL: "@cf/zai-org/glm-4.7-flash" }),
      { prompt: PROMPT, validate },
    );
    expect(otherModel).toMatchObject({
      provider: "workers-ai",
      model: "@cf/zai-org/glm-4.7-flash",
    });
    expect(ai.run.mock.calls[0]?.[0]).toBe("@cf/zai-org/glm-4.7-flash");
  });

  it("wrangler.jsonc の既定の vars を読める", () => {
    expect(readLlmConfig(env)).toEqual({
      providers: ["workers-ai", "openrouter"],
      models: { "workers-ai": WORKERS_MODEL, openrouter: OPENROUTER_MODEL },
      timeoutMs: 30_000,
      openRouterReasoning: "omit",
    });
  });

  it.each([
    ["順番が空", { LLM_PROVIDERS: "" }],
    ["知らない提供元", { LLM_PROVIDERS: "workers-ai,unknown" }],
    ["同じ提供元が 2 回", { LLM_PROVIDERS: "openrouter,openrouter" }],
    ["時間切れが数でない", { LLM_TIMEOUT_SECONDS: "abc" }],
    ["時間切れが 0", { LLM_TIMEOUT_SECONDS: "0" }],
    ["時間切れが上限（600 秒）を超える", { LLM_TIMEOUT_SECONDS: "601" }],
    ["時間切れが setTimeout をあふれさせる大きさ", { LLM_TIMEOUT_SECONDS: "2147484" }],
  ])("設定が読めない（%s）ときは、どこも呼ばずに config で失敗する", async (_name, overrides) => {
    silenceLog();
    const fetchSpy = mockFetch(() => Response.json(chat('{"notify":false}')));
    const ai = fakeAi(async () => chat('{"notify":true}'));

    const result = await generateJson(makeEnv(ai.AI, overrides), { prompt: PROMPT, validate });

    expect(result).toEqual({ ok: false, failure: "config", attempts: [] });
    expect(ai.run).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("設定を直に渡して、モデルを比べられる", async () => {
    silenceLog();
    const ai = fakeAi(async () => chat('{"notify":true}'));
    const result = await generateJsonWith(
      { AI: ai.AI },
      {
        providers: ["workers-ai"],
        models: { "workers-ai": "@cf/zai-org/glm-4.7-flash", openrouter: "" },
        timeoutMs: 1000,
      },
      { prompt: PROMPT, validate },
    );
    expect(result).toMatchObject({ ok: true, model: "@cf/zai-org/glm-4.7-flash" });
  });
});

describe("OpenRouter への自動の切り替え（完了条件 2）", () => {
  it.each([
    [
      "1 日の無料枠を使い切った（429）",
      new Error("3036: daily free allocation used up"),
      "rate_limit",
    ],
    ["容量不足（429）", new Error("3040: Capacity temporarily exceeded"), "rate_limit"],
    ["提供元のエラー", new Error("5007: No such model"), "provider_error"],
    ["提供元の時間切れ", new Error("3007: Request timeout"), "timeout"],
  ])("Workers AI が %s なら OpenRouter に切り替わる", async (_name, error, failure) => {
    silenceLog();
    const fetchSpy = mockFetch(() => Response.json(chat('{"notify":false}')));
    const ai = fakeAi(async () => {
      throw error;
    });

    const result = await generateJson(makeEnv(ai.AI), { prompt: PROMPT, validate });

    expect(result).toMatchObject({
      ok: true,
      value: { notify: false },
      provider: "openrouter",
      model: OPENROUTER_MODEL,
      attempts: [
        { provider: "workers-ai", model: WORKERS_MODEL, failure },
        { provider: "openrouter", model: OPENROUTER_MODEL, failure: null },
      ],
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("Workers AI が返ってこなければ、時間切れで中断して OpenRouter に切り替わる", async () => {
    silenceLog();
    mockFetch(() => Response.json(chat('{"notify":false}')));
    let aborted = false;
    const ai = fakeAi(
      (_model, _inputs, options) =>
        new Promise(() => {
          options?.signal?.addEventListener("abort", () => {
            aborted = true;
          });
        }),
    );

    const result = await generateJson(makeEnv(ai.AI, { LLM_TIMEOUT_SECONDS: "0.02" }), {
      prompt: PROMPT,
      validate,
    });

    expect(result).toMatchObject({
      ok: true,
      provider: "openrouter",
      attempts: [{ provider: "workers-ai", failure: "timeout" }, { provider: "openrouter" }],
    });
    expect(aborted).toBe(true);
  });

  it("Workers AI の応答の形が違うときは切り替えない（OpenRouter の 50 回/日を守る）", async () => {
    silenceLog();
    const fetchSpy = mockFetch(() => Response.json(chat('{"notify":false}')));
    const ai = fakeAi(async () => chat('{"notify":"yes"}'));

    const result = await generateJson(makeEnv(ai.AI), { prompt: PROMPT, validate });

    expect(result).toMatchObject({ ok: false, failure: "invalid_response" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('順番を "workers-ai" だけにすると、失敗しても OpenRouter に何も送らない', async () => {
    silenceLog();
    const fetchSpy = mockFetch(() => Response.json(chat('{"notify":false}')));
    const ai = fakeAi(async () => {
      throw new Error("3036: daily free allocation used up");
    });

    const result = await generateJson(makeEnv(ai.AI, { LLM_PROVIDERS: "workers-ai" }), {
      prompt: PROMPT,
      validate,
    });

    expect(result).toMatchObject({ ok: false, failure: "rate_limit" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("OpenRouter のキーが無ければ、送らずに not_configured にする", async () => {
    silenceLog();
    const fetchSpy = mockFetch(() => Response.json(chat('{"notify":false}')));
    const ai = fakeAi(async () => {
      throw new Error("boom");
    });

    const result = await generateJson(makeEnv(ai.AI, { OPENROUTER_API_KEY: undefined }), {
      prompt: PROMPT,
      validate,
    });

    expect(result).toMatchObject({
      ok: false,
      failure: "not_configured",
      attempts: [
        { failure: "provider_error" },
        { provider: "openrouter", failure: "not_configured" },
      ],
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

const truncated = (content: string | null) => ({
  choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "length" }],
});

describe("中身が無い・出力が切れた応答（ISH-327）", () => {
  it.each([
    ["content が null", chat(null), "empty_response"],
    ["content が空", chat("  "), "empty_response"],
    ["古い形の response が null", { response: null }, "empty_response"],
    ["出力が途中で切れた（壊れた JSON）", truncated('{"notify": tr'), "truncated"],
    ["出力が途中で切れた（読める JSON）", truncated('{"notify":true}'), "truncated"],
    ["出力が切れて content が null", truncated(null), "truncated"],
  ])("Workers AI の %s なら OpenRouter に切り替わる", async (_name, output, failure) => {
    silenceLog();
    const fetchSpy = mockFetch(() => Response.json(chat('{"notify":false}')));
    const ai = fakeAi(async () => output);

    const result = await generateJson(makeEnv(ai.AI), { prompt: PROMPT, validate });

    expect(result).toMatchObject({
      ok: true,
      value: { notify: false },
      provider: "openrouter",
      attempts: [
        { provider: "workers-ai", failure },
        { provider: "openrouter", failure: null },
      ],
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["content が null", chat(null), "empty_response"],
    ["出力が途中で切れた", truncated('{"notify": tr'), "truncated"],
  ])("OpenRouter の %s なら Workers AI に切り替わる", async (_name, body, failure) => {
    silenceLog();
    mockFetch(() => Response.json(body));
    const ai = fakeAi(async () => chat('{"notify":true}'));

    const result = await generateJson(makeEnv(ai.AI, { LLM_PROVIDERS: "openrouter,workers-ai" }), {
      prompt: PROMPT,
      validate,
    });

    expect(result).toMatchObject({
      ok: true,
      value: { notify: true },
      provider: "workers-ai",
      attempts: [
        { provider: "openrouter", failure },
        { provider: "workers-ai", failure: null },
      ],
    });
  });

  it('finish_reason が "stop" の応答は、そのまま読む', async () => {
    silenceLog();
    const ai = fakeAi(async () => ({
      choices: [{ message: { content: '{"notify":true}' }, finish_reason: "stop" }],
    }));

    expect(await generateJson(makeEnv(ai.AI), { prompt: PROMPT, validate })).toMatchObject({
      ok: true,
      provider: "workers-ai",
    });
  });
});

const attempts = (...failures: (string | null)[]) => ({
  ok: failures.at(-1) === null,
  attempts: failures.map((failure) => ({
    provider: "workers-ai" as const,
    model: WORKERS_MODEL,
    failure: failure as never,
    durationMs: 1,
  })),
});

describe("どの提供元も使えない失敗の見分け（ISH-327）", () => {
  it.each([
    [["rate_limit", "rate_limit"], true],
    [["rate_limit", "provider_error"], true],
    [["timeout"], true],
    [["rate_limit", "not_configured"], true],
    // 応答が返った提供元がある。入力が原因でありうる。
    [["invalid_response"], false],
    [["truncated", "rate_limit"], false],
    [["empty_response", "empty_response"], false],
    [["rate_limit", "invalid_response"], false],
    // 待っても直らない。
    [["not_configured", "not_configured"], false],
    [[], false],
    // 成功。
    [["rate_limit", null], false],
  ])("%j → %s", (failures, expected) => {
    expect(isLlmUnavailable(attempts(...failures))).toBe(expected);
  });

  it("枠切れで両方とも失敗した結果は「使えない」、形の崩れた応答は違う", async () => {
    silenceLog();
    mockFetch(() => new Response("{}", { status: 429 }));
    const down = fakeAi(async () => {
      throw new Error("3036: daily free allocation used up");
    });
    const broken = fakeAi(async () => chat('{"notify":"yes"}'));

    expect(
      isLlmUnavailable(await generateJson(makeEnv(down.AI), { prompt: PROMPT, validate })),
    ).toBe(true);
    expect(
      isLlmUnavailable(await generateJson(makeEnv(broken.AI), { prompt: PROMPT, validate })),
    ).toBe(false);
  });
});

describe("両方とも失敗したとき（完了条件 3）", () => {
  it("例外を投げず、失敗を返して、ログを 1 行だけ残す。本文とキーは出さない", async () => {
    const log = silenceLog();
    mockFetch(
      () =>
        new Response(JSON.stringify({ error: { code: 503, message: "秘密の応答 zzz999" } }), {
          status: 503,
        }),
    );
    const ai = fakeAi(async () => {
      throw new Error("3040: 秘密の例外文 yyy888");
    });

    const result = await generateJson(makeEnv(ai.AI), { prompt: PROMPT, validate });

    expect(result).toMatchObject({
      ok: false,
      failure: "provider_error",
      attempts: [
        { provider: "workers-ai", model: WORKERS_MODEL, failure: "rate_limit" },
        { provider: "openrouter", model: OPENROUTER_MODEL, failure: "provider_error" },
      ],
    });

    const lines = llmLogs(log);
    expect(lines).toHaveLength(1);
    const entry = JSON.parse(lines[0] ?? "{}") as Record<string, unknown>;
    expect(entry).toMatchObject({
      event: "llm",
      ok: false,
      provider: "openrouter",
      model: OPENROUTER_MODEL,
      failure: "provider_error",
    });
    expect(typeof entry.durationMs).toBe("number");
    expect(new Set(Object.keys(entry))).toEqual(
      new Set(["attempts", "durationMs", "event", "failure", "model", "ok", "provider"]),
    );
    const all = log.mock.calls.map((call) => String(call[0])).join("\n");
    for (const secret of [FAKE_KEY, "歯医者", "架空の指示", "zzz999", "yyy888"]) {
      expect(all).not.toContain(secret);
    }
  });

  it("成功したときのログにも、応答の本文を出さない", async () => {
    const log = silenceLog();
    const ai = fakeAi(async () => chat('{"notify":true,"memo":"秘密の本文 xxx777"}'));

    await generateJson(makeEnv(ai.AI), { prompt: PROMPT, validate });

    const lines = llmLogs(log);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? "{}")).toMatchObject({
      ok: true,
      provider: "workers-ai",
      failure: null,
    });
    expect(lines[0]).not.toContain("xxx777");
    expect(lines[0]).not.toContain("歯医者");
  });
});

describe("JSON の検証（完了条件 4）", () => {
  it.each([
    ["壊れた JSON", '{"notify": tru'],
    ["前に文章が付いた JSON", 'はい、結果です。\n{"notify":true}'],
    ["後ろに文章が付いた JSON", '{"notify":true}\n以上です。'],
    ["文章つきのコードフェンス", '結果:\n```json\n{"notify":true}\n```'],
    ["形の違う JSON（型）", '{"notify":"true"}'],
    ["形の違う JSON（キー）", '{"alert":true}'],
    ["形の違う JSON（配列）", "[true]"],
  ])("%s は invalid_response で失敗する", async (_name, content) => {
    silenceLog();
    const ai = fakeAi(async () => chat(content));

    const result = await generateJson(makeEnv(ai.AI, { LLM_PROVIDERS: "workers-ai" }), {
      prompt: PROMPT,
      validate,
    });

    expect(result).toMatchObject({ ok: false, failure: "invalid_response" });
  });

  it.each([
    ["choices が空", { choices: [] }],
    ["オブジェクトでない", "text"],
    ["中身が無い", {}],
  ])("応答の入れ物が違う（%s）ときも invalid_response", async (_name, output) => {
    silenceLog();
    const ai = fakeAi(async () => output);

    const result = await generateJson(makeEnv(ai.AI, { LLM_PROVIDERS: "workers-ai" }), {
      prompt: PROMPT,
      validate,
    });

    expect(result).toMatchObject({ ok: false, failure: "invalid_response" });
  });

  it("検証関数が例外を投げたら invalid_response", async () => {
    silenceLog();
    const ai = fakeAi(async () => chat('{"notify":true}'));

    const result = await generateJson(makeEnv(ai.AI, { LLM_PROVIDERS: "workers-ai" }), {
      prompt: PROMPT,
      validate: () => {
        throw new TypeError("形が違う");
      },
    });

    expect(result).toMatchObject({ ok: false, failure: "invalid_response" });
  });

  it.each([
    ["前後の空白", '\n  {"notify":true}  \n'],
    ["全体を包むコードフェンス", '```json\n{"notify":true}\n```'],
    ["言語名なしのコードフェンス", '```\n{"notify":true}\n```'],
  ])("%s は許す", async (_name, content) => {
    silenceLog();
    const ai = fakeAi(async () => chat(content));

    const result = await generateJson(makeEnv(ai.AI), { prompt: PROMPT, validate });

    expect(result).toMatchObject({ ok: true, value: { notify: true } });
  });

  it("古い形（response）の応答も読める。すでに読まれた値は、そのまま検証する", async () => {
    silenceLog();
    const asText = fakeAi(async () => ({ response: '{"notify":true}' }));
    const asObject = fakeAi(async () => ({ response: { notify: false } }));

    expect(await generateJson(makeEnv(asText.AI), { prompt: PROMPT, validate })).toMatchObject({
      ok: true,
      value: { notify: true },
    });
    expect(await generateJson(makeEnv(asObject.AI), { prompt: PROMPT, validate })).toMatchObject({
      ok: true,
      value: { notify: false },
    });
  });

  it("parseJsonStrict は、フェンスが 2 つあるものを読まない", () => {
    expect(parseJsonStrict('```json\n{"a":1}\n```\n```json\n{"a":2}\n```')).toEqual({ ok: false });
    expect(parseJsonStrict('{"a":1}')).toEqual({ ok: true, value: { a: 1 } });
  });
});

describe("OpenRouter の呼び出し（完了条件 5）", () => {
  const onlyOpenRouter = { LLM_PROVIDERS: "openrouter" };

  it('`data_collection: "deny"` とキーを付けて、決めたモデルに送る', async () => {
    silenceLog();
    const requests: Request[] = [];
    mockFetch((request) => {
      requests.push(request);
      return Response.json(chat('{"notify":true}'));
    });
    const ai = fakeAi(async () => chat("{}"));

    await generateJson(makeEnv(ai.AI, onlyOpenRouter), { prompt: PROMPT, validate });

    expect(requests).toHaveLength(1);
    const request = requests[0] as Request;
    expect(request.url).toBe(OPENROUTER_URL);
    expect(request.method).toBe("POST");
    expect(request.headers.get("Authorization")).toBe(`Bearer ${FAKE_KEY}`);
    expect(await request.json()).toEqual({
      model: OPENROUTER_MODEL,
      messages: [
        { role: "system", content: PROMPT.system },
        { role: "user", content: PROMPT.user },
      ],
      response_format: { type: "json_object" },
      provider: { data_collection: "deny" },
    });
  });

  it.each([
    ["429", () => new Response("{}", { status: 429 }), "rate_limit"],
    ["402", () => new Response("{}", { status: 402 }), "provider_error"],
    ["503（条件に合う提供元なし）", () => new Response("{}", { status: 503 }), "provider_error"],
    [
      "200 の本文に error",
      () => Response.json({ error: { code: 502, message: "x" } }),
      "provider_error",
    ],
    [
      "200 の本文に 429 の error",
      () => Response.json({ error: { code: 429, message: "x" } }),
      "rate_limit",
    ],
    [
      "choices の中に error",
      () => Response.json({ choices: [{ error: { code: 502 } }] }),
      "provider_error",
    ],
    ["JSON でない本文", () => new Response("<html>", { status: 200 }), "provider_error"],
    [
      "通信の失敗",
      () => {
        throw new TypeError("network");
      },
      "provider_error",
    ],
    ["形の違う JSON", () => Response.json(chat('{"alert":1}')), "invalid_response"],
  ])("OpenRouter が %s を返したら失敗にする", async (_name, respond, failure) => {
    silenceLog();
    mockFetch(respond);
    const ai = fakeAi(async () => chat("{}"));

    const result = await generateJson(makeEnv(ai.AI, onlyOpenRouter), { prompt: PROMPT, validate });

    expect(result).toMatchObject({ ok: false, failure });
    expect(ai.run).not.toHaveBeenCalled();
  });

  it("OpenRouter が返ってこなければ、時間切れで中断する", async () => {
    silenceLog();
    vi.spyOn(globalThis, "fetch").mockImplementation(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    );
    const ai = fakeAi(async () => chat("{}"));

    const result = await generateJson(
      makeEnv(ai.AI, { ...onlyOpenRouter, LLM_TIMEOUT_SECONDS: "0.02" }),
      { prompt: PROMPT, validate },
    );

    expect(result).toMatchObject({ ok: false, failure: "timeout" });
  });

  it("OpenRouter が先でも、失敗したら Workers AI に切り替わる", async () => {
    silenceLog();
    mockFetch(() => new Response("{}", { status: 429 }));
    const ai = fakeAi(async () => chat('{"notify":true}'));

    const result = await generateJson(makeEnv(ai.AI, { LLM_PROVIDERS: "openrouter,workers-ai" }), {
      prompt: PROMPT,
      validate,
    });

    expect(result).toMatchObject({
      ok: true,
      provider: "workers-ai",
      attempts: [{ provider: "openrouter", failure: "rate_limit" }, { provider: "workers-ai" }],
    });
  });
});

/** OpenRouter だけを呼び、送った本文を返す。 */
async function openRouterBody(
  vars: Partial<LlmEnv>,
  requestOptions: { maxOutputTokens?: number; thinking?: boolean; temperature?: number },
): Promise<Record<string, unknown>> {
  silenceLog();
  const requests: Request[] = [];
  mockFetch((request) => {
    requests.push(request.clone());
    return Response.json(chat('{"notify":true}'));
  });
  const ai = fakeAi(async () => chat("{}"));
  const result = await generateJson(makeEnv(ai.AI, { LLM_PROVIDERS: "openrouter", ...vars }), {
    prompt: PROMPT,
    validate,
    options: requestOptions,
  });
  expect(result).toMatchObject({ ok: true, provider: "openrouter" });
  return (await requests[0]!.json()) as Record<string, unknown>;
}

describe("呼び出しごとの調整（options）", () => {
  const options = { maxOutputTokens: 300, thinking: false, temperature: 0 };

  it("Workers AI には max_completion_tokens・chat_template_kwargs.enable_thinking・temperature で送る", async () => {
    silenceLog();
    const ai = fakeAi(async () => chat('{"notify":true}'));

    await generateJson(makeEnv(ai.AI), { prompt: PROMPT, validate, options });

    const [, inputs] = ai.run.mock.calls[0] as [string, Record<string, unknown>];
    expect(inputs).toEqual({
      messages: [
        { role: "system", content: PROMPT.system },
        { role: "user", content: PROMPT.user },
      ],
      response_format: { type: "json_object" },
      max_completion_tokens: 300,
      chat_template_kwargs: { enable_thinking: false },
      temperature: 0,
    });
  });

  it("OpenRouter には、既定（omit）では思考の指定を送らない。思考なしを頼まれたら出力の上限も送らない", async () => {
    const body = await openRouterBody({}, options);

    expect(body).toEqual({
      model: OPENROUTER_MODEL,
      messages: [
        { role: "system", content: PROMPT.system },
        { role: "user", content: PROMPT.user },
      ],
      response_format: { type: "json_object" },
      provider: { data_collection: "deny" },
      temperature: 0,
    });
  });

  it("omit でも、思考なしを頼まれていなければ、出力の上限は送る", async () => {
    expect(await openRouterBody({}, { maxOutputTokens: 300 })).toMatchObject({ max_tokens: 300 });
    const thinking = await openRouterBody(
      { LLM_OPENROUTER_REASONING: "omit" },
      { maxOutputTokens: 300, thinking: true },
    );
    expect(thinking.max_tokens).toBe(300);
    expect("reasoning" in thinking).toBe(false);
  });

  it("send にすると、思考なしは reasoning.effort none、思考ありは reasoning.enabled で送る", async () => {
    const off = await openRouterBody({ LLM_OPENROUTER_REASONING: "send" }, options);
    expect(off).toMatchObject({
      max_tokens: 300,
      reasoning: { effort: "none" },
      temperature: 0,
      provider: { data_collection: "deny" },
    });

    const on = await openRouterBody(
      { LLM_OPENROUTER_REASONING: " send " },
      { ...options, thinking: true },
    );
    expect(on).toMatchObject({ max_tokens: 300, reasoning: { enabled: true } });

    const unset = await openRouterBody({ LLM_OPENROUTER_REASONING: "send" }, { temperature: 0 });
    expect("reasoning" in unset || "max_tokens" in unset).toBe(false);
  });

  it("知らない LLM_OPENROUTER_REASONING は、既定値で埋めずに config で失敗する", async () => {
    silenceLog();
    const fetchSpy = mockFetch(() => Response.json(chat('{"notify":true}')));
    const ai = fakeAi(async () => chat('{"notify":true}'));

    const result = await generateJson(makeEnv(ai.AI, { LLM_OPENROUTER_REASONING: "off" }), {
      prompt: PROMPT,
      validate,
    });

    expect(result).toMatchObject({ ok: false, failure: "config", attempts: [] });
    expect(ai.run).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("指定した項目だけを送る。切り替え先にも同じ調整が渡る", async () => {
    silenceLog();
    const requests: Request[] = [];
    mockFetch((request) => {
      requests.push(request.clone());
      return Response.json(chat('{"notify":true}'));
    });
    const ai = fakeAi(async () => {
      throw new Error("3036");
    });

    const result = await generateJson(makeEnv(ai.AI), {
      prompt: PROMPT,
      validate,
      options: { maxOutputTokens: 120 },
    });

    expect(result).toMatchObject({ ok: true, provider: "openrouter" });
    const [, inputs] = ai.run.mock.calls[0] as [string, Record<string, unknown>];
    expect(new Set(Object.keys(inputs))).toEqual(
      new Set(["max_completion_tokens", "messages", "response_format"]),
    );
    const body = (await requests[0]!.json()) as Record<string, unknown>;
    expect(body.max_tokens).toBe(120);
    expect("reasoning" in body || "temperature" in body).toBe(false);
  });
});
