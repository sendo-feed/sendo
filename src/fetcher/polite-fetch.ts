import type { Platform } from "../platform";
import { FIXED_VALUES } from "../platform/config-values";
import { type FetchedPage, FetchPageError, type FetchPageOptions, fetchPage } from "./fetch-page";
import { type GateTicket, HostGate } from "./host-gate";
import { RobotsCache } from "./robots";

/*
 * 記事のページと記事の一覧のページを取るときの行儀（docs/decisions/content.md の 17、18、
 * docs/decisions/page-feed-discovery.md の 7、8、12、docs/decisions/page-feed-sitemaps.md の 2）。同じホストへの取得を 1 本ずつにする順番と、
 * robots.txt の結果は、どちらのページの取得でも同じものを使う。どちらもプロセスのメモリに持つ。
 */

/** 同じホストへの取得の間隔（content.md の 17） */
export const SAME_HOST_INTERVAL_MS = FIXED_VALUES.sameHostIntervalSeconds.value * 1000;

/** 同じホストへの取得を、1 本ずつにする */
export const hostGate = new HostGate({ intervalMs: SAME_HOST_INTERVAL_MS });

/** robots.txt の結果 */
export const robots = new RobotsCache();

/** 行儀よく取るときに、fetchPage に渡せるもの */
export type PoliteFetchOptions = Pick<
  FetchPageOptions,
  | "kind"
  | "conditional"
  | "maxBytes"
  | "maxRedirects"
  | "accept"
  | "anyMediaType"
  | "allowUrl"
  | "discardBody"
  | "signal"
  | "pdf"
> & {
  /**
   * 時間の上限。関数なら、順番が来たときに呼んで決める（順番を待つ間に減った残りの時間を、上限にするため。
   * サイトマップのプレビュー）。省くと記事のページと同じ
   */
  timeoutMs?: number | (() => number);
  /**
   * 順番を待つのをやめる合図。同じホストの順番を待つ間か、前の取得との間隔を空けている間に中断されたら、
   * 取りにいかずに timeout の失敗にする（サイトマップのプレビューの締め切り）。取りにいき始めたあとは見ない
   */
  queueSignal?: AbortSignal;
  /**
   * robots.txt を当てるか。省くと当てる。YouTube の oEmbed（docs/decisions/content.md の 18、23）は当てない
   */
  robots?: boolean;
};

/**
 * ページを取りにいく。URL のホストの順番を待ち、robots.txt の取得とリダイレクトを含めて、そのホストへの
 * 取得を 1 本にする。取りにいく URL ごとに robots.txt を確かめる（options.robots が false なら確かめない）
 */
export function politeFetchPage(
  platform: Pick<Platform, "fetch" | "now">,
  url: string,
  ticket: GateTicket,
  options: PoliteFetchOptions = {},
): Promise<FetchedPage> {
  const { timeoutMs, queueSignal, robots: checkRobots = true, ...rest } = options;
  const fetchIt = () =>
    fetchPage(url, {
      ...rest,
      ...(timeoutMs !== undefined && {
        timeoutMs: typeof timeoutMs === "function" ? timeoutMs() : timeoutMs,
      }),
      fetch: platform.fetch,
      now: platform.now(),
      ...(checkRobots && {
        // 取る側の中断の合図があれば robots.txt の取得にも渡す。中断された取得の結果は、ほかへ共有も保存もしない
        // （打ち切った購読の手続きの「届かない」を、ほかの利用者と仕事に持ち越さない）。中断で確かめられなかったときは、
        // 許されていないとせず、時間切れの失敗にする
        isAllowed: async (target: URL) => {
          const denial = await robots.denial(target, {
            fetch: platform.fetch,
            now: platform.now(),
            ...(rest.signal && { signal: rest.signal }),
          });
          if (denial?.reason === "aborted") {
            throw new FetchPageError("timeout", "stopped while checking robots.txt");
          }
          return denial ?? true;
        },
      }),
    });
  // URL として読めなければ、順番を待たずに fetchPage に断らせる（blocked_url）
  const host = URL.canParse(url) ? new URL(url).hostname : null;
  if (host === null) return fetchIt();
  if (queueSignal === undefined) return hostGate.run(host, ticket, fetchIt);
  return hostGate.run(host, ticket, fetchIt, { signal: queueSignal }).catch((error: unknown) => {
    // 順番を待つ間に中断された（task は動いていない）
    if (queueSignal.aborted && error === queueSignal.reason) {
      throw new FetchPageError("timeout", "stopped waiting for the turn of the host");
    }
    throw error;
  });
}
