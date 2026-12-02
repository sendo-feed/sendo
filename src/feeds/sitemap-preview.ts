import { GateTicket } from "../fetcher/host-gate";
import { comparableHost, readSitemapFile, SITEMAP_FILE_MS, sitemapRoots } from "../fetcher/sitemap";
import type { Platform } from "../platform";
import { FIXED_VALUES } from "../platform/config-values";
import { normalizeSourceUrl } from "../translation/source-url";

/*
 * プレビューの、サイトマップの区切りの候補（docs/decisions/page-feed-sitemaps.md の 13）。同じホストのカードが
 * 0 件の一覧のページで、サイトマップの同じホストの URL を、パスの先頭の区切り（GROUP_DEPTH 段）でまとめる。ファイルは
 * PREVIEW_FILES 個まで、全体で PREVIEW_MS まで読み、そこで止めたら途中までの数と、途中であることを返す。
 * 購読したあとの最初の取得は、決定の 4 の上限で最後まで読む（ここでは扱わない）。
 */

/** プレビューで読むファイルの数 */
const PREVIEW_FILES = FIXED_VALUES.sitemapPreviewFilesCount.value;

/**
 * プレビューでサイトマップを読む時間の合計（順番を待つ時間を含む。利用者を待たせる長さなので）。時刻は
 * platform.now で読む
 */
const PREVIEW_MS = FIXED_VALUES.sitemapPreviewSeconds.value * 1000;

/** 目次（sitemapindex）をたどる段の数（決定の 2）。この段にある目次の子は読まない */
const INDEX_DEPTH = FIXED_VALUES.sitemapIndexDepthCount.value;

/** URL をまとめる区切りの段の数（パスの先頭から。決定の 13） */
const GROUP_DEPTH = FIXED_VALUES.sitemapPreviewGroupDepthCount.value;

/** 目次の子がこれを超えるサイトは、候補にせず sitemap_too_large にする（ファイルの数の上限と同じ） */
const MAX_CHILDREN = FIXED_VALUES.sitemapFilesCount.value;

/** 返す区切りの候補の数 */
const MAX_GROUPS = FIXED_VALUES.sitemapPreviewGroupsCount.value;

/** 区切りの候補ごとに返す例の数 */
const EXAMPLES = FIXED_VALUES.sitemapPreviewExamplesCount.value;

/** 区切り 1 つの長さ。これを超える区切りは購読で選べないので、候補にしない（決定の 3） */
const PREFIX_CHARS = FIXED_VALUES.sitemapPrefixChars.value;

/** 1 本のプレビューで数える URL の数の上限（1 つのファイルの `<loc>` の上限 × 読むファイルの数） */
const MAX_KEYS = FIXED_VALUES.sitemapLocsPerFileCount.value * PREVIEW_FILES;

/**
 * 数えて持つ区切りの数。区切りごとに例の URL（2,048 文字まで）を持つので、相手が区切りを並べても持つ量を抑える。
 * 超えた区切りは数えず、途中までの数として返す（ふつうのサイトの先頭の区切りは、数十まで）
 */
const MAX_TRACKED_GROUPS = 1_000;

/** 記事にする URL の長さ。超える URL は記事にしないので、数えない（決定の 4） */
const URL_CHARS = FIXED_VALUES.pageArticleUrlChars.value;

/** 区切りの候補 */
export type SitemapGroup = {
  /** パスの先頭の区切り（`/inside/`） */
  prefix: string;
  /** 区切りに合う URL の数（正規化した URL の重なりを除く。途中で止めたら、そこまでの数） */
  count: number;
  /** 区切りに合う URL の例（見つけたまま。サイトマップの順に EXAMPLES 件まで） */
  examples: string[];
};

