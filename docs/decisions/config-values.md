# 設定できる値の一覧

- 状態：提案中
- 関連：[コンテナ版](container.md)の 2（メモリの見積もり）、11（分け方、一覧の置き場所、値を求める仕組み、形、名前の付け方）、[仕事の流し方](jobs.md)、[保存容量と古い記事の片付け](retention.md)、[裏の仕事の実行状況](system-status.md)（2、4、11〜13）、[利用者の健全性の指標](user-health.md)（2〜4、7）、[外への取得の共通の守り](fetch.md)（2、3 の値）、[長く続く応答の共通の守り](long-responses.md)（2 の値）、[購読の数の上限](subscriptions.md)（1）

[コンテナ版](container.md)の 11 で決めた一覧（`src/platform/config-values.ts`）に載せる値を、ここに書く。環境変数で変えられる値（運用で変えたい値）と、決定に書いた固定の値（「変えられない」）の 2 つを載せる。決定に出てこない実装の細かい値は載せない。

## 決定

1. **環境変数で変えられる値は、次の表のとおりにする。** 範囲は両端を含む。刻みのない値は 1 刻み。どの値も、空なら既定で、形が正しくないか範囲の外なら起動を止める（[コンテナ版](container.md)の 11）。前からある数の環境変数（`FETCH_INTERVAL_MINUTES`、`STORAGE_LIMIT_MIB`、`JOB_RUN_RETENTION_DAYS`、`SYSTEM_SAMPLE_RETENTION_DAYS`、`TRANSLATION_LONG_THRESHOLD_CHARS`）も、この表に含め、同じ決まりで扱う。

   **取得と定期実行**

   | 環境変数 | 既定 | 範囲 | 単位 | もとの決定 |
   |---|---|---|---|---|
   | `FETCH_INTERVAL_MINUTES` | 30 | 10〜10080 | 分 | [仕事の流し方](jobs.md)の 6 |
   | `FEED_LEASE_ROUNDS_PER_SCHEDULE_COUNT` | 20 | 1〜100 | 回 | [仕事の流し方](jobs.md)の 4 |
   | `BACKGROUND_INTERVAL_MINUTES` | 10 | 5〜60（5 刻み） | 分 | [仕事の流し方](jobs.md)の 12 |
   | `CLEAN_UP_UTC_HOUR` | 18 | 0〜23 | 時（UTC） | [仕事の流し方](jobs.md)の 12 |
   | `OPML_IMPORT_PER_JOB_COUNT` | 10 | 1〜50 | 件 | [仕事の流し方](jobs.md)の 4 |
   | `FEED_CONTENT_PER_JOB_COUNT` | 30 | 1〜100 | 件 | [記事の本文](content.md)の 4 |
   | `PDF_MAX_MIB` | 20 | 1〜100 | MiB | [記事の本文](content.md)の 27 |
   | `PDF_STORAGE_PERCENT` | 25 | 1〜100 | % | [記事の本文](content.md)の 28 |
   | `PDF_FETCHES_PER_FEED_PER_DAY_COUNT` | 20 | 1〜200 | 回 | [記事の本文](content.md)の 27 |
   | `PAGE_ARTICLE_REPICK_PER_SCHEDULE_COUNT` | 200 | 1〜2000 | フィード | [記事の一覧のページからのフィード](page-feeds.md)の 5 |
   | `PAGE_FEED_FETCH_INTERVAL_MINUTES` | 60 | 30〜10080 | 分 | [記事の一覧のページから記事を見つける](page-feed-discovery.md)の 8 |
   | `PAGE_FEED_NEW_PER_FETCH_COUNT` | 50 | 1〜200 | 件 | [記事の一覧のページから記事を見つける](page-feed-discovery.md)の 5 |
   | `FETCH_JOBS_MEMORY_MIB` | 256 | 134〜1048576 | MiB | [仕事の流し方](jobs.md)の 2 |

   **片付けと保存容量**

   | 環境変数 | 既定 | 範囲 | 単位 | もとの決定 |
   |---|---|---|---|---|
   | `STORAGE_LIMIT_MIB` | 10240 | 16〜16777216 | MiB | [保存容量と古い記事の片付け](retention.md)の 1 |
   | `FEED_STORAGE_PERCENT` | 5 | 1〜100 | % | [保存容量と古い記事の片付け](retention.md)の 8 |
   | `STORAGE_EVICTION_PER_JOB_COUNT` | 100 | 1〜500 | 件 | [保存容量と古い記事の片付け](retention.md)の 4 |
   | `STORAGE_MEASUREMENT_PER_JOB_COUNT` | 30 | 1〜100 | 件 | [保存容量と古い記事の片付け](retention.md)の 2 |
   | `CLEAN_UP_ROWS_PER_STATEMENT_COUNT` | 500 | 100〜5000 | 行 | [仕事の流し方](jobs.md)の 4 |
   | `JOB_RUN_RETENTION_DAYS` | 7 | 1〜30 | 日 | [裏の仕事の実行状況](system-status.md)の 4 |
   | `SYSTEM_SAMPLE_RETENTION_DAYS` | 30 | 1〜90 | 日 | [裏の仕事の実行状況](system-status.md)の 4 |
   | `HEALTH_EVENT_RETENTION_DAYS` | 30 | 1〜90 | 日 | [裏の仕事の実行状況](system-status.md)の 4 |

   **購読**

   | 環境変数 | 既定 | 範囲 | 単位 | もとの決定 |
   |---|---|---|---|---|
   | `SUBSCRIPTIONS_PER_USER_COUNT` | 500 | 1〜5000 | 本 | [購読の数の上限](subscriptions.md)の 1 |

   **記事の言語・解析・索引**

   | 環境変数 | 既定 | 範囲 | 単位 | もとの決定 |
   |---|---|---|---|---|
   | `LANGUAGE_DETECTION_PER_JOB_COUNT` | 10 | 1〜40 | 件 | [記事の言語判定](article-language.md)の 5 |
   | `ARTICLE_ANALYSIS_PER_JOB_COUNT` | 100 | 1〜500 | 件 | [記事の解析](article-analysis.md)の 1、2 |
   | `ANALYSIS_BACKFILL_PER_JOB_COUNT` | 100 | 1〜1000 | 件 | [記事の解析](article-analysis.md)の 2 |
   | `ANALYSIS_BACKFILL_SCAN_PER_JOB_COUNT` | 1000 | 1〜10000 | 件 | [記事の解析](article-analysis.md)の 2 |
   | `ANALYSIS_REPICK_PER_SCHEDULE_COUNT` | 1000 | 1〜10000 | 件 | [記事の解析](article-analysis.md)の 2 |
   | `SEARCH_INDEX_PER_JOB_COUNT` | 50 | 1〜500 | 件 | [記事のキーワード検索](article-search.md)の 3 |
   | `SEARCH_INDEX_BACKFILL_PER_SCHEDULE_COUNT` | 100 | 1〜10000 | 件 | [記事のキーワード検索](article-search.md)の 3 |

   **積み残しの遅れ**

   | 環境変数 | 既定 | 範囲 | 単位 | もとの決定 |
   |---|---|---|---|---|
   | `FEED_FETCH_BACKLOG_DELAY_MINUTES` | 10 | 5〜10080 | 分 | [裏の仕事の実行状況](system-status.md)の 2 |
   | `DISCORD_FETCH_BACKLOG_DELAY_MINUTES` | 10 | 5〜10080 | 分 | [裏の仕事の実行状況](system-status.md)の 2 |
   | `ARTICLE_LANGUAGE_BACKLOG_DELAY_MINUTES` | 20 | 5〜10080 | 分 | [裏の仕事の実行状況](system-status.md)の 2 |
   | `ARTICLE_SEARCH_BACKLOG_DELAY_MINUTES` | 20 | 5〜10080 | 分 | [裏の仕事の実行状況](system-status.md)の 2 |
   | `ARTICLE_ANALYSIS_BACKLOG_DELAY_MINUTES` | 80 | 5〜10080 | 分 | [裏の仕事の実行状況](system-status.md)の 2 |
   | `ARTICLE_ANALYSIS_BACKFILL_BACKLOG_DELAY_MINUTES` | 60 | 5〜10080 | 分 | [裏の仕事の実行状況](system-status.md)の 2 |
   | `TRANSLATION_BACKLOG_DELAY_MINUTES` | 120 | 5〜10080 | 分 | [裏の仕事の実行状況](system-status.md)の 2 |
   | `TAG_JUDGE_BACKLOG_DELAY_MINUTES` | 20 | 5〜10080 | 分 | [裏の仕事の実行状況](system-status.md)の 2 |
   | `TAG_REJUDGE_BACKLOG_DELAY_MINUTES` | 30 | 5〜10080 | 分 | [裏の仕事の実行状況](system-status.md)の 2 |
   | `STORAGE_MEASURE_BACKLOG_DELAY_MINUTES` | 60 | 5〜10080 | 分 | [裏の仕事の実行状況](system-status.md)の 2 |
   | `PAGE_ARTICLE_BACKLOG_DELAY_MINUTES` | 30 | 5〜10080 | 分 | [裏の仕事の実行状況](system-status.md)の 2 |

   **管理者への健全性の知らせ**

   | 環境変数 | 既定 | 範囲 | 単位 | もとの決定 |
   |---|---|---|---|---|
   | `HEALTH_ALERT_SAMPLES_COUNT` | 3 | 1〜144 | 回 | [裏の仕事の実行状況](system-status.md)の 11 |
   | `HEALTH_ALERT_REPEAT_MINUTES` | 360 | 60〜10080（10 刻み） | 分 | [裏の仕事の実行状況](system-status.md)の 11 |

   **健全性の指標の目安**

   | 環境変数 | 既定 | 範囲 | 単位 | もとの決定 |
   |---|---|---|---|---|
   | `JOB_QUEUE_DELAY_MINUTES` | 30 | 5〜10080 | 分 | [裏の仕事の実行状況](system-status.md)の 12 |
   | `JOB_GAVE_UP_CRITICAL_COUNT` | 3 | 1〜1000 | 件 | [裏の仕事の実行状況](system-status.md)の 12 |
   | `MEMORY_RSS_CRITICAL_MIB` | 2560 | 1280〜1048576 | MiB | [裏の仕事の実行状況](system-status.md)の 12 |
   | `ARTICLE_INTAKE_STALL_MINUTES` | 720 | 60〜43200 | 分 | [裏の仕事の実行状況](system-status.md)の 12 |

   **利用者の健全性の指標の目安**

   | 環境変数 | 既定 | 範囲 | 単位 | もとの決定 |
   |---|---|---|---|---|
   | `SUBSCRIPTION_FAILING_WARNING_HOURS` | 24 | 1〜720 | 時間 | [利用者の健全性の指標](user-health.md)の 2 |
   | `SUBSCRIPTION_QUIET_DAYS` | 90 | 7〜3650 | 日 | [利用者の健全性の指標](user-health.md)の 3 |

   **タグと通知**

   | 環境変数 | 既定 | 範囲 | 単位 | もとの決定 |
   |---|---|---|---|---|
   | `TAG_JUDGE_PER_JOB_COUNT` | 500 | 1〜5000 | 行 | [自動のタグ付け](auto-tagging.md)の 5 |
   | `TAG_REJUDGE_PER_JOB_COUNT` | 500 | 1〜5000 | 件 | [自動のタグ付け](auto-tagging.md)の 6 |
   | `TAG_REJUDGE_STALLED_PER_SCHEDULE_COUNT` | 100 | 1〜1000 | 人 | [自動のタグ付け](auto-tagging.md)の 4〜6 |
   | `BELL_JUDGE_PER_JOB_COUNT` | 50 | 1〜200 | 件 | [通知](notifications.md)の 8 |

   **閲覧の記録**

   | 環境変数 | 既定 | 範囲 | 単位 | もとの決定 |
   |---|---|---|---|---|
   | `ACTIVITY_MIN_VIEW_SECONDS` | 3 | 0〜60 | 秒 | [記事の閲覧の記録](activity.md)の 2 |

   **翻訳**

   | 環境変数 | 既定 | 範囲 | 単位 | もとの決定 |
   |---|---|---|---|---|
   | `TRANSLATION_LONG_THRESHOLD_CHARS` | 3000 | 1〜60000 | 文字 | [記事の翻訳](translation.md)の 9 |
   | `TRANSLATION_DECIDE_PER_JOB_COUNT` | 100 | 1〜1000 | 件 | [記事の翻訳](translation.md)の 1 |
   | `TRANSLATION_SEND_PER_JOB_COUNT` | 100 | 1〜500 | 件 | [記事の翻訳](translation.md)の 4 |
   | `TRANSLATION_BATCH_CHECKS_PER_SCHEDULE_COUNT` | 10 | 1〜100 | 個 | [記事の翻訳](translation.md)の 4 |
   | `RETRANSLATION_COPY_PER_SCHEDULE_COUNT` | 100 | 1〜1000 | 行 | [記事の翻訳](translation.md)の 16 |

