import { and, desc, eq, gte, lt, sql } from "drizzle-orm";
import { FIXED_VALUES } from "../platform/config-values";
import type { Database } from ".";
import { articleActivity } from "./schema";

export const ACTIVITY_BATCH_LIMIT = FIXED_VALUES.activityBatchCount.value;
export const ACTIVITY_RETENTION_MS = FIXED_VALUES.activityRetentionDays.value * 24 * 60 * 60 * 1000;
const ACTIVITY_USER_LIMIT = FIXED_VALUES.activityPerUserCount.value;
const MAX_FUTURE_OFFSET_MS = FIXED_VALUES.activityFutureOffsetMinutes.value * 60 * 1000;

export type ArticleView = {
  id: string;
  articleId: string;
  startedAt: Date;
  activeSeconds: number;
  depth: number;
};
export type ActivityCursor = { at: number; id: string };

/**
 * 端末から届いた閲覧を記録する（docs/decisions/activity.md の 1〜3、6）。
 *
 * 行を作るのと、ある行の値を大きくするのを 1 つの文で行う。受信箱にあることと件数の上限は、
 * 行を作るときだけ同じ文の中で確かめる（上限に達していても、ある行は大きくする）。読んでいた
 * 時間は、行の始めた時刻（行がなければ届いた始めた時刻）から受けた時刻の少し先までに切り詰め、
 * 切り詰めたあとの値で短い閲覧かを決める。応答は、作った行と値を大きくした行の数
 */
export async function recordArticleViews(
  db: Database,
  input: { userId: string; events: readonly ArticleView[]; now: Date; minViewSeconds: number },
): Promise<number> {
  const { userId, minViewSeconds } = input;
  const now = input.now.getTime();
  const latest = now + MAX_FUTURE_OFFSET_MS;
  const items = input.events
    .map((event) => ({
      id: event.id,
      articleId: event.articleId,
      at: event.startedAt.getTime(),
      active: event.activeSeconds,
      depth: event.depth,
    }))
    .filter(({ at }) => at >= now - ACTIVITY_RETENTION_MS && at <= latest);
  if (items.length === 0) return 0;
  const recorded = await db.all<{ id: string }>(sql`
    with events as (
      select cast(key as integer) as ord,
        json_extract(value, '$.id') as id,
        json_extract(value, '$.articleId') as article_id,
        json_extract(value, '$.at') as started_at,
        json_extract(value, '$.active') as active,
        json_extract(value, '$.depth') as depth
      from json_each(${JSON.stringify(items)})
    ),
    -- 同じイベント ID の始めた時刻と記事は、最初の項目のものを使い、記事が違う項目は捨てる
    firsts as (
      select e.id, e.article_id, e.started_at from events e
      where e.ord = (select min(f.ord) from events f where f.id = e.id)
    ),
    -- 項目ごとに、行があれば行の始めた時刻、なければ項目の始めた時刻から、受けた時刻の少し先まで
    -- に切り詰めてから、値ごとに大きいほうでまとめる。libsql は数を REAL で渡すので、割り算を
    -- 整数に切り捨てる（INTEGER の列に小数を入れない）
    merged as (
      select f.id, f.article_id, f.started_at, h.id as existing,
        max(min(e.active, max(0, cast((${latest} - coalesce(h.occurred_at, e.started_at)) / 1000 as integer)))) as active,
        max(e.depth) as depth
      from events e
      join firsts f on f.id = e.id and f.article_id = e.article_id
      left join article_activity h on h.user_id = ${userId} and h.id = e.id
      group by f.id
    ),
    candidates as (
      select m.id, m.article_id, m.started_at, m.depth, m.existing, m.active,
        u.article_id is not null as in_inbox,
        a.title, a.url, u.feed_id, coalesce(s.display_name, f.title) as feed_title
      from merged m
      left join user_articles u on u.user_id = ${userId} and u.article_id = m.article_id
      left join articles a on a.id = u.article_id
      left join subscriptions s
        on s.user_id = ${userId} and s.feed_id = u.feed_id and s.deleted_at is null
      left join feeds f on f.id = u.feed_id
    ),
    ranked as (
      select *,
        existing is null and in_inbox and active >= ${minViewSeconds} as creatable,
        row_number() over (
          partition by existing is null and in_inbox and active >= ${minViewSeconds}
          order by started_at desc, id desc
        ) as row_rank
      from candidates
    )
    insert into article_activity
      (user_id, id, article_id, occurred_at, type, source, article_title, article_url,
        feed_id, feed_title, active_seconds, depth)
    select ${userId}, id, article_id, started_at, 'article_opened', 'reader', title, url,
      feed_id, feed_title, active, depth
    from ranked
    where existing is not null
      or (creatable and row_rank <= (
        select max(0, ${ACTIVITY_USER_LIMIT} - count(*))
        from article_activity where user_id = ${userId}
      ))
    on conflict (user_id, id) do update set
      active_seconds = max(article_activity.active_seconds, excluded.active_seconds),
      depth = max(article_activity.depth, excluded.depth)
    where article_activity.type = excluded.type
      and article_activity.article_id = excluded.article_id
      and article_activity.active_seconds is not null
      and (excluded.active_seconds > article_activity.active_seconds
        or excluded.depth > article_activity.depth)
    returning id
  `);
  return recorded.length;
}

