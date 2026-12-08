import { configDefaults, defineConfig } from "vitest/config";
import { TEST_TIMEOUT_MS } from "./test/timeouts.ts";
import TIMING_TEST_FILES from "./test/timing-tests.json" with { type: "json" };

export default defineConfig({
  test: {
    environment: "node",
    // テストファイルごとに、一時ディレクトリの SQLite を開いて閉じる（test/db.ts）
    setupFiles: ["./test/setup.ts"],
    // 上限は、すべてのテストで既定の 5 秒から延ばす。ファイルを並べて流すと、負荷で単独のときの 5 倍を超えて
    // 延びることがあるため（理由と、実の時間を待つテストの上限は test/timeouts.ts）
    testTimeout: TEST_TIMEOUT_MS,
    hookTimeout: TEST_TIMEOUT_MS,
    // 速さを確かめるテスト（timingTest、timingDescribe）は、ほかのテストと並べずに、ほかのテストのあとに
    // 流す（test/timing.ts）
    projects: [
      {
        extends: true,
        test: {
          name: "default",
          include: ["test/**/*.test.ts"],
          exclude: configDefaults.exclude,
          provide: { timingGroup: false },
        },
      },
      {
        extends: true,
        test: {
          name: "timing",
          include: TIMING_TEST_FILES,
          provide: { timingGroup: true },
          // timingTest と timingDescribe は only で、ほかのテストを飛ばす。only を許すのはこの組だけにする
          // （default の組では、CI で only が残っていると落ちる）
          allowOnly: true,
          fileParallelism: false,
          sequence: { groupOrder: 1 },
        },
      },
    ],
  },
});
