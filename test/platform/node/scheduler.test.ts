import { afterEach, describe, expect, it, vi } from "vitest";
import { nextScheduledTime, startScheduler } from "../../../src/platform/node/scheduler";

describe("定期実行", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("時計の 5 分の区切りに合わせる（docs/decisions/jobs.md の 12）", () => {
    expect(nextScheduledTime(new Date("2026-11-16T17:59:59.999Z")).toISOString()).toBe(
      "2026-11-16T18:00:00.000Z",
    );
    expect(nextScheduledTime(new Date("2026-11-16T12:03:00.000Z")).toISOString()).toBe(
      "2026-11-16T12:05:00.000Z",
    );
    expect(nextScheduledTime(new Date("2026-11-16T12:05:00.000Z")).toISOString()).toBe(
      "2026-11-16T12:10:00.000Z",
    );
  });

  it("区切りごとに、予定した区切りの時刻を渡して呼ぶ", async () => {
    vi.useFakeTimers({ now: new Date("2026-11-16T17:55:00Z") });
    const tick = vi.fn(async (_: Date) => {});
    const scheduler = startScheduler(tick);

    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    await scheduler.stop();

    expect(tick.mock.calls.map(([time]) => time.toISOString())).toEqual([
      "2026-11-16T18:00:00.000Z",
      "2026-11-16T18:05:00.000Z",
      "2026-11-16T18:10:00.000Z",
    ]);
  });

  it("タイマーが時計で見て早く発火しても、時計が区切りに届いてから 1 回だけ呼び、次は次の区切りで呼ぶ", async () => {
    vi.useFakeTimers({ now: new Date("2026-11-16T17:55:00Z") });
    // 時計（now）がタイマーより遅れている。タイマーが発火したとき、時計は区切りの 1ms 手前を指す
    let lag = 0;
    const now = () => new Date(Date.now() - lag);
    const calledAt: string[] = [];
    const tick = vi.fn(async (_: Date) => {
      calledAt.push(now().toISOString());
    });
    const scheduler = startScheduler(tick, { now });
    lag = 1;

    await vi.advanceTimersByTimeAsync(5 * 60 * 1000); // 18:00 のタイマーが発火する（時計は 17:59:59.999）
    await vi.advanceTimersByTimeAsync(1000); // 同じ区切りでもう一度呼ぶなら、ここで呼ばれる
    expect(tick.mock.calls.map(([time]) => time.toISOString())).toEqual([
      "2026-11-16T18:00:00.000Z",
    ]);
    // tick の中の時刻は、区切りの手前にならない（区切りちょうどが期限のものを取りこぼさない）
    expect(calledAt).toEqual(["2026-11-16T18:00:00.000Z"]);

    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    await scheduler.stop();
    expect(tick.mock.calls.map(([time]) => time.toISOString())).toEqual([
      "2026-11-16T18:00:00.000Z",
      "2026-11-16T18:05:00.000Z",
    ]);
  });

  it("早く発火したと見たあと、待ち直す前に時計が区切りを越えても、その区切りを飛ばさない", async () => {
    vi.useFakeTimers({ now: new Date("2026-11-16T17:55:00Z") });
    // 次の 1 回だけ、時計が 1ms 遅れて見える（発火したときの確かめは 17:59:59.999、待ち直すときは 18:00）
    let lagOnce = false;
    const now = () => {
      const lag = lagOnce ? 1 : 0;
      lagOnce = false;
      return new Date(Date.now() - lag);
    };
    const tick = vi.fn(async (_: Date) => {});
    const scheduler = startScheduler(tick, { now });
    lagOnce = true;

    await vi.advanceTimersByTimeAsync(5 * 60 * 1000); // 18:00 のタイマーが発火する
    await vi.advanceTimersByTimeAsync(1000);
    expect(tick.mock.calls.map(([time]) => time.toISOString())).toEqual([
      "2026-11-16T18:00:00.000Z",
    ]);

    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    await scheduler.stop();
    expect(tick.mock.calls.map(([time]) => time.toISOString())).toEqual([
      "2026-11-16T18:00:00.000Z",
      "2026-11-16T18:05:00.000Z",
    ]);
  });

  it("時計が大きく戻ったときは、戻った時刻の次の区切りで呼ぶ", async () => {
    vi.useFakeTimers({ now: new Date("2026-11-16T17:55:00Z") });
    let lag = 0;
    const tick = vi.fn(async (_: Date) => {});
    const scheduler = startScheduler(tick, { now: () => new Date(Date.now() - lag) });
    lag = 60 * 60 * 1000; // 18:00 のタイマーが発火する前に、時計が 1 時間戻る

    await vi.advanceTimersByTimeAsync(5 * 60 * 1000); // 発火したとき、時計は 17:00
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000); // 時計で 17:05
    await scheduler.stop();

    expect(tick.mock.calls.map(([time]) => time.toISOString())).toEqual([
      "2026-11-16T17:05:00.000Z",
    ]);
  });

  it("区切りをいくつか過ぎてから発火したときは、過ぎた区切りをまとめて呼ばない", async () => {
    vi.useFakeTimers({ now: new Date("2026-11-16T17:55:00Z") });
    // 時計がタイマーより進んでいる。18:00 のタイマーが発火したとき、時計は 18:12 を指す
    let lead = 0;
    const tick = vi.fn(async (_: Date) => {});
    const scheduler = startScheduler(tick, { now: () => new Date(Date.now() + lead) });
    lead = 12 * 60 * 1000;

    await vi.advanceTimersByTimeAsync(5 * 60 * 1000); // 18:00 のタイマーが発火する（時計は 18:12）
    await vi.advanceTimersByTimeAsync(3 * 60 * 1000); // 時計で 18:15
    await scheduler.stop();

    expect(tick.mock.calls.map(([time]) => time.toISOString())).toEqual([
      "2026-11-16T18:00:00.000Z",
      "2026-11-16T18:15:00.000Z",
    ]);
  });

  it("前の回が終わっていなければ、その区切りは飛ばす。例外が出ても続ける", async () => {
    vi.useFakeTimers({ now: new Date("2026-11-16T18:00:00Z") });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    let release: () => void = () => {};
    const tick = vi
      .fn<(time: Date) => Promise<void>>()
      .mockImplementationOnce(() => new Promise<void>((resolve) => (release = resolve)))
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValue(undefined);
    const scheduler = startScheduler(tick);

    await vi.advanceTimersByTimeAsync(5 * 60 * 1000); // 1 回目が始まる
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000); // 1 回目が終わっていないので飛ばす
    release();
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000); // 2 回目は例外
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000); // 3 回目も呼ばれる
    await scheduler.stop();

    expect(tick.mock.calls.map(([time]) => time.toISOString())).toEqual([
      "2026-11-16T18:05:00.000Z",
      "2026-11-16T18:15:00.000Z",
      "2026-11-16T18:20:00.000Z",
    ]);
  });
});
