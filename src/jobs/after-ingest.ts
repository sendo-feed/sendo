import { findExistingGuids } from "../db/content";
import { getDiscordSubscriber } from "../db/discord";
import { deliverNewArticles } from "../db/inbox";
import {
  clearPageArticleBudgetDeferral,
  markPageArticleBudgetDeferral,
} from "../db/page-article-queue";
import type { Feed, PageContent } from "../db/schema";
import type { Platform } from "../platform";
import { fetchIntervalMs } from "../platform/resolve-config-values";
import { enqueueAfterPageContent } from "./after-extract";
import { enqueueArticleAnalyses } from "./article-analyses";
import { enqueueArticleLanguages } from "./article-languages";
import { enqueueArticleSearch } from "./article-search";
import { type IngestedArticle, notifyBells } from "./bell-notifications";
import { enqueueFeedReclaimIfPressed, enqueueReclaimsIfPressed } from "./feed-storage";
import type { FetchFeedOutcome } from "./fetch-feed";
import { reportStorageRefusal, storageRefused } from "./storage";
import { enqueueQueuedJudges } from "./tag-judging";

/*
 * 記事を取り込んだあとの処理（受信箱に配る、タグの判定、ベル、ページを抜く、言語の判定、訳すか、解析、検索の索引、
 * 保存容量で断られたときの扱いと片付けを積むか）。取り込みの入口（公開フィード、Discord、一覧のページの記事）は、
 * 取り込んだあとの処理をここの afterIngest だけから呼ぶ。入口ごとの違いは、入口の種類（IngestEntry の kind）として
 * ここに書く。受信箱に配る deliverNewArticles を読み込めるのは、このモジュールだけ。名前でも、db/inbox を名前空間
 * （import * as や、動的な import の戻り値）で読み込むのでも、拡張子を付けたパスでも止める（biome.json の
 * noRestrictedImports）。
 *
 * - 受信箱に配る：記事を入れ終えてから配る。配り終えてから、呼ぶ側が取得済みとして記録する。配る途中で落ちたら、
 *   次の取得（304 と保存容量の回も配る）か、記事のページの仕事の続きがやり直す
 * - タグの判定：今の版の埋め込みのある記事が受信箱に入れば、判定待ちに積まれている。その人の判定の仕事を積む
 *   （docs/decisions/auto-tagging.md の 5）
 * - ベル：この回に行を入れた記事を判定する（docs/decisions/notifications.md の 8）。一覧のページの記事は、記事を
 *   入れた回だけ判定し、落ちたあとの続きではやり直さない
 * - ページを抜く：公開フィードは http ／ https の URL のある記事、一覧のページの記事は抜いた結果の行がないとき
 *   （docs/decisions/content.md の 10）。Discord の投稿は抜かない
 * - 言語の判定（docs/decisions/jobs.md の 13、article-language.md の 5）、解析（article-analysis.md の 1）、検索の
 *   索引（article-search.md の 3）は、積めなければそれぞれの定期実行が拾う。解析は、ページから抜かない記事（URL の
 *   ない公開フィードの記事、Discord の投稿）と、抜いた結果のある一覧のページの記事だけをここで積み、ほかはページを
 *   抜き終えてから積む。抜いた結果のある一覧のページの記事に積む仕事は、抜く仕事と同じ after-extract.ts の
 *   enqueueAfterPageContent で積む
 * - 保存容量：全体の上限か、フィードの予算で書けなかった行があれば断られた回の扱いをし、なければ片付けを始める
 *   割合に届いたかを見て片付けを積む（docs/decisions/retention.md の 4、8）
 *
 * 入口の一覧は test/jobs/after-ingest.test.ts の入口の一覧と突き合わせる。呼ぶ場所を足したら、そのテストにも足す。
 */

