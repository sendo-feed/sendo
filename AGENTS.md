# sendo

Sendo のサーバー本体。REST API、MCP、フィードの取得ジョブを持つ。

このファイルは AI エージェント（Claude Code、Codex など）共通の指示。開発は主に Claude Code で行い、Codex はおもにレビューに使う。

## 最初に読むもの

- [決定の残し方](docs/decisions/documentation.md)。決定文書を編集・レビューする前に必ず読む
- [決定の一覧](docs/decisions/README.md)と作業に関係する決定。ほかの文書と食い違ったら、決定を正とする
- `docs/inception-deck.md`：プロダクトの目的と進め方
- `docs/tech-deck.md`：技術構成の全体像
- `docs/features.md`：作る機能の一覧（Phase 1〜3、MCP のツール）
- モジュールの決まりは、そのファイルの先頭のコメントにある。触る前に読む

## 開発コマンド

- `pnpm install`：依存を入れる
- `pnpm check`：型チェック、lint、決定への参照の検査（`scripts/check-decision-refs.mjs`。sendo-reader の決定への参照は、別のワークフロー `decision-refs.yml` で確かめる）、Rust の検査（`pnpm check:rust`：rustfmt、clippy、cargo test）、ネイティブのモジュールのビルド、テストをまとめて実行する。変更したら、コミットの前に必ず通す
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

- `src/app.ts`：HTTP のルーティング。実行環境の入出力は `Platform` で受け取る
- `crates/`：重い処理（Rust。docs/decisions/tech-stack.md の 5）。Node から呼ぶ結びは `crates/node/`（napi-rs）。読み込むのは `src/platform/node/native.ts` だけ
- `src/platform/`：緩衝層（docs/decisions/tech-stack.md の 3）。インターフェースは `src/platform/index.ts`、実装と入口は `src/platform/node/`。設定できる数の値と、決定に書いた固定の値は、一覧（`src/platform/config-values.ts`）に置き、使う側は `platform.configValues` から名前で読む。環境変数の名前・既定・範囲を、使う場所に書かない。一覧のファイルは、ほかのモジュールを読み込まず、型の取り除きで動く書き方だけで書く（docs/decisions/container.md の 12）。決定に数を書いた値を実装するときは一覧に載せ、環境変数にする値を足すか変えたら、`.env.example` とセルフホストの手引きの表を一覧から作り直す。ほかの項で環境変数にした値（片付けの時刻、1 つの仕事の件数、裏の仕事の区切り）に触れるときは、「既定で」と書く <!-- 決定で決めた文：docs/decisions/container.md の 11 -->
- `src/api/`：REST API（zod で検証し、OpenAPI も同じスキーマから作る）。入口は `src/api/index.ts`、認証は `src/api/auth.ts`。返す画像の URL は `imageSigner` で中継の URL にする
  - 状態を変えたら `src/api/notify-changes.ts` が知らせる。それを通らない MCP のツールとジョブで人ごとのデータを変えたら、`src/lib/sync-notify.ts` の `notifySync` で知らせる（docs/decisions/sync.md の 9）
- `src/auth/`：ログイン（OpenID Connect）と ID トークンの確認（docs/decisions/accounts.md）
- `src/db/`：スキーマ（`src/db/schema.ts`）とデータの読み書き。共有のデータ（フィード、記事）と人ごとのデータ。1 行を読むときは `getRow`、重い集計は `platform.heavyRead` で流す
  - 人ごとのデータの行を作る ／ 変えるときは、`src/db/seq.ts` の `nextSeq` で変更番号を振る（docs/decisions/sync.md）
- `src/system-status/`：裏の仕事の実行状況と健全性（docs/decisions/system-status.md）
  - ジョブの表の外に待ちを持つ裏の仕組みを足すときは、同じ PR で `src/db/backlogs.ts` に口を足し、1 回に拾える数と遅れとみなす長さを決め、`src/system-status/health-words.ts` に言葉を足す
  - 健全性の指標と `external-service` のサービスを足すときも、同じ PR で言葉を足す。管理者への知らせと API の説明の文は、言葉のファイルからだけ作る
