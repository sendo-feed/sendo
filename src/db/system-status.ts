/**
 * 裏の仕事の実行状況（docs/decisions/system-status.md）。仕事の実行の記録（1）と、ジョブの表の種類ごとの
 * 数（3）を読み書きする。人ごとのデータではないので、ユーザーでは絞らない。対象を表す値（フィードや記事、
 * ユーザーの ID）は持たず、返さない。
 *
 * ジョブの表が仕事を 1 回動かすごとに、実行の記録（job_runs）を 1 行残す。入れるのは platform/node/job-queue.ts で、
 * 仕事の行を消すかやり直しに回す前に入れ、失敗しても仕事の結果は変えない。失敗のメッセージは残さず、失敗の種類は
 * lib/error-kind.ts で例外の code か名前だけにする。実行の記録と標本の行（system_samples）は保存容量に含めず、1 日
 * 1 回の片付けが残す日数より古い行を消す（実行の記録は利用者の操作でも増えるので、消しきれなければ続きの仕事
 * clean-up-job-runs を積んで流入に追いつく）。集計とジョブの表の数は重い読み取りで流す
 */
import { type SQL, sql } from "drizzle-orm";
import type { HeavyRead } from "../platform";
import type { ExternalCallCounts } from "../system-status/external-calls";
import { type Database, getRow } from ".";
import type { BacklogState, SampledBacklog } from "./backlogs";
import { discordDueAt } from "./discord";
import type { JobRunResult } from "./schema";

/** 実行の記録の 1 行 */
export interface JobRunRecord {
  jobId: string;
  type: string;
  attempt: number;
  result: JobRunResult;
  errorKind: string | null;
  startedAt: Date;
  finishedAt: Date;
}

/**
 * 実行の記録を 1 行入れる。仕事の行の ID と何回目かで 1 行にし、重なれば入れない（決定の 1）
 */
export async function recordJobRun(db: Database, run: JobRunRecord): Promise<void> {
  await db.run(sql`
    insert into job_runs (id, job_id, type, attempt, result, error_kind, started_at, finished_at)
    values (${crypto.randomUUID()}, ${run.jobId}, ${run.type}, ${run.attempt}, ${run.result},
      ${run.errorKind}, ${run.startedAt.getTime()}, ${run.finishedAt.getTime()})
    on conflict (job_id, attempt) do nothing
  `);
}

/**
 * 終えた時刻が before より前の記録を、古い順に limit 行まで消す（決定の 4）。消した行の数を返す
 */
export async function collectOldJobRuns(
  db: Database,
  input: { before: Date; limit: number },
): Promise<number> {
  const rows = await db.all<{ id: string }>(sql`
    delete from job_runs
    where rowid in (
      select rowid from job_runs where finished_at < ${input.before.getTime()}
      order by finished_at limit ${input.limit}
    )
    returning id
  `);
  return rows.length;
}

/** 一覧のページの位置。前のページの最後の行の、終えた時刻と記録の ID */
export interface JobRunCursor {
  finishedAt: number;
  id: string;
}

export function encodeJobRunCursor(cursor: JobRunCursor): string {
  return `${cursor.finishedAt}.${cursor.id}`;
}

/** 読めなければ null */
export function decodeJobRunCursor(text: string): JobRunCursor | null {
  const match = /^(\d{1,15})\.([0-9a-f-]{36})$/.exec(text);
  const [, finishedAt, id] = match ?? [];
  if (finishedAt === undefined || id === undefined) return null;
  return { finishedAt: Number(finishedAt), id };
}

export interface JobRunFilter {
  type?: string | undefined;
  result?: JobRunResult | undefined;
  jobId?: string | undefined;
  /** この時刻以後に終えたもの */
  since?: Date | undefined;
  /** この時刻より前に終えたもの */
  until?: Date | undefined;
}

export interface JobRunRow extends JobRunRecord {
  id: string;
}

/**
 * 実行の記録を、新しい順（終えた時刻、記録の ID の降順）に limit 行まで読む。索引で上限の行数だけを
 * 読むので、主の接続で読む（決定の 6）。次のページがあれば、その位置も返す。
 *
 * 絞り込みの組ごとに使う索引：なし → (finished_at, id)、種類 → (type, …)、結果 → (result, …)、
 * 種類と結果 → (type, result, …)、仕事の行の ID（ほかと組んでも）→ (job_id, attempt)。1 つの仕事の
 * 記録は数行なので、仕事の行の ID があれば、ほかの条件の列は単項の + で索引に使わせない（統計がないと
 * プランナーが種類や結果の索引を選び、その種類の行を全部なめるため）
 */
