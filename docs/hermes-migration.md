# Hermes ホストの独自ツールから移行する

対象は `hermes-local-implementations` の `4b743e0` です。元ブランチは運用時点の記録として残し、以降の修正は共通クライアントと Manager に集めます。旧スクリプト、Hermes 本体、稼働中のサービスをインストール時に書き換える処理はありません。

## 切り替え順序

1. 生成、オフロード、取得待ちを旧環境で完了し、旧 cron と監視の自動復旧を止めます。旧 API の `/offload/{id}/cancel` は現行 Manager では使えません。旧環境で解除できなければ現行の CLI で `offload status` を確認し、対象を照合して `offload cancel ID` を使います。
2. GPU ホストと Hermes ホストで同じ版の `npm ci` と `npm run build` を実行します。保留中の終了と再開の競合を防ぐため、Manager を先に更新します。Manager の設定と状態ディレクトリは引き継ぎます。
3. [Hermes の設定](../HERMES.md) に従い、`COMFY_PROJECT_ROOT`、`COMFY_MANAGER_URL`、`COMFY_MODEL_ID` と必要なら `COMFY_MANAGER_TOKEN` をサービスと端末の環境に設定します。起動スクリプトや Pi の設定からトークンを抽出する必要はありません。Hermes を再起動します。
4. 以下を確認し、小さな生成を1件実行して出力と LLM 復帰を確認します。確認後に旧プロキシへの接続を外し、必要な定期ジョブだけを切り替えます。同じ生成を旧・新の両方から投入しないでください。

```bash
npm run handoff -- doctor
npm run handoff -- models
npm run handoff -- pending
npm run handoff -- status
```

自動化ではビルド後の `node /path/to/pi-comfy-handoff/dist/src/hermes.js` に同じ引数を渡します。作業ルートは `COMFY_PROJECT_ROOT`、未設定時はプロセスの作業ディレクトリです。進捗行と最終行は JSON Lines で、最終行の `result` または `error` を確認します。既存の Pi の待機記録と Hermes の待機記録は別々に維持されます。

## 旧ツールとの対応