export type LinkOpen = {
  id: string;
  articleId: string;
  openedAt: Date;
  kind: "original" | "body";
  url: string;
};

/**
 * 端末から届いた、元の記事と本文のリンクを開いたことを記録する（docs/decisions/activity.md の 5、6）。
 * 閲覧の長さによらず記録し、同じイベント ID がもうあれば何もしない。受信箱にあることと件数の上限は、
 * 行を作る文の中で確かめる。応答は作った行の数
 */
export async function recordLinkOpens(
  db: Database,
  input: { userId: string; events: readonly LinkOpen[]; now: Date },
): Promise<number> {
  const { userId } = input;
  const now = input.now.getTime();
  const items = input.events
    .map(({ id, articleId, openedAt, kind, url }) => ({
      id,
      articleId,
      at: openedAt.getTime(),
      kind,
      url,
    }))
    .filter(({ at }) => at >= now - ACTIVITY_RETENTION_MS && at <= now + MAX_FUTURE_OFFSET_MS);
  if (items.length === 0) return 0;
  const recorded = await db.all<{ id: string }>(sql`
    with events as (
      select json_extract(value, '$.id') as id,
        json_extract(value, '$.articleId') as article_id,
        json_extract(value, '$.at') as opened_at,
        json_extract(value, '$.kind') as kind,
        json_extract(value, '$.url') as url
      from json_each(${JSON.stringify(items)})
    )
    insert into article_activity
      (user_id, id, article_id, occurred_at, type, source, article_title, article_url,
        feed_id, feed_title, link_kind, link_url)
    select ${userId}, e.id, e.article_id, e.opened_at, 'link_opened', 'reader', a.title, a.url,
      u.feed_id, coalesce(s.display_name, f.title), e.kind, e.url
    from events e
    join user_articles u on u.user_id = ${userId} and u.article_id = e.article_id
    join articles a on a.id = u.article_id
    left join subscriptions s
      on s.user_id = ${userId} and s.feed_id = u.feed_id and s.deleted_at is null
    left join feeds f on f.id = u.feed_id
    where not exists (
      select 1 from article_activity h where h.user_id = ${userId} and h.id = e.id
    )
    order by e.opened_at desc, e.id desc
    limit (
      select max(0, ${ACTIVITY_USER_LIMIT} - count(*))
      from article_activity where user_id = ${userId}
    )
    on conflict (user_id, id) do nothing
    returning id
  `);
  return recorded.length;
}

export async function listActivity(
  db: Database,
  input: {
    userId: string;
    now: Date;
    type?: "article_opened" | "link_opened" | undefined;
    source?: "reader" | undefined;
    since?: Date | undefined;
    until?: Date | undefined;
    cursor?: ActivityCursor | undefined;
    limit: number;
  },
): Promise<{ events: (typeof articleActivity.$inferSelect)[]; next: ActivityCursor | null }> {
  const { cursor, limit, since, until, type, source } = input;
  const lowerBound = new Date(
    Math.max(input.now.getTime() - ACTIVITY_RETENTION_MS, since?.getTime() ?? 0),
  );
  const rows = await db
    .select()
    .from(articleActivity)
    .where(
      and(
        eq(articleActivity.userId, input.userId),
        gte(articleActivity.occurredAt, lowerBound),
        type === undefined ? undefined : eq(articleActivity.type, type),
        source === undefined ? undefined : eq(articleActivity.source, source),
        until === undefined ? undefined : lt(articleActivity.occurredAt, until),
        cursor
          ? sql`(${articleActivity.occurredAt}, ${articleActivity.id}) < (${cursor.at}, ${cursor.id})`
          : undefined,
      ),
    )
    .orderBy(desc(articleActivity.occurredAt), desc(articleActivity.id))
    .limit(limit + 1)
    .all();
  const events = rows.slice(0, limit);
  const last = events.at(-1);
  return {
    events,
    next: rows.length > limit && last ? { at: last.occurredAt.getTime(), id: last.id } : null,
  };
}

export async function collectExpiredArticleActivity(
  db: Database,
  input: { before: Date; limit: number },
): Promise<number> {
  const rows = await db.all<{ id: string }>(sql`
    delete from article_activity
    where rowid in (
      select rowid from article_activity where occurred_at < ${input.before.getTime()}
      order by occurred_at limit ${input.limit}
    )
    returning id
  `);
  return rows.length;
}
