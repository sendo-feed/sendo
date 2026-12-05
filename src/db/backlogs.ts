/**
 * 裏の仕組みの積み残しを報告する口（docs/decisions/system-status.md の 2）。ジョブの表の外に待ちを持つ仕組み
 * ごとに、待っている数、いちばん古い待ちの時刻、最後に進んだ時刻、1 回に拾える数、遅れとみなす長さを同じ形で
 * 返す。数える文は読むだけで、重い読み取り（platform.heavyRead）で流す（集めるのは system-status/collect.ts）。
 * 1 回に拾える数（backlogLimits）は、仕組みが使う上限から求め、同じ数を書かない。遅れの状態（idle・on_schedule・
 * delay_expected・delayed）と起点は、この値から system-status/backlog-state.ts の judgeBacklog だけが決める。
 * 最後に進んだ時刻を自分で持たない仕組みは、待ちを 1 件以上減らしたときに recordBacklogProgress で書く。
 *
 * 何を待ちとして数えるかは、それぞれの決定と、その仕組みが拾う条件に従う（関数名を添える）。記事のフィードの予算で
 * 書けずに後回しにした待ち（後回しの印 feed_budget_deferrals のある待ち。db/feed-budget.ts）は、待っている数にも
 * いちばん古い待ちの時刻にも数えない（決定の 2。印は予算で断ったときだけ付くので、使用量が予算の手前でも、予算で
 * 断られ続ける待ちは数えない）。記事の一覧のページで見つけた URL の待ちの行は、フィードごとの印
 * （page_article_budget_deferrals。db/page-article-queue.ts）で同じく見分ける。待ちをジョブの表の
 * 行だけで持つ仕組み（ページの本文の抽出、ベルの通知を送る仕事など）は、ジョブの表の種類ごとの数で足りるので、
 * ここには入れない。1 日 1 回の片付けが消す行も数えない。
 *
 * ジョブの表の外に待ちを持つ裏の仕組みを足すときは、同じ PR でここにも口を足し、1 回に拾える数と、遅れとみなす
 * 長さ（設定できる値の一覧の <名前>_BACKLOG_DELAY_MINUTES）も決め（AGENTS.md、docs/decisions/system-status.md の 2 の
 * 表）、健全性の指標の言葉のファイル（system-status/health-words.ts。docs/decisions/system-status.md の 14）にも
 * その仕組みの言葉を足す
 */
import { type SQL, sql } from "drizzle-orm";
import type { HeavyRead } from "../platform";
import type { ConfigValues } from "../platform/config-values";
import type { Database } from ".";
import { type AnalysisRevisions, waitingForAnalysis } from "./article-analysis-backfill";
import { DB_NOW_MS } from "./clock";
import { deferredByFeedBudget } from "./feed-budget";
import { MAX_LEASE } from "./feeds";
import { budgetDeferred } from "./page-article-queue";

/** 口の名前（英語の固定の名前）。並びは返す順 */
export const BACKLOG_NAMES = [
  "feed-fetch",
  "discord-fetch",
  "article-language",
  "article-search",
  "article-analysis",
  "article-analysis-backfill",
  "translation",
  "tag-judge",
  "tag-rejudge",
  "storage-measure",
  "page-article",
] as const;
export type BacklogName = (typeof BACKLOG_NAMES)[number];

/**
 * 最後に進んだ時刻を自分で持たず、backlog_progress に書く仕組み。取得（取得を試した時刻）、解析（解析した
 * 時刻）、翻訳（訳した時刻）は、仕組みが持つ時刻を使う（決定の 2）
 */
export type ProgressName = Exclude<
  BacklogName,
  "feed-fetch" | "discord-fetch" | "article-analysis" | "article-analysis-backfill" | "translation"
>;

