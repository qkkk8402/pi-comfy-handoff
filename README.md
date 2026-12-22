# pi-comfy-handoff

[Hermes Agent での設定と使い方](HERMES.md)

Pi coding agentからComfyUIのワークフローを編集し、画像・動画を生成します。GPUホストの管理プロセスが、LLM（llama-serverまたはStrata）とComfyUIのモデル切替を担当します。Piは同じホストでも、別マシン・仮想OSでも実行できます。

```text
Pi ── 推論・生成要求 ──> VRAM管理プロセス
                          ├─ llama-server / Strata
                          └─ ComfyUI
```

## GPUホストの準備

Node.js 22.19.0以上が必要です。llama-serverとComfyUIは、管理プロセスと同じGPUホストで起動してください。

```bash
llama-server --models-dir /path/to/models --no-models-autoload
```

管理プロセスはllama-serverのrouter APIを使います。両サーバーは通常どおり別途起動し、Piからの推論と生成は管理プロセスを経由させます。同じGPUを使う他クライアントの同時操作は避けてください。

リポジトリを取得して管理プロセスを起動します。

```bash
git clone https://github.com/qkkk8402/pi-comfy-handoff.git
cd pi-comfy-handoff
npm ci
npm run build
npm run manager
```

既定値は管理プロセスが`127.0.0.1:8090`、llama-serverが`http://127.0.0.1:8080`、ComfyUIが`http://127.0.0.1:8188`です。

起動時オプションで接続先などを上書きできます。

```bash
npm run manager -- --host 127.0.0.1 --port 8090 \
  --llama-url http://127.0.0.1:8080 \
  --comfy-url http://127.0.0.1:8188
```

すべてのオプションは`npm run manager -- --help`で確認できます。起動オプションはJSON設定より優先され、JSON設定は既定値より優先されます。JSONを使う場合は`--config manager.json`を指定します。
別ホストからPiを接続する場合は`--host`に公開するインターフェースを指定します。ループバック以外で待ち受ける場合、認証トークンを設定しないとLoRAのダウンロードだけが拒否されます。

```json
{
  "listenHost": "127.0.0.1",
  "listenPort": 8090,
  "llamaServerUrl": "http://127.0.0.1:8080",
  "comfyuiUrl": "http://127.0.0.1:8188"
}
```

AMDではGPU指定に`"gpu": "card1"`、NVIDIAではインデックスやUUIDを使います。対象GPUが1枚なら自動検出します。

| CLI | JSON設定 | 空きVRAMを確認するタイミング |
| --- | --- | --- |
| `--generation-min-free-mib` | `generationMinFreeMiB` | LLMをアンロードした後、ComfyUIに生成を送る前 |
| `--min-free-mib` | `minFreeMiB` | ComfyUIのモデルを解放した後、LLMを再ロードする前 |

値はMiB単位です。実際に使うワークフローとLLMの単独実行時の計測を目安に設定してください。指定を省略した方向では、従来どおり空き容量の観測が安定するまで待ちます。

`COMFY_MANAGER_TOKEN`を設定すると、管理プロセスへの接続にBearer認証を要求します。Piから接続する場合は、Piの`/login llama.cpp`に管理プロセス用のトークンをAPIキーとして入力してください。トークンを使わない場合はAPIキーを空欄にします。通常は環境変数が未設定または空の場合、認証なしで接続できます。外部ネットワークに公開する場合は、認証トークンの設定やファイアウォールなどでアクセスを制限してください。別ホストから接続する場合のネットワーク準備は利用環境側で行います。

llama-serverやComfyUI自身に認証を設定した場合、ホスト側の`LLAMA_API_KEY`・`COMFYUI_API_KEY`にそれぞれ設定します。

### Strataを外部で起動する場合（既定）

複数モデルを切り替える場合は、次節の子プロセス管理を選べます。`strata` を省略するか、`"strata": { "processManagement": "external" }` を指定すると、従来どおり外部のStrataに接続します。

