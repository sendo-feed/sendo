/**
 * 記事の本文の置き場を、ボリュームの上のファイルにする（docs/decisions/container.md の 7）。
 * 置く、読む、消すだけを使う。文字（本文）とバイト列（記事の URL の PDF）を置く。
 */
import { mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import type { ObjectStore } from "..";

/**
 * 置き場の名前として受ける形。名前は sendo が作る（例：feed/0123abcd…）ので、英数字と _ と - を
 * / で区切ったものだけを受ける。.. などで、置き場の外を指せないようにする
 */
const KEY_PATTERN = /^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/;

function assertKey(key: string): void {
  if (!KEY_PATTERN.test(key) || key.length > 512) {
    throw new RangeError(`invalid object key: ${key}`);
  }
}

export function createFileObjectStore(root: string): ObjectStore {
  const fileOf = (key: string) => {
    assertKey(key);
    return path.join(root, key);
  };
  return {
    async put(key, data) {
      const file = fileOf(key);
      await mkdir(path.dirname(file), { recursive: true });
      // 書きかけのファイルを読ませないように、別の名前で書いてから置き換える
      const temporary = `${file}.${crypto.randomUUID()}.tmp`;
      if (typeof data === "string") await writeFile(temporary, data, "utf8");
      else await writeFile(temporary, data);
      await rename(temporary, file);
    },
    async get(key) {
      return readOrNull(() => readFile(fileOf(key), "utf8"));
    },
    async getBytes(key) {
      const buffer = await readOrNull(() => readFile(fileOf(key)));
      return buffer === null
        ? null
        : // readFile が返す Buffer の領域は、SharedArrayBuffer ではない
          new Uint8Array(buffer.buffer as ArrayBuffer, buffer.byteOffset, buffer.byteLength);
    },
    async openBytes(key) {
      const handle = await readOrNull(() => open(fileOf(key), "r"));
      if (handle === null) return null;
      try {
        const { size } = await handle.stat();
        // 読み終えるか、読む側がやめる（取り消す）と、ファイルを閉じる
        const body = Readable.toWeb(handle.createReadStream()) as ReadableStream<Uint8Array>;
        return { body, size };
      } catch (error) {
        await handle.close();
        throw error;
      }
    },
    async delete(keys) {
      // ない名前は、そのまま通す（force）
      await Promise.all(keys.map((key) => rm(fileOf(key), { force: true })));
    },
  };
}

async function readOrNull<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}