export interface BacklogReport {
  name: BacklogName;
  /** 待っている数 */
  pending: number;
  /** いちばん古い待ちの時刻。待ちがないか、時刻が分からなければ null */
  oldestPendingAt: Date | null;
  /** 最後に進んだ時刻（待ちを 1 件以上減らした最後の時刻）。まだ進んでいなければ null */
  lastProgressAt: Date | null;
  /** 1 回の区切りで拾える上限。1 回の上限のない仕組み（連鎖、続きの仕事）は null */
  perRunCount: number | null;
  /** 遅れとみなす長さ（分） */
  delayAfterMinutes: number;
}

/**
 * 遅れを測る起点（決定の 2 の表）。oldest はいちばん古い待ちの時刻、progress は最後に進んだ時刻と sendo が
 * 起動した時刻の新しいほう（いちばん古い待ちの時刻が、待ち始めを表さない仕組み）
 */
export type BacklogMeasuredFrom = "oldest" | "progress";

/** 遅れの状態（決定の 2）。決めるのは system-status/backlog-state.ts の judgeBacklog */
export const BACKLOG_STATES = ["idle", "on_schedule", "delay_expected", "delayed"] as const;
export type BacklogState = (typeof BACKLOG_STATES)[number];

/** 口の値に、遅れを測る起点と状態を足したもの */
export interface BacklogStatus extends BacklogReport {
  /** 遅れを測る起点の時刻。待ちがないか、起点が分からなければ null */
  waitedSince: Date | null;
  /**
   * 起点を sendo が起動した時刻にしたか（最後に進んだ時刻から測る仕組みで、待ちがあり、最後に進んだ時刻が空か
   * 起動した時刻より前のとき）。健全性の指標が、起動し直した直後を「分からない」とするのに使う（決定の 12）。
   * API と標本には出さない
   */
  measuredFromStartup: boolean;
  state: BacklogState;
}

/**
 * 標本に残した積み残し。前の版の sendo が取った行は、1 回に拾える数、遅れとみなす長さ、起点、状態を持たない
 * ので null になる（決定の 3）
 */
export type SampledBacklog = Omit<
  BacklogStatus,
  "delayAfterMinutes" | "state" | "measuredFromStartup"
> & {
  delayAfterMinutes: number | null;
  state: BacklogState | null;
};

export interface BacklogInput {
  now: Date;
  /** 記事の言語判定の今の版（platform.languageDetection.pipelineRevision） */
  languageRevision: number;
  /** 記事の解析の今の版 */
  analysisRevisions: AnalysisRevisions;
  /** 新しい記事の解析として数える、取り込んでからの長さ（拾い直しの窓。jobs/article-analyses.ts） */
  analysisWindowMs: number;
  /** 起動したときに求めた設定できる値（1 回に拾える数と遅れとみなす長さを、ここから求める） */
  configValues: ConfigValues;
}

/**
 * 仕組みごとの、1 回に拾える数と遅れとみなす長さ（決定の 2 の表）。1 回に拾える数は、仕組みが実際に使う上限
 * （設定できる値と MAX_LEASE）から求め、同じ数をここに書かない
 */
export function backlogLimits(
  configValues: ConfigValues,
): Record<
  BacklogName,
  { perRunCount: number | null; delayAfterMinutes: number; measuredFrom: BacklogMeasuredFrom }