| 旧ツール | 移行先と注意事項 |
|---|---|
| comfy-cli.sh | `npm run handoff -- help`。Gateway ホストでは権限を持つローカル端末・ジョブから Node CLI を利用 |
| comfy-run.py | `generate PATH` または下記のプリセット。生成 ID 照合、検証、途中取得、再開は Hermes と Pi の共通実装。出力はプロジェクトの `outputs/comfy/` |
| llm-gate.py | `wait-ready 180`。推論受付、実行中と待機中の推論ゼロ、ロード済みモデルを確認。期限超過は非ゼロ終了 |
| comfy-offload.sh、offload-slash.patch | `/offload status`、`/offload cancel ID`、`/offload finish ID`。旧パッチ不要。finish はツール停止済みの保留中のみ。[Gateway 設定](../HERMES.md#gateway-のチャット連携) で送信者を許可し、旧パッチを解除する |
| comfy-recover.sh | `repair` は復旧対象の ID を照合し、実行中は拒否。復旧依頼の後は `status` で確認し、必要なら `resume`。モデルを明示する場合は `switch MODEL` |
| infra-status.sh | `monitor` は Manager とオフロードを点検。異常時は終了コード 1。`monitor --repair` は復旧待ちの ID に限り復旧を依頼し、同一プロジェクト・接続先で30分間再試行を抑制。依頼時も異常を検知した回は 1。ディスク、Pi Web、通知先はホスト側の監視に残す |
| gen-trigger、gen-themes-trigger、gen-chat-active、gen-bank-count | [automation の設定](../automation/README.md)。`COMFY_GEN_STATE_DIR` を指定すると Hermes の生成終了時にも last_busy を更新 |
| engine-timings-proxy.py | [Manager の計測](metrics.md)。旧ファイルへの書き出しは行わず Manager のログに集約 |
| llm-proxy.py | 下記の生成中待機。画像入力専用の同時実行制限や転送済みリクエストの再試行は含まない |

## プリセットを導入する

Hermes は `.comfy-handoff/presets.json`、次に `.pi/comfy-presets.json` を探します。両方とも存在しないプロジェクトでは同梱の16プリセットを利用できます。プリセットやテンプレートをプロジェクトにコピーする必要はありません。空の設定は空の一覧になり、壊れた設定はエラーになります。リポジトリのルートから実行すると、たとえば次のようにプリセットを利用できます。

```bash
npm run handoff -- generate --preset wai-illustrious --inputs '{"prompt":"a mountain lake at dawn","seed":42}' --count 3
npm run handoff -- wait-ready 180
```

プロジェクトごとに編集する場合は、以下をリポジトリのルートから実行してからコピーを編集してください。既存の `.pi/comfy-presets.json` を使い続ける場合は、必要な定義を既存ファイルの `presets` に追記してください。

```bash
mkdir -p "$COMFY_PROJECT_ROOT/.comfy-handoff" "$COMFY_PROJECT_ROOT/templates"
cp -n templates/*.api.json "$COMFY_PROJECT_ROOT/templates/"
cp -n examples/hermes-presets.json "$COMFY_PROJECT_ROOT/.comfy-handoff/presets.json"
```

[16 件の設定例](../examples/hermes-presets.json) は元のモデル、LoRA、ノード名を使います。必要なモデルや拡張は GPU ホスト側で用意してください。H3 の prompt は専用の conditioning ノードへ渡します。編集用 H3 にはアップロード済みの `image` も必要です。未定義の入力は生成前に拒否します。

`count` はプリセットで1〜8件です。2件以上では `seed` 入力が必要なプリセットを使い、開始値を省略するとランダムに決めます。例では 42、43、44 の3件を1回の GPU 切り替えで処理します。ワークフロー内の `batchSize` とは別です。生成後に別の推論処理を起動するジョブでは、生成と `wait-ready` の両方の成功を確認してください。

## 生成中の推論待機

Manager 起動時に `COMFY_INFERENCE_WAIT_MS=30000` を指定すると、生成中に届いた未転送の推論を最長30秒、最大8件まで待機させます。既定は 0、上限は 3600000 ミリ秒です。クライアント側の期限も考慮して設定します。`/status` の `waitingInference` で待機数を確認できます。

生成終了後に通常の受付条件を再確認します。待機枠や期限を超えて生成が続く場合は 503 を返し、切断時は待機枠を解放します。オフロード中には待機しません。既に上流に送った推論は再送しません。

## v0.2.0 の実機確認

更新前に両ホストの `git rev-parse HEAD`、使用中の設定、プラグインのリンク先、Gateway の起動方法、定期ジョブと旧パッチの適用状態を控えます。認証情報を含む控えはリポジトリ外の安全な場所に保管します。実行中の作業を終え、サービス停止後に Manager の状態ディレクトリとクライアントの待機記録を保全してください。

- [ ] Hermes で通常の応答を確認し、別の公開モデルへの切り替え後に `/comfy models` でロード状態を確認する。
- [ ] 小さな画像を生成し、出力ファイルの読み込みと `/comfy wait-ready` の成功、次の会話への応答を確認する。
- [ ] 短い `vram_offload` の期限復帰を確認する。別の試行で `/offload status` の ID を照合し、`/offload cancel ID` 後の復帰を確認する。
- [ ] 許可した DM から `/comfy status` を確認し、未許可の送信者には状態が返らないことを確認する。
- [ ] テスト用の生成で待機中断と再開、キャンセルを確認する。復旧待ちの場合は `/comfy recover ID` の後に状態を確認する。
- [ ] 使用する場合のみ、推論待機、計測、定期ジョブ、Pi の既存プリセットを個別に試す。旧ジョブとの二重実行を避ける。

## 切り戻し

1. 新しい定期ジョブと自動復旧を止め、生成・オフロードの終了と LLM 復帰を確認します。状態が不明なら記録を消さず、現在の版で復旧を優先します。
2. Gateway とクライアント、Manager の順で停止します。現在の状態と生成物を保全し、両ホストで更新前に控えたコミットの作業ツリーを用意します。直前の main は `25e74c5` です。未コミットの変更を上書きしないよう、別ディレクトリで `git worktree add --detach ../handoff-previous 25e74c5` も利用できます。
3. 旧版で `npm ci` と `npm run build` を実行します。旧設定、プラグインのリンク先、推論先を戻し、Manager、クライアント、Gateway の順で起動します。完了済みの作業を古い状態記録で巻き戻さないでください。
4. 通常推論と生成を確認してから、必要な旧ジョブのみ再開します。旧パッチと新しいプラグインを同時に有効化しないでください。