export type SitemapPreview =
  /**
   * 読めた。groups は件数の多い順に MAX_GROUPS 個まで（空のこともある）。partial は途中で止めたか（途中で止めた
   * ときは、groups が空でも、ないとはみなさない）
   */
  | { status: "groups"; groups: SitemapGroup[]; partial: boolean }
  /**
   * サイトマップがない：最初に読むファイルが、どれも確かに読めなかった（404 など、robots.txt で許されていない、
   * 別のホストを指す、サイトマップでない）
   */
  | { status: "none" }
  /** 目次の子が多すぎる、大きすぎる、`<loc>` が多すぎる */
  | { status: "too_large" }
  /** 読めたファイルと、確かに読めなかったファイルがある（購読しても、最後まで読めない） */
  | { status: "unreadable" }
  /**
   * 一時的に取れなかった（429、5xx、1 つのファイルの時間切れ、接続できない、robots.txt に届かない、1 つも読めない
   * うちに締め切りを過ぎた）。ないとはみなさず、今の理由のコードで失敗にする（決定の 4、page-feed-discovery.md
   * の 11、12）
   */
  | { status: "failed" };

/** 読むファイル。depth は目次をたどった段の数（最初に読むファイルは 0） */
type Pending = { url: string; depth: number };

/**
 * 一覧のページ（リダイレクトのあとの URL）のサイトマップを読み、区切りの候補を返す。状態は変えない。
 * 利用者を待たせるので、同じホストへの順番は抜く仕事より前に並べる。
 *
 * 持つのは、正規化した URL の鍵（重なりを除くため）と、区切りごとの数と例だけにし、読んだファイルの中身は
 * 次のファイルを読む前に手放す
 */
export async function previewSitemap(
  platform: Pick<Platform, "fetch" | "now" | "pageFeed">,
  listUrl: string,
): Promise<SitemapPreview> {
  const deadline = platform.now().getTime() + PREVIEW_MS;
  const left = () => deadline - platform.now().getTime();
  const listHost = new URL(listUrl).hostname;
  const site = comparableHost(listUrl);
  const roots = await sitemapRoots(platform, listUrl);
  // 目次の子は、最初に読むファイル（roots）のあとに並べる
  const queue: Pending[] = roots.map((url) => ({ url, depth: 0 }));
  const known = new Set(roots);
  const counter = new GroupCounter();
  let children = 0;
  let fetched = 0;
  let read = 0;
  let failed = 0;
  let partial = false;
  // 締め切り（PREVIEW_MS）で止めたか
  let pastDeadline = false;

  for (;;) {
    const next = queue.shift();
    if (next === undefined) break;
    if (fetched >= PREVIEW_FILES || left() <= 0) {
      partial = true;
      pastDeadline = fetched < PREVIEW_FILES;
      break;
    }
    fetched += 1;
    // 残りの時間が 1 つのファイルの上限より短ければ、残りの時間を上限にする。そこで時間切れになったら、
    // 取れなかったのではなく、途中で止めたものとする
    let limitedByDeadline = false;
    // 同じホストの順番を待つ間も締め切りを当てる。混み合っていても、締め切りを過ぎたら取りにいかない
    const queueSignal = AbortSignal.timeout(Math.max(0, Math.floor(left())));
    const result = await readSitemapFile(platform, next.url, {
      listHost,
      ticket: new GateTicket("interactive"),
      queueSignal,
      timeoutMs: () => {
        const remaining = Math.floor(left());
        limitedByDeadline = remaining < SITEMAP_FILE_MS;
        return Math.max(1, Math.min(SITEMAP_FILE_MS, remaining));
      },
    });
    switch (result.status) {
      case "too_large":
        return { status: "too_large" };
      case "timeout":
        // 順番を待つ間に締め切りが来たか、残りの時間で切った上限に届いた。そうでなければ 1 つのファイルの時間切れ
        if (!limitedByDeadline && !queueSignal.aborted) return { status: "failed" };
        partial = true;
        pastDeadline = true;
        break;
      case "failed":
        return { status: "failed" };
      case "unreadable":
        failed += 1;
        continue;
      case "read":
        read += 1;
        if (result.file.kind === "urlset") {
          for (const entry of result.file.urls) counter.add(entry.url);
          continue;
        }
        // 目次は INDEX_DEPTH 段だけたどる。それより深い目次の子は読まない（決定の 2）
        if (next.depth >= INDEX_DEPTH) continue;
        for (const child of result.file.sitemaps) {
          const url = sameSiteUrl(child, site);
          if (url === null) {
            // 目次が別のホストを指すファイルは、読めなかったものとする（決定の 2）
            failed += 1;
            continue;
          }
          if (known.has(url)) continue;
          known.add(url);
          children += 1;
          queue.push({ url, depth: next.depth + 1 });
        }
        if (children > MAX_CHILDREN) return { status: "too_large" };
        continue;
    }
    // 残りの時間で止めた
    break;
  }

  if (read === 0) {
    // 締め切りで止め、1 つも読めていなければ、ないとはみなさない（時間切れは一時的な失敗）
    if (pastDeadline) return { status: "failed" };
    // 読んだファイルはどれも確かに読めなかったが、ファイルの数の上限で読まずに残したものがある。ないとは
    // みなさず、途中であることを返す
    if (partial) return { status: "groups", groups: [], partial: true };
    return { status: "none" };
  }
  if (failed > 0) return { status: "unreadable" };
  return { status: "groups", groups: counter.groups(), partial: partial || counter.overflowed };
}

