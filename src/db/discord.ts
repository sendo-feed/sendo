import { and, asc, eq, gt, isNotNull, isNull, sql } from "drizzle-orm";
import { type Database, getRow } from ".";
import { DB_NOW_MS } from "./clock";
import { discordConnections, type Feed, feeds, subscriptions } from "./schema";
import { nextSeq } from "./seq";
import {
  activeFolderId,
  belowSubscriptionLimit,
  countActiveSubscriptions,
  getSubscription,
} from "./subscriptions";
import { defaultWorkspaceId } from "./workspaces";

/**
 * Discord の購読のフィードを、次に取りにいってよい時刻（再開期限があればそれ、なければ次の取得の時刻）。
 * 取得に失敗したフィードは、この時刻まで新着で積んだ仕事も取り出さない（docs/decisions/jobs.md の 8、9、
 * discord.md の 3）。ジョブの表の取り出しと、その待ちを数える側（docs/decisions/system-status.md の 3）で同じものを使う
 */
export const discordDueAt = sql`coalesce(${feeds.discordRetryAt}, ${feeds.nextFetchAt})`;

export async function getDiscordConnection(db: Database, userId: string) {
  return db.select().from(discordConnections).where(eq(discordConnections.userId, userId)).get();
}

export async function connectDiscord(db: Database, userId: string, discordUserId: string) {
  const row = await db
    .insert(discordConnections)
    .values({ id: crypto.randomUUID(), userId, discordUserId })
    .onConflictDoNothing({ target: discordConnections.userId })
    .returning()
    .get();
  if (row) return true;
  return (await getDiscordConnection(db, userId))?.discordUserId === discordUserId;
}

export async function disconnectDiscord(db: Database, userId: string) {
  await db.delete(discordConnections).where(eq(discordConnections.userId, userId)).run();
}

export async function listDiscordSubscriptions(db: Database, userId: string) {
  return db
    .select({ feedId: feeds.id, url: feeds.url, name: feeds.title })
    .from(feeds)
    .innerJoin(discordConnections, eq(feeds.discordConnectionId, discordConnections.id))
    .innerJoin(subscriptions, eq(subscriptions.feedId, feeds.id))
    .where(
      and(
        eq(discordConnections.userId, userId),
        eq(subscriptions.userId, userId),
        isNull(subscriptions.deletedAt),
      ),
    )
    .orderBy(feeds.title, feeds.id)
    .all();
}

/** 有効な Discord の購読だけを、小分けに取得ジョブへ渡す。 */
export async function listDiscordFetchTargets(
  db: Database,
  input: { url: string | undefined; after: string | undefined; limit: number },
) {
  return db
    .select({ feedId: feeds.id })
    .from(feeds)
    .innerJoin(discordConnections, eq(feeds.discordConnectionId, discordConnections.id))
    .innerJoin(subscriptions, eq(subscriptions.feedId, feeds.id))
    .where(
      and(
        isNotNull(feeds.discordConnectionId),
        eq(subscriptions.userId, discordConnections.userId),
        isNull(subscriptions.deletedAt),
        input.url === undefined ? undefined : eq(feeds.url, input.url),
        input.after === undefined ? undefined : gt(feeds.id, input.after),
      ),
    )
    .orderBy(asc(feeds.id))
    .limit(input.limit)
    .all();
}

/**
 * チャンネルを購読する。新しい購読は、有効な購読の数が上限（limit）より少ないときだけ作る。上限は、チャンネルの
 * フィードを作る文と購読を作る文のそれぞれの中で確かめ、断る購読のためにフィードを作らない
 * （docs/decisions/subscriptions.md の 3）。すでに購読しているチャンネルは断らない
 * @returns 購読したフィード。上限で断ったら "limit"、接続が変わっていたら null
 */
