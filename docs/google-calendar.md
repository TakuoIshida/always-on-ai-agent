# Google カレンダーの巡回（`src/calendar/`）

- 確かめた日: 2026-12-27（公式ドキュメント）。**実際の Google には接続していない。** テストは `fetch` のモック。
- 巡回のたびにカレンダーを読み、追加・変更・削除された予定だけを受信箱に入れる。変化が無ければ何も入れない。

## 出典

| 略称         | URL                                                                           |
| ------------ | ----------------------------------------------------------------------------- |
| 予定の一覧   | https://developers.google.com/workspace/calendar/api/v3/reference/events/list |
| 予定の項目   | https://developers.google.com/workspace/calendar/api/v3/reference/events      |
| 同期         | https://developers.google.com/workspace/calendar/api/guides/sync              |
| スコープ     | https://developers.google.com/workspace/calendar/api/auth                     |
| OAuth        | https://developers.google.com/identity/protocols/oauth2                       |
| OAuth 更新   | https://developers.google.com/identity/protocols/oauth2/web-server#offline    |
| OAuth 手元用 | https://developers.google.com/identity/protocols/oauth2/native-app            |
| 公開の対象   | https://support.google.com/cloud/answer/15549945                              |
| 始め方       | https://support.google.com/cloud/answer/15544987                              |

## 最初の同意（人が 1 回だけ行う）

Worker は同意の画面も受け口も持たない。手元でリフレッシュトークンを 1 回取り、Secrets に入れる。**この手順は実際には流していない（未確認）。**

1. Google Cloud のコンソールでプロジェクトを作り、Google Calendar API を有効にする。
2. OAuth の同意画面を作る。対象は自分の Google アカウントだけ。
   - **公開ステータスが「テスト」のままだと、リフレッシュトークンは 7 日で失効する**（OAuth: ユーザーの種類が外部で、公開ステータスが Testing のプロジェクト）。「1 週間、止まらずに動く」に届かないので、次のどれかにする。どれにするかは人が決める。
     - 新しく作るなら **Personal mode**（下の「Personal mode」）。7 日の失効の対象外と書かれている。
     - 「本番」に切り替える。
     - 7 日ごとに取り直す。
3. OAuth クライアント ID を「デスクトップ アプリ」で作り、クライアント ID とクライアントの秘密を控える。
4. ブラウザで次の URL を開き、自分のアカウントで同意する（`<CLIENT_ID>` を置き換える）。スコープは読み取りの `calendar.events.readonly` だけ。

   ```
   https://accounts.google.com/o/oauth2/v2/auth?client_id=<CLIENT_ID>&redirect_uri=http%3A%2F%2F127.0.0.1%3A8765&response_type=code&scope=https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fcalendar.events.readonly
   ```

5. ブラウザは `http://127.0.0.1:8765/?code=...` へ移る。待ち受けは無いので表示は失敗するが、アドレス欄の `code` の値を写す。
6. `code` をトークンに替える。応答の `refresh_token` がリフレッシュトークン。

   ```sh
   curl -s https://oauth2.googleapis.com/token \
     -d client_id=<CLIENT_ID> -d client_secret=<CLIENT_SECRET> \
     -d code=<CODE> -d grant_type=authorization_code \
     -d redirect_uri=http://127.0.0.1:8765
   ```

7. Secrets に入れる（値を端末の履歴・ログ・リポジトリに残さない）。

   ```sh
   pnpm exec wrangler secret put GOOGLE_CLIENT_ID
   pnpm exec wrangler secret put GOOGLE_CLIENT_SECRET
   pnpm exec wrangler secret put GOOGLE_REFRESH_TOKEN
   ```

- スコープ: 予定の一覧が受け付けるスコープのうち、指定の 2 つでは `calendar.events.readonly`（すべてのカレンダーの予定を見る）が `calendar.readonly`（カレンダーの一覧・設定も読める）より狭い。`calendar.events.readonly` を使う。`calendar.events.owned.readonly`（自分が持つカレンダーの予定だけ）は、さらに狭い候補。実接続では未確認。
- **上の手順 4〜6 は PKCE を付けていない。** 公式（OAuth 手元用）は、デスクトップ アプリに PKCE（`code_challenge` / `code_verifier`）を勧めている。上は 1 回きりの手作業として書いた簡略な形で、実際には流していない。`docs/setup.md`（別の変更で足す、人が行う手順の文書）ができたら、認可コードの取り方はそちらを正とする。
- リフレッシュトークンは、取り消し・6 か月の未使用・同じクライアントで 100 個を超える発行、でも失効する（OAuth）。

### Personal mode（7 日の失効を避ける選択肢）

