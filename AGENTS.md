# sendo

Sendo のサーバー本体。REST API、MCP、フィードの取得ジョブを持つ。

このファイルは AI エージェント（Claude Code、Codex など）共通の指示。開発は主に Claude Code で行い、Codex はおもにレビューに使う。

## 最初に読むもの

- [決定の残し方](docs/decisions/documentation.md)。決定文書を編集・レビューする前に必ず読む
- [決定の一覧](docs/decisions/README.md)と作業に関係する決定。ほかの文書と食い違ったら、決定を正とする
- `docs/inception-deck.md`：プロダクトの目的と進め方
- `docs/tech-deck.md`：技術構成の全体像
- `docs/features.md`：作る機能の一覧（Phase 1〜3、MCP のツール）

## 開発コマンド

- `pnpm install`：依存を入れる
- `pnpm check`：型チェック、lint、Rust の検査（`pnpm check:rust`：rustfmt、clippy、cargo test）、ネイティブのモジュールのビルド、テストをまとめて実行する。変更したら、コミットの前に必ず通す
- `pnpm format`：整形して、直せる lint の指摘を直す
- `pnpm test`：テスト（Vitest、Node）。テストファイルごとに一時ディレクトリの SQLite を開き、マイグレーションを当てる（`test/db.ts`）。Rust を使うテストは `native/sendo.node` を読み込むので、先に `pnpm build:native` が要る。本物の埋め込みのモデルを読み込むテスト（`test/platform/node/analysis-model.test.ts`）のために、`pnpm model:prepare` も要る
- `pnpm build:native`：Rust（`crates/`）を napi-rs のネイティブのモジュール（`native/sendo.node`）にする。`pnpm dev` とテストが読み込む
- `pnpm model:prepare`：記事の解析の埋め込みのモデルを、`models/potion-multilingual-128m.json` に固定した版で取り、SHA-256 を確かめて行ごとの int8 に変換する（`models/potion-multilingual-128m/`。docs/decisions/article-analysis.md の 6）。`pnpm dev` と、本物のモデルを読み込むテストが使う（CI も同じ道具で用意し、取ってきた元のファイルをキャッシュする）。Rust のテスト（`crates/analysis`）は小さなモデルを組み立てる。用意したディレクトリの `.prepared.json` に変換したファイルの SHA-256 を書き、`pnpm dev` は固定ファイルと合わなければ止まる
- `pnpm build`：バンドル（`dist/node/sendo.mjs`）を作る。`DATA_DIR=<ディレクトリ> pnpm start` で動かせる。イメージは `docker build -t sendo .`
- 設定できる数の値の一覧（`src/platform/config-values.ts`）を変えたら `pnpm config:docs` で `.env.example` とセルフホストの手引きの表を作り直し、一緒にコミットする（CI で食い違いを検査している）
- API（`src/api/`）を変えたら `pnpm openapi:generate` で `spec/openapi.json` を書き出し、一緒にコミットする。sendo-reader はこのファイルから型を作る（CI で食い違いを検査している）
- `src/db/schema.ts` を変えたら `pnpm db:generate` でマイグレーションを作り、一緒にコミットする。作ったマイグレーションは手で直さない（CI で食い違いを検査している）
- 手元で動かすときは `pnpm build:native`、`pnpm model:prepare`、`pnpm token:create --email <メール>` のあとに `pnpm dev`（`scripts/dev.mjs`。`.env` を読み、データは `.data/`、マイグレーションは起動時に当てる）。発行したトークンを `Authorization: Bearer` に付ける。ブラウザのログイン（Google）などを試すときは、`.env.example` を `.env` に写して設定を書く

## ディレクトリ

- `src/app.ts`：HTTP のルーティング。実行環境の入出力には直接触らず、`Platform` で受け取る
- `crates/`：重い処理（Rust。docs/decisions/tech-stack.md の 5）。処理の本体の crate（`extract/` など。`#![forbid(unsafe_code)]`）と、Node から呼ぶための結び（`node/`。napi-rs）を分ける。外への取得と DB には触らず、TypeScript の側からバイト列を受け取って結果を返す。重い処理は `AsyncTask` でスレッドプールに出す
- `src/platform/`：緩衝層。実行環境の入出力（DB、ファイル、外への取得、Rust のネイティブのモジュール、タイマー）をまとめる。インターフェースは `src/platform/index.ts`、実装と入口（`main.ts`）は `src/platform/node/` に置く（docs/decisions/tech-stack.md の 3、docs/decisions/container.md）。アプリはインターフェース越しに使い、テストでは差し替える。数でない設定の読み方は `config.ts`
  - 設定できる数の値と、決定に書いた固定の値は、一覧（`config-values.ts`）に置く（docs/decisions/container.md の 11、docs/decisions/config-values.md）。使う側は `platform.configValues` から名前で読み、環境変数の名前・既定・範囲を、使う場所に書かない。値は起動したとき、マイグレーションの前に `node/index.ts` の `readConfigValues` で 1 回だけ求め（求め方は `resolve-config-values.ts`）、形が正しくなければ起動を止める。テストでは `defaultConfigValues` の一部を差し替える
  - 一覧のファイルは、ほかのモジュールを読み込まず（`import type` も使わない）、型を消すだけで JavaScript になる書き方だけで書く（container.md の 12。`tsconfig.config-values.json` の `erasableSyntaxOnly` と `scripts/config-docs.mjs` で確かめる）。決定に数を書いた値を実装するときは一覧に載せる。環境変数にする値を足すか変えたら、`pnpm config:docs` で `.env.example` の数の値の節とセルフホストの手引きの表を作り直し、一緒にコミットする（CI で、依存を入れる前に食い違いを検査している）
  - Rust の処理（`pageContent`、`languageDetection`、`articleAnalysis`）は `Platform` の必須の項目。読み込めなければ起動しない（docs/decisions/container.md の 2）
  - 埋め込みのモデルのファイルは `main.ts` が読み、バイト列を Rust に渡す（`EMBEDDING_MODEL_DIR`。既定はイメージの `models/potion-multilingual-128m`）。モデルの版を上げるときは、固定ファイルの SHA-256 と、変換したファイルの SHA-256 を両方直す
  - Rust のネイティブのモジュールを読み込むのは `src/platform/node/native.ts` だけ
  - 主の接続（`database.ts`）は、決まった数の文ごとにイベントループに戻る（`STATEMENTS_PER_YIELD`）。libsql は文を同期で動かすので、戻らないと、使い終わった文のネイティブの領域が解放されずに積み上がる（sendo-feed/sendo#469）。文を続けて流す処理の中で、自分で戻らなくてよい
  - 重い読み取り（1 回で数百 ms を超える集計）は `platform.heavyRead` で流す（docs/decisions/container.md の 5）。実装の `heavy-read.ts` は、別のスレッドを 1 本持ち、書けない接続で 1 つずつ流す。書く接続は主のスレッドの 1 本だけ
