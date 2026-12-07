import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { insertArticles } from "../../src/db/articles";
import { deliverNewArticles } from "../../src/db/inbox";
import { FETCH_KINDS } from "../../src/fetcher/fetch-kinds";
import { createPageFeedReader, loadNativeModule } from "../../src/platform/node/native";
import { NATIVE_MODULE, testDb } from "../db";
import {
  createTestPlatform,
  createUser,
  fakeFetch,
  requestApp,
  subscribeFeed,
  TEST_USER,
} from "../helpers";

/** 記事の一覧のページのカードを見つける（Rust） */
const pageFeed = createPageFeedReader(loadNativeModule(NATIVE_MODULE));

type FeedJson = { id: string; url: string; title: string | null; folderId: string | null };

const RSS = `<?xml version="1.0"?><rss version="2.0"><channel><title>Blog</title>
  <link>https://blog.example/</link><item><title>a</title><link>https://blog.example/a</link></item>
</channel></rss>`;

const HTML = `<!doctype html><html><head>
  <title>Blog</title>
  <link rel="stylesheet" href="/style.css">
  <link rel="alternate" type="application/rss+xml" title="Posts" href="/feed.xml?a=1&amp;b=2">
  <LINK REL="Alternate" TYPE="application/atom+xml" TITLE='Comments' HREF="https://blog.example/comments.atom">
  <link rel="alternate" type="text/html" hreflang="en" href="/en/">
</head><body>hi</body></html>`;

/** ブログのサイトを模した fetch。/ は HTML、/feed.xml は RSS、それ以外は 404 */
function blogSite() {
  return fakeFetch((url) => {
    if (url.pathname === "/")
      return new Response(HTML, { headers: { "content-type": "text/html" } });
    if (url.pathname === "/feed.xml") return new Response(RSS);
    return new Response("not found", { status: 404 });
  });
}

function subscribe(platform: Parameters<typeof requestApp>[0], json: unknown) {
  return requestApp(platform, "/api/v1/feeds", { method: "POST", json });
}

beforeEach(async () => {
  await testDb.exec("DELETE FROM feeds");
  await testDb.exec("DELETE FROM folders");
});

// 偽の時計を使うテストが途中で止まって（上限の時間で）落ちても、後のテストに偽の時計を残さない
afterEach(() => {
  vi.useRealTimers();
});