2026-12-27 に、公式のヘルプ（公開の対象・始め方）で読んだ範囲。**実際のコンソールでは試していない（未確認）。**

- 作った本人の Google アカウントだけが同意できるアプリの形。ほかのアカウントは `client_user_mismatch` のエラーになる（始め方）。
- OAuth の審査が要らず、ユーザー数の上限と、**テスト ユーザーの 7 日の失効の対象外**と書かれている（公開の対象・始め方）。未確認のアプリの警告画面も出ないと書かれている（始め方）。
- **新しくアプリを設定するときに 1 回だけ選べる。** 選んだあとは「外部」「内部」に変えられない。すでに「外部」「内部」で作ったプロジェクトを Personal に切り替えることもできない（その場合は、プロジェクトを作り直す）。
- 選ぶ場所は、Personal mode の入口のページ（`console.cloud.google.com/auth/overview/personal`）。プロジェクトと、アプリの種類（デスクトップ アプリなど）を選ぶと、OAuth クライアントが一緒に作られる（始め方）。上の手順 2・3 の代わりになる。
- 未確認:
  - `calendar.events.readonly` のスコープを Personal mode で使えるか。ヘルプは、スコープごとの制限を書いていない。
  - Personal mode のリフレッシュトークンが、実際に 7 日を過ぎても使えるか。ヘルプは「7 日の失効の対象外」と書くが、「リフレッシュトークン」という語では書いていない。
  - 6 か月の未使用などの、ほかの失効の条件が同じか。

### リフレッシュトークンが失効したとき

- 公開ステータスが Testing のままなら、同意から 7 日で失効する（Personal mode は対象外と書かれている。上の節）。
- ログの見え方: 巡回のたびに次の行が出て、巡回の記録（`GET /admin/status` の `patrols.failures`）に `calendar` / `CalendarTokenError` が積まれる。受信箱と通知は動き続けるが、予定の変化は入らなくなる。

  ```json
  {
    "event": "calendar",
    "status": "token_failed",
    "reason": "invalid_grant",
    "retryable": false,
    "httpStatus": 400
  }
  ```

- 取り直す: 上の手順 4〜6 をやり直し、`pnpm exec wrangler secret put GOOGLE_REFRESH_TOKEN` で入れ直す（クライアント ID と秘密はそのまま）。次の巡回から戻る。止まっていた間の変化は、控えとの差分として次の巡回でまとめて入る（その間に終わった予定は入らない）。

## 設定

| 名前                      | 置き場所 | 既定      | 内容                                      |
| ------------------------- | -------- | --------- | ----------------------------------------- |
| `GOOGLE_CLIENT_ID`        | Secrets  | —         | OAuth クライアント ID                     |
| `GOOGLE_CLIENT_SECRET`    | Secrets  | —         | OAuth クライアントの秘密                  |
| `GOOGLE_REFRESH_TOKEN`    | Secrets  | —         | 上の手順で取ったリフレッシュトークン      |
| `CALENDAR_ID`             | vars     | `primary` | 読むカレンダー                            |
| `CALENDAR_LOOKAHEAD_DAYS` | vars     | `7`       | 先読みする日数（1〜31。読めなければ失敗） |

Secrets が 3 つ揃うまで、Google を呼ばない（ログ `{"event":"calendar","status":"skipped","reason":"no_credentials"}`。巡回は失敗にしない）。

## 受信箱に入れる出来事

- 種類: `calendar.event_changed`（`CALENDAR_EVENT_CHANGED`）。処理（ハンドラ）は ISH-319 が登録する。
- `dedupeKey`: `<予定の ID>:<updated>:<added|updated|deleted>:g<世代>`。
  - 同じ予定の 2 回目の変更は `updated` が進むので別のキーになる。
  - 世代は、「削除」を入れた巡回のたびに 1 進む番号（`calendar_sync_state.generation`）。一覧から消えて「削除」になった予定が、同じ `updated` のまま戻ると、新しい世代の「追加」として入る。
  - 世代は投入と同じトランザクションで進む。途中で落ちた巡回のやり直しは同じキーになり、二重にならない。
- payload（`CalendarEventChangedPayload`）:

  ```json
  {
    "change": "added",
    "eventId": "…",
    "title": "…",
    "start": "2027-01-20T08:30:00+09:00",
    "end": "2027-01-20T09:30:00+09:00",
    "allDay": false,
    "updated": "2027-01-10T01:00:00.000Z"
  }
  ```

  - 時刻のある予定は、Google が返したずれ付きの日時をそのまま入れる。終日の予定は日付だけ（`YYYY-MM-DD`）で、`end` は終わる日の翌日。
  - `deleted` は、最後に見えていた `title` / `start` / `end` / `updated`。
  - 繰り返しの予定は、Google が展開した各回が別の `eventId` になる。
  - 予定名の無い予定は `title` が空文字。
  - `title` は外から来る文字列。データとして扱う。

