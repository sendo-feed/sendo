/**
 * 仕事の運び方（docs/decisions/container.md の 6、docs/decisions/jobs.md）。仕事を SQLite の表（job_queue）に
 * 積み、同じプロセスの中で取り出して動かす。
 *
 * - 積むとき：run_at に、取り出してよい時刻を入れる。指定がなければ今
 * - 取り出すとき：1 つの文で、取り出した回数を増やし、run_at を借りの期限まで先へ送る
 * - 終わったら：行を消す
 * - 失敗したら：MAX_ATTEMPTS 回までは、run_at を少し先へ送ってやり直す。それ以上は諦めて消す
 * - プロセスが途中で落ちたら：借りの期限が過ぎれば、また取り出される。どの仕事も何度実行しても
 *   同じ結果になるので、二重に動いても壊れない
 *
 * jobs/ からは、仕事を 1 つずつ積み、1 つずつ受け取るように見える。
 *
 * 仕事は、内の仕事と外へ取りにいく仕事（外の仕事）に分け、別々に取り出して動かす（docs/decisions/jobs.md の 2）。
 * 互いの枠と予算は使わない
 * - 内の仕事：同時に innerJobConcurrencyCount（2）本まで。時期の早い順
 * - 外の仕事：メモリの予算（FETCH_JOBS_MEMORY_MIB）と取り分の中で動かす（fetch-job-budget.ts）。候補を区分ごとに
 *   時期の順に読み、取り分に満たない区分を先にして 1 つずつ確かめ、通った行をその行の ID で取り出す（取り出す文の
 *   中で、まだ取り出せることを確かめる）。取り分に満たない区分の先頭が予算の残りか本数で動かせなければ、ほかも新しく
 *   動かさずに空くのを待つ
 * - 外の仕事は、取り出す前に最初の取得が同じホストの順番に並ぶかを確かめ（sameHostCheck）、並ぶなら取り出さず
 *   （予算も確保せず）、時期だけを先へ送る。最初に積み直す前の時期を first_run_at に残し、取り出す順と遅れに使う。
 *   取り出した回数、やり直しの回数、実行の記録には数えない
 * - 1 回の取り出しで外の仕事の候補を読む回数には上限を置く。同じホストの順番を待つ行が多く、上限で区切ったときは、
 *   次に起きたときに読んだ位置の続きから読む（積み直しで 1 周が長くなっても、後ろの行に届くように。区切ったあとも寝て、
 *   フィードを出す側が積ませた行の数で、積み直しの書き込みを休みなく続けさせない）。積み直した行の時期が来たら、
 *   見回りを待たずにループを起こす
 * - 取り出しの途中で文が失敗しても、同じ回に取り出した分は動かす（終わったときに予算と予約を返す）。残りは次の回で拾う
 * - 外への取得の時間の予算を使い切ったもと（docs/decisions/fetch.md の 3、4。fetcher/fetch-time-budget.ts）の仕事
 *   （ページから抜く仕事（開いたときに積んだ仕事を除く）と、記事の一覧のページから作るフィードの記事のページの仕事）は、
 *   ほかに今動かせる外の仕事がある間は後回しにする。候補を、使い切ったもとの仕事とそれ以外に分けて読み、それ以外を
 *   今までどおりに選び終え、取り分の先頭で止まらず、読んでいない候補も残っていないときだけ、使い切ったもとの仕事を
 *   今までどおりの順で選ぶ。後回しの行も「待ち」に数える。取り出す順を変えるだけで、行は変えない（取り出した回数、
 *   やり直しの回数、待ちの行の試した回数、PDF の試みには数えない）。フィードの取得の仕事は後回しにしない
 *
 * 取り出した仕事を 1 回動かすごとに、実行の記録を 1 行残す（docs/decisions/system-status.md の 1）。
 * 記録は、仕事の行を消すかやり直しに回す前に入れる。記録に失敗しても、仕事の結果は変えない
 *
 * 仕事を積んだ・取り出した・終えたことは onChange で知らせる（管理者だけの WebSocket。
 * docs/decisions/system-status.md の 15）。revision() で、今の状態の API がジョブの表の数を 1 秒だけ
 * 使い回してよいかを決める
 */
