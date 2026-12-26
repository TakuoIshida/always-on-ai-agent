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
        },
      },
    }),
  ],
  test: {
    include: ["test/**/*.test.ts"],
  },
});
