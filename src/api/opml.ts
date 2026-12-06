import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import {
  countActiveSubscriptions,
  findSubscribedFeedUrls,
  listSubscriptions,
} from "../db/subscriptions";
import { readLimited, TooLargeError } from "../lib/read-limited";
import { type OpmlEntry, OpmlError, type OpmlSkip, readOpml, writeOpml } from "../opml";
import type { Platform } from "../platform";
import type { AuthVariables } from "./auth";
import { defaultHook } from "./hook";
import { ErrorSchema, errorBody } from "./schemas";

/** 受け付ける OPML の大きさの上限。数千件のフィードでも十分に収まる */
const MAX_OPML_BYTES = 2 * 1024 * 1024;
/** 応答に載せる「飛ばした URL」の数の上限 */
const MAX_REPORTED_SKIPS = 100;

const ImportResultSchema = z
  .object({
    accepted: z.int().nonnegative().openapi({ description: "登録をキューに積んだフィードの数" }),
    skippedCount: z.int().nonnegative(),
    skipped: z
      .array(
        z.object({
          url: z.string(),
          reason: z.enum([
            "url_not_allowed",
            "url_too_long",
            "duplicate",
            "too_many",
            "subscription_limit_reached",
          ]),
        }),
      )
      .openapi({ description: `飛ばしたフィード（最初の ${MAX_REPORTED_SKIPS} 件まで）` }),
  })
  .openapi("OpmlImportResult");

const importRoute = createRoute({
  method: "post",
  path: "/opml",
  summary: "OPML から購読をインポートする",
  description: [
    "Feedly などから書き出した OPML を本文にそのまま送る。フォルダ（カテゴリ）も取り込む。",
    "登録はキューで行うので、応答の時点ではまだ一覧に出ていないことがある。",
    "すでに購読しているフィードは、フォルダに入っていなければ OPML のフォルダに入れる（入っていれば変えない）。何度送っても同じ結果になる。",
    "有効な購読（フィードと Discord のチャンネル。ワークスペースをまたいで数える）の数の上限に入りきらない分は、新しい購読になるものを",
    "OPML の中の順に数えて、上限を超える後ろの分を skipped に subscription_limit_reached で返し、登録しない。すでに購読しているフィードは数えず、飛ばさない。",
  ].join("\n"),
  request: {
    body: {
      required: true,
      content: {
        "application/xml": { schema: z.string() },
        "text/x-opml": { schema: z.string() },
      },
    },
  },
  responses: {
    202: {
      description: "登録をキューに積んだ",
      content: { "application/json": { schema: ImportResultSchema } },
    },
    400: {
      description: "OPML として読めない",
      content: { "application/json": { schema: ErrorSchema } },
    },
    413: {
      description: "大きすぎる",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

const exportRoute = createRoute({
  method: "get",
  path: "/opml",
  summary: "購読を OPML で書き出す",
  responses: {
    200: {
      description: "OPML 2.0。フォルダは入れ子の outline になる",
      content: { "text/x-opml": { schema: z.string() } },
    },
  },
});

export function opmlApi(platform: Platform) {
  return new OpenAPIHono<{ Variables: AuthVariables }>({ defaultHook })
    .openapi(importRoute, async (c) => {
      let xml: string;
      try {
        const bytes = await readLimited(
          c.req.raw.body,
          c.req.header("content-length") ?? null,
          MAX_OPML_BYTES,
        );
        xml = new TextDecoder().decode(bytes);
      } catch (error) {
        if (error instanceof TooLargeError) {
          return c.json(errorBody("too_large", error.message), 413);
        }
        throw error;
      }

      let result: ReturnType<typeof readOpml>;
      try {
        result = readOpml(xml);
      } catch (error) {
        if (error instanceof OpmlError)
          return c.json(errorBody("invalid_opml", error.message), 400);
        throw error;
      }

      const userId = c.get("user").id;
      const fitted = await fitSubscriptionLimit(platform, userId, result.entries);
      const skipped = [...result.skipped, ...fitted.skipped];

      // 1 つの仕事が扱う量を抑えるため、登録は小分けにしてキューで行う（docs/decisions/jobs.md の 4）
      const jobs = [];
      const size = platform.configValues.opmlImportPerJobCount;
      for (let i = 0; i < fitted.entries.length; i += size) {
        jobs.push({
          type: "import-feeds" as const,
          userId,
          feeds: fitted.entries.slice(i, i + size),
        });
      }
      await platform.jobs.enqueue(jobs);

      return c.json(
        {
          accepted: fitted.entries.length,
          skippedCount: skipped.length,
          skipped: skipped.slice(0, MAX_REPORTED_SKIPS),
        },
        202,
      );
    })
    .openapi(exportRoute, async (c) => {
      const subscriptions = await listSubscriptions(platform.db, c.get("user").id);
      const xml = writeOpml(
        subscriptions
          // Discord のフィードと、記事の一覧のページから作るフィード（フィードでない URL を xmlUrl に書くことに
          // なり、ほかのリーダーで読めない。docs/decisions/page-feed-discovery.md の 1）は書き出さない
          .filter(({ feed }) => feed.discordCursor === null && feed.pageKey === null)
          .map((subscription) => ({
            url: subscription.feed.url,
            title: subscription.feed.title,
            siteUrl: subscription.feed.siteUrl,
            folderName: subscription.folderName,
          })),
        platform.now(),
      );
      return c.body(xml, 200, {
        "content-type": "text/x-opml; charset=utf-8",
        "content-disposition": 'attachment; filename="sendo-subscriptions.opml"',
      });
    });
}

/**
 * 購読の数の上限に入りきらない分を、受け付けるとき（202 を返す前）に見積もって飛ばす（docs/decisions/subscriptions.md の
 * 3）。すでに有効な購読があるフィードの URL は、新しい購読として数えず、飛ばさない（フォルダに入れる処理のために積む）。
 * 新しい購読になるエントリーを OPML の中の順に数え、今の有効な購読の数に足して上限を超える後ろの分を飛ばす。受け付けた
 * あとに並んだ操作で超える分は、取り込みの仕事が購読を作る文の中で断る（jobs/import-feeds.ts）
 */
async function fitSubscriptionLimit(
  platform: Platform,
  userId: string,
  entries: readonly OpmlEntry[],
): Promise<{ entries: OpmlEntry[]; skipped: OpmlSkip[] }> {
  const { db } = platform;
  const subscribed = await findSubscribedFeedUrls(db, {
    userId,
    urls: entries.map((entry) => entry.url),
  });
  let room =
    platform.configValues.subscriptionsPerUserCount - (await countActiveSubscriptions(db, userId));
  const kept: OpmlEntry[] = [];
  const skipped: OpmlSkip[] = [];
  for (const entry of entries) {
    if (subscribed.has(entry.url)) {
      kept.push(entry);
    } else if (room > 0) {
      room -= 1;
      kept.push(entry);
    } else {
      skipped.push({ url: entry.url, reason: "subscription_limit_reached" });
    }
  }
  return { entries: kept, skipped };
}
