import type { Platform } from "../platform";
import { FIXED_VALUES } from "../platform/config-values";
import { type FetchedPage, type FetchPageOptions, fetchPage } from "./fetch-page";
import { type GateTicket, HostGate } from "./host-gate";
import { RobotsCache } from "./robots";

/*
 * 記事のページと記事の一覧のページを取るときの行儀（docs/decisions/content.md の 17、18、
 * docs/decisions/page-feed-discovery.md の 7、8、12）。同じホストへの取得を 1 本ずつにする順番と、
 * robots.txt の結果は、どちらのページの取得でも同じものを使う。どちらもプロセスのメモリに持つ。
 */

/** 同じホストへの取得の間隔（content.md の 17） */
export const SAME_HOST_INTERVAL_MS = FIXED_VALUES.sameHostIntervalSeconds.value * 1000;

/** 同じホストへの取得を、1 本ずつにする */
export const hostGate = new HostGate({ intervalMs: SAME_HOST_INTERVAL_MS });

/** robots.txt の結果 */
export const robots = new RobotsCache();

/**
 * ページを取りにいく。URL のホストの順番を待ち、robots.txt の取得とリダイレクトを含めて、そのホストへの
 * 取得を 1 本にする。取りにいく URL ごとに robots.txt を確かめる
 */
export function politeFetchPage(
  platform: Pick<Platform, "fetch" | "now">,
  url: string,
  ticket: GateTicket,
  options: Pick<FetchPageOptions, "conditional"> = {},
): Promise<FetchedPage> {
  const fetchIt = () =>
    fetchPage(url, {
      ...options,
      fetch: platform.fetch,
      now: platform.now(),
      isAllowed: async (target) =>
        (await robots.denial(target, { fetch: platform.fetch, now: platform.now() })) ?? true,
    });
  // URL として読めなければ、順番を待たずに fetchPage に断らせる（blocked_url）
  const host = URL.canParse(url) ? new URL(url).hostname : null;
  return host === null ? fetchIt() : hostGate.run(host, ticket, fetchIt);
}
