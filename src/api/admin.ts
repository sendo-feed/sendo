/**
 * 管理者だけが読める API（docs/decisions/system-status.md の 5、6）。裏の仕事の実行状況を返す。
 *
 * 管理者は、ユーザーのうち、メールが ADMIN_EMAILS にある人。管理者でなければ 403（admin_required）。
 * 合計の数と、対象を除いた実行の記録だけを返し、誰のものかが分かる中身（ユーザーの ID やメール、記事、
 * フィードの URL、仕事の対象、失敗のメッセージ）は出さない。状態を変える API は持たない。
 *
 * 今の状態が変わったこと（仕事を積んだ・取り出した・終えた、標本と見張りの判定）は、管理者だけの WebSocket
 * （status-updates.ts、platform/node/status-updates.ts。docs/decisions/system-status.md の 15）で知らせる。
 * ジョブの表の revision() で、今の状態の API がジョブの表の数を 1 秒だけ使い回してよいかを決める（readJobQueue）
 */
import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import type { MiddlewareHandler } from "hono";
import { BACKLOG_NAMES, BACKLOG_STATES, type SampledBacklog } from "../db/backlogs";
import { listHealthEvents } from "../db/health-events";
import { HEALTH_STATES, JOB_RUN_RESULTS, type User } from "../db/schema";
import { readStorageUsage } from "../db/storage";
import {
  countJobQueue,
  type FeedActivity,
  type JobQueueTypeCounts,
  listJobRuns,
  listSystemSamples,
  readLastSampleAt,
  summarizeJobRuns,
} from "../db/system-status";
import { timeIdCursor } from "../lib/cursor";
import type { AuthConfig, Platform } from "../platform";
import { FIXED_VALUES } from "../platform/config-values";
import { collectReusedStatus, type ReusedStatus } from "../system-status/collect";
import { type CurrentHealth, currentHealth } from "../system-status/current-health";
import { jobQueueDelayMetric, judgeHealth } from "../system-status/health";
import { describeHealth } from "../system-status/health-words";
import type { AuthVariables } from "./auth";
import { defaultHook } from "./hook";
import { ErrorSchema, errorBody } from "./schemas";

/** 管理者か。メールは小文字にそろえてある（users.email と ADMIN_EMAILS） */
export function isAdmin(auth: AuthConfig, user: Pick<User, "email">): boolean {
  return auth.adminEmails.has(user.email);
}

/** 管理者でなければ 403 を返すミドルウェア。認証のミドルウェアのあとに置く */
function requireAdmin(platform: Platform): MiddlewareHandler<{ Variables: AuthVariables }> {
  return async (c, next) => {
    if (!isAdmin(platform.auth, c.get("user"))) {
      return c.json(errorBody("admin_required", "this API is only for administrators"), 403);
    }
    await next();
    return undefined;
  };
}

/** 重い読み取りで集めた値を使い回す長さ（決定の 6） */
export const STATUS_CACHE_MS = FIXED_VALUES.systemStatusReuseSeconds.value * 1000;

/** ジョブの表の数を使い回す長さ。重い読み取りのスレッドで読み始めた時刻から数える（決定の 6） */
export const JOB_QUEUE_CACHE_MS = FIXED_VALUES.jobQueueCountsReuseSeconds.value * 1000;

/** 実行の記録の一覧で、1 回に返す行の数の既定と上限 */
export const JOB_RUN_PAGE_DEFAULT = 50;
export const JOB_RUN_PAGE_MAX = 200;

/** 健全性の記録の一覧で、1 回に返す行の数の既定と上限 */
export const HEALTH_EVENT_PAGE_DEFAULT = 20;
export const HEALTH_EVENT_PAGE_MAX = 100;

/** 集計の区切り */
const BUCKETS = { "10m": 10 * 60 * 1000, "1h": 60 * 60 * 1000, "1d": 24 * 60 * 60 * 1000 } as const;
type Bucket = keyof typeof BUCKETS;

/** 標本の間隔（10 分）と、1 回に返す標本の数の上限 */
const SAMPLE_INTERVAL_MS = FIXED_VALUES.systemSampleIntervalMinutes.value * 60 * 1000;
export const MAX_SAMPLES_PER_RESPONSE = 1000;

/** 集計で返す区切りの数の上限（10 分の区切りで 2 週間ほど） */
export const MAX_SUMMARY_BUCKETS = 2016;

const adminRequired = {
  description: "管理者でない（ADMIN_EMAILS にメールがない）",
  content: { "application/json": { schema: ErrorSchema } },
} as const;

const badRequest = {
  description: "入力が正しくない",
  content: { "application/json": { schema: ErrorSchema } },
} as const;

const dateTime = z.iso.datetime();

