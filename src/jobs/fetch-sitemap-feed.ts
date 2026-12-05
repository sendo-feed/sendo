import { markSitemapAccepting } from "../db/feeds";
import {
  findUnqueuedPageArticles,
  insertPageArticleCandidates,
  MAX_CANDIDATE_URL_CHARS,
} from "../db/page-article-queue";
import type { Feed } from "../db/schema";
import {
  findUnseenSitemapUrls,
  insertQueuedSitemapSeen,
  insertSitemapSeen,
  MAX_SITEMAP_SEEN,
} from "../db/sitemap-seen";
import { matchesSitemapPrefixes } from "../feeds/sitemap-prefixes";
import { FetchPageError } from "../fetcher/fetch-page";
import { GateTicket } from "../fetcher/host-gate";
import {
  readSitemapFile,
  SITEMAP_FILE_MS,
  type SitemapFileResult,
  SitemapFiles,
  type SitemapFileValidator,
  type SitemapPending,
  sitemapFileUnchanged,
  sitemapRoots,
  toSitemapValidators,
} from "../fetcher/sitemap";
import type { Platform } from "../platform";
import { FIXED_VALUES } from "../platform/config-values";
import { normalizeSourceUrl } from "../translation/source-url";
import { PageFeedFetchError, toPageFeedError } from "./fetch-page-feed";
import { enqueuePageArticles } from "./page-articles";
import { reportFeedBudgetIfReached, smallestQueueRowBytes } from "./storage";

/*
 * サイトマップの方式のフィードの取得（docs/decisions/page-feed-sitemaps.md の 2、4〜7、10〜12）。ふつうのフィードと
 * 同じ取得の仕事（fetch-feed.ts）が、サイトマップの方式のフィードのときに呼ぶ。サイトマップを上限の中で最後まで
 * 読み（ファイルの数え方はプレビューと同じ fetcher/sitemap.ts）、区切りに合う URL のうち見た記録にないものを、新しい記事の候補にする。基準がなければ基準を作り、区切りに
 * 合う URL のすべてに lastmod があれば新しい記事を 20 件まで取り込む（決定の 6）。取得の記録（成功と失敗）は、呼ぶ側がふつうのフィードと同じく書く。
 *
 * 一覧のページは取らない（名前は購読したときに決め、記事のページの仕事がタイトルを記事のページから取る。決定の 12）。
 * 待ちの行には一覧のタイトルと日付を書かない。
 *
 * 条件付き GET は、全部か、なしかで使う（決定の 8）。基準があり、前回最後まで読めた回のファイルの記録があれば、
 * 覚えたファイルに条件付きで要求し、すべて 304 なら何も変えない回にする。1 つでも中身が返るか取れなければ、その回の
 * うちに目次からすべてのファイルを条件なしで読み直す。記録は、その回の処理をすべて書き終えたあとで、呼ぶ側が取得の
 * 記録と同じ文で書く（落ちたら記録は前のままなので、次の回は読み直す）。
 *
 * 取得の仕事は、フィードごとのジョブの表の枠で同時に 1 本だけ動く（決定の 4。枠の名前は platform/node/job-queue.ts
 * が決める）。そのため、見た記録・基準の印・保留の回数・受け入れている途中の印は、取得どうしの重なりを考えずに、
 * 途中で落ちたあとの続きだけを守る形で書く。ほかの仕事と共有する行（記事のページの仕事が触る待ちの行と記事、
 * 1 日 1 回の片付けが触る印と見た記録）は、書く文の中で確かめる。
 */

/** 取りにいく時間の合計（同じホストへの順番を待つ時間を含めない。決定の 4） */
const FETCH_BUDGET_MS = FIXED_VALUES.sitemapFetchMinutes.value * 60_000;

/** 順番待ちを含めた 1 回の取得の打ち切り（決定の 4） */
const CUTOFF_MS = FIXED_VALUES.sitemapFetchCutoffMinutes.value * 60_000;

