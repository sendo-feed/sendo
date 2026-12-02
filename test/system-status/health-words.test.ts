import { describe, expect, it } from "vitest";
import { BACKLOG_NAMES, backlogLimits } from "../../src/db/backlogs";
import { defaultConfigValues } from "../../src/platform/resolve-config-values";
import { EXTERNAL_SERVICES } from "../../src/system-status/external-calls";
import { HEALTH_METRICS } from "../../src/system-status/health";
import {
  describeHealth,
  HEALTH_WORDS_TARGETS,
  healthWords,
  PROGRESS_FORM_BACKLOGS,
} from "../../src/system-status/health-words";

/*
 * 健全性の指標の言葉（docs/decisions/system-status.md の 14）。指標、積み残しの口の仕組み、external-service の
 * サービスを足して言葉を足し忘れると、ここで見つける
 */

/** 仕事の種類ごとの指標 */
const JOB_METRICS = ["job-queue-delay", "job-gave-up", "job-lease-expired"];

/** 指標ごとの、言葉を引く対象の一覧 */
function targetsOf(metric: string): string[] {
  if (metric === "backlog-delay") return [...BACKLOG_NAMES];
  if (metric === "external-service") return [...EXTERNAL_SERVICES];
  if (JOB_METRICS.includes(metric)) return ["fetch-feed", "extract-page"];
  return [""];
}

describe("言葉の足し忘れ", () => {
  it("今あるすべての指標に言葉がある", () => {
    for (const metric of HEALTH_METRICS) {
      for (const target of targetsOf(metric.name)) {
        expect(healthWords(metric.name, target), `${metric.name} · ${target}`).toBeDefined();
      }
    }
  });

  it("言葉の引き方の種類が、指標の一覧と同じ指標を指す", () => {
    expect(
      [
        ...HEALTH_WORDS_TARGETS.single,
        ...HEALTH_WORDS_TARGETS.job,
        "backlog-delay",
        "external-service",
      ].sort(),
    ).toEqual(HEALTH_METRICS.map((metric) => metric.name).sort());
    expect(HEALTH_WORDS_TARGETS.job.slice().sort()).toEqual(JOB_METRICS.slice().sort());
  });

  it("積み残しの口のすべての仕組みに言葉があり、言葉だけの仕組みはない", () => {
    expect(HEALTH_WORDS_TARGETS.backlog.slice().sort()).toEqual([...BACKLOG_NAMES].sort());
  });

  it("external-service のすべてのサービスに言葉があり、言葉だけのサービスはない", () => {
    expect(HEALTH_WORDS_TARGETS.externalService.slice().sort()).toEqual(
      [...EXTERNAL_SERVICES].sort(),
    );
  });

  it("積み残しの値の形は、決定の 2 の表の起点に合わせる", () => {
    const limits = backlogLimits(defaultConfigValues());
    expect(PROGRESS_FORM_BACKLOGS.slice().sort()).toEqual(
      BACKLOG_NAMES.filter((name) => limits[name].measuredFrom === "progress").sort(),
    );
  });

  it("言葉の 1 つの文は 100 文字まで。何が起きているかと回復の言い方は「。」を持たず、値の文は「。」で終える", () => {
    for (const metric of HEALTH_METRICS) {
      for (const target of targetsOf(metric.name)) {
        const words = healthWords(metric.name, target);
        if (words === undefined) throw new Error(`${metric.name} · ${target}`);
        for (const sentence of [
          words.happening,
          words.recovered,
          words.impact.critical,
          words.impact.warning,
        ]) {
          expect(sentence.endsWith("。")).toBe(false);
          for (const part of sentence.split("。")) expect(part.length).toBeLessThanOrEqual(100);
        }
        for (const sentence of [words.ongoing(123456), words.resolved(123456)]) {
          expect(sentence).toMatch(/。$/);
          expect(sentence.length).toBeLessThanOrEqual(100);
        }
      }
    }
  });
});

describe("説明の文（決定の 6、10）", () => {
  it("「何が起きているか。影響。」の形で、状態の影響を使う。値は入れない", () => {
    expect(describeHealth("backlog-delay", "article-search", "critical")).toBe(
      "検索の索引が遅れています。新しい記事が検索で見つかるまでに時間がかかっています。",
    );
    expect(describeHealth("external-service", "discord-api", "warning")).toBe(
      "Discord への要求が失敗しています。Discord の新しい投稿の一部が届くのが遅れています。",
    );
    expect(describeHealth("job-gave-up", "fetch-feed", "critical")).toBe(
      "仕事（fetch-feed）が失敗し、やり直しを諦めました。諦めた仕事の分の処理が行われていません。",
    );
  });

  it("影響が空なら「何が起きているか。」だけ", () => {
    expect(describeHealth("article-intake", "", "critical")).toBe("新しい記事が入っていません。");
  });

  it("ok と unknown、言葉のない指標と対象は null", () => {
    expect(describeHealth("memory", "", "ok")).toBeNull();
    expect(describeHealth("memory", "", "unknown")).toBeNull();
    expect(describeHealth("backlog-delay", "removed-backlog", "critical")).toBeNull();
    expect(describeHealth("backlog-delay", "", "critical")).toBeNull();
    expect(describeHealth("removed-metric", "", "critical")).toBeNull();
    expect(describeHealth("memory", "x", "critical")).toBeNull();
    expect(describeHealth("job-gave-up", "", "critical")).toBeNull();
    // オブジェクトの持つ名前を、言葉と取り違えない
    expect(describeHealth("backlog-delay", "constructor", "critical")).toBeNull();
    expect(describeHealth("toString", "", "critical")).toBeNull();
  });
});