export async function listJobRuns(
  db: Database,
  input: JobRunFilter & { cursor?: JobRunCursor | undefined; limit: number },
): Promise<{ runs: JobRunRow[]; next: JobRunCursor | null }> {
  const conditions: SQL[] = [];
  const byJob = input.jobId !== undefined;
  if (input.type !== undefined) {
    conditions.push(byJob ? sql`+type = ${input.type}` : sql`type = ${input.type}`);
  }
  if (input.result !== undefined) {
    conditions.push(byJob ? sql`+result = ${input.result}` : sql`result = ${input.result}`);
  }
  if (input.jobId !== undefined) conditions.push(sql`job_id = ${input.jobId}`);
  if (input.since !== undefined) conditions.push(sql`finished_at >= ${input.since.getTime()}`);
  if (input.until !== undefined) conditions.push(sql`finished_at < ${input.until.getTime()}`);
  if (input.cursor !== undefined) {
    conditions.push(sql`(finished_at, id) < (${input.cursor.finishedAt}, ${input.cursor.id})`);
  }
  const where = conditions.length > 0 ? sql`where ${sql.join(conditions, sql` and `)}` : sql``;
  const rows = await db.all<{
    id: string;
    job_id: string;
    type: string;
    attempt: number;
    result: JobRunResult;
    error_kind: string | null;
    started_at: number;
    finished_at: number;
  }>(sql`
    select id, job_id, type, attempt, result, error_kind, started_at, finished_at
    from job_runs ${where}
    order by finished_at desc, id desc
    limit ${input.limit + 1}
  `);
  const page = rows.slice(0, input.limit);
  const last = page.at(-1);
  return {
    runs: page.map((row) => ({
      id: row.id,
      jobId: row.job_id,
      type: row.type,
      attempt: row.attempt,
      result: row.result,
      errorKind: row.error_kind,
      startedAt: new Date(row.started_at),
      finishedAt: new Date(row.finished_at),
    })),
    next:
      rows.length > input.limit && last !== undefined
        ? { finishedAt: last.finished_at, id: last.id }
        : null,
  };
}

/** 時間の区切り × 種類ごとの集計の 1 行 */
export interface JobRunBucket {
  /** 区切りの始まり */
  start: Date;
  type: string;
  succeeded: number;
  retrying: number;
  gaveUp: number;
  /** かかった時間（終えた時刻 − 始めた時刻）の合計と最大（ミリ秒） */
  totalDurationMs: number;
  maxDurationMs: number;
}

/**
 * [since, until) に終えた記録を、bucketMs の区切り（UNIX 時間の 0 から数える）× 種類ごとに数える。
 * 重い読み取りで流す（決定の 6）
 */
export async function summarizeJobRuns(
  heavyRead: HeavyRead,
  input: { since: Date; until: Date; bucketMs: number },
): Promise<JobRunBucket[]> {
  const rows = await heavyRead.all<{
    start: number;
    type: string;
    succeeded: number;
    retrying: number;
    gave_up: number;
    total_duration_ms: number;
    max_duration_ms: number;
  }>(sql`
    select (finished_at / cast(${input.bucketMs} as integer)) * cast(${input.bucketMs} as integer)
      as start, type,
      sum(result = 'succeeded') as succeeded,
      sum(result = 'retrying') as retrying,
      sum(result = 'gave_up') as gave_up,
      sum(max(finished_at - started_at, 0)) as total_duration_ms,
      max(max(finished_at - started_at, 0)) as max_duration_ms
    from job_runs
    where finished_at >= ${input.since.getTime()} and finished_at < ${input.until.getTime()}
    group by start, type
    order by start, type
  `);
  return rows.map((row) => ({
    start: new Date(row.start),
    type: row.type,
    succeeded: row.succeeded,
    retrying: row.retrying,
    gaveUp: row.gave_up,
    totalDurationMs: row.total_duration_ms,
    maxDurationMs: row.max_duration_ms,
  }));
}

/** 直近に諦めた仕事の、種類ごとの数（決定の 3。健全性の指標の job-gave-up と job-lease-expired が使う） */
export interface GaveUpRunCounts {
  type: string;
  /** 結果が gave_up で、失敗の種類が lease_expired でないもの（invalid_job を含む） */
  gaveUp: number;
  /** 結果が gave_up で、失敗の種類が lease_expired のもの */
  leaseExpired: number;
}

