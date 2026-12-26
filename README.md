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
  outbox/               送信箱。通知を貯めてから ntfy に送る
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

## 通知（送信箱）

通知は Agent の SQLite の `outbox` に貯め、巡回のたびに送る。試作の送信先は ntfy。

- 貯める: `enqueueNotification(storage, { dedupeKey, eventStartsAt, kind }, now)`（`src/outbox/outbox.ts`）。同じ `dedupeKey` は 1 件だけ貯まる。
- 文面: `src/outbox/messages.ts` の固定の文だけ。呼び出し側は種類（`kind`）を選ぶだけで、文字列を渡せない。ntfy はトピック名を知っている人が通知を読めるので、予定名・時刻・場所を書かない。
- 送る: 巡回の処理 `outboxStep`（`src/outbox/step.ts`）。
- 送信先の入口は `createSender()`（`src/outbox/sender.ts`）の 1 か所。FCM に移すときは、ここを差し替える。

送るときの決まり:

| 決まり     | 内容                                                                                             |
| ---------- | ------------------------------------------------------------------------------------------------ |
| 時間帯     | 22:00〜7:00（日本時間）は送らない。7:00 以降の最初の巡回で送る                                   |
| 予定の開始 | 開始時刻になったら、送らずに `expired` にする                                                    |
| 1 日の件数 | 送信に成功した通知が、日本時間の 0 時区切りで 3 件まで。4 件目からは次の日に持ち越す             |
| 順番       | 始まるのが早い予定から                                                                           |
| 送り直し   | 失敗（ネットワーク・時間切れ 10 秒・4xx・5xx）は次の巡回で送り直す。8 回（約 2 時間）で `failed` |
| 並行       | 送る前に、1 つの UPDATE で `sending` にする。巡回が並行に動いても、同じ通知を 2 回取らない       |

状態: `pending`（送信待ち）→ `sending`（送信中）→ `sent` / `expired` / `failed`。

二重に届く場合（防ぎきれない）:

- ntfy には届いたが、`sent` を記録する前に Agent が落ちたとき。`sending` のまま 5 分たった通知は、落ちたとみなして送り直す。届かないより、2 回届くほうを選んだ。
- ntfy には届いたが、応答が時間切れ・切断になったとき。
- どちらも、同じ通知は同じ `sequence_id` で送る。ntfy のアプリは前の通知と置き換えるので、端末には 1 件に見える（ntfy のサーバーには 2 件残る）。
- 二重に届いた分は、1 日 3 件に 1 件としてしか数えない。

設定:

- `NTFY_TOPIC`（Secret）: トピック名。推測されにくい長い乱数にする。ログと URL に出さない（JSON の本文に入れて、サーバーのルートに POST する）。
- `NTFY_SERVER_URL`（`wrangler.jsonc` の `vars`）: 既定は `https://ntfy.sh`。
- `NTFY_TOPIC` が無いあいだは、送らずに貯めたままにし、`{"event":"outbox_skipped","reason":"not_configured"}` を出す。

ログは通知の ID・状態・失敗の種類だけ。

```json
{ "event": "outbox", "id": 1, "status": "pending", "error": "http_5xx", "attempts": 1 }
```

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

いまは Secrets を使う機能が無い。

## デプロイ

1. `pnpm exec wrangler login`（初回だけ）
2. `pnpm check` と `pnpm deploy:dry-run` が通ることを確かめる。
3. Secrets を登録する（上の「Secrets」）。
4. `pnpm run deploy`
5. `curl https://<デプロイ先>/health` を 1 回呼ぶ。Agent が起動し、マイグレーションと巡回の予約が行われる。以降はアラームで 15 分ごとに起きる。
6. `pnpm exec wrangler tail` か、ダッシュボードの Workers Logs で `"event":"patrol"` の行を確かめる。

`GET /health` は認証なしで Agent を起こす。返すのは `{"ok":true}` だけ。
