import { describe, expect, it } from "vitest";
import { USER_HEALTH_METRICS } from "../../src/user-health/health";
import { describeUserHealth, userHealthWords } from "../../src/user-health/health-words";

/*
 * 利用者の健全性の指標の言葉（docs/decisions/user-health.md の 9）。指標を足して言葉を足し忘れると、ここで見つける
 */
describe("利用者の健全性の指標の言葉", () => {
  it("すべての指標に言葉があり、3 つの指標が並んでいる", () => {
    expect(USER_HEALTH_METRICS.map((metric) => metric.name)).toEqual([
      "subscription-fetch-failure",
      "subscription-quiet",
      "bell-limited",
    ]);
    for (const metric of USER_HEALTH_METRICS) {
      expect(userHealthWords(metric.name), metric.name).toBeDefined();
      for (const state of ["warning", "critical"]) {
        const text = describeUserHealth(metric.name, "feed-id", state);
        expect(text, `${metric.name} ${state}`).toMatch(/^[^。]+。.+。$/);
      }
    }
  });

  it("ok と unknown、言葉のない指標は null", () => {
    for (const metric of USER_HEALTH_METRICS) {
      expect(describeUserHealth(metric.name, "x", "ok")).toBeNull();
      expect(describeUserHealth(metric.name, "x", "unknown")).toBeNull();
    }
    expect(describeUserHealth("no-such-metric", "", "warning")).toBeNull();
    expect(describeUserHealth("toString", "", "warning")).toBeNull();
  });

  it("決定の表のとおりの文で、critical と warning で影響が分かれる", () => {
    expect(describeUserHealth("subscription-fetch-failure", "a", "critical")).toBe(
      "フィードの取得が失敗し続けています。新しい記事が届いていません。取得は週 1 回に減らしています。",
    );
    expect(describeUserHealth("subscription-fetch-failure", "a", "warning")).toBe(
      "フィードの取得が失敗し続けています。新しい記事が届いていません。",
    );
    expect(describeUserHealth("subscription-quiet", "a", "warning")).toBe(
      "フィードに新しい記事が長く出ていません。配信が止まったか、移転したおそれがあります。",
    );
    // 上限はアカウント全体で数えることを伝える
    expect(describeUserHealth("bell-limited", "a", "warning")).toBe(
      "ベルの通知の一部を、上限のため送っていません。通知は 1 時間に 20 通までで、アカウントのすべてのベルを合わせて数えます。送らなかった記事も受信箱に未読で入っています。",
    );
  });
});
