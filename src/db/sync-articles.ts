/**
 * 差分同期（docs/decisions/sync.md）の、記事の読み手。記事は、受信箱の行と、受信箱から消えた記録の 2 つの表
 * から読み、記事の本体と、配る翻訳（docs/decisions/sync.md の 10）を付ける。
 * 宣言は src/db/sync-tables.ts の一覧にある
 */
import {
  type AnyColumn,
  and,
  asc,
  eq,
  getTableColumns,
  gt,
  isNotNull,
  isNull,
  lte,
  ne,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { getRow } from ".";
import type { InboxArticle } from "./inbox";
import {
  type ArticleTranslation,
  articles,
  articleTranslations,
  removalHorizons,
  userArticleRemovals,
  userArticles,
} from "./schema";
import { after, type SyncPosition, type SyncReadContext, type TableReader } from "./sync-reader";
import type { TranslationFailure } from "./translations";

/**
 * 同期で返す記事。受信箱の行か、受信箱から消えた記録（docs/decisions/sync.md の 3）。
 * クライアントは、消えた記録が届いたときだけ手元の記事を消す
 */
export type SyncArticle =
  | { deleted: false; article: InboxArticle; translation: SyncTranslation | null }
  | { deleted: true; id: string };

/**
 * 記事に付けて配る翻訳（docs/decisions/sync.md の 10、translation.md の 14）。訳文の行のない記事と
 * skipped の記事には付けない（null）
 */
export type SyncTranslation = {
  /** 決めたときの主言語（ISO 639-1、判定できなければ und） */
  language: string;
  status: "queued" | "translating" | "translated" | "untranslated";
  title: string | null;
  summary: string | null;
  translatedAt: Date | null;
  /** 訳し直したか（docs/decisions/translation.md の 6） */
  retranslated: boolean;
  /**
   * 訳せなかった理由（docs/decisions/translation.md の 17）。untranslated で理由のある行だけ。ほかの状態
   * では、行に残っていても付けない（untranslated のときだけ意味を持つ）
   */
  failure: TranslationFailure | null;
  /**
   * 訳したときのモデルと思考量（docs/decisions/translation.md の 18）。訳文のある行（訳した時刻のある行。
   * 訳し直しの最中も、もとの訳文の条件）だけ。訳文のない行と、思考量を残していない行は null
   */
  model: string | null;
  effort: string | null;
};

const t = articleTranslations;

/** 記事の行に左結合して、配る翻訳の列を読む */
const translationColumns = {
  translationStatus: t.status,
  translationLanguage: t.language,
  translationTitle: t.title,
  translationSummary: t.summary,
  translationTranslatedAt: t.translatedAt,
  translationRetranslated: t.retranslated,
  translationFailureKind: t.failureKind,
  translationFailureCategory: t.failureCategory,
  translationFailureStage: t.failureStage,
  translationModel: t.model,
  translationEffort: t.effort,
};

/** 配る翻訳だけを結ぶ条件（skipped の行は付けない） */
const deliveredTranslation = (articleId: AnyColumn | SQL) =>
  and(eq(t.articleId, articleId), ne(t.status, "skipped"));

function toSyncTranslation(row: {
  translationStatus: ArticleTranslation["status"] | null;
  translationLanguage: string | null;
  translationTitle: string | null;
  translationSummary: string | null;
  translationTranslatedAt: Date | null;
  translationRetranslated: boolean | null;
  translationFailureKind: TranslationFailure["kind"] | null;
  translationFailureCategory: string | null;
  translationFailureStage: TranslationFailure["stage"] | null;
  translationModel: string | null;
  translationEffort: string | null;
}): SyncTranslation | null {
  const status = row.translationStatus;
  if (status === null || status === "skipped" || row.translationLanguage === null) return null;
  // 条件は訳文のある行だけで意味を持つ（訳文のない行に残っていても付けない）
  const translated = row.translationTranslatedAt !== null;
  return {
    language: row.translationLanguage,
    status,
    title: row.translationTitle,
    summary: row.translationSummary,
    translatedAt: row.translationTranslatedAt,
    retranslated: row.translationRetranslated === true,
    failure:
      status === "untranslated" &&
      row.translationFailureKind !== null &&
      row.translationFailureStage !== null
        ? {
            kind: row.translationFailureKind,
            category: row.translationFailureCategory,
            stage: row.translationFailureStage,
          }
        : null,
    model: translated ? row.translationModel : null,
    effort: translated ? row.translationEffort : null,
  };
}

// 記事は、受信箱の行と、受信箱から消えた記録の 2 つの表から読む。番号は同じ並び（消えた記録の
// 番号は受信箱の表の続きから振る）なので、(seq, id) の順に混ぜれば 1 つの表として送れる
export type ArticleRow = { seq: number; id: string; item: SyncArticle };

/** 記事の読み手 */
export function articleReader(ctx: SyncReadContext): TableReader<ArticleRow> {
  const { db, userId, since } = ctx;
  const ua = userArticles;
  const removals = userArticleRemovals;

  /** 最初の同期：受信箱の行のうち、手元に置く範囲（未読・スター・直近）だけを読む */
  const readInitialArticles = async (
    at: SyncPosition,
    upTo: number,
    limit: number,
  ): Promise<ArticleRow[]> => {
    const rows = await db
      .select({
        ...getTableColumns(articles),
        readAt: ua.readAt,
        starredAt: ua.starredAt,
        receivedAt: ua.createdAt,
        seq: ua.seq,
        ...translationColumns,
      })
      .from(ua)
      .innerJoin(articles, eq(articles.id, ua.articleId))
      .leftJoin(t, deliveredTranslation(ua.articleId))
      .where(
        and(
          eq(ua.userId, userId),
          after(ua.seq, ua.articleId, at),
          lte(ua.seq, upTo),
          or(isNull(ua.readAt), isNotNull(ua.starredAt), gt(ua.createdAt, since)),
        ),
      )
      .orderBy(asc(ua.seq), asc(ua.articleId))
      .limit(limit)
      .all();
    return rows.map(
      ({
        seq,
        translationStatus,
        translationLanguage,
        translationTitle,
        translationSummary,
        translationTranslatedAt,
        translationRetranslated,
        translationFailureKind,
        translationFailureCategory,
        translationFailureStage,
        translationModel,
        translationEffort,
        ...article
      }) => ({
        seq,
        id: article.id,
        item: {
          deleted: false,
          article,
          translation: toSyncTranslation({
            translationStatus,
            translationLanguage,
            translationTitle,
            translationSummary,
            translationTranslatedAt,
            translationRetranslated,
            translationFailureKind,
            translationFailureCategory,
            translationFailureStage,
            translationModel,
            translationEffort,
          }),
        },
      }),
    );
  };

  /**
   * 差分：位置より後に変わった受信箱の行と、消えた記録を、混ぜて (seq, id) の順に読む。
   *
   * 2 つの表は必ず 1 つの文で読む（SQLite は文ごとに、ある時点の状態を読む）。別々の文で読むと、その
   * 間に入った新着が、あとから入った消えた記録より小さい番号のまま取り残され、カーソルがその先へ
   * 進んで取りこぼす（#25 のレビュー）。
   */
  const readArticleChanges = async (at: SyncPosition, limit: number): Promise<ArticleRow[]> => {
    const c = sql.identifier("changes");
    const col = (name: string) => sql`${c}.${sql.identifier(name)}`;
    // それぞれの表から limit 件ずつ読めば、混ぜた先頭の limit 件はそろっている
    const branch = (table: typeof ua | typeof removals, removed: 0 | 1) => sql`
      select * from (
        select ${table.seq} as seq, ${table.articleId} as article_id,
          ${sql.raw(String(removed))} as removed
        from ${table}
        where ${table.userId} = ${userId} and ${after(table.seq, table.articleId, at)}
        order by ${table.seq}, ${table.articleId}
        limit ${limit}
      )`;
    const rows = await db
      .select({
        seq: sql<number>`${col("seq")}`,
        changedId: sql<string>`${col("article_id")}`,
        removed: sql<number>`${col("removed")}`,
        ...getTableColumns(articles),
        readAt: ua.readAt,
        starredAt: ua.starredAt,
        receivedAt: ua.createdAt,
        ...translationColumns,
      })
      .from(sql`(${branch(ua, 0)} union all ${branch(removals, 1)}) as ${c}`)
      .leftJoin(
        ua,
        and(
          sql`${col("removed")} = 0`,
          eq(ua.userId, userId),
          eq(ua.articleId, sql`${col("article_id")}`),
        ),
      )
      .leftJoin(
        articles,
        and(sql`${col("removed")} = 0`, eq(articles.id, sql`${col("article_id")}`)),
      )
      .leftJoin(t, and(sql`${col("removed")} = 0`, deliveredTranslation(sql`${col("article_id")}`)))
      .orderBy(asc(col("seq")), asc(col("article_id")))
      .limit(limit)
      .all();

    return rows.map((row): ArticleRow => {
      const { seq, changedId: id } = row;
      if (row.removed) return { seq, id, item: { deleted: true, id } };
      // 同じ文で読むので、受信箱の行には必ず受信箱の状態と記事がある（外部キー）
      const { feedId, guid, publishedAt, createdAt, receivedAt } = row;
      if (
        feedId === null ||
        guid === null ||
        publishedAt === null ||
        createdAt === null ||
        receivedAt === null
      ) {
        throw new Error(`inbox row without its article: ${id}`);
      }
      const article: InboxArticle = {
        id,
        feedId,
        guid,
        url: row.url,
        title: row.title,
        summary: row.summary,
        author: row.author,
        thumbnailUrl: row.thumbnailUrl,
        publishedAt,
        createdAt,
        contentKey: row.contentKey,
        readAt: row.readAt,
        starredAt: row.starredAt,
        receivedAt,
      };
      return { seq, id, item: { deleted: false, article, translation: toSyncTranslation(row) } };
    });
  };

  return {
    // 最初の同期では、消えた記録は送らない（手元にまだ何もない）
    readInitial: readInitialArticles,
    readDelta: readArticleChanges,
    position: (row) => ({ seq: row.seq, id: row.id }),
    // 受信箱の行と消えた記録の両方の最大を、1 つの文で読む。消えた記録を回収した下限も含める。
    // 最初の同期を、下限より前の位置で終えると、続きの差分で最初から同期し直しを求められ続ける
    // （回収した記録が、その人の最大だった場合など）
    maxSeq: async () => {
      const row = await getRow<{ value: number }>(
        db,
        sql`select max(
          coalesce((select max(${ua.seq}) from ${ua} where ${ua.userId} = ${userId}), 0),
          coalesce((select max(${removals.seq}) from ${removals} where ${removals.userId} = ${userId}), 0),
          coalesce((select ${removalHorizons.seq} from ${removalHorizons} where ${removalHorizons.userId} = ${userId}), 0)
        ) as value`,
      );
      return row?.value ?? 0;
    },
  };
}
