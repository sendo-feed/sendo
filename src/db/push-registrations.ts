import { and, eq, inArray, sql } from "drizzle-orm";
import { type Database, getRow } from ".";
import { DB_NOW_MS } from "./clock";
import { pushRegistrations, sessions, users } from "./schema";

/*
 * 端末の Web Push の登録（docs/decisions/web-push.md の 4）。ブラウザのセッションに結ぶ。
 */

/** 確かめた登録（notify/registration.ts の parsePushRegistration が作る） */
export type PushRegistrationKeys = { endpoint: string; p256dh: string; auth: string };

/**
 * そのセッションの登録を置く。同じセッションに同じエンドポイントと鍵があれば、何も変えない。
 * エンドポイントか鍵が違えば、新しい ID の行を入れ、同じ文の中で、同じセッションの行と同じ
 * エンドポイントの行（ほかの人の行も）を消す（INSERT OR REPLACE が一意索引にぶつかった行を消す）。
 *
 * 送る仕事は登録の行の ID を持つ。置き換えた登録に同じ ID を使うと、古いエンドポイントへの仕事が
 * 410 を受けて新しい登録を消してしまう。同じ登録の送り直しで行を変えないのは、起動のたびに送り
 * 直しても、送っている途中の仕事を空振りさせないため。
 *
 * セッションがまだあり、期限が切れていないことも同じ文の中で確かめる（認証のあとにログアウトしたり、
 * 期限が切れたりしたら、何も入れない。期限の比べ方は sessions.ts の authenticateSession と同じ）
 */
export async function putPushRegistration(
  db: Database,
  input: { userId: string; sessionId: string; now: Date } & PushRegistrationKeys,
): Promise<void> {
  const { userId, sessionId, now, endpoint, p256dh, auth } = input;
  await db.run(sql`insert or replace into ${pushRegistrations}
    (id, user_id, session_id, endpoint, p256dh, auth, created_at)
    select ${crypto.randomUUID()}, ${sessions.userId}, ${sessions.id}, ${endpoint}, ${p256dh},
      ${auth}, ${DB_NOW_MS}
    from ${sessions}
    where ${sessions.id} = ${sessionId} and ${sessions.userId} = ${userId}
      and ${sessions.expiresAt} > ${now.getTime()}
      and not exists (select 1 from ${pushRegistrations} as same
        where same.session_id = ${sessionId} and same.endpoint = ${endpoint}
          and same.p256dh = ${p256dh} and same.auth = ${auth})`);
}

/** そのセッションの登録を外す。なければ何もしない */
export async function deletePushRegistration(
  db: Database,
  input: { userId: string; sessionId: string },
): Promise<void> {
  await db
    .delete(pushRegistrations)
    .where(
      and(
        eq(pushRegistrations.sessionId, input.sessionId),
        eq(pushRegistrations.userId, input.userId),
      ),
    )
    .run();
}

/**
 * その人たちの、期限の切れていないセッションの登録（端末）。送る仕事を端末ごとに積むのに使う。
 * 期限は、ベルの判定（bell-notifications.ts の findBellHits）と同じ DB の時計で比べる
 */
export async function listPushRegistrations(
  db: Database,
  userIds: readonly string[],
): Promise<{ id: string; userId: string }[]> {
  if (userIds.length === 0) return [];
  return db
    .select({ id: pushRegistrations.id, userId: pushRegistrations.userId })
    .from(pushRegistrations)
    .innerJoin(sessions, eq(sessions.id, pushRegistrations.sessionId))
    .where(
      and(
        inArray(pushRegistrations.userId, [...userIds]),
        sql`${sessions.expiresAt} > ${DB_NOW_MS}`,
      ),
    )
    .all();
}

/**
 * 登録を行の ID で消す（docs/decisions/web-push.md の 5、6）。プッシュサービスが 404 ／ 410 を
 * 返したときと、エンドポイントが内部のアドレスに解決されたとき。エンドポイントで消すと、同じ
 * エンドポイントで登録し直した新しい行まで消してしまう
 */
export async function deletePushRegistrationById(db: Database, id: string): Promise<void> {
  await db.delete(pushRegistrations).where(eq(pushRegistrations.id, id)).run();
}

/**
 * 期限の切れたセッションの登録を、limit 行まで消す（1 日 1 回の片付け）。切れたセッションは延ばせず、
 * もう使われないので、その端末には送らない
 *
 * @returns 消した行の数
 */
export async function collectExpiredPushRegistrations(
  db: Database,
  input: { now: Date; limit: number },
): Promise<number> {
  const rows = await db.all<{ id: string }>(sql`
    delete from ${pushRegistrations}
    where id in (
      select registration.id from ${pushRegistrations} as registration
      join ${sessions} as session on session.id = registration.session_id
      where session.expires_at <= ${input.now.getTime()}
      limit ${input.limit}
    )
    returning id
  `);
  return rows.length;
}

/**
 * 管理者（メールが emails にあるユーザー）の、期限の切れていないセッションの登録（端末）。管理者への健全性の
 * 知らせ（docs/decisions/system-status.md の 11）を端末ごとに積むのに使う。期限は listPushRegistrations と
 * 同じ DB の時計で比べる
 */
export async function listAdminPushRegistrations(
  db: Database,
  emails: readonly string[],
): Promise<{ id: string; userId: string }[]> {
  if (emails.length === 0) return [];
  return db.all<{ id: string; userId: string }>(sql`
    select registration.id, registration.user_id as "userId"
    from ${pushRegistrations} as registration
    join ${sessions} as session on session.id = registration.session_id
    join ${users} as member on member.id = registration.user_id
    where session.expires_at > ${DB_NOW_MS}
      and member.email in (select value from json_each(${JSON.stringify(emails)}))
  `);
}

/**
 * 管理者への知らせを送る端末の登録。登録の行がないか、セッションの期限が切れていれば undefined。管理者か
 * どうかは、送る側が今の ADMIN_EMAILS とメールで確かめる。エンドポイントと鍵は秘密なので、ログに出さない
 */
export async function readPushTarget(
  db: Database,
  input: { registrationId: string; now: Date },
): Promise<
  | {
      userId: string;
      email: string;
      registration: { endpoint: string; p256dh: string; auth: string };
    }
  | undefined
> {
  const row = await getRow<{
    userId: string;
    email: string;
    endpoint: string;
    p256dh: string;
    auth: string;
  }>(
    db,
    sql`select registration.user_id as "userId", member.email, registration.endpoint,
      registration.p256dh, registration.auth
    from ${pushRegistrations} as registration
    join ${sessions} as session on session.id = registration.session_id
      and session.expires_at > ${input.now.getTime()}
    join ${users} as member on member.id = registration.user_id
    where registration.id = ${input.registrationId}`,
  );
  if (row === undefined) return undefined;
  return {
    userId: row.userId,
    email: row.email,
    registration: { endpoint: row.endpoint, p256dh: row.p256dh, auth: row.auth },
  };
}
