import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { imageSigner } from "../db/secrets";
import { FetchImageError, fetchImage } from "../fetcher/fetch-image";
import {
  guardResponseBody,
  LONG_RESPONSE_RETRY_AFTER_SECONDS,
  LONG_RESPONSE_TIMEOUT_MS,
  longResponseSlots,
} from "../lib/response-slots";
import type { Platform } from "../platform";
import { FIXED_VALUES } from "../platform/config-values";
import type { AuthVariables } from "./auth";
import { defaultHook } from "./hook";
import { ErrorSchema, errorBody } from "./schemas";

/*
 * 画像の中継（docs/decisions/images.md）。sendo-reader は CSP で画像を同じオリジンに限っているので、
 * 記事のサムネイルやフィードのアイコンを、sendo が配信元から取って返す。
 *
 * API が返す画像の URL（記事の thumbnailUrl、フィードの iconUrl）は、もとの URL のまま返さない。
 * db/secrets.ts の imageSigner で、この中継を通る URL にして返す（docs/decisions/images.md の 9）
 */

/** 画像の応答をキャッシュしてよい期間（秒）。URL が同じなら、中身も同じとみなす */
const MAX_AGE_SECONDS = FIXED_VALUES.imageCacheDays.value * 24 * 60 * 60;

/**
 * 画像の応答に付けるヘッダー。配信元の応答のヘッダーは写さない。
 *
 * 形式は先頭のバイトで確かめてあるが、同じオリジンで直接開かれてもスクリプトが動かないように、
 * nosniff と sandbox も重ねる
 */
const IMAGE_HEADERS = {
  "cache-control": `private, max-age=${MAX_AGE_SECONDS}`,
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; sandbox",
  "cross-origin-resource-policy": "same-origin",
};

const errorResponse = (description: string) => ({
  description,
  content: { "application/json": { schema: ErrorSchema } },
});

const imageRoute = createRoute({
  method: "get",
  path: "/images",
  summary: "画像を中継する",
  description: [
    "記事の thumbnailUrl や、フィードの iconUrl として配った URL を、そのまま開くための入口。",
    "中継するのは、sendo が署名した URL だけ。クライアントは、url と sig を自分で組み立てない。",
    "応答は Cache-Control で 30 日のキャッシュを許す。URL が同じなら中身も同じとみなしてよい。",
    "通す形式は JPEG、PNG、GIF、WebP、AVIF、ICO。SVG は通さない。",
    "同時に中継している応答が上限（同じ利用者で 16 本、全体で 64 本）に達していれば、配信元へ取りにいかずに 429 を返す。送り始めてから 1 分で送り終わらない応答は打ち切る。",
  ].join("\n"),
  request: {
    query: z.object({
      url: z.string().max(4096).openapi({ description: "もとの画像の URL" }),
      sig: z.string().max(64).openapi({ description: "sendo が付けた署名" }),
    }),
  },
  responses: {
    200: {
      description: "画像",
      content: { "image/*": { schema: z.string().openapi({ format: "binary" }) } },
    },
    403: errorResponse("署名が合わない（sendo が配った URL ではない）"),
    429: {
      description:
        "同時に中継している応答の数が上限（同じ利用者で 16 本、全体で 64 本）に達した（too_many_image_responses）。Retry-After の秒数のあとで取り直す",
      headers: z.object({
        "Retry-After": z.string().openapi({ description: "取り直すまで待つ秒数" }),
      }),
      content: { "application/json": { schema: ErrorSchema } },
    },
    502: errorResponse("配信元から取れない、画像でない、大きすぎる"),
  },
});

export function imagesApi(platform: Platform) {
  return new OpenAPIHono<{ Variables: AuthVariables }>({ defaultHook }).openapi(
    imageRoute,
    async (c) => {
      const { url, sig } = c.req.valid("query");
      if (!(await imageSigner(platform.db).verify(url, sig))) {
        return c.json(errorBody("invalid_signature", "the image URL is not signed by sendo"), 403, {
          "cache-control": "no-store",
        });
      }

      // 配信元へ取りにいく前に、同時に中継している応答の枠を取る。上限なら取りにいかずに断る
      // （docs/decisions/long-responses.md の 2、3）
      const release = longResponseSlots(platform, "image").acquire(c.get("user").id);
      if (release === null) {
        return c.json(
          errorBody("too_many_image_responses", "too many images are being relayed"),
          429,
          { "retry-after": String(LONG_RESPONSE_RETRY_AFTER_SECONDS), "cache-control": "no-store" },
        );
      }
      const signal = c.req.raw.signal;
      let image: Awaited<ReturnType<typeof fetchImage>>;
      try {
        // 読者のリクエストのヘッダーは渡さない（fetchImage が、新しいリクエストを組み立てる）。読者が切断したら、
        // 配信元への取得もやめる
        image = await fetchImage(url, { fetch: platform.fetch, signal });
      } catch (error) {
        release();
        if (!(error instanceof FetchImageError)) throw error;
        return c.json(errorBody("image_unavailable", error.message), 502, {
          "cache-control": "no-store",
        });
      }
      const headers = {
        ...IMAGE_HEADERS,
        "content-type": image.contentType,
        ...(image.contentLength !== null && { "content-length": String(image.contentLength) }),
      };
      // HEAD は本文を送らない。配信元への取得をすぐやめて枠を返す
      if (c.req.method === "HEAD") {
        await image.body.cancel().catch(() => {});
        release();
        return c.body(null, 200, headers);
      }
      // 配信元から読みながら流す。送り終える・切断・送り始めてから期限での打ち切り・配信元から読む途中の失敗（接続を
      // 中断して閉じる）のどれかで、配信元への取得を閉じて枠を返す（決定の 3）
      const body = guardResponseBody(image.body, {
        release,
        timeoutMs: LONG_RESPONSE_TIMEOUT_MS.image,
        signal,
      });
      // c.body で返す（認証のミドルウェアが延ばしたセッションのクッキーも、一緒に返るように）
      return c.body(body, 200, headers);
    },
  );
}
