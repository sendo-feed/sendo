import { type SQL, sql } from "drizzle-orm";
import type { HealthSubscription } from "../user-health/health";
import type { Database } from ".";

/**
 * 利用者の健全性の指標の材料（docs/decisions/user-health.md の 2、3、7、8）。本人の有効な購読と、そのフィードの
 * 取得状態、本人の受信箱にあるそのフィードの記事のいちばん新しい公開日時を、主の接続で 1 つの文で読む。
 * 最後の記事は受信箱の (user_id, feed_id, published_at) の索引で購読ごとに 1 回引く。共有のフィードについて、
 * ほかの人の存在が分かる値（フィード全体の最後の記事など）は読まない
 *
 * workspaceIds を渡すと、渡したどれかに属する購読（本人の有効なワークスペースのもの）だけを読む。未割り当ての
 * 購読は入らない。省けば絞らない
 */
export async function readHealthSubscriptions(
  db: Database,
  input: { userId: string; workspaceIds?: readonly string[] | undefined },
): Promise<HealthSubscription[]> {
  const rows = await db.all<{
    feed_id: string;
    created_at: number;
    fetch_stalled: number;
    error_count: number;
    failure_started_at: number | null;
    last_published_at: number | null;
  }>(healthSubscriptionsQuery(input));
  return rows.map((row) => ({
    feedId: row.feed_id,
    createdAt: new Date(row.created_at),
    // 購読の API の status と同じ求め方（api/schemas.ts の feedToJson。docs/decisions/jobs.md の 10）
    status: row.fetch_stalled ? "stalled" : row.error_count > 0 ? "failing" : "active",
    failureStartedAt: row.failure_started_at === null ? null : new Date(row.failure_started_at),
    lastPublishedAt: row.last_published_at === null ? null : new Date(row.last_published_at),
  }));
}

/** readHealthSubscriptions の文（テストで索引の使い方を確かめるため、文だけを分ける） */
export function healthSubscriptionsQuery(input: {
  userId: string;
  workspaceIds?: readonly string[] | undefined;
}): SQL {
  const { userId, workspaceIds } = input;
  const filtered = workspaceIds !== undefined;
  const ids = JSON.stringify(workspaceIds ?? []);
  return sql`
    select s.feed_id, s.created_at, f.fetch_stalled, f.error_count, f.failure_started_at,
      (select max(ua.published_at) from user_articles ua
        where ua.user_id = ${userId} and ua.feed_id = s.feed_id) as last_published_at
    from subscriptions s
    join feeds f on f.id = s.feed_id
    where s.user_id = ${userId} and s.deleted_at is null
      and (${filtered ? 1 : 0} = 0 or exists (
        select 1 from workspaces w
        where w.id = s.workspace_id and w.user_id = ${userId} and w.deleted_at is null
          and w.id in (select value from json_each(${ids}))
      ))
  `;
}

/** 渡したワークスペースのうち、本人の有効なものに当たったもの（名前の順） */
export async function readMatchedWorkspaces(
  db: Database,
  input: { userId: string; workspaceIds: readonly string[] },
): Promise<{ id: string; name: string }[]> {
  return db.all<{ id: string; name: string }>(sql`
    select id, name from workspaces
    where user_id = ${input.userId} and deleted_at is null
      and id in (select value from json_each(${JSON.stringify(input.workspaceIds)}))
    order by name, id
  `);
}
