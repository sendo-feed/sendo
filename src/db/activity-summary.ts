import { sql } from "drizzle-orm";
import { FIXED_VALUES } from "../platform/config-values";
import type { Database } from ".";
import { ACTIVITY_RETENTION_MS } from "./activity";

/**
 * 読書の記録の期間の集計（docs/decisions/activity.md の 8）。REST API と MCP の summarize_activity が
 * 同じものを使う。
 *
 * 数えるのは、期間に始めた閲覧（読んでいた時間を持つ article_opened）と、期間に開いたリンク。前の
 * 決めごとの行（読んでいた時間を持たない）は数えない（9）。ワークスペースで絞るときは、行を作った
 * ときのフィードを本人が今も有効に購読していて、その購読が渡したワークスペースのどれかに属している
 * 記録だけを数える
 */

export type SummaryGroup = "article" | "feed" | "weekday_hour";

export interface SummaryInput {
  userId: string;
  now: Date;
  since: Date;
  until: Date;
  groupBy: SummaryGroup;
  /** article と feed の件数 */
  limit: number;
  /** weekday_hour のタイムゾーン（IANA の名前。呼び出し側で確かめる） */
  timeZone?: string | undefined;
  /** 重なりを除いたワークスペースの ID。省けば絞らない */
  workspaceIds?: readonly string[] | undefined;
}

export interface SummaryTotals {
  views: number;
  activeSeconds: number;
  articles: number;
  linkOpens: number;
}

export interface ArticleSummary {
  article: { id: string; title: string | null; url: string | null };
  feed: { id: string; title: string | null } | null;
  views: number;
  activeSeconds: number;
  maxDepth: number | null;
  linkOpens: number;
  firstAt: Date;
  lastAt: Date;
  starred: boolean | null;
}

export interface FeedSummary {
  feed: { id: string; title: string | null };
  views: number;
  articles: number;
  activeSeconds: number;
  linkOpens: number;
}

export interface SlotSummary {
  /** 月曜 1〜日曜 7 */
  weekday: number;
  hour: number;
  views: number;
  activeSeconds: number;
}

export interface ActivitySummary {
  totals: SummaryTotals;
  /** 当たったワークスペース（名前の順）。絞らなかったときは null */
  workspaces: { id: string; name: string }[] | null;
  articles: ArticleSummary[] | null;
  feeds: FeedSummary[] | null;
  slots: SlotSummary[] | null;
  /** 件数を超えた分があった */
  truncated: boolean;
}