## 取得する項目

要求に `fields` を付け、次だけを取る。説明・参加者・場所・会議の URL・作成者は Google から返ってこない。

```
timeZone,nextPageToken,items(id,status,summary,updated,start(date,dateTime),end(date,dateTime))
```

- 保存するのは、予定の ID・予定名・始まり・終わり・終日かどうか・更新日時（`calendar_events`）。
- `timeZone` はカレンダーのタイムゾーン。終日の予定が終わったかを数えるのに使う（保存しない）。

## 差分の取り方

**期間を決めて毎回取り、手元の控え（`calendar_events`）と比べる。** 同期トークンは使わない。

- 同期トークンは `timeMin` / `timeMax` と一緒に使えない（予定の一覧）。期間を絞れないと、過去の予定の変化も届き、最初の同期ですべての予定を読むことになる。トークンの失効（410）のやり直しも要る。
- 期間は「いま 〜 いま + 先読みの日数」。`timeMin` は予定の終わり、`timeMax` は予定の始まりに効く（予定の一覧）。終わった予定は返らないので、過去の予定の変化は入らない。
- `singleEvents=true` で、繰り返しの予定を各回に展開する。1 回だけの変更・取り消しは、その回だけの変化になる。
- `orderBy=startTime` で、始まりの早い順に読む（`singleEvents=true` のときだけ使える。予定の一覧）。ページ数の上限で止めたとき、読めないのは期間のうしろ側の予定に決まる。
- `showDeleted=false`。取り消し済み（`cancelled`）が返ってきても、見えていない予定として扱う。

| 控え | 今回の取得                                      | 扱い                                               |
| ---- | ----------------------------------------------- | -------------------------------------------------- |
| 無い | ある                                            | `added`                                            |
| ある | ある。予定名・日時が違う                        | `updated`                                          |
| ある | ある。予定名・日時は同じで `updated` だけ進んだ | 出来事にしない（控えの `updated` だけ進める）      |
| ある | 無い。終わりが `timeMin` 以前                   | 出来事にしない（期間から外れただけ。控えから外す） |
| ある | 無い。始まりが `timeMax` 以後                   | 出来事にしない（控えに残す。先読みを減らしたとき） |
| ある | 無い。期間内のはず                              | `deleted`                                          |

- `updated` だけ進むのは、取得していない項目（説明・参加者など）が変わったとき。LLM に渡す内容が同じなので、呼ばない。
- 時刻のある予定の日時は、瞬間で比べる。カレンダーのタイムゾーンを変えると同じ瞬間が別のずれで返るが、「変更」にしない（控えの表記だけ新しくする）。終日の予定は日付の文字列で比べる。
- 予定が先読みの期間より先へ動かされたときは `deleted` になり、期間に入ったときに `added` になる。
- 終日の予定の始まり・終わりは、カレンダーのタイムゾーンの 0 時で数える。

### やり直しと並行

- 受信箱への投入と控えの更新は、1 つのトランザクション。途中で落ちたら両方とも元のままで、次の巡回がやり直す。
- 控えを読んでから書き終えるまで `await` が無い。並行する 2 本の巡回は、片方が書き終えてからもう片方が比べるので、同じ変化を 2 回入れない。
- 巡回の開始時刻を `calendar_sync_state` に残す。先に始まった巡回があとから古い取得結果を持ってきたら、何もしない（ログ `status: "stale"`）。
- 受信箱は同じ `(type, dedupeKey)` を入れない。控えが失われても二重にならない。
  - 止まるのは、世代 0 の「追加」で入っていた予定だけ。「変更」で入った版と、世代が進んでから入った予定は、「追加」がもう 1 件入る。`CALENDAR_ID` を同じカレンダーの別の書き方に変えたときも同じ（控えと世代は、カレンダーの ID ごとに持つ）。入り直した「追加」は、判定の処理が同じ版の有効な判定を据え置くので、判定し直しにも通知の重複にもならない（README の「受信箱の処理」）。

## アクセストークン

- **巡回のたびにリフレッシュトークンから取り直し、メモリ（関数の変数）にだけ置く。SQLite に保存しない。**
  - Agent は巡回が終わると 70〜140 秒で退避されるので、メモリに持ち越しても次の巡回（15 分後）には残らない。
  - 取り直しは 1 日 96 回、サブリクエスト 1 回ずつ。保存すれば減らせるが、資格情報を SQLite に置くことになる。
  - 期限切れの判定が要らない。
