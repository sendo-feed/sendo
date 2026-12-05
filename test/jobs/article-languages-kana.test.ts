import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { articles, articleTranslations } from "../../src/db/schema";
import { runJob } from "../../src/jobs";
import type { Job } from "../../src/jobs/job";
import type { LanguageDetector, PageContentExtractor, Platform } from "../../src/platform";
import { readTranslationConfig, type TranslationConfig } from "../../src/platform/config";
import { createLanguageDetector, loadNativeModule } from "../../src/platform/node/native";
import { defaultConfigValues } from "../../src/platform/resolve-config-values";
import { createClaudeTranslator } from "../../src/translation/claude";
import { NATIVE_MODULE, testDb } from "../db";
import {
  createTestPlatform,
  createUser,
  fakeFetch,
  requestApp,
  subscribeFeed,
  unusedReadArticlePage,
} from "../helpers";

/*
 * かなを含む短文を日本語と判定する（docs/decisions/article-language.md の 3）。本物の判定器（Rust）で、
 * 本番と同じく取得の仕事、抜く仕事、判定の仕事、訳すかどうかを決める仕事の順に動かす
 */

const TITLE = "世界一かっこいい科学用語";
const SUMMARY = "アスガルド古細菌";

const detector = createLanguageDetector(loadNativeModule(NATIVE_MODULE));

/** 本文を持たず、タイトルと要約だけの記事が 1 件あるフィード（JSON Feed の summary は本文にしない） */
const jsonFeed = (link: string) =>
  JSON.stringify({
    version: "https://jsonfeed.org/version/1.1",
    title: "匿名の日記",
    home_page_url: "https://diary.example/",
    items: [{ id: link, url: link, title: TITLE, summary: SUMMARY }],
  });

/** 増田と同じく、タイトルと要約の 2 行だけのページの本文（21 文字。100 文字に満たず、抜けなかったと記録する） */
const SHORT_PAGE = `<p>${TITLE} ${SUMMARY}</p>`;
/** 同じ 2 行に、数字と記号だけの行を足して 100 文字以上にしたページの本文（判定に使う文字は 20 字のまま） */
const DATED_PAGE = `<p>${TITLE}</p><p>${SUMMARY}</p><p>${"2026-12-03 12:34:56 / ".repeat(4)}</p>`;

async function setUp(languageDetection: LanguageDetector, page: string) {
  const user = await createUser();
  const link = `https://${crypto.randomUUID()}.example.com/entry/1`;
  const fetched = fakeFetch((url) =>
    url.hostname === "api.anthropic.com"
      ? new Response(null, { status: 503 })
      : url.pathname === "/robots.txt"
        ? new Response(null, { status: 404 })
        : url.href === link
          ? new Response("<html><body><p>page</p></body></html>", {
              headers: { "content-type": "text/html; charset=utf-8" },
            })
          : new Response(jsonFeed(link), { headers: { "content-type": "application/feed+json" } }),
  );
  // 抜いたページの本文。短すぎれば、抜く仕事が抜けなかったと記録する（content.md の 14）
  const pageContent: PageContentExtractor = {
    async extract() {
      return { title: TITLE, html: page, textLength: 999 };
    },
    readArticlePage: unusedReadArticlePage,
  };
  const created = createTestPlatform({ fetch: fetched.fetch, languageDetection, pageContent });
  const platform: Platform = {
    ...created.platform,
    translator: createClaudeTranslator({
      ...(readTranslationConfig(
        { ANTHROPIC_API_KEY: "sk-test-secret" },
        defaultConfigValues().translationLongThresholdChars,
      ) as TranslationConfig),
      fetch: fetched.fetch,
      now: () => new Date(),
    }),
  };
  const feed = await subscribeFeed(platform, { userId: user.id });
  await runJob(platform, { type: "fetch-feed", feedId: feed.id });
  const article = await platform.db
    .select({ id: articles.id, contentKey: articles.contentKey })
    .from(articles)
    .where(eq(articles.feedId, feed.id))
    .get();
  if (!article) throw new Error("no article");
  const enqueued = created.enqueued;
  /** 積まれた仕事のうち、type のものを順に（続きも含めて）動かす */
  async function run(type: Job["type"], on: Platform = platform) {
    for (let job = enqueued.find((j) => j.type === type); job; ) {
      enqueued.splice(enqueued.indexOf(job), 1);
      await runJob(on, job);
      job = enqueued.find((j) => j.type === type);
    }
  }
  return { platform, user, article, run };
}

