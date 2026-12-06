/**
 * 保存容量の使用量と、古い記事の片付け（docs/decisions/retention.md）。使用量は DB のトリガーで集計し、保存の前にも
 * 上限を確かめる。フィードごとの使用量もトリガーで数え、取り込みの書き込みはフィードの予算（決定の 8）でも同じ文で
 * 断る（数えるもの・断るものと、スター付きの記事の扱いは migrations/0126_feed-storage-triggers.sql の先頭。あとから付く
 * 行も断り、断った記事だけを後回しにする。migrations/0129_feed-budget-attached.sql と db/feed-budget.ts。フィードの
 * カテゴリだけは予算で断らず数える。db/article-categories.ts）。
 * 古いスターなしの記事を片付けるのは、保存容量が圧迫したときだけ。受信箱の行を消してから、どの
 * 受信箱にも残っていない記事を消す。スター付きとフィード掲載中の記事は保護する。一度に消す量と 1 日の回数を抑える。
 * 同期の消した記録の回収は retention.ts
 */
import { sql } from "drizzle-orm";
import { FIXED_VALUES } from "../platform/config-values";
import { type Database, getRow } from ".";
import { DB_NOW_MS } from "./clock";

/** 書き込みと同時にトリガーが集計した使用量。未集計の本文があれば削除しない */
export async function readStorageUsage(
  db: Database,
): Promise<{ bytes: number; unmeasured: number; reclaiming: boolean; limitBytes: number }> {
  const row = await getRow<{
    bytes: number;
    unmeasured: number;
    reclaiming: boolean;
    limitBytes: number;
  }>(
    db,
    sql`
    select bytes, reclaiming, limit_bytes as limitBytes, (select count(*) from content_sizes where bytes is null) as unmeasured
    from storage_usage where id = 1
  `,
  );
  if (!row) throw new Error("storage accounting is not initialized");
  return row;
}

/**
 * 保存のトリガーも同じ上限を見る。設定を読み違えたときは既定に戻さず呼ぶ側で例外にする。
 * 数だけを渡したときは、フィードの予算（docs/decisions/retention.md の 8）も同じ値にする（全体の上限だけを見るテスト用）
 */
export async function configureStorage(
  db: Database,
  limits: number | { limitBytes: number; feedLimitBytes: number },
): Promise<void> {
  const { limitBytes, feedLimitBytes } =
    typeof limits === "number" ? { limitBytes: limits, feedLimitBytes: limits } : limits;
  await db.run(sql`update storage_usage set limit_bytes = ${limitBytes}, feed_limit_bytes = ${feedLimitBytes}
    where id = 1 and (limit_bytes != ${limitBytes} or feed_limit_bytes != ${feedLimitBytes})`);
}

/**
 * フィードの使用量と予算（docs/decisions/retention.md の 8）。使用量は、書き込みと同時にトリガーが数えたもので、
 * スター付きの記事の分は含まない。フィードがなければ undefined
 */
export async function readFeedStorageUsage(
  db: Database,
  feedId: string,
): Promise<{ bytes: number; limitBytes: number } | undefined> {
  return getRow<{ bytes: number; limitBytes: number }>(
    db,
    sql`select u.bytes, s.feed_limit_bytes as limitBytes from feed_storage_usage u, storage_usage s
      where u.feed_id = ${feedId} and s.id = 1`,
  );
}

// フィードに載っている記事と、誰かがスターを付けた記事は候補にしない。
const evictable = sql`(
  a.in_current_feed = 0 or not exists (
    select 1 from subscriptions s where s.feed_id = a.feed_id and s.deleted_at is null
  )
) and not exists (
  select 1 from user_articles u where u.article_id = a.id and u.starred_at is not null
)`;