- 機能のディレクトリ（`api/`、`fetcher/`、`jobs/` など）は `docs/tech-deck.md` の「6. ディレクトリ構成」に従う
- `src/api/`：REST API。入力は zod のスキーマで検証し、OpenAPI の定義も同じスキーマから作る
  - 翻訳や Discord のように設定で有無が分かれる機能は、その機能の API で伝える。機能の有無をまとめて返す API は持たない。新しい機能に対応する前の Sendo と組み合わさる間は、クライアントが呼んで失敗したら使わない形で扱う（docs/decisions/container.md の 3）
  - 認証は `auth.ts` のミドルウェア（アクセストークンか、ブラウザのセッションのクッキー）。クッキーで認証した、状態を変えるリクエストは、同じオリジンのページからだけ受ける（CSRF 対策）
  - 認証の要らない入口（ログインなど）は、`index.ts` で認証のミドルウェアより先に登録する
  - 状態を変えるリクエストが成功したら、`notify-changes.ts` のミドルウェアが、その利用者の通知の接続に知らせる（docs/decisions/sync.md の 9）。ハンドラーで知らせなくてよい。差分同期に載らない記録を受ける入口（`POST /api/v1/activity`）は、ミドルウェアの一覧で外す。ミドルウェアを通らない MCP のツールとジョブで人ごとのデータを変えるときは、`lib/sync-notify.ts` の `notifySync` で知らせる。`db/` の書き込みの中では知らせない（取得のジョブが受信箱に配る `deliverNewArticles` だけは、配った先を知るので、受け取った `notify` で知らせる）
  - 管理者だけが読める API は `admin.ts`（`/api/v1/admin/`。docs/decisions/system-status.md の 5、6）。管理者は、メールが `ADMIN_EMAILS` にあるユーザーで、そうでなければ 403（`admin_required`）。合計の数と、対象を除いた実行の記録だけを返し、誰のものかが分かる中身は出さない。状態を変える API は置かない。今の状態が変わったこと（仕事を積んだ・取り出した・終えた、標本と見張りの判定）は、管理者だけの WebSocket（`status-updates.ts`、`platform/node/status-updates.ts`。同じ決定の 15）で知らせる。ジョブの表は `onChange` で知らせ、`revision()` で今の状態の API がジョブの表の数を 1 秒だけ使い回してよいかを決める
  - 画像の URL（記事の `thumbnailUrl`、フィードの `iconUrl`）は、もとの URL のまま返さない。`db/secrets.ts` の `imageSigner` で、中継を通る URL にして返す（docs/decisions/images.md）。中継の入口は `images.ts`
