/**
 * 設定できる数の値の一覧（docs/decisions/container.md の 11、12、docs/decisions/config-values.md）。
 * 決定に書いた固定の値（FIXED_VALUES）もここに置く。決定に数を書いた値を実装するときは、この一覧に載せる。
 *
 * 環境変数で変えられる値の、名前、環境変数の名前、既定、範囲、単位、もとの決定、既定の理由、変えるときを
 * ここに集める。使う値は resolve-config-values.ts が起動したときに 1 回だけ求め、`Platform` の
 * `configValues` で渡す。使う側は名前で読むだけにし、環境変数・既定・範囲を書かない。
 *
 * `.env.example` の数の値の節と、セルフホストの手引き（docs/self-hosting.md）の設定の表は、この一覧から
 * `node scripts/config-docs.mjs` で作る。Markdown だけの PR でも、依存を入れずに Node だけで食い違いを
 * 確かめるため、このファイルは次を守る（container.md の 12）
 * - ほかのモジュールを読み込まない（`import type` も使わない）
 * - 型を消すだけで JavaScript になる書き方だけにする（tsconfig.config-values.json の erasableSyntaxOnly）
 *
 * 環境変数にする値を足すか変えたら、`pnpm config:docs` で `.env.example` の数の値の節とセルフホストの手引きの
 * 表を作り直し、一緒にコミットする（CI で、依存を入れる前に食い違いを検査している）。
 */

/** 値の単位。名前の最後の単位（_MINUTES など）と合わせる */
export type ConfigValueUnit =
  | "seconds"
  | "minutes"
  | "hours"
  | "days"
  | "mib"
  /** 百分率の整数（0〜100） */
  | "percent"
  | "chars"
  /** 件数 */
  | "count"
  /** 行数 */
  | "rows"
  /** 人数 */
  | "users"
  /** 回数 */
  | "times"
  /** 個数（バッチなど） */
  | "batches"
  /** UTC の時刻の時（0〜23） */
  | "utcHour";

/** 環境変数で変えられる値の 1 行 */
export interface ConfigValueDefinition {
  /** 環境変数の名前。一覧の名前（キー）は、これを camelCase にしたもの */
  readonly env: string;
  readonly default: number;
  /** 範囲（両端を含む） */
  readonly min: number;
  readonly max: number;
  /** 刻み。この数の倍数だけを受ける。定期実行の区切りに合わせる値だけが持つ */
  readonly step?: number;
  readonly unit: ConfigValueUnit;
  /** もとの決定（docs/decisions/ からの相対のファイルと、項の番号） */
  readonly decision: { readonly file: string; readonly item: string };
  /** 何の値か（手引きの表と `.env.example` に出す） */
  readonly summary: string;
  /** なぜその既定か */
  readonly reason: string;
  /** どういうときに変えるか */
  readonly whenToChange: string;
}

