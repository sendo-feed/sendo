import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runScheduled } from "../../src/jobs/schedule";
import type { Platform } from "../../src/platform";
import {
  createSystemSampler,
  type SystemSampler,
  takeSystemSample,
} from "../../src/system-status/sampler";
import { watchSampling } from "../../src/system-status/watchdog";
import { testDb } from "../db";
import { TEST_USER } from "../fixtures/user";
import { createTestPlatform, statementHook } from "../helpers";

/*
 * 標本の止まりの見張り（docs/decisions/system-status.md の 13）。標本は本番と同じく定期実行（runScheduled）から
 * 取り、見張りは本番の別のタイマーと同じく、区切りの時刻で watchSampling を呼ぶ。
 */

const MINUTE = 60 * 1000;
const SLOT_MS = 10 * MINUTE;

function slots() {
  const base = Math.ceil(Date.now() / SLOT_MS) * SLOT_MS + SLOT_MS;
  return (i: number) => new Date(base + i * SLOT_MS);
}

function setup(startedAt: Date) {
  const clock = { now: new Date() };
  const base = createTestPlatform().platform;
  const { platform } = createTestPlatform({
    now: () => clock.now,
    startedAt,
    auth: { ...base.auth, adminEmails: new Set([TEST_USER.email]) },
  });
  const sampler = createSystemSampler(platform);
  return { platform, clock, sampler };
}

/** 本番と同じく、10 分の区切りの定期実行で標本を取り、終わるまで待つ */
async function sample(platform: Platform, clock: { now: Date }, sampler: SystemSampler, at: Date) {
  clock.now = at;
  await runScheduled(platform, at, { sampler });
  // 走っている標本の終わりを待つ（stop は新しく取るのをやめるので使わない）
  await vi.waitFor(async () => {
    const row = await testDb
      .prepare("SELECT 1 AS n FROM system_samples WHERE taken_at = ?")
      .bind(at.getTime())
      .first();
    expect(row).not.toBeNull();
  });
  await vi.waitFor(() => expect(sampler.lastTakenBefore(new Date(at.getTime() + 1))).toEqual(at));
}

type Row = {
  metric: string;
  state: string;
  last_state: string;
  last_bad_at: number;
  ended_at: number | null;
  worst_value: number | null;
  unit: string | null;
  critical_streak: number;
};

const stallRows = async () =>
  (
    await testDb
      .prepare("SELECT * FROM health_events WHERE metric = 'sampling-stall' ORDER BY started_at")
      .all<Row>()
  ).results;