2. **環境変数で変えられる値の、既定の理由と変えるときは、次のとおりにする。** 一覧の行と `.env.example` には、この文を写す。
   - `FETCH_INTERVAL_MINUTES`（フィードを定期取得する間隔の下限）
     - 既定の理由：記事の多いフィードでも、新しい記事に気づくまで平均 15 分で済み、相手への取得は 1 フィード 1 日 48 回まで。静かなフィードは、記事の出るペースに合わせて自動で 1 日まで延びる
     - 変えるとき：相手への取得を減らしたい、または速く気づかなくてよいときは延ばす。新しい記事に早く気づきたいときは縮める（10 分より短くはできない）。最大の 7 日は、取得に失敗し続けるフィードの間隔と同じ
   - `FEED_LEASE_ROUNDS_PER_SCHEDULE_COUNT`（1 回の定期実行で、取得の時期が来たフィードを借りる回数。1 回に 90 フィードまで）
     - 既定の理由：1 回の定期実行で 1,800 フィードまで積め、数人で使う規模なら、時期の来たフィードを一度に積み終わる
     - 変えるとき：購読するフィードが数千を超え、時期の来たフィードが次の定期実行に持ち越されるときは増やす
   - `BACKGROUND_INTERVAL_MINUTES`（記事の言語の判定、検索の索引、記事の解析の拾い直し、止まったタグの判定し直し、記事の一覧のページで見つけた URL の拾い直しを拾う区切り）
     - 既定の理由：新しい記事は前の処理が終わったら積む（連鎖）ので、区切りは取りこぼしを拾う役と、検索の索引の遡及だけ。取得の時刻とは関係がなく、5 分の定期実行ごとに動かすと回数が増えるだけ
     - 変えるとき：遅いサーバーで裏の仕事を減らしたいときは延ばす。検索の索引の遡及を早く終えたいときは縮める（遡及の速さは、区切りごとの件数 × 1 日の区切りの数）。定期実行（5 分）の区切りに合わせるので、5 の倍数だけ。裏の仕組みの標本は、この値によらず 10 分ごと。延ばしたら、裏の区切りで拾う仕組みの遅れとみなす長さ（`*_BACKLOG_DELAY_MINUTES`）も合わせて延ばす
   - `CLEAN_UP_UTC_HOUR`（1 日 1 回の片付けを積む時刻。UTC の時）
     - 既定の理由：日本時間の 3:00 で、日本の利用者が使っていない時間に、消す・数える重い書き込みをまとめる
     - 変えるとき：ほかの時間帯で使うときは、その地域の夜中の時刻にする
   - `OPML_IMPORT_PER_JOB_COUNT`（OPML の取り込みで、1 つの仕事に入れるフィードの数）
     - 既定の理由：1 件ずつ別のフォルダに入れる最悪の場合でも、1 つの仕事が数十の文で終わり、API の書き込みを長く待たせない
     - 変えるとき：数千件の OPML を早く取り込みたく、CPU に余裕があるときは増やす
   - `FEED_CONTENT_PER_JOB_COUNT`（1 回の取得で本文を置く、新しい記事の数。超えた分は本文なしで取り込む）
     - 既定の理由：1 回の取得で何十件も出るフィードでも、本文を置く書き込みで 1 つの仕事を長くしない。ふつうのフィードの 1 回の新しい記事は 30 件に収まる
     - 変えるとき：一度に多くの記事を出すフィードで、本文なしの記事が多いときは増やす
   - `PDF_MAX_MIB`（記事の URL が PDF のときに、取って保管する PDF 1 つの大きさの上限。超えた PDF は保管せず、元の URL へのリンクだけにする）
     - 既定の理由：ふつうの資料の PDF が収まる。取ってから文字を抜くまでメモリに持つ PDF の本体は、外の仕事の予算（`FETCH_JOBS_MEMORY_MIB`）の中に入り、記事のページの仕事の量（ページと本文の画像の 28MiB）を超えないので、既定では記事の中身の仕事の重なり方を変えない（抜く処理が伸ばしたデータの分は、Rust の作業の領域として別。[仕事の流し方](jobs.md)の 2、[コンテナ版](container.md)の 2）
     - 変えるとき：大きな PDF の記事が多く、リンクだけになるのが困るときは増やす。ディスクが小さいときは減らす。28 より大きくすると、記事の中身の仕事 1 本が確保する量がこの値になり、同じ予算で重なる本数が減る。予算より大きくはできないので、予算（`FETCH_JOBS_MEMORY_MIB`）より大きくしたいときは、予算も増やす
   - `PDF_STORAGE_PERCENT`（保管した PDF の合計の上限。保存容量の上限（`STORAGE_LIMIT_MIB`）に対する割合。超える PDF は保管せず、元の URL へのリンクだけにする）
     - 既定の理由：フィードを出す側が PDF の記事を大量に出しても、保存容量の 4 分の 3 を、PDF でない記事と本文のために残す
     - 変えるとき：PDF の記事を多く読み、リンクだけになるのが困るときは増やす（PDF は記事と一緒にしか消えないので、届くと、記事が片付けられるまで新しい PDF はリンクだけになる）。PDF でない記事の保管を優先したいときは減らす
   - `PDF_FETCHES_PER_FEED_PER_DAY_COUNT`（1 つのフィードが、直前の 24 時間（UTC の 1 日ではない）に PDF を読みにいける回数。応答が PDF と分かった時点で、本文を読む前に 1 回分を確保し、そのあとの結果（保管した、時間切れ、大きさの上限を超えたなど）によらず数える。確保できなければ本文を読まず、元の URL へのリンクだけにする。記事の一覧のページとサイトマップから作るフィードでは、一時的な失敗としてやり直す）
     - 既定の理由：IR の資料のように PDF を出すフィードの 1 日の数が収まる。1 つのフィードが PDF の本文を読んで外の仕事の予算を持ち続けられる長さを、1 日に 20 回 × PDF の時間の上限（60 秒）で 20 分ほどに抑え、1 日に保管する量も、既定の大きさの上限（20MiB）で 400MiB ほどに抑える
     - 変えるとき：1 日に多くの PDF を出すフィードや、時間切れで試みを使い切るフィードで、リンクだけになるのが困るときや、記事の一覧のページとサイトマップから作るフィードで、見出しのない PDF の行が記事にならないのが困るときは増やす（増やすと、1 つのフィードが予算を持ち続けられる長さも延びる）
   - `PAGE_ARTICLE_REPICK_PER_SCHEDULE_COUNT`（記事の一覧のページで見つけた URL のうち、次に試す時刻を過ぎたものがあるフィードを、1 回の裏の区切りで拾い直して仕事を積む数）
     - 既定の理由：見つけたときに仕事を積むので、拾い直すのは積めなかった仕事とやり直しだけ。数人で使う規模なら、1 回の区切りで拾い終わる
     - 変えるとき：一覧のページのフィードを数百購読し、拾い直しが区切りを越えて残るときは増やす
   - `PAGE_FEED_FETCH_INTERVAL_MINUTES`（記事の一覧のページから作るフィードを取りにいく間隔の下限。`FETCH_INTERVAL_MINUTES` より短ければ、そちらを使う）
     - 既定の理由：一覧のページはフィードより重く、サイトが機械に読ませるために出したものではない。1 時間おきなら、新しい記事に気づくまで平均 30 分で済み、相手への取得は 1 日 24 回まで
     - 変えるとき：相手への取得を減らしたいときは延ばす。新しい記事に早く気づきたいときは縮める（30 分より短くはしない）
   - `PAGE_FEED_NEW_PER_FETCH_COUNT`（記事の一覧のページを 1 回読んだときに、待ちの行に入れる新しい URL の数。超えた分は次の取得で入れる）
     - 既定の理由：調べた一覧のページは 7〜42 件で、50 件なら購読したときの一覧をふつうは一度に入れられる。待ちの行は、フィードごとの仕事が 10 件ずつ進める
     - 変えるとき：一度に多くの記事を出す一覧のページで、新しい記事が次の取得まで待たされるときは増やす
   - `FETCH_JOBS_MEMORY_MIB`（外へ取りにいく仕事が、取ってきた応答の本体を持つためのメモリの予算。仕事ごとに持ちうる最大の量を確保し、収まる分だけ重ねて動かす）
     - 既定の理由：ふつうのフィードの取得なら 25 本ほど、記事の中身の仕事なら 9 本ほど（フィードの取得に待ちがあり、その取り分を残すときは 6 本ほど）が重なる。常駐、Rust の作業の領域 1 つ分、開いたときの抜き取りの分と足しても、3GB のサーバーに OS と reader の分が残る（[コンテナ版](container.md)の 2）
     - 変えるとき：遅い相手が多く、外の仕事が予算を待って取得や記事の本文が遅れるときに、コンテナのメモリの割り当てに余裕があれば増やす。目安は、割り当てから、sendo の常駐の約 1.2GiB、Rust の作業の領域 1 つ分の 400MiB、開いたときの抜き取りの分（1 つにつき約 430MiB）、reader と OS の分を引いた残りの半分まで。メモリが小さいときは減らす（最小の 134 は、`PDF_MAX_MIB` の最大の PDF を持つ仕事が、相手の区分の取り分を残しても 1 本動ける量。減らすと、フィードの取得と記事の中身の仕事が重なる本数が減る）
   - `STORAGE_LIMIT_MIB`（記事と本文の保存容量）
     - 既定の理由：数人で使い、数年分の記事を残せる大きさで、数十 GB のディスクの VPS でも、WAL と更新のときのバックアップ 1 組を合わせて収まる
     - 変えるとき：ディスクに余裕があり、古い記事を長く残したいときは増やす。ディスクが小さいときは減らし、WAL とバックアップの分の空きを残す。誤った値では起動しない。減らすと、フィードの予算（`FEED_STORAGE_PERCENT`）も一緒に小さくなり、予算を超えたフィードごとに 1 日 `STORAGE_EVICTION_PER_JOB_COUNT` × 10 件まで消える
   - `FEED_STORAGE_PERCENT`（1 つのフィードが使ってよい保存容量の予算。保存容量の上限（`STORAGE_LIMIT_MIB`）に対する割合。フィードの使用量が予算の 90% 以上になったら、80% を目指してそのフィードの古い記事から片付ける）
     - 既定の理由：フィードを出す側が記事を大量に出しても、1 つのフィードが使えるのは保存容量の 20 分の 1 まで（超えうるのは、予算で断らないフィードのカテゴリの分だけ。[保存容量と古い記事の片付け](retention.md)の 8）。既定の 10 GiB で 512 MiB になる
     - 変えるとき：購読するフィードが少なく、1 つのフィードの古い記事を長く残したいときは増やす。1 つのフィードに容量を寄せさせたくないときは減らす。減らすと、予算を超えたフィードごとに 1 日 `STORAGE_EVICTION_PER_JOB_COUNT` × 10 件まで消える。減らしすぎると、フィードに載っている記事だけで予算が埋まり（スター付きの記事は予算に数えない）、そのフィードの新しい記事を保存できなくなる。予算が本文（256KB）や PDF（`PDF_MAX_MIB`）1 つより小さいと、それらはそのフィードには保存できない
   - `STORAGE_EVICTION_PER_JOB_COUNT`（容量が圧迫したときに、1 つの仕事で消す記事の数。仕事は、全体の片付けで UTC の 1 日に 10 回まで、フィードの予算による片付けでフィードごとに 1 日 10 回まで）
     - 既定の理由：全体の片付けで 1 日に消すのは 1,000 件まで、フィードの予算による片付けではフィードごとに 1,000 件まで。容量を誤って小さくしても、全体の片付けでは 1 日で大量には消えない（フィードの予算による片付けで消える量は、フィードの数に比例して増える。[保存容量と古い記事の片付け](retention.md)の 8）
     - 変えるとき：取り込む量が多く、1 日に消せる量が追いつかないときは増やす。増やすと、容量を誤って小さくしたときに 1 日に消える量も増える（最大の 500 で、全体の片付けで 1 日 5,000 件、フィードの予算による片付けでフィードごとに 1 日 5,000 件）。増やすときは、消した記事の分だけ増える本文の書き留めと削除記録を消せるよう、`CLEAN_UP_ROWS_PER_STATEMENT_COUNT` も合わせて増やす
   - `STORAGE_MEASUREMENT_PER_JOB_COUNT`（使用量を数え直すときに、1 つの仕事で数える本文の数）
     - 既定の理由：本文のファイルを読む数を抑え、1 つの仕事を短くする
     - 変えるとき：本文が多く、数え直しが長くかかるときは増やす
   - `CLEAN_UP_ROWS_PER_STATEMENT_COUNT`（1 日 1 回の片付けで、1 つの文で消す行の数）
     - 既定の理由：1 つの文が書き込みの錠を持つ時間を短くし、片付けの間も API の書き込みを待たせない
     - 変えるとき：利用者が多いか、容量の片付けで消す記事を増やして、消す記録が 1 日で消しきれないときは増やす。片付けは種類ごとに 1 日に数回の文しか流さないので、本文の書き留めは 1 日にこの値の 2 倍、削除記録は 3 倍までしか消えない。遅いディスクで、片付けの間に API が遅れるときは減らす
   - `JOB_RUN_RETENTION_DAYS`（仕事の実行の記録を残す日数）
     - 既定の理由：1 週間あれば、曜日ごとの偏りと、週の初めの失敗を見返せる。記録は 1 日数千行増えるので、長く残すと DB が育つ
     - 変えるとき：失敗を長く見返したいときは延ばす。ディスクが小さいときは縮める
   - `SYSTEM_SAMPLE_RETENTION_DAYS`（裏の仕組みの標本を残す日数）
     - 既定の理由：1 か月あれば、積み残しや容量の傾きを見られる。標本は 10 分に 1 行で、30 日で約 4,300 行
     - 変えるとき：長い傾きを見たいときは延ばす
   - `HEALTH_EVENT_RETENTION_DAYS`（終えた健全性の記録を残す日数。続いている記録は消さない）
     - 既定の理由：標本と同じ 1 か月で、記録の行を時間の変化のグラフと並べて見返せる。悪い状態 1 回に 1 行なので、ふつうは 30 日で数十行
     - 変えるとき：詰まりの記録を長く見返したいときは延ばす。標本より長くすると、記録だけが残り、その間のグラフは見られない
   - `SUBSCRIPTIONS_PER_USER_COUNT`（1 人の利用者が持てる有効な購読の数。フィードの購読と Discord のチャンネルの購読を合わせ、ワークスペースをまたいで数える。上限に達したら新しい購読だけを断り、今ある購読は消さない）
     - 既定の理由：家族や小さなチームで使うなら、ふつうの使い方では当たらず、1 人が多数のフィードを購読して、取得と裏の仕事と保存容量を使う量を大まかに抑えられる（[購読の数の上限](subscriptions.md)の理由）
     - 変えるとき：上限に当たって新しい購読を断られる利用者が出て、サーバーに余裕があるときは増やす。利用者が多く、1 人の購読で取得や裏の仕事が重くなるときは減らす。減らしても今ある購読は消えず、数が上限を下回るまで新しい購読を断るだけ
   - `*_BACKLOG_DELAY_MINUTES`（積み残しの口ごとの、遅れとみなす長さ。待った長さがこれを超えたら `delayed`。待った長さは、いちばん古い待ちの時刻から測り、`article-analysis-backfill`・`tag-judge`・`storage-measure` は、最後に進んだ時刻と sendo が起動した時刻のうち新しいほうから測る）
     - 既定の理由：待ちが 1 回に拾える数以下で、止まらずに動いていれば待ちが超えない長さに、余裕を足した
       - `FEED_FETCH_BACKLOG_DELAY_MINUTES`・`DISCORD_FETCH_BACKLOG_DELAY_MINUTES`（10 分）：5 分ごとの定期実行で拾うので、区切りの直前に時期の来たものは 5 分近く待つ。その 2 倍
       - `ARTICLE_LANGUAGE_BACKLOG_DELAY_MINUTES`・`ARTICLE_SEARCH_BACKLOG_DELAY_MINUTES`・`TAG_JUDGE_BACKLOG_DELAY_MINUTES`（20 分）：連鎖で積むか、裏の区切り（既定で 10 分）で拾う。裏の区切りの 2 倍。検索の索引は、新しい記事の待ちを積んだ時刻の古い順に連鎖で流しきるので、流入の数によらず、いちばん古い待ちはこの中に収まる（多くのフィードを一度に購読した直後の山と、遡及の間は除く）
       - `ARTICLE_ANALYSIS_BACKLOG_DELAY_MINUTES`（80 分）：解析は本文を抜くのを最長 1 時間待つ。その 1 時間に裏の区切りの 2 倍を足した
       - `ARTICLE_ANALYSIS_BACKFILL_BACKLOG_DELAY_MINUTES`（60 分）：遡及の仕事は続きの仕事で進み続けるので、待ちがあるのに 1 時間進まなければ止まっている
       - `TRANSLATION_BACKLOG_DELAY_MINUTES`（120 分）：5 分ごとに送り、バッチはふつう 1 時間以内に終わり、結果を 5 分ごとに見にいく。その合計に余裕を足した
       - `TAG_REJUDGE_BACKLOG_DELAY_MINUTES`（30 分）：止まった判定し直しは、位置を最後に動かしてから 10 分たってから裏の区切りで拾う。その 10 分に裏の区切りの 2 倍を足した。数人で使う規模の受信箱なら、たどり終えるのは数分で、この中に収まる
       - `STORAGE_MEASURE_BACKLOG_DELAY_MINUTES`（60 分）：本文の大きさは取得の仕事ごとに測るので、数十のフィードを購読していれば、1 時間進まないことはない
       - `PAGE_ARTICLE_BACKLOG_DELAY_MINUTES`（30 分）：次に試す時刻を過ぎた行は、見つけたときの仕事か裏の区切り（既定で 10 分）で拾う。フィードごとの仕事が 1 件ずつ取るので、一覧の数十件を取り終えるのに数分かかる。裏の区切りの 2 倍に、その分の余裕を足した
     - 変えるとき：正常に動いているのに `delayed` が出続けるとき（遅いサーバー、バッチが長くかかる時期、購読が少なく取得がまばらで `storage-measure` が進まないときなど）は延ばす。`BACKGROUND_INTERVAL_MINUTES` を延ばしたら、裏の区切りで拾う仕組み（`article-language`、`article-search`、`article-analysis`、`tag-judge`、`tag-rejudge`、`page-article`）も、延ばした分だけ合わせて延ばす。遅れに早く気づきたいときは縮める（拾う間隔より短くすると、正常でも `delayed` が出る）
   - `HEALTH_ALERT_SAMPLES_COUNT`（管理者に知らせるまでに、健全性の指標が続けて `critical` になる標本の数。取れなかった標本と、起動し直した直後で状態が分からない標本は、数えず、途切れにもしない）
     - 既定の理由：1 回だけの `critical` は、区切りの直前に入った待ちのように、次の標本で片付くことがある。3 回なら、危険になってから 20〜30 分で知らせ、一時の詰まりでは鳴らない
     - 変えるとき：一時の詰まりで鳴りすぎるときは増やす。早く気づきたいときは減らす（1 なら、最初の `critical` の標本で知らせる）。最大の 144 回は 1 日分の標本。7 以上にすると、直近 60 分で数える健全性の指標（諦めた仕事、途中で落ちた仕事）は、1 回の失敗ではふつう知らせなくなる
   - `HEALTH_ALERT_REPEAT_MINUTES`（`critical` が続く間に、管理者に知らせ直す間隔。標本の時刻で比べるので、10 の倍数だけ）
     - 既定の理由：1 日に 4 回までにし、見落としても半日のうちに目に入る。同じ `tag` で置き換えるので、通知センターには並ばない
     - 変えるとき：うるさいときは延ばす（最大の 7 日なら、ほぼ始めの 1 通だけ）。早く思い出したいときは縮める（最小の 60 分）
   - `JOB_QUEUE_DELAY_MINUTES`（ジョブの表の遅れ（`job-queue-delay`）を危険とする長さ。取り出したことのない、時期の来た仕事のいちばん古いもの（取得に失敗した Discord の購読の、待機の行を除く）が、これを超えて待ったら `critical`。仕事の種類ごとに見る）
     - 既定の理由：仕事はふつう時期が来てから数秒で動く。多くのフィードを一度に購読した直後の、ページの本文の抽出の山のような一時の待ちは、たいてい 30 分で片付く
     - 変えるとき：遅いサーバーや、一度に多くの仕事を積む使い方で、正常なのに鳴るときは延ばす。早く気づきたいときは縮める
   - `JOB_GAVE_UP_CRITICAL_COUNT`（諦めた仕事（`job-gave-up`）を危険とする数。直近 60 分に、同じ種類の仕事を諦めた数（途中で落ちて消したものと、Web Push を送る仕事を除く）がこれ以上なら `critical`。1 件以上は `warning`）
     - 既定の理由：1 件は外のつまずき（翻訳の API の混み合いが続いたなど）でも起きるので注意にとどめ、1 時間に 3 件なら同じ原因が続いている
     - 変えるとき：外のサービスが不安定で、正常なのに鳴るときは増やす。諦めた仕事を 1 件でも知らせてほしいときは 1 にする
   - `MEMORY_RSS_CRITICAL_MIB`（メモリ（`memory`）を危険とする RSS。これを超えたら `critical`）
     - 既定の理由：計測では、sendo はふだん約 870MiB〜1.2GiB を使い、外の仕事の予算、Rust の作業の領域 1 つ分、開いたときの抜き取り 1 つ分を足すと約 2.3GiB になる（[コンテナ版](container.md)の 2）。それに余裕を足し、3GB のサーバーで OS と reader のコンテナの分（約 512MiB）を残せる量
     - 変えるとき：メモリの大きいサーバーで、余裕があるときは増やす。ほかのコンテナを多く並べて、早く気づきたいときは減らす（ふだんの量より小さくすると、いつも危険になる）
   - `ARTICLE_INTAKE_STALL_MINUTES`（記事の取り込み（`article-intake`）を危険とする長さ。購読中のフィードがあるのに、最後に記事を取り込んでからこれを超えたら `critical`）
     - 既定の理由：数十のフィードを購読していれば、夜の静かな時間をまたいでも 12 時間記事が入らないことはなく、その日のうちに気づける
     - 変えるとき：購読が少ないか、更新のまれなフィードだけを購読していて、正常なのに鳴るときは延ばす。多くのフィードを購読していて、早く気づきたいときは縮める
   - `SUBSCRIPTION_FAILING_WARNING_HOURS`（取得に失敗し続けている購読（`subscription-fetch-failure`）を注意とする長さ。購読の取得状態が `failing` で、失敗が続いた長さ（失敗の開始時刻と購読を作った時刻の遅いほうから）がこれ以上なら `warning`。`stalled` は長さによらず `critical`）
     - 既定の理由：1 回の一時的な失敗（配信元の再起動、短い障害）は次の取得で直ることが多く、1 日続けば利用者が見に行く値打ちがある
     - 変えるとき：不安定な配信元が多く、すぐ直る失敗で正常なのに出るときは延ばす（最大の 720 時間は、`stalled` になる 30 日と同じで、それより長いと注意より先に危険になる）。早く気づきたいときは縮める
   - `SUBSCRIPTION_QUIET_DAYS`（長く新しい記事のない購読（`subscription-quiet`）を注意とする長さ。取得状態が `active` の購読で、本人の受信箱にあるその購読の記事の、いちばん新しい公開日時からこれを超えたら `warning`。記事が 1 件もない購読は、この値によらず、購読を作ってから 30 日を超えたら `warning`）
     - 既定の理由：月に 1 回ほどしか出ないフィードでも 3 か月は空かず、配信が止まったと見てよい
     - 変えるとき：季節ごとや年に数回しか出ないフィードを多く購読していて、正常なのに出るときは延ばす。配信が止まったことに早く気づきたいときは縮める
   - `LANGUAGE_DETECTION_PER_JOB_COUNT`（記事の言語の判定で、1 つの仕事が判定する数。拾う仕事は記事 × 入力元の組で数え、記事を指定した仕事は記事で数える。記事を指定した、訳すかどうかを決める仕事も同じ数で分ける）
     - 既定の理由：判定は Rust で 1 件数 ms〜数十 ms で、10 件なら 1 つの仕事が短く終わる
     - 変えるとき：記事が多く、判定が追いつかないときは増やす
   - `ARTICLE_ANALYSIS_PER_JOB_COUNT`（新しい記事の解析と、拾い直しで、1 つの仕事に入れる記事の数）
     - 既定の理由：遡及と同じく 100 件で、埋め込みの計算と書き込みが 1 秒ほどで終わる
     - 変えるとき：遅いサーバーで 1 つの仕事が長いときは減らす
   - `ANALYSIS_BACKFILL_PER_JOB_COUNT` と `ANALYSIS_BACKFILL_SCAN_PER_JOB_COUNT`（記事の解析の遡及で、1 つの仕事が解析する記事の数と、たどる記事の数）
     - 既定の理由：1 つの仕事が 1 秒ほどで終わり、仕事のあいだに API の書き込みが入れる。たどる数は、解析済みの記事が続いても 1 つの仕事が長くならないための上限
     - 変えるとき：記事が多く、遡及を早く終えたいときは増やす。遅いサーバーで、遡及の間に API が遅れるときは減らす
   - `ANALYSIS_REPICK_PER_SCHEDULE_COUNT`（記事の解析の拾い直しで、1 回の区切りに拾う記事の数）
     - 既定の理由：取り込んで 1 日以内に解析を待つ記事は、ふつう数十件で、1,000 件なら区切り 1 回で拾い終わる
     - 変えるとき：1 日に取り込む記事が数万件で、拾い直しが追いつかないときは増やす
   - `SEARCH_INDEX_PER_JOB_COUNT`（検索の索引の仕事が、1 つで索引する記事の数。待ちが残れば続きの仕事を積む）
     - 既定の理由：索引の書き込みは重いので、1 つの仕事を短くし、仕事のあいだに取得や API の書き込みが入れるようにする。新しい記事は連鎖と続きの仕事で流しきるので、流す速さはこの数ではなく処理の速さで決まる。本番では 10 分に 10 件を超える流入の時間帯があり、全文を抜いた記事は索引を 2 回書くが、50 件の仕事を続けて流せば、待ちは遅れとみなす長さ（20 分）の中に収まる
     - 変えるとき：遅いサーバーで 1 つの仕事が長く、取得や API が待たされるときは減らす。仕事の数を減らしたいときは増やす
   - `SEARCH_INDEX_BACKFILL_PER_SCHEDULE_COUNT`（検索の索引の遡及と作り直しで、1 回の裏の区切りに索引の待ちに入れる記事の数。新しい記事の待ちがないときだけ入れる）
     - 既定の理由：遡及の量は記事の総数で、取得の量で上が決まらないので、区切りごとの数で速さを抑える。1 日の上限は 100 件 × 144 区切り ＝ 14,400 件で、数千件の記事の作り直しが 1 日で終わる
     - 変えるとき：記事が多く、遡及や作り直しを早く終えたいときは増やす。遡及の間に取得や API が遅れるときは減らす
   - `TAG_JUDGE_PER_JOB_COUNT`（自動のタグ付けの判定の仕事が、1 つで処理する判定待ちの行の数）
     - 既定の理由：1 人のタグ 100 個 × 記事数件の判定待ちを、1 つの仕事で数百 ms に収める
     - 変えるとき：記事とタグが多く、判定待ちが減らないときは増やす
   - `TAG_REJUDGE_PER_JOB_COUNT`（判定し直しの仕事が、1 つで判定する受信箱の記事の数）
     - 既定の理由：判定待ちの仕事と同じ量で、1 つの仕事を短くし、受信箱の全部は続きの仕事で進める
     - 変えるとき：受信箱が大きく、判定し直しが長くかかるときは増やす
   - `TAG_REJUDGE_STALLED_PER_SCHEDULE_COUNT`（1 回の区切りで拾う人の数。判定し直しの止まった人、統計の求め直しで版を上げる人、判定待ちの行が残った人のそれぞれに当てる）
     - 既定の理由：数人で使う規模では、どの用途でも、当てはまる人を区切り 1 回で拾い終わる
     - 変えるとき：利用者が数百人を超えるときは増やす
   - `BELL_JUDGE_PER_JOB_COUNT`（ベルの判定で、1 回の取得の仕事が判定する記事の数。公開日時の新しい順で、残りは判定しない）
     - 既定の理由：ベル 100 個 × 8 語の文字列の検索を、1 回の取得の仕事の中で短く終える。1 回の取得で 50 件を超える新しい記事は少ない
     - 変えるとき：一度に多くの記事を出すフィードで、通知が届かない記事が出るときは増やす。取得の仕事が遅れるときは減らす
   - `ACTIVITY_MIN_VIEW_SECONDS`（記事の閲覧を記録する、読んでいた時間の下限。これより短い閲覧は記録しない）
     - 既定の理由：j/k で送っただけの記事を残さず、見出しを流し見るより長く、短い記事でも読めば超える長さ
     - 変えるとき：記事を開いてすぐ閉じる閲覧まで残したいときは縮める（0 なら捨てない）。流し読みが記録に混ざるときは延ばす
   - `TRANSLATION_LONG_THRESHOLD_CHARS`（自動の翻訳で、長文の段階にする、送る本文の文字数）
     - 既定の理由：3,000 文字を超える本文は、送るトークンの大半を占める。長文だけを安いモデルにすれば、費用の多くを抑え、短い記事の訳の質は保てる
     - 変えるとき：費用を抑えたいときは下げ、質を上げたいときは上げる
   - `TRANSLATION_DECIDE_PER_JOB_COUNT`（5 分おきの定期実行が、まだ決めていない記事を拾って訳すかどうかを決める仕事が、1 回で決める数。言語の判定のあとに連鎖で積む、記事を指定した仕事の数は `LANGUAGE_DETECTION_PER_JOB_COUNT`）
     - 既定の理由：決めるのは DB の読み書きだけで、100 件でも 1 つの仕事が短く終わる
     - 変えるとき：取り込む外国語の記事が多く、決めるのが追いつかないときは増やす
   - `TRANSLATION_SEND_PER_JOB_COUNT`（1 つのバッチで送る記事の数）
     - 既定の理由：5 分の区切りごとに 1 つ送り、ふつうの取り込みの量なら 1 回で送りきる。1 つのバッチの結果を書く仕事も長くならない
     - 変えるとき：外国語の記事が多く、送るのが追いつかないときは増やす
   - `TRANSLATION_BATCH_CHECKS_PER_SCHEDULE_COUNT`（1 回の定期実行で、結果を見にいくバッチの数）
     - 既定の理由：バッチはふつう 1 時間以内に終わり、5 分ごとに 1 つ送るので、見にいく数は 10 個で足りる
     - 変えるとき：バッチが長くかかり、見にいくのが追いつかないときは増やす
   - `RETRANSLATION_COPY_PER_SCHEDULE_COUNT`（訳し直しの結果を、同じ元記事の記事に写す、1 回の定期実行の行の数）
     - 既定の理由：同じ元記事の記事はふつう数件で、100 行なら 1 回で写し終わる
     - 変えるとき：同じ記事を多くのフィードが載せ、写すのが追いつかないときは増やす

