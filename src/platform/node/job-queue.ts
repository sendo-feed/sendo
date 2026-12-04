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
 * 取り出した仕事を 1 回動かすごとに、実行の記録を 1 行残す（docs/decisions/system-status.md の 1）。
 * 記録は、仕事の行を消すかやり直しに回す前に入れる。記録に失敗しても、仕事の結果は変えない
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
  discordConnections,
  feeds,
  type JobRunResult,
  jobQueue,
  subscriptions,
} from "../../db/schema";
import { recordJobRun } from "../../db/system-status";
import { extractPageSlot, type Job, jobSchema } from "../../jobs/job";
import { errorKind } from "../../lib/error-kind";
import { loggableError } from "../../lib/log-error";
import type { JobQueue, RunningJob } from "..";
import { FIXED_VALUES } from "../config-values";

/** 1 つの仕事を試す回数の上限（docs/decisions/jobs.md の 5） */
export const MAX_ATTEMPTS = FIXED_VALUES.jobMaxAttemptsCount.value;

/** 失敗した仕事を、やり直すまで置く時間 */
export const RETRY_DELAY_MS = FIXED_VALUES.jobRetryDelayMinutes.value * 60 * 1000;

/**
 * 取り出してから、終わるまでの猶予。これを過ぎても終わらなければ（プロセスが落ちたなど）、
 * また取り出される。フィードの取得の借り（jobs/schedule.ts）と同じ長さにする
 */
export const LEASE_MS = FIXED_VALUES.jobLeaseMinutes.value * 60 * 1000;

/** 同時に動かす仕事の数。取得の仕事はほとんど相手の応答を待っているので、少し重ねる */
export const DEFAULT_CONCURRENCY = FIXED_VALUES.jobConcurrencyCount.value;

/** 積まれた知らせがなくても、表を見に行く間隔（やり直しの時期や、指定した時刻が来た仕事を拾う） */
const POLL_INTERVAL_MS = FIXED_VALUES.jobPollIntervalSeconds.value * 1000;

/** 1 つの文で積む仕事の数 */
const ENQUEUE_CHUNK_SIZE = 100;

export type JobRunner = (job: Job) => Promise<void>;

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
   * 時期の来た仕事を、limit 個まで取り出して動かし、終わるのを待つ。動かした数を返す。
   * start の中でも使う。テストでは、これを直接呼ぶ
   */
  runDue(run: JobRunner, limit?: number): Promise<number>;
}

type JobRow = typeof jobQueue.$inferSelect;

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
    concurrency?: number;
    /**
     * ジョブの表が変わった（仕事を積んで行ができた・取り出した・終えた）あとに呼ぶ。今の状態が変わったことの
     * 知らせ（docs/decisions/system-status.md の 15）に使う。投げても仕事の流れは変えない
     */
    onChange?: () => void;
  } = {},
): SqliteJobQueue {
  const now = options.now ?? (() => new Date());
  const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;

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

  /** 時期の来た仕事を取り出す。取り出した回数を増やし、借りの期限まで先へ送る */
  async function claim(limit: number): Promise<JobRow[]> {
    const at = now();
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
    const due = db
      .select({ id: jobQueue.id })
      .from(jobQueue)
      .where(
        and(
          lte(jobQueue.runAt, at),
          or(isNull(jobQueue.discordFeedId), discordReady),
          or(isNull(jobQueue.slot), slotReady),
          inFlight.length > 0 ? notInArray(jobQueue.id, inFlight) : undefined,
        ),
      )
      .orderBy(asc(jobQueue.runAt))
      .limit(limit);
    const rows = await db
      .update(jobQueue)
      .set({
        attempts: sql`${jobQueue.attempts} + 1`,
        runAt: new Date(at.getTime() + LEASE_MS),
      })
      .where(inArray(jobQueue.id, due))
      .returning()
      .all();
    if (rows.length > 0) changed();
    return rows;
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
  async function process(row: JobRow, run: JobRunner): Promise<void> {
    try {
      await settle(row, run);
    } finally {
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

  async function runDue(run: JobRunner, limit = concurrency): Promise<number> {
    const rows = await claim(limit);
    await Promise.all(rows.map((row) => process(row, run)));
    return rows.length;
  }

  let stopped = true;
  let loop: Promise<void> | undefined;
  const active = new Map<Promise<void>, JobRow>();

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
      const free = concurrency - active.size;
      let claimed = 0;
      if (free > 0) {
        // ここから先に来た知らせは、取り出したあとに見落とさないように覚えておく
        pending = false;
        try {
          const rows = await claim(free);
          claimed = rows.length;
          for (const row of rows) {
            const task: Promise<void> = process(row, run)
              .catch((error) =>
                console.error("could not settle job", { id: row.id, error: loggableError(error) }),
              )
              .finally(() => {
                active.delete(task);
                notify();
              });
            active.set(task, row);
          }
        } catch (error) {
          console.error("could not claim jobs", loggableError(error));
        }
      }
      // 取り出せるものがなかったか、手がいっぱいなら、知らせを待つ
      if (!stopped && (claimed === 0 || active.size >= concurrency)) await sleep();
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
      notify();
      await loop;
      await Promise.allSettled(active.keys());
    },
  };
}
