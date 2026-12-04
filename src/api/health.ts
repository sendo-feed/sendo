/**
 * 利用者の健全性の指標の API（GET /api/v1/health。docs/decisions/user-health.md の 6）。求めのたびに、本人の購読と
 * ベルの通知の行（db/user-health.ts。主の接続で読む。docs/decisions/user-health.md の 8）から判定し、管理者の今の判定と
 * 同じまとめ方（system-status/current-health.ts の summarizeJudgements）で返す
 */
import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { resolveWorkspaceIds } from "../db/activity-summary";
import { readHealthBells, readHealthSubscriptions, readMatchedWorkspaces } from "../db/user-health";
import type { Platform } from "../platform";
import { summarizeJudgements } from "../system-status/current-health";
import { BELL_LIMITED_PERIOD_MS, USER_HEALTH_METRICS } from "../user-health/health";
import { describeUserHealth } from "../user-health/health-words";
import type { AuthVariables } from "./auth";
import { defaultHook } from "./hook";
import { ErrorSchema, errorBody } from "./schemas";

const dateTime = z.iso.datetime();

const stateDescription =
  "ok、warning（注意）、critical（危険）、unknown（分からない。悪い状態ではなく、状態を決められなかったこと）。状態は今後増えうるので、知らない値も文字のまま扱う";

const valueFields = {
  value: z.int().nonnegative().nullable().openapi({
    description: "状態を決めた数（悪いほど大きい 0 以上の整数）。求められなければ null",
  }),
  unit: z.string().nullable().openapi({
    description:
      "値の単位（英語の固定の名前。今は minutes と notifications）。値がなければ null。単位は今後増えうるので、知らない値も文字のまま扱う",
  }),
};

const descriptionField = {
  description: z.string().nullable().openapi({
    description:
      "説明の文（日本語。docs/decisions/user-health.md の 9）。「何が起きているか。影響。」の形で、値とフィードの名前は入れない。状態が warning か critical のときだけ入れ、ok と unknown は null",
  }),
};

/** 利用者の指標ごとの今の判定（docs/decisions/user-health.md の 6）。形は管理者の今の判定と同じ */
const UserHealthMetricSchema = z
  .object({
    metric: z.string().openapi({
      description:
        "指標の名前（英語の固定の名前。subscription-fetch-failure、subscription-quiet、bell-limited など）。指標は今後増えるので、知らない値も文字のまま扱う",
    }),
    state: z.string().openapi({
      description: `指標としてまとめた今の状態。${stateDescription}。状態の決まった対象のうちいちばん悪いもので、状態の決まった対象がなく unknown の対象だけなら unknown。対象が 1 つもなければ ok`,
    }),
    ...valueFields,
    judgedAt: dateTime.openapi({
      description: "判定した時刻（その求めで読み始めた時刻）。すべての指標で同じ",
    }),
    description: z.string().nullable().openapi({
      description:
        "説明の文（日本語。docs/decisions/user-health.md の 9）。targets の先頭（いちばん悪い対象）の description と同じ。targets が空なら null",
    }),
    targets: z
      .array(
        z
          .object({
            target: z.string().openapi({
              description:
                "指標の中の対象の名前。購読の指標では、その購読のフィード ID、ベルの指標では、ベルの ID。知らない形の値も文字のまま扱う",
            }),
            state: z.string().openapi({ description: stateDescription }),
            ...valueFields,
            ...descriptionField,
          })
          .openapi("UserHealthTarget"),
      )
      .openapi({
        description:
          "ok でない対象（critical、warning、unknown）を、悪い順（critical、warning、unknown）、値の大きい順、名前の順に並べたもの",
      }),
  })
  .openapi("UserHealthMetric");

export const UserHealthSchema = z
  .object({
    health: z.array(UserHealthMetricSchema).openapi({
      description:
        "すべての指標の今の判定（ok と unknown を含む）。subscription-fetch-failure、subscription-quiet、bell-limited の順。全体の結論は返さない",
    }),
    workspaces: z
      .array(z.object({ id: z.string(), name: z.string() }))
      .nullable()
      .openapi({
        description:
          "渡したワークスペースのうち本人の有効なものに当たったもの（名前の順）。当たったものがなければ空、workspaceIds を省いたときは null",
      }),
  })
  .openapi("UserHealth");

const route = createRoute({
  method: "get",
  path: "/health",
  summary: "利用者が自分で対処すべき問題の今の判定",
  description:
    "本人の購読とベルから、利用者の健全性の指標（docs/decisions/user-health.md）を求めのたびに判定して返す。workspaceIds を渡すと、今の有効な購読がそのワークスペースに属するものだけを数える（bell-limited は、送らなかった通知の記事のフィードについての購読の所属で絞る）。この API のない古い sendo は 404 を返す",
  request: {
    query: z.object({
      workspaceIds: z.string().optional().openapi({
        description:
          "絞るワークスペースの ID をカンマで区切って並べる（1〜100 個、1 つ 1〜64 文字）。本人の有効なワークスペースでない ID は、誤りにせず何にも当たらない",
      }),
    }),
  },
  responses: {
    200: {
      description: "指標ごとの今の判定",
      content: { "application/json": { schema: UserHealthSchema } },
    },
    400: {
      description: "入力が正しくない",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

/** 利用者の健全性の指標（docs/decisions/user-health.md の 4、6〜8） */
export function healthApi(platform: Platform) {
  return new OpenAPIHono<{ Variables: AuthVariables }>({ defaultHook }).openapi(
    route,
    async (c) => {
      const query = c.req.valid("query");
      const userId = c.get("user").id;
      let workspaceIds: string[] | undefined;
      if (query.workspaceIds !== undefined) {
        const ids = query.workspaceIds.split(",");
        if (ids.some((id) => id === "")) {
          return c.json(errorBody("invalid_request", "workspaceIds has an empty id"), 400);
        }
        const resolved = resolveWorkspaceIds(ids);
        if ("error" in resolved) return c.json(errorBody("invalid_request", resolved.error), 400);
        workspaceIds = resolved.workspaceIds;
      }
      // 判定した時刻は、読み始めた時刻（決定の 6）
      const at = platform.now();
      const subscriptions = await readHealthSubscriptions(platform.db, { userId, workspaceIds });
      const bells = await readHealthBells(platform.db, {
        userId,
        since: new Date(at.getTime() - BELL_LIMITED_PERIOD_MS),
        workspaceIds,
      });
      const workspaces =
        workspaceIds === undefined
          ? null
          : await readMatchedWorkspaces(platform.db, { userId, workspaceIds });
      const input = { at, subscriptions, bells, configValues: platform.configValues };
      const health = USER_HEALTH_METRICS.map((metric) => {
        const summary = summarizeJudgements(
          metric.name,
          metric.judge(input),
          at,
          describeUserHealth,
        );
        return { ...summary, judgedAt: at.toISOString() };
      });
      return c.json({ health, workspaces }, 200);
    },
  );
}
