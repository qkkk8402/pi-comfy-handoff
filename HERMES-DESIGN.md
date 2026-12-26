# Hermes Agent 対応設計

対象は Hermes CLI または Gateway と同じマシンで Node.js を実行できる環境。GPU ホストは別マシンでもよい。既存の manager のコード、API、起動方法を維持する。Hermes を主クライアント、Pi を互換クライアントとし、 GPU 1 枚、ローカル LLM 1 個、同時生成 1 件とする。

## 接続構成

```text
Hermes CLI
  ├─ custom provider ─── OpenAI Chat Completions ── manager /llama/v1
  └─ Python plugin ──── stdin/stdout ── Node.js client ── manager
                                           └─ プロジェクト内の入力・出力
```

[Hermes の設定仕様](https://hermesagent.com/docs/user-guide/configuration)に従い、推論には組み込みの custom provider を使う。設定例のモデル名は manager が公開する ID に置き換える。

```yaml
model:
  provider: custom
  base_url: http://127.0.0.1:8090/llama/v1
  default: "MODEL_ID"
```

認証ありの場合は custom endpoint の API キーとクライアントの COMFY_MANAGER_TOKEN に同じ manager 用トークンを設定する。トークンはツール引数、ログ、保存する実行記録に含めない。接続先とプロジェクトルートは利用者設定で固定する。同一 GPU を使う補助推論も manager を経由させる。生成中のバックグラウンド推論は拒否され得るため、初版の検証では自動タイトル生成などを停止する。

## 拡張方式の選択

[一般プラグイン](https://hermesagent.com/docs/developer-guide/plugins)の plugin.yaml と Python の register(ctx) を使う。ctx.register_tool で既存の名前と引数を維持し、ctx.register_command で推論不要の操作を提供する。

- [画像生成プロバイダー](https://hermesagent.com/docs/developer-guide/image-gen-provider-plugin)は標準の image_generate から固定プリセットを呼ぶ追加機能に向く。動画、編集、検証、LoRA 管理を含む初版は独自ツールで提供する。
- [MCP](https://hermesagent.com/docs/user-guide/features/mcp) の stdio サーバーなら TypeScript だけでツールを公開できる。今回は長時間の呼び出しに対する timeout 設定と、推論停止中に操作する別の入口が必要になるため、一般プラグインを選ぶ。

## Gateway の権限

Hermes のスラッシュコマンドの権限判定に加え、プラグインで `platform` と `source.user_id`、共有チャットでは `source.chat_id` も照合する。コマンド文字列に含まれる ID は認可に使わない。Hermes 本体の `5eb82561` にある `gateway/run_inbound_hooks.py` と `hermes_cli/plugin_command_dispatch.py` で引数の受け渡しを確認した。チャットの許可とツールの公開範囲は独立している。

## 実装の境界

1. 生成・検証・取得は `src/client-tools.ts`、Manager の HTTP 契約は `src/manager-client.ts`、復旧判断と待機は `src/handoff-control.ts` が担う。Hermes と Pi は UI、認証、実行環境の違いを各アダプターに閉じ込める。GPU 排他、推論待機、計測、モデル復元の責任は Manager に置く。ホスト固有のテーマ管理と会話監視は `automation/` に分離し、GPU を操作する独自 HTTP 実装は持たない。
2. Node.js 22.19 以上で動くクライアント用 CLI を追加する。1 呼び出しにつき 1 プロセスを固定の引数で起動し、標準入力で JSON を受ける。標準出力は進捗と最終結果の JSON Lines、標準エラーは診断用に分ける。シェル展開を避ける。ツール定義は共通の TypeBox から JSON Schema を出力し、Python 側の定義とのずれを防ぐ。
3. Python 側は登録、子プロセス管理、結果整形を担当する。成功時は実行 ID、状態、保存済みパスを返す。Pi のインライン画像と Hermes の表示は別途扱う。初版はローカルファイル取得までとし、Gateway への自動送信は対象外。

| 公開名 | 処理 |
| --- | --- |
| comfy_workflow | presets、nodes、upload、inspect、create、patch、validate、list、get、save。サーバー上の画面用 JSON と生成用 API 形式を区別する |
| comfy_generate | preset と inputs、path、paths のいずれか。paths は 1〜32 件。生成、待機、保存までを 1 回で扱う |
| comfy_model | LoRA の list と download。ダウンロード可否、取得元の認証は既存 manager に従う |
| vram_offload | リースの管理は Manager、ローカルツールの権限確認と実行は Hermes が担当 |

[移行手順](docs/hermes-migration.md) に独自ツールとの対応、任意の推論待機と互換範囲を記載する。

## 生成と復旧

- 未ロード状態で最初の推論要求を受けたとき、または自動切り替えが有効で別の管理対象モデルへの推論要求を受けたとき、manager が選択モデルへの接続を開始し、ロード完了後に保留要求を転送する。同一モデルへの同時要求は1つの接続操作へ合流し、接続中の別モデル要求は拒否する。初回接続失敗後と手動アンロード後は自動再試行せず、/comfy connect（またはNode CLIのconnect）による明示接続を必要とする。接続操作は POST /connect に modelId と operationId を渡し、即時完了または GET /status?operationId=... の modelOperation 完了を確認する。
- 生成前にワークフローを展開し、実行 ID を発行して永続化する。接続先とプロジェクトを区別して記録し、並行呼び出しには排他的なファイル作成を使う。既存の未解決記録があれば新規投入を止める。別クライアントとの競合は manager の 409 に従う。
- POST /generate に {id, modelId, workflows} を送る。modelId は復元する LLM の ID。ComfyUI のチェックポイントとは別に扱う。manager の /comfy 配下は object_info、upload/image、view のみ公開される。直接 /prompt へ送信しない。
- 受理応答ではツールを終了しない。短い HTTP 要求で GET /status を繰り返し、毎回 id を照合する。生成中は LLM が退避しているため、待機を LLM の次のターンに依存させない。終端状態 complete、failed、cancelled で completed 内の出力を /comfy/view から取得し、取得済み記録を更新する。部分成功も返す。
- 生成受付の応答が失われた場合は同じ ID と入力で再送し、受付後の通信断では同じ ID を照会する。別 ID が見えた場合は状態不明として停止し、別の生成結果を取り込まない。manager は任意の過去 ID を検索できる履歴 API を持たない。自動で新しい ID を発行して再投入しない。
- 待機中断時は子プロセスの待機だけを止める。/comfy-status は busy_policy="dispatch" で生成中にも短時間で応答させる。/comfy resume は保存記録から待機と取得を再開する。明示的な /comfy cancel <id> と /comfy recover <id> は対象 ID を照合して POST /cancel、POST /recover を呼ぶ。復旧操作は recovery_required の場合に限る。
- Pi の terminate: true に相当する指定は、確認した Hermes の一般プラグイン API にはない。復旧が必要なときは実行 ID と復旧手順を推論に依存しない経路で表示する。Hermes が次の推論を試みて失敗しても、別端末の Node CLI から状態確認・復旧できるようにする。

## Hermes 本体の調査結果

公式リポジトリの db29502（2026-12-15 JST）を確認した。導入手順は [HERMES.md](HERMES.md) にまとめた。

- [実行期限](https://github.com/NousResearch/hermes-agent/blob/db29502e96a658144b2498550114ad5843bd6c4a/agent/tool_executor.py)は並列バッチで既定 420 秒。逐次呼び出しは個別設定がなければ並列バッチと同じ値を使う。内部レジストリの deadline_floor は [PluginContext.register_tool](https://github.com/NousResearch/hermes-agent/blob/db29502e96a658144b2498550114ad5843bd6c4a/hermes_cli/plugins_context.py) に公開されていない。
- [tools.context.is_interrupted](https://github.com/NousResearch/hermes-agent/blob/db29502e96a658144b2498550114ad5843bd6c4a/tools/context.py) は現在のワーカースレッドの割り込みを参照する。Python 側で子プロセスの終了を 250 ms ごとに確認し、割り込み時はローカルプロセスに終了を要求する。ホストには cancel を送らない。Hermes が先に待機を打ち切った場合、プラグインの返答が表示される保証はない。
- busy_policy はコマンド全体に適用される。時間のかかる resume と connect を通常の /comfy に残し、実行中も呼べる /comfy-status を別に登録した。
- [共通処理](src/client-tools.ts)を [Pi](src/extension.ts) と [Node CLI](src/hermes.ts) から呼び出す。[Python プラグイン](hermes/comfy-handoff/__init__.py) は起動時に CLI から JSON Schema を読み込む。CLI の標準出力は JSON Lines で、プラグインは最終結果を返す。
- [結合テスト](tests/hermes_plugin_test.py) は Hermes の登録コンテキストと manager を模擬する。実際の Hermes セッションでの表示、割り込み伝達、GPU のモデル切替、機種ごとの生成時間は実機確認の対象として残る。