export const CONFIG_VALUES = {
  fetchIntervalMinutes: {
    env: "FETCH_INTERVAL_MINUTES",
    default: 30,
    min: 10,
    max: 10080,
    unit: "minutes",
    decision: { file: "jobs.md", item: "6" },
    summary: "フィードを定期取得する間隔の下限",
    reason:
      "記事の多いフィードでも、新しい記事に気づくまで平均 15 分で済み、相手への取得は 1 フィード 1 日 48 回まで。静かなフィードは、記事の出るペースに合わせて自動で 1 日まで延びる",
    whenToChange:
      "相手への取得を減らしたい、または速く気づかなくてよいときは延ばす。新しい記事に早く気づきたいときは縮める（10 分より短くはできない）。最大の 7 日は、取得に失敗し続けるフィードの間隔と同じ",
  },
  feedLeaseRoundsPerScheduleCount: {
    env: "FEED_LEASE_ROUNDS_PER_SCHEDULE_COUNT",
    default: 20,
    min: 1,
    max: 100,
    unit: "times",
    decision: { file: "jobs.md", item: "4" },
    summary: "1 回の定期実行で、取得の時期が来たフィードを借りる回数（1 回に 90 フィードまで）",
    reason:
      "1 回の定期実行で 1,800 フィードまで積め、数人で使う規模なら、時期の来たフィードを一度に積み終わる",
    whenToChange:
      "購読するフィードが数千を超え、時期の来たフィードが次の定期実行に持ち越されるときは増やす",
  },
  backgroundIntervalMinutes: {
    env: "BACKGROUND_INTERVAL_MINUTES",
    default: 10,
    min: 5,
    max: 60,
    step: 5,
    unit: "minutes",
    decision: { file: "jobs.md", item: "12" },
    summary:
      "記事の言語の判定、検索の索引、記事の解析の拾い直し、止まったタグの判定し直しを拾う区切り",
    reason:
      "新しい記事は前の処理が終わったら積む（連鎖）ので、区切りは取りこぼしを拾う役と検索の索引だけ。取得の時刻とは関係がなく、5 分の定期実行ごとに動かすと回数が増えるだけ",
    whenToChange:
      "遅いサーバーで裏の仕事を減らしたいときは延ばす。記事が多く、検索の索引が追いつかないときは縮める。定期実行（5 分）の区切りに合わせるので、5 の倍数だけ。裏の仕組みの標本は、この値によらず 10 分ごと。延ばしたら、裏の区切りで拾う仕組みの遅れとみなす長さ（*_BACKLOG_DELAY_MINUTES）も合わせて延ばす",
  },
  cleanUpUtcHour: {
    env: "CLEAN_UP_UTC_HOUR",
    default: 18,
    min: 0,
    max: 23,
    unit: "utcHour",
    decision: { file: "jobs.md", item: "12" },
    summary: "1 日 1 回の片付けを積む時刻（UTC の時）",
    reason:
      "日本時間の 3:00 で、日本の利用者が使っていない時間に、消す・数える重い書き込みをまとめる",
    whenToChange: "ほかの時間帯で使うときは、その地域の夜中の時刻にする",
  },
  opmlImportPerJobCount: {
    env: "OPML_IMPORT_PER_JOB_COUNT",
    default: 10,
    min: 1,
    max: 50,
    unit: "count",
    decision: { file: "jobs.md", item: "4" },
    summary: "OPML の取り込みで、1 つの仕事に入れるフィードの数",
    reason:
      "1 件ずつ別のフォルダに入れる最悪の場合でも、1 つの仕事が数十の文で終わり、API の書き込みを長く待たせない",
    whenToChange: "数千件の OPML を早く取り込みたく、CPU に余裕があるときは増やす",
  },
  feedContentPerJobCount: {
    env: "FEED_CONTENT_PER_JOB_COUNT",
    default: 30,
    min: 1,
    max: 100,
    unit: "count",
    decision: { file: "content.md", item: "4" },
    summary: "1 回の取得で本文を置く、新しい記事の数（超えた分は本文なしで取り込む）",
    reason:
      "1 回の取得で何十件も出るフィードでも、本文を置く書き込みで 1 つの仕事を長くしない。ふつうのフィードの 1 回の新しい記事は 30 件に収まる",
    whenToChange: "一度に多くの記事を出すフィードで、本文なしの記事が多いときは増やす",
  },
  pdfMaxMib: {
    env: "PDF_MAX_MIB",
    default: 20,
    min: 1,
    max: 100,
    unit: "mib",
    decision: { file: "content.md", item: "27" },
    summary:
      "記事の URL が PDF のときに、取って保管する PDF 1 つの大きさの上限（超えた PDF は保管せず、元の URL へのリンクだけにする）",
    reason:
      "ふつうの資料の PDF が収まる。取ってから文字を抜くまでメモリに持つ PDF の本体は、外の仕事の予算（FETCH_JOBS_MEMORY_MIB）の中に入り、記事のページの仕事の量（ページと本文の画像の 28MiB）を超えないので、既定では記事の中身の仕事の重なり方を変えない（文字を抜く子のプロセスの分は、Rust の作業の領域として別）",
    whenToChange:
      "大きな PDF の記事が多く、リンクだけになるのが困るときは増やす。ディスクが小さいときは減らす。28 より大きくすると、記事の中身の仕事 1 本が確保する量がこの値になり、同じ予算で重なる本数が減る。予算より大きくはできないので、予算（FETCH_JOBS_MEMORY_MIB）より大きくしたいときは、予算も増やす",
  },
  pdfStoragePercent: {
    env: "PDF_STORAGE_PERCENT",
    default: 25,
    min: 1,
    max: 100,
    unit: "percent",
    decision: { file: "content.md", item: "28" },
    summary:
      "保管した PDF の合計の上限。保存容量の上限（STORAGE_LIMIT_MIB）に対する割合。超える PDF は保管せず、元の URL へのリンクだけにする",
    reason:
      "フィードを出す側が PDF の記事を大量に出しても、保存容量の 4 分の 3 を、PDF でない記事と本文のために残す",
    whenToChange:
      "PDF の記事を多く読み、リンクだけになるのが困るときは増やす（PDF は記事と一緒にしか消えないので、届くと、記事が片付けられるまで新しい PDF はリンクだけになる）。PDF でない記事の保管を優先したいときは減らす",
  },
  pdfFetchesPerFeedPerDayCount: {
    env: "PDF_FETCHES_PER_FEED_PER_DAY_COUNT",
    default: 20,
    min: 1,
    max: 200,
    unit: "times",
    decision: { file: "content.md", item: "27" },
    summary:
      "1 つのフィードが、直前の 24 時間（UTC の 1 日ではない）に PDF を読みにいける回数。応答が PDF と分かった時点で、本文を読む前に 1 回分を確保し、そのあとの結果（保管した、時間切れ、大きさの上限を超えたなど）によらず数える。確保できなければ本文を読まず、元の URL へのリンクだけにする。記事の一覧のページとサイトマップから作るフィードでは、一時的な失敗としてやり直す",
    reason:
      "IR の資料のように PDF を出すフィードの 1 日の数が収まる。1 つのフィードが PDF の本文を読んで外の仕事の予算を持ち続けられる長さを、1 日に 20 回 × PDF の時間の上限（60 秒）で 20 分ほどに抑え、1 日に保管する量も、既定の大きさの上限（20MiB）で 400MiB ほどに抑える",
    whenToChange:
      "1 日に多くの PDF を出すフィードや、時間切れで試みを使い切るフィードで、リンクだけになるのが困るときや、記事の一覧のページとサイトマップから作るフィードで、見出しのない PDF の行が記事にならないのが困るときは増やす（増やすと、1 つのフィードが予算を持ち続けられる長さも延びる）",
  },
  storageLimitMib: {
    env: "STORAGE_LIMIT_MIB",
    default: 10240,
    min: 16,
    max: 16777216,
    unit: "mib",
    decision: { file: "retention.md", item: "1" },
    summary: "記事と本文の保存容量",
    reason:
      "数人で使い、数年分の記事を残せる大きさで、数十 GB のディスクの VPS でも、WAL と更新のときのバックアップ 1 組を合わせて収まる",
    whenToChange:
      "ディスクに余裕があり、古い記事を長く残したいときは増やす。ディスクが小さいときは減らし、WAL とバックアップの分の空きを残す。誤った値では起動しない",
  },
  feedStoragePercent: {
    env: "FEED_STORAGE_PERCENT",
    default: 5,
    min: 1,
    max: 100,
    unit: "percent",
    decision: { file: "retention.md", item: "8" },
    summary:
      "1 つのフィードが使ってよい保存容量の予算。保存容量の上限（STORAGE_LIMIT_MIB）に対する割合。フィードの使用量が予算の 90% 以上になったら、80% を目指してそのフィードの古い記事から片付ける",
    reason:
      "フィードを出す側が記事を大量に出しても、1 つのフィードが使えるのは保存容量の 20 分の 1 まで（超えうるのは、予算で断らないフィードのカテゴリの分だけ。retention.md の 8）。既定の 10 GiB で 512 MiB になる",
    whenToChange:
      "購読するフィードが少なく、1 つのフィードの古い記事を長く残したいときは増やす。1 つのフィードに容量を寄せさせたくないときは減らす。減らすと、予算を超えたフィードごとに 1 日 STORAGE_EVICTION_PER_JOB_COUNT × 10 件まで消える。減らしすぎると、フィードに載っている記事だけで予算が埋まり（スター付きの記事は予算に数えない）、そのフィードの新しい記事を保存できなくなる。予算が本文（256KB）や PDF（PDF_MAX_MIB）1 つより小さいと、それらはそのフィードには保存できない",
  },
  storageEvictionPerJobCount: {
    env: "STORAGE_EVICTION_PER_JOB_COUNT",
    default: 100,
    min: 1,
    max: 500,
    unit: "count",
    decision: { file: "retention.md", item: "4" },
    summary:
      "容量が圧迫したときに、1 つの仕事で消す記事の数。仕事は、全体の片付けで UTC の 1 日に 10 回まで、フィードの予算による片付けでフィードごとに 1 日 10 回まで",
    reason:
      "全体の片付けで 1 日に消すのは 1,000 件まで、フィードの予算による片付けではフィードごとに 1,000 件まで。容量を誤って小さくしても、全体の片付けでは 1 日で大量には消えない（フィードの予算による片付けで消える量は、フィードの数に比例して増える。retention.md の 8）",
    whenToChange:
      "取り込む量が多く、1 日に消せる量が追いつかないときは増やす。増やすと、容量を誤って小さくしたときに 1 日に消える量も増える（最大の 500 で、全体の片付けで 1 日 5,000 件、フィードの予算による片付けでフィードごとに 1 日 5,000 件）。増やすときは、消した記事の分だけ増える本文の書き留めと削除記録を消せるよう、CLEAN_UP_ROWS_PER_STATEMENT_COUNT も合わせて増やす",
  },
  storageMeasurementPerJobCount: {
    env: "STORAGE_MEASUREMENT_PER_JOB_COUNT",
    default: 30,
    min: 1,
    max: 100,
    unit: "count",
    decision: { file: "retention.md", item: "2" },
    summary: "使用量を数え直すときに、1 つの仕事で数える本文の数",
    reason: "本文のファイルを読む数を抑え、1 つの仕事を短くする",
    whenToChange: "本文が多く、数え直しが長くかかるときは増やす",
  },
  cleanUpRowsPerStatementCount: {
    env: "CLEAN_UP_ROWS_PER_STATEMENT_COUNT",
    default: 500,
    min: 100,
    max: 5000,
    unit: "rows",
    decision: { file: "jobs.md", item: "4" },
    summary: "1 日 1 回の片付けで、1 つの文で消す行の数",
    reason: "1 つの文が書き込みの錠を持つ時間を短くし、片付けの間も API の書き込みを待たせない",
    whenToChange:
      "利用者が多いか、容量の片付けで消す記事を増やして、消す記録が 1 日で消しきれないときは増やす。片付けは種類ごとに 1 日に数回の文しか流さないので、本文の書き留めは 1 日にこの値の 2 倍、削除記録は 3 倍までしか消えない。遅いディスクで、片付けの間に API が遅れるときは減らす",
  },
  subscriptionsPerUserCount: {
    env: "SUBSCRIPTIONS_PER_USER_COUNT",
    default: 500,
    min: 1,
    max: 5000,
    unit: "count",
    decision: { file: "subscriptions.md", item: "1" },
    summary:
      "1 人の利用者が持てる有効な購読の数。フィードの購読と Discord のチャンネルの購読を合わせ、ワークスペースをまたいで数える。上限に達したら新しい購読だけを断り、今ある購読は消さない",
    reason:
      "家族や小さなチームで使うなら、ふつうの使い方では当たらず、1 人が多数のフィードを購読して、取得と裏の仕事と保存容量を使う量を大まかに抑えられる",
    whenToChange:
      "上限に当たって新しい購読を断られる利用者が出て、サーバーに余裕があるときは増やす。利用者が多く、1 人の購読で取得や裏の仕事が重くなるときは減らす。減らしても今ある購読は消えず、数が上限を下回るまで新しい購読を断るだけ",
  },
  languageDetectionPerJobCount: {
    env: "LANGUAGE_DETECTION_PER_JOB_COUNT",
    default: 10,
    min: 1,
    max: 40,
    unit: "count",
    decision: { file: "article-language.md", item: "5" },
    summary:
      "記事の言語の判定で、1 つの仕事が判定する数（拾う仕事は記事 × 入力元の組で、記事を指定した仕事は記事で数える。記事を指定した、訳すかどうかを決める仕事も同じ数で分ける）",
    reason: "判定は Rust で 1 件数 ms〜数十 ms で、10 件なら 1 つの仕事が短く終わる",
    whenToChange: "記事が多く、判定が追いつかないときは増やす",
  },
  articleAnalysisPerJobCount: {
    env: "ARTICLE_ANALYSIS_PER_JOB_COUNT",
    default: 100,
    min: 1,
    max: 500,
    unit: "count",
    decision: { file: "article-analysis.md", item: "1、2" },
    summary: "新しい記事の解析と、拾い直しで、1 つの仕事に入れる記事の数",
    reason: "遡及と同じく 100 件で、埋め込みの計算と書き込みが 1 秒ほどで終わる",
    whenToChange: "遅いサーバーで 1 つの仕事が長いときは減らす",
  },
  analysisBackfillPerJobCount: {
    env: "ANALYSIS_BACKFILL_PER_JOB_COUNT",
    default: 100,
    min: 1,
    max: 1000,
    unit: "count",
    decision: { file: "article-analysis.md", item: "2" },
    summary: "記事の解析の遡及で、1 つの仕事が解析する記事の数（解析済みの記事は数えない）",
    reason:
      "1 つの仕事が 1 秒ほどで終わり、仕事のあいだに API の書き込みが入れる。たどる数は、解析済みの記事が続いても 1 つの仕事が長くならないための上限",
    whenToChange:
      "記事が多く、遡及を早く終えたいときは増やす。遅いサーバーで、遡及の間に API が遅れるときは減らす",
  },
  analysisBackfillScanPerJobCount: {
    env: "ANALYSIS_BACKFILL_SCAN_PER_JOB_COUNT",
    default: 1000,
    min: 1,
    max: 10000,
    unit: "count",
    decision: { file: "article-analysis.md", item: "2" },
    summary: "記事の解析の遡及で、1 つの仕事がたどる記事の数",
    reason:
      "1 つの仕事が 1 秒ほどで終わり、仕事のあいだに API の書き込みが入れる。たどる数は、解析済みの記事が続いても 1 つの仕事が長くならないための上限",
    whenToChange:
      "記事が多く、遡及を早く終えたいときは増やす。遅いサーバーで、遡及の間に API が遅れるときは減らす",
  },
  analysisRepickPerScheduleCount: {
    env: "ANALYSIS_REPICK_PER_SCHEDULE_COUNT",
    default: 1000,
    min: 1,
    max: 10000,
    unit: "count",
    decision: { file: "article-analysis.md", item: "2" },
    summary: "記事の解析の拾い直しで、1 回の区切りに拾う記事の数",
    reason:
      "取り込んで 1 日以内に解析を待つ記事は、ふつう数十件で、1,000 件なら区切り 1 回で拾い終わる",
    whenToChange: "1 日に取り込む記事が数万件で、拾い直しが追いつかないときは増やす",
  },
  pageArticleRepickPerScheduleCount: {
    env: "PAGE_ARTICLE_REPICK_PER_SCHEDULE_COUNT",
    default: 200,
    min: 1,
    max: 2000,
    unit: "count",
    decision: { file: "page-feeds.md", item: "5" },
    summary:
      "記事の一覧のページで見つけた URL のうち、次に試す時刻を過ぎたものがあるフィードを、1 回の裏の区切りで拾い直して仕事を積む数",
    reason:
      "見つけたときに仕事を積むので、拾い直すのは積めなかった仕事とやり直しだけ。数人で使う規模なら、1 回の区切りで拾い終わる",
    whenToChange: "一覧のページのフィードを数百購読し、拾い直しが区切りを越えて残るときは増やす",
  },
  pageFeedFetchIntervalMinutes: {
    env: "PAGE_FEED_FETCH_INTERVAL_MINUTES",
    default: 60,
    min: 30,
    max: 10080,
    unit: "minutes",
    decision: { file: "page-feed-discovery.md", item: "8" },
    summary:
      "記事の一覧のページから作るフィードを取りにいく間隔の下限。FETCH_INTERVAL_MINUTES より短ければ、そちらを使う",
    reason:
      "一覧のページはフィードより重く、サイトが機械に読ませるために出したものではない。1 時間おきなら、新しい記事に気づくまで平均 30 分で済み、相手への取得は 1 日 24 回まで",
    whenToChange:
      "相手への取得を減らしたいときは延ばす。新しい記事に早く気づきたいときは縮める（30 分より短くはしない）",
  },
  pageFeedNewPerFetchCount: {
    env: "PAGE_FEED_NEW_PER_FETCH_COUNT",
    default: 50,
    min: 1,
    max: 200,
    unit: "count",
    decision: { file: "page-feed-discovery.md", item: "5" },
    summary:
      "記事の一覧のページを 1 回読んだときに、待ちの行に入れる新しい URL の数。超えた分は次の取得で入れる",
    reason:
      "調べた一覧のページは 7〜42 件で、50 件なら購読したときの一覧をふつうは一度に入れられる。待ちの行は、フィードごとの仕事が 10 件ずつ進める",
    whenToChange:
      "一度に多くの記事を出す一覧のページで、新しい記事が次の取得まで待たされるときは増やす",
  },
  fetchJobsMemoryMib: {
    env: "FETCH_JOBS_MEMORY_MIB",
    default: 256,
    min: 134,
    max: 1048576,
    unit: "mib",
    decision: { file: "jobs.md", item: "2" },
    summary:
      "外へ取りにいく仕事が、取ってきた応答の本体を持つためのメモリの予算。仕事ごとに持ちうる最大の量を確保し、収まる分だけ重ねて動かす",
    reason:
      "ふつうのフィードの取得なら 25 本ほど、記事の中身の仕事なら 9 本ほど（フィードの取得に待ちがあり、その取り分を残すときは 6 本ほど）が重なる。常駐、Rust の作業の領域 1 つ分、開いたときの抜き取りの分と足しても、3GB のサーバーに OS と reader の分が残る（container.md の 2）",
    whenToChange:
      "遅い相手が多く、外の仕事が予算を待って取得や記事の本文が遅れるときに、コンテナのメモリの割り当てに余裕があれば増やす。目安は、割り当てから、sendo の常駐の約 1.2GiB、Rust の作業の領域 1 つ分の 400MiB、開いたときの抜き取りの分（1 つにつき約 430MiB）、reader と OS の分を引いた残りの半分まで。メモリが小さいときは減らす（最小の 134 は、PDF_MAX_MIB の最大の PDF を持つ仕事が、相手の区分の取り分を残しても 1 本動ける量。減らすと、フィードの取得と記事の中身の仕事が重なる本数が減る）",
  },
  searchIndexPerJobCount: {
    env: "SEARCH_INDEX_PER_JOB_COUNT",
    default: 50,
    min: 1,
    max: 500,
    unit: "count",
    decision: { file: "article-search.md", item: "3" },
    summary: "検索の索引の仕事が、1 つで索引する記事の数。待ちが残れば続きの仕事を積む",
    reason:
      "索引の書き込みは重いので、1 つの仕事を短くし、仕事のあいだに取得や API の書き込みが入れるようにする。新しい記事は連鎖と続きの仕事で流しきるので、流す速さはこの数ではなく処理の速さで決まる。本番では 10 分に 10 件を超える流入の時間帯があり、全文を抜いた記事は索引を 2 回書くが、50 件の仕事を続けて流せば、待ちは遅れとみなす長さ（20 分）の中に収まる",
    whenToChange:
      "遅いサーバーで 1 つの仕事が長く、取得や API が待たされるときは減らす。仕事の数を減らしたいときは増やす",
  },
  searchIndexBackfillPerScheduleCount: {
    env: "SEARCH_INDEX_BACKFILL_PER_SCHEDULE_COUNT",
    default: 100,
    min: 1,
    max: 10000,
    unit: "count",
    decision: { file: "article-search.md", item: "3" },
    summary:
      "検索の索引の遡及と作り直しで、1 回の裏の区切りに索引の待ちに入れる記事の数。新しい記事の待ちがないときだけ入れる",
    reason:
      "遡及の量は記事の総数で、取得の量で上が決まらないので、区切りごとの数で速さを抑える。1 日の上限は 100 件 × 144 区切り ＝ 14,400 件で、数千件の記事の作り直しが 1 日で終わる",
    whenToChange:
      "記事が多く、遡及や作り直しを早く終えたいときは増やす。遡及の間に取得や API が遅れるときは減らす",
  },
  feedFetchBacklogDelayMinutes: {
    env: "FEED_FETCH_BACKLOG_DELAY_MINUTES",
    default: 10,
    min: 5,
    max: 10080,
    unit: "minutes",
    decision: { file: "system-status.md", item: "2" },
    summary:
      "積み残し（feed-fetch。公開フィードの取得）を遅れとみなす長さ。待った長さ（いちばん古い待ちから測る）がこれを超えたら delayed",
    reason:
      "待ちが 1 回に拾える数以下で、止まらずに動いていれば待ちが超えない長さに、余裕を足した。5 分ごとの定期実行で拾うので、区切りの直前に時期の来たものは 5 分近く待つ。その 2 倍",
    whenToChange:
      "正常に動いているのに delayed が出続けるとき（遅いサーバーなど）は延ばす。遅れに早く気づきたいときは縮める（定期実行の 5 分の 2 倍より短くすると、正常でも delayed が出やすい）",
  },
  discordFetchBacklogDelayMinutes: {
    env: "DISCORD_FETCH_BACKLOG_DELAY_MINUTES",
    default: 10,
    min: 5,
    max: 10080,
    unit: "minutes",
    decision: { file: "system-status.md", item: "2" },
    summary:
      "積み残し（discord-fetch。Discord の購読の取得）を遅れとみなす長さ。待った長さ（いちばん古い待ちから測る）がこれを超えたら delayed",
    reason:
      "待ちが 1 回に拾える数以下で、止まらずに動いていれば待ちが超えない長さに、余裕を足した。5 分ごとの定期実行で拾うので、区切りの直前に時期の来たものは 5 分近く待つ。その 2 倍",
    whenToChange:
      "正常に動いているのに delayed が出続けるとき（遅いサーバーなど）は延ばす。遅れに早く気づきたいときは縮める（定期実行の 5 分の 2 倍より短くすると、正常でも delayed が出やすい）",
  },
  articleLanguageBacklogDelayMinutes: {
    env: "ARTICLE_LANGUAGE_BACKLOG_DELAY_MINUTES",
    default: 20,
    min: 5,
    max: 10080,
    unit: "minutes",
    decision: { file: "system-status.md", item: "2" },
    summary:
      "積み残し（article-language。記事の言語判定）を遅れとみなす長さ。待った長さ（いちばん古い待ちから測る）がこれを超えたら delayed",
    reason:
      "待ちが 1 回に拾える数以下で、止まらずに動いていれば待ちが超えない長さに、余裕を足した。連鎖で積むか、裏の区切り（既定で 10 分）で拾う。裏の区切りの 2 倍",
    whenToChange:
      "正常に動いているのに delayed が出続けるとき（遅いサーバーなど）は延ばす。BACKGROUND_INTERVAL_MINUTES を延ばしたら、延ばした分だけ合わせて延ばす。遅れに早く気づきたいときは縮める（拾う間隔より短くすると、正常でも delayed が出る）",
  },
  articleSearchBacklogDelayMinutes: {
    env: "ARTICLE_SEARCH_BACKLOG_DELAY_MINUTES",
    default: 20,
    min: 5,
    max: 10080,
    unit: "minutes",
    decision: { file: "system-status.md", item: "2" },
    summary:
      "積み残し（article-search。検索の索引）を遅れとみなす長さ。待った長さ（いちばん古い待ちから測る）がこれを超えたら delayed",
    reason:
      "待ちが 1 回に拾える数以下で、止まらずに動いていれば待ちが超えない長さに、余裕を足した。連鎖で積むか、裏の区切り（既定で 10 分）で拾う。裏の区切りの 2 倍。新しい記事の待ちを積んだ時刻の古い順に連鎖で流しきるので、流入の数によらず、いちばん古い待ちはこの中に収まる（多くのフィードを一度に購読した直後の山と、遡及の間は除く）",
    whenToChange:
      "正常に動いているのに delayed が出続けるとき（遅いサーバーなど）は延ばす。BACKGROUND_INTERVAL_MINUTES を延ばしたら、延ばした分だけ合わせて延ばす。遅れに早く気づきたいときは縮める（拾う間隔より短くすると、正常でも delayed が出る）",
  },
  articleAnalysisBacklogDelayMinutes: {
    env: "ARTICLE_ANALYSIS_BACKLOG_DELAY_MINUTES",
    default: 80,
    min: 5,
    max: 10080,
    unit: "minutes",
    decision: { file: "system-status.md", item: "2" },
    summary:
      "積み残し（article-analysis。新しい記事の解析）を遅れとみなす長さ。待った長さ（いちばん古い待ちから測る）がこれを超えたら delayed",
    reason:
      "待ちが 1 回に拾える数以下で、止まらずに動いていれば待ちが超えない長さに、余裕を足した。解析は本文を抜くのを最長 1 時間待つ。その 1 時間に裏の区切りの 2 倍を足した",
    whenToChange:
      "正常に動いているのに delayed が出続けるとき（遅いサーバーなど）は延ばす。BACKGROUND_INTERVAL_MINUTES を延ばしたら、延ばした分だけ合わせて延ばす。遅れに早く気づきたいときは縮める（拾う間隔より短くすると、正常でも delayed が出る）",
  },
  articleAnalysisBackfillBacklogDelayMinutes: {
    env: "ARTICLE_ANALYSIS_BACKFILL_BACKLOG_DELAY_MINUTES",
    default: 60,
    min: 5,
    max: 10080,
    unit: "minutes",
    decision: { file: "system-status.md", item: "2" },
    summary:
      "積み残し（article-analysis-backfill。記事の解析の遡及）を遅れとみなす長さ。待った長さ（最後に進んだ時刻と起動した時刻の新しいほうから測る）がこれを超えたら delayed",
    reason:
      "待ちが 1 回に拾える数以下で、止まらずに動いていれば待ちが超えない長さに、余裕を足した。遡及の仕事は続きの仕事で進み続けるので、待ちがあるのに 1 時間進まなければ止まっている",
    whenToChange:
      "正常に動いているのに delayed が出続けるとき（遅いサーバーで、遡及の仕事がほかの仕事の後ろで長く待つなど）は延ばす。止まったことに早く気づきたいときは縮める",
  },
  translationBacklogDelayMinutes: {
    env: "TRANSLATION_BACKLOG_DELAY_MINUTES",
    default: 120,
    min: 5,
    max: 10080,
    unit: "minutes",
    decision: { file: "system-status.md", item: "2" },
    summary:
      "積み残し（translation。記事の翻訳）を遅れとみなす長さ。待った長さ（いちばん古い待ちから測る）がこれを超えたら delayed",
    reason:
      "待ちが 1 回に拾える数以下で、止まらずに動いていれば待ちが超えない長さに、余裕を足した。5 分ごとに送り、バッチはふつう 1 時間以内に終わり、結果を 5 分ごとに見にいく。その合計に余裕を足した",
    whenToChange:
      "正常に動いているのに delayed が出続けるとき（バッチが長くかかる時期など）は延ばす。遅れに早く気づきたいときは縮める（バッチの結果を待つ長さより短くすると、正常でも delayed が出る）",
  },
  tagJudgeBacklogDelayMinutes: {
    env: "TAG_JUDGE_BACKLOG_DELAY_MINUTES",
    default: 20,
    min: 5,
    max: 10080,
    unit: "minutes",
    decision: { file: "system-status.md", item: "2" },
    summary:
      "積み残し（tag-judge。自動のタグ付けの判定）を遅れとみなす長さ。待った長さ（最後に進んだ時刻と起動した時刻の新しいほうから測る）がこれを超えたら delayed",
    reason:
      "待ちが 1 回に拾える数以下で、止まらずに動いていれば待ちが超えない長さに、余裕を足した。連鎖で積むか、裏の区切り（既定で 10 分）で拾う。裏の区切りの 2 倍",
    whenToChange:
      "正常に動いているのに delayed が出続けるとき（遅いサーバーなど）は延ばす。BACKGROUND_INTERVAL_MINUTES を延ばしたら、延ばした分だけ合わせて延ばす。遅れに早く気づきたいときは縮める（拾う間隔より短くすると、正常でも delayed が出る）",
  },
  tagRejudgeBacklogDelayMinutes: {
    env: "TAG_REJUDGE_BACKLOG_DELAY_MINUTES",
    default: 30,
    min: 5,
    max: 10080,
    unit: "minutes",
    decision: { file: "system-status.md", item: "2" },
    summary:
      "積み残し（tag-rejudge。自動のタグ付けの判定し直し）を遅れとみなす長さ。待った長さ（いちばん古い待ちから測る）がこれを超えたら delayed",
    reason:
      "待ちが 1 回に拾える数以下で、止まらずに動いていれば待ちが超えない長さに、余裕を足した。止まった判定し直しは、位置を最後に動かしてから 10 分たってから裏の区切りで拾う。その 10 分に裏の区切りの 2 倍を足した。数人で使う規模の受信箱なら、たどり終えるのは数分で、この中に収まる",
    whenToChange:
      "正常に動いているのに delayed が出続けるとき（遅いサーバーなど）は延ばす。BACKGROUND_INTERVAL_MINUTES を延ばしたら、延ばした分だけ合わせて延ばす。遅れに早く気づきたいときは縮める（拾う間隔より短くすると、正常でも delayed が出る）",
  },
  storageMeasureBacklogDelayMinutes: {
    env: "STORAGE_MEASURE_BACKLOG_DELAY_MINUTES",
    default: 60,
    min: 5,
    max: 10080,
    unit: "minutes",
    decision: { file: "system-status.md", item: "2" },
    summary:
      "積み残し（storage-measure。保存容量の集計）を遅れとみなす長さ。待った長さ（最後に進んだ時刻と起動した時刻の新しいほうから測る）がこれを超えたら delayed",
    reason:
      "待ちが 1 回に拾える数以下で、止まらずに動いていれば待ちが超えない長さに、余裕を足した。本文の大きさは取得の仕事ごとに測るので、数十のフィードを購読していれば、1 時間進まないことはない",
    whenToChange:
      "正常に動いているのに delayed が出続けるとき（購読が少なく取得がまばらなときなど）は延ばす。止まったことに早く気づきたいときは縮める",
  },
  pageArticleBacklogDelayMinutes: {
    env: "PAGE_ARTICLE_BACKLOG_DELAY_MINUTES",
    default: 30,
    min: 5,
    max: 10080,
    unit: "minutes",
    decision: { file: "system-status.md", item: "2" },
    summary:
      "積み残し（page-article。記事の一覧のページで見つけた URL を記事にすること）を遅れとみなす長さ。待った長さ（いちばん古い次に試す時刻から測る）がこれを超えたら delayed",
    reason:
      "待ちが 1 回に拾える数以下で、止まらずに動いていれば待ちが超えない長さに、余裕を足した。次に試す時刻を過ぎた行は、見つけたときの仕事か裏の区切り（既定で 10 分）で拾う。フィードごとの仕事が 1 件ずつ取るので、一覧の数十件を取り終えるのに数分かかる。裏の区切りの 2 倍に、その分の余裕を足した",
    whenToChange:
      "正常に動いているのに delayed が出続けるとき（遅いサーバーなど）は延ばす。BACKGROUND_INTERVAL_MINUTES を延ばしたら、延ばした分だけ合わせて延ばす。遅れに早く気づきたいときは縮める（拾う間隔より短くすると、正常でも delayed が出る）",
  },
  healthAlertSamplesCount: {
    env: "HEALTH_ALERT_SAMPLES_COUNT",
    default: 3,
    min: 1,
    max: 144,
    unit: "times",
    decision: { file: "system-status.md", item: "11" },
    summary:
      "管理者に知らせるまでに、健全性の指標が続けて critical になる標本の数（取れなかった標本と、起動し直した直後で状態が分からない標本は、数えず、途切れにもしない）",
    reason:
      "1 回だけの critical は、区切りの直前に入った待ちのように、次の標本で片付くことがある。3 回なら、危険になってから 20〜30 分で知らせ、一時の詰まりでは鳴らない",
    whenToChange:
      "一時の詰まりで鳴りすぎるときは増やす。早く気づきたいときは減らす（1 なら、最初の critical の標本で知らせる）。最大の 144 回は 1 日分の標本。7 以上にすると、直近 60 分で数える健全性の指標（諦めた仕事、途中で落ちた仕事）は、1 回の失敗ではふつう知らせなくなる",
  },
  healthAlertRepeatMinutes: {
    env: "HEALTH_ALERT_REPEAT_MINUTES",
    default: 360,
    min: 60,
    max: 10080,
    step: 10,
    unit: "minutes",
    decision: { file: "system-status.md", item: "11" },
    summary: "critical が続く間に、管理者に知らせ直す間隔（標本の時刻で比べるので、10 の倍数だけ）",
    reason:
      "1 日に 4 回までにし、見落としても半日のうちに目に入る。同じ tag で置き換えるので、通知センターには並ばない",
    whenToChange:
      "うるさいときは延ばす（最大の 7 日なら、ほぼ始めの 1 通だけ）。早く思い出したいときは縮める（最小の 60 分）",
  },
  jobQueueDelayMinutes: {
    env: "JOB_QUEUE_DELAY_MINUTES",
    default: 30,
    min: 5,
    max: 10080,
    unit: "minutes",
    decision: { file: "system-status.md", item: "12" },
    summary:
      "ジョブの表の遅れ（job-queue-delay）を危険とする長さ。取り出したことのない、時期の来た仕事のいちばん古いもの（取得に失敗した Discord の購読の、待機の行を除く）が、これを超えて待ったら critical。仕事の種類ごとに見る",
    reason:
      "仕事はふつう時期が来てから数秒で動く。多くのフィードを一度に購読した直後の、ページの本文の抽出の山のような一時の待ちは、たいてい 30 分で片付く",
    whenToChange:
      "遅いサーバーや、一度に多くの仕事を積む使い方で、正常なのに鳴るときは延ばす。早く気づきたいときは縮める",
  },
  jobGaveUpCriticalCount: {
    env: "JOB_GAVE_UP_CRITICAL_COUNT",
    default: 3,
    min: 1,
    max: 1000,
    unit: "count",
    decision: { file: "system-status.md", item: "12" },
    summary:
      "諦めた仕事（job-gave-up）を危険とする数。直近 60 分に、同じ種類の仕事を諦めた数（途中で落ちて消したものと、Web Push を送る仕事を除く）がこれ以上なら critical。1 件以上は warning",
    reason:
      "1 件は外のつまずき（翻訳の API の混み合いが続いたなど）でも起きるので注意にとどめ、1 時間に 3 件なら同じ原因が続いている",
    whenToChange:
      "外のサービスが不安定で、正常なのに鳴るときは増やす。諦めた仕事を 1 件でも知らせてほしいときは 1 にする",
  },
  memoryRssCriticalMib: {
    env: "MEMORY_RSS_CRITICAL_MIB",
    default: 2560,
    min: 1280,
    max: 1048576,
    unit: "mib",
    decision: { file: "system-status.md", item: "12" },
    summary: "メモリ（memory）を危険とする RSS。これを超えたら critical",
    reason:
      "計測では、sendo はふだん約 870MiB〜1.2GiB を使い、外の仕事の予算、Rust の作業の領域 1 つ分、開いたときの抜き取り 1 つ分を足すと約 2.3GiB になる（container.md の 2）。それに余裕を足し、3GB のサーバーで OS と reader のコンテナの分（約 512MiB）を残せる量",
    whenToChange:
      "メモリの大きいサーバーで、余裕があるときは増やす。ほかのコンテナを多く並べて、早く気づきたいときは減らす（ふだんの量より小さくすると、いつも危険になる）",
  },
  articleIntakeStallMinutes: {
    env: "ARTICLE_INTAKE_STALL_MINUTES",
    default: 720,
    min: 60,
    max: 43200,
    unit: "minutes",
    decision: { file: "system-status.md", item: "12" },
    summary:
      "記事の取り込み（article-intake）を危険とする長さ。購読中のフィードがあるのに、最後に記事を取り込んでからこれを超えたら critical",
    reason:
      "数十のフィードを購読していれば、夜の静かな時間をまたいでも 12 時間記事が入らないことはなく、その日のうちに気づける",
    whenToChange:
      "購読が少ないか、更新のまれなフィードだけを購読していて、正常なのに鳴るときは延ばす。多くのフィードを購読していて、早く気づきたいときは縮める",
  },
  subscriptionFailingWarningHours: {
    env: "SUBSCRIPTION_FAILING_WARNING_HOURS",
    default: 24,
    min: 1,
    max: 720,
    unit: "hours",
    decision: { file: "user-health.md", item: "2" },
    summary:
      "取得に失敗し続けている購読（subscription-fetch-failure）を注意とする長さ。購読の取得状態が failing で、失敗が続いた長さ（失敗の開始時刻と購読を作った時刻の遅いほうから）がこれ以上なら warning。stalled は長さによらず critical",
    reason:
      "1 回の一時的な失敗（配信元の再起動、短い障害）は次の取得で直ることが多く、1 日続けば利用者が見に行く値打ちがある",
    whenToChange:
      "不安定な配信元が多く、すぐ直る失敗で正常なのに出るときは延ばす（最大の 720 時間は、stalled になる 30 日と同じで、それより長いと注意より先に危険になる）。早く気づきたいときは縮める",
  },
  subscriptionQuietDays: {
    env: "SUBSCRIPTION_QUIET_DAYS",
    default: 90,
    min: 7,
    max: 3650,
    unit: "days",
    decision: { file: "user-health.md", item: "3" },
    summary:
      "長く新しい記事のない購読（subscription-quiet）を注意とする長さ。取得状態が active の購読で、本人の受信箱にあるその購読の記事の、いちばん新しい公開日時からこれを超えたら warning。記事が 1 件もない購読は、この値によらず、購読を作ってから 30 日を超えたら warning",
    reason: "月に 1 回ほどしか出ないフィードでも 3 か月は空かず、配信が止まったと見てよい",
    whenToChange:
      "季節ごとや年に数回しか出ないフィードを多く購読していて、正常なのに出るときは延ばす。配信が止まったことに早く気づきたいときは縮める",
  },
  tagJudgePerJobCount: {
    env: "TAG_JUDGE_PER_JOB_COUNT",
    default: 500,
    min: 1,
    max: 5000,
    unit: "rows",
    decision: { file: "auto-tagging.md", item: "5" },
    summary: "自動のタグ付けの判定の仕事が、1 つで処理する判定待ちの行の数",
    reason: "1 人のタグ 100 個 × 記事数件の判定待ちを、1 つの仕事で数百 ms に収める",
    whenToChange: "記事とタグが多く、判定待ちが減らないときは増やす",
  },
  tagRejudgePerJobCount: {
    env: "TAG_REJUDGE_PER_JOB_COUNT",
    default: 500,
    min: 1,
    max: 5000,
    unit: "count",
    decision: { file: "auto-tagging.md", item: "6" },
    summary: "判定し直しの仕事が、1 つで判定する受信箱の記事の数",
    reason: "判定待ちの仕事と同じ量で、1 つの仕事を短くし、受信箱の全部は続きの仕事で進める",
    whenToChange: "受信箱が大きく、判定し直しが長くかかるときは増やす",
  },
  tagRejudgeStalledPerScheduleCount: {
    env: "TAG_REJUDGE_STALLED_PER_SCHEDULE_COUNT",
    default: 100,
    min: 1,
    max: 1000,
    unit: "users",
    decision: { file: "auto-tagging.md", item: "4〜6" },
    summary:
      "1 回の区切りで拾う人の数（判定し直しの止まった人、統計の求め直しで版を上げる人、判定待ちの行が残った人のそれぞれに当てる）",
    reason: "数人で使う規模では、どの用途でも、当てはまる人を区切り 1 回で拾い終わる",
    whenToChange: "利用者が数百人を超えるときは増やす",
  },
  bellJudgePerJobCount: {
    env: "BELL_JUDGE_PER_JOB_COUNT",
    default: 50,
    min: 1,
    max: 200,
    unit: "count",
    decision: { file: "notifications.md", item: "8" },
    summary:
      "ベルの判定で、1 回の取得の仕事が判定する記事の数（公開日時の新しい順で、残りは判定しない）",
    reason:
      "ベル 100 個 × 8 語の文字列の検索を、1 回の取得の仕事の中で短く終える。1 回の取得で 50 件を超える新しい記事は少ない",
    whenToChange:
      "一度に多くの記事を出すフィードで、通知が届かない記事が出るときは増やす。取得の仕事が遅れるときは減らす",
  },
  activityMinViewSeconds: {
    env: "ACTIVITY_MIN_VIEW_SECONDS",
    default: 3,
    min: 0,
    max: 60,
    unit: "seconds",
    decision: { file: "activity.md", item: "2" },
    summary: "記事の閲覧を記録する、読んでいた時間の下限（これより短い閲覧は記録しない）",
    reason:
      "j/k で送っただけの記事を残さず、見出しを流し見るより長く、短い記事でも読めば超える長さ",
    whenToChange:
      "記事を開いてすぐ閉じる閲覧まで残したいときは縮める（0 なら捨てない）。流し読みが記録に混ざるときは延ばす",
  },
  jobRunRetentionDays: {
    env: "JOB_RUN_RETENTION_DAYS",
    default: 7,
    min: 1,
    max: 30,
    unit: "days",
    decision: { file: "system-status.md", item: "4" },
    summary: "仕事の実行の記録を残す日数",
    reason:
      "1 週間あれば、曜日ごとの偏りと、週の初めの失敗を見返せる。記録は 1 日数千行増えるので、長く残すと DB が育つ",
    whenToChange: "失敗を長く見返したいときは延ばす。ディスクが小さいときは縮める",
  },
  systemSampleRetentionDays: {
    env: "SYSTEM_SAMPLE_RETENTION_DAYS",
    default: 30,
    min: 1,
    max: 90,
    unit: "days",
    decision: { file: "system-status.md", item: "4" },
    summary: "裏の仕組みの標本（10 分ごと）を残す日数",
    reason:
      "1 か月あれば、積み残しや容量の傾きを見られる。標本は 10 分に 1 行で、30 日で約 4,300 行",
    whenToChange: "長い傾きを見たいときは延ばす",
  },
  healthEventRetentionDays: {
    env: "HEALTH_EVENT_RETENTION_DAYS",
    default: 30,
    min: 1,
    max: 90,
    unit: "days",
    decision: { file: "system-status.md", item: "4" },
    summary: "終えた健全性の記録を残す日数（続いている記録は消さない）",
    reason:
      "標本と同じ 1 か月で、記録の行を時間の変化のグラフと並べて見返せる。悪い状態 1 回に 1 行なので、ふつうは 30 日で数十行",
    whenToChange:
      "詰まりの記録を長く見返したいときは延ばす。標本より長くすると、記録だけが残り、その間のグラフは見られない",
  },
  translationLongThresholdChars: {
    env: "TRANSLATION_LONG_THRESHOLD_CHARS",
    default: 3000,
    min: 1,
    max: 60000,
    unit: "chars",
    decision: { file: "translation.md", item: "9" },
    summary: "自動の翻訳で、長文の段階にする、送る本文の文字数（これ以上が長文）",
    reason:
      "3,000 文字を超える本文は、送るトークンの大半を占める。長文だけを安いモデルにすれば、費用の多くを抑え、短い記事の訳の質は保てる",
    whenToChange: "費用を抑えたいときは下げ、質を上げたいときは上げる",
  },
  translationDecidePerJobCount: {
    env: "TRANSLATION_DECIDE_PER_JOB_COUNT",
    default: 100,
    min: 1,
    max: 1000,
    unit: "count",
    decision: { file: "translation.md", item: "1" },
    summary:
      "5 分おきの定期実行が、まだ決めていない記事を拾って訳すかどうかを決める仕事が、1 回で決める数（言語の判定のあとに連鎖で積む、記事を指定した仕事の数は LANGUAGE_DETECTION_PER_JOB_COUNT）",
    reason: "決めるのは DB の読み書きだけで、100 件でも 1 つの仕事が短く終わる",
    whenToChange: "取り込む外国語の記事が多く、決めるのが追いつかないときは増やす",
  },
  translationSendPerJobCount: {
    env: "TRANSLATION_SEND_PER_JOB_COUNT",
    default: 100,
    min: 1,
    max: 500,
    unit: "count",
    decision: { file: "translation.md", item: "4" },
    summary: "1 つのバッチで送る記事の数",
    reason:
      "5 分の区切りごとに 1 つ送り、ふつうの取り込みの量なら 1 回で送りきる。1 つのバッチの結果を書く仕事も長くならない",
    whenToChange: "外国語の記事が多く、送るのが追いつかないときは増やす",
  },
  translationBatchChecksPerScheduleCount: {
    env: "TRANSLATION_BATCH_CHECKS_PER_SCHEDULE_COUNT",
    default: 10,
    min: 1,
    max: 100,
    unit: "batches",
    decision: { file: "translation.md", item: "4" },
    summary: "1 回の定期実行で、結果を見にいくバッチの数",
    reason:
      "バッチはふつう 1 時間以内に終わり、5 分ごとに 1 つ送るので、見にいく数は 10 個で足りる",
    whenToChange: "バッチが長くかかり、見にいくのが追いつかないときは増やす",
  },
  retranslationCopyPerScheduleCount: {
    env: "RETRANSLATION_COPY_PER_SCHEDULE_COUNT",
    default: 100,
    min: 1,
    max: 1000,
    unit: "rows",
    decision: { file: "translation.md", item: "16" },
    summary:
      "訳し直しの結果を、同じ元記事の記事に写す、1 回の定期実行の行の数（訳し直した直後に写す数も同じ）",
    reason: "同じ元記事の記事はふつう数件で、100 行なら 1 回で写し終わる",
    whenToChange: "同じ記事を多くのフィードが載せ、写すのが追いつかないときは増やす",
  },
} as const satisfies Record<string, ConfigValueDefinition>;