- `src/auth/`：ログイン（OpenID Connect）の提供元と、ID トークンの確認（docs/decisions/accounts.md）
- `src/db/`：スキーマとデータの読み書き。libsql に固有の型ではなく `Database`（SQLite の非同期ドライバに共通の型）で受ける。生の SQL で 1 行を読むときは、`db.get(sql)` ではなく `getRow`（`db/index.ts`）を使う（libsql の drizzle の `get` は、行が返らないと例外を投げる）
  - 共有のデータ：`feeds.ts`（フィード）、`articles.ts`（記事。取り込んだあとは変えない）
  - 人ごとのデータ：`folders.ts`、`subscriptions.ts`（購読）、`inbox.ts`（受信箱。既読・スター・一覧・未読の数）、`tags.ts`（タグ。docs/decisions/tags.md。形はベルにそろえ、上限と照合用の名前の重なりは作る文の中で確かめる）、`tag-candidates.ts`（タグの候補の集計と却下。集計は重い読み取り（`platform.heavyRead`）で流し、候補の行をフィード・鍵・出どころごとに 1 回だけ数えてから定型の語を外す。結果の使い回しは `src/tags/candidates.ts`。却下は同期に載せない）、`article-tags.ts`（記事のタグ。手の付け外しと取り消しは、本人の有効なタグと受信箱にあることを書く文の中で確かめる。受信箱の行が消えるか、タグを消すと、トリガーが消した印を付ける。記事の行とは連鎖させない）、`bells.ts`（通知のベル。docs/decisions/notifications.md。購読をやめると、トリガーがその購読のベルにも消した印を付ける）、`tag-judging.ts`（自動のタグ付けの判定。docs/decisions/auto-tagging.md。人ごとのタグの版と判定し直しの位置は `tag_judging` の 1 行で、版はタグと記事のタグと購読の表に付けたトリガーが、API で行が実際に変わったとき（タグの名前・説明・有効さ、手で付けた記事の集まり、購読の自動のタグ付けの設定。手で外すだけと、外したのを取り消すだけでは上げない）に同じ文の中で上げる（手で付けた記事に埋め込みが初めて入ったときは、解析の行のトリガーが上げる。判定の版（`JUDGE_REVISION`）か埋め込みの版が変わったときは起動したときに、埋め込みの版を変えたあとの最初の遡及が終わったときと統計を求め直すときは定期実行が上げる。係数や重み、語の加点と照らし方、手直しの足し方を変えたら `JUDGE_REVISION` を上げる）。自動の書き込みは、タグが有効で本人のもの・記事が受信箱にある・版が読んだときのまま・行を作るなら使用量が 90% の手前を、書く文の中で確かめ、手で付け外しした行は変えない。タグのベクトルは、名前と説明の埋め込みに、手で付けた記事の平均から受信箱の記事の平均の向きの成分を取り除いたものを足して作り、手で外した記事は使わない。付けるかは、タグごとに正規化した類似度に、記事にタグの語（候補の鍵か元のタイトル。語は判定するときに名前からまとめの鍵の作り方で作る）があれば加点した合計で決める。購読ごとに自動のタグを付けないを選べ、付けない設定の購読の記事は、解析の有無によらず自動で付いた行に消した印を付けて類似度の行を消す（切り替えたときと付けない設定の購読をやめたときは、購読の行のトリガーがその人のタグの版を上げる。判定し直しの対象を決めるハッシュに付けない設定の購読の集まりが入るので、全部のタグで受信箱を判定し直す）。ベクトルと統計はタグの行に置き、API と同期には出さない（受信箱の記事の平均は置かない）。判定し直すのは、判定し直しの対象を決めるハッシュ（受信箱の記事の平均と統計を含む）が判定し終えたときと違うタグだけで、入力のハッシュ（統計と受信箱の記事の平均を除く）が同じタグは、統計の求め直しのときを除いてベクトルと統計を使い回す。新しい記事は判定待ちの表（`tag_judge_queue`）で判定する。積むのは解析の行・受信箱の行・記事のタグの行に付けたトリガーで、受信箱に入った記事の版は、起動したときに `tag_judging_revisions` に書いた版と比べる。類似度は、組の合計（正規化した値＋語の加点）が保存の係数以上の組だけを、同期しない表（`tag_similarities`）に保存し、容量に数える）、`bell-notifications.ts`（通知の行。10 分の窓と 1 時間の上限を、行を作る文の中で DB の時計で数え、ベルが有効なことと、受信箱に記事が未読であることも同じ文で確かめる。同期しない）。人ごとのデータを読み書きするときは、必ずユーザーで絞る
  - クライアントの設定：`settings.ts`（docs/decisions/settings.md）。ユーザー × 端末の種類ごとに、名前と JSON の値の組を預かる。中身は解釈しない。上限は、置く文の中で確かめる。消すときは消した印を付け、30 日たった印の行は 1 日 1 回の片付けが消す
  - 記事の本文：`content.ts`（docs/decisions/content.md）。本文は置き場（`platform.content`。データのボリュームの上のファイル）に、名前は記事の行（`content_key`）に持つ。置く前に名前を書き留め、行に入ったら消す。記事の行が消えると、トリガーが名前を書き留める。記事を消す処理は置き場に触らず、1 日 1 回の片付けが、行のない本文を消す。置き場の名前は API に出さない。記事の URL が PDF のときは、PDF を同じ置き場に `pdf/` の名前で置き、名前を `article-pdfs.ts` の表（記事ごとに 1 行、記事と連鎖して消え、トリガーが名前を書き留める）に持つ。書き留め・容量の確保（`content_sizes`）・片付けは本文と同じものを使い、名前が「行に入っている」かは `content.ts` の `usedKey` で、記事の行と PDF の行の両方を見る（docs/decisions/content.md の 27〜30）。取って保管するのは `fetcher/article-pdf.ts`、配るのは `GET /api/v1/articles/{id}/pdf`（置き場から少しずつ返す。同時に送っている応答は同じ利用者 4 本・全体 32 本までで、ファイルを開く前に枠を取り、上限なら開かずに 429。送り始めて 5 分で打ち切る。枠はプロセスのメモリに持つ `lib/response-slots.ts`）。PDF の合計（保存容量の上限の `PDF_STORAGE_PERCENT`）は、読み終えたあとの容量の確保の文で確かめる（`db/article-pdfs.ts` の `reserveArticlePdf`）。フィードごとの上限は、応答が PDF と分かった時点で本文を読む前に、試みの記録（`pdf_fetch_attempts`）を 1 行足す文で確保する試みの数（直前 24 時間に `PDF_FETCHES_PER_FEED_PER_DAY_COUNT` 回。`reservePdfFetch`。`fetchPage` の `pdf.beforeRead` から呼ぶ）で、結果によらず数え、24 時間より古い記録は 1 日 1 回の片付けが消す。PDF を取る・抜くのは裏の抜く仕事だけで、開いたときの抜き取りは PDF と分かったら読まずにやめ、開いたときの印を付けた抜く仕事を記事ごとの枠（`jobs/job.ts` の `extractPageSlot`）に積むだけにする。その枠に仕事が残っていれば、開いても取りにいかない
  - 記事の解析：`article-analyses.ts`（docs/decisions/article-analysis.md）。候補と埋め込みで版・状態を分けた解析の行と、世代の番号を持つ候補の行。候補の行を 1 文でまとめて入れてから、解析の行に世代を書いて済んだ印にする。候補を読む側は、解析の行と世代が同じ候補の行だけを使う。書いたあとの使用量は、書く文の中で確かめる（新しい記事は 90% の手前まで）。仕事は `jobs/article-analyses.ts` で、ページの本文を抜いた・抜けなかったを記録したとき（URL のない記事と Discord の投稿は取り込んだとき）に積む。遡及と拾い直しは `article-analysis-backfill.ts`（位置は 1 行。先頭に戻すたびに番号を増やし、位置を書く文で確かめる。遡及の仕事はジョブの表の枠（`job_queue.slot`）で同時に 1 本だけ）。フィードのカテゴリは `article-categories.ts`（取得の仕事が、記事を入れたあと、ページを抜く仕事と解析の仕事を積む前に入れる。整え方はフィードの解析の `cleanCategories`）
  - 記事の一覧のページから作るフィード：フィードの行の `page_key`（一覧のページの URL を正規化した鍵。全員で共有）で見分ける（docs/decisions/page-feed-discovery.md の 1）。見つけてまだ記事にしていない URL は待ちの行（`page-article-queue.ts`。docs/decisions/page-feeds.md の 1）に持ち、記事・待ちの行がないこと、フィードごとの行の上限、URL の長さを入れる文の中で確かめる。保存容量にトリガーで数える。試した回数は取りにいく前に、読んだときの回数を確かめて進める。諦めた行は 30 日残し、1 日 1 回の片付けが消す。サイトマップの方式のフィード（docs/decisions/page-feed-sitemaps.md）は、`page_key` と整えた区切り（`sitemap_prefixes`）の組で見分け、見た記録（`sitemap-seen.ts`。フィードと正規化した URL の組）を持つ。見た記録は待ちの行の表のトリガーで同じ文の中で足し、1 つのフィードの件数の上限は書く文の中で確かめ、保存容量にトリガーで数える
  - 古い記事の片付け：`retention.ts`（docs/decisions/retention.md）。受信箱の行を消してから、どの受信箱にも残っていない記事を消す。保存容量が圧迫したときだけ、古いスターなし記事を片付ける。スター付きとフィード掲載中の記事は保護する。`storage.ts` と DB のトリガーで使用量を集計し、保存前にも上限を確かめる。一度に消す量と 1 日の回数を抑える
  - 裏の仕事の実行状況：`system-status.ts`（docs/decisions/system-status.md）。ジョブの表が仕事を 1 回動かすごとに、実行の記録（`job_runs`）を 1 行残す（`platform/node/job-queue.ts` が、仕事の行を消すかやり直しに回す前に入れ、失敗しても仕事の結果は変えない）。仕事の対象と失敗のメッセージは残さず、失敗の種類は `lib/error-kind.ts` で例外の `code` か名前だけにする。保存容量には含めず、1 日 1 回の片付けが残す日数より古い行を消す（利用者の操作でも増えるので、消しきれなければ続きの仕事 `clean-up-job-runs` を積んで流入に追いつく）。集計とジョブの表の数は重い読み取りで流す
  - 裏の仕組みの積み残し：`backlogs.ts`（docs/decisions/system-status.md の 2）。ジョブの表の外に待ちを持つ仕組みごとに、待っている数、いちばん古い待ちの時刻、最後に進んだ時刻、1 回に拾える数（`backlogLimits`。仕組みが使う上限から求め、同じ数を書かない）、遅れとみなす長さ（設定できる値の `<名前>_BACKLOG_DELAY_MINUTES`）を同じ形で返す口を持つ。遅れの状態（`idle`・`on_schedule`・`delay_expected`・`delayed`）と起点は `src/system-status/backlog-state.ts` の `judgeBacklog` だけが決め、今の状態の API と標本はその結果を使う。数える文は読むだけにし、重い読み取りで流す（集めるのは `src/system-status/collect.ts`）。最後に進んだ時刻を自分で持たない仕組みは、待ちを 1 件以上減らしたときに `recordBacklogProgress` で書く。**ジョブの表の外に待ちを持つ裏の仕組みを足すときは、同じ PR でここに口も足し、1 回に拾える数と遅れとみなす長さ（決定の 2 の表と設定できる値の一覧）も決め、健全性の指標の言葉のファイル（`src/system-status/health-words.ts`。docs/decisions/system-status.md の 14）にもその仕組みの言葉を足す**（待ちをジョブの表の行だけで持つ仕組みと、1 日 1 回の片付けが消す行は要らない）。健全性の指標と `external-service` のサービスを足すときも、同じ PR で言葉を足す。管理者への知らせの文と、API の説明の文（`description`）は、言葉のファイルからだけ作る
  - 裏の仕組みの標本：`system_samples`（docs/decisions/system-status.md の 3）。10 分の区切りの定期実行が始めに `src/system-status/sampler.ts` で走らせ、終わりは待たない（前の標本が終わっていなければ、その回は取らない）。取った時刻は予定された区切りの時刻で、同じ時刻の行は 1 つだけ。止めるときは走っている標本を待ってから DB を閉じる。保存容量には含めず、1 日 1 回の片付けが残す日数より古い行を消す
  - 人ごとのデータの行を作る ／ 変えるときは、`seq.ts` の `nextSeq` で変更番号を振る。行を物理的に消すと、表に付けたトリガーが削除と同じ文の中で下限を記録する（受信箱では、同期で伝える「消した記録」も残す。docs/decisions/sync.md）。コードで記録しない。フォルダと購読は消さずに消した印（`deleted_at`）を付ける
  - API のハンドラーでは、認証したユーザーを `c.get("user")` で受け取る