> {
  // 定期実行が 1 回に借りる（積む）フィードの数（jobs/schedule.ts の enqueueDueFeeds）。Discord も同じ上限で積む
  const leasePerSchedule = MAX_LEASE * configValues.feedLeaseRoundsPerScheduleCount;
  return {
    "feed-fetch": {
      perRunCount: leasePerSchedule,
      delayAfterMinutes: configValues.feedFetchBacklogDelayMinutes,
      measuredFrom: "oldest",
    },
    "discord-fetch": {
      perRunCount: leasePerSchedule,
      delayAfterMinutes: configValues.discordFetchBacklogDelayMinutes,
      measuredFrom: "oldest",
    },
    // 連鎖で積み、残りは続きの仕事に引き継ぐ
    "article-language": {
      perRunCount: null,
      delayAfterMinutes: configValues.articleLanguageBacklogDelayMinutes,
      measuredFrom: "oldest",
    },
    // 連鎖で積み、残りは続きの仕事に引き継ぐ。遡及は裏の区切りごとに待ちに入れる（jobs/article-search.ts）
    "article-search": {
      perRunCount: null,
      delayAfterMinutes: configValues.articleSearchBacklogDelayMinutes,
      measuredFrom: "oldest",
    },
    // 新しい記事は連鎖で積み、拾い直しは裏の区切りごとにこの数まで拾う（jobs/article-analyses.ts）
    "article-analysis": {
      perRunCount: configValues.analysisRepickPerScheduleCount,
      delayAfterMinutes: configValues.articleAnalysisBacklogDelayMinutes,
      measuredFrom: "oldest",
    },
    "article-analysis-backfill": {
      perRunCount: null,
      delayAfterMinutes: configValues.articleAnalysisBackfillBacklogDelayMinutes,
      measuredFrom: "progress",
    },
    // 待ちにバッチの結果を待つ記事も入るので、送る数とは比べない（決定の 2 の理由）
    translation: {
      perRunCount: null,
      delayAfterMinutes: configValues.translationBacklogDelayMinutes,
      measuredFrom: "oldest",
    },
    "tag-judge": {
      perRunCount: null,
      delayAfterMinutes: configValues.tagJudgeBacklogDelayMinutes,
      measuredFrom: "progress",
    },
    "tag-rejudge": {
      perRunCount: null,
      delayAfterMinutes: configValues.tagRejudgeBacklogDelayMinutes,
      measuredFrom: "oldest",
    },
    // 取得の仕事ごとに測る
    "storage-measure": {
      perRunCount: null,
      delayAfterMinutes: configValues.storageMeasureBacklogDelayMinutes,
      measuredFrom: "progress",
    },
    // フィードごとの仕事と続きの仕事で進む（docs/decisions/page-feeds.md の 8）
    "page-article": {
      perRunCount: null,
      delayAfterMinutes: configValues.pageArticleBacklogDelayMinutes,
      measuredFrom: "oldest",
    },
  };
}

/**
 * 待ちを 1 件以上減らした仕組みの、最後に進んだ時刻（DB の時計の今）を書く。今の値より新しいときだけ書く
 * （並んで書いても古い時刻で上書きしない）。見るための記録なので、失敗しても呼んだ処理は止めず、ログに
 * 出すだけにする
 */
export async function recordBacklogProgress(db: Database, name: ProgressName): Promise<void> {
  try {
    await db.run(sql`
      insert into backlog_progress (name, progressed_at) values (${name}, ${DB_NOW_MS})
      on conflict (name) do update set progressed_at = max(progressed_at, excluded.progressed_at)
    `);
  } catch (error) {
    console.warn("could not record backlog progress", { name, error });
  }
}

const progressOf = (name: ProgressName) =>
  sql`(select progressed_at from backlog_progress where name = ${name})`;

