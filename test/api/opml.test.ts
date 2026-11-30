import { beforeEach, describe, expect, it } from "vitest";
import { runJob } from "../../src/jobs";
import { readOpml } from "../../src/opml";
import { createSqliteJobQueue } from "../../src/platform/node/job-queue";
import { defaultConfigValues } from "../../src/platform/resolve-config-values";
import { testDatabase, testDb } from "../db";
import { FEEDLY_OPML } from "../fixtures/opml";
import { createTestPlatform, requestApp, statementHook } from "../helpers";

type Json = Record<string, unknown>;

function postOpml(platform: Parameters<typeof requestApp>[0], body: string, headers = {}) {
  return requestApp(platform, "/api/v1/opml", {
    method: "POST",
    body,
    headers: { "content-type": "text/x-opml", ...headers },
  });
}

describe("OPML の API", () => {
  beforeEach(async () => {
    await testDb.exec("DELETE FROM feeds");
    await testDb.exec("DELETE FROM folders");
  });

  it("インポートを受け付け、ジョブを実行すると購読とフォルダが揃い、書き出せる", async () => {
    const { platform, enqueued } = createTestPlatform();

    const res = await postOpml(platform, FEEDLY_OPML);

    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({
      accepted: 4,
      skippedCount: 3,
      skipped: [
        { url: "https://example.com/feed.xml", reason: "duplicate" },
        { url: "http://169.254.169.254/latest", reason: "url_not_allowed" },
        { url: "javascript:alert(1)", reason: "url_not_allowed" },
      ],
    });

    const groups = await requestApp(platform, "/api/v1/workspaces");
    const { items } = (await groups.json()) as { items: { id: string; isDefault: boolean }[] };
    const workspace = items.find((item) => item.isDefault);
    if (!workspace) throw new Error("default is missing");
    const created = await requestApp(platform, "/api/v1/workspaces", {
      method: "POST",
      json: { name: "Personal" },
    });
    const { workspace: personal } = (await created.json()) as { workspace: { id: string } };
    const hook = statementHook(/^\s*insert into "subscriptions"/i, async () => {
      const switched = await requestApp(platform, `/api/v1/workspaces/${personal.id}`, {
        method: "PATCH",
        json: { isDefault: true },
      });
      expect(switched.status).toBe(200);
    });

    // キューに積まれたインポートのジョブを実行する（取得のジョブは外部に出るので実行しない）
    for (const job of [...enqueued]) {
      if (job.type === "import-feeds") await runJob({ ...platform, db: hook.db }, job);
    }
    expect(hook.fired()).toBe(true);

    const folders = (await (await requestApp(platform, "/api/v1/folders")).json()) as {
      items: { id: string; name: string }[];
    };
    expect(folders.items.map((folder) => folder.name)).toEqual(["Tech", "セキュリティ"]);

    const feeds = (await (await requestApp(platform, "/api/v1/feeds")).json()) as {
      items: {
        id: string;
        url: string;
        folderId: string | null;
        workspaceId: string | null;
        subscriptionId: string;
      }[];
    };
    expect(feeds.items).toHaveLength(4);
    expect(feeds.items.map((feed) => feed.workspaceId)).toEqual(Array(4).fill(personal.id));
    const tech = folders.items.find((folder) => folder.name === "Tech")?.id;
    expect(
      feeds.items.find((feed) => feed.url === "https://blog.cloudflare.com/rss/"),
    ).toMatchObject({ folderId: tech });

    const assigned = feeds.items.find((feed) => feed.url === "https://blog.cloudflare.com/rss/");
    if (!assigned) throw new Error("subscription missing");
    const move = await requestApp(platform, `/api/v1/feeds/${assigned.id}`, {
      method: "PATCH",
      json: { subscriptionId: assigned.subscriptionId, workspaceId: workspace.id, folderId: null },
    });
    expect(move.status).toBe(200);
    const retained = feeds.items.find((feed) => feed.url === "https://example.com/feed.xml");
    if (!retained) throw new Error("second subscription missing");
    const folderResult = await requestApp(platform, "/api/v1/folders", {
      method: "POST",
      json: { name: "Reading" },
    });
    const { folder } = (await folderResult.json()) as { folder: { id: string } };
    expect(
      (
        await requestApp(platform, `/api/v1/feeds/${retained.id}`, {
          method: "PATCH",
          json: { folderId: folder.id },
        })
      ).status,
    ).toBe(200);

    const start = enqueued.length;
    expect((await postOpml(platform, FEEDLY_OPML)).status).toBe(202);
    const retries = enqueued.slice(start).filter((job) => job.type === "import-feeds");
    expect(retries.length).toBeGreaterThan(0);
    for (const job of retries) await runJob(platform, job);
    const after = (await (await requestApp(platform, "/api/v1/feeds")).json()) as typeof feeds;
    expect(after.items).toHaveLength(4);
    expect(after.items.find((feed) => feed.id === assigned.id)).toMatchObject({
      workspaceId: workspace.id,
      folderId: tech,
      subscriptionId: assigned.subscriptionId,
    });

    expect(after.items.find((feed) => feed.id === retained.id)).toMatchObject({
      folderId: folder.id,
      workspaceId: personal.id,
    });

    const exported = await requestApp(platform, "/api/v1/opml");
    expect(exported.status).toBe(200);
    expect(exported.headers.get("content-type")).toContain("text/x-opml");
    expect(exported.headers.get("content-disposition")).toContain("attachment");
    const entries = readOpml(await exported.text()).entries;
    expect(entries.map((entry) => entry.url).sort()).toEqual(
      feeds.items.map((feed) => feed.url).sort(),
    );
    expect(entries).toEqual(
      expect.arrayContaining([
        { url: "https://blog.cloudflare.com/rss/", folder: "Tech" },
        { url: "https://jvndb.jvn.jp/ja/rss/jvndb_new.rdf", folder: "セキュリティ" },
        { url: "https://top.example/atom.xml", folder: null },
        { url: retained.url, folder: "Reading" },
      ]),
    );
  });

  it("フィードが多ければ、インポートのジョブを小分けにして積む", async () => {
    const { platform, enqueued } = createTestPlatform();
    const outlines = Array.from(
      { length: 60 },
      (_, i) => `<outline text="f" xmlUrl="https://f${i}.example/feed"/>`,
    ).join("");

    await postOpml(platform, `<opml version="2.0"><body>${outlines}</body></opml>`);

    const sizes = enqueued.map((job) => (job.type === "import-feeds" ? job.feeds.length : 0));
    expect(sizes).toEqual([10, 10, 10, 10, 10, 10]);
  });

  it("1 つの仕事に入れる数（OPML_IMPORT_PER_JOB_COUNT）の両端（1 と 50）で、その数ずつに分ける", async () => {
    const outlines = Array.from(
      { length: 60 },
      (_, i) => `<outline text="f" xmlUrl="https://f${i}.example/feed"/>`,
    ).join("");
    for (const [size, expected] of [
      [1, Array(60).fill(1)],
      [50, [50, 10]],
    ] as const) {
      const { platform, enqueued } = createTestPlatform({
        configValues: defaultConfigValues({ opmlImportPerJobCount: size }),
      });
      await postOpml(platform, `<opml version="2.0"><body>${outlines}</body></opml>`);
      const sizes = enqueued.map((job) => (job.type === "import-feeds" ? job.feeds.length : 0));
      expect(sizes, `${size}`).toEqual(expected);
    }
  });

  it("数を下げて起動し直しても、前に積んだ大きい仕事は検証を通り、中身の全部を取り込む", async () => {
    const outlines = Array.from(
      { length: 50 },
      (_, i) => `<outline text="f" xmlUrl="https://big${i}.example/feed"/>`,
    ).join("");
    // 本番と同じく、ジョブの表に積み、表から取り出して検証してから動かす
    const queue = createSqliteJobQueue(testDatabase.db);
    await testDb.exec("DELETE FROM job_queue");
    const before = createTestPlatform({
      jobs: queue,
      configValues: defaultConfigValues({ opmlImportPerJobCount: 50 }),
    });
    await postOpml(before.platform, `<opml version="2.0"><body>${outlines}</body></opml>`);

    const after = createTestPlatform({
      configValues: defaultConfigValues({ opmlImportPerJobCount: 1 }),
    });
    const ran: string[] = [];
    await queue.runDue(async (job) => {
      ran.push(job.type);
      await runJob(after.platform, job);
    });
    expect(ran).toEqual(["import-feeds"]);

    const res = await requestApp(after.platform, "/api/v1/opml");
    const exported = readOpml(await res.text()).entries.map((entry) => entry.url);
    expect(exported.filter((url) => url.startsWith("https://big"))).toHaveLength(50);
  });

  it("OPML でなければ 400", async () => {
    const { platform, enqueued } = createTestPlatform();
    const res = await postOpml(platform, "<html>nope</html>");

    expect(res.status).toBe(400);
    expect(((await res.json()) as Json).error).toMatchObject({ code: "invalid_opml" });
    expect(enqueued).toEqual([]);
  });

  it("大きすぎれば 413", async () => {
    const { platform } = createTestPlatform();
    const res = await postOpml(platform, "x".repeat(2 * 1024 * 1024 + 1));

    expect(res.status).toBe(413);
  });

  it("認証がなければ、インポートも書き出しもできない", async () => {
    const { platform } = createTestPlatform();

    expect(
      (await requestApp(platform, "/api/v1/opml", { method: "POST", body: "x", token: null }))
        .status,
    ).toBe(401);
    expect((await requestApp(platform, "/api/v1/opml", { token: null })).status).toBe(401);
  });
});