- トークン・クライアントの秘密・`Authorization` ヘッダは、ログ・例外・受信箱・LLM に出さない。Google の応答の本文もログに出さない。

## ログと失敗

巡回ごとに 1 行。件数・状態・失敗の種類だけを出す（予定名・予定の ID は出さない）。

```json
{
  "event": "calendar",
  "status": "ok",
  "fetched": 12,
  "unreadable": 0,
  "pages": 1,
  "added": 1,
  "updated": 0,
  "deleted": 0,
  "pruned": 0,
  "duplicates": 0,
  "rowsWritten": 2,
  "durationMs": 300
}
```

| `status`       | 意味                                                         | 巡回                          |
| -------------- | ------------------------------------------------------------ | ----------------------------- |
| `ok`           | 取得して比べた                                               | 成功                          |
| `truncated`    | ページ数の上限で止めた。追加・変更だけ入れ、削除は検出しない | 失敗 `CalendarTruncatedError` |
| `stale`        | より新しい巡回が先に反映していた                             | 成功                          |
| `skipped`      | Secrets が無い                                               | 成功                          |
| `config_error` | `CALENDAR_LOOKAHEAD_DAYS` が読めない                         | 失敗 `CalendarConfigError`    |
| `token_failed` | アクセストークンを取れない                                   | 失敗 `CalendarTokenError`     |
| `fetch_failed` | 予定の一覧を取れない                                         | 失敗 `CalendarFetchError`     |

- `truncated` を失敗にする理由: 読めた分は受信箱に入るが、削除を検出できず、期間のうしろ側の予定も見えていない。成功のままだと、続いても巡回の記録（`/admin/status` の成功率・失敗の内訳）に出ず、気づけない。出たら `CALENDAR_LOOKAHEAD_DAYS` を減らす。
- 時間の上限は、トークンの取得と一覧の取得の合計で 8 秒。SDK は巡回が 30 秒を超えると同じ巡回をもう 1 本始める。後ろの受信箱が 20 秒まで新しい出来事を始めるので、8 + 20 = 28 秒に収める。超えたら、その巡回では何も入れず、次の巡回でやり直す。応答の本文を読んでいる途中で切れても `timeout` になる。

失敗の行には `reason`・`retryable`・`httpStatus` が付く。失敗しても巡回のほかの処理は続き、次の巡回でやり直す。

| `reason`              | `retryable`           | 意味                                                 |
| --------------------- | --------------------- | ---------------------------------------------------- |
| `invalid_grant`       | false                 | リフレッシュトークンが失効・取り消し。同意をやり直す |
| `invalid_client`      | false                 | クライアント ID か秘密が違う。Secrets を直す         |
| `http_error`          | 408・429・5xx は true | そのほかの HTTP エラー                               |
| `network` / `timeout` | true                  | 接続できない / 8 秒で時間切れ                        |
| `invalid_response`    | false                 | 応答の形が違う                                       |

## 無料枠

- **サブリクエスト**: トークン 1 回 + 予定の一覧 4 ページまで = **5 回/巡回**。同じ巡回で受信箱が LLM を呼ぶ分（20 件 × 提供元 2 つ = 40 回まで）と、送信箱が ntfy を呼ぶ分（1 日 3 件まで = 3 回）を合わせて 5 + 40 + 3 = 48 回で、上限 50 回に収まる。
- 1 ページ 250 件 × 4 ページ = 1,000 件まで。超えたら `truncated`（失敗として残る）。
- **書き込み行数**（上限 10 万行/日）:
  - 変化の無い巡回: 状態の 1 行。96 回で 96 行/日。
  - 変化 1 件: 控え 1 行 + 受信箱へ入れる 4 行 + 受信箱の処理 3 行 = 8 行。
  - 最初の巡回で上限の 1,000 件がすべて「追加」になっても 8,000 行（枠の 8 %）。受信箱は 1 回 20 件ずつ処理する。
  - 控えの行数は実測（テストで 510 件の追加に 511 行）。受信箱の行数は README の実測。
- 読み取りは、巡回ごとに控えの全行（期間内の予定の数）。

## 未確認

- 実際の Google での動き全般（同意の手順、スコープ、応答の形、ページ分け）。
- 終日の予定を Google が `timeMin` と比べるときのタイムゾーン。カレンダーのタイムゾーンと仮定している。違うと、終日の予定が終わる前後の 1 回の巡回で、`deleted` が余分に 1 件入りうる。
- 予定の種類（誕生日・勤務場所・不在など）も返る。絞っていない。
