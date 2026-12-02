import { SITEMAP_HOLDS_BEFORE_ACCEPT, startSitemapAcceptance } from "../db/feeds";
import { insertPageArticleCandidates, MAX_CANDIDATE_URL_CHARS } from "../db/page-article-queue";
import type { Feed } from "../db/schema";
import {
  findUnseenSitemapUrls,
  insertQueuedSitemapSeen,
  insertSitemapSeen,
  isSitemapAccepting,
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
  type SitemapPending,
  sitemapRoots,
} from "../fetcher/sitemap";
import type { Platform } from "../platform";
import { FIXED_VALUES } from "../platform/config-values";
import { normalizeSourceUrl } from "../translation/source-url";
import { PageFeedFetchError, toPageFeedError } from "./fetch-page-feed";
import { enqueuePageArticles } from "./page-articles";

/*
 * サイトマップの方式のフィードの取得（docs/decisions/page-feed-sitemaps.md の 2、4〜7、10〜12）。ふつうのフィードと
 * 同じ取得の仕事（fetch-feed.ts）が、サイトマップの方式のフィードのときに呼ぶ。サイトマップを上限の中で最後まで
 * 読み、区切りに合う URL のうち見た記録にないものを、新しい記事の候補にする。基準がなければ、記事を取り込まずに
 * 基準を作る。取得の記録（成功と失敗）は、呼ぶ側がふつうのフィードと同じく書く。
 *
 * 一覧のページは取らない（名前は購読したときに決め、記事のページの仕事がタイトルを記事のページから取る。決定の 12）。
 * 待ちの行には一覧のタイトルと日付を書かない。
 */

/** 取りにいく時間の合計（同じホストへの順番を待つ時間を含めない。決定の 4） */
const FETCH_BUDGET_MS = FIXED_VALUES.sitemapFetchMinutes.value * 60_000;

/** 順番待ちを含めた 1 回の取得の打ち切り（決定の 4） */
const CUTOFF_MS = FIXED_VALUES.sitemapFetchCutoffMinutes.value * 60_000;

/** 区切りに合う URL の数の上限（重なりを除く。決定の 4） */
const MAX_MATCHED = FIXED_VALUES.sitemapMatchedUrlsCount.value;