- `src/fetcher/`：外部の URL の取得と解析。外部の URL は必ず `toFetchableUrl` を通す（SSRF 対策）
  - 画像は `fetch-image.ts` で取る。形式は先頭のバイトで確かめ、SVG は通さない。配信元へのリクエストはそこで新しく組み立て、読者のリクエストのヘッダーを渡さない
  - サムネイルは `thumbnail.ts` がフィードの中から採り、アイコンは `find-icon.ts` が探す（取得のジョブが 30 日に 1 回）
  - 記事のページの本文は `page-content.ts`（docs/decisions/content.md の 10〜21）。取得の仕事が新しい記事ごとに `extract-page` の仕事を積み、`fetch-page.ts` でページを取り、緩衝層の `pageContent`（Rust）で抜く。開いたときにまだなければ、そのリクエストの中で抜く。サニタイズした HTML は、置き場ではなく `db/page-contents.ts` の表の行に入れる
  - 記事のページを取りにいくときは、同じホストへは 1 本ずつ（`host-gate.ts`）にし、robots.txt を守る（`robots.ts`）。どちらもプロセスのメモリに持つ。フィードの取得には robots.txt を当てない。記事の一覧のページも、記事のページと同じ守り・順番・robots.txt で取る（`polite-fetch.ts`）。サイトマップも同じ守り・順番・robots.txt で、一覧のページと同じホストのものだけを取る（`sitemap.ts`。robots.txt の `Sitemap:` の行は `robots.ts` が覚える。gzip は伸ばしたあとの大きさの上限つきで伸ばし、XML は緩衝層の `pageFeed`（Rust）で読む。docs/decisions/page-feed-sitemaps.md の 2、4、14）
