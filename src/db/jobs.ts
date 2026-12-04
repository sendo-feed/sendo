import { sql } from "drizzle-orm";
import { type Database, getRow } from ".";

/**
 * その枠に、まだ終わっていない仕事（未着手、動いている、やり直しを待っている）があるか（docs/decisions/jobs.md の 1、
 * content.md の 14）。読むだけ。枠の名前は、仕事の種類ごとに jobs/job.ts などで決める
 */
export async function hasUnfinishedJob(db: Database, slot: string): Promise<boolean> {
  const row = await getRow<{ found: number }>(
    db,
    sql`select 1 as found from job_queue where slot = ${slot} limit 1`,
  );
  return row !== undefined;
}