/** 取り込みの入口の種類と、その回に入れた記事 */
export type IngestEntry =
  /** 公開フィードの 304。前の回が配る途中で落ちていた場合に備えて、配り直す */
  | { kind: "feed-not-modified"; feedId: string }
  /** 公開フィードを読んだが、保存容量が上限に届いていて記事を入れなかった。配り直して、全体の片付けを積む */
  | { kind: "feed-storage-full"; feedId: string }
  /** 公開フィードの記事を入れた回 */
  | {
      kind: "feed";
      feed: Feed;
      startedAt: Date;
      minIntervalMs: number;
      /** フィードに載っていた記事の guid（入れようとしたもの） */
      guids: readonly string[];
      /** この回に行を入れた記事 */
      inserted: readonly { id: string; url: string | null }[];
      /** ベルで判定する記事（この回に行を入れたもの） */
      bells: readonly IngestedArticle[];
    }
  /** Discord の投稿を取り込んだ回 */
  | {
      kind: "discord";
      feed: Feed;
      startedAt: Date;
      /** 取得を始めたときに、保存容量が上限に届いていなかったか */
      canStore: boolean;
      guids: readonly string[];
      inserted: readonly { id: string }[];
      bells: readonly IngestedArticle[];
    }
  /** 一覧のページで見つけた記事の行を入れたあとの続き（前の回が落ちたあとの続きも） */
  | {
      kind: "page-article";
      feedId: string;
      articleId: string;
      previousSuccessAt: Date | null;
      /** 抜いた結果の行 */
      content: Pick<PageContent, "status"> | undefined;
      /** この仕事が記事の行を入れた回のベルの判定の材料。落ちたあとの続きは null */
      judged: Omit<IngestedArticle, "id" | "body"> | null;
    }
  /** 一覧のページで見つけた記事の行を、保存容量かフィードの予算で入れられなかった */
  | { kind: "page-article-refused"; feedId: string };

/**
 * 記事を取り込んだあとの処理をする。取得の結果を変える回（保存容量で断られた、購読がなくなった）は、その結果を返す。
 * 呼ぶ側は、結果が返ったらそれを返し、返らなければ取得の記録へ進む
 */