export async function addDiscordSubscription(
  db: Database,
  input: {
    userId: string;
    connectionId: string;
    url: string;
    name: string;
    cursor: string;
    folderId: string | null;
    now: Date;
    limit: number;
  },
): Promise<{ feed: Feed; created: boolean } | "limit" | null> {
  const { userId, connectionId, url, name, cursor, folderId, now, limit } = input;
  const belowLimit = belowSubscriptionLimit(userId, limit);
  const belongsToUser = and(
    eq(discordConnections.id, connectionId),
    eq(discordConnections.userId, userId),
  );
  await db.run(sql`
    insert into feeds (id, url, title, site_url, discord_connection_id, discord_cursor, next_fetch_at, created_at)
    select ${crypto.randomUUID()}, ${url}, ${name}, ${url}, id, ${cursor}, ${now.getTime()}, ${now.getTime()}
    from discord_connections where ${belongsToUser} and ${belowLimit}
    on conflict (discord_connection_id, url) do nothing
  `);
  const feed = await db
    .select({ feed: feeds })
    .from(feeds)
    .innerJoin(discordConnections, eq(feeds.discordConnectionId, discordConnections.id))
    .where(and(belongsToUser, eq(feeds.url, url)))
    .get();
  if (!feed) return (await overLimit(db, userId, limit)) ? "limit" : null;

  const subscription = await getRow<{ id: string }>(
    db,
    sql`
    insert into subscriptions (id, user_id, feed_id, folder_id, workspace_id, created_at, backfilled_at, seq)
    select ${crypto.randomUUID()}, ${userId}, ${feeds.id}, ${activeFolderId(userId, folderId)},
      ${defaultWorkspaceId(userId)}, ${now.getTime()}, ${now.getTime()}, ${nextSeq(subscriptions)}
    from ${feeds}
    where ${feeds.id} = ${feed.feed.id} and ${feeds.discordConnectionId} = ${connectionId}
      and ${belowLimit}
    on conflict do nothing
    returning id
  `,
  );
  if (!subscription && !(await getSubscription(db, { userId, feedId: feed.feed.id }))) {
    return (await overLimit(db, userId, limit)) ? "limit" : null;
  }
  return { feed: feed.feed, created: subscription !== undefined };
}

/** 購読を作れなかった理由が、購読の数の上限か */
async function overLimit(db: Database, userId: string, limit: number): Promise<boolean> {
  return (await countActiveSubscriptions(db, userId)) >= limit;
}

/** ジョブが動き出した時点で有効な接続と購読を取る */
export async function getDiscordSubscriber(db: Database, feed: Feed) {
  const connectionId = feed.discordConnectionId;
  if (!connectionId) return undefined;
  return db
    .select({ discordUserId: discordConnections.discordUserId })
    .from(discordConnections)
    .innerJoin(subscriptions, eq(subscriptions.userId, discordConnections.userId))
    .where(
      and(
        eq(discordConnections.id, connectionId),
        eq(subscriptions.feedId, feed.id),
        isNull(subscriptions.deletedAt),
      ),
    )
    .get();
}

/** 読めなくなった場合、取り込み先を閉じ、記事と購読の削除を同期で伝える */
export async function detachDiscordFeed(db: Database, feedId: string, connectionId: string) {
  await db
    .update(feeds)
    .set({ discordConnectionId: null })
    .where(and(eq(feeds.id, feedId), eq(feeds.discordConnectionId, connectionId)))
    .run();
}

export type DiscordArticle = {
  id: string;
  guid: string;
  url: string;
  title: string;
  summary: string | null;
  author: string;
  publishedAt: number;
  /** 本文の置き場の名前（docs/decisions/discord.md の 6）。置いていなければ null */
  contentKey: string | null;
};

/**
 * 取得中に連携や購読が解除されたら、保存しない。メッセージ ID で重複を防ぐ
 *
 * @returns 新しく入った記事の ID
 */
export async function insertDiscordArticles(
  db: Database,
  feedId: string,
  connectionId: string,
  articles: readonly DiscordArticle[],
): Promise<string[]> {
  if (articles.length === 0) return [];
  const inserted = await db.all<{ id: string }>(sql`
    insert into articles (
      id, feed_id, guid, url, title, summary, author, published_at, published_time_known, created_at,
      in_current_feed, content_key
    )
    select
      value ->> '$.id', ${feedId}, value ->> '$.guid', value ->> '$.url',
      value ->> '$.title', value ->> '$.summary', value ->> '$.author',
      value ->> '$.publishedAt', 1, ${DB_NOW_MS}, 0, value ->> '$.contentKey'
    from json_each(${JSON.stringify(articles)})
    where exists (
      select 1 from feeds inner join subscriptions on subscriptions.feed_id = feeds.id
      where feeds.id = ${feedId} and feeds.discord_connection_id = ${connectionId}
        and subscriptions.deleted_at is null
    )
    on conflict (feed_id, guid) do nothing
    returning id
  `);
  return inserted.map((row) => row.id);
}
