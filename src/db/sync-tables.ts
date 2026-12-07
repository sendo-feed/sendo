/**
 * 同期する表の一覧（docs/decisions/sync.md）。nextSeq で自分の変更番号（seq）を振り、同期で届ける表は、ここで宣言する。
 * 1 つの項目は、その表の `/sync` に要るもの（カーソルの 1 文字の鍵、件数の上限、変わった行と消えた行の読み手、
 * 期限切れを決める horizon、応答の鍵とスキーマ、include の旗）をすべて持つ（型は src/db/sync-reader.ts の
 * SyncTableSpec。欠けると型で落ちる）。
 *
 * この一覧から作るもの：src/db/seq.ts の SeqTable（nextSeq に渡せる表）、src/db/sync.ts の読み方と期限切れの
 * 判定、src/api/sync.ts のカーソルの符号と応答、test/db/seq-floors.test.ts の表ごとの行を作る道具。
 * src/db/sync.ts と src/api/sync.ts には表の名前を書かない（test/db/sync-tables.test.ts が確かめる）。
 * 表を足したら、ここに項目を足し、下限のトリガーと seq だけのインデックス（<表>_seq_idx）をマイグレーションで付け、
 * テストの道具を足す（道具を足さないと型で落ち、インデックスがないと test/multi-user.test.ts が落ちる）。
 * 一覧の順は、カーソルの鍵の順、応答のスキーマの項目の順、include の旗の順になる。順を変えると、返すカーソルの
 * 文字と spec/openapi.json が変わるので、足すときは末尾に足す。
 * seq の列を持つが自分では番号を振らない表（ほかの表の続きの番号を使う受信箱の消した記録や、回収した位置）は、
 * ここに入れず、テストの除く表に理由とともに書く（書かないとテストが落ちる）。
 *
 * 応答の要素のスキーマと作り方は src/api/sync-schemas.ts に置き、ここから読み込む
 */
