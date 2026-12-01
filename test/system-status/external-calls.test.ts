import { describe, expect, it, vi } from "vitest";
import {
  countingFetch,
  createExternalCallCounter,
  NO_RESPONSE,
} from "../../src/system-status/external-calls";
import { fakeFetch } from "../helpers";

/*
 * 外のサービスへの要求と失敗の数（docs/decisions/system-status.md の 12 の external-service）。数えることと、
 * 標本に入れた分を引くこと。サービスごとの数え方は、それぞれの呼び出し元のテストで確かめる
 */

const byService = (counter: ReturnType<typeof createExternalCallCounter>) =>
  Object.fromEntries(counter.snapshot().map((row) => [row.service, row]));

describe("外のサービスの数", () => {
  it("要求がなくても全部のサービスを返し、引いたあとに数えた分は残る", () => {
    const counter = createExternalCallCounter();
    expect(counter.snapshot().map((row) => [row.service, row.requests])).toEqual([
      ["claude-api", 0],
      ["discord-api", 0],
      ["web-push", 0],
    ]);
    counter.record("web-push", { failed: true, kind: "500", registrationId: "a" });
    counter.record("web-push", { failed: true, kind: "500", registrationId: "a" });
    counter.record("web-push", { failed: false });
    const taken = counter.snapshot();
    expect(byService(counter)["web-push"]).toEqual({
      service: "web-push",
      requests: 3,
      failures: { "500": 2 },
      failedRegistrations: 1,
    });

    // 標本に入れる前に数えた分（引かない）
    counter.record("web-push", { failed: true, kind: NO_RESPONSE, registrationId: "b" });
    counter.subtract(taken);
    expect(byService(counter)["web-push"]).toEqual({
      service: "web-push",
      requests: 1,
      failures: { [NO_RESPONSE]: 1 },
      failedRegistrations: 1,
    });
    // 同じ登録の失敗が、引いた分のあとにも続けば、その登録は残る
    counter.record("web-push", { failed: true, kind: "500", registrationId: "b" });
    expect(byService(counter)["web-push"]?.failedRegistrations).toBe(1);
  });

  it("countingFetch は、2xx を成功、ほかの応答を状態コード、例外を応答なしとして数え、結果を変えない", async () => {
    const counter = createExternalCallCounter();
    const statuses = [200, 529, 401];
    const upstream = fakeFetch(() => {
      const status = statuses.shift();
      if (status === undefined) throw new TypeError("fetch failed");
      return new Response(null, { status });
    });
    const fetch = countingFetch(upstream.fetch, counter, "claude-api");
    expect((await fetch("https://api.anthropic.com/v1/models")).status).toBe(200);
    expect((await fetch("https://api.anthropic.com/v1/messages")).status).toBe(529);
    expect((await fetch("https://api.anthropic.com/v1/messages")).status).toBe(401);
    await expect(fetch("https://api.anthropic.com/v1/messages")).rejects.toThrow("fetch failed");
    expect(byService(counter)["claude-api"]).toEqual({
      service: "claude-api",
      requests: 4,
      failures: { "529": 1, "401": 1, [NO_RESPONSE]: 1 },
      failedRegistrations: 0,
    });
  });

  it("数えることが失敗しても、要求の結果は変えない", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const counter = createExternalCallCounter();
    vi.spyOn(counter, "record").mockImplementation(() => {
      throw new Error("broken counter");
    });
    const fetch = countingFetch(fakeFetch(() => new Response("ok")).fetch, counter, "claude-api");
    expect(await (await fetch("https://api.anthropic.com/v1/models")).text()).toBe("ok");
  });
});
