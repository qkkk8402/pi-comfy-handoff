# pi-comfy-handoff

[Hermes Agent](HERMES.md) から、1 枚の GPU で LLM と ComfyUI を交互に使えます。画像・動画の生成前に LLM を VRAM から解放し、生成後に元のモデルを読み込みます。文字起こしなど、ほかの GPU 作業のために一時解放することもできます。

Hermes をメインクライアントとして開発しています。[Pi 拡張](docs/pi.md) も同じ Manager と生成処理を利用できます。既存の Pi 設定は引き続き有効です。

- 初めて使う場合は、下記の GPU ホストを準備してから [Hermes の導入](HERMES.md) に進んでください。
- Telegram や Discord からの操作は [Gateway の設定](HERMES.md#gateway-のチャット連携) を参照してください。
- 独自スクリプトを使っている場合は [移行手順と対応表](docs/hermes-migration.md) を参照してください。
- [16 件のテンプレートを使う](docs/hermes-migration.md#プリセットを導入する) ／ [定期ジョブ](automation/README.md) ／ [推論計測](docs/metrics.md)

[変更履歴](CHANGELOG.md) ／ [実機確認と切り戻し](docs/hermes-migration.md#v020-の実機確認)

## GPUホストの準備

Node.js 22.19.0 以上を用意し、GPU ホストで ComfyUI を起動します。既定の接続先は `http://127.0.0.1:8188` です。

```bash
git clone https://github.com/qkkk8402/pi-comfy-handoff.git
cd pi-comfy-handoff
npm ci
npm run build
```

推論サーバーの起動方法を次の 2 つから選びます。

### 複数のモデルを自動で切り替える

[設定例](examples/manager.multi.json) をコピーします。Citri Adaptive、Strata、llama.cpp、単一モデルの OpenAI 互換サーバーを登録できます。

```bash
cp -n examples/manager.multi.json manager.json
```

1. `managedLlm.models` から使わない項目を削除し、`defaultModel` に残した項目のキーを指定します。このキーが Pi や Hermes で選ぶモデル名です。
2. 各項目の `command`、`cwd`、`args` を実行環境に合わせ、`model` に推論サーバー側のモデル ID を指定します。
3. 各サーバーの待ち受け先を `llamaServerUrl` に合わせます。マネージャーが順番に起動するので、このポートは空けておきます。

```bash
npm run manager -- --config manager.json
```

### 外部で起動した llama.cpp を使う

GPU ホストで次の 2 コマンドを別々の端末から実行します。[外部の Strata を使う手順](docs/manager.md#strataを外部で起動する場合)もあります。

```bash
llama-server --models-dir /path/to/models --no-models-autoload
npm run manager
```

## Hermes を接続する

以下は同じマシンで使う例です。別のマシンから接続する場合は、[待ち受け先と認証](docs/manager.md#認証)を設定し、`127.0.0.1` を GPU ホストのアドレスに置き換えます。

- **Hermes** — [プラグインを導入](HERMES.md)し、custom provider の `base_url` に `http://127.0.0.1:8090/llama/v1` を指定します。
- **Pi 互換拡張** — `pi install git:github.com/qkkk8402/pi-comfy-handoff` で拡張を導入します。`/login llama.cpp` に `http://127.0.0.1:8090/llama`、`/comfy` の接続設定に `http://127.0.0.1:8090` を指定します。


モデルを選んでメッセージを送ります。マネージャーに登録したモデルは、**選択後の最初の推論で自動的に切り替わります**。接続後は「60 秒だけ LLM を解放して」と頼むと、一時解放と復帰を試せます。

Hermes の環境変数を設定した端末からも、LLM を介さずに操作できます。

```bash
npm run handoff -- doctor
npm run handoff -- status
npm run handoff -- help
```

## 主な設定とコマンド

起動オプション、JSON 設定、既定値の順に優先されます。全オプションは `npm run manager -- --help` で確認できます。

| 起動オプション | JSON 設定 | 用途・既定値 |
| --- | --- | --- |
| `--host` / `--port` | `listenHost` / `listenPort` | マネージャーの待ち受け先。既定は `127.0.0.1:8090` |
| `--llama-url` | `llamaServerUrl` | 推論サーバー。既定は `http://127.0.0.1:8080` |
| `--comfy-url` | `comfyuiUrl` | ComfyUI。既定は `http://127.0.0.1:8188` |
| `--model` | `managedLlm.defaultModel` | 初回の推論でモデル名を省略した場合の既定値 |
| — | `autoSwitchModels` | `false` で初回接続後の切り替えを手動に変更 |
| `--gpu` | `gpu` | 複数の GPU から選択。AMD では `card1` など |

```bash
npm run models -- list                    # モデル名と状態を確認
npm run models -- switch citri-adaptive   # 設定例のモデルを事前にロード
```

## 詳細ガイド

- [推論サーバーの設定・認証・ログ](docs/manager.md)
- [Pi と pi-web](docs/pi.md) ／ [Hermes](HERMES.md)
- [ワークフロー・LoRA・生成例](docs/workflows.md)
- [VRAM の一時解放・状態確認・復旧](docs/operations.md)
- [開発とテスト](docs/development.md) ／ [全体設計](DESIGN.md) ／ [Hermes 連携の設計](HERMES-DESIGN.md)
