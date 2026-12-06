import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_BOUND_PARAMETERS, RESERVED_PARAMETERS } from "../../src/db/chunk";
import { CONFIG_VALUES, FIXED_VALUES } from "../../src/platform/config-values";
import { ConfigValuesError, readConfigValues } from "../../src/platform/node";
import {
  fetchIntervalMs,
  parseConfigValue,
  resolveConfigValues,
  storageLimitBytes,
} from "../../src/platform/resolve-config-values";

/**
 * 設定できる数の値（docs/decisions/container.md の 11、docs/decisions/config-values.md）。
 * 起動のときと同じく、環境変数の組を readConfigValues に渡して確かめる
 */

const DEFAULTS = {
  fetchIntervalMinutes: 30,
  storageLimitMib: 10240,
  jobRunRetentionDays: 7,
  systemSampleRetentionDays: 30,
  healthEventRetentionDays: 30,
  healthAlertSamplesCount: 3,
  healthAlertRepeatMinutes: 360,
  jobQueueDelayMinutes: 30,
  jobGaveUpCriticalCount: 3,
  articleIntakeStallMinutes: 720,
  memoryRssCriticalMib: 2560,
  subscriptionFailingWarningHours: 24,
  subscriptionQuietDays: 90,
  subscriptionsPerUserCount: 500,
  translationLongThresholdChars: 3000,
  feedLeaseRoundsPerScheduleCount: 20,
  backgroundIntervalMinutes: 10,
  cleanUpUtcHour: 18,
  opmlImportPerJobCount: 10,
  feedContentPerJobCount: 30,
  pdfMaxMib: 20,
  pdfStoragePercent: 25,
  pdfFetchesPerFeedPerDayCount: 20,
  feedStoragePercent: 5,
  storageEvictionPerJobCount: 100,
  storageMeasurementPerJobCount: 30,
  cleanUpRowsPerStatementCount: 500,
  languageDetectionPerJobCount: 10,
  articleAnalysisPerJobCount: 100,
  analysisBackfillPerJobCount: 100,
  analysisBackfillScanPerJobCount: 1000,
  analysisRepickPerScheduleCount: 1000,
  pageArticleRepickPerScheduleCount: 200,
  pageFeedFetchIntervalMinutes: 60,
  pageFeedNewPerFetchCount: 50,
  fetchJobsMemoryMib: 256,
  searchIndexPerJobCount: 50,
  searchIndexBackfillPerScheduleCount: 100,
  tagJudgePerJobCount: 500,
  tagRejudgePerJobCount: 500,
  tagRejudgeStalledPerScheduleCount: 100,
  bellJudgePerJobCount: 50,
  activityMinViewSeconds: 3,
  translationDecidePerJobCount: 100,
  translationSendPerJobCount: 100,
  translationBatchChecksPerScheduleCount: 10,
  retranslationCopyPerScheduleCount: 100,
  feedFetchBacklogDelayMinutes: 10,
  discordFetchBacklogDelayMinutes: 10,
  articleLanguageBacklogDelayMinutes: 20,
  articleSearchBacklogDelayMinutes: 20,
  articleAnalysisBacklogDelayMinutes: 80,
  articleAnalysisBackfillBacklogDelayMinutes: 60,
  translationBacklogDelayMinutes: 120,
  tagJudgeBacklogDelayMinutes: 20,
  tagRejudgeBacklogDelayMinutes: 30,
  storageMeasureBacklogDelayMinutes: 60,
  pageArticleBacklogDelayMinutes: 30,
};

