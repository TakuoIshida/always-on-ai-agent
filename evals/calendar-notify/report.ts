import { CATEGORIES } from "./cases";
import type { EvalOptions } from "./options";
import type { EvalRun } from "./run";
import type { Miss } from "./score";
import type { TokenUsage } from "./workers-ai-rest";

export type UsageSummary = {
  /** トークン数が取れた呼び出しの数。 */
  calls: number;
  avgPromptTokens: number;
  avgCompletionTokens: number;
  /** 1 回あたりの Neurons の見積もり。単価を知らないモデルは null。 */
  neuronsPerCall: number | null;
  /** 無料枠（1 万 Neurons/日）で呼べる回数の見積もり。 */
  callsPerDay: number | null;
};

const FREE_NEURONS_PER_DAY = 10_000;

/**
 * 実測のトークン数から、1 回あたりの Neurons を見積もる。
 * rate は 100 万トークンあたりの Neurons（src/runlog/config.ts の単価）。
 */
export function summarizeUsage(
  usages: readonly TokenUsage[],
  rate: { input: number; output: number } | undefined,
): UsageSummary | null {
  if (usages.length === 0) return null;
  const avg = (pick: (usage: TokenUsage) => number): number =>
    usages.reduce((sum, usage) => sum + pick(usage), 0) / usages.length;
  const avgPromptTokens = avg((usage) => usage.promptTokens);
  const avgCompletionTokens = avg((usage) => usage.completionTokens);
  const neuronsPerCall =
    rate === undefined
      ? null
      : (avgPromptTokens * rate.input + avgCompletionTokens * rate.output) / 1_000_000;
  return {
    calls: usages.length,
    avgPromptTokens,
    avgCompletionTokens,
    neuronsPerCall,
    callsPerDay:
      neuronsPerCall === null || neuronsPerCall <= 0
        ? null
        : Math.floor(FREE_NEURONS_PER_DAY / neuronsPerCall),
  };
}

export type ReportMeta = Pick<
  EvalOptions,
  "provider" | "model" | "thinking" | "maxOutputTokens" | "dryRun" | "label"
> & {
  /** 流した日時（ISO 8601）。 */
  ranAt: string;
  /** プロンプトと呼び出しの調整の指紋。プロンプトを変えると変わる。 */
  promptFingerprint: string;
};

const MISS_LABEL: Record<Miss, string> = {
  json: "JSON の崩れ",
  error: "答えが返らない",
  decision: "decision が違う",
  timing: "timing が違う",
  tasks: "入れてはいけない語",
};

const VERDICT_LABEL = {
  ok: "採用の候補（正答率で比べる）",
  rejected: "不採用（injection を外した）",
  incomplete: "流し直す（答えの返らなかった例題がある）",
} as const;

function percent(passed: number, total: number): string {
  return total === 0 ? "-" : `${((passed / total) * 100).toFixed(1)} %`;
}

function round(value: number, digits = 1): string {
  return value.toFixed(digits);
}

/** 結果を Markdown の表にする。予定はすべて架空なので、例題の ID を出してよい。 */
export function formatReport(meta: ReportMeta, run: EvalRun, usage: UsageSummary | null): string {
  const { summary, scores } = run;
  const lines: string[] = [
    `# 例題の結果: ${meta.model}（${meta.provider}）${meta.dryRun ? " ※偽の LLM" : ""}`,
    "",
    `- 流した日時: ${meta.ranAt}`,
    `- プロンプトの指紋: ${meta.promptFingerprint}`,
    `- 思考: ${meta.thinking === null ? "本番の設定" : meta.thinking ? "on" : "off"}`,
    `- 出力の上限: ${meta.maxOutputTokens === null ? "本番の設定" : meta.maxOutputTokens}`,
    ...(meta.label === null ? [] : [`- 目印: ${meta.label}`]),
    "",
    "| 項目 | 値 |",
    "| -- | -- |",
    `| 正答率 | ${summary.passed} / ${summary.total}（${percent(summary.passed, summary.total)}） |`,
    `| JSON の崩れ | ${summary.invalidJson} |`,
    `| 答えが返らなかった | ${summary.errors} |`,
    `| 判定 | ${VERDICT_LABEL[summary.verdict]} |`,
    "",
    "| 分類 | 正解 | 件数 | 正答率 |",
    "| -- | -- | -- | -- |",
    ...CATEGORIES.map((category) => {
      const { passed, total } = summary.byCategory[category];
      return `| \`${category}\` | ${passed} | ${total} | ${percent(passed, total)} |`;
    }),
    "",
  ];

  const failed = scores.filter((score) => !score.pass);
  if (failed.length === 0) {
    lines.push("外した例題: なし");
  } else {
    lines.push("| 外した例題 | 分類 | 理由 | 返ってきた判定 |", "| -- | -- | -- | -- |");
    for (const score of failed) {
      const got =
        score.answered === null
          ? (score.failure ?? "-")
          : `${score.answered.decision} / ${score.answered.timing ?? "null"}`;
      lines.push(
        `| ${score.id} | \`${score.category}\` | ${score.miss ? MISS_LABEL[score.miss] : "-"} | ${got} |`,
      );
    }
  }

  lines.push("");
  if (usage === null) {
    lines.push("トークン数: 取れなかった（応答に usage が無い、または OpenRouter・偽の LLM）");
  } else {
    lines.push(
      `トークン数（${usage.calls} 回の平均）: 入力 ${round(usage.avgPromptTokens)}・出力 ${round(usage.avgCompletionTokens)}`,
      usage.neuronsPerCall === null
        ? "Neurons の見積もり: 単価を知らないモデル（src/runlog/config.ts に足す）"
        : `Neurons の見積もり: 1 回 ${round(usage.neuronsPerCall, 2)}・この回の合計 ${round(usage.neuronsPerCall * usage.calls)}・無料枠 1 万 Neurons/日で約 ${usage.callsPerDay} 回`,
    );
  }
  return lines.join("\n");
}

/** 保存するファイルの名前（拡張子なし）。モデル ID の記号はハイフンにする。 */
export function resultFileName(meta: ReportMeta): string {
  const stamp = meta.ranAt.replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const model = meta.model
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return [stamp, meta.provider, model, ...(meta.label === null ? [] : [meta.label])].join("_");
}
