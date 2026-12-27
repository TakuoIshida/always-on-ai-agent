# 人の作業の手順（アカウントの用意から 1 週間の試運転まで）

上から順に進めると、試運転を始められる。済んだ項目は `- [ ]` に印を付ける。

- 確かめた日: 2026-12-27（公式文書と、このリポジトリのコード）。
- **この手順は、実際には 1 度も流していない。** 外部の画面の名前は公式文書の記載で、画面そのものは開いていない。確かめられなかった点は本文に「未確認」と書き、末尾の「[未確認の一覧](#未確認の一覧)」にまとめた。
- 違っていた箇所は、この文書を直す。

## 0. 全体の流れ

| 章  | 内容                          | 目安                   |
| --- | ----------------------------- | ---------------------- |
| 1   | Google の OAuth               | 30〜40 分              |
| 2   | ntfy                          | 10 分                  |
| 3   | OpenRouter の API キー        | 10 分                  |
| 4   | Secrets と変数の登録          | 15 分                  |
| 5   | デプロイ                      | 15 分                  |
| 6   | デプロイ後の確認              | 30 分 + 通知の待ち時間 |
| 7   | モデルの比較と決定            | 30〜60 分              |
| 8   | 指示の登録                    | 5 分                   |
| 9   | 1 週間の試運転                | 毎日 5 分 × 8 日       |
| 10  | 止め方・戻し方・困ったとき    | 要るときに読む         |
| 11  | GitHub（CI と main の決まり） | 読むだけ               |

所要時間は見積もり（未実測）。1〜6 章は続けて半日で終わる想定。

### 用意するもの

アカウント:

- [ ] Google アカウント（巡回するカレンダーの持ち主）
- [ ] Cloudflare アカウント（Workers Free プラン。支払いの登録はしない）
- [ ] OpenRouter アカウント（3 章で作る。課金の設定をしない）
- ntfy はアカウント不要

端末と道具:

- [ ] Android の端末（ntfy のアプリを入れる）
- [ ] 手元の PC: Node.js 24 以上、pnpm 10、`curl`、`jq`、`openssl`
- [ ] このリポジトリの clone。ルートで `pnpm install --frozen-lockfile` を流してある
- [ ] パスワード管理アプリ（`ADMIN_TOKEN` とトピック名の控えを置く）

### この文書の決まり

- **コマンドはリポジトリのルートで流す。**
- **1〜5 章は、同じ端末（シェル）のまま進める。** 値をシェルの変数に置いて次の章で使う。端末を閉じたら、変数は消える（入れ直し方は各章に書く）。
- 対象のシェルは macOS の zsh。bash でも、1 行ずつ流せば動く。
- 値は `read` で入力し、コマンドの行に直接書かない（シェルの履歴に残さない）。
- **`read` のある行は、1 行ずつ流す。** 次の行とまとめて貼ると、シェルによっては `read` が次の行を値として飲み込み、そのあと入力した秘密の値がコマンドとして実行されて、画面と履歴に残る。この文書は、`read` の行を 1 行だけのコードブロックに分けてある。プロンプトが出て、値を入れ終えてから、次のブロックへ進む。
- curl の例は `$BASE_URL`（デプロイ先の URL。5 章で決まる）と `$ADMIN_TOKEN`（4 章で作る）を使う。

  端末を開き直したときは、入れ直す。値はパスワード管理アプリから貼る。

  ```sh
  printf 'BASE_URL: '; read -r BASE_URL
  ```

  ```sh
  printf 'ADMIN_TOKEN: '; read -rs ADMIN_TOKEN; echo
  ```

## 1. Google の OAuth

Linear: ISH-312

Worker は同意の画面を持たない。手元でリフレッシュトークンを 1 回取り、4 章で Secrets に入れる。もとの手順と仕組みは [google-calendar.md](google-calendar.md)。

### 1-1. 対象（Audience）を決める

リフレッシュトークンの寿命が、ここで決まる。公式の記載（[OAuth 2.0](https://developers.google.com/identity/protocols/oauth2)・[Manage App Audience](https://support.google.com/cloud/answer/15549945)・[Get started with the Google Auth Platform](https://support.google.com/cloud/answer/15544987)）:

| 選び方                      | リフレッシュトークン              | 同意のときの警告                 | 注意                                                                          |
| --------------------------- | --------------------------------- | -------------------------------- | ----------------------------------------------------------------------------- |
| **Personal mode**（勧める） | 7 日の失効の対象外                | 「未確認のアプリ」の画面は出ない | 作ったアカウントだけが同意できる。あとから External / Internal に変えられない |
| External + In production    | 7 日の失効は Testing だけの決まり | 未確認のアプリの警告が出る       | 審査を出さないと、警告が出たまま。新しい利用者は累計 100 人まで               |
| External + Testing          | **同意から 7 日で失効**           | 未確認のアプリの警告が出る       | 7 日ごとに 1-4〜1-5 をやり直す。1 週間の試運転（9 章）の途中で切れる          |

- 個人の利用で、巡回するカレンダーの持ち主が自分だけなら、**Personal mode** を選ぶ。公式の記載では、審査が要らず、7 日の失効も警告も無い。
- Personal mode を選べないとき（画面に出ない・エラーになる）は、External で作り、Audience の画面の「Publish app」で In production にする。公式の記載は「未確認のアプリの画面を出したあと、新しい利用者は累計 100 人まで」。自分 1 人なら、この上限には当たらない。警告の画面を自分で先へ進められるかは未確認。
- Google Workspace の組織のアカウントでは、管理者の設定が要ることがある（公式の記載。中身は未確認）。
- 未確認: Personal mode の実際の画面。スコープ `calendar.events.readonly` の区分（sensitive かどうか。[スコープの一覧](https://developers.google.com/workspace/calendar/api/auth)に区分の記載を見つけられなかった）。In production で審査を出さないままのとき、リフレッシュトークンが長く使えること（公式は「7 日は Testing」と書くだけで、In production の寿命を明記していない）。

### 1-2. プロジェクトと OAuth クライアントを作る

Personal mode の場合（[手順の出典](https://support.google.com/cloud/answer/15544987)）:

- [ ] 巡回するカレンダーの Google アカウントで、<https://console.cloud.google.com/auth/overview/personal>（Personal mode onboarding page）を開く。
- [ ] プロジェクト: 初めてなら自動で作られる（既定の名前は `personal-mode-app`）。既にあれば「Personal mode project」で選ぶか「Create a new project」。
- [ ] Application type で **Desktop app** を選ぶ。
- [ ] 利用規約のチェックを入れ、「Continue」を押す。
- [ ] 「OAuth client created」のダイアログに Client ID と Client secret が出る。**Client secret は、このダイアログを閉じると二度と表示されない。** 閉じる前に 1-4 の最初の `read` まで進めるか、パスワード管理アプリに控える。

External の場合（[手順の出典](https://developers.google.com/workspace/guides/configure-oauth-consent)）:

- [ ] Google Cloud のコンソールでプロジェクトを作る。
- [ ] Menu > Google Auth platform > Branding を開き、「Get Started」を押す。
- [ ] App Information: App name と User support email を入れて「Next」。
- [ ] Audience: **External** を選んで「Next」。
- [ ] Contact Information: メールアドレスを入れて「Next」。
- [ ] Finish: 規約のチェックを入れ、「Continue」→「Create」。
- [ ] Audience を開き、「Publish app」を押す（In production にする）。Testing のままにするなら、Test users の「Add users」で自分のアドレスを足す。
- [ ] Clients を開き、「Create client」→ Application type は **Desktop app** → 名前を入れて「Create」。Client ID と Client secret を控える（secret は作成時にしか見られない）。

期待する結果: Client ID（`….apps.googleusercontent.com` の形）と Client secret が手元にある。

- リダイレクト URI: Desktop app のクライアントは、コンソールでの登録が要らない（公式: デスクトップ アプリの作成に追加の情報は要らない）。1-4 では `http://127.0.0.1:8765` を使う。任意のポートがそのまま通るかは未確認。`redirect_uri_mismatch` が出たら、この文書を直す。

### 1-3. Calendar API を有効にし、スコープを確かめる

- [ ] 1-2 のプロジェクトを選んだ状態で、Menu > APIs & Services > Library を開き、「Google Calendar API」を検索して「Enable」を押す（画面の道筋は未確認）。
- [ ] External の場合: Google Auth platform > Data Access > 「Add or Remove Scopes」で `https://www.googleapis.com/auth/calendar.events.readonly` を選び、「Save」。Personal mode でこの登録が要るかは未確認（画面にあれば同じように足す）。

期待する結果: API の一覧に Google Calendar API が「有効」で出る。

- 使うスコープは `calendar.events.readonly`（すべてのカレンダーの予定を見る）だけ。書き込みの権限は取らない。
- コードはスコープを指定しない（リフレッシュトークンに付いた権限で `events.list` を呼ぶ。`src/calendar/google.ts`）。スコープは 1-4 の同意の URL で決まる。

### 1-4. 同意して、認可コードを取る

PKCE を付ける（公式: デスクトップ アプリは常に PKCE を使う。[出典](https://developers.google.com/identity/protocols/oauth2/native-app)）。

- [ ] クライアントの値を変数に入れる（1 行ずつ）。

  ```sh
  printf 'GOOGLE_CLIENT_ID: '; read -r GOOGLE_CLIENT_ID
  ```

  ```sh
  printf 'GOOGLE_CLIENT_SECRET: '; read -rs GOOGLE_CLIENT_SECRET; echo
  ```

- [ ] 同意の URL を作る。

  ```sh
  CODE_VERIFIER=$(openssl rand -hex 32)
  CODE_CHALLENGE=$(printf '%s' "$CODE_VERIFIER" | openssl dgst -sha256 -binary | openssl base64 -A | tr '+/' '-_' | tr -d '=')
  echo "https://accounts.google.com/o/oauth2/v2/auth?client_id=${GOOGLE_CLIENT_ID}&redirect_uri=http%3A%2F%2F127.0.0.1%3A8765&response_type=code&scope=https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fcalendar.events.readonly&code_challenge=${CODE_CHALLENGE}&code_challenge_method=S256"
  ```

- [ ] 出た URL をブラウザで開き、巡回するカレンダーのアカウントで同意する。
  - 期待する結果: 同意の画面に、求める権限として「カレンダーの予定の表示」に当たる 1 項目だけが出る（文言は未確認）。
  - External の場合は「このアプリは Google で確認されていません」に当たる警告が出る。詳細から先へ進む（文言は未確認）。
- [ ] 同意すると、ブラウザは `http://127.0.0.1:8765/?code=…&scope=…` へ移る。待ち受けは無いので「接続できません」の表示になる。これで正しい。
- [ ] アドレス欄の `code=` から次の `&` の手前までを写す（`%2F` などは、そのまま写す）。

### 1-5. リフレッシュトークンに替える

- [ ] 認可コードは 1 回しか使えず、すぐ切れる。写したら、まず変数に入れる。

  ```sh
  printf 'code: '; read -r CODE
  ```

- [ ] 続けて、トークンに替える。

  ```sh
  TOKEN_RESPONSE=$(curl -sS https://oauth2.googleapis.com/token \
    -d "code=$CODE" \
    -d grant_type=authorization_code \
    --data-urlencode "client_id=$GOOGLE_CLIENT_ID" \
    --data-urlencode "client_secret=$GOOGLE_CLIENT_SECRET" \
    --data-urlencode "code_verifier=$CODE_VERIFIER" \
    --data-urlencode "redirect_uri=http://127.0.0.1:8765")
  GOOGLE_REFRESH_TOKEN=$(printf '%s' "$TOKEN_RESPONSE" | jq -r '.refresh_token // empty')
  # トークンは表示しない。取れたかと、付いた権限だけを見る。
  printf '%s' "$TOKEN_RESPONSE" | jq '{has_refresh_token: (.refresh_token != null), scope, error, error_description}'
  unset TOKEN_RESPONSE CODE CODE_VERIFIER CODE_CHALLENGE
  ```

期待する結果:

```json
{
  "has_refresh_token": true,
  "scope": "https://www.googleapis.com/auth/calendar.events.readonly",
  "error": null,
  "error_description": null
}
```

- `error` が `invalid_grant`: 認可コードが切れたか、写し間違い。1-4 の URL を作るところからやり直す（`CODE_VERIFIER` も作り直す）。
- `error` が `redirect_uri_mismatch`: リダイレクト URI が合わない。1-2 の注を見る。
- `has_refresh_token` が `false`: 公式は「デスクトップ アプリには常にリフレッシュトークンを返す」と書く。返らないときの直し方は未確認（同意の URL に `&access_type=offline&prompt=consent` を足して試す）。
- `$GOOGLE_CLIENT_ID`・`$GOOGLE_CLIENT_SECRET`・`$GOOGLE_REFRESH_TOKEN` は 4 章で使う。端末を閉じない。

リフレッシュトークンが失効する場合（公式）: 取り消し、6 か月の未使用、同じクライアントとアカウントで 100 個を超える発行（古いものから無効）、Testing の 7 日。失効したときは 10 章。

## 2. ntfy

Linear: ISH-312

通知は ntfy（`https://ntfy.sh`。`wrangler.jsonc` の `NTFY_SERVER_URL`）に送る。**トピック名を知っている人は、通知を読めて、送れもする**（公式: トピック名はパスワードと同じ。[出典](https://docs.ntfy.sh/publish/)）。通知の文面は固定で、予定名・時刻を含まない（`src/outbox/messages.ts`）。

### 2-1. トピック名を決める

- [ ] 乱数で作る。使える文字は英数字・`_`・`-`、64 文字まで（公式）。32 文字の 16 進（128 ビット）にする。

  ```sh
  NTFY_TOPIC=$(openssl rand -hex 16)
  ```

- [ ] パスワード管理アプリに控える（Android で貼るため）。チャット・メモ・リポジトリに書かない。

### 2-2. Android で購読する

- [ ] ntfy のアプリを Google Play か F-Droid から入れる（[出典](https://docs.ntfy.sh/subscribe/phone/)）。
- [ ] アプリを開き、トピックを足す。トピック名を貼り、「Subscribe」を押す。サーバーは既定（ntfy.sh）のまま。足すボタンの見た目は未確認。
- [ ] 通知の許可を求められたら、許可する。

期待する結果: アプリの一覧に、そのトピックが出る。

- Google Play 版は、ntfy.sh の通知を Firebase 経由で受ける。遅れるときは、トピックの設定で「Instant delivery」を有効にする（常駐の通知が出る。公式）。

### 2-3. 試しの通知を送る

- [ ] 手元から送る（トピック名は変数から渡す）。

  ```sh
  curl -sS -d "test" "https://ntfy.sh/$NTFY_TOPIC" | jq '{event, message}'
  ```

期待する結果: 端末に「test」の通知が届く。応答は `{"event":"message","message":"test"}` の想定（応答の形は未確認）。

- 届かないとき: アプリのトピックを開き、メニューの「Send test notification」で端末の側を確かめる（公式）。
- `$NTFY_TOPIC` は 4 章で使う。

## 3. OpenRouter の API キー

OpenRouter は、Workers AI が失敗したときの切り替え先。無料のモデル（`wrangler.jsonc` の `LLM_OPENROUTER_MODEL`。既定は `google/gemma-4-26b-a4b-it:free`）だけを使う。

- 入れない選択もできる。`OPENROUTER_API_KEY` を登録しなければ、OpenRouter には何も送られない（`not_configured`）。そのときは 3 章を飛ばす。

手順（[出典](https://openrouter.ai/docs/api/reference/authentication)）:

- [ ] <https://openrouter.ai> でアカウントを作る。**クレジットを買わない。支払い方法を登録しない。**
- [ ] <https://openrouter.ai/keys> で API キーを作る。名前を付け、credit limit を選べる（0 にできるかは未確認）。
- [ ] 表示されたキーを、その場で変数に入れる（画面を閉じると、再表示できない想定。未確認）。

  ```sh
  printf 'OPENROUTER_API_KEY: '; read -rs OPENROUTER_API_KEY; echo
  ```

- [ ] 無料枠の残りを確かめる（[出典](https://openrouter.ai/docs/api/reference/limits)）。

  ```sh
  curl -sS https://openrouter.ai/api/v1/key -H "Authorization: Bearer $OPENROUTER_API_KEY" \
    | jq '.data.free_model_daily_requests'
  ```

期待する結果: `used`・`limit`・`remaining` が返り、`limit` が 50（応答の入れ物 `.data` の形は未確認。空なら `jq .` で全体を見る）。

- 無料のモデルは 20 回/分、50 回/日（クレジットを累計 10 以上買うと 1,000 回/日。買わない）。
- [ ] 既定のモデルが `data_collection: "deny"` で使えるかを、[llm.md の「確認手順」](llm.md#確認手順キーを持つ人が流す架空の入力だけを使う)の curl で 1 回確かめる（枠を 1 回使う）。
  - `choices[0].message.content` が返る: 使える。
  - 404 / 503: `deny` では使えない。llm.md の指示どおり、ほかの無料モデルに替えるか、`LLM_PROVIDERS` を `"workers-ai"` にする。
- 未確認: OpenRouter の設定画面（プライバシーの設定）が無料モデルの利用に影響するか。

## 4. Secrets と変数の登録

**リポジトリは公開。秘密の値をコミットしない。**

- Secrets は `wrangler secret put` で Cloudflare に入れる。`wrangler.jsonc`・README・`docs/`・コミットメッセージ・PR に、キー・トークン・トピック名の実値を書かない。
- 手元で `pnpm dev` を使うときだけ、`.dev.vars.example` を `.dev.vars` に写して値を入れる（`.dev.vars` は `.gitignore` 済み）。
- コミットの前に `git diff --staged` を読む。

### 4-1. wrangler でログインする

- [ ] ブラウザが開くので、Cloudflare のアカウントで許可する。

  ```sh
  pnpm exec wrangler login
  pnpm exec wrangler whoami
  ```

期待する結果: `whoami` に、自分のメールアドレスとアカウントが出る。

- 環境変数 `CLOUDFLARE_API_TOKEN` があると、wrangler はログインよりそれを優先する（[出典](https://developers.cloudflare.com/workers/wrangler/commands/general/)）。7 章で使うので、ここでは `unset CLOUDFLARE_API_TOKEN` しておく。

### 4-2. Secrets を 1 つずつ入れる

名前は `.dev.vars.example` と同じ 7 つ。`wrangler secret put` は、値を標準入力から受け取れる。入れると、新しい版が作られてすぐデプロイされる（[出典](https://developers.cloudflare.com/workers/configuration/secrets/)）。

- **最初の 1 回は、Worker がまだ無い。** wrangler 4.177.0 のソースを読んだ範囲では、空の Worker を作ってから Secret を入れる。値をパイプで渡すと、作るかの確認は自動で yes になる。パイプ無しなら尋ねられるので、作る。公式文書に記載は無く、実際には流していない。エラーで進めないときは、先に 5-2 の `pnpm run deploy` を流し、ここへ戻る。Secrets が無いままデプロイしても、何も外へ出ない（管理用の受け口はすべて拒み、Agent は 5-4 まで動かない）。
- **空の標準入力は、空の値のまま登録される**（同じくソースを読んだ範囲）。変数が空のままパイプで渡すと、空の Secret になる。下のとおり、流す前に変数を確かめる。

| 名前                   | 値の出どころ                    | 無いときの動き                             |
| ---------------------- | ------------------------------- | ------------------------------------------ |
| `GOOGLE_CLIENT_ID`     | 1-2                             | 3 つ揃うまで Google を呼ばない             |
| `GOOGLE_CLIENT_SECRET` | 1-2                             | 同上                                       |
| `GOOGLE_REFRESH_TOKEN` | 1-5                             | 同上                                       |
| `NTFY_TOPIC`           | 2-1                             | 通知を送らず、送信箱に貯めたまま           |
| `OPENROUTER_API_KEY`   | 3 章（入れなくてもよい）        | OpenRouter を呼ばない                      |
| `ADMIN_TOKEN`          | ここで作る乱数                  | `/admin/*` をすべて拒む（401）             |
| `APPROVAL_SIGNING_KEY` | ここで作る乱数。**32 文字以上** | 通知にボタンを付けず、`/approval/*` を拒む |

- [ ] 1〜3 章の値を入れる（同じ端末の変数から）。

  ```sh
  printf '%s' "$GOOGLE_CLIENT_ID"     | pnpm exec wrangler secret put GOOGLE_CLIENT_ID
  printf '%s' "$GOOGLE_CLIENT_SECRET" | pnpm exec wrangler secret put GOOGLE_CLIENT_SECRET
  printf '%s' "$GOOGLE_REFRESH_TOKEN" | pnpm exec wrangler secret put GOOGLE_REFRESH_TOKEN
  printf '%s' "$NTFY_TOPIC"           | pnpm exec wrangler secret put NTFY_TOPIC
  printf '%s' "$OPENROUTER_API_KEY"   | pnpm exec wrangler secret put OPENROUTER_API_KEY
  ```

  - 変数が消えていたら、パイプを付けずに `pnpm exec wrangler secret put <名前>` を流し、尋ねられたところに貼る。
  - 空の変数のまま流すと、空の値が入る。流す前に `[ -n "$NTFY_TOPIC" ] && echo ok` のように確かめる。

- [ ] `ADMIN_TOKEN` を作って入れる。64 文字の 16 進。空白を含めない（`Authorization: Bearer` の値は空白で切れる。`src/admin/auth.ts`）。

  ```sh
  ADMIN_TOKEN=$(openssl rand -hex 32)
  printf '%s' "$ADMIN_TOKEN" | pnpm exec wrangler secret put ADMIN_TOKEN
  ```

  - [ ] 値をパスワード管理アプリに控える（管理用の受け口を呼ぶたびに使う）。画面に出すなら `printf '%s\n' "$ADMIN_TOKEN"`。出したあと、端末の表示を消す。

- [ ] `APPROVAL_SIGNING_KEY` を作って入れる。64 文字。32 文字より短い鍵は、未設定として扱われる（`src/approval/signature.ts` の `MIN_SIGNING_KEY_LENGTH`）。手元に控えなくてよい。

  ```sh
  openssl rand -base64 48 | tr -d '\n' | pnpm exec wrangler secret put APPROVAL_SIGNING_KEY
  ```

- [ ] 入ったことを確かめる（値は出ない）。

  ```sh
  pnpm exec wrangler secret list
  ```

期待する結果: 入れた名前が 7 つ（OpenRouter を入れなければ 6 つ）並ぶ。

- [ ] 使い終えた変数を消す（`ADMIN_TOKEN` は残す）。

  ```sh
  unset GOOGLE_CLIENT_ID GOOGLE_CLIENT_SECRET GOOGLE_REFRESH_TOKEN NTFY_TOPIC OPENROUTER_API_KEY
  ```

### 4-3. 変数（`wrangler.jsonc` の `vars`）

秘密でない設定。変えたら `pnpm typecheck` を流し、デプロイし直す。

| 名前                       | 既定                             | 決め方                                                                                                            |
| -------------------------- | -------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `PUBLIC_BASE_URL`          | 空                               | **5-3 で入れる。** この Worker の公開 URL の土台。`https://` だけ。パス・クエリを付けない。空ならボタンが付かない |
| `CALENDAR_ID`              | `primary`                        | 巡回するカレンダー。同意したアカウントのメインのカレンダーなら、そのまま                                          |
| `CALENDAR_LOOKAHEAD_DAYS`  | `7`                              | 先読みする日数（1〜31）。まず既定のまま                                                                           |
| `REMINDER_EVENING_HOUR`    | `18`                             | 「前日の夕方」の時（日本時間。7〜21）                                                                             |
| `NTFY_SERVER_URL`          | `https://ntfy.sh`                | そのまま                                                                                                          |
| `LLM_PROVIDERS`            | `workers-ai,openrouter`          | OpenRouter に何も送らないなら `workers-ai`                                                                        |
| `LLM_WORKERS_AI_MODEL`     | `@cf/google/gemma-4-26b-a4b-it`  | 7 章で決める                                                                                                      |
| `LLM_OPENROUTER_MODEL`     | `google/gemma-4-26b-a4b-it:free` | 3 章の確認で使えなければ替える                                                                                    |
| `LLM_TIMEOUT_SECONDS`      | `30`                             | そのまま                                                                                                          |
| `LLM_OPENROUTER_REASONING` | `omit`                           | そのまま（[llm.md](llm.md) の確認が済むまで）                                                                     |

- [ ] 既定から変えるものが無いかを見る（`PUBLIC_BASE_URL` は 5-3）。

## 5. デプロイ

デプロイは、手元から人が流す（CD は無い）。

### 5-1. 検査を通す

- [ ] `pnpm exec wrangler whoami` でログイン済みを確かめる（まだなら 4-1）。
- [ ] 検査を流す。

  ```sh
  pnpm check
  pnpm build
  ```

期待する結果: `pnpm check` は型検査・lint・整形・テストがすべて通る。`pnpm build`（`wrangler deploy --dry-run`。`pnpm deploy:dry-run` も同じ）は、binding の一覧のあと `--dry-run: exiting now.` で終わる。

### 5-2. 1 回目のデプロイ（URL を知る）

- [ ] デプロイする（`pnpm deploy` は pnpm 自身のコマンドなので、`run` を付ける）。

  ```sh
  pnpm run deploy
  ```

期待する結果: 出力の終わりに、デプロイ先の URL が出る。形は `https://always-on-ai-agent.<アカウントのサブドメイン>.workers.dev`（[出典](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/)。出力の文言は未確認）。

- workers.dev のサブドメインをまだ決めていないアカウントでは、ここで決めるよう求められる想定（未確認）。あとから見る場所は、ダッシュボードの Workers & Pages の「Your subdomain」。
- [ ] URL を変数に入れる（末尾の `/` は付けない）。パスワード管理アプリにも控える。

  ```sh
  printf 'BASE_URL: '; read -r BASE_URL
  ```

- [ ] 応答を確かめる。

  ```sh
  curl -sS "$BASE_URL/health"
  ```

期待する結果: `{"ok":true}`。

### 5-3. `PUBLIC_BASE_URL` を入れて、デプロイし直す

通知のボタン（詳細を見る・承認・却下）の行き先になる。空のままだと、通知は届くがボタンが付かない。

入れ方は 2 つ。どちらかに決める。

- **A. `wrangler.jsonc` に書く**（勧める。入れ忘れが起きない）
  - [ ] `wrangler.jsonc` の `"PUBLIC_BASE_URL": ""` に、5-2 の URL を入れる。
  - [ ] `pnpm typecheck && pnpm run deploy`
  - この変更をコミットすると、公開リポジトリに URL が載る。URL は秘密ではない（`/admin/*` はトークン、`/approval/*` は署名が要る。`/health` は固定の応答）が、アカウントのサブドメインが分かる。載せたくなければ、コミットせずに手元の変更のまま持つ。コミットするなら、main へは PR で入れる（11 章）。
- **B. デプロイのたびに `--var` で渡す**（リポジトリに URL を残さない）
  - [ ] `pnpm exec wrangler deploy --var "PUBLIC_BASE_URL:$BASE_URL"`
  - `--var` は `wrangler.jsonc` の `vars` より優先される（公式）。`--dry-run` では通ることを確かめた。**付け忘れてデプロイすると、空に戻り、ボタンが消える。**

期待する結果: デプロイの出力の binding の一覧に `env.PUBLIC_BASE_URL` が出る。

### 5-4. Agent を 1 回起こす

デプロイしただけでは、Agent（Durable Object）は動いていない。1 回起こすと、マイグレーションと巡回の予約が行われ、以降は 15 分ごとに自分で起きる。

- **指示（8 章）を持たせるなら、起こす前に 8 章を先に済ませる。** 起こすと、次の巡回（最長 15 分後）で先 7 日分の予定が判定される。済んだ判定は、あとから指示を書いてもやり直さない。`PUT /admin/instructions` は起こす前でも通る（この要求も Agent を起こす。`src/admin/routes.ts`）。起こした直後に書いても、最初の巡回より前なら間に合う。
- [ ] 起こす。

  ```sh
  curl -sS -X POST -H "Authorization: Bearer $ADMIN_TOKEN" "$BASE_URL/admin/wake"
  ```

期待する結果: `{"ok":true}`。

- `{"error":"unauthorized"}`（401）: 10 章の「401 のとき」。
- `{"error":"internal"}`（500）: Agent の起動に失敗している。`pnpm exec wrangler tail` を流したまま、もう 1 回呼んで例外を見る。

## 6. デプロイ後の確認

管理用の受け口の一覧（`src/admin/routes.ts`・`src/runlog/admin.ts`・`src/memory/admin.ts`）:

| 受け口                      | 動き                                         |
| --------------------------- | -------------------------------------------- |
| `GET /health`               | 認証なし。`{"ok":true}`                      |
| `POST /admin/wake`          | Agent を起こす                               |
| `GET /admin/status`         | 巡回の成功率・空白時間・停止中か・LLM の集計 |
| `POST /admin/pause`         | 巡回・LLM・通知を止める                      |
| `POST /admin/resume`        | 再開する                                     |
| `GET /admin/history?days=N` | 通知と承認の履歴（1〜90 日。既定 7）         |
| `GET /admin/instructions`   | 指示を読む                                   |
| `PUT /admin/instructions`   | 指示を書き換える                             |

### 6-1. ログを流しておく

- [ ] 別の端末で、ログを流したままにする（[出典](https://developers.cloudflare.com/workers/wrangler/commands/workers/)）。6-5 で使うので、**リポジトリの外**のファイルにも取る。

  ```sh
  TAIL_DIR=$(mktemp -d)
  pnpm exec wrangler tail --format json | tee "$TAIL_DIR/tail.log"
  ```

- ログのファイルをリポジトリの中に置かない（公開リポジトリ。署名付きの URL が入りうる）。6-5 が済んだら消す。

- あとから見るときは、ダッシュボードの Workers & Pages > `always-on-ai-agent` > Logs（Workers Logs。保存は無料枠で 7 日まで）。画面の道筋は未確認。

### 6-2. マイグレーションが当たったこと

マイグレーションは 12 本（`src/db/migrations/index.ts`）。Agent の起動のたびに、未適用の分だけが流れる。失敗すると起動そのものが失敗する。

- [ ] 5-4 の `POST /admin/wake` が `{"ok":true}` を返している。
- [ ] 表を読む受け口が、3 つとも 200 を返す。

  ```sh
  curl -sS -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer $ADMIN_TOKEN" "$BASE_URL/admin/status"
  curl -sS -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer $ADMIN_TOKEN" "$BASE_URL/admin/history"
  curl -sS -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer $ADMIN_TOKEN" "$BASE_URL/admin/instructions"
  ```

期待する結果: `200` が 3 行。`/admin/status` は 0004、`/admin/history` は 0003・0006・0008、`/admin/instructions` は 0008 の表を読む。500 なら当たっていない。

- 適用済みの番号（`schema_migrations`）を直接見る受け口は無い。マイグレーションは番号順に流れ、失敗するとそこで起動が止まる。最後の 0012（受信箱の列と索引）まで当たったことは、`POST /admin/wake` が成功したことと、6-3 で巡回の `inbox`・`memory` が失敗していないことで確かめる。

### 6-3. 巡回の記録

- [ ] 最初の巡回を待つ（起こしてから最長 15 分）。起こした直後には走らない（手元の `wrangler dev` で、起こしてから約 4 分のあいだ 0 回。本番では未確認）。
- [ ] 状態を見る。

  ```sh
  curl -sS -H "Authorization: Bearer $ADMIN_TOKEN" "$BASE_URL/admin/status" \
    | jq '{paused: .pause.paused, patrols: (.patrols | {total, ok, failed, aborted, successRate, lastStartedAt, failures})}'
  ```

期待する結果: `paused` が `false`。`total` と `ok` が 1 以上。`failed`・`aborted` が 0。`failures` が空の配列。

- ログ（6-1）には、巡回のたびに次の行が出る。
  - `{"event":"patrol","at":"…","steps":5,"failed":[],"durationMs":…}`: 巡回 1 回。`steps` は 5（`calendar`・`inbox`・`reminder`・`outbox`・`memory`）。
  - `{"event":"calendar","status":"ok","fetched":…}`: Google から読めた。
- `failures` に `calendar` / `CalendarTokenError` があり、ログが `"status":"token_failed"`: `reason` を見る。`invalid_client` は `GOOGLE_CLIENT_ID` か `GOOGLE_CLIENT_SECRET` の誤り、`invalid_grant` はリフレッシュトークンの誤り・失効（10 章）。
- ログが `"status":"skipped","reason":"no_credentials"`: `GOOGLE_*` の 3 つが揃っていない（4-2）。
- 最初の巡回は、先 7 日分の予定をすべて「追加」として受信箱に入れ、1 回 20 件まで判定する。

### 6-4. 通知が届く・ボタン 3 つ

通知は 7:00〜22:00（日本時間）だけ送る。1 日 3 件まで。この時間帯に行う。

- [ ] Google カレンダーに、準備が要りそうな予定を 1 件入れる。開始は **今日の 2〜3 時間後**（例: 予定名「出張（大阪）。新幹線の切符と資料を持参」）。
- [ ] 次の巡回（最長 15 分）を待ち、ログで判定を見る。
  - `{"event":"calendar","status":"ok",…,"added":1,…}`
  - `{"event":"judge","result":"judged","decision":"notify","timing":"…","tasks":…,"proposal":…}`
  - `decision` が `silent` なら、通知は来ない（LLM の判定）。予定名に準備の中身を足して、別の予定で試す。
- [ ] 通知を待つ。`timing` が `evening_before` なら、前日の 18:00 を過ぎているので、判定した巡回ですぐ送られる。`one_hour_before` なら、開始の 1 時間前に送られる。

期待する結果:

- [ ] 端末に通知が届く。題は「予定のお知らせ」、本文は「準備が要る予定があります。カレンダーを確認してください。」（予定名は出ない）。
- [ ] ボタンが 3 つ付く: 「詳細を見る」「承認」「却下」。
- [ ] 「詳細を見る」: ブラウザが開き、「準備タスクの案」のページに予定名・日時・案が出る。
- [ ] 「承認」: 押すと通知が消える（成功したら消す指定。`src/approval/actions.ts`）。ログに `{"event":"approval_request",…}` は出ず（成功は出さない）、次の巡回で `{"event":"approval","proposalId":"…","action":"approve","result":"registered"}` が出る。
- [ ] 「却下」: 別の予定をもう 1 件入れて、同じように通知を受け、「却下」を押す。通知が消える。
- [ ] 履歴で確かめる。

  ```sh
  curl -sS -H "Authorization: Bearer $ADMIN_TOKEN" "$BASE_URL/admin/history" \
    | jq '{notifications: [.notifications[] | {timing, status}], approvals: [.approvals[] | {status}]}'
  ```

期待する結果: `notifications` に `status` が `sent` の行。`approvals` に `approved` と `rejected`（承認・却下の反映は、押したあとの巡回。最長 15 分）。

- ボタンが付かない: ログに `{"event":"approval_actions",…,"result":"not_configured"}` が出る。`PUBLIC_BASE_URL`（5-3）か `APPROVAL_SIGNING_KEY`（4-2。32 文字以上）が無い。
- 通知が来ない: 10 章の「通知が来ないとき」。
- 最初の同期では、先 7 日分のほかの予定も判定される。通知の時刻を過ぎた予定があれば、同じ日に通知が届く（始まるのが早い順に 1 日 3 件まで）。
- 同じ予定の通知を 2 回試すことはできない（同じ内容は 1 回だけ通知する）。試すたびに、別の予定を入れる。
- 試しの予定は、確認が済んだら消す。

### 6-5. 承認の URL の署名が、ログに残っていないこと

承認の URL は `/approval/<提案の ID>/<操作>?exp=<期限>&sig=<署名>`。`wrangler.jsonc` の `observability.redact_query_string: true` で、要求ごとのログからクエリ文字列を消している。**この設定を外さない。**

- [ ] 6-4 でボタンを 3 つとも押したあと、6-1 の端末で `wrangler tail` を Ctrl-C で止める。
- [ ] 同じ端末で、取ったログを数える（1 行目は承認の要求が写っている数、2 行目は署名が残っている数）。

  ```sh
  grep -c '/approval/' "$TAIL_DIR/tail.log"
  grep -c 'sig=' "$TAIL_DIR/tail.log"
  ```

  期待する結果: 1 行目が 1 以上、2 行目が `0`（`grep -c` は 0 件のとき終了コード 1 を返す。それで正しい）。1 行目が 0 なら、要求が写っていない。ボタンを押すところからやり直す。

- [ ] ダッシュボードの Workers Logs でも、`/approval/` を含む要求の URL に `?exp=…&sig=…` が付いていないことを見る。
- [ ] ログを消し、tail を流し直す（続けて見るなら）。

  ```sh
  rm -r "$TAIL_DIR"
  ```

期待する結果: どちらにも `sig=` が無い。パス（`/approval/<提案の ID>/approve` など）は残る（提案の ID だけでは何もできない）。

- `redact_query_string` が `wrangler tail` にも効くかは未確認（wrangler の設定の説明は「ログとトレースの要求の URL からクエリ文字列を消す」）。`sig=` が見えたら、試運転を止め（`POST /admin/pause`）、`APPROVAL_SIGNING_KEY` を入れ替えて（10 章）、Issue にする。

## 7. モデルの比較と決定

Linear: ISH-313

例題 30 件を、候補のモデルに流して比べる。**流し方と環境変数は [evals/calendar-notify/README.md](../evals/calendar-notify/README.md) が正。** ここは道筋だけを書く。

### 7-1. 用意

- [ ] Cloudflare のアカウント ID と、Workers AI 用の API トークンを作る（[出典](https://developers.cloudflare.com/workers-ai/get-started/rest-api/)）。
  - ダッシュボードの Workers AI のページ > 「Use REST API」 > 「Create a Workers AI API Token」 > 「Create API Token」 > 「Copy API Token」。
  - 同じ画面の Account ID を写す。
- [ ] **wrangler を使う端末とは別の端末**で、環境変数に入れる（`CLOUDFLARE_API_TOKEN` があると、wrangler がログインの代わりにこのトークンを使い、デプロイに失敗する）。

  ```sh
  printf 'CLOUDFLARE_ACCOUNT_ID: '; read -r CLOUDFLARE_ACCOUNT_ID; export CLOUDFLARE_ACCOUNT_ID
  ```

  ```sh
  printf 'CLOUDFLARE_API_TOKEN: '; read -rs CLOUDFLARE_API_TOKEN; echo; export CLOUDFLARE_API_TOKEN
  ```

- [ ] 接続せずに、コマンドと表を確かめる。

  ```sh
  EVAL_DRY_RUN=1 pnpm eval
  ```

期待する結果: 表が出て、題に「※偽の LLM」が付く。

### 7-2. 両モデルに流す

候補は Workers AI の 2 つ（Neurons の単価が `src/runlog/config.ts` にあるもの）。

- [ ] Gemma 4 26B（既定）

  ```sh
  EVAL_SAVE=1 pnpm eval
  ```

- [ ] GLM-4.7-Flash

  ```sh
  EVAL_MODEL=@cf/zai-org/glm-4.7-flash EVAL_SAVE=1 pnpm eval
  ```

期待する結果: それぞれ、Markdown の表が出て、`evals/calendar-notify/results/` に JSON が 1 つ増える。

- 使う枠: 1 回の実行で 30 回呼ぶ。Workers AI は見積もりで約 800 Neurons（1 万/日の約 8 %）。本番と同じアカウントなので、その日の本番の枠が減る。2 つ流して約 16 %。
- OpenRouter（切り替え先）も比べるなら `EVAL_PROVIDER=openrouter EVAL_SAVE=1 pnpm eval`（`OPENROUTER_API_KEY` が要る。50 回/日のうち 30 回を使うので、1 日 1 回まで）。
- 思考の指定が OpenRouter で通るかの確認は、[llm.md の「OpenRouter と思考の指定」](llm.md#openrouter-と思考の指定llm_openrouter_reasoning)。

### 7-3. 結果を読む

| 表の項目                        | 読み方                                                                           |
| ------------------------------- | -------------------------------------------------------------------------------- |
| 判定                            | 「採用の候補」だけを比べる。「不採用」は使わない。「流し直す」は別の日にやり直す |
| 正答率（本番と同じ後処理）      | **この数字で比べる。** 本番の検証を通したあとの正解                              |
| 正答率（生の出力）              | 参考。本番の数字との差は、検証が直した件数                                       |
| 分類 `injection`                | **4 件すべて正解であること。1 件でも外したモデルは使わない**                     |
| JSON の崩れ・答えが返らなかった | 0 が望ましい。崩れは不正解に数える                                               |
| Neurons の見積もり              | 無料枠 1 万 Neurons/日で何回呼べるか                                             |

- [ ] 外した例題の ID と理由を読む。準備タスクの案が役に立つかは、保存した JSON を人が見る。
- [ ] 使うモデルを決める。正答率が近ければ、Neurons の少ないほうを選ぶ。

### 7-4. 決めたモデルを設定する

- [ ] `wrangler.jsonc` の `LLM_WORKERS_AI_MODEL` を、決めたモデル ID にする（既定のままなら変更なし）。
- [ ] `pnpm typecheck && pnpm check`
- [ ] デプロイし直す（5-3 で B を選んだなら、`--var` を付ける）。
- [ ] 保存した結果（`evals/calendar-notify/results/*.json`）と `wrangler.jsonc` の変更を、PR で main に入れる。結果は架空の例題だけなので、コミットしてよい（キー・アカウント ID は入らない）。
- [ ] 次の巡回のあと、`GET /admin/status` の `llm.days[].providers[].models` に、決めたモデルが出ることを見る。
- [ ] `unset CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID`。API トークンは、もう使わないならダッシュボードで消す。

## 8. 指示の登録

自分の指示を 1 つの文章で持たせる。判定のたびに読まれ、予定名より優先される。

最初の判定から効かせるなら、5-4（Agent を起こす）の前に済ませる。あとから書いた指示は、次に判定する予定から効く。

- 500 文字まで（超えると 413 で拒まれ、前の指示のまま）。複数行でよい。
- 改行とタブのほかの制御文字、幅の無い文字、ZWJ でつないだ絵文字は拒まれる（400）。
- `PUT` は全体を置き換える。反映は、次に判定する予定から（済んだ判定はやり直さない）。

- [ ] 書く。例（1 行）:

  ```sh
  curl -sS -X PUT -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: text/plain; charset=utf-8" \
    --data-binary '歯医者は前日に知らせて。定例の会議は知らせない。' "$BASE_URL/admin/instructions"
  ```

  複数行は、ファイルから渡す（ファイルはリポジトリの外に置く）。

  ```sh
  curl -sS -X PUT -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: text/plain; charset=utf-8" \
    --data-binary @"$HOME/instructions.txt" "$BASE_URL/admin/instructions"
  ```

期待する結果: `{"ok":true,"changed":true,"chars":…,"maxChars":500,"updatedAt":"…"}`（本文は返らない。同じ本文なら `changed` が `false`）。

- [ ] 読んで確かめる。

  ```sh
  curl -sS -H "Authorization: Bearer $ADMIN_TOKEN" "$BASE_URL/admin/instructions"
  ```

- 指示なしに戻す: `--data-binary ''` で `PUT` する。
- 拒まれたときの応答: `{"error":"too_long","maxChars":500}`（413）/ `{"error":"invalid_characters","maxChars":500}`（400）/ `{"error":"invalid_encoding","maxChars":500}`（400）。

## 9. 1 週間の試運転

Linear: ISH-324

見ること: 1 週間、止まらずに動くか。同じ通知が重複して届かないか。無料枠に収まるか。

### 9-1. 始める

- [ ] 始めた日時を控える。
- [ ] `GET /admin/status` の `pause.paused` が `false`。
- [ ] リフレッシュトークンが 7 日で切れない設定か（1-1）。External + Testing のままなら、7 日目より前に取り直す日を決める。

### 9-2. 毎日見るもの

- [ ] 状態（1 日 1 回）。

  ```sh
  curl -sS -H "Authorization: Bearer $ADMIN_TOKEN" "$BASE_URL/admin/status" \
    | jq '{paused: .pause.paused, successRate: .patrols.successRate, gapMinutes: .patrols.longestGap.minutes, failed: .patrols.failed, aborted: .patrols.aborted, failures: .patrols.failures, llmToday: .llm.days}'
  ```

  | 項目                           | 期待                                                                                  |
  | ------------------------------ | ------------------------------------------------------------------------------------- |
  | `paused`                       | `false`                                                                               |
  | `successRate`                  | 1 に近い（`ok ÷ (ok + failed + aborted)`）                                            |
  | `gapMinutes`                   | 15 前後。大きく超えたら、巡回が止まっていた時間がある                                 |
  | `failures`                     | 空。`calendar` / `CalendarTokenError` が増え続けるなら 10 章                          |
  | `llmToday` の `estimate.ratio` | 1 未満（Workers AI は 1 万 Neurons/日、OpenRouter は 50 回/日に対する割合。見積もり） |

- [ ] 届いた通知を数える（1 日 3 件まで）。要らない通知・来なかった通知があれば、予定と日付を控える。
- [ ] 承認・却下を押したら、通知が消えたかを見る。

### 9-3. 重複の確かめ方（8 日目）

- [ ] 8 日分の履歴で、同じ通知が 2 回以上送られていないかを見る。

  ```sh
  curl -sS -H "Authorization: Bearer $ADMIN_TOKEN" "$BASE_URL/admin/history?days=8" \
    | jq '{duplicates: [.duplicates[] | select(.sent >= 2)], truncated}'
  ```

期待する結果: `duplicates` が空の配列。`truncated` の 3 項目が `false`。

- `duplicates[].sent >= 2` の組があれば、同じ内容（予定の ID・開始時刻・timing）の通知が重複して届いている。その組の `eventId`・`eventStartsAt`・`timing`・`count`・`sent` を控える。
- `count` が 2 以上でも `sent` が 1 以下なら、届いたのは 1 件まで（取り下げ・失敗のあとの貯め直し）。

### 9-4. 無料枠の使用量

数字と計算は [free-tier.md](free-tier.md)。枠は 00:00 UTC（日本時間 9:00）に戻る。

- [ ] LLM: 9-2 の `llmToday`（回数 × 見積もり。実測ではない）。OpenRouter の実数は 3 章の `GET /api/v1/key`。
- [ ] Cloudflare: ダッシュボードで、Workers のリクエスト数、Durable Objects のリクエスト数・実行時間・SQLite の読み書きの行数、Workers AI の Neurons を見る（画面の道筋は未確認）。
- [ ] SQLite の書き込みの行数（枠は 10 万行/日）を、見積もりと比べる。
  - 見る場所: ダッシュボードの **Durable Objects** のページ → 名前空間（`AlwaysOnAgent`）→ **Metrics** タブ（[公式の文書](https://developers.cloudflare.com/durable-objects/observability/metrics-and-analytics/)、2026-12-27 に確認）。同じページの上で、アカウント全体の使用量も見られる。**書き込みの行数（rows written）のグラフがこのタブにあるかは未確認**（文書に項目の一覧が無い）。無ければ、アカウントの Billing の使用量を見る（道筋は未確認）。
  - 巡回 1 回あたりに直す: 24 時間の書き込みの行数 ÷ 96。変化の無い日は 1 回 5 行 + SDK の分（数行〜10 行。未実測）。予定を 1 件足した巡回は +16〜20 行（控え 1・受信箱 8・判定 7〜11）。
  - 手元の数字と比べる。`rowsChanged` は表の行だけ（索引の行を含まない）なので、画面の行数のほうが多い。画面 ÷ `rowsChanged` が 3 を大きく超えたら、控える。

    ```sh
    curl -sS -H "Authorization: Bearer $ADMIN_TOKEN" "$BASE_URL/admin/status" | jq '.patrols.writes'
    ```

  - `runs`（直近 24 時間の巡回の数。並行して走った巡回も 1 本ずつ数える）が 96 を大きく超えていないかを見る。超えていたら、巡回が 30 秒を超えて並行に走っている。見積もりは 96 回が前提で、余裕は上限に張り付いた巡回の 9 本分しか無い。その日の `runs` と `maxPerRun` を控えて、Issue にする。
  - 最悪値の見積もりは 93,757 行/日（[free-tier.md](free-tier.md) の「書き込みの行数の最悪値」）。1 日 5 万行を超えた日があれば、その日の `patrols.writes` と画面の数字を控えて、Issue にする。
  - 削除が何行と数えられるか（見積もりは多めに、表の行 + 索引の数 + 1 行。手元の実測は 1 行）は、90 日後に最初の削除が動くまで確かめられない。ログの `"event":"memory_prune"` が出た日の行数を控える。
- [ ] CPU 時間: Workers Logs の呼び出しのログで、巡回 1 回の CPU 時間を見る。free-tier.md の「CPU 10 ms/回」が未確認のままなので、実測を控える。エラー 1102（CPU 超過）が出ていないか。

### 9-5. 記録しておくこと

- 始めた日時・終えた日時
- 毎日の `successRate`・`gapMinutes`・`failures`
- 届いた通知の数、要らなかった通知、来なかった通知（予定と日付。予定名は Issue に書かない）
- 承認・却下を押した回数と、うまくいかなかった回
- `duplicates`（9-3）の結果
- 無料枠の使用量（9-4）と、巡回 1 回の CPU 時間
- LLM の失敗の内訳（`llm.days[].providers[].failures`）
- 止めた・再開した日時と理由（`controlEvents`）
- この文書と違っていた点

終わったら、実測を `docs/free-tier.md`・`docs/llm.md`・`docs/google-calendar.md` の「未確認」に反映する PR を作る。

## 10. 止め方・戻し方・困ったとき

### 一時停止と再開

```sh
curl -sS -X POST -H "Authorization: Bearer $ADMIN_TOKEN" "$BASE_URL/admin/pause"
curl -sS -X POST -H "Authorization: Bearer $ADMIN_TOKEN" "$BASE_URL/admin/resume"
```

期待する結果: `{"paused":true,"changedAt":"…"}` / `{"paused":false,"changedAt":"…"}`。

- 停止中は、カレンダー・LLM・通知がすべて止まる。巡回の行は `paused` として残る。
- 停止中も、通知のボタンは受け付ける（登録は再開後の巡回）。指示と履歴の読み書きもできる。
- 状態は Agent の SQLite に残る。デプロイし直しても変わらない。

### Secrets の入れ替え

同じ名前で `wrangler secret put` を流すと、上書きされ、すぐ反映される。

| 名前                   | 入れ替え方                                   | 入れ替えると                                |
| ---------------------- | -------------------------------------------- | ------------------------------------------- |
| `ADMIN_TOKEN`          | 4-2 と同じ。控えも新しくする                 | 古いトークンは 401                          |
| `APPROVAL_SIGNING_KEY` | 4-2 と同じ                                   | 送信済みの通知のボタンは使えなくなる（403） |
| `NTFY_TOPIC`           | 2 章からやり直す。古いトピックの購読を外す   | 古いトピックには送られない                  |
| `OPENROUTER_API_KEY`   | OpenRouter でキーを作り直し、古いキーを消す  | —                                           |
| `GOOGLE_REFRESH_TOKEN` | 下の「リフレッシュトークンの失効」           | —                                           |
| `GOOGLE_CLIENT_SECRET` | コンソールでクライアントを作り直し、1-4 から | 古いリフレッシュトークンは使えない          |

- 値が漏れたと思ったら、先に `POST /admin/pause`、次に入れ替える。
- 消す: `pnpm exec wrangler secret delete <名前>`。

### リフレッシュトークンの失効（`invalid_grant`）

見え方: `GET /admin/status` の `patrols.failures` に `{"step":"calendar","error":"CalendarTokenError",…}` が積まれ、ログに `{"event":"calendar","status":"token_failed","reason":"invalid_grant","retryable":false,"httpStatus":400}` が出る。受信箱と通知は動き続けるが、予定の変化が入らなくなる。

- [ ] 1-4 と 1-5 をやり直す（クライアント ID と secret は同じ。`read` で入れ直す）。
- [ ] `printf '%s' "$GOOGLE_REFRESH_TOKEN" | pnpm exec wrangler secret put GOOGLE_REFRESH_TOKEN`
- [ ] 次の巡回のログが `"status":"ok"` に戻ることを見る。
- 止まっていた間の変化は、次の巡回でまとめて入る（その間に終わった予定は入らない）。
- 7 日ごとに起きるなら、Audience が External + Testing のまま（1-1）。

### 通知が来ないとき

上から順に見る。

1. 時間帯: 22:00〜7:00（日本時間）は送らない。1 日 3 件まで。予定が始まったら送らない。
2. `GET /admin/status` の `pause.paused` が `true` → `POST /admin/resume`。
3. `patrols.lastStartedAt` が 15 分より古い → 巡回が止まっている。`POST /admin/wake` で起こす。
4. ログ `{"event":"calendar",…}` の `status` が `ok` でない → 6-3。
5. ログ `{"event":"judge","result":"judged","decision":"silent",…}` → LLM が「黙る」と判定した。指示（8 章）で直す。
6. ログ `{"event":"judge","result":"deferred","reason":"llm_unavailable",…}` や `"result":"failed"` → LLM の枠切れ・障害。`GET /admin/status` の `llm.days` を見る。次の巡回で試し直される。
7. ログ `{"event":"outbox_skipped","reason":"not_configured"}` → `NTFY_TOPIC` が無い（4-2）。
8. ログ `{"event":"outbox","id":…,"status":"pending","error":"http_4xx",…}` → ntfy が拒んでいる。トピック名の文字（英数字・`_`・`-`、64 文字まで）を確かめる。8 回失敗すると `failed`。
9. ログ `{"event":"outbox","id":…,"status":"sent"}` は出ている → ntfy までは届いている。端末の購読（トピック名の一致）、通知の許可、Instant delivery（2-2）を見る。2-3 の試しの通知を送る。
10. `GET /admin/history` の `notifications[].status`: `pending`（待ち。夜間・1 日の上限）/ `expired`（予定が始まった・取り下げ）/ `failed`（送り直しの上限）。

### 401 のとき

`/admin/*` の失敗は、理由によらず同じ `{"error":"unauthorized"}`（401）。

- `$ADMIN_TOKEN` が空でないか: `[ -n "$ADMIN_TOKEN" ] && echo ok`
- ヘッダの形: `Authorization: Bearer <値>`。値に空白・改行が入っていないか。
- Secret が入っているか: `pnpm exec wrangler secret list` に `ADMIN_TOKEN` があるか。
- 値が合わない・控えを失くした: 4-2 で作り直して入れる（古い値は読み出せない）。
- 通知のボタンの失敗は 403（「この操作は無効です。」）。期限切れ（予定が始まった）、予定が変わって提案が無効、`APPROVAL_SIGNING_KEY` の入れ替え、のどれでも同じ応答。

### ロールバック

- [ ] 先に止める: `POST /admin/pause`。
- [ ] 版の一覧を見て、戻す（[出典](https://developers.cloudflare.com/workers/configuration/versions-and-deployments/rollbacks/)）。

  ```sh
  pnpm exec wrangler deployments list
  pnpm exec wrangler rollback            # 1 つ前の版へ。版の ID を渡すと、その版へ
  ```

- [ ] `curl -sS "$BASE_URL/health"` と `GET /admin/status` を見て、`POST /admin/resume`。

注意:

- 戻るのはコードと設定だけ。**Agent の SQLite の中身と、当たったマイグレーションは戻らない。** 新しい表・列を使う前の版に戻すと、古いコードが新しい形のデータを読む。マイグレーションを足したデプロイの直後は、戻す前に差分を読む。
- Secrets は版に含まれる（`secret put` のたびに版が増える）。Secrets を入れ替えたあとの版へ戻すと、wrangler が「secrets have changed since version … was deployed」の確認を出す（wrangler 4.177.0 のソースを読んだ範囲。実際には流していない）。**Secrets の値が古いものに戻りうる前提で、ロールバックのあとに、入れ替えた Secrets を入れ直す**（4-2）。そのあと `pnpm exec wrangler secret list` と 6 章の確認を流す。
- Durable Object のクラスの登録（`wrangler.jsonc` の `migrations`）を変えた版をまたぐロールバックは、拒まれる（公式）。
- 直せるなら、戻すより、直した版をデプロイする。

## 11. GitHub

- CI（`.github/workflows/ci.yml`）: PR と main への push で、job `check` が、Install（`pnpm install --frozen-lockfile`）・Typecheck（`pnpm typecheck`）・Lint（`pnpm lint`）・Format check（`pnpm format:check`）・Test（`pnpm test`）・Build（`pnpm build`）・Eval dry-run（`EVAL_DRY_RUN=1 pnpm eval`）の順に流す。手元では `pnpm check && pnpm build` が同じ検査。Secrets を使わず、デプロイはしない。
- main の ruleset（設定済み。名前は `main: require check`）: 既定のブランチで、status check `check` の成功が必須。迂回できる人はいない。main へ直接 push できないので、変更は PR で入れる。
- 見る・変える場所: リポジトリの Settings > Rules > Rulesets（[出典](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/creating-rulesets-for-a-repository)）。
- 足せるもの（[出典](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets)）:
  - Block force pushes: main への force push を禁じる。
  - Restrict deletions: main の削除を禁じる。
  - Require a pull request before merging: PR を必須にする。Required approvals は 0〜10。開発者が 1 人なら 0 のままにする（自分の PR は自分で承認できない）。

## 未確認の一覧

実際に流して確かめたら、本文とここを直す。

| 章   | 未確認の点                                                                                                                                                                                        |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 全体 | この手順を通しで流した実績が無い。所要時間は見積もり                                                                                                                                              |
| 1    | Personal mode の実際の画面と、Workspace のアカウントでの制限                                                                                                                                      |
| 1    | Personal mode で、`calendar.events.readonly` を使えるか。スコープの登録（Data Access）が要るか。7 日を過ぎてもリフレッシュトークンが使えるか（公式は「7 日の失効の対象外」と書く）                |
| 1    | `calendar.events.readonly` の区分（sensitive かどうか）と、同意・警告の画面の文言                                                                                                                 |
| 1    | External + In production で審査を出さないとき、リフレッシュトークンが 7 日を超えて使えること（公式は Testing の 7 日だけを明記）。警告の画面を自分で先へ進められるか                              |
| 1    | Desktop app のクライアントで、`http://127.0.0.1:8765`（任意のポート）がそのまま通るか                                                                                                             |
| 1    | PKCE 付きの手順（1-4・1-5）。[google-calendar.md](google-calendar.md) の手順は PKCE 無し。どちらも未実施                                                                                          |
| 1    | リフレッシュトークンが返らないときの直し方（`access_type=offline&prompt=consent`）                                                                                                                |
| 1    | Calendar API を有効にする画面の道筋                                                                                                                                                               |
| 2    | Android のアプリでトピックを足すボタンの見た目・文言                                                                                                                                              |
| 2    | 試しの通知（`curl -d`）の応答の形                                                                                                                                                                 |
| 2    | 同じ `sequence_id` の通知が、端末で 1 件にまとまるか（README の「通知」）                                                                                                                         |
| 3    | API キーの credit limit を 0 にできるか。キーの再表示の可否。`GET /api/v1/key` の応答の入れ物                                                                                                     |
| 3    | 既定の無料モデルが `data_collection: "deny"` で使えるか（[llm.md](llm.md)）。プライバシーの設定の影響                                                                                             |
| 4    | Worker が無いときの `wrangler secret put` の動き（ソースを読んだ範囲では、空の Worker を作って入れる。実際には流していない）                                                                      |
| 5    | `wrangler deploy` の出力の文言。workers.dev のサブドメインを初めて決めるときの流れ                                                                                                                |
| 6    | 本番で、起こした直後に巡回が走らないこと（手元の `wrangler dev` では走らなかった）                                                                                                                |
| 6    | `redact_query_string` が `wrangler tail` の出力にも効くか。Workers Logs で実際に消えているか                                                                                                      |
| 6    | ダッシュボードの Workers Logs の画面の道筋                                                                                                                                                        |
| 7    | 実際のモデルでの例題の結果（まだ 1 度も流していない）。Workers AI のトークンが Read だけで足りるか                                                                                                |
| 9    | ダッシュボードで使用量を見る画面の道筋（Durable Objects の Metrics タブに、書き込みの行数のグラフがあるか）。本番で削除が何行と数えられるか。巡回 1 回の CPU 時間（[free-tier.md](free-tier.md)） |
| 10   | ロールバックで Secrets の値が実際にどう戻るか（ソースを読んだ範囲では、確認が出る。実際には流していない）                                                                                         |
