import { describe, expect, it } from "vitest";
import {
  speakerdeckPlayerId,
  speakerdeckPlayerUrl,
  speakerdeckSlidePageUrl,
} from "../../src/fetcher/speakerdeck";

const ID = "0ad3af9f92b446c99a7a2f63a69e3907";
const OLD_ID = "4f8e2a9c1b7d3e5f6a0b1c2d";

describe("speakerdeckPlayerId", () => {
  it("プレイヤーの URL なら ID を返す。クエリとハッシュは見ない", () => {
    for (const url of [
      `https://speakerdeck.com/player/${ID}`,
      `https://speakerdeck.com/player/${ID}?slide=3`,
      `https://speakerdeck.com/player/${ID}#slide=2`,
      `https://SPEAKERDECK.com/player/${ID}`,
    ]) {
      expect(speakerdeckPlayerId(url), url).toBe(ID);
    }
    expect(speakerdeckPlayerId(`https://speakerdeck.com/player/${OLD_ID}`)).toBe(OLD_ID);
  });

  it("形の合わない URL は null。既定のポートを書いた URL も、絶対の URL にする前の文字では null", () => {
    for (const url of [
      undefined,
      null,
      "",
      `/player/${ID}`,
      `//speakerdeck.com/player/${ID}`,
      `http://speakerdeck.com/player/${ID}`,
      `https://speakerdeck.com/player/${ID.toUpperCase()}`,
      `https://speakerdeck.com/player/${ID}a`,
      `https://speakerdeck.com/player/${OLD_ID.slice(1)}`,
      `https://speakerdeck.com/player/${ID}/`,
      `https://speakerdeck.com/example_user/example-slide`,
      `https://www.speakerdeck.com/player/${ID}`,
      `https://speakerdeck.com:443/player/${ID}`,
      `https://speakerdeck.com:/player/${ID}`,
      `https://user:pass@speakerdeck.com/player/${ID}`,
    ]) {
      expect(speakerdeckPlayerId(url), String(url)).toBeNull();
    }
  });

  it("そろえた URL は、もう一度見分けると同じ ID になる", () => {
    expect(speakerdeckPlayerUrl(ID)).toBe(`https://speakerdeck.com/player/${ID}`);
    expect(speakerdeckPlayerId(speakerdeckPlayerUrl(ID))).toBe(ID);
  });
});

describe("speakerdeckSlidePageUrl", () => {
  const PAGE = "https://speakerdeck.com/tascript/jmap-is-game-changer";

  it("スライドのページの URL なら、クエリとハッシュを落とした URL を返す。ホストの大文字は区別しない", () => {
    for (const url of [
      PAGE,
      `${PAGE}?slide=41`,
      `${PAGE}#top`,
      `${PAGE}?slide=41#top`,
      "https://SpeakerDeck.com/tascript/jmap-is-game-changer",
    ]) {
      expect(speakerdeckSlidePageUrl(url), url).toBe(PAGE);
    }
  });

  it("パスがちょうど 2 段でないもの、https でないもの、ほかのホスト、認証情報やポートのあるものは null", () => {
    for (const url of [
      "https://speakerdeck.com/tascript",
      "https://speakerdeck.com/tascript/",
      `${PAGE}/`,
      `${PAGE}/stats`,
      "https://speakerdeck.com//jmap-is-game-changer",
      "https://speakerdeck.com/",
      "http://speakerdeck.com/tascript/jmap-is-game-changer",
      "https://www.speakerdeck.com/tascript/jmap-is-game-changer",
      "https://user@speakerdeck.com/tascript/jmap-is-game-changer",
      "https://speakerdeck.com:443/tascript/jmap-is-game-changer",
      "https://speakerdeck.com:8443/tascript/jmap-is-game-changer",
      "/tascript/jmap-is-game-changer",
      "",
      null,
    ]) {
      expect(speakerdeckSlidePageUrl(url), String(url)).toBeNull();
    }
  });
});