/** 区切りに合う URL の数の上限（重なりを除く。決定の 4） */
const MAX_MATCHED = FIXED_VALUES.sitemapMatchedUrlsCount.value;

/** 基準を作る回に取り込む記事の数（決定の 6） */
const BASELINE_ARTICLES = FIXED_VALUES.sitemapBaselineArticlesCount.value;

/** 同じ lastmod の URL がこの数以上ある時刻を、サイトを作った時刻とみなす（決定の 6） */
const SITE_CREATED_URLS = FIXED_VALUES.sitemapSiteCreatedUrlsCount.value;

export type SitemapFeedReadResult =
  | {
      status: "fetched";
      /** 待ちの行に入れた数 */
      inserted: number;
      /**
       * 1 回に入れる数の上限（PAGE_FEED_NEW_PER_FETCH_COUNT）で入れなかった新しい記事の候補が残ったか。残った回は、
       * 次の取得を下限の間隔にする
       */
      leftover: boolean;
      /** この回に基準を作った（区切りに合う URL をすべて見た記録に書けた）。取得の記録と同じ文で印を書く */
      baseline: boolean;
      /**
       * 取得の記録と同じ文で書く条件付き GET の記録（決定の 8）。区切りに合う URL がすべて見た記録にある（新しい
       * 記事の候補を見た記録にしきれた）回だけ渡し、ほかの回（1 回の上限で残した候補があるか、入れられなかった
       * 候補がある）は undefined にして、前の記録のままにする。null は、条件付きで要求できないファイルがあったので
       * 記録を消す
       */
      validators: SitemapFileValidator[] | null | undefined;
      /**
       * 取得の記録と同じ文で書く、今のサイトマップの件数（区切りに合う URL の件数。決定の 15）。条件付き GET の記録を
       * 書く回（validators が undefined でない回）にだけ渡し、ほかの回は undefined にして前の件数のままにする
       */
      urlCount: number | undefined;
    }
  /** 覚えたファイルがすべて 304 だった（決定の 8）。何も変えず、取得の成功だけを記録する */
  | { status: "not-modified" }
  /**
   * 保存容量で、基準を作る回か、大きく増えた回を受け入れる回の見た記録を書ききれなかった（基準を作る回に選んだ
   * 記事を待ちの行に入れられなかったときも含む）。基準の印は付けず、受け入れている途中の印は残し、次の取得で残りを
   * 入れる
   */
  | { status: "storage-full" };

/** 区切りに合った URL */
type MatchedUrl = {
  /** 正規化した URL（記事の guid） */
  guid: string;
  /** 見つけたままの URL（記事のページを取りにいく URL） */
  url: string;
  /** `<lastmod>`（UNIX 時刻のミリ秒）。同じ URL が何度か出たら、いちばん新しいもの */
  lastmod: number | null;
  /** サイトマップで最初に出た順 */
  position: number;
};