/**
 * (until − windowMs, until] に終えた実行の記録のうち、結果が gave_up のものを、種類ごとに、失敗の種類が
 * lease_expired かどうかで分けて数える。数が 0 の種類は返さない。(result, finished_at) の索引で読み、重い
 * 読み取りで流す（決定の 3、6）
 */
export async function countGaveUpJobRuns(
  heavyRead: HeavyRead,
  input: { until: Date; windowMs: number },
): Promise<GaveUpRunCounts[]> {
  const rows = await heavyRead.all<{ type: string; gave_up: number; lease_expired: number }>(sql`
    select type,
      sum(coalesce(error_kind, '') != 'lease_expired') as gave_up,
      sum(coalesce(error_kind, '') = 'lease_expired') as lease_expired
    from job_runs
    where result = 'gave_up'
      and finished_at > ${input.until.getTime() - input.windowMs}
      and finished_at <= ${input.until.getTime()}
    group by type
    order by type
  `);
  return rows.map((row) => ({
    type: row.type,
    gaveUp: row.gave_up,
    leaseExpired: row.lease_expired,
  }));
}

/**
 * 記事の取り込みと、フィードの取得の結果（決定の 3。健全性の指標の article-intake と feed-fetch-failure が使う）。
 * 数と時刻だけで、どのフィードかは持たない（決定の 6）
 */
export interface FeedActivity {
  /** 最後に記事を取り込んだ時刻（記事の行の取り込み時刻のいちばん新しいもの）。記事がなければ null */
  lastArticleAt: Date | null;
  /** 購読中のフィード（消した印のない購読が 1 つ以上あるフィード）の数 */
  subscribedFeeds: number;
  /** 購読中のフィードのうち、窓の中に取得を試したものの数 */
  fetchAttempted: number;
  /** そのうち、最後の試行が失敗したもの（429 を受けた回は失敗に数えない）の数 */
  fetchFailed: number;
}

/**
 * 記事の取り込みとフィードの取得の結果を数える。取得を試した時刻が (until − windowMs, until] のフィードを、
 * 試したものとして数える。失敗は、最後の試行の理由のコードが残っているもの（成功すると消える。429 の
 * rate_limited は jobs.md の 9 と同じく失敗に数えない）。重い読み取りで流す（決定の 3、6）
 */
export async function readFeedActivity(
  heavyRead: HeavyRead,
  input: { until: Date; windowMs: number },
): Promise<FeedActivity> {
  const [articles] = await heavyRead.all<{ last_article_at: number | null }>(sql`
    select max(created_at) as last_article_at from articles
  `);
  const [fetches] = await heavyRead.all<{
    subscribed: number | null;
    attempted: number | null;
    failed: number | null;
  }>(sql`
    select
      count(*) as subscribed,
      sum(f.last_fetched_at > ${input.until.getTime() - input.windowMs}
        and f.last_fetched_at <= ${input.until.getTime()}) as attempted,
      sum(f.last_fetched_at > ${input.until.getTime() - input.windowMs}
        and f.last_fetched_at <= ${input.until.getTime()}
        and f.last_error_code is not null and f.last_error_code != 'rate_limited') as failed
    from feeds f
    where exists (select 1 from subscriptions s where s.feed_id = f.id and s.deleted_at is null)
  `);
  return {
    lastArticleAt:
      articles?.last_article_at === null || articles?.last_article_at === undefined
        ? null
        : new Date(articles.last_article_at),
    subscribedFeeds: fetches?.subscribed ?? 0,
    fetchAttempted: fetches?.attempted ?? 0,
    fetchFailed: fetches?.failed ?? 0,
  };
}

/** ジョブの表の、種類ごとの数（決定の 3） */
export interface JobQueueTypeCounts {
  /** 仕事の種類。中身の読めない行は invalid */
  type: string;
  /** 取り出したことのない行のうち、時期の来たもの */
  unclaimedDue: number;
  /** そのいちばん古い時期 */
  oldestUnclaimedDueAt: Date | null;
  /**
   * そのうち、Discord の待機の行（取得に失敗した Discord の購読のフィードの、次に取りにいってよい時刻がまだ
   * 来ていないために取り出さない行）を除いたもののいちばん古い時期（決定の 3。健全性の指標の
   * job-queue-delay が使う）。前の版の sendo が取った標本の行は持たない（null）
   */
  oldestRunnableDueAt: Date | null;
  /** 取り出したことのない行のうち、時期の来ていないもの（時刻を指定して積んだ仕事） */
  unclaimedScheduled: number;
  /** 一度取り出した行のうち、時期の来ていないもの（借りの途中か、やり直しを待つもの） */
  claimedPending: number;
  /** 一度取り出した行のうち、時期の来たもの（借りの期限が切れたか、やり直しの時期が来たもの） */
  claimedDue: number;
}