/** 新しい記事の候補が区切りに合う URL のこの割合以上を占めたら、大きく増えた回とみなす（決定の 7） */
const CHANGE_RATIO = FIXED_VALUES.sitemapChangeRatio.value;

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
       * この回に、大きく増えた新しい URL を、待ちの行を入れずにすべて見た記録に書いて受け入れた（決定の 7）。
       * 後から始めた回が先に取得の記録を書いていても、受け入れている途中の印を消す
       */
      accepted: boolean;
    }
  /**
   * 保存容量で、基準を作る回か大きな変化を受け入れる回の見た記録を書ききれなかった。印を付けず（受け入れる回は
   * 受け入れている途中の印を残し）、次の取得で残りを入れる
   */
  | { status: "storage-full" }
  /**
   * 読んだあとで、並んだ別の回が状態を進めていたので、この回は何も書かずに終える。
   *
   * ふつうの回が待ちの行を入れようとしたが、別の回が受け入れている途中の印を付けていた（入れる文が断った）とき。
   * 受け入れは印を付けた回が進め、その回が落ちていても、印を見た次の回が続ける。この回の記録（失敗も成功も）は
   * 書かない（成功を書くと、この回が読んだ古い状態で取得の時刻と間隔を進めてしまう）。
   *
   * 大きな変化を受け入れようとしたが、読んだあとで別の回が保留の回数を 0 に戻していた（受け入れている途中の印を
   * 付けられなかった）とき。0 に戻したのは、保留しなかったほかの回の取得の記録か、記録できなかった
   * 受け入れの回（より新しい回が記録を書いている）か、片付けで、どれも取得の予定は止まらないので、この回の記録（失敗も成功も）は書かない
   */
  | { status: "superseded" };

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
 * - 基準がない（購読して最初の取得）：待ちの行は入れず、区切りに合う URL をすべて見た記録にする（決定の 6）。全件を
 *   書けたときだけ baseline を返し、呼ぶ側が基準の印を書く。途中で落ちても、次の取得が残りを入れ、全件がそろった
 *   回に印を付ける
 * - 基準がある：新しい記事の候補を `lastmod` の新しい順（なければサイトマップの順）に、1 回の上限まで待ちの行に
 *   入れる。入れた文と同じ文で、トリガーが見た記録に足す。記事か待ちの行がすでにあるものは、見た記録にだけ足す。
 *   残りは見た記録に足さず、次の回に入れる（決定の 5）。待ちの行には、この取得が始めに読んだ前回の成功時刻を
 *   書き、記事にしたときにベルで判定する（決定の 10）
 * - 基準があり、新しい記事の候補が 1 回の上限を超え、かつ区切りに合う URL の半分以上を占める回（大きく増えた回）は、
 *   何も変えずに保留する（page_layout_changed。呼ぶ側が、取得の失敗の記録と同じ文で保留の回数を 1 足す。並んだ回が重なっても 2 で止める）。
 *   2 回続けて保留したあとの回で、まだ大きく増えていれば、基準を作る回と同じく、新しい記事の候補をすべて見た記録に
 *   し、待ちの行は入れない（決定の 7。待ちの行がないのでベルの判定もしない。決定の 10）。書く前に受け入れている
 *   途中の印を付け（startSitemapAcceptance）、印がある回は、残りの数によらず受け入れを続ける。保留の回数は、
 *   最後まで読めて保留しなかった回の取得の記録が 0 に戻す
 *
 * @throws PageFeedFetchError サイトマップが読めない（sitemap_unreadable）、上限を超えた（sitemap_too_large。見た
 *   記録が上限を超えるときも）、区切りに合う URL がない（no_articles）、一時的に取れない（今の理由のコード）、
 *   大きく増えた回を保留した（page_layout_changed。pageHold を持つ）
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
  >,
  startedAt: Date,
): Promise<SitemapFeedReadResult> {
  const { db } = platform;
  const prefixes = feed.sitemapPrefixes;
  if (prefixes === null) throw new Error(`not a sitemap feed: ${feed.id}`);
  const matched = await readMatchedUrls(platform, feed.url, prefixes);
  // 区切りに合う URL が 0 件なら失敗にし、印を付けない（決定の 6）。読めなかった回と同じく、保留の回数も変えない
  // （0 に戻さない。決定の 4、7。失敗の記録は保留を渡さないので回数に触れない）
  if (matched.size === 0) {
    throw new PageFeedFetchError("no_articles", "no URL in the sitemap matches the prefixes");
  }
  const guids = [...matched.keys()];
  const { unseen, seenCount } = await findUnseenSitemapUrls(db, { feedId: feed.id, guids });
  // 見た記録が上限を超える回は、何も変えない（決定の 5。足す文の中でも確かめる）。保留の回数も 0 に戻さない
  // （決定の 4、7。sitemap_too_large の回は、ほかの上限を超えた回と同じく読めなかった回として扱う）
  if (seenCount + unseen.size > MAX_SITEMAP_SEEN) {
    throw seenTooLarge();
  }

  if (feed.sitemapBaselineAt === null) {
    return rememberAll(db, feed.id, unseen, guids, { baseline: true, accepted: false });
  }

  const limit = platform.configValues.pageFeedNewPerFetchCount;
  // 大きく増えた回（決定の 7）。ちょうど 1 回の上限なら大きくない。ちょうど半分なら大きい
  const large = unseen.size > limit && unseen.size >= matched.size * CHANGE_RATIO;
  // 前の回が受け入れ始めて、書ききれずに終わった（受け入れている途中の印）
  const accepting = feed.pageHoldCount > SITEMAP_HOLDS_BEFORE_ACCEPT;
  if (large || accepting) {
    // 続けて保留した回数が上限に届くまでは保留する（受け入れている途中の印がある回は、上限を超えている）
    if (feed.pageHoldCount < SITEMAP_HOLDS_BEFORE_ACCEPT) {
      throw new PageFeedFetchError(
        "page_layout_changed",
        `${unseen.size} of ${matched.size} URLs in the sitemap are new`,
        undefined,
        { sitemap: true },
      );
    }
    // 読んだときの回数が、まだ上限に届いたままのときだけ受け入れる。間に保留しなかった回（か片付け）が 0 に戻して
    // いたら、この回が読んだ回数は古いので、見た記録を書かずに終える（次の回が今の回数で決め直す）
    if (!(await startSitemapAcceptance(db, feed.id))) return { status: "superseded" };
    return rememberAll(db, feed.id, unseen, guids, { baseline: false, accepted: true });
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
  // 始めに読んだ保留の回数が古く、並んだ受け入れの回が印を付けていたら、入れる文が 1 行も入れない。この回は受け入れ
  // を追い越さないよう、見た記録にも足さずに終える（決定の 7）。印のあとに入れた行はない（文の中で確かめた）ので、
  // 1 行でも入れた回は、印より先に入れた回としてふつうに進める
  if (inserted === 0 && batch.length > 0 && (await isSitemapAccepting(db, feed.id))) {
    return { status: "superseded" };
  }
  const batchGuids = batch.map((candidate) => candidate.guid);
  await insertQueuedSitemapSeen(db, { feedId: feed.id, guids: batchGuids });
  if (inserted > 0) await enqueuePageArticles(platform, feed.id);
  // 確かめたあとで別の取得が見た記録を足し、書く文の中の確かめ（sitemapSeenRoom）で断られた。その回は上限を超える
  // 回として失敗にする。断られた文は 1 行も書いていないが、その回の前の文が書いた分（待ちの行と、組の見た記録）は
  // 残りうる。残った行は記事か待ちの行と組なので、次の回はそれを見た記録の分として数え、落ち着く。別の取得が書いた
  // 行は、その取得のもの
  const left = await findUnseenSitemapUrls(db, { feedId: feed.id, guids: batchGuids });
  if (left.unseen.size > 0 && left.seenCount + left.unseen.size > MAX_SITEMAP_SEEN) {
    throw seenTooLarge();
  }
  return {
    status: "fetched",
    inserted,
    leftover: candidates.length > batch.length,
    baseline: false,
    accepted: false,
  };
}

/**
 * 区切りに合う URL のうち見た記録にないもの（unseen）を、待ちの行を入れずにすべて見た記録にする（基準を作る回と、
 * 大きく増えた新しい URL を受け入れる回。決定の 6、7）。全件を書けたかは、書いたあとに読み直して確かめる。
 * 途中で落ちても、書いた分は残り、次の回が残りを入れる
 */
async function rememberAll(
  db: Platform["db"],
  feedId: string,
  unseen: ReadonlySet<string>,
  guids: readonly string[],
  kind: { baseline: boolean; accepted: boolean },
): Promise<SitemapFeedReadResult> {
  await insertSitemapSeen(db, { feedId, guids: [...unseen] });
  const left = await findUnseenSitemapUrls(db, { feedId, guids });
  if (left.unseen.size === 0) return { status: "fetched", inserted: 0, leftover: false, ...kind };
  // 間に別の取得が見た記録を足して上限に届き、書く文が断った。前の文（1,000 行ずつ）が書いた分は残るが、印は
  // 付けない（受け入れる回は、受け入れている途中の印を残す）ので、次の回が数え直して落ち着く
  if (left.seenCount + left.unseen.size > MAX_SITEMAP_SEEN) throw seenTooLarge();
  return { status: "storage-full" };
}

function seenTooLarge(): PageFeedFetchError {
  return new PageFeedFetchError(
    "sitemap_too_large",
    `the feed would remember more than ${MAX_SITEMAP_SEEN} URLs of the sitemap`,
  );
}

/**
 * サイトマップを、決定の 4 の上限の中で最後まで読み、区切りに合う URL を正規化した URL ごとに返す。最後まで読めない
 * 回は、例外で知らせる（その回は何も変えない）。読んだファイルの中身は、次のファイルを読む前に手放す
 */
async function readMatchedUrls(
  platform: Pick<Platform, "fetch" | "now" | "pageFeed">,
  listUrl: string,
  prefixes: readonly string[],
): Promise<Map<string, MatchedUrl>> {
  const listHost = new URL(listUrl).hostname;
  // 順番待ちを含めた打ち切り。robots.txt とファイルの順番を待つ間に来たら、取りにいかずに時間切れにする
  const cutoff = AbortSignal.timeout(CUTOFF_MS);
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
  // 取りにいった時間の合計（同じホストの順番が来てから、読み終えるまで。platform.now で数える）。Rust で読む段の
  // 順番（readingTurn）を待つ時間も、この中に入るので 2 分に数える
  let spentMs = 0;
  for (let next = files.next(); next !== undefined; next = files.next()) {
    const remaining = FETCH_BUDGET_MS - spentMs;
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
      if (turnAt !== null) spentMs += Math.max(0, platform.now().getTime() - turnAt);
      // 読み終えた時点で 2 分を超えていれば、その回は使わない（最後のファイルでも。ちょうど 2 分は使う）
      if (spentMs > FETCH_BUDGET_MS) throw timeLimitReached();
      countFile(files, next, result, matched, prefixes);
    } catch (error) {
      if (error instanceof ReadingTurnTimeout) throw timeLimitReached();
      throw error;
    } finally {
      release?.();
    }
  }
  return matched;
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