3. **決定に書いた固定の値は、一覧に「変えられない」として、次の名前で載せる。** 値と単位は、もとの決定と同じにする。もとの決定の値を変えるときは、同じ PR でこの表も直す。

   | もとの決定 | 名前（値・単位） |
   |---|---|
   | [仕事の流し方](jobs.md)の 1、2、5 | `jobPollIntervalSeconds`（5 秒）、`innerJobConcurrencyCount`（2。内の仕事の本数）、`fetchJobConcurrencyCount`（32。外の仕事の本数）、`fetchJobShareRatio`（0.25。区分ごとの予算の取り分）、`rustWorkAreaConcurrencyCount`（1。Rust の作業の領域の数）、`jobRetryDelayMinutes`（1 分）、`jobMaxAttemptsCount`（3 回）、`jobLeaseMinutes`（15 分。取得の借りも同じ） |
   | [仕事の流し方](jobs.md)の 7、8、9 | `fetchIntervalCeilingDays`（1 日）、`fetchPaceWindowDays`（7 日）、`fetchPaceSampleCount`（50 件）、`fetchPaceDivisor`（3。記事の平均の間隔の 3 分の 1）、`fetchFailureWindowDays`（30 日）、`stalledFetchIntervalDays`（7 日）、`discordRateLimitLowestSeconds`（1 秒） |
   | [仕事の流し方](jobs.md)の 11 | `slotWindowDays`（28 日）、`slotSampleCount`（700 件）、`slotMinDays`（7 日）、`slotWidthMinutes`（30 分）、`slotRatio`（0.6）、`slotMinHitDays`（3 日）、`slotRetryMinutes`（60 分） |
   | [仕事の流し方](jobs.md)の 12 | `scheduleIntervalMinutes`（5 分） |
   | [保存容量と古い記事の片付け](retention.md)の 2〜5、8 | `articleLanguageRowBytes`（512 バイト）、`articleTranslationRowBytes`（512 バイト）、`articleTagRowBytes`（256 バイト）、`tagSimilarityRowBytes`（256 バイト）、`storageEvictionPerDayCount`（10 回）、`removalRetentionDays`（30 日。[差分同期](sync.md)の 3 も同じ）、`articleRowBytes`（2KiB）、`inboxRowBytes`（512 バイト）、`removalRowBytes`（256 バイト）、`extractionRowBytes`（256 バイト）、`contentRowBytes`（256 バイト。PDF の管理行も同じ）、`candidateRowBytes`（128 バイト）、`feedCategoryRowBytes`（128 バイト）、`analysisRowBytes`（256 バイト）、`storageReclaimStartRatio`（0.9）、`storageReclaimTargetRatio`（0.8）。8 のフィードの予算の片付けの 90%・80% と 1 日 10 回は、`storageReclaimStartRatio`・`storageReclaimTargetRatio`・`storageEvictionPerDayCount` と同じ（回数はフィードごとに数える） |
   | [裏の仕事の実行状況](system-status.md)の 1、3、6、12、13、15 | `errorKindChars`（64 文字。失敗の種類の長さ）、`systemSampleIntervalMinutes`（10 分。標本の止まりの注意も同じ）、`systemStatusReuseSeconds`（15 秒）、`jobQueueCountsReuseSeconds`（1 秒。今の状態のジョブの表の数の使い回し）、`adminStatusNotifyCoalesceSeconds`（1 秒）、`healthWindowMinutes`（60 分。諦めた仕事・途中で落ちた仕事・取得の失敗の割合を数える長さ）、`feedFailureLowestCount`（10 件）、`feedFailureWarningRatio`（0.25）、`feedFailureCriticalRatio`（0.5）、`samplingStallMinutes`（20 分）。保存容量の指標の 80% と 90% は `searchIndexStorageRatio` と `storageReclaimStartRatio` と同じ |
   | [差分同期](sync.md)の 4、9 | `initialSyncDays`（30 日）、`syncNotifyCoalesceSeconds`（1 秒） |
   | [クライアントの設定](settings.md)の 3、6 | `deletedSettingRetentionDays`（30 日）、`settingNameChars`（128 文字）、`settingClientChars`（32 文字）、`settingValueBytes`（8KB）、`settingValueDepthCount`（16 段）、`settingRequestItemsCount`（100 項目）、`settingRequestBytes`（1MB）、`settingItemsCount`（1,000）、`settingTotalBytes`（256KB） |
   | [あとで読むページ](saved.md)の 1、5 | `savedPageUrlChars`（2,048 文字）、`savedPageTitleChars`（300 文字）、`savedPageActiveCount`（2,000 件）、`savedPageTotalCount`（4,000 件）、`savedPageRemovalRetentionDays`（30 日） |
   | [記事の閲覧の記録](activity.md)の 3、5、6、8 | `activityBatchCount`（50 件）、`activityRetentionDays`（90 日）、`activityFutureOffsetMinutes`（5 分。読んでいた時間を切り詰めるときも同じ）、`activityPerUserCount`（20,000 行）、`activityLinkUrlChars`（2,048 文字）、`activitySummaryDefaultItemsCount`（20 件）、`activitySummaryItemsCount`（100 件）、`activitySummaryWorkspacesCount`（100 個）、`activitySummaryWorkspaceIdChars`（64 文字） |
   | [ワークスペース](workspaces.md)の 4、6 | `workspaceNameChars`（200 文字）、`markReadIdsCount`（90 件） |
   | [MCP サーバー](mcp.md)の 5、7、9、10 | `oauthUnusedClientDays`（1 日）、`oauthPendingClientsCount`（100）、`oauthAccessTokenMinutes`（60 分）、`oauthRefreshTokenDays`（30 日）、`folderNameChars`（200 文字）、`mcpMoveIdsCount`（90 件） |
   | [ユーザーと認証](accounts.md)の 7 | `accessTokenBytes`（32 バイト） |
   | [記事の本文](content.md)の 2、4、12、14、17〜35 | `contentBytes`（256KB）、`trackingImageHighestPixels`（1px。幅と高さがともにこれ以下の画像を計測用として落とす）、`xPostUserNameChars`（15 文字）、`xPostIdDigitsCount`（20 桁）、`contentNoteGraceMinutes`（60 分）、`pageContentRetryDays`（1 日）、`sameHostIntervalSeconds`（1 秒）、`robotsReuseHours`（24 時間）、`robotsUnreachableReuseMinutes`（10 分）、`robotsOriginsCount`（1,000）、`robotsRedirectsCount`（5 回）、`robotsMatchStepsCount`（200 万回）、`pageTextLowestChars`（100 文字）、`srcsetHighestWidthPixels`（2,560px）、`srcsetHighestDensity`（3 倍）、`teaserGrowthFactor`（2 倍。前半を足した本文がこれを超えるなら残さない）、`pageImageLinksCount`（12 個）、`pageImageRequestsCount`（36 回）、`pageImageBytes`（25MiB）、`pageImageSeconds`（45 秒）、`pageLinkRedirectsCount`（5 回）、`pageLinkHtmlCandidatesCount`（3 候補）、`pageImageLowestWidthPixels`・`pageImageLowestHeightPixels`（80×60px）、`pageImageAreaFactor`（1.1 倍）、`imageDecodeSidePixels`（10,000px）、`imageDecodePixelsCount`（4,000 万）、`imageDecodeBytes`（200MiB）、`leadParagraphLowestChars`（20 文字）、`leadImagesCount`（3 枚）、`leadComparedImagesCount`（12 枚）、`letterboxLowestRatio`（0.5。帯を除くと縦か横がこれ未満になる画像は一致としない）、`imgurPostsCount`（12 件）、`youtubeVideoIdChars`（11 文字）、`oembedRedirectsCount`（5 回）、`youtubeVideosPerArticleCount`（12 件。全文の印に画像を足すために、記事 1 件で oEmbed を取る動画と、プレイヤーのページを取る Speaker Deck のスライドの合計）、`youtubeOembedPerFetchCount`（10 件。1 回の取得で、記事のサムネイルのために oEmbed を取る記事）、`youtubeOembedPerFetchSeconds`（30 秒。同じく、順番待ちを含めた長さ）、`speakerdeckIdChars`（24 文字か 32 文字。Speaker Deck のスライドの ID の長さ）、`speakerdeckPagePerFetchCount`（10 件。1 回の取得で、記事のサムネイルのために Speaker Deck のスライドのページを取る記事）、`speakerdeckPagePerFetchSeconds`（30 秒。同じく、順番待ちを含めた長さ）、`pdfPagesCount`（1,000 ページ。文字を抜く PDF のページ数の上限）、`pdfTextSeconds`（10 秒。PDF から文字を抜く時間の上限）、`pdfProcessMemoryBytes`（400MiB。PDF の文字を抜く子のプロセスのアドレス空間の上限）、`pdfProcessKillSeconds`（15 秒。PDF の文字を抜く子のプロセスを、起こしてから止めるまで）。PDF の文字の大きさの上限と下限は `contentBytes` と `pageTextLowestChars` と同じ。`thumbnail_url` と Speaker Deck の表紙の画像の URL の長さは `imageUrlChars`、`title` と `author_name` の長さは `pageArticleTitleChars` と同じ。取得の期限と大きさは、[外への取得の共通の守り](fetch.md)の行に載せる |
   | [画像の中継とサムネイル](images.md)の 2、3、6、7、8 | `imageSignatureBytes`（16 バイト。base64url で 22 文字）、`imageKeyBytes`（32 バイト）、`imageFetchRedirectsCount`（5 回）、`imageCacheDays`（30 日）、`imageUrlChars`（2,000 文字）、`thumbnailTrackingHighestPixels`（2px。幅か高さが 1〜2 と書かれた画像はサムネイルにしない）、`iconCheckIntervalDays`（30 日） |
   | [長く続く応答の共通の守り](long-responses.md)の 2〜4 | `pdfResponsesPerUserCount`（4 本。PDF を配る API で、同じ利用者に同時に送っている応答）、`pdfResponsesCount`（32 本。同じく、全体）、`pdfResponseMinutes`（5 分。PDF を配る応答を、送り始めてから送り終えるまでの期限）、`imageResponsesPerUserCount`（16 本。画像の中継で、同じ利用者に同時に送っている応答）、`imageResponsesCount`（64 本。同じく、全体）、`imageResponseMinutes`（1 分。画像の中継の応答を、送り始めてから送り終えるまでの期限）、`pageContentOnOpenCount`（1 つ。読者が開いたときの全文の抜き取りの、全体の同時の数）、`pageContentOnOpenJobsPerUserCount`（8 件。開いたときに積む印の付いた抜く仕事の、利用者ごとのまだ終わっていないもの）、`subscribeRequestsPerUserCount`（2 本。購読の手続きの、REST と MCP を合わせた同じ利用者の同時の数）、`subscribeRequestsCount`（8 本。同じく、全体）、`discordRequestsPerUserCount`（2 本。Discord の接続と購読の手続きの、同じ利用者の同時の数）、`discordRequestsCount`（8 本。同じく、全体）、`subscribeRequestMinutes`（2 分。購読の手続きの 1 回のリクエスト全体の期限）、`discordRequestMinutes`（2 分。Discord の接続と購読の手続きの 1 回のリクエスト全体の期限）、`syncNotifyConnectionsPerUserCount`（8 本。同期の通知の WebSocket の、同じ利用者の接続）、`syncNotifyConnectionsCount`（512 本。同じく、全体）、`adminStatusConnectionsPerUserCount`（4 本。管理者の知らせの WebSocket の、同じ利用者の接続）、`adminStatusConnectionsCount`（16 本。同じく、全体） |
   | [外への取得の共通の守り](fetch.md)の 2、3 | `feedFetchSeconds`（15 秒）、`feedFetchBytes`（5MiB）、`pageFetchSeconds`（10 秒。記事のページとサイトマップ）、`pageFetchBytes`（3MiB）、`pdfFetchSeconds`（60 秒）、`imageFetchSeconds`（15 秒。画像の中継と本文の画像）、`imageFetchBytes`（10MiB。画像の中継とアイコン）、`pageLinkImageBytes`（5MiB。本文の画像）、`pageLinkHtmlBytes`（3MiB。本文の画像のページ）、`iconFetchSeconds`（5 秒。アイコンとアイコンのページ）、`iconPageBytes`（2MiB）、`oembedFetchSeconds`（10 秒）、`oembedFetchBytes`（64KiB）、`sitemapFileBytes`（10MiB。取る量と伸ばしたあとの大きさ）、`robotsFetchSeconds`（10 秒）、`robotsBytes`（500KiB）、`discordRestSeconds`（10 秒）、`discordRestBytes`（2MiB）、`fetchBudgetMinutes`（15 分。裏の仕事の取得のもとごとに、ホストを問わず相手の応答を待った時間の合計の予算。使い切ったもとの仕事を後回しにする）、`fetchBudgetWindowMinutes`（60 分。予算を数える長さ）。PDF の大きさは 1 の `PDF_MAX_MIB` |
   | [フィードの移転先候補](feed-relocation.md)の 2 | `relocationPageBytes`（512KiB）、`relocationLinkScanChars`（524,288 UTF-16 コード単位）、`relocationTriesCount`（3 件）、`relocationSeconds`（5 秒） |
   | [Discord チャンネルの購読](discord.md)の 3、7 | `discordInitialMessagesCount`（20 件）。アイコンを探す 30 日は `iconCheckIntervalDays` と同じ |
   | [記事の言語判定](article-language.md)の 2、3 | `languageSampleChars`（2,000 文字。先頭・中央・末尾の各 666 文字は、ここから導く）、`languageLowestChars`（40 字。判定入力の Unicode Alphabetic の文字）、`languageKanaLowestChars`（3 字。40 字未満でも日本語とする、判定入力のかな（Script が `Hiragana` か `Katakana`）の文字）、`languageLowestScore`（0.8）、`languageLowestScoreGap`（0.2） |
   | [記事の解析](article-analysis.md)の 2、4、5、7〜10 | `analysisWaitMinutes`（60 分）、`analysisRepickWindowDays`（1 日）、`staleCandidateGraceDays`（1 日）、`embeddingInputChars`（2,000 コードポイント）、`embeddingInputTokensCount`（512 トークン）、`feedCategoriesCount`（10 個）、`candidateBodyChars`（20,000 コードポイント）、`candidatePhraseWordsCount`（3 語。空白 1 つで 2〜3 語続く並びを 1 つの候補にする）、`candidatesPerArticleCount`（50 個）、`candidateLowestChars`・`candidateHighestChars`（2〜40 コードポイント）、`analysisChainStorageRatio`（0.9）、`analysisBackfillStorageRatio`（0.8） |
   | [記事のキーワード検索](article-search.md)の 1〜3 | `searchTermLowestChars`（3 文字）、`searchTextChars`（20,000 文字）、`searchIndexBytesFactor`（8 倍）、`searchIndexRowBytes`（512 バイト）、`searchIndexStorageRatio`（0.8） |
   | [記事のタグ](tags.md)の 1、3、4、7 | `tagCandidateWindowDays`（30 日）、`tagCandidateItemsCount`（100 件）、`tagCandidatePoolCount`（200 件）、`boilerplateLowestArticlesCount`（10 件）、`boilerplateRatio`（0.5）、`tagCandidateReuseSeconds`（60 秒）、`tagRejectionsCount`（1,000 語）、`rejectKeyLowestChars`・`rejectKeyHighestChars`（2〜40 コードポイント）、`restoreKeyChars`（200 コードポイント）、`tagsCount`（100 個）、`tagNameChars`（64 コードポイント）、`tagDescriptionChars`（140 コードポイント）、`tagRemovalRetentionDays`（30 日）、`articleTagRemovalRetentionDays`（30 日） |
   | [自動のタグ付け](auto-tagging.md)の 1〜3、6、7 | `tagPositiveWeight`（0.5）、`tagScoreThreshold`（4.5）、`tagWordBonus`（3）、`tagStatsSampleCount`（2,000 件）、`tagStatsLowestCount`（100 件）、`tagStatsGrowthFactor`（2 倍）、`tagStatsLowestStdDev`（0.001）、`similaritySaveThreshold`（1.0）、`rejudgeDelaySeconds`（60 秒）、`rejudgeStallMinutes`（10 分。位置を最後に動かしてから止まったとみなすまで）。7 の 90% は `analysisChainStorageRatio` と同じ |
   | [通知](notifications.md)の 3、7、8、10〜14、16 | `bellsCount`（100 個）、`bellRemovalRetentionDays`（30 日）、`bellWordsCount`（8 個）、`bellWordsChars`（64 文字）、`bellStaleArticleDays`（1 日）、`bellJudgedBodyChars`（20,000 コードポイント）、`bellNotificationRetentionDays`（1 日）、`bellWindowMinutes`（10 分）、`bellWindowSinglesCount`（3 件）、`bellHourlyLimitCount`（20 通）、`bellLimitPeriodMinutes`（60 分）、`bellBundleDeadlineMinutes`（60 分）、`bellBundleLinesCount`（3 件）、`pushFeedNameChars`（80 コードポイント）、`pushArticleTitleChars`（200 コードポイント）、`pushEncryptedBytes`（4,096 バイト）、`pushHeaderBytes`（86 バイト） |
   | [Web Push](web-push.md)の 2、4、5 | `vapidTokenReuseHours`（6 時間）、`vapidTokenLifetimeHours`（12 時間）、`vapidRenewIntervalMinutes`（60 分）、`pushEndpointChars`（2,048 文字）、`pushPublicKeyBytes`（65 バイト）、`pushAuthSecretBytes`（16 バイト）、`pushSendSeconds`（15 秒）、`pushTtlHours`（12 時間）、`pushRetryAfterSeconds`（60 秒） |
   | [利用者の健全性の指標](user-health.md)の 3、4、7 | `subscriptionQuietEmptyDays`（30 日。受信箱に記事が 1 件もない購読を、購読を作ってから注意にするまで）。`bell-limited` の直近 24 時間は `bellNotificationRetentionDays` と同じ。`workspaceIds` の上限は `activitySummaryWorkspacesCount`・`activitySummaryWorkspaceIdChars` と同じ |
   | [記事の翻訳](translation.md)の 1、3、4、7〜9 | `translationDecideWaitMinutes`（60 分）、`translationDecideWindowDays`（1 日）、`translatedBodyChars`（60,000 文字）、`translatedBodyBytes`（256KB）、`translationBatchAttemptsCount`（3 回）、`translationBatchMarkMinutes`（60 分）、`translationRepairSeconds`（20 秒）、`translationRepairArticlesCount`（2 記事）、`translationRepairSegmentsCount`（4 断片）、`translationRepairChars`（4,000 文字）、`translationRepairOutputTokensCount`（8,192 トークン）、`staleTranslatingMinutes`（60 分）、`translateAttemptsCount`（3 回）、`translationModelRefreshDays`（1 日）、`translationInvalidRequestsCount`（3 件）、`translationOutputTokensCount`（64,000 トークン）、`translationCallMinutes`（10 分） |
   | [記事の一覧のページからのフィード](page-feeds.md)の 1、3、4 | `pageArticleGiveUpRetentionDays`（30 日。諦めた行を残す日数）、`pageArticleFutureToleranceDays`（1 日。見つけた時刻からこの長さ以上あとの公開日時は受けない）、`pageArticleRetryMinutes`（10・60・360・1440 分）、`pageArticleMaxAttemptsCount`（5 回）、`pageArticleCandidatesPerFeedCount`（1,000 行）、`pageArticleUrlChars`（2,048 文字）、`pageArticleTitleChars`（500 文字）、`pageArticleCandidateRowBytes`（256 バイト）、`pageArticlePerJobCount`（10 件。1 つの仕事が進める待ちの行） |
   | [記事の一覧のページから記事を見つける](page-feed-discovery.md)の 3、9、12 | `pageFeedCardsCount`（200 枚。1 つのページから読むカードと、基準と保留中の URL の集まり）、`pageFeedHeadingCardsCount`（3 枚。見出しのリンクで見つけた記事のカードがこれより少なければ、文字のあるリンクで探し直す。探し直したカードを使う下限も同じ）、`pageFeedLinkTextChars`（10 文字。見出しの代わりにするリンクの、空白を除いた文字数。コードポイントで数える）、`pageFeedCategoryCardsCount`（3 枚。同じ URL に向くリンクをカテゴリの印とみなす、記事にするまとまりのカードの数）、`pageLayoutMinUrlsCount`（5 件）、`pageLayoutOverlapRatio`（0.5。小さいほうの集まりに対する割合）、`pageLayoutUrlHashBytes`（16 バイト）、`pageLayoutAcceptAfterDays`（1 日）、`pageLayoutMaxHoldsCount`（2 回） |
   | [サイトマップから記事を見つける](page-feed-sitemaps.md)の 2〜9、13 | `sitemapRobotsLinesCount`（5 件）、`sitemapIndexDepthCount`（1 段）、`sitemapFilesCount`（20 個。最初に読む目次を除く）、`sitemapLocsPerFileCount`（50,000 件）、`sitemapFetchMinutes`（2 分）、`sitemapFetchCutoffMinutes`（10 分。順番待ちを含めた 1 回の取得）、`sitemapMatchedUrlsCount`（5,000 件。見た記録の上限も同じ）、`sitemapPrefixesCount`（5 個）、`sitemapPrefixChars`（200 文字）、`sitemapSeenRowBytes`（128 バイト）、`sitemapBaselineArticlesCount`（20 件。基準を作る回に取り込む記事）、`sitemapSiteCreatedUrlsCount`（5 件。同じ `lastmod` の URL がこれ以上ある時刻を、サイトを作った時刻とみなす）、`sitemapChangeRatio`（0.5）、`sitemapHoldsBeforeAcceptCount`（2 回）、`sitemapSeenRetentionDays`（30 日）、`sitemapPreviewFilesCount`（3 個。目次を含む）、`sitemapPreviewSeconds`（30 秒）、`sitemapPreviewGroupsCount`（20 個）、`sitemapPreviewGroupDepthCount`（1 段）、`sitemapPreviewExamplesCount`（3 件）。URL の長さは `pageArticleUrlChars` を使う |

   - 固定の値は、決定に書いたとおりの数で持つ。係数と割合（`slotRatio`、`tagScoreThreshold` など）は小数のままで、名前に単位を付けない
   - 環境変数の範囲の両端として決定に書いた値（`FETCH_INTERVAL_MINUTES` の最小の 10 分、`JOB_RUN_RETENTION_DAYS` の 1〜30 日など）は、1 の表の範囲として持ち、この表には載せない

