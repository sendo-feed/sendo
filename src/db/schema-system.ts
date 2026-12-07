/**
 * 裏の仕事と健全性の表（app_secrets から health_events まで。docs/decisions/jobs.md、docs/decisions/system-status.md）。
 * src/db/schema.ts が読み出し直すので、ほかからは schema.ts を読む。分け方の理由は schema.ts の先頭のコメント
 */
import { sql } from "drizzle-orm";
import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

/**
 * sendo が自分で作って持つ秘密（docs/decisions/images.md の 2）。画像の URL の署名の鍵と、VAPID の
 * 鍵の組（docs/decisions/web-push.md の 1）。初めて使うときに作る（db/secrets.ts）。行を消すと、
 * 次に使うときに作り直す
 */
export const appSecrets = sqliteTable("app_secrets", {
  name: text("name").primaryKey(),
  /** 署名の鍵は乱数を base64url にしたもの、VAPID の鍵の組は秘密の JWK の JSON */
  value: text("value").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
});

/**
 * 仕事の表（docs/decisions/container.md の 6）。
 *
 * 取り出すときに attempts を増やし、run_at を借りの期限まで先へ送る。終われば行を消し、失敗したら
 * run_at を少し先へ送ってやり直す。プロセスが途中で落ちても、借りの期限が過ぎればまた取り出される
 */
export const jobQueue = sqliteTable(
  "job_queue",
  {
    id: text("id").primaryKey(),
    /** 仕事（src/jobs/job.ts の Job）の JSON。取り出したあとで確かめる */
    job: text("job").notNull(),
    /** Discord の取得だけが持つ、直列に動かす単位 */
    discordFeedId: text("discord_feed_id"),
    /**
     * 同時に 1 本だけ動かす仕事の枠の名前（記事の解析の遡及。docs/decisions/article-analysis.md の 2。サイトマップの
     * 方式のフィードの取得など。名前は platform/node/job-queue.ts が決める）。
     * 枠ごとに未着手の仕事 1 つと、着手済みの仕事 1 つを持てる。着手済みがあれば、未着手を取り出さない
     */
    slot: text("slot"),
    /** 取り出した回数 */
    attempts: integer("attempts").notNull().default(0),
    /** この時刻を過ぎたら取り出してよい */
    runAt: integer("run_at", { mode: "timestamp_ms" }).notNull(),
    /**
     * 同じホストの順番を待って積み直した行の、最初に積み直す前の時期（docs/decisions/jobs.md の 2）。何度積み直しても
     * 上書きしない。取り出す順と、ジョブの表の遅れ（docs/decisions/system-status.md の 3、12）にだけ使う。取り出したら
     * 消す。積み直していない行は null
     */
    firstRunAt: integer("first_run_at", { mode: "timestamp_ms" }),
  },
  (table) => [
    index("job_queue_run_at_idx").on(table.runAt),
    // Discord の購読ごとに未着手の仕事 1 つと、着手済みの仕事 1 つを持てる。
    uniqueIndex("job_queue_discord_slot_idx").on(table.discordFeedId, sql`(${table.attempts} > 0)`),
    uniqueIndex("job_queue_slot_idx").on(table.slot, sql`(${table.attempts} > 0)`),
  ],
);

export const JOB_RUN_RESULTS = ["succeeded", "retrying", "gave_up"] as const;
export type JobRunResult = (typeof JOB_RUN_RESULTS)[number];

/**
 * 仕事の実行の記録（docs/decisions/system-status.md の 1）。ジョブの表から取り出した仕事を 1 回動かす
 * ごとに 1 行。仕事の対象と失敗のメッセージは持たない。人ごとのデータではなく、同期に載せない。
 * 保存容量には含めず、1 日 1 回の片付けが、残す日数より古い行を消す（同じく 4）
 */