const languagesOf = async (id: string) =>
  (
    await testDb
      .prepare(
        "SELECT source, language, status, score, margin, pipeline_revision AS revision FROM article_languages WHERE article_id = ? ORDER BY source",
      )
      .bind(id)
      .all()
  ).results;

const translationOf = (platform: Platform, id: string) =>
  platform.db.select().from(articleTranslations).where(eq(articleTranslations.articleId, id)).get();

beforeEach(async () => {
  await testDb.exec("DELETE FROM feeds");
  await testDb.exec(
    "UPDATE storage_usage SET limit_bytes = 268435456, feed_limit_bytes = 268435456 WHERE id = 1",
  );
});

const METADATA_JA = {
  source: "metadata",
  language: "ja",
  status: "provisional",
  score: 1,
  margin: 1,
  revision: 2,
};

describe("かなを含む短文の記事", () => {
  it("タイトルと要約だけの記事は ja ／ provisional で、ページを抜けなかったと記録すると翻訳は skipped になり、配られない", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const t = await setUp(detector, SHORT_PAGE);
    expect(t.article.contentKey).toBeNull();
    await t.run("detect-article-languages");
    expect(await languagesOf(t.article.id)).toEqual([METADATA_JA]);
    // ページの判定を待つので、まだ決めない
    await t.run("decide-translations");
    expect(await translationOf(t.platform, t.article.id)).toBeUndefined();

    await t.run("extract-page");
    await t.run("detect-article-languages");
    expect(await languagesOf(t.article.id)).toEqual([METADATA_JA]);
    await t.run("decide-translations");
    expect(await translationOf(t.platform, t.article.id)).toMatchObject({
      status: "skipped",
      language: "ja",
    });
    const res = await requestApp(t.platform, "/api/v1/sync", { token: t.user.token });
    const body = (await res.json()) as { articles: { id: string; translation: unknown }[] };
    expect(body.articles.find((a) => a.id === t.article.id)?.translation).toBeNull();
  });

  it("判定に使う文字が 40 字未満のページの本文は ja ／ detected になり、翻訳は skipped になる", async () => {
    const t = await setUp(detector, DATED_PAGE);
    await t.run("extract-page");
    await t.run("detect-article-languages");
    expect(await languagesOf(t.article.id)).toEqual([
      METADATA_JA,
      { ...METADATA_JA, source: "page", status: "detected" },
    ]);
    await t.run("decide-translations");
    expect(await translationOf(t.platform, t.article.id)).toMatchObject({
      status: "skipped",
      language: "ja",
    });
  });

  it("前の版で und と判定した記事は、版を上げると判定し直されて ja になり、すでにある翻訳の行（untranslated）は変わらない", async () => {
    // 前の版（1）は、40 字未満をかなによらず insufficient にした
    const previous: LanguageDetector = {
      detector: detector.detector,
      pipelineRevision: 1,
      async detect(html) {
        const { inputHash } = await detector.detect(html);
        return { language: "und", status: "insufficient", score: 0, margin: 0, inputHash };
      },
    };
    const t = await setUp(previous, DATED_PAGE);
    await t.run("extract-page");
    await t.run("detect-article-languages");
    await t.run("decide-translations");
    const before = await translationOf(t.platform, t.article.id);
    expect(before).toMatchObject({ status: "untranslated" });
    expect(await languagesOf(t.article.id)).toMatchObject([
      { source: "metadata", language: "und", revision: 1 },
      { source: "page", language: "und", revision: 1 },
    ]);

    // 版を上げた sendo の定期実行が、古い版の入力元を拾って判定し直す
    const revised: Platform = { ...t.platform, languageDetection: detector };
    await runJob(revised, { type: "detect-article-languages" });
    await t.run("detect-article-languages", revised);
    expect(await languagesOf(t.article.id)).toEqual([
      METADATA_JA,
      { ...METADATA_JA, source: "page", status: "detected" },
    ]);
    await t.run("decide-translations", revised);
    expect(await translationOf(revised, t.article.id)).toEqual(before);
  });
});
