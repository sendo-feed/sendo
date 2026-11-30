/**
 * 定期実行（docs/decisions/container.md の 6、jobs.md の 12）。時計の 5 分の区切りごとに動かし、
 * 予定した区切りの時刻を渡す（片付けや、裏の仕事の区切り・標本の区切りでだけ積む仕事は、その時刻で決める。jobs/schedule.ts）。
 */
import { loggableError } from "../../lib/log-error";
import { FIXED_VALUES } from "../config-values";

export const SCHEDULE_INTERVAL_MS = FIXED_VALUES.scheduleIntervalMinutes.value * 60 * 1000;

/** at より後の、最初の区切りの時刻 */
export function nextScheduledTime(at: Date, intervalMs = SCHEDULE_INTERVAL_MS): Date {
  return new Date((Math.floor(at.getTime() / intervalMs) + 1) * intervalMs);
}

export interface Scheduler {
  stop(): Promise<void>;
}

/**
 * 区切りごとに tick を呼ぶ。前の tick が終わっていなければ、その区切りは飛ばす。
 * tick の例外はログに出して、次の区切りも続ける
 */
export function startScheduler(
  tick: (scheduledTime: Date) => Promise<void>,
  options: { now?: () => Date; intervalMs?: number } = {},
): Scheduler {
  const now = options.now ?? (() => new Date());
  const intervalMs = options.intervalMs ?? SCHEDULE_INTERVAL_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> | undefined;
  let stopped = false;

  /**
   * 次の区切りにタイマーをかける。タイマーは時計で見てわずかに早く発火することがあるので、発火したときに
   * 時計がまだ区切りに届いていなければ、tick を呼ばずに、その区切り（waiting）を待ち直す（そのまま呼ぶと、
   * tick の中の時刻が区切りの手前になり、かけ直すと同じ区切りでもう一度呼ぶ）。待ち直す間に時計が区切りを
   * 越えていれば、すぐにその区切りで呼ぶ。時計が大きく戻って、待っていた区切りより前に次の区切りが来るときは、
   * 戻った時刻から決め直す。遅れて発火したときは、過ぎた区切りを飛ばす
   */
  const arm = (waiting?: Date) => {
    if (stopped) return;
    const current = now();
    const next = nextScheduledTime(current, intervalMs);
    const scheduledTime = waiting !== undefined && waiting <= next ? waiting : next;
    timer = setTimeout(
      () => {
        if (now() < scheduledTime) {
          arm(scheduledTime);
          return;
        }
        if (running === undefined) {
          running = tick(scheduledTime)
            .catch((error) => console.error("scheduled run failed", loggableError(error)))
            .finally(() => {
              running = undefined;
            });
        } else {
          console.warn("skipping a scheduled run; the previous one is still running");
        }
        arm();
      },
      Math.max(0, scheduledTime.getTime() - current.getTime()),
    );
  };
  arm();

  return {
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await running;
    },
  };
}