describe("POST /api/v1/feeds", () => {
  it("フィードの URL なら、取得して確かめてから登録し、取得をキューに積む", async () => {
    const { fetch, calls } = blogSite();
    const { platform, enqueued } = createTestPlatform({ fetch });

    const res = await subscribe(platform, { url: "https://blog.example/feed.xml" });

    expect(res.status).toBe(201);
    const { feed } = (await res.json()) as { feed: FeedJson };
    expect(feed).toMatchObject({
      url: "https://blog.example/feed.xml",
      title: "Blog",
      folderId: null,
    });
    expect(enqueued).toEqual([{ type: "fetch-feed", feedId: feed.id }]);
    expect(calls.map((call) => call.url)).toEqual(["https://blog.example/feed.xml"]);
  });

  it("サイトの URL なら、<link rel=alternate> から最初のフィードを見つけて登録する", async () => {
    const { fetch, calls } = blogSite();
    const { platform } = createTestPlatform({ fetch });

    const res = await subscribe(platform, { url: "https://blog.example/" });

    expect(res.status).toBe(201);
    expect(((await res.json()) as { feed: FeedJson }).feed.url).toBe(
      "https://blog.example/feed.xml?a=1&b=2",
    );
    expect(calls.map((call) => call.url)).toEqual([
      "https://blog.example/",
      "https://blog.example/feed.xml?a=1&b=2",
    ]);
  });

  it("最初の候補が読めなければ、次の候補を試す", async () => {
    const { fetch } = fakeFetch((url) => {
      if (url.pathname === "/")
        return new Response(
          `<link rel="alternate" type="application/rss+xml" href="/broken">
           <link rel="alternate" type="application/rss+xml" href="/feed.xml">`,
        );
      if (url.pathname === "/feed.xml") return new Response(RSS);
      return new Response("<html>not a feed</html>");
    });
    const { platform } = createTestPlatform({ fetch });

    const res = await subscribe(platform, { url: "https://blog.example/" });

    expect(((await res.json()) as { feed: FeedJson }).feed.url).toBe(
      "https://blog.example/feed.xml",
    );
  });

  it("フォルダを指定して購読できる", async () => {
    const { platform } = createTestPlatform({ fetch: blogSite().fetch });
    const folder = (await (
      await requestApp(platform, "/api/v1/folders", { method: "POST", json: { name: "Tech" } })
    ).json()) as { folder: { id: string } };

    const res = await subscribe(platform, {
      url: "https://blog.example/feed.xml",
      folderId: folder.folder.id,
    });

    expect(((await res.json()) as { feed: FeedJson }).feed.folderId).toBe(folder.folder.id);
  });

  it("同じ URL なら、取得せずに既存のフィードを返す", async () => {
    const { fetch, calls } = blogSite();
    const { platform, enqueued } = createTestPlatform({ fetch });
    const first = await (
      await subscribe(platform, { url: "https://blog.example/feed.xml" })
    ).json();
    calls.length = 0;

    // 大文字やフラグメントの違いは、正規化で同じ URL になる
    const res = await subscribe(platform, { url: "HTTPS://BLOG.example/feed.xml#top" });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(first);
    expect(calls).toEqual([]);
    expect(enqueued).toHaveLength(1);
  });

  it("サイトの URL から見つけたフィードをすでに購読していれば、それを返す", async () => {
    const { platform } = createTestPlatform({ fetch: blogSite().fetch });
    await subscribe(platform, { url: "https://blog.example/feed.xml?a=1&b=2" });

    const res = await subscribe(platform, { url: "https://blog.example/" });

    expect(res.status).toBe(200);
  });

  it("フィードが見つからず、一覧のページとして読んでも記事がなければ 422（no_articles）", async () => {
    const { fetch } = fakeFetch(
      () =>
        new Response("<html><head></head><body><p>工事中</p></body></html>", {
          headers: { "content-type": "text/html" },
        }),
    );
    const { platform, enqueued } = createTestPlatform({ fetch, pageFeed });

    const res = await subscribe(platform, { url: "https://nofeed.example/" });

    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ error: { code: "no_articles" } });
    expect(enqueued).toEqual([]);
    const feeds = await testDb
      .prepare("SELECT count(*) AS n FROM feeds WHERE url LIKE 'https://nofeed.example/%'")
      .first<number>("n");
    expect(feeds).toBe(0);
  });

  it("取得できなければ 422（fetch_failed）", async () => {
    const { fetch } = fakeFetch(() => new Response("down", { status: 503 }));
    const { platform } = createTestPlatform({ fetch });

    const res = await subscribe(platform, { url: "https://down.example/feed" });

    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ error: { code: "fetch_failed" } });
  });

  describe("取得先が一時的なエラーを返したら、時間をおいて試せると返す", () => {
    const TEMPORARY = "try again later";
    const url = "https://hnrss.org/newest?q=Claude";

    const errorOf = async (res: Response) =>
      ((await res.json()) as { error: { code: string; message: string } }).error;

    it("502 で失敗したあと、取得先が戻れば同じ URL で購読できる", async () => {
      let status = 502;
      const { fetch, calls } = fakeFetch(() =>
        status === 200
          ? new Response(RSS, { headers: { "content-type": "application/rss+xml" } })
          : new Response("<html><head><title>502 Bad Gateway</title></head></html>", {
              status,
              headers: { "content-type": "text/html" },
            }),
      );
      const { platform, enqueued } = createTestPlatform({ fetch });

      const failed = await subscribe(platform, { url });

      expect(failed.status).toBe(422);
      const error = await errorOf(failed);
      expect(error.code).toBe("fetch_failed");
      expect(error.message).toContain("502");
      expect(error.message).toContain(TEMPORARY);
      // 検索条件はそのまま取りにいく
      expect(calls.map((c) => c.url)).toEqual([url]);
      // 失敗した URL のフィードの行は残らない
      expect(
        await testDb.prepare("SELECT count(*) AS n FROM feeds WHERE url = ?").bind(url).first(),
      ).toEqual({ n: 0 });
      expect(enqueued).toEqual([]);

      status = 200;
      const retried = await subscribe(platform, { url });

      expect(retried.status).toBe(201);
      expect(((await retried.json()) as { feed: FeedJson }).feed).toMatchObject({ url });
    });

    it.each([500, 503, 599, 429])("%i も一時的なエラーとして返す", async (status) => {
      const { fetch } = fakeFetch(() => new Response("error", { status }));
      const { platform } = createTestPlatform({ fetch });

      const res = await subscribe(platform, { url });

      expect(res.status).toBe(422);
      const error = await errorOf(res);
      expect(error.code).toBe("fetch_failed");
      expect(error.message).toContain(String(status));
      expect(error.message).toContain(TEMPORARY);
    });

    it("時間切れも一時的なエラーとして返す", async () => {
      // 15 秒を待たないよう、取得の期限（共通の取得の仕組みのタイマー）の時計だけを進める
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      // 時計を進めるのは、取りにいってから期限で切れるまでだけにする。その前後の実の処理（購読の手続きの準備、
      // 失敗を返すまで）のあいだに時計を進めると、CI が遅いときに期限と関係なく進めた時間が延びる
      let fetchStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        fetchStarted = resolve;
      });
      let aborted = false;
      const { fetch, calls } = fakeFetch(
        (_url, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              aborted = true;
              reject(init.signal?.reason);
            });
            fetchStarted();
          }),
      );
      const { platform } = createTestPlatform({ fetch });

      const pending = Promise.resolve(subscribe(platform, { url }));
      // 取りにいかずに返ったときも待ち続けない（そのときは、下の確かめで落ちる）
      await Promise.race([started, pending]);
      // 期限のタイマーは、取りにいくときに置かれている。切れるまで 1 秒ずつ進め、期限を超えたら落とす
      // （期限のタイマーがなければ、ここで決まった回数で落ちる）
      let waited = 0;
      while (!aborted) {
        expect(waited).toBeLessThan(FETCH_KINDS.feed.timeoutMs);
        await vi.advanceTimersByTimeAsync(1000);
        waited += 1000;
      }
      // 期限より早く切れてもいない
      expect(waited).toBeGreaterThan(FETCH_KINDS.feed.timeoutMs - 1000);
      const res = await pending;

      expect(calls).toHaveLength(1);
      expect(res.status).toBe(422);
      const error = await errorOf(res);
      expect(error.code).toBe("fetch_failed");
      expect(error.message).toContain("timed out");
      expect(error.message).toContain(TEMPORARY);
    });

    it.each([404, 410, 499])("%i は、時間をおいて試せるとは返さない", async (status) => {
      const { fetch } = fakeFetch(() => new Response("error", { status }));
      const { platform } = createTestPlatform({ fetch });

      const res = await subscribe(platform, { url });

      expect(res.status).toBe(422);
      const error = await errorOf(res);
      expect(error.code).toBe("fetch_failed");
      expect(error.message).toBe(`unexpected status ${status}`);
    });

    it("フィードも記事も見つからないときは、時間をおいて試せるとは返さない", async () => {
      const { fetch } = fakeFetch(
        () =>
          new Response("<html><head></head></html>", {
            headers: { "content-type": "text/html" },
          }),
      );
      const { platform } = createTestPlatform({ fetch, pageFeed });

      const res = await subscribe(platform, { url });

      expect(res.status).toBe(422);
      const error = await errorOf(res);
      expect(error.code).toBe("no_articles");
      expect(error.message).not.toContain(TEMPORARY);
    });
  });

  it("ページの <link> が内部のホストを指していても、取得しない", async () => {
    const { fetch, calls } = fakeFetch(
      () =>
        new Response(
          '<link rel="alternate" type="application/rss+xml" href="http://169.254.169.254/feed">',
        ),
    );
    const { platform } = createTestPlatform({ fetch });

    const res = await subscribe(platform, { url: "https://evil.example/" });

    expect(res.status).toBe(422);
    // フィードが見つからないので、同じページを一覧のページとして取り直す（robots.txt を確かめてから）。
    // <link> の内部のホストには取りにいかない
    expect(calls.map((call) => call.url)).toEqual([
      "https://evil.example/",
      "https://evil.example/robots.txt",
      "https://evil.example/",
    ]);
  });

  it.each([
    ["内部のホスト", { url: "http://169.254.169.254/latest/meta-data" }, "url_not_allowed"],
    [
      "存在しないフォルダ",
      { url: "https://blog.example/feed.xml", folderId: "nope" },
      "folder_not_found",
    ],
    ["url がない", {}, "invalid_request"],
    ["url が文字列でない", { url: 1 }, "invalid_request"],
  ])("%s なら 400", async (_label, body, code) => {
    const { platform, enqueued } = createTestPlatform({ fetch: blogSite().fetch });
    const res = await subscribe(platform, body);

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code } });
    expect(enqueued).toEqual([]);
  });
});

