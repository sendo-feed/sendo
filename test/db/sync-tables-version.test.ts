import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { MIN_CLIENT_API_VERSION } from "../../src/api/api-versions";
import { syncTableSpecs } from "../../src/db/sync-tables";

/*
 * 同期する表と、受け入れる最も古い画面の版の記録（spec/sync-tables.json）が、今の宣言の一覧
 * （src/db/sync-tables.ts）と MIN_CLIENT_API_VERSION に合っているか（#824）。
 *
 * 表を足すか、版を変えたら、記録を書き直さないと落ちる。書き直した記録を、比べる相手（main）の記録と比べて、
 * 表を足したのに版を上げていない変更を止めるのは scripts/check-sync-tables-version.mjs（記録を同じ変更の中で
 * 書き直しても、比べる相手は書き直せないため）。ここでは、記録が古いまま残らないことだけを確かめる
 */

const record = JSON.parse(
  readFileSync(fileURLToPath(new URL("../../spec/sync-tables.json", import.meta.url)), "utf8"),
) as unknown;

describe("同期する表と、受け入れる最も古い画面の版の記録（#824）", () => {
  it("記録が、今の宣言の一覧と MIN_CLIENT_API_VERSION に合っている", () => {
    const now = {
      minClientApiVersion: MIN_CLIENT_API_VERSION,
      tables: syncTableSpecs.map((spec) => spec.name),
    };
    expect(
      record,
      "spec/sync-tables.json を今の一覧と版に書き直す。表を足したなら、MIN_CLIENT_API_VERSION を API_VERSION と同じ値に上げてから書き直す（scripts/check-sync-tables-version.mjs）",
    ).toEqual(now);
  });
});