4. **決定に出てこない値は、使う場所に残す。** たとえば、受ける大きさや長さの上限（OAuth の本文、OPML、タグの長さ）、外への取得の時間切れ（OpenID Connect。[外への取得の共通の守り](fetch.md)の 1 の対象外）、1 つの文の変数の数、片付けで表ごとに流す文の数（`SWEEP_ROUNDS`）、秘密の長さ（セッション、OAuth のコード）、同期の通知と管理者の知らせの WebSocket の生存確認（ping）の間隔、長く続く応答の上限に達したときの `Retry-After` の秒数（[長く続く応答の共通の守り](long-responses.md)の 3）。決定に書き足すときは、3 の表にも足す。

## 理由

- **環境変数にする値（1）：** [コンテナ版](container.md)の 11 の「運用で変えたい値」に当たるものを、`src/` の数の定数（2026-11-30 に約 260）から選んだ。1 つの仕事・1 回の定期実行・1 つの文・1 日で扱う量と、間隔、時刻、残す日数、保存容量、長文の閾値、積み残しを遅れとみなす長さ。決定に数が書いていないもの（借りる回数、片付けの文の行の数など）も、運用で変えたい値なので載せる。
- **範囲の決め方（1）：**
  - 最小は、仕事が進む最小の値（1 件、1 回）か、決定に書いた下限。0 は受けない。0 にすると、仕事を分ける繰り返しが終わらない（解析、OPML の取り込み、言語の判定）、続きの仕事を限りなく積む（遡及、片付け）、判定しないまま済んだ印を付ける（タグの判定し直し）、取得や片付けが止まる、などが起きる。件数と回数の値は 1 で動く（2026-11-30 のコードで確かめた）。ただし片付けの 1 つの文の行の数は、種類ごとに 1 日に流す文の数が少なく、小さい値では記録が積もるだけなので、100 を最小にする。`ACTIVITY_MIN_VIEW_SECONDS` は 0 を受ける。0 なら短い閲覧を捨てる判定を飛ばすだけで、繰り返しや積み残しは起きない（[記事の閲覧の記録](activity.md)の 2）
  - 最大は、決定に書いた上限（取得の間隔の 7 日）か、既定の 10 倍ほどを目安に、次を超えない値にした：1 つの文の変数の数の決まり（100。言語の判定は記事の ID を 2 回並べるので 40 まで）、同時にメモリに持つ本文（本文を置く数と数え直す数は、1 件 256KB で 100 件の 25MB まで）、1 つのバッチの大きさ（翻訳は 1 件 60,000 文字まで送るので 500 件まで）。大きすぎる値は、API の書き込みを長く待たせ、気づきにくい遅れになるので、範囲の外として起動を止める
  - 目安から外れる主な最大：`FETCH_INTERVAL_MINUTES` は、取得に失敗し続けるフィードの間隔（[仕事の流し方](jobs.md)の 9）と同じ 7 日。`STORAGE_LIMIT_MIB` は、バイトにしても安全な整数に収まり、ふつうのディスクより十分大きい 16 TiB。`TRANSLATION_LONG_THRESHOLD_CHARS` は、送る本文の上限（[記事の翻訳](translation.md)の 3 の 60,000 文字）。`SEARCH_INDEX_PER_JOB_COUNT` は、既定の 10 倍の 500（索引の仕事は本文を 1 件ずつ読むので、同時にメモリに持つ本文の目安に当たらない。[記事のキーワード検索](article-search.md)の 3）。`SEARCH_INDEX_BACKFILL_PER_SCHEDULE_COUNT` は、`ANALYSIS_REPICK_PER_SCHEDULE_COUNT` と同じ 10,000（既定の 100 倍。区切りごとに待ちに入れる数で、1 つの仕事が書く量は `SEARCH_INDEX_PER_JOB_COUNT` で別に抑えるので、大きくしても 1 つの仕事は長くならない。作り直しを早く終えたいときのため）。`STORAGE_EVICTION_PER_JOB_COUNT` は、容量を誤って小さくしたときに、全体の片付けで 1 日に消える量を 5,000 件までにする 500（フィードの予算による片付けでは、フィードごとに 5,000 件）。`PDF_STORAGE_PERCENT` は、割合なので 100（保存容量の上限と同じ。PDF だけの上限を置かないのと同じになる）。`FEED_STORAGE_PERCENT` も同じく 100（1 つのフィードが全体の上限まで使える。フィードの予算による片付けは、全体の片付けと同じく使用量の 90% で始まる）。`FETCH_JOBS_MEMORY_MIB` は、最小を、`PDF_MAX_MIB` の最大の 100 MiB が予算の 4 分の 3 に収まる 134 MiB（どの外の仕事も、相手の区分の取り分を残して動けるように。[仕事の流し方](jobs.md)の 2）、最大を `STORAGE_LIMIT_MIB` と同じく大きな値にした 1 TiB（メモリの割り当てはデプロイごとに違い、上限で守るものはない）。積み残しを遅れとみなす長さは、最小を定期実行の間隔の 5 分（これより短いと、止まらずに動いていても遅れになる）、最大を 7 日（取得の間隔の上限と同じ。これより長く待つのを正常とする仕組みはない）にし、どの仕組みも同じ範囲にする。管理者への健全性の知らせは、続けて何回かの最大を 1 日分の標本（144 回）、知らせ直す間隔を 60 分（これより短いと、続いている詰まりの知らせが鳴り続けるだけ）〜7 日（積み残しを遅れとみなす長さの最大と同じ）にし、標本の時刻で比べるので標本の間隔の 10 分の刻みにする。`ACTIVITY_MIN_VIEW_SECONDS` は 60 秒（これより長い下限は、短い記事を読んだ閲覧まで捨てる）。健全性の指標の目安は、次のとおり。ジョブの表の遅れは、積み残しを遅れとみなす長さと同じ 5 分〜7 日。諦めた仕事の数は、1（1 件でも危険）〜1,000（ふつうは鳴らない）。メモリは、最小を計測の最大（約 1.2GiB）より大きい 1,280 MiB（これより小さいと、正常でも危険になる）、最大を 1 TiB。記事の取り込みの長さは、最小を既定の取得の間隔の 2 倍の 60 分、最大を取得の失敗を数え続ける 30 日（[仕事の流し方](jobs.md)の 9）。利用者の健全性の指標の目安は、次のとおり。失敗が続いた長さは、最小を 1 時間、最大を `stalled` になる 30 日の 720 時間（これより長いと、注意より先に危険になる）。長く記事のない長さは、最小を 7 日（これより短いと、週に 1 回出るフィードでも出る）、最大を 10 年の 3,650 日（ふつうは出ない）。どれも、知らせる標本の時刻とは比べず、待った長さや数と比べるので、刻みは持たない
