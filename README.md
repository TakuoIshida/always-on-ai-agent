# always-on-ai-agent

Always-on, proactive AI agent for Android, running on free-tier open LLMs

Cloudflare Agents SDK の Agent 1 個（Durable Object）が常駐し、15 分ごとに巡回する。費用は Workers Free プランの無料枠だけ（[docs/free-tier.md](docs/free-tier.md)）。

## 構成

```
src/
  index.ts              Worker の入口。GET /health で Agent を起こす
  agent.ts              Agent のクラス（薄く保つ。機能は src/<機能>/ に置く）
  log.ts                構造化ログ（JSON 1 行）
  db/
    migrate.ts          未適用のマイグレーションだけを流す
    migrations/         マイグレーション（1 つ 1 ファイル）と一覧
  patrol/
    run.ts              巡回 1 回の実行とログ
    steps.ts            巡回で呼ぶ処理の一覧
  llm/                  LLM の切り替え層（Workers AI / OpenRouter）。docs/llm.md
test/                   Workers の実行環境で動くテスト
evals/                  LLM の評価用の例題
docs/free-tier.md       無料枠の数字と計算
wrangler.jsonc          Worker と Durable Object の設定
```

## 準備

Node.js 24 と pnpm 10 を使う。

```sh
pnpm install
```

## コマンド

| 目的                                           | コマンド              |
| ---------------------------------------------- | --------------------- |
| 型検査（TypeScript 7）                         | `pnpm typecheck`      |
| テスト（Vitest + `@cloudflare/vitest-plugin`） | `pnpm test`           |
| lint（oxlint）                                 | `pnpm lint`           |
| 整形（oxfmt）                                  | `pnpm format`         |
| 整形の確認だけ                                 | `pnpm format:check`   |
| 上の 4 つをまとめて                            | `pnpm check`          |
| ローカル実行                                   | `pnpm dev`            |
| デプロイの確認（接続しない）                   | `pnpm deploy:dry-run` |
| デプロイ                                       | `pnpm run deploy`     |

- `pnpm typecheck` は、先に `wrangler types` で `worker-configuration.d.ts`（`Env` の型）を作る。`wrangler.jsonc` を変えたら流し直す。
- `pnpm deploy` は pnpm 自身のコマンドなので、デプロイは `pnpm run deploy` と書く。

## 定期実行

- Agent は起動のたびに `scheduleEvery(900, "patrol")` を呼ぶ。同じ予約は SDK が 1 件にまとめるので、再起動しても増えない。前の回が終わっていなければ、SDK がその回を飛ばす。
- 巡回のたびに、ログを 1 行出す。

  ```json
  { "event": "patrol", "at": "2026-01-01T00:00:00.000Z", "steps": 0, "failed": [], "durationMs": 0 }
  ```

- 巡回に処理を足すときは、`src/<機能>/` に `PatrolStep` を作り、`src/patrol/steps.ts` の配列に 1 行足す。
- ある処理が失敗しても残りは続ける。失敗した処理の名前と例外の種類だけを `failed` に残す（例外の本文は出さない）。

## LLM

LLM は `generateJson(env, { prompt, validate })`（`src/llm/index.ts`）だけから呼ぶ。検証済みの値か、失敗の種類を返す。例外は投げない。

- 提供元の順番・モデル ID・時間切れは `wrangler.jsonc` の `vars`（`LLM_*`）で変える。
- 前の提供元が上限到達（429）・エラー・時間切れのとき、次の提供元に切り替える。応答の形が違うときは切り替えない。
- OpenRouter には常に `data_collection: "deny"` を付ける。Secret `OPENROUTER_API_KEY` が無ければ送らない。
- `LLM_PROVIDERS` を `"workers-ai"` にすると、OpenRouter には何も送らない。
- 切り替えの表、JSON の読み方、OpenRouter の確認手順は [docs/llm.md](docs/llm.md)。

## マイグレーション（Agent 内蔵の SQLite）

Agent は起動のたびに、未適用の分だけを番号順に流す。適用した番号は `schema_migrations` に残る。ローカルも本番も同じ仕組みで、デプロイして Agent が次に起動したときに本番へ反映される。

足し方:

1. `src/db/migrations/0002_<名前>.ts` を作る（`0001_init.ts` と同じ形。`id` は連番）。
2. `src/db/migrations/index.ts` に import と配列の 1 行を足す。
3. `pnpm test` を流す。

一度 main に入ったマイグレーションは書き換えない。直すときは新しい番号を足す。

`wrangler.jsonc` の `migrations` は Durable Object のクラスの登録で、テーブルの更新とは別物。

## Secrets

キー・トークンは Workers の Secrets から読む（コードでは `env.<名前>`）。リポジトリとログに値を出さない。

- 本番: `pnpm exec wrangler secret put <名前>`
- ローカル: `.dev.vars.example` を `.dev.vars` にコピーして値を入れる（`.dev.vars` は `.gitignore` 済み）。
- Secrets を足したら、`.dev.vars.example` に名前だけを書く。

いま使う Secrets は `OPENROUTER_API_KEY`（LLM の切り替え先。無ければ OpenRouter を呼ばない）。

## デプロイ

1. `pnpm exec wrangler login`（初回だけ）
2. `pnpm check` と `pnpm deploy:dry-run` が通ることを確かめる。
3. Secrets を登録する（上の「Secrets」）。
4. `pnpm run deploy`
5. `curl https://<デプロイ先>/health` を 1 回呼ぶ。Agent が起動し、マイグレーションと巡回の予約が行われる。以降はアラームで 15 分ごとに起きる。
6. `pnpm exec wrangler tail` か、ダッシュボードの Workers Logs で `"event":"patrol"` の行を確かめる。

`GET /health` は認証なしで Agent を起こす。返すのは `{"ok":true}` だけ。