const JobQueueTypeSchema = z
  .object({
    type: z.string().openapi({ description: "仕事の種類。中身の読めない行は invalid" }),
    unclaimedDue: z.int().nonnegative().openapi({
      description: "取り出したことのない行のうち、時期の来たもの",
    }),
    oldestUnclaimedDueAt: dateTime.nullable().openapi({
      description: "取り出したことのない、時期の来た行のうち、いちばん古い時期",
    }),
    oldestRunnableDueAt: dateTime.nullable().openapi({
      description:
        "そのうち、Discord の待機の行（取得に失敗した Discord の購読のフィードの、次に取りにいってよい時刻がまだ来ていないために取り出さない行）を除いたもののいちばん古い時期。健全性の指標 job-queue-delay の材料。前の版の sendo が取った標本では null",
    }),
    unclaimedScheduled: z.int().nonnegative().openapi({
      description: "取り出したことのない行のうち、時期の来ていないもの（時刻を指定して積んだ仕事）",
    }),
    claimedPending: z.int().nonnegative().openapi({
      description:
        "一度取り出した行のうち、時期の来ていないもの（借りの途中か、やり直しを待つもの）",
    }),
    claimedDue: z.int().nonnegative().openapi({
      description:
        "一度取り出した行のうち、時期の来たもの（借りの期限が切れたか、やり直しの時期が来たもの）",
    }),
  })
  .openapi("AdminJobQueueType");

const GaveUpRunsSchema = z
  .object({
    type: z.string().openapi({ description: "仕事の種類" }),
    gaveUp: z.int().nonnegative().openapi({
      description:
        "結果が gave_up で、失敗の種類が lease_expired でないもの（invalid_job を含む）の数",
    }),
    leaseExpired: z.int().nonnegative().openapi({
      description: "結果が gave_up で、失敗の種類が lease_expired のものの数",
    }),
  })
  .openapi("AdminGaveUpRuns");

const FeedActivitySchema = z
  .object({
    lastArticleAt: dateTime.nullable().openapi({
      description: "最後に記事を取り込んだ時刻。記事がなければ null",
    }),
    subscribedFeeds: z.int().nonnegative().openapi({
      description: "購読中のフィード（消した印のない購読が 1 つ以上あるフィード）の数",
    }),
    fetchAttempted: z.int().nonnegative().openapi({
      description: "購読中のフィードのうち、直近 60 分に取得を試したものの数",
    }),
    fetchFailed: z.int().nonnegative().openapi({
      description:
        "そのうち、最後の試行が失敗したもの（429 を受けた回は失敗に数えない）の数。どのフィードかは出さない",
    }),
  })
  .openapi("AdminFeedActivity");

const ExternalCallsSchema = z
  .object({
    service: z.string().openapi({
      description: "外のサービスの名前（claude-api、discord-api、web-push）。増えうる",
    }),
    requests: z.int().nonnegative().openapi({ description: "要求の数" }),
    failures: z.record(z.string(), z.int().nonnegative()).openapi({
      description:
        "失敗の種類（応答の状態コードの文字列か、応答がないことの no_response）ごとの数。送り先とメッセージは出さない",
    }),
    failedRegistrations: z.int().nonnegative().openapi({
      description: "失敗した要求の送り先の登録の数（web-push だけ。ほかは 0）",
    }),
  })
  .openapi("AdminExternalCalls");

const RunningJobSchema = z
  .object({
    type: z.string(),
    attempt: z.int().positive().openapi({ description: "何回目か（取り出した回数）" }),
    startedAt: dateTime,
  })
  .openapi("AdminRunningJob");

const backlogReportFields = {
  name: z.enum(BACKLOG_NAMES).openapi({ description: "裏の仕組みの名前" }),
  pending: z.int().nonnegative().openapi({ description: "待っている数" }),
  oldestPendingAt: dateTime.nullable().openapi({
    description: "いちばん古い待ちの時刻。待ちがないか、時刻が分からなければ null",
  }),
  lastProgressAt: dateTime.nullable().openapi({
    description: "最後に進んだ時刻（待ちを 1 件以上減らした最後の時刻）。まだ進んでいなければ null",
  }),
  perRunCount: z.int().positive().nullable().openapi({
    description:
      "1 回の区切りで拾える上限。前の処理が終わったら積む（連鎖）など、1 回の上限のない仕組みは null",
  }),
  waitedSince: dateTime.nullable().openapi({
    description:
      "遅れを測る起点の時刻。いちばん古い待ちの時刻か、それが待ち始めを表さない仕組みでは、最後に進んだ時刻と sendo が起動した時刻の新しいほう。待ちがないか、起点が分からなければ null",
  }),
};
const delayAfterMinutesDescription =
  "遅れとみなす長さ（分）。起点から値を集め始めた時刻までがこれを超えたら delayed";
const stateDescription =
  "遅れの状態（docs/decisions/system-status.md の 2）。idle（待ちが 0）、delayed（待った長さが遅れとみなす長さを超える）、delay_expected（待ちが 1 回に拾える数を超える）、on_schedule（それ以外）。この順に見て、最初に当てはまるもの。値は今後増えうる";

const BacklogSchema = z
  .object({
    ...backlogReportFields,
    delayAfterMinutes: z.int().positive().openapi({ description: delayAfterMinutesDescription }),
    state: z.enum(BACKLOG_STATES).openapi({ description: stateDescription }),
  })
  .openapi("AdminBacklog");