describe("設定できる数の値", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("一覧の既定は決定のとおりで、どれも範囲と刻みの中にある", () => {
    expect(readConfigValues({})).toEqual(DEFAULTS);
    for (const [name, definition] of Object.entries(CONFIG_VALUES)) {
      expect(parseConfigValue(definition, String(definition.default)), name).toBe(
        definition.default,
      );
      // 一覧の名前は、環境変数の名前を camelCase にしたもの（決定の 11）
      const camel = definition.env
        .toLowerCase()
        .replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
      expect(camel).toBe(name);
    }
  });

  it("先頭の 0 は除いて読み、前後の空白（全角を含む）は除く", () => {
    expect(readConfigValues({ FETCH_INTERVAL_MINUTES: "010" }).fetchIntervalMinutes).toBe(10);
    expect(readConfigValues({ FETCH_INTERVAL_MINUTES: "\u3000 60\r" }).fetchIntervalMinutes).toBe(
      60,
    );
  });

  it("ないか、空か、空白だけなら既定", () => {
    const blank = Object.fromEntries(
      Object.values(CONFIG_VALUES).map((definition, index) => [
        definition.env,
        index % 2 === 0 ? "" : "  ",
      ]),
    );
    expect(readConfigValues(blank)).toEqual(DEFAULTS);
  });

  it("範囲の最小・最大ちょうどを受け、前後の空白は除く", () => {
    for (const [name, definition] of Object.entries(CONFIG_VALUES)) {
      for (const value of [definition.min, definition.max]) {
        const values = readConfigValues({ [definition.env]: ` ${value} ` });
        expect(values[name as keyof typeof DEFAULTS], `${definition.env}=${value}`).toBe(value);
      }
    }
  });

  it("形が正しくないか範囲の外なら、誤りとして全部をログに出し、起動を止める（既定に戻さない）", () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const [name, definition] of Object.entries(CONFIG_VALUES)) {
      const invalid = [
        String(definition.min - 1),
        String(definition.max + 1),
        "abc",
        "1.5",
        "-1",
        "+5",
        "10m",
        "1e3",
        "0x10",
        "３０",
        "1_000",
      ];
      for (const value of invalid) {
        expect(resolveConfigValues({ [definition.env]: value }).errors, `${name}=${value}`).toEqual(
          [expect.objectContaining({ env: definition.env })],
        );
        expect(() => readConfigValues({ [definition.env]: value }), `${name}=${value}`).toThrow(
          ConfigValuesError,
        );
      }
    }
    errors.mockClear();

    // 誤りが 2 つあれば、2 つとも、受ける範囲と単位を添えて出してから止める
    expect(() =>
      readConfigValues({ FETCH_INTERVAL_MINUTES: "5", JOB_RUN_RETENTION_DAYS: "week" }),
    ).toThrow(/FETCH_INTERVAL_MINUTES, JOB_RUN_RETENTION_DAYS/);
    expect(errors).toHaveBeenCalledTimes(2);
    expect(errors).toHaveBeenCalledWith(
      expect.stringContaining(
        "FETCH_INTERVAL_MINUTES must be an integer from 10 to 10080 (minutes)",
      ),
    );
    expect(errors).toHaveBeenCalledWith(
      expect.stringContaining("JOB_RUN_RETENTION_DAYS must be an integer from 1 to 30 (days)"),
    );
  });

  it("利用者の健全性の指標の目安は、範囲の外か整数でなければ起動を止める（docs/decisions/user-health.md の 2、3）", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    for (const value of ["0", "721", "1.5"]) {
      expect(() => readConfigValues({ SUBSCRIPTION_FAILING_WARNING_HOURS: value }), value).toThrow(
        ConfigValuesError,
      );
    }
    for (const value of ["6", "3651"]) {
      expect(() => readConfigValues({ SUBSCRIPTION_QUIET_DAYS: value }), value).toThrow(
        ConfigValuesError,
      );
    }
    expect(() => readConfigValues({ SUBSCRIPTION_FAILING_WARNING_HOURS: "0" })).toThrow(
      /SUBSCRIPTION_FAILING_WARNING_HOURS/,
    );
    expect(readConfigValues({ SUBSCRIPTION_FAILING_WARNING_HOURS: "1" })).toMatchObject({
      subscriptionFailingWarningHours: 1,
    });
  });

  it("ログに出す、受けた値は長ければ切る", () => {
    const { errors } = resolveConfigValues({ STORAGE_LIMIT_MIB: "9".repeat(100) });
    expect(errors[0]?.value).toHaveLength(40);
  });

  it("裏の仕事の区切り（BACKGROUND_INTERVAL_MINUTES）は 5 の倍数だけを受ける", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(readConfigValues({ BACKGROUND_INTERVAL_MINUTES: "15" }).backgroundIntervalMinutes).toBe(
      15,
    );
    for (const value of ["7", "0", "65"]) {
      expect(() => readConfigValues({ BACKGROUND_INTERVAL_MINUTES: value }), value).toThrow(
        ConfigValuesError,
      );
    }
  });

  it("刻みのある値は、その倍数だけを受ける", () => {
    const definition = { ...CONFIG_VALUES.fetchIntervalMinutes, min: 5, max: 60, step: 5 };
    expect(parseConfigValue(definition, "15")).toBe(15);
    expect(parseConfigValue(definition, "60")).toBe(60);
    expect(parseConfigValue(definition, "7")).toBeUndefined();
  });

  it("保存容量の最大（16 TiB）は、バイトにしても安全な整数に収まる", () => {
    const values = readConfigValues({ STORAGE_LIMIT_MIB: "16777216" });
    expect(storageLimitBytes(values)).toBe(16 * 1024 ** 4);
    expect(Number.isSafeInteger(storageLimitBytes(values))).toBe(true);
    expect(storageLimitBytes(readConfigValues({ STORAGE_LIMIT_MIB: "20480" }))).toBe(
      20 * 1024 ** 3,
    );
  });

  it("取得の間隔はミリ秒にして使う", () => {
    expect(fetchIntervalMs(readConfigValues({ FETCH_INTERVAL_MINUTES: "60" }))).toBe(
      60 * 60 * 1000,
    );
  });

  it("使わなくなった ARTICLE_RETENTION_DAYS は、警告を出して無視する（起動は止めない）", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(readConfigValues({ ARTICLE_RETENTION_DAYS: "30" })).toEqual(DEFAULTS);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("ARTICLE_RETENTION_DAYS"));
    warn.mockClear();
    readConfigValues({ ARTICLE_RETENTION_DAYS: " " });
    expect(warn).not.toHaveBeenCalled();
  });

  it("既読にする記事と購読の ID の上限は、1 つの文の変数の数に収まる", () => {
    // IN 句に 1 件 1 変数で並べるので、ほかの条件の分を残した数を超えられない（db/chunk.ts）
    expect(FIXED_VALUES.markReadIdsCount.value).toBeLessThanOrEqual(
      MAX_BOUND_PARAMETERS - RESERVED_PARAMETERS,
    );
  });
});
