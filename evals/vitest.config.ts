import { defineConfig } from "vitest/config";

/**
 * 例題を実際の LLM に流すための設定（`pnpm eval`）。`pnpm test` の設定（../vitest.config.ts）とは別。
 * Workers の実行環境は使わず、Node でそのまま動かす（手元から REST API を呼ぶため）。
 */
export default defineConfig({
  test: {
    include: ["evals/**/*.eval.ts"],
    environment: "node",
    // 30 件 × 最長 600 秒（時間切れの上限）より長くはしない。既定の 30 秒 × 30 件 + 待ち時間に余裕を見る。
    testTimeout: 60 * 60 * 1000,
    // 途中経過（例題ごとの 1 行）と表を、そのまま出す。
    silent: false,
    disableConsoleIntercept: true,
  },
});
