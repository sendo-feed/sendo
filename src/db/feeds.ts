import { and, asc, eq, exists, inArray, isNotNull, isNull, lt, lte, or, sql } from "drizzle-orm";
import { FIXED_VALUES } from "../platform/config-values";
import type { Database } from ".";
import { chunked } from "./chunk";
import { type Feed, type FeedErrorCode, feeds, type NewFeed, subscriptions } from "./schema";

/*
 * フィードは全員で共有する。誰がどのフォルダで購読しているかは subscriptions.ts。
 */

/**
 * サイトマップの方式のフィードで、この回数続けて保留したら、次の回は受け入れる（docs/decisions/page-feed-sitemaps.md
 * の 7）。続けて保留した回数（page_hold_count）がこれを超えた値は、受け入れている途中の印（startSitemapAcceptance）
 */
export const SITEMAP_HOLDS_BEFORE_ACCEPT = FIXED_VALUES.sitemapHoldsBeforeAcceptCount.value;

/** ふつうのフィード（Discord のフィードと、記事の一覧のページから作るフィードを除く）を URL で引く */
export async function findFeedByUrl(db: Database, url: string): Promise<Feed | undefined> {
  return db
    .select()
    .from(feeds)
    .where(and(eq(feeds.url, url), isNull(feeds.discordCursor), isNull(feeds.pageKey)))
    .get();
}

/** 記事の一覧のページから作るフィード（カードの方式）を、鍵（normalizePageFeedUrl）で引く */
export async function findPageFeedByKey(db: Database, pageKey: string): Promise<Feed | undefined> {
  return db
    .select()
    .from(feeds)
    .where(and(eq(feeds.pageKey, pageKey), isNull(feeds.sitemapPrefixes)))
    .get();
}

/**
 * サイトマップの方式のフィードを、一覧のページの鍵と区切りの集まり（feeds/sitemap-prefixes.ts の
 * canonicalSitemapPrefixes で整えたもの）の組で引く（docs/decisions/page-feed-sitemaps.md の 1）
 */
export async function findSitemapFeedByKey(
  db: Database,
  input: { pageKey: string; sitemapPrefixes: readonly string[] },
): Promise<Feed | undefined> {
  return db
    .select()
    .from(feeds)
    .where(
      and(eq(feeds.pageKey, input.pageKey), eq(feeds.sitemapPrefixes, [...input.sitemapPrefixes])),
    )
    .get();
}

/**
 * サイトマップの方式のフィードを登録する（docs/decisions/page-feed-sitemaps.md の 1）。一覧のページの鍵と区切りの
 * 集まりの組が同じフィードがすでにあれば、それを返す。2 つの登録が同時に来ても、組の一意制約で 1 件にまとまる
 */
export async function insertSitemapFeed(
  db: Database,
  input: {
    id: string;
    url: string;
    pageKey: string;
    sitemapPrefixes: readonly string[];
    title: string | null;
    now: Date;
  },
): Promise<{ feed: Feed; created: boolean }> {
  const inserted = await db
    .insert(feeds)
    .values({
      id: input.id,
      url: input.url,
      pageKey: input.pageKey,
      sitemapPrefixes: [...input.sitemapPrefixes],
      title: input.title,
      siteUrl: input.url,
      nextFetchAt: input.now,
      createdAt: input.now,
    })
    .onConflictDoNothing()
    .returning()
    .get();
  if (inserted) return { feed: inserted, created: true };

  const existing = await findSitemapFeedByKey(db, input);
  if (!existing) throw new Error(`sitemap feed disappeared while inserting: ${input.pageKey}`);
  return { feed: existing, created: false };
}

/** サイトマップの方式のフィードか（記事のページの仕事が、記事に「フィードに載っている」印を付けるかを決める） */
export async function isSitemapFeed(db: Database, id: string): Promise<boolean> {
  const row = await db
    .select({ id: feeds.id })
    .from(feeds)
    .where(and(eq(feeds.id, id), isNotNull(feeds.sitemapPrefixes)))
    .get();
  return row !== undefined;
}

/**
 * 記事の一覧のページから作るフィードを登録する（docs/decisions/page-feed-discovery.md の 1）。同じ鍵のフィードが
 * すでにあれば、それを返す。2 つの登録が同時に来ても、鍵の一意制約で 1 件にまとまる。
 */