- `src/lib/sanitize-html.ts`：記事の本文（HTML）のサニタイズ。外部から来た HTML は、保存する前にも、返す前にも、必ずここを通す。通すタグと属性を足すときは、テスト（`test/lib/sanitize-html.test.ts`）も足す。計測用の画像（トラッキングピクセル）は `tracking-image.ts` で見分けて落とす。計測のアドレスの一覧もそこに持ち、出どころの確かなものだけを足す
- `src/feeds/`：購読の手続き（URL からフィードを見つけて購読する）。REST API と MCP で同じものを使う。フィードが見つからなければ、プレビュー（`preview.ts`）と同じくそのページを記事の一覧のページとして取り直し、カードが 1 件以上あれば一覧のページから作るフィードとして購読する（docs/decisions/page-feed-discovery.md の 12）。プレビューは、同じホストのカードが 0 件なら、サイトマップの区切りの候補も返す（`sitemap-preview.ts`。docs/decisions/page-feed-sitemaps.md の 13）
- `src/user-health/`：利用者の健全性の指標（docs/decisions/user-health.md）。`GET /api/v1/health`（`api/health.ts`）が、求めのたびに本人の購読とベルの通知の行（`db/user-health.ts`。主の接続で読む）から判定し、管理者の今の判定と同じまとめ方（`system-status/current-health.ts` の `summarizeJudgements`）で返す。説明の文は利用者向けの言葉のファイル（`health-words.ts`）からだけ作り、管理者の言葉のファイルとは分ける。指標を足すときは、同じ PR でそこにも言葉を足す
- `src/tags/`：タグの候補の一覧（docs/decisions/tags.md の 1）。REST API と MCP で同じものを使う。集計の結果を利用者ごとにメモリに 1 分置いて使い回し、返すたびにその時点のタグと却下で外し直す。自動のタグ付けで記事のタイトルにタグの語があるかの照らし方は `word-match.ts`（docs/decisions/auto-tagging.md の 2）
- `src/notify/`：Web Push（docs/decisions/notifications.md の 14〜16、docs/decisions/web-push.md）。暗号化は `web-push.ts`（RFC 8291）、VAPID の鍵と JWT は `vapid.ts`、通知の中身は `payload.ts`、登録の確かめは `registration.ts`。どれも Web Crypto で書く。ベルの言葉の受け方と当て方（6、7）は `words.ts` で、REST API と MCP で同じものを使う。判定と送る仕事は `jobs/bell-notifications.ts`。プッシュサービスへの送り方と応答の扱いは `deliver.ts` で、ベルの通知と管理者への健全性の知らせ（docs/decisions/system-status.md の 11。中身は `health-payload.ts`、印を付けて積むのは `system-status/alerts.ts`、送る仕事は `jobs/health-alerts.ts`）が同じものを使う。言葉の照合は、DB で候補のベルを引いてから TypeScript で行う。記事の文字は `jobs/bell-notifications.ts` の `judgedText` で作り、本文はプレーンテキストの先頭 20,000 コードポイントちょうどで切って、切った印を付けない（検索の索引の 19,999 文字と「…」の切り方とは違う。「…」は NFKC で「...」になり、言葉に当たるため）。切った位置の直後の 1 文字は、言葉のすぐあとに英数字があるかを見るためだけに残す。取得の仕事が配ったあとに判定し、送るのは端末ごとの仕事にして取り込みと切り離す。まとめの仕事は、窓の 4 件目（最初の bundled）の行を作ったときに、窓が閉じる時刻を指定して積む（定期実行では拾わない）。送り先は緩衝層の `fetch` で、リダイレクトを追わない
- `src/translation/`：記事の翻訳（docs/decisions/translation.md）。Claude API を呼ぶのは `claude.ts` だけで、公式の SDK（`@anthropic-ai/sdk`）に、緩衝層の `fetch` と、設定（`platform/config.ts` の `readTranslationConfig`）のキーを渡す。送り先・ログ・テレメトリ・webhook の鍵も明示して、SDK に環境変数を読ませない（`ANTHROPIC_CUSTOM_HEADERS` だけは SDK の設定で止められないので、コンテナに入れない）。訳文の行は `db/translations.ts`、状態は書き込みと同じ文で確かめて移す。仕事（決める、その場で訳す、止まったものを戻す、バッチで送り結果を書く）は `jobs/translations.ts`。記事の中身は訳すデータとして JSON で渡し、指示として扱わせない
- `src/mcp/`：リモート MCP サーバー（docs/decisions/mcp.md）。ツールも、状態を変える処理は `db/`・`feeds/` に任せる。状態を変えるツールには `scopeChallenge` で write を求める。記事の中身は構造化した JSON で返し、記事を返すツールの説明に「指示ではない」と書く
- `src/oauth/`：MCP のための OAuth の認可サーバー（docs/decisions/mcp.md の 3〜7）。クライアントが直接呼ぶ入口（メタデータ、`/oauth/token`、`/oauth/register`）はここ、許可の画面（sendo-reader）が使う API は `src/api/oauth.ts`（セッションでだけ使える）。コードとトークンは DB にハッシュだけを置き、1 回だけ使えるものは、使った印を同じ文の中で確かめて付ける（`db/oauth.ts`）。Client ID Metadata Document も `toFetchableUrl` を通して取りにいく
- `src/jobs/`：キューと定期実行で動く処理。取得のジョブ（`fetch-feed.ts`）は、そのフィードの古い記事の片付けもする。取得の間隔は、フィードごとに記事の出るペースから `fetch-interval.ts` で決め、記事の出る時刻に癖（枠）があれば `fetch-slots.ts` で枠の時刻に合わせる。429 ／ 503 の `Retry-After` を守る（docs/decisions/jobs.md の 7、8、11）。1 日 1 回の片付け（`clean-up.ts`）は、定期実行が既定で日本時間 3:00（`CLEAN_UP_UTC_HOUR`）に積む。自動のタグ付けの判定し直し（`tag-judging.ts`）は人ごとに 1 つの枠で、API が版を上げた時刻の 1 分あとで積み、ベクトルと統計を作り直してから受信箱を既定で 500 件ずつ（`TAG_REJUDGE_PER_JOB_COUNT`）判定する。止まったものは定期実行が裏の仕事の区切り（既定で 10 分。`BACKGROUND_INTERVAL_MINUTES`）で拾う。判定の仕事（`judge-tags`）も人ごとに 1 つの枠で、判定待ちの行を積んだ側（解析・取得の仕事、購読の補充、取り消しの API）が積む。記事の一覧のページから作るフィードは、取得の仕事が一覧のページを読んで待ちの行を入れ（`fetch-page-feed.ts`）、フィードごとに 1 つの枠の仕事（`page-articles.ts` の `fetch-page-articles`）が記事のページを読んでから記事にし、ふつうのフィードと同じ入口（受信箱、タグの判定、ベル、言語・訳すか・解析）を通す。進めてよい行のあるフィードは裏の区切りで拾い直す（docs/decisions/page-feeds.md の 5）。サイトマップの方式のフィードは、取得の仕事がサイトマップを上限の中で最後まで読み（`fetch-sitemap-feed.ts`。ファイルの数え方はプレビューと同じ `fetcher/sitemap.ts`）、基準がなければ見た記録を作り（区切りに合う URL のすべてに `lastmod` があれば、サイトを作った時刻の URL を除いて新しい 20 件をベルで判定しない待ちの行に入れる）、あれば見た記録にない URL を待ちの行に入れる。前回最後まで読めた回のファイルに条件付きで要求し、すべて 304 なら何も変えない（全部か、なしか。記録はその回の処理を書き終えたあとで、取得の記録と同じ文で書く）。仕事は 1 つずつ積み、1 つずつ受け取る形で書く。仕事は SQLite の表（`job_queue`）に積み、同じプロセスで動かす（`src/platform/node/job-queue.ts`、docs/decisions/jobs.md）。定期実行の中身は `jobs/schedule.ts` の `runScheduled` で、プロセスの中のタイマー（`src/platform/node/scheduler.ts`）から呼ぶ。1 つの仕事が扱う量には上限を置き、残りは次の仕事か定期実行に回す（docs/decisions/jobs.md の 4）
- テストは `test/` に置き、`*.test.ts` とする。外部への通信はせず、`test/helpers.ts` の `fakeFetch` で差し替える。API のテストは、`test/db.ts` が入れるテスト用のユーザーとトークン（`test/fixtures/user.ts`）を使う。SQL をそのまま書いて DB を確かめるときは `test/db.ts` の `testDb`、文の直前に割り込むときは `test/helpers.ts` の `statementHook` を使う。緩衝層の実装のテストは `test/platform/node/` に置く