const SampleBacklogSchema = z
  .object({
    ...backlogReportFields,
    perRunCount: backlogReportFields.perRunCount.openapi({
      description:
        "1 回の区切りで拾える上限。1 回の上限のない仕組みと、前の版の sendo が取った標本（state が null）では null",
    }),
    waitedSince: backlogReportFields.waitedSince.openapi({
      description:
        "遅れを測る起点の時刻。待ちがないか、起点が分からないか、前の版の sendo が取った標本（state が null）では null",
    }),
    delayAfterMinutes: z
      .int()
      .positive()
      .nullable()
      .openapi({
        description: `${delayAfterMinutesDescription}。前の版の sendo が取った標本では null`,
      }),
    state: z
      .enum(BACKLOG_STATES)
      .nullable()
      .openapi({ description: `${stateDescription}。前の版の sendo が取った標本では null` }),
  })
  .openapi("AdminSampleBacklog");

/** 積み残しの行を、応答の形にする（今の状態と標本で同じ。遅れとみなす長さと状態は、呼ぶ側で足す） */
function backlogToResponse(row: SampledBacklog) {
  return {
    name: row.name,
    pending: row.pending,
    oldestPendingAt: row.oldestPendingAt?.toISOString() ?? null,
    lastProgressAt: row.lastProgressAt?.toISOString() ?? null,
    perRunCount: row.perRunCount,
    waitedSince: row.waitedSince?.toISOString() ?? null,
  };
}

const healthValueFields = {
  value: z.int().nonnegative().nullable().openapi({
    description: "状態を決めた数（悪いほど大きい 0 以上の整数）。求められなければ null",
  }),
  unit: z.string().nullable().openapi({
    description:
      "値の単位（英語の固定の名前。minutes、percent、mebibytes、runs、requests など）。値がなければ null。単位は今後増えうる",
  }),
};
const healthDescriptionField = {
  description: z.string().nullable().openapi({
    description:
      "説明の文（日本語。docs/decisions/system-status.md の 6、14）。「何が起きているか。影響。」の形で、影響がなければ「何が起きているか。」。値は入れない。状態が warning か critical のときだけ入れ、ok と unknown は null。言葉のない対象（言葉を足し忘れた仕組みやサービス）も null",
  }),
};
const currentStateDescription =
  "ok、warning（注意）、critical（危険）、unknown（分からない。悪い状態ではなく、値が足りず状態を決められなかったこと）。状態は今後増えうるので、知らない値も文字のまま扱う";

const CurrentHealthSchema = z
  .object({
    metric: z.string().openapi({
      description:
        "指標の名前（英語の固定の名前。docs/decisions/system-status.md の 12）。指標は今後増えるので、知らない値も文字のまま扱う",
    }),
    state: z.string().openapi({
      description: `指標としてまとめた今の状態。${currentStateDescription}。対象を分ける指標は、状態の決まった対象のうちいちばん悪いもので、状態の決まった対象がなく unknown の対象だけなら unknown。判定に出てくる対象が 1 つもなければ ok。最後の標本や見張りの判定を返す指標（external-service、sampling-stall）で、起動してからまだ判定していなければ unknown`,
    }),
    ...healthValueFields,
    judgedAt: dateTime.nullable().openapi({
      description:
        "判定した時刻。求めのたびに判定する指標は collectedAt と同じ。external-service は最後に取った標本の時刻、sampling-stall は見張りが最後に判定した区切りの時刻。起動してからまだ判定していなければ null",
    }),
    description: z.string().nullable().openapi({
      description:
        "説明の文（日本語。docs/decisions/system-status.md の 6、14）。「何が起きているか。影響。」の形で、影響がなければ「何が起きているか。」。値は入れない。状態が warning か critical のときだけ入れ、ok と unknown は null。言葉のない指標も null。対象を分ける指標は、targets の先頭（いちばん悪い対象）の description と同じ（targets が空なら null）",
    }),
    targets: z
      .array(
        z
          .object({
            target: z.string().openapi({
              description:
                "指標の中の対象（積み残しの仕組みの名前、仕事の種類、外のサービスの名前）。知らない値も文字のまま扱う",
            }),
            state: z.string().openapi({ description: currentStateDescription }),
            ...healthValueFields,
            ...healthDescriptionField,
          })
          .openapi("AdminCurrentHealthTarget"),
      )
      .openapi({
        description:
          "ok でない対象（critical、warning、unknown）を、悪い順（critical、warning、unknown）、値の大きい順、名前の順に並べたもの。対象を分けない指標は空",
      }),
  })
  .openapi("AdminCurrentHealth");

function currentHealthToResponse(health: CurrentHealth) {
  return { ...health, judgedAt: health.judgedAt?.toISOString() ?? null };
}

