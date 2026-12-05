import { afterEach, describe, expect, it, vi } from "vitest";
import { ExternalFetch, FETCH_KINDS } from "../../src/fetcher/fetch-kinds";
import {
  FETCH_SOURCE_BUDGET_MS,
  FETCH_SOURCE_WINDOW_MS,
  FetchTimeBudget,
  fetchSourceOf,
  untaggedFetch,
  withFetchSource,
} from "../../src/fetcher/fetch-time-budget";
import { createPageFetchBudget } from "../../src/fetcher/page-images";
import { FIXED_VALUES } from "../../src/platform/config-values";
import { fakeFetch } from "../helpers";

/*
 * 外への取得の共通の仕組み（docs/decisions/fetch.md の 2）と、取得のもとごとの時間の予算（同じく 3）
 */

const MINUTE = 60 * 1000;

afterEach(() => {
  vi.useRealTimers();
});

describe("取得のもとごとの時間の予算", () => {
  it("直近 60 分の合計がちょうど 15 分で使い切り、1 ミリ秒足りなければ使い切っていない", () => {
    const budget = new FetchTimeBudget({ now: () => 0 });
    budget.record("a", FETCH_SOURCE_BUDGET_MS - 1, 1000);
    expect(budget.exhausted("a", 1000)).toBe(false);
    budget.record("a", 1, 2000);
    expect(budget.exhausted("a", 2000)).toBe(true);
    expect(budget.exhaustedSources(2000)).toEqual(["a"]);
    // ほかのもとには効かない
    expect(budget.exhausted("b", 2000)).toBe(false);
  });

  it("記録した時刻がちょうど 60 分前のものは数えず、それより 1 ミリ秒後のものは数える。窓を過ぎたもとは捨てる", () => {
    const budget = new FetchTimeBudget({ now: () => 0 });
    budget.record("a", FETCH_SOURCE_BUDGET_MS, 0);
    expect(budget.exhausted("a", FETCH_SOURCE_WINDOW_MS - 1)).toBe(true);
    expect(budget.exhausted("a", FETCH_SOURCE_WINDOW_MS)).toBe(false);
    expect(budget.exhaustedSources(FETCH_SOURCE_WINDOW_MS)).toEqual([]);
    expect(budget.total("a", 0)).toBe(0);
    expect(FETCH_SOURCE_WINDOW_MS).toBe(60 * MINUTE);
    expect(FETCH_SOURCE_BUDGET_MS).toBe(15 * MINUTE);
  });
});