export async function insertPageFeed(
  db: Database,
  input: { id: string; url: string; pageKey: string; title: string | null; now: Date },
): Promise<{ feed: Feed; created: boolean }> {
  const inserted = await db
    .insert(feeds)
    .values({
      id: input.id,
      url: input.url,
      pageKey: input.pageKey,
      title: input.title,
      siteUrl: input.url,
      nextFetchAt: input.now,
      createdAt: input.now,
    })
    .onConflictDoNothing()
    .returning()
    .get();
  if (inserted) return { feed: inserted, created: true };

  const existing = await findPageFeedByKey(db, input.pageKey);
  if (!existing) throw new Error(`page feed disappeared while inserting: ${input.pageKey}`);
  return { feed: existing, created: false };
}

export async function getFeed(db: Database, id: string): Promise<Feed | undefined> {
  return db.select().from(feeds).where(eq(feeds.id, id)).get();
}

/** URL を使う公開購読の入口から、Discord のフィードを引けないようにする */
export async function getPublicFeed(db: Database, id: string): Promise<Feed | undefined> {
  return db
    .select()
    .from(feeds)
    .where(and(eq(feeds.id, id), isNull(feeds.discordCursor)))
    .get();
}

/**
 * フィードを登録する。同じ URL がすでにあれば、それを返す。
 * 2つの登録が同時に来ても、URL の一意制約で1件にまとまる。
 */
export async function insertFeed(
  db: Database,
  input: { id: string; url: string; now: Date; title?: string | null },
): Promise<{ feed: Feed; created: boolean }> {
  const inserted = await db
    .insert(feeds)
    .values({
      id: input.id,
      url: input.url,
      title: input.title ?? null,
      nextFetchAt: input.now,
      createdAt: input.now,
    })
    .onConflictDoNothing()
    .returning()
    .get();
  if (inserted) return { feed: inserted, created: true };

  const existing = await findFeedByUrl(db, input.url);
  if (!existing) throw new Error(`feed disappeared while inserting: ${input.url}`);
  return { feed: existing, created: false };
}

/**
 * フィードをまとめて登録する。同じ URL がすでにあれば飛ばす。
 * @returns 新しく登録したフィードの ID
 */
export async function insertFeeds(db: Database, rows: readonly NewFeed[]): Promise<string[]> {
  const created: string[] = [];
  for (const chunk of chunked(rows, feeds)) {
    const result = await db
      .insert(feeds)
      .values(chunk)
      .onConflictDoNothing()
      .returning({ id: feeds.id })
      .all();
    created.push(...result.map((row) => row.id));
  }
  return created;
}

/** URL からフィードの ID を引く表。ないものは含まない */
export async function findFeedIdsByUrls(
  db: Database,
  urls: readonly string[],
): Promise<Map<string, string>> {
  const ids = new Map<string, string>();
  for (const chunk of chunked([...new Set(urls)], null)) {
    const rows = await db
      .select({ id: feeds.id, url: feeds.url })
      .from(feeds)
      .where(and(inArray(feeds.url, chunk), isNull(feeds.discordCursor), isNull(feeds.pageKey)))
      .all();
    for (const row of rows) ids.set(row.url, row.id);
  }
  return ids;
}

/** 一度に借りられるフィードの数の上限 */
export const MAX_LEASE = 90;

/**
 * 取得の時期が来たフィードを選び、次の取得の時刻を先に進めて「借りる」。
 * 同じフィードが、取得の終わる前に何度もキューへ積まれるのを防ぐ。
 */
export async function leaseDueFeeds(
  db: Database,
  input: { now: Date; leaseUntil: Date; limit: number },
): Promise<string[]> {
  // 1 つの文の変数は MAX_BOUND_PARAMETERS（db/chunk.ts）まで。IN 句と更新値の分を残して上限を設ける
  if (input.limit < 1 || input.limit > MAX_LEASE) {
    throw new RangeError(`limit must be between 1 and ${MAX_LEASE}`);
  }
  // 購読している人がいないフィードは取得しない（docs/decisions/accounts.md）
  const subscribed = exists(
    db
      .select({ one: sql`1` })
      .from(subscriptions)
      .where(and(eq(subscriptions.feedId, feeds.id), isNull(subscriptions.deletedAt))),
  );
  const due = await db
    .select({ id: feeds.id })
    .from(feeds)
    .where(and(isNull(feeds.discordCursor), lte(feeds.nextFetchAt, input.now), subscribed))
    .orderBy(asc(feeds.nextFetchAt))
    .limit(input.limit)
    .all();
  if (due.length === 0) return [];

  const ids = due.map(({ id }) => id);
  const leased = await db
    .update(feeds)
    .set({ nextFetchAt: input.leaseUntil })
    .where(and(inArray(feeds.id, ids), lte(feeds.nextFetchAt, input.now), subscribed))
    .returning({ id: feeds.id })
    .all();
  const leasedIds = new Set(leased.map(({ id }) => id));
  return ids.filter((id) => leasedIds.has(id));
}

