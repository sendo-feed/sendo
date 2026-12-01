import { describe, expect, it } from "vitest";
import { createPageContentExtractor, loadNativeModule } from "../../../src/platform/node/native";
import { NATIVE_MODULE } from "../../db";
import { articlePage } from "../../fixtures/pages";

describe("Rust のモジュール（記事のページから本文を抜く）", () => {
  const extractor = createPageContentExtractor(loadNativeModule(NATIVE_MODULE));

  it("本文を抜き、リンクをページの URL を基準に絶対の URL にする", async () => {
    const result = await extractor.extract({
      bytes: new TextEncoder().encode(articlePage()),
      contentType: "text/html; charset=utf-8",
      url: "https://news.example.com/posts/1",
    });
    expect(result?.html).toContain("段落 0");
    expect(result?.html).toContain("https://news.example.com/related/0");
    expect(result?.html).not.toContain("メニュー");
    expect(result?.textLength).toBeGreaterThan(100);
    expect(result?.title).toContain("見出し");
  });

  it("Content-Type の charset で、UTF-8 でないページも読む", async () => {
    // Shift_JIS のバイト列は、Node の TextDecoder の逆向きがないので、Rust の側のテストで確かめる。
    // ここでは、charset の付いていないページが UTF-8 として読まれることを確かめる
    const result = await extractor.extract({
      bytes: new TextEncoder().encode(articlePage()),
      contentType: null,
      url: "https://news.example.com/posts/2",
    });
    expect(result?.html).toContain("段落 7");
  });

  it("本文が見つからなければ null を返す", async () => {
    const result = await extractor.extract({
      bytes: new TextEncoder().encode("<html><body></body></html>"),
      contentType: "text/html",
      url: "https://news.example.com/empty",
    });
    expect(result).toBeNull();
  });

  it("URL が正しくなければ、例外にする（プロセスは落ちない）", async () => {
    await expect(
      extractor.extract({
        bytes: new TextEncoder().encode(articlePage()),
        contentType: "text/html",
        url: "not a url",
      }),
    ).rejects.toThrow();
  });
  it("記事のページから、本文と同じ呼び出しでタイトル・公開日時・要約を読む", async () => {
    const page = articlePage().replace(
      "<head>",
      `<head><meta property="og:title" content="記事の見出し"><meta name="description" content="記事の要約">
       <script type="application/ld+json">{"@type":"BlogPosting","datePublished":"2026-11-30T09:00:00+09:00"}</script>`,
    );
    const input = {
      bytes: new TextEncoder().encode(page),
      contentType: "text/html; charset=utf-8",
      url: "https://news.example.com/posts/1",
    };
    const result = await extractor.readArticlePage(input);
    expect(result.metadata).toEqual({
      title: "記事の見出し",
      publishedAt: Date.parse("2026-11-30T00:00:00Z"),
      description: "記事の要約",
    });
    // 本文は extract と同じものを返す
    expect(result.content).toEqual(await extractor.extract(input));
  });

  it("本文が見つからないページでも、読めたタイトル・公開日時・要約を返す", async () => {
    const result = await extractor.readArticlePage({
      bytes: new TextEncoder().encode(
        `<html><head><title>短いページ</title><meta property="article:published_time" content="2026-11-30T00:00:00.5Z"></head><body></body></html>`,
      ),
      contentType: "text/html",
      url: "https://news.example.com/empty",
    });
    expect(result).toEqual({
      metadata: {
        title: "短いページ",
        publishedAt: Date.parse("2026-11-30T00:00:00.500Z"),
        description: null,
      },
      content: null,
    });
    const nothing = await extractor.readArticlePage({
      bytes: new TextEncoder().encode("<html><body></body></html>"),
      contentType: null,
      url: "https://news.example.com/empty",
    });
    expect(nothing).toEqual({
      metadata: { title: null, publishedAt: null, description: null },
      content: null,
    });
    await expect(
      extractor.readArticlePage({ bytes: new Uint8Array(), contentType: null, url: "not a url" }),
    ).rejects.toThrow();
  });

  it("本文の画像リンク、HTML の候補、置き換えを Rust の仕事として呼べる", async () => {
    const images = extractor.images;
    if (!images) throw new Error("missing image processor");
    const html =
      "<p>前</p><a href='https://photo.example/view'><img src='https://photo.example/thumb.jpg' width='100' height='80'></a><p>後</p>";
    const links = await images.links(html, "https://news.example/post");
    expect(links).toEqual([
      { thumbnail: "https://photo.example/thumb.jpg", target: "https://photo.example/view" },
    ]);
    expect(
      await images.candidates({
        bytes: new TextEncoder().encode("<img src='./full.jpg' width='800' height='600'>"),
        contentType: "text/html",
        url: "https://photo.example/view",
      }),
    ).toEqual(["https://photo.example/full.jpg"]);
    expect(await images.compare(new Uint8Array([0]), null)).toMatchObject({
      eligible: false,
      matches: false,
    });
    const link = links[0];
    if (!link) throw new Error("missing image link");
    const replaced = await images.replace(html, link, "https://photo.example/full.jpg");
    expect(replaced).toContain('href="https://photo.example/view"');
    expect(replaced).toContain('src="https://photo.example/full.jpg"');
    expect(replaced.indexOf("前")).toBeLessThan(replaced.indexOf("full.jpg"));
    expect(replaced.indexOf("full.jpg")).toBeLessThan(replaced.indexOf("後"));
  });
  it("導入の画像の一覧、照合、導入の画像を落とす処理を Rust の仕事として呼べる", async () => {
    const images = extractor.images;
    if (!images) throw new Error("missing image processor");
    const html =
      "<div><img src='/cover.jpg'></div><h1>見出し</h1><p>本文の最初の段落です。ここから記事の内容が始まります。</p><a href='/view'><img src='/body.jpg'></a>";
    expect(await images.leadImages(html, "https://news.example/post")).toEqual({
      lead: ["https://news.example/cover.jpg"],
      later: ["https://news.example/body.jpg"],
    });
    expect(await images.samePicture(new Uint8Array([0]), new Uint8Array([0]))).toBe(false);
    const removed = await images.removeImage(
      html,
      "https://news.example/cover.jpg",
      "https://news.example/post",
    );
    expect(removed).not.toContain("cover.jpg");
    expect(removed).toContain("body.jpg");
    expect(removed).toContain("見出し");
  });
});
