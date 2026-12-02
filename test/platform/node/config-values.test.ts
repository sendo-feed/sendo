import { describe, expect, it } from "vitest";
import { createNodePlatform, readConfigValues } from "../../../src/platform/node";
import { createSqliteJobQueue } from "../../../src/platform/node/job-queue";
import { fetchIntervalMs, storageLimitBytes } from "../../../src/platform/resolve-config-values";
import { openTestDatabase } from "../../db";
import {
  inThreadHeavyRead,
  unusedNative,
  unusedStatusUpdates,
  unusedSyncUpdates,
} from "../../helpers";

/**
 * 起動のときと同じく、環境変数から readConfigValues で求めた値を createNodePlatform に渡し、使う側に
 * 届くことを確かめる（docs/decisions/container.md の 11）
 */
describe("設定できる数の値を、起動と同じ道で Platform に渡す", () => {
  it("取得の間隔、保存容量、翻訳の長文の閾値が、使う側に届く", async () => {
    const database = await openTestDatabase();
    try {
      const env = {
        DATA_DIR: database.directory,
        ANTHROPIC_API_KEY: "sk-test",
        FETCH_INTERVAL_MINUTES: "60",
        STORAGE_LIMIT_MIB: "20480",
        TRANSLATION_LONG_THRESHOLD_CHARS: "2999",
      };
      const platform = createNodePlatform({
        syncUpdates: unusedSyncUpdates,
        statusUpdates: unusedStatusUpdates,
        env,
        configValues: readConfigValues(env),
        db: database.db,
        heavyRead: inThreadHeavyRead(database.db),
        jobs: createSqliteJobQueue(database.db),
        ...unusedNative,
      });
      expect(fetchIntervalMs(platform.configValues)).toBe(60 * 60 * 1000);
      expect(storageLimitBytes(platform.configValues)).toBe(20 * 1024 ** 3);
      // 閾値ちょうどは長文、1 文字少なければ通常（docs/decisions/translation.md の 9）
      expect(platform.translator?.batchTier(2999)).toBe("long");
      expect(platform.translator?.batchTier(2998)).toBe("normal");
    } finally {
      await database.cleanup();
    }
  });
});