describe("GET /api/v1/feeds/discover", () => {
  it("サイトのフィードの候補を返す（購読はしない）", async () => {
    const { platform, enqueued } = createTestPlatform({ fetch: blogSite().fetch });

    const res = await requestApp(platform, "/api/v1/feeds/discover?url=https://blog.example/");

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      candidates: [
        { url: "https://blog.example/feed.xml?a=1&b=2", title: "Posts" },
        { url: "https://blog.example/comments.atom", title: "Comments" },
      ],
    });
    expect(enqueued).toEqual([]);
  });

  it("URL そのものがフィードなら、それだけを返す", async () => {
    const { platform } = createTestPlatform({ fetch: blogSite().fetch });

    const res = await requestApp(
      platform,
      "/api/v1/feeds/discover?url=https://blog.example/feed.xml",
    );

    expect(await res.json()).toEqual({
      candidates: [{ url: "https://blog.example/feed.xml", title: "Blog" }],
    });
  });
});

describe("GET /api/v1/feeds", () => {
  it("購読したフィードを返す", async () => {
    const { platform } = createTestPlatform({ fetch: blogSite().fetch });
    await subscribe(platform, { url: "https://blog.example/feed.xml" });

    const res = await requestApp(platform, "/api/v1/feeds");

    expect(res.status).toBe(200);
    const { items } = (await res.json()) as { items: FeedJson[] };
    expect(items.map((feed) => feed.url)).toEqual(["https://blog.example/feed.xml"]);
  });
});