const statusRoute = createRoute({
  method: "get",
  path: "/admin/status",
  summary: "裏の仕事の今の状態（管理者だけ）",
  description:
    "裏の仕組みの積み残し、ジョブの表の種類ごとの数（行のない種類は返さない）、今動いている仕事、保存容量、プロセスのメモリ、健全性の指標ごとの今の判定。重い読み取りで集める値のうち、積み残し、DB ファイルの大きさ、実行の記録の数、記事とフィードの数は、集め終えてから 15 秒使い回し、collectedAt に数え始めた時刻を返す。ジョブの表の数は、読み始めてから 1 秒だけ使い回し（ジョブの表が変わったあとは、変わる前に読み始めた値を使わない）、jobQueueCollectedAt に読み始めた時刻を返す。今動いている仕事、保存容量の使用量と上限、メモリは求めのたびに読む。変わったことは GET /api/v1/admin/status/updates の WebSocket で知らせる（docs/decisions/system-status.md の 6、15）。",
  responses: {
    200: {
      description: "今の状態",
      content: {
        "application/json": {
          schema: z.object({
            collectedAt: dateTime,
            backlogs: z.array(BacklogSchema),
            jobQueue: z.array(JobQueueTypeSchema),
            jobQueueCollectedAt: dateTime.openapi({
              description:
                "jobQueue を重い読み取りのスレッドで読み始めた時刻。健全性の指標 job-queue-delay は、この時刻で判定する",
            }),
            gaveUpRuns: z.array(GaveUpRunsSchema).openapi({
              description:
                "直近 60 分に終えた実行の記録のうち、結果が gave_up のものの種類ごとの数（数が 0 の種類は載せない）。健全性の指標 job-gave-up と job-lease-expired の材料",
            }),
            feedActivity: FeedActivitySchema.openapi({
              description:
                "記事の取り込みと、フィードの取得の結果。健全性の指標 article-intake と feed-fetch-failure の材料",
            }),
            externalCalls: z.array(ExternalCallsSchema).openapi({
              description:
                "最後に取った標本のあとからの、外のサービスへの要求と失敗の数（プロセスのメモリ。起動し直すと 0 から数える）。健全性の指標 external-service の材料",
            }),
            running: z.array(RunningJobSchema),
            storage: z.object({
              usedBytes: z.int().nonnegative().openapi({
                description: "保存容量の見積もりの使用量（docs/decisions/retention.md の 2）",
              }),
              limitBytes: z.int().nonnegative().openapi({ description: "保存容量の上限" }),
              measured: z.boolean().openapi({
                description:
                  "使用量の集計が終わったか（docs/decisions/retention.md の 2。終わる前の使用量は小さく見える）",
              }),
              databaseBytes: z.int().nonnegative().openapi({
                description: "DB ファイルの大きさ（空きのページを含み、WAL は含まない）",
              }),
            }),
            memory: z.object({
              rssBytes: z.int().nonnegative(),
              heapUsedBytes: z.int().nonnegative(),
            }),
            lastSampleAt: dateTime.nullable().openapi({
              description: "最後に取った標本の時刻。まだなければ null",
            }),
            health: z.array(CurrentHealthSchema).openapi({
              description:
                "健全性の指標ごとの今の判定（docs/decisions/system-status.md の 6）。すべての指標を、ok と unknown を含めて、決定の 12 の順に返す。external-service は最後に取った標本の判定、sampling-stall は見張りの最後の判定、ほかはこの応答の値で求めのたびに判定したもの（重い読み取りの値は 15 秒、ジョブの表の数は 1 秒使い回すが、判定は使い回さない）。job-queue-delay の判定した時刻は jobQueueCollectedAt、ほかの求めのたびに判定する指標は collectedAt。全体の結論は返さない",
            }),
          }),
        },
      },
    },
    403: adminRequired,
  },
});

const SampleSchema = z
  .object({
    takenAt: dateTime.openapi({ description: "取った時刻（予定された 10 分の区切りの時刻）" }),
    backlogs: z.array(SampleBacklogSchema),
    jobQueue: z.array(JobQueueTypeSchema),
    gaveUpRuns: z.array(GaveUpRunsSchema).nullable().openapi({
      description:
        "直近 60 分に諦めた仕事の種類ごとの数（今の状態と同じ）。前の版の sendo が取った標本では null",
    }),
    feedActivity: FeedActivitySchema.nullable().openapi({
      description:
        "記事の取り込みと、フィードの取得の結果（今の状態と同じ）。前の版の sendo が取った標本では null",
    }),
    externalCalls: z.array(ExternalCallsSchema).nullable().openapi({
      description:
        "前に取った標本のあとからの、外のサービスへの要求と失敗の数（区切りごとの差分）。長い期間を間引いて返すときは、返さなかった標本の数は、どの行にも足さない。前の版の sendo が取った標本では null",
    }),
    storage: z.object({
      usedBytes: z.int().nonnegative(),
      limitBytes: z.int().nonnegative(),
      measured: z.boolean().nullable().openapi({
        description: "使用量の集計が終わったか。前の版の sendo が取った標本では null",
      }),
      databaseBytes: z.int().nonnegative(),
    }),
    memory: z.object({ rssBytes: z.int().nonnegative(), heapUsedBytes: z.int().nonnegative() }),
  })
  .openapi("AdminSample");

