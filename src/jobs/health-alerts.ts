/**
 * 管理者への健全性の知らせを、端末 1 つに送る（docs/decisions/system-status.md の 11、web-push.md の 7）。
 * 標本が、知らせる行に印を付けたときと、知らせた行を終えたときに積む（system-status/alerts.ts）
 */
import { readHealthEvent } from "../db/health-events";
import { countUnread } from "../db/inbox";
import { readPushTarget } from "../db/push-registrations";
import { deliverPush } from "../notify/deliver";
import { buildHealthAlertPayload } from "../notify/health-payload";
import type { Platform } from "../platform";

/**
 * 中身は送るときに、そのときの記録の行から組み立てる（続いていれば悪い状態、終えていれば解けた）。登録の行が
 * もうない（かセッションの期限が切れた）、そのユーザーがもう管理者でない、記録の行がもうない（片付けで
 * 消えた）、Web Push が使えない設定、のどれかなら送らない。送り方と応答の扱いは、ベルの通知と同じ
 * （notify/deliver.ts）
 */
export async function runSendHealthAlert(
  platform: Pick<Platform, "db" | "fetch" | "now" | "push" | "auth" | "externalCalls">,
  job: { eventId: string; registrationId: string },
): Promise<void> {
  const { db, push } = platform;
  if (!push) return;
  const target = await readPushTarget(db, {
    registrationId: job.registrationId,
    now: platform.now(),
  });
  if (!target || !platform.auth.adminEmails.has(target.email)) return;
  const event = await readHealthEvent(db, job.eventId);
  if (!event) return;
  const { total } = await countUnread(db, target.userId);
  await deliverPush(
    { ...platform, push },
    {
      registrationId: job.registrationId,
      registration: target.registration,
      payload: buildHealthAlertPayload(event, { unread: total, readerOrigin: push.readerOrigin }),
    },
  );
}
