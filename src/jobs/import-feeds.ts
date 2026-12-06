import { findFeedIdsByUrls, insertFeed } from "../db/feeds";
import { ensureFolders } from "../db/folders";
import { backfillInbox } from "../db/inbox";
import {
  assignFolderIfMissing,
  belowSubscriptionLimit,
  getSubscription,
  subscribeWithinLimit,
} from "../db/subscriptions";
import { toFetchableUrl, UrlNotAllowedError } from "../fetcher/url-guard";
import { notifySync } from "../lib/sync-notify";
import type { OpmlEntry } from "../opml";
import type { Platform } from "../platform";
import { enqueueQueuedJudges } from "./tag-judging";

/**
 * インポートしたフィードを、そのユーザーの購読にする。OPML の中の順に 1 件ずつ進める。
 *
 * 1. フィード（共有）がなければ作る。新しく作って購読したフィードは取得を積む
 * 2. ユーザーの購読を作る。すでに購読していれば、フォルダに入っていないときだけ OPML の
 *    フォルダに入れる（ユーザーが自分で整理した結果を上書きしない）
 * 3. すでにあったフィードは、補充の済んでいない購読に最近の記事を受信箱に入れる
 *
 * 新しい購読は、有効な購読の数の上限（SUBSCRIPTIONS_PER_USER_COUNT）で断る（docs/decisions/subscriptions.md の 3）。
 * 上限は、フィードを作る文と購読を作る文のそれぞれの中で確かめ、超える分は 1 件ずつ失敗にして、フィードを作らず、
 * 購読せず、取得も積まない。それまでの分は購読する。失敗にした分はやり直さず、利用者には返さずに、デプロイする人向けの
 * 構造化ログ（subscription_limit_reached）にだけ出す（受け付けるときの見積もりで飛ばした分は api/opml.ts が返している）。
 *
 * 何度実行しても同じ結果になるので、途中で落ちたらキューのやり直しに任せる。フィードだけ
 * 作って取得を積めなかったものも、次の取得の時刻が「今」なので、次の定期実行で拾われる。
 * @returns 新しく購読したフィードの数
 */
export async function runImportFeeds(
  platform: Pick<Platform, "db" | "jobs" | "now" | "syncUpdates" | "configValues">,
  input: { userId: string; entries: readonly OpmlEntry[] },
): Promise<{ subscribed: number }> {
  const { db } = platform;
  const { userId } = input;
  const now = platform.now();
  const limit = platform.configValues.subscriptionsPerUserCount;

  // キューの中身は外から書き換えられうるので、URL はここでも確かめる
  const valid = input.entries.flatMap((entry) => {
    try {
      return [{ ...entry, url: toFetchableUrl(entry.url).href }];
    } catch (error) {
      if (error instanceof UrlNotAllowedError) return [];
      throw error;
    }
  });
  if (valid.length === 0) return { subscribed: 0 };

  const folderIds = await ensureFolders(db, {
    userId,
    names: valid.flatMap((entry) => (entry.folder === null ? [] : [entry.folder])),
    now,
  });
  const feedIds = await findFeedIdsByUrls(
    db,
    valid.map((entry) => entry.url),
  );

  const createdFeeds = new Set<string>();
  const subscribed = new Set<string>();
  /** 購読しているフィード（新しく購読したものと、すでに購読していたもの） */
  const rows: { feedId: string; folderId: string | null }[] = [];
  let refused = 0;
  for (const entry of valid) {
    const folderId = entry.folder === null ? null : (folderIds.get(entry.folder) ?? null);
    let feedId = feedIds.get(entry.url);
    if (feedId === undefined) {
      const inserted = await insertFeed(
        db,
        { id: crypto.randomUUID(), url: entry.url, now },
        belowSubscriptionLimit(userId, limit),
      );
      if (!inserted) {
        refused += 1;
        continue;
      }
      feedId = inserted.feed.id;
      if (inserted.created) createdFeeds.add(feedId);
    }
    if (
      await subscribeWithinLimit(db, { userId, feedId, folderId, workspaceId: null, now, limit })
    ) {
      subscribed.add(feedId);
    } else if (!(await getSubscription(db, { userId, feedId }))) {
      refused += 1;
      continue;
    }
    rows.push({ feedId, folderId });
  }
  if (refused > 0) console.warn("subscription_limit_reached", { userId, refused, limit });

  // すでに購読していたフィードのうち、フォルダに入っていないものを OPML のフォルダに入れる
  const existingByFolder = new Map<string, string[]>();
  for (const row of rows) {
    if (row.folderId === null || subscribed.has(row.feedId)) continue;
    existingByFolder.set(row.folderId, [...(existingByFolder.get(row.folderId) ?? []), row.feedId]);
  }
  for (const [folderId, ids] of existingByFolder) {
    await assignFolderIfMissing(db, { userId, folderId, feedIds: ids });
  }

  // すでにあったフィード（ほかの人が購読している）の最近の記事を受信箱に入れる。前回の
  // インポートが途中で落ちていた場合も、補充の済んでいない購読はここで入れ直す
  const toBackfill = rows.map((row) => row.feedId).filter((feedId) => !createdFeeds.has(feedId));
  if (toBackfill.length > 0) {
    await backfillInbox(db, { userId, feedIds: toBackfill, now });
    // 今の版の埋め込みのある記事が受信箱に入れば、判定待ちに積まれている（docs/decisions/auto-tagging.md の 5）
    await enqueueQueuedJudges(platform, { userId });
  }

  // 上限で購読を断ったフィードは、作っていても（並んだ購読と重なったとき）取得を積まない
  const toFetch = [...createdFeeds].filter((feedId) => subscribed.has(feedId));
  if (toFetch.length > 0) {
    await platform.jobs.enqueue(toFetch.map((feedId) => ({ type: "fetch-feed", feedId })));
  }
  // 購読、フォルダ、受信箱を変えたので、開いている画面に知らせる（docs/decisions/sync.md の 9）。上限ですべて断っても、
  // OPML のフォルダは先に作っているので知らせる
  if (rows.length > 0 || folderIds.size > 0)
    await notifySync(platform.syncUpdates.notify, [userId]);
  return { subscribed: subscribed.size };
}
