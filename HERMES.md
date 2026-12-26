# Hermes Agent から ComfyUI を使う

Hermes CLI と [Gateway のチャット連携](#gateway-のチャット連携) から操作できます。[独自スクリプトからの移行手順](docs/hermes-migration.md) も参照してください。GPU ホストは別マシンでも構いません。[GPU ホストの準備](README.md#gpuホストの準備)は Pi 版と同じです。Pi アプリの起動は不要です。

## インストール

Hermes を起動する環境に Node.js 22.19.0 以上を用意し、このリポジトリのルートで実行します。プラグインはリンク先のリポジトリからビルド済みのクライアントを探します。ディレクトリを移動した場合はリンクを張り直してください。

```bash
npm ci
npm run build
mkdir -p "${HERMES_HOME:-$HOME/.hermes}/plugins"
ln -s "$PWD/hermes/comfy-handoff" "${HERMES_HOME:-$HOME/.hermes}/plugins/comfy-handoff"
hermes plugins enable comfy-handoff
```

Hermes を起動するシェルで以下を設定します。プロジェクトは入力ファイルと出力の基準になる既存ディレクトリです。モデル ID には manager が公開するモデル ID（複数モデル設定では `managedLlm.models` のキー） を指定します。

```bash
export COMFY_PROJECT_ROOT=/absolute/path/to/project
export COMFY_MANAGER_URL=http://127.0.0.1:8090
export COMFY_MODEL_ID=MODEL_ID
```

認証を有効にしている場合は、同じ環境に `COMFY_MANAGER_TOKEN` を設定し、Hermes の custom endpoint の API キーにも同じ値を設定します。トークンをプロンプトやワークフローに書き込まないでください。クライアントは Pi の接続設定ファイルを読みません。

モデルを切り替えて `COMFY_MODEL_ID` が古くなった場合、Hermes クライアントはツール実行時に manager へ問い、ロード済みのモデルが 1 つならそれを優先します。`COMFY_MODEL_ID` は未ロード時（connect の対象）や複数のモデルがロードされている場合の指定として使われます。

## Hermes の設定

[Hermes の設定](https://hermesagent.com/docs/user-guide/configuration)に従い、使用するプロファイルの config.yaml に統合します。以下の MODEL_ID は上記の COMFY_MODEL_ID と一致させます。推論先は manager の /llama/v1 です。同じ GPU を使用する補助推論も manager を経由させてください。生成中の補助推論は拒否される場合があります。

```yaml
model:
  provider: custom
  base_url: http://127.0.0.1:8090/llama/v1
  default: "MODEL_ID"
```

長い動画生成では Hermes のツール実行期限に注意してください。確認した [Hermes の実装](https://github.com/NousResearch/hermes-agent/blob/db29502e96a658144b2498550114ad5843bd6c4a/agent/tool_executor.py)の既定は 420 秒です。次の例は 2 時間に延長します。**同じプロファイルの他のツールにも影響します**。必要な時間に合わせて調整してください。0 を指定すると該当の期限が無効になります。プラグインはこの設定を変更しません。

```yaml
timeouts:
  tools:
    sequential_call: 7200
    concurrent_batch: 7200
```

## Gateway のチャット連携

Hermes のチャットから `/comfy`、`/comfy-status`、`/comfy-cancel`、`/offload` を実行できます。LLM の推論を経由しません。送信者には対象プロジェクトと GPU の管理権限が渡ります。許可する相手は信頼できる運用者に限定してください。

1. Gateway が使うプロファイルでプラグインを有効にします。Node.js、ビルド済みクライアント、プロジェクト、Manager の環境変数が Gateway プロセスから利用できることを確認します。
2. チャットで `/whoami` を実行し、プラットフォーム名と送信者 ID を確認します。次の例を実際の値に置き換え、Gateway の環境変数または使用中のプロファイルの `.env` に設定します。複数の利用者はカンマで区切ります。

```dotenv
COMFY_GATEWAY_USERS=telegram:123456789,discord:987654321
```

3. 既定では指定した利用者の DM に限ります。グループ、チャンネル、スレッドも許可する場合は、さらに `COMFY_GATEWAY_CHATS=telegram:-1001234567890,discord:123456789` のように該当のチャット ID を指定します。**返信はその場の参加者全員に見えます**。表示にはモデル名、ファイルパス、実行 ID、エラーが含まれ得ます。
4. 旧 `offload-slash.patch` を適用している場合は、パッチの自動適用対象から外し、Hermes 本体を未適用状態に戻します。組み込みに同名のコマンドがある場合、Hermes はプラグインの `/offload` 登録をスキップします。旧 quick command も確認してください。
5. Gateway を再起動し、許可した DM で `/comfy status` と `/offload status` を確認します。Hermes 側の送信者制限やスラッシュコマンド制限がある場合はそちらも適用されます。許可リストにはハイフンを使った登録名を指定します。

| 操作 | Telegram | Discord |
|---|---|---|
| 通常の状態確認 | `/comfy status` | `/comfy` の args に `status` |
| ターン実行中の確認 | `/comfy_status` | `/comfy-status` |
| ターン中の生成キャンセル | `/comfy_cancel ID` を手入力 | `/comfy-cancel` の args に ID |
| VRAM 解放状態の確認 | `/offload status` | `/offload` の args に `status` |

未設定、送信者 ID 不明、ボットからの要求は拒否します。ローカル CLI には追加設定は不要です。Gateway での対応はスラッシュコマンドに限定し、LLM が呼び出す `comfy_generate` や `vram_offload` の既定の公開先は CLI のままです。出力は Gateway ホストのプロジェクトに保存され、チャットには自動添付されません。

## 初回接続と生成

Hermes で同じ custom endpoint の別の公開モデル名を選び、そのまま次のメッセージを送ります。`managedLlm` または子プロセス管理の Strata では、manager が推論要求の `model` に合わせて自動で切り替え、ロード完了後にその要求を転送します。選択しただけでは切り替わりません。`COMFY_MODEL_ID` を毎回変更する必要はありません。

同じモデルへの同時要求は1回の接続に合流します。切り替え中の別モデルへの要求、生成中やオフロード中の推論は既定で拒否されます。[生成中の推論待機](docs/hermes-migration.md#生成中の推論待機) は任意です。補助推論でもモデルが変わるため、意図しない切り替えを避けるには補助推論にも同じ公開名を使ってください。manager 設定の最上位で `"autoSwitchModels": false` を指定すると、初回接続を残して手動切り替えに戻せます。

接続失敗後や手動アンロード後は `/comfy status` で状態を確認し、GPU ホストで `npm run models -- switch MODEL_ID` を実行して対象を明示できます。モデルが未ロードで起動が難しいときは、下記の端末用コマンドから接続できます。ツールが表示されなければ `hermes plugins list` と `hermes tools` で有効化とツールセット `comfy_handoff` を確認します。

例えばプロジェクトに API 形式の portrait.json を置き、「comfy_workflow で portrait.json を検証し、問題がなければ comfy_generate で生成して保存先を教えて」と依頼します。

- `comfy_workflow` はワークフローの編集、検証、アップロード、サーバー上の保存、プリセット一覧に対応します。プリセットは `.comfy-handoff/presets.json` を優先し、なければ既存の `.pi/comfy-presets.json` を使います。 両方が存在しない場合は同梱の16件を使います。
- `comfy_generate` は path、paths（最大 32 件）、preset と inputs のいずれかで生成します。画像・動画はプロジェクトの `outputs/comfy/` に保存し、パスを返します。Pi 用の preview は提供しません。
- `comfy_model` は LoRA の一覧とダウンロードに対応します。GPU ホストの設定が適用されます。

## LLMの一時解放

[共通の仕様と復旧手順](docs/operations.md#llmを一時的に解放する)に従い、管理プロセスとクライアントを両方更新します。ツールを指定しない `vram_offload` は時間指定だけで使えます。ツールも実行する場合は、Hermesを起動する前に許可する名前をカンマ区切りで設定してください。

```bash
export COMFY_VRAM_OFFLOAD_TOOLS=terminal
```

```json
{
  "duration_seconds": 300,
  "tools": [
    { "name": "terminal", "arguments": { "command": "python upscale.py input.png" } }
  ]
}
```

実行先はHermesのツール環境です。指定した名前のうち、そのセッションで有効な対応ツールだけを呼び出せます。未設定の場合はツール実行を許可しません。承認やフックを通すためHermes内部の実行APIに依存します。対応APIを利用できない場合や許可されていないツールを指定した場合は解放前に拒否します。委譲やツール検索経由の呼び出し、`execute_code`、`terminal` のバックグラウンド実行は対象外です。Hermes側の実行期限にはモデルの解放と復帰の時間も含めてください。

`/offload status` の `offload.id` を使い、別端末からも下記のNode CLIで `cancel <id>` または `recover <id>` を実行できます。中断したツールは `resume` の対象外です。

## 中断と復旧

| コマンド | 操作 |
|---|---|
| `/comfy-status` | ターンの実行中にも状態を確認。3 秒で応答がない場合は再試行 |
| `/comfy status [--json]` | 現在の状態・実行 ID・処理段階を確認。JSON は明示指定 |
| `/comfy doctor` | Manager、モデル一覧、ComfyUI ノード数、期限超過、未取得記録を診断 |
| `/comfy models` ／ `/comfy switch MODEL` | 一覧を表示、または指定の公開モデルを接続。Hermes の推論先設定は変更しない |
| `/comfy wait-ready [秒]` | Manager の受付再開、推論数ゼロ、ロード済みモデルを確認。既定は 180 秒 |
| `/comfy pending` ／ `/comfy forget ID` | 待機記録を確認。Manager が追跡しなくなった ID のローカル記録だけを解除 |
| `/comfy repair` | 復旧待ちなら対象 ID の復旧を依頼。未ロードなら接続。稼働中は拒否 |
| `/comfy-cancel ID` | ターン中にもキャンセルを依頼 |
| `/offload status` | リースの状態・ID を確認 |
| `/offload cancel ID` ／ `/offload finish ID` | 準備中・実行中の中止は cancel。finish は state が offloaded で mode が held のときだけ使えます。 |
| `/comfy connect` | 設定された LLM をロードし、接続結果を確認。初回自動接続の失敗後や手動アンロード後の再接続にも使う |
| `/comfy resume` | このプロジェクトの待機・ダウンロードを再開 |
| `/comfy cancel <id>` | 指定した生成またはオフロードのキャンセルを依頼 |
| `/comfy recover <id>` | recovery_required の実行で manager の復旧処理を開始 |

### 切り替えたモデルがすぐ元に戻るとき

1. `/comfy models` で公開名を確認し、Hermesの会話で使うモデルに同じ公開名を選びます。自動切り替えが有効なら、そのモデルへの最初の推論でManagerがロードします。
2. 先に `/comfy switch MODEL` でロードした場合は、次のメッセージを送る前にHermes側の選択も合わせます。`selectionHint` に表示する案内はManager側の設定に基づきます。補助タスクや別セッションが古いモデルを指定していないかも確認してください。
3. 手動選択を維持するにはManagerの設定JSONの最上位に `"autoSwitchModels": false` を指定して再起動します。異なるモデルへの推論にはHTTP 409が返ります。起動直後の初回接続と明示的なロードは有効です。

Managerログの `model switch source=inference` で切り替え元と先を確認できます。失敗時の `/comfy status --json` では、`modelOperation.model` が要求先、`restoredModel` が復元したモデルです。起動時に終了コード2が出る場合は[エンジン別の起動引数](docs/manager.md#エンジン別の起動引数)も確認してください。

### 生成の中断と再開

ComfyUI生成中にHermes の /stop や実行期限で待機が中断しても、ホストの処理は継続します。まず状態を確認し、同じ生成を再依頼せずに resume してください。復旧が必要なときは recover の後、状態を確認して resume します。通常の /comfy コマンドは実行中のターンが終わるまで保留される場合があります。

**LLM が利用できないとき**は別端末で同じ環境変数を設定し、次のように操作できます。Node CLI は `COMFY_PROJECT_ROOT` を使い、未設定時にはカレントディレクトリを使います。

```bash
CLIENT=/absolute/path/to/pi-comfy-handoff/dist/src/hermes.js
cd "$COMFY_PROJECT_ROOT"
node "$CLIENT" status
# 目的に応じて status を connect、resume、cancel ID、recover ID に置き換える
```

実行記録はプロジェクトの `.hermes-comfy/` 以下に接続先別に保存します。manager が別の ID を追跡している場合は自動復旧を停止します。元の出力を GPU ホスト上で確認し、取得を断念する場合のみ `/comfy pending` で ID を確認して `/comfy forget ID` を実行します。Pi と Hermes の待機記録は別です。生成の切り替え前に、元のクライアントで取得を完了してください。

## 対応範囲とテスト

Gateway では送信元情報をハンドラーに渡す Hermes が必要です。分離されたプラグインホスト、リモートの作業環境へのファイル転送は対象外です。[設計と調査記録](HERMES-DESIGN.md)も参照してください。

`npm test` で既存の TypeScript テスト、`npm run test:hermes` で Python 3 と疑似 manager を使ったプラグインの結合テストを実行できます。
