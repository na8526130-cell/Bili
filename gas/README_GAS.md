# デプロイ手順（Render / Vercel / Google Apps Script）

UI・文言・デザイン・機能はすべて同一のまま、3つの環境でデプロイできます。

## 1. Google Apps Script (GAS) 単体で完全動作
`npm run build:gas` を実行すると、現在のReactアプリを1ファイル化した `gas/index.html`（UI・表記・デザイン・CSS・機能すべて完全同一）が生成されます。

**外部サーバーなし（`BACKEND_URL = ''` のまま）** で、ホーム・ランキング・検索・動画詳細・関連動画（自動読込）・弾幕・コメント・サムネ遅延Base64取得・**HLS v7 fMP4 再生（画質切替・音声ストリーム切替・音声のみ再生・±10秒進退・全画面フォールバック）**・**ffmpeg不要の動画（MP4）／互換MP4／音声（M4A）ダウンロード** まで、すべてプロキシ経由で GAS 単体動作します。

1. [Google Apps Script](https://script.google.com/) で新しいプロジェクトを作成します。
2. `gas/Code.gs` の内容を `コード.gs` に貼り付けます。
3. 新規HTMLファイル `index.html` を作成し、`gas/index.html` の内容を貼り付けます。
4. `gas/appsscript.json` の内容でマニフェストを更新します（プロジェクト設定 →「`appsscript.json` マニフェスト ファイルをエディタで表示する」をON）。
5. **デプロイ → 新しいデプロイ → ウェブアプリ** を選択して公開します。
6. （任意）さらに高速化・`yt-dlp` 1080p抽出も併用したい場合だけ、`Code.gs` 先頭の `BACKEND_URL` に Render または Vercel のURLを設定できます。

## 2. Render でデプロイ（常駐Node.js）
1. リポジトリを GitHub にプッシュします。
2. Render で **New + → Blueprint**（または **Web Service**）を選び、リポジトリを接続します。
3. `render.yaml` が自動検出されます（ビルド: `npm install && npm run build`、起動: `npm start`）。

## 3. Vercel でデプロイ（サーバーレス）
1. リポジトリを GitHub にプッシュします。
2. Vercel で **Add New → Project** からリポジトリをインポートします。
3. `vercel.json` により、`dist/` が静的配信され、`/api/*` がサーバーレス関数（`api/index.ts`）へルーティングされます。
