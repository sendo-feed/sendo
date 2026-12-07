import { describe, expect, it, vi } from "vitest";
import { GateTicket, HostGate } from "../../src/fetcher/host-gate";
import { hostGate } from "../../src/fetcher/polite-fetch";
import { useHostGateInterval } from "../helpers";

/*
 * 同じホストへの取得を 1 つずつにする（docs/decisions/content.md の 17）。時計と待ちを差し替えて、
 * 実際には待たずに確かめる。
 */

/** 差し替えた時計。sleep は、その分だけ時計を進めて、記録する */
function fakeClock() {
  let now = 1_000_000;
  const sleeps: number[] = [];
  return {
    now: () => now,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      now += ms;
    },
    advance: (ms: number) => {
      now += ms;
    },
    sleeps,
  };
}

/** 外から終わらせられる仕事 */
function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** 待っている仕事を先へ進める */
const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

describe("HostGate", () => {
  it("同じホストの仕事は、1 つずつ順に動かす", async () => {
    const clock = fakeClock();
    const gate = new HostGate({ intervalMs: 0, ...clock });
    const log: string[] = [];
    let running = 0;
    let most = 0;
    const tasks = [deferred(), deferred(), deferred()];
    const runs = tasks.map((task, i) =>
      gate.run("a.example", "background", async () => {
        running++;
        most = Math.max(most, running);
        log.push(`start ${i}`);
        await task.promise;
        log.push(`end ${i}`);
        running--;
      }),
    );
    await flush();
    expect(log).toEqual(["start 0"]);
    tasks[0]?.resolve();
    await flush();
    expect(log).toEqual(["start 0", "end 0", "start 1"]);
    tasks[1]?.resolve();
    tasks[2]?.resolve();
    await Promise.all(runs);
    expect(log).toEqual(["start 0", "end 0", "start 1", "end 1", "start 2", "end 2"]);
    expect(most).toBe(1);
  });

  it("違うホストの仕事は、待たずに並べて動かす", async () => {
    const clock = fakeClock();
    const gate = new HostGate({ intervalMs: 1000, ...clock });
    const a = deferred();
    const started: string[] = [];
    const runA = gate.run("a.example", "background", async () => {
      started.push("a");
      await a.promise;
    });
    const runB = gate.run("b.example", "background", async () => {
      started.push("b");
    });
    await runB;
    expect(started).toEqual(["a", "b"]);
    a.resolve();
    await runA;
    expect(clock.sleeps).toEqual([]);
  });

  it("前の仕事が終わってから、間隔を空けて次を始める", async () => {
    const clock = fakeClock();
    const gate = new HostGate({ intervalMs: 1000, ...clock });
    await gate.run("a.example", "background", async () => {});
    clock.advance(300);
    await gate.run("a.example", "background", async () => {});
    expect(clock.sleeps).toEqual([700]);

    // 間隔が過ぎていれば、待たない
    clock.advance(1000);
    await gate.run("a.example", "background", async () => {});
    expect(clock.sleeps).toEqual([700]);
  });

  it("順番を待っていた仕事も、前の仕事が終わってから間隔を空ける", async () => {
    const clock = fakeClock();
    const gate = new HostGate({ intervalMs: 1000, ...clock });
    const first = deferred();
    const starts: number[] = [];
    const runs = [
      gate.run("a.example", "background", async () => {
        starts.push(clock.now());
        await first.promise;
      }),
      gate.run("a.example", "background", async () => {
        starts.push(clock.now());
      }),
    ];
    await flush();
    clock.advance(5000);
    first.resolve();
    await Promise.all(runs);
    expect(starts).toEqual([1_000_000, 1_006_000]);
  });

  it("読者が開いたとき（interactive）は、抜く仕事（background）より前に並べる", async () => {
    const clock = fakeClock();
    const gate = new HostGate({ intervalMs: 0, ...clock });
    const first = deferred();
    const order: string[] = [];
    const run = (name: string, priority: "interactive" | "background") =>
      gate.run("a.example", priority, async () => {
        order.push(name);
        if (name === "job 0") await first.promise;
      });
    const runs = [
      run("job 0", "background"),
      run("job 1", "background"),
      run("job 2", "background"),
      run("reader 0", "interactive"),
      run("reader 1", "interactive"),
    ];
    await flush();
    first.resolve();
    await Promise.all(runs);
    // 動いている仕事は追い越さない。読者どうしは来た順
    expect(order).toEqual(["job 0", "reader 0", "reader 1", "job 1", "job 2"]);
  });

  it("待っている仕事を interactive に上げると、読者の位置へ並び直す", async () => {
    const gate = new HostGate({ intervalMs: 0, ...fakeClock() });
    const first = deferred();
    const order: string[] = [];
    const tickets = [0, 1, 2].map(() => new GateTicket("background"));
    const runs = tickets.map((ticket, i) =>
      gate.run("a.example", ticket, async () => {
        order.push(`job ${i}`);
        if (i === 0) await first.promise;
      }),
    );
    const reader = gate.run("a.example", "interactive", async () => {
      order.push("reader");
    });
    await flush();
    // job 2 を開いた読者がいる。先に並んだ読者は追い越さない
    tickets[2]?.promote();
    // 動いている仕事を上げても、何も変わらない
    tickets[0]?.promote();
    expect(tickets[2]?.priority).toBe("interactive");
    first.resolve();
    await Promise.all([...runs, reader]);
    expect(order).toEqual(["job 0", "reader", "job 2", "job 1"]);
  });

  it("動き終えた札を上げても、何も起きない", async () => {
    const gate = new HostGate({ intervalMs: 0, ...fakeClock() });
    const ticket = new GateTicket("background");
    await gate.run("a.example", ticket, async () => {});
    ticket.promote();
    expect(await gate.run("a.example", "background", async () => "ok")).toBe("ok");
  });

  it("仕事が失敗しても、次に順番を渡す", async () => {
    const clock = fakeClock();
    const gate = new HostGate({ intervalMs: 0, ...clock });
    const failing = gate.run("a.example", "background", async () => {
      throw new Error("boom");
    });
    const next = gate.run("a.example", "background", async () => "ok");
    await expect(failing).rejects.toThrow("boom");
    expect(await next).toBe("ok");
  });

  it("仕事の結果を返す", async () => {
    const gate = new HostGate({ intervalMs: 0, ...fakeClock() });
    expect(await gate.run("a.example", "interactive", async () => 42)).toBe(42);
  });

  describe("順番を待つのをやめる（signal）", () => {
    it("列で待っている間に中断されたら、仕事を動かさずに投げ、列から外れて次の待ちに順番が回る", async () => {
      const gate = new HostGate({ intervalMs: 0, ...fakeClock() });
      const first = deferred();
      const log: string[] = [];
      const running = gate.run("a.example", "background", async () => {
        log.push("first");
        await first.promise;
      });
      await flush();
      const controller = new AbortController();
      const cancelled = gate.run(
        "a.example",
        "interactive",
        async () => {
          log.push("cancelled");
        },
        { signal: controller.signal },
      );
      const after = gate.run("a.example", "background", async () => {
        log.push("after");
      });
      await flush();

      const reason = new Error("deadline");
      controller.abort(reason);
      await expect(cancelled).rejects.toBe(reason);
      first.resolve();
      await running;
      await after;

      expect(log).toEqual(["first", "after"]);
      // 外れた待ちが列に残っていれば、ここで順番が回らず止まる
      expect(await gate.run("a.example", "background", async () => "ok")).toBe("ok");
    });

    it("前の取得との間隔を空けている間に中断されたら、仕事を動かさずに次へ渡し、間隔の起点を変えない", async () => {
      const clock = fakeClock();
      const controller = new AbortController();
      const gate = new HostGate({
        intervalMs: 1_000,
        now: clock.now,
        sleep: async (ms) => {
          await clock.sleep(ms);
          // 間隔を空けている間に締め切りが来る
          controller.abort(new Error("deadline"));
        },
      });
      await gate.run("a.example", "background", async () => {});
      let ran = false;

      const cancelled = gate.run(
        "a.example",
        "interactive",
        async () => {
          ran = true;
        },
        { signal: controller.signal },
      );

      await expect(cancelled).rejects.toThrow("deadline");
      expect(ran).toBe(false);
      // 前の取得から 1 秒たったので、次はすぐに動く（中断した回を取得として数えない）
      expect(await gate.run("a.example", "background", async () => "ok")).toBe("ok");
      expect(clock.sleeps).toEqual([1_000]);
    });

    it("すでに中断された合図なら、並ばずにすぐ投げる", async () => {
      const gate = new HostGate({ intervalMs: 0, ...fakeClock() });
      let ran = false;

      await expect(
        gate.run(
          "a.example",
          "interactive",
          async () => {
            ran = true;
          },
          { signal: AbortSignal.abort(new Error("deadline")) },
        ),
      ).rejects.toThrow("deadline");

      expect(ran).toBe(false);
      expect(await gate.run("a.example", "background", async () => "ok")).toBe("ok");
    });
  });
});