describe("PATCH ／ DELETE /api/v1/feeds/{id}", () => {
  async function setup() {
    const { platform } = createTestPlatform({ fetch: blogSite().fetch });
    const { feed } = (await (
      await subscribe(platform, { url: "https://blog.example/feed.xml" })
    ).json()) as { feed: FeedJson };
    return { platform, feed };
  }

  it("フォルダに移し、フォルダなしに戻せる", async () => {
    const { platform, feed } = await setup();
    const { folder } = (await (
      await requestApp(platform, "/api/v1/folders", { method: "POST", json: { name: "Tech" } })
    ).json()) as { folder: { id: string } };

    const moved = await requestApp(platform, `/api/v1/feeds/${feed.id}`, {
      method: "PATCH",
      json: { folderId: folder.id },
    });
    expect(((await moved.json()) as { feed: FeedJson }).feed.folderId).toBe(folder.id);

    const back = await requestApp(platform, `/api/v1/feeds/${feed.id}`, {
      method: "PATCH",
      json: { folderId: null },
    });
    expect(((await back.json()) as { feed: FeedJson }).feed.folderId).toBeNull();
  });

  it("表示名だけを変更・解除でき、差分同期でもそのユーザーにだけ届く", async () => {
    const { platform, feed } = await setup();
    const other = await createUser();
    await subscribeFeed(platform, { userId: other.id, url: feed.url });
    const readSync = async (cursor?: string) =>
      (await (
        await requestApp(
          platform,
          cursor ? `/api/v1/sync?cursor=${encodeURIComponent(cursor)}` : "/api/v1/sync",
        )
      ).json()) as {
        cursor: string;
        feeds: unknown[];
      };
    const { cursor } = await readSync();
    const patch = (json: unknown) =>
      requestApp(platform, `/api/v1/feeds/${feed.id}`, { method: "PATCH", json });

    const { folder } = (await (
      await requestApp(platform, "/api/v1/folders", {
        method: "POST",
        json: { name: "Tech" },
      })
    ).json()) as { folder: { id: string } };
    expect((await patch({ folderId: folder.id })).status).toBe(200);
    const changed = await patch({ displayName: "  ニュース  " });
    expect(changed.status).toBe(200);
    expect(await changed.json()).toMatchObject({
      feed: { title: "Blog", displayName: "ニュース", folderId: folder.id },
    });
    const delta = await readSync(cursor);
    expect(delta.feeds).toMatchObject([{ id: feed.id, title: "Blog", displayName: "ニュース" }]);
    const otherFeed = await requestApp(platform, "/api/v1/feeds", { token: other.token });
    expect(await otherFeed.json()).toMatchObject({
      items: [{ id: feed.id, title: "Blog", displayName: null }],
    });

    for (const json of [
      {},
      { displayName: " " },
      { displayName: "あ".repeat(201) },
      {
        folderId: "nope",
        displayName: "無効な変更",
      },
    ]) {
      expect((await patch(json)).status).toBe(400);
    }
    expect((await readSync(delta.cursor)).feeds).toEqual([]);

    const restored = await patch({ displayName: null, folderId: null });
    expect(restored.status).toBe(200);
    expect(await restored.json()).toMatchObject({
      feed: { title: "Blog", displayName: null, folderId: null },
    });
    expect((await readSync(delta.cursor)).feeds).toMatchObject([
      { id: feed.id, displayName: null },
    ]);
  });

  it("存在しないフォルダやフィードなら 400 ／ 404", async () => {
    const { platform, feed } = await setup();

    const noFolder = await requestApp(platform, `/api/v1/feeds/${feed.id}`, {
      method: "PATCH",
      json: { folderId: "nope" },
    });
    expect(noFolder.status).toBe(400);

    const noFeed = await requestApp(platform, "/api/v1/feeds/nope", {
      method: "PATCH",
      json: { folderId: null },
    });
    expect(noFeed.status).toBe(404);
  });

  it("購読をやめると、スターを付けた記事を除いて受信箱から消える。記事そのものは残る", async () => {
    const { platform, feed } = await setup();
    const past = new Date(Date.now() - 1000);
    await insertArticles(
      platform.db,
      ["kept", "gone"].map((id) => ({
        id,
        feedId: feed.id,
        guid: id,
        url: null,
        title: id,
        summary: null,
        author: null,
        publishedAt: past,
        createdAt: past,
      })),
    );
    await deliverNewArticles(platform.db, { feedId: feed.id });
    await requestApp(platform, "/api/v1/articles/kept", {
      method: "PATCH",
      json: { starred: true },
    });

    const res = await requestApp(platform, `/api/v1/feeds/${feed.id}`, { method: "DELETE" });

    expect(res.status).toBe(204);
    const inbox = await testDb
      .prepare("SELECT article_id FROM user_articles WHERE user_id = ? AND feed_id = ?")
      .bind(TEST_USER.id, feed.id)
      .all<{ article_id: string }>();
    expect(inbox.results.map((row) => row.article_id)).toEqual(["kept"]);
    const articles = await testDb
      .prepare("SELECT count(*) AS n FROM articles WHERE feed_id = ?")
      .bind(feed.id)
      .first<{ n: number }>();
    expect(articles?.n).toBe(2);
    expect((await requestApp(platform, "/api/v1/feeds")).status).toBe(200);
    expect(
      (await requestApp(platform, `/api/v1/feeds/${feed.id}`, { method: "DELETE" })).status,
    ).toBe(404);
  });

  it("ないフォルダへ移すと 400 folder_not_found で、購読は変わらない", async () => {
    const { platform, feed } = await setup();

    const res = await requestApp(platform, `/api/v1/feeds/${feed.id}`, {
      method: "PATCH",
      json: { folderId: "nope" },
    });

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: "folder_not_found" } });
    const list = (await (await requestApp(platform, "/api/v1/feeds")).json()) as {
      items: FeedJson[];
    };
    expect(list.items).toMatchObject([{ id: feed.id, folderId: null }]);
  });

  it("自動のタグを付けない設定の購読をやめると、タグの版が上がり、判定し直しの仕事を積む（auto-tagging.md の 9）", async () => {
    const { platform, enqueued } = createTestPlatform({ fetch: blogSite().fetch });
    const { feed } = (await (
      await subscribe(platform, { url: "https://blog.example/feed.xml" })
    ).json()) as { feed: FeedJson };
    // タグを作り（人ごとのタグの版の行ができる）、購読を付けない設定にする
    expect(
      (await requestApp(platform, "/api/v1/tags", { method: "POST", json: { name: "Rust" } }))
        .status,
    ).toBe(201);
    expect(
      (
        await requestApp(platform, `/api/v1/feeds/${feed.id}`, {
          method: "PATCH",
          json: { autoTagging: false },
        })
      ).status,
    ).toBe(200);
    const revision = async () =>
      (await testDb
        .prepare("SELECT revision FROM tag_judging WHERE user_id = ?")
        .bind(TEST_USER.id)
        .first<number>("revision")) ?? 0;
    const before = await revision();
    enqueued.length = 0;

    const res = await requestApp(platform, `/api/v1/feeds/${feed.id}`, { method: "DELETE" });

    expect(res.status).toBe(204);
    expect(await revision()).toBe(before + 1);
    expect(enqueued).toContainEqual({ type: "rejudge-tags", userId: TEST_USER.id });
  });

  it("購読をやめたフィードを、もう一度購読できる", async () => {
    const { platform, feed } = await setup();
    await requestApp(platform, `/api/v1/feeds/${feed.id}`, { method: "DELETE" });

    const res = await subscribe(platform, { url: feed.url });

    expect(res.status).toBe(201);
    expect(((await res.json()) as { feed: FeedJson }).feed.id).toBe(feed.id);
  });
});