/** タイムゾーンの名前が使えるか */
export function isTimeZone(name: string): boolean {
  // Intl は +09:00 のような時差も受けるが、決めたのは IANA の名前だけ
  if (/^[+-]/.test(name)) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

export async function summarizeActivity(
  db: Database,
  input: SummaryInput,
): Promise<ActivitySummary> {
  const { userId, workspaceIds } = input;
  const since = Math.max(input.since.getTime(), input.now.getTime() - ACTIVITY_RETENTION_MS);
  const until = input.until.getTime();
  const filtered = workspaceIds !== undefined;
  const ids = JSON.stringify(workspaceIds ?? []);
  // 期間の記録。閲覧は読んでいた時間を持つものだけ（前の決めごとの行を除く）
  const rows = sql`
    rows as materialized (
      select a.*, a.type = 'article_opened' as is_view, a.type = 'link_opened' as is_link
      from article_activity a
      where a.user_id = ${userId}
        and a.occurred_at >= ${since} and a.occurred_at < ${until}
        and ((a.type = 'article_opened' and a.active_seconds is not null) or a.type = 'link_opened')
        and (${filtered ? 1 : 0} = 0 or exists (
          select 1 from subscriptions s
          join workspaces w on w.id = s.workspace_id and w.user_id = ${userId} and w.deleted_at is null
          where s.user_id = ${userId} and s.feed_id = a.feed_id and s.deleted_at is null
            and s.workspace_id in (select value from json_each(${ids}))
        ))
    )
  `;

  const [totals] = await db.all<{
    views: number | null;
    active: number | null;
    articles: number;
    links: number | null;
  }>(sql`
    with ${rows}
    select sum(is_view) as views,
      sum(case when is_view then active_seconds end) as active,
      count(distinct article_id) as articles,
      sum(is_link) as links
    from rows
  `);

  const workspaces = filtered
    ? await db.all<{ id: string; name: string }>(sql`
        select id, name from workspaces
        where user_id = ${userId} and deleted_at is null
          and id in (select value from json_each(${ids}))
        order by name, id
      `)
    : null;

  const summary: ActivitySummary = {
    totals: {
      views: totals?.views ?? 0,
      activeSeconds: totals?.active ?? 0,
      articles: totals?.articles ?? 0,
      linkOpens: totals?.links ?? 0,
    },
    workspaces: workspaces === null ? null : workspaces.map(({ id, name }) => ({ id, name })),
    articles: null,
    feeds: null,
    slots: null,
    truncated: false,
  };

  if (input.groupBy === "article") {
    const found = await db.all<{
      article_id: string;
      views: number;
      active: number;
      depth: number | null;
      links: number;
      first_at: number;
      last_at: number;
      title: string | null;
      url: string | null;
      feed_id: string | null;
      feed_title: string | null;
      starred_at: number | null;
      in_inbox: number;
    }>(sql`
      with ${rows},
      grouped as (
        select article_id, sum(is_view) as views,
          coalesce(sum(case when is_view then active_seconds end), 0) as active,
          max(case when is_view then depth end) as depth,
          sum(is_link) as links,
          min(occurred_at) as first_at, max(occurred_at) as last_at
        from rows group by article_id
      ),
      -- 名前は、記事ごとにいちばん新しい行の値を使う
      latest as (
        select * from (
          select article_id, article_title, article_url, feed_id, feed_title,
            row_number() over (
              partition by article_id order by occurred_at desc, id desc
            ) as position
          from rows
        ) where position = 1
      )
      select g.*, latest.article_title as title, latest.article_url as url,
        latest.feed_id, latest.feed_title,
        u.starred_at, u.article_id is not null as in_inbox
      from grouped g
      join latest on latest.article_id = g.article_id
      left join user_articles u on u.user_id = ${userId} and u.article_id = g.article_id
      order by g.active desc, g.last_at desc, g.article_id asc
      limit ${input.limit + 1}
    `);
    summary.truncated = found.length > input.limit;
    summary.articles = found.slice(0, input.limit).map((row) => ({
      article: { id: row.article_id, title: row.title, url: row.url },
      feed: row.feed_id === null ? null : { id: row.feed_id, title: row.feed_title },
      views: row.views,
      activeSeconds: row.active,
      maxDepth: row.depth,
      linkOpens: row.links,
      firstAt: new Date(row.first_at),
      lastAt: new Date(row.last_at),
      starred: row.in_inbox ? row.starred_at !== null : null,
    }));
  } else if (input.groupBy === "feed") {
    const found = await db.all<{
      feed_id: string;
      views: number;
      articles: number;
      active: number;
      links: number;
      title: string | null;
    }>(sql`
      with ${rows},
      grouped as (
        select feed_id, sum(is_view) as views, count(distinct article_id) as articles,
          coalesce(sum(case when is_view then active_seconds end), 0) as active,
          sum(is_link) as links, max(occurred_at) as last_at
        from rows where feed_id is not null group by feed_id
      ),
      -- 名前は、フィードごとにいちばん新しい行の値を使う
      latest as (
        select * from (
          select feed_id, feed_title,
            row_number() over (partition by feed_id order by occurred_at desc, id desc) as position
          from rows where feed_id is not null
        ) where position = 1
      )
      select g.*, latest.feed_title as title
      from grouped g
      join latest on latest.feed_id = g.feed_id
      order by g.active desc, g.last_at desc, g.feed_id asc
      limit ${input.limit + 1}
    `);
    summary.truncated = found.length > input.limit;
    summary.feeds = found.slice(0, input.limit).map((row) => ({
      feed: { id: row.feed_id, title: row.title },
      views: row.views,
      articles: row.articles,
      activeSeconds: row.active,
      linkOpens: row.links,
    }));
  } else {
    const views = await db.all<{ occurred_at: number; active_seconds: number }>(sql`
      with ${rows}
      select occurred_at, active_seconds from rows where is_view
    `);
    const format = new Intl.DateTimeFormat("en-US", {
      timeZone: input.timeZone ?? "UTC",
      weekday: "short",
      hour: "numeric",
      hourCycle: "h23",
    });
    const weekdays: Record<string, number> = {
      Mon: 1,
      Tue: 2,
      Wed: 3,
      Thu: 4,
      Fri: 5,
      Sat: 6,
      Sun: 7,
    };
    const slots = new Map<number, SlotSummary>();
    for (const view of views) {
      const parts = format.formatToParts(new Date(view.occurred_at));
      const weekday = weekdays[parts.find((part) => part.type === "weekday")?.value ?? ""] ?? 1;
      const hour = Number(parts.find((part) => part.type === "hour")?.value ?? 0) % 24;
      const key = weekday * 24 + hour;
      const slot = slots.get(key) ?? { weekday, hour, views: 0, activeSeconds: 0 };
      slot.views += 1;
      slot.activeSeconds += view.active_seconds;
      slots.set(key, slot);
    }
    summary.slots = [...slots.entries()].sort(([a], [b]) => a - b).map(([, slot]) => slot);
  }
  return summary;
}

const ITEMS_LIMIT = FIXED_VALUES.activitySummaryItemsCount.value;
const WORKSPACES_LIMIT = FIXED_VALUES.activitySummaryWorkspacesCount.value;
const WORKSPACE_ID_CHARS = FIXED_VALUES.activitySummaryWorkspaceIdChars.value;
const DEFAULT_LIMIT = FIXED_VALUES.activitySummaryDefaultItemsCount.value;

/**
 * 絞るワークスペースの ID を確かめ、重なりを除く（docs/decisions/activity.md の 8）。1〜100 個で、1 つ 1〜64 文字。
 * 100 個は重なりを除く前に数える。利用者の健全性の指標の API（docs/decisions/user-health.md の 7）も同じ受け方にする
 */
export function resolveWorkspaceIds(
  ids: readonly string[],
): { workspaceIds: string[] } | { error: string } {
  if (ids.length < 1 || ids.length > WORKSPACES_LIMIT) {
    return { error: `workspaceIds must have 1 to ${WORKSPACES_LIMIT} ids` };
  }
  if (ids.some((id) => id.length < 1 || id.length > WORKSPACE_ID_CHARS)) {
    return { error: `each workspace id must be 1 to ${WORKSPACE_ID_CHARS} characters` };
  }
  return { workspaceIds: [...new Set(ids)] };
}

/** REST と MCP で同じに確かめる、集計の入力（docs/decisions/activity.md の 8） */
export interface SummaryQuery {
  since: string;
  until: string;
  groupBy: SummaryGroup;
  limit?: number | undefined;
  timeZone?: string | undefined;
  workspaceIds?: readonly string[] | undefined;
}

/** 入力を確かめる。誤りなら、その理由を返す */
export function resolveSummaryQuery(
  query: SummaryQuery,
  context: { userId: string; now: Date },
): { input: SummaryInput } | { error: string } {
  const since = new Date(query.since);
  const until = new Date(query.until);
  if (!(since.getTime() < until.getTime())) return { error: "since must be before until" };
  if (query.groupBy === "weekday_hour") {
    if (query.limit !== undefined) return { error: "limit is not allowed for weekday_hour" };
    if (query.timeZone === undefined) return { error: "timeZone is required for weekday_hour" };
    if (!isTimeZone(query.timeZone)) return { error: "timeZone is not a known time zone" };
  }
  const limit = query.limit ?? DEFAULT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > ITEMS_LIMIT) {
    return { error: `limit must be between 1 and ${ITEMS_LIMIT}` };
  }
  let workspaceIds: string[] | undefined;
  if (query.workspaceIds !== undefined) {
    const resolved = resolveWorkspaceIds(query.workspaceIds);
    if ("error" in resolved) return resolved;
    workspaceIds = resolved.workspaceIds;
  }
  return {
    input: {
      userId: context.userId,
      now: context.now,
      since,
      until,
      groupBy: query.groupBy,
      limit,
      timeZone: query.timeZone,
      workspaceIds,
    },
  };
}

/** 応答の形（REST と MCP で同じ） */
export function summaryToJson(summary: ActivitySummary) {
  return {
    totals: summary.totals,
    workspaces: summary.workspaces,
    articles:
      summary.articles?.map((item) => ({
        ...item,
        firstAt: item.firstAt.toISOString(),
        lastAt: item.lastAt.toISOString(),
      })) ?? null,
    feeds: summary.feeds,
    slots: summary.slots,
    truncated: summary.truncated,
  };
}
