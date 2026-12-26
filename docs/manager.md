# GPUホストと管理プロセスの設定

管理プロセスとComfyUIは同じGPUホストで実行します。既定構成の準備は[クイックスタート](../README.md)を参照してください。推論と生成は管理プロセス経由で実行し、同じGPUを使う他のクライアントからの直接操作を避けてください。

## 管理プロセスの接続設定

既定の外部 llama.cpp 構成ではルーターAPIを使います。GPUホストで `llama-server --models-dir /path/to/models --no-models-autoload` を実行してから、管理プロセスを起動します。

既定値は管理プロセスが`127.0.0.1:8090`、llama-serverが`http://127.0.0.1:8080`、ComfyUIが`http://127.0.0.1:8188`です。

起動時オプションで接続先などを上書きできます。

```bash
npm run manager -- --host 127.0.0.1 --port 8090 \
  --llama-url http://127.0.0.1:8080 \
  --comfy-url http://127.0.0.1:8188
```

すべてのオプションは`npm run manager -- --help`で確認できます。起動オプションはJSON設定より優先され、JSON設定は既定値より優先されます。設定ファイルを明示するには `--config manager.json` を指定します。指定を省略すると、作業ディレクトリにある `comfy-manager.json` を読み込みます。
別ホストからPiを接続する場合は`--host`に公開するインターフェースを指定します。ループバック以外で待ち受ける場合、認証トークンを設定しないとLoRAのダウンロードだけが拒否されます。

```json
{
  "listenHost": "127.0.0.1",
  "listenPort": 8090,
  "llamaServerUrl": "http://127.0.0.1:8080",
  "comfyuiUrl": "http://127.0.0.1:8188"
}
```

## 認証

16文字以上の `COMFY_MANAGER_TOKEN` を設定すると、管理プロセスへの接続にBearer認証を要求します。Piから接続する場合は、Piの`/login llama.cpp`に管理プロセス用のトークンをAPIキーとして入力してください。トークンを使わない場合はAPIキーを空欄にします。通常は環境変数が未設定または空の場合、認証なしで接続できます。外部ネットワークに公開する場合は、認証トークンの設定やファイアウォールなどでアクセスを制限してください。別ホストから接続する場合のネットワーク準備は利用環境側で行います。

llama-serverやComfyUI自身に認証を設定した場合、ホスト側の`LLAMA_API_KEY`・`COMFYUI_API_KEY`にそれぞれ設定します。

## VRAMの設定

AMDではGPU指定に`"gpu": "card1"`、NVIDIAではインデックスやUUIDを使います。対象GPUが1枚なら自動検出します。

| CLI | JSON設定 | 空きVRAMを確認するタイミング |
| --- | --- | --- |
| `--generation-min-free-mib` | `generationMinFreeMiB` | LLMをアンロードした後、ComfyUIに生成を送る前 |
| `--min-free-mib` | `minFreeMiB` | ComfyUIのモデルを解放した後、LLMを再ロードする前 |

値はMiB単位です。実際に使うワークフローとLLMの単独実行時の計測を目安に設定してください。指定を省略した方向では、従来どおり空き容量の観測が安定するまで待ちます。

## モデル名でサーバーを切り替える

GPUホストで、モデルごとに起動コマンドを登録します。PiやHermesの接続先は共通の `http://127.0.0.1:8090/llama/v1` のままです。別ホストからの場合はアドレスを置き換えてください。

1. ComfyUIを起動し、モデルサーバーが使うポート（例では8080）を空けます。
2. [設定例](../examples/manager.multi.json)を `cp -n examples/manager.multi.json manager.json` でコピーします。
3. 使わないモデルを削除し、`defaultModel`、実行ファイル、作業ディレクトリ、引数、モデルIDを実際の環境に合わせます。従来のStrata子プロセス管理と併用せず、どちらかを選びます。

```bash
npm run manager -- --config manager.json --model citri-adaptive
```

