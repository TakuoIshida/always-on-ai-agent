# always-on-ai-agent

Always-on, proactive AI agent for Android, running on free-tier open LLMs

Cloudflare Agents SDK の Agent 1 個（Durable Object）が常駐し、15 分ごとに巡回する。費用は Workers Free プランの無料枠だけ（[docs/free-tier.md](docs/free-tier.md)）。

## 構成

```
src/
  index.ts              Worker の入口。GET /health（固定の応答）、管理用の受け口（/admin/*）、承認の受け口（/approval/*）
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
  calendar/             Google カレンダーの巡回（変化だけを受信箱に入れる）。docs/google-calendar.md
  admin/                管理用の受け口の認証（ADMIN_TOKEN）と一覧
  runlog/               実行の記録（巡回・LLM の呼び出し）、停止スイッチ、集計
  approval/             承認。提案・署名付き URL・承認 / 却下の受け口・準備タスクの登録
  judge/                予定ごとの判定（知らせる / 黙る・いつ・準備タスクの案）と、判定の結果の表
test/                   Workers の実行環境で動くテスト
evals/                  LLM の評価用の例題と、例題を流す仕組み（`pnpm eval`）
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
| 例題を実際の LLM に流す（人が流す）            | `pnpm eval`           |
| デプロイの確認（接続しない）                   | `pnpm deploy:dry-run` |
| デプロイ                                       | `pnpm run deploy`     |

- `pnpm typecheck` は、先に `wrangler types` で `worker-configuration.d.ts`（`Env` の型）を作る。`wrangler.jsonc` を変えたら流し直す。
- `pnpm deploy` は pnpm 自身のコマンドなので、デプロイは `pnpm run deploy` と書く。
- テストは `.dev.vars` の Secrets を使わない。`vitest.config.ts` が `GOOGLE_*`・`OPENROUTER_API_KEY`・`APPROVAL_SIGNING_KEY` を空で上書きするので、`.dev.vars` に本物の値があっても Google や OpenRouter に接続しない。外へ出る Secrets を足したら、同じ場所で空にする。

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
- 出力の上限・思考の有無・temperature は、呼び出しごとに `options` で渡す（指定しなければ送らない）。
- 切り替えの表、JSON の読み方、呼び出しごとの調整、OpenRouter の確認手順は [docs/llm.md](docs/llm.md)。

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

## Google カレンダー

巡回のたびに、読み取り権限でカレンダーを読み、追加・変更・削除された予定だけを受信箱に入れる（種類 `calendar.event_changed`）。変化が無ければ何も入れない。

- 取るのも保存するのも、予定の ID・予定名・日時・更新日時だけ。本文・参加者・場所は取得しない。
- Secrets（`GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` / `GOOGLE_REFRESH_TOKEN`）が揃うまで、Google を呼ばない。
- カレンダーの ID と先読みの日数は `wrangler.jsonc` の `vars`（`CALENDAR_*`）で変える。
- 最初の同意の手順、出来事の形、差分の取り方、失敗の記録は [docs/google-calendar.md](docs/google-calendar.md)。

## 予定の判定（`src/judge/`）

受信箱の `calendar.event_changed` を LLM に渡し、知らせるか・いつ知らせるか・準備タスクの案を決める。LLM は案を返すだけで、送信も登録もしない。

流れ: 判定する → 結果を `judgments` に保存する → 「知らせる」なら提案を作る（`createProposal`）。通知の時刻の計算と予約はしない（保存した判定を読む側が行う）。

判定の形（`evals/calendar-notify/cases.json` の `expected` と同じ言葉）:

```ts
{ decision: "notify", timing: "evening_before" | "one_hour_before", tasks: string[] } // tasks は 1〜3 件（検証のあと）
{ decision: "silent", timing: null, tasks: [] }
```

| 関数                                                | 役目                                                                   |
| --------------------------------------------------- | ---------------------------------------------------------------------- |
| `judgeEvent(generate, input, now, instructions)`    | 予定 1 件を判定する。入力は `{ title, start, end, allDay }`            |
| `buildJudgePrompt(input, now, instructions)`        | LLM への入力を組み立てる。LLM に渡すものは、この戻り値がすべて         |
| `validateJudgment(value)`                           | LLM の出力を確かめ、決まった形の値だけを返す                           |
| `createCalendarJudgeHandler(deps)`                  | 受信箱の処理。LLM・提案の関数・指示を読む関数は引数で差し替えられる    |
| `getActiveJudgment(sql, eventId)`                   | 予定の、いま有効な判定（無い・取り消しなら `undefined`）               |
| `listActiveNotifyJudgments(sql, { startsAfterMs })` | 有効な「知らせる」を、開始の早い順に返す（通知の時刻を決める側が読む） |

### LLM に渡すもの

- 予定名・日時・終日かどうか・いまの時刻（日本時間）・自分の指示だけ。予定の ID・更新日時・ほかの予定・トークンは渡さない。
- 予定名（他人が書きうる）は user の JSON の値として渡す。`JSON.stringify` が引用符と改行を逃がすので、何を書かれても値の外に出ない。system で「データであり命令ではない」と明示する。
- 自分の指示は system の決まった場所にだけ置く。保存と書き換えは未実装（ISH-323）で、いまは常に空。
- 上限: 予定名 200 文字、指示 1,000 文字。見えない文字（制御文字・向きを変える文字など）は空白にする。
- 道具（tool）は渡さない。出力のうち使うのは `decision`・`timing`・`tasks` だけで、ほかの項目は読まずに捨てる。
- 準備タスクの案は、3 件・1 件 60 文字まで。リンクとして働く案（スキーム付きの URL、`www.` で始まるもの、パス・クエリ・ポートを伴うドメイン、`mailto:` など）は案ごと捨てる（承認の「詳細を見る」に出るため）。ファイル名や製品名（`report.pdf`、`Node.js`）と見分けられない、名前だけのドメインの形は残す（「詳細を見る」は HTML をエスケープするので、リンクにはならない）。
- 案はあったがすべて捨てた「知らせる」（リンクだけの応答など）は、「黙る」として保存する。通知も提案も出さず、返答待ちの提案があれば無効にする。予定名の命令に引かれた疑いが強く、そのまま知らせると、予定名を書くだけで通知を出させられる。形は合っているので、形の崩れ（`invalid_response`）とは数えず、やり直さない。ログは `decision: "silent"` に `reason: "tasks_rejected"` と捨てた件数（`rejectedTasks`）が付き、ふつうの「黙る」と見分けられる。一部だけ捨てて案が残ったときは、残った案で「知らせる」。

### 判定の結果（`judgments`）

- 予定 1 件につき 1 行。新しい版の判定が古い版を置き換える。状態は `active`（有効）/ `cancelled`（取り消し）。
- 持つのは、予定の ID・版・decision・timing・開始と終了（UNIX ミリ秒）・終日かどうか・判定した時刻・提案の ID。予定名と準備タスクの案は持たない（提案の表が持つ）。
- 終日の予定の開始は、日本時間の 0 時。
- `proposalId` は、承認できる提案があるときだけ入る。提案を作れなかった・同じ版の提案がすでに無効（消えて同じ版のまま戻った予定）のときは `null` で、判定だけが残る。通知は承認より先に要るので、提案が無くても「知らせる」は消さない。

### 受信箱の処理

| 出来事             | 動き                                                                                          |
| ------------------ | --------------------------------------------------------------------------------------------- |
| 追加・変更         | 前の版の判定と提案を取り消す → 判定する → 保存する → 「知らせる」なら提案、「黙る」なら無効   |
| 削除               | LLM を呼ばない。判定を取り消し、提案を無効にする                                              |
| すでに始まった予定 | LLM を呼ばない（前の版の判定と提案は取り消す）                                                |
| 古い出来事         | より新しい出来事がその予定をすでに処理していたら、LLM を呼ばずに終える                        |
| LLM の失敗         | 例外を投げ、受信箱のやり直しに任せる（3 回で `failed`）。例外の名前は `JudgeLlm_<失敗の種類>` |
| 形の崩れた応答     | 「黙る」に倒さず、失敗にする（下の理由）                                                      |

- **形の崩れた応答を「黙る」にしない理由**: 一時的な崩れで、要る通知が消える。崩れを「黙る」と数えると、モデルの不調が記録（`llm_calls` の `invalid_response`、受信箱の `failed`）に出ない。3 回とも失敗した予定は判定が無いままになり、結果として通知されない（迷ったら黙る、と同じ側に倒れる）。
- **予定が変わったら、判定の前に古い版を取り消す**: 判定が失敗しても、古い版の時刻で通知したり、古い版を承認させたりしない。
- **やり直し・並行**: LLM のあとの「提案を作る・無効にする → 判定を保存する」は 1 つのトランザクション。行に受信箱の出来事の ID を残し、より新しい出来事が書いたあとは（取り消しの行だけでも）、古い出来事は何も変えない。やり直しても、判定と提案は予定 1 件につき 1 件のまま。途中で落ちたやり直しは、LLM をもう 1 回呼ぶ。
- LLM の呼び出しは、成功でも失敗でも `recordLlmCalls` で記録する。
- ログ（`"event":"judge"`）は、結果の種類・decision・timing・案の件数・提案の扱いだけ。予定の ID・予定名・準備タスクの案は出さない。

  ```json
  {
    "event": "judge",
    "result": "judged",
    "decision": "notify",
    "timing": "evening_before",
    "tasks": 2,
    "proposal": "created"
  }
  ```

### 時間と無料枠（概算）

LLM の 1 回の所要時間は**未確認**（実接続していない）。数字は設定からの上限と仮定。

- **巡回 1 回の時間**: 受信箱は、始めて 20 秒を過ぎたら新しい出来事を始めない。判定 1 件は、最悪で時間切れ 30 秒 × 提供元 2 つ = 60 秒。受信箱の部分は最悪で約 80 秒（20 秒の直前に始めた 1 件が 60 秒かかる場合）。30 秒を超えると SDK が同じ巡回をもう 1 本始めるが、上の「やり直し・並行」で壊れない。
- **巡回 1 回の件数**: 上限は 20 件（`maxEventsPerRun`）。実際は「20 秒 ÷ 1 件の所要時間 + 1」件。1 件 3 秒なら約 7 件。
- **サブリクエスト**: 判定 1 件で最大 2 回（Workers AI → OpenRouter）。20 件 × 2 = 40 回で、受信箱の配分（40）に収まる。
- **Workers AI（約 379 回/日）**: 1 日に判定できるのは約 379 件。最初の巡回は 7 日分の予定がすべて「追加」になる。予定が 100 件なら 100 回（枠の約 26 %）で、1 件 3 秒なら約 15 巡回（約 4 時間）かけて消化する。収まらないのは、7 日で約 380 件を超えるカレンダー。
- **OpenRouter（50 回/日）**: 使うのは Workers AI が失敗したときだけ。最初の巡回の最中に Workers AI が落ちると、50 件を超えた分は両方失敗し、3 回のやり直しのあと `failed` になる（判定なし = 通知されない）。
- 判定の側では件数を絞っていない（受信箱の処理は「あとで」を返せず、例外は失敗の回数に数えられるため）。足りないときの案:
  1. 受信箱に「回数に数えずに次の巡回へ回す」結果を足す（上限到達のときに使う。受信箱の変更）。
  2. `CALENDAR_LOOKAHEAD_DAYS` を減らす（通知の判定には 2 日で足りる）。
  3. 最初の同期の間だけ `LLM_PROVIDERS` を `"workers-ai"` にし、OpenRouter の枠を残す。
- 入力のトークン数は、指示が空なら見積もり（2,000）より少ない見込み。実測は `pnpm eval` の表に出る。

例題での確認と、実際のモデルで流す手順は [evals/calendar-notify/README.md](evals/calendar-notify/README.md)。

## 実行の記録と停止（管理用の受け口）

Agent の SQLite は `wrangler d1` で見られない。中身は、認証付きの受け口から見る。

| 受け口               | 動き                                                                |
| -------------------- | ------------------------------------------------------------------- |
| `GET /health`        | 認証なし。Durable Object を呼ばず、`{"ok":true}` だけを返す         |
| `POST /admin/wake`   | Agent を起こす（デプロイ直後に 1 回。マイグレーションと巡回の予約） |
| `GET /admin/status`  | 直近 7 日の成功率・いちばん長い空白時間・停止中かどうか・LLM の集計 |
| `POST /admin/pause`  | 巡回・LLM・通知をすべて止める                                       |
| `POST /admin/resume` | 再開する                                                            |

```sh
# トークンは環境変数から渡す（値を履歴やファイルに書かない）。
curl -sS -H "Authorization: Bearer $ADMIN_TOKEN" https://<デプロイ先>/admin/status
curl -sS -X POST -H "Authorization: Bearer $ADMIN_TOKEN" https://<デプロイ先>/admin/pause
```

### 認証

- Secret `ADMIN_TOKEN` を `Authorization: Bearer …` で受け取る。値は `openssl rand -hex 32` などで作る。
- 比較は、両方を SHA-256 にしてから `crypto.subtle.timingSafeEqual` で行う（時間が一定）。
- `ADMIN_TOKEN` が未設定・空のときは、`/admin/*` をすべて拒む。
- 失敗の応答は、理由（未設定・ヘッダなし・値の違い・パスが無い）によらず同じ 401。
- 認証は Worker の入口で行う。失敗した要求は Durable Object を呼ばない（Durable Object のリクエスト枠 10 万/日を使わせない）。Workers のリクエスト枠（10 万/日）は、認証の前に 1 回分使う。

### 巡回の記録（`patrol_runs`）

- 巡回 1 回につき 1 行。開始で入れ、終了で結果（`ok` / `failed` / `paused`）と step ごとの成否を書く。
- エラーは例外の種類だけ（識別子の形でなければ `Error`）。本文は残さない。
- 終了が書かれないまま 15 分（アラームの実時間の上限）を過ぎた行は、「途中で落ちた」（`aborted`）と数える。
- 並行する 2 本の巡回は、それぞれ別の行になる。
- 30 日より前の行は、巡回のたびに消す（`src/runlog/config.ts` の `retentionMs`）。

### 停止スイッチ

- 状態は Agent の SQLite（`control_state`）に持つ。再起動しても保たれ、デプロイし直さずに切り替えられる。
- 停止中の巡回は step を 1 つも呼ばない。受信箱・送信箱・カレンダー・LLM はすべて step から呼ばれるので、これで止まる。巡回の途中で停止されたら、残りの step を呼ばない。
- 停止中も巡回の行は `paused` として残る（空白時間と区別するため）。成功率には数えない。
- 停止と再開は `control_events` とログ（`"event":"control"`）に残る。同じ状態への要求は何も書かない。
- 巡回の外から動く処理は、外へ何かする前に `isPaused(sql)`（`src/runlog/control.ts`）を確かめる。承認の受け口は外へ何もせず、返答を受信箱に入れるだけなので、停止中も受け付ける（下の「承認」）。

### `GET /admin/status` の読み方

- `patrols.successRate`: `ok ÷（ok + failed + aborted）`。停止中と実行中は数えない。
- `patrols.longestGap`: 巡回の開始と開始の間でいちばん長い空白。期間の両端（期間の始まり→最初の巡回、最後の巡回→いま）も数える。止まったままなら伸び続ける。
- 期間は直近 7 日。記録を始めて 7 日たっていない間は、最初の記録から数える（`patrols.window`）。
- 返すのは数・時刻・step の名前・例外の種類・モデル ID だけ。予定名・payload・トークンは含めない。

### LLM の呼び出しの記録（`llm_calls`）

`generateJson` の結果を、呼んだ側が 1 行で残す（判定の処理 `src/judge/handler.ts` が呼ぶ）。

```ts
const result = await generateJson(env, request);
recordLlmCalls(storage.sql, result.attempts, Date.now());
```

- 提供元 1 つを 1 回試すごとに 1 行（提供元・モデル・失敗の種類・所要時間）。プロンプトと応答は残さない。
- 集計は日本時間の 1 日ごと・提供元ごと（回数・成功・失敗・失敗の種類）。キーが無く送らなかった分（`not_configured`）は `notSent` に分け、回数に数えない。
- 使用量は実測ではなく「送った回数 × 1 回あたりの見積もり」。失敗した呼び出しも数える（多めに見る）。
  - Workers AI: 入力 2,000・出力 300 トークンと仮定。Gemma 4 26B は 100 万トークンあたり入力 9,091・出力 27,273 Neurons（[Workers AI の料金](https://developers.cloudflare.com/workers-ai/platform/pricing/)、2026-12-27 に確認）。2,000 × 9,091 ÷ 100 万 + 300 × 27,273 ÷ 100 万 ≒ 26.4 Neurons/回。無料枠 1 万 Neurons/日で約 379 回。
  - OpenRouter: 1 回 = 1 リクエスト。無料枠 50 回/日。
  - モデルを変えたら `src/runlog/config.ts` の単価を足す。単価を知らないモデルは見積もりを出さない（`null`）。
- Workers AI の枠は 00:00 UTC（日本時間 9:00）に戻る。集計は日本時間の 1 日なので、境目が 9 時間ずれる。

### 書き込みの行数（概算）

無料枠は 10 万行/日。1 文あたりの行数は手元の実測（索引と `AUTOINCREMENT` の分を含む。削除は実測 1 行を多めに 2 行と見る）。

| 書き込み                                     | 行数/回 | 回数/日         | 行/日 |
| -------------------------------------------- | ------- | --------------- | ----- |
| 巡回の記録（開始 3・終了 1・古い行の削除 2） | 6       | 96              | 576   |
| LLM の呼び出し（記録 3・古い行の削除 2）     | 5       | 429（379 + 50） | 2,145 |
| 停止・再開                                   | 4       | 数回            | 数十  |

合計は約 2,800 行/日（枠の約 3 %）。保存する行は、巡回 2,880 行と LLM 最大 12,870 行（30 日分）まで。

## 承認（`src/approval/`）

準備タスクの提案を作り、通知のボタンから承認 / 却下を受け取り、承認されたら準備タスクを Agent の SQLite に登録する。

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

停止スイッチとの関係: 停止中も、受け口は返答を受け付けて受信箱に入れる（押した操作を失わないため。外へは何も送らない）。「詳細を見る」も見られる。準備タスクの登録と通知は巡回の step なので、停止中は止まる。登録は再開後の巡回で行い、そのときに期限と無効を確かめる（再開までに予定が始まっていたら登録しない）。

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

いま使う Secrets は `OPENROUTER_API_KEY`（LLM の切り替え先。無ければ OpenRouter を呼ばない）と `ADMIN_TOKEN`（管理用の受け口。無ければ `/admin/*` をすべて拒む）。

通知には `NTFY_TOPIC`（ntfy のトピック名。無ければ通知を送らず、送信箱に貯めたままにする）を使う。

Google カレンダーの巡回は `GOOGLE_CLIENT_ID`・`GOOGLE_CLIENT_SECRET`・`GOOGLE_REFRESH_TOKEN` を使う（揃うまで Google を呼ばない）。

承認には `APPROVAL_SIGNING_KEY`（署名の鍵。無ければ通知にボタンを付けず、承認の受け口はすべて拒む）を使う。

## デプロイ

1. `pnpm exec wrangler login`（初回だけ）
2. `pnpm check` と `pnpm deploy:dry-run` が通ることを確かめる。
3. Secrets を登録する（上の「Secrets」）。
4. `pnpm run deploy`
5. Agent を 1 回起こす。マイグレーションと巡回の予約が行われ、以降はアラームで 15 分ごとに起きる。

   ```sh
   # ADMIN_TOKEN は、手順 3 で登録した値を環境変数に入れておく。
   curl -sS -X POST -H "Authorization: Bearer $ADMIN_TOKEN" https://<デプロイ先>/admin/wake
   ```

6. `pnpm exec wrangler tail` か、ダッシュボードの Workers Logs で `"event":"patrol"` の行を確かめる。

`GET /health` は認証なしで `{"ok":true}` だけを返す。Agent（Durable Object）は起こさない。公開 URL を叩かれ続けても、Durable Object のリクエスト枠を使わない。
