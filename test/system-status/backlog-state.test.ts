import { describe, expect, it } from "vitest";
import type { BacklogReport } from "../../src/db/backlogs";
import { judgeBacklog } from "../../src/system-status/backlog-state";

/**
 * 遅れの状態の決め方（docs/decisions/system-status.md の 2）。口の文からは作れない値（待ちがあるのに、いちばん
 * 古い待ちの時刻が空）だけを、ここで直接確かめる。ほかは今の状態の API から確かめる（test/api/backlogs.test.ts）
 */
describe("judgeBacklog", () => {
  const at = new Date("2026-11-30T12:00:00Z");
  const report: BacklogReport = {
    name: "article-language",
    pending: 3,
    oldestPendingAt: null,
    lastProgressAt: new Date(at.getTime() - 24 * 60 * 60 * 1000),
    perRunCount: null,
    delayAfterMinutes: 20,
  };

  it("いちばん古い待ちから測る仕組みで、待ちの時刻が空なら delayed にしない", () => {
    expect(
      judgeBacklog(report, {
        at,
        startedAt: new Date(0),
        translationAvailable: true,
        measuredFrom: "oldest",
      }),
    ).toMatchObject({ waitedSince: null, state: "on_schedule" });
    expect(
      judgeBacklog(
        { ...report, perRunCount: 2 },
        { at, startedAt: new Date(0), translationAvailable: true, measuredFrom: "oldest" },
      ),
    ).toMatchObject({ waitedSince: null, state: "delay_expected" });
  });

  it("最後に進んだ時刻から測る仕組みで、起点を起動した時刻にしたかを返す（ちょうど同じ時刻なら進んだ時刻）", () => {
    const startedAt = new Date(at.getTime() - 60 * 60 * 1000);
    const judge = (lastProgressAt: Date | null) =>
      judgeBacklog(
        { ...report, lastProgressAt },
        { at, startedAt, translationAvailable: true, measuredFrom: "progress" },
      );
    expect(judge(null)).toMatchObject({ waitedSince: startedAt, measuredFromStartup: true });
    expect(judge(new Date(startedAt.getTime() - 1))).toMatchObject({
      waitedSince: startedAt,
      measuredFromStartup: true,
    });
    expect(judge(startedAt)).toMatchObject({ waitedSince: startedAt, measuredFromStartup: false });
    expect(
      judgeBacklog(
        { ...report, pending: 0, lastProgressAt: null },
        { at, startedAt, translationAvailable: true, measuredFrom: "progress" },
      ),
    ).toMatchObject({ state: "idle", measuredFromStartup: false });
    // いちばん古い待ちから測る仕組みは、起動した時刻を起点にしない
    expect(
      judgeBacklog(
        { ...report, lastProgressAt: null },
        { at, startedAt, translationAvailable: true, measuredFrom: "oldest" },
      ),
    ).toMatchObject({ measuredFromStartup: false });
  });
});
