import type { Workspace } from "../db/schema";
import { moveWorkspaceSubscriptions as moveSubscriptions } from "../db/workspace-move";
import {
  createWorkspace as insertWorkspace,
  setDefaultWorkspace as markWorkspaceDefault,
  deleteWorkspace as markWorkspaceDeleted,
  renameWorkspace as updateWorkspaceName,
} from "../db/workspaces";
import type { Platform } from "../platform";

/*
 * ワークスペースの書き込みの手続き。REST API と MCP で同じものを使う（REST と MCP の書き込みの入口。
 * docs/tech-deck.md の「6. ディレクトリ構成」）。
 *
 * 手続き（利用者での絞り込み、確かめる条件を書き込みと同じ文に入れること）は db/workspaces.ts と
 * db/workspace-move.ts の文が持つ。入口ごとの違いは入口に残す。
 * - 誤りは理由（not_found、name_taken など）で返す。コード（REST の 404 not_found、MCP の
 *   workspace_not_found など）は入口が決める
 * - ID は入口が決める（REST はクライアントが決めてよい、MCP はいつもサーバーが作る）
 * - 同期の知らせは入口が出す（REST は 2xx ならいつも、MCP は変わったときだけ。そのために、変わったか
 *   どうか（created、renamed、deleted と already_deleted、moved の数）を返す）
 * - 名前の空白の除き方と長さは、入口の入力のスキーマが確かめる
 *
 * db の書き込みの関数を、名前だけ付け替えて書き出さない（scripts/check-db-writes.mjs をすり抜けるだけになる）。
 */

/** ワークスペースを作る。同じ ID の自分のワークスペースがあれば、作らずにそれを返す（created: false） */
export function createWorkspace(
  platform: Platform,
  input: { userId: string; id: string; name: string },
): Promise<{ created: boolean; workspace: Workspace } | "name_taken" | "id_taken"> {
  return insertWorkspace(platform.db, { ...input, now: platform.now() });
}

/** ワークスペースの名前を変える。同じ名前に変えたときは renamed が false */
export function renameWorkspace(
  platform: Platform,
  input: { userId: string; id: string; name: string },
): ReturnType<typeof updateWorkspaceName> {
  return updateWorkspaceName(platform.db, input);
}

/** ワークスペースを既定にする。なければ undefined */
export function setDefaultWorkspace(
  platform: Platform,
  input: { userId: string; id: string },
): Promise<Workspace | undefined> {
  return markWorkspaceDefault(platform.db, input);
}

/**
 * ワークスペースを消す。既定のものと、有効な購読があるものは消さない。
 * 消したら deleted、前に消してあれば already_deleted
 */
export function deleteWorkspace(
  platform: Platform,
  input: { userId: string; id: string },
): ReturnType<typeof markWorkspaceDeleted> {
  return markWorkspaceDeleted(platform.db, { ...input, now: platform.now() });
}

/** 指定したフォルダの購読のうち、確かめた ID のものを、ワークスペースの間で移す。移した数を返す */
export function moveWorkspaceSubscriptions(
  platform: Platform,
  input: Parameters<typeof moveSubscriptions>[1],
): ReturnType<typeof moveSubscriptions> {
  return moveSubscriptions(platform.db, input);
}