/**
 * ジョブの表を種類ごとに数える。行のない種類は返さない。種類は仕事の JSON から取るので、表をなめる。
 * 重い読み取りで流す（決定の 6）。now を関数で渡すと、重い読み取りのスレッドが読み始める直前に呼んで、その時刻
 * で数える（今の状態の API が、読み始めた時刻から 1 秒だけ使い回すため）。数えた時刻も返す
 */
export async function countJobQueue(
  heavyRead: HeavyRead,
  now: Date | (() => Date),
): Promise<{ at: Date; counts: JobQueueTypeCounts[] }> {
  let at = typeof now === "function" ? undefined : now;
  const rows = await heavyRead.all<{
    type: string;
    unclaimed_due: number;
    oldest_unclaimed_due_at: number | null;
    oldest_runnable_due_at: number | null;
    unclaimed_scheduled: number;
    claimed_pending: number;
    claimed_due: number;
  }>(() => {
    at ??= typeof now === "function" ? now() : now;
    const time = at.getTime();
    return sql`
      select
        coalesce(
          case when json_valid(job) and json_type(job, '$.type') = 'text'
            then json_extract(job, '$.type') end,
          'invalid'
        ) as type,
        sum(attempts = 0 and due) as unclaimed_due,
        min(case when attempts = 0 and due then due_at end) as oldest_unclaimed_due_at,
        min(case when attempts = 0 and due and not exists (
          select 1 from feeds
          where feeds.id = q.discord_feed_id and feeds.discord_connection_id is not null
            and feeds.last_error_code is not null and ${discordDueAt} > ${time}
        ) then due_at end) as oldest_runnable_due_at,
        sum(attempts = 0 and not due) as unclaimed_scheduled,
        sum(attempts > 0 and not due) as claimed_pending,
        sum(attempts > 0 and due) as claimed_due
      from (
        -- 同じホストの順番で積み直した行は、積み直す前の時期で、時期の来た行として数える
        -- （docs/decisions/jobs.md の 2。取り出したことがあるかの分け方は変えない）
        select job, attempts, discord_feed_id,
          coalesce(first_run_at, run_at) as due_at,
          (first_run_at is not null or run_at <= ${time}) as due
        from job_queue
      ) q
      group by 1
      order by 1
    `;
  });
  if (at === undefined) throw new Error("the job queue count did not start");
  const counts = rows.map((row) => ({
    type: row.type,
    unclaimedDue: row.unclaimed_due,
    oldestUnclaimedDueAt:
      row.oldest_unclaimed_due_at === null ? null : new Date(row.oldest_unclaimed_due_at),
    oldestRunnableDueAt:
      row.oldest_runnable_due_at === null ? null : new Date(row.oldest_runnable_due_at),
    unclaimedScheduled: row.unclaimed_scheduled,
    claimedPending: row.claimed_pending,
    claimedDue: row.claimed_due,
  }));
  return { at, counts };
}

/**
 * DB ファイルの大きさ（ページの数 × ページの大きさ。空きのページを含み、WAL は含まない。決定の 3）。
 * 重い読み取りの接続で読む
 */
export async function readDatabaseBytes(heavyRead: HeavyRead): Promise<number> {
  const [row] = await heavyRead.all<{ bytes: number }>(sql`
    select c.page_count * s.page_size as bytes from pragma_page_count() c, pragma_page_size() s
  `);
  return row?.bytes ?? 0;
}