export async function afterIngest(
  platform: Pick<Platform, "db" | "jobs" | "syncUpdates" | "push" | "configValues" | "translator">,
  entry: IngestEntry,
): Promise<FetchFeedOutcome | undefined> {
  const { db } = platform;
  if (entry.kind === "page-article-refused") return pageArticleRefused(platform, entry.feedId);
  const feedId = "feed" in entry ? entry.feed.id : entry.feedId;
  // 一覧のページの記事は、抜いた結果の行がなければ（落ちた、保存容量で断られた）、配る前に抜く仕事を積む
  if (entry.kind === "page-article" && !entry.content) {
    await platform.jobs.enqueue([{ type: "extract-page", articleId: entry.articleId }]);
  }
  await deliverNewArticles(db, { feedId }, platform.syncUpdates.notify);
  await enqueueQueuedJudges(platform, { feedId });
  switch (entry.kind) {
    case "feed-not-modified":
      return undefined;
    case "feed-storage-full":
      await platform.jobs.enqueue([{ type: "clean-up" }]);
      return { status: "storage-full" };
    case "feed": {
      await notifyBells(platform, {
        previousSuccessAt: entry.feed.lastSuccessfulFetchAt,
        articles: entry.bells,
      });
      const ids = entry.inserted.map((article) => article.id);
      const extract = entry.inserted
        .filter((article) => article.url !== null)
        .map((article) => ({ type: "extract-page" as const, articleId: article.id }));
      // ここで落ちて積めなくても、読者が開いたときに抜く
      if (extract.length > 0) await platform.jobs.enqueue(extract);
      await enqueueArticleLanguages(platform, ids);
      await enqueueArticleAnalyses(
        platform,
        entry.inserted.filter((article) => article.url === null).map((article) => article.id),
      );
      if (ids.length > 0) await enqueueArticleSearch(platform);
      if (await refused(platform, entry)) {
        // ETag と配信元の更新時刻を進めず、次の取得で残りを試す。予算で断られたなら、全体の片付けは起こさない
        return storageRefused(platform, entry.feed, {
          startedAt: entry.startedAt,
          minIntervalMs: entry.minIntervalMs,
        });
      }
      await enqueueReclaimsIfPressed(platform, feedId);
      return undefined;
    }
    case "discord": {
      await notifyBells(platform, {
        previousSuccessAt: entry.feed.lastSuccessfulFetchAt,
        articles: entry.bells,
      });
      const ids = entry.inserted.map((article) => article.id);
      await enqueueArticleAnalyses(platform, ids);
      // Discord の投稿は訳さないので、判定のあとに訳すかどうかは決めない（translation.md の 2）
      await enqueueArticleLanguages(platform, ids);
      if (ids.length > 0) await enqueueArticleSearch(platform);
      if (await refused(platform, entry)) {
        // 次回も同じ範囲を取り直す
        if (!(await getDiscordSubscriber(db, entry.feed))) return { status: "missing" };
        // 前もって全体の上限に届いていた回は、取得の初めに出したので、片付けだけを積む
        if (entry.canStore) {
          return storageRefused(platform, entry.feed, {
            startedAt: entry.startedAt,
            minIntervalMs: fetchIntervalMs(platform.configValues),
          });
        }
        await platform.jobs.enqueue([{ type: "clean-up" }]);
        return { status: "storage-full" };
      }
      await enqueueReclaimsIfPressed(platform, feedId);
      return undefined;
    }
    case "page-article": {
      if (entry.judged) {
        // 前回の成功時刻は、見つけた一覧の取得が始めに読んだ値（docs/decisions/notifications.md の 8）
        await notifyBells(platform, {
          previousSuccessAt: entry.previousSuccessAt,
          articles: [{ id: entry.articleId, ...entry.judged, body: null }],
        });
        if (entry.content?.status === "extracted") {
          // 抜いた本文の行があるので、抜き終えたときと同じ仕事（言語の判定・解析・索引）を積む
          await enqueueAfterPageContent(platform, entry.articleId, "extracted");
        } else {
          // 記事の行を入れたので、言語の判定と索引を積む。抜く仕事を積んだときは、抜き終えたときにも積まれる。
          // 抜けなかったなら、その間に、抜けなかったときと同じ仕事（訳すか・解析）を積む
          await enqueueArticleLanguages(platform, [entry.articleId]);
          if (entry.content) await enqueueAfterPageContent(platform, entry.articleId, "failed");
          await enqueueArticleSearch(platform);
        }
      }
      return undefined;
    }
  }
}

/** 入れようとした記事のうち、行のないものがある（全体の上限か、このフィードの予算で断られた） */
async function refused(
  platform: Pick<Platform, "db">,
  entry: { feed: Feed; guids: readonly string[]; inserted: readonly unknown[] },
): Promise<boolean> {
  if (entry.inserted.length === entry.guids.length) return false;
  const guids = [...new Set(entry.guids)];
  const existing = await findExistingGuids(platform.db, { feedId: entry.feed.id, guids });
  return existing.size < guids.length;
}

/**
 * 一覧のページの記事の行が断られた。全体の上限で断られたときだけ、全体の片付けを積む。フィードの予算なら、後回しの
 * 印を付け（遅れに数えない。docs/decisions/page-feeds.md の 8）、そのフィードの片付けを積む（retention.md の 8）
 */
async function pageArticleRefused(
  platform: Pick<Platform, "db" | "jobs" | "configValues">,
  feedId: string,
): Promise<undefined> {
  if ((await reportStorageRefusal(platform, feedId)) === "storage") {
    await clearPageArticleBudgetDeferral(platform.db, feedId);
    await platform.jobs.enqueue([{ type: "clean-up" }]);
  } else {
    await markPageArticleBudgetDeferral(platform.db, feedId);
    await enqueueFeedReclaimIfPressed(platform, feedId);
  }
  return undefined;
}
