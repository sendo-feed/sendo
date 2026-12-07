import {
  FolderIdTakenError,
  FolderNameTakenError,
  createFolder as insertFolder,
  deleteFolder as markFolderDeleted,
  normalizeFolderName,
  renameFolder as updateFolderName,
} from "../db/folders";
import type { Folder } from "../db/schema";
import type { Platform } from "../platform";

/*
 * フォルダの書き込みの手続き。REST API と MCP で同じものを使う（REST と MCP の書き込みの入口。
 * docs/tech-deck.md の「6. ディレクトリ構成」）。
 *
 * 手続き（名前の整え方、利用者での絞り込み、書き込み）はここで 1 つにし、入口ごとの違いは入口に残す。
 * - 誤りは、コードでなく理由（empty_name、name_taken など）で返す。応答の形とコードは入口が決める
 * - ID は入口が決める（REST はクライアントが決めてよい、MCP はいつもサーバーが作る）
 * - 同期の知らせは入口が出す（REST は 2xx ならいつも、MCP は変わったときだけ）
 * - 同じ名前があったときに今のフォルダを返すか（MCP の create_folder）は入口が決める
 *
 * db の書き込みの関数を、名前だけ付け替えて書き出さない（scripts/check-db-writes.mjs をすり抜けるだけになる）。
 */

/**
 * フォルダを作る。同じ ID の自分のフォルダがあれば、作らずにそれを返す（created: false）。
 * - empty_name：整えた名前が空
 * - name_taken：同じ名前の別のフォルダがある
 * - id_taken：その ID は、消したフォルダか、ほかの人のフォルダが使っている
 */
export async function createFolder(
  platform: Platform,
  input: { userId: string; id: string; name: string },
): Promise<{ folder: Folder; created: boolean } | "empty_name" | "name_taken" | "id_taken"> {
  const name = normalizeFolderName(input.name);
  if (name === null) return "empty_name";
  try {
    return await insertFolder(platform.db, {
      userId: input.userId,
      id: input.id,
      name,
      now: platform.now(),
    });
  } catch (e) {
    if (e instanceof FolderNameTakenError) return "name_taken";
    if (e instanceof FolderIdTakenError) return "id_taken";
    throw e;
  }
}

/**
 * フォルダの名前を変える。
 * - empty_name：整えた名前が空
 * - not_found：そのユーザーの消していないフォルダがない
 * - name_taken：同じ名前の別のフォルダがある
 */
export async function renameFolder(
  platform: Platform,
  input: { userId: string; id: string; name: string },
): Promise<{ folder: Folder } | "empty_name" | "not_found" | "name_taken"> {
  const name = normalizeFolderName(input.name);
  if (name === null) return "empty_name";
  try {
    const folder = await updateFolderName(platform.db, {
      userId: input.userId,
      id: input.id,
      name,
    });
    return folder ? { folder } : "not_found";
  } catch (e) {
    if (e instanceof FolderNameTakenError) return "name_taken";
    throw e;
  }
}

/**
 * フォルダを消す。入っていた購読はやめず、フォルダなしに戻す（db/folders.ts の deleteFolder）。
 * @returns 消したら true、なければ false
 */
export function deleteFolder(
  platform: Platform,
  input: { userId: string; id: string },
): Promise<boolean> {
  return markFolderDeleted(platform.db, { ...input, now: platform.now() });
}
