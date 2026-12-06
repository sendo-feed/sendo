/**
 * 人ごとの購読。フィード（共有）は feeds.ts。行は物理的に消さず、消した印（deleted_at）を付ける
 * （docs/decisions/sync.md）
 */
import {
  and,
  asc,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  notExists,
  type SQL,
  sql,
} from "drizzle-orm";
import { type Database, getRow } from ".";
import { chunked } from "./chunk";
import {
  discordConnections,
  type Feed,
  feeds,
  folders,
  type Subscription,
  subscriptions,
  userArticles,
} from "./schema";
import { nextSeq } from "./seq";
import { activeWorkspaceId, defaultWorkspaceId } from "./workspaces";

/** 購読と、そのフィード（共有）と、入っているフォルダの名前 */
export type SubscriptionWithFeed = Subscription & { feed: Feed; folderName: string | null };

/** そのユーザーの、やめていない購読だけを扱う条件 */
const active = (userId: string) =>
  and(eq(subscriptions.userId, userId), isNull(subscriptions.deletedAt));

/** ユーザーの購読（やめたものを除く、購読した順） */
export async function listSubscriptions(
  db: Database,
  userId: string,
): Promise<SubscriptionWithFeed[]> {
  const rows = await db
    .select({ subscription: subscriptions, feed: feeds, folderName: folders.name })
    .from(subscriptions)
    .innerJoin(feeds, eq(subscriptions.feedId, feeds.id))
    .leftJoin(folders, eq(subscriptions.folderId, folders.id))
    .where(active(userId))
    .orderBy(asc(subscriptions.createdAt), asc(subscriptions.id))
    .all();
  return rows.map((row) => ({ ...row.subscription, feed: row.feed, folderName: row.folderName }));
}

/** ユーザーがそのフィードを購読していれば、その購読 */
export async function getSubscription(
  db: Database,
  input: { userId: string; feedId: string },
): Promise<SubscriptionWithFeed | undefined> {
  const row = await db
    .select({ subscription: subscriptions, feed: feeds, folderName: folders.name })
    .from(subscriptions)
    .innerJoin(feeds, eq(subscriptions.feedId, feeds.id))
    .leftJoin(folders, eq(subscriptions.folderId, folders.id))
    .where(and(active(input.userId), eq(subscriptions.feedId, input.feedId)))
    .get();
  return row && { ...row.subscription, feed: row.feed, folderName: row.folderName };
}

/**
 * フィードをまとめてデフォルトに購読する。すでに購読しているものは飛ばす。購読の数の上限
 * （docs/decisions/subscriptions.md）を確かめないので、利用者の操作から購読を作るときは subscribeWithinLimit を使う
 * （これはテストの準備に使う）。
 * @returns 新しく購読したフィードの ID
 */
export async function subscribeMany(
  db: Database,
  input: {
    userId: string;
    rows: readonly { feedId: string; folderId: string | null }[];
    now: Date;
  },
): Promise<string[]> {
  const created: string[] = [];
  for (const chunk of chunked(input.rows, subscriptions)) {
    const result = await db
      .insert(subscriptions)
      .values(
        chunk.map((row) => ({
          id: crypto.randomUUID(),
          userId: input.userId,
          feedId: row.feedId,
          folderId: activeFolderId(input.userId, row.folderId),
          workspaceId: defaultWorkspaceId(input.userId),
          createdAt: input.now,
          seq: nextSeq(subscriptions),
        })),
      )
      // 対象の列は書かない。drizzle は部分一意インデックスの条件（where）を「do nothing」の
      // あとに書いてしまい、SQLite の文法の誤りになる。対象を書かなければ、どの一意制約に
      // ぶつかっても飛ばす。この表でぶつかりうるのは、消していない行の一意制約だけ
      .onConflictDoNothing()
      .returning({ feedId: subscriptions.feedId })
      .all();
    created.push(...result.map((row) => row.feedId));
  }
  return created;
}

/**
 * その利用者が、もう 1 つ購読を作ってよいかを、書き込みと同じ文の中で確かめる SQL の条件
 * （docs/decisions/subscriptions.md の 2、3）。数えるのは、やめていない購読すべて（フィードと Discord のチャンネル。
 * ワークスペースをまたいで 1 つの数）で、上限より少なければ真。上限ちょうどまでは作れる
 */
