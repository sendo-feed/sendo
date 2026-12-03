import { describe, expect, it } from "vitest";
import { youtubeVideoId, youtubeWatchUrl } from "../../src/fetcher/youtube";

/*
 * YouTube の動画の URL の見分け方（docs/decisions/content.md の 23）
 */

const ID = "xm6jNMSFT7g";

describe("動画の URL（docs/decisions/content.md の 23）", () => {
  it.each([
    `https://www.youtube.com/watch?v=${ID}`,
    `https://youtube.com/watch?v=${ID}`,
    `https://m.youtube.com/watch?v=${ID}`,
    `https://WWW.YouTube.com/watch?v=${ID}`,
    `https://www.youtube.com/watch?feature=share&v=${ID}&v=aaaaaaaaaaa`,
    `https://www.youtube.com/watch?v=${ID}&list=PLxxxxxxxxxxxxxxxx&t=42s#comments`,
    `https://www.youtube.com/shorts/${ID}`,
    `https://www.youtube.com/live/${ID}?si=abc`,
    `https://www.youtube.com/embed/${ID}?start=10`,
    `https://youtu.be/${ID}`,
    `https://youtu.be/${ID}?t=5`,
    `https://youtube-nocookie.com/embed/${ID}`,
    `https://www.youtube-nocookie.com/embed/${ID}`,
  ])("%s は動画の URL で、ID を返す", (url) => {
    expect(youtubeVideoId(url)).toBe(ID);
  });

  it("ID は英数字と _ と - のちょうど 11 文字", () => {
    expect(youtubeVideoId("https://youtu.be/a-b_C1d2E3f")).toBe("a-b_C1d2E3f");
    expect(youtubeVideoId("https://youtu.be/abcdefghij")).toBeNull();
    expect(youtubeVideoId("https://youtu.be/abcdefghijkl")).toBeNull();
    expect(youtubeVideoId("https://www.youtube.com/watch?v=abcdefghij")).toBeNull();
    expect(youtubeVideoId("https://www.youtube.com/watch?v=abcdefghij!")).toBeNull();
  });

  it.each([
    [`http://www.youtube.com/watch?v=${ID}`, "http"],
    [`http://youtu.be/${ID}`, "http"],
    ["https://www.youtube.com/playlist?list=PLxxxxxxxxxxxxxxxx", "再生リスト"],
    ["https://www.youtube.com/watch?list=PLxxxxxxxxxxxxxxxx", "ID のない再生リスト"],
    ["https://www.youtube.com/embed/videoseries?list=PLxxxxxxxxxxxxxxxx", "再生リストの埋め込み"],
    ["https://youtube.com/embed/videoseries", "再生リストの埋め込み"],
    [
      "https://www.youtube.com/embed/live_stream?channel=UCxxxxxxxxxxxxxxxxxxxxxx",
      "チャンネルのライブの埋め込み",
    ],
    [
      "https://youtube-nocookie.com/embed/live_stream?channel=UCxxxxxxxxxxxxxxxxxxxxxx",
      "チャンネルのライブの埋め込み",
    ],
    [
      "https://www.youtube-nocookie.com/embed/videoseries?list=PLxxxxxxxxxxxxxxxx",
      "再生リストの埋め込み",
    ],
    [`https://www.youtube.com/shorts/${ID}/`, "ID のあとの /"],
    [`https://youtu.be/${ID}/x`, "ID のあとのパス"],
    [`https://www.youtube.com/watch/?v=${ID}`, "/watch/"],
    [`https://www.youtube.com/v/${ID}`, "ほかのパス"],
    [`https://www.youtube.com/@channel`, "チャンネル"],
    [`https://youtube-nocookie.com/watch?v=${ID}`, "nocookie の watch"],
    [`https://music.youtube.com/watch?v=${ID}`, "ほかのホスト"],
    [`https://www.youtube.com.example/watch?v=${ID}`, "ほかのホスト"],
    [`https://example.com/watch?v=${ID}`, "ほかのホスト"],
    [`https://www.youtube.com:443/watch?v=${ID}`, "ポート"],
    [`https://www.youtube.com:8443/watch?v=${ID}`, "ポート"],
    [`https://user:pass@www.youtube.com/watch?v=${ID}`, "認証情報"],
    [`/watch?v=${ID}`, "相対の URL"],
  ])("%s（%s）は動画の URL でない", (url) => {
    expect(youtubeVideoId(url)).toBeNull();
  });

  it("/embed/videoseries と /embed/live_stream は、5 つのホストのどれでも、パスがちょうど一致すれば動画の URL でない", () => {
    const hosts = [
      "youtube.com",
      "www.youtube.com",
      "m.youtube.com",
      "youtube-nocookie.com",
      "www.youtube-nocookie.com",
    ];
    for (const host of hosts) {
      for (const path of ["/embed/videoseries", "/embed/live_stream"]) {
        expect(
          youtubeVideoId(`https://${host}${path}?list=PLxxxxxxxxxxxxxxxx`),
          host + path,
        ).toBeNull();
      }
    }
    // パスの大文字と小文字は区別する（決定の 23）。ちょうど一致しない形は、ID の形で見る
    expect(youtubeVideoId("https://www.youtube.com/embed/VIDEOSERIES")).toBe("VIDEOSERIES");
    expect(youtubeVideoId("https://www.youtube.com/embed/videoseries/")).toBeNull();
  });

  it("URL がなければ null", () => {
    expect(youtubeVideoId(null)).toBeNull();
    expect(youtubeVideoId("")).toBeNull();
  });

  it("そろえた URL は https://www.youtube.com/watch?v=<ID>", () => {
    expect(youtubeWatchUrl(ID)).toBe(`https://www.youtube.com/watch?v=${ID}`);
  });
});
