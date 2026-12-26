# ComfyUIツールとワークフロー

Piからワークフローを編集・検証し、ComfyUIで生成する手順です。

## ワークフローの編集と検証

Pi拡張はワークフロー操作を`comfy_workflow`にまとめています。`action`で操作を選び、必要な引数を`action`と同じ階層に指定します。

| action | 用途 | 主な引数 |
| --- | --- | --- |
| `upload` | プロジェクト内の入力ファイルをComfyUIへアップロード | `path` |
| `nodes` | ComfyUIのノードクラス一覧、または指定クラスの仕様を取得 | `nodeClass`（任意。省略すると一覧） |
| `inspect` | プロジェクト内のAPI形式ワークフローを要約 | `path` |
| `create` | API形式ワークフローを作成 | `path`, `workflow` |
| `patch` | API形式ワークフローを編集 | `path`, `patches` |
| `list` | ComfyUIサーバーの`workflows/`内のJSONを一覧 | なし |
| `get` | サーバー上のワークフローJSONを取得 | `path` |
| `save` | サーバー上の`workflows/`へJSONを保存 | `path`, `workflow`, `overwrite`（任意） |
| `validate` | API形式ワークフローをComfyUIのノード仕様と照合 | `path` |
| `presets` | プロジェクトのプリセットと入力定義を一覧 | なし |

サーバー上のワークフローは画面用JSONもそのまま扱えます。API形式への変換やユーザー切替は行いません。一覧が返す`workflows/portrait.json`のようなパスを`get`や`save`の`path`にそのまま渡せます。`.json`以外は一覧から除外されます。既存ファイルを上書きするときだけ`overwrite: true`を指定します。取得例は `{"action":"get","path":"workflows/portrait.json"}` です。

従来の`comfy_upload`、`comfy_inspect`、`comfy_server_workflow`、`comfy_validate`、`comfy_presets`は`comfy_workflow`へ移行しました。たとえばアップロードは`{"action":"upload","path":"inputs/photo.png"}`、ノード仕様の取得は`{"action":"nodes","nodeClass":"KSampler"}`、プリセット一覧は`{"action":"presets"}`です。旧ツール名ではなく、`action`と必要な引数を指定してください。`comfy_generate`は従来どおり生成に使います。

ComfyUI画面のキャンバス形式との同期は対象外です。

## LoRAを追加する

Piの `comfy_model` で、ComfyUIが認識しているLoRAの一覧を確認できます。ダウンロードが無効でも一覧は取得できます。

```json
{ "action": "list" }
```

ダウンロードは既定で有効です。標準のローカル構成では設定は不要です。ダウンロード時に管理プロセスがComfyUIに問い合わせ、登録されている先頭のLoRAディレクトリを保存先にします。

無効にするにはGPUホストの `manager.json` に次の設定を追加し、管理プロセスを再起動します。保存先を指定済みでも無効化が優先されます。

```json
{ "loraDownloadsEnabled": false }
```

保存先を変更する場合や、自動検出できない場合は `loraDirectory` を指定してください。自動検出はComfyUIの接続先がループバックで、管理プロセスから同じディレクトリを参照できる場合に使えます。保存先には管理プロセスの書き込み権限が必要です。

```json
{
  "loraDirectory": "/path/to/ComfyUI/models/loras",
  "loraMaxBytes": 1073741824
}
```

`npm run manager -- --config manager.json` で起動します。ループバック以外で待ち受ける場合は、管理プロセスに16文字以上の `COMFY_MANAGER_TOKEN` を設定し、Piにも同じトークンを設定してください。

Piに「このURLのLoRAを追加して」と依頼します。次の例のURLは対象ファイルのダウンロードURLに置き換えてください。

```json
{ "action": "download", "url": "https://huggingface.co/owner/repo/resolve/main/example.safetensors" }
```

CivitaiではモデルのバージョンIDを使います。

```json
{ "action": "download", "url": "https://civitai.com/api/download/models/123456" }
```

- Hugging FaceのLoRAとCivitaiのLoRA（`.safetensors`）に対応します。配布ページのURLやトークン付きURLは使わないでください。
- `loraMaxBytes` は1ファイルの上限です。省略時は1 GiBです。ディスクの合計使用量には上限を設けていません。
- 管理プロセスがGPUホストへ直接保存します。同名ファイルは上書きしません。取得後は `list` で名前を確認し、ワークフローの `LoraLoader` に指定してください。ダウンロードだけで生成設定は変わりません。

### Hugging Face から 401 または 403 が返る場合

