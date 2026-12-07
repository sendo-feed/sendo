import { defineConfig } from "vitest/config";
import { TEST_TIMEOUT_MS } from "./test/timeouts.ts";

export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    // テストファイルごとに、一時ディレクトリの SQLite を開いて閉じる（test/db.ts）
    setupFiles: ["./test/setup.ts"],
    // 上限は、すべてのテストで既定の 5 秒から延ばす。ファイルを並べて流すと、負荷で単独のときの 5 倍を超えて
    // 延びることがあるため（理由と、実の時間を待つテストの上限は test/timeouts.ts）
    testTimeout: TEST_TIMEOUT_MS,
    hookTimeout: TEST_TIMEOUT_MS,
  },
});
