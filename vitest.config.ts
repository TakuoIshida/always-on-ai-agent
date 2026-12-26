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
        },
      },
    }),
  ],
  test: {
    include: ["test/**/*.test.ts"],
  },
});