- **同じ記事の仕事の数を 1 つにまとめる（1 の `LANGUAGE_DETECTION_PER_JOB_COUNT`）：** 言語の判定は、拾う仕事も記事を指定した仕事も 10 件で、決定も同じ値（[記事の言語判定](article-language.md)の 5）。別々に変える理由がない。
- **裏の仕事の区切りと標本を分ける（1 の `BACKGROUND_INTERVAL_MINUTES`）：** 標本は、時間の変化を同じ間隔で比べるためのもので、間隔が変わるとグラフの区切りと欠けの見分けが崩れる（[裏の仕事の実行状況](system-status.md)の 3）。裏の仕事の区切りを変えても、標本は 10 分のまま取る。
- **容量の片付けの量は変えられ、回数は固定（1、3）：** 1 日に消す量の上限は、誤った容量の設定への守り。量だけを変えられるようにし、1 日 10 回は固定のままにすると、上限は「量 × 10」で読み取れる。フィードの予算による片付け（[保存容量と古い記事の片付け](retention.md)の 8）も同じ量と回数で、回数はフィードごとに数えるので、上限はフィードごとに「量 × 10」になる。
- **既定の理由と変えるときを書く（2）：** 形が正しくない値で起動を止めるので、使う人が範囲と意味を知らずに書き換えると、起動しない。既定がなぜその値かと、どういうときに変えるかを `.env.example` に書けば、変える必要のない人は空のまま使い、変える人も向きを間違えない。
- **固定の値を名前で並べる（3）：** どの値が決定に縛られているかを、コードの 1 か所で見られる。値の理由はもとの決定にあるので、ここでは繰り返さない。
- **固定の値は小数のままにする（3）：** 環境変数で受けないので、整数と範囲の形（[コンテナ版](container.md)の 11）に合わせる必要がない。決定と同じ書き方なら、見比べやすい。

## 検討した代替案

- **既定と範囲を、もとの決定にだけ書く：** 決定と同じ値を 2 か所に書かずに済む。ただ、何をどの環境変数で変えられるかを見るのに、決定を十数個読むことになる。
- **固定の値を、もとの決定を指すだけにして、名前を並べない：** 表が短くなる。ただ、実装の一覧の名前が決まらず、移す PR ごとに名前の付け方がぶれる。
- **扱う量の上限を、既定の何倍と決まりで決める：** 値ごとに考えずに済む。ただ、1 つの文の変数の上限や、1 件の重さが値ごとに違い、決まりだけでは壊れる値が出る。

## 見直す条件

- 1 の範囲の値で動かして、仕事が長すぎる、API が待たされる、などが見つかったとき。範囲を狭める。
- 利用者が数百人を超え、既定の量では追いつかなくなったとき。既定を上げる。
- 4 の値を変えたいという声が出たとき。決定に書いて 3 に載せるか、運用で変えたい値として 1 に載せるかを決める（[コンテナ版](container.md)の 11）。