/**
 * サイトマップを読み、区切りに合う URL のうち見た記録にないもの（新しい記事の候補）を待ちの行にする。
 *
 * - 基準がない（購読して最初の取得か、片付けで記録を消したあと）：区切りに合う URL をすべて見た記録にする（決定の
 *   6）。区切りに合う URL のすべてに読める `lastmod` があれば、サイトを作った時刻の URL を除いて新しい順に 20 件を
 *   選び、そのうち記事も待ちの行もないものを、ベルで判定しない待ちの行に入れてから見た記録にする。全件を書けたとき
 *   だけ baseline を返し、呼ぶ側が基準の印を書く。途中で落ちても、次の取得が同じ 20 件を選び直し（記事か待ちの行が
 *   あるものは入れ直さない）、残りを入れ、全件がそろった回に印を付ける
 * - 基準がある：新しい記事の候補を `lastmod` の新しい順（なければサイトマップの順）に、1 回の上限まで待ちの行に
 *   入れる。入れた文と同じ文で、トリガーが見た記録に足す。記事か待ちの行がすでにあるものは、見た記録にだけ足す。
 *   残りは見た記録に足さず、次の回に入れる（決定の 5）。待ちの行には、この取得が始めに読んだ前回の成功時刻を
 *   書き、記事にしたときにベルで判定する（決定の 10）
 * - 新しい記事の候補が 1 回の上限を超え、かつ区切りに合う URL の半分以上を占める回（大きく増えた回）は、何も
 *   変えずに page_layout_changed の失敗にし、呼ぶ側が保留の回数を 1 足す。続けて保留した回数が 2 回に届いたあとの
 *   回で、まだ大きく増えていれば、受け入れる。受け入れる回は、見た記録を書く前に受け入れている途中の印を書き、
 *   新しい記事の候補をすべて見た記録にする（待ちの行は入れず、ベルでも判定しない）。全件を書けたら、呼ぶ側が
 *   取得の記録と同じ文で、保留の回数を 0 に戻し、印を消す。印が残っていれば（途中で落ちたか、保存容量で書ききれ
 *   なかった）、次の回は大きさによらず受け入れを続ける（決定の 7）
 *
 * @throws PageFeedFetchError サイトマップが読めない（sitemap_unreadable）、上限を超えた（sitemap_too_large。見た
 *   記録が上限を超えるときも）、区切りに合う URL がない（no_articles）、一時的に取れない（今の理由のコード）、
 *   大きく増えたので保留した（page_layout_changed。pageHold を持つ）
 */
