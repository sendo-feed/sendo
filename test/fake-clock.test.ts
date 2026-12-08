import { describe, expect, it, vi } from "vitest";
import { hostGate } from "../src/fetcher/polite-fetch";
import { runWithFakeClock, useHostGateInterval } from "./helpers";

/*
 * 期限を確かめるテストの道具（test/helpers.ts の runWithFakeClock）が、テストが時間の上限で落ちても、偽の時計と
 * AbortSignal.timeout の差し替え、同じホストの間隔を次のテストに残さないこと。
 * 2 つのテストは、この順に動く（Vitest は、1 つのファイルの中のテストを書いた順に動かす）。
 */

const realTimeout = AbortSignal.timeout;

describe("runWithFakeClock を使ったテストが時間の上限で落ちたとき", () => {
  useHostGateInterval(0);

  // 終わらない仕事を待ち、時間の上限（100 ミリ秒）で落ちる。落ちることを期待する（it.fails）
  it.fails("終わらない仕事を待つテストは、時間の上限で落ちる", async () => {
    await runWithFakeClock(() => new Promise<never>(() => {}));
  }, 100);

  it("次のテストには、偽の時計も差し替えも残らず、取り残されたループも時計を進めない", async () => {
    expect(vi.isFakeTimers()).toBe(false);
    expect(AbortSignal.timeout).toBe(realTimeout);
    expect(hostGate.intervalMs).toBe(0);

    // このテストで偽の時計にしても、前のテストのループが進めない
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const startedAt = Date.now();
      // 前のテストのループが番を受け取るだけの、実の時間をおく
      for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
      expect(Date.now()).toBe(startedAt);
    } finally {
      vi.useRealTimers();
    }
  });
});
