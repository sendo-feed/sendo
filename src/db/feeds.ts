import {
  and,
  asc,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import type { SitemapFileValidator } from "../fetcher/sitemap";
import { type Database, getRow } from ".";
import { chunked } from "./chunk";
import { type Feed, type FeedErrorCode, feeds, type NewFeed, subscriptions } from "./schema";

/*
 * フィードは全員で共有する。誰がどのフォルダで購読しているかは subscriptions.ts。
 *
 * 記事の一覧のページから作るフィードは、行の page_key（一覧のページの URL を正規化した鍵。全員で共有）で見分ける
 * （docs/decisions/page-feed-discovery.md の 1）。サイトマップの方式のフィードは、page_key と整えた区切り
 * （sitemap_prefixes）の組で見分ける（docs/decisions/page-feed-sitemaps.md）。
 */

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
  input: SitemapFeedSeed,
): Promise<InsertedFeed>;
export async function insertSitemapFeed(
  db: Database,
  input: SitemapFeedSeed,
  onlyIf: SQL,
): Promise<InsertedFeed | null>;
export async function insertSitemapFeed(
  db: Database,
  input: SitemapFeedSeed,
  onlyIf?: SQL,
): Promise<InsertedFeed | null> {
  const inserted = await insertFeedRow(
    db,
    { ...input, siteUrl: input.url, sitemapPrefixes: [...input.sitemapPrefixes] },
    onlyIf,
  );
  if (inserted) return { feed: inserted, created: true };

  const existing = await findSitemapFeedByKey(db, input);
  if (existing) return { feed: existing, created: false };
  if (onlyIf !== undefined) return null;
  throw new Error(`sitemap feed disappeared while inserting: ${input.pageKey}`);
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
export async function insertPageFeed(db: Database, input: PageFeedSeed): Promise<InsertedFeed>;
export async function insertPageFeed(
  db: Database,
  input: PageFeedSeed,
  onlyIf: SQL,
): Promise<InsertedFeed | null>;
export async function insertPageFeed(
  db: Database,
  input: PageFeedSeed,
  onlyIf?: SQL,
): Promise<InsertedFeed | null> {
  const inserted = await insertFeedRow(db, { ...input, siteUrl: input.url }, onlyIf);
  if (inserted) return { feed: inserted, created: true };

  const existing = await findPageFeedByKey(db, input.pageKey);
  if (existing) return { feed: existing, created: false };
  if (onlyIf !== undefined) return null;
  throw new Error(`page feed disappeared while inserting: ${input.pageKey}`);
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
export async function insertFeed(db: Database, input: FeedSeed): Promise<InsertedFeed>;
export async function insertFeed(
  db: Database,
  input: FeedSeed,
  onlyIf: SQL,
): Promise<InsertedFeed | null>;
export async function insertFeed(
  db: Database,
  input: FeedSeed,
  onlyIf?: SQL,
): Promise<InsertedFeed | null> {
  const inserted = await insertFeedRow(db, input, onlyIf);
  if (inserted) return { feed: inserted, created: true };

  const existing = await findFeedByUrl(db, input.url);
  if (existing) return { feed: existing, created: false };
  if (onlyIf !== undefined) return null;
  throw new Error(`feed disappeared while inserting: ${input.url}`);
}

type FeedSeed = { id: string; url: string; now: Date; title?: string | null };
type PageFeedSeed = { id: string; url: string; pageKey: string; title: string | null; now: Date };
type SitemapFeedSeed = PageFeedSeed & { sitemapPrefixes: readonly string[] };
type InsertedFeed = { feed: Feed; created: boolean };

/**
 * フィードの行を 1 つ作る。onlyIf を渡したら、それが真のときだけ作る（同じ文の中で確かめる。購読の数の上限で断る購読の
 * ために、共有のフィードを作らないため。docs/decisions/subscriptions.md の 3）。一意制約にぶつかったら作らない
 * @returns 作った行。作らなかったら undefined
 */
async function insertFeedRow(
  db: Database,
  seed: FeedSeed & {
    pageKey?: string;
    siteUrl?: string;
    sitemapPrefixes?: string[];
  },
  onlyIf: SQL | undefined,
): Promise<Feed | undefined> {
  const now = seed.now.getTime();
  const sitemapPrefixes =
    seed.sitemapPrefixes === undefined ? null : JSON.stringify(seed.sitemapPrefixes);
  // 対象の列は書かない（どの一意制約にぶつかっても飛ばす）。insert ... select に on conflict を続けるには where が要る
  const row = await getRow<{ id: string }>(
    db,
    sql`insert into ${feeds} (id, url, page_key, sitemap_prefixes, title, site_url, next_fetch_at, created_at)
      select ${seed.id}, ${seed.url}, ${seed.pageKey ?? null}, ${sitemapPrefixes}, ${seed.title ?? null},
        ${seed.siteUrl ?? null}, ${now}, ${now}
      where ${onlyIf ?? sql`1`}
      on conflict do nothing
      returning id`,
  );
  return row && getFeed(db, row.id);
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

/**
 * 取り込みをフィードの予算で断った回（docs/decisions/retention.md の 4、8）。取得の時刻と次の取得の時刻だけを記録し、
 * ETag・配信元の更新時刻・Discord の取得位置・最後に成功した時刻と失敗の記録は変えない。予算を埋めたままのフィードが、
 * 借りの期限や Discord の定期の投入ですぐに取り直されないようにする。条件は recordFetchSuccess と同じで、取得を
 * 始めたあとにほかの取得が記録を書いていれば書かない
 *
 * @returns 書いたか
 */
export async function recordFetchDeferred(
  db: Database,
  id: string,
  input: {
    now: Date;
    nextFetchAt: Date;
    fetchIntervalMs: number;
    discord?: { connectionId: string; previousCursor: string; previousFetchedAt: Date | null };
  },
): Promise<boolean> {
  const current = input.discord
    ? and(
        eq(feeds.discordConnectionId, input.discord.connectionId),
        eq(feeds.discordCursor, input.discord.previousCursor),
        sql`${feeds.lastFetchedAt} IS ${input.discord.previousFetchedAt?.getTime() ?? null}`,
      )
    : fetchedBefore(input.now);
  const rows = await db
    .update(feeds)
    .set({
      lastFetchedAt: input.now,
      nextFetchAt: input.nextFetchAt,
      fetchIntervalMs: input.fetchIntervalMs,
    })
    .where(and(eq(feeds.id, id), current))
    .returning({ id: feeds.id })
    .all();
  return rows.length > 0;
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
     * サイトマップの方式のフィードの、保留にならなかった成功の回（docs/decisions/page-feed-sitemaps.md の 6、7）。
     * 保留の回数を 0 に戻し、受け入れている途中の印を消す。baseline なら、区切りに合う URL をすべて見た記録に
     * 書けた回で、基準ができた印がなければ now を書く。validators は条件付き GET の記録（決定の 8）で、undefined
     * なら今のまま、null なら消す。基準の印がない行（この回に基準を作るときを除く。片付けが印を消したあと）には
     * 書かず、消す。urlCount は今のサイトマップの件数（決定の 15）で、undefined なら今のまま。validators と同じく、
     * 基準の印がない行（この回に基準を作るときを除く）には書かず、消す
     */
    sitemap?: {
      baseline: boolean;
      validators?: SitemapFileValidator[] | null | undefined;
      urlCount?: number | undefined;
    };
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
        pageHoldCount: 0,
        sitemapAcceptingAt: null,
        ...(input.sitemap.baseline && {
          sitemapBaselineAt: sql`coalesce(${feeds.sitemapBaselineAt}, ${input.now.getTime()})`,
        }),
        ...(input.sitemap.validators !== undefined && {
          sitemapValidators:
            input.sitemap.validators === null
              ? null
              : input.sitemap.baseline
                ? input.sitemap.validators
                : sql`case when ${feeds.sitemapBaselineAt} is not null
                    then ${JSON.stringify(input.sitemap.validators)} end`,
        }),
        ...(input.sitemap.urlCount !== undefined && {
          sitemapUrlCount: input.sitemap.baseline
            ? input.sitemap.urlCount
            : sql`case when ${feeds.sitemapBaselineAt} is not null
                then ${input.sitemap.urlCount} end`,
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
    // サイトマップの方式のフィードの取得は、フィードごとの枠で同時に 1 本なので（docs/decisions/page-feed-sitemaps.md
    // の 4）、ここに来るのは枠の外で動いた取得（枠を付ける前に積まれた仕事など）が先に記録したときだけ。そのときも、
    // 全件を書けた基準の印は残す（同じく 6）
    if (input.sitemap?.baseline) {
      await db
        .update(feeds)
        .set({
          sitemapBaselineAt: sql`coalesce(${feeds.sitemapBaselineAt}, ${input.now.getTime()})`,
        })
        .where(and(eq(feeds.id, id), isNotNull(feeds.sitemapPrefixes)));
    }
    // 後から始めた試行が先に記録されていても（枠のないフィードの取得は重なりうる）、この成功の時刻は残す。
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
     * 取り込みを保留した。続けて保留した回数を 1 増やす。記事の一覧のページから作るフィード
     * （docs/decisions/page-feed-discovery.md の 9）は、今回の集まりを保留中の集まり（pending）にし、基準の集まり、
     * 受け入れた時刻、条件付き GET の記録は変えない。サイトマップの方式のフィード（docs/decisions/page-feed-sitemaps.md
     * の 7）は、pending を持たない
     */
    pageHold?: { pending?: Uint8Array } | undefined;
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
      ...(input.pageHold && {
        ...(input.pageHold.pending !== undefined && { pagePending: input.pageHold.pending }),
        pageHoldCount: sql`${feeds.pageHoldCount} + 1`,
      }),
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
 * サイトマップの方式のフィードで、大きく増えた回を受け入れ始める印を書く（docs/decisions/page-feed-sitemaps.md の
 * 7）。見た記録を書く前に、フィードの ID で書く。基準の印があること（片付けが消していないこと）を、書く文の中で
 * 確かめる。印がすでにあれば、そのままにする（前の回の受け入れの続き）
 * @returns 印があるか（基準の印がなければ false）
 */
export async function markSitemapAccepting(
  db: Database,
  id: string,
  input: { now: Date },
): Promise<boolean> {
  const marked = await db
    .update(feeds)
    .set({ sitemapAcceptingAt: sql`coalesce(${feeds.sitemapAcceptingAt}, ${input.now.getTime()})` })
    .where(
      and(eq(feeds.id, id), isNotNull(feeds.sitemapPrefixes), isNotNull(feeds.sitemapBaselineAt)),
    )
    .returning({ id: feeds.id })
    .get();
  return marked !== undefined;
}
