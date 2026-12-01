/**
 * 管理者への健全性の知らせ（docs/decisions/system-status.md の 11）。標本で記録を書いたあと、知らせる行に印を
 * 付け、解けた行と合わせて、管理者の端末ごとに送る仕事を積む。中身は送る仕事が、送るときの記録の行から
 * 組み立てる（jobs/health-alerts.ts）
 */
import { type HealthScope, markHealthAlerts } from "../db/health-events";
import { listAdminPushRegistrations } from "../db/push-registrations";
import type { Platform } from "../platform";

export type AlertPlatform = Pick<Platform, "db" | "jobs" | "push" | "auth" | "configValues">;

/**
 * 標本の時刻 takenAt で知らせる行に印を付け、resolved（この標本で終えた、知らせたことのある行）と合わせて、
 * 送る仕事を積む。Web Push が使えない設定では、印を付けず、解けた知らせも積まない。印は送り先があることを
 * 確かめる文で付けるので、送り先のない間は付かず、送り先ができた次の標本で知らせる。印を付けてから積む前に
 * 落ちたら、その知らせは出ない（ベルの通知と同じ）
 */
export async function alertHealth(
  platform: AlertPlatform,
  takenAt: Date,
  resolved: readonly string[],
  /** 印を付ける行の指標の範囲（標本は sampling-stall を除く全部、見張りは sampling-stall だけ） */
  scope: HealthScope,
): Promise<void> {
  if (!platform.push) return;
  const adminEmails = [...platform.auth.adminEmails];
  const alerted = await markHealthAlerts(platform.db, {
    takenAt,
    samplesCount: platform.configValues.healthAlertSamplesCount,
    repeatMs: platform.configValues.healthAlertRepeatMinutes * 60_000,
    adminEmails,
    scope,
  });
  const eventIds = [...alerted, ...resolved];
  if (eventIds.length === 0) return;
  const registrations = await listAdminPushRegistrations(platform.db, adminEmails);
  if (registrations.length === 0) return;
  await platform.jobs.enqueue(
    eventIds.flatMap((eventId) =>
      registrations.map((registration) => ({
        type: "send-health-alert" as const,
        eventId,
        registrationId: registration.id,
      })),
    ),
  );
}
