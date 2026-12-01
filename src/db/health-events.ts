/**
 * 健全性の記録（docs/decisions/system-status.md の 9、10）。標本のたびに、指標の判定から、悪い状態 1 回を 1 行
 * にした記録を作る・続ける・終える。人ごとのデータではないので、ユーザーでは絞らない。指標の名前、対象、
 * 状態、時刻、値だけを持ち、誰のものかが分かる中身は持たない
 */
import { sql } from "drizzle-orm";
import { loggableError } from "../lib/log-error";
import type { HealthJudgement } from "../system-status/health";
import type { Database } from ".";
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
 */
export async function recordHealthJudgements(
  db: Database,
  takenAt: Date,
  judgements: readonly HealthJudgement[],
): Promise<void> {
  const at = takenAt.getTime();
  // 続いている行を残す指標と対象（悪い状態か、分からないもの）
  const kept = judgements
    .filter((judgement) => judgement.state !== "ok")
    .map((judgement) => [judgement.metric, judgement.target]);
  await db.run(sql`
    update health_events set ended_at = ${at}
    where ended_at is null and last_bad_at < ${at}
      and not exists (
        select 1 from json_each(${JSON.stringify(kept)}) k
        where json_extract(k.value, '$[0]') = health_events.metric
          and json_extract(k.value, '$[1]') = health_events.target
      )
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