import { and, asc, eq, isNull, notExists, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import {
  DefaultWorkspaceOnSubscribeSchema,
  SyncArticleSchema,
  SyncArticleTagSchema,
  SyncBellSchema,
  SyncFeedSchema,
  SyncFolderSchema,
  SyncSavedPageSchema,
  SyncSettingSchema,
  SyncTagSchema,
  SyncWorkspaceSchema,
  toSyncArticle,
  toSyncArticleTag,
  toSyncBell,
  toSyncFeed,
  toSyncFolder,
  toSyncSavedPage,
  toSyncSetting,
  toSyncTag,
  toSyncWorkspace,
  WORKSPACES_INCLUDE,
} from "../api/sync-schemas";
import { type ArticleTag, readArticleTagHorizon } from "./article-tags";
import { type ActiveBell, readBellHorizon } from "./bells";
import { readRemovalHorizon } from "./retention";
import { readSavedPageHorizon, type SavedPage, toSavedPage } from "./saved";
import {
  articleTagHorizons,
  articleTags,
  bellHorizons,
  bells,
  clientSettings,
  feeds,
  folders,
  savedPageHorizons,
  savedPages,
  settingHorizons,
  subscriptions,
  tagHorizons,
  tags,
  userArticles,
  workspaces,
} from "./schema";
import { readSettingHorizon } from "./settings";
import { articleReader } from "./sync-articles";
import {
  defineSyncTable,
  maxSeqOf,
  maxSeqWithHorizon,
  START_OF_CHANGES,
  singleTable,
} from "./sync-reader";
import { type ActiveTag, readTagHorizon } from "./tags";

/** 同期で返す設定の項目。消した印の付いた項目には、値がない（docs/decisions/settings.md の 4） */
export type SyncSetting = { deviceType: string; name: string } & (
  | { deleted: false; json: string }
  | { deleted: true }
);

export type SyncSavedPage = (SavedPage & { deleted: false }) | { id: string; deleted: true };

export type SyncBell = (ActiveBell & { deleted: false }) | { id: string; deleted: true };

export type SyncTag = (ActiveTag & { deleted: false }) | { id: string; deleted: true };

export type SyncArticleTag = (ArticleTag & { deleted: false }) | { id: string; deleted: true };

const foldersSpec = defineSyncTable({
  table: folders,
  name: "folders",
  cursorKey: "f",
  inFirstCursor: true,
  limit: 500,
  include: null,
  reader: (ctx) =>
    singleTable({
      seq: folders.seq,
      id: folders.id,
      initialFilter: isNull(folders.deletedAt),
      read: (where, limit) =>
        ctx.db
          .select()
          .from(folders)
          .where(and(eq(folders.userId, ctx.userId), where))
          .orderBy(asc(folders.seq), asc(folders.id))
          .limit(limit)
          .all(),
      position: (row) => ({ seq: row.seq, id: row.id }),
      maxSeq: () => maxSeqOf(ctx, folders),
    }),
  toItem: (row) => row,
  horizon: null,
  response: { key: "folders", schema: SyncFolderSchema, toResponse: toSyncFolder },
});

const subscriptionsSpec = defineSyncTable({
  table: subscriptions,
  name: "subscriptions",
  cursorKey: "s",
  inFirstCursor: true,
  limit: 500,
  include: null,
  reader: (ctx) => {
    const current = alias(subscriptions, "current");
    return singleTable({
      seq: subscriptions.seq,
      id: subscriptions.id,
      initialFilter: isNull(subscriptions.deletedAt),
      // API では購読をフィードの ID で返すので、購読し直したフィードには、やめた古い行と今の行の
      // 2 つが同じ ID で並ぶ。今の行があるのに古い行の「消した」を送ると、クライアントから今の購読が
      // 消える。古い行の番号があとから進んでも食い違わないよう、今の行があれば古い行は送らない
      deltaFilter: or(
        isNull(subscriptions.deletedAt),
        notExists(
          ctx.db
            .select({ one: sql`1` })
            .from(current)
            .where(
              and(
                eq(current.userId, ctx.userId),
                eq(current.feedId, subscriptions.feedId),
                isNull(current.deletedAt),
              ),
            ),
        ),
      ),
      read: (where, limit) =>
        ctx.db
          .select({ subscription: subscriptions, feed: feeds })
          .from(subscriptions)
          .innerJoin(feeds, eq(subscriptions.feedId, feeds.id))
          .where(and(eq(subscriptions.userId, ctx.userId), where))
          .orderBy(asc(subscriptions.seq), asc(subscriptions.id))
          .limit(limit)
          .all(),
      position: (row) => ({ seq: row.subscription.seq, id: row.subscription.id }),
      maxSeq: () => maxSeqOf(ctx, subscriptions),
    });
  },
  toItem: (row) => ({ ...row.subscription, feed: row.feed }),
  horizon: null,
  response: { key: "feeds", schema: SyncFeedSchema, toResponse: toSyncFeed },
});

const articlesSpec = defineSyncTable({
  table: userArticles,
  name: "articles",
  cursorKey: "a",
  inFirstCursor: true,
  limit: 300,
  include: null,
  reader: articleReader,
  toItem: (row) => row.item,
  horizon: { read: readRemovalHorizon, collected: "before" },
  response: { key: "articles", schema: SyncArticleSchema, toResponse: toSyncArticle },
});

const settingsSpec = defineSyncTable({
  table: clientSettings,
  name: "settings",
  // 設定を足す前に作られたカーソルには、ない。そのときは、設定だけを最初から送る
  // （全体を同期し直させない。docs/decisions/settings.md の 4）
  cursorKey: "c",
  inFirstCursor: false,
  limit: 500,
  include: null,
  reader: (ctx) =>
    singleTable({
      seq: clientSettings.seq,
      id: clientSettings.id,
      initialFilter: isNull(clientSettings.deletedAt),
      read: (where, limit) =>
        ctx.db
          .select()
          .from(clientSettings)
          .where(and(eq(clientSettings.userId, ctx.userId), where))
          .orderBy(asc(clientSettings.seq), asc(clientSettings.id))
          .limit(limit)
          .all(),
      position: (row) => ({ seq: row.seq, id: row.id }),
      maxSeq: () => maxSeqWithHorizon(ctx, clientSettings, settingHorizons),
    }),
  toItem: (row): SyncSetting => {
    const { deviceType, name } = row;
    return row.deletedAt === null && row.value !== null
      ? { deviceType, name, deleted: false, json: row.value }
      : { deviceType, name, deleted: true };
  },
  horizon: { read: readSettingHorizon, collected: "beforeOrMidway" },
  response: { key: "settings", schema: SyncSettingSchema, toResponse: toSyncSetting },
});

const savedPagesSpec = defineSyncTable({
  table: savedPages,
  name: "savedPages",
  cursorKey: "p",
  inFirstCursor: false,
  limit: 100,
  include: "includeSaved",
  reader: (ctx) =>
    singleTable({
      seq: savedPages.seq,
      id: savedPages.id,
      initialFilter: isNull(savedPages.deletedAt),
      read: (where, limit) =>
        ctx.db
          .select()
          .from(savedPages)
          .where(and(eq(savedPages.userId, ctx.userId), where))
          .orderBy(asc(savedPages.seq), asc(savedPages.id))
          .limit(limit)
          .all(),
      position: (row) => ({ seq: row.seq, id: row.id }),
      maxSeq: () => maxSeqWithHorizon(ctx, savedPages, savedPageHorizons),
    }),
  toItem: (row): SyncSavedPage =>
    row.deletedAt === null
      ? { ...toSavedPage(row), deleted: false }
      : { id: row.id, deleted: true },
  horizon: { read: readSavedPageHorizon, collected: "before" },
  response: { key: "savedPages", schema: SyncSavedPageSchema, toResponse: toSyncSavedPage },
});

const workspacesSpec = defineSyncTable({
  table: workspaces,
  name: "workspaces",
  cursorKey: "w",
  inFirstCursor: false,
  limit: 500,
  include: WORKSPACES_INCLUDE,
  // 位置のない既存のカーソルでは、購読とワークスペースを番号0から送り、購読に所属を補う
  // （docs/decisions/workspaces.md の 6）
  whenMissing: { position: START_OF_CHANGES, restart: ["subscriptions"] },
  reader: (ctx) =>
    singleTable({
      seq: workspaces.seq,
      id: workspaces.id,
      initialFilter: isNull(workspaces.deletedAt),
      read: (where, limit) =>
        ctx.db
          .select()
          .from(workspaces)
          .where(and(eq(workspaces.userId, ctx.userId), where))
          .orderBy(asc(workspaces.seq), asc(workspaces.id))
          .limit(limit)
          .all(),
      position: (row) => ({ seq: row.seq, id: row.id }),
      maxSeq: () => maxSeqOf(ctx, workspaces),
    }),
  toItem: (row) => row,
  horizon: null,
  response: {
    key: "workspaces",
    schema: SyncWorkspaceSchema,
    toResponse: toSyncWorkspace,
    extra: {
      key: "defaultWorkspaceOnSubscribe",
      schema: DefaultWorkspaceOnSubscribeSchema,
      value: true,
    },
  },
});

const bellsSpec = defineSyncTable({
  table: bells,
  name: "bells",
  cursorKey: "b",
  inFirstCursor: false,
  limit: 500,
  include: "includeBells",
  reader: (ctx) =>
    singleTable({
      seq: bells.seq,
      id: bells.id,
      initialFilter: isNull(bells.deletedAt),
      read: (where, limit) =>
        ctx.db
          .select({
            id: bells.id,
            subscriptionId: bells.subscriptionId,
            feedId: subscriptions.feedId,
            words: bells.words,
            createdAt: bells.createdAt,
            deletedAt: bells.deletedAt,
            seq: bells.seq,
          })
          .from(bells)
          // 言葉だけのベルは購読を持たないので、落とさないよう左結合にする
          .leftJoin(subscriptions, eq(subscriptions.id, bells.subscriptionId))
          .where(and(eq(bells.userId, ctx.userId), where))
          .orderBy(asc(bells.seq), asc(bells.id))
          .limit(limit)
          .all(),
      position: (row) => ({ seq: row.seq, id: row.id }),
      maxSeq: () => maxSeqWithHorizon(ctx, bells, bellHorizons),
    }),
  toItem: ({ id, subscriptionId, feedId, words, createdAt, deletedAt }): SyncBell =>
    deletedAt === null
      ? { id, subscriptionId, feedId, words, createdAt, deleted: false }
      : { id, deleted: true },
  horizon: { read: readBellHorizon, collected: "beforeOrMidway" },
  response: { key: "bells", schema: SyncBellSchema, toResponse: toSyncBell },
});

const tagsSpec = defineSyncTable({
  table: tags,
  name: "tags",
  // タグの位置（docs/decisions/tags.md の 7）。ないカーソルでは、タグだけを最初から送る
  cursorKey: "t",
  inFirstCursor: false,
  limit: 500,
  include: "includeTags",
  reader: (ctx) =>
    singleTable({
      seq: tags.seq,
      id: tags.id,
      initialFilter: isNull(tags.deletedAt),
      read: (where, limit) =>
        ctx.db
          .select({
            id: tags.id,
            name: tags.name,
            description: tags.description,
            createdAt: tags.createdAt,
            deletedAt: tags.deletedAt,
            seq: tags.seq,
          })
          .from(tags)
          .where(and(eq(tags.userId, ctx.userId), where))
          .orderBy(asc(tags.seq), asc(tags.id))
          .limit(limit)
          .all(),
      position: (row) => ({ seq: row.seq, id: row.id }),
      maxSeq: () => maxSeqWithHorizon(ctx, tags, tagHorizons),
    }),
  toItem: ({ id, name, description, createdAt, deletedAt }): SyncTag =>
    deletedAt === null
      ? { id, name, description, createdAt, deleted: false }
      : { id, deleted: true },
  horizon: { read: readTagHorizon, collected: "beforeOrMidway" },
  response: { key: "tags", schema: SyncTagSchema, toResponse: toSyncTag },
});

const articleTagsSpec = defineSyncTable({
  table: articleTags,
  name: "articleTags",
  // 記事のタグの位置。ないカーソルでは、記事のタグを最初の同期と同じに送る
  cursorKey: "g",
  inFirstCursor: false,
  limit: 500,
  include: "includeTags",
  // 記事のタグ（docs/decisions/tags.md の 7）。最初の同期では、受信箱の最初の同期と同じ範囲（未読・スター・
  // 直近の記事）の記事の分だけを送る。差分は範囲によらず送る
  reader: (ctx) => {
    const ua = userArticles;
    return singleTable({
      seq: articleTags.seq,
      id: articleTags.id,
      initialFilter: and(
        isNull(articleTags.deletedAt),
        sql`exists (
          select 1 from ${ua} where ${ua.userId} = ${ctx.userId} and ${ua.articleId} = ${articleTags.articleId}
            and (${ua.readAt} is null or ${ua.starredAt} is not null or ${ua.createdAt} > ${ctx.since.getTime()})
        )`,
      ),
      read: (where, limit) =>
        ctx.db
          .select({
            id: articleTags.id,
            tagId: articleTags.tagId,
            articleId: articleTags.articleId,
            kind: articleTags.kind,
            on: articleTags.on,
            deletedAt: articleTags.deletedAt,
            seq: articleTags.seq,
          })
          .from(articleTags)
          .where(and(eq(articleTags.userId, ctx.userId), where))
          .orderBy(asc(articleTags.seq), asc(articleTags.id))
          .limit(limit)
          .all(),
      position: (row) => ({ seq: row.seq, id: row.id }),
      maxSeq: () => maxSeqWithHorizon(ctx, articleTags, articleTagHorizons),
    });
  },
  toItem: ({ id, tagId, articleId, kind, on, deletedAt }): SyncArticleTag =>
    deletedAt === null ? { id, tagId, articleId, kind, on, deleted: false } : { id, deleted: true },
  horizon: { read: readArticleTagHorizon, collected: "beforeOrMidway" },
  response: { key: "articleTags", schema: SyncArticleTagSchema, toResponse: toSyncArticleTag },
});

/** 同期する表の宣言の一覧。順に意味がある（ファイルの先頭のコメント） */
export const syncTableSpecs = [
  foldersSpec,
  subscriptionsSpec,
  articlesSpec,
  settingsSpec,
  savedPagesSpec,
  workspacesSpec,
  bellsSpec,
  tagsSpec,
  articleTagsSpec,
] as const;

/** 同期する表の宣言の 1 つ */
export type SyncTableSpecs = (typeof syncTableSpecs)[number];

/** 同期する表の 1 つ */
export type SyncTable = SyncTableSpecs["table"];

/** 同期する表（drizzle の表）の一覧 */
export const syncTables: readonly SyncTable[] = syncTableSpecs.map((spec) => spec.table);

/** 同期する表の名前（DB の表の名前） */
export type SyncTableName = SyncTable["_"]["name"];

/** 宣言の項目から、変更の 1 項目の型 */
export type SyncItemOf<S> = S extends { toItem: (row: never) => infer Item } ? Item : never;
