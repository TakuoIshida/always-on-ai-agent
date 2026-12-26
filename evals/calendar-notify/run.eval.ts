/**
 * 例題 30 件を実際の LLM に流す入口（`pnpm eval`）。人が流す。`pnpm check` には入らない。
 * 設定は環境変数（README の「実際のモデルで流す」）。キーとトークンは出力しない。
 */
import { it } from "vitest";
import { generateJsonWith } from "../../src/llm";
import type { LlmConfig } from "../../src/llm/config";
import type { JudgeGenerate } from "../../src/judge/judge";
import { buildJudgePrompt } from "../../src/judge/prompt";
import { judgeLlmOptions } from "../../src/judge/types";
import { llmEstimate } from "../../src/runlog/config";
import rawCases from "./cases.json";
import { parseCases } from "./cases";
import { createFakeGenerate } from "./fake";
import { type EvalOptions, parseEvalOptions } from "./options";
import { formatReport, type ReportMeta, resultFileName, summarizeUsage } from "./report";
import { runEval } from "./run";
import { createRestAi, type TokenUsage } from "./workers-ai-rest";

// Node の型（@types/node）を依存に足さないための、使う分だけの宣言。この入口は Node で動く。
type NodeFs = {
  mkdir(path: string, options: { recursive: boolean }): Promise<unknown>;
  writeFile(path: string, data: string): Promise<void>;
};
const nodeProcess = (
  globalThis as unknown as { process: { env: Record<string, string | undefined> } }
).process;
const RESULTS_DIR = "evals/calendar-notify/results";

/** プロンプト（指示なしの形）と呼び出しの調整から、短い指紋を作る。 */
async function promptFingerprint(options: EvalOptions): Promise<string> {
  const sample = buildJudgePrompt(
    { title: "", start: "2027-01-01", end: "2027-01-02", allDay: true },
    new Date(0),
    "",
  );
  const source = JSON.stringify([
    sample.system,
    judgeLlmOptions,
    options.thinking,
    options.maxOutputTokens,
    options.provider === "openrouter" ? options.openRouterReasoning : null,
  ]);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(source));
  return Array.from(new Uint8Array(digest).slice(0, 6), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

function realGenerate(options: EvalOptions, usages: TokenUsage[]): JudgeGenerate {
  const { credentials } = options;
  if (credentials === null) throw new Error("接続の設定が無い");
  const config: LlmConfig = {
    providers: [options.provider],
    models: {
      "workers-ai": options.provider === "workers-ai" ? options.model : "",
      openrouter: options.provider === "openrouter" ? options.model : "",
    },
    timeoutMs: options.timeoutSeconds * 1000,
    openRouterReasoning: options.openRouterReasoning,
  };
  const env =
    credentials.provider === "workers-ai"
      ? {
          AI: createRestAi(credentials, (usage) => {
            if (usage !== null) usages.push(usage);
          }),
        }
      : {
          AI: {
            run: async () => {
              throw new Error("not used");
            },
          },
          OPENROUTER_API_KEY: credentials.apiKey,
        };
  // 本番の調整（judgeLlmOptions）に、比較のための上書きだけを重ねる。
  return (request) =>
    generateJsonWith(env, config, {
      ...request,
      options: {
        ...request.options,
        ...(options.thinking === null ? {} : { thinking: options.thinking }),
        ...(options.maxOutputTokens === null ? {} : { maxOutputTokens: options.maxOutputTokens }),
      },
    });
}

it("例題を流して採点する", async () => {
  const parsed = parseEvalOptions(nodeProcess.env);
  if (!parsed.ok) {
    throw new Error(`設定が読めない:\n- ${parsed.errors.join("\n- ")}`);
  }
  const { options } = parsed;
  const cases = parseCases(rawCases);
  const usages: TokenUsage[] = [];
  const generate = options.dryRun ? createFakeGenerate(cases) : realGenerate(options, usages);

  const run = await runEval(generate, cases, {
    delayMs: options.dryRun ? 0 : options.delayMs,
    onCase: (score) => {
      console.log(
        `${score.pass ? "ok  " : "miss"} ${score.id}${score.miss ? ` (${score.miss})` : ""}`,
      );
    },
  });

  const meta: ReportMeta = {
    provider: options.provider,
    model: options.model,
    thinking: options.thinking,
    maxOutputTokens: options.maxOutputTokens,
    dryRun: options.dryRun,
    label: options.label,
    ranAt: new Date().toISOString(),
    promptFingerprint: await promptFingerprint(options),
  };
  const usage = summarizeUsage(usages, llmEstimate.neuronsPerMillionTokens[options.model]);
  console.log(`\n${formatReport(meta, run, usage)}\n`);

  if (options.save) {
    const fsModule: string = "node:fs/promises";
    const fs = (await import(/* @vite-ignore */ fsModule)) as NodeFs;
    await fs.mkdir(RESULTS_DIR, { recursive: true });
    const path = `${RESULTS_DIR}/${resultFileName(meta)}.json`;
    // 例題は架空なので、返ってきた準備タスクも残す（役に立つかは人が見る）。
    await fs.writeFile(
      path,
      `${JSON.stringify({ meta, summary: run.summary, usage, scores: run.scores }, null, 2)}\n`,
    );
    console.log(`保存した: ${path}`);
  }
});