export async function readSitemapFeed(
  platform: Pick<Platform, "db" | "fetch" | "now" | "jobs" | "configValues" | "pageFeed">,
  feed: Pick<
    Feed,
    | "id"
    | "url"
    | "sitemapPrefixes"
    | "sitemapBaselineAt"
    | "lastSuccessfulFetchAt"
    | "pageHoldCount"
    | "sitemapAcceptingAt"
    | "sitemapValidators"
    | "sitemapUrlCount"
  >,
  startedAt: Date,
): Promise<SitemapFeedReadResult> {
  const { db } = platform;
  const prefixes = feed.sitemapPrefixes;
  if (prefixes === null) throw new Error(`not a sitemap feed: ${feed.id}`);
  const budget = new FetchBudget();
  // 基準の印がなければ、条件付きで要求しない（決定の 8）。今のサイトマップの件数がない（件数を持つ前に基準を作った
  // フィードか、枠の外の取得が基準の印だけを書いた）ときも、最後まで読み直して件数を書く（決定の 15）
  if (
    feed.sitemapBaselineAt !== null &&
    feed.sitemapUrlCount !== null &&
    feed.sitemapValidators !== null &&
    feed.sitemapValidators.length > 0 &&
    (await allUnchanged(platform, feed.url, feed.sitemapValidators, budget))
  ) {
    return { status: "not-modified" };
  }
  const baseline = feed.sitemapBaselineAt === null;
  // サイトを作った時刻を見分けるため、基準を作る回だけ、読んだ同じホストの URL を lastmod の時刻ごとに数える。
  // 鍵はファイルをまたいで持つので、4 の上限（20 ファイル × 5 万件）まで違う時刻が並ぶと数十 MB になる。基準を作る
  // 回だけで、上限で抑えられるので受け入れる
  const lastmodCounts = baseline ? new Map<number, number>() : undefined;
  const { matched, files } = await readMatchedUrls(
    platform,
    feed.url,
    prefixes,
    budget,
    lastmodCounts,
  );
  const validators = toSitemapValidators(files);
  // 区切りに合う URL が 0 件なら失敗にし、印を付けない（決定の 6）
  if (matched.size === 0) {
    throw new PageFeedFetchError("no_articles", "no URL in the sitemap matches the prefixes");
  }
  const guids = [...matched.keys()];
  const { unseen, seenCount } = await findUnseenSitemapUrls(db, { feedId: feed.id, guids });
  // 見た記録が上限を超える回は、何も変えない（決定の 5。足す文の中でも確かめる）
  if (seenCount + unseen.size > MAX_SITEMAP_SEEN) {
    throw seenTooLarge();
  }

  if (baseline) {
    const picked = pickBaselineArticles(
      matched,
      lastmodCounts ?? new Map(),
      Math.min(BASELINE_ARTICLES, platform.configValues.pageFeedNewPerFetchCount),
    );
    let inserted = 0;
    let unqueued = new Set<string>();
    if (picked.length > 0) {
      // 記事も待ちの行もないものだけを入れ、入れた文と同じ文でトリガーが見た記録に足す。基準を作る前の記事なので、
      // 前回の成功時刻を空にしてベルで判定しない（決定の 10）。記事か待ちの行がすでにあるもの（印を書く前に落ちた
      // 回に入れたもの、片付けのあとに購読し直したときに記事が残っているもの）は、見た記録にだけ足す
      inserted = await insertPageArticleCandidates(db, {
        feedId: feed.id,
        articles: picked.map((candidate) => ({
          guid: candidate.guid,
          url: candidate.url,
          title: null,
          listedAt: null,
        })),
        foundAt: startedAt,
        previousSuccessAt: null,
        limit: picked.length,
        sitemap: true,
      });
      await insertQueuedSitemapSeen(db, {
        feedId: feed.id,
        guids: picked.map((candidate) => candidate.guid),
      });
      if (inserted > 0) await enqueuePageArticles(platform, feed.id);
      unqueued = await findUnqueuedPageArticles(db, {
        feedId: feed.id,
        guids: picked.map((candidate) => candidate.guid),
      });
    }
    // 残りを見た記録にする。選んだもののうち記事も待ちの行もないもの（保存容量で入らなかったもの）は見た記録に
    // しない。見た記録だけが入って記事にならないことを防ぎ、印を付けずに storage-full にして、次の回に選び直す
    const rest = await findUnseenSitemapUrls(db, { feedId: feed.id, guids });
    await insertSitemapSeen(db, {
      feedId: feed.id,
      guids: [...rest.unseen].filter((guid) => !unqueued.has(guid)),
    });
    const left = await findUnseenSitemapUrls(db, { feedId: feed.id, guids });
    if (left.unseen.size === 0)
      return {
        status: "fetched",
        inserted,
        leftover: false,
        baseline: true,
        validators,
        urlCount: matched.size,
      };
    // 書ききれなかった。見た記録を足すのはこのフィードの取得だけで、取得は同時に 1 本なので、ふつうは保存容量の門で
    // 断られたとき。足す文の中の上限の確かめで断られたとき（守り）は上限を超える回にする。どちらも、前の文
    // （1,000 行ずつ）が書いた分は残るが、印は付けないので、次の回が基準を作り直すときに数えて落ち着く
    if (left.seenCount + left.unseen.size > MAX_SITEMAP_SEEN) throw seenTooLarge();
    return { status: "storage-full" };
  }

  const limit = platform.configValues.pageFeedNewPerFetchCount;
  const accepting = feed.sitemapAcceptingAt !== null;
  // 大きく増えた回：新しい記事の候補が 1 回の上限を超え、かつ区切りに合う URL の半分以上（ちょうど半分も含む）
  const surged =
    unseen.size > limit && unseen.size >= matched.size * FIXED_VALUES.sitemapChangeRatio.value;
  if (
    !accepting &&
    surged &&
    feed.pageHoldCount < FIXED_VALUES.sitemapHoldsBeforeAcceptCount.value
  ) {
    throw new PageFeedFetchError(
      "page_layout_changed",
      `${unseen.size} of ${matched.size} URLs in the sitemap are new`,
      undefined,
      {},
    );
  }
  if (accepting || surged) {
    // 印が残っている回は、前の受け入れる回の続き。6 の基準を作る回が途中で落ちたときの続きと同じく（決定の 7 の
    // 「6 と同じく」）、件数によらず、その回の新しい記事の候補をすべて見た記録にして受け入れる。間にサイトマップに
    // 出た本当に新しい記事も待ちの行に入らないが、古い URL を待ちの行に入れないための負担として受け入れている。
    //
    // 印を先に書く。見た記録を書く途中で落ちても、次の回が残りを待ちの行に入れずに受け入れを続ける。基準の印が
    // ない（片付けが消した）なら印は付かないので、やり直した回が基準を作り直す
    if (!(await markSitemapAccepting(db, feed.id, { now: startedAt }))) {
      throw new Error(`sitemap baseline disappeared while accepting: ${feed.id}`);
    }
    await insertSitemapSeen(db, { feedId: feed.id, guids: [...unseen] });
    const left = await findUnseenSitemapUrls(db, { feedId: feed.id, guids: [...unseen] });
    if (left.unseen.size === 0)
      return {
        status: "fetched",
        inserted: 0,
        leftover: false,
        baseline: false,
        validators,
        urlCount: matched.size,
      };
    if (left.seenCount + left.unseen.size > MAX_SITEMAP_SEEN) throw seenTooLarge();
    return { status: "storage-full" };
  }

  const candidates = [...unseen]
    .flatMap((guid) => matched.get(guid) ?? [])
    .sort(
      (a, b) =>
        (b.lastmod ?? Number.NEGATIVE_INFINITY) - (a.lastmod ?? Number.NEGATIVE_INFINITY) ||
        a.position - b.position,
    );
  const batch = candidates.slice(0, limit);
  const inserted = await insertPageArticleCandidates(db, {
    feedId: feed.id,
    articles: batch.map((candidate) => ({
      guid: candidate.guid,
      url: candidate.url,
      title: null,
      listedAt: null,
    })),
    foundAt: startedAt,
    previousSuccessAt: feed.lastSuccessfulFetchAt,
    limit,
    sitemap: true,
  });
  const batchGuids = batch.map((candidate) => candidate.guid);
  await insertQueuedSitemapSeen(db, { feedId: feed.id, guids: batchGuids });
  if (inserted > 0) await enqueuePageArticles(platform, feed.id);
  // 見た記録を足すのはこのフィードの取得だけで、取得は同時に 1 本なので、始めに確かめた上限はふつう崩れない。書く
  // 文の中の確かめ（sitemapSeenRoom）で断られたとき（守り）は、その回を上限を超える回として失敗にする。断られた文は
  // 1 行も書いていないが、その回の前の文が書いた分（待ちの行と、組の見た記録）は残りうる。残った行は記事か待ちの行
  // と組なので、次の回はそれを見た記録の分として数え、落ち着く
  const left = await findUnseenSitemapUrls(db, { feedId: feed.id, guids: batchGuids });
  if (left.unseen.size > 0 && left.seenCount + left.unseen.size > MAX_SITEMAP_SEEN) {
    throw seenTooLarge();
  }
  // 入れられなかった候補があれば、このフィードの予算に届いたかを構造化ログに出す（docs/decisions/retention.md の 8）
  if (left.unseen.size > 0) {
    const rest = batch.filter((candidate) => left.unseen.has(candidate.guid));
    const bytes = smallestQueueRowBytes(rest.map(({ url, guid }) => ({ url, guid, title: null })));
    await reportFeedBudgetIfReached(platform, { feedId: feed.id }, bytes);
  }
  const leftover = candidates.length > batch.length;
  // 1 回の上限で残した候補がなく、入れた候補がすべて見た記録にある（待ちの行の上限や保存容量で入れられなかった
  // 候補がない）回だけ、記録と件数を書く。残りがある回に記録を進めると、次の回が 304 になり、残りが入らない（決定の
  // 8、15）
  const complete = !leftover && left.unseen.size === 0;
  return {
    status: "fetched",
    inserted,
    leftover,
    baseline: false,
    validators: complete ? validators : undefined,
    urlCount: complete ? matched.size : undefined,
  };
}

