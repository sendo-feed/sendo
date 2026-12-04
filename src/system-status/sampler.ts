/**
 * 裏の仕組みの標本（docs/decisions/system-status.md の 3）。10 分の区切りの定期実行が、始めに走らせる。
 * 定期実行は標本の終わりを待たない（標本が重い読み取りの待ちで長引いても、取得の積み込みなどを遅らせない）。
 * 前の標本がまだ終わっていなければ、その回は取らずにログに出す。取れなかった回は行を作らない。
 * 健全性の指標の判定と記録（同じく 8、9）も、標本の 1 回に含める。
 *
 * 取った時刻は予定された区切りの時刻で、同じ時刻の行（system_samples）は 1 つだけ。止めるときは、走っている標本を
 * 待ってから DB を閉じる。行は保存容量に含めず、1 日 1 回の片付けが残す日数より古い行を消す
 */

import { recordHealthJudgements } from "../db/health-events";
import { readStorageUsage } from "../db/storage";
import { insertSystemSample } from "../db/system-status";
import { loggableError } from "../lib/log-error";
import type { Platform } from "../platform";
import { alertHealth } from "./alerts";
import { collectHeavyStatus } from "./collect";
import { type HealthMetric, judgeHealth, SAMPLING_STALL } from "./health";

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
  | "externalCalls"
  | "jobs"
  | "push"
  | "auth"
  | "health"
  | "statusUpdates"
>;

export interface SystemSampler {
  /** 標本を取り始める。終わりは待たない */
  take(scheduledTime: Date): void;
  /**
   * このプロセスで行を入れた標本のうち、boundary より前の区切りの時刻のいちばん新しいもの。なければ null。
   * 見張り（watchdog.ts）が、その区切りの標本を数えずに測るのに使う（決定の 13）
   */
  lastTakenBefore(boundary: Date): Date | null;
  /** 新しく取るのをやめ、走っている標本の終わりを待つ（DB を閉じる前に呼ぶ） */
  stop(): Promise<void>;
}

export interface SamplerOptions {
  /** 判定する健全性の指標（既定は platform.health の一覧） */
  metrics?: readonly HealthMetric[];
  /** 標本の行を入れた直後に呼ぶ（見張りが最後に取った標本の時刻を知るため。決定の 13） */
  onInserted?: (scheduledTime: Date) => void;
}

/**
 * 標本を 1 行取り、同じ値で健全性の指標を判定して記録する。取った時刻は、予定された区切りの時刻。同じ時刻の
 * 標本の行がもうあれば、記録しない。記録に失敗しても標本の行は残し、ログに出す
 */
export async function takeSystemSample(
  platform: SamplerPlatform,
  scheduledTime: Date,
  options: SamplerOptions = {},
): Promise<boolean> {
  const heavy = await collectHeavyStatus(platform);
  const usage = await readStorageUsage(platform.db);
  const memory = platform.memory();
  // 前に取った標本のあとからの、外のサービスへの要求と失敗の数。行を入れたら、その分を引く
  const externalCalls = platform.externalCalls.snapshot();
  const inserted = await insertSystemSample(platform.db, {
    takenAt: scheduledTime,
    backlogs: heavy.backlogs,
    jobQueue: heavy.jobQueue,
    storageUsedBytes: usage.bytes,
    storageLimitBytes: usage.limitBytes,
    storageMeasured: usage.unmeasured === 0,
    gaveUpRuns: heavy.gaveUpRuns,
    feedActivity: heavy.feedActivity,
    externalCalls,
    databaseBytes: heavy.databaseBytes,
    rssBytes: memory.rssBytes,
    heapUsedBytes: memory.heapUsedBytes,
  });
  // 同じ時刻の標本の行がもうあれば、その行の値で記録してある（決定の 9。入れてから記録する前に落ちた回は
  // 数えない）。集め直した値では記録しない
  if (!inserted) return false;
  options.onInserted?.(scheduledTime);
  platform.externalCalls.subtract(externalCalls);
  try {
    const metrics = options.metrics ?? platform.health.metrics;
    const judgements = judgeHealth(metrics, {
      at: heavy.at,
      backlogs: heavy.backlogs,
      jobQueue: heavy.jobQueue,
      gaveUpRuns: heavy.gaveUpRuns,
      feedActivity: heavy.feedActivity,
      externalCalls,
      storage: {
        usedBytes: usage.bytes,
        limitBytes: usage.limitBytes,
        measured: usage.unmeasured === 0,
      },
      rssBytes: memory.rssBytes,
      configValues: platform.configValues,
    });
    // 最後に取った標本の判定を返す指標は、判定できたらメモリに置く（記録と知らせの成否によらない。決定の 6）
    for (const metric of metrics) {
      if (metric.currentJudgement !== "last_sample") continue;
      platform.health.remember(
        metric.name,
        judgements.filter((judgement) => judgement.metric === metric.name),
        scheduledTime,
      );
    }
    // 最後の判定を返す指標が新しくなったので、今の状態が変わったことを知らせる（決定の 15）
    platform.statusUpdates.notify();
    const scope = { except: [SAMPLING_STALL] };
    const { resolved } = await recordHealthJudgements(
      platform.db,
      scheduledTime,
      judgements,
      scope,
    );
    // 管理者への知らせ（決定の 11）。失敗しても記録は残し、ログに出す
    try {
      await alertHealth(platform, scheduledTime, resolved, scope);
    } catch (error) {
      console.warn("could not alert administrators", {
        scheduledTime: scheduledTime.toISOString(),
        error: loggableError(error),
      });
    }
  } catch (error) {
    console.warn("could not record health events", {
      scheduledTime: scheduledTime.toISOString(),
      error: loggableError(error),
    });
  }
  return inserted;
}

export function createSystemSampler(
  platform: SamplerPlatform,
  options: SamplerOptions = {},
): SystemSampler {
  /** 走っている標本（終わったかはプロセスのメモリに持つ） */
  let running: Promise<void> | undefined;
  /** 行を入れた標本の区切りの時刻のうち、新しい 2 つ（新しい順） */
  let taken: Date[] = [];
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
      // 行を入れた直後に時刻を持つ（記録と知らせの終わりを待たない。決定の 13）
      const onInserted = (at: Date) => {
        taken = [at, ...taken].sort((a, b) => b.getTime() - a.getTime()).slice(0, 2);
        options.onInserted?.(at);
      };
      running = takeSystemSample(platform, scheduledTime, { ...options, onInserted })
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
    lastTakenBefore(boundary) {
      return taken.find((at) => at.getTime() < boundary.getTime()) ?? null;
    },
    async stop() {
      stopped = true;
      await running;
    },
  };
}