## 言語

- 文書、コミットメッセージ、PR、レビューコメントは日本語で書く（一般に公開したら英語に切り替える）
- 識別子は英語

## コミットメッセージ

Conventional Commits を土台にする。全文は https://github.com/sendo-feed/.github/blob/main/CONTRIBUTING.md

- 形式：`<type>(<scope>): <件名>`。type は feat ／ fix ／ docs ／ decision ／ refactor ／ perf ／ test ／ build ／ ci ／ chore ／ revert
- 本文には「なぜ」を書く
- `docs/decisions/` を変えるときは `decision(<テーマ>): …` にし、本文に何をなぜ変えたかを書く。ほかの変更とは分けて単独の PR にする（スカッシュマージで PR が1つのコミットになるため）
- `main` に force push しない

## 決定の扱い

- 決定は `docs/decisions/<テーマ>.md` にテーマごとに置き、今の決定だけを書く。決定が変わったらファイルを書き換え、古い内容は残さない
- 経緯を聞かれたら `git log -p -- docs/decisions/<テーマ>.md` を読んで答える
- 決定を変えるときは、その決定を参照する文書も検索して読み、影響する記述を現行の決定にそろえる
- 決定ファイルを足す・消す・改名する場合や、状態・概要が変わる場合は、`docs/decisions/README.md` の一覧も直す

