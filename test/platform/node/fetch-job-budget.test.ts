import { describe, expect, it } from "vitest";
import { RustWorkArea } from "../../../src/fetcher/rust-work-area";
import { CONFIG_VALUES } from "../../../src/platform/config-values";
import {
  FETCH_JOB_BYTES,
  FetchJobBudget,
  fetchJobBytes,
} from "../../../src/platform/node/fetch-job-budget";

/*
 * 外の仕事のメモリの予算と取り分（docs/decisions/jobs.md の 2）。ジョブの表が取り出すときの確かめ（canStart）を、
 * 区分ごとに確保した量の組み合わせで確かめる。ジョブの表を通した確かめは test/jobs/fetch-job-budget.test.ts
 */

const MIB = 1024 * 1024;

describe("外の仕事が確保する量", () => {
  it("取得の種類ごとの大きさ（docs/decisions/fetch.md の 2）から出し、決定の表のとおり", () => {
    expect(FETCH_JOB_BYTES).toEqual({
      feed: 10 * MIB,
      page: 10 * MIB,
      sitemap: 20 * MIB,
      discord: 10 * MIB,
      content: 28 * MIB,
    });
  });
});

describe("記事の中身の仕事が確保する量（28MiB と PDF_MAX_MIB の大きいほう）", () => {
  it.each([
    { pdf: CONFIG_VALUES.pdfMaxMib.default, bytes: 28 * MIB },
    { pdf: 28, bytes: 28 * MIB },
    { pdf: 29, bytes: 29 * MIB },
    { pdf: CONFIG_VALUES.pdfMaxMib.max, bytes: 100 * MIB },
  ])("PDF_MAX_MIB が $pdf MiB なら $bytes バイト", ({ pdf, bytes }) => {
    expect(fetchJobBytes("extract-page", null, pdf)).toBe(bytes);
    expect(fetchJobBytes("fetch-page-articles", null, pdf)).toBe(bytes);
    // フィードの取得の量は変わらない
    expect(fetchJobBytes("fetch-feed", null, pdf)).toBe(FETCH_JOB_BYTES.feed);
    expect(fetchJobBytes("fetch-discord", null, pdf)).toBe(FETCH_JOB_BYTES.discord);
  });

  it("予算の最小（134MiB）でも、PDF_MAX_MIB の最大の仕事は、相手の取り分を残して 1 本動ける", () => {
    const budget = new FetchJobBudget(CONFIG_VALUES.fetchJobsMemoryMib.min);
    const bytes = fetchJobBytes("extract-page", null, CONFIG_VALUES.pdfMaxMib.max);
    expect(budget.canStart("content", bytes, true)).toBe(true);
  });
});

describe("予算と取り分", () => {
  it("相手の区分に待ちがあれば、相手の取り分を残す。ちょうど残るまでは動ける", () => {
    // 256MiB の 4 分の 1 の 64MiB が取り分
    const budget = new FetchJobBudget(256);
    expect(budget.shareBytes).toBe(64 * MIB);
    for (let i = 0; i < 6; i++) budget.reserve("content", 28 * MIB);
    // 168MiB 使い、残り 88MiB。28MiB 動かすと 60MiB で、フィードの取得の取り分（64MiB）を割る
    expect(budget.canStart("content", 28 * MIB, true)).toBe(false);
    // 待ちがなければ借りてよい
    expect(budget.canStart("content", 28 * MIB, false)).toBe(true);
    // 24MiB なら、ちょうど 64MiB 残る
    expect(budget.canStart("content", 24 * MIB, true)).toBe(true);
  });

  it("相手が取り分の一部を使っていれば、残すのは使っていない分だけ。取り分以上使っていれば残さない", () => {
    const budget = new FetchJobBudget(256);
    budget.reserve("feed", 40 * MIB);
    for (let i = 0; i < 6; i++) budget.reserve("content", 28 * MIB);
    // 残り 48MiB。28MiB 動かすと 20MiB で、フィードの取得の使っていない取り分（24MiB）を割る
    expect(budget.canStart("content", 28 * MIB, true)).toBe(false);
    expect(budget.canStart("content", 24 * MIB, true)).toBe(true);
    budget.reserve("feed", 30 * MIB);
    // フィードの取得は 70MiB で取り分以上。残り 18MiB に収まれば動ける
    expect(budget.canStart("content", 18 * MIB, true)).toBe(true);
    expect(budget.canStart("content", 19 * MIB, true)).toBe(false);
  });

  it("予算のちょうどまでは動け、返すと空く。返すのは 1 回だけ", () => {
    const budget = new FetchJobBudget(140);
    const releases = Array.from({ length: 5 }, () => budget.reserve("content", 28 * MIB));
    expect(budget.canStart("content", 1, false)).toBe(false);
    releases[0]?.();
    releases[0]?.();
    expect(budget.used("content")).toBe(4 * 28 * MIB);
    expect(budget.canStart("content", 28 * MIB, false)).toBe(true);
    expect(budget.canStart("content", 28 * MIB + 1, false)).toBe(false);
  });

  it("予算に収まっても、外の仕事は 32 本まで", () => {
    const budget = new FetchJobBudget(1048576);
    for (let i = 0; i < 31; i++) budget.reserve("feed", 10 * MIB);
    expect(budget.canStart("feed", 10 * MIB, false)).toBe(true);
    budget.reserve("feed", 10 * MIB);
    expect(budget.count).toBe(32);
    expect(budget.canStart("feed", 10 * MIB, false)).toBe(false);
  });

  it("最小の予算 134MiB でも、最大の PDF（100MiB）の仕事が、相手の取り分を残して 1 本動ける", () => {
    const budget = new FetchJobBudget(134);
    expect(budget.canStart("content", 100 * MIB, true)).toBe(true);
  });
});

describe("Rust の作業の領域", () => {
  it("同時に 1 つだけ使え、2 つ目は 1 つ目が終わるまで待つ。失敗しても返す", async () => {
    const area = new RustWorkArea(1);
    const order: string[] = [];
    let finishFirst!: () => void;
    const first = area.run(
      () =>
        new Promise<void>((resolve) => {
          order.push("first");
          finishFirst = resolve;
        }),
    );
    const second = area.run(async () => {
      order.push("second");
      throw new Error("decode failed");
    });
    const third = area.run(async () => {
      order.push("third");
    });
    await Promise.resolve();
    expect(order).toEqual(["first"]);
    expect(area.waiting).toBe(2);
    finishFirst();
    await first;
    await expect(second).rejects.toThrow("decode failed");
    await third;
    expect(order).toEqual(["first", "second", "third"]);
    expect(area.inUse).toBe(0);
  });
});