/** 1 回の取得の時間（決定の 4）。条件付きで要求する段と、条件なしで読み直す段で分け合う */
class FetchBudget {
  /** 順番待ちを含めた打ち切り。robots.txt とファイルの順番を待つ間に来たら、取りにいかずに時間切れにする */
  readonly cutoff = AbortSignal.timeout(CUTOFF_MS);
  /**
   * 取りにいった時間の合計（同じホストの順番が来てから、読み終えるまで。platform.now で数える）。Rust で読む段の
   * 順番（readingTurn）を待つ時間も、この中に入るので 2 分に数える
   */
  spentMs = 0;
}

/**
 * 覚えたファイルに、読んだ順に条件付きで要求し、すべて 304 なら true（決定の 8）。中身が返るか取れないファイルが
 * あれば、そこで止めて false を返す（残りのファイルには要求しない。呼ぶ側が目次からすべてを条件なしで読み直す）。
 * 時間はこの回の合計に数える
 * @throws PageFeedFetchError 時間の上限か打ち切りに届いた（timeout）
 */
async function allUnchanged(
  platform: Pick<Platform, "fetch" | "now">,
  listUrl: string,
  files: readonly SitemapFileValidator[],
  budget: FetchBudget,
): Promise<boolean> {
  const listHost = new URL(listUrl).hostname;
  for (const file of files) {
    const remaining = FETCH_BUDGET_MS - budget.spentMs;
    if (remaining <= 0) throw timeLimitReached();
    let turnAt: number | null = null;
    const unchanged = await sitemapFileUnchanged(platform, file, {
      listHost,
      ticket: new GateTicket("background"),
      queueSignal: budget.cutoff,
      timeoutMs: () => {
        turnAt = platform.now().getTime();
        return Math.max(1, Math.min(SITEMAP_FILE_MS, remaining));
      },
    });
    if (turnAt !== null) budget.spentMs += Math.max(0, platform.now().getTime() - turnAt);
    if (budget.cutoff.aborted || budget.spentMs > FETCH_BUDGET_MS) throw timeLimitReached();
    if (!unchanged) return false;
  }
  return true;
}