describe("フォルダの API", () => {
  async function create(platform: Parameters<typeof requestApp>[0], name: string) {
    return requestApp(platform, "/api/v1/folders", { method: "POST", json: { name } });
  }

  it("作って、名前を変えて、一覧に出る", async () => {
    const { platform } = createTestPlatform();
    const created = await create(platform, "  Tech   News ");
    expect(created.status).toBe(201);
    const { folder } = (await created.json()) as { folder: { id: string; name: string } };
    expect(folder.name).toBe("Tech News");

    const renamed = await requestApp(platform, `/api/v1/folders/${folder.id}`, {
      method: "PATCH",
      json: { name: "技術" },
    });
    expect(renamed.status).toBe(200);

    const list = (await (await requestApp(platform, "/api/v1/folders")).json()) as {
      items: { name: string }[];
    };
    expect(list.items.map((item) => item.name)).toEqual(["技術"]);
  });

  it("同じ名前は 409、空の名前は 400", async () => {
    const { platform } = createTestPlatform();
    await create(platform, "Tech");
    const other = (await (await create(platform, "News")).json()) as { folder: { id: string } };

    expect((await create(platform, "Tech")).status).toBe(409);
    expect(
      (
        await requestApp(platform, `/api/v1/folders/${other.folder.id}`, {
          method: "PATCH",
          json: { name: "Tech" },
        })
      ).status,
    ).toBe(409);
    expect((await create(platform, "   ")).status).toBe(400);
  });

  it("200 文字で切り詰め、切り詰めた位置の直前が空白なら、末尾に空白を残さない", async () => {
    const { platform } = createTestPlatform();
    const nameOf = async (name: string) => {
      const res = await create(platform, name);
      return ((await res.json()) as { folder: { name: string } }).folder.name;
    };

    // 切り詰めた位置の直前が空白
    expect(await nameOf(`${"a".repeat(199)} b`)).toBe("a".repeat(199));
    // 200 文字ちょうどは、そのまま
    expect(await nameOf("b".repeat(200))).toBe("b".repeat(200));
    // 切り詰めた位置が空白でなければ、中の空白は残す
    expect(await nameOf(`${"c".repeat(198)} de`)).toBe(`${"c".repeat(198)} d`);
    // 絵文字を途中で切らずに止めた位置の直前が空白
    expect(await nameOf(`${"e".repeat(198)} 😀`)).toBe("e".repeat(198));

    const list = await requestApp(platform, "/api/v1/folders", { method: "GET" });
    expect(((await list.json()) as { items: { name: string }[] }).items.map((i) => i.name)).toEqual(
      ["a".repeat(199), "b".repeat(200), `${"c".repeat(198)} d`, "e".repeat(198)],
    );
  });

  it("同じ名前への変更（変わらない）は 200", async () => {
    const { platform } = createTestPlatform();
    const { folder } = (await (await create(platform, "Tech")).json()) as {
      folder: { id: string };
    };

    const res = await requestApp(platform, `/api/v1/folders/${folder.id}`, {
      method: "PATCH",
      json: { name: "Tech" },
    });

    expect(res.status).toBe(200);
  });

  describe("クライアントが決めた ID", () => {
    type FolderJson = { id: string; name: string };
    const createWithId = (platform: Parameters<typeof requestApp>[0], json: unknown) =>
      requestApp(platform, "/api/v1/folders", { method: "POST", json });
    const seqOf = async (id: string) =>
      (
        await testDb
          .prepare("SELECT seq FROM folders WHERE id = ?")
          .bind(id)
          .first<{ seq: number }>()
      )?.seq;

    it("その ID で作り、同じ ID で送り直すと、作らずに今のフォルダを 200 で返す", async () => {
      const { platform } = createTestPlatform();
      const id = crypto.randomUUID();

      const created = await createWithId(platform, { id, name: "Tech" });
      expect(created.status).toBe(201);
      expect(((await created.json()) as { folder: FolderJson }).folder).toMatchObject({
        id,
        name: "Tech",
      });
      // ほかの端末で名前を変えたあとに、作った操作が送り直されて届く
      await requestApp(platform, `/api/v1/folders/${id}`, {
        method: "PATCH",
        json: { name: "技術" },
      });
      const seq = await seqOf(id);

      const again = await createWithId(platform, { id, name: "Tech" });

      expect(again.status).toBe(200);
      expect(((await again.json()) as { folder: FolderJson }).folder).toMatchObject({
        id,
        name: "技術",
      });
      expect(await seqOf(id)).toBe(seq);
      const list = (await (await requestApp(platform, "/api/v1/folders")).json()) as {
        items: FolderJson[];
      };
      expect(list.items.map((item) => item.id)).toEqual([id]);
    });

    it("消したフォルダの ID で送り直しても、生き返らせずに 409（folder_id_taken）", async () => {
      const { platform } = createTestPlatform();
      const id = crypto.randomUUID();
      await createWithId(platform, { id, name: "Tech" });
      await requestApp(platform, `/api/v1/folders/${id}`, { method: "DELETE" });

      const again = await createWithId(platform, { id, name: "Tech" });

      expect(again.status).toBe(409);
      expect(await again.json()).toMatchObject({ error: { code: "folder_id_taken" } });
      expect(await (await requestApp(platform, "/api/v1/folders")).json()).toEqual({ items: [] });
    });

    it("同じ名前の別のフォルダがあれば、409（folder_exists）", async () => {
      const { platform } = createTestPlatform();
      await createWithId(platform, { id: crypto.randomUUID(), name: "Tech" });

      const res = await createWithId(platform, { id: crypto.randomUUID(), name: "Tech" });

      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ error: { code: "folder_exists" } });
    });

    it("同じ名前のフォルダを 2 つのリクエストで同時に作っても、1 つだけ残り、もう一方は 409", async () => {
      const { platform } = createTestPlatform();

      const responses = await Promise.all(
        [1, 2].map(() => createWithId(platform, { id: crypto.randomUUID(), name: "Tech" })),
      );

      expect(responses.map((res) => res.status).sort()).toEqual([201, 409]);
      const list = (await (await requestApp(platform, "/api/v1/folders")).json()) as {
        items: FolderJson[];
      };
      expect(list.items.map((item) => item.name)).toEqual(["Tech"]);
    });

    it("ID が小文字の UUID でなければ 400", async () => {
      const { platform } = createTestPlatform();

      for (const id of [
        crypto.randomUUID().toUpperCase(),
        "local-1",
        "",
        `${crypto.randomUUID()}x`,
      ]) {
        expect((await createWithId(platform, { id, name: "Tech" })).status).toBe(400);
      }
      expect(await (await requestApp(platform, "/api/v1/folders")).json()).toEqual({ items: [] });
    });
  });

  it("フォルダを消すと、入っていたフィードはフォルダなしに戻る", async () => {
    const { platform } = createTestPlatform({ fetch: blogSite().fetch });
    const { folder } = (await (await create(platform, "Tech")).json()) as {
      folder: { id: string };
    };
    const { feed } = (await (
      await subscribe(platform, { url: "https://blog.example/feed.xml", folderId: folder.id })
    ).json()) as { feed: FeedJson };

    const res = await requestApp(platform, `/api/v1/folders/${folder.id}`, { method: "DELETE" });

    expect(res.status).toBe(204);
    const feeds = (await (await requestApp(platform, "/api/v1/feeds")).json()) as {
      items: FeedJson[];
    };
    expect(feeds.items.find((item) => item.id === feed.id)?.folderId).toBeNull();
    expect(
      (await requestApp(platform, `/api/v1/folders/${folder.id}`, { method: "DELETE" })).status,
    ).toBe(404);
  });
});
