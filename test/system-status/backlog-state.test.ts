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
});