type FetchTarget = Pick<Feed, "id" | "lastFetchedAt" | "discordConnectionId" | "discordCursor">;

function fetchedBefore(now: Date) {
  return or(isNull(feeds.lastFetchedAt), lt(feeds.lastFetchedAt, now));
}

export async function recordFetchSuccess(
  db: Database,
  id: string,
  input: {
    now: Date;
    nextFetchAt: Date;
    /** 決め直した取得の間隔（docs/decisions/jobs.md の 7、11）。次の取得までの長さ */
    fetchIntervalMs: number;
    etag?: string | null;
    lastModified?: string | null;
    discord?: {
      cursor: string;
      connectionId: string;
      previousCursor: string;
      previousFetchedAt: Date | null;
    };
    /**
     * Discord のサーバーのアイコン（docs/decisions/discord.md の 7）。undefined なら変えない。
     * iconCheckedAt（discord.com を探した時刻）は進めない
     */
    iconUrl?: string | undefined;
    title?: string | null;
    siteUrl?: string | null;
    /**
     * 記事の一覧のページから作るフィードで、一覧を受け入れた（docs/decisions/page-feed-discovery.md の 9）。
     * 保留中の集まりを消し、続けて保留した回数を 0 に戻し、受け入れた時刻を now にする。baseline を渡せば
     * 基準の集まりを書き換え、省けば今のままにする（変わっていない一覧の 304）
     */
    pageLayout?: { baseline?: Uint8Array };
    /**
     * サイトマップの方式のフィードの、最後まで読めた回（docs/decisions/page-feed-sitemaps.md の 6、7）。保留しなかった
     * 回なので、続けて保留した回数を 0 に戻す（ふつうの回は、受け入れている途中の印を残す）。baseline：区切りに合う URL をすべて見た記録に書けた。基準ができた
     * 印がなければ、now を書く。accepted：大きく増えた新しい URL を、すべて見た記録に書いて受け入れた
     */
    sitemap?: { baseline: boolean; accepted: boolean };
  },
): Promise<Pick<Feed, "id" | "siteUrl" | "iconUrl" | "iconCheckedAt"> | undefined> {
  const sameConnection = input.discord && eq(feeds.discordConnectionId, input.discord.connectionId);
  // 直列に動く Discord の取得では、時計の順序ではなく、読み取った取得位置と記録を確かめる。
  const current = input.discord
    ? and(
        sameConnection,
        eq(feeds.discordCursor, input.discord.previousCursor),
        sql`${feeds.lastFetchedAt} IS ${input.discord.previousFetchedAt?.getTime() ?? null}`,
      )
    : fetchedBefore(input.now);
  const recorded = await db
    .update(feeds)
    .set({
      ...(input.etag !== undefined && { etag: input.etag }),
      ...(input.lastModified !== undefined && { lastModified: input.lastModified }),
      lastFetchedAt: input.now,
      lastSuccessfulFetchAt: input.now,
      nextFetchAt: input.nextFetchAt,
      discordRetryAt: null,
      fetchIntervalMs: input.fetchIntervalMs,
      errorCount: 0,
      lastError: null,
      lastErrorCode: null,
      failureStartedAt: null,
      fetchStalled: false,
      relocationCandidate: null,
      ...(input.discord && {
        discordCursor: sql`case when
          (length(${input.discord.cursor}), ${input.discord.cursor}) >
          (length(${feeds.discordCursor}), ${feeds.discordCursor})
          then ${input.discord.cursor} else ${feeds.discordCursor} end`,
      }),
      ...(input.title !== undefined && { title: input.title }),
      ...(input.siteUrl !== undefined && { siteUrl: input.siteUrl }),
      ...(input.iconUrl !== undefined && { iconUrl: input.iconUrl }),
      ...(input.pageLayout && {
        ...(input.pageLayout.baseline !== undefined && { pageBaseline: input.pageLayout.baseline }),
        pagePending: null,
        pageHoldCount: 0,
        pageAcceptedAt: input.now,
      }),
      ...(input.sitemap && {
        // 受け入れの回（と、すべてを見た記録にする基準を作る回）は 0 に戻す。ふつうの回は、並んだ受け入れの回が
        // 付けた受け入れている途中の印（上限を超えた値。startSitemapAcceptance）を残し、ほかは 0 に戻す。取得の
        // 仕事はフィードごとに直列ではないので、受け入れの回が印を付けて書ききれずに終わったあとで、ふつうの回が
        // 成功を記録することがある。印を消すと、次の回は残りの数で決め直し、古い URL を待ちの行に入れてしまう
        pageHoldCount:
          input.sitemap.baseline || input.sitemap.accepted
            ? 0
            : sql`case when ${feeds.pageHoldCount} > ${SITEMAP_HOLDS_BEFORE_ACCEPT}
                then ${feeds.pageHoldCount} else 0 end`,
        ...(input.sitemap.baseline && {
          sitemapBaselineAt: sql`coalesce(${feeds.sitemapBaselineAt}, ${input.now.getTime()})`,
        }),
      }),
    })
    .where(and(eq(feeds.id, id), current))
    .returning({
      id: feeds.id,
      siteUrl: feeds.siteUrl,
      iconUrl: feeds.iconUrl,
      iconCheckedAt: feeds.iconCheckedAt,
    })
    .get();
  if (!recorded) {
    // 後から始めた試行が先に記録されていても、全件を書けた基準の印は残す（docs/decisions/page-feed-sitemaps.md の 6）
    if (input.sitemap?.baseline) {
      await db
        .update(feeds)
        .set({
          sitemapBaselineAt: sql`coalesce(${feeds.sitemapBaselineAt}, ${input.now.getTime()})`,
        })
        .where(and(eq(feeds.id, id), isNotNull(feeds.sitemapPrefixes)));
    }
    // 同じく、すべてを見た記録に書けた受け入れの回は、受け入れている途中の印（続けて保留した回数の上限を超えた
    // 値。startSitemapAcceptance）を消す。後から始めた回が保留しなかった回なら、回数はすでに 0
    if (input.sitemap?.accepted) {
      await db
        .update(feeds)
        .set({ pageHoldCount: 0 })
        .where(
          and(
            eq(feeds.id, id),
            isNotNull(feeds.sitemapPrefixes),
            sql`${feeds.pageHoldCount} > ${SITEMAP_HOLDS_BEFORE_ACCEPT}`,
          ),
        );
    }
    // 後から始めた試行が先に記録されていても、この成功の時刻は残す。
    await db
      .update(feeds)
      .set({ lastSuccessfulFetchAt: input.now })
      .where(
        and(
          eq(feeds.id, id),
          sameConnection,
          or(isNull(feeds.lastSuccessfulFetchAt), lt(feeds.lastSuccessfulFetchAt, input.now)),
        ),
      );
  }
  return recorded;
}