describe("共通の取得の仕組み", () => {
  const { fetch } = fakeFetch(() => new Response("ok"));

  it("機能が渡す期限と大きさは、種類の値より長く・大きくはならない", () => {
    const longer = new ExternalFetch("feed", fetch, { timeoutMs: 60_000, maxBytes: 1e9 });
    expect(longer.timeoutMs).toBe(FIXED_VALUES.feedFetchSeconds.value * 1000);
    expect(longer.maxBytes).toBe(FIXED_VALUES.feedFetchBytes.value);
    longer.end();
    const shorter = new ExternalFetch("feed", fetch, { timeoutMs: 5_000, maxBytes: 100 });
    expect(shorter.timeoutMs).toBe(5_000);
    expect(shorter.maxBytes).toBe(100);
    shorter.end();
  });

  it("種類が替わると、替わった種類の期限を、要求を送ったときから数える", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const external = new ExternalFetch("page", fetch);
    await vi.advanceTimersByTimeAsync(FETCH_KINDS.page.timeoutMs - 1);
    expect(external.signal.aborted).toBe(false);
    external.switchKind("pdf", { maxBytes: 20 * 1024 * 1024 });
    expect(external.maxBytes).toBe(20 * 1024 * 1024);
    await vi.advanceTimersByTimeAsync(FETCH_KINDS.pdf.timeoutMs - FETCH_KINDS.page.timeoutMs);
    expect(external.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(external.signal.aborted).toBe(true);
    expect(external.timedOut).toBe(true);
  });

  it("期限が過ぎてから替えても、期限は延びない", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const external = new ExternalFetch("page", fetch);
    await vi.advanceTimersByTimeAsync(FETCH_KINDS.page.timeoutMs);
    expect(external.signal.aborted).toBe(true);
    external.switchKind("pdf");
    expect(external.signal.aborted).toBe(true);
    expect(external.timeoutMs).toBe(FETCH_KINDS.page.timeoutMs);
  });

  it("取得のもとの印があれば、始めてから終えるまでの長さを、別の取得を待つ間を除いて記録する。終えるのは 1 回だけ", async () => {
    let clock = 0;
    const budget = new FetchTimeBudget({ now: () => clock });
    const platform = withFetchSource({ fetch }, "feed-a", budget);
    const external = new ExternalFetch("page", platform.fetch);
    clock += 3000;
    await external.excluding(async () => {
      clock += 5000;
    });
    clock += 2000;
    external.end();
    external.end();
    expect(budget.total("feed-a", clock)).toBe(5000);
  });

  it("別の取得を除いている途中で切れたら、そこまでを除いて記録する（二重に数えない）", () => {
    let clock = 0;
    const budget = new FetchTimeBudget({ now: () => clock });
    const platform = withFetchSource({ fetch }, "feed-a", budget);
    const controller = new AbortController();
    const external = new ExternalFetch("page", platform.fetch, { signal: controller.signal });
    clock += 1000;
    void external.excluding(() => new Promise<void>(() => {}));
    clock += 9000;
    controller.abort();
    expect(budget.total("feed-a", clock)).toBe(1000);
  });

  it("基になる fetch が順番を待ち終えて送り始めたところ（sending）から測る", () => {
    let clock = 0;
    const budget = new FetchTimeBudget({ now: () => clock });
    const platform = withFetchSource({ fetch }, "feed-a", budget);
    const external = new ExternalFetch("discord-rest", platform.fetch, {
      transportDeadline: true,
    });
    clock += 7000;
    external.sending();
    clock += 2000;
    external.end();
    expect(budget.total("feed-a", clock)).toBe(2000);
  });

  it("機能が重ねた短い期限は、種類を替えても持ち続ける", () => {
    const external = new ExternalFetch("page", fetch, { timeoutMs: 3000 });
    external.switchKind("pdf", { maxBytes: 1024 });
    expect(external.timeoutMs).toBe(3000);
    external.end();
  });

  it("取る側が中断したら、そこで切れたとして記録する", () => {
    let clock = 0;
    const budget = new FetchTimeBudget({ now: () => clock });
    const platform = withFetchSource({ fetch }, "feed-a", budget);
    const controller = new AbortController();
    const external = new ExternalFetch("oembed", platform.fetch, { signal: controller.signal });
    clock += 4000;
    controller.abort();
    expect(external.signal.aborted).toBe(true);
    clock += 1000;
    external.end();
    expect(budget.total("feed-a", clock)).toBe(4000);
  });

  it("印のない fetch（読者が開いたとき）の取得は記録しない", () => {
    expect(fetchSourceOf(fetch)).toBeNull();
    const external = new ExternalFetch("image", fetch);
    external.end();
  });

  it("本文の画像の上限で包んだ fetch にも印を写し、印を付ける前の fetch を取り出せる", () => {
    const budget = new FetchTimeBudget();
    const platform = withFetchSource({ fetch }, "feed-a", budget);
    const pageBudget = createPageFetchBudget(platform.fetch);
    expect(fetchSourceOf(pageBudget.fetch)?.source).toBe("feed-a");
    expect(fetchSourceOf(pageBudget.resourceFetch)?.source).toBe("feed-a");
    expect(untaggedFetch(platform.fetch)).toBe(fetch);
    expect(untaggedFetch(withFetchSource(platform, "feed-b", budget).fetch)).toBe(fetch);
  });
});