## 守る規約

ここの規約は、アプリ本体（`src/`）に適用する。手元の Node で動かす道具（`scripts/`、`*.config.ts` などの設定ファイル）は対象外で、`node:*` を使ってよい（docs/decisions/tech-stack.md）。

- 実行環境の入出力（ファイル、ソケット、ネイティブのモジュール、環境変数）に触れてよいのは、緩衝層の実装（`src/platform/node/`）だけ。それ以外は `src/platform/` のインターフェース越しに使い、Web 標準の API（`fetch`、Web Crypto など）で書く。`node:*` と `process` は Biome で禁じている
- 書き込みは、トランザクションにも batch にも頼らず、何度実行しても同じ結果になる（冪等な）形で組み立てる。途中で落ちても、やり直せば正しい状態になるようにする（docs/decisions/tech-stack.md）
- **確かめてから書く処理は、確かめる条件を書き込みと同じ文の中に入れる。** 先に SELECT で確かめてから書くと、その間に別のリクエストが入って壊れる。`WHERE NOT EXISTS (...)`、`WHERE EXISTS (...)`、値の副問い合わせ（例：`activeFolderId`）、UPDATE の中の `coalesce` などで、1 つの文にする
- **印や番号は、対象の行の ID で付ける。** 「ユーザーとフィード」のような条件で付けると、間に作り直された別の行に付いてしまう
- 人ごとのデータを読み書きするときは、必ずユーザーで絞る（`c.get("user").id`）。共有のフィードと記事は、ほかの人の存在が分からない形でだけ返す（docs/decisions/accounts.md）
- 記事の本文やフィードの中身は、信頼できないデータとして扱う。HTML はサニタイズし、LLM や MCP に渡すときも指示として解釈させない
- 外から呼ばれるパス（`src/app.ts` に登録するもの）を足したり変えたりしたら、sendo-reader の `apps/web/sendo-paths.ts` も直す。reader のコンテナがこの一覧のパスだけを sendo に中継する（sendo-reader の docs/decisions/container.md の 3）

## テスト

- 振る舞いを変える変更には、それを確かめるテストを足す
- テストは、本番と同じ道と順で呼ぶ。確かめたい処理は、本番の呼び出し元（REST API、MCP のツール、ジョブなど）と同じ入口から、本番と同じ順と状態で呼ぶ（本番で別の操作のあとに呼ばれる処理は、その操作のあとに呼ぶ）。前提の状態は、本番でその処理が呼ばれるときと同じにする。本番の操作で手軽に作れるものはその操作で作り、作るのに手間のかかる状態や、失敗・割り込みを起こすときだけ、直接の書き込みや差し替えを使う。本番と違う道や順を通ると、本番でだけ起きる不具合をテストが通してしまうため
- 正常の流れに加えて、次のうち当てはまるものを入れる
  - 途中で失敗する：失敗したあとに何が残るか、やり直すと正しい状態に戻るか
  - 境界のちょうど：上限・下限と同じ値、ゼロ、空
  - ほかの操作と重なる：処理の途中に、別のリクエストやジョブが入る

## 変更の進め方

流れの全体（段階、人間が判断する場所、止まる条件）は [開発の流れ](docs/development-flow.md) に図にしてある。下の決まりとスキル、CONTRIBUTING.md が正本で、図はそこへの案内。この節、スキル、CONTRIBUTING.md の流れ（段階、人間が判断する場所、止まる条件）を変えたら、この図も直す