describe("ジョブの表が取り出す前の確かめ（docs/decisions/jobs.md の 2）", () => {
  it("記録のないホストと、前の取得から間隔が空いたホストは待たない。取得中と間隔の途中は、前の取得の長さ ＋ 間隔を返し、上限で切る", async () => {
    const clock = fakeClock();
    const gate = new HostGate({ intervalMs: 1000, ...clock });
    expect(gate.waitBeforeStart("a.example", 11_000)).toBeNull();

    // 取得中（まだ終えた取得がない）なら、間隔だけ
    const first = deferred();
    const running = gate.run("a.example", "background", () => first.promise);
    await Promise.resolve();
    expect(gate.waitBeforeStart("a.example", 11_000)).toBe(1000);

    // 3 秒かかって終わった直後は、3 秒 ＋ 1 秒。ちょうど間隔が過ぎたら待たない
    clock.advance(3000);
    first.resolve();
    await running;
    expect(gate.waitBeforeStart("a.example", 11_000)).toBe(4000);
    clock.advance(999);
    expect(gate.waitBeforeStart("a.example", 11_000)).toBe(4000);
    clock.advance(1);
    expect(gate.waitBeforeStart("a.example", 11_000)).toBeNull();

    // 20 秒かかった取得のあとは、上限の 11 秒で切る
    await gate.run("a.example", "background", async () => clock.advance(20_000));
    expect(gate.waitBeforeStart("a.example", 11_000)).toBe(11_000);
  });

  it("予約したホストは、取りにいき始めるか予約を返すまで取得中とみなす", async () => {
    const clock = fakeClock();
    const gate = new HostGate({ intervalMs: 1000, ...clock });
    const release = gate.reserve("b.example");
    expect(gate.waitBeforeStart("b.example", 11_000)).toBe(1000);
    release();
    release();
    expect(gate.waitBeforeStart("b.example", 11_000)).toBeNull();

    // 取りにいき始めたら予約は外れ、終えて間隔が過ぎれば待たない
    gate.reserve("b.example");
    await gate.run("b.example", "background", async () => {
      expect(gate.waitBeforeStart("b.example", 11_000)).toBe(1000);
    });
    clock.advance(1000);
    expect(gate.waitBeforeStart("b.example", 11_000)).toBeNull();
  });
});

