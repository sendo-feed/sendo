import { DrizzleQueryError } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { errorKind } from "../../src/lib/error-kind";

describe("失敗の種類（docs/decisions/system-status.md の 1）", () => {
  it("例外の code を使い、なければ原因の code、それもなければ例外の名前を使う", () => {
    expect(errorKind(Object.assign(new Error("busy"), { code: "SQLITE_BUSY" }))).toBe(
      "SQLITE_BUSY",
    );
    expect(
      errorKind(
        new TypeError("fetch failed", {
          cause: Object.assign(new Error(), { code: "ECONNRESET" }),
        }),
      ),
    ).toBe("ECONNRESET");
    expect(errorKind(new RangeError("out of range"))).toBe("RangeError");
  });

  it("文の失敗は、包んだ例外ではなく原因の code を使い、文へ渡した値は使わない", () => {
    const cause = Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
    const wrapped = new DrizzleQueryError("insert into t values (?)", ["secret"], cause);
    expect(errorKind(wrapped)).toBe("SQLITE_BUSY");
  });

  it("メッセージは使わない", () => {
    expect(errorKind(new Error("https://example.com/private?token=secret"))).toBe("Error");
  });

  it("1〜64 文字の英数字と _・-・. だけを残し、それ以外は切り詰めずに unknown にする", () => {
    const withCode = (code: unknown) => Object.assign(new Error(), { code });
    expect(errorKind(withCode("a".repeat(64)))).toBe("a".repeat(64));
    expect(errorKind(withCode("a".repeat(65)))).toBe("unknown");
    expect(errorKind(withCode(""))).toBe("unknown");
    expect(errorKind(withCode("has space"))).toBe("unknown");
    expect(errorKind(withCode("ERR.v1_x-2"))).toBe("ERR.v1_x-2");
    // 文字列でない code は使わず、名前に進む
    expect(errorKind(withCode(5))).toBe("Error");
  });

  it("code も名前も持たない値（文字列を投げたときなど）は unknown", () => {
    expect(errorKind("boom")).toBe("unknown");
    expect(errorKind(undefined)).toBe("unknown");
    expect(errorKind(null)).toBe("unknown");
    expect(errorKind({ message: "no name" })).toBe("unknown");
  });
});
