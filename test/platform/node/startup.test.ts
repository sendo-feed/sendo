import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, NATIVE_MODULE } from "../../db";

const MAIN = fileURLToPath(new URL("../../../src/platform/node/main.ts", import.meta.url));
const TSX = fileURLToPath(new URL("../../../node_modules/tsx/dist/cli.mjs", import.meta.url));

/** 入口（main.ts）を、本番と同じく別のプロセスで起動する */
function start(env: Record<string, string>) {
  return spawnSync(process.execPath, [TSX, MAIN], {
    env: {
      PATH: process.env.PATH ?? "",
      MIGRATIONS_DIR,
      NATIVE_MODULE,
      PORT: "18787",
      HOST: "127.0.0.1",
      ...env,
    },
    encoding: "utf8",
    timeout: 60_000,
  });
}

describe("起動のときの設定できる数の値（docs/decisions/container.md の 11）", () => {
  it("形が正しくない値があれば、全部をログに出し、マイグレーションを当てる前に止まる", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "sendo-startup-"));
    try {
      const result = start({
        DATA_DIR: directory,
        FETCH_INTERVAL_MINUTES: "5",
        STORAGE_LIMIT_MIB: "50G",
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("FETCH_INTERVAL_MINUTES must be an integer from 10 to 10080");
      expect(result.stderr).toContain("STORAGE_LIMIT_MIB must be an integer from 16 to 16777216");
      // DB のファイルを作らない（マイグレーションの前に止まる）
      expect(existsSync(path.join(directory, "sendo.db"))).toBe(false);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