const samplesRoute = createRoute({
  method: "get",
  path: "/admin/samples",
  summary: "裏の仕組みの標本（管理者だけ）",
  description:
    "[since, until) に取った標本を古い順に返す。既定は直近 24 時間。標本は 10 分おきに取る。範囲にかかる区切りが 1,000 を超えるときは、間隔を 10 分の倍数に広げ、その間隔の区切り（UNIX 時間の 0、1970-01-01T00:00Z から数える。範囲の両端が区切りの途中なら、両端の区切りも 1 つと数える）ごとにいちばん早い標本を 1 つ返して間引き、使った間隔を stepMinutes で返す。返す標本は 1,000 まで。",
  request: {
    query: z.object({
      since: z.iso.datetime({ offset: true }).optional(),
      until: z.iso.datetime({ offset: true }).optional(),
    }),
  },
  responses: {
    200: {
      description: "標本",
      content: {
        "application/json": {
          schema: z.object({
            since: dateTime,
            until: dateTime,
            stepMinutes: z.int().positive(),
            samples: z.array(SampleSchema),
          }),
        },
      },
    },
    400: badRequest,
    403: adminRequired,
  },
});

const JobRunSchema = z
  .object({
    id: z.string(),
    jobId: z.string().openapi({
      description:
        "ジョブの表の行の ID（積んだときの乱数で、対象を表さない）。jobId で絞ると同じ仕事のすべての回が並び、記録のない回は途中で落ちたか、記録を書けなかった回",
    }),
    type: z.string(),
    attempt: z.int().positive(),
    result: z.enum(JOB_RUN_RESULTS),
    errorKind: z.string().nullable().openapi({
      description: "失敗の種類（例外の code か名前。分からなければ unknown）。成功なら null",
    }),
    startedAt: dateTime,
    finishedAt: dateTime,
  })
  .openapi("AdminJobRun");

const jobRunsRoute = createRoute({
  method: "get",
  path: "/admin/job-runs",
  summary: "仕事の実行の記録（管理者だけ）",
  description: "新しい順（終えた時刻の降順）に返す。次のページがあれば nextCursor を返す。",
  request: {
    query: z.object({
      type: z.string().min(1).max(64).optional(),
      result: z.enum(JOB_RUN_RESULTS).optional(),
      jobId: z.string().min(1).max(64).optional(),
      since: z.iso.datetime({ offset: true }).optional().openapi({
        description: "この時刻以後に終えたもの",
      }),
      until: z.iso.datetime({ offset: true }).optional().openapi({
        description: "この時刻より前に終えたもの",
      }),
      cursor: z.string().max(128).optional().openapi({ description: "前の応答の nextCursor" }),
      limit: z.coerce.number().int().min(1).max(JOB_RUN_PAGE_MAX).optional(),
    }),
  },
  responses: {
    200: {
      description: "実行の記録",
      content: {
        "application/json": {
          schema: z.object({ runs: z.array(JobRunSchema), nextCursor: z.string().nullable() }),
        },
      },
    },
    400: badRequest,
    403: adminRequired,
  },
});

const JobRunBucketSchema = z
  .object({
    start: dateTime.openapi({ description: "区切りの始まり（UTC の 0 時から数える）" }),
    type: z.string(),
    succeeded: z.int().nonnegative(),
    retrying: z.int().nonnegative(),
    gaveUp: z.int().nonnegative(),
    totalDurationMs: z.int().nonnegative(),
    maxDurationMs: z.int().nonnegative(),
  })
  .openapi("AdminJobRunBucket");

const summaryRoute = createRoute({
  method: "get",
  path: "/admin/job-runs/summary",
  summary: "仕事の実行の記録の集計（管理者だけ）",
  description:
    "[since, until) に終えた記録を、区切り × 種類ごとに数える。区切りは UNIX 時間の 0（UTC の 0 時）にそろえ、範囲の両端が区切りの途中なら、両端の区切りは範囲の中の記録だけを数える。記録のない区切りと種類は返さない。既定は直近 24 時間を 1 時間ごと。範囲にかかる区切りの数は 2,016 まで。",
  request: {
    query: z.object({
      since: z.iso.datetime({ offset: true }).optional(),
      until: z.iso.datetime({ offset: true }).optional(),
      bucket: z.enum(Object.keys(BUCKETS) as [Bucket, ...Bucket[]]).optional(),
    }),
  },
  responses: {
    200: {
      description: "集計",
      content: {
        "application/json": {
          schema: z.object({
            since: dateTime,
            until: dateTime,
            bucket: z.enum(Object.keys(BUCKETS) as [Bucket, ...Bucket[]]),
            buckets: z.array(JobRunBucketSchema),
          }),
        },
      },
    },
    400: badRequest,
    403: adminRequired,
  },
});

function feedActivityToResponse(activity: FeedActivity) {
  return { ...activity, lastArticleAt: activity.lastArticleAt?.toISOString() ?? null };
}

const badHealthStates = HEALTH_STATES.filter((state) => state !== "ok") as ["warning", "critical"];