/** 固定の値の単位 */
export type FixedValueUnit =
  | "seconds"
  | "minutes"
  | "hours"
  | "days"
  | "bytes"
  | "chars"
  | "count"
  | "times"
  /** 画素（px） */
  | "pixels"
  /** 単位のない係数・割合 */
  | "ratio";

/**
 * 決定に書いた固定の値の 1 行（docs/decisions/config-values.md の 3）。環境変数では変えられない。
 * 値を変えるときは、もとの決定を先に直し、それを実装する PR でここを直す
 */
export interface FixedValueDefinition {
  /** 値。段階ごとに違う値（やり直しの間隔など）は、段階の順に並べる */
  readonly value: number | readonly number[];
  readonly unit: FixedValueUnit;
  /** もとの決定（docs/decisions/ からの相対のファイルと、項の番号） */
  readonly decision: { readonly file: string; readonly item: string };
}

const CONTENT_20 = { file: "content.md", item: "20" } as const;
const LONG_RESPONSES = { file: "long-responses.md", item: "2" } as const;
const LONG_RESPONSES_JOBS = { file: "long-responses.md", item: "4" } as const;
const RETENTION_2 = { file: "retention.md", item: "2" } as const;
const RETENTION_3 = { file: "retention.md", item: "3" } as const;
/** 決定に書いた固定の値（「変えられない」）。使う側は名前で読む */
export const FIXED_VALUES = {
  // 仕事の流し方（docs/decisions/jobs.md）
  jobPollIntervalSeconds: { value: 5, unit: "seconds", decision: { file: "jobs.md", item: "1" } },
  /** 内の仕事を同時に動かす本数 */
  innerJobConcurrencyCount: { value: 2, unit: "count", decision: { file: "jobs.md", item: "2" } },
  /** 外の仕事（外へ取りにいく仕事）を同時に動かす本数の上限。予算に収まっても、これを超えない */
  fetchJobConcurrencyCount: { value: 32, unit: "count", decision: { file: "jobs.md", item: "2" } },
  /** 外の仕事の区分（フィードの取得、記事の中身）ごとに、予算のうち最低限持たせる取り分 */
  fetchJobShareRatio: { value: 0.25, unit: "ratio", decision: { file: "jobs.md", item: "2" } },
  /** Rust の作業の領域（本文の画像の照合のデコード、PDF の文字を抜く子のプロセス）を、外の仕事の全体で同時に使える数 */
  rustWorkAreaConcurrencyCount: {
    value: 1,
    unit: "count",
    decision: { file: "jobs.md", item: "2" },
  },
  jobRetryDelayMinutes: { value: 1, unit: "minutes", decision: { file: "jobs.md", item: "5" } },
  jobMaxAttemptsCount: { value: 3, unit: "times", decision: { file: "jobs.md", item: "5" } },
  /** 仕事の借りと、取得の借り（同じ長さ） */
  jobLeaseMinutes: { value: 15, unit: "minutes", decision: { file: "jobs.md", item: "1、5" } },
  fetchIntervalCeilingDays: { value: 1, unit: "days", decision: { file: "jobs.md", item: "7" } },
  fetchPaceWindowDays: { value: 7, unit: "days", decision: { file: "jobs.md", item: "7" } },
  fetchPaceSampleCount: { value: 50, unit: "count", decision: { file: "jobs.md", item: "7" } },
  /** 記事の平均の間隔を、これで割って取得の間隔にする */
  fetchPaceDivisor: { value: 3, unit: "ratio", decision: { file: "jobs.md", item: "7" } },
  discordRateLimitLowestSeconds: {
    value: 1,
    unit: "seconds",
    decision: { file: "jobs.md", item: "8" },
  },
  fetchFailureWindowDays: { value: 30, unit: "days", decision: { file: "jobs.md", item: "9" } },
  stalledFetchIntervalDays: { value: 7, unit: "days", decision: { file: "jobs.md", item: "9" } },
  slotWindowDays: { value: 28, unit: "days", decision: { file: "jobs.md", item: "11" } },
  slotSampleCount: { value: 700, unit: "count", decision: { file: "jobs.md", item: "11" } },
  slotMinDays: { value: 7, unit: "days", decision: { file: "jobs.md", item: "11" } },
  slotWidthMinutes: { value: 30, unit: "minutes", decision: { file: "jobs.md", item: "11" } },
  slotRatio: { value: 0.6, unit: "ratio", decision: { file: "jobs.md", item: "11" } },
  slotMinHitDays: { value: 3, unit: "days", decision: { file: "jobs.md", item: "11" } },
  slotRetryMinutes: { value: 60, unit: "minutes", decision: { file: "jobs.md", item: "11" } },
  scheduleIntervalMinutes: { value: 5, unit: "minutes", decision: { file: "jobs.md", item: "12" } },
  // 保存容量と古い記事の片付け（docs/decisions/retention.md）。1 行の見積もりはトリガーの SQL にも
  // 書いてあり、同じ値かをテストで確かめる（test/platform/fixed-values-sql.test.ts）
  articleRowBytes: { value: 2048, unit: "bytes", decision: RETENTION_2 },
  inboxRowBytes: { value: 512, unit: "bytes", decision: RETENTION_2 },
  removalRowBytes: { value: 256, unit: "bytes", decision: RETENTION_2 },
  extractionRowBytes: { value: 256, unit: "bytes", decision: RETENTION_2 },
  contentRowBytes: { value: 256, unit: "bytes", decision: RETENTION_2 },
  candidateRowBytes: { value: 128, unit: "bytes", decision: RETENTION_2 },
  feedCategoryRowBytes: { value: 128, unit: "bytes", decision: RETENTION_2 },
  analysisRowBytes: { value: 256, unit: "bytes", decision: RETENTION_2 },
  articleLanguageRowBytes: { value: 512, unit: "bytes", decision: RETENTION_2 },
  articleTranslationRowBytes: { value: 512, unit: "bytes", decision: RETENTION_2 },
  articleTagRowBytes: { value: 256, unit: "bytes", decision: RETENTION_2 },
  tagSimilarityRowBytes: { value: 256, unit: "bytes", decision: RETENTION_2 },
  /** 使用量がこの割合以上で片付けを始める */
  storageReclaimStartRatio: { value: 0.9, unit: "ratio", decision: RETENTION_3 },
  /** 片付けはこの割合以下を目指す */
  storageReclaimTargetRatio: { value: 0.8, unit: "ratio", decision: RETENTION_3 },
  /** 容量の片付けの仕事を、UTC の 1 日に動かす回数 */
  storageEvictionPerDayCount: {
    value: 10,
    unit: "times",
    decision: { file: "retention.md", item: "4" },
  },
  /** 受信箱の削除記録を残す日数（差分同期の 3 も同じ） */
  removalRetentionDays: { value: 30, unit: "days", decision: { file: "retention.md", item: "5" } },
  // 記事の解析（docs/decisions/article-analysis.md）。Rust（crates/analysis）が持つ値は、同じかを
  // テストで確かめる（test/platform/fixed-values-rust.test.ts）
  analysisWaitMinutes: {
    value: 60,
    unit: "minutes",
    decision: { file: "article-analysis.md", item: "2" },
  },
  analysisRepickWindowDays: {
    value: 1,
    unit: "days",
    decision: { file: "article-analysis.md", item: "2" },
  },
  /** 新しい記事の連鎖の解析は、書いたあとの使用量がこの割合以上なら書かない */
  analysisChainStorageRatio: {
    value: 0.9,
    unit: "ratio",
    decision: { file: "article-analysis.md", item: "4" },
  },
  /** 拾い直しと遡及は、書いたあとの使用量がこの割合を超えるなら後回しにする */
  analysisBackfillStorageRatio: {
    value: 0.8,
    unit: "ratio",
    decision: { file: "article-analysis.md", item: "4" },
  },
  staleCandidateGraceDays: {
    value: 1,
    unit: "days",
    decision: { file: "article-analysis.md", item: "5" },
  },
  embeddingInputChars: {
    value: 2000,
    unit: "chars",
    decision: { file: "article-analysis.md", item: "7" },
  },
  embeddingInputTokensCount: {
    value: 512,
    unit: "count",
    decision: { file: "article-analysis.md", item: "7" },
  },
  feedCategoriesCount: {
    value: 10,
    unit: "count",
    decision: { file: "article-analysis.md", item: "8" },
  },
  candidateLowestChars: {
    value: 2,
    unit: "chars",
    decision: { file: "article-analysis.md", item: "9" },
  },
  candidateHighestChars: {
    value: 40,
    unit: "chars",
    decision: { file: "article-analysis.md", item: "9" },
  },
  candidatesPerArticleCount: {
    value: 50,
    unit: "count",
    decision: { file: "article-analysis.md", item: "10" },
  },
  // 記事のキーワード検索（docs/decisions/article-search.md）
  searchTermLowestChars: {
    value: 3,
    unit: "chars",
    decision: { file: "article-search.md", item: "1" },
  },
  searchTextChars: {
    value: 20000,
    unit: "chars",
    decision: { file: "article-search.md", item: "2" },
  },
  /** 索引の見積もりは、格納するテキストの UTF-8 のバイト数のこの倍に、1 行の分を足す */
  searchIndexBytesFactor: {
    value: 8,
    unit: "ratio",
    decision: { file: "article-search.md", item: "3" },
  },
  searchIndexRowBytes: {
    value: 512,
    unit: "bytes",
    decision: { file: "article-search.md", item: "3" },
  },
  /** 書き込み後の使用量がこの割合を超えるなら、索引の書き込みを後回しにする */
  searchIndexStorageRatio: {
    value: 0.8,
    unit: "ratio",
    decision: { file: "article-search.md", item: "3" },
  },
  // 記事のタグ（docs/decisions/tags.md）
  tagCandidateWindowDays: { value: 30, unit: "days", decision: { file: "tags.md", item: "1" } },
  tagCandidateItemsCount: { value: 100, unit: "count", decision: { file: "tags.md", item: "1" } },
  tagCandidatePoolCount: { value: 200, unit: "count", decision: { file: "tags.md", item: "1" } },
  boilerplateLowestArticlesCount: {
    value: 10,
    unit: "count",
    decision: { file: "tags.md", item: "1" },
  },
  /** フィードの範囲の解析済みの記事のこの割合以上にある語を、定型の語とする */
  boilerplateRatio: { value: 0.5, unit: "ratio", decision: { file: "tags.md", item: "1" } },
  tagCandidateReuseSeconds: {
    value: 60,
    unit: "seconds",
    decision: { file: "tags.md", item: "1" },
  },
  tagRejectionsCount: { value: 1000, unit: "count", decision: { file: "tags.md", item: "3" } },
  rejectKeyLowestChars: { value: 2, unit: "chars", decision: { file: "tags.md", item: "3" } },
  rejectKeyHighestChars: { value: 40, unit: "chars", decision: { file: "tags.md", item: "3" } },
  restoreKeyChars: { value: 200, unit: "chars", decision: { file: "tags.md", item: "3" } },
  tagsCount: { value: 100, unit: "count", decision: { file: "tags.md", item: "4" } },
  tagNameChars: { value: 64, unit: "chars", decision: { file: "tags.md", item: "4" } },
  tagDescriptionChars: { value: 140, unit: "chars", decision: { file: "tags.md", item: "4" } },
  tagRemovalRetentionDays: { value: 30, unit: "days", decision: { file: "tags.md", item: "7" } },
  articleTagRemovalRetentionDays: {
    value: 30,
    unit: "days",
    decision: { file: "tags.md", item: "7" },
  },
  // 自動のタグ付け（docs/decisions/auto-tagging.md）。係数を変えたら判定の版（JUDGE_REVISION）も上げる。
  // 7 の自動で書く行の 90% は analysisChainStorageRatio と同じ
  /** 手で付けた記事の平均を足す重み（名前と説明の埋め込み 1 に対して） */
  tagPositiveWeight: {
    value: 0.5,
    unit: "ratio",
    decision: { file: "auto-tagging.md", item: "1" },
  },
  /** 正規化した類似度に語の加点を足した合計が、この値以上なら付ける */
  tagScoreThreshold: {
    value: 4.5,
    unit: "ratio",
    decision: { file: "auto-tagging.md", item: "2" },
  },
  /** 記事にタグの語があれば足す値 */
  tagWordBonus: { value: 3, unit: "ratio", decision: { file: "auto-tagging.md", item: "2" } },
  tagStatsSampleCount: {
    value: 2000,
    unit: "count",
    decision: { file: "auto-tagging.md", item: "2" },
  },
  tagStatsLowestCount: {
    value: 100,
    unit: "count",
    decision: { file: "auto-tagging.md", item: "2" },
  },
  /** 記事の数が、統計を求めたときのこの倍以上になったら求め直す */
  tagStatsGrowthFactor: {
    value: 2,
    unit: "ratio",
    decision: { file: "auto-tagging.md", item: "2" },
  },
  tagStatsLowestStdDev: {
    value: 0.001,
    unit: "ratio",
    decision: { file: "auto-tagging.md", item: "2" },
  },
  /** 組の合計がこの値以上の類似度を保存する */
  similaritySaveThreshold: {
    value: 1.0,
    unit: "ratio",
    decision: { file: "auto-tagging.md", item: "3" },
  },
  rejudgeDelaySeconds: {
    value: 60,
    unit: "seconds",
    decision: { file: "auto-tagging.md", item: "6" },
  },
  /** 位置を最後に動かしてから、止まったとみなすまで */
  rejudgeStallMinutes: {
    value: 10,
    unit: "minutes",
    decision: { file: "auto-tagging.md", item: "6" },
  },
  // 通知（docs/decisions/notifications.md）。ベルの言葉の上限は、sendo-reader の src/bell-words.ts と同じ値
  bellsCount: { value: 100, unit: "count", decision: { file: "notifications.md", item: "3" } },
  bellRemovalRetentionDays: {
    value: 30,
    unit: "days",
    decision: { file: "notifications.md", item: "3" },
  },
  bellWordsCount: { value: 8, unit: "count", decision: { file: "notifications.md", item: "7" } },
  bellWordsChars: { value: 64, unit: "chars", decision: { file: "notifications.md", item: "7" } },
  bellStaleArticleDays: {
    value: 1,
    unit: "days",
    decision: { file: "notifications.md", item: "8" },
  },
  bellJudgedBodyChars: {
    value: 20000,
    unit: "chars",
    decision: { file: "notifications.md", item: "8" },
  },
  bellNotificationRetentionDays: {
    value: 1,
    unit: "days",
    decision: { file: "notifications.md", item: "10" },
  },
  bellWindowMinutes: {
    value: 10,
    unit: "minutes",
    decision: { file: "notifications.md", item: "11" },
  },
  bellWindowSinglesCount: {
    value: 3,
    unit: "count",
    decision: { file: "notifications.md", item: "11" },
  },
  bellHourlyLimitCount: {
    value: 20,
    unit: "count",
    decision: { file: "notifications.md", item: "12" },
  },
  bellLimitPeriodMinutes: {
    value: 60,
    unit: "minutes",
    decision: { file: "notifications.md", item: "12" },
  },
  bellBundleDeadlineMinutes: {
    value: 60,
    unit: "minutes",
    decision: { file: "notifications.md", item: "13" },
  },
  bellBundleLinesCount: {
    value: 3,
    unit: "count",
    decision: { file: "notifications.md", item: "14" },
  },
  pushFeedNameChars: {
    value: 80,
    unit: "chars",
    decision: { file: "notifications.md", item: "16" },
  },
  pushArticleTitleChars: {
    value: 200,
    unit: "chars",
    decision: { file: "notifications.md", item: "16" },
  },
  pushEncryptedBytes: {
    value: 4096,
    unit: "bytes",
    decision: { file: "notifications.md", item: "16" },
  },
  pushHeaderBytes: { value: 86, unit: "bytes", decision: { file: "notifications.md", item: "16" } },
  // Web Push（docs/decisions/web-push.md）
  vapidTokenReuseHours: { value: 6, unit: "hours", decision: { file: "web-push.md", item: "2" } },
  vapidTokenLifetimeHours: {
    value: 12,
    unit: "hours",
    decision: { file: "web-push.md", item: "2" },
  },
  vapidRenewIntervalMinutes: {
    value: 60,
    unit: "minutes",
    decision: { file: "web-push.md", item: "2" },
  },
  pushEndpointChars: { value: 2048, unit: "chars", decision: { file: "web-push.md", item: "4" } },
  pushPublicKeyBytes: { value: 65, unit: "bytes", decision: { file: "web-push.md", item: "4" } },
  pushAuthSecretBytes: { value: 16, unit: "bytes", decision: { file: "web-push.md", item: "4" } },
  pushSendSeconds: { value: 15, unit: "seconds", decision: { file: "web-push.md", item: "5" } },
  pushTtlHours: { value: 12, unit: "hours", decision: { file: "web-push.md", item: "5" } },
  pushRetryAfterSeconds: {
    value: 60,
    unit: "seconds",
    decision: { file: "web-push.md", item: "5" },
  },
  // 裏の仕事の実行状況（docs/decisions/system-status.md）
  /** 標本の区切り。裏の仕事の区切り（backgroundIntervalMinutes）によらない */
  systemSampleIntervalMinutes: {
    value: 10,
    unit: "minutes",
    decision: { file: "system-status.md", item: "3" },
  },
  /** 管理者の画面に返す、今の状態を使い回す長さ */
  systemStatusReuseSeconds: {
    value: 15,
    unit: "seconds",
    decision: { file: "system-status.md", item: "6" },
  },
  /** 今の状態のうち、ジョブの表の数を使い回す長さ（読み始めてから） */
  jobQueueCountsReuseSeconds: {
    value: 1,
    unit: "seconds",
    decision: { file: "system-status.md", item: "6" },
  },
  /** 今の状態が変わったことの知らせを、プロセス全体でまとめる長さ */
  adminStatusNotifyCoalesceSeconds: {
    value: 1,
    unit: "seconds",
    decision: { file: "system-status.md", item: "15" },
  },
  /** 諦めた仕事・途中で落ちた仕事・取得の失敗の割合を数える長さ */
  healthWindowMinutes: {
    value: 60,
    unit: "minutes",
    decision: { file: "system-status.md", item: "12" },
  },
  /** 最後の標本からこの長さを超えたら、標本の止まりを critical とする（標本 2 回分） */
  samplingStallMinutes: {
    value: 20,
    unit: "minutes",
    decision: { file: "system-status.md", item: "13" },
  },
  /** 取得の失敗の割合を判定する、直近に試したフィードの最小の数（これ未満は分からない） */
  feedFailureLowestCount: {
    value: 10,
    unit: "count",
    decision: { file: "system-status.md", item: "12" },
  },
  /** 取得の失敗の割合がこれ以上なら warning */
  feedFailureWarningRatio: {
    value: 0.25,
    unit: "ratio",
    decision: { file: "system-status.md", item: "12" },
  },
  /** 取得の失敗の割合がこれ以上なら critical */
  feedFailureCriticalRatio: {
    value: 0.5,
    unit: "ratio",
    decision: { file: "system-status.md", item: "12" },
  },
  // 記事の翻訳（docs/decisions/translation.md）
  /** 取り込んでから、ページの本文の判定を待つ長さ */
  translationDecideWaitMinutes: {
    value: 60,
    unit: "minutes",
    decision: { file: "translation.md", item: "1" },
  },
  /** 訳すかどうかを決める、取り込んでからの期限 */
  translationDecideWindowDays: {
    value: 1,
    unit: "days",
    decision: { file: "translation.md", item: "1" },
  },
  /** 送る文の合計の上限 */
  translatedBodyChars: {
    value: 60000,
    unit: "chars",
    decision: { file: "translation.md", item: "3" },
  },
  /** 訳した本文をサニタイズしたあとの上限（256KB） */
  translatedBodyBytes: {
    value: 262144,
    unit: "bytes",
    decision: { file: "translation.md", item: "3" },
  },
  /** バッチで訳せなかった回数の上限。この回数目も訳せなければ untranslated にする */
  translationBatchAttemptsCount: {
    value: 3,
    unit: "times",
    decision: { file: "translation.md", item: "4" },
  },
  /** 送る印を付けてからバッチの ID がないまま、印を外すまでの長さ */
  translationBatchMarkMinutes: {
    value: 60,
    unit: "minutes",
    decision: { file: "translation.md", item: "4" },
  },
  /** 本文の補完を、試行の開始から打ち切るまで */
  translationRepairSeconds: {
    value: 20,
    unit: "seconds",
    decision: { file: "translation.md", item: "4" },
  },
  /** 定期の手入れの仕事 1 回で補う記事の数 */
  translationRepairArticlesCount: {
    value: 2,
    unit: "count",
    decision: { file: "translation.md", item: "4" },
  },
  /** 1 記事で補う断片の数 */
  translationRepairSegmentsCount: {
    value: 4,
    unit: "count",
    decision: { file: "translation.md", item: "4" },
  },
  /** 1 記事で補う本文の文の合計 */
  translationRepairChars: {
    value: 4000,
    unit: "chars",
    decision: { file: "translation.md", item: "4" },
  },
  /** 補完の出力のトークン数（思考も含む） */
  translationRepairOutputTokensCount: {
    value: 8192,
    unit: "count",
    decision: { file: "translation.md", item: "4" },
  },
  /** 始めてから、止まったものとして戻すまでの長さ */
  staleTranslatingMinutes: {
    value: 60,
    unit: "minutes",
    decision: { file: "translation.md", item: "7" },
  },
  /** その場の翻訳と訳し直しで、やり直せる失敗を受け入れる回数 */
  translateAttemptsCount: {
    value: 3,
    unit: "times",
    decision: { file: "translation.md", item: "8" },
  },
  /** 系列の最新のモデルを選び直す間隔 */
  translationModelRefreshDays: {
    value: 1,
    unit: "days",
    decision: { file: "translation.md", item: "9" },
  },
  /** 新しく選んだモデルを外す、続けて起きた要求の形の誤りの数 */
  translationInvalidRequestsCount: {
    value: 3,
    unit: "count",
    decision: { file: "translation.md", item: "9" },
  },
  /** 出力の上限のトークン数（思考も含む） */
  translationOutputTokensCount: {
    value: 64000,
    unit: "count",
    decision: { file: "translation.md", item: "9" },
  },
  /** その場の翻訳と訳し直しの 1 回の呼び出しを打ち切るまで */
  translationCallMinutes: {
    value: 10,
    unit: "minutes",
    decision: { file: "translation.md", item: "9" },
  },
  // 長く続く応答の共通の守り（docs/decisions/long-responses.md の 2、4）。入口ごとに別に数える、同じ利用者と全体の
  // 同時の数と期限（管理者の知らせの接続も、同期の通知の接続とは別に数える）
  pdfResponsesPerUserCount: { value: 4, unit: "count", decision: LONG_RESPONSES },
  pdfResponsesCount: { value: 32, unit: "count", decision: LONG_RESPONSES },
  pdfResponseMinutes: { value: 5, unit: "minutes", decision: LONG_RESPONSES },
  imageResponsesPerUserCount: { value: 16, unit: "count", decision: LONG_RESPONSES },
  imageResponsesCount: { value: 64, unit: "count", decision: LONG_RESPONSES },
  imageResponseMinutes: { value: 1, unit: "minutes", decision: LONG_RESPONSES },
  pageContentOnOpenCount: { value: 1, unit: "count", decision: LONG_RESPONSES },
  pageContentOnOpenJobsPerUserCount: { value: 8, unit: "count", decision: LONG_RESPONSES_JOBS },
  subscribeRequestsPerUserCount: { value: 2, unit: "count", decision: LONG_RESPONSES },
  subscribeRequestsCount: { value: 8, unit: "count", decision: LONG_RESPONSES },
  subscribeRequestMinutes: { value: 2, unit: "minutes", decision: LONG_RESPONSES },
  discordRequestsPerUserCount: { value: 2, unit: "count", decision: LONG_RESPONSES },
  discordRequestsCount: { value: 8, unit: "count", decision: LONG_RESPONSES },
  discordRequestMinutes: { value: 2, unit: "minutes", decision: LONG_RESPONSES },
  syncNotifyConnectionsPerUserCount: { value: 8, unit: "count", decision: LONG_RESPONSES },
  syncNotifyConnectionsCount: { value: 512, unit: "count", decision: LONG_RESPONSES },
  adminStatusConnectionsPerUserCount: { value: 4, unit: "count", decision: LONG_RESPONSES },
  adminStatusConnectionsCount: { value: 16, unit: "count", decision: LONG_RESPONSES },
  // 差分同期（docs/decisions/sync.md）
  initialSyncDays: { value: 30, unit: "days", decision: { file: "sync.md", item: "4" } },
  syncNotifyCoalesceSeconds: {
    value: 1,
    unit: "seconds",
    decision: { file: "sync.md", item: "9" },
  },
  // クライアントの設定（docs/decisions/settings.md）
  deletedSettingRetentionDays: {
    value: 30,
    unit: "days",
    decision: { file: "settings.md", item: "3" },
  },
  settingNameChars: { value: 128, unit: "chars", decision: { file: "settings.md", item: "6" } },
  settingClientChars: { value: 32, unit: "chars", decision: { file: "settings.md", item: "6" } },
  settingValueBytes: { value: 8192, unit: "bytes", decision: { file: "settings.md", item: "6" } },
  settingValueDepthCount: {
    value: 16,
    unit: "count",
    decision: { file: "settings.md", item: "6" },
  },
  settingRequestItemsCount: {
    value: 100,
    unit: "count",
    decision: { file: "settings.md", item: "6" },
  },
  settingRequestBytes: {
    value: 1048576,
    unit: "bytes",
    decision: { file: "settings.md", item: "6" },
  },
  settingItemsCount: { value: 1000, unit: "count", decision: { file: "settings.md", item: "6" } },
  settingTotalBytes: { value: 262144, unit: "bytes", decision: { file: "settings.md", item: "6" } },
  // あとで読むページ（docs/decisions/saved.md）
  savedPageActiveCount: { value: 2000, unit: "count", decision: { file: "saved.md", item: "5" } },
  savedPageTotalCount: { value: 4000, unit: "count", decision: { file: "saved.md", item: "5" } },
  savedPageRemovalRetentionDays: {
    value: 30,
    unit: "days",
    decision: { file: "saved.md", item: "5" },
  },
  // 記事の閲覧の記録（docs/decisions/activity.md）
  activityBatchCount: { value: 50, unit: "count", decision: { file: "activity.md", item: "6" } },
  activityRetentionDays: { value: 90, unit: "days", decision: { file: "activity.md", item: "6" } },
  /** 先の時刻を受ける幅。読んでいた時間を切り詰めるときも同じ */
  activityFutureOffsetMinutes: {
    value: 5,
    unit: "minutes",
    decision: { file: "activity.md", item: "3" },
  },
  activityPerUserCount: {
    value: 20000,
    unit: "count",
    decision: { file: "activity.md", item: "6" },
  },
  activityLinkUrlChars: {
    value: 2048,
    unit: "chars",
    decision: { file: "activity.md", item: "5" },
  },
  activitySummaryDefaultItemsCount: {
    value: 20,
    unit: "count",
    decision: { file: "activity.md", item: "8" },
  },
  activitySummaryItemsCount: {
    value: 100,
    unit: "count",
    decision: { file: "activity.md", item: "8" },
  },
  activitySummaryWorkspacesCount: {
    value: 100,
    unit: "count",
    decision: { file: "activity.md", item: "8" },
  },
  activitySummaryWorkspaceIdChars: {
    value: 64,
    unit: "chars",
    decision: { file: "activity.md", item: "8" },
  },
  // 利用者の健全性の指標（docs/decisions/user-health.md）
  /** 受信箱に記事が 1 件もない購読を、購読を作ってから注意にするまで */
  subscriptionQuietEmptyDays: {
    value: 30,
    unit: "days",
    decision: { file: "user-health.md", item: "3" },
  },
  // ワークスペース（docs/decisions/workspaces.md）
  workspaceNameChars: { value: 200, unit: "chars", decision: { file: "workspaces.md", item: "4" } },
  markReadIdsCount: { value: 90, unit: "count", decision: { file: "workspaces.md", item: "6" } },
  // MCP サーバー（docs/decisions/mcp.md）
  oauthUnusedClientDays: { value: 1, unit: "days", decision: { file: "mcp.md", item: "5" } },
  oauthPendingClientsCount: { value: 100, unit: "count", decision: { file: "mcp.md", item: "5" } },
  oauthAccessTokenMinutes: { value: 60, unit: "minutes", decision: { file: "mcp.md", item: "7" } },
  oauthRefreshTokenDays: { value: 30, unit: "days", decision: { file: "mcp.md", item: "7" } },
  folderNameChars: { value: 200, unit: "chars", decision: { file: "mcp.md", item: "9" } },
  mcpMoveIdsCount: { value: 90, unit: "count", decision: { file: "mcp.md", item: "10" } },
  // ユーザーと認証（docs/decisions/accounts.md）
  accessTokenBytes: { value: 32, unit: "bytes", decision: { file: "accounts.md", item: "7" } },
  // 記事の本文（docs/decisions/content.md）
  contentBytes: { value: 262144, unit: "bytes", decision: { file: "content.md", item: "2" } },
  contentNoteGraceMinutes: {
    value: 60,
    unit: "minutes",
    decision: { file: "content.md", item: "4" },
  },
  pageFetchBytes: { value: 3145728, unit: "bytes", decision: { file: "content.md", item: "12" } },
  pageFetchSeconds: { value: 10, unit: "seconds", decision: { file: "content.md", item: "12" } },
  /** 記事の URL が PDF のときに取る時間の上限（pageFetchSeconds の代わり） */
  pdfFetchSeconds: { value: 60, unit: "seconds", decision: { file: "content.md", item: "27" } },
  /** 文字を抜く PDF のページ数の上限 */
  pdfPagesCount: { value: 1000, unit: "count", decision: { file: "content.md", item: "31" } },
  /** PDF から文字を抜く時間の上限（子のプロセスの中で、起こされてから数える） */
  pdfTextSeconds: { value: 10, unit: "seconds", decision: { file: "content.md", item: "31" } },
  /** PDF の文字を抜く子のプロセスのアドレス空間の上限（400MiB。Rust の作業の領域 1 つ分） */
  pdfProcessMemoryBytes: {
    value: 419430400,
    unit: "bytes",
    decision: { file: "content.md", item: "31" },
  },
  /** PDF の文字を抜く子のプロセスを、起こしてから親が止めるまで */
  pdfProcessKillSeconds: {
    value: 15,
    unit: "seconds",
    decision: { file: "content.md", item: "31" },
  },
  pageContentRetryDays: { value: 1, unit: "days", decision: { file: "content.md", item: "14" } },
  sameHostIntervalSeconds: {
    value: 1,
    unit: "seconds",
    decision: { file: "content.md", item: "17" },
  },
  robotsReuseHours: { value: 24, unit: "hours", decision: { file: "content.md", item: "18" } },
  robotsUnreachableReuseMinutes: {
    value: 10,
    unit: "minutes",
    decision: { file: "content.md", item: "18" },
  },
  robotsOriginsCount: { value: 1000, unit: "count", decision: { file: "content.md", item: "18" } },
  robotsBytes: { value: 512000, unit: "bytes", decision: { file: "content.md", item: "18" } },
  robotsMatchStepsCount: {
    value: 2000000,
    unit: "times",
    decision: { file: "content.md", item: "18" },
  },
  pageTextLowestChars: { value: 100, unit: "chars", decision: { file: "content.md", item: "19" } },
  pageImageLinksCount: { value: 12, unit: "count", decision: { file: "content.md", item: "20" } },
  pageImageRequestsCount: { value: 36, unit: "times", decision: CONTENT_20 },
  pageImageBytes: { value: 26214400, unit: "bytes", decision: { file: "content.md", item: "20" } },
  pageImageSeconds: { value: 45, unit: "seconds", decision: { file: "content.md", item: "20" } },
  imgurPostsCount: { value: 12, unit: "count", decision: { file: "content.md", item: "22" } },
  youtubeVideoIdChars: { value: 11, unit: "chars", decision: { file: "content.md", item: "23" } },
  oembedFetchBytes: {
    value: 65536,
    unit: "bytes",
    decision: { file: "content.md", item: "23、33" },
  },
  oembedFetchSeconds: {
    value: 10,
    unit: "seconds",
    decision: { file: "content.md", item: "23、33" },
  },
  oembedRedirectsCount: {
    value: 5,
    unit: "times",
    decision: { file: "content.md", item: "23、33" },
  },
  /**
   * 全文の印に画像を足すために、記事 1 件で oEmbed を取る動画と、プレイヤーのページを取る Speaker Deck のスライドの
   * 合計（本文に出る順で最初の件数）
   */
  youtubeVideosPerArticleCount: {
    value: 12,
    unit: "count",
    decision: { file: "content.md", item: "25、34" },
  },
  /** 1 回の取得で、記事のサムネイルのために oEmbed を取る記事（取れなかった記事も数える） */
  youtubeOembedPerFetchCount: {
    value: 10,
    unit: "count",
    decision: { file: "content.md", item: "26" },
  },
  /** 同じく、同じホストへの順番待ちを含めた長さ（最初の 1 件を始めた時点から数える） */
  youtubeOembedPerFetchSeconds: {
    value: 30,
    unit: "seconds",
    decision: { file: "content.md", item: "26" },
  },
  /** Speaker Deck のスライドの ID の長さ（古いスライド、新しいスライド） */
  speakerdeckIdChars: {
    value: [24, 32],
    unit: "chars",
    decision: { file: "content.md", item: "32" },
  },
  /** 1 回の取得で、記事のサムネイルのために Speaker Deck のスライドのページを取る記事の数（取れなかった記事も数える） */
  speakerdeckPagePerFetchCount: {
    value: 10,
    unit: "count",
    decision: { file: "content.md", item: "35" },
  },
  /** 同じく、同じホストへの順番待ちを含めた長さ（最初の 1 件を始めた時点から数える） */
  speakerdeckPagePerFetchSeconds: {
    value: 30,
    unit: "seconds",
    decision: { file: "content.md", item: "35" },
  },
  // 画像の中継とサムネイル（docs/decisions/images.md）
  imageSignatureBytes: { value: 16, unit: "bytes", decision: { file: "images.md", item: "2" } },
  imageKeyBytes: { value: 32, unit: "bytes", decision: { file: "images.md", item: "2" } },
  imageFetchSeconds: { value: 15, unit: "seconds", decision: { file: "images.md", item: "3" } },
  imageFetchBytes: { value: 10485760, unit: "bytes", decision: { file: "images.md", item: "3" } },
  imageFetchRedirectsCount: { value: 5, unit: "times", decision: { file: "images.md", item: "3" } },
  imageCacheDays: { value: 30, unit: "days", decision: { file: "images.md", item: "6" } },
  imageUrlChars: { value: 2000, unit: "chars", decision: { file: "images.md", item: "7" } },
  iconCheckIntervalDays: { value: 30, unit: "days", decision: { file: "images.md", item: "8" } },
  // フィードの移転先候補（docs/decisions/feed-relocation.md）
  relocationPageBytes: {
    value: 524288,
    unit: "bytes",
    decision: { file: "feed-relocation.md", item: "2" },
  },
  relocationTriesCount: {
    value: 3,
    unit: "count",
    decision: { file: "feed-relocation.md", item: "2" },
  },
  relocationSeconds: {
    value: 5,
    unit: "seconds",
    decision: { file: "feed-relocation.md", item: "2" },
  },
  // 外への取得の共通の守り（docs/decisions/fetch.md）。表のうち、ほかの決定の値（pageFetchSeconds など）はそちらを使う
  /** 「フィード」の期限 */
  feedFetchSeconds: { value: 15, unit: "seconds", decision: { file: "fetch.md", item: "2" } },
  /** 「フィード」の大きさ */
  feedFetchBytes: { value: 5242880, unit: "bytes", decision: { file: "fetch.md", item: "2" } },
  /** 「本文の画像」の期限（画像と画像のページ） */
  pageImageFetchSeconds: { value: 15, unit: "seconds", decision: { file: "fetch.md", item: "2" } },
  /** 「アイコン」の期限 */
  iconFetchSeconds: { value: 5, unit: "seconds", decision: { file: "fetch.md", item: "2" } },
  /** 「アイコン」の大きさ */
  iconFetchBytes: { value: 10485760, unit: "bytes", decision: { file: "fetch.md", item: "2" } },
  /** 「アイコンのページ」の期限 */
  iconPageFetchSeconds: { value: 5, unit: "seconds", decision: { file: "fetch.md", item: "2" } },
  /** 「アイコンのページ」の大きさ */
  iconPageFetchBytes: { value: 2097152, unit: "bytes", decision: { file: "fetch.md", item: "2" } },
  /** 「サイトマップ」の期限（1 つのファイル） */
  sitemapFileSeconds: { value: 10, unit: "seconds", decision: { file: "fetch.md", item: "2" } },
  /** 「Discord の REST」の期限 */
  discordRestSeconds: { value: 10, unit: "seconds", decision: { file: "fetch.md", item: "2" } },
  /** 「Discord の REST」の大きさ */
  discordRestBytes: { value: 2097152, unit: "bytes", decision: { file: "fetch.md", item: "2" } },
  /** 取得のもとごとに、相手の応答を待った時間の合計を数える窓 */
  fetchSourceWindowMinutes: {
    value: 60,
    unit: "minutes",
    decision: { file: "fetch.md", item: "3" },
  },
  /** 窓の中の、取得のもとごとの時間の予算。合計がこれ以上なら使い切ったもと */
  fetchSourceBudgetMinutes: {
    value: 15,
    unit: "minutes",
    decision: { file: "fetch.md", item: "3" },
  },
  // Discord チャンネルの購読（docs/decisions/discord.md）
  discordInitialMessagesCount: {
    value: 20,
    unit: "count",
    decision: { file: "discord.md", item: "3" },
  },
  // 決定の表に足した値（docs/decisions/config-values.md の 3。#525）
  /** 判定の入力の文字数。長ければ先頭・中央・末尾から 3 分の 1 ずつ取る */
  languageSampleChars: {
    value: 2000,
    unit: "chars",
    decision: { file: "article-language.md", item: "2" },
  },
  /** 判定入力の Unicode Alphabetic の文字がこれ未満なら insufficient（かなが languageKanaLowestChars 以上なら ja） */
  languageLowestChars: {
    value: 40,
    unit: "chars",
    decision: { file: "article-language.md", item: "3" },
  },
  /** 40 字未満でも、判定入力のかな（Script が Hiragana か Katakana）がこれ以上あれば ja */
  languageKanaLowestChars: {
    value: 3,
    unit: "chars",
    decision: { file: "article-language.md", item: "3" },
  },
  languageLowestScore: {
    value: 0.8,
    unit: "ratio",
    decision: { file: "article-language.md", item: "3" },
  },
  languageLowestScoreGap: {
    value: 0.2,
    unit: "ratio",
    decision: { file: "article-language.md", item: "3" },
  },
  candidateBodyChars: {
    value: 20000,
    unit: "chars",
    decision: { file: "article-analysis.md", item: "8" },
  },
  /** 空白 1 つで 2〜3 語続く並びを 1 つの候補にする */
  candidatePhraseWordsCount: {
    value: 3,
    unit: "count",
    decision: { file: "article-analysis.md", item: "9" },
  },
  savedPageUrlChars: { value: 2048, unit: "chars", decision: { file: "saved.md", item: "1" } },
  savedPageTitleChars: { value: 300, unit: "chars", decision: { file: "saved.md", item: "1" } },
  /** 幅と高さがともにこれ以下の画像を計測用として落とす */
  trackingImageHighestPixels: {
    value: 1,
    unit: "pixels",
    decision: { file: "content.md", item: "2" },
  },
  xPostUserNameChars: { value: 15, unit: "chars", decision: { file: "content.md", item: "2" } },
  xPostIdDigitsCount: { value: 20, unit: "count", decision: { file: "content.md", item: "2" } },
  robotsFetchSeconds: { value: 10, unit: "seconds", decision: { file: "content.md", item: "18" } },
  robotsRedirectsCount: { value: 5, unit: "times", decision: { file: "content.md", item: "18" } },
  srcsetHighestWidthPixels: {
    value: 2560,
    unit: "pixels",
    decision: { file: "content.md", item: "19" },
  },
  srcsetHighestDensity: { value: 3, unit: "ratio", decision: { file: "content.md", item: "19" } },
  /** 前半を足した本文がこの倍を超えるなら残さない */
  teaserGrowthFactor: { value: 2, unit: "ratio", decision: { file: "content.md", item: "19" } },
  pageLinkHtmlBytes: { value: 3145728, unit: "bytes", decision: CONTENT_20 },
  pageLinkImageBytes: { value: 5242880, unit: "bytes", decision: CONTENT_20 },
  pageLinkRedirectsCount: { value: 5, unit: "times", decision: { file: "content.md", item: "20" } },
  pageLinkHtmlCandidatesCount: { value: 3, unit: "count", decision: CONTENT_20 },
  pageImageLowestWidthPixels: { value: 80, unit: "pixels", decision: CONTENT_20 },
  pageImageLowestHeightPixels: { value: 60, unit: "pixels", decision: CONTENT_20 },
  pageImageAreaFactor: { value: 1.1, unit: "ratio", decision: { file: "content.md", item: "20" } },
  imageDecodeSidePixels: { value: 10000, unit: "pixels", decision: CONTENT_20 },
  imageDecodePixelsCount: { value: 40000000, unit: "count", decision: CONTENT_20 },
  imageDecodeBytes: { value: 209715200, unit: "bytes", decision: CONTENT_20 },
  leadParagraphLowestChars: {
    value: 20,
    unit: "chars",
    decision: { file: "content.md", item: "21" },
  },
  leadImagesCount: { value: 3, unit: "count", decision: { file: "content.md", item: "21" } },
  leadComparedImagesCount: {
    value: 12,
    unit: "count",
    decision: { file: "content.md", item: "21" },
  },
  // 記事の一覧のページから記事を見つける（docs/decisions/page-feed-discovery.md）。Rust（crates/page-feed）が
  // 持つ値は、同じかをテストで確かめる（test/platform/fixed-values-rust.test.ts）
  /** 一覧のページのタイトルと記事のタイトルを切る長さ（docs/decisions/page-feeds.md の 1、2） */
  pageArticleTitleChars: {
    value: 500,
    unit: "chars",
    decision: { file: "page-feeds.md", item: "1" },
  },
  /** 諦めた待ちの行を残す日数（docs/decisions/page-feeds.md の 1） */
  pageArticleGiveUpRetentionDays: {
    value: 30,
    unit: "days",
    decision: { file: "page-feeds.md", item: "1" },
  },
  /** 見つけた時刻からこの長さ以上あとの公開日時は受けない（page-feeds.md の 3） */
  pageArticleFutureToleranceDays: {
    value: 1,
    unit: "days",
    decision: { file: "page-feeds.md", item: "3" },
  },
  /** 一時的な失敗の 1 回目から 4 回目のあとに、次に試すまでの長さ（page-feeds.md の 4） */
  pageArticleRetryMinutes: {
    value: [10, 60, 360, 1440],
    unit: "minutes",
    decision: { file: "page-feeds.md", item: "4" },
  },
  /** この回数の試みで一時的な失敗が続いたら諦める（page-feeds.md の 4） */
  pageArticleMaxAttemptsCount: {
    value: 5,
    unit: "times",
    decision: { file: "page-feeds.md", item: "4" },
  },
  /** 1 つのフィードの待ちの行（諦めた行を含む）の上限（page-feeds.md の 1） */
  pageArticleCandidatesPerFeedCount: {
    value: 1000,
    unit: "count",
    decision: { file: "page-feeds.md", item: "1" },
  },
  /** 待ちの行に入れる、見つけたままの URL の長さの上限。超える URL は入れない（page-feeds.md の 1） */
  pageArticleUrlChars: {
    value: 2048,
    unit: "chars",
    decision: { file: "page-feeds.md", item: "1" },
  },
  /** 待ちの行の 1 行の見積もり（retention.md の 2） */
  pageArticleCandidateRowBytes: {
    value: 256,
    unit: "bytes",
    decision: { file: "page-feeds.md", item: "1" },
  },
  /** 1 つの仕事が進める待ちの行（page-feeds.md の 5） */
  pageArticlePerJobCount: {
    value: 10,
    unit: "count",
    decision: { file: "page-feeds.md", item: "5" },
  },
  /** 1 つのページから読むカードと、基準と保留中の URL の集まりの上限 */
  pageFeedCardsCount: {
    value: 200,
    unit: "count",
    decision: { file: "page-feed-discovery.md", item: "3、9" },
  },
  /** 見出しのリンクのカードがこれより少なければ、文字のあるリンクで探し直す */
  pageFeedHeadingCardsCount: {
    value: 3,
    unit: "count",
    decision: { file: "page-feed-discovery.md", item: "3" },
  },
  /** 見出しの代わりにするリンクの、空白を除いた文字数 */
  pageFeedLinkTextChars: {
    value: 10,
    unit: "chars",
    decision: { file: "page-feed-discovery.md", item: "3" },
  },
  /** 同じ URL に向くリンクをカテゴリの印とみなすカードの数 */
  pageFeedCategoryCardsCount: {
    value: 3,
    unit: "count",
    decision: { file: "page-feed-discovery.md", item: "3" },
  },
  /** 基準の集まりがこの数より少なければ、重ならなくてもふつうに受け入れる */
  pageLayoutMinUrlsCount: {
    value: 5,
    unit: "count",
    decision: { file: "page-feed-discovery.md", item: "9" },
  },
  /** 保留中の集まりと、小さいほうの集まりに対してこの割合以上重なれば、新しい一覧として受け入れる */
  pageLayoutOverlapRatio: {
    value: 0.5,
    unit: "ratio",
    decision: { file: "page-feed-discovery.md", item: "9" },
  },
  /** 集まりに持つ、正規化した URL のハッシュの長さ */
  pageLayoutUrlHashBytes: {
    value: 16,
    unit: "bytes",
    decision: { file: "page-feed-discovery.md", item: "9" },
  },
  /** 前回受け入れた回からこの長さ以上たっていれば、新しい一覧として受け入れる */
  pageLayoutAcceptAfterDays: {
    value: 1,
    unit: "days",
    decision: { file: "page-feed-discovery.md", item: "9" },
  },
  /** この回数続けて保留したら、次の重ならない回は新しい一覧として受け入れる */
  pageLayoutMaxHoldsCount: {
    value: 2,
    unit: "times",
    decision: { file: "page-feed-discovery.md", item: "9" },
  },
  // サイトマップから記事を見つける（docs/decisions/page-feed-sitemaps.md）。Rust（crates/page-feed）が持つ値は、
  // 同じかをテストで確かめる（test/platform/fixed-values-rust.test.ts）。URL の長さは pageArticleUrlChars を使う
  /** robots.txt から覚える `Sitemap:` の行の数（content.md の 18 も同じ） */
  sitemapRobotsLinesCount: {
    value: 5,
    unit: "count",
    decision: { file: "page-feed-sitemaps.md", item: "2" },
  },
  /** 目次（sitemapindex）をたどる段の数 */
  sitemapIndexDepthCount: {
    value: 1,
    unit: "count",
    decision: { file: "page-feed-sitemaps.md", item: "2" },
  },
  /**
   * 1 回の取得で読むファイルの数。最初に読むファイルのうち目次だったものは数えず、目次でなかったものと、目次の子
   * （中身によらない）を、重なりを除いて数える。プレビューも同じ数え方で、これを超えると分かったサイトを候補にしない
   * （13）
   */
  sitemapFilesCount: {
    value: 20,
    unit: "count",
    decision: { file: "page-feed-sitemaps.md", item: "4、13" },
  },
  /** 1 つのファイルの、取る量（gzip のまま）と伸ばしたあとの大きさの上限 */
  sitemapFileBytes: {
    value: 10485760,
    unit: "bytes",
    decision: { file: "page-feed-sitemaps.md", item: "4" },
  },
  /** 1 つのファイルで読む `<loc>` の数 */
  sitemapLocsPerFileCount: {
    value: 50000,
    unit: "count",
    decision: { file: "page-feed-sitemaps.md", item: "4" },
  },
  /** 1 回の取得で取りにいく時間の合計（順番待ちを含めない）。1 つのファイルは pageFetchSeconds */
  sitemapFetchMinutes: {
    value: 2,
    unit: "minutes",
    decision: { file: "page-feed-sitemaps.md", item: "4" },
  },
  /** 順番待ちを含めた 1 回の取得の打ち切り */
  sitemapFetchCutoffMinutes: {
    value: 10,
    unit: "minutes",
    decision: { file: "page-feed-sitemaps.md", item: "4" },
  },
  /** 区切りに合う URL の数（重なりを除く）。1 つのフィードの見た記録の上限も同じ */
  sitemapMatchedUrlsCount: {
    value: 5000,
    unit: "count",
    decision: { file: "page-feed-sitemaps.md", item: "4、5" },
  },
  /** 購読するときに選べる区切りの数 */
  sitemapPrefixesCount: {
    value: 5,
    unit: "count",
    decision: { file: "page-feed-sitemaps.md", item: "3" },
  },
  /** 区切り 1 つの長さ */
  sitemapPrefixChars: {
    value: 200,
    unit: "chars",
    decision: { file: "page-feed-sitemaps.md", item: "3" },
  },
  /** 見た記録の 1 行の見積もり（URL のバイト数に足す。retention.md の 2） */
  sitemapSeenRowBytes: {
    value: 128,
    unit: "bytes",
    decision: { file: "page-feed-sitemaps.md", item: "5" },
  },
  /** 基準を作る回に、lastmod の新しい順に取り込む記事の数（1 回の上限がこれより小さければ、その数まで） */
  sitemapBaselineArticlesCount: {
    value: 20,
    unit: "count",
    decision: { file: "page-feed-sitemaps.md", item: "6" },
  },
  /** 基準を作る回に、同じ lastmod の URL がこの数以上ある時刻を、サイトを作った時刻とみなして外す */
  sitemapSiteCreatedUrlsCount: {
    value: 5,
    unit: "count",
    decision: { file: "page-feed-sitemaps.md", item: "6" },
  },
  /** 新しい記事の候補が区切りに合う URL のこの割合以上を占めたら、取り込みを保留する */
  sitemapChangeRatio: {
    value: 0.5,
    unit: "ratio",
    decision: { file: "page-feed-sitemaps.md", item: "7" },
  },
  /** この回数続けて保留したら、次の回は受け入れる */
  sitemapHoldsBeforeAcceptCount: {
    value: 2,
    unit: "times",
    decision: { file: "page-feed-sitemaps.md", item: "7" },
  },
  /** 誰も購読していないフィードの記録を消すまでの日数 */
  sitemapSeenRetentionDays: {
    value: 30,
    unit: "days",
    decision: { file: "page-feed-sitemaps.md", item: "9" },
  },
  /** プレビューで読むファイルの数 */
  sitemapPreviewFilesCount: {
    value: 3,
    unit: "count",
    decision: { file: "page-feed-sitemaps.md", item: "13" },
  },
  /** プレビューでサイトマップを読む時間の合計 */
  sitemapPreviewSeconds: {
    value: 30,
    unit: "seconds",
    decision: { file: "page-feed-sitemaps.md", item: "13" },
  },
  /** プレビューで返す区切りの候補の数 */
  sitemapPreviewGroupsCount: {
    value: 20,
    unit: "count",
    decision: { file: "page-feed-sitemaps.md", item: "13" },
  },
  /** プレビューで URL をまとめる区切りの段の数（パスの先頭から） */
  sitemapPreviewGroupDepthCount: {
    value: 1,
    unit: "count",
    decision: { file: "page-feed-sitemaps.md", item: "13" },
  },
  /** プレビューで区切りの候補ごとに返す例の数 */
  sitemapPreviewExamplesCount: {
    value: 3,
    unit: "count",
    decision: { file: "page-feed-sitemaps.md", item: "13" },
  },
  /** 帯を除くと縦か横がこれ未満になる画像は一致としない */
  letterboxLowestRatio: { value: 0.5, unit: "ratio", decision: { file: "content.md", item: "21" } },
  /** 幅か高さが 1〜2 と書かれた画像はサムネイルにしない */
  thumbnailTrackingHighestPixels: {
    value: 2,
    unit: "pixels",
    decision: { file: "images.md", item: "7" },
  },
  /** UTF-16 のコード単位 */
  relocationLinkScanChars: {
    value: 524288,
    unit: "chars",
    decision: { file: "feed-relocation.md", item: "2" },
  },
  errorKindChars: { value: 64, unit: "chars", decision: { file: "system-status.md", item: "1" } },
} as const satisfies Record<string, FixedValueDefinition>;

/** 一覧の名前 */
export type ConfigValueName = keyof typeof CONFIG_VALUES;

/** 求めた値。名前ごとに、その単位の整数 */
export type ConfigValues = { readonly [Name in ConfigValueName]: number };

/**
 * 使わなくなった数の環境変数。入っていれば警告を出して無視する（起動は止めない。container.md の 11）
 */
export const RETIRED_CONFIG_ENV: ReadonlyArray<{ readonly env: string; readonly instead: string }> =
  [{ env: "ARTICLE_RETENTION_DAYS", instead: "STORAGE_LIMIT_MIB" }];
