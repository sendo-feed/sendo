# Sendo

> **鮮度を、導く。** — Fresh feeds, guided.

[![CI](https://github.com/sendo-feed/sendo/actions/workflows/ci.yml/badge.svg)](https://github.com/sendo-feed/sendo/actions/workflows/ci.yml)

Sendo は、オープンソースのフィード集約サーバーです。

- **API・MCP ファースト**：自作のツールは REST API、エージェントは MCP からフィードを扱える
- **公式 Reader で読む**：sendo-reader で購読や既読を同期し、記事の全文を読める
- **自分で持てる**：セルフホストして、データも設定も手元に置ける

> [!NOTE]
> Phase 1（MVP）は完了し、Feedly の OPML を移して sendo-reader で毎日読む段階に入りました。いまは Phase 2 と Phase 3 を並べて進めています。Phase 2 は、全文抽出（PDF を除く）、全文検索、通知（Web Push）、RSS のないサイトのフィード化（記事の一覧のページとサイトマップ）が実装済みで、Phase 3 は、翻訳、自動のタグ付け、閲覧の記録が実装済みです。[機能と達成状況](docs/features.md)

## 動かす

Sendo は、自分のサーバー（手元の PC、自宅のサーバー、VPS など）で、Docker で動かします（[決定](docs/decisions/container.md)）。上流の CI が作ったイメージ（`ghcr.io/sendo-feed/sendo` と、画面の `ghcr.io/sendo-feed/sendo-reader`）を、Docker Compose で並べて動かすので、fork もビルドも要りません。動かすサーバーのメモリは 3GB 以上にしてください。設置、機能ごとの設定、設定の一覧、運用は、[セルフホストの手引き](docs/self-hosting.md)にあります。

1. [compose.yaml](compose.yaml) と [.env.example](.env.example) を、置き場にするディレクトリに写し、`.env.example` を `.env` という名前にして設定を書く。外から開く sendo-reader のオリジンを入れる `PUBLIC_URL` は欠かせません（[設置する](docs/self-hosting.md#設置する)）
2. 手前にリバースプロキシ（Caddy など）か Cloudflare Tunnel を置いて TLS を終え、sendo-reader のコンテナ（`127.0.0.1:8080`）に向ける
3. 動かす

   ```sh
   docker compose up -d
   ```

上流の更新は、次で取り込みます。Sendo と sendo-reader が一緒に新しくなります。

```sh
docker compose pull && docker compose up -d
```

自動で追いつかせたいときは、更新のスクリプトの例（[examples/auto-update](examples/auto-update/README.md)）を cron などで動かします（[更新する](docs/self-hosting.md#更新する)）。使うときは、手で `docker compose pull` しないでください。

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
pnpm build:native                             # Rust の処理をネイティブのモジュールと実行ファイルにする
pnpm model:prepare                            # 埋め込みのモデルを取って確かめ、変換する（約 530MB を取る）
cp .env.example .env                          # 設定（なくても動く）
pnpm token:create --email you@example.com     # ユーザーとアクセストークンを作る
pnpm dev
```

`pnpm dev` は、ソースを [tsx](https://tsx.is/) でそのまま動かし、変更を見て動かし直します（`http://localhost:8787`）。`.env` があれば読みます。データは `.data/` に置き、マイグレーションは起動時に当てます。Rust のモジュール（PDF の文字を抜く実行ファイルを含む）と埋め込みのモデルがなければ起動しないので、先に `pnpm build:native` と `pnpm model:prepare` を実行します（`crates/` を変えたときは `pnpm build:native` も）。モデルは `models/potion-multilingual-128m/` に用意し、取ってきた元のファイルは `models/.cache/` に残すので、2 回目からは取りにいきません。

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

ブラウザ（sendo-reader）からは、Google でログインしてセッションのクッキーで使います。設定しなければ、ブラウザのログインは使えず、アクセストークンだけで使います。Google の OAuth クライアントと `.env` の設定は、[セルフホストの手引きの「ブラウザでログインする」](docs/self-hosting.md#ブラウザでログインするgoogle)にあります（手元でも同じです）。

ブラウザで `<オリジン>/api/v1/auth/google/login` を開くと、ログインできたら `/` に戻ります（`?returnTo=/パス` で戻る先を変えられる）。できなければ `/?login_error=<理由>` に戻ります。

ログインしたら、REST API 用（`reader`）と MCP 用（`mcp`）のアクセストークンを `/api/v1/tokens` で発行・一覧・取り消しできます。これはブラウザのセッションでだけ使え、アクセストークンでは使えません（漏れたトークンで新しいトークンを発行させないため）。

### Discord のチャンネルを購読する

管理者が追加した Discord Bot で、指定したテキストチャンネルとアナウンスチャンネルの投稿を受信箱に取り込みます。投稿のテキストと元投稿へのリンクが記事に並びます。添付ファイルや会話は Discord で開きます。

Discord のアプリと Bot の用意、`.env` の設定、Bot のサーバーへの追加は、[セルフホストの手引きの「Discord のチャンネルを購読する」](docs/self-hosting.md#discord-のチャンネルを購読する)にあります。用意ができたら、ブラウザで Sendo にログインし、`POST /api/v1/integrations/discord/connect` の `authorizationUrl` を開いて Discord アカウントを接続します。`POST /api/v1/integrations/discord/subscriptions` にチャンネル URL を渡すと、直近の投稿を最大 20 件取り込み、そのあとは新着を取得します。接続と購読の API は [OpenAPI](spec/openapi.json) にあります。

購読の解除、Discord 連携の解除、取得時に Discord 側の閲覧権限がなくなったことを検出した場合は、取り込んだ記事をスター付きも含めて削除します。

### 記事を日本語に訳す（Claude API）

`.env` に `ANTHROPIC_API_KEY`（[Claude Platform](https://platform.claude.com/) の API キー）を入れると、日本語以外の記事を Claude API で日本語に訳します（[決定](docs/decisions/translation.md)）。訳す先は日本語だけです。キーがなければ翻訳は動かず、記事を外へ送りません。キー、段階ごとのモデルと思考量、Anthropic に送るもの、費用は、[セルフホストの手引きの「記事を日本語に訳す」](docs/self-hosting.md#記事を日本語に訳すclaude-api)にあります。

- **訳す記事**：取り込んでから 1 日のうちに、言語の判定で主言語が日本語でないと分かった記事を、自動で訳します。判定したが主言語が分からなかった記事は、自動では訳さず、求めたときだけ訳します。Discord の投稿と、1 日のうちに訳すかどうかを決められなかった記事（キーを入れる前に取り込んだ古い記事、1 日たっても判定のない記事）は、求めても訳しません
- **訳すもの**：タイトル、要約、本文。本文は、ページの本文が抜けていればそれ、なければフィードの本文です。本文が長すぎる記事は、タイトルと要約だけを訳します
- **自動の翻訳**：5 分おきの定期実行が、Message Batches API でまとめて送ります（料金は通常の呼び出しの半分ですが、結果が返るまで最大 24 時間かかります）。送る本文が長い記事（既定で 3,000 文字以上）は長文の段階（既定は最新の Haiku）、ほかは通常の段階（既定は最新の Sonnet）で訳します
- **その場の翻訳**：自動の翻訳を待っている記事と、訳せなかった記事は、sendo-reader の Translate（`POST /api/v1/articles/{id}/translation`）で、待たずに訳してもらえます。長い記事でも通常の段階で訳します。訳し終えたら差分同期で届きます。開いただけでは訳しません
- **訳し直し**：訳した記事は、sendo-reader の Retranslate で、1 つの記事につき 1 回だけ、品質優先の段階（既定は最新の Opus）で訳し直してもらえます。訳し直した訳文で、全員分の訳文を置き換えます
- **使い回し**：訳文は記事ごとに 1 つで、購読している全員で使い回します。同じ元記事（計測用のパラメーターなどを除いた URL が同じ）が届いたら、フィードが同じか違うかによらず、訳を写して、同じ原文をなるべく重ねて送りません
- **訳せなかった記事**：Claude の安全策で拒否されることがあります。訳せなかった理由（拒否か、そのほかの失敗か）は sendo-reader の記事の画面に出ます
- **読む場所**：訳文は sendo-reader に配ります（差分同期と `GET /api/v1/articles/{id}/translation`）。MCP と REST の記事一覧では返しません

### リーダーアプリで読む（Google Reader API）

Google Reader 互換 API は[廃止しました](docs/decisions/greader.md)。購読や記事は、公式の sendo-reader を同じアカウントで開くと引き続き利用できます。

### AI エージェントからつなぐ（MCP）

`/mcp` にリモート MCP サーバーがあります（[決定](docs/decisions/mcp.md)）。ツールは次のとおりです。変えるツールには `write` の範囲が要ります。

| 対象 | 読む | 変える（`write`） |
|---|---|---|
| 購読 | `list_feeds`、`preview_subscription` | `subscribe`、`unsubscribe`、`rename_feed`、`move_feed` |
| フォルダ | `list_folders` | `create_folder`、`rename_folder`、`delete_folder` |
| ワークスペース | `list_workspaces`、`preview_workspace_move` | `create_workspace`、`rename_workspace`、`delete_workspace`、`move_workspace_subscriptions` |
| 記事 | `list_articles`、`get_unread`、`search_articles`、`get_article` | `mark_read`、`star` |
| 閲覧の記録 | `list_activity`、`summarize_activity` | — |
| 通知のベル | `list_bells` | `add_bell`、`remove_bell` |
| タグの候補 | `list_tag_candidates`、`list_tag_rejections` | `reject_tag_candidate`、`restore_tag_candidate` |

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

Sendo が OAuth の認可サーバーになり、許可の画面は sendo-reader に置きます（[決定](docs/decisions/mcp.md)の 3〜7）。使うには、`.env` に `PUBLIC_URL` と `READER_URL` の 2 つのオリジンを入れます（[セルフホストの手引きの「AI エージェントから OAuth でつなぐ」](docs/self-hosting.md#ai-エージェントから-oauth-でつなぐmcp)）。手元では、`PUBLIC_URL=http://localhost:8787`、`READER_URL=http://localhost:5173` のように入れます。

クライアントには `<PUBLIC_URL>/mcp` を渡します。クライアントは、`/mcp` の 401 からメタデータ（`/.well-known/oauth-protected-resource/mcp`、`/.well-known/oauth-authorization-server`）をたどり、Client ID Metadata Document か動的登録（`/oauth/register`）でクライアントを示して、許可の画面へ移ります。許可するとトークン（アクセストークンは 1 時間、リフレッシュトークンは 30 日。使うたびに作り直す）を受け取ります。最初は読むだけ（`read`）で、状態を変えるツールを呼ぶと、`write` を足す許可を求め直します。

出した許可は `GET /api/v1/oauth/grants` で一覧にし、`DELETE /api/v1/oauth/grants/{id}` で取り消せます（ブラウザのセッションでだけ）。

動的登録（`/oauth/register`）は、ログインせずに誰でも呼べます。数の上限と、手前のプロキシで回数を絞る守り方は、[セルフホストの手引き](docs/self-hosting.md#ai-エージェントから-oauth-でつなぐmcp)にあります。

## コマンド

| コマンド | すること |
|---|---|
| `pnpm dev` | 手元でサーバーを動かす（`.env` を読み、データは `.data/`） |
| `pnpm check` | 型チェック、lint、設定の表の食い違いの検査、決定への参照の検査（`scripts/check-decision-refs.mjs`。sendo-reader の決定への参照は、別のワークフロー `decision-refs.yml` で確かめる）、AGENTS.md の検査、速さを確かめるテストの組の検査（`scripts/check-timing-tests.mjs`）、古い版の sendo-reader のための言い回しの検査（`scripts/check-old-reader.mjs`）、Rust の検査（`pnpm check:rust`）、ネイティブのモジュールのビルド、テストをまとめて実行する（変えたら、コミットの前に必ず通す） |
| `pnpm typecheck` | 型チェック |
| `pnpm lint` | lint と整形の確認（Biome） |
| `pnpm format` | 整形して、直せる lint の指摘を直す |
| `pnpm test` | テスト（Vitest、Node）。テストファイルごとに一時ディレクトリの SQLite を開き、マイグレーションを当てる（`test/db.ts`）。速さを確かめるテスト（`test/timing.ts`）は、ほかのテストが終わったあとに、並べずに流す。1 つのファイルだけを流すときは `pnpm test <ファイル>`。Rust を使うテストは `native/sendo.node` を読み込み、PDF のテストは `native/sendo-pdf-text` を起こすので、先に `pnpm build:native` が要る。本物の埋め込みのモデルを読み込むテスト（`test/platform/node/analysis-model.test.ts`）のために、`pnpm model:prepare` も要る |
| `pnpm check:rust` | Rust（`crates/`）の整形の確認（rustfmt）、lint（clippy）、テスト（cargo test） |
| `pnpm build:native` | Rust を napi-rs のネイティブのモジュール（`native/sendo.node`）と、PDF の文字を抜く実行ファイル（`native/sendo-pdf-text`。抜くたびに子のプロセスとして起こす）にする（`pnpm dev` とテストが使うので、その前に要る） |
| `pnpm model:prepare` | 記事の解析の埋め込みのモデルを取り、SHA-256 を確かめて変換する（`pnpm dev` とテストの前に要る） |
| `pnpm build` | バンドル（`dist/node/sendo.mjs`）を作る（`DATA_DIR=<ディレクトリ> pnpm start` で動かせる） |
| `pnpm start` | バンドルを手元の Node で動かす（`DATA_DIR` にデータを置く） |
| `pnpm config:docs` | 設定できる数の値の一覧（`src/platform/config-values.ts`）から、`.env.example` とセルフホストの手引きの表を作り直す（一覧を変えたら、一緒にコミットする。CI で食い違いを検査している） |
| `pnpm openapi:generate` | API の定義を `spec/openapi.json` に書き出す（API を変えたら、一緒にコミットする。sendo-reader はこのファイルから型を作る。CI で食い違いを検査している）。中身が変わったら、`src/api/api-versions.ts` の API の版も上げる（CI で検査している） |
| `pnpm db:generate` | `src/db/schema.ts` からマイグレーションの SQL を作る（起動時に当たる。スキーマを変えたら、一緒にコミットする。作ったマイグレーションは手で直さない。CI で食い違いを検査している） |
| `pnpm db:schema` | すべてのマイグレーションを空の DB に当て、表、索引、トリガー、ビューを `spec/db-schema.sql` に書き出す（マイグレーションを足したら、一緒にコミットする。今あるトリガーを PR の差分で見るためのもので、正本はマイグレーション。CI で食い違いを検査している） |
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
│   ├── lib/            # 共通の部品（HTML のサニタイズなど）
│   ├── notify/         # Web Push（通知のベルの言葉、暗号化、送り方）
│   ├── opml/           # OPML の読み書き
│   ├── system-status/  # 裏の仕事の実行状況と健全性の指標（管理者向け）
│   ├── tags/           # タグの候補と、タグの語の照らし方
│   ├── translation/    # 記事の翻訳（Claude API）
│   ├── user-health/    # 利用者の健全性の指標
│   └── platform/       # 緩衝層（実行環境の入出力）のインターフェース
│       ├── node/       # 緩衝層の実装と入口（SQLite、ファイル、ジョブの表、Rust の読み込み）
│       └── sqlite/     # SQLite に固有の処理（検索の索引）
├── crates/             # Rust（重い処理と、napi-rs の結び）
├── models/             # 埋め込みのモデルの版と SHA-256（pnpm model:prepare で、ここにモデルを用意する）
├── migrations/         # マイグレーション（pnpm db:generate で作る。起動時に当たる）
├── spec/openapi.json   # API の定義（pnpm openapi:generate で書き出す。sendo-reader が型を作る）
├── spec/db-schema.sql  # マイグレーションを当てたあとのスキーマ（pnpm db:schema で書き出す）
├── spec/sync-tables.json # 同期する表と、受け入れる最も古い画面の版の記録（手で書き直す。scripts/check-sync-tables-version.mjs）
├── test/               # テスト（Vitest）
├── scripts/            # 手元と CI で動かす道具（pnpm dev、設定の表の作り直し、モデルの用意など）
├── docs/
│   ├── decisions/      # 今の決定
│   ├── research/       # 決める前に調べたこと
│   ├── self-hosting.md # セルフホストの手引き
│   ├── development-flow.md # 開発の流れ（Issue からマージまでの図）
│   ├── inception-deck.md
│   ├── tech-deck.md
│   └── features.md
├── examples/
│   └── auto-update/    # コンテナ版を自動で更新するスクリプトの例（使うかは使う人が決める）
├── Dockerfile          # イメージ（compose.yaml で動かす）
├── compose.yaml        # Sendo と sendo-reader を並べて動かす
├── biome.json          # lint と整形の設定
└── biome-plugins/      # biome.json の規則で止められない書き方を止める、Biome の GritQL のプラグイン
```

機能を足すときのディレクトリの分け方は、[技術構成](docs/tech-deck.md#6-ディレクトリ構成sendo)にあります。

Node.js の組み込みモジュール（`node:*`）と `process` を使ってよいのは `src/platform/node/` だけです。lint で検査しています（[決定](docs/decisions/tech-stack.md)）。

## 文書

- [セルフホストの手引き](docs/self-hosting.md)：自分のサーバーで動かす、設定する、更新する
- [インセプションデッキ](docs/inception-deck.md)：なぜ作るのか、何をやらないか
- [機能一覧](docs/features.md)：何を作るか、どこまでできたか
- [技術構成](docs/tech-deck.md)：どう作るか
- [決定の一覧](docs/decisions/README.md)：今の決定とその理由
- [開発の流れ](docs/development-flow.md)：Issue を作ってからマージするまでの流れと、人間が判断する場所

## 貢献

いまは2人で開発していて、外部からの Issue や PR は公開の準備ができてから受け付けます。決まりごとは [CONTRIBUTING.md](https://github.com/sendo-feed/.github/blob/main/CONTRIBUTING.md) にあります。

## ライセンス

未定です。決まるまでは、すべての権利を留保します。

イメージに入れる埋め込みのモデル（[minishlab/potion-multilingual-128M](https://huggingface.co/minishlab/potion-multilingual-128M)）は MIT ライセンスです。ライセンスを書いたモデルカード（`README.md`）を、イメージのモデルのディレクトリ（`models/potion-multilingual-128m/`）に一緒に入れています。
