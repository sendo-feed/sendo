# Sendo 技術構成

> Tech stack / Repositories / Directories
> sendo-feed · 2026-11-13 叩き台
>
> これまでの相談で決まった方針をまとめた叩き台。（案）とあるものと最後の未決事項は、docs/decisions/ で確定させる。
> 確定させたものも仮置きで、試作して合わなければ変える（インセプションデッキ「12. 私たちの進め方」）。

---

## 1. 方針

| # | 方針 | 内容 |
|---|---|---|
| 01 | コンテナだけで動かす | Node ＋ SQLite のコンテナで動かし、CPU を多く使う機能も含めてすべてを載せる。重い処理は Rust。実行環境の入出力は緩衝層（`src/platform/`）にまとめる（[decisions/tech-stack.md](decisions/tech-stack.md)、[decisions/container.md](decisions/container.md)） |
| 02 | API を土台に、3つの入口 | REST API を正とし、CLI・Skill とリモート MCP を薄く乗せる。記事本文は信頼できないデータとして扱う |
| 03 | ローカルファーストのクライアント | 画面はネットワークを待たない。起動時に差分を1回で同期する |
| 04 | 公式 Reader で日常的に読む | 他のリーダーの優れた操作や読み方も公式 Reader に取り込む（[Google Reader 互換 API の廃止](decisions/greader.md)） |
| 05 | LLM はオプション | 設定しなくても、普通の RSS サーバーとして完結する |
| 06 | 中核は UI から切り離す | 同期エンジンとローカル DB（SQLite）を共通にし、Web とネイティブで使い回す |

> この先の技術選定は、すべてこの6つの方針から決めている。

---

## 2. 全体像

図は Google Reader 互換 API の廃止後の接続構成を示す。

```mermaid
flowchart LR
  subgraph Clients["クライアント"]
    R["sendo-reader（PWA）"]
    M["モバイル（Capacitor・後から）"]
    X["自作ツール（REST API）"]
    A["AI エージェント（MCP）"]
  end

  subgraph Host["コンテナ（Docker Compose）"]
    RW["sendo-reader<br/>画面 / sendo のパスの中継"]
    SW["sendo（Node）<br/>REST API / MCP<br/>ジョブの表 / タイマー / SQLite / Rust の重い処理"]
  end

  subgraph Ext["外部"]
    F["フィードの提供元"]
    L["LLM プロバイダ"]
    N["通知（Web Push のプッシュサービス）"]
  end

  R --> RW
  M --> RW
  RW -- "compose の中の HTTP" --> SW
  X --> RW
  A --> RW
  SW --> F
  SW --> L
  SW --> N
```

> reader のコンテナが画面を返し、sendo のパスをすべて中継する（[decisions/container.md](decisions/container.md)）。外に出るのは reader のオリジン 1 つで、自作ツールや AI エージェントも reader のコンテナを通って sendo につながる。TLS は手前のリバースプロキシや Cloudflare Tunnel に任せる。

---

## 3. テックスタック：sendo（サーバー）

| 領域 | 選定（案） | メモ |
|---|---|---|
| ランタイム | Node（コンテナ） | 手元の PC、自宅のサーバー、VPS で動かす |
| 言語・FW | TypeScript ＋ Hono | MCP SDK が成熟。Node・Bun でも動く |
| API 定義 | zod-openapi（コードから生成） | 生成した OpenAPI を reader が取り込む |
| DB | SQLite のファイル（libsql）＋ Drizzle | Postgres は今は支えない |
| 非同期処理 | SQLite のジョブの表 ＋ 同じプロセスのタイマー | 取得・全文抽出・LLM 処理を分ける |
| 全文抽出 | rs-trafilatura ／ dom_smoothie（Rust）。PDF は pdf-extract（Rust） | napi-rs で読み込む。PDF の文字は、短命の子のプロセスで抜く（[decisions/content.md](decisions/content.md) の 31） |
| 検索 | FTS5 ／ sqlite-vec | 意味検索は Phase 3 |
| エージェント連携 | リモート MCP ＋ CLI・Skill | MCP は仕様 2026-07-28 準拠で /mcp に直接載せる |
| LLM | 翻訳は Claude API（[decisions/translation.md](decisions/translation.md)）。ほかは OpenAI 互換で差し替え | Claude・OpenAI・Ollama |
| 認証 | 自前の OpenID Connect ／ アクセストークン ／ OAuth 2.1（MCP） | ブラウザはセッションのクッキー、それ以外は Bearer（[decisions/accounts.md](decisions/accounts.md)）。Claude.ai などは Sendo が出す OAuth のトークンで /mcp につなぐ（[decisions/mcp.md](decisions/mcp.md)） |