/**
 * アイコンを探した結果を記録する（docs/decisions/images.md の 8）。見つからなければ null。
 * アイコンが変わると、購読の変更番号はトリガーが進める（migrations/0016_feed_icon_trigger.sql）
 */
export async function recordFeedIcon(
  db: Database,
  id: string,
  input: { iconUrl: string | null; now: Date },
): Promise<void> {
  await db
    .update(feeds)
    .set({ iconUrl: input.iconUrl, iconCheckedAt: input.now })
    .where(eq(feeds.id, id));
}

/**
 * Discord のフィードで、サーバーにアイコンがないときに discord.com を探した結果を記録する
 * （docs/decisions/discord.md の 7）。探し始めたときのアイコン（expected）が変わっておらず、最後に記録した
 * 取得がこの取得（fetchedAt）で、同じ接続のときだけ記録する（同じ文の中で確かめる）。探している間に、
 * 後から始めた取得がサーバーのアイコンを記録していたら、同じ値を書き直しただけでも、そちらを残す。
 * アイコンが変わると、購読の変更番号はトリガーが進める
 * @returns 記録したか
 */
export async function recordDiscordSiteIcon(
  db: Database,
  id: string,
  input: {
    connectionId: string;
    expected: string | null;
    iconUrl: string | null;
    /** この取得を始めた時刻。取得の記録（recordFetchSuccess）の now と同じ */
    fetchedAt: Date;
  },
): Promise<boolean> {
  const recorded = await db
    .update(feeds)
    .set({ iconUrl: input.iconUrl, iconCheckedAt: input.fetchedAt })
    .where(
      and(
        eq(feeds.id, id),
        eq(feeds.discordConnectionId, input.connectionId),
        eq(feeds.lastFetchedAt, input.fetchedAt),
        input.expected === null ? isNull(feeds.iconUrl) : eq(feeds.iconUrl, input.expected),
      ),
    )
    .returning({ id: feeds.id })
    .get();
  return recorded !== undefined;
}

