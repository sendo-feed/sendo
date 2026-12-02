import { describe, expect, it } from "vitest";
import { summarizeJudgements } from "../../src/system-status/current-health";
import type { HealthJudgement } from "../../src/system-status/health";

/* 対象ごとの判定を、指標の今の判定にまとめる決まり（docs/decisions/system-status.md の 6） */

const AT = new Date("2026-12-01T00:00:00Z");

const judgement = (
  target: string,
  state: HealthJudgement["state"],
  value: number | null,
): HealthJudgement => ({
  metric: "m",
  target,
  state,
  value,
  unit: value === null ? null : "minutes",
});

describe("summarizeJudgements", () => {
  it("対象がなければ ok で、値と単位は null", () => {
    expect(summarizeJudgements("m", [], AT)).toEqual({
      metric: "m",
      state: "ok",
      value: null,
      unit: null,
      judgedAt: AT,
      description: null,
      targets: [],
    });
  });

  it("状態の決まった対象のうちいちばん悪いものにし、値はその状態の対象のうちいちばん大きいもの", () => {
    const result = summarizeJudgements(
      "m",
      [
        judgement("a", "ok", 50),
        judgement("b", "warning", 3),
        judgement("c", "critical", 7),
        judgement("d", "critical", 12),
        judgement("e", "unknown", 99),
      ],
      AT,
    );
    expect(result).toMatchObject({ state: "critical", value: 12, unit: "minutes" });
    // ok でない対象を、悪い順、値の大きい順に
    expect(result.targets.map((target) => target.target)).toEqual(["d", "c", "b", "e"]);
  });

  it("unknown の対象があっても、状態の決まった対象があればそちらで決める", () => {
    const result = summarizeJudgements(
      "m",
      [judgement("a", "unknown", null), judgement("b", "ok", 4)],
      AT,
    );
    expect(result).toMatchObject({ state: "ok", value: 4 });
    expect(result.targets).toEqual([
      { target: "a", state: "unknown", value: null, unit: null, description: null },
    ]);
  });

  it("unknown の対象だけなら unknown で、値は unknown の対象のうちいちばん大きいもの（null はいちばん小さい）", () => {
    const result = summarizeJudgements(
      "m",
      [judgement("a", "unknown", null), judgement("b", "unknown", 5)],
      AT,
    );
    expect(result).toMatchObject({ state: "unknown", value: 5, unit: "minutes" });
    expect(result.targets.map((target) => target.target)).toEqual(["b", "a"]);
  });

  it("同じ状態で値も同じなら、名前の順に並べる", () => {
    const result = summarizeJudgements(
      "m",
      [judgement("z", "warning", 1), judgement("a", "warning", 1), judgement("m", "warning", null)],
      AT,
    );
    expect(result.targets.map((target) => target.target)).toEqual(["a", "z", "m"]);
  });

  it("対象を分けない指標（対象が空文字）は、悪くても一覧を空にする", () => {
    expect(summarizeJudgements("m", [judgement("", "critical", 9)], AT)).toMatchObject({
      state: "critical",
      value: 9,
      targets: [],
    });
  });
});
