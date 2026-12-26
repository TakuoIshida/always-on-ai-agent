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
  inbox/
    store.ts            受信箱の読み書き（入れる・処理中にする・結果を書く）
    handlers.ts         出来事の種類ごとの処理の一覧
    step.ts             巡回のたびに受信箱を処理する PatrolStep
    config.ts           失敗回数・件数・時間の上限
  llm/                  LLM の切り替え層（Workers AI / OpenRouter）。docs/llm.md
  outbox/               送信箱。通知を貯めてから ntfy に送る
  approval/             承認。提案・署名付き URL・承認 / 却下の受け口・準備タスクの登録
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

- Agent は起動のたびに `scheduleEvery(900, "patrol")` を呼ぶ。同じ予約は SDK が 1 件にまとめるので、再起動しても増えない。
- **巡回は並行に 2 本走りうる。** SDK は巡回の実行中、5 秒先に予備のアラームを張る。それが鳴ったとき、前の回が始まって 30 秒（`hungScheduleTimeoutSeconds` の既定）未満なら飛ばし、30 秒以上なら「止まった」とみなして同じ巡回をもう 1 本始める。巡回に足す処理は、並行に 2 本走っても壊れない形にする（受信箱は下の「受信箱」の方法で守る）。
- 巡回のたびに、ログを 1 行出す。

  ```json
  { "event": "patrol", "at": "2026-01-01T00:00:00.000Z", "steps": 0, "failed": [], "durationMs": 0 }
  ```

- 巡回に処理を足すときは、`src/<機能>/` に `PatrolStep` を作り、`src/patrol/steps.ts` の配列に 1 行足す。
- ある処理が失敗しても残りは続ける。失敗した処理の名前と例外の種類だけを `failed` に残す（例外の本文は出さない）。

## 受信箱

予定の変更・承認の返答・タイマーの期限は、すべて受信箱（`inbox_events`）に入れてから処理する。途中で落ちても失わず、二重に処理しないため。

- 入れる: `enqueueEvent(storage, { type, dedupeKey, payload })`。`type` と `dedupeKey` が同じ出来事は 1 件にまとまる（中身は先に入れたほうが残る）。`dedupeKey` は呼び出し側が決める。
- `done` / `failed` になった出来事と同じ `type` と `dedupeKey` は、以後も入らない。同じ対象の新しい変更を別の出来事にしたいときは、`dedupeKey` に版（予定の更新日時など）を含める。
- 種類を足す: 処理（`InboxHandler`）を作り、`src/inbox/handlers.ts` の `inboxHandlers` に 1 行足す。処理が例外を投げると失敗として数える。登録していない種類の出来事は、未処理のまま残る。
- 状態: `pending`（未処理）→ `processing`（処理中）→ `done`（完了）/ `failed`（失敗）。失敗しても上限の前なら `pending` に戻り、次の巡回でやり直す。
- 巡回のたびに、未処理と、期限が過ぎた「処理中」を古い順に処理する。1 件が失敗しても、残りは続ける。
- ログは出来事ごとに 1 行（`inbox_event`）と、巡回ごとに 1 行（`inbox`）。出すのは ID・種類・状態・回数・例外の種類だけ。例外の `name` が識別子の形でなければ `Error` とだけ出す。中身（payload）と `dedupeKey` は出さない。

### 同時に 1 つだけ処理する方法

ロック用の表は作らない。出来事の行そのもので守る。

1. **条件付きの更新で取る。** 「未処理、または期限が過ぎた処理中」のときだけ `processing` にする `UPDATE` 1 文で取る。Durable Object の SQL は同期で、文の途中にほかの処理が挟まらない。2 本の巡回が同じ出来事を取り合っても、取れるのは片方だけ。
2. **期限（`leaseMs`）を付ける。** 処理中に isolate が落ちると `processing` のまま残る。期限が過ぎたら、次の巡回が取り直す。
3. **処理している ID をメモリに持つ。** 処理が期限より長引いても、同じ isolate で動いている間は取り直さない。isolate が落ちればメモリも消えるので、2 の再開は妨げない。
4. **結果は、取った回のままのときだけ書く。** 取り直されたあとに古い回が終わっても、結果を上書きしない。

成り立つ範囲:

- 守るのは「出来事 1 件が同時に 2 回処理されない」こと。別々の出来事は、並行する 2 本の巡回がそれぞれ進めうる。
- 処理中に落ちた出来事は、もう一度はじめから処理される（少なくとも 1 回）。外へ送る処理は、やり直しても重複しない形にする（送信箱の役目）。
- 止まったまま返らない処理は、isolate が退避されるまでその出来事を取り直せない。外部の呼び出しには処理の側でタイムアウトを付ける。

### 上限（`src/inbox/config.ts`）

