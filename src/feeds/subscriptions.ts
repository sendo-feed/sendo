import { getFolder } from "../db/folders";
import type { Subscription } from "../db/schema";
import {
  unsubscribe as endSubscription,
  getSubscription,
  updateSubscription as updateSubscriptionRow,
} from "../db/subscriptions";
import { getWorkspace } from "../db/workspaces";
import { enqueueRejudgeAfterWrite } from "../jobs/tag-judging";
import type { Platform } from "../platform";

/*
 * 購読の変更と解除の手続き。REST API と MCP で同じものを使う（REST と MCP の書き込みの入口。
 * docs/tech-deck.md の「6. ディレクトリ構成」）。
 *
 * 手続き（利用者での絞り込み、書き込み、書けなかった理由の見分け、判定の積み直し）はここで 1 つにし、
 * 入口ごとの違いは入口に残す。
 * - 誤りは理由（not_found、folder_not_found など）で返す。コードと文（REST の 400 folder_not_found、
 *   MCP の "folder not found" など）は入口が決める
 * - 応答に使う購読は入口が読み直す（REST は書いた行と同じ購読かを確かめる。MCP の rename_feed は
 *   書いた行をそのまま返す）
 * - 同期の知らせは入口が出す（REST は 2xx ならいつも、MCP は変わったときだけ）
 *
 * db の書き込みの関数を、名前だけ付け替えて書き出さない（scripts/check-db-writes.mjs をすり抜けるだけになる）。
 */

/**
 * 購読を変える（フォルダを移す、表示名を変える、ワークスペースを移す、自動のタグ付けを切り替える）。
 * 自動のタグ付けを送って書けたら、判定し直しを積む（トリガーがタグの版を上げている。
 * docs/decisions/auto-tagging.md の 9）。
 *
 * 書けなかったときは、理由を次の順に見分ける。
 * - not_found：subscriptionId を送り、今の購読の ID と違う
 * - workspace_not_found：送ったワークスペースが、その人の消していないものにない
 * - folder_not_found：送ったフォルダが、その人の消していないものにない
 * - not_found：ほか（そのフィードを購読していない）
 */
export async function updateSubscription(
  platform: Platform,
  input: {
    userId: string;
    feedId: string;
    folderId?: string | null | undefined;
    displayName?: string | null | undefined;
    workspaceId?: string | null | undefined;
    subscriptionId?: string | undefined;
    autoTagging?: boolean | undefined;
  },
): Promise<{ updated: Subscription } | "not_found" | "workspace_not_found" | "folder_not_found"> {
  const { db } = platform;
  const { userId, feedId, folderId, workspaceId, subscriptionId, autoTagging } = input;
  const updated = await updateSubscriptionRow(db, input);
  if (updated) {
    if (autoTagging !== undefined) await enqueueRejudgeAfterWrite(platform, userId);
    return { updated };
  }
  if (subscriptionId !== undefined) {
    const current = await getSubscription(db, { userId, feedId });
    if (current?.id !== subscriptionId) return "not_found";
  }
  if (typeof workspaceId === "string" && !(await getWorkspace(db, { userId, id: workspaceId }))) {
    return "workspace_not_found";
  }
  if (typeof folderId === "string" && !(await getFolder(db, { userId, id: folderId }))) {
    return "folder_not_found";
  }
  return "not_found";
}

/**
 * 購読をやめる。自動のタグ付けを切っていた購読をやめたら、判定し直しを積む（トリガーがタグの版を
 * 上げている。docs/decisions/auto-tagging.md の 9）。
 * @returns やめたら true、購読していなければ false
 */
export async function unsubscribe(
  platform: Platform,
  input: { userId: string; feedId: string },
): Promise<boolean> {
  const { userId, feedId } = input;
  const before = await getSubscription(platform.db, { userId, feedId });
  const ended = await endSubscription(platform.db, { userId, feedId, now: platform.now() });
  if (ended && before?.autoTagging === false) await enqueueRejudgeAfterWrite(platform, userId);
  return ended;
}
