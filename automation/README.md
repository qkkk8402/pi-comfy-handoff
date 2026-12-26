# Hermes 定期ジョブ向けの監視スクリプト

スクリプトはテーマバンクと稼働状況を確認し、Hermes の monitor が比較できる短い結果を標準出力に返します。画像生成やテーマ採掘のジョブは別途設定してください。

リポジトリのルートで `npm ci` と `npm run build` を実行してください。実行時には Bash、Python 3.9 以上、Node.js、タイムゾーンデータが必要です。スクリプトを任意のディレクトリから呼び出せるよう、以下のファイル・ディレクトリには絶対パスを設定します。

| 環境変数 | 用途 |
| --- | --- |
| `COMFY_GEN_BANK` | テーマバンク Markdown のパス |
| `COMFY_GEN_STATE_DIR` | `last_busy`、`gen_batch_state.json`、`gen_done.json` を共有するディレクトリ |
| `COMFY_GEN_CHAT_LOG` | Hermes の `gateway.log` のパス |
| `COMFY_GEN_CHAT_TZ` | チャットログのタイムゾーン。未設定の場合は実行環境のローカル時刻 |
| `COMFY_GEN_TZ` | バッチ完了日と採掘周期のタイムゾーン。既定値は `Asia/Tokyo` |
| `COMFY_MANAGER_URL` | Manager の接続先。既定値は `http://127.0.0.1:8090` |
| `COMFY_MANAGER_TOKEN` | Manager が認証を要求する場合の Bearer トークン。ジョブの環境から渡す |

## コマンド

- `automation/gen-trigger.sh` は `idle=0 pending=2 blocked=1 batch=none` の形式で出力します。ビルド済みの `node dist/src/hermes.js status` を呼び、Manager が `llm_ready`、推論要求がゼロ、最後に稼働中を観測してから45分以上、最後のチャット入力から15分以上の条件をすべて満たした場合に `idle=1` を返します。初回の観測から45分間は待機します。Manager に接続できない場合やチャットの静穏を確認できない場合は `idle=0` になります。
- `automation/gen-bank-count.py` は `open=3 blocked=1 inflight=1 avail=3 queue=2` の形式で出力します。行頭の `- [open]` と `- [open mode=…]` を集計し、`- [blocked …]` は別に数えます。バッチ状態ファイルがある場合は `queue` から1件を差し引きます。
- `automation/gen-chat-active.py [quiet_minutes]` は最近の入力がある場合やログを確認できない場合に `1`、静穏を確認できた場合に `0` を返します。既定値は15分です。
- `automation/gen-themes-trigger.sh` は `depleted=1 probe=2026-12-26` または `depleted=0 probe=2026-W52` の形式で出力します。テーマ枯渇中は日単位、在庫がある場合は ISO 週単位で値が切り替わります。

バッチを実行するジョブは、進捗を `gen_batch_state.json`（整数の `done` と正整数の `target`）に記録してください。監視出力は進行中の場合に `batch=resume 2/5`、完了した場合に `batch=done` になります。日付ベースの完了判定には、バッチ状態ファイルを片付けたうえで、`gen_done.json` にタイムゾーン設定に沿った完了日を `"YYYY-MM-DD"` 形式で記録します。テーマバンクを読み込めない場合、カウントとそれを使うコマンドは非ゼロで終了します。

`templates/` には ComfyUI の API 形式のワークフローが含まれています。利用時は ComfyUI 側に必要なモデルやカスタムノードを用意し、出力先や入力値を環境に合わせてください。