describe("間隔の差し替え（テストのため）", () => {
  it("差し替えた間隔で空け、戻す関数で元の間隔に戻す", async () => {
    const clock = fakeClock();
    const gate = new HostGate({ intervalMs: 1000, ...clock });
    const restore = gate.overrideInterval(0);
    expect(gate.intervalMs).toBe(0);
    await gate.run("a.example", "background", async () => {});
    await gate.run("a.example", "background", async () => {});
    expect(clock.sleeps).toEqual([]);

    restore();
    expect(gate.intervalMs).toBe(1000);
    await gate.run("a.example", "background", async () => {});
    expect(clock.sleeps).toEqual([1000]);
  });
});

describe("本番で動く順番（src/fetcher/polite-fetch.ts の hostGate。src/platform/node/main.ts も同じものを使う）", () => {
  it("同じホストへの取得は、前の取得が終わってから 1 秒空けて始める", async () => {
    expect(hostGate.intervalMs).toBe(1000);
    // 本物の時計と待ち（Date.now と setTimeout）を偽にして、実際には待たずに確かめる
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const host = `${crypto.randomUUID()}.example`;
      await hostGate.run(host, "background", async () => {});
      let started = false;
      const second = hostGate.run(host, "background", async () => {
        started = true;
      });
      await vi.advanceTimersByTimeAsync(999);
      expect(started).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(started).toBe(true);
      await second;
    } finally {
      vi.useRealTimers();
    }
  });

  describe("useHostGateInterval を呼んだ describe の中", () => {
    useHostGateInterval(0);

    it("間隔を差し替える", () => {
      expect(hostGate.intervalMs).toBe(0);
    });
  });

  it("useHostGateInterval を呼んだ範囲を出たら、後片付けで 1 秒に戻る（テストのファイルを分けて読み込まなくても、次のファイルに漏れない）", () => {
    expect(hostGate.intervalMs).toBe(1000);
  });
});