beforeEach(async () => {
  await testDb.exec("DELETE FROM health_events");
  await testDb.exec("DELETE FROM system_samples");
  await testDb.exec("DELETE FROM job_queue");
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("標本の止まり（sampling-stall）", () => {
  it("止まらずに取れていれば ok。1 回取りこぼすと warning、2 回で critical。取れれば終える", async () => {
    const slot = slots();
    const { platform, clock, sampler } = setup(new Date(slot(0).getTime() - 60 * MINUTE));
    await sample(platform, clock, sampler, slot(0));
    // その区切りの標本は数えないので、毎回取れていれば長さは 10 分
    await watchSampling(platform, sampler, slot(1));
    await sample(platform, clock, sampler, slot(1));
    expect(await stallRows()).toEqual([]);

    // slot(2) の標本が取れない
    await watchSampling(platform, sampler, slot(2));
    await watchSampling(platform, sampler, slot(3));
    expect(await stallRows()).toEqual([
      expect.objectContaining({ state: "warning", last_state: "warning", worst_value: 20 }),
    ]);
    // slot(3) も取れない
    await watchSampling(platform, sampler, slot(4));
    expect((await stallRows())[0]).toMatchObject({
      state: "critical",
      worst_value: 30,
      unit: "minutes",
      critical_streak: 1,
    });

    // また取れるようになれば終える
    await sample(platform, clock, sampler, slot(4));
    await watchSampling(platform, sampler, slot(5));
    expect((await stallRows())[0]?.ended_at).toBe(slot(5).getTime());
  });

  it("起動した時刻から測るときは、critical でなければ分からない（起動し直す前から続く行を終えない）", async () => {
    const slot = slots();
    const before = setup(new Date(slot(0).getTime() - 60 * MINUTE));
    await watchSampling(before.platform, before.sampler, slot(0));
    expect((await stallRows())[0]).toMatchObject({ state: "critical", ended_at: null });

    // 起動し直した直後：まだ標本がない
    const after = setup(new Date(slot(1).getTime() - MINUTE));
    await watchSampling(after.platform, after.sampler, slot(1));
    expect((await stallRows())[0]).toMatchObject({
      last_bad_at: slot(0).getTime(),
      ended_at: null,
    });
    // 標本が取れれば、そこから測って ok で終える
    await sample(after.platform, after.clock, after.sampler, slot(1));
    await watchSampling(after.platform, after.sampler, slot(2));
    expect((await stallRows())[0]?.ended_at).toBe(slot(2).getTime());

    // 起動してから一度も取れずに 20 分を超えれば、起動した時刻から測っても critical
    const stuck = setup(new Date(slot(3).getTime() - MINUTE));
    await watchSampling(stuck.platform, stuck.sampler, slot(6));
    expect((await stallRows())[1]).toMatchObject({ state: "critical", worst_value: 31 });
  });

  it("標本は sampling-stall の行を終えず、見張りはほかの指標の行を終えない", async () => {
    const slot = slots();
    const { platform, clock, sampler } = setup(new Date(slot(0).getTime() - 60 * MINUTE));
    await watchSampling(platform, sampler, slot(0));
    // ほかの指標の続いている行（メモリの危険）
    await testDb
      .prepare(
        `INSERT INTO health_events (id, metric, target, state, last_state, started_at, last_bad_at,
          worst_value, unit, critical_streak) VALUES ('mem', 'memory', '', 'critical', 'critical', ?, ?, 2000, 'mebibytes', 1)`,
      )
      .bind(slot(0).getTime(), slot(0).getTime())
      .run();

    // 標本を取る：判定に sampling-stall は出ないが、その行は終えない（memory は判定に出て ok なので終える）
    await sample(platform, clock, sampler, slot(1));
    expect((await stallRows())[0]?.ended_at).toBeNull();

    // 見張りが ok にしても、ほかの指標の行は変えない
    await testDb.exec("UPDATE health_events SET ended_at = NULL WHERE id = 'mem'");
    await watchSampling(platform, sampler, slot(2));
    expect((await stallRows())[0]?.ended_at).toBe(slot(2).getTime());
    const memory = await testDb
      .prepare("SELECT ended_at FROM health_events WHERE id = 'mem'")
      .first();
    expect(memory).toEqual({ ended_at: null });
  });

  it("標本が重い読み取りの詰まりで返らなくても、見張りは判定して記録する", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const slot = slots();
    const { platform, clock, sampler } = setup(new Date(slot(0).getTime() - 60 * MINUTE));
    await sample(platform, clock, sampler, slot(0));
    // 重い読み取りが返らなくなる（標本の 1 回が終わらない）
    vi.spyOn(platform.heavyRead, "all").mockImplementation(() => new Promise(() => {}));
    clock.now = slot(1);
    sampler.take(slot(1));
    sampler.take(slot(2));
    for (const i of [1, 2, 3]) await watchSampling(platform, sampler, slot(i));
    expect((await stallRows())[0]).toMatchObject({ state: "critical", worst_value: 30 });
  });

  it("標本の時刻は、行を入れた直後に持つ（記録と知らせの終わりを待たない）", async () => {
    const slot = slots();
    const release = Promise.withResolvers<void>();
    // 標本の行を入れたあと、記録を書く文で止める
    const hook = statementHook(/health_events/i, () => release.promise);
    const { platform } = setup(new Date(slot(0).getTime() - 60 * MINUTE));
    const hooked = { ...platform, db: hook.db };
    const inserted: Date[] = [];
    const taking = takeSystemSample(hooked, slot(0), { onInserted: (at) => inserted.push(at) });
    await vi.waitFor(() => expect(hook.fired()).toBe(true));
    expect(inserted).toEqual([slot(0)]);
    release.resolve();
    expect(await taking).toBe(true);
  });
});