/** 標本の 1 行（決定の 3） */
export interface SystemSample {
  takenAt: Date;
  backlogs: SampledBacklog[];
  jobQueue: JobQueueTypeCounts[];
  storageUsedBytes: number;
  storageLimitBytes: number;
  /** 使用量の集計が終わったか。前の版の sendo が取った行は null */
  storageMeasured: boolean | null;
  /** 直近 60 分に諦めた仕事の、種類ごとの数。前の版の sendo が取った行は null */
  gaveUpRuns: GaveUpRunCounts[] | null;
  /** 記事の取り込みと、直近 60 分のフィードの取得の結果。前の版の sendo が取った行は null */
  feedActivity: FeedActivity | null;
  /** 前に取った標本のあとからの、外のサービスへの要求と失敗の数。前の版の sendo が取った行は null */
  externalCalls: ExternalCallCounts[] | null;
  databaseBytes: number;
  rssBytes: number;
  heapUsedBytes: number;
}

/** 標本を 1 行入れる。同じ時刻の行があれば入れない */
export async function insertSystemSample(db: Database, sample: SystemSample): Promise<boolean> {
  const rows = await db.all<{ takenAt: number }>(sql`
    insert into system_samples (taken_at, backlogs, job_queue, storage_used_bytes, storage_limit_bytes,
      storage_measured, gave_up_runs, last_article_at, subscribed_feeds, fetch_attempted, fetch_failed,
      external_calls, database_bytes, rss_bytes, heap_used_bytes)
    values (${sample.takenAt.getTime()}, ${JSON.stringify(sample.backlogs.map(backlogToJson))},
      ${JSON.stringify(sample.jobQueue.map(jobQueueToJson))}, ${sample.storageUsedBytes},
      ${sample.storageLimitBytes},
      ${sample.storageMeasured === null ? null : sample.storageMeasured ? 1 : 0},
      ${sample.gaveUpRuns === null ? null : JSON.stringify(sample.gaveUpRuns)},
      ${sample.feedActivity?.lastArticleAt?.getTime() ?? null},
      ${sample.feedActivity?.subscribedFeeds ?? null}, ${sample.feedActivity?.fetchAttempted ?? null},
      ${sample.feedActivity?.fetchFailed ?? null},
      ${sample.externalCalls === null ? null : JSON.stringify(sample.externalCalls)},
      ${sample.databaseBytes}, ${sample.rssBytes}, ${sample.heapUsedBytes})
    on conflict (taken_at) do nothing
    returning taken_at as takenAt
  `);
  return rows.length > 0;
}

/** 取った時刻が before より前の標本を、古い順に limit 行まで消す（決定の 4）。消した行の数を返す */
export async function collectOldSystemSamples(
  db: Database,
  input: { before: Date; limit: number },
): Promise<number> {
  const rows = await db.all<{ takenAt: number }>(sql`
    delete from system_samples
    where taken_at in (
      select taken_at from system_samples where taken_at < ${input.before.getTime()}
      order by taken_at limit ${input.limit}
    )
    returning taken_at as takenAt
  `);
  return rows.length;
}

/** 最後に取った標本の時刻。なければ null */
export async function readLastSampleAt(db: Database): Promise<Date | null> {
  const row = await getRow<{ takenAt: number | null }>(
    db,
    sql`select max(taken_at) as takenAt from system_samples`,
  );
  return row?.takenAt === null || row?.takenAt === undefined ? null : new Date(row.takenAt);
}

/**
 * [since, until) に取った標本を、古い順に返す。stepMs の区切り（UNIX 時間の 0 から数える）ごとに、いちばん
 * 早い標本を 1 つ返して間引く。欠けた標本（飛ばした回、再起動、失敗）があっても、その区切りにほかの標本が
 * あれば返す。行の数は limit まで。重い読み取りで流す（決定の 6）
 */