Pi の `/model` または Hermes のモデル選択で、`citri-adaptive`、`strata-a` などの公開名を選び、そのままメッセージを送ります。**選択後の最初の推論で自動的にモデルが切り替わります。** 管理プロセスはロードが完了するまで要求を保留し、その後に同じ要求を転送します。選択操作だけではロードしません。

事前にロードしておきたい場合や、切り替えを再試行する場合は、別の端末から操作できます。

```bash
npm run models -- list
npm run models -- switch citri-adaptive
npm run models -- switch strata-a
npm run models -- switch llama-b
```

`--model` は今回の既定モデルを変更します。省略時は `managedLlm.defaultModel` を使います。起動直後はモデル未ロードです。`switch` は接続完了まで待ちます。生成中やオフロード中は完了を待ってください。CLIで切り替えてもクライアント側の選択は変わりません。

自動切り替えは `managedLlm` と、従来の `strata.processManagement: "managed"` が対象です。外部起動のサーバーは従来どおりです。補助推論や別のクライアントが異なる登録名でリクエストを送った場合も切り替えの対象になります。手動で切り替えたい場合は設定JSONの最上位に `"autoSwitchModels": false` を指定します。初回の自動接続は引き続き有効です。

モデル操作CLIの接続先を変更するには、各サブコマンドに `--url http://HOST:8090` を付けます。認証を有効にした場合はCLI側にも `COMFY_MANAGER_TOKEN` を設定します。

### モデルの登録方法

`managedLlm.models` のキーがクライアントに公開する名前です。`model` にはサーバーが返す実際のIDを指定します。公開名と一致する場合は省略できます。