const HealthEventSchema = z
  .object({
    id: z.string(),
    metric: z.string().openapi({
      description:
        "指標の名前（英語の固定の名前。docs/decisions/system-status.md の 12 の backlog-delay、storage-usage、memory、job-queue-delay など）。指標は今後増えるので、知らない値も文字のまま扱う",
    }),
    target: z.string().openapi({
      description:
        "指標の中の対象（backlog-delay なら積み残しの仕組みの名前、job-queue-delay なら仕事の種類）。分けない指標は空文字",
    }),
    state: z.enum(badHealthStates).openapi({
      description: "この 1 回でいちばん悪かった状態。warning（注意）か critical（危険）",
    }),
    lastState: z.enum(badHealthStates).openapi({
      description: "最後に当てた悪い標本の状態。warning か critical",
    }),
    startedAt: dateTime.openapi({ description: "悪い状態になった最初の標本の時刻" }),
    lastBadAt: dateTime.openapi({ description: "最後に悪かった標本の時刻" }),
    endedAt: dateTime.nullable().openapi({
      description: "悪い状態でなくなった最初の標本の時刻。続いている間は null",
    }),
    worstValue: z.int().nonnegative().nullable().openapi({
      description: "いちばん悪かった値（悪いほど大きい）。求められなければ null",
    }),
    unit: z.string().nullable().openapi({
      description:
        "値の単位（英語の固定の名前。minutes、percent、mebibytes など）。値がなければ null。単位は今後増えうる",
    }),
    description: z.string().nullable().openapi({
      description:
        "説明の文（日本語。docs/decisions/system-status.md の 10、14）。state（この 1 回でいちばん悪かった状態）の影響で作る「何が起きているか。影響。」の形で、影響がなければ「何が起きているか。」。値は入れない。続いている行と終えた行で同じ。言葉のない指標と対象（足し忘れたもの、外した指標の古い記録）は null",
    }),
  })
  .openapi("AdminHealthEvent");

const healthEventsRoute = createRoute({
  method: "get",
  path: "/admin/health-events",
  summary: "健全性の記録（管理者だけ）",
  description:
    "10 分ごとの標本で判定した、管理者が対処すべき健全性の指標の悪い状態を、1 回ごとに 1 行で、新しい順（始めた時刻の降順）に返す（docs/decisions/system-status.md の 8〜10）。次のページがあれば nextCursor を返す。",
  request: {
    query: z.object({
      cursor: z.string().max(128).optional().openapi({ description: "前の応答の nextCursor" }),
      limit: z.coerce
        .number()
        .int()
        .min(1)
        .max(HEALTH_EVENT_PAGE_MAX)
        .optional()
        .openapi({
          description: `1 回に返す行の数（既定 ${HEALTH_EVENT_PAGE_DEFAULT}）`,
        }),
    }),
  },
  responses: {
    200: {
      description: "健全性の記録",
      content: {
        "application/json": {
          schema: z.object({
            events: z.array(HealthEventSchema),
            nextCursor: z.string().nullable(),
          }),
        },
      },
    },
    400: badRequest,
    403: adminRequired,
  },
});

/**
 * 重い読み取りで集めた値の使い回し（決定の 6）。集めている途中は、同じ集計を待たせて 1 回にまとめる。
 * 15 秒は集め終えた時刻から数える。アプリを組み立て直しても使い回せるよう、Platform ごとに持つ
 */
const statusCaches = new WeakMap<
  Platform,
  { value: Promise<ReusedStatus>; settledAt: number | null }
>();

function collectStatus(platform: Platform): Promise<ReusedStatus> {
  const cached = statusCaches.get(platform);
  if (
    cached !== undefined &&
    (cached.settledAt === null || platform.now().getTime() - cached.settledAt < STATUS_CACHE_MS)
  ) {
    return cached.value;
  }
  const entry: { value: Promise<ReusedStatus>; settledAt: number | null } = {
    value: collectReusedStatus(platform).then((status) => {
      entry.settledAt = platform.now().getTime();
      return status;
    }),
    settledAt: null,
  };
  statusCaches.set(platform, entry);
  // 失敗したものは使い回さない
  entry.value.catch(() => {
    if (statusCaches.get(platform) === entry) statusCaches.delete(platform);
  });
  return entry.value;
}

interface JobQueueEntry {
  /** 読み取りを積んだときの、ジョブの表が変わった回数 */
  revision: number;
  value: Promise<{ at: Date; counts: JobQueueTypeCounts[] }>;
  /** 重い読み取りのスレッドで読み始めた時刻。読み終えるまでは null */
  startedAt: number | null;
}

/**
 * ジョブの表の数の使い回し（決定の 6、15）。使い回すのは、ジョブの表が最後に変わったあとに積んだ読み取りの値
 * だけで、読み終えたものは読み始めてから 1 秒未満のときだけ使う。読み終えていなければ、経った長さによらず
 * それにまとめる。ジョブの表が変わったら、変わる前に積んだ読み取りは（読み終えたあとも）使わない
 */
const jobQueueCaches = new WeakMap<Platform, JobQueueEntry>();