/**
 * 基準を作る回に取り込む記事を選ぶ（決定の 6）。区切りに合う URL のすべてに読める `lastmod` があるときだけ、見た
 * 記録の有無によらず全体から、サイトを作った時刻（読んだ同じホストの URL で、同じ時刻が 5 件以上）の URL を除き、
 * `lastmod` の新しい順（同じ時刻はサイトマップを読んだ順）に count 件まで選ぶ。1 つでも `lastmod` がなければ選ばない
 */
function pickBaselineArticles(
  matched: ReadonlyMap<string, MatchedUrl>,
  lastmodCounts: ReadonlyMap<number, number>,
  count: number,
): MatchedUrl[] {
  const dated: (MatchedUrl & { lastmod: number })[] = [];
  for (const entry of matched.values()) {
    if (entry.lastmod === null) return [];
    if ((lastmodCounts.get(entry.lastmod) ?? 0) >= SITE_CREATED_URLS) continue;
    dated.push({ ...entry, lastmod: entry.lastmod });
  }
  return dated
    .sort((a, b) => b.lastmod - a.lastmod || a.position - b.position)
    .slice(0, Math.max(0, count));
}

function seenTooLarge(): PageFeedFetchError {
  return new PageFeedFetchError(
    "sitemap_too_large",
    `the feed would remember more than ${MAX_SITEMAP_SEEN} URLs of the sitemap`,
  );
}

/**
 * サイトマップを、決定の 4 の上限の中で最後まで条件なしで読み、区切りに合う URL を正規化した URL ごとに返す。読んだ
 * ファイルの URL と検証子も、読んだ順に返す（条件付き GET の記録にする。決定の 8）。最後まで読めない回は、例外で
 * 知らせる（その回は何も変えない）。読んだファイルの中身は、次のファイルを読む前に手放す
 */