| サーバー | `backend` | 起動方法 |
| --- | --- | --- |
| [Citri Adaptive](https://github.com/qkkk8402/citri-museglimmer15-rx7900xtx-adaptive) | `llama.cpp` | ビルド済みの `serve.sh` に `--no-models-autoload` を指定。GGUFの場所は `--weights-dir` で指定可能 |
| llama.cpp router | `llama.cpp` | `--models-dir` と `--no-models-autoload` を指定。モデルごとに登録 |
| Strata | `strata` | `--lazy --idle-unload 0` で起動し、`/health` のモデルIDを指定 |
| その他の単一モデルサーバー | `openai` | OpenAI互換のモデル一覧と推論APIを提供し、起動・終了でモデルをロード・解放できるコマンドを指定 |

各コマンドは共通の `llamaServerUrl`（ループバックのHTTPルート）で待ち受け、フォアグラウンドで動作させます。`command` は実行ファイル、`cwd` は作業ディレクトリ、`args` は1要素1引数です。シェル展開は行いません。環境変数はモデルごとに `"env": { "CPUS": "2-5" }` のように上書きできます。起動・停止の待ち時間は `startupTimeoutMs` と `stopTimeoutMs` で調整します。コマンドを含む設定ファイルは信頼できる管理者だけが編集できるようにしてください。

### エンジン別の起動引数

`managedLlm.models.<公開名>.args` は、そのモデルの `command` に渡す引数です。配列の1要素に1引数を指定します。

- **llama.cpp** は `llama-server` または利用するラッパーの引数を指定します。ルーターモードでは `--models-dir` でディレクトリを選び、`--no-models-autoload` でルーター自身による自動ロードを無効にします。モデル個別の引数は利用するサーバーやラッパーの設定に従います。
- **Strata** の `serve/server.py` には `--engine strata --config /path/to/launch.json --host 127.0.0.1 --port 8080 --lazy --idle-unload 0` のようにサーバー引数を渡します。ポートは `llamaServerUrl` に合わせます。エンジン固有の引数は `--config` が指す起動JSONの `user_args` に追加します。
- **OpenAI互換の単一モデルサーバー** は実際の起動コマンドに従います。モデル指定、リスン先などをサーバーごとに設定し、`llamaServerUrl` と同じループバックアドレスとポートでAPIを提供します。プロセスを停止するとモデルが解放されるようにします。

#### StrataでのExpert読み込み

Qwenのロード中にStrata Engineが終了し、エンジンログに大きなExpert Arenaの確保とRAM不足の兆候がある場合は、対象モデルの起動JSONに `--mmap-experts` を追加して切り分けられます。

```json
{
  "user_args": ["--mmap-experts"]
}
```

これは追加箇所の例です。既存の `user_args` にESPなどの設定がある場合は、その配列に追記します。再ロード後にエンジンログの起動引数と `experts via mmap` の行を確認します。ロード時間や推論速度はRAMやストレージ構成で変わります。

`--mmap-experts` を `serve/server.py` の引数に渡すと、サーバーは引数エラーで終了コード2を返します。Managerは直接のPython起動でこの誤設定を検出し、起動時に修正先を案内します。ラッパー内部の引数はラッパー側で確認してください。Engineの異常終了時は `--config` が指す起動JSONの `log` も確認できます。

切り替え中はManagerが各段階と10秒ごとにホストRAMを記録します。`GET /status` の `ram.freeMiB` は空き容量、`totalMiB` は総量です。Linuxで取得できる `availableMiB` は回収可能なキャッシュなどを考慮した `MemAvailable` です。VRAMの空きとは別に確認してください。

明示的な `--mmap-experts` とRAM不足時の自動フォールバックでは、RAMキャッシュの使い方が異なる場合があります。推論時の `file tier I/O` と生成速度も比較してください。SIGSEGVの原因をこの設定だけで特定することはできません。

## Strataを外部で起動する場合

複数モデルを切り替える場合は、次節の子プロセス管理を選べます。`strata` を省略するか、`"strata": { "processManagement": "external" }` を指定すると、従来どおり外部のStrataに接続します。

[Niko1221/Strata](https://github.com/Niko1221/Strata) の推論サーバーをモデル未ロードの状態で起動します。`terminal/serve/server.py` を直接起動する場合は `--lazy` を指定します。`strata launch` を使う場合は、モデル設定JSONまたは `run-defaults.json` に `"lazy_load": true` を設定します。[Strataの起動設定](https://github.com/Niko1221/Strata/blob/main/docs/TERMINAL_LAUNCH.md#defaults-for-every-launch)

モデルの管理はマネージャーに任せ、Strata側の自動アンロードは無効にします（`idle_unload_s` は未設定または `0`）。同じGPUのVRAMを共有するため、推論はマネージャーを経由させます。マネージャーが扱うのは、Strataサーバーに設定したLLM 1つです。

マネージャー側は `--llm-backend strata --llama-url http://127.0.0.1:8080` を指定します。JSON設定では `"llmBackend": "strata"` と `"llamaServerUrl": "http://127.0.0.1:8080"` を設定します。URLはStrataサーバーのルートです。StrataのAPIキーを使う場合は、マネージャーを起動する環境の `LLAMA_API_KEY` に設定します。

pi-webでは、既存の `llama.cpp` プロバイダーのBase URLに `http://HOST:8090/llama/v1`、`/comfy` の接続先に `http://HOST:8090` を設定します。Strataが公開するモデルIDを選びます。モデル未ロード時は最初の推論要求を受けたマネージャーがモデルをロードしてから要求を転送します。以降は画像生成の前にモデルをアンロードし、生成後に再ロードします。pi-webからマネージャーへの認証には `COMFY_MANAGER_TOKEN` を使います。

マネージャーが生成後のモデル復元や推論で Strata のエンジン停止を確認した場合は、その生成からの切り替えにつき一度だけモデルの復旧を試みます。復旧中は新規推論を待たせず一時的に拒否します。失敗した推論は、復旧が完了してから再実行してください。自動復旧に失敗した場合は `/comfy` でエラーを確認し、「LLMを接続（現在のモデル）」または「生成の待機・復旧を続ける」を選びます。

## Strataを子プロセスとして起動してモデルを切り替える場合

### 初回設定

GPUホストでComfyUIを起動し、同じポートを使う外部のStrataは停止します。マネージャーが管理するStrataは同時に1プロセスです。

リポジトリのルートで[設定例](../examples/manager.strata-managed.json)をコピーします。既に `manager.json` がある場合は、既存の認証・VRAM設定を残し、設定例の `llmBackend`、`llamaServerUrl`、`strata` を反映してください。

```bash
cp -n examples/manager.strata-managed.json manager.json
```

`manager.json` を編集します。

1. `strata.command` にPython実行ファイル、`cwd` にStrataのディレクトリを指定します。マネージャーが起動から終了まで管理できるよう、フォアグラウンドで動く [server.py](https://github.com/Niko1221/Strata/blob/main/terminal/serve/server.py) を使います。同じポートで別のStrataを起動しないでください。
2. `args` のホスト・ポートを `llamaServerUrl` と一致させます。接続先はローカルのHTTPルートです。`--lazy` と `--idle-unload 0` を指定し、起動直後はモデル未ロードにします。認証を使う場合はStrata用の `STRATA_API_KEY` とマネージャー用の `LLAMA_API_KEY` に同じ値を設定します。
3. `profiles` の `--config` のパスを実際のStrataエンジン設定JSONに変更します。`models` のキーには各サーバーが `/health` の `model` で返すIDを使い、`defaultModel` に起動時のIDを指定します。

### 起動とモデル切替

GPUホストでマネージャーを起動します。

```bash
npm run build
npm run manager -- --config manager.json
```

1. pi-webの `llama.cpp` プロバイダーのBase URLに `http://HOST:8090/llama/v1`、`/comfy` の接続先に `http://HOST:8090` を設定します。`HOST` はGPUホストのアドレスです。同じマシンで使う場合は `127.0.0.1` を指定します。
2. 起動直後は `defaultModel` のサーバーだけが動作し、LLMは未ロードです。pi-webで `model-a` を選ぶと、最初の推論要求を受けたマネージャーがモデルをロードしてから要求を転送します。
3. `model-b` に切り替えるには、pi-webで `model-b` を選んで次のメッセージを送ります。自動切り替えを無効にした場合は `/comfy` →「LLMを接続（現在のモデル）」を実行します。生成中は完了を待ってから操作してください。
4. `/comfy status` で接続結果を確認します。終了するときはマネージャーの端末で Ctrl+C を押します。

### モデルの追加と起動引数

例えば3つ目のモデルを追加するには、`strata.profiles` に `"c": ["--config", "/opt/Strata/configs/model-c.json"]`、`strata.models` に `"model-c": { "preset": "single", "profile": "c" }` を追加し、マネージャーを再起動します。モデル固有の引数だけで起動できる場合は `preset` と `profile` を省略できます。

**引数の指定順**は `strata.args` → `presets[モデルのpreset]` → `profiles[モデルのprofile]` → モデル個別の `args` です。各配列は1要素が1引数です。シェル展開や重複フラグの削除はしません。設定例の `model-b` では共通引数に `--parallel 1`、`--config /opt/Strata/configs/model-b.json`、`--strict-model` が順に加わります。

`presets` と `profiles` はマネージャー内で再利用する引数セットです。[strata launch](https://github.com/Niko1221/Strata/blob/main/docs/TERMINAL_LAUNCH.md) の保存済みプリセット名を自動検索する機能はありません。既存の設定を利用するには、対応するエンジン設定JSONを `--config` で指定してください。起動コマンドと引数はホスト側の信頼できる設定ファイルだけで管理してください。

別モデルに接続するときだけ旧サーバーを終了し、同じポートで新しいサーバーを起動します。画像・動画生成の前後は同じプロセスに対してアンロードと再ロードを行います。`startupTimeoutMs` と `stopTimeoutMs` で起動待ちと終了待ちの時間をミリ秒で設定できます。マネージャーの通常終了時には子プロセスも終了します。

### 起動や切替に失敗した場合

- **起動できない場合**はマネージャーの端末でエラーを確認します。ポートが使用中なら、既存サーバーを停止するか、`llamaServerUrl` と `--port` を一緒に変更してください。
- **切替先が起動しない場合**は `/comfy status` を確認します。管理対象モデルを `POST /connect`（`/comfy switch` を含む）、`POST /llama/models/load`、または推論要求で切り替え、ロード済みの旧モデルを停止した後に失敗すると、旧モデルの復元を1回試みます。成功時も切り替え自体は失敗と報告し、段階は `previous_model_restored` になります。失敗時は `previous_model_restore_failed` となり、推論を停止したままにします。初回接続など旧モデルがない場合は復元しません。元の推論を旧モデルで再実行することもありません。子プロセス異常終了時は Manager ログのモデル名、終了コード、シグナルを確認してください。設定ファイルを修正した場合はマネージャーを再起動します。
- **生成中にマネージャーが停止した場合**は、再起動時に保存済みのモデルIDが `defaultModel` より優先されます。そのモデルの設定を残したまま、`/comfy` →「生成の待機・復旧を続ける」を選んでください。

## 管理プロセスのログ

通常は日時とともに、実行ID、モデル切替、ワークフローの実行段階、VRAM解放待ち、取り消し・復旧の状態を出力します。生成開始からLLM復帰までの処理中は、30秒ごとに経過時間と取得可能なVRAM統計も出力します。

`/llama`のモデルロード要求は、管理プロセスがGPU操作を予約した時点でHTTP 202を返し、Piはモデル状態の確認を続けます。明示ロード中は推論と他のGPU操作を拒否します。推論に伴う自動切り替えでは切替先と同じモデルを指定した要求を待機させ、別のモデルを指定した要求にHTTP 409を返します。モデル状態SSEは中間状態を誤認しないよう管理プロセス経由では無効化し、Piはモデルカタログをポーリングします。ロード失敗はモデルカタログで「未ロード」として表示し、Piから再試行できます。失敗時は`/comfy status`にもモデル操作の段階・経過時間・エラーを表示します。アンロード失敗は元のモデル状態をカタログに表示し、HTTPエラーと`/status`で診断できます。通信が一時的に切れた場合、`GET /models`だけは`UND_ERR_SOCKET`・`ECONNRESET`・`EPIPE`に限り合計要求時間内で1回だけ再試行します。HTTPエラー、応答形式エラー、タイムアウト、POST要求は再試行しません。再試行と回復の記録は通常の`info`ログに出力し、HTTP経路・応答時間とロード待機中のモデル状態変化は`debug`ログで確認できます。

詳細を確認する場合はログレベルを変更します。

```bash
npm run manager -- --config manager.json --log-level debug
```

`--log-level`は`silent`・`error`・`info`・`debug`を指定でき、既定値は`info`です。JSON設定では`"logLevel": "debug"`と指定します。`debug`ではHTTP要求の結果やVRAM確認の詳細も表示します。トークンやプロンプト本文はログに出力しません。

### モデル名が一致しない場合

- `model registered` の `public` は Pi・Hermes で選ぶ名前、`native` は推論サーバー側の ID です。`backend` は制御方式です。
- `Unknown managed LLM model`（HTTP 400）は起動前のエラーです。`requested` を `available` の公開名と比較します。`nativeIdMatches` があれば、その公開名に選び直してください。一覧は `npm run models -- list --url http://HOST:8090` で確認できます。
- `model upstream mismatch` はサーバー起動後の不一致です。`reported` と設定の `native` を比較し、`managedLlm.models.<公開名>.model` を修正してください。Strata は `/health` の `model` を参照します。
- `managedLlm` でサーバーが未起動のときは、マネージャー自身が `GET /llama/props` に応答します。接続先の確認だけではモデルを起動しません。

## 関連資料

- [Piの接続設定](pi.md)
- [Hermes Agentの接続設定](../HERMES.md)
- [状態確認、復旧とVRAMの確認](operations.md)