export async function listSystemSamples(
  heavyRead: HeavyRead,
  input: { since: Date; until: Date; stepMs: number; limit: number },
): Promise<SystemSample[]> {
  const rows = await heavyRead.all<{
    taken_at: number;
    backlogs: string;
    job_queue: string;
    storage_used_bytes: number;
    storage_limit_bytes: number;
    storage_measured: number | null;
    gave_up_runs: string | null;
    last_article_at: number | null;
    subscribed_feeds: number | null;
    fetch_attempted: number | null;
    fetch_failed: number | null;
    external_calls: string | null;
    database_bytes: number;
    rss_bytes: number;
    heap_used_bytes: number;
  }>(sql`
    select taken_at, backlogs, job_queue, storage_used_bytes, storage_limit_bytes, storage_measured,
      gave_up_runs, last_article_at, subscribed_feeds, fetch_attempted, fetch_failed, external_calls,
      database_bytes, rss_bytes, heap_used_bytes
    from system_samples
    where taken_at in (
      select min(taken_at) from system_samples
      where taken_at >= ${input.since.getTime()} and taken_at < ${input.until.getTime()}
      group by taken_at / cast(${input.stepMs} as integer)
    )
    order by taken_at
    limit ${input.limit}
  `);
  return rows.map((row) => ({
    takenAt: new Date(row.taken_at),
    backlogs: (JSON.parse(row.backlogs) as BacklogJson[]).map(backlogFromJson),
    jobQueue: (JSON.parse(row.job_queue) as JobQueueJson[]).map(jobQueueFromJson),
    storageUsedBytes: row.storage_used_bytes,
    storageLimitBytes: row.storage_limit_bytes,
    storageMeasured: row.storage_measured === null ? null : row.storage_measured !== 0,
    gaveUpRuns:
      row.gave_up_runs === null ? null : (JSON.parse(row.gave_up_runs) as GaveUpRunCounts[]),
    // 取得の数のない行は、前の版の sendo が取った行（記事がないときは、取り込みの時刻だけが null）
    feedActivity:
      row.subscribed_feeds === null || row.fetch_attempted === null || row.fetch_failed === null
        ? null
        : {
            lastArticleAt: row.last_article_at === null ? null : new Date(row.last_article_at),
            subscribedFeeds: row.subscribed_feeds,
            fetchAttempted: row.fetch_attempted,
            fetchFailed: row.fetch_failed,
          },
    externalCalls:
      row.external_calls === null ? null : (JSON.parse(row.external_calls) as ExternalCallCounts[]),
    databaseBytes: row.database_bytes,
    rssBytes: row.rss_bytes,
    heapUsedBytes: row.heap_used_bytes,
  }));
}

type BacklogJson = Omit<
  SampledBacklog,
  | "oldestPendingAt"
  | "lastProgressAt"
  | "waitedSince"
  | "perRunCount"
  | "delayAfterMinutes"
  | "state"
> & {
  oldestPendingAt: number | null;
  lastProgressAt: number | null;
  // 前の版の sendo が取った行にはない
  waitedSince?: number | null;
  perRunCount?: number | null;
  delayAfterMinutes?: number | null;
  state?: BacklogState | null;
};
type JobQueueJson = Omit<JobQueueTypeCounts, "oldestUnclaimedDueAt" | "oldestRunnableDueAt"> & {
  oldestUnclaimedDueAt: number | null;
  // 前の版の sendo が取った行にはない
  oldestRunnableDueAt?: number | null;
};

/** 標本に残す項目だけを書く（今の状態の値は、標本に残さない項目も持つ） */
function backlogToJson(row: SampledBacklog): BacklogJson {
  return {
    name: row.name,
    pending: row.pending,
    oldestPendingAt: row.oldestPendingAt?.getTime() ?? null,
    lastProgressAt: row.lastProgressAt?.getTime() ?? null,
    perRunCount: row.perRunCount,
    delayAfterMinutes: row.delayAfterMinutes,
    waitedSince: row.waitedSince?.getTime() ?? null,
    state: row.state,
  };
}

function backlogFromJson(row: BacklogJson): SampledBacklog {
  const date = (value: number | null | undefined) =>
    value === null || value === undefined ? null : new Date(value);
  return {
    name: row.name,
    pending: row.pending,
    oldestPendingAt: date(row.oldestPendingAt),
    lastProgressAt: date(row.lastProgressAt),
    perRunCount: row.perRunCount ?? null,
    delayAfterMinutes: row.delayAfterMinutes ?? null,
    waitedSince: date(row.waitedSince),
    state: row.state ?? null,
  };
}

function jobQueueToJson(row: JobQueueTypeCounts): JobQueueJson {
  return {
    ...row,
    oldestUnclaimedDueAt: row.oldestUnclaimedDueAt?.getTime() ?? null,
    oldestRunnableDueAt: row.oldestRunnableDueAt?.getTime() ?? null,
  };
}

function jobQueueFromJson(row: JobQueueJson): JobQueueTypeCounts {
  return {
    ...row,
    oldestUnclaimedDueAt:
      row.oldestUnclaimedDueAt === null ? null : new Date(row.oldestUnclaimedDueAt),
    oldestRunnableDueAt:
      row.oldestRunnableDueAt === null || row.oldestRunnableDueAt === undefined
        ? null
        : new Date(row.oldestRunnableDueAt),
  };
}