export async function recordFetchFailure(
  db: Database,
  feed: FetchTarget,
  input: {
    now: Date;
    nextFetchAt: Date;
    discordRetryAt: Date | null;
    errorCount: number;
    error: string;
    errorCode: FeedErrorCode;
    failureStartedAt: Date | null;
    fetchStalled: boolean;
    relocationCandidate?: Feed["relocationCandidate"] | undefined;
    /**
     * 取り込みを保留した。基準の集まり、受け入れた時刻、基準の印、条件付き GET の記録は変えない
     * - pending：記事の一覧のページから作るフィード（docs/decisions/page-feed-discovery.md の 9）。今回の集まりを
     *   保留中の集まりにし、続けて保留した回数を 1 増やす
     * - sitemap：サイトマップの方式のフィード（docs/decisions/page-feed-sitemaps.md の 7）。続けて保留した回数を
     *   1 増やすが、上限（SITEMAP_HOLDS_BEFORE_ACCEPT）で止め、上限以上の値は変えない。同じ値を読んで並んだ
     *   2 本の保留が、読み直したあとで重ねて足し、受け入れている途中の印（上限を超えた値）を付けないため。印を
     *   付けるのは startSitemapAcceptance だけ
     */
    pageHold?: { pending: Uint8Array } | { sitemap: true } | undefined;
  },
): Promise<boolean> {
  const previous = feed.lastFetchedAt?.getTime() ?? null;
  const updated = await db
    .update(feeds)
    .set({
      lastFetchedAt: input.now,
      nextFetchAt: input.nextFetchAt,
      discordRetryAt: input.discordRetryAt,
      errorCount: input.errorCount,
      lastError: input.error,
      lastErrorCode: input.errorCode,
      failureStartedAt: input.failureStartedAt,
      fetchStalled: input.fetchStalled,
      ...(input.relocationCandidate !== undefined && {
        relocationCandidate: input.relocationCandidate,
      }),
      ...(input.pageHold &&
        ("pending" in input.pageHold
          ? { pagePending: input.pageHold.pending, pageHoldCount: sql`${feeds.pageHoldCount} + 1` }
          : {
              pageHoldCount: sql`case when ${feeds.pageHoldCount} >= ${SITEMAP_HOLDS_BEFORE_ACCEPT}
                then ${feeds.pageHoldCount} else ${feeds.pageHoldCount} + 1 end`,
            })),
    })
    // 失敗回数と次の間隔は、呼び出し元が読んだ結果がまだ最新のときだけ書く
    .where(
      and(
        eq(feeds.id, feed.id),
        feed.discordCursor === null
          ? fetchedBefore(input.now)
          : eq(feeds.discordCursor, feed.discordCursor),
        sql`${feeds.discordConnectionId} IS ${feed.discordConnectionId}`,
        sql`${feeds.lastFetchedAt} IS ${previous}`,
      ),
    )
    .returning({ id: feeds.id })
    .get();
  return updated !== undefined;
}

/**
 * サイトマップの方式のフィードで、続けて保留した回数の上限に届いたあとの回が、大きく増えた新しい URL を受け入れ
 * 始める（docs/decisions/page-feed-sitemaps.md の 7）。見た記録を書く前に、回数を上限を超えた値（受け入れている
 * 途中の印）にする。見た記録を書く途中で落ちるか、保存容量で書ききれなかったときも、次の回は残りの数によらず
 * 受け入れを続ける（残りが少なく見えても、古い記事を待ちの行に入れない）。すべてを書けた回の取得の記録が 0 に戻す。
 * 印は対象の行の ID で付け、回数が上限に届いていることを同じ文で確かめる（間に保留しなかった回が 0 に戻していたら
 * 付けない）
 * @returns 印を付けたか（すでに印があった行にも付け直す）
 */
export async function startSitemapAcceptance(db: Database, feedId: string): Promise<boolean> {
  const marked = await db
    .update(feeds)
    .set({ pageHoldCount: SITEMAP_HOLDS_BEFORE_ACCEPT + 1 })
    .where(
      and(
        eq(feeds.id, feedId),
        isNotNull(feeds.sitemapPrefixes),
        sql`${feeds.pageHoldCount} >= ${SITEMAP_HOLDS_BEFORE_ACCEPT}`,
      ),
    )
    .returning({ id: feeds.id })
    .get();
  return marked !== undefined;
}
