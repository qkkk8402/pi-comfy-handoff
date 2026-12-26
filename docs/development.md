# 開発とテスト

Node.js 22.19.0以上が必要です。リポジトリルートで `npm ci` を実行して依存関係をインストールします。

## 型検査とテスト

```bash
npm run check
npm test
npm run test:hermes
```

`npm test` はTypeScriptをビルドし、模擬サーバーを使った統合テストを含むNode.jsのテストを実行します。`npm run test:hermes` はHermes用プラグインのPythonテストを実行します。

## ビルド

```bash
npm run build
```

ビルドした管理プロセスとモデル操作CLIは、それぞれ `npm run manager` と `npm run models` で実行できます。

## 関連資料

- [Piと管理プロセスの設計](../DESIGN.md)
- [Hermes連携の設計](../HERMES-DESIGN.md)
