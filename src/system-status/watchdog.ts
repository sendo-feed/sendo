/**
 * 標本の止まりの見張り（docs/decisions/system-status.md の 13）。標本は定期実行が走らせるので、定期実行の 1 回が
 * 返らなくなると、標本も、標本のときの判定（9）も止まる。見張りは、定期実行とは別のタイマー（緩衝層の
 * main.ts）から標本の区切りごとに呼ばれ、最後に取った標本からの長さで sampling-stall を判定し、標本と同じ
 * 決まりで記録して知らせる。書くのは sampling-stall の行だけ。標本の値と重い読み取りは使わず、プロセスの
 * メモリの時刻と主の接続だけで動く
 */
import { recordHealthJudgements } from "../db/health-events";
import { loggableError } from "../lib/log-error";
import type { Platform } from "../platform";
import { type AlertPlatform, alertHealth } from "./alerts";
import { judgeSamplingStall, SAMPLING_STALL } from "./health";
import type { SystemSampler } from "./sampler";

export type WatchdogPlatform = AlertPlatform &
  Pick<Platform, "startedAt" | "health" | "statusUpdates">;

/**
 * 区切りの時刻 boundary で、標本の止まりを判定して記録し、知らせる。その区切りの標本は、まだ取り終えていない
 * ことがあるので数えない（止まらずに動いていれば、長さは 10 分）。記録に失敗したらログに出す
 */
export async function watchSampling(
  platform: WatchdogPlatform,
  sampler: Pick<SystemSampler, "lastTakenBefore">,
  boundary: Date,
): Promise<void> {
  const judgement = judgeSamplingStall({
    boundary,
    lastTakenAt: sampler.lastTakenBefore(boundary),
    startedAt: platform.startedAt,
  });
  // 今の判定（決定の 6）が返す、見張りの最後の判定。記録と知らせの成否によらず置く。前の回が終わらずに飛ばした
  // 区切りでは呼ばれないので、前の結果が残る
  platform.health.remember(SAMPLING_STALL, [judgement], boundary);
  // 今の状態が変わったことを知らせる（決定の 15）
  platform.statusUpdates.notify();
  try {
    const scope = { only: [SAMPLING_STALL] };
    const { resolved } = await recordHealthJudgements(platform.db, boundary, [judgement], scope);
    await alertHealth(platform, boundary, resolved, scope);
  } catch (error) {
    console.warn("could not watch system sampling", {
      boundary: boundary.toISOString(),
      error: loggableError(error),
    });
  }
}