/** 口ごとの、待っている数（pending）、いちばん古い待ち（oldest）、最後に進んだ時刻（last）を返す文 */
function reportQueries(input: BacklogInput): Record<BacklogName, SQL> {
  const now = input.now.getTime();
  const waiting = waitingForAnalysis(input.analysisRevisions);
  const activeTags = (userId: SQL) =>
    sql`exists (select 1 from tags t where t.user_id = ${userId} and t.deleted_at is null)`;
  return {
    // 時期が来て、まだ積んでいない公開フィード（leaseDueFeeds。借りると次の取得の時刻が先へ進む）
    "feed-fetch": sql`
      select count(*) as pending, min(f.next_fetch_at) as oldest,
        (select max(last_fetched_at) from feeds where discord_cursor is null) as last
      from feeds f
      where f.discord_cursor is null and f.next_fetch_at <= ${now}
        and exists (select 1 from subscriptions s where s.feed_id = f.id and s.deleted_at is null)
    `,
    // 時期が来て、仕事がまだない Discord の購読（enqueueDueDiscordFetches）
    "discord-fetch": sql`
      select count(*) as pending, min(coalesce(f.discord_retry_at, f.next_fetch_at)) as oldest,
        (select max(last_fetched_at) from feeds where discord_cursor is not null) as last
      from feeds f
      join discord_connections c on f.discord_connection_id = c.id
      join subscriptions s on s.feed_id = f.id and s.user_id = c.user_id
      where s.deleted_at is null and coalesce(f.discord_retry_at, f.next_fetch_at) <= ${now}
        and not exists (select 1 from job_queue q where q.discord_feed_id = f.id)
    `,
    // 未処理か古い版の入力元（findPendingArticleLanguages）。待ちの時刻は、記事を取り込んだ時刻か、ページを
    // 抜いた時刻
    "article-language": sql`
      select count(*) as pending, min(at) as oldest, ${progressOf("article-language")} as last
      from (
        select a.created_at as at
        from articles a left join article_languages l on l.article_id = a.id
          and l.source = case when a.content_key is null then 'metadata' else 'feed' end
        where (l.pipeline_revision is null or l.pipeline_revision < ${input.languageRevision})
          and not ${deferredByFeedBudget(sql`a.id`, sql`'language:' || case when a.content_key is null then 'metadata' else 'feed' end`)}
        union all
        select p.attempted_at as at
        from page_contents p join articles a on a.id = p.article_id
        left join article_languages l on l.article_id = a.id and l.source = 'page'
        where p.status = 'extracted' and p.html is not null
          and (l.pipeline_revision is null or l.pipeline_revision < ${input.languageRevision})
          and not ${deferredByFeedBudget(sql`a.id`, "language:page")}
      )
    `,
    // 待ちの表の行（やり直しを待つ行も含む）と、遡及がまだなら索引のない記事（createSqliteArticleSearch の
    // backfill）。積んだ時刻（秒）がない行は、記事を取り込んだ時刻で代える
    "article-search": sql`
      select count(*) as pending, min(at) as oldest, ${progressOf("article-search")} as last
      from (
        select case when q.queued_at > 0 then q.queued_at * 1000 else a.created_at end as at
        from article_search_pending q join articles a on a.id = q.article_id
        where not ${deferredByFeedBudget(sql`q.article_id`, "search")}
        union all
        select a.created_at as at
        from articles a, article_search_state st
        where st.id = 1 and st.backfill_done = 0
          and (st.backfill_after is null or a.id > st.backfill_after)
          and not exists (select 1 from article_search_documents d where d.article_id = a.id)
          and not exists (select 1 from article_search_pending q where q.article_id = a.id)
      )
    `,
    // 取り込んでから拾い直しの窓の中で、今の版の解析を待つ記事（findRepickArticles）。最後に進んだ時刻は、
    // 窓の中の記事を解析した時刻。解析したときにどちらの待ちだったか（取り込んでから窓の長さがたっていたか）で
    // 分けるので、時間がたっても動かない（どの仕事が解析したかにもよらない）
    "article-analysis": sql`
      select count(*) as pending, min(a.created_at) as oldest,
        (
          select max(x.analyzed_at) from article_analyses x join articles a2 on a2.id = x.article_id
          where x.analyzed_at < a2.created_at + ${input.analysisWindowMs}
        ) as last
      from articles a
      where a.created_at >= ${DB_NOW_MS} - ${input.analysisWindowMs} and ${waiting}
        and not ${deferredByFeedBudget(sql`a.id`, "analysis")}
    `,
    // 窓より古く、今の版の解析を待つ記事（遡及がたどるもの。位置を越えて取り残された記事も数える）。最後に
    // 進んだ時刻は、取り込んでから窓の長さがたってから解析した時刻
    "article-analysis-backfill": sql`
      select count(*) as pending, min(a.created_at) as oldest,
        (
          select max(x.analyzed_at) from article_analyses x join articles a2 on a2.id = x.article_id
          where x.analyzed_at >= a2.created_at + ${input.analysisWindowMs}
        ) as last
      from articles a
      where a.created_at < ${DB_NOW_MS} - ${input.analysisWindowMs} and ${waiting}
        and not ${deferredByFeedBudget(sql`a.id`, "analysis")}
    `,
    // 訳すと決めて、まだ訳文を書いていない記事（バッチに送る前と、送ったもの。markForBatch、
    // listBatchesToCheck）。最後に進んだ時刻は、仕組みが持つ訳した時刻（決定の 2）。待ちの行を訳した時刻の
    // ほか、訳文のない記事のその場の翻訳と訳し直しでも書かれ、諦めて訳さないと決めたときは書かれない
    translation: sql`
      select count(*) as pending, min(decided_at) as oldest,
        (select max(translated_at) from article_translations) as last
      from article_translations where status = 'queued'
    `,
    // 判定待ちの表の行のうち、有効なタグのある人のもの（findPendingJudgeUsers）。積んだ時刻はなく、受信箱に
    // 入った時刻は代わりにならない（埋め込みの版を上げたときや、手で付けたのを取り消したときにも積む）ので、
    // いちばん古い待ちは空にする
    "tag-judge": sql`
      select count(*) as pending, null as oldest, ${progressOf("tag-judge")} as last
      from tag_judge_queue q
      where ${activeTags(sql`q.user_id`)}
    `,
    // 判定し直しを終えていないか、ベクトルの版が古いタグのある人（findStalledJudging の、時刻とジョブの表の
    // 条件を除いたもの）。待ちの時刻は版を上げた時刻。待ちは人の数なので、最後に進んだ時刻は、受信箱をたどり
    // 終えたときにだけ動く（大きい受信箱をたどっている間は動かない）
    "tag-rejudge": sql`
      select count(*) as pending, min(j.revised_at) as oldest, ${progressOf("tag-rejudge")} as last
      from tag_judging j
      where ${activeTags(sql`j.user_id`)}
        and (
          j.finished = 0 or exists (
            select 1 from tags t where t.user_id = j.user_id and t.deleted_at is null
              and t.vector_tag_revision is not j.revision
          )
        )
    `,
    // まだ大きさを測っていない本文（measureExistingContents）。待ちの時刻は持たない
    "storage-measure": sql`
      select count(*) as pending, null as oldest, ${progressOf("storage-measure")} as last
      from content_sizes where bytes is null
    `,
    // 記事の一覧のページで見つけた URL の待ちの行のうち、諦めておらず、次に試す時刻を過ぎたもの
    // （docs/decisions/page-feeds.md の 8）。いちばん古い待ちは、その行のいちばん古い次に試す時刻（やり直しを
    // 待つ行を遅れに数えない）。最後に進んだ時刻は、仕事が行を消すか、諦めた時刻を書いたときに書く。フィードの予算で
    // 後回しにしているフィードの行は、全体に空きがある限り数えない（budgetDeferred）
    "page-article": sql`
      select count(*) as pending, min(next_attempt_at) as oldest,
        ${progressOf("page-article")} as last
      from page_article_queue
      where given_up_at is null and next_attempt_at <= ${now}
        and not ${budgetDeferred(sql.raw("page_article_queue.feed_id"))}
    `,
  };
}

/** すべての口の値を、BACKLOG_NAMES の順に返す。文は 1 つずつ重い読み取りで流す */
export async function reportBacklogs(
  heavyRead: HeavyRead,
  input: BacklogInput,
): Promise<BacklogReport[]> {
  const queries = reportQueries(input);
  const limits = backlogLimits(input.configValues);
  const reports: BacklogReport[] = [];
  for (const name of BACKLOG_NAMES) {
    const [row] = await heavyRead.all<{
      pending: number;
      oldest: number | null;
      last: number | null;
    }>(queries[name]);
    const pending = row?.pending ?? 0;
    reports.push({
      name,
      pending,
      oldestPendingAt:
        pending > 0 && row?.oldest !== null && row?.oldest !== undefined
          ? new Date(row.oldest)
          : null,
      lastProgressAt: row?.last === null || row?.last === undefined ? null : new Date(row.last),
      perRunCount: limits[name].perRunCount,
      delayAfterMinutes: limits[name].delayAfterMinutes,
    });
  }
  return reports;
}