function readJobQueue(platform: Platform): Promise<{ at: Date; counts: JobQueueTypeCounts[] }> {
  const revision = platform.jobs.revision();
  const cached = jobQueueCaches.get(platform);
  if (
    cached !== undefined &&
    cached.revision === revision &&
    (cached.startedAt === null || platform.now().getTime() - cached.startedAt < JOB_QUEUE_CACHE_MS)
  ) {
    return cached.value;
  }
  const entry: JobQueueEntry = {
    revision,
    value: countJobQueue(platform.heavyRead, () => platform.now()).then((result) => {
      entry.startedAt = result.at.getTime();
      return result;
    }),
    startedAt: null,
  };
  jobQueueCaches.set(platform, entry);
  // 失敗したものは使い回さない
  entry.value.catch(() => {
    if (jobQueueCaches.get(platform) === entry) jobQueueCaches.delete(platform);
  });
  return entry.value;
}

export function adminApi(platform: Platform) {
  const app = new OpenAPIHono<{ Variables: AuthVariables }>({ defaultHook });
  app.use("/admin/*", requireAdmin(platform));
  return app
    .openapi(statusRoute, async (c) => {
      const [{ at, backlogs, databaseBytes, gaveUpRuns, feedActivity }, queue] = await Promise.all([
        collectStatus(platform),
        readJobQueue(platform),
      ]);
      const jobQueue = queue.counts;
      const usage = await readStorageUsage(platform.db);
      const memory = platform.memory();
      const externalCalls = platform.externalCalls.snapshot();
      const storage = {
        usedBytes: usage.bytes,
        limitBytes: usage.limitBytes,
        measured: usage.unmeasured === 0,
      };
      // 求めのたびに判定する指標を、この応答の値で判定する（決定の 6）。ほかの指標は、標本と見張りの最後の判定。
      // job-queue-delay は、ジョブの表の数を読み始めた時刻で判定する
      const input = {
        at,
        backlogs,
        jobQueue,
        gaveUpRuns,
        feedActivity,
        externalCalls,
        storage,
        rssBytes: memory.rssBytes,
        configValues: platform.configValues,
      };
      const onRequest = platform.health.metrics.filter(
        (metric) => metric.currentJudgement === "on_request",
      );
      const judgements = [
        ...judgeHealth(
          onRequest.filter((metric) => metric.name !== jobQueueDelayMetric.name),
          input,
        ),
        ...judgeHealth(
          onRequest.filter((metric) => metric.name === jobQueueDelayMetric.name),
          { ...input, at: queue.at },
        ),
      ];
      return c.json(
        {
          collectedAt: at.toISOString(),
          backlogs: backlogs.map((row) => ({
            ...backlogToResponse(row),
            delayAfterMinutes: row.delayAfterMinutes,
            state: row.state,
          })),
          jobQueue: jobQueue.map((row) => ({
            ...row,
            oldestUnclaimedDueAt: row.oldestUnclaimedDueAt?.toISOString() ?? null,
            oldestRunnableDueAt: row.oldestRunnableDueAt?.toISOString() ?? null,
          })),
          jobQueueCollectedAt: queue.at.toISOString(),
          gaveUpRuns,
          feedActivity: feedActivityToResponse(feedActivity),
          externalCalls,
          running: platform.jobs.running().map((job) => ({
            type: job.type,
            attempt: job.attempt,
            startedAt: job.startedAt.toISOString(),
          })),
          storage: { ...storage, databaseBytes },
          memory,
          // 主キーの最大を引くだけで軽いので、主の接続で読む
          lastSampleAt: (await readLastSampleAt(platform.db))?.toISOString() ?? null,
          health: currentHealth(platform.health, {
            judgements,
            at,
            atOf: { [jobQueueDelayMetric.name]: queue.at },
          }).map(currentHealthToResponse),
        },
        200,
      );
    })
    .openapi(samplesRoute, async (c) => {
      const query = c.req.valid("query");
      const until = query.until === undefined ? platform.now() : new Date(query.until);
      const since =
        query.since === undefined
          ? new Date(until.getTime() - 24 * 60 * 60 * 1000)
          : new Date(query.since);
      if (since.getTime() >= until.getTime()) {
        return c.json(errorBody("invalid_request", "since must be before until"), 400);
      }
      // 範囲にかかる間隔の区切り（両端が区切りの途中なら、両端の区切りも数える）が上限に収まるまで、間隔を
      // 10 分の倍数で広げる。区切りごとに 1 つ返すので、返す数は上限を超えない
      const bucketsOf = (stepMs: number) =>
        Math.floor((until.getTime() - 1) / stepMs) - Math.floor(since.getTime() / stepMs) + 1;
      let factor = Math.max(
        1,
        Math.ceil(bucketsOf(SAMPLE_INTERVAL_MS) / MAX_SAMPLES_PER_RESPONSE) - 1,
      );
      while (bucketsOf(factor * SAMPLE_INTERVAL_MS) > MAX_SAMPLES_PER_RESPONSE) factor++;
      const stepMs = factor * SAMPLE_INTERVAL_MS;
      const samples = await listSystemSamples(platform.heavyRead, {
        since,
        until,
        stepMs,
        limit: MAX_SAMPLES_PER_RESPONSE,
      });
      return c.json(
        {
          since: since.toISOString(),
          until: until.toISOString(),
          stepMinutes: stepMs / 60_000,
          samples: samples.map((sample) => ({
            takenAt: sample.takenAt.toISOString(),
            backlogs: sample.backlogs.map((row) => ({
              ...backlogToResponse(row),
              delayAfterMinutes: row.delayAfterMinutes,
              state: row.state,
            })),
            jobQueue: sample.jobQueue.map((row) => ({
              ...row,
              oldestUnclaimedDueAt: row.oldestUnclaimedDueAt?.toISOString() ?? null,
              oldestRunnableDueAt: row.oldestRunnableDueAt?.toISOString() ?? null,
            })),
            gaveUpRuns: sample.gaveUpRuns,
            feedActivity:
              sample.feedActivity === null ? null : feedActivityToResponse(sample.feedActivity),
            externalCalls: sample.externalCalls,
            storage: {
              usedBytes: sample.storageUsedBytes,
              limitBytes: sample.storageLimitBytes,
              measured: sample.storageMeasured,
              databaseBytes: sample.databaseBytes,
            },
            memory: { rssBytes: sample.rssBytes, heapUsedBytes: sample.heapUsedBytes },
          })),
        },
        200,
      );
    })
    .openapi(jobRunsRoute, async (c) => {
      const query = c.req.valid("query");
      const position = query.cursor === undefined ? undefined : timeIdCursor.decode(query.cursor);
      if (position === null) return c.json(errorBody("invalid_cursor", "cursor is invalid"), 400);
      const { runs, next } = await listJobRuns(platform.db, {
        type: query.type,
        result: query.result,
        jobId: query.jobId,
        since: query.since === undefined ? undefined : new Date(query.since),
        until: query.until === undefined ? undefined : new Date(query.until),
        cursor: position && { finishedAt: position.at, id: position.id },
        limit: query.limit ?? JOB_RUN_PAGE_DEFAULT,
      });
      return c.json(
        {
          runs: runs.map((run) => ({
            id: run.id,
            jobId: run.jobId,
            type: run.type,
            attempt: run.attempt,
            result: run.result,
            errorKind: run.errorKind,
            startedAt: run.startedAt.toISOString(),
            finishedAt: run.finishedAt.toISOString(),
          })),
          nextCursor:
            next === null ? null : timeIdCursor.encode({ at: next.finishedAt, id: next.id }),
        },
        200,
      );
    })
    .openapi(healthEventsRoute, async (c) => {
      const query = c.req.valid("query");
      const position = query.cursor === undefined ? undefined : timeIdCursor.decode(query.cursor);
      if (position === null) return c.json(errorBody("invalid_cursor", "cursor is invalid"), 400);
      const { events, next } = await listHealthEvents(platform.db, {
        cursor: position && { startedAt: position.at, id: position.id },
        limit: query.limit ?? HEALTH_EVENT_PAGE_DEFAULT,
      });
      return c.json(
        {
          events: events.map((event) => ({
            id: event.id,
            metric: event.metric,
            target: event.target,
            state: event.state,
            lastState: event.lastState,
            startedAt: event.startedAt.toISOString(),
            lastBadAt: event.lastBadAt.toISOString(),
            endedAt: event.endedAt?.toISOString() ?? null,
            worstValue: event.worstValue,
            unit: event.unit,
            description: describeHealth(event.metric, event.target, event.state),
          })),
          nextCursor:
            next === null ? null : timeIdCursor.encode({ at: next.startedAt, id: next.id }),
        },
        200,
      );
    })
    .openapi(summaryRoute, async (c) => {
      const query = c.req.valid("query");
      const bucket = query.bucket ?? "1h";
      const bucketMs = BUCKETS[bucket];
      const until = query.until === undefined ? platform.now() : new Date(query.until);
      const since =
        query.since === undefined
          ? new Date(until.getTime() - 24 * 60 * 60 * 1000)
          : new Date(query.since);
      if (since.getTime() >= until.getTime()) {
        return c.json(errorBody("invalid_request", "since must be before until"), 400);
      }
      // 区切りは UNIX 時間の 0 にそろえるので、範囲の両端が区切りの途中なら、両端の区切りも数える
      const buckets =
        Math.floor((until.getTime() - 1) / bucketMs) - Math.floor(since.getTime() / bucketMs) + 1;
      if (buckets > MAX_SUMMARY_BUCKETS) {
        return c.json(
          errorBody("invalid_request", `too many buckets; at most ${MAX_SUMMARY_BUCKETS}`),
          400,
        );
      }
      const rows = await summarizeJobRuns(platform.heavyRead, { since, until, bucketMs });
      return c.json(
        {
          since: since.toISOString(),
          until: until.toISOString(),
          bucket,
          buckets: rows.map((row) => ({ ...row, start: row.start.toISOString() })),
        },
        200,
      );
    });
}