- `src/user-health/`：利用者の健全性（docs/decisions/user-health.md）。指標を足すときは、同じ PR で `src/user-health/health-words.ts` にも言葉を足す
- `src/fetcher/`：外部の URL の取得と解析。外部の URL は必ず `toFetchableUrl` を通す（SSRF 対策）。記事や一覧のページは `src/fetcher/polite-fetch.ts` で取る
- `src/lib/sanitize-html.ts`：HTML のサニタイズ。外部から来た HTML は、保存する前にも、返す前にも、必ずここを通す
- `src/feeds/`：購読の手続き。REST API と MCP で同じものを使う
- `src/tags/`：タグの候補と、タイトルの語の照らし方（docs/decisions/tags.md、docs/decisions/auto-tagging.md）
- `src/notify/`：Web Push とベルの言葉（docs/decisions/notifications.md、docs/decisions/web-push.md）
- `src/translation/`：記事の翻訳（docs/decisions/translation.md）。Claude API を呼ぶのは `src/translation/claude.ts` だけ
- `src/mcp/`：リモート MCP サーバー（docs/decisions/mcp.md）
- `src/oauth/`：MCP のための OAuth の認可サーバー（docs/decisions/mcp.md の 3〜7）
- `src/jobs/`：キューと定期実行で動く処理（docs/decisions/jobs.md）。定期実行の中身は `src/jobs/schedule.ts`
- 機能のディレクトリは `docs/tech-deck.md` の「6. ディレクトリ構成」に従う
- `test/`：テスト（`*.test.ts`）。外部への通信はせず、`test/helpers.ts` の `fakeFetch` で差し替える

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

## AGENTS.md に書くもの

- AGENTS.md に書くのは、地図（1 項目 1〜2 行）と、モジュールをまたぐ規約だけにする
- モジュールの決まり（作り、守っていること、テストの道具）は、そのファイルの先頭のコメントに書く
- 機能を足しても、地図の 1 行で足りれば AGENTS.md を直さない
- モジュールの振る舞いを変えたら、そのファイルの先頭のコメントも直す
- 上限（`scripts/check-agents.mjs` の定数）を上げるときは、PR の説明に理由を書く。決定が書くと決めた文の項目は、印のコメントで 1 項目の上限から外す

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
2. **セキュリティ**：誰を攻撃者と見て、どこまで守るかは [攻撃者の想定](docs/decisions/security.md)に従い、指摘が守る範囲の内か外かもこの決定で判定する（優先度は上の表で付ける）
   - フィードやサイトを出す側が自由に決められるもの（中身、応答の速さと大きさ、出す記事の数）で、Sendo やほかのフィード・利用者の処理を止めたり壊したりできないか（docs/decisions/security.md の 2）
   - 許可した利用者が、ほかの人のデータを読めたり変えられたりしないか。資源を使い切る操作に、利用者ごとの大まかな上限があるか（docs/decisions/security.md の 3）
   - 受け入れた残りの危険（許可した利用者が、上限の中で意図して共有のインスタンスを重くすること。docs/decisions/security.md の 3）に当たるものは指摘しない。利用者ごとの上限がない、または上限を超えられるという指摘は、これに当たらない
   - 受け入れた残りの危険に当たる指摘を受けた側は、CONTRIBUTING.md の「セキュリティ指摘の扱い」どおり判定し、誤検知と同じく、docs/decisions/security.md の 3 を根拠に有効な問題でないと返信する。その指摘に P0・P1 が付いていれば、却下は CONTRIBUTING.md の「指摘の扱い」に従う（`/resolve-issue` で進めているときは、却下せずに止める）
   - 外部 URL の取得で SSRF が起きないか（プライベート IP、リダイレクト先、URL スキームの制限）
   - 記事本文の HTML がサニタイズされているか。LLM や MCP への入力で、本文がプロンプトインジェクションの経路になっていないか
   - 認証のないエンドポイント、MCP の書き込み権限の過不足
   - API キーやトークンがログやレスポンスに出ていないか
3. **データの壊れ**：次の 2 つで、データが不整合にならないか
   - 途中で落ちてやり直したとき（冪等か、やり直せば正しい状態に戻るか）
   - 2 つのリクエストやジョブが並行したとき（確かめてから書く処理が、同じ文の中で確かめているか。変更番号が重ならないか）
4. **テスト**：振る舞いを変える変更に、それを確かめるテストがあるか
5. **PR の書き方**：タイトルがコミットメッセージの形式か。説明に「なぜ」が書かれているか
