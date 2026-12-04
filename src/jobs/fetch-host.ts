import { eq } from "drizzle-orm";
import type { Database } from "../db";
import { getArticlePdfKey } from "../db/article-pdfs";
import { findArticleByGuid, getArticlePageUrl } from "../db/articles";
import { nextPageArticleCandidate } from "../db/page-article-queue";
import { getPageContent, PAGE_CONTENT_RETRY_MS } from "../db/page-contents";
import { feeds } from "../db/schema";
import type { HostGate } from "../fetcher/host-gate";
import { youtubeVideoId } from "../fetcher/youtube";
import { youtubeOembedUrl } from "../fetcher/youtube-oembed";
import { FIXED_VALUES } from "../platform/config-values";
import type { Job } from "./job";

/*
 * 外の仕事を取り出す前に、最初の取得が同じホストへの順番（docs/decisions/content.md の 17）に並ぶかを確かめる
 * （docs/decisions/jobs.md の 2）。並ぶなら、ジョブの表はその行を取り出さず（予算も確保せず）、時期だけを先へ送る。
 *
 * - 対象は、ページから抜く仕事（記事の URL のホスト。YouTube の動画の記事は oEmbed のホスト）、記事の一覧のページから
 *   作るフィードの記事のページの仕事（次に取る待ちの行の URL のホスト）、記事の一覧のページとサイトマップの方式の
 *   フィードの取得（一覧のページのホスト。サイトマップも同じホスト）
 * - ふつうのフィードと Discord の取得は、順番に並ばないので確かめない。抜けた行がすでにある抜く仕事、抜けなかった記録が
 *   ある抜く仕事（開いたときに積んだ仕事は、記録から 1 日たつまで。docs/decisions/content.md の 14）、保管した PDF から
 *   抜き直す抜く仕事（同じく 14、31）、待ちの行の記事がすでにある記事のページの仕事のように、取りにいかないと分かる
 *   仕事も確かめない
 * - 読むのは行の中身と、行が指す記事や待ちの行（DB）と、プロセスのメモリ（同じホストへの順番）だけ。何も書かない
 */

/** 先へ送る長さの上限。「記事のページ」の期限（docs/decisions/fetch.md の 2）に同じホストの間隔を足したもの */
export const SAME_HOST_REQUEUE_MAX_MS =
  (FIXED_VALUES.pageFetchSeconds.value + FIXED_VALUES.sameHostIntervalSeconds.value) * 1000;

/** 仕事が最初に取りにいくホスト。順番に並ばない仕事と、取りにいかないと分かる仕事は null */
export async function firstFetchHost(db: Database, job: Job, now: Date): Promise<string | null> {
  switch (job.type) {
    case "extract-page": {
      // 抜く仕事（page-content.ts の extractPageContentOnce）と同じ条件で、取りにいくかを決める
      const row = await getPageContent(db, job.articleId);
      if (row?.status === "extracted") return null;
      if (
        row !== undefined &&
        (!job.interactive || now.getTime() - row.attemptedAt.getTime() < PAGE_CONTENT_RETRY_MS)
      ) {
        return null;
      }
      if ((await getArticlePdfKey(db, job.articleId)) !== undefined) return null;
      const article = await getArticlePageUrl(db, job.articleId);
      if (!article?.url) return null;
      const videoId = youtubeVideoId(article.url);
      return hostOf(videoId === null ? article.url : youtubeOembedUrl(videoId));
    }
    case "fetch-page-articles": {
      const row = await nextPageArticleCandidate(db, { feedId: job.feedId, now, except: [] });
      // 行がないか、記事がすでにある（取りにいかずに続きから進める）か、時期が来ていない
      if (!row || row.nextAttemptAt.getTime() > now.getTime()) return null;
      if (await findArticleByGuid(db, { feedId: row.feedId, guid: row.guid })) return null;
      const videoId = youtubeVideoId(row.url);
      return hostOf(videoId === null ? row.url : youtubeOembedUrl(videoId));
    }
    case "fetch-feed": {
      const feed = await db
        .select({ url: feeds.url, pageKey: feeds.pageKey })
        .from(feeds)
        .where(eq(feeds.id, job.feedId))
        .get();
      // 記事の一覧のページとサイトマップの方式のフィードだけが、一覧のページのホストの順番に並ぶ
      if (!feed || feed.pageKey === null) return null;
      return hostOf(feed.url);
    }
    default:
      return null;
  }
}

/**
 * 確かめた結果。requeueMs なら、取り出さずに時期だけをその長さ先へ送る。release なら取り出してよく、取り出したあと、
 * 仕事が終わったら（取り出せなかったときはすぐに）呼ぶ（ホストの予約を外す）
 */
export type SameHostDecision = { requeueMs: number } | { release: () => void };

/** ジョブの表が外の仕事を取り出す前に呼ぶ確かめ */
export type SameHostCheck = (job: Job, at: Date) => Promise<SameHostDecision>;

/**
 * 同じホストの順番の確かめを作る。最初に取りにいくホストが取得中か、前の取得から間隔が空いていなければ、先へ送る
 * 長さ（前の取得の長さ ＋ 1 秒。11 秒で切る。HostGate.waitBeforeStart）を返す。空いていれば、そのホストを予約して
 * 取り出させる（取りにいき始めるまでの間に、同じホストの次の仕事を通さないため）
 */
export function createSameHostCheck(db: Database, gate: HostGate): SameHostCheck {
  return async (job, at) => {
    const host = await firstFetchHost(db, job, at);
    if (host === null) return { release: () => {} };
    const requeueMs = gate.waitBeforeStart(host, SAME_HOST_REQUEUE_MAX_MS);
    if (requeueMs !== null) return { requeueMs };
    return { release: gate.reserve(host) };
  };
}

function hostOf(url: string): string | null {
  return URL.canParse(url) ? new URL(url).hostname : null;
}