export const jobRuns = sqliteTable(
  "job_runs",
  {
    id: text("id").primaryKey(),
    /** ジョブの表の行の ID（積んだときの乱数で、対象を表さない） */
    jobId: text("job_id").notNull(),
    /** 仕事の種類。中身の読めない仕事は invalid */
    type: text("type").notNull(),
    /** 何回目か（取り出した回数） */
    attempt: integer("attempt").notNull(),
    result: text("result", { enum: JOB_RUN_RESULTS }).notNull(),
    /** 失敗の種類（例外の code か名前）。成功なら null */
    errorKind: text("error_kind"),
    startedAt: integer("started_at", { mode: "timestamp_ms" }).notNull(),
    finishedAt: integer("finished_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    // 同じ回は 1 行だけ（重なれば入れない）。仕事の行の ID で絞る一覧にも使う
    uniqueIndex("job_runs_job_attempt_idx").on(table.jobId, table.attempt),
    // 新しい順の一覧と片付け。絞り込みの組ごとに、新しい順に読める索引を持つ
    index("job_runs_finished_idx").on(table.finishedAt, table.id),
    index("job_runs_type_finished_idx").on(table.type, table.finishedAt, table.id),
    index("job_runs_result_finished_idx").on(table.result, table.finishedAt, table.id),
    index("job_runs_type_result_finished_idx").on(
      table.type,
      table.result,
      table.finishedAt,
      table.id,
    ),
  ],
);

/**
 * 裏の仕組みの最後に進んだ時刻（docs/decisions/system-status.md の 2）。自分で時刻を持たない仕組みが、待ちを
 * 1 件以上減らしたときに、仕組みの名前の 1 行へ書く（今の値と大きいほう）。行は仕組みの数だけで増えないので、
 * 保存容量には含めない。同期に載せない
 */
export const backlogProgress = sqliteTable("backlog_progress", {
  name: text("name").primaryKey(),
  progressedAt: integer("progressed_at", { mode: "timestamp_ms" }).notNull(),
});

/**
 * 裏の仕組みの標本（docs/decisions/system-status.md の 3）。10 分の区切りの定期実行が 1 行取る。取った時刻は
 * 予定された区切りの時刻で、同じ時刻の行は 1 つだけ。積み残しとジョブの表の数は JSON で持つ（時刻は
 * ミリ秒）。保存容量には含めず、1 日 1 回の片付けが、残す日数より古い行を消す（同じく 4）。同期に載せない
 */
export const systemSamples = sqliteTable("system_samples", {
  takenAt: integer("taken_at", { mode: "timestamp_ms" }).primaryKey(),
  /** 積み残しの口の値（db/backlogs.ts の BacklogReport の並び） */
  backlogs: text("backlogs").notNull(),
  /** ジョブの表の種類ごとの数（db/system-status.ts の JobQueueTypeCounts の並び） */
  jobQueue: text("job_queue").notNull(),
  storageUsedBytes: integer("storage_used_bytes").notNull(),
  storageLimitBytes: integer("storage_limit_bytes").notNull(),
  /**
   * 使用量の集計が終わったか（docs/decisions/retention.md の 2。終わる前の使用量は小さく見える）。前の版の
   * sendo が取った行は null
   */
  storageMeasured: integer("storage_measured", { mode: "boolean" }),
  /**
   * 直近 60 分に諦めた仕事の、種類ごとの数（db/system-status.ts の GaveUpRunCounts の並び）。前の版の sendo が
   * 取った行は null
   */
  gaveUpRuns: text("gave_up_runs"),
  /**
   * 記事の取り込みと、直近 60 分のフィードの取得の結果（db/system-status.ts の FeedActivity）。前の版の sendo が
   * 取った行は、取り込みの時刻と 3 つの数が null（記事がないときは、取り込みの時刻だけが null）
   */
  lastArticleAt: integer("last_article_at", { mode: "timestamp_ms" }),
  subscribedFeeds: integer("subscribed_feeds"),
  fetchAttempted: integer("fetch_attempted"),
  fetchFailed: integer("fetch_failed"),
  /**
   * 前に取った標本のあとからの、外のサービスごとの要求と失敗の数（system-status/external-calls.ts の
   * ExternalCallCounts の並び）。前の版の sendo が取った行は null
   */
  externalCalls: text("external_calls"),
  databaseBytes: integer("database_bytes").notNull(),
  rssBytes: integer("rss_bytes").notNull(),
  heapUsedBytes: integer("heap_used_bytes").notNull(),
});

/** 健全性の指標の状態（docs/decisions/system-status.md の 8）。悪い状態は warning と critical */
export const HEALTH_STATES = ["ok", "warning", "critical"] as const;
export type HealthState = (typeof HEALTH_STATES)[number];
export type BadHealthState = Exclude<HealthState, "ok">;

/**
 * 健全性の記録（docs/decisions/system-status.md の 9）。指標と対象ごとに、悪い状態の標本が続く間を 1 行に
 * する。時刻はどれも標本の時刻（予定された区切りの時刻）。終えた時刻のない行（続いている行）は、指標と対象
 * ごとに 1 つだけ。保存容量には含めず、1 日 1 回の片付けが、終えてから残す日数より古い行を消す（同じく
 * 4）。同期に載せない
 */
export const healthEvents = sqliteTable(
  "health_events",
  {
    id: text("id").primaryKey(),
    /** 指標の名前（英語の固定の名前。backlog-delay など） */
    metric: text("metric").notNull(),
    /** 指標の中の対象（積み残しなら仕組みの名前）。分けない指標は空文字 */
    target: text("target").notNull(),
    /** いちばん悪かった状態（warning から critical に上げ、下げない） */
    state: text("state", { enum: ["warning", "critical"] }).notNull(),
    /** 最後に当てた悪い標本の状態 */
    lastState: text("last_state", { enum: ["warning", "critical"] }).notNull(),
    startedAt: integer("started_at", { mode: "timestamp_ms" }).notNull(),
    /** 最後に悪かった標本の時刻。同じ時刻の標本を二度当てないための印も兼ねる */
    lastBadAt: integer("last_bad_at", { mode: "timestamp_ms" }).notNull(),
    /** 終えた標本の時刻。続いている間は null */
    endedAt: integer("ended_at", { mode: "timestamp_ms" }),
    /** いちばん悪かった値（悪いほど大きい 0 以上の整数）。求められなければ null */
    worstValue: integer("worst_value"),
    /** 値の単位（英語の固定の名前。minutes など）。値がなければ null */
    unit: text("unit"),
    /** 危険（critical）が続けて何回か。warning の標本で 0 に戻す */
    criticalStreak: integer("critical_streak").notNull(),
    /**
     * 最後に管理者へ知らせた標本の時刻（docs/decisions/system-status.md の 11）。まだ知らせていなければ
     * null。知らせる条件を確かめる文と同じ文で付ける
     */
    alertedAt: integer("alerted_at", { mode: "timestamp_ms" }),
  },
  (table) => [
    uniqueIndex("health_events_ongoing_idx")
      .on(table.metric, table.target)
      .where(sql`${table.endedAt} is null`),
    // 新しい順の一覧
    index("health_events_started_idx").on(table.startedAt, table.id),
    // 片付け
    index("health_events_ended_idx").on(table.endedAt).where(sql`${table.endedAt} is not null`),
  ],
);
