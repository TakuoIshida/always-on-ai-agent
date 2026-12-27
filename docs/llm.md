# LLM の切り替え層（`src/llm/`）

- 確かめた日: 2026-12-27
- 実際の Workers AI・OpenRouter には接続していない。確認は、公式ドキュメント、キーの要らない公開 API、型定義、モックのテストだけ。

## 使い方

```ts
import { generateJson } from "./llm";

const result = await generateJson(env, {
  prompt: { system: "…", user: "…" }, // 予定名・日時・自分が書いた指示まで
  validate: (value) => (isVerdict(value) ? { ok: true, value } : { ok: false }),
});
if (result.ok) {
  result.value; // 検証済みの値
  result.provider; // "workers-ai" | "openrouter"
  result.model;
} else {
  result.failure; // 失敗の種類。通知はしない。次の巡回を待つ
}
```

- 例外は投げない。巡回を落とさない。
- 呼ぶたびに、ログを 1 行出す。出すのは提供元・モデル・失敗の種類・所要時間だけ。プロンプト・応答の本文・キーは出さない。

  ```json
  {
    "event": "llm",
    "ok": false,
    "provider": "openrouter",
    "model": "google/gemma-4-26b-a4b-it:free",
    "failure": "provider_error",
    "durationMs": 1234,
    "attempts": [
      {
        "provider": "workers-ai",
        "model": "@cf/google/gemma-4-26b-a4b-it",
        "failure": "rate_limit",
        "durationMs": 200
      },
      {
        "provider": "openrouter",
        "model": "google/gemma-4-26b-a4b-it:free",
        "failure": "provider_error",
        "durationMs": 1034
      }
    ]
  }
  ```

- 複数のモデルを比べるときは、設定を直に渡す `generateJsonWith(env, config, request)` を使う。

## 設定（`wrangler.jsonc` の `vars`）

| 名前                       | 既定                             | 意味                                                                                |
| -------------------------- | -------------------------------- | ----------------------------------------------------------------------------------- |
| `LLM_PROVIDERS`            | `workers-ai,openrouter`          | 試す順（カンマ区切り）。`workers-ai` / `openrouter`                                 |
| `LLM_WORKERS_AI_MODEL`     | `@cf/google/gemma-4-26b-a4b-it`  | Workers AI のモデル ID                                                              |
| `LLM_OPENROUTER_MODEL`     | `google/gemma-4-26b-a4b-it:free` | OpenRouter のモデル ID                                                              |
| `LLM_TIMEOUT_SECONDS`      | `30`                             | 提供元 1 つあたりの時間切れ（秒）                                                   |
| `LLM_OPENROUTER_REASONING` | `omit`                           | OpenRouter に思考の指定を送るか。`omit` / `send`（下の「OpenRouter と思考の指定」） |

- Secret: `OPENROUTER_API_KEY`。無ければ OpenRouter を呼ばず、`not_configured` にする。
- **OpenRouter に何も送らない設定**: `LLM_PROVIDERS` を `"workers-ai"` にする。切り替えは起きなくなる。
- 順番が空、知らない名前、同じ名前の重複、時間切れが正の数でない・600 秒を超える、`LLM_OPENROUTER_REASONING` が知らない値のときは、どこも呼ばずに `config` で失敗する。既定値で埋めない（意図しない送信先に送らないため）。
- `wrangler.jsonc` を変えたら `pnpm typecheck` を流し直す。
- `ai` binding はローカルでも Cloudflare に接続する。テストは偽物の binding を渡すので、接続しない。

## 呼び出しごとの調整（`options`）

`generateJson(env, { prompt, validate, options })` の `options` で渡す。指定しない項目は送らない（提供元の既定のまま）。

| `options`         | Workers AI                             | OpenRouter                                                     |
| ----------------- | -------------------------------------- | -------------------------------------------------------------- |
| `maxOutputTokens` | `max_completion_tokens`                | `max_tokens`                                                   |
| `thinking`        | `chat_template_kwargs.enable_thinking` | `reasoning`（`LLM_OPENROUTER_REASONING` が `send` のときだけ） |
| `temperature`     | `temperature`                          | `temperature`                                                  |