async function readMatchedUrls(
  platform: Pick<Platform, "fetch" | "now" | "pageFeed">,
  listUrl: string,
  prefixes: readonly string[],
  budget: FetchBudget,
  lastmodCounts: Map<number, number> | undefined,
): Promise<{ matched: Map<string, MatchedUrl>; files: SitemapFileValidator[] }> {
  const listHost = new URL(listUrl).hostname;
  const { cutoff } = budget;
  let roots: string[];
  try {
    roots = await sitemapRoots(platform, listUrl, {
      ticket: new GateTicket("background"),
      queueSignal: cutoff,
    });
  } catch (error) {
    if (error instanceof FetchPageError) throw toPageFeedError(error);
    throw error;
  }
  const files = new SitemapFiles(roots, listUrl);
  const matched = new Map<string, MatchedUrl>();
  const read: SitemapFileValidator[] = [];
  for (let next = files.next(); next !== undefined; next = files.next()) {
    const remaining = FETCH_BUDGET_MS - budget.spentMs;
    if (remaining <= 0) throw timeLimitReached();
    let turnAt: number | null = null;
    // Rust で読む段と数える段は、取得の仕事どうしで同時に 1 本だけ（readingTurn）。数え終えるまで持つ。順番を待つ
    // 間は、取ったバイト列（伸ばしたあと 10MB まで）を、待っている仕事がそれぞれ持つ
    let release: (() => void) | undefined;
    try {
      const result = await readSitemapFile(
        {
          ...platform,
          pageFeed: {
            ...platform.pageFeed,
            readSitemap: async (input) => {
              // 順番を待つ間にも残りの時間を当てる。残りがなくなるか、10 分の打ち切りが来たら、待つのをやめる
              const elapsed = turnAt === null ? 0 : platform.now().getTime() - turnAt;
              const signal = AbortSignal.any([
                cutoff,
                AbortSignal.timeout(Math.max(0, remaining - elapsed)),
              ]);
              try {
                release = await readingTurn.acquire(signal);
              } catch (error) {
                if (signal.aborted) throw new ReadingTurnTimeout();
                throw error;
              }
              return platform.pageFeed.readSitemap(input);
            },
          },
        },
        next.url,
        {
          listHost,
          ticket: new GateTicket("background"),
          queueSignal: cutoff,
          timeoutMs: () => {
            turnAt = platform.now().getTime();
            return Math.max(1, Math.min(SITEMAP_FILE_MS, remaining));
          },
        },
      );
      if (turnAt !== null) budget.spentMs += Math.max(0, platform.now().getTime() - turnAt);
      // 読み終えた時点で 2 分を超えていれば、その回は使わない（最後のファイルでも。ちょうど 2 分は使う）
      if (budget.spentMs > FETCH_BUDGET_MS) throw timeLimitReached();
      countFile(files, next, result, matched, prefixes, lastmodCounts);
      if (result.status === "read") read.push({ url: next.url, ...result.validators });
    } catch (error) {
      if (error instanceof ReadingTurnTimeout) throw timeLimitReached();
      throw error;
    } finally {
      release?.();
    }
  }
  return { matched, files: read };
}

/** 取りにいく時間の合計（2 分）か、順番待ちを含めた打ち切り（10 分）に届いた */
function timeLimitReached(): PageFeedFetchError {
  return new PageFeedFetchError("timeout", "reading the sitemap took more than its time limit");
}

/** Rust で読む段の順番を待つ間に、残りの時間か打ち切りが来た */
class ReadingTurnTimeout extends Error {
  override readonly name = "ReadingTurnTimeout";
}

/**
 * 読んだファイル 1 つを数え、区切りに合う URL を足す。最後まで読めない回は、例外で知らせる
 * @throws PageFeedFetchError
 */
