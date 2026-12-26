import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      // 本番に接続しない。
      remoteBindings: false,
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          // 架空の値。テストは fetch をモックし、実際の ntfy に接続しない。
          NTFY_SERVER_URL: "https://ntfy.invalid",
          NTFY_TOPIC: "kakuu-no-topic-0000",
          // テストでは Secrets が無い状態にする。`.dev.vars` に本物の値があっても、ここの値が優先される
          // （vitest-plugin は wrangler の設定と .dev.vars から作った bindings に、この bindings を上書きで重ねる）。
          // 空にしておくと、巡回のテストが Google や OpenRouter を呼ばない（test/test-secrets.test.ts）。
          GOOGLE_CLIENT_ID: "",
          GOOGLE_CLIENT_SECRET: "",
          GOOGLE_REFRESH_TOKEN: "",
          OPENROUTER_API_KEY: "",
          // 承認（src/approval/）。既定は空（通知にボタンを付けず、受け口はすべて拒む）。
          // ボタンと受け口のテストは、架空の値を入れた env を直に渡す。
          APPROVAL_SIGNING_KEY: "",
          PUBLIC_BASE_URL: "",
        },
      },
    }),
  ],
  test: {
    include: ["test/**/*.test.ts"],
  },
});