export function belowSubscriptionLimit(userId: string, limit: number): SQL {
  return sql`(select count(*) from ${subscriptions}
    where ${subscriptions.userId} = ${userId} and ${subscriptions.deletedAt} is null) < ${limit}`;
}

/** やめていない購読の数（上限で断った理由を見分けるときと、OPML の取り込みの見積もりに使う） */
export async function countActiveSubscriptions(db: Database, userId: string): Promise<number> {
  const row = await db
    .select({ count: sql<number>`count(*)` })
    .from(subscriptions)
    .where(active(userId))
    .get();
  return row?.count ?? 0;
}

/**
 * URL のうち、その利用者がすでに購読している（やめていない）ふつうのフィードの URL（OPML の取り込みの見積もりに使う。
 * フィードを URL で引くのは findFeedIdsByUrls と同じく、Discord のフィードと記事の一覧のページのフィードを除く）
 */
export async function findSubscribedFeedUrls(
  db: Database,
  input: { userId: string; urls: readonly string[] },
): Promise<Set<string>> {
  const found = new Set<string>();
  for (const chunk of chunked([...new Set(input.urls)], null)) {
    const rows = await db
      .select({ url: feeds.url })
      .from(subscriptions)
      .innerJoin(feeds, eq(subscriptions.feedId, feeds.id))
      .where(
        and(
          active(input.userId),
          inArray(feeds.url, chunk),
          isNull(feeds.discordCursor),
          isNull(feeds.pageKey),
        ),
      )
      .all();
    for (const row of rows) found.add(row.url);
  }
  return found;
}

/**
 * 購読を 1 つ作る。所属先（workspaceId。null ならデフォルト）が有効で、やめていない購読の数が上限（limit）より
 * 少ないときだけ作る。上限は作るのと同じ文の中で確かめるので、並んで購読しても超えない
 * （docs/decisions/subscriptions.md の 3）。すでに有効な購読があれば、所属とフォルダを含めて何も変えない
 * @returns 作ったか。作らなかった理由（すでに購読している、上限、所属先が無効）は、呼ぶ側が確かめる
 */
export async function subscribeWithinLimit(
  db: Database,
  input: {
    userId: string;
    feedId: string;
    folderId: string | null;
    workspaceId: string | null;
    now: Date;
    limit: number;
  },
): Promise<boolean> {
  const { userId, workspaceId } = input;
  const destination =
    workspaceId === null ? defaultWorkspaceId(userId) : activeWorkspaceId(userId, workspaceId);
  const created = await getRow<{ id: string }>(
    db,
    sql`
    insert into ${subscriptions} (id, user_id, feed_id, folder_id, workspace_id, created_at, seq)
    select ${crypto.randomUUID()}, ${userId}, ${input.feedId},
      ${activeFolderId(userId, input.folderId)}, ${destination},
      ${input.now.getTime()}, ${nextSeq(subscriptions)}
    where (${workspaceId === null ? sql`1` : sql`${destination} is not null`})
      and ${belowSubscriptionLimit(userId, input.limit)}
    on conflict do nothing
    returning id
  `,
  );
  return created !== undefined;
}

/** 渡された項目だけを更新する。null は設定の解除。未購読か移動先が無効なら undefined */
export async function updateSubscription(
  db: Database,
  input: {
    userId: string;
    feedId: string;
    folderId?: string | null | undefined;
    displayName?: string | null | undefined;
    workspaceId?: string | null | undefined;
    subscriptionId?: string | undefined;
    /** 自動のタグを付けるか（docs/decisions/auto-tagging.md の 9） */
    autoTagging?: boolean | undefined;
  },
): Promise<Subscription | undefined> {
  const { userId, folderId, displayName, workspaceId, subscriptionId, autoTagging } = input;
  const destination = activeFolderId(userId, folderId ?? null);
  // autoTagging だけを今と同じ値で送ったときは、変更番号を振らない（ほかの項目と一緒なら今までどおり振る）
  const onlyAutoTagging =
    autoTagging !== undefined &&
    folderId === undefined &&
    displayName === undefined &&
    workspaceId === undefined;
  const seq = onlyAutoTagging
    ? sql`case when ${subscriptions.autoTagging} = ${autoTagging ? 1 : 0} then ${subscriptions.seq} else ${nextSeq(subscriptions)} end`
    : nextSeq(subscriptions);
  return db
    .update(subscriptions)
    .set({ folderId, displayName, workspaceId, autoTagging, seq })
    .where(
      and(
        active(input.userId),
        eq(subscriptions.feedId, input.feedId),
        destination === null ? undefined : isNotNull(destination),
        workspaceId == null ? undefined : isNotNull(activeWorkspaceId(userId, workspaceId)),
        subscriptionId === undefined ? undefined : eq(subscriptions.id, subscriptionId),
      ),
    )
    .returning()
    .get();
}

