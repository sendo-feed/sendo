import {
  and,
  count,
  desc,
  eq,
  getTableColumns,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { notifySync, type SyncNotifier } from "../lib/sync-notify";
import { FIXED_VALUES } from "../platform/config-values";
import type { Database } from ".";
import { chunked } from "./chunk";
import { DB_NOW_MS, dbNow } from "./clock";
import { type Article, articles, feeds, subscriptions, userArticles } from "./schema";
import { nextSeq } from "./seq";

/*
 * ユーザーの受信箱（user_articles）。購読しているフィードの記事が人ごとに 1 行ずつ入り、
 * 既読・スター・変更番号を持つ（docs/decisions/accounts.md、docs/decisions/sync.md）。一覧と未読の数もここで読む。
 */

/**
 * 受信箱の記事。共有の記事の本体と、その人の既読・スター。取得の時刻を決めるためだけの印
 * （publishedTimeKnown）は、API に出さないので持たない
 */
export type InboxArticle = Omit<
  Article,
  "inCurrentFeed" | "reservedInboxBytes" | "publishedTimeKnown"
> & {
  readAt: Date | null;
  starredAt: Date | null;
  /** 受信箱に入った時刻（DB の時計） */
  receivedAt: Date;
};

/** 購読を始めたときに、受信箱に入れる記事の範囲 */
export const BACKFILL_PER_FEED = 50;
export const BACKFILL_DAYS = 30;

const ua = userArticles;

/** 列の名前を、INSERT の列の並びに書く形にする */
const columns = (...names: string[]) =>
  sql.join(
    names.map((name) => sql.identifier(name)),
    sql`, `,
  );

const INBOX_COLUMNS = columns(
  "user_id",
  "article_id",
  "feed_id",
  "published_at",
  "created_at",
  "seq",
  "read_seq",
);

/**
 * フィードの新しい記事を、購読している人の受信箱に配る。取得のジョブが記事を入れたあとに呼ぶ。
 *
 * どこまで配ったかをフィードに記録し（delivered_until）、次はその続きから配る。配るのが途中で
 * 落ちても、記録を進める前なので、次の取得で配り直せる（同じ行は飛ばす）。
 * 今（DB の時計）と同じミリ秒の記事まで配り、記録は 1 ミリ秒前までにする。同じミリ秒に
 * ほかの取得が入れた記事は、次に配り直す（同じ行は飛ばす）。
 */
export async function deliverNewArticles(
  db: Database,
  input: { feedId: string },
  notify?: SyncNotifier,
): Promise<void> {
  const upTo = (await dbNow(db)).getTime();
  const insert = sql`
    insert into ${ua} (${INBOX_COLUMNS})
    select ${subscriptions.userId}, ${articles.id}, ${articles.feedId}, ${articles.publishedAt},
      ${DB_NOW_MS}, ${nextSeq(ua)}, ${nextSeq(ua)}
    from ${articles}
    inner join ${subscriptions}
      on ${subscriptions.feedId} = ${articles.feedId} and ${subscriptions.deletedAt} is null
    where ${articles.feedId} = ${input.feedId}
      and ${articles.createdAt} > coalesce(
        (select ${feeds.deliveredUntil} from ${feeds} where ${feeds.id} = ${input.feedId}), -1)
      and ${articles.createdAt} <= ${upTo}
    on conflict do nothing
  `;
  if (notify) {
    const delivered = await db.all<{ userId: string }>(
      sql`${insert} returning ${sql.identifier("user_id")} as "userId"`,
    );
    await notifySync(notify, [...new Set(delivered.map(({ userId }) => userId))]);
  } else {
    await db.run(insert);
  }
  await db
    .update(feeds)
    .set({
      deliveredUntil: sql`max(coalesce(${feeds.deliveredUntil}, -1), ${upTo - 1})`,
    })
    .where(eq(feeds.id, input.feedId))
    .run();
}

/**
 * 購読を始めた人の受信箱に、すでに取り込んであった最近の記事を入れる。フィードごとに、
 * 直近 BACKFILL_DAYS 日の新しい順に BACKFILL_PER_FEED 件まで。
 *
 * 入れ終えたら購読に印（backfilled_at）を付ける。印のない購読だけを対象にするので、
 * 入れる途中で落ちても、もう一度呼べば入る（同じ行は飛ばす）。新しく作ったばかりのフィード
 * には記事がまだないので、印が付くだけになる。
 */
export async function backfillInbox(
  db: Database,
  input: { userId: string; feedIds: readonly string[]; now: Date },
): Promise<void> {
  const since = input.now.getTime() - BACKFILL_DAYS * 24 * 60 * 60 * 1000;
  for (const chunk of chunked(input.feedIds, null)) {
    const pending = await db
      .select({ id: subscriptions.id, feedId: subscriptions.feedId })
      .from(subscriptions)
      .where(
        and(
          eq(subscriptions.userId, input.userId),
          inArray(subscriptions.feedId, chunk),
          isNull(subscriptions.deletedAt),
          isNull(subscriptions.backfilledAt),
        ),
      )
      .all();
    if (pending.length === 0) continue;

    await insertRecentArticles(db, {
      userId: input.userId,
      feedIds: pending.map((row) => row.feedId),
      since,
    });
    await markBackfilled(db, {
      subscriptionIds: pending.map((row) => row.id),
      now: input.now,
    });
  }
}

/**
 * 補充済みの印を、補充の対象にした購読（ID）にだけ付ける。ユーザーとフィードで付けると、
 * 補充の途中で購読をやめてもう一度購読した場合に、補充していない新しい購読に印が付き、
 * 二度と補充されなくなる。
 */
export async function markBackfilled(
  db: Database,
  input: { subscriptionIds: readonly string[]; now: Date },
): Promise<void> {
  for (const chunk of chunked(input.subscriptionIds, null)) {
    await db
      .update(subscriptions)
      .set({ backfilledAt: input.now })
      .where(inArray(subscriptions.id, chunk))
      .run();
  }
}

/**
 * フィードの最近の記事を、ユーザーの受信箱に入れる（backfillInbox の中身）。
 *
 * 購読がまだ有効かを、INSERT と同じ文の中で確かめる。先に確かめてから入れると、その間に
 * 購読をやめて受信箱を掃除された場合に、やめた購読の記事を入れ直してしまう。
 */
export async function insertRecentArticles(
  db: Database,
  input: { userId: string; feedIds: readonly string[]; since: number },
): Promise<void> {
  if (input.feedIds.length === 0) return;
  const ids = sql.join(
    input.feedIds.map((id) => sql`${id}`),
    sql`, `,
  );
  const recent = sql.identifier("recent");
  const col = (name: string) => sql`${recent}.${sql.identifier(name)}`;
  await db.run(sql`
    insert into ${ua} (${INBOX_COLUMNS})
    select ${input.userId}, ${col("id")}, ${col("feed_id")}, ${col("published_at")},
      ${DB_NOW_MS}, ${nextSeq(ua)}, ${nextSeq(ua)}
    from (
      select ${articles.id}, ${articles.feedId}, ${articles.publishedAt},
        row_number() over (
          partition by ${articles.feedId}
          order by ${articles.publishedAt} desc, ${articles.id} desc
        ) as ${sql.identifier("rank")}
      from ${articles}
      where ${articles.feedId} in (${ids}) and ${articles.publishedAt} >= ${input.since}
    ) as ${recent}
    where ${col("rank")} <= ${BACKFILL_PER_FEED}
      and exists (
        select 1 from ${subscriptions}
        where ${subscriptions.userId} = ${input.userId}
          and ${subscriptions.feedId} = ${col("feed_id")}
          and ${subscriptions.deletedAt} is null
      )
    on conflict do nothing
  `);
}

/** 一覧で絞り込む記事の状態。all ならすべて */
type ArticleState = "all" | "unread" | "read" | "starred";

/** 一覧の期間と並び順に使う時刻 */
type ArticleDateField = "publishedAt" | "readAt";

/** 一覧のページ送りの位置。直前のページの最後の記事 */
export type ArticleCursor = { at: number; id: string };

/** そのユーザーの、フォルダに入っている購読のフィードの記事 */
export function inFolder(userId: string, folderId: string): SQL {
  return sql`${ua.feedId} in (
    select ${subscriptions.feedId} from ${subscriptions}
    where ${subscriptions.userId} = ${userId}
      and ${subscriptions.folderId} = ${folderId}
      and ${subscriptions.deletedAt} is null
  )`;
}

export const inboxSelection = {
  ...getTableColumns(articles),
  readAt: ua.readAt,
  starredAt: ua.starredAt,
  receivedAt: ua.createdAt,
};

export type ArticleListInput = {
  userId: string;
  feedId?: string | undefined;
  folderId?: string | undefined;
  /** このタグが付いている（自動で付いた・手で付けた）記事だけ。本人の有効なタグであることは呼ぶ側で確かめる */
  tagId?: string | undefined;
  state?: ArticleState | undefined;
  starred?: boolean | undefined;
  dateBy?: ArticleDateField | undefined;
  limit: number;
  cursor?: ArticleCursor | undefined;
  /** dateBy で選んだ時刻の範囲。since 以上、until 未満 */
  since?: Date | undefined;
  until?: Date | undefined;
};

export function inboxConditions(input: ArticleListInput): SQL[] {
  const dateBy = input.dateBy ?? "publishedAt";
  const dateColumn = ua[dateBy];
  const conditions: SQL[] = [eq(ua.userId, input.userId)];
  if (input.feedId !== undefined) conditions.push(eq(ua.feedId, input.feedId));
  if (input.folderId !== undefined) conditions.push(inFolder(input.userId, input.folderId));
  if (input.tagId !== undefined) {
    conditions.push(sql`exists (
      select 1 from article_tags at
      where at.tag_id = ${input.tagId} and at.user_id = ${input.userId}
        and at.article_id = ${ua.articleId} and at."on" = 1 and at.deleted_at is null
    )`);
  }
  if (input.state === "unread") conditions.push(isNull(ua.readAt));
  if (input.state === "read" || dateBy === "readAt") conditions.push(isNotNull(ua.readAt));
  if (input.state === "starred" || input.starred === true) conditions.push(isNotNull(ua.starredAt));
  if (input.starred === false) conditions.push(isNull(ua.starredAt));
  if (input.since !== undefined) conditions.push(gte(dateColumn, input.since));
  if (input.until !== undefined) conditions.push(lt(dateColumn, input.until));
  if (input.cursor !== undefined) {
    // どちらの時刻も DB では Unix 時刻のミリ秒。索引の時刻と ID を組にして範囲を指定する。
    conditions.push(
      sql`(${dateColumn}, ${ua.articleId}) < (${input.cursor.at}, ${input.cursor.id})`,
    );
  }
  return conditions;
}

export function inboxOrder(input: ArticleListInput): SQL[] {
  return [desc(ua[input.dateBy ?? "publishedAt"]), desc(ua.articleId)];
}

export function inboxPage<T extends InboxArticle>(
  rows: T[],
  input: ArticleListInput,
): { items: T[]; next: ArticleCursor | null } {
  const dateBy = input.dateBy ?? "publishedAt";
  const items = rows.slice(0, input.limit);
  const last = items.at(-1);
  const lastDate = last?.[dateBy];
  const next =
    rows.length > input.limit && last && lastDate ? { at: lastDate.getTime(), id: last.id } : null;
  return { items, next };
}

/** 受信箱を時刻と記事 ID の順に読み、直前のページの最後から続きを返す。 */
export async function listInbox(db: Database, input: ArticleListInput) {
  const rows = await db
    .select(inboxSelection)
    .from(ua)
    .innerJoin(articles, eq(articles.id, ua.articleId))
    .where(and(...inboxConditions(input)))
    .orderBy(...inboxOrder(input))
    .limit(input.limit + 1)
    .all();

  return inboxPage(rows, input);
}

/** 受信箱の記事を 1 件。その人の受信箱になければ undefined */
export async function getInboxArticle(
  db: Database,
  input: { userId: string; articleId: string },
): Promise<InboxArticle | undefined> {
  return db
    .select(inboxSelection)
    .from(ua)
    .innerJoin(articles, eq(articles.id, ua.articleId))
    .where(and(eq(ua.userId, input.userId), eq(ua.articleId, input.articleId)))
    .get();
}

/**
 * 記事の既読とスターを変える。指定しなかったほうは変えない。
 *
 * すでにその状態なら時刻を変えない。先に読んでから書くと、同時に届いた 2 つの「既読」が
 * どちらも未読を見て後の時刻で上書きするので、UPDATE の中で coalesce して残す。
 *
 * 既読・未読が変わったときは、read_seq も進める（まとめて既読の境界。markArticlesRead）。
 * 変わったかどうかも同じ文の中で、変える前の値で判定する。すでにその状態なら進めないので、
 * 同じ操作が送り直されても、手元に届いている記事がまとめて既読から外れない。
 * @returns 変えたあとの記事。その人の受信箱になければ undefined
 */
export async function setArticleState(
  db: Database,
  input: {
    userId: string;
    articleId: string;
    read?: boolean | undefined;
    starred?: boolean | undefined;
    now: Date;
  },
): Promise<InboxArticle | undefined> {
  const now = input.now.getTime();
  const set: { readAt?: SQL | null; starredAt?: SQL | null; seq?: SQL; readSeq?: SQL } = {};
  if (input.read !== undefined) {
    set.readAt = input.read ? sql`coalesce(${ua.readAt}, ${now})` : null;
    // SET の式は、どれも変える前の行の値で計算される
    const changes = input.read ? isNull(ua.readAt) : isNotNull(ua.readAt);
    set.readSeq = sql`case when ${changes} then ${nextSeq(ua)} else ${ua.readSeq} end`;
  }
  if (input.starred !== undefined) {
    set.starredAt = input.starred ? sql`coalesce(${ua.starredAt}, ${now})` : null;
  }
  if (Object.keys(set).length > 0) {
    set.seq = nextSeq(ua);
    const updated = await db
      .update(ua)
      .set(set)
      .where(and(eq(ua.userId, input.userId), eq(ua.articleId, input.articleId)))
      .returning({ articleId: ua.articleId })
      .get();
    if (!updated) return undefined;
  }
  return getInboxArticle(db, { userId: input.userId, articleId: input.articleId });
}

/**
 * まとめて既読にするときの境界。
 * - until：その時刻より前に受信箱に入った記事（記事の一覧の asOf を渡す）
 * - synced：同期で未読のまま手元に届いた記事（同期のカーソルの記事の位置を渡す。
 *   docs/decisions/sync.md の 6）。記事を送り切った位置（SyncPosition の done）に限る。送り切って
 *   いない位置では、既読・未読が境界より前に変わった記事でも、番号が後ろへ動いてまだ届いていない
 *   ことがある
 */
export type MarkReadBoundary = { until: Date } | { synced: { seq: number; id: string | null } };

/** まとめて既読にする範囲 */
export type MarkReadScope =
  | { ids: readonly string[] }
  | ({ subscriptionIds: readonly string[] } & Extract<MarkReadBoundary, { synced: unknown }>)
  | ({ feedId: string } & MarkReadBoundary)
  | ({ folderId: string } & MarkReadBoundary)
  | ({ all: true } & MarkReadBoundary);

/** IN 句に並べられる記事の ID の数。1 文の変数の数（db/chunk.ts の MAX_BOUND_PARAMETERS）から、ほかの条件の分を残す */
export const MAX_MARK_READ_IDS = FIXED_VALUES.markReadIdsCount.value;

/**
 * 受信箱の未読の記事をまとめて既読にする。1 つの UPDATE 文なので、途中までで止まることはない。
 *
 * 購読 ID を指定したときは、その ID がまだ有効な購読だけを見る。現在の所属を見ないので、
 * 押したあとに別の購読が同じワークスペースへ移っても既読にならない。
 * until を指定するときは、その時刻より前に受信箱へ入った記事だけを既読にする。一覧の応答の
 * asOf（DB の時計）を渡せば、一覧に出ていなかった記事は未読のまま残る。
 * @returns 既読にした記事の数
 */
export async function markArticlesRead(
  db: Database,
  input: { userId: string; scope: MarkReadScope; now: Date },
): Promise<number> {
  const { scope } = input;
  const conditions: SQL[] = [eq(ua.userId, input.userId), isNull(ua.readAt)];
  if ("ids" in scope) {
    if (scope.ids.length === 0) return 0;
    if (scope.ids.length > MAX_MARK_READ_IDS) {
      throw new RangeError(`at most ${MAX_MARK_READ_IDS} ids`);
    }
    conditions.push(inArray(ua.articleId, [...scope.ids]));
  } else if ("until" in scope) {
    // 境界と同じミリ秒の記事は、未読のまま残す側に倒す
    conditions.push(lt(ua.createdAt, scope.until));
  } else {
    // 同期で未読のまま手元に届いた記事。境界には、既読・未読が最後に変わったときの番号（read_seq）を
    // 使う。送り切った位置までにこの番号があり、今も未読なら、未読の状態で手元に届いている。
    // - 今の番号（seq）はスターを付けるなどで進むので、手元に届いている記事まで外れてしまう
    // - 受信箱に入ったときの番号は、未読に戻しても変わらないので、手元に既読として届いた記事や、
    //   既読だったので最初の同期で送らなかった記事を、ほかの端末で未読に戻したものまで既読にしてしまう
    // ほかの端末か自分かは区別しないので、同期のあとに自分で未読に戻した記事も外れる（未読のまま残る）
    const { seq, id } = scope.synced;
    const upTo =
      id === null
        ? lte(ua.readSeq, seq)
        : or(lt(ua.readSeq, seq), and(eq(ua.readSeq, seq), lte(ua.articleId, id)));
    if (upTo) conditions.push(upTo);
  }
  if (!("ids" in scope)) {
    if ("feedId" in scope) conditions.push(eq(ua.feedId, scope.feedId));
    if ("folderId" in scope) conditions.push(inFolder(input.userId, scope.folderId));
  }

  if ("subscriptionIds" in scope) {
    if (scope.subscriptionIds.length === 0) return 0;
    if (scope.subscriptionIds.length > MAX_MARK_READ_IDS) {
      throw new RangeError(`at most ${MAX_MARK_READ_IDS} subscription ids`);
    }
    const subscribedFeeds = db
      .select({ feedId: subscriptions.feedId })
      .from(subscriptions)
      .where(
        and(
          eq(subscriptions.userId, input.userId),
          isNull(subscriptions.deletedAt),
          inArray(subscriptions.id, [...scope.subscriptionIds]),
        ),
      );
    conditions.push(inArray(ua.feedId, subscribedFeeds));
  }

  const updated = await db
    .update(ua)
    .set({ readAt: input.now, seq: nextSeq(ua), readSeq: nextSeq(ua) })
    .where(and(...conditions))
    .returning({ id: ua.articleId })
    .all();
  return updated.length;
}

/**
 * 指定した記事の既読とスターを、まとめて変える。指定しなかったほうは変えない。
 * setArticleState と同じく、すでにその状態なら時刻を変えず、既読・未読が変わったときだけ
 * read_seq を進める。どれも、変える前の行の値で同じ文の中で判定する。
 * @returns 変えた記事の数（その人の受信箱にないものは数えない）
 */
export async function setArticlesState(
  db: Database,
  input: {
    userId: string;
    target: { articleIds: readonly string[] };
    read?: boolean | undefined;
    starred?: boolean | undefined;
    now: Date;
  },
): Promise<number> {
  if (input.read === undefined && input.starred === undefined) return 0;
  const now = input.now.getTime();
  const set: { readAt?: SQL | null; starredAt?: SQL | null; seq: SQL; readSeq?: SQL } = {
    seq: nextSeq(ua),
  };
  if (input.read !== undefined) {
    set.readAt = input.read ? sql`coalesce(${ua.readAt}, ${now})` : null;
    const changes = input.read ? isNull(ua.readAt) : isNotNull(ua.readAt);
    set.readSeq = sql`case when ${changes} then ${nextSeq(ua)} else ${ua.readSeq} end`;
  }
  if (input.starred !== undefined) {
    set.starredAt = input.starred ? sql`coalesce(${ua.starredAt}, ${now})` : null;
  }

  let updated = 0;
  for (const chunk of chunked(input.target.articleIds, null)) {
    const rows = await db
      .update(ua)
      .set(set)
      .where(and(eq(ua.userId, input.userId), inArray(ua.articleId, [...chunk])))
      .returning({ articleId: ua.articleId })
      .all();
    updated += rows.length;
  }
  return updated;
}

/**
 * 受信箱の未読の数。byFeed はフィードごとの数（未読のないフィードは含まない）、total はその合計。
 * total は GET /api/v1/unread-counts の total と、ベルの通知の app_badge（docs/decisions/
 * notifications.md の 14）で使い、どちらも同じ数え方にする
 */
export async function countUnread(
  db: Database,
  userId: string,
): Promise<{ total: number; byFeed: Map<string, number> }> {
  const rows = await db
    .select({ feedId: ua.feedId, unread: count() })
    .from(ua)
    .where(and(eq(ua.userId, userId), isNull(ua.readAt)))
    .groupBy(ua.feedId)
    .all();
  return {
    total: rows.reduce((sum, row) => sum + row.unread, 0),
    byFeed: new Map(rows.map((row) => [row.feedId, row.unread])),
  };
}
