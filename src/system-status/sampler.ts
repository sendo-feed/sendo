/**
 * 裏の仕組みの標本（docs/decisions/system-status.md の 3）。10 分の区切りの定期実行が、始めに走らせる。
 * 定期実行は標本の終わりを待たない（標本が重い読み取りの待ちで長引いても、取得の積み込みなどを遅らせない）。
 * 前の標本がまだ終わっていなければ、その回は取らずにログに出す。取れなかった回は行を作らない
 */
import { readStorageUsage } from "../db/storage";
import { insertSystemSample } from "../db/system-status";
import { loggableError } from "../lib/log-error";
import type { Platform } from "../platform";
import { collectHeavyStatus } from "./collect";

export type SamplerPlatform = Pick<
  Platform,
  | "db"
  | "heavyRead"
  | "now"
  | "languageDetection"
  | "articleAnalysis"
  | "memory"
  | "configValues"
  | "startedAt"
  | "translator"
>;

export interface SystemSampler {
  /** 標本を取り始める。終わりは待たない */
  take(scheduledTime: Date): void;
  /** 新しく取るのをやめ、走っている標本の終わりを待つ（DB を閉じる前に呼ぶ） */
  stop(): Promise<void>;
}

/** 標本を 1 行取る。取った時刻は、予定された区切りの時刻 */
export async function takeSystemSample(
  platform: SamplerPlatform,
  scheduledTime: Date,
): Promise<boolean> {
  const heavy = await collectHeavyStatus(platform);
  const usage = await readStorageUsage(platform.db);
  const memory = platform.memory();
  return insertSystemSample(platform.db, {
    takenAt: scheduledTime,
    backlogs: heavy.backlogs,
    jobQueue: heavy.jobQueue,
    storageUsedBytes: usage.bytes,
    storageLimitBytes: usage.limitBytes,
    databaseBytes: heavy.databaseBytes,
    rssBytes: memory.rssBytes,
    heapUsedBytes: memory.heapUsedBytes,
  });
}

export function createSystemSampler(platform: SamplerPlatform): SystemSampler {
  /** 走っている標本（終わったかはプロセスのメモリに持つ） */
  let running: Promise<void> | undefined;
  let stopped = false;
  return {
    take(scheduledTime) {
      if (stopped) return;
      if (running !== undefined) {
        console.warn("skipping a system sample; the previous one is still running", {
          scheduledTime: scheduledTime.toISOString(),
        });
        return;
      }
      running = takeSystemSample(platform, scheduledTime)
        .then(() => undefined)
        .catch((error) => {
          console.warn("could not take a system sample", {
            scheduledTime: scheduledTime.toISOString(),
            error: loggableError(error),
          });
        })
        .finally(() => {
          running = undefined;
        });
    },
    async stop() {
      stopped = true;
      await running;
    },
  };
}