/** 古い順に候補を読む。削除と同じ文でも条件を確かめ直す */
export async function readEvictionCandidates(
  db: Database,
  limit: number,
  desiredBytes = Number.POSITIVE_INFINITY,
): Promise<string[]> {
  // トリガーの集計と同じ文字列のバイト数を使い、長い日本語の項目を固定 2 KiB と見積もらない。
  const fields = [
    "id",
    "feed_id",
    "guid",
    "url",
    "title",
    "summary",
    "author",
    "thumbnail_url",
    "content_key",
  ];
  const metadata = sql.join(
    fields.map((field) => sql`coalesce(length(cast(a.${sql.identifier(field)} as blob)), 0)`),
    sql` + `,
  );
  // 1 行の見積もりは、容量のトリガーと同じ値（docs/decisions/retention.md の 2。一覧の固定の値）
  const row = {
    article: FIXED_VALUES.articleRowBytes.value,
    inbox: FIXED_VALUES.inboxRowBytes.value,
    removal: FIXED_VALUES.removalRowBytes.value,
    extraction: FIXED_VALUES.extractionRowBytes.value,
    content: FIXED_VALUES.contentRowBytes.value,
    candidate: FIXED_VALUES.candidateRowBytes.value,
    category: FIXED_VALUES.feedCategoryRowBytes.value,
    analysis: FIXED_VALUES.analysisRowBytes.value,
    language: FIXED_VALUES.articleLanguageRowBytes.value,
    translation: FIXED_VALUES.articleTranslationRowBytes.value,
    similarity: FIXED_VALUES.tagSimilarityRowBytes.value,
  };
  const rows = await db.all<{ id: string; bytes: number }>(sql`select a.id,
    ${row.article} + ${metadata} + a.reserved_inbox_bytes + a.reserved_inbox_bytes
    + coalesce((select bytes + article_bytes + ${row.content} from content_sizes where key = a.content_key), 0)
    + coalesce((select s.bytes + s.article_bytes + ${row.content} from article_pdfs p
      join content_sizes s on s.key = p.key where p.article_id = a.id), 0)
    + coalesce((select length(cast(html as blob)) + ${row.extraction} from page_contents where article_id = a.id), 0)
    + (select count(*) * ${row.language} from article_languages where article_id = a.id)
    + coalesce((select ${row.analysis} + coalesce(length(embedding), 0) from article_analyses where article_id = a.id), 0)
    + coalesce((select sum(${row.candidate} + length(cast(key as blob)) + length(cast(surface as blob)))
      from article_candidates where article_id = a.id), 0)
    + coalesce((select sum(${row.category} + length(cast(name as blob))) from article_categories
      where article_id = a.id), 0)
    + coalesce((select ${row.translation} + coalesce(length(cast(t.title as blob)), 0)
      + coalesce(length(cast(t.summary as blob)), 0) + coalesce(length(cast(t.model as blob)), 0)
      + coalesce(length(cast(t.content as blob)), 0)
      from article_translations t where t.article_id = a.id), 0)
    + coalesce((select bytes from article_search_documents where article_id = a.id), 0)
    + (select count(*) * ${row.similarity} from tag_similarities where article_id = a.id)
    + (select count(*) * ${row.inbox} from user_articles u where u.article_id = a.id)
    - (select count(*) * ${row.removal} from user_articles u where u.article_id = a.id
      and not exists (select 1 from user_article_removals r where r.user_id = u.user_id and r.article_id = u.article_id))
    as bytes from articles a
    where ${evictable} order by a.created_at, a.id limit ${limit}`);
  const ids: string[] = [];
  let bytes = 0;
  for (const row of rows) {
    if (bytes >= desiredBytes) break;
    ids.push(row.id);
    bytes += row.bytes;
  }
  return ids;
}

/**
 * フィードの予算による片付け（docs/decisions/retention.md の 8）の候補。そのフィードの記事を古い順に読み、消すとフィードの
 * 使用量から減る量（記事とそれに付く行、本文・PDF の確保。トリガーの集計と同じビューで求める）を足して、desiredBytes に
 * 届くまでを返す。守る記事は全体の片付けと同じ。削除と同じ文でも条件を確かめ直す
 */
export async function readFeedEvictionCandidates(
  db: Database,
  feedId: string,
  limit: number,
  desiredBytes: number,
): Promise<string[]> {
  const rows = await db.all<{ id: string; bytes: number }>(sql`select a.id,
    (select v.attached_bytes + v.content_bytes from article_feed_storage v where v.article_id = a.id) as bytes
    from articles a where a.feed_id = ${feedId} and ${evictable}
    order by a.created_at, a.id limit ${limit}`);
  const ids: string[] = [];
  let bytes = 0;
  for (const row of rows) {
    if (bytes >= desiredBytes) break;
    ids.push(row.id);
    bytes += row.bytes;
  }
  return ids;
}

/**
 * 受信箱を先に、共有の記事を後に消す。競合してスター・受信箱が増えた記事は保護する。owner を渡すと、片付けの所有権を
 * 持ち、使用量がまだ目標を超えているときだけ消す（feedId があればそのフィードの予算による片付けで、そのフィードの記事だけ）
 */
export async function evictArticles(
  db: Database,
  ids: readonly string[],
  owner?: { token: string; feedId?: string },
): Promise<{ inbox: number; articles: number }> {
  if (ids.length === 0) return { inbox: 0, articles: 0 };
  const target = FIXED_VALUES.storageReclaimTargetRatio.value;
  const owned =
    owner === undefined
      ? sql`1`
      : owner.feedId === undefined
        ? sql`exists (
    select 1 from storage_usage where id = 1 and reclaim_token = ${owner.token}
      and reclaim_until > ${DB_NOW_MS}
      and bytes > limit_bytes * ${target}
  )`
        : sql`a.feed_id = ${owner.feedId} and exists (
    select 1 from feed_storage_reclaims r, feed_storage_usage u, storage_usage s
    where r.feed_id = ${owner.feedId} and r.reclaim_token = ${owner.token} and r.reclaim_until > ${DB_NOW_MS}
      and u.feed_id = r.feed_id and s.id = 1 and u.bytes > s.feed_limit_bytes * ${target}
  )`;
  const chosen = sql`a.id in (select value from json_each(${JSON.stringify(ids)}))`;
  const inbox = await db.all<{ id: string }>(sql`delete from user_articles
    where article_id in (select a.id from articles a where ${chosen} and ${evictable} and ${owned})
    returning article_id as id`);
  const articles = await db.all<{ id: string }>(sql`delete from articles
    where id in (select a.id from articles a where ${chosen} and ${evictable} and ${owned}
      and not exists (select 1 from user_articles u where u.article_id = a.id))
    returning id`);
  return { inbox: inbox.length, articles: articles.length };
}

/** SQLite の容量拒否。Drizzle はドライバの例外を cause に包む */
export function isStorageLimitError(error: unknown): boolean {
  let cause = error;
  for (let depth = 0; depth < 8 && cause instanceof Error; depth++) {
    if (cause.message.includes("SENDO_STORAGE_LIMIT")) return true;
    cause = cause.cause;
  }
  return false;
}
