/**
 * 記事の URL を取りにいって返った PDF を保管する（docs/decisions/content.md の 27、28）。
 *
 * 置き場と DB の食い違いは、本文と同じく名前の書き留めで片付ける（決定の 4）。名前は置くたびに乱数で決め、書き留めて
 * から容量を確保し、PDF を置き、そのあとで PDF の行を入れ、行に入った名前の書き留めを消す。途中で落ちても、行に
 * 入らなかった名前は書き留めに残り、1 日 1 回の片付けが PDF と容量の確保を消す。
 *
 * 容量の確保で断られたときの知らせ（docs/decisions/retention.md の 8）は、呼ぶ側（jobs の側）が渡す ReportFeedBudget で
 * 出す。fetcher は jobs を読み込まない（biome.json の noRestrictedImports）
 */
import { getArticlePdfKey, recordArticlePdf, reserveArticlePdf } from "../db/article-pdfs";
import { clearUsedContentNotes, noteContentKeys } from "../db/content";
import type { Platform } from "../platform";
import { FIXED_VALUES } from "../platform/config-values";
import { storageLimitBytes } from "../platform/resolve-config-values";

/** PDF の先頭のバイト（docs/decisions/content.md の 27） */
const PDF_SIGNATURE = new TextEncoder().encode("%PDF-");

/** 先頭のバイトが、ちょうど `%PDF-` で始まるか */
export function hasPdfSignature(bytes: Uint8Array): boolean {
  if (bytes.byteLength < PDF_SIGNATURE.byteLength) return false;
  return PDF_SIGNATURE.every((byte, index) => bytes[index] === byte);
}

/** PDF を取るときの大きさと時間の上限（決定の 27） */
export function pdfFetchLimits(platform: Pick<Platform, "configValues">): {
  maxBytes: number;
  timeoutMs: number;
} {
  return {
    maxBytes: platform.configValues.pdfMaxMib * 1024 * 1024,
    timeoutMs: FIXED_VALUES.pdfFetchSeconds.value * 1000,
  };
}

/** 保管した PDF の合計の上限（保存容量の上限の PDF_STORAGE_PERCENT。決定の 28） */
export function pdfTotalLimitBytes(platform: Pick<Platform, "configValues">): number {
  return Math.floor(
    (storageLimitBytes(platform.configValues) * platform.configValues.pdfStoragePercent) / 100,
  );
}

/**
 * 記事の行を書けなかったときに、記事のフィードの予算に届いていれば構造化ログに出す（docs/decisions/retention.md の 8）。
 * bytes は書こうとした行の見積もり。jobs の側（jobs/storage.ts の reportFeedBudgetIfReached）で作って渡す
 */
export type ReportFeedBudget = (articleId: string, bytes: number) => Promise<void>;

export type StoreArticlePdfResult =
  | { status: "stored"; key: string }
  /** 先頭のバイトが PDF でない */
  | { status: "not_pdf" }
  /** 保存容量か、PDF の合計の上限を超えるので置かなかった（記事がもうないときも。決定の 28） */
  | { status: "over_limit" }
  /** 記事がもうない（片付けられた） */
  | { status: "article_gone" };

/**
 * 取った PDF を保管する。すでに PDF の行があれば、置かずにその名前を返す。先頭のバイトを確かめてから置く。
 * 同じ記事の PDF を扱う仕事が重なったら（取り込んだときの仕事と開いたときの仕事など）、先に行を書いたほうが残り、書けなかった側が置いた PDF は、書き留めに
 * 残って片付けが消す
 */
export async function storeArticlePdf(
  platform: Pick<Platform, "db" | "content" | "configValues">,
  input: { articleId: string; bytes: Uint8Array },
  reportFeedBudget: ReportFeedBudget,
): Promise<StoreArticlePdfResult> {
  const { db } = platform;
  if (!hasPdfSignature(input.bytes)) return { status: "not_pdf" };
  const existing = await getArticlePdfKey(db, input.articleId);
  if (existing !== undefined) return { status: "stored", key: existing };

  const key = newPdfKey();
  await noteContentKeys(db, [key]);
  // 置く前に、名前ごとに PDF のバイト数を確保する。保存容量と、PDF の合計の上限を超えるなら置かない
  // （docs/decisions/retention.md の 2、4、content.md の 28）
  const reserved = await reserveArticlePdf(db, {
    key,
    bytes: input.bytes.byteLength,
    articleId: input.articleId,
    maxTotalBytes: pdfTotalLimitBytes(platform),
  });
  if (!reserved) {
    // 記事のフィードの予算で置けなかったなら、構造化ログに出す（docs/decisions/retention.md の 8）
    const bytes = FIXED_VALUES.contentRowBytes.value + input.bytes.byteLength;
    await reportFeedBudget(input.articleId, bytes);
    return { status: "over_limit" };
  }
  await platform.content.put(key, input.bytes);
  const stored = await recordArticlePdf(db, { articleId: input.articleId, key });
  // 行に入った名前の書き留めを消す。入らなかった名前（先に入った行があった、記事が消えた）は残り、片付けが消す
  await clearUsedContentNotes(db, [key]);
  if (stored === undefined) return { status: "article_gone" };
  return { status: "stored", key: stored };
}

function newPdfKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return `pdf/${[...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}