import {
  and,
  asc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lte,
  notExists,
  notInArray,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { Database } from "../../db";
import { discordDueAt } from "../../db/discord";
import {
  articles,
  discordConnections,
  feeds,
  type JobRunResult,
  jobQueue,
  subscriptions,
} from "../../db/schema";
import { recordJobRun } from "../../db/system-status";
import type { SameHostCheck } from "../../jobs/fetch-host";
import { extractPageSlot, type Job, jobSchema } from "../../jobs/job";
import { errorKind } from "../../lib/error-kind";
import { loggableError } from "../../lib/log-error";
import type { JobQueue, RunningJob } from "..";
import { CONFIG_VALUES, FIXED_VALUES } from "../config-values";
import {
  FETCH_JOB_CATEGORIES,
  FETCH_JOB_CONCURRENCY,
  type FeedFetchMethod,
  FetchJobBudget,
  type FetchJobCategory,
  fetchJobBytes,
  isFetchJobType,
  smallestFetchJobBytes,
} from "./fetch-job-budget";

/** 1 つの仕事を試す回数の上限（docs/decisions/jobs.md の 5） */
export const MAX_ATTEMPTS = FIXED_VALUES.jobMaxAttemptsCount.value;

/** 失敗した仕事を、やり直すまで置く時間 */
export const RETRY_DELAY_MS = FIXED_VALUES.jobRetryDelayMinutes.value * 60 * 1000;

/**
 * 取り出してから、終わるまでの猶予。これを過ぎても終わらなければ（プロセスが落ちたなど）、
 * また取り出される。フィードの取得の借り（jobs/schedule.ts）と同じ長さにする
 */
export const LEASE_MS = FIXED_VALUES.jobLeaseMinutes.value * 60 * 1000;

/** 内の仕事を同時に動かす本数（docs/decisions/jobs.md の 2） */
export const INNER_CONCURRENCY = FIXED_VALUES.innerJobConcurrencyCount.value;

/** 外の仕事の候補を、区分ごとに 1 回で読む数。外の仕事は同時にこれより多くは動かない */
const FETCH_CANDIDATES_PER_CATEGORY = FETCH_JOB_CONCURRENCY;

/**
 * 1 回の取り出しで候補を読む回数の上限。同じホストの順番を待つ行が多いと、読んだ候補を積み直しで使い切るたびに
 * 読み直すことになり、1 回の取り出しが長くなって内の仕事も取り出せなくなる。上限で区切ったときは、次に起きたときに
 * 読んだ位置の続きから読む
 */
const FETCH_CANDIDATE_READS_PER_CLAIM = 2;

/** 積まれた知らせがなくても、表を見に行く間隔（やり直しの時期や、指定した時刻が来た仕事を拾う） */
const POLL_INTERVAL_MS = FIXED_VALUES.jobPollIntervalSeconds.value * 1000;

/** 1 つの文で積む仕事の数 */
const ENQUEUE_CHUNK_SIZE = 100;

export type JobRunner = (job: Job) => Promise<void>;

const noop = () => {};

/** サイトマップの方式のフィードの取得の仕事の枠の名前の頭（後ろにフィードの ID が付く） */
const SITEMAP_FETCH_SLOT_PREFIX = "sitemap-fetch:";

/**
 * 積む行の枠の名前（同時に 1 本だけ動かす仕事）。枠のない仕事は null。フィードの取得の仕事は、積む側がフィードの
 * 種類を知らないので、積む文の中でフィードの行から決める（fetchFeedSlot）
 */
function slotValue(job: Job): string | SQL | null {
  if (job.type === "fetch-feed") return fetchFeedSlot(job.feedId);
  return slotOf(job);
}

/**
 * フィードの取得の仕事の枠（docs/decisions/page-feed-sitemaps.md の 4、docs/decisions/jobs.md の 12）。サイトマップの
 * 方式のフィードはフィードごとの枠に置き、同時に 1 本だけ動かす（未着手の仕事があれば、一意索引で積まない）。ふつうの
 * フィード、カードの方式のフィード、ないフィードは枠を持たない（null）。定期実行・購読・取り込みのどこから積んでも、
 * 枠の名前はここだけで決める。フィードの種類（区切りの有無）は作ったあとで変わらない
 */
function fetchFeedSlot(feedId: string): SQL {
  return sql`(
    select ${SITEMAP_FETCH_SLOT_PREFIX} || ${feeds.id} from ${feeds}
    where ${feeds.id} = ${feedId} and ${feeds.sitemapPrefixes} is not null
  )`;
}

/** 同時に 1 本だけ動かす仕事の枠の名前。枠のない仕事は null */
function slotOf(job: Job): string | null {
  if (job.type === "backfill-article-analyses") return "article-analysis-backfill";
  // 検索の索引は、全体で 1 つ（docs/decisions/article-search.md の 3）
  if (job.type === "index-article-search") return "article-search";
  // 自動のタグ付けの判定し直しは、人ごとに 1 つ（docs/decisions/auto-tagging.md の「判定の仕事」）
  if (job.type === "rejudge-tags") return `tag-rejudge:${job.userId}`;
  // 判定の仕事も人ごとに 1 つ（判定し直しとは別の枠）
  if (job.type === "judge-tags") return `tag-judge:${job.userId}`;
  // 記事の一覧のページで見つけた URL を記事にする仕事は、フィードごとに 1 つ（docs/decisions/page-feeds.md の 5）
  if (job.type === "fetch-page-articles") return `page-article:${job.feedId}`;
  // 読者が開いたときに積む、ページから抜く仕事は、記事ごとに 1 つ（docs/decisions/content.md の 14）
  if (job.type === "extract-page" && job.interactive) return extractPageSlot(job.articleId);
  return null;
}

export interface SqliteJobQueue extends JobQueue {
  /** 仕事を取り出して動かし始める */
  start(run: JobRunner): void;
  /** 取り出すのをやめ、動いている仕事が終わるのを待つ */
  stop(): Promise<void>;
  /**
   * 時期の来た仕事を取り出して動かし、終わるのを待つ。動かした数を返す。内の仕事は limit 個（省くと内の仕事の本数）
   * まで、外の仕事は予算と取り分の中で limit 個（省くと外の仕事の本数の上限）まで取り出す（候補を読む回数の上限で
   * 区切るので、時期の来た外の仕事が残ることがある）。テストでは、これを直接呼ぶ
   */
  runDue(run: JobRunner, limit?: number): Promise<number>;
}

type JobRow = typeof jobQueue.$inferSelect;

/** 行の仕事の種類。中身の読めない行は null */
const jobTypeSql = sql<string | null>`(case when json_valid(${jobQueue.job})
  then json_extract(${jobQueue.job}, '$.type') end)`;

const FETCH_JOB_TYPE_LIST = Object.keys(
  FETCH_JOB_CATEGORIES,
) as (keyof typeof FETCH_JOB_CATEGORIES)[];

/**
 * 時間の予算を使い切ったもとなら後回しにする外の仕事（docs/decisions/fetch.md の 4）。フィードの取得の仕事は含めない
 */
const DEFERRABLE_FETCH_JOB_TYPES: readonly string[] = ["extract-page", "fetch-page-articles"];

/**
 * 後回しにできる仕事の取得のもと（docs/decisions/fetch.md の 3）。ページから抜く仕事は記事のフィード（開いたときに積んだ
 * 仕事は、読者が開いたときの取得なので null）、記事の一覧のページから作るフィードの記事のページの仕事はそのフィード。
 * ほかの仕事と、記事がない（片付けられた）仕事は null（後回しにしない）。CASE は条件の順に確かめるので、中身の読めない
 * 行の JSON は読まない
 */
const deferrableSourceSql = sql<string | null>`(case
  when ${jobTypeSql} = 'fetch-page-articles' then json_extract(${jobQueue.job}, '$.feedId')
  when ${jobTypeSql} = 'extract-page' then (case
    when coalesce(json_extract(${jobQueue.job}, '$.interactive'), 0) = 0 then (
      select ${articles.feedId} from ${articles}
      where ${articles.id} = json_extract(${jobQueue.job}, '$.articleId')
    )
  end)
end)`;

/** 外の仕事の候補 */
type FetchCandidate = {
  id: string;
  /** 読んだときの取り出した回数（取り出す文と積み直す文で、この回数のままかを確かめる） */
  attempts: number;
  /** 取り出す順の時期（積み直す前の時期、なければ時期） */
  orderAt: number;
  category: FetchJobCategory;
  /** 確保する量 */
  bytes: number;
  /** 中身。読めなければ null（同じホストの順番を確かめずに取り出し、settle が捨てる） */
  job: Job | null;
};

/** 候補を読んだ位置（取り出す順の時期と ID） */
type ReadPosition = { orderAt: number; id: string };

/**
 * 区分の候補が順の先頭か。false は先頭、passed はこの回で動かせない候補を飛ばした、continued は前の回の続きから
 * 読んでいる
 */
type SkipState = false | "passed" | "continued";

/** 取り出した行と、終わったときに予算を返す関数（内の仕事は何もしない） */
type Claimed = { row: JobRow; release: () => void };

/**
 * 次に確かめる外の仕事の候補を選び、pending から外す。使っている量が取り分に満たない区分の仕事を先にし、2 つの区分が
 * ともに取り分に満たないか、ともに取り分以上なら、取り出す順の早いほうにする。head は、選んだ候補が取り分に満たない
 * 区分の順の先頭か（動かせなければ空くのを待つ）。時間の予算を使い切ったもとの仕事（docs/decisions/fetch.md の 4）は、
 * 呼ぶ側が別に読んで、ほかを選び終えたあとに渡す
 */
function pickNext(
  pending: Record<FetchJobCategory, FetchCandidate[]>,
  budget: FetchJobBudget,
  /**
   * 選ぶ候補が順の先頭でない区分。この回で動かせずに飛ばした候補があるか（passedHead になる）、前の回の続きから
   * 読んでいる（先頭は積み直した行なので、待たない）
   */
  skipped: Record<FetchJobCategory, SkipState>,
): { candidate: FetchCandidate; head: boolean; passedHead: boolean } | null {
  const feedUnder = budget.underShare("feed");
  const contentUnder = budget.underShare("content");
  const pick = (category: FetchJobCategory, under: boolean) => {
    const candidate = pending[category].shift();
    if (!candidate) return null;
    return {
      candidate,
      head: under && skipped[category] === false,
      passedHead: under && skipped[category] === "passed",
    };
  };
  if (feedUnder !== contentUnder) {
    const first: FetchJobCategory = feedUnder ? "feed" : "content";
    const second: FetchJobCategory = feedUnder ? "content" : "feed";
    return pick(first, true) ?? pick(second, false);
  }
  const feed = pending.feed[0];
  const content = pending.content[0];
  if (!feed && !content) return null;
  const category: FetchJobCategory =
    !content || (feed && earlier(feed, content)) ? "feed" : "content";
  return pick(category, feedUnder);
}

function earlier(a: FetchCandidate, b: FetchCandidate): boolean {
  return a.orderAt < b.orderAt || (a.orderAt === b.orderAt && a.id < b.id);
}

/** ログに出す仕事の情報。インポートの URL やユーザーの ID は出さない */
function describeJob(job: Job) {
  return job.type === "fetch-feed" ||
    job.type === "fetch-discord" ||
    job.type === "fetch-page-articles"
    ? { type: job.type, feedId: job.feedId }
    : { type: job.type };
}

export function createSqliteJobQueue(
  db: Database,
  options: {
    now?: () => Date;
    /** 内の仕事を同時に動かす本数。省くと決定の値（2） */
    innerConcurrency?: number;
    /** 外の仕事のメモリの予算（MiB。FETCH_JOBS_MEMORY_MIB）。省くと既定 */
    fetchJobsMemoryMib?: number;
    /**
     * PDF の大きさの上限（MiB。PDF_MAX_MIB）。記事の中身の仕事が確保する量に使う（fetch-job-budget.ts の
     * fetchJobBytes）。省くと既定
     */
    pdfMaxMib?: number;
    /**
     * 外の仕事を取り出す前に、最初の取得が同じホストの順番に並ぶかを確かめる（jobs/fetch-host.ts）。省くと確かめない
     * （同じホストの順番を扱わないテスト）
     */
    sameHostCheck?: SameHostCheck;
    /**
     * 外への取得の時間の予算（docs/decisions/fetch.md の 3。fetcher/fetch-time-budget.ts）。取り出すときに、予算を
     * 使い切ったもとを聞き、その仕事を後回しにする（同じく 4）。省くと後回しにしない（時間の予算を扱わないテスト）
     */
    fetchTimeBudget?: { exhaustedSources(at: number): string[] };
    /**
     * ジョブの表が変わった（仕事を積んで行ができた・取り出した・終えた）あとに呼ぶ。今の状態が変わったことの
     * 知らせ（docs/decisions/system-status.md の 15）に使う。投げても仕事の流れは変えない
     */
    onChange?: () => void;
  } = {},
): SqliteJobQueue {
  const now = options.now ?? (() => new Date());
  const innerConcurrency = options.innerConcurrency ?? INNER_CONCURRENCY;
  const budget = new FetchJobBudget(
    options.fetchJobsMemoryMib ?? CONFIG_VALUES.fetchJobsMemoryMib.default,
  );
  const pdfMaxMib = options.pdfMaxMib ?? CONFIG_VALUES.pdfMaxMib.default;

  /**
   * ジョブの表が変わった回数（このプロセスの中）。書き込みが終わってから増やすので、増えたあとに読み始めた
   * 読み取りには、その変化が入る（docs/decisions/system-status.md の 6、15）
   */
  let revision = 0;
  const changed = () => {
    revision++;
    try {
      options.onChange?.();
    } catch (error) {
      console.warn("could not report a job queue change", loggableError(error));
    }
  };

  // 知らせ。待っている間に来たら起こし、待っていない間（表を見ている最中など）に来たら覚えておく
  let wake: (() => void) | undefined;
  let pending = false;
  const notify = () => {
    if (wake === undefined) {
      pending = true;
      return;
    }
    wake();
    wake = undefined;
  };

  /**
   * 時期が来ていて、一意の枠と Discord の待機で止められておらず、このプロセスで動いていない行の条件。取り出す文の
   * 中で使い、確かめるのと取り出すのを同じ文にする
   */
  function readyCondition(at: Date): SQL | undefined {
    // Discord の仕事と枠のある仕事は、同じプロセスで処理が長引いても借り直さない。
    const inFlight = [...active.values()].flatMap((row) =>
      row.discordFeedId || row.slot ? [row.id] : [],
    );
    const startedRow = alias(jobQueue, "started_row");
    const started = db
      .select({ id: startedRow.id })
      .from(startedRow)
      .where(and(eq(startedRow.discordFeedId, jobQueue.discordFeedId), gt(startedRow.attempts, 0)));
    const backingOff = db
      .select({ id: feeds.id })
      .from(feeds)
      .where(
        and(
          eq(feeds.id, jobQueue.discordFeedId),
          isNotNull(feeds.discordConnectionId),
          isNotNull(feeds.lastErrorCode),
          gt(discordDueAt, at.getTime()),
        ),
      );
    // 再試行中の仕事は先に終える。失敗後の待機は、新着で予約した仕事にも効く。
    const discordReady = and(
      or(gt(jobQueue.attempts, 0), notExists(started)),
      notExists(backingOff),
    );
    // 枠のある仕事は、同じ枠の着手済みの仕事があれば、未着手を取り出さない
    const slotRunning = alias(jobQueue, "slot_running");
    const slotStarted = db
      .select({ id: slotRunning.id })
      .from(slotRunning)
      .where(and(eq(slotRunning.slot, jobQueue.slot), gt(slotRunning.attempts, 0)));
    const slotReady = or(gt(jobQueue.attempts, 0), notExists(slotStarted));
    return and(
      lte(jobQueue.runAt, at),
      or(isNull(jobQueue.discordFeedId), discordReady),
      or(isNull(jobQueue.slot), slotReady),
      inFlight.length > 0 ? notInArray(jobQueue.id, inFlight) : undefined,
    );
  }

  /** 取り出す。取り出した回数を増やし、借りの期限まで先へ送り、積み直す前の時期を消す */
  const claimedValues = (at: Date) => ({
    attempts: sql`${jobQueue.attempts} + 1`,
    runAt: new Date(at.getTime() + LEASE_MS),
    firstRunAt: null,
  });

  /**
   * 外の仕事の候補を、前の回の続きから読む位置。読む回数の上限で区切った回のあとだけ持ち、読み終えるか、予算か本数で
   * 止まったら消す。同じホストの順番を待つ行が多く、1 周が積み直しの長さより長くかかっても、後ろの行に届くように
   */
  let readFrom: Record<FetchJobCategory, ReadPosition | null> = { feed: null, content: null };

  /** 時期の来た内の仕事を、時期の早い順に limit 個まで取り出す */
  async function claimInner(limit: number): Promise<JobRow[]> {
    if (limit <= 0) return [];
    const at = now();
    const due = db
      .select({ id: jobQueue.id })
      .from(jobQueue)
      .where(
        and(
          readyCondition(at),
          // 中身の読めない行は内の仕事として取り出し、settle が捨てる
          or(isNull(jobTypeSql), notInArray(jobTypeSql, FETCH_JOB_TYPE_LIST)),
        ),
      )
      .orderBy(asc(jobQueue.runAt))
      .limit(limit);
    const rows = await db
      .update(jobQueue)
      .set(claimedValues(at))
      .where(inArray(jobQueue.id, due))
      .returning()
      .all();
    if (rows.length > 0) changed();
    return rows;
  }

  /**
   * 外の仕事の候補。区分ごとに、取り出す順（積み直す前の時期、なければ時期の早い順）に読む。exhausted は時間の予算を
   * 使い切ったもと。deferred なら、そのもとの後回しにする仕事だけを、そうでなければそれ以外を読む
   */
  async function fetchCandidates(
    category: FetchJobCategory,
    at: Date,
    after: ReadPosition | null,
    exhausted: readonly string[],
    deferred: boolean,
  ): Promise<FetchCandidate[]> {
    const types = FETCH_JOB_TYPE_LIST.filter(
      (type) =>
        FETCH_JOB_CATEGORIES[type] === category &&
        (!deferred || DEFERRABLE_FETCH_JOB_TYPES.includes(type)),
    );
    if (deferred && (exhausted.length === 0 || types.length === 0)) return [];
    const bySource =
      exhausted.length === 0
        ? undefined
        : deferred
          ? inArray(deferrableSourceSql, [...exhausted])
          : or(isNull(deferrableSourceSql), notInArray(deferrableSourceSql, [...exhausted]));
    const orderAt = sql<number>`coalesce(${jobQueue.firstRunAt}, ${jobQueue.runAt})`;
    const rows = await db
      .select({
        id: jobQueue.id,
        job: jobQueue.job,
        type: sql<string>`${jobTypeSql}`,
        attempts: jobQueue.attempts,
        orderAt,
        // フィードの取得の方式（docs/decisions/jobs.md の 2 の表）。フィードの行がなければ null
        method: sql<FeedFetchMethod | null>`(
          select case when ${feeds.sitemapPrefixes} is not null then 'sitemap'
            when ${feeds.pageKey} is not null then 'page' else 'feed' end
          from ${feeds}
          where ${jobTypeSql} = 'fetch-feed'
            and ${feeds.id} = (case when json_valid(${jobQueue.job})
              then json_extract(${jobQueue.job}, '$.feedId') end)
        )`,
      })
      .from(jobQueue)
      .where(
        and(
          readyCondition(at),
          inArray(jobTypeSql, types),
          bySource,
          after === null
            ? undefined
            : sql`(${orderAt} > ${after.orderAt} or (${orderAt} = ${after.orderAt} and ${jobQueue.id} > ${after.id}))`,
        ),
      )
      .orderBy(asc(orderAt), asc(jobQueue.id))
      .limit(FETCH_CANDIDATES_PER_CATEGORY)
      .all();
    return rows.flatMap((row) => {
      if (!isFetchJobType(row.type)) return [];
      let parsed: Job | null = null;
      try {
        const result = jobSchema.safeParse(JSON.parse(row.job));
        parsed = result.success ? result.data : null;
      } catch {
        parsed = null;
      }
      return [
        {
          id: row.id,
          attempts: row.attempts,
          orderAt: Number(row.orderAt),
          category,
          bytes: fetchJobBytes(row.type, row.method, pdfMaxMib),
          job: parsed,
        },
      ];
    });
  }

  /**
   * 同じホストの順番を待つ行を、取り出さずに時期だけ先へ送る。最初に積み直す前の時期を残す（何度積み直しても
   * 上書きしない）。行の ID と取り出した回数で絞り、まだ時期が来ていることを同じ文で確かめる。取り出した回数、
   * 中身、一意の枠は変えない
   */
  async function requeue(candidate: FetchCandidate, at: Date, delayMs: number): Promise<void> {
    await db
      .update(jobQueue)
      .set({
        runAt: new Date(at.getTime() + delayMs),
        firstRunAt: sql`coalesce(${jobQueue.firstRunAt}, ${jobQueue.runAt})`,
      })
      .where(
        and(
          eq(jobQueue.id, candidate.id),
          eq(jobQueue.attempts, candidate.attempts),
          lte(jobQueue.runAt, at),
        ),
      )
      .run();
    wakeAfter(delayMs);
  }

  /**
   * 積み直した行の時期が来たら、5 秒の見回りを待たずに取り出しのループを起こす（同じホストの記事を、前の取得が
   * 終わって間隔が空いたらすぐに流す）。いちばん早いものだけを覚える
   */
  let wakeTimer: { at: number; timer: ReturnType<typeof setTimeout> } | undefined;
  function wakeAfter(delayMs: number): void {
    if (stopped) return;
    const at = Date.now() + delayMs;
    if (wakeTimer !== undefined && wakeTimer.at <= at) return;
    if (wakeTimer !== undefined) clearTimeout(wakeTimer.timer);
    wakeTimer = {
      at,
      timer: setTimeout(() => {
        wakeTimer = undefined;
        notify();
      }, delayMs),
    };
  }

  /** 確かめて通った外の仕事を、その行の ID で取り出す。取り出す文の中で、まだ取り出せることを確かめる */
  async function claimById(candidate: FetchCandidate, at: Date): Promise<JobRow | undefined> {
    const ready = db
      .select({ id: jobQueue.id })
      .from(jobQueue)
      .where(
        and(
          eq(jobQueue.id, candidate.id),
          eq(jobQueue.attempts, candidate.attempts),
          readyCondition(at),
        ),
      );
    const [row] = await db
      .update(jobQueue)
      .set(claimedValues(at))
      .where(inArray(jobQueue.id, ready))
      .returning()
      .all();
    if (row) changed();
    return row;
  }

  /**
   * 外の仕事を、予算と取り分の中で limit 個まで取り出し、確保する（docs/decisions/jobs.md の 2）。同じホストの順番を
   * 待つ行は積み直し、読んだ候補を積み直しで使い切ったら読み直す
   */
  async function claimFetchJobs(limit: number): Promise<Claimed[]> {
    const claimed: Claimed[] = [];
    try {
      await claimFetchJobsInto(claimed, limit);
    } catch (error) {
      // 途中で文が失敗しても、取り出した分は動かす（動かせば、終わったときに予算と予約を返す）。残りは次の回で拾う
      console.error("could not claim fetch jobs", loggableError(error));
    }
    return claimed;
  }

  /** 読む回数の上限で区切り、読んでいない待ちが残っていれば true を返す */
  async function claimFetchJobsInto(claimed: Claimed[], limit: number): Promise<boolean> {
    const unread = await readAndClaim(claimed, limit);
    // 読み終えたか、予算か本数で止まったら、次の回は順の先頭から読む
    if (!unread) readFrom = { feed: null, content: null };
    return unread;
  }

  async function readAndClaim(claimed: Claimed[], limit: number): Promise<boolean> {
    for (let reads = 0; claimed.length < limit; reads++) {
      if (reads >= FETCH_CANDIDATE_READS_PER_CLAIM) return true;
      const at = now();
      // 時間の予算を使い切ったもと（docs/decisions/fetch.md の 4）。取り出すときに確かめる
      const exhausted = options.fetchTimeBudget?.exhaustedSources(at.getTime()) ?? [];
      // 前の回の続きから読む区分では、読んだ候補は順の先頭ではない（先頭は積み直した行）
      const continued = { feed: readFrom.feed !== null, content: readFrom.content !== null };
      const pending: Record<FetchJobCategory, FetchCandidate[]> = {
        feed: await fetchCandidates("feed", at, readFrom.feed, exhausted, false),
        content: await fetchCandidates("content", at, readFrom.content, exhausted, false),
      };
      // 使い切ったもとの仕事。ほかを選び終えてから選ぶ。いつも順の先頭から読む
      const deferred: Record<FetchJobCategory, FetchCandidate[]> = {
        feed: await fetchCandidates("feed", at, null, exhausted, true),
        content: await fetchCandidates("content", at, null, exhausted, true),
      };
      // 読んだ数が上限に届いた区分には、読んでいない待ちがあるかもしれない。読み直すときと次の回は、その後ろから読む
      const more = {
        feed: pending.feed.length >= FETCH_CANDIDATES_PER_CATEGORY,
        content: pending.content.length >= FETCH_CANDIDATES_PER_CATEGORY,
      };
      for (const category of ["feed", "content"] as const) {
        const last = pending[category].at(-1);
        readFrom[category] = more[category] && last ? { orderAt: last.orderAt, id: last.id } : null;
      }
      // 待ち（時期が来ていて、枠と Discord の待機で止められていない行）のうち、まだ取り出しも積み直しもしていない数。
      // 後回しにしている行も数える（後回しは順だけを変え、その区分の取り分は守る。docs/decisions/jobs.md の 2）
      const waiting = {
        feed: pending.feed.length + deferred.feed.length,
        content: pending.content.length + deferred.content.length,
      };
      const before = claimed.length;
      const first = await claimFrom(pending, waiting, more, claimed, limit, at, {
        feed: continued.feed ? "continued" : false,
        content: continued.content ? "continued" : false,
      });
      let { blocked, requeued } = first;
      const deferredCount = deferred.feed.length + deferred.content.length;
      if (deferredCount > 0) {
        const claimedFirst = claimed.length - before;
        // ほかに今動かせる外の仕事がない（選び終え、取り分の先頭で止まらず、読んでいない候補にも今動かせるものがない）
        // ときだけ、使い切ったもとの仕事を、今までどおりの順で選ぶ
        if (!blocked && claimed.length < limit && !unreadMovable(more, waiting)) {
          const second = await claimFrom(deferred, waiting, more, claimed, limit, at, {
            feed: false,
            content: false,
          });
          blocked = second.blocked;
          requeued ||= second.requeued;
        }
        const left = deferredCount - (claimed.length - before - claimedFirst);
        if (claimedFirst > 0 && left > 0) {
          // フィードの ID と URL は出さない
          console.info("deferred fetch jobs of sources over the fetch time budget", {
            deferred: left,
            claimed: claimedFirst,
          });
        }
      }
      // 積み直しで時期の来た行が減ったときだけ、読んでいない待ちを読み直す
      if (blocked || !requeued || !(more.feed || more.content)) return false;
    }
    return false;
  }

  /**
   * 読んでいない候補に、今動かせるものがあるかもしれないか。読んだ数が上限に届いた区分で、その区分のいちばん小さい
   * 仕事でも予算か本数の条件で今動かせなければ、読んでいない候補も今動かせない（docs/decisions/jobs.md の 2 の
   * 「今動かせる外の仕事」）
   */
  function unreadMovable(
    more: Record<FetchJobCategory, boolean>,
    waiting: Record<FetchJobCategory, number>,
  ): boolean {
    return (["feed", "content"] as const).some((category) => {
      if (!more[category]) return false;
      const opposite = category === "feed" ? "content" : "feed";
      return budget.canStart(
        category,
        smallestFetchJobBytes(category, pdfMaxMib),
        waiting[opposite] > 0 || more[opposite],
      );
    });
  }

  /**
   * 読んだ候補から、予算と取り分の中で limit 個まで選んで取り出す。同じホストの順番を待つ行は積み直す。blocked は、
   * 取り分に満たない区分の先頭が動かせずに止めたか、requeued は積み直した行があったか
   */
  async function claimFrom(
    pending: Record<FetchJobCategory, FetchCandidate[]>,
    waiting: Record<FetchJobCategory, number>,
    more: Record<FetchJobCategory, boolean>,
    claimed: Claimed[],
    limit: number,
    at: Date,
    skipped: Record<FetchJobCategory, SkipState>,
  ): Promise<{ blocked: boolean; requeued: boolean }> {
    let requeued = false;
    let blocked = false;
    while (claimed.length < limit) {
      const next = pickNext(pending, budget, skipped);
      if (next === null) break;
      const { candidate, head, passedHead } = next;
      // 飛ばした本当の先頭がある区分が取り分に満たなくなったら、この回を打ち切り、次の回に先頭から読み直す
      if (passedHead) {
        blocked = true;
        break;
      }
      const { category } = candidate;
      const opposite = category === "feed" ? "content" : "feed";
      const otherWaiting = waiting[opposite] > 0 || more[opposite];
      if (!budget.canStart(category, candidate.bytes, otherWaiting)) {
        // 取り分に満たない区分の先頭が動かせなければ、ほかも新しく動かさずに空くのを待つ
        if (head) {
          blocked = true;
          break;
        }
        if (skipped[category] === false) skipped[category] = "passed";
        continue;
      }
      const decision =
        candidate.job && options.sameHostCheck
          ? await options.sameHostCheck(candidate.job, at)
          : { release: noop };
      if ("requeueMs" in decision) {
        await requeue(candidate, at, decision.requeueMs);
        waiting[category]--;
        requeued = true;
        continue;
      }
      let row: JobRow | undefined;
      try {
        row = await claimById(candidate, at);
      } finally {
        if (row === undefined) decision.release();
      }
      waiting[category]--;
      if (row === undefined) continue;
      // 確保と予約を、取り出した行と一緒に返す（ここから先で投げないので、返し漏れない）
      const releaseBudget = budget.reserve(category, candidate.bytes);
      claimed.push({
        row,
        release: () => {
          releaseBudget();
          decision.release();
        },
      });
    }
    return { blocked, requeued };
  }

  async function remove(id: string): Promise<void> {
    await db.delete(jobQueue).where(eq(jobQueue.id, id)).run();
  }

  /**
   * 今動いている仕事（決定の 6 の今の状態で返す）。動かすたびに別のキーにする。借りの期限が切れて、
   * 同じ行を同じプロセスがもう一度取り出しても、両方が見え、終わったほうだけが消える
   */
  const runningJobs = new Map<object, RunningJob>();

  /** 実行の記録を入れる。失敗しても仕事の結果は変えず、ログに出すだけにする */
  async function record(
    row: JobRow,
    run: {
      type: string;
      result: JobRunResult;
      errorKind: string | null;
      startedAt: Date;
      /** 終えた時刻。なければ今 */
      finishedAt?: Date;
    },
  ): Promise<void> {
    try {
      await recordJobRun(db, {
        jobId: row.id,
        attempt: row.attempts,
        type: run.type,
        result: run.result,
        errorKind: run.errorKind,
        startedAt: run.startedAt,
        finishedAt: run.finishedAt ?? now(),
      });
    } catch (error) {
      console.error("could not record a job run", {
        id: row.id,
        attempt: row.attempts,
        type: run.type,
        error: loggableError(error),
      });
    }
  }

  /**
   * 取り出した仕事を 1 つ動かし、結果に合わせて行を消すか、やり直しに回す。終えたら（途中で失敗しても、記録か
   * 行を変えたかもしれないので）ジョブの表が変わったことにする
   */
  async function process({ row, release }: Claimed, run: JobRunner): Promise<void> {
    try {
      await settle(row, run);
    } finally {
      // 外の仕事は、失敗しても予算を返す
      release();
      changed();
    }
  }

  async function settle(row: JobRow, run: JobRunner): Promise<void> {
    let value: unknown;
    try {
      value = JSON.parse(row.job);
    } catch {
      value = undefined;
    }
    const parsed = jobSchema.safeParse(value);
    if (!parsed.success) {
      console.error("dropping invalid job", { id: row.id, issues: parsed.error?.issues });
      // 動かさないので、始めた時刻と終えた時刻を同じにする
      const at = now();
      await record(row, {
        type: "invalid",
        result: "gave_up",
        errorKind: "invalid_job",
        startedAt: at,
        finishedAt: at,
      });
      await remove(row.id);
      return;
    }
    const job = parsed.data;
    const detail = { id: row.id, attempt: row.attempts, ...describeJob(job) };
    // 取り出したまま落ちることが続いた仕事（取り出した回数が上限を超えた）は、もう動かさない
    if (row.attempts > MAX_ATTEMPTS) {
      console.error("job kept failing; giving up", detail);
      const at = now();
      await record(row, {
        type: job.type,
        result: "gave_up",
        errorKind: "lease_expired",
        startedAt: at,
        finishedAt: at,
      });
      await remove(row.id);
      return;
    }

    const startedAt = now();
    const key = {};
    runningJobs.set(key, { type: job.type, attempt: row.attempts, startedAt });
    try {
      await run(job);
    } catch (error) {
      runningJobs.delete(key);
      const kind = errorKind(error);
      if (row.attempts >= MAX_ATTEMPTS) {
        console.error("job failed; giving up", { ...detail, error: loggableError(error) });
        await record(row, { type: job.type, result: "gave_up", errorKind: kind, startedAt });
        await remove(row.id);
        return;
      }
      console.error("job failed; will retry", { ...detail, error: loggableError(error) });
      await record(row, { type: job.type, result: "retrying", errorKind: kind, startedAt });
      // 行の ID と、取り出した回数で絞る。借りの期限が過ぎて取り出し直された行は動かさない
      await db
        .update(jobQueue)
        .set({ runAt: new Date(now().getTime() + RETRY_DELAY_MS) })
        .where(sql`${jobQueue.id} = ${row.id} and ${jobQueue.attempts} = ${row.attempts}`)
        .run();
      return;
    }
    runningJobs.delete(key);
    await record(row, { type: job.type, result: "succeeded", errorKind: null, startedAt });
    await remove(row.id);
  }

  /** 内の仕事を innerLimit 個まで、外の仕事を予算と取り分の中で fetchLimit 個まで取り出す */
  async function claim(innerLimit: number, fetchLimit: number): Promise<Claimed[]> {
    const inner = (await claimInner(innerLimit)).map((row) => ({ row, release: noop }));
    return [...inner, ...(await claimFetchJobs(fetchLimit))];
  }

  async function runDue(run: JobRunner, limit?: number): Promise<number> {
    const claimed = await claim(limit ?? innerConcurrency, limit ?? FETCH_JOB_CONCURRENCY);
    await Promise.all(claimed.map((item) => process(item, run)));
    return claimed.length;
  }

  let stopped = true;
  let loop: Promise<void> | undefined;
  /** 動いている仕事と、その行 */
  const active = new Map<Promise<void>, JobRow>();
  /** 動いている内の仕事の本数 */
  let innerActive = 0;

  /** 知らせが来るか、間隔が過ぎるまで待つ */
  const sleep = () =>
    new Promise<void>((resolve) => {
      if (pending) {
        pending = false;
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        wake = undefined;
        resolve();
      }, POLL_INTERVAL_MS);
      wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });

  async function runLoop(run: JobRunner): Promise<void> {
    while (!stopped) {
      let claimed = 0;
      // ここから先に来た知らせは、取り出したあとに見落とさないように覚えておく
      pending = false;
      try {
        // 内の仕事は空いている本数だけ、外の仕事は予算と本数の中で取り出す（互いの枠と予算は使わない）
        const rows = await claim(innerConcurrency - innerActive, FETCH_JOB_CONCURRENCY);
        claimed = rows.length;
        for (const item of rows) {
          const inner = item.release === noop;
          if (inner) innerActive++;
          const task: Promise<void> = process(item, run)
            .catch((error) =>
              console.error("could not settle job", {
                id: item.row.id,
                error: loggableError(error),
              }),
            )
            .finally(() => {
              active.delete(task);
              if (inner) innerActive--;
              notify();
            });
          active.set(task, item.row);
        }
      } catch (error) {
        console.error("could not claim jobs", loggableError(error));
      }
      // 取り出せるものがなければ（手がいっぱいか、予算が空くのを待つときも）、知らせを待つ
      // 取り出せるものがなければ寝る。読んでいない待ちが残っていても寝て、起きたら読んだ位置の続きから読む（同じホストの
      // 行が多くても、積み直しの書き込みを、起きるごと（積み直した行の時期か、仕事の終わりか、見回り）に区切る）
      if (!stopped && claimed === 0) await sleep();
    }
  }

  return {
    revision() {
      return revision;
    },
    running() {
      return [...runningJobs.values()].sort(
        (a, b) => a.startedAt.getTime() - b.startedAt.getTime(),
      );
    },
    async enqueueDueDiscordFetches(at, limit) {
      // 定期取得は期限を迎え、仕事がまだない購読に限る。選ぶのと積むのを同じ文で行う。
      const inserted = await db.all<{ id: string }>(sql`
        insert into ${jobQueue} ("id", "job", "discord_feed_id", "run_at")
        select lower(hex(randomblob(16))), json_object('type', 'fetch-discord', 'feedId', ${feeds.id}),
          ${feeds.id}, ${at.getTime()}
        from ${feeds}
        inner join ${discordConnections} on ${feeds.discordConnectionId} = ${discordConnections.id}
        inner join ${subscriptions} on ${subscriptions.feedId} = ${feeds.id}
          and ${subscriptions.userId} = ${discordConnections.userId}
        where ${subscriptions.deletedAt} is null and ${discordDueAt} <= ${at.getTime()}
          and not exists (
            select 1 from ${jobQueue} where ${jobQueue.discordFeedId} = ${feeds.id}
          )
        order by ${discordDueAt}, ${feeds.id}
        limit ${limit}
        on conflict do nothing
        returning id
      `);
      if (inserted.length > 0) {
        changed();
        notify();
      }
      return inserted.length;
    },
    async enqueue(jobs, options) {
      const at = options?.runAt ?? now();
      if (options?.onlyIfIdle || options?.unlessWaiting) {
        // 枠のある仕事を、その枠に仕事が 1 つもないとき（onlyIfIdle）か、未着手の仕事がないとき
        // （unlessWaiting）だけ積む。確かめるのと積むのを同じ文で行う
        const blocking = options.onlyIfIdle ? sql`` : sql`and "attempts" = 0`;
        for (const job of jobs) {
          const slot = slotOf(job);
          if (slot === null) throw new Error(`job has no slot: ${job.type}`);
          const inserted = await db.all<{ id: string }>(sql`
            insert into ${jobQueue} ("id", "job", "slot", "attempts", "run_at")
            select ${crypto.randomUUID()}, ${JSON.stringify(job)}, ${slot}, 0, ${at.getTime()}
            where not exists (select 1 from ${jobQueue} where "slot" = ${slot} ${blocking})
            on conflict do nothing
            returning "id"
          `);
          // 同じ枠の仕事があって行ができなかったときは、表は変わっていない
          if (inserted.length > 0) changed();
        }
        notify();
        return;
      }
      for (let i = 0; i < jobs.length; i += ENQUEUE_CHUNK_SIZE) {
        const inserted = await db
          .insert(jobQueue)
          .values(
            jobs.slice(i, i + ENQUEUE_CHUNK_SIZE).map((job) => ({
              id: crypto.randomUUID(),
              job: JSON.stringify(job),
              discordFeedId: job.type === "fetch-discord" ? job.feedId : null,
              slot: slotValue(job),
              attempts: 0,
              runAt: at,
            })),
          )
          .onConflictDoNothing()
          .returning({ id: jobQueue.id })
          .all();
        if (inserted.length > 0) changed();
      }
      notify();
    },
    runDue,
    start(run) {
      if (!stopped) return;
      stopped = false;
      loop = runLoop(run);
    },
    async stop() {
      stopped = true;
      if (wakeTimer !== undefined) clearTimeout(wakeTimer.timer);
      wakeTimer = undefined;
      notify();
      await loop;
      await Promise.allSettled(active.keys());
    },
  };
}
