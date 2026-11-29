import { tagMatchKey } from "../db/tags";

/*
 * 自動のタグ付けで、記事にタグの語があるかを見る（docs/decisions/auto-tagging.md の 2）。語とタイトルは、まとめの
 * 鍵の作り方（NFKC、小文字、前後の空白を除き、空白を 1 つにそろえる）でそろえてから照らす。
 */

/** タグの語。判定するときに名前から作る（保存した照合用の名前は使わない） */
export function tagWord(name: string): string {
  return tagMatchKey(name);
}

/** 照らすためにそろえたタイトル */
export function normalizedTitle(title: string): string {
  return tagMatchKey(title);
}

const isAsciiAlnum = (char: string | undefined): boolean =>
  char !== undefined && /^[a-z0-9]$/.test(char);

/**
 * そろえたタイトルに語が含まれるか。語の端の文字が ASCII の英数字なら、タイトルの中でその側の隣の文字が ASCII の
 * 英数字でないときだけ当てる（`mac` は「mac mini」に当たり、「macbook」には当たらない）。端が英数字でない側は、
 * 隣を問わない
 */
export function titleHasWord(title: string, word: string): boolean {
  if (word === "") return false;
  const checkStart = isAsciiAlnum(word[0]);
  const checkEnd = isAsciiAlnum(word[word.length - 1]);
  for (let at = title.indexOf(word); at !== -1; at = title.indexOf(word, at + 1)) {
    if (checkStart && isAsciiAlnum(title[at - 1])) continue;
    if (checkEnd && isAsciiAlnum(title[at + word.length])) continue;
    return true;
  }
  return false;
}