確かめたこと（2026-12-27。型定義と公式ドキュメント）:

- Workers AI の出力の上限は `max_completion_tokens`。`max_tokens` は非推奨（[Gemma 4 26B のページ](https://developers.cloudflare.com/workers-ai/models/gemma-4-26b-a4b-it/)）。既定値は載っていない。
- Gemma 4 26B と GLM-4.7-Flash は、思考（`chat_template_kwargs.enable_thinking`）が既定で有効。どちらも強さの段階（`reasoning_effort`）は無い（`wrangler types` の型定義の `@default true`）。
- OpenRouter の `max_tokens` は、思考の分と見える出力を合わせた上限（[Parameters](https://openrouter.ai/docs/api/reference/parameters)）。
- OpenRouter で思考を切る形として明記されているのは `reasoning: { effort: "none" }`。有効にするのは `reasoning: { enabled: true }`。思考を切れないモデルは `effort: "none"` を拒む（[Reasoning tokens](https://openrouter.ai/docs/guides/best-practices/reasoning-tokens)）。

判定（`src/judge/types.ts` の `judgeLlmOptions`）は、出力 300 トークン・思考なし・temperature 0 で呼ぶ。

- 思考の分は出力として数えられる（出力は 100 万トークンあたり 27,273 Neurons）。思考を有効にしたまま出力を 300 に絞ると、JSON の途中で切れうる。
- 出力 300 は、無料枠の見積もり（入力 2,000・出力 300）と同じ。準備タスクは 3 件・1 件 60 文字までなので、収まる見込み。

### OpenRouter と思考の指定（`LLM_OPENROUTER_REASONING`）

| 値             | OpenRouter に送るもの                                                                                      |
| -------------- | ---------------------------------------------------------------------------------------------------------- |
| `omit`（既定） | `reasoning` を送らない。「思考なし」を頼まれた呼び出しでは、`max_tokens` も送らない                        |
| `send`         | 思考なしは `reasoning: { effort: "none" }`、思考ありは `reasoning: { enabled: true }`。`max_tokens` も送る |

既定を `omit` にした根拠:

- 無料のモデルが `effort: "none"` を受け付けるかは**未確認**。拒まれると、OpenRouter への呼び出しが毎回 `provider_error` になる。OpenRouter は Workers AI が失敗したときの切り替え先なので、Workers AI の障害時に判定が全部失敗する。
- 送らなければ、拒まれる理由が無い。モデルの既定で思考が動くことはありうる。そのとき出力を 300 に絞ると答えが途中で切れうるので、`max_tokens` も送らない。
- OpenRouter の無料枠は回数（50 回/日）で数える。出力の上限を外しても、枠の減り方は変わらない。応答は遅くなりうる（時間切れは `LLM_TIMEOUT_SECONDS`）。

確かめ方（キーを持つ人が流す。50 回/日のうち 30 回を使う）:

```sh
EVAL_PROVIDER=openrouter EVAL_OPENROUTER_REASONING=send pnpm eval
```

- 答えが返る: 思考なしの指定が通る。`LLM_OPENROUTER_REASONING` を `send` にしてよい（`wrangler.jsonc` の `vars`）。
- 「答えが返らなかった」が並ぶ（`provider_error`）: 拒まれている。`omit` のままにする。
- どちらの値でも、正答率と JSON の崩れを `omit` の回と比べる。

未確認（実接続していない）:

- 思考を切ったときに、応答の `content` が JSON だけになるか。思考の有無で正答率がどう変わるか（`EVAL_THINKING` で比べられる。[evals/calendar-notify/README.md](../evals/calendar-notify/README.md)）。
- 出力 300 トークンで、実際の応答が切れないか。切れた応答（`finish_reason` が `length`）は `truncated` になり、次の提供元に切り替わる。
- OpenRouter で思考なしの指定（`effort: "none"`）が通るか。`omit` のとき、無料の Gemma が既定で思考するか、応答が JSON だけになるか。

## 失敗の種類と切り替え

| 失敗の種類         | 起きるとき                                                                | 次の提供元に切り替える |
| ------------------ | ------------------------------------------------------------------------- | ---------------------- |
| `rate_limit`       | 429。Workers AI の 3036（1 日の無料枠切れ）・3040（容量不足）             | する                   |
| `provider_error`   | 5xx、そのほかの HTTP エラー（402・503 など）、例外、200 の本文の `error`  | する                   |
| `timeout`          | `LLM_TIMEOUT_SECONDS` を超えた。提供元が 408 を返した                     | する                   |
| `not_configured`   | モデル ID が空。OpenRouter のキーが無い（呼び出していない）               | する                   |
| `empty_response`   | 応答の `content`（古い形は `response`）が null・空                        | する                   |
| `truncated`        | 出力が途中で切れた（`finish_reason` が `length`）。中身が読めても使わない | する                   |
| `invalid_response` | JSON として読めない。検証関数が形の違いを返した。応答の入れ物が違う       | **しない**             |
| `config`           | `vars` が読めない（どこも呼び出していない）                               | しない                 |

- `invalid_response` で切り替えない理由: OpenRouter の無料枠は全モデル合計で 50 回/日。巡回は 96 回/日あり、形の崩れた応答のたびに使うと半日で尽きる。上限到達のときに使う枠を残す。次の巡回で試し直す。
- 同じ提供元への再試行はしない。失敗は次の巡回（15 分後）が拾う。
- `empty_response`・`truncated` で切り替える理由: 答えそのものが無い。判定は temperature 0 で呼ぶので、同じ提供元を次の巡回で試しても同じになりやすい。出力が毎回切れるモデルでは、判定のたびに OpenRouter の枠を使う（`llm_calls` の `truncated` で分かる）。
- 全部失敗したら、最後に試した提供元の失敗の種類を返す。
- **どの提供元も使えなかったか**は `isLlmUnavailable(result)` で分かる。試した提供元がすべて `rate_limit` / `provider_error` / `timeout` / `not_configured` で終わり、うち 1 つ以上が実際に呼んだ失敗（`not_configured` 以外）のとき true。応答が返った提供元が 1 つでもあれば false（入力が原因でありうる）。判定はこれを見て、失敗の回数に数えずに次の巡回へ回す（README の「枠切れ・障害」）。
  - 要求が悪いときの 400 系（OpenRouter の 400・403）も `provider_error` で、true の側に入る。設定が原因の 400 と見分けられないため。
  - 制限: ある予定だけが毎回この失敗になっても、回数には数えない（障害と見分けられない）。判定の側は、試した予定をいちばん後ろへ回すので、ほかの予定は塞がらない（正常な予定が待つのは、多くて「エラーになる予定の件数 + 1」巡回。回した正常な行が 1 巡回の上限の 20 件を超えるときは、「エラーの件数 + 正常な行の件数 ÷ 20 の切り上げ」巡回。実測: 正常 30 件・エラー 1〜3 件で 3〜5 巡回。以前は塞がらなかった並び（エラーの行があとから入り、障害で 1 巡回以上回ったあとに復旧）でも、最大でエラーの件数だけ巡回が遅れる）。その予定は開始時刻まで回り続け、巡回 1 回につき多くて 1 件分の呼び出しを使う。エラーになる予定が毎巡回 1 件以上入り続けると塞がる（README の「枠切れ・障害」）。

## JSON の読み方

- どちらの提供元にも `response_format: { type: "json_object" }` を付ける。
- 応答の文字列は、全体を `JSON.parse` する。許すのは次の 2 つだけ。
  - 前後の空白
  - 応答の全体を包むコードフェンス 1 つ（` ```json … ``` `）。Gemma は JSON モードでも付けることがある。機械的に外せて、どれが答えかで迷わない。
- 前後に文章が付いた JSON は失敗にする。文章の中から JSON を探すと、例示や途中の案を答えとして拾いうる。
- 読めた値は、呼び出し側の検証関数に渡す。`{ ok: false }` か例外なら失敗にする。

### Workers AI の JSON モード

- [JSON モードのページ](https://developers.cloudflare.com/workers-ai/features/json-mode/)の対応モデルの一覧に、Gemma 4 26B は無い。
- 一方、[Gemma 4 26B のページ](https://developers.cloudflare.com/workers-ai/models/gemma-4-26b-a4b-it/)と `wrangler types` の型定義では、入出力が OpenAI の chat completions と同じ形で、`response_format`（`json_object` / `json_schema`）を受け付ける。
- そのため `json_object` を付けて送り、応答は自分で検証する。モデルが実際に JSON だけを返すかは**未確認**（実接続していない）。
- `json_schema`（形まで縛る）は使っていない。判定（ISH-319）は `json_object` のまま、応答を自分で検証している。モデルが `json_schema` を守るかを実接続で確かめてから足す。

## OpenRouter（`data_collection: "deny"`）

- リクエストの `provider.data_collection` は常に `"deny"`。設定では外せない。入力を保存・学習に使う提供元には回されない（[Provider Selection](https://openrouter.ai/docs/guides/routing/provider-selection)）。
- 無料モデルは全モデル合計で 20 回/分、50 回/日（[Limits](https://openrouter.ai/docs/api/reference/limits)）。

### 確かめたこと（キーなし）

- 既定のモデル `google/gemma-4-26b-a4b-it:free` は実在する。公開のモデル一覧 `GET https://openrouter.ai/api/v1/models` に載っている（2026-12-27）。
- 同じ ID の `GET /api/v1/models/google/gemma-4-26b-a4b-it:free/endpoints` では、提供元は Google AI Studio の 1 つだけ。料金は 0、`response_format` に対応。
- 条件に合う提供元が無いときは、503（No available model provider meets your routing requirements）が返る（[Errors](https://openrouter.ai/docs/api/reference/errors-and-debugging)）。この層では `provider_error` になり、予定名は提供元に渡らない。

### 未確認

- **`data_collection: "deny"` のもとで、このモデル（またはほかの無料モデル）が使えるか。** 公開の API とドキュメントには、提供元ごとのデータの扱いが載っていない。キーを使う呼び出しでしか確かめられない。
- 提供元の Google AI Studio が無料枠の入力を保存・学習に使う扱いなら、このモデルは `deny` で弾かれる。どちらかは確かめていない。

### 確認手順（キーを持つ人が流す。架空の入力だけを使う）

```sh
curl -sS https://openrouter.ai/api/v1/chat/completions \
  -H "Authorization: Bearer $OPENROUTER_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "google/gemma-4-26b-a4b-it:free",
    "messages": [{ "role": "user", "content": "Reply with the JSON {\"ok\":true} only." }],
    "response_format": { "type": "json_object" },
    "provider": { "data_collection": "deny" }
  }'
```

- `choices[0].message.content` が返る: このモデルは `deny` で使える。応答の `provider` に、回された提供元の名前が入る。
- 400（リクエスト不正）が返る: 手順側の誤り（本文の JSON が壊れているなど）。`deny` の判定には使わない。本文を直して流し直す。
- 404 / 503 などのエラーが返る: `deny` では使えない。`LLM_OPENROUTER_MODEL` をほかの無料モデル（公開の一覧で `pricing` が 0 のもの）に変えて、同じ手順を繰り返す。
- どの無料モデルも通らない: `LLM_PROVIDERS` を `"workers-ai"` にして、OpenRouter への送信を止める。扱いを決め直す。
- 1 回の確認で、50 回/日の枠を 1 回使う。
- 結果は、この節の「確かめたこと」に書き足す。

確認が済むまでの扱い:

- `OPENROUTER_API_KEY` を登録しなければ、OpenRouter には何も送られない。
- 登録したあとも `deny` は常に付く。使えるモデルが無い場合は、切り替え先が毎回エラーになるだけで、保存・学習する提供元には渡らない。
