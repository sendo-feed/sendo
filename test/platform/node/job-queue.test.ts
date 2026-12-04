import { inspect } from "node:util";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jobQueue, jobRuns } from "../../../src/db/schema";
import { recordJobRun } from "../../../src/db/system-status";
import type { Job } from "../../../src/jobs/job";
import {
  createSqliteJobQueue,
  LEASE_MS,
  MAX_ATTEMPTS,
  RETRY_DELAY_MS,
  type SqliteJobQueue,
} from "../../../src/platform/node/job-queue";
import { openTestDatabase, testDb } from "../../db";
import { statementHook } from "../../helpers";

const FETCH: Job = { type: "fetch-feed", feedId: "feed-1" };
const CLEAN_UP: Job = { type: "clean-up" };

describe("仕事の表", () => {
  let database: Awaited<ReturnType<typeof openTestDatabase>>;
  let clock: Date;
  let queue: SqliteJobQueue;

  const advance = (ms: number) => {
    clock = new Date(clock.getTime() + ms);
  };
  const rows = () => database.db.select().from(jobQueue).all();

  beforeEach(async () => {
    database = await openTestDatabase();
    clock = new Date("2026-11-16T00:00:00Z");
    queue = createSqliteJobQueue(database.db, { now: () => clock, innerConcurrency: 4 });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await queue.stop();
    await database.cleanup();
  });

  describe("同時に 1 本だけ動かす仕事の枠（記事の解析の遡及。docs/decisions/article-analysis.md の 2）", () => {
    const BACKFILL: Job = { type: "backfill-article-analyses" };

    it("未着手 1 つ・着手済み 1 つまでで、着手済みがあれば未着手を取り出さない", async () => {
      await queue.enqueue([BACKFILL]);
      await queue.enqueue([BACKFILL]);
      expect(await rows()).toHaveLength(1);

      let release: () => void = () => {};
      const running = queue.runDue(async (job) => {
        if (job.type !== "backfill-article-analyses") return;
        // 動いている間に、仕事が自分の続きを積む
        await queue.enqueue([BACKFILL]);
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      });
      await vi.waitFor(async () => expect(await rows()).toHaveLength(2));
      // 着手済みがあるうちは、未着手の続きを取り出さない
      expect(await queue.runDue(async () => {})).toBe(0);
      // 3 つ目は積めない
      await queue.enqueue([BACKFILL]);
      expect(await rows()).toHaveLength(2);
      release();
      expect(await running).toBe(1);
      // 着手済みが終われば、続きを取り出す
      const seen: Job[] = [];
      expect(await queue.runDue(async (job) => void seen.push(job))).toBe(1);
      expect(seen).toEqual([BACKFILL]);
      expect(await rows()).toEqual([]);
    });

    it("onlyIfIdle では、その枠に未着手か着手済みの仕事があれば積まない", async () => {
      await queue.enqueue([BACKFILL], { onlyIfIdle: true });
      expect(await rows()).toHaveLength(1);
      await queue.enqueue([BACKFILL], { onlyIfIdle: true });
      expect(await rows()).toHaveLength(1);

      let release: (() => void) | undefined;
      const running = queue.runDue(
        () =>
          new Promise<void>((resolve) => {
            release = resolve;
          }),
      );
      // 取り出して、動き始めるまで待つ（内の仕事を取り出したあと、外の仕事も確かめてから動かす）
      await vi.waitFor(() => expect(release).toBeDefined());
      expect((await rows())[0]?.attempts).toBe(1);
      await queue.enqueue([BACKFILL], { onlyIfIdle: true });
      expect(await rows()).toHaveLength(1);
      release?.();
      await running;
      await queue.enqueue([BACKFILL], { onlyIfIdle: true });
      expect(await rows()).toHaveLength(1);
      await expect(queue.enqueue([CLEAN_UP], { onlyIfIdle: true })).rejects.toThrow("no slot");
    });

    it("unlessWaiting では、その枠に未着手の仕事があれば積まず、着手済みの仕事だけなら積む。枠は人ごとに分かれる", async () => {
      const rejudge = { type: "rejudge-tags", userId: "u1" } as const;
      await queue.enqueue([rejudge], { unlessWaiting: true });
      await queue.enqueue([rejudge], { unlessWaiting: true });
      expect(await rows()).toHaveLength(1);
      // ほかの人の枠は別
      await queue.enqueue([{ type: "rejudge-tags", userId: "u2" }], { unlessWaiting: true });
      expect(await rows()).toHaveLength(2);
      await database.db.run(sql`delete from job_queue where job like '%u2%'`);

      let release: () => void = () => {};
      const running = queue.runDue(
        () =>
          new Promise<void>((resolve) => {
            release = resolve;
          }),
      );
      await vi.waitFor(async () => expect((await rows())[0]?.attempts).toBe(1));
      // 動いている仕事が続きを積める
      await queue.enqueue([rejudge], { unlessWaiting: true });
      expect(await rows()).toHaveLength(2);
      await queue.enqueue([rejudge], { unlessWaiting: true });
      expect(await rows()).toHaveLength(2);
      // 着手済みがある間は、未着手を取り出さない
      expect(await queue.runDue(async () => {})).toBe(0);
      release();
      await running;
      expect(await rows()).toHaveLength(1);
      await expect(queue.enqueue([CLEAN_UP], { unlessWaiting: true })).rejects.toThrow("no slot");
    });

    it("再起動のあと、借りの期限が切れた着手済みの仕事だけを借り直し、未着手の続きは取り出さない", async () => {
      await queue.enqueue([BACKFILL]);
      // 着手したまま落ちたプロセスの行と、その仕事が積んだ続き
      await database.db.run(sql`update job_queue set attempts = 1`);
      await queue.enqueue([BACKFILL]);
      advance(LEASE_MS + 1);
      const seen: number[] = [];
      const restarted = createSqliteJobQueue(database.db, {
        now: () => clock,
        innerConcurrency: 4,
      });
      const claimed = await restarted.runDue(async () => {
        seen.push((await rows()).filter((row) => row.attempts > 0).length);
      });
      expect(claimed).toBe(1);
      // 動いていたのは着手済みの 1 本だけ
      expect(seen).toEqual([1]);
      expect(await rows()).toHaveLength(1);
      expect((await rows())[0]?.attempts).toBe(0);
    });

    it("枠のない仕事は、枠のある仕事と関係なく取り出す", async () => {
      await queue.enqueue([BACKFILL, FETCH, CLEAN_UP]);
      const seen: string[] = [];
      expect(await queue.runDue(async (job) => void seen.push(job.type))).toBe(3);
      expect(seen.sort()).toEqual(["backfill-article-analyses", "clean-up", "fetch-feed"]);
    });
  });

  describe("実行の記録（docs/decisions/system-status.md の 1）", () => {
    const runs = () =>
      database.db.select().from(jobRuns).orderBy(jobRuns.finishedAt, jobRuns.attempt).all();

    it("成功した仕事は、種類・何回目か・始めた時刻と終えた時刻を succeeded で 1 行残す", async () => {
      await queue.enqueue([FETCH]);
      const [row] = await rows();
      const started = clock;
      expect(
        await queue.runDue(async () => {
          // 動いている間は、今動いている仕事として見え、まだ記録はない
          expect(queue.running()).toEqual([{ type: "fetch-feed", attempt: 1, startedAt: started }]);
          expect(await runs()).toEqual([]);
          advance(1500);
        }),
      ).toBe(1);

      expect(await runs()).toEqual([
        {
          id: expect.any(String),
          jobId: row?.id,
          type: "fetch-feed",
          attempt: 1,
          result: "succeeded",
          errorKind: null,
          startedAt: started,
          finishedAt: new Date(started.getTime() + 1500),
        },
      ]);
      expect(queue.running()).toEqual([]);
      // 仕事の対象（フィードの ID）は残さない
      expect(JSON.stringify(await runs())).not.toContain("feed-1");
    });

    it("失敗してやり直す回は retrying、上限の回は gave_up にし、失敗の種類だけを残す", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const secret = `secret-${crypto.randomUUID()}`;
      const failing = async () => {
        throw Object.assign(new Error(`failed for ${secret}`), { code: "SQLITE_BUSY" });
      };
      await queue.enqueue([FETCH]);
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        expect(await queue.runDue(failing)).toBe(1);
        advance(RETRY_DELAY_MS);
      }

      expect(
        (await runs()).map(({ attempt, result, errorKind }) => [attempt, result, errorKind]),
      ).toEqual([
        [1, "retrying", "SQLITE_BUSY"],
        [2, "retrying", "SQLITE_BUSY"],
        [3, "gave_up", "SQLITE_BUSY"],
      ]);
      expect(new Set((await runs()).map((run) => run.jobId)).size).toBe(1);
      expect(JSON.stringify(await runs())).not.toContain(secret);
      expect(await rows()).toEqual([]);
    });

    it("やり直して成功すれば、前の回の retrying に続けて succeeded を残す", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      await queue.enqueue([FETCH]);
      await queue.runDue(async () => {
        throw new TypeError("fetch failed");
      });
      advance(RETRY_DELAY_MS);
      await queue.runDue(async () => {});

      expect(
        (await runs()).map(({ attempt, result, errorKind }) => [attempt, result, errorKind]),
      ).toEqual([
        [1, "retrying", "TypeError"],
        [2, "succeeded", null],
      ]);
    });

    it("取り出したまま落ちることが続いて動かさずに消した仕事は、lease_expired で諦めたと残す", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      await database.db
        .insert(jobQueue)
        .values({ id: "stuck", job: JSON.stringify(FETCH), attempts: MAX_ATTEMPTS, runAt: clock })
        .run();
      await queue.runDue(async () => {});

      expect(await runs()).toEqual([
        expect.objectContaining({
          jobId: "stuck",
          type: "fetch-feed",
          attempt: MAX_ATTEMPTS + 1,
          result: "gave_up",
          errorKind: "lease_expired",
          startedAt: clock,
          finishedAt: clock,
        }),
      ]);
    });

    it("途中で落ちた回は記録がなく、同じ仕事の行の ID の次の回の記録だけが残る", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      await queue.enqueue([FETCH]);
      void queue.runDue(() => new Promise<void>(() => {}));
      await vi.waitFor(async () => expect((await rows())[0]?.attempts).toBe(1));

      advance(LEASE_MS);
      const fresh = createSqliteJobQueue(database.db, { now: () => clock });
      await fresh.runDue(async () => {});
      expect((await runs()).map(({ attempt, result }) => [attempt, result])).toEqual([
        [2, "succeeded"],
      ]);
    });

    it("中身の読めない仕事は、種類 invalid と invalid_job で諦めたと残す", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      await database.db
        .insert(jobQueue)
        .values({ id: "broken-json", job: "{", attempts: 0, runAt: clock })
        .run();
      await queue.runDue(async () => {});

      expect(await runs()).toEqual([
        expect.objectContaining({
          jobId: "broken-json",
          type: "invalid",
          attempt: 1,
          result: "gave_up",
          errorKind: "invalid_job",
          startedAt: clock,
          finishedAt: clock,
        }),
      ]);
    });

    it("記録を書くのに失敗しても、仕事は成功として消す（やり直さない）", async () => {
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      await testDb.exec("DELETE FROM job_queue");
      await testDb.exec("DELETE FROM job_runs");
      const hook = statementHook(/insert into job_runs/i, async () => {
        throw new Error("disk is full");
      });
      const hooked = createSqliteJobQueue(hook.db, { now: () => clock });
      await hooked.enqueue([CLEAN_UP]);
      const run = vi.fn(async () => {});

      expect(await hooked.runDue(run)).toBe(1);
      expect(hook.fired()).toBe(true);
      expect(run).toHaveBeenCalledOnce();
      expect(await testDb.prepare("SELECT count(*) AS n FROM job_queue").first()).toEqual({ n: 0 });
      expect(await testDb.prepare("SELECT count(*) AS n FROM job_runs").first()).toEqual({ n: 0 });
      expect(errors).toHaveBeenCalledWith("could not record a job run", expect.anything());
      advance(RETRY_DELAY_MS);
      expect(await hooked.runDue(run)).toBe(0);
    });

    it("同じプロセスで借りの期限が切れて取り出し直しても、両方が動いている仕事に見え、終わったほうだけ消える", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      // 本番と同じく start（取り出しのループ）で動かす。片付けの仕事は終わらせるまで止めておく
      const finish: (() => void)[] = [];
      queue.start((job) =>
        job.type === "clean-up"
          ? new Promise<void>((resolve) => {
              finish.push(resolve);
            })
          : Promise.resolve(),
      );
      await queue.enqueue([CLEAN_UP]);
      await vi.waitFor(() => expect(queue.running()).toHaveLength(1));

      // 借りの期限を過ぎたところで、ループを起こす（積まれた知らせで起きる）
      advance(LEASE_MS);
      await queue.enqueue([{ type: "index-article-search" }]);
      await vi.waitFor(() => expect(queue.running().map((job) => job.attempt)).toEqual([1, 2]));

      finish[0]?.();
      await vi.waitFor(() => expect(queue.running().map((job) => job.attempt)).toEqual([2]));
      finish[1]?.();
      await vi.waitFor(() => expect(queue.running()).toEqual([]));
    });

    it("やり直しの回で記録を書くのに失敗しても、やり直しの時刻へ送る", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      await testDb.exec("DELETE FROM job_queue");
      await testDb.exec("DELETE FROM job_runs");
      const hook = statementHook(/insert into job_runs/i, async () => {
        throw new Error("disk is full");
      });
      const hooked = createSqliteJobQueue(hook.db, { now: () => clock });
      await hooked.enqueue([CLEAN_UP]);
      const failing = vi.fn(async () => {
        throw new Error("boom");
      });

      expect(await hooked.runDue(failing)).toBe(1);
      expect(hook.fired()).toBe(true);
      expect(await testDb.prepare("SELECT attempts, run_at FROM job_queue").first()).toEqual({
        attempts: 1,
        run_at: clock.getTime() + RETRY_DELAY_MS,
      });
      advance(RETRY_DELAY_MS);
      expect(await hooked.runDue(failing)).toBe(1);
      expect(failing).toHaveBeenCalledTimes(2);
    });

    it("同じ仕事の行の同じ回は、二重に書いても 1 行だけ", async () => {
      const run = {
        jobId: "job-1",
        type: "clean-up",
        attempt: 1,
        result: "succeeded" as const,
        errorKind: null,
        startedAt: clock,
        finishedAt: clock,
      };
      await recordJobRun(database.db, run);
      await recordJobRun(database.db, run);
      expect(await runs()).toHaveLength(1);
    });
  });

  it("積んだ仕事を 1 つずつ受け取り、終わったら消す", async () => {
    await queue.enqueue([FETCH, CLEAN_UP]);
    const seen: Job[] = [];
    expect(await queue.runDue(async (job) => void seen.push(job))).toBe(2);
    expect(seen).toEqual(expect.arrayContaining([FETCH, CLEAN_UP]));
    expect(await rows()).toEqual([]);
  });

  it("時刻を指定して積んだ仕事は、その時刻ちょうどから取り出し、1 ミリ秒前には取り出さない", async () => {
    const runAt = new Date(clock.getTime() + 10 * 60 * 1000);
    await queue.enqueue([CLEAN_UP], { runAt });
    const seen: Job[] = [];
    const run = async (job: Job) => void seen.push(job);

    clock = new Date(runAt.getTime() - 1);
    expect(await queue.runDue(run)).toBe(0);
    clock = runAt;
    expect(await queue.runDue(run)).toBe(1);

    expect(seen).toEqual([CLEAN_UP]);
    expect(await rows()).toEqual([]);
  });

  it("同じプロセスで Discord の取得が長引いても、並行して取り出さない", async () => {
    const discord: Job = { type: "fetch-discord", feedId: "channel-1" };
    let release = () => {};
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const seen: Job[] = [];
    queue.start(async (job) => {
      seen.push(job);
      if (seen.length === 1) await blocked;
    });
    try {
      await queue.enqueue([discord]);
      await vi.waitFor(() => expect(seen).toEqual([discord]));
      advance(LEASE_MS);
      await queue.enqueue([discord, discord, CLEAN_UP]);
      await vi.waitFor(() => expect(seen).toEqual([discord, CLEAN_UP]));
    } finally {
      release();
    }
    await vi.waitFor(() => expect(seen).toEqual([discord, CLEAN_UP, discord]));
  });

  it("失敗した仕事は、少し間を置いてやり直す。上限まで失敗したら諦める", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const failing = vi.fn(async () => {
      throw new Error("boom");
    });
    await queue.enqueue([FETCH]);

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      expect(await queue.runDue(failing)).toBe(1);
      // 間を置くまでは、取り出されない
      expect(await queue.runDue(failing)).toBe(0);
      advance(RETRY_DELAY_MS);
    }
    expect(failing).toHaveBeenCalledTimes(MAX_ATTEMPTS);
    expect(await rows()).toEqual([]);
    expect(errors).toHaveBeenLastCalledWith("job failed; giving up", expect.anything());
  });

  it("仕事の中で文が失敗しても、文に渡した値はログに出さない", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const secret = `secret-${crypto.randomUUID()}`;
    const failing = async () => {
      await database.db.run(sql`insert into no_such_table (value) values (${secret})`);
    };
    await queue.enqueue([FETCH]);

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      expect(await queue.runDue(failing)).toBe(1);
      advance(RETRY_DELAY_MS);
    }

    const logged = inspect(errors.mock.calls, { depth: 10 });
    expect(logged).toContain("job failed; will retry");
    expect(logged).toContain("job failed; giving up");
    // 何の文が、なぜ失敗したかは残す
    expect(logged).toContain("insert into no_such_table");
    expect(logged).toContain("no such table");
    expect(logged).not.toContain(secret);
  });

  it("取り出したまま落ちた仕事は、借りの期限が過ぎたらまた取り出す", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await queue.enqueue([FETCH]);
    // 取り出したところでプロセスが落ちたことにする（行は残り、借りの期限まで先へ送られている）
    const hang = new Promise<void>(() => {});
    void queue.runDue(() => hang);
    await vi.waitFor(async () => expect((await rows())[0]?.attempts).toBe(1));

    const fresh = createSqliteJobQueue(database.db, { now: () => clock });
    const run = vi.fn(async () => {});
    expect(await fresh.runDue(run)).toBe(0);
    advance(LEASE_MS);
    expect(await fresh.runDue(run)).toBe(1);
    expect(run).toHaveBeenCalledWith(FETCH);
    expect(await rows()).toEqual([]);
  });

  it("取り出したまま落ちることが続いた仕事は、上限を超えたら動かさずに消す", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await database.db
      .insert(jobQueue)
      .values({ id: "stuck", job: JSON.stringify(FETCH), attempts: MAX_ATTEMPTS, runAt: clock })
      .run();
    const run = vi.fn(async () => {});
    expect(await queue.runDue(run)).toBe(1);
    expect(run).not.toHaveBeenCalled();
    expect(await rows()).toEqual([]);
  });

  it("形の正しくない仕事は、やり直しても直らないので捨てる", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await database.db
      .insert(jobQueue)
      .values([
        { id: "broken-json", job: "{", attempts: 0, runAt: clock },
        { id: "unknown", job: JSON.stringify({ type: "unknown" }), attempts: 0, runAt: clock },
      ])
      .run();
    const run = vi.fn(async () => {});
    expect(await queue.runDue(run)).toBe(2);
    expect(run).not.toHaveBeenCalled();
    expect(await rows()).toEqual([]);
  });

  it("動かし始めると、積まれた仕事をすぐに受け取る", async () => {
    const seen: Job[] = [];
    queue.start(async (job) => void seen.push(job));
    await queue.enqueue([FETCH]);
    await vi.waitFor(() => expect(seen).toEqual([FETCH]));
    await vi.waitFor(async () => expect(await rows()).toEqual([]));
  });

  it("止めるときは、動いている仕事が終わるのを待つ", async () => {
    let finish: () => void = () => {};
    const done = vi.fn();
    queue.start(
      () =>
        new Promise<void>((resolve) => {
          finish = () => {
            done();
            resolve();
          };
        }),
    );
    await queue.enqueue([FETCH]);
    await vi.waitFor(async () => expect((await rows())[0]?.attempts).toBe(1));

    const stopped = queue.stop();
    finish();
    await stopped;
    expect(done).toHaveBeenCalledOnce();
    expect(await rows()).toEqual([]);
  });

  describe("ジョブの表が変わったことの知らせ（docs/decisions/system-status.md の 15）", () => {
    /** onChange を呼ぶたびに、そのときの revision を残す */
    function watched() {
      const changes: { revision: number }[] = [];
      const watchedQueue: SqliteJobQueue = createSqliteJobQueue(database.db, {
        now: () => clock,
        onChange: () => {
          changes.push({ revision: watchedQueue.revision() });
        },
      });
      return { queue: watchedQueue, changes };
    }

    it("積んで行ができた・取り出した・終えた（成功・やり直し・諦め）ときに知らせ、revision を増やす", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const { queue: watchedQueue, changes } = watched();
      expect(watchedQueue.revision()).toBe(0);
      await watchedQueue.enqueue([CLEAN_UP]);
      expect(changes.map((change) => change.revision)).toEqual([1]);

      // 成功：取り出したときと、終えたときに 1 回ずつ
      await watchedQueue.runDue(async () => {});
      expect(watchedQueue.revision()).toBe(3);

      // やり直しに回したときも、終えたときとして知らせる
      await watchedQueue.enqueue([FETCH]);
      await watchedQueue.runDue(async () => {
        throw new Error("temporary");
      });
      expect(watchedQueue.revision()).toBe(6);
      expect(await rows()).toHaveLength(1);
      expect(changes).toHaveLength(6);
    });

    it("動かさずに消した仕事（lease_expired と invalid_job）も、取り出したときと終えたときに知らせる", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const { queue: watchedQueue } = watched();
      await database.db
        .insert(jobQueue)
        .values([
          { id: "stuck", job: JSON.stringify(FETCH), attempts: MAX_ATTEMPTS, runAt: clock },
          { id: "broken-json", job: "{", attempts: 0, runAt: clock },
        ])
        .run();
      expect(await watchedQueue.runDue(async () => {})).toBe(2);
      // 取り出したのは、内の仕事（中身の読めない行）の文と外の仕事（取得の仕事）の文で 1 回ずつ、終えたのは仕事ごとに 1 回
      expect(watchedQueue.revision()).toBe(4);
      expect(await rows()).toEqual([]);
    });

    it("同じ枠の仕事があって行ができなかったとき、取り出せる仕事がないときは知らせない", async () => {
      const { queue: watchedQueue, changes } = watched();
      const judge: Job = { type: "judge-tags", userId: "user-1" };
      await watchedQueue.enqueue([judge], { unlessWaiting: true });
      expect(changes).toHaveLength(1);
      await watchedQueue.enqueue([judge], { unlessWaiting: true });
      await watchedQueue.enqueue([{ type: "backfill-article-analyses" }], { onlyIfIdle: true });
      await watchedQueue.enqueue([{ type: "backfill-article-analyses" }], { onlyIfIdle: true });
      expect(changes).toHaveLength(2);

      // 時期の来た仕事がなければ、取り出す文を流しても知らせない
      await database.db.delete(jobQueue).run();
      await watchedQueue.enqueue([CLEAN_UP], { runAt: new Date(clock.getTime() + 1000) });
      expect(changes).toHaveLength(3);
      expect(await watchedQueue.runDue(async () => {})).toBe(0);
      expect(changes).toHaveLength(3);
    });

    it("知らせが投げても、仕事の流れは変えない", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const failing = createSqliteJobQueue(database.db, {
        now: () => clock,
        onChange: () => {
          throw new Error("notifier is broken");
        },
      });
      await failing.enqueue([CLEAN_UP]);
      expect(await failing.runDue(async () => {})).toBe(1);
      expect(await rows()).toEqual([]);
      expect(failing.revision()).toBe(3);
      expect(warn).toHaveBeenCalled();
    });
  });
});
