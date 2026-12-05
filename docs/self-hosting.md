# セルフホストの手引き

Sendo と sendo-reader を自分のサーバーで動かす人のための手引きです。設置、機能ごとの設定、更新、設定の一覧、運用をまとめています。手元で開発するときの動かし方は、[README の「手元で動かす」](../README.md#手元で動かす)にあります。

- [構成と必要なもの](#構成と必要なもの)
- [設置する](#設置する)
- [画面を使わず、API だけで動かす](#画面を使わずapi-だけで動かす)
- [更新する](#更新する)
- [設定の一覧](#設定の一覧)
- [ブラウザでログインする（Google）](#ブラウザでログインするgoogle)
- [Discord のチャンネルを購読する](#discord-のチャンネルを購読する)
- [記事を日本語に訳す（Claude API）](#記事を日本語に訳すclaude-api)
- [ベルの通知を端末に送る（Web Push）](#ベルの通知を端末に送るweb-push)
- [AI エージェントから OAuth でつなぐ（MCP）](#ai-エージェントから-oauth-でつなぐmcp)
- [記事の中の X の投稿（任意）](#記事の中の-x-の投稿任意)
- [運用](#運用)

## 構成と必要なもの

Sendo は、自分のサーバー（手元の PC、自宅のサーバー、VPS など）で、Docker で動かします（[決定](decisions/container.md)）。上流の CI が作ったイメージ（`ghcr.io/sendo-feed/sendo` と、画面の `ghcr.io/sendo-feed/sendo-reader`）を、Docker Compose で並べて動かすので、fork もビルドも要りません（[決定](decisions/container.md)の 7、10）。データ（SQLite のファイルと記事の本文）は、ボリュームの `/data` に置きます。動かすサーバーのメモリは 3GB 以上にしてください（記事の解析の埋め込みのモデルを読み込み、外へ取りにいく仕事と記事の本文の抜き出しにもメモリを使うので、sendo のコンテナは見積もりで最大 2.3GiB ほどを使います。[決定](decisions/container.md)の 2）。

外に出すのは sendo-reader のコンテナだけです。sendo-reader が画面を返し、Sendo のパス（`/api`、`/mcp`、OAuth、`/healthz` など）を、compose の中の Sendo（`http://sendo:8787`）に中継します。Sendo の通知（WebSocket の `/api/v1/sync/updates` と、管理者の System の画面が使う `/api/v1/admin/status/updates`）も中継します。外からは sendo-reader のオリジン 1 つに見えるので、公式 Reader、REST API、MCP は同じオリジンを使います（[sendo-reader の決定](https://github.com/sendo-feed/sendo-reader/blob/main/docs/decisions/container.md)）。

- Sendo の `PUBLIC_URL` と `READER_URL` には、どちらも sendo-reader のオリジン（例：`https://reader.example.com`）を入れます。Google のリダイレクト URI、REST API と MCP の URL も、このオリジンにします
- TLS は、手前に置くリバースプロキシ（Caddy など）や Cloudflare Tunnel で終えます。sendo-reader のコンテナは HTTP（既定はポート 8080）だけを受けます
- sendo-reader は、Sendo のヘルスチェックが通ってから始まります

## 設置する

1. [compose.yaml](../compose.yaml) と [.env.example](../.env.example) を、置き場にするディレクトリに写す。`.env.example` は `.env` という名前にして、設定を書く
   - `PUBLIC_URL` と `READER_URL`：どちらも、外から開く sendo-reader のオリジン（例：`https://reader.example.com`）。`PUBLIC_URL` は欠かせません。ないと、ブラウザのログインの戻り先が合いません。2 つとも入れると、OAuth（[AI エージェントから OAuth でつなぐ](#ai-エージェントから-oauth-でつなぐmcp)）も使えます
   - `ALLOWED_EMAILS`、`GOOGLE_CLIENT_ID`、`GOOGLE_CLIENT_SECRET`：ブラウザでログインするとき（[ブラウザでログインする](#ブラウザでログインするgoogle)）。Google の「承認済みのリダイレクト URI」には `https://reader.example.com/api/v1/auth/google/callback` を入れる
2. 手前にリバースプロキシ（Caddy など）か Cloudflare Tunnel を置いて TLS を終え、sendo-reader のコンテナ（`127.0.0.1:8080`）に向ける
   - 更新の知らせ（`/api/v1/sync/updates`）と、管理者の画面への今の状態の知らせ（`/api/v1/admin/status/updates`）は WebSocket を使うので、手前のプロキシが `Upgrade` を通す必要があります（[決定](decisions/sync.md)の 9、[決定](decisions/system-status.md)の 15）。Caddy（`reverse_proxy`）と Cloudflare Tunnel は、何も足さずに通します
   - nginx などでは、HTTP/1.1 で中継し、`Upgrade` と `Connection` のヘッダーを渡す設定が要ります

     ```nginx
     location = /api/v1/sync/updates {
         proxy_pass http://127.0.0.1:8080;
         proxy_http_version 1.1;
         proxy_set_header Upgrade $http_upgrade;
         proxy_set_header Connection "upgrade";
         proxy_set_header Host $host;
     }

     location = /api/v1/admin/status/updates {
         proxy_pass http://127.0.0.1:8080;
         proxy_http_version 1.1;
         proxy_set_header Upgrade $http_upgrade;
         proxy_set_header Connection "upgrade";
         proxy_set_header Host $host;
     }
     ```

   - 通さなくても、定期の同期（System の画面は定期の読み直し）だけで動きます。壊れはしませんが、別の端末や取得での変更や、裏の仕事の動きが、開いている画面にすぐには反映されません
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

記事の中で X の公式ウィジェットを表示するときは、[記事の中の X の投稿（任意）](#記事の中の-x-の投稿任意)の設定も行います。

## 画面を使わず、API だけで動かす

画面を使わず、REST API や MCP だけで使うときは、`compose.yaml` の `reader` を消して Sendo のポートを出し（`compose.yaml` のコメント）、`PUBLIC_URL` を Sendo のオリジンにします。`READER_URL` は空にします（OAuth は使えず、MCP 用のトークンでつなぎます）。

## 更新する

上流の更新は、次で取り込みます。Sendo と sendo-reader が一緒に新しくなります。マイグレーションは、起動するときに当たります。

```sh
docker compose pull && docker compose up -d
```

[数の値](#数の値)の書き方が正しくないか範囲の外だと、新しい版は起動しません。前の版で動いていても、次の値では起動しなくなります。

- `FETCH_INTERVAL_MINUTES`、`JOB_RUN_RETENTION_DAYS`、`SYSTEM_SAMPLE_RETENTION_DAYS`、`TRANSLATION_LONG_THRESHOLD_CHARS` の誤り（前の版では、ログに出して既定で動いていました）
- `FETCH_INTERVAL_MINUTES` が 10080（7 日）を超える値、`STORAGE_LIMIT_MIB` が 16777216（16 TiB）を超える値（前の版には、この最大がありませんでした）

更新したあとに sendo が起動しないときは、ログ（`docker compose logs sendo`）に出た名前と範囲のとおりに `.env` を直し、もう一度 `docker compose up -d` を実行します。自動の更新の例を使っていて「戻した」と知らせが来たときも、同じくログを見て直します（直すまで、新しい版には上がりません）。

自動で追いつかせたいときは、更新のスクリプトの例（[examples/auto-update](../examples/auto-update/README.md)）を cron などで動かします。上流の `main` の最新のコミットで CI が通っているときだけ、sendo を上げる前にデータのバックアップを取り、sendo のあとに sendo-reader を上げます。新しい sendo が healthy にならなければ、前のイメージとバックアップに戻します（[決定](decisions/container.md)の 13）。使うときは、手で `docker compose pull` しないでください。

記事の中の X の投稿の隔離フレームを、前の名前（`X_EMBED_ORIGIN`）で設定しているときは、新しい sendo-reader では名前の書き換えが要ります。書き換えないと、X の投稿は引用と「Open on X」のリンクで出ます（[前の名前から書き換える](#前の名前x_embed_originから書き換える)）。

## 設定の一覧

設定（`.env`）を変えたら、`docker compose up -d` でコンテナを作り直すと効きます。入れなければ、既定で動きます。

### Sendo のコンテナ

数の値（間隔、保存容量、残す日数など）は、この表の下の[数の値](#数の値)の表にあります。

| 名前 | 既定 | 中身 |
|---|---|---|
| `PUBLIC_URL`、`READER_URL` | なし | 外から呼ぶときのオリジンと、sendo-reader のオリジン。[AI エージェントから OAuth でつなぐ](#ai-エージェントから-oauth-でつなぐmcp) |
| `ALLOWED_EMAILS`、`GOOGLE_CLIENT_ID`、`GOOGLE_CLIENT_SECRET` | なし | ブラウザのログイン。[ブラウザでログインする](#ブラウザでログインするgoogle) |
| `ADMIN_EMAILS` | なし | 管理者のメール（カンマか空白で区切る）。管理者だけが裏の仕事の実行状況を読める。[裏の仕事の実行状況](#裏の仕事の実行状況) |
| `DISCORD_CLIENT_ID`、`DISCORD_CLIENT_SECRET`、`DISCORD_BOT_TOKEN` | なし | Discord の購読。[Discord のチャンネルを購読する](#discord-のチャンネルを購読する) |
| `VAPID_SUBJECT` | なし | Web Push（ベルの通知を端末に送る）の送り手の連絡先。`mailto:` か `https:` の URL で、VAPID の `sub` に入れる。`READER_URL` とそろわないと、Web Push は使えない（[決定](decisions/web-push.md)の 2、3）。[ベルの通知を端末に送る](#ベルの通知を端末に送るweb-push) |
| `ANTHROPIC_API_KEY` | なし | Claude API のキー。入れると、日本語以外の記事を Claude API で日本語に訳す。空なら翻訳は動かず、記事を外へ送らない。[記事を日本語に訳す](#記事を日本語に訳すclaude-api) |
| `TRANSLATION_MODEL` | `sonnet` | 通常の段階（その場の翻訳と、送る本文が閾値より短い自動の翻訳）のモデル。系列の名前（`sonnet` ／ `haiku` ／ `opus`。Models API でその系列の最新を選び、1 日 1 回選び直す）か、`claude-` で始まるモデルの ID（固定する）。[モデルと思考量](#モデルと思考量) |
| `TRANSLATION_EFFORT` | `medium` | 通常の段階の思考量（`low` ／ `medium` ／ `high` ／ `xhigh` ／ `max`） |
| `TRANSLATION_LONG_MODEL` | `haiku` | 長文の段階（送る本文が閾値以上の自動の翻訳）のモデル。書き方は `TRANSLATION_MODEL` と同じ |
| `TRANSLATION_LONG_EFFORT` | `low` | 長文の段階の思考量 |
| `RETRANSLATION_MODEL` | `opus` | 品質優先の段階（訳し直し）のモデル。書き方は `TRANSLATION_MODEL` と同じ |
| `RETRANSLATION_EFFORT` | `medium` | 品質優先の段階の思考量 |

#### 数の値

数の値は、どれも整数で書きます。空なら既定で動きます。形が正しくないか範囲の外なら、エラーをログに出して起動しません（[決定](decisions/container.md)の 11）。直してから、もう一度 `docker compose up -d` を実行します。

<!-- 数の値の表（ここから）。src/platform/config-values.ts から `node scripts/config-docs.mjs` で作る。手で直さない -->
| 名前 | 既定 | 範囲 | 中身 | 既定の理由と変えるとき |
|---|---|---|---|---|
| `FETCH_INTERVAL_MINUTES` | 30 | 10〜10080 分 | フィードを定期取得する間隔の下限。[決定](decisions/jobs.md)の 6 | 理由：記事の多いフィードでも、新しい記事に気づくまで平均 15 分で済み、相手への取得は 1 フィード 1 日 48 回まで。静かなフィードは、記事の出るペースに合わせて自動で 1 日まで延びる。変えるとき：相手への取得を減らしたい、または速く気づかなくてよいときは延ばす。新しい記事に早く気づきたいときは縮める（10 分より短くはできない）。最大の 7 日は、取得に失敗し続けるフィードの間隔と同じ |
| `FEED_LEASE_ROUNDS_PER_SCHEDULE_COUNT` | 20 | 1〜100 回 | 1 回の定期実行で、取得の時期が来たフィードを借りる回数（1 回に 90 フィードまで）。[決定](decisions/jobs.md)の 4 | 理由：1 回の定期実行で 1,800 フィードまで積め、数人で使う規模なら、時期の来たフィードを一度に積み終わる。変えるとき：購読するフィードが数千を超え、時期の来たフィードが次の定期実行に持ち越されるときは増やす |
| `BACKGROUND_INTERVAL_MINUTES` | 10 | 5〜60 分（5 刻み） | 記事の言語の判定、検索の索引、記事の解析の拾い直し、止まったタグの判定し直しを拾う区切り。[決定](decisions/jobs.md)の 12 | 理由：新しい記事は前の処理が終わったら積む（連鎖）ので、区切りは取りこぼしを拾う役と検索の索引だけ。取得の時刻とは関係がなく、5 分の定期実行ごとに動かすと回数が増えるだけ。変えるとき：遅いサーバーで裏の仕事を減らしたいときは延ばす。記事が多く、検索の索引が追いつかないときは縮める。定期実行（5 分）の区切りに合わせるので、5 の倍数だけ。裏の仕組みの標本は、この値によらず 10 分ごと。延ばしたら、裏の区切りで拾う仕組みの遅れとみなす長さ（*_BACKLOG_DELAY_MINUTES）も合わせて延ばす |
| `CLEAN_UP_UTC_HOUR` | 18 | 0〜23 時（UTC） | 1 日 1 回の片付けを積む時刻（UTC の時）。[決定](decisions/jobs.md)の 12 | 理由：日本時間の 3:00 で、日本の利用者が使っていない時間に、消す・数える重い書き込みをまとめる。変えるとき：ほかの時間帯で使うときは、その地域の夜中の時刻にする |
| `OPML_IMPORT_PER_JOB_COUNT` | 10 | 1〜50 件 | OPML の取り込みで、1 つの仕事に入れるフィードの数。[決定](decisions/jobs.md)の 4 | 理由：1 件ずつ別のフォルダに入れる最悪の場合でも、1 つの仕事が数十の文で終わり、API の書き込みを長く待たせない。変えるとき：数千件の OPML を早く取り込みたく、CPU に余裕があるときは増やす |
| `FEED_CONTENT_PER_JOB_COUNT` | 30 | 1〜100 件 | 1 回の取得で本文を置く、新しい記事の数（超えた分は本文なしで取り込む）。[決定](decisions/content.md)の 4 | 理由：1 回の取得で何十件も出るフィードでも、本文を置く書き込みで 1 つの仕事を長くしない。ふつうのフィードの 1 回の新しい記事は 30 件に収まる。変えるとき：一度に多くの記事を出すフィードで、本文なしの記事が多いときは増やす |
| `PDF_MAX_MIB` | 20 | 1〜100 MiB | 記事の URL が PDF のときに、取って保管する PDF 1 つの大きさの上限（超えた PDF は保管せず、元の URL へのリンクだけにする）。[決定](decisions/content.md)の 27 | 理由：ふつうの資料の PDF が収まる。取ってから文字を抜くまでメモリに持つ PDF の本体は、外の仕事の予算（FETCH_JOBS_MEMORY_MIB）の中に入り、記事のページの仕事の量（ページと本文の画像の 28MiB）を超えないので、既定では記事の中身の仕事の重なり方を変えない（文字を抜く子のプロセスの分は、Rust の作業の領域として別）。変えるとき：大きな PDF の記事が多く、リンクだけになるのが困るときは増やす。ディスクが小さいときは減らす。28 より大きくすると、記事の中身の仕事 1 本が確保する量がこの値になり、同じ予算で重なる本数が減る。予算より大きくはできないので、予算（FETCH_JOBS_MEMORY_MIB）より大きくしたいときは、予算も増やす |
| `PDF_STORAGE_PERCENT` | 25 | 1〜100 % | 保管した PDF の合計の上限。保存容量の上限（STORAGE_LIMIT_MIB）に対する割合。超える PDF は保管せず、元の URL へのリンクだけにする。[決定](decisions/content.md)の 28 | 理由：フィードを出す側が PDF の記事を大量に出しても、保存容量の 4 分の 3 を、PDF でない記事と本文のために残す。変えるとき：PDF の記事を多く読み、リンクだけになるのが困るときは増やす（PDF は記事と一緒にしか消えないので、届くと、記事が片付けられるまで新しい PDF はリンクだけになる）。PDF でない記事の保管を優先したいときは減らす |
| `PDF_FETCHES_PER_FEED_PER_DAY_COUNT` | 20 | 1〜200 回 | 1 つのフィードが、直前の 24 時間（UTC の 1 日ではない）に PDF を読みにいける回数。応答が PDF と分かった時点で、本文を読む前に 1 回分を確保し、そのあとの結果（保管した、時間切れ、大きさの上限を超えたなど）によらず数える。確保できなければ本文を読まず、元の URL へのリンクだけにする。記事の一覧のページとサイトマップから作るフィードでは、一時的な失敗としてやり直す。[決定](decisions/content.md)の 27 | 理由：IR の資料のように PDF を出すフィードの 1 日の数が収まる。1 つのフィードが PDF の本文を読んで外の仕事の予算を持ち続けられる長さを、1 日に 20 回 × PDF の時間の上限（60 秒）で 20 分ほどに抑え、1 日に保管する量も、既定の大きさの上限（20MiB）で 400MiB ほどに抑える。変えるとき：1 日に多くの PDF を出すフィードや、時間切れで試みを使い切るフィードで、リンクだけになるのが困るときや、記事の一覧のページとサイトマップから作るフィードで、見出しのない PDF の行が記事にならないのが困るときは増やす（増やすと、1 つのフィードが予算を持ち続けられる長さも延びる） |
| `STORAGE_LIMIT_MIB` | 10240 | 16〜16777216 MiB | 記事と本文の保存容量。[決定](decisions/retention.md)の 1 | 理由：数人で使い、数年分の記事を残せる大きさで、数十 GB のディスクの VPS でも、WAL と更新のときのバックアップ 1 組を合わせて収まる。変えるとき：ディスクに余裕があり、古い記事を長く残したいときは増やす。ディスクが小さいときは減らし、WAL とバックアップの分の空きを残す。誤った値では起動しない |
| `FEED_STORAGE_PERCENT` | 5 | 1〜100 % | 1 つのフィードが使ってよい保存容量の予算。保存容量の上限（STORAGE_LIMIT_MIB）に対する割合。フィードの使用量が予算の 90% 以上になったら、80% を目指してそのフィードの古い記事から片付ける。[決定](decisions/retention.md)の 8 | 理由：フィードを出す側が記事を大量に出しても、1 つのフィードが使えるのは保存容量の 20 分の 1 まで。既定の 10 GiB で 512 MiB になる。変えるとき：購読するフィードが少なく、1 つのフィードの古い記事を長く残したいときは増やす。1 つのフィードに容量を寄せさせたくないときは減らす。減らすと、予算を超えたフィードごとに 1 日 STORAGE_EVICTION_PER_JOB_COUNT × 10 件まで消える。減らしすぎると、フィードに載っている記事だけで予算が埋まり（スター付きの記事は予算に数えない）、そのフィードの新しい記事を保存できなくなる。予算が本文（256KB）や PDF（PDF_MAX_MIB）1 つより小さいと、それらはそのフィードには保存できない |
| `STORAGE_EVICTION_PER_JOB_COUNT` | 100 | 1〜500 件 | 容量が圧迫したときに、1 つの仕事で消す記事の数（仕事は UTC の 1 日に 10 回まで）。[決定](decisions/retention.md)の 4 | 理由：1 日に消すのは 1,000 件まで。容量を誤って小さくしても、1 日で大量には消えない。変えるとき：取り込む量が多く、1 日に消せる量が追いつかないときは増やす。増やすと、容量を誤って小さくしたときに 1 日に消える量も増える（最大の 500 で 1 日 5,000 件）。増やすときは、消した記事の分だけ増える本文の書き留めと削除記録を消せるよう、CLEAN_UP_ROWS_PER_STATEMENT_COUNT も合わせて増やす |
| `STORAGE_MEASUREMENT_PER_JOB_COUNT` | 30 | 1〜100 件 | 使用量を数え直すときに、1 つの仕事で数える本文の数。[決定](decisions/retention.md)の 2 | 理由：本文のファイルを読む数を抑え、1 つの仕事を短くする。変えるとき：本文が多く、数え直しが長くかかるときは増やす |
| `CLEAN_UP_ROWS_PER_STATEMENT_COUNT` | 500 | 100〜5000 行 | 1 日 1 回の片付けで、1 つの文で消す行の数。[決定](decisions/jobs.md)の 4 | 理由：1 つの文が書き込みの錠を持つ時間を短くし、片付けの間も API の書き込みを待たせない。変えるとき：利用者が多いか、容量の片付けで消す記事を増やして、消す記録が 1 日で消しきれないときは増やす。片付けは種類ごとに 1 日に数回の文しか流さないので、本文の書き留めは 1 日にこの値の 2 倍、削除記録は 3 倍までしか消えない。遅いディスクで、片付けの間に API が遅れるときは減らす |
| `LANGUAGE_DETECTION_PER_JOB_COUNT` | 10 | 1〜40 件 | 記事の言語の判定で、1 つの仕事が判定する数（拾う仕事は記事 × 入力元の組で、記事を指定した仕事は記事で数える。記事を指定した、訳すかどうかを決める仕事も同じ数で分ける）。[決定](decisions/article-language.md)の 5 | 理由：判定は Rust で 1 件数 ms〜数十 ms で、10 件なら 1 つの仕事が短く終わる。変えるとき：記事が多く、判定が追いつかないときは増やす |
| `ARTICLE_ANALYSIS_PER_JOB_COUNT` | 100 | 1〜500 件 | 新しい記事の解析と、拾い直しで、1 つの仕事に入れる記事の数。[決定](decisions/article-analysis.md)の 1、2 | 理由：遡及と同じく 100 件で、埋め込みの計算と書き込みが 1 秒ほどで終わる。変えるとき：遅いサーバーで 1 つの仕事が長いときは減らす |
| `ANALYSIS_BACKFILL_PER_JOB_COUNT` | 100 | 1〜1000 件 | 記事の解析の遡及で、1 つの仕事が解析する記事の数（解析済みの記事は数えない）。[決定](decisions/article-analysis.md)の 2 | 理由：1 つの仕事が 1 秒ほどで終わり、仕事のあいだに API の書き込みが入れる。たどる数は、解析済みの記事が続いても 1 つの仕事が長くならないための上限。変えるとき：記事が多く、遡及を早く終えたいときは増やす。遅いサーバーで、遡及の間に API が遅れるときは減らす |
| `ANALYSIS_BACKFILL_SCAN_PER_JOB_COUNT` | 1000 | 1〜10000 件 | 記事の解析の遡及で、1 つの仕事がたどる記事の数。[決定](decisions/article-analysis.md)の 2 | 理由：1 つの仕事が 1 秒ほどで終わり、仕事のあいだに API の書き込みが入れる。たどる数は、解析済みの記事が続いても 1 つの仕事が長くならないための上限。変えるとき：記事が多く、遡及を早く終えたいときは増やす。遅いサーバーで、遡及の間に API が遅れるときは減らす |
| `ANALYSIS_REPICK_PER_SCHEDULE_COUNT` | 1000 | 1〜10000 件 | 記事の解析の拾い直しで、1 回の区切りに拾う記事の数。[決定](decisions/article-analysis.md)の 2 | 理由：取り込んで 1 日以内に解析を待つ記事は、ふつう数十件で、1,000 件なら区切り 1 回で拾い終わる。変えるとき：1 日に取り込む記事が数万件で、拾い直しが追いつかないときは増やす |
| `PAGE_ARTICLE_REPICK_PER_SCHEDULE_COUNT` | 200 | 1〜2000 件 | 記事の一覧のページで見つけた URL のうち、次に試す時刻を過ぎたものがあるフィードを、1 回の裏の区切りで拾い直して仕事を積む数。[決定](decisions/page-feeds.md)の 5 | 理由：見つけたときに仕事を積むので、拾い直すのは積めなかった仕事とやり直しだけ。数人で使う規模なら、1 回の区切りで拾い終わる。変えるとき：一覧のページのフィードを数百購読し、拾い直しが区切りを越えて残るときは増やす |
| `PAGE_FEED_FETCH_INTERVAL_MINUTES` | 60 | 30〜10080 分 | 記事の一覧のページから作るフィードを取りにいく間隔の下限。FETCH_INTERVAL_MINUTES より短ければ、そちらを使う。[決定](decisions/page-feed-discovery.md)の 8 | 理由：一覧のページはフィードより重く、サイトが機械に読ませるために出したものではない。1 時間おきなら、新しい記事に気づくまで平均 30 分で済み、相手への取得は 1 日 24 回まで。変えるとき：相手への取得を減らしたいときは延ばす。新しい記事に早く気づきたいときは縮める（30 分より短くはしない） |
| `PAGE_FEED_NEW_PER_FETCH_COUNT` | 50 | 1〜200 件 | 記事の一覧のページを 1 回読んだときに、待ちの行に入れる新しい URL の数。超えた分は次の取得で入れる。[決定](decisions/page-feed-discovery.md)の 5 | 理由：調べた一覧のページは 7〜42 件で、50 件なら購読したときの一覧をふつうは一度に入れられる。待ちの行は、フィードごとの仕事が 10 件ずつ進める。変えるとき：一度に多くの記事を出す一覧のページで、新しい記事が次の取得まで待たされるときは増やす |
| `FETCH_JOBS_MEMORY_MIB` | 256 | 134〜1048576 MiB | 外へ取りにいく仕事が、取ってきた応答の本体を持つためのメモリの予算。仕事ごとに持ちうる最大の量を確保し、収まる分だけ重ねて動かす。[決定](decisions/jobs.md)の 2 | 理由：ふつうのフィードの取得なら 25 本ほど、記事の中身の仕事なら 9 本ほど（フィードの取得に待ちがあり、その取り分を残すときは 6 本ほど）が重なる。常駐、Rust の作業の領域 1 つ分、開いたときの抜き取りの分と足しても、3GB のサーバーに OS と reader の分が残る（container.md の 2）。変えるとき：遅い相手が多く、外の仕事が予算を待って取得や記事の本文が遅れるときに、コンテナのメモリの割り当てに余裕があれば増やす。目安は、割り当てから、sendo の常駐の約 1.2GiB、Rust の作業の領域 1 つ分の 400MiB、開いたときの抜き取りの分（1 つにつき約 430MiB）、reader と OS の分を引いた残りの半分まで。メモリが小さいときは減らす（最小の 134 は、PDF_MAX_MIB の最大の PDF を持つ仕事が、相手の区分の取り分を残しても 1 本動ける量。減らすと、フィードの取得と記事の中身の仕事が重なる本数が減る） |
| `SEARCH_INDEX_PER_JOB_COUNT` | 50 | 1〜500 件 | 検索の索引の仕事が、1 つで索引する記事の数。待ちが残れば続きの仕事を積む。[決定](decisions/article-search.md)の 3 | 理由：索引の書き込みは重いので、1 つの仕事を短くし、仕事のあいだに取得や API の書き込みが入れるようにする。新しい記事は連鎖と続きの仕事で流しきるので、流す速さはこの数ではなく処理の速さで決まる。本番では 10 分に 10 件を超える流入の時間帯があり、全文を抜いた記事は索引を 2 回書くが、50 件の仕事を続けて流せば、待ちは遅れとみなす長さ（20 分）の中に収まる。変えるとき：遅いサーバーで 1 つの仕事が長く、取得や API が待たされるときは減らす。仕事の数を減らしたいときは増やす |
| `SEARCH_INDEX_BACKFILL_PER_SCHEDULE_COUNT` | 100 | 1〜10000 件 | 検索の索引の遡及と作り直しで、1 回の裏の区切りに索引の待ちに入れる記事の数。新しい記事の待ちがないときだけ入れる。[決定](decisions/article-search.md)の 3 | 理由：遡及の量は記事の総数で、取得の量で上が決まらないので、区切りごとの数で速さを抑える。1 日の上限は 100 件 × 144 区切り ＝ 14,400 件で、数千件の記事の作り直しが 1 日で終わる。変えるとき：記事が多く、遡及や作り直しを早く終えたいときは増やす。遡及の間に取得や API が遅れるときは減らす |
| `FEED_FETCH_BACKLOG_DELAY_MINUTES` | 10 | 5〜10080 分 | 積み残し（feed-fetch。公開フィードの取得）を遅れとみなす長さ。待った長さ（いちばん古い待ちから測る）がこれを超えたら delayed。[決定](decisions/system-status.md)の 2 | 理由：待ちが 1 回に拾える数以下で、止まらずに動いていれば待ちが超えない長さに、余裕を足した。5 分ごとの定期実行で拾うので、区切りの直前に時期の来たものは 5 分近く待つ。その 2 倍。変えるとき：正常に動いているのに delayed が出続けるとき（遅いサーバーなど）は延ばす。遅れに早く気づきたいときは縮める（定期実行の 5 分の 2 倍より短くすると、正常でも delayed が出やすい） |
| `DISCORD_FETCH_BACKLOG_DELAY_MINUTES` | 10 | 5〜10080 分 | 積み残し（discord-fetch。Discord の購読の取得）を遅れとみなす長さ。待った長さ（いちばん古い待ちから測る）がこれを超えたら delayed。[決定](decisions/system-status.md)の 2 | 理由：待ちが 1 回に拾える数以下で、止まらずに動いていれば待ちが超えない長さに、余裕を足した。5 分ごとの定期実行で拾うので、区切りの直前に時期の来たものは 5 分近く待つ。その 2 倍。変えるとき：正常に動いているのに delayed が出続けるとき（遅いサーバーなど）は延ばす。遅れに早く気づきたいときは縮める（定期実行の 5 分の 2 倍より短くすると、正常でも delayed が出やすい） |
| `ARTICLE_LANGUAGE_BACKLOG_DELAY_MINUTES` | 20 | 5〜10080 分 | 積み残し（article-language。記事の言語判定）を遅れとみなす長さ。待った長さ（いちばん古い待ちから測る）がこれを超えたら delayed。[決定](decisions/system-status.md)の 2 | 理由：待ちが 1 回に拾える数以下で、止まらずに動いていれば待ちが超えない長さに、余裕を足した。連鎖で積むか、裏の区切り（既定で 10 分）で拾う。裏の区切りの 2 倍。変えるとき：正常に動いているのに delayed が出続けるとき（遅いサーバーなど）は延ばす。BACKGROUND_INTERVAL_MINUTES を延ばしたら、延ばした分だけ合わせて延ばす。遅れに早く気づきたいときは縮める（拾う間隔より短くすると、正常でも delayed が出る） |
| `ARTICLE_SEARCH_BACKLOG_DELAY_MINUTES` | 20 | 5〜10080 分 | 積み残し（article-search。検索の索引）を遅れとみなす長さ。待った長さ（いちばん古い待ちから測る）がこれを超えたら delayed。[決定](decisions/system-status.md)の 2 | 理由：待ちが 1 回に拾える数以下で、止まらずに動いていれば待ちが超えない長さに、余裕を足した。連鎖で積むか、裏の区切り（既定で 10 分）で拾う。裏の区切りの 2 倍。新しい記事の待ちを積んだ時刻の古い順に連鎖で流しきるので、流入の数によらず、いちばん古い待ちはこの中に収まる（多くのフィードを一度に購読した直後の山と、遡及の間は除く）。変えるとき：正常に動いているのに delayed が出続けるとき（遅いサーバーなど）は延ばす。BACKGROUND_INTERVAL_MINUTES を延ばしたら、延ばした分だけ合わせて延ばす。遅れに早く気づきたいときは縮める（拾う間隔より短くすると、正常でも delayed が出る） |
| `ARTICLE_ANALYSIS_BACKLOG_DELAY_MINUTES` | 80 | 5〜10080 分 | 積み残し（article-analysis。新しい記事の解析）を遅れとみなす長さ。待った長さ（いちばん古い待ちから測る）がこれを超えたら delayed。[決定](decisions/system-status.md)の 2 | 理由：待ちが 1 回に拾える数以下で、止まらずに動いていれば待ちが超えない長さに、余裕を足した。解析は本文を抜くのを最長 1 時間待つ。その 1 時間に裏の区切りの 2 倍を足した。変えるとき：正常に動いているのに delayed が出続けるとき（遅いサーバーなど）は延ばす。BACKGROUND_INTERVAL_MINUTES を延ばしたら、延ばした分だけ合わせて延ばす。遅れに早く気づきたいときは縮める（拾う間隔より短くすると、正常でも delayed が出る） |
| `ARTICLE_ANALYSIS_BACKFILL_BACKLOG_DELAY_MINUTES` | 60 | 5〜10080 分 | 積み残し（article-analysis-backfill。記事の解析の遡及）を遅れとみなす長さ。待った長さ（最後に進んだ時刻と起動した時刻の新しいほうから測る）がこれを超えたら delayed。[決定](decisions/system-status.md)の 2 | 理由：待ちが 1 回に拾える数以下で、止まらずに動いていれば待ちが超えない長さに、余裕を足した。遡及の仕事は続きの仕事で進み続けるので、待ちがあるのに 1 時間進まなければ止まっている。変えるとき：正常に動いているのに delayed が出続けるとき（遅いサーバーで、遡及の仕事がほかの仕事の後ろで長く待つなど）は延ばす。止まったことに早く気づきたいときは縮める |
| `TRANSLATION_BACKLOG_DELAY_MINUTES` | 120 | 5〜10080 分 | 積み残し（translation。記事の翻訳）を遅れとみなす長さ。待った長さ（いちばん古い待ちから測る）がこれを超えたら delayed。[決定](decisions/system-status.md)の 2 | 理由：待ちが 1 回に拾える数以下で、止まらずに動いていれば待ちが超えない長さに、余裕を足した。5 分ごとに送り、バッチはふつう 1 時間以内に終わり、結果を 5 分ごとに見にいく。その合計に余裕を足した。変えるとき：正常に動いているのに delayed が出続けるとき（バッチが長くかかる時期など）は延ばす。遅れに早く気づきたいときは縮める（バッチの結果を待つ長さより短くすると、正常でも delayed が出る） |
| `TAG_JUDGE_BACKLOG_DELAY_MINUTES` | 20 | 5〜10080 分 | 積み残し（tag-judge。自動のタグ付けの判定）を遅れとみなす長さ。待った長さ（最後に進んだ時刻と起動した時刻の新しいほうから測る）がこれを超えたら delayed。[決定](decisions/system-status.md)の 2 | 理由：待ちが 1 回に拾える数以下で、止まらずに動いていれば待ちが超えない長さに、余裕を足した。連鎖で積むか、裏の区切り（既定で 10 分）で拾う。裏の区切りの 2 倍。変えるとき：正常に動いているのに delayed が出続けるとき（遅いサーバーなど）は延ばす。BACKGROUND_INTERVAL_MINUTES を延ばしたら、延ばした分だけ合わせて延ばす。遅れに早く気づきたいときは縮める（拾う間隔より短くすると、正常でも delayed が出る） |
| `TAG_REJUDGE_BACKLOG_DELAY_MINUTES` | 30 | 5〜10080 分 | 積み残し（tag-rejudge。自動のタグ付けの判定し直し）を遅れとみなす長さ。待った長さ（いちばん古い待ちから測る）がこれを超えたら delayed。[決定](decisions/system-status.md)の 2 | 理由：待ちが 1 回に拾える数以下で、止まらずに動いていれば待ちが超えない長さに、余裕を足した。止まった判定し直しは、位置を最後に動かしてから 10 分たってから裏の区切りで拾う。その 10 分に裏の区切りの 2 倍を足した。数人で使う規模の受信箱なら、たどり終えるのは数分で、この中に収まる。変えるとき：正常に動いているのに delayed が出続けるとき（遅いサーバーなど）は延ばす。BACKGROUND_INTERVAL_MINUTES を延ばしたら、延ばした分だけ合わせて延ばす。遅れに早く気づきたいときは縮める（拾う間隔より短くすると、正常でも delayed が出る） |
| `STORAGE_MEASURE_BACKLOG_DELAY_MINUTES` | 60 | 5〜10080 分 | 積み残し（storage-measure。保存容量の集計）を遅れとみなす長さ。待った長さ（最後に進んだ時刻と起動した時刻の新しいほうから測る）がこれを超えたら delayed。[決定](decisions/system-status.md)の 2 | 理由：待ちが 1 回に拾える数以下で、止まらずに動いていれば待ちが超えない長さに、余裕を足した。本文の大きさは取得の仕事ごとに測るので、数十のフィードを購読していれば、1 時間進まないことはない。変えるとき：正常に動いているのに delayed が出続けるとき（購読が少なく取得がまばらなときなど）は延ばす。止まったことに早く気づきたいときは縮める |
| `PAGE_ARTICLE_BACKLOG_DELAY_MINUTES` | 30 | 5〜10080 分 | 積み残し（page-article。記事の一覧のページで見つけた URL を記事にすること）を遅れとみなす長さ。待った長さ（いちばん古い次に試す時刻から測る）がこれを超えたら delayed。[決定](decisions/system-status.md)の 2 | 理由：待ちが 1 回に拾える数以下で、止まらずに動いていれば待ちが超えない長さに、余裕を足した。次に試す時刻を過ぎた行は、見つけたときの仕事か裏の区切り（既定で 10 分）で拾う。フィードごとの仕事が 1 件ずつ取るので、一覧の数十件を取り終えるのに数分かかる。裏の区切りの 2 倍に、その分の余裕を足した。変えるとき：正常に動いているのに delayed が出続けるとき（遅いサーバーなど）は延ばす。BACKGROUND_INTERVAL_MINUTES を延ばしたら、延ばした分だけ合わせて延ばす。遅れに早く気づきたいときは縮める（拾う間隔より短くすると、正常でも delayed が出る） |
| `HEALTH_ALERT_SAMPLES_COUNT` | 3 | 1〜144 回 | 管理者に知らせるまでに、健全性の指標が続けて critical になる標本の数（取れなかった標本と、起動し直した直後で状態が分からない標本は、数えず、途切れにもしない）。[決定](decisions/system-status.md)の 11 | 理由：1 回だけの critical は、区切りの直前に入った待ちのように、次の標本で片付くことがある。3 回なら、危険になってから 20〜30 分で知らせ、一時の詰まりでは鳴らない。変えるとき：一時の詰まりで鳴りすぎるときは増やす。早く気づきたいときは減らす（1 なら、最初の critical の標本で知らせる）。最大の 144 回は 1 日分の標本。7 以上にすると、直近 60 分で数える健全性の指標（諦めた仕事、途中で落ちた仕事）は、1 回の失敗ではふつう知らせなくなる |
| `HEALTH_ALERT_REPEAT_MINUTES` | 360 | 60〜10080 分（10 刻み） | critical が続く間に、管理者に知らせ直す間隔（標本の時刻で比べるので、10 の倍数だけ）。[決定](decisions/system-status.md)の 11 | 理由：1 日に 4 回までにし、見落としても半日のうちに目に入る。同じ tag で置き換えるので、通知センターには並ばない。変えるとき：うるさいときは延ばす（最大の 7 日なら、ほぼ始めの 1 通だけ）。早く思い出したいときは縮める（最小の 60 分） |
| `JOB_QUEUE_DELAY_MINUTES` | 30 | 5〜10080 分 | ジョブの表の遅れ（job-queue-delay）を危険とする長さ。取り出したことのない、時期の来た仕事のいちばん古いもの（取得に失敗した Discord の購読の、待機の行を除く）が、これを超えて待ったら critical。仕事の種類ごとに見る。[決定](decisions/system-status.md)の 12 | 理由：仕事はふつう時期が来てから数秒で動く。多くのフィードを一度に購読した直後の、ページの本文の抽出の山のような一時の待ちは、たいてい 30 分で片付く。変えるとき：遅いサーバーや、一度に多くの仕事を積む使い方で、正常なのに鳴るときは延ばす。早く気づきたいときは縮める |
| `JOB_GAVE_UP_CRITICAL_COUNT` | 3 | 1〜1000 件 | 諦めた仕事（job-gave-up）を危険とする数。直近 60 分に、同じ種類の仕事を諦めた数（途中で落ちて消したものと、Web Push を送る仕事を除く）がこれ以上なら critical。1 件以上は warning。[決定](decisions/system-status.md)の 12 | 理由：1 件は外のつまずき（翻訳の API の混み合いが続いたなど）でも起きるので注意にとどめ、1 時間に 3 件なら同じ原因が続いている。変えるとき：外のサービスが不安定で、正常なのに鳴るときは増やす。諦めた仕事を 1 件でも知らせてほしいときは 1 にする |
| `MEMORY_RSS_CRITICAL_MIB` | 2560 | 1280〜1048576 MiB | メモリ（memory）を危険とする RSS。これを超えたら critical。[決定](decisions/system-status.md)の 12 | 理由：計測では、sendo はふだん約 870MiB〜1.2GiB を使い、外の仕事の予算、Rust の作業の領域 1 つ分、開いたときの抜き取り 1 つ分を足すと約 2.3GiB になる（container.md の 2）。それに余裕を足し、3GB のサーバーで OS と reader のコンテナの分（約 512MiB）を残せる量。変えるとき：メモリの大きいサーバーで、余裕があるときは増やす。ほかのコンテナを多く並べて、早く気づきたいときは減らす（ふだんの量より小さくすると、いつも危険になる） |
| `ARTICLE_INTAKE_STALL_MINUTES` | 720 | 60〜43200 分 | 記事の取り込み（article-intake）を危険とする長さ。購読中のフィードがあるのに、最後に記事を取り込んでからこれを超えたら critical。[決定](decisions/system-status.md)の 12 | 理由：数十のフィードを購読していれば、夜の静かな時間をまたいでも 12 時間記事が入らないことはなく、その日のうちに気づける。変えるとき：購読が少ないか、更新のまれなフィードだけを購読していて、正常なのに鳴るときは延ばす。多くのフィードを購読していて、早く気づきたいときは縮める |
| `SUBSCRIPTION_FAILING_WARNING_HOURS` | 24 | 1〜720 時間 | 取得に失敗し続けている購読（subscription-fetch-failure）を注意とする長さ。購読の取得状態が failing で、失敗が続いた長さ（失敗の開始時刻と購読を作った時刻の遅いほうから）がこれ以上なら warning。stalled は長さによらず critical。[決定](decisions/user-health.md)の 2 | 理由：1 回の一時的な失敗（配信元の再起動、短い障害）は次の取得で直ることが多く、1 日続けば利用者が見に行く値打ちがある。変えるとき：不安定な配信元が多く、すぐ直る失敗で正常なのに出るときは延ばす（最大の 720 時間は、stalled になる 30 日と同じで、それより長いと注意より先に危険になる）。早く気づきたいときは縮める |
| `SUBSCRIPTION_QUIET_DAYS` | 90 | 7〜3650 日 | 長く新しい記事のない購読（subscription-quiet）を注意とする長さ。取得状態が active の購読で、本人の受信箱にあるその購読の記事の、いちばん新しい公開日時からこれを超えたら warning。記事が 1 件もない購読は、この値によらず、購読を作ってから 30 日を超えたら warning。[決定](decisions/user-health.md)の 3 | 理由：月に 1 回ほどしか出ないフィードでも 3 か月は空かず、配信が止まったと見てよい。変えるとき：季節ごとや年に数回しか出ないフィードを多く購読していて、正常なのに出るときは延ばす。配信が止まったことに早く気づきたいときは縮める |
| `TAG_JUDGE_PER_JOB_COUNT` | 500 | 1〜5000 行 | 自動のタグ付けの判定の仕事が、1 つで処理する判定待ちの行の数。[決定](decisions/auto-tagging.md)の 5 | 理由：1 人のタグ 100 個 × 記事数件の判定待ちを、1 つの仕事で数百 ms に収める。変えるとき：記事とタグが多く、判定待ちが減らないときは増やす |
| `TAG_REJUDGE_PER_JOB_COUNT` | 500 | 1〜5000 件 | 判定し直しの仕事が、1 つで判定する受信箱の記事の数。[決定](decisions/auto-tagging.md)の 6 | 理由：判定待ちの仕事と同じ量で、1 つの仕事を短くし、受信箱の全部は続きの仕事で進める。変えるとき：受信箱が大きく、判定し直しが長くかかるときは増やす |
| `TAG_REJUDGE_STALLED_PER_SCHEDULE_COUNT` | 100 | 1〜1000 人 | 1 回の区切りで拾う人の数（判定し直しの止まった人、統計の求め直しで版を上げる人、判定待ちの行が残った人のそれぞれに当てる）。[決定](decisions/auto-tagging.md)の 4〜6 | 理由：数人で使う規模では、どの用途でも、当てはまる人を区切り 1 回で拾い終わる。変えるとき：利用者が数百人を超えるときは増やす |
| `BELL_JUDGE_PER_JOB_COUNT` | 50 | 1〜200 件 | ベルの判定で、1 回の取得の仕事が判定する記事の数（公開日時の新しい順で、残りは判定しない）。[決定](decisions/notifications.md)の 8 | 理由：ベル 100 個 × 8 語の文字列の検索を、1 回の取得の仕事の中で短く終える。1 回の取得で 50 件を超える新しい記事は少ない。変えるとき：一度に多くの記事を出すフィードで、通知が届かない記事が出るときは増やす。取得の仕事が遅れるときは減らす |
| `ACTIVITY_MIN_VIEW_SECONDS` | 3 | 0〜60 秒 | 記事の閲覧を記録する、読んでいた時間の下限（これより短い閲覧は記録しない）。[決定](decisions/activity.md)の 2 | 理由：j/k で送っただけの記事を残さず、見出しを流し見るより長く、短い記事でも読めば超える長さ。変えるとき：記事を開いてすぐ閉じる閲覧まで残したいときは縮める（0 なら捨てない）。流し読みが記録に混ざるときは延ばす |
| `JOB_RUN_RETENTION_DAYS` | 7 | 1〜30 日 | 仕事の実行の記録を残す日数。[決定](decisions/system-status.md)の 4 | 理由：1 週間あれば、曜日ごとの偏りと、週の初めの失敗を見返せる。記録は 1 日数千行増えるので、長く残すと DB が育つ。変えるとき：失敗を長く見返したいときは延ばす。ディスクが小さいときは縮める |
| `SYSTEM_SAMPLE_RETENTION_DAYS` | 30 | 1〜90 日 | 裏の仕組みの標本（10 分ごと）を残す日数。[決定](decisions/system-status.md)の 4 | 理由：1 か月あれば、積み残しや容量の傾きを見られる。標本は 10 分に 1 行で、30 日で約 4,300 行。変えるとき：長い傾きを見たいときは延ばす |
| `HEALTH_EVENT_RETENTION_DAYS` | 30 | 1〜90 日 | 終えた健全性の記録を残す日数（続いている記録は消さない）。[決定](decisions/system-status.md)の 4 | 理由：標本と同じ 1 か月で、記録の行を時間の変化のグラフと並べて見返せる。悪い状態 1 回に 1 行なので、ふつうは 30 日で数十行。変えるとき：詰まりの記録を長く見返したいときは延ばす。標本より長くすると、記録だけが残り、その間のグラフは見られない |
| `TRANSLATION_LONG_THRESHOLD_CHARS` | 3000 | 1〜60000 文字 | 自動の翻訳で、長文の段階にする、送る本文の文字数（これ以上が長文）。[決定](decisions/translation.md)の 9 | 理由：3,000 文字を超える本文は、送るトークンの大半を占める。長文だけを安いモデルにすれば、費用の多くを抑え、短い記事の訳の質は保てる。変えるとき：費用を抑えたいときは下げ、質を上げたいときは上げる |
| `TRANSLATION_DECIDE_PER_JOB_COUNT` | 100 | 1〜1000 件 | 5 分おきの定期実行が、まだ決めていない記事を拾って訳すかどうかを決める仕事が、1 回で決める数（言語の判定のあとに連鎖で積む、記事を指定した仕事の数は LANGUAGE_DETECTION_PER_JOB_COUNT）。[決定](decisions/translation.md)の 1 | 理由：決めるのは DB の読み書きだけで、100 件でも 1 つの仕事が短く終わる。変えるとき：取り込む外国語の記事が多く、決めるのが追いつかないときは増やす |
| `TRANSLATION_SEND_PER_JOB_COUNT` | 100 | 1〜500 件 | 1 つのバッチで送る記事の数。[決定](decisions/translation.md)の 4 | 理由：5 分の区切りごとに 1 つ送り、ふつうの取り込みの量なら 1 回で送りきる。1 つのバッチの結果を書く仕事も長くならない。変えるとき：外国語の記事が多く、送るのが追いつかないときは増やす |
| `TRANSLATION_BATCH_CHECKS_PER_SCHEDULE_COUNT` | 10 | 1〜100 個 | 1 回の定期実行で、結果を見にいくバッチの数。[決定](decisions/translation.md)の 4 | 理由：バッチはふつう 1 時間以内に終わり、5 分ごとに 1 つ送るので、見にいく数は 10 個で足りる。変えるとき：バッチが長くかかり、見にいくのが追いつかないときは増やす |
| `RETRANSLATION_COPY_PER_SCHEDULE_COUNT` | 100 | 1〜1000 行 | 訳し直しの結果を、同じ元記事の記事に写す、1 回の定期実行の行の数（訳し直した直後に写す数も同じ）。[決定](decisions/translation.md)の 16 | 理由：同じ元記事の記事はふつう数件で、100 行なら 1 回で写し終わる。変えるとき：同じ記事を多くのフィードが載せ、写すのが追いつかないときは増やす |
<!-- 数の値の表（ここまで） -->

### sendo-reader のコンテナ

`SENDO_URL` と `PORT` は、ふつうは変えません。`compose.yaml` は、`.env` の `EMBED_ORIGIN` を sendo-reader にも渡します。

| 名前 | 既定 | 意味 |
|---|---|---|
| `SENDO_URL` | `http://sendo:8787` | 中継の先の Sendo（compose の中の名前） |
| `PORT` | `8080` | 受けるポート |
| `EMBED_ORIGIN` | なし | 記事の中の埋め込み（X の投稿など）の隔離フレームのオリジン。X の投稿を公式ウィジェットで出すときに使います（[記事の中の X の投稿](#記事の中の-x-の投稿任意)）。なければ、X の投稿は引用と「Open on X」のリンクで出ます |

## ブラウザでログインする（Google）

ブラウザ（sendo-reader）からは、Google でログインしてセッションのクッキーで使います。設定しなければ、ブラウザのログインは使えず、アクセストークンだけで使います。

1. [Google Cloud のコンソール](https://console.cloud.google.com/apis/credentials)で OAuth クライアント（種類は「ウェブ アプリケーション」）を作る。「承認済みのリダイレクト URI」には、ブラウザから見た `<オリジン>/api/v1/auth/google/callback` を登録する（本番なら sendo-reader のオリジン。compose を自分の PC で動かすなら `http://localhost:8080/api/v1/auth/google/callback`。`pnpm dev` で開発するときの手元の sendo-reader なら `http://localhost:5173/api/v1/auth/google/callback`）
2. `.env` に、`ALLOWED_EMAILS`（ユーザーになれるメール）、`GOOGLE_CLIENT_ID`、`GOOGLE_CLIENT_SECRET` を書く

許可したメールの人が初めてログインすると、ユーザーを作ります。同じメールのユーザー（`token:create` で作った人など）がいれば、そのユーザーに結び付けます。

ログインの仕方と、ログインしたあとのトークンの発行は、[README の「ブラウザでログインする（Google）」](../README.md#ブラウザでログインするgoogle)にあります。

## Discord のチャンネルを購読する

管理者が追加した Discord Bot で、指定したテキストチャンネルとアナウンスチャンネルの投稿を受信箱に取り込みます。使う人がチャンネルを購読する手順は、[README の「Discord のチャンネルを購読する」](../README.md#discord-のチャンネルを購読する)にあります。

1. [Discord Developer Portal](https://discord.com/developers/applications) でアプリを作り、サーバーへのインストールと、Bot の **Message Content Intent** を有効にします。OAuth2 のリダイレクト先に `<READER_URL>/api/v1/integrations/discord/callback` を登録します。
2. `.env` に `DISCORD_CLIENT_ID`（Application ID）、`DISCORD_CLIENT_SECRET`、`DISCORD_BOT_TOKEN`、`READER_URL` を設定します。
3. `GET /api/v1/integrations/discord` が返す `inviteUrl` をサーバーの管理者が開いて Bot を追加します。Bot に購読するチャンネルの「チャンネルを見る」と「メッセージ履歴を読む」を許可します。

Sendo は設定済みの Bot で Discord Gateway（`wss://gateway.discord.gg`）に接続し、新着が届くと取得を早めます。再接続には Discord の Gateway ホスト（`gateway-*.discord.gg`）も使います。Gateway に接続できない間も定期取得は続きます。回収が重なったときは同じ権限情報の問い合わせをまとめます。停止状態でない購読が 429 を受けて待機時刻が分かるときは、その期限以降に取得を再開します。

## 記事を日本語に訳す（Claude API）

`.env` に `ANTHROPIC_API_KEY`（[Claude Platform](https://platform.claude.com/) の API キー）を入れると、日本語以外の記事を Claude API で日本語に訳します（[決定](decisions/translation.md)）。訳す先は日本語だけです。キーがなければ翻訳は動かず、記事を外へ送りません。訳す記事、訳すもの、読む場所などの振る舞いは、[README の「記事を日本語に訳す」](../README.md#記事を日本語に訳すclaude-api)にあります。

### モデルと思考量

訳すモデルと思考量（`effort`）は、段階ごとに環境変数で変えられます（[決定](decisions/translation.md)の 9）。思考量の既定は、通常と品質優先が `medium`、長文が `low` です。

| 段階 | 使うとき | モデルの既定 | 環境変数 |
|---|---|---|---|
| 通常 | その場の翻訳と、送る本文が閾値より短い自動の翻訳 | 最新の Sonnet | `TRANSLATION_MODEL` ／ `TRANSLATION_EFFORT` |
| 長文 | 送る本文が閾値（既定 3,000 文字）以上の自動の翻訳 | 最新の Haiku | `TRANSLATION_LONG_MODEL` ／ `TRANSLATION_LONG_EFFORT` ／ `TRANSLATION_LONG_THRESHOLD_CHARS` |
| 品質優先 | 訳し直し | 最新の Opus | `RETRANSLATION_MODEL` ／ `RETRANSLATION_EFFORT` |

- モデルは系列の名前（`sonnet` ／ `haiku` ／ `opus`）で書くと、その段階の思考量を受け付ける最新のものを Models API で選びます（1 日 1 回選び直す）。`claude-` で始まるモデルの ID で書くと、そのモデルに固定します。知らない系列の名前と知らない思考量は、エラーをログに出して、その項目だけ既定で動きます。閾値（`TRANSLATION_LONG_THRESHOLD_CHARS`）は数の値なので、形が正しくないか範囲の外なら、API キーの有無によらず起動しません（[数の値](#数の値)）
- 送る本文の文字数には、タイトルと要約、同じ元記事から写す本文を数えません
- Haiku には、拒否されたときの代わりのモデルがありません。その場の翻訳や訳し直しを Haiku にすると、拒否された記事はその回で訳せなかったものになります

**前の版から上げるとき**：`TRANSLATION_MODEL` は、通常の段階だけに効くようになりました。モデルの ID を書いていても、送る本文が閾値以上の自動の翻訳は、長文の段階（既定は最新の Haiku）で訳します。すべてを同じモデルで訳すには、`TRANSLATION_LONG_MODEL` にも同じモデルを書いてください。思考量は、前の版ではいつも `low` でした。

### 送るものと費用

Anthropic に送るのは、訳す文（タイトル、要約、本文の文字）だけです。記事とリンクの URL、画像、本文の中のコード（`pre` ／ `code`）、フィードの名前、読む人のこと（ユーザー、受信箱）は送りません。記事の中身は訳す対象のデータとして渡し、その中の指示には従わせません。

訳すと Claude API の料金がかかります。Sendo には費用の上限がないので、Claude Platform の利用上限で決めてください。訳文は保存容量（[古い記事の片付け](#古い記事の片付け)）に含みます。キーを外すと新しく訳さなくなりますが、それまでの訳文は残ります。

## ベルの通知を端末に送る（Web Push）

`.env` の `VAPID_SUBJECT` に、送り手の連絡先を入れます。`mailto:` か `https:` の URL（例：`mailto:admin@example.com`）で、VAPID の `sub` に入れ、プッシュサービスが送り手に連絡するときに使います。`READER_URL` とそろわないと、Web Push は使えません（[決定](decisions/web-push.md)の 2、3）。

## AI エージェントから OAuth でつなぐ（MCP）

Claude.ai や ChatGPT のコネクタから `/mcp` に OAuth でつなぐには、Sendo が OAuth の認可サーバーになり、許可の画面を sendo-reader に置きます（[決定](decisions/mcp.md)の 3〜7）。使うには、`.env` に 2 つのオリジンを入れます（2 つともなければ OAuth は使えません）。compose.yaml で sendo-reader と並べるなら、2 つとも sendo-reader のオリジンにします（[設置する](#設置する)）。`pnpm dev` で開発するときは、`PUBLIC_URL=http://localhost:8787`、`READER_URL=http://localhost:5173` のように入れます。

| 名前 | 入れるもの |
|---|---|
| `PUBLIC_URL` | Sendo を外から呼ぶときのオリジン（例：`https://reader.example.com`）。OAuth の発行者になり、クライアントはこのオリジンの `/mcp` につなぐ |
| `READER_URL` | sendo-reader のオリジン。許可の画面（`/oauth/authorize`）がここにある |

動的登録（`/oauth/register`）は、ログインせずに誰でも呼べます。Sendo は、一度も許可されていない登録を 1 日で消し、数も 100 件までにします（超えたら 429 で断る。[決定](decisions/mcp.md)の 5）。連打されても、データベースの容量や書き込みを使い切ることはありません。その間は、動的登録のクライアントが新しくつなげなくなりますが、Client ID Metadata Document のクライアントと MCP 用のトークンは使えます。

手前のリバースプロキシ（Caddy のレート制限のプラグインなど）で `/oauth/register` へのリクエストの回数を絞ると、守りを重ねられます。

つなぎ方は、[README の「AI エージェントからつなぐ（MCP）」](../README.md#ai-エージェントからつなぐmcp)にあります。

## 記事の中の X の投稿（任意）

記事の中の X の投稿を、X の公式ウィジェットで出せます（[sendo-reader の決定](https://github.com/sendo-feed/sendo-reader/blob/main/docs/decisions/embeds.md)）。X のスクリプトは、sendo-reader のオリジンでは動かさず、別のホスト名で配る隔離フレームの中で動かします。仕組みと、読む人に起きること（X に伝わるもの、通信量）は、[sendo-reader の README の「記事の中の X の投稿」](https://github.com/sendo-feed/sendo-reader/blob/main/README.md#記事の中の-x-の投稿任意)にあります。

1. 隔離フレームのためのホスト名を 1 つ用意します（例：`x-embed.example.net`）。sendo-reader と違うホスト名にし、できれば sendo-reader と別のドメイン（登録できるドメインが違うもの）にします。同じドメインの下に置くと、ブラウザーが sendo-reader と同じプロセスで動かすことがあり、そのドメインも X に伝わります
2. そのホスト名も、手前のリバースプロキシで sendo-reader のコンテナに向けます（sendo-reader のホスト名と、隔離フレームのホスト名の 2 つが、同じコンテナに届くようにします。`Host` のヘッダーは書き換えずに渡します）
3. `.env` に `EMBED_ORIGIN=https://x-embed.example.net` を書いて、`docker compose up -d` で作り直します。形が合わない値（`https` でない、パスがある、など）では、理由を出して sendo-reader が起動しません
   - すでに設置した `compose.yaml` を使う場合は、[最新版の compose.yaml](../compose.yaml) の `reader.environment` にある `EMBED_ORIGIN` の指定を手元のファイルに取り込んでから、`docker compose up -d` を実行します。取り込まないと、値が sendo-reader に渡らず、X の投稿は引用のまま出ます

読者には、新しい版への切り替えと同じ時点で届きます（画面が前に出たとき、または開いたままなら 1 時間以内に確かめ、画面が裏にある間か、次に前に出たときに切り替わります）。

配備したあとに確かめること：

- 隔離フレームのホスト名の `/` が、次のヘッダーで返ること（`curl -sI https://x-embed.example.net/`）
  - `Content-Security-Policy: default-src 'none'; script-src 'self' https://platform.twitter.com; frame-src https://platform.twitter.com; base-uri 'none'; form-action 'none'`
  - `Referrer-Policy: no-referrer`、`X-Content-Type-Options: nosniff`
- 隔離フレームのホスト名では、`/api/v1/me` などの Sendo のパスが 404 になること
- sendo-reader の画面の CSP に `frame-src https://x-embed.example.net` が入ること
- 本物の X で、記事の中の投稿が出ること：X の投稿を引いた記事を sendo-reader で開き、投稿までスクロールすると、引用が X の公式ウィジェットに置き換わります（ライトとダークのテーマで、それぞれ 1 回）。開発者ツールのコンソールに、CSP の違反が出ないこと。ウィジェットの下の「Open on X」から、投稿を開けること

### 前の名前（X_EMBED_ORIGIN）から書き換える

隔離フレームの設定は、前は `X_EMBED_ORIGIN` という名前でした。いまの sendo-reader は前の名前を読みません。値が入っていても、ないものとして扱い、起動は止めず、警告も出しません（[sendo-reader の決定](https://github.com/sendo-feed/sendo-reader/blob/main/docs/decisions/embeds.md)の 3）。前の名前で設置したまま sendo-reader を新しくすると、書き換えるまで、X の投稿は引用と「Open on X」のリンクで出ます。

1. `.env` の `X_EMBED_ORIGIN=` の行を、同じ値のまま `EMBED_ORIGIN=` に書き換えます。`EMBED_ORIGIN=` の行がほかにもあれば、1 行だけにし、使う値（前の名前に入っていた値）をその行に書きます（同じ名前の行が 2 つあると、後ろの行の値が使われます）
2. 手元の `compose.yaml` の `reader.environment` にある `X_EMBED_ORIGIN: ${X_EMBED_ORIGIN:-}` を、[最新版の compose.yaml](../compose.yaml) の `EMBED_ORIGIN: ${EMBED_ORIGIN:-}` に置き換えます
3. `docker compose up -d` で作り直します。sendo-reader がまだ前の版なら、作り直す代わりに[更新する](#更新する)の手順で上げます（前の版は `X_EMBED_ORIGIN` しか読まないので、先に作り直すと、上げるまで X の投稿は引用で出ます）。自動の更新の例を使っているときは、手で `docker compose pull` せず、例の README の注意（スクリプトの実行中は compose を操作しない、止まっているときは先に直す）に従います

## 運用

### 取得の間隔

フィードを定期取得する間隔の下限（分）は、`FETCH_INTERVAL_MINUTES` に入れます。10〜10080 の整数で、既定は 30 です。10 分より短くはできません（[決定](decisions/jobs.md)）。取得の時期が来たフィードは、5 分おきの定期実行が仕事に積みます。

定期取得の間隔は、フィードごとに、直近 7 日の記事の出るペースから決まります（記事の平均の間隔の 3 分の 1）。記事の多いフィードは設定の間隔で、静かなフィードは最長で 1 日おきに取得します。記事の出る時刻に癖（毎日 7 時、3 時間おき、平日の 12 時など）があれば、直近 28 日の記事の公開時刻から見つけて、その時刻の直後に取りにいきます（RSS と Discord の両方）。公開フィードの 429 と、公開フィード・Discord の 503 は `Retry-After` を待機に反映します。停止状態でない Discord の購読で待機時刻が分かる 429 は、その待機を定期時刻と分けます（[仕事の流し方](decisions/jobs.md)）。長く取得に失敗したフィードや HTTP 410 が返ったフィードは、週 1 回確認します。

### 古い記事の片付け

記事と本文は、設定した保存容量に収まる限り残します。保存日数による削除はしません。使用量が上限の 90% に達すると、80% 以下を目指し、取り込んだ時刻の古い記事から片付けます。未読も対象ですが、誰かがスターを付けている記事と、フィードにまだ載っている記事は残します（[決定](decisions/retention.md)）。

`STORAGE_LIMIT_MIB` に MiB（1,048,576 バイト）の整数を設定します。最小は 16 MiB、最大は 16777216 MiB（16 TiB）、既定は 10240 MiB（10 GiB）です。例えば、20 GiB にするなら `.env` に `STORAGE_LIMIT_MIB=20480` と書き、コンテナを作り直します。従来の `ARTICLE_RETENTION_DAYS` は使いません。誤った容量設定では起動せず、小さい既定値への差し戻しによる削除を防ぎます（ほかの数の値も、誤りでは起動しません）。

容量は、記事の文字列、フィード本文、抽出本文、訳文に、DB の行と索引の見積もりを足した値です。DB ファイルの大きさを直接制限するものではありません。WAL、バックアップ、認証や設定などは別なので、配置先の空きを十分に残してください。削除した SQLite の領域は、後の書き込みで再利用されます。

移行時は、既存の本文を少しずつ集計します。集計が終わるまで既存記事は読めますが、容量による削除と新しい記事・本文の取り込みは待ちます。容量が足りなくなった場合も、既存記事は読めます。デプロイする人向けのログに `storage_limit_reached` を出し、空きができれば取り込みを再開します。記事の削除前のアーカイブは行いません。

受信箱の削除記録は、記事の保管とは別に、同期のため 30 日残します。古いカーソルを持つ端末は同期し直します。

### 裏の仕事の実行状況

取得などの裏の仕事を 1 回動かすごとに、種類、始めた・終えた時刻、結果（成功、やり直し、諦めた）、何回目か、失敗の種類を DB に記録します。仕事の対象（フィードや記事、ユーザー）と失敗のメッセージは記録しません（[決定](decisions/system-status.md)）。

- 記録は既定で 7 日残し、1 日 1 回の片付けで消します。日数は `JOB_RUN_RETENTION_DAYS`（1〜30 の整数）で変えられます。形が正しくないか範囲の外なら、エラーをログに出して起動しません
- 10 分ごとに、裏の仕組みの積み残し、ジョブの表の種類ごとの数、保存容量、メモリの標本を DB に残します。標本は既定で 30 日残し、`SYSTEM_SAMPLE_RETENTION_DAYS`（1〜90 の整数）で変えられます
- 標本を取るたびに、管理者が対処すべき健全性の指標を判定し、悪い状態 1 回を 1 行の健全性の記録として残します（[決定](decisions/system-status.md)の 12）。終えた記録は既定で 30 日残し、`HEALTH_EVENT_RETENTION_DAYS`（1〜90 の整数）で変えられます。今の指標は次のとおりです
  - 積み残しの遅れ（`backlog-delay`）：裏の仕組みの待ちが遅れとみなす長さ（`*_BACKLOG_DELAY_MINUTES`）を超えたら危険
  - 保存容量（`storage-usage`）：使用量が上限の 80% を超えたら注意（検索の索引などが止まる）、90% 以上で危険（古い記事の片付けが始まる）
  - メモリ（`memory`）：sendo の RSS が既定で 2,560 MiB（`MEMORY_RSS_CRITICAL_MIB`）を超えたら危険
  - ジョブの表の遅れ（`job-queue-delay`）：時期の来た仕事が、仕事の種類ごとに既定で 30 分（`JOB_QUEUE_DELAY_MINUTES`）を超えて待ったら危険
  - 諦めた仕事（`job-gave-up`）：直近 1 時間に、同じ種類の仕事を 3 回の失敗で諦めたら注意、既定で 3 件（`JOB_GAVE_UP_CRITICAL_COUNT`）以上で危険。Web Push を送る仕事は数えません
  - 途中で落ちた仕事（`job-lease-expired`）：直近 1 時間に、取り出したまま落ちることが続いて消した仕事が 1 件でもあれば危険（メモリ不足で落ちる仕事や、止まった仕事のしるし）
  - 記事の取り込み（`article-intake`）：購読中のフィードがあるのに、最後に記事を取り込んでから既定で 720 分（`ARTICLE_INTAKE_STALL_MINUTES`）を超えたら危険。購読が少ないか、更新のまれなフィードだけなら延ばします
  - 取得の失敗の割合（`feed-fetch-failure`）：直近 1 時間に取得を試した購読中のフィードのうち、25% 以上が失敗したら注意、50% 以上で危険（ネットワーク、DNS、プロキシの問題のしるし）。試したフィードが 10 未満なら判定しません。管理者には割合だけを出し、どのフィードかは出しません
  - 外のサービスの失敗（`external-service`）：翻訳の Claude API（`claude-api`）、Discord の Bot の REST API（`discord-api`）、Web Push のプッシュサービス（`web-push`）ごとに、前の標本のあとからの要求がすべて失敗したら危険、一部が失敗したら注意。鍵の誤りや利用上限、相手の障害のしるしです。Web Push は、失敗が 1 台の端末だけなら注意にとどめます。1 つのチャンネルや端末だけの問題（Discord の権限、登録の切れた端末）は数えません。数はプロセスのメモリに持ち、起動し直すと 0 から数えます
  - 標本の止まり（`sampling-stall`）：定期実行とは別のタイマーが 10 分ごとに見て、最後の標本から 10 分を超えたら注意（1 回取りこぼした）、20 分を超えたら危険（2 回続けて取れない）。定期実行が返らなくなったり、標本が詰まったりしたしるしです。sendo のプロセスごと止まったときは、このタイマーも止まるので知らせられません（sendo の外からの見張りが要ります）
- 記録、標本、健全性の記録は保存容量（`STORAGE_LIMIT_MIB`）に含めません
- 健全性の指標が危険（`critical`）のまま続けて 3 回の標本（`HEALTH_ALERT_SAMPLES_COUNT`）になると、管理者が sendo-reader の Settings で通知を受けている端末に Web Push で知らせます（`VAPID_SUBJECT` と `READER_URL` が要ります）。続いている間は 6 時間ごと（`HEALTH_ALERT_REPEAT_MINUTES`）に知らせ直し、解けたら同じ通知を解けたことに置き換えます。押すと System の画面が開きます。止めたいときは、その端末の通知の登録を外すか、`ADMIN_EMAILS` から外します
- 記録、標本、健全性の記録、今の状態は、管理者だけが `/api/v1/admin/` の API で読めます。管理者は、メールが `ADMIN_EMAILS` にあるユーザーです。ほかのユーザーには 403（`admin_required`）を返します。`ADMIN_EMAILS` がなければ管理者はいませんが、記録と標本は取ります
- 今の状態の API（`GET /api/v1/admin/status`）は、健全性の指標ごとの今の判定も、`ok` と `unknown`（分からない）を含めて返します（[決定](decisions/system-status.md)の 6）。外のサービスの失敗は最後の標本の判定、標本の止まりは見張りの最後の判定で、ほかの指標は求めたときの値で判定します。どちらの判定もプロセスのメモリに持つので、起動し直すと、最初に判定するまでは `unknown` です。値が足りない間（外のサービスにどれも要求がない区切り、起動し直した直後の標本の止まりなど）も `unknown` で、悪い状態ではありません

### 外から見張る

Sendo が止まったことは、Sendo 自身では知らせられません。止まったことに気づきたいときは、外の監視の道具（死活監視のサービスなど）から、sendo-reader のオリジンの `/healthz`（例：`https://reader.example.com/healthz`）を定期的に確かめます。sendo-reader が Sendo に中継するので、手前のプロキシ、sendo-reader、Sendo のどれかが止まると、200 が返らなくなります。

`/healthz` が確かめるのは、Sendo が HTTP の求めに答えられることだけです。裏の仕事が進んでいるかは、管理者が sendo-reader の System の画面で確かめます（[裏の仕事の実行状況](#裏の仕事の実行状況)）。
