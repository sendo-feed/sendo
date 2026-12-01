/**
 * 健全性の記録（docs/decisions/system-status.md の 9、10）。標本のたびに、指標の判定から、悪い状態 1 回を 1 行
 * にした記録を作る・続ける・終える。人ごとのデータではないので、ユーザーでは絞らない。指標の名前、対象、
 * 状態、時刻、値だけを持ち、誰のものかが分かる中身は持たない
 */
import { type SQL, sql } from "drizzle-orm";
import { loggableError } from "../lib/log-error";
import type { HealthJudgement } from "../system-status/health";
import type { Database } from ".";
import { DB_NOW_MS } from "./clock";
import type { BadHealthState } from "./schema";

/**
 * 標本の時刻 takenAt の判定を記録に当てる。
 *
 * - 悪い状態（warning、critical）：続いている行があれば、最後に悪かった時刻・最後の状態・いちばん悪かった
 *   状態と値・危険が続けて何回かを書く。なければ行を作る
 * - ok と、判定に出てこなかった指標と対象：続いている行を終える
 * - unknown：続いている行を変えず、行も作らない（数えず、途切れにもしない）
 *
 * 続いている行を変える文は、最後に悪かった時刻が takenAt より前のときだけ書き、行を作る文は、続いている行の
 * 部分一意索引で止める。同じ時刻の標本を二度当てても、記録は変わらない。標本は 1 回ずつ時刻の順に当たる
 * （system-status/sampler.ts）
 *
 * @returns この標本で終えた行のうち、一度でも管理者に知らせた行の ID（解けたことを知らせる。決定の 11）
 */
/**
 * 記録を書く側が扱う指標の範囲。標本は見張りの指標（sampling-stall）を除く全部、見張りは自分の指標だけ
 * （決定の 9、13）。判定に出てこなかった行を終えるときと、知らせの印を付けるときに当てる
 */
export type HealthScope = { only: readonly string[] } | { except: readonly string[] };

function scopeSql(scope: HealthScope): SQL {
  return "only" in scope
    ? sql`health_events.metric in (select value from json_each(${JSON.stringify(scope.only)}))`
    : sql`health_events.metric not in (select value from json_each(${JSON.stringify(scope.except)}))`;
}

export async function recordHealthJudgements(
  db: Database,
  takenAt: Date,
  judgements: readonly HealthJudgement[],
  /** 判定に出てこなかったときに終える行の指標の範囲 */
  scope: HealthScope,
): Promise<{ resolved: string[] }> {
  const at = takenAt.getTime();
  const inScope = scopeSql(scope);
  // 続いている行を残す指標と対象（悪い状態か、分からないもの）
  const kept = judgements
    .filter((judgement) => judgement.state !== "ok")
    .map((judgement) => [judgement.metric, judgement.target]);
  const ended = await db.all<{ id: string; alertedAt: number | null }>(sql`
    update health_events set ended_at = ${at}
    where ended_at is null and last_bad_at < ${at} and ${inScope}
      and not exists (
        select 1 from json_each(${JSON.stringify(kept)}) k
        where json_extract(k.value, '$[0]') = health_events.metric
          and json_extract(k.value, '$[1]') = health_events.target
      )
    returning id, alerted_at as "alertedAt"
  `);
  for (const judgement of judgements) {
    if (judgement.state !== "warning" && judgement.state !== "critical") continue;
    // 1 つの対象の失敗で、残りの対象を止めない。失敗した対象は、この標本で数えない
    try {
      await recordBad(db, at, { ...judgement, state: judgement.state });
    } catch (error) {
      console.warn("could not record a health event", {
        metric: judgement.metric,
        target: judgement.target,
        error: loggableError(error),
      });
    }
  }
  return { resolved: ended.filter((row) => row.alertedAt !== null).map((row) => row.id) };
}

/**
 * 標本の時刻 takenAt で、管理者に知らせる行に印（最後に知らせた標本の時刻）を付け、その ID を返す（決定の
 * 11）。知らせるのは、続いている行で、その標本で critical に当たり（最後に悪かった時刻が takenAt で、最後の
 * 状態が critical）、危険が続けて samplesCount 回以上で、まだ知らせていないか、最後に知らせてから repeatMs
 * 以上たったもの。送り先（管理者の、期限の切れていないセッションの端末の登録）が 1 つ以上あることも、同じ文の
 * 中で確かめる。同じ時刻をもう一度当てても、印がその時刻なので二重に付けない
 */
export async function markHealthAlerts(
  db: Database,
  input: {
    takenAt: Date;
    samplesCount: number;
    repeatMs: number;
    adminEmails: readonly string[];
    /** 印を付ける行の指標の範囲（標本と見張りが、互いの指標の行に印を付けないため） */
    scope: HealthScope;
  },
): Promise<string[]> {
  const at = input.takenAt.getTime();
  const rows = await db.all<{ id: string }>(sql`
    update health_events set alerted_at = ${at}
    where ended_at is null and last_bad_at = ${at} and last_state = 'critical' and ${scopeSql(input.scope)}
      and critical_streak >= ${input.samplesCount}
      and (alerted_at is null or alerted_at <= ${at - input.repeatMs})
      and exists (
        select 1 from push_registrations registration
        join sessions session on session.id = registration.session_id
        join users member on member.id = registration.user_id
        where session.expires_at > ${DB_NOW_MS}
          and member.email in (select value from json_each(${JSON.stringify(input.adminEmails)}))
      )
    returning id
  `);
  return rows.map((row) => row.id);
}