/** 一覧のページと同じホストの、http ／ https の絶対の URL なら、その形。違えば null */
function sameSiteUrl(text: string, site: string): string | null {
  if (!URL.canParse(text)) return null;
  const url = new URL(text);
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  return comparableHost(url) === site ? url.href : null;
}

/**
 * URL を、パスの先頭の区切り（GROUP_DEPTH 段。1 段なら `/inside/foo` は `/inside/`）ごとに、読みながら数える。
 * 区切りそのもの（`/inside`）と、パスの部分が GROUP_DEPTH 個以下の URL（`/about`）は、どの区切りにも合わない
 * ので数えない（決定の 3）
 */
class GroupCounter {
  /**
   * 数えた URL の重なりを除くための、正規化した URL の短いハッシュ（ファイルをまたぐ）。正規化した URL は
   * %XX で長くなりうるので、文字列のままは持たない。数は、1 つのファイルの `<loc>` の上限 × 読むファイルの
   * 数（MAX_KEYS）を超えない
   */
  readonly #seen = new Set<number>();
  /** 区切りごとの数と例。先に出た区切りが先に並ぶ。MAX_TRACKED_GROUPS 個まで */
  readonly #groups = new Map<string, SitemapGroup>();
  /** MAX_TRACKED_GROUPS を超えて、数えなかった区切りがあるか */
  #overflowed = false;

  /** 数えなかった区切りがあるか（そのときは途中までの数として返す） */
  get overflowed(): boolean {
    return this.#overflowed;
  }

  add(url: string): void {
    if (url.length > URL_CHARS || this.#seen.size >= MAX_KEYS) return;
    const key = normalizeSourceUrl(url);
    if (key === null) return;
    const hash = hash53(key);
    if (this.#seen.has(hash)) return;
    this.#seen.add(hash);
    const prefix = prefixOf(key);
    if (prefix === null) return;
    const group = this.#groups.get(prefix);
    if (group === undefined) {
      if (this.#groups.size >= MAX_TRACKED_GROUPS) {
        this.#overflowed = true;
        return;
      }
      this.#groups.set(prefix, { prefix, count: 1, examples: [url] });
      return;
    }
    group.count += 1;
    if (group.examples.length < EXAMPLES) group.examples.push(url);
  }

  /** 件数の多い順（同じ数なら、サイトマップで先に出た区切りが先）に MAX_GROUPS 個まで */
  groups(): SitemapGroup[] {
    return [...this.#groups.values()].sort((a, b) => b.count - a.count).slice(0, MAX_GROUPS);
  }
}

/**
 * 文字列の 53 ビットのハッシュ（cyrb53。数として Set に持てる）。重なりを除くのに使うだけで、15 万件で衝突が
 * 起きる見込みは 100 万分の 1 ほど。衝突しても、区切りの件数が 1 つ少なく出るだけ
 */
function hash53(text: string): number {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const char = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ char, 2654435761);
    h2 = Math.imul(h2 ^ char, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

/** 正規化した URL の、パスの先頭の区切り。合わなければ null */
function prefixOf(key: string): string | null {
  // 正規化した URL のパスは、末尾の `/` を除いてある
  const segments = new URL(key).pathname.split("/").slice(1);
  if (segments.length <= GROUP_DEPTH) return null;
  const prefix = `/${segments.slice(0, GROUP_DEPTH).join("/")}/`;
  return prefix.length > PREFIX_CHARS ? null : prefix;
}