まずリポジトリ名、リビジョン、ファイルのパスを確認してください。401 だけではファイルの有無は判定できません。[アクセス制限付きモデル](https://huggingface.co/docs/hub/models-gated) では事前にアカウントの利用承認を確認します。

GPU ホストの Manager にのみ、対象に読み取り権限を持つトークンを環境変数 `HF_TOKEN` で設定して再起動します。変数名は `manager.json` の `hfTokenEnv` で変更できます。トークンを JSON、URL、チャットには書かないでください。Manager を利用できるユーザーに取得を許可する範囲に権限を絞ってください。

Manager は最初に匿名でアクセスし、元の Hugging Face URL が 401 または 403 を返した場合だけ同じ URL へ認証付きで1度再試行します。リダイレクト先や Civitai にはこの認証ヘッダーを送りません。

### Civitaiの認証が必要な場合

キーを設定しなくても、ログイン不要のモデルを取得できます。ログインが必要なモデルには、[Civitaiのアカウント設定](https://civitai.com/user/account)でモデルの読み取り権限を持つAPIキーを作成し、GPUホストの管理プロセスにだけ環境変数 `CIVITAI_API_KEY` を設定します。管理プロセスが使うアカウントにダウンロード権限が必要です。

Bashでは次のように起動すると、入力したキーをコマンド履歴に残さずに済みます。設定ファイルを使う場合は起動コマンドの末尾に `-- --config manager.json` を追加してください。

```bash
(
  read -rsp 'Civitai API key: ' CIVITAI_API_KEY || exit 1
  printf '\n'
  export CIVITAI_API_KEY
  npm run manager
)
```

環境変数名を変更する場合だけ、`manager.json` に `"civitaiApiKeyEnv": "MY_CIVITAI_KEY"` のように名前を指定します。キーの値はJSON、Piの設定、会話、URLに書かないでください。Piから渡すURLは上の例と同じです。管理プロセスは最初のCivitai APIリクエストにだけ認証ヘッダーを付けます。

管理プロセスのダウンロード機能を使える利用者は、そのキーの権限でモデルを取得できます。共有環境では接続できる利用者を制限してください。Piのシェルからもキーを隔離する必要がある場合は、管理プロセスを別のOSユーザーやホストで実行してください。

## 定番ワークフローをプリセットとして使う

Hermes と Pi は同じファイルを読みます。共通設定がない場合は従来の `.pi/comfy-presets.json` を使います。両方存在する場合は共通設定を優先し、マージはしません。両方とも存在しないプロジェクトでは、Hermes は[同梱の16プリセット](hermes-migration.md#プリセットを導入する)を利用でき、Pi の一覧は空になります。空のマニフェストを置くと一覧は空になり、壊れた設定はエラーになります。

API形式でエクスポートしたワークフローをプロジェクト内に置き、`.comfy-handoff/presets.json` に名前と変更を許可する入力を定義します。[設定例](../examples/comfy-presets.example.json) と [標準のテキスト画像生成ワークフロー](../examples/text-to-image.api.json) を使う場合は、プロジェクトルートから次のように配置します。

```bash
mkdir -p .comfy-handoff workflows
cp /path/to/pi-comfy-handoff/examples/comfy-presets.example.json .comfy-handoff/presets.json
cp /path/to/pi-comfy-handoff/examples/text-to-image.api.json workflows/text-to-image.api.json
```

`comfy_workflow` の `presets` action で名前と入力を確認できます。生成例では `checkpoint` に ComfyUI にインストール済みのチェックポイント名を渡します。

```json
{
  "preset": "text-to-image",
  "inputs": { "prompt": "夕暮れの灯台、水彩画", "checkpoint": "my-model.safetensors", "width": 768 },
  "preview": true
}
```

各入力の `nodeId` と `input` はワークフロー内の変更先です。型は `string`、`number`、`integer`、`boolean` のいずれかです。`required: true` の入力は生成ごとに指定し、省略した任意入力にはワークフローの値を使います。変更はその実行にだけ適用されます。既存の `path` や `paths` を使う呼び出しも利用できます。

## 実行と出力

Piには、例えば次のように依頼します。

> ComfyUIのノード仕様を確認して、workflows/portrait.jsonをAPI形式で作成してください。検証して生成し、出力の保存先を教えてください。

生成要求はホスト側へ保存してから実行します。管理プロセスは新しい推論を止め、実行中の推論終了を確認し、LLMを解放して生成します。完了後にComfyUIを解放し、メモリ確認とLLM復帰を終えてから推論を再開します。

Piは短いHTTP要求で状態を繰り返し確認します。待機時間全体の上限は設けず、進捗を表示します。一時的な接続失敗では待機を継続します。管理プロセスがComfyUIの履歴やキューを読むときに一時エラーが起きた場合は、その読み取りだけを1回再試行します。待機中にPiの中断操作を行っても、ホストの生成は取り消しません。

生成結果は管理プロセス経由でPi側の`outputDir`へ保存します。共有フォルダーは不要です。

## 関連資料

- [Piの接続とプロジェクト設定](pi.md)
- [生成が失敗したときの復旧](operations.md#生成が失敗したとき)