| 設定              | 既定  | 根拠                                                                                                               |
| ----------------- | ----- | ------------------------------------------------------------------------------------------------------------------ |
| `maxAttempts`     | 3     | やり直しは次の巡回（15 分後）。30 分ほどの一時的な障害を越え、それ以上は無料枠の LLM の呼び出しを減らすため止める  |
| `maxEventsPerRun` | 20    | 1 件の書き込みを多めに 10 行（実測 7 行）と見て、96 回 × 20 件 × 10 行 = 19,200 行/日（書き込み枠 10 万行の 19 %） |
| `timeBudgetMs`    | 20 秒 | SDK が「止まった」とみなす 30 秒の手前で、新しい出来事を始めるのをやめる                                           |
| `leaseMs`         | 5 分  | `timeBudgetMs` より十分長く、巡回の間隔（15 分）より短い。落ちた出来事は次の巡回で再開される                       |

- 回数は、処理を始めたときに数える。処理中に落ち続けた出来事も、`maxAttempts` 回で `failed` になる。
- `failed` と `done` の出来事は消さない（消す処理はまだ無い）。巡回の問い合わせは、未処理と処理中だけの索引（`inbox_events_open`）を `INDEXED BY` で指定して読む。完了・失敗が溜まっても読む行数は増えない（実測: 完了・失敗 500 件で、未処理 0 件なら 1 行、2 件なら 2 行。テストで上限を置いている）。
- 1 件の書き込みは実測で 7 行（入れる 4 行、取る 2 行、結果を書く 1 行。索引を含む）。同じ出来事をもう一度入れたときも 1 行と数えられる。失敗してやり直すと、1 回ごとに取る・結果を書くの分が増える。

## LLM

LLM は `generateJson(env, { prompt, validate })`（`src/llm/index.ts`）だけから呼ぶ。検証済みの値か、失敗の種類を返す。例外は投げない。

- 提供元の順番・モデル ID・時間切れは `wrangler.jsonc` の `vars`（`LLM_*`）で変える。
- 前の提供元が上限到達（429）・エラー・時間切れのとき、次の提供元に切り替える。応答の形が違うときは切り替えない。
- OpenRouter には常に `data_collection: "deny"` を付ける。Secret `OPENROUTER_API_KEY` が無ければ送らない。
- `LLM_PROVIDERS` を `"workers-ai"` にすると、OpenRouter には何も送らない。
- 切り替えの表、JSON の読み方、OpenRouter の確認手順は [docs/llm.md](docs/llm.md)。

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

時間帯・予定の開始・1 日の件数は、巡回の開始時刻でなく、通知 1 件を送る直前の実時刻で判定する。巡回の前段（受信箱）や先の送信が長引いて 22:00 や予定の開始をまたいだら、送らない。

状態: `pending`（送信待ち）→ `sending`（送信中）→ `sent` / `expired` / `failed`。

二重に届く場合（防ぎきれない）:

- ntfy には届いたが、`sent` を記録する前に Agent が落ちたとき。`sending` のまま 5 分たった通知は、落ちたとみなして送り直す。届かないより、2 回届くほうを選んだ。
- ntfy には届いたが、応答が時間切れ・切断になったとき。
- どちらも、同じ通知は同じ `sequence_id` で送る。ntfy の公式ドキュメントでは、同じ sequence ID の通知はクライアントが前の通知と置き換える（サーバーには 2 件残る）。端末で 1 件にまとまるかは、実機では未確認。
- 二重に届いた分は、1 日 3 件に 1 件としてしか数えない。

設定:

- `NTFY_TOPIC`（Secret）: トピック名。推測されにくい長い乱数にする。ログと URL に出さない（JSON の本文に入れて、サーバーのルートに POST する）。
- `NTFY_SERVER_URL`（`wrangler.jsonc` の `vars`）: 既定は `https://ntfy.sh`。
- `NTFY_TOPIC` が無いあいだは、送らずに貯めたままにし、`{"event":"outbox_skipped","reason":"not_configured"}` を出す。

ログは通知の ID・状態・失敗の種類だけ。

```json
{ "event": "outbox", "id": 1, "status": "pending", "error": "http_5xx", "attempts": 1 }
```

## 承認（`src/approval/`）

準備タスクの提案を作り、通知のボタンから承認 / 却下を受け取り、承認されたら準備タスクを Agent の SQLite に登録する。

> **未配線。** マイグレーション 0006 は、0005 が main に入るまで一覧に登録していない。受信箱の処理の登録、入口の経路、巡回の送信箱へのボタンの組み込みも、そのときに足す。

呼び出し側が使う関数:

| 関数                                                                    | 役目                                                                                                                                                     |
| ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `createProposal(storage, input, now)`                                   | 提案を作る。同じ予定の同じ版（`updated`）には 1 件だけ。作ると、同じ予定の古い返答待ちの提案は無効。戻り値の `status` で、返した提案が返答待ちかが分かる |
| `invalidateProposalsForEvent(storage, eventId, now, { exceptVersion })` | 予定の削除や「準備は要らない」の判定で呼ぶ。その予定の返答待ちの提案を無効にする。`exceptVersion` の版は残す                                             |
| `enqueueNotification(storage, { ..., proposalId }, now)`                | 提案の ID を渡すと、送るときに「詳細を見る」「承認」「却下」のボタンを付ける                                                                             |

