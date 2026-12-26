# 無料枠の確認（Workers Free プラン）

- 確かめた日: 2026-12-27
- 結論: 15 分ごとの巡回（96 回/日）は、Durable Objects の無料枠に収まる。CPU 時間の上限だけは、ドキュメントで確定できなかった（下の「未確認」）。

## 出典

| 略称            | URL                                                                        |
| --------------- | -------------------------------------------------------------------------- |
| DO 料金         | https://developers.cloudflare.com/durable-objects/platform/pricing/        |
| DO 上限         | https://developers.cloudflare.com/durable-objects/platform/limits/         |
| Workers 上限    | https://developers.cloudflare.com/workers/platform/limits/                 |
| Workers 料金    | https://developers.cloudflare.com/workers/platform/pricing/                |
| Workers Logs    | https://developers.cloudflare.com/workers/observability/logs/workers-logs/ |
| Agents 定期実行 | https://developers.cloudflare.com/agents/runtime/execution/schedule-tasks/ |

## 無料枠の数字

| 項目                  | 無料枠                                                    | 出典                        |
| --------------------- | --------------------------------------------------------- | --------------------------- |
| Durable Object の種類 | SQLite 版だけ作れる                                       | DO 料金 / DO 上限           |
| DO リクエスト         | 100,000 / 日（アラームの実行も 1 リクエスト）             | DO 料金                     |
| DO 実行時間           | 13,000 GB-s / 日（動いている間、128 MB として数える）     | DO 料金                     |
| SQLite 読み取り       | 500 万行 / 日                                             | DO 料金                     |
| SQLite 書き込み       | 100,000 行 / 日（`setAlarm()` 1 回 = 1 行、削除も数える） | DO 料金                     |
| SQLite 保存量         | アカウント全体で 5 GB                                     | DO 料金 / DO 上限           |
| Workers リクエスト    | 100,000 / 日                                              | Workers 上限                |
| Workers の CPU 時間   | HTTP リクエスト・Cron Trigger ごとに 10 ms                | Workers 上限 / Workers 料金 |
| DO の CPU 時間        | 1 回の呼び出しごとに 30 秒（既定）                        | DO 上限                     |
| アラームの実時間      | 1 回 15 分まで                                            | DO 上限 / Workers 上限      |
| サブリクエスト        | 1 回の呼び出しで 50                                       | Workers 上限                |
| Worker の大きさ       | 非圧縮 64 MiB、起動 1 秒以内                              | Workers 上限                |
| Workers Logs          | 0.5 GB / 日、保存 7 日まで、1 リクエスト 256 KB           | Workers Logs / Workers 上限 |

- 1 日の枠は 00:00 UTC に戻る。
- 枠を超えると、Durable Object の操作がエラーになる。読み書きの行数を超えると、枠が戻るまで Durable Object が起動しない。

## 96 回/日の巡回が収まる計算

巡回は 15 分ごと = 4 回/時 × 24 時間 = **96 回/日**。

| 項目                                | 使う量                                      | 枠        | 割合  |
| ----------------------------------- | ------------------------------------------- | --------- | ----- |
| DO リクエスト                       | 96（アラーム 96 回）                        | 100,000   | 0.1 % |
| DO 実行時間（起きている時間だけ）   | 96 回 × 140 秒 × 0.128 GB ≒ 1,720 GB-s      | 13,000    | 13 %  |
| DO 実行時間（1 日中起きていた場合） | 86,400 秒 × 0.128 GB ≒ 11,060 GB-s          | 13,000    | 85 %  |
| SQLite 書き込み                     | 96 回 × 100 行（多めの仮置き）= 9,600 行    | 100,000   | 9.6 % |
| SQLite 読み取り                     | 96 回 × 1,000 行（多めの仮置き）= 96,000 行 | 5,000,000 | 1.9 % |

- 140 秒は、Agents のドキュメントにある「何も来なければ 70〜140 秒で退避される」の長い側。巡回 1 回が数秒で終わる前提。
- 1 日中起きたままでも実行時間の枠に収まる。Durable Object が 1 個である限り、実行時間で枠を超えない。
- いまの巡回は中身が空。1 回の書き込みは、予約の更新とアラームの再設定の数行。行数は実測していない。機能を足したら、1 回あたりの行数をここに書き直す。

## CPU 10 ms/回 が Durable Object（アラーム実行）にどう効くか

**未確認。** ドキュメントからは確定できなかった。

- Workers 上限の表は、無料プランの CPU 10 ms を「HTTP リクエスト」と「Cron Trigger」の行にだけ書いている。アラームの行は無い。
- Workers 料金は、無料プランを「1 回の呼び出しで CPU 10 ms」と書くが、Durable Object やアラームに当たるかは書いていない。
- DO 上限は、CPU を「1 回の呼び出しごとに 30 秒（既定）」と書く。プランで分けていない。一方で「Workers と同じ CPU 上限」とも書き、Workers 上限へリンクしている。
- つまり、アラームの実行が 10 ms なのか 30 秒なのかは、どちらとも読める。

決まるまでの扱い:

- 巡回の中で重い計算をしない。外部 API の待ち時間は CPU 時間に入らない（Workers 上限）。
- デプロイしたあと、Workers Logs の呼び出しログで巡回 1 回の CPU 時間を見て、ここに実測を書く。
- CPU 超過（エラー 1102）が出たら、巡回を小さく分ける。

## ほかに未確認のこと

- Durable Object 1 個あたりの保存量。DO 上限の表は 10 GB、同じページの FAQ は無料プラン 1 GB と書いていて食い違う。アカウント全体の 5 GB より小さい 1 GB を上限として扱う。
- Workers Logs の 1 日の枠を超えたときの動き。巡回のログは 1 回 1 行なので、枠には遠い。
- 実際にデプロイしたときの数字。この文書は公式ページの数字と計算だけで、実測ではない。