> テストは Vitest で、Node で動かす。重い処理（全文抽出、言語判定、画像の処理、埋め込みなど）は Rust で書き、napi-rs で Node のプロセスに読み込む。PDF の文字の抜き出しだけは、Rust の実行ファイルを、メモリを OS で限った短命の子のプロセスとして起こす（[decisions/tech-stack.md](decisions/tech-stack.md) の 5、[decisions/content.md](decisions/content.md) の 31）。

---

## 4. テックスタック：sendo-reader（クライアント）

| 領域 | 選定（案） | メモ |
|---|---|---|
| UI | Svelte 5 ＋ Vite（SPA） | SvelteKit と Void は使わない（sendo-reader の [decisions/ui.md](https://github.com/sendo-feed/sendo-reader/blob/main/docs/decisions/ui.md)） |
| ビルド・配信 | Vite でビルドし、reader のコンテナの Node のサーバー（Hono）が配る | Cloudflare（Workers・Pages）は使わない |
| サーバー接続 | reader のコンテナ → compose の中の sendo（`apps/web/sendo-paths.ts` のパスだけを中継） | 同一オリジンで CORS 不要（sendo-reader の [decisions/container.md](https://github.com/sendo-feed/sendo-reader/blob/main/docs/decisions/container.md)） |
| PWA | vite-plugin-pwa（Workbox） | アプリの外枠をキャッシュして即起動 |
| ローカル DB | SQLite（Web は Wasm ＋ OPFS） | 全プラットフォームで同じスキーマ |
| 同期 | packages/core | 起動時に差分を1リクエストで取得、楽観的更新 |
| API クライアント | openapi-typescript ＋ openapi-fetch | sendo の OpenAPI から型を生成 |
| ネイティブ | Capacitor（後から） | バックグラウンド更新・共有拡張・APNs（[decisions/ui.md](https://github.com/sendo-feed/sendo-reader/blob/main/docs/decisions/ui.md)） |
| 通知 | Web Push（VAPID） | 送信は sendo 側。出口は Web Push だけ。APNs ／ FCM は Capacitor で包むときに見直す（[decisions/notifications.md](decisions/notifications.md)、[decisions/web-push.md](decisions/web-push.md)） |
| 品質の関所 | Playwright ＋ Lighthouse CI | JS は gzip 後 100KB 以下、操作の反応 100ms 以内 |

> 最優先は「サクサク動く」こと。iOS ではバックグラウンドで同期できないので、起動時の1回の同期の速さが体感を決める。

---

## 5. リポジトリ構成：sendo-feed

| リポジトリ | 役割 |
|---|---|
| `sendo` | サーバー本体。REST API、MCP、取得ジョブ。OpenAPI を生成して `spec/` に置く |
| `sendo-reader` | 公式リーダー。`packages/core` と `apps/web`・`apps/mobile` のモノレポ。型は sendo の OpenAPI から生成 |
| `.github` | Organization のプロフィール README、共通の CONTRIBUTING.md（コミット規約など）、Issue・PR テンプレート |

- **共通：** pnpm、TypeScript、GitHub Actions、Biome
- **記録：** 決定は各リポジトリの `docs/decisions/` にテーマごとのファイルで残し（経緯は git の履歴）、議論は Organization の Discussions で行う
- **AI 開発：** 開発は主に Claude Code、レビューは主に Codex。エージェント共通の指示は `AGENTS.md` に書き、`CLAUDE.md` はそれを読み込む。`.claude/` にスキルと推奨プラグインを置き、Claude Code の環境を揃える

> API の定義は sendo が持ち、sendo-reader はそれを取り込むだけ。リポジトリは2つでも、API の定義は1か所にする。

---

## 6. ディレクトリ構成：sendo

```text
sendo/
├── .claude/
│   ├── settings.json          # hooks の登録（共有の設定）
│   ├── hooks/                 # 編集したファイルの整形、生成物の保護
│   └── skills/                # Sendo 独自の規約
├── .github/workflows/         # CI とイメージの作成（GHCR。decisions/container.md）
├── docs/
│   └── decisions/             # tech-stack.md …
├── spec/
│   └── openapi.json           # 生成物
├── src/
│   ├── api/                   # REST API
│   ├── auth/                  # ログイン（OpenID Connect の提供元）と、セッション・アクセストークンの書き込みの手続き
│   ├── feeds/                 # 購読の手続きと、購読の変更・解除（REST API や MCP で共通）
│   ├── bells/                 # ベルの書き込みの手続き（REST API や MCP で共通）
│   ├── folders/               # フォルダの書き込みの手続き（REST API や MCP で共通）
│   ├── workspaces/            # ワークスペースの書き込みと購読の移動の手続き（REST API や MCP で共通）
│   ├── inbox/                 # 既読・スターの書き込みの手続き（REST API や MCP の入口）
│   ├── tags/                  # タグの候補の一覧と、タグ・記事のタグ・却下の書き込みの手続き（REST API や MCP で共通）
│   ├── discord/               # Discord の API と、接続・購読の書き込みの手続き
│   ├── saved/                 # あとで読むページの書き込みの手続き
│   ├── settings/              # クライアントの設定の書き込みの手続き
│   ├── translation/           # 記事の翻訳と、その場の翻訳・訳し直しを始める手続き
│   ├── activity/              # 閲覧の記録の書き込みの手続き
│   ├── mcp/                   # ツール・リソース
│   ├── oauth/                 # MCP 用の OAuth の認可サーバーと、許可の書き込みの手続き
│   ├── jobs/                  # 定期実行・仕事の表で動く処理
│   ├── fetcher/               # 取得・解析・全文抽出
│   ├── search/                # FTS5・意味検索
│   ├── llm/                   # 要約・分類（任意）
│   ├── notify/                # Web Push と、端末の登録の書き込みの手続き
│   ├── db/                    # Drizzle スキーマ
│   ├── platform/              # 緩衝層（実行環境の入出力）のインターフェース
│   │   └── node/              # 緩衝層の実装と入口（SQLite・ジョブの表・ファイル。Rust のモジュールを読み込み、PDF の文字を抜く子のプロセスを起こす）
│   └── lib/
├── crates/                    # Rust（重い処理と、napi-rs の結びと、PDF の文字を抜く実行ファイル）
├── migrations/                # 起動時に当てる
├── test/
├── Dockerfile                 # イメージ
├── compose.yaml               # Sendo と sendo-reader を並べて動かす
├── AGENTS.md                  # エージェント共通の指示・レビュー観点
├── CLAUDE.md                  # AGENTS.md を読み込む
└── README.md
```

> 入口は `platform/node/main.ts` で、HTTP、タイマー、ジョブの表を 1 つのプロセスで動かす。`src/` は機能ごとに分ける。REST API（`api/`）と MCP（`mcp/`）の書き込みの入口は、機能ごとのモジュール（`feeds/`、`bells/`、`folders/`、`workspaces/`、`inbox/`、`tags/` など）で、`api/` と `mcp/` は `db/` の書き込みの関数を直に呼ばない（`scripts/check-db-writes.mjs`）。両方にある操作は手続きを 1 つにし、応答の形、誤りのコード、同期の知らせ、ID を誰が決めるかといった入口ごとの違いは入口に残す。`node:*` と `process` を使ってよいのは `platform/node/` だけ。

---

## 7. ディレクトリ構成：sendo-reader

```text
sendo-reader/
├── .claude/
├── .github/workflows/         # CI・Lighthouse CI
├── docs/decisions/            # local-first.md …
├── packages/
│   └── core/                  # 同期エンジン（UI 非依存）
│       ├── api/               # OpenAPI から生成
│       ├── db/                # SQLite スキーマ
│       ├── sync/              # 差分同期・操作キュー
│       └── models/
├── apps/
│   ├── web/                   # PWA（Svelte 5 ＋ Vite）
│   │   ├── src/
│   │   │   ├── routes/
│   │   │   └── components/
│   │   ├── server/            # コンテナのサーバー（静的なファイル ＋ sendo のパスの中継）
│   │   ├── sendo-paths.ts     # sendo に中継するパス
│   │   └── security-headers.ts  # CSP などのヘッダー
│   └── mobile/                # Capacitor（後から）
│       ├── ios/
│       └── android/
├── Dockerfile                 # reader のイメージ
├── pnpm-workspace.yaml
├── AGENTS.md
├── CLAUDE.md
└── README.md
```

> 同期やローカル DB のロジックはすべて `packages/core` に入れる。`apps/` は画面だけなので、Capacitor を Expo に差し替えても core は作り直さずに済む。

---

## 8. 未決事項

1. ~~UI：Svelte 5 か React か（ネイティブの方針しだい）~~ → sendo-reader の [decisions/ui.md](https://github.com/sendo-feed/sendo-reader/blob/main/docs/decisions/ui.md) で決めた（Svelte 5 ＋ Vite の SPA。SvelteKit は使わない）
2. ~~ネイティブ：Capacitor か Expo か~~ → sendo-reader の [decisions/ui.md](https://github.com/sendo-feed/sendo-reader/blob/main/docs/decisions/ui.md) で決めた（Web のビルドを、あとで Capacitor で包む）
3. ~~Cloudflare 以外（Docker・Postgres）をどこまで支えるか~~ → [decisions/container.md](decisions/container.md) で決めた（コンテナだけで動かし、Cloudflare 版は持たない。Postgres は今は支えない）
4. ~~MCP の書き込み権限（OAuth スコープ）と、記事本文のインジェクション対策~~ → [decisions/mcp.md](decisions/mcp.md) で決めた（範囲は read と write、記事は構造化した JSON で信頼できないデータとして返す）
5. ライセンス：[ MIT ／ Apache-2.0 ／ AGPL-3.0 ]
6. ~~sendo-reader のツール：Void（Cloudflare）と Vite+ を使うか。Void の UI のアダプタは React と Vue なので、1 と一緒に決める~~ → sendo-reader の [decisions/ui.md](https://github.com/sendo-feed/sendo-reader/blob/main/docs/decisions/ui.md) で決めた（どちらも使わない。pnpm・Biome・Vitest で sendo と揃え、TypeScript だけは svelte-check に合わせて 6 系）
7. ~~差分同期の目印：記事の公開日時（publishedAt）や作成時刻ではなく、サーバーが書き込み順に振る番号（SQLite は書き込みを1つずつ順に処理するので、自動で増える番号が書き込み順になる）を目印にする案。公開日時が古い記事が後から入っても取りこぼさない。reader の同期を作るときに決める~~ → [decisions/sync.md](decisions/sync.md) で決めた（人ごとの行に変更番号 `seq` を振り、カーソルより後に変わった行を返す）

> 決まったものから docs/decisions/ に書く。テックスタックは sendo の tech-stack.md、リーダーのローカルファースト方針は sendo-reader の local-first.md。
