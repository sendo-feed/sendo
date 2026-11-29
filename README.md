# Sendo

> **鮮度を、導く。** — Fresh feeds, guided.

[![CI](https://github.com/sendo-feed/sendo/actions/workflows/ci.yml/badge.svg)](https://github.com/sendo-feed/sendo/actions/workflows/ci.yml)

Sendo は、オープンソースのフィード集約サーバーです。

- **API・MCP ファースト**：自作のツールは REST API、エージェントは MCP からフィードを扱える
- **公式 Reader で読む**：sendo-reader で購読や既読を同期し、記事の全文を読める
- **自分で持てる**：セルフホストして、データも設定も手元に置ける

> [!NOTE]
> Phase 1（MVP）は完了し、Feedly の OPML を移して sendo-reader で毎日読む段階に入りました。いまは Phase 2 を進めています。記事のページからの全文抽出は実装済みです。[機能と達成状況](docs/features.md)

## 動かす

Sendo は、自分のサーバー（手元の PC、自宅のサーバー、VPS など）で、Docker で動かします（[決定](docs/decisions/container.md)）。上流の CI が作ったイメージ（`ghcr.io/sendo-feed/sendo` と、画面の `ghcr.io/sendo-feed/sendo-reader`）を、Docker Compose で並べて動かすので、fork もビルドも要りません（[決定](docs/decisions/container.md)の 7、10）。データ（SQLite のファイルと記事の本文）は、ボリュームの `/data` に置きます。動かすサーバーのメモリは 2GB 以上にしてください（記事の解析の埋め込みのモデルを読み込むので、sendo のコンテナは 1.5GiB 未満を使います。[決定](docs/decisions/container.md)の 2）。

外に出すのは sendo-reader のコンテナだけです。sendo-reader が画面を返し、Sendo のパス（`/api`、`/mcp`、OAuth など）を、compose の中の Sendo に中継します。公式 Reader、REST API、MCP は同じ sendo-reader のオリジンを使います（[sendo-reader の決定](https://github.com/sendo-feed/sendo-reader/blob/main/docs/decisions/container.md)）。

1. [compose.yaml](compose.yaml) と [.env.example](.env.example) を、置き場にするディレクトリに写す。`.env.example` は `.env` という名前にして、設定を書く
   - `PUBLIC_URL` と `READER_URL`：どちらも、外から開く sendo-reader のオリジン（例：`https://reader.example.com`）。`PUBLIC_URL` は欠かせません。ないと、ブラウザのログインの戻り先が合いません。2 つとも入れると、OAuth（[OAuth でつなぐ](#oauth-でつなぐ)）も使えます
   - `ALLOWED_EMAILS`、`GOOGLE_CLIENT_ID`、`GOOGLE_CLIENT_SECRET`：ブラウザでログインするとき（[ブラウザでログインする](#ブラウザでログインするgoogle)）。Google の「承認済みのリダイレクト URI」には `https://reader.example.com/api/v1/auth/google/callback` を入れる
2. 手前にリバースプロキシ（Caddy など）か Cloudflare Tunnel を置いて TLS を終え、sendo-reader のコンテナ（`127.0.0.1:8080`）に向ける
   - 更新の知らせ（`/api/v1/sync/updates`）は WebSocket を使うので、手前のプロキシが `Upgrade` を通す必要があります（[決定](docs/decisions/sync.md)の 9）。Caddy（`reverse_proxy`）と Cloudflare Tunnel は、何も足さずに通します
   - nginx などでは、HTTP/1.1 で中継し、`Upgrade` と `Connection` のヘッダーを渡す設定が要ります

     ```nginx
     location = /api/v1/sync/updates {
         proxy_pass http://127.0.0.1:8080;
         proxy_http_version 1.1;
         proxy_set_header Upgrade $http_upgrade;
         proxy_set_header Connection "upgrade";
         proxy_set_header Host $host;
     }
     ```

   - 通さなくても、定期の同期だけで動きます。壊れはしませんが、別の端末や取得での変更が、開いている画面にすぐには反映されません
3. 動かす

   ```sh
   docker compose up -d
   ```

4. `https://reader.example.com` を開き、Google でログインする。ブラウザでログインしないで使うときは、アクセストークンを発行する

   ```sh
   docker compose exec sendo node dist/node/sendo.mjs token:create --email you@example.com
   # MCP 用なら --mcp（状態を変えるツールも使うなら --mcp --write）
   ```

REST API と MCP（`https://reader.example.com/mcp`）には、sendo-reader のオリジンを使います。

記事の中で X の公式ウィジェットを表示するには、隔離フレーム用のホスト名をもう 1 つ用意し、手前のプロキシで同じ sendo-reader のコンテナに向けます。その HTTPS オリジンを `.env` の `X_EMBED_ORIGIN` に書きます。詳しくは [sendo-reader の「記事の中の X の投稿（任意）」](https://github.com/sendo-feed/sendo-reader/blob/main/README.md#記事の中の-x-の投稿任意)を参照してください。

すでに設置した `compose.yaml` を使う場合は、[最新版の compose.yaml](compose.yaml) の `reader.environment` にある `X_EMBED_ORIGIN` の指定を手元のファイルに取り込んでから、`docker compose up -d` を実行します。

画面を使わず、REST API や MCP だけで使うときは、`compose.yaml` の `reader` を消して Sendo のポートを出し（`compose.yaml` のコメント）、`PUBLIC_URL` を Sendo のオリジンにします。`READER_URL` は空にします（OAuth は使えず、MCP 用のトークンでつなぎます）。

上流の更新は、次で取り込みます。Sendo と sendo-reader が一緒に新しくなります。マイグレーションは、起動するときに当たります。

```sh
docker compose pull && docker compose up -d
```

自動で追いつかせたいときは、更新のスクリプトの例（[examples/auto-update](examples/auto-update/README.md)）を cron などで動かします。上流の `main` の最新のコミットで CI が通っているときだけ、sendo を上げる前にデータのバックアップを取り、sendo のあとに sendo-reader を上げます。新しい sendo が healthy にならなければ、前のイメージとバックアップに戻します（[決定](docs/decisions/container.md)の 13）。使うときは、手で `docker compose pull` しないでください。

設定（`.env`）を変えたら、`docker compose up -d` でコンテナを作り直すと効きます。入れなければ、既定で動きます。

| 名前 | 既定 | 中身 |
|---|---|---|
| `FETCH_INTERVAL_MINUTES` | 30 | フィードを定期取得する間隔の下限（分）。[取得の間隔](#取得の間隔) |
| `STORAGE_LIMIT_MIB` | 10240 | 記事と本文の保存容量（MiB）。[古い記事の片付け](#古い記事の片付け) |
| `PUBLIC_URL`、`READER_URL` | なし | 外から呼ぶときのオリジンと、sendo-reader のオリジン。[OAuth でつなぐ](#oauth-でつなぐ) |
| `ALLOWED_EMAILS`、`GOOGLE_CLIENT_ID`、`GOOGLE_CLIENT_SECRET` | なし | ブラウザのログイン。[ブラウザでログインする](#ブラウザでログインするgoogle) |
| `ADMIN_EMAILS` | なし | 管理者のメール（カンマか空白で区切る）。管理者だけが裏の仕事の実行状況を読める。[裏の仕事の実行状況](#裏の仕事の実行状況) |
| `JOB_RUN_RETENTION_DAYS` | 7 | 仕事の実行の記録を残す日数（1〜30）。[裏の仕事の実行状況](#裏の仕事の実行状況) |
| `SYSTEM_SAMPLE_RETENTION_DAYS` | 30 | 裏の仕組みの標本を残す日数（1〜90）。[裏の仕事の実行状況](#裏の仕事の実行状況) |
| `DISCORD_CLIENT_ID`、`DISCORD_CLIENT_SECRET`、`DISCORD_BOT_TOKEN` | なし | Discord の購読。[Discord のチャンネルを購読する](#discord-のチャンネルを購読する) |
| `VAPID_SUBJECT` | なし | Web Push（ベルの通知を端末に送る）の送り手の連絡先。`mailto:` か `https:` の URL で、VAPID の `sub` に入れる。`READER_URL` とそろわないと、Web Push は使えない（[決定](docs/decisions/web-push.md)の 2、3） |
| `ANTHROPIC_API_KEY` | なし | Claude API のキー。入れると、日本語以外の記事を Claude API で日本語に訳す。空なら翻訳は動かず、記事を外へ送らない。[記事を日本語に訳す](#記事を日本語に訳すclaude-api) |
| `TRANSLATION_MODEL` | `sonnet` | 通常の段階（その場の翻訳と、送る本文が閾値より短い自動の翻訳）のモデル。系列の名前（`sonnet` ／ `haiku` ／ `opus`。Models API でその系列の最新を選び、1 日 1 回選び直す）か、`claude-` で始まるモデルの ID（固定する）。[モデルと思考量](#モデルと思考量) |
| `TRANSLATION_EFFORT` | `medium` | 通常の段階の思考量（`low` ／ `medium` ／ `high` ／ `xhigh` ／ `max`） |
| `TRANSLATION_LONG_MODEL` | `haiku` | 長文の段階（送る本文が閾値以上の自動の翻訳）のモデル。書き方は `TRANSLATION_MODEL` と同じ |
| `TRANSLATION_LONG_EFFORT` | `low` | 長文の段階の思考量 |
| `TRANSLATION_LONG_THRESHOLD_CHARS` | `3000` | 長文とみなす、送る本文の文字数（1〜60000。これ以上が長文） |
| `RETRANSLATION_MODEL` | `opus` | 品質優先の段階（訳し直し）のモデル。書き方は `TRANSLATION_MODEL` と同じ |
| `RETRANSLATION_EFFORT` | `medium` | 品質優先の段階の思考量 |

### 取得の間隔

フィードを定期取得する間隔の下限（分）は、`FETCH_INTERVAL_MINUTES` に入れます。10 以上の整数で、既定は 30 です。10 分より短くはできません（[決定](docs/decisions/jobs.md)）。取得の時期が来たフィードは、5 分おきの定期実行が仕事に積みます。

定期取得の間隔は、フィードごとに、直近 7 日の記事の出るペースから決まります（記事の平均の間隔の 3 分の 1）。記事の多いフィードは設定の間隔で、静かなフィードは最長で 1 日おきに取得します。記事の出る時刻に癖（毎日 7 時、3 時間おき、平日の 12 時など）があれば、直近 28 日の記事の公開時刻から見つけて、その時刻の直後に取りにいきます（RSS と Discord の両方）。公開フィードの 429 と、公開フィード・Discord の 503 は `Retry-After` を待機に反映します。停止状態でない Discord の購読で待機時刻が分かる 429 は、その待機を定期時刻と分けます（[仕事の流し方](docs/decisions/jobs.md)）。長く取得に失敗したフィードや HTTP 410 が返ったフィードは、週 1 回確認します。

### 古い記事の片付け

記事と本文は、設定した保存容量に収まる限り残します。保存日数による削除はしません。使用量が上限の 90% に達すると、80% 以下を目指し、取り込んだ時刻の古い記事から片付けます。未読も対象ですが、誰かがスターを付けている記事と、フィードにまだ載っている記事は残します（[決定](docs/decisions/retention.md)）。

`STORAGE_LIMIT_MIB` に MiB（1,048,576 バイト）の整数を設定します。最小は 16 MiB、既定は 10240 MiB（10 GiB）です。例えば、20 GiB にするなら `.env` に `STORAGE_LIMIT_MIB=20480` と書き、コンテナを作り直します。従来の `ARTICLE_RETENTION_DAYS` は使いません。誤った容量設定はエラーにし、小さい既定値への差し戻しによる削除を防ぎます。

容量は、記事の文字列、フィード本文、抽出本文、訳文に、DB の行と索引の見積もりを足した値です。DB ファイルの大きさを直接制限するものではありません。WAL、バックアップ、認証や設定などは別なので、配置先の空きを十分に残してください。削除した SQLite の領域は、後の書き込みで再利用されます。

移行時は、既存の本文を少しずつ集計します。集計が終わるまで既存記事は読めますが、容量による削除と新しい記事・本文の取り込みは待ちます。容量が足りなくなった場合も、既存記事は読めます。デプロイする人向けのログに `storage_limit_reached` を出し、空きができれば取り込みを再開します。記事の削除前のアーカイブは行いません。

受信箱の削除記録は、記事の保管とは別に、同期のため 30 日残します。古いカーソルを持つ端末は同期し直します。

### 裏の仕事の実行状況

取得などの裏の仕事を 1 回動かすごとに、種類、始めた・終えた時刻、結果（成功、やり直し、諦めた）、何回目か、失敗の種類を DB に記録します。仕事の対象（フィードや記事、ユーザー）と失敗のメッセージは記録しません（[決定](docs/decisions/system-status.md)）。

- 記録は既定で 7 日残し、1 日 1 回の片付けで消します。日数は `JOB_RUN_RETENTION_DAYS`（1〜30 の整数）で変えられます。形が正しくないか範囲の外なら、エラーをログに出して既定を使います
- 10 分ごとに、裏の仕組みの積み残し、ジョブの表の種類ごとの数、保存容量、メモリの標本を DB に残します。標本は既定で 30 日残し、`SYSTEM_SAMPLE_RETENTION_DAYS`（1〜90 の整数）で変えられます
- 記録と標本は保存容量（`STORAGE_LIMIT_MIB`）に含めません
- 記録、標本、今の状態は、管理者だけが `/api/v1/admin/` の API で読めます。管理者は、メールが `ADMIN_EMAILS` にあるユーザーです。ほかのユーザーには 403（`admin_required`）を返します。`ADMIN_EMAILS` がなければ管理者はいませんが、記録と標本は取ります

## 手元で動かす

必要なもの：

- Node.js 22.21 以上の 22 系、または 24.9 以上（CI は [.node-version](.node-version) のバージョンで動かす）
- pnpm（バージョンは [package.json](package.json) の `packageManager` で固定している）
- Rust（ページの本文の抽出や言語の判定などの重い処理。rustup を入れておけば、[rust-toolchain.toml](rust-toolchain.toml) の版が自動で使われる）

pnpm は corepack で入れると、決められたバージョンが自動で使われます。Windows では、WSL の中（Linux 側のファイルシステム）にクローンするのがおすすめです。

```sh
corepack enable pnpm
```

```sh
git clone https://github.com/sendo-feed/sendo.git
cd sendo
pnpm install
pnpm build:native                             # Rust の処理をネイティブのモジュールにする
pnpm model:prepare                            # 埋め込みのモデルを取って確かめ、変換する（約 530MB を取る）
cp .env.example .env                          # 設定（なくても動く）
pnpm token:create --email you@example.com     # ユーザーとアクセストークンを作る
pnpm dev
```

`pnpm dev` は、ソースを [tsx](https://tsx.is/) でそのまま動かし、変更を見て動かし直します（`http://localhost:8787`）。`.env` があれば読みます。データは `.data/` に置き、マイグレーションは起動時に当てます。Rust のモジュールと埋め込みのモデルがなければ起動しないので、先に `pnpm build:native` と `pnpm model:prepare` を実行します（`crates/` を変えたときは `pnpm build:native` も）。モデルは `models/potion-multilingual-128m/` に用意し、取ってきた元のファイルは `models/.cache/` に残すので、2 回目からは取りにいきません。

`pnpm token:create` は、ユーザーがいなければ作り、アクセストークン（`sendo_` で始まる文字列）を発行します。トークンは一度だけ表示されるので、控えておいてください。DB にはハッシュだけを置きます。

REST API は、次のように試せます。

```sh
TOKEN=sendo_...   # pnpm token:create で発行したトークン

# フィードを購読する。サイトの URL でもよい（ページからフィードを見つける）
curl -X POST http://localhost:8787/api/v1/feeds \
  -H "authorization: Bearer $TOKEN" -H "content-type: application/json" \
  -d '{"url":"https://blog.cloudflare.com/"}'

# 未読の記事を新しい順に読む（state=starred ならスター付き、folderId ／ feedId で絞り込める）
curl -H "authorization: Bearer $TOKEN" "http://localhost:8787/api/v1/articles?state=unread&limit=10"

# 記事の本文を読む。source=page で、記事のページから抜いた本文
curl -H "authorization: Bearer $TOKEN" "http://localhost:8787/api/v1/articles/<記事の ID>/content?source=page"

# 記事を既読にして、スターを付ける
curl -X PATCH http://localhost:8787/api/v1/articles/<記事の ID> \
  -H "authorization: Bearer $TOKEN" -H "content-type: application/json" \
  -d '{"read":true,"starred":true}'

# すべて既読にする。until には、記事の一覧の最初のページの asOf を渡す
# （一覧に出ていなかった記事は未読のまま残る）
curl -X POST http://localhost:8787/api/v1/articles/mark-read \
  -H "authorization: Bearer $TOKEN" -H "content-type: application/json" \
  -d '{"all":true,"until":"<一覧の asOf>"}'

# 前回からの差分を取る（ローカルファーストのクライアント向け）。応答の cursor を次に渡す
curl -H "authorization: Bearer $TOKEN" "http://localhost:8787/api/v1/sync"

# Feedly などから書き出した OPML をインポートする（フォルダも取り込む）
curl -X POST http://localhost:8787/api/v1/opml \
  -H "authorization: Bearer $TOKEN" -H "content-type: text/x-opml" \
  --data-binary @subscriptions.opml

# 購読を OPML で書き出す
curl -H "authorization: Bearer $TOKEN" -o sendo.opml http://localhost:8787/api/v1/opml
```

API の定義（OpenAPI）は `http://localhost:8787/api/v1/openapi.json` で読めます。

ページから抜いた本文は、サニタイズしてタグと文字参照を処理したあとの文字数が 100 文字未満なら、取得失敗として扱います。サイト紹介やコメント欄の案内だけを本文として保存するのを減らすためです。短い正規の記事も対象になるので、そのときはフィードの本文か要約を使ってください。`source=page` は 404（`page_content_unavailable`）を返し、1 日たってから呼ぶと取りにいき直します。

## 使い方

### ブラウザでログインする（Google）

ブラウザ（sendo-reader）からは、Google でログインしてセッションのクッキーで使います。設定しなければ、ブラウザのログインは使えず、アクセストークンだけで使います。

1. [Google Cloud のコンソール](https://console.cloud.google.com/apis/credentials)で OAuth クライアント（種類は「ウェブ アプリケーション」）を作る。「承認済みのリダイレクト URI」には、ブラウザから見た `<オリジン>/api/v1/auth/google/callback` を登録する（手元の sendo-reader なら `http://localhost:5173/api/v1/auth/google/callback`、本番なら sendo-reader のオリジン）
2. `.env` に、`ALLOWED_EMAILS`（ユーザーになれるメール）、`GOOGLE_CLIENT_ID`、`GOOGLE_CLIENT_SECRET` を書く
3. ブラウザで `<オリジン>/api/v1/auth/google/login` を開く。ログインできたら `/` に戻る（`?returnTo=/パス` で戻る先を変えられる）。できなければ `/?login_error=<理由>` に戻る

許可したメールの人が初めてログインすると、ユーザーを作ります。同じメールのユーザー（`pnpm token:create` で作った人など）がいれば、そのユーザーに結び付けます。

ログインしたら、REST API 用（`reader`）と MCP 用（`mcp`）のアクセストークンを `/api/v1/tokens` で発行・一覧・取り消しできます。これはブラウザのセッションでだけ使え、アクセストークンでは使えません（漏れたトークンで新しいトークンを発行させないため）。

### Discord のチャンネルを購読する

管理者が追加した Discord Bot で、指定したテキストチャンネルとアナウンスチャンネルの投稿を受信箱に取り込みます。投稿のテキストと元投稿へのリンクが記事に並びます。添付ファイルや会話は Discord で開きます。

1. [Discord Developer Portal](https://discord.com/developers/applications) でアプリを作り、サーバーへのインストールと、Bot の **Message Content Intent** を有効にします。OAuth2 のリダイレクト先に `<READER_URL>/api/v1/integrations/discord/callback` を登録します。
2. `.env` に `DISCORD_CLIENT_ID`（Application ID）、`DISCORD_CLIENT_SECRET`、`DISCORD_BOT_TOKEN`、`READER_URL` を設定します。
3. `GET /api/v1/integrations/discord` が返す `inviteUrl` をサーバーの管理者が開いて Bot を追加します。Bot に購読するチャンネルの「チャンネルを見る」と「メッセージ履歴を読む」を許可します。
4. ブラウザで Sendo にログインし、`POST /api/v1/integrations/discord/connect` の `authorizationUrl` を開いて Discord アカウントを接続します。`POST /api/v1/integrations/discord/subscriptions` にチャンネル URL を渡すと、直近の投稿を最大 20 件取り込み、そのあとは新着を取得します。接続と購読の API は [OpenAPI](spec/openapi.json) にあります。

Sendo は設定済みの Bot で Discord Gateway（`wss://gateway.discord.gg`）に接続し、新着が届くと取得を早めます。再接続には Discord の Gateway ホスト（`gateway-*.discord.gg`）も使います。Gateway に接続できない間も定期取得は続きます。回収が重なったときは同じ権限情報の問い合わせをまとめます。停止状態でない購読が 429 を受けて待機時刻が分かるときは、その期限以降に取得を再開します。

購読の解除、Discord 連携の解除、取得時に Discord 側の閲覧権限がなくなったことを検出した場合は、取り込んだ記事をスター付きも含めて削除します。

### 記事を日本語に訳す（Claude API）

`.env` に `ANTHROPIC_API_KEY`（[Claude Platform](https://platform.claude.com/) の API キー）を入れると、日本語以外の記事を Claude API で日本語に訳します（[決定](docs/decisions/translation.md)）。訳す先は日本語だけです。キーがなければ翻訳は動かず、記事を外へ送りません。

- **訳す記事**：取り込んでから 1 日のうちに、言語の判定で主言語が日本語でないと分かった記事を、自動で訳します。判定したが主言語が分からなかった記事は、自動では訳さず、求めたときだけ訳します。Discord の投稿と、1 日のうちに訳すかどうかを決められなかった記事（キーを入れる前に取り込んだ古い記事、1 日たっても判定のない記事）は、求めても訳しません
- **訳すもの**：タイトル、要約、本文。本文は、ページの本文が抜けていればそれ、なければフィードの本文です。本文が長すぎる記事は、タイトルと要約だけを訳します
- **自動の翻訳**：5 分おきの定期実行が、Message Batches API でまとめて送ります（料金は通常の呼び出しの半分ですが、結果が返るまで最大 24 時間かかります）。送る本文が長い記事（既定で 3,000 文字以上）は長文の段階（既定は最新の Haiku）、ほかは通常の段階（既定は最新の Sonnet）で訳します
- **その場の翻訳**：自動の翻訳を待っている記事と、訳せなかった記事は、sendo-reader の Translate（`POST /api/v1/articles/{id}/translation`）で、待たずに訳してもらえます。長い記事でも通常の段階で訳します。訳し終えたら差分同期で届きます。開いただけでは訳しません
- **訳し直し**：訳した記事は、sendo-reader の Retranslate で、1 つの記事につき 1 回だけ、品質優先の段階（既定は最新の Opus）で訳し直してもらえます。訳し直した訳文で、全員分の訳文を置き換えます
- **使い回し**：訳文は記事ごとに 1 つで、購読している全員で使い回します。同じ元記事（計測用のパラメーターなどを除いた URL が同じ）が届いたら、フィードが同じか違うかによらず、訳を写して、同じ原文をなるべく重ねて送りません
- **訳せなかった記事**：Claude の安全策で拒否されることがあります。訳せなかった理由（拒否か、そのほかの失敗か）は sendo-reader の記事の画面に出ます
- **読む場所**：訳文は sendo-reader に配ります（差分同期と `GET /api/v1/articles/{id}/translation`）。MCP と REST の記事一覧では返しません

#### モデルと思考量

訳すモデルと思考量（`effort`）は、段階ごとに環境変数で変えられます（[決定](docs/decisions/translation.md)の 9）。思考量の既定は、通常と品質優先が `medium`、長文が `low` です。

| 段階 | 使うとき | モデルの既定 | 環境変数 |
|---|---|---|---|
| 通常 | その場の翻訳と、送る本文が閾値より短い自動の翻訳 | 最新の Sonnet | `TRANSLATION_MODEL` ／ `TRANSLATION_EFFORT` |
| 長文 | 送る本文が閾値（既定 3,000 文字）以上の自動の翻訳 | 最新の Haiku | `TRANSLATION_LONG_MODEL` ／ `TRANSLATION_LONG_EFFORT` ／ `TRANSLATION_LONG_THRESHOLD_CHARS` |
| 品質優先 | 訳し直し | 最新の Opus | `RETRANSLATION_MODEL` ／ `RETRANSLATION_EFFORT` |

- モデルは系列の名前（`sonnet` ／ `haiku` ／ `opus`）で書くと、その段階の思考量を受け付ける最新のものを Models API で選びます（1 日 1 回選び直す）。`claude-` で始まるモデルの ID で書くと、そのモデルに固定します。知らない系列の名前、知らない思考量、範囲の外の閾値は、エラーをログに出して、その項目だけ既定で動きます
- 送る本文の文字数には、タイトルと要約、同じ元記事から写す本文を数えません
- Haiku には、拒否されたときの代わりのモデルがありません。その場の翻訳や訳し直しを Haiku にすると、拒否された記事はその回で訳せなかったものになります

**前の版から上げるとき**：`TRANSLATION_MODEL` は、通常の段階だけに効くようになりました。モデルの ID を書いていても、送る本文が閾値以上の自動の翻訳は、長文の段階（既定は最新の Haiku）で訳します。すべてを同じモデルで訳すには、`TRANSLATION_LONG_MODEL` にも同じモデルを書いてください。思考量は、前の版ではいつも `low` でした。

Anthropic に送るのは、訳す文（タイトル、要約、本文の文字）だけです。記事とリンクの URL、画像、本文の中のコード（`pre` ／ `code`）、フィードの名前、読む人のこと（ユーザー、受信箱）は送りません。記事の中身は訳す対象のデータとして渡し、その中の指示には従わせません。

訳すと Claude API の料金がかかります。Sendo には費用の上限がないので、Claude Platform の利用上限で決めてください。訳文は保存容量（[古い記事の片付け](#古い記事の片付け)）に含みます。キーを外すと新しく訳さなくなりますが、それまでの訳文は残ります。

### リーダーアプリで読む（Google Reader API）

Google Reader 互換 API は[廃止しました](docs/decisions/greader.md)。購読や記事は、公式の sendo-reader を同じアカウントで開くと引き続き利用できます。

### AI エージェントからつなぐ（MCP）

`/mcp` にリモート MCP サーバーがあります（[決定](docs/decisions/mcp.md)）。ツールは `list_feeds`、`list_folders`、`list_articles`、`get_unread`、`get_article`（読む）と、`subscribe`、`move_feed`、`unsubscribe`、`mark_read`、`star`（変える）です。

`subscribe` はフィードかサイトの URL を受けます。購読先を指定するには、`list_workspaces` で調べた `workspaceId` を渡します。所属先の扱いは[ワークスペースの決定](docs/decisions/workspaces.md)に記載しています。

`list_folders` は、空のフォルダも含めて名前と ID を返します。フォルダの ID を `subscribe` に渡すと、そこに新しく購読を追加できます。購読済みのフィードを移動するときは、`list_feeds` でフィードの ID を調べ、`move_feed` に `feedId` と `folderId` を渡します。`folderId` に `null` を指定すると未分類に戻せます。

ワークスペース間で購読を移すときは、`list_workspaces` と `list_folders` で移動元・先とフォルダの ID を調べ、`preview_workspace_move` で対象を確認します。同じ条件と確認した購読 ID を `move_workspace_subscriptions` に渡すと、条件に合う購読を最大 90 件移し、移した件数を返します。フォルダ、記事、既読・スターは引き継がれます。

`list_articles` は `state`（`all`、`unread`、`read`。既定は `all`）、`starred`、`feedId`、`folderId` で絞り込めます。フィードとフォルダの ID は `list_feeds` で分かります。`dateBy` で並び順と `since`・`until` の基準を選びます。既定は `publishedAt` で、最近既読にした記事を見るなら `readAt` を指定します。`readAt` は既読にした時刻で、まとめて既読にした場合も含みます。時刻の範囲は `since` 以上、`until` 未満です。続きは同じ条件を指定し、`nextCursor` を `cursor` に渡します。

`get_unread` は `feedId`、`folderId`、`limit` に加え、公開日時の期間を `since`（含む）と `until`（含まない）で指定できます。日時はタイムゾーン付きの ISO 8601 形式です。たとえば日本時間の 11 月 17 日は、`since: "2026-11-17T00:00:00+09:00"`、`until: "2026-11-18T00:00:00+09:00"` とします。続きがあるときは、同じ絞り込みと `nextCursor` を `cursor` に渡します。REST API の `GET /api/v1/articles` でも、同じ `since` と `until` を使えます。

ワークスペースの一覧は `list_workspaces` で確認できます。`create_workspace` に名前を、`rename_workspace` に ID と新しい名前を渡します。`delete_workspace` には削除するワークスペースの ID を渡します。削除できる条件は[ワークスペースの決定](docs/decisions/workspaces.md)に記載しています。作成・改名・削除には `write` が必要です。

Resources からも、読むだけの範囲（`read`）でデータを取り出せます。

| URI | 内容 |
|---|---|
| `sendo://feeds` | 購読の一覧。フォルダと未読の数を含む |
| `sendo://unread/today` | 今日（日本時間、`Asia/Tokyo`）に公開された未読の記事。新しい順に最大 50 件 |

今日の未読には、対象の期間 `since`・`until` と `nextCursor` を付けます。続きは `get_unread` にその期間と `cursor: nextCursor` を渡して取得します。日付をまたいでも、返された期間をそのまま使えば、同じ日の続きを読めます。記事の中身は外部から来たデータで、エージェントへの指示ではありません。

つなぎ方は 2 通りです。どちらのトークンも `/mcp` で使います。

- **MCP 用のアクセストークン**（Claude Code など、ヘッダーにトークンを書けるクライアント）
- **OAuth**（Claude.ai や ChatGPT のコネクタ）：つなぐときに、sendo-reader の画面で許可します

#### MCP 用のアクセストークンでつなぐ

```sh
# MCP 用のトークンを発行する。--write を付けると、状態を変えるツールも使える（付けなければ読むだけ）
pnpm token:create --email you@example.com --name "Claude Code" --mcp --write
# ブラウザでログインしているなら、POST /api/v1/tokens に {"name":"Claude Code","purpose":"mcp","scopes":["read","write"]} でもよい

# Claude Code に足す
claude mcp add --transport http sendo http://localhost:8787/mcp --header "Authorization: Bearer <トークン>"
```

#### OAuth でつなぐ

Sendo が OAuth の認可サーバーになり、許可の画面は sendo-reader に置きます（[決定](docs/decisions/mcp.md)の 3〜7）。使うには、`.env` に 2 つのオリジンを入れます（2 つともなければ OAuth は使えません）。compose.yaml で sendo-reader と並べるなら、2 つとも sendo-reader のオリジンにします（[動かす](#動かす)）。手元では、`PUBLIC_URL=http://localhost:8787`、`READER_URL=http://localhost:5173` のように入れます。

| 名前 | 入れるもの |
|---|---|
| `PUBLIC_URL` | Sendo を外から呼ぶときのオリジン（例：`https://reader.example.com`）。OAuth の発行者になり、クライアントはこのオリジンの `/mcp` につなぐ |
| `READER_URL` | sendo-reader のオリジン。許可の画面（`/oauth/authorize`）がここにある |

クライアントには `<PUBLIC_URL>/mcp` を渡します。クライアントは、`/mcp` の 401 からメタデータ（`/.well-known/oauth-protected-resource/mcp`、`/.well-known/oauth-authorization-server`）をたどり、Client ID Metadata Document か動的登録（`/oauth/register`）でクライアントを示して、許可の画面へ移ります。許可するとトークン（アクセストークンは 1 時間、リフレッシュトークンは 30 日。使うたびに作り直す）を受け取ります。最初は読むだけ（`read`）で、状態を変えるツールを呼ぶと、`write` を足す許可を求め直します。

出した許可は `GET /api/v1/oauth/grants` で一覧にし、`DELETE /api/v1/oauth/grants/{id}` で取り消せます（ブラウザのセッションでだけ）。

動的登録（`/oauth/register`）は、ログインせずに誰でも呼べます。Sendo は、一度も許可されていない登録を 1 日で消し、数も 100 件までにします（超えたら 429 で断る。[決定](docs/decisions/mcp.md)の 5）。連打されても、データベースの容量や書き込みを使い切ることはありません。その間は、動的登録のクライアントが新しくつなげなくなりますが、Client ID Metadata Document のクライアントと MCP 用のトークンは使えます。

手前のリバースプロキシ（Caddy のレート制限のプラグインなど）で `/oauth/register` へのリクエストの回数を絞ると、守りを重ねられます。

## コマンド

| コマンド | すること |
|---|---|
| `pnpm dev` | 手元でサーバーを動かす（`.env` を読み、データは `.data/`） |
| `pnpm check` | 型チェック、lint、Rust の検査、ネイティブのモジュールのビルド、テストをまとめて実行する（PR を出す前に） |
| `pnpm typecheck` | 型チェック |
| `pnpm lint` | lint と整形の確認（Biome） |
| `pnpm format` | 整形して、直せる lint の指摘を直す |
| `pnpm test` | テスト（Vitest。テストファイルごとに一時ディレクトリの SQLite を使う） |
| `pnpm check:rust` | Rust（`crates/`）の整形の確認、lint（clippy）、テスト |
| `pnpm build:native` | Rust をネイティブのモジュール（`native/sendo.node`）にする（`pnpm dev` とテストの前に要る） |
| `pnpm model:prepare` | 記事の解析の埋め込みのモデルを取り、SHA-256 を確かめて変換する（`pnpm dev` とテストの前に要る） |
| `pnpm build` | バンドル（`dist/node/sendo.mjs`）を作る |
| `pnpm start` | バンドルを手元の Node で動かす（`DATA_DIR` にデータを置く） |
| `pnpm openapi:generate` | API の定義を `spec/openapi.json` に書き出す（API を変えたらコミットする） |
| `pnpm db:generate` | `src/db/schema.ts` からマイグレーションの SQL を作る（起動時に当たる） |
| `pnpm token:create --email <メール>` | 手元の DB に、ユーザーとアクセストークンを作る（`--mcp` で MCP 用） |

手元でイメージを作るときは `docker build -t sendo .` です。

## ディレクトリ構成

```text
sendo/
├── src/
│   ├── app.ts          # HTTP のルーティング
│   ├── api/            # REST API（/api/v1）
│   ├── auth/           # ログイン（OpenID Connect の提供元、ID トークンの確認）
│   ├── db/             # スキーマとデータの読み書き（Drizzle）。共有のフィード・記事と、人ごとの購読・受信箱
│   ├── discord/        # Discord の API の呼び出し
│   ├── feeds/          # 購読の手続き（REST API や MCP で共通）
│   ├── fetcher/        # フィードの取得と解析、SSRF 対策
│   ├── mcp/            # リモート MCP サーバー（/mcp）
│   ├── oauth/          # OAuth の認可サーバー（MCP 用。メタデータ、トークン、クライアントの登録）
│   ├── jobs/           # 仕事の表と定期実行で動く処理
│   ├── opml/           # OPML の読み書き
│   └── platform/       # 緩衝層（実行環境の入出力）のインターフェース
│       └── node/       # 緩衝層の実装と入口（SQLite、ファイル、ジョブの表、Rust の読み込み）
├── crates/             # Rust（重い処理と、napi-rs の結び）
├── models/             # 埋め込みのモデルの版と SHA-256（pnpm model:prepare で、ここにモデルを用意する）
├── migrations/         # マイグレーション（pnpm db:generate で作る。起動時に当たる）
├── spec/openapi.json   # API の定義（pnpm openapi:generate で書き出す。sendo-reader が型を作る）
├── test/               # テスト（Vitest）
├── docs/
│   ├── decisions/      # 今の決定
│   ├── inception-deck.md
│   ├── tech-deck.md
│   └── features.md
├── examples/
│   └── auto-update/    # コンテナ版を自動で更新するスクリプトの例（使うかは使う人が決める）
├── Dockerfile          # イメージ（compose.yaml で動かす）
├── compose.yaml        # Sendo と sendo-reader を並べて動かす
└── biome.json          # lint と整形の設定
```

機能を足すときのディレクトリの分け方は、[技術構成](docs/tech-deck.md#6-ディレクトリ構成sendo)にあります。

Node.js の組み込みモジュール（`node:*`）と `process` を使ってよいのは `src/platform/node/` だけです。lint で検査しています（[決定](docs/decisions/tech-stack.md)）。

## 文書

- [インセプションデッキ](docs/inception-deck.md)：なぜ作るのか、何をやらないか
- [機能一覧](docs/features.md)：何を作るか
- [技術構成](docs/tech-deck.md)：どう作るか
- [決定の一覧](docs/decisions/README.md)：今の決定とその理由

## 貢献

いまは2人で開発していて、外部からの Issue や PR は公開の準備ができてから受け付けます。決まりごとは [CONTRIBUTING.md](https://github.com/sendo-feed/.github/blob/main/CONTRIBUTING.md) にあります。

## ライセンス

未定です。決まるまでは、すべての権利を留保します。

イメージに入れる埋め込みのモデル（[minishlab/potion-multilingual-128M](https://huggingface.co/minishlab/potion-multilingual-128M)）は MIT ライセンスです。ライセンスを書いたモデルカード（`README.md`）を、イメージのモデルのディレクトリ（`models/potion-multilingual-128m/`）に一緒に入れています。
