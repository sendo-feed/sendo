import { z } from "zod";
import { FIXED_VALUES } from "../platform/config-values";

/*
 * サイトマップの方式のフィードの区切り（docs/decisions/page-feed-sitemaps.md の 3）。購読するときに 1〜5 個選んで
 * もらい、パスの先頭から `/` で終わる形（例：`/inside/`）で、1 つ 200 文字まで。同じ区切りと、ほかの区切りに
 * 含まれる長い区切り（`/a/` があるときの `/a/b/`）を除き、並べ替えた形を、一覧のページの URL と組でフィードの鍵に
 * する。REST API と MCP で同じものを使う。
 */

/** 選べる区切りの数 */
export const MAX_SITEMAP_PREFIXES = FIXED_VALUES.sitemapPrefixesCount.value;

/** 区切り 1 つの長さ（文字） */
export const MAX_SITEMAP_PREFIX_CHARS = FIXED_VALUES.sitemapPrefixChars.value;

/**
 * 区切り 1 つの形か。`/` で始まり `/` で終わり、200 文字まで。URL のパスとして読んだ形（%XX にした形）が書いたままと
 * 同じもの（記事の正規化した URL のパスと、書いたまま比べられるもの）だけを受ける。プレビューが返す区切りは、
 * 正規化した URL のパスから作るので、この形になる
 */
export function isSitemapPrefix(prefix: string): boolean {
  if (prefix.length > MAX_SITEMAP_PREFIX_CHARS) return false;
  if (!prefix.startsWith("/") || !prefix.endsWith("/")) return false;
  // `//` で始まると、ホストとして読まれる
  if (prefix.startsWith("//")) return false;
  if (!URL.canParse(prefix, "https://example.invalid")) return false;
  const parsed = new URL(prefix, "https://example.invalid");
  return parsed.pathname === prefix && parsed.search === "" && parsed.hash === "";
}

/** 区切りの集まりの形か（1〜5 個で、どれも区切りの形） */
export function areSitemapPrefixes(prefixes: readonly string[]): boolean {
  return (
    prefixes.length >= 1 &&
    prefixes.length <= MAX_SITEMAP_PREFIXES &&
    prefixes.every(isSitemapPrefix)
  );
}

/**
 * 区切りの集まりを、フィードの鍵にする形にする。同じ区切りと、ほかの区切りに含まれる長い区切りを除き、並べ替える。
 * 形は areSitemapPrefixes で確かめてから渡す
 */
export function canonicalSitemapPrefixes(prefixes: readonly string[]): string[] {
  const sorted = [...new Set(prefixes)].sort();
  const kept: string[] = [];
  for (const prefix of sorted) {
    // 並べ替えると、含む側（短い区切り）が含まれる側より先に来る
    if (kept.some((shorter) => prefix.startsWith(shorter))) continue;
    kept.push(prefix);
  }
  return kept;
}

/** 正規化した URL（記事の guid）のパスが、区切りのどれかに合うか。大文字・小文字を区別して前から比べる */
export function matchesSitemapPrefixes(guid: string, prefixes: readonly string[]): boolean {
  const path = new URL(guid).pathname;
  return prefixes.some((prefix) => path.startsWith(prefix));
}

/**
 * REST API と MCP で受ける区切りの集まり。形が正しくなければ 400（MCP ではツールのエラー）にする。文には、受けた
 * 文字を入れない
 */
export const SitemapPrefixesInput = z
  .array(
    z.string().max(MAX_SITEMAP_PREFIX_CHARS).refine(isSitemapPrefix, {
      message: "a prefix must be a URL path that starts and ends with / (e.g. /inside/)",
    }),
  )
  .min(1)
  .max(MAX_SITEMAP_PREFIXES);