- 予定が変わって新しい版の提案を作る流れでは、`createProposal` だけを呼ぶ（古い版は `createProposal` が無効にする）。先に `invalidateProposalsForEvent` を呼ぶなら、`exceptVersion` に今の版を渡す。渡さないと、処理のやり直しで今の版の提案まで無効になる。
- 提案 1 件 = 準備タスク 1 件（中身は案の配列）。提案の ID は乱数（UUID）。
- ボタンの URL は `/approval/<提案の ID>/<操作>?exp=<期限>&sig=<署名>`。送る直前に作り、SQLite に置かない。
- 署名は HMAC-SHA-256。対象は提案の ID・操作（`view` / `approve` / `reject`）・期限（予定の開始時刻）。別の提案・別の操作・別の期限には使い回せない。
- 通知の文面とボタンの文言は固定。予定名・時刻は通知に書かず、「詳細を見る」で開く。

受け口（`handleApprovalRequest`）:

| 決まり       | 内容                                                                                                               |
| ------------ | ------------------------------------------------------------------------------------------------------------------ |
| 確認の場所   | 形・メソッド・署名・期限は Worker の入口で確かめる。通った要求だけ Agent（Durable Object）を呼ぶ                   |
| メソッド     | 「詳細を見る」は GET、承認・却下は POST だけ（ntfy の http ボタンの既定は POST）                                   |
| 失敗の応答   | 理由を区別しない固定の文（403）。Agent の呼び出しが失敗したときだけ 503                                            |
| 詳細のページ | 予定名と案は HTML としてエスケープする。`Content-Security-Policy: default-src 'none'` と `Cache-Control: no-store` |
| 返答         | 受け口は受信箱に `approval.responded`（`dedupeKey` は提案の ID）を入れるだけ。登録は次の巡回（最長 15 分後）の処理 |
| 1 件だけ     | 最初の返答だけが有効。2 回目の承認、承認のあとの却下は何も変えない。処理をやり直しても、準備タスクは 1 件のまま    |
| 期限・変更   | 予定の開始後と、予定が変わって無効になった提案は、受け口でも受信箱の処理でも拒む。「詳細を見る」も中身を出さない   |

状態（`proposals.status`）: `pending`（返答待ち）→ `approved` / `rejected` / `invalidated`（予定が変わった）/ `expired`（予定が始まった）。

設定:

- `APPROVAL_SIGNING_KEY`（Secret）: 署名の鍵。32 文字以上の乱数（例: `openssl rand -base64 48`）。無い・短いあいだは、ボタンを付けず、受け口はすべて拒む。
- `PUBLIC_BASE_URL`（`wrangler.jsonc` の `vars`）: この Worker の公開 URL の土台。https だけ。空ならボタンを付けない。
- 鍵を替えると、送信済みの通知のボタンは使えなくなる。

ログ:

- 自分で出すログは、提案の ID・操作・結果の種類だけ。予定名・案・署名・鍵・要求の URL は出さない。
- 要求ごとのログ（Workers Logs の invocation log）とトレースには、Cloudflare が要求の URL を残す。署名と期限はクエリにあるので、`wrangler.jsonc` の `observability.redact_query_string: true` でクエリ文字列を消す。**この設定を外さない。** 実際のログで消えていることは、デプロイ後に人が確かめる。
- パス（`/approval/<提案の ID>/<操作>`）は残る。提案の ID だけでは、署名が無いので何もできない。

```json
{ "event": "approval", "proposalId": "…", "action": "approve", "result": "registered" }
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

いま使う Secrets は `OPENROUTER_API_KEY`（LLM の切り替え先。無ければ OpenRouter を呼ばない）。

通知には `NTFY_TOPIC`（ntfy のトピック名。無ければ通知を送らず、送信箱に貯めたままにする）を使う。

承認には `APPROVAL_SIGNING_KEY`（署名の鍵。無ければ通知にボタンを付けず、承認の受け口はすべて拒む）を使う。

## デプロイ

1. `pnpm exec wrangler login`（初回だけ）
2. `pnpm check` と `pnpm deploy:dry-run` が通ることを確かめる。
3. Secrets を登録する（上の「Secrets」）。
4. `pnpm run deploy`
5. `curl https://<デプロイ先>/health` を 1 回呼ぶ。Agent が起動し、マイグレーションと巡回の予約が行われる。以降はアラームで 15 分ごとに起きる。
6. `pnpm exec wrangler tail` か、ダッシュボードの Workers Logs で `"event":"patrol"` の行を確かめる。

`GET /health` は認証なしで Agent を起こす。返すのは `{"ok":true}` だけ。