[Niko1221/Strata](https://github.com/Niko1221/Strata) の推論サーバーをモデル未ロードの状態で起動します。`terminal/serve/server.py` を直接起動する場合は `--lazy` を指定します。`strata launch` を使う場合は、モデル設定JSONまたは `run-defaults.json` に `"lazy_load": true` を設定します。[Strataの起動設定](https://github.com/Niko1221/Strata/blob/main/docs/TERMINAL_LAUNCH.md#defaults-for-every-launch)

モデルの管理はマネージャーに任せ、Strata側の自動アンロードは無効にします（`idle_unload_s` は未設定または `0`）。同じGPUのVRAMを共有するため、推論はマネージャーを経由させます。マネージャーが扱うのは、Strataサーバーに設定したLLM 1つです。

マネージャー側は `--llm-backend strata --llama-url http://127.0.0.1:8080` を指定します。JSON設定では `"llmBackend": "strata"` と `"llamaServerUrl": "http://127.0.0.1:8080"` を設定します。URLはStrataサーバーのルートです。StrataのAPIキーを使う場合は、マネージャーを起動する環境の `LLAMA_API_KEY` に設定します。

pi-webでは、既存の `llama.cpp` プロバイダーのBase URLに `http://HOST:8090/llama/v1`、`/comfy` の接続先に `http://HOST:8090` を設定します。Strataが公開するモデルIDを選びます。モデル未ロード時は最初の推論要求を受けたマネージャーがモデルをロードしてから要求を転送します。以降は画像生成の前にモデルをアンロードし、生成後に再ロードします。pi-webからマネージャーへの認証には `COMFY_MANAGER_TOKEN` を使います。

マネージャーが生成後のモデル復元や推論で Strata のエンジン停止を確認した場合は、その生成からの切り替えにつき一度だけモデルの復旧を試みます。復旧中は新規推論を待たせず一時的に拒否します。失敗した推論は、復旧が完了してから再実行してください。自動復旧に失敗した場合は `/comfy` でエラーを確認し、「LLMを接続（現在のモデル）」または「生成の待機・復旧を続ける」を選びます。

### Strataを子プロセスとして起動してモデルを切り替える場合

#### 初回設定

GPUホストでComfyUIを起動し、同じポートを使う外部のStrataは停止します。マネージャーが管理するStrataは同時に1プロセスです。

リポジトリのルートで[設定例](examples/manager.strata-managed.json)をコピーします。既に `manager.json` がある場合は、既存の認証・VRAM設定を残し、設定例の `llmBackend`、`llamaServerUrl`、`strata` を反映してください。

```bash
cp -n examples/manager.strata-managed.json manager.json
```

`manager.json` を編集します。

1. `strata.command` にPython実行ファイル、`cwd` にStrataのディレクトリを指定します。マネージャーが起動から終了まで管理できるよう、フォアグラウンドで動く [server.py](https://github.com/Niko1221/Strata/blob/main/terminal/serve/server.py) を使います。同じポートで別のStrataを起動しないでください。
2. `args` のホスト・ポートを `llamaServerUrl` と一致させます。接続先はローカルのHTTPルートです。`--lazy` と `--idle-unload 0` を指定し、起動直後はモデル未ロードにします。認証を使う場合はStrata用の `STRATA_API_KEY` とマネージャー用の `LLAMA_API_KEY` に同じ値を設定します。
3. `profiles` の `--config` のパスを実際のStrataエンジン設定JSONに変更します。`models` のキーには各サーバーが `/health` の `model` で返すIDを使い、`defaultModel` に起動時のIDを指定します。

#### 起動とモデル切替

GPUホストでマネージャーを起動します。

```bash
npm run build
npm run manager -- --config manager.json
```

1. pi-webの `llama.cpp` プロバイダーのBase URLに `http://HOST:8090/llama/v1`、`/comfy` の接続先に `http://HOST:8090` を設定します。`HOST` はGPUホストのアドレスです。同じマシンで使う場合は `127.0.0.1` を指定します。
2. 起動直後は `defaultModel` のサーバーだけが動作し、LLMは未ロードです。pi-webで `model-a` を選ぶと、最初の推論要求を受けたマネージャーがモデルをロードしてから要求を転送します。
3. `model-b` に切り替えるには、pi-webで `model-b` を選んで `/comfy` →「LLMを接続（現在のモデル）」を実行します。推論リクエストだけでは切り替わりません。生成中は完了を待ってから操作してください。
4. `/comfy status` で接続結果を確認します。終了するときはマネージャーの端末で Ctrl+C を押します。

#### モデルの追加と起動引数

例えば3つ目のモデルを追加するには、`strata.profiles` に `"c": ["--config", "/opt/Strata/configs/model-c.json"]`、`strata.models` に `"model-c": { "preset": "single", "profile": "c" }` を追加し、マネージャーを再起動します。モデル固有の引数だけで起動できる場合は `preset` と `profile` を省略できます。

**引数の指定順**は `strata.args` → `presets[モデルのpreset]` → `profiles[モデルのprofile]` → モデル個別の `args` です。各配列は1要素が1引数です。シェル展開や重複フラグの削除はしません。設定例の `model-b` では共通引数に `--parallel 1`、`--config /opt/Strata/configs/model-b.json`、`--strict-model` が順に加わります。

`presets` と `profiles` はマネージャー内で再利用する引数セットです。[strata launch](https://github.com/Niko1221/Strata/blob/main/docs/TERMINAL_LAUNCH.md) の保存済みプリセット名を自動検索する機能はありません。既存の設定を利用するには、対応するエンジン設定JSONを `--config` で指定してください。起動コマンドと引数はホスト側の信頼できる設定ファイルだけで管理してください。

別モデルに接続するときだけ旧サーバーを終了し、同じポートで新しいサーバーを起動します。画像・動画生成の前後は同じプロセスに対してアンロードと再ロードを行います。`startupTimeoutMs` と `stopTimeoutMs` で起動待ちと終了待ちの時間をミリ秒で設定できます。マネージャーの通常終了時には子プロセスも終了します。

#### 起動や切替に失敗した場合

- **起動できない場合**はマネージャーの端末でエラーを確認します。ポートが使用中なら、既存サーバーを停止するか、`llamaServerUrl` と `--port` を一緒に変更してください。
- **切替先が起動しない場合**は `/comfy status` を確認します。旧モデルには自動で戻らないため、元のモデルを選んでもう一度接続してください。設定ファイルを修正した場合はマネージャーを再起動します。
- **生成中にマネージャーが停止した場合**は、再起動時に保存済みのモデルIDが `defaultModel` より優先されます。そのモデルの設定を残したまま、`/comfy` →「生成の待機・復旧を続ける」を選んでください。

## 管理プロセスのログ

通常は日時とともに、実行ID、モデル切替、ワークフローの実行段階、VRAM解放待ち、取り消し・復旧の状態を出力します。生成開始からLLM復帰までの処理中は、30秒ごとに経過時間と取得可能なVRAM統計も出力します。

`/llama`のモデルロード要求は、管理プロセスがGPU操作を予約した時点でHTTP 202を返し、Piはモデル状態の確認を続けます。ロード中は推論と他のGPU操作を拒否します。モデル状態SSEは中間状態を誤認しないよう管理プロセス経由では無効化し、Piはモデルカタログをポーリングします。ロード失敗はモデルカタログで「未ロード」として表示し、Piから再試行できます。失敗時は`/comfy status`にもモデル操作の段階・経過時間・エラーを表示します。アンロード失敗は元のモデル状態をカタログに表示し、HTTPエラーと`/status`で診断できます。通信が一時的に切れた場合、`GET /models`だけは`UND_ERR_SOCKET`・`ECONNRESET`・`EPIPE`に限り合計要求時間内で1回だけ再試行します。HTTPエラー、応答形式エラー、タイムアウト、POST要求は再試行しません。再試行と回復の記録は通常の`info`ログに出力し、HTTP経路・応答時間とロード待機中のモデル状態変化は`debug`ログで確認できます。

詳細を確認する場合はログレベルを変更します。

```bash
npm run manager -- --log-level debug
```

`--log-level`は`silent`・`error`・`info`・`debug`を指定でき、既定値は`info`です。JSON設定では`"logLevel": "debug"`と指定します。`debug`ではHTTP要求の結果やVRAM確認の詳細も表示します。トークンやプロンプト本文はログに出力しません。

## Piの設定

拡張をインストールします。

```bash
pi install git:github.com/qkkk8402/pi-comfy-handoff
```

ソースを直接使う場合は、Piを次のように起動できます。

```bash
pi -e /path/to/pi-comfy-handoff/src/extension.ts
```

Piの推論接続も管理プロセスに向けます。

1. `/login llama.cpp`で`http://GPU_HOST:8090/llama`を登録する。
2. `/model`で使用するモデルを選択する。
3. `/comfy`のメニューから接続設定を開き、管理プロセスのURL`http://GPU_HOST:8090`を登録する。

同一ホストなら`GPU_HOST`は`127.0.0.1`です。llama-serverへ直接接続すると、管理プロセスの推論制御を経由しません。
`/login llama.cpp`で保存したAPIキーは、認証時の`LLAMA_BASE_URL`が管理プロセスの`/llama`エンドポイントと一致するとき、ComfyUI操作にも自動で使われます。接続先が異なる場合はPiの認証キーを送らず、必要なら`COMFY_MANAGER_TOKEN`（または`apiKeyEnv`で指定した環境変数）を使います。同じ接続先ではPiのログインキーを優先し、未ログイン時は環境変数へフォールバックします。

LLMが未ロードの状態で最初の推論要求を受けると、管理プロセスが選択モデルへの接続を自動で開始し、ロード完了後にその推論要求を転送します。同じモデルへの要求が同時に届いても、ロードは1回だけです。接続中に別モデルを指定した要求は拒否されるため、モデル切替は推論が止まっている状態で`/comfy`から行ってください。初回自動接続に失敗した場合や、手動でモデルをアンロードした後は、自動再試行せず`/comfy`から「LLMを接続（現在のモデル）」を実行してください。

推論リクエストのJSON本文はモデルIDを確認するために読み込むので、上限は10 MiBです。

推論より先に画像生成を実行する場合は、あらかじめ手動でLLMを接続してください。画像生成の要求だけでは初回ロードは始まりません。

`/comfy`は状態に応じた操作メニューを開きます。接続先はプロジェクトの`.pi/comfyui.json`へ保存し、再起動なしで反映します。URL入力の空Enterは現在値を維持し、Escは保存せず終了します。設定メニューから既定の`http://127.0.0.1:8090`に戻すこともできます。管理プロセスに接続できない場合でも設定メニューを開けます。

ComfyUIツールは既定で有効です。切替状態は`.pi/comfyui.json`に保存され、Piの再起動後も維持されます。「ComfyUIツールを無効にする」を選ぶと、次の推論リクエストからツールと説明・ガイドラインがLLMに送られなくなります。切替はPiがアイドルのときだけ行えます。会話履歴には影響しません。無効中の`/comfy`は管理プロセスへ通信せず、状態表示と再有効化を行えます。再有効化後は次の推論リクエストからツールを利用できます。

生成中・復旧待ちには接続変更を拒否します。先にメニューから待機・復旧を続けてください。llama.cppのログインURLも変更する場合は、別途`/login llama.cpp`を実行してください。

JSONで設定する場合:

```json
{
  "managerUrl": "http://127.0.0.1:8090",
  "outputDir": "outputs/comfy",
  "enabled": true
}
```

`outputDir`と`stateDir`はPi側のパスです。`apiKeyEnv`でトークンを読む環境変数名を変更できます。`enabled`は省略時に`true`です。JSONを手編集した場合はPiを再起動してください。

### agegr/pi-web で使う

Pi Web が使用する Pi のエージェントディレクトリにこの拡張をインストールし、新しいセッションを開始します。このチェックアウトを直接使う場合は、同じ Pi 環境で `pi install /absolute/path/to/pi-comfy-handoff` を実行します。通常の作業セッションで `/comfy status` を開いて接続を確認できます。

Pi 本体と pi-web のどちらでも、`/comfy` でマネージャーの URL を保存すると、その場で疎通と認証の結果を確認できます。「LLMを接続（現在のモデル）」を選ぶと、ステータス欄に進捗と最新の結果が表示されます。ロード中に通信が切れた場合は、マネージャー側で処理が続いていることがあります。

生成ツールは待機中の段階を Pi Web に通知します。生成時に `preview: true` を指定すると、プロジェクト内にダウンロードした対応画像のうち、1 MiB 以下の最初の1枚をツール結果に添付できます。画像対応モデルでは添付画像もモデルの入力になります。元の生成ファイルは従来どおり `outputDir` に保存されます。

## LLMを一時的に解放する

Pi・[Hermes](HERMES.md#llmの一時解放) から `vram_offload` を呼べます。更新後に `npm run build` を実行し、GPUホストの管理プロセスとエージェントを再起動してください。Piでは `/comfy` でツールを有効にします。既存の設定と同様にComfyUIも起動しておきます。

例えば「60秒だけLLMを解放して」と頼むと、エージェントは次の引数で呼び出せます。

```json
{ "duration_seconds": 60 }
```

Piでエージェント側のGPU処理を実行する例です。スクリプトは事前に用意します。

```json
{
  "duration_seconds": 600,
  "tools": [
    { "name": "bash", "arguments": { "command": "python transcribe.py audio.wav" } }
  ],
  "reload_on_complete": true,
  "stop_on_error": true
}
```

- `duration_seconds` は1以上の整数です。上限は管理プロセスの `offloadMaxSeconds` または `--offload-max-seconds` で設定でき、既定は3600秒です。LLMを解放し、VRAMが安定した時点で計測を始めます。承認待ちも時間に含みます。
- `tools` は最大32件で、記載順に実行します。Piでは `ctx.executeTool` 対応版（開発時のSDKは1.5.0）が必要です。呼び出し可能なツールと引数を事前に確認し、実行時に通常の権限チェックを通します。管理プロセスへツール名・引数・結果は送信しません。
- 指定したツールが終わると復帰します。`reload_on_complete: false` またはツールなしの場合は期限まで待ちます。最初の失敗で残りを中止して復帰します。`stop_on_error: false` なら続行します。
- 解放したLLMを使わずに再開を指示できる場合のみ、`hold_on_error: true` を指定できます。途中失敗で停止し、残りのツールがあり、リースの残り時間が60秒を超える場合に復帰を保留します。`resumable: true` が返ったら、同じ `duration_seconds` とツール一覧に、結果の `resume` と `resume_from`（0始まり）を指定して再送します。`next_tool_index` は失敗したツールの次を指します。失敗したツールを修正して再試行するには、その1つ前の番号を指定します。期限は延長されず、期限切れで自動復帰します。
- 再開には1件以上のツールが必要です。`resume_from` は `resume` と一緒に指定し、0以上、ツール数未満の整数を使います。省略すると先頭から実行します。範囲外の指定を拒否した場合、保留中のリースはそのままなので、番号を修正して再送できます。
- 管理プロセスは保留中のリースに限り、1回の保留につき1件の再開を受け付けます。同じリースへの再開要求が競合すると、後続の要求には HTTP 409 を返します。実行中のツールと復帰処理は先に再開したクライアントが引き続き管理します。
- 同じLLMでの推論、再帰呼び出し、ComfyUI生成、バックグラウンド処理を避けてください。`vram_offload` と `comfy_*` の直接指定は拒否します。別マシンのGPUを使うにはSSHなどで対象ホスト上で実行し、終了まで待つツールを指定します。
- 結果の `model_restored` はLLM復帰の成否です。各処理の成否は `results` と `tools_failed` で確認します。出力はテキストのみで、1件4000文字、合計16000文字までです。長い結果は実行ツール側でファイルに保存してください。

### オフロードの中断と復旧

`/comfy status` で状態を確認し、Piの `/comfy` メニューからキャンセルや復旧を依頼できます。管理プロセスの `GET /status` では `offload.id` と `offload.state` を確認できます。期限の `expiresAt` はUNIX時刻のミリ秒です。

期限到達時と手動キャンセル時にはツールへ停止を要求します。終了を確認するか、30秒の猶予が過ぎると管理プロセスがVRAMの空きとComfyUIのキューを確認し、元のモデルの再ロードを試みます。ツールによっては停止要求を無視できます。残存プロセスの強制終了は行いません。復帰時に必要な空き容量は、解放前後のVRAM差分と `minFreeMiB` の大きい方です。必要に応じてGPUに合わせて設定してください。

切断時にも管理プロセスが期限を管理します。再起動時には状態ディレクトリの `offload.json` から期限を引き継ぎます。復帰できない場合は `recovery_required` となり、推論を停止したままにします。残存処理やVRAM不足を解消してから復旧を依頼してください。ツールを自動で再実行することはありません。

## ワークフローと生成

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

サーバー上のワークフローは画面用JSONもそのまま扱えます。API形式への変換やユーザー切替は行いません。一覧が返す`workflows/portrait.json`のようなパスを`get`や`save`の`path`にそのまま渡せます。`.json`以外は一覧から除外されます。既存ファイルを上書きするときだけ`overwrite: true`を指定します。例: `{"action":"get","path":"workflows/portrait.json"}`。

従来の`comfy_upload`、`comfy_inspect`、`comfy_server_workflow`、`comfy_validate`、`comfy_presets`は`comfy_workflow`へ移行しました。たとえばアップロードは`{"action":"upload","path":"inputs/photo.png"}`、ノード仕様の取得は`{"action":"nodes","nodeClass":"KSampler"}`、プリセット一覧は`{"action":"presets"}`です。旧ツール名ではなく、`action`と必要な引数を指定してください。`comfy_generate`は従来どおり生成に使います。

ComfyUI画面のキャンバス形式との同期は対象外です。

### LoRAを追加する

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

- Hugging Faceの公開LoRAとCivitaiのLoRA（`.safetensors`）に対応します。配布ページのURLやトークン付きURLは使わないでください。
- `loraMaxBytes` は1ファイルの上限です。省略時は1 GiBです。ディスクの合計使用量には上限を設けていません。
- 管理プロセスがGPUホストへ直接保存します。同名ファイルは上書きしません。取得後は `list` で名前を確認し、ワークフローの `LoraLoader` に指定してください。ダウンロードだけで生成設定は変わりません。

#### Civitaiの認証が必要な場合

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

### 定番ワークフローをプリセットとして使う

API形式でエクスポートしたワークフローをプロジェクト内に置き、`.pi/comfy-presets.json` に名前と変更を許可する入力を定義します。[設定例](examples/comfy-presets.example.json) と [標準のテキスト画像生成ワークフロー](examples/text-to-image.api.json) を使う場合は、プロジェクトルートから次のように配置します。

```bash
mkdir -p .pi workflows
cp /path/to/pi-comfy-handoff/examples/comfy-presets.example.json .pi/comfy-presets.json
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

### 実行と出力

例:

> ComfyUIのノード仕様を確認して、workflows/portrait.jsonをAPI形式で作成してください。検証して生成し、出力の保存先を教えてください。

生成要求はホスト側へ保存してから実行します。管理プロセスは新しい推論を止め、実行中の推論終了を確認し、LLMを解放して生成します。完了後にComfyUIを解放し、メモリ確認とLLM復帰を終えてから推論を再開します。

Piは短いHTTP要求で状態を繰り返し確認します。待機時間全体の上限は設けず、進捗を表示します。一時的な接続失敗では待機を継続します。管理プロセスがComfyUIの履歴やキューを読むときに一時エラーが起きた場合は、その読み取りだけを1回再試行します。待機中にPiの中断操作を行っても、ホストの生成は取り消しません。

生成結果は管理プロセス経由でPi側の`outputDir`へ保存します。共有フォルダーは不要です。

## 状態確認・再開・復旧

Piで`/comfy`を入力すると、現在の状態に応じたメニューが開きます。

- 「状態を表示」: 実行状況、選択モデル、VRAM、エラーと次にできる操作を表示します。`/comfy status`でも確認できます。
- 「生成の待機・復旧を続ける」: 保存した待機記録または未完了の生成がある場合に表示します。実行中なら待機を再開し、復旧待ちならホスト側の復旧完了まで待ちます。生成は再送しません。生成済みの部分出力も取得します。出力取得に失敗した場合は待機記録を残し、同じ項目から再試行できます。ホストに該当する未完了の生成がない古い待機記録も、この操作で整理します。
- 「生成をキャンセル」: 実行中・復旧待ちに表示します。確認画面で「キャンセルする」を選ぶとホスト側へ中止を依頼します。依頼直後は後処理が続くため、状態表示の段階とエラーも確認してください。
- 「LLMを接続（現在のモデル）」: 未解決の生成や待機記録がない場合に表示します。Piで選択中のモデルをロードします。モデルの選択・管理は`/model`・`/llama`でも行えます。
- 「接続設定」: 管理プロセスのURLを変更するか、既定値に戻します。

UIを使わない実行では、`/comfy`も状態表示のみを行います。ツール無効中はローカルで無効状態を表示します。

Piの終了、ツールの無効化、通信切断によってホストの生成を取り消しません。ツールを無効にしてもPi側の生成待機記録は保持されます。Pi再起動後にツールを再有効化すれば`/comfy`から待機を再開できます。OS・外部ツールによるPiプロセスの強制終了そのものを防ぐ機能はありません。

ComfyUIが停止した場合は、同じ接続先で起動し直してから待機・復旧を続けてください。管理プロセスが再起動した場合、未完了の実行は復旧待ちとし、生成を自動再送しません。状態が不明な間は推論と新しい生成を拒否します。

管理プロセスのジョブ記録が破損して読み取れない場合は、推論を停止したまま記録の読み取りエラーをログに残します。記録を復元できたら、明示的な復旧を実行できます。

### 生成が失敗したとき

| 状況 | 動作と復旧手順 |
|---|---|
| ノードの実行エラーなど、失敗が確定した | ComfyUIの解放とLLM復帰を自動で行います。後処理まで成功すれば失敗状態で終了し、次の生成や推論を実行できます。 |
| 通信断で結果が分からない、メモリ解放やLLM復帰に失敗した | 復旧待ちとして記録を保持し、推論と新規生成を停止します。接続やサーバーを直してから、`/comfy` →「生成の待機・復旧を続ける」を選んでください。 |
| 生成は終了したが、Pi側への出力取得に失敗した | Pi側の待機記録を保持します。保存先や接続を直してから、同じメニュー項目で出力取得を再試行します。 |

復旧時にも状態を確認できなければ復旧待ちのまま残し、原因を解消してから再試行できます。ComfyUIの再起動などで履歴とキューから実行が消えた場合は、キューが空であることを確認して失敗扱いで後処理します。取得できない出力の再生成は自動では行いません。送信応答が失われてComfyUIのprompt IDを取得できなかった場合も、キューが空でも生成成功とは判定しません。

## VRAMの確認

ホスト側でGPU全体の総容量・使用量・空き容量を取得します。

- AMD/Linux: `amdgpu`ドライバーのsysfsを読み取ります。
- NVIDIA: `nvidia-smi`で取得します。
- ホスト統計を取得できない環境: ComfyUIのGPU統計を使います。

ホスト統計が利用できる場合は取得元と数値を状態表示に含めます。選択済みのホスト統計が途中で取得できなくなった場合は切替を止めます。モデルの解放状態、キュー、メモリ統計の安定と、設定されていれば空き容量の閾値を確認します。統計の安定だけでOOMを完全に防ぐことはできません。

改修前の実装では、AMD RX 7900 XTXでSDXLの512×512画像生成、生成中の推論・手動ロードの拒否、生成後のQwenモデル復帰と推論を確認した記録があります。ノード実行エラーからの自動復帰と、検証用にメモリ解放APIを失敗させた後のメニュー操作による復旧・再生成も、そのときの検証に含まれます。今回追加した機能は模擬サーバーとPi SDKを使って検証しました。

## 開発

```bash
npm run check
npm test
```