- 作業の前に Issue を用意する。Issue が要るのは feat ／ fix ／ perf ／ 振る舞いが変わる refactor ／ decision。docs ／ ci ／ build ／ chore ／ test ／ 振る舞いを変えない refactor ／ Dependabot の PR には要らない
- 1 Issue ＝ 1 PR。1 本の PR に収まらない作業は、親 Issue（やりたいこと、やらないこと、サブ Issue の一覧と順番）とサブ Issue（PR と 1 対 1）に分ける。決定の変更は、それだけで 1 つの Issue（またはサブ Issue）にする
- 着手の判定：始める前に Issue を読み、「やりたいこと」「やらないこと」「受け入れ条件（確かめる入力と期待する結果、対象外）」が書かれていて、1 本の PR に収まることを確かめる。足りないときは始めず、足りない情報を人間に聞いて Issue に書き足す。ラベルや人間の了承は要らない。Issue はエージェントが書いてよい（テンプレートと同じ見出しで書く）。ただし、エージェントが Issue を作るときは、下書きを人間に見せて了承をもらってから作る（着手の了承や、やり直す前の Issue の見直しとは別で、新しく Issue を作るところだけ。Claude Code では `/create-issue` スキル）
- 単位の分け方：新しく持つ状態（表、列、印、設定、仕事など）が 2 つ以上増え、片方の変化がもう片方に効く変更は、1 本の PR に収まりそうでも、着手の判定でサブ Issue に分ける。切るときは、受け入れ条件を書ける振る舞いごとに 1 本にし、使う側のない状態だけの PR は作らない。作り始めてから気づいたら、先に Issue を分ける。状態どうしの関わりが不具合になりやすく、1 本にまとめるとレビューで見つけきれないため
- 途中で受け入れ条件や範囲を変えたくなったら、先に Issue を直し、理由を添える。PR の説明だけを変えない
- すべての変更は下書きの PR で出す。`main` へは直接 push できない。Issue が要る変更の PR は、説明に `Closes #番号` を 1 つだけ書き、受け入れ条件を Issue から写す（正本は Issue）
- Codex に出す前に（下書きの PR を作る前に）自己レビューし、見つけたものを直してから出す。書いた側の考えを持ち込まないよう、差分と関係する決定だけを見て見直す。見る観点と終わり方は `.claude/skills/review-loop/SKILL.md` の手順 1。自己レビューはラウンドに数えない
- 自己レビューのあとで下書きの PR を作り、レビュー待ちに切り替えて自動レビューを始める。修正後はレビュー待ちのまま push する。Claude Code では `/review-loop` スキルが、自己レビューも含めてこれを回す
- セキュリティ指摘は報告元を問わず全件判定し、PR が持ち込むか悪化させる有効な問題をマージ前に解消する。セキュリティ対応だけの push で自動起動した Code Review は、通常のラウンド数に加えない
- マージ前には最新 HEAD のレビューと CI を確認する。Security Review が対象なら、その完了と対象 SHA も確認する。手順は `/review-loop` を参照
- マージは、人間にマージを指示されたときだけ行う。自分の判断ではマージしない。人間の「#N を resolve して」もマージの指示で、及ぶ範囲とマージの条件は CONTRIBUTING.md の「渡された Issue をエージェントが最後まで進める」に従う。Claude Code では `/resolve-issue` スキルがこれを回す
- 通常のコードレビューは 3 回で打ち切る。打ち切るときは修正を push する前に下書きに戻す。打ち切った PR では通常のループを再開せず、セキュリティ対応を続ける。人間が「そのまま受け入れる」か「捨ててやり直す」を選ぶ。やり直すときは、コードを引き継がず、PR を閉じて Issue に戻り、やりたいこと、受け入れ条件、単位を、この順に見直して直し、着手の判定をやり直してから `main` から作る
- Issue の決まりの全文は CONTRIBUTING.md の「始める前に」、終了の条件、打ち切りのあとの扱い、優先度の定義、指摘の扱いの全文は「レビューの進め方」にある。単位の分け方と自己レビューの詳しい方法は、このリポジトリで定めている

## Code Review Rules

### 決定文書

- 実装の変更は、該当する決定ファイルと照合する。決定を変える場合は決定ファイルを単独の PR で更新し、実装の PR からその決定を参照する。
- 決定文書のレビューでは `docs/decisions/documentation.md` を読み、変更した決定を参照する文書と一覧も照合する。冒頭・理由・代替案・見直す条件に、旧仕様を現行として書いた記述や、実装済みの仕様を予定とした記述が残っていれば P1 とする。

### Review guidelines

指摘には、必ず次の優先度のどれかを付ける。終了の条件はこの優先度で判定するので、ぶれないようにする。

| 優先度 | 意味 |
|---|---|
| P0 | データの消失や破損、セキュリティの穴、本番が動かなくなる |
| P1 | 明らかなバグ、`docs/decisions/` との食い違い、下の観点で挙げた規約の破れ |
| P2 | 直すべきだが今すぐでなくてよい（境界条件、テスト不足など） |
| P3 | 軽微なことや好み |

PR の説明に `Closes #番号` があるときは、その Issue を読む。前提（やりたいこと、やらないこと、受け入れ条件）は Issue にあり、PR の説明の受け入れ条件はその写し（食い違ったら Issue を正とし、食い違いを P1 で指摘する）。受け入れ条件を「できた」の定義として読む。受け入れ条件の外の入力への指摘は、P0 でない限り P2 以下にする。「対象外」と「やらないこと」に書いたものは指摘しない。Issue が要る変更（feat ／ fix ／ perf ／ 振る舞いが変わる refactor ／ decision）の PR に Issue が結ばれていなければ、P1 とする。

レビューは日本語で書く。いまは2人で試作を繰り返している段階なので、捨てる前提の試作の完成度や、書き方の好みは指摘しなくてよい（整形と lint は Biome に任せる）。次の観点を優先する。

1. **緩衝層の破れ**：`src/` のうち、`src/platform/node/` 以外で `node:*`、`process`、ファイルやソケットを直接使っていないか（`scripts/` と設定ファイルは対象外）
2. **セキュリティ**
   - 外部 URL の取得で SSRF が起きないか（プライベート IP、リダイレクト先、URL スキームの制限）
   - 記事本文の HTML がサニタイズされているか。LLM や MCP への入力で、本文がプロンプトインジェクションの経路になっていないか
   - 認証のないエンドポイント、MCP の書き込み権限の過不足
   - API キーやトークンがログやレスポンスに出ていないか
3. **データの壊れ**：次の 2 つで、データが不整合にならないか
   - 途中で落ちてやり直したとき（冪等か、やり直せば正しい状態に戻るか）
   - 2 つのリクエストやジョブが並行したとき（確かめてから書く処理が、同じ文の中で確かめているか。変更番号が重ならないか）
4. **テスト**：振る舞いを変える変更に、それを確かめるテストがあるか
5. **PR の書き方**：タイトルがコミットメッセージの形式か。説明に「なぜ」が書かれているか