/** 管理者への知らせを送るときに読む、記録の行の中身。行がもうなければ undefined */
export async function readHealthEvent(
  db: Database,
  id: string,
): Promise<HealthEventRow | undefined> {
  const { events } = await listHealthEventsWhere(db, sql`where id = ${id}`, 1);
  return events[0];
}

async function recordBad(
  db: Database,
  at: number,
  judgement: Omit<HealthJudgement, "state"> & { state: BadHealthState },
): Promise<void> {
  const critical = judgement.state === "critical" ? 1 : 0;
  const updated = await db.all<{ id: string }>(sql`
    update health_events set
      last_bad_at = ${at},
      last_state = ${judgement.state},
      state = case when state = 'critical' or ${critical} = 1 then 'critical' else 'warning' end,
      worst_value = case
        when ${judgement.value} is null then worst_value
        when worst_value is null then ${judgement.value}
        else max(worst_value, ${judgement.value})
      end,
      unit = coalesce(${judgement.unit}, unit),
      critical_streak = case when ${critical} = 1 then critical_streak + 1 else 0 end
    where metric = ${judgement.metric} and target = ${judgement.target}
      and ended_at is null and last_bad_at < ${at}
    returning id
  `);
  if (updated.length > 0) return;
  // 続いている行がないときだけ入る。同じ時刻をもう当てた行があっても、索引で止まる
  await db.run(sql`
    insert into health_events (id, metric, target, state, last_state, started_at, last_bad_at,
      ended_at, worst_value, unit, critical_streak)
    values (${crypto.randomUUID()}, ${judgement.metric}, ${judgement.target}, ${judgement.state},
      ${judgement.state}, ${at}, ${at}, null, ${judgement.value}, ${judgement.unit}, ${critical})
    on conflict (metric, target) where ended_at is null do nothing
  `);
}

/** 記録の 1 行（API で返す形のもと） */
export interface HealthEventRow {
  id: string;
  metric: string;
  target: string;
  state: BadHealthState;
  lastState: BadHealthState;
  startedAt: Date;
  lastBadAt: Date;
  endedAt: Date | null;
  worstValue: number | null;
  unit: string | null;
}

/** 一覧のページの位置。前のページの最後の行の、始めた時刻と記録の ID */
export interface HealthEventCursor {
  startedAt: number;
  id: string;
}

export function encodeHealthEventCursor(cursor: HealthEventCursor): string {
  return `${cursor.startedAt}.${cursor.id}`;
}

/** 読めなければ null */
export function decodeHealthEventCursor(text: string): HealthEventCursor | null {
  const match = /^(\d{1,15})\.([0-9a-f-]{36})$/.exec(text);
  const [, startedAt, id] = match ?? [];
  if (startedAt === undefined || id === undefined) return null;
  return { startedAt: Number(startedAt), id };
}

/**
 * 記録を、新しい順（始めた時刻、記録の ID の降順）に limit 行まで読む。索引で上限の行数だけを読むので、主の
 * 接続で読む（決定の 10）。次のページがあれば、その位置も返す
 */
export async function listHealthEvents(
  db: Database,
  input: { cursor?: HealthEventCursor | undefined; limit: number },
): Promise<{ events: HealthEventRow[]; next: HealthEventCursor | null }> {
  const where =
    input.cursor === undefined
      ? sql``
      : sql`where (started_at, id) < (${input.cursor.startedAt}, ${input.cursor.id})`;
  return listHealthEventsWhere(db, where, input.limit);
}

async function listHealthEventsWhere(
  db: Database,
  where: SQL,
  limit: number,
): Promise<{ events: HealthEventRow[]; next: HealthEventCursor | null }> {
  const input = { limit };
  const rows = await db.all<{
    id: string;
    metric: string;
    target: string;
    state: BadHealthState;
    last_state: BadHealthState;
    started_at: number;
    last_bad_at: number;
    ended_at: number | null;
    worst_value: number | null;
    unit: string | null;
  }>(sql`
    select id, metric, target, state, last_state, started_at, last_bad_at, ended_at, worst_value, unit
    from health_events ${where}
    order by started_at desc, id desc
    limit ${input.limit + 1}
  `);
  const page = rows.slice(0, input.limit);
  const last = page.at(-1);
  return {
    events: page.map((row) => ({
      id: row.id,
      metric: row.metric,
      target: row.target,
      state: row.state,
      lastState: row.last_state,
      startedAt: new Date(row.started_at),
      lastBadAt: new Date(row.last_bad_at),
      endedAt: row.ended_at === null ? null : new Date(row.ended_at),
      worstValue: row.worst_value,
      unit: row.unit,
    })),
    next:
      rows.length > input.limit && last !== undefined
        ? { startedAt: last.started_at, id: last.id }
        : null,
  };
}

/**
 * 終えた時刻が before より前の記録を、古い順に limit 行まで消す（決定の 4）。続いている行は消さない。消した
 * 行の数を返す
 */
export async function collectOldHealthEvents(
  db: Database,
  input: { before: Date; limit: number },
): Promise<number> {
  const rows = await db.all<{ id: string }>(sql`
    delete from health_events
    where id in (
      select id from health_events
      where ended_at is not null and ended_at < ${input.before.getTime()}
      order by ended_at limit ${input.limit}
    )
    returning id
  `);
  return rows.length;
}