/**
 * フォルダに入っていない購読だけを、フォルダに入れる。すでにフォルダがあれば変えない
 * （ユーザーが自分で整理した結果を上書きしないため）。
 */
export async function assignFolderIfMissing(
  db: Database,
  input: { userId: string; folderId: string; feedIds: readonly string[] },
): Promise<void> {
  for (const chunk of chunked(input.feedIds, null)) {
    await db
      .update(subscriptions)
      .set({ folderId: activeFolderId(input.userId, input.folderId), seq: nextSeq(subscriptions) })
      .where(
        and(
          active(input.userId),
          inArray(subscriptions.feedId, chunk),
          isNull(subscriptions.folderId),
        ),
      )
      .run();
  }
}

/**
 * 購読をやめる（docs/decisions/sync.md）。
 *
 * 1. 購読に消した印を付ける（行は残し、同期でクライアントに伝える）
 * 2. そのフィードの記事を、スターを付けたものを除いて受信箱から消す。変更番号の下限は、
 *    消すのと同じ文の中でトリガーが記録し、同期でクライアントに伝える「消した記録」も残す
 *
 * 2 は、購読が残っていなければ毎回行う（何度行っても同じ結果になる）。1 のあとで落ちても、
 * やり直したときに受信箱が掃除される。
 * @returns やめたら true、購読していなければ false
 */
export async function unsubscribe(
  db: Database,
  input: { userId: string; feedId: string; now: Date },
): Promise<boolean> {
  // Discord は解除と同じ文で記事を消し、トリガーで購読の消した印を残す。
  const ownedDiscordFeed = exists(
    db
      .select({ id: discordConnections.id })
      .from(discordConnections)
      .where(
        and(
          eq(discordConnections.id, feeds.discordConnectionId),
          eq(discordConnections.userId, input.userId),
        ),
      ),
  );
  const detached = await db
    .update(feeds)
    .set({ discordConnectionId: null })
    .where(and(eq(feeds.id, input.feedId), ownedDiscordFeed))
    .returning({ id: feeds.id })
    .get();
  if (detached) return true;

  const ended = await db
    .update(subscriptions)
    .set({ deletedAt: input.now, seq: nextSeq(subscriptions) })
    .where(and(active(input.userId), eq(subscriptions.feedId, input.feedId)))
    .returning({ id: subscriptions.id })
    .get();

  await clearUnsubscribedInbox(db, input);
  return ended !== undefined;
}

/**
 * 購読をやめたフィードの記事を、スターを付けたものを除いて受信箱から消す（unsubscribe の中身）。
 *
 * 有効な購読がないことを、DELETE と同じ文の中で確かめる。先に購読をやめてから消すまでの間に、
 * もう一度購読して最近の記事を補充し終えていたら、その受信箱は消さない。
 */
export async function clearUnsubscribedInbox(
  db: Database,
  input: { userId: string; feedId: string },
): Promise<void> {
  await db
    .delete(userArticles)
    .where(
      and(
        eq(userArticles.userId, input.userId),
        eq(userArticles.feedId, input.feedId),
        isNull(userArticles.starredAt),
        notExists(
          db
            .select({ one: sql`1` })
            .from(subscriptions)
            .where(and(active(input.userId), eq(subscriptions.feedId, input.feedId))),
        ),
      ),
    )
    .run();
}

/**
 * 購読に入れるフォルダの ID を、書き込みと同じ文の中で確かめる SQL の式。そのユーザーの
 * 消していないフォルダなら その ID、そうでなければ null になる。先に確かめてから書くと、その間に
 * フォルダを消された場合に、消したフォルダを指したままの購読が残る。
 */
export function activeFolderId(userId: string, folderId: string | null): SQL | null {
  if (folderId === null) return null;
  return sql`(select ${folders.id} from ${folders}
    where ${folders.id} = ${folderId}
      and ${folders.userId} = ${userId}
      and ${folders.deletedAt} is null)`;
}