function countFile(
  files: SitemapFiles,
  next: SitemapPending,
  result: SitemapFileResult,
  matched: Map<string, MatchedUrl>,
  prefixes: readonly string[],
  lastmodCounts: Map<number, number> | undefined,
): void {
  switch (result.status) {
    case "too_large":
      throw new PageFeedFetchError("sitemap_too_large", "a file of the sitemap is too large");
    case "timeout":
      throw new PageFeedFetchError("timeout", "timed out reading the sitemap");
    case "failed":
      throw toPageFeedError(result.error);
    case "unreadable":
      // 相手が決める文字を入れない（理由は、取得の失敗のコードと HTTP の状態だけ）
      throw new PageFeedFetchError(
        "sitemap_unreadable",
        `a file of the sitemap could not be read: ${result.reason}`,
      );
    case "read": {
      const counted = files.read(next, result.file);
      if (counted === "too_large") {
        throw new PageFeedFetchError(
          "sitemap_too_large",
          "the sitemap has too many files or nests an index in an index",
        );
      }
      if (counted === "other_host") {
        throw new PageFeedFetchError(
          "sitemap_unreadable",
          "the sitemap index points to a file on another host",
        );
      }
      if (result.file.kind !== "urlset") return;
      for (const entry of result.file.urls) {
        // 区切りに合わない URL も、重なりを除かずに出てきた回数で数える（決定の 6）
        if (lastmodCounts && entry.lastmod !== null) {
          lastmodCounts.set(entry.lastmod, (lastmodCounts.get(entry.lastmod) ?? 0) + 1);
        }
        addMatched(matched, entry, prefixes);
      }
      return;
    }
  }
}

/**
 * 同時に 1 本だけ通す順番（来た順）。サイトマップのファイル 1 つの Rust での読み取りの結果（同じホストの URL
 * 5 万件まで）を数え終えるまで持つ量を、取得の仕事どうしで 1 本分に抑える。抑えるのは Rust で読んだ結果だけで、
 * 順番を待つ間の取ったバイト列は、待っている仕事がそれぞれ持つ。取得の仕事は断らずに順番を待つ（待つ時間は、
 * 取りにいく時間の合計の 2 分に数える）。
 * プレビューは別の門（feeds/preview.ts。待たずに preview_busy）を使い、取得の仕事に待たされない
 */
class Turn {
  #busy = false;
  readonly #waiters: (() => void)[] = [];

  /**
   * 順番が来たら、離す関数を返す。signal が中断されたら、待つのをやめて列から外れ、signal.reason を投げる（順番は
   * 受け取らない）
   */
  acquire(signal?: AbortSignal): Promise<() => void> {
    signal?.throwIfAborted();
    if (!this.#busy) {
      this.#busy = true;
      return Promise.resolve(this.#releaser());
    }
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        const index = this.#waiters.indexOf(waiter);
        if (index === -1) return;
        this.#waiters.splice(index, 1);
        reject(signal?.reason);
      };
      const waiter = () => {
        signal?.removeEventListener("abort", onAbort);
        resolve(this.#releaser());
      };
      this.#waiters.push(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  /** 1 回だけ働く、離す関数。待っている次の仕事に順番を渡し、いなければ空ける */
  #releaser(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.#waiters.shift();
      if (next) next();
      else this.#busy = false;
    };
  }
}

const readingTurn = new Turn();

/**
 * 区切りに合う URL を足す。長すぎる URL と、サイトの最初のページは記事にしないので足さない。区切りそのもの
 * （`/inside/`）は、正規化すると末尾の `/` が外れるので区切りに合わない（決定の 3）
 * @throws PageFeedFetchError 区切りに合う URL が上限を超えた（sitemap_too_large）
 */
function addMatched(
  matched: Map<string, MatchedUrl>,
  entry: { url: string; lastmod: number | null },
  prefixes: readonly string[],
): void {
  if ([...entry.url].length > MAX_CANDIDATE_URL_CHARS) return;
  const guid = normalizeSourceUrl(entry.url);
  if (guid === null || !matchesSitemapPrefixes(guid, prefixes)) return;
  const known = matched.get(guid);
  if (known) {
    if (entry.lastmod !== null && (known.lastmod === null || entry.lastmod > known.lastmod)) {
      known.lastmod = entry.lastmod;
    }
    return;
  }
  if (matched.size >= MAX_MATCHED) {
    throw new PageFeedFetchError(
      "sitemap_too_large",
      `more than ${MAX_MATCHED} URLs in the sitemap match the prefixes`,
    );
  }
  matched.set(guid, { guid, url: entry.url, lastmod: entry.lastmod, position: matched.size });
}
