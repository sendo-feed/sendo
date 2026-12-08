import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const repository = fileURLToPath(new URL("../../", import.meta.url));
const script = join(repository, "scripts/check-timing-tests.mjs");
const LIST = "test/timing-tests.json";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

/** このリポジトリの test/ を写したディレクトリで、change を当ててから検査を流す */
function checkChange(change: (root: string) => void) {
  const root = mkdtempSync(join(tmpdir(), "check-timing-tests-"));
  directories.push(root);
  cpSync(join(repository, "test"), join(root, "test"), { recursive: true });
  change(root);
  const result = spawnSync(process.execPath, [script, "--root", root], { encoding: "utf8" });
  return { status: result.status, stderr: result.stderr };
}

function edit(root: string, file: string, replace: (text: string) => string) {
  const path = join(root, file);
  const before = readFileSync(path, "utf8");
  const after = replace(before);
  // 置き換えが当たらないまま通ると、確かめたいことを確かめないので、変わったことを確かめる
  expect(after).not.toBe(before);
  writeFileSync(path, after);
}

const readList = (root: string): string[] => JSON.parse(readFileSync(join(root, LIST), "utf8"));
const writeList = (root: string, list: unknown) =>
  writeFileSync(join(root, LIST), `${JSON.stringify(list, null, 2)}\n`);

/** 並べない組に入れていないファイル（一覧になく、timingTest を使わない） */
const PLAIN = "test/fetcher/robots.test.ts";
/** 並べない組のファイル */
const GROUPED = "test/fetcher/parse-feed.test.ts";

/** ファイルの終わりに、ふつうの it でテストを足す */
const appendTest = (body: string) => (text: string) =>
  `${text}
describe("足したテスト", () => {
  it("足したテスト", async () => {
${body}
  });
});
`;

describe("速さを確かめるテストの組の検査", () => {
  it("今のリポジトリは通る", () => {
    const result = spawnSync(process.execPath, [script, "--root", repository], {
      encoding: "utf8",
    });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("写しを変えなければ通る", () => {
    expect(checkChange(() => {}).status).toBe(0);
  });

  it.each([
    [
      "performance.now() との差を expect の中で比べる",
      `    const started = performance.now();
    await Promise.resolve();
    expect(performance.now() - started).toBeLessThan(500);`,
    ],
    [
      "Date.now() との差を、名前に入れてから比べる（toBeLessThanOrEqual、複数の行）",
      `    const started = Date.now();
    await Promise.resolve();
    const elapsed = Date.now() - started;
    expect(
      elapsed,
    ).toBeLessThanOrEqual(10_000);`,
    ],
    [
      "測った時間を配列に積み、p95 を比べる",
      `    const times: number[] = [];
    const started = performance.now();
    times.push(performance.now() - started);
    expect(times[Math.ceil(times.length * 0.95) - 1]).toBeLessThan(2_000);`,
    ],
    [
      "終わりの時刻を名前に入れてから、始まりとの差を比べる",
      `    const started = Date.now();
    const finished = Date.now();
    expect(finished - started).toBeLessThan(1000);`,
    ],
    [
      "経過を足し込んでから比べる",
      `    let total = 0;
    const s = performance.now();
    total += performance.now() - s;
    expect(total).toBeLessThan(1000);`,
    ],
    [
      "包んだ経過を積んでから比べる",
      `    const times: number[] = [];
    const s = performance.now();
    times.push(Math.round(performance.now() - s));
    expect(Math.max(...times)).toBeLessThan(1000);`,
    ],
    [
      "経過の名前から、上限と比べる値を作る（タイマーの中の遅れ）",
      `    let maxLag = 0;
    let last = performance.now();
    const now = performance.now();
    maxLag = Math.max(maxLag, now - last - 10);
    last = now;
    expect(maxLag).toBeLessThan(100);`,
    ],
    [
      "真偽で比べる",
      `    const s = Date.now();
    expect(Date.now() - s < 1000).toBe(true);`,
    ],
    [
      "向きを逆にして、上限の側を expect に入れる",
      `    const s = Date.now();
    expect(1000).toBeGreaterThan(Date.now() - s);`,
    ],
    [
      "正規表現のリテラルの中の引用符のあと（ファイルの後ろの部分）で比べる",
      `    expect("a'b").toMatch(/'/);
    expect("(").toMatch(/\\(/);
    const s = Date.now();
    expect(Date.now() - s).toBeLessThan(1000);`,
    ],
    [
      "入れ子のテンプレートと、HTML の閉じタグのあとで比べる",
      `    const items = ["a"];
    const html = \`<ul>\${items.map((x) => \`<li>\${x}</li>\`).join("")}</ul>\`;
    expect(html).toContain("<li>");
    const s = Date.now();
    expect(Date.now() - s).toBeLessThan(100);`,
    ],
    [
      "TypeScript の null でない印のあとの割り算のあとで比べる",
      `    const m = new Map([["k", 4]]);
    const x = m.get("k")! / 2;
    const q = "/";
    expect(x + q.length).toBe(3);
    const s = Date.now();
    expect(Date.now() - s).toBeLessThan(100);`,
    ],
    [
      "型の注釈を付けた始まりの時刻から引いて比べる",
      `    const started: number = performance.now();
    expect(performance.now() - started).toBeLessThan(100);`,
    ],
    [
      "オブジェクトの欄に入れた経過を比べる",
      `    const started = Date.now();
    const timed = { ms: Date.now() - started };
    expect(timed.ms).toBeLessThan(1_000);`,
    ],
  ])("並べない組の外で、%sと落ちる", (_, body) => {
    const result = checkChange((root) => edit(root, PLAIN, appendTest(body)));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${PLAIN}:`);
    expect(result.stderr).toContain("実の時間を上限と比べている");
  });

  it("並べない組のファイルでも、timingTest の外（ふつうの it）で比べると落ちる", () => {
    const result = checkChange((root) =>
      edit(
        root,
        GROUPED,
        appendTest(`    const started = performance.now();
    expect(performance.now() - started).toBeLessThan(500);`),
      ),
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${GROUPED}:`);
  });

  it("並べない組のファイルの timingTest の中（each、オプションの引数を含む）なら通る", () => {
    const result = checkChange((root) =>
      edit(
        root,
        GROUPED,
        (text) => `${text}
describe("足したテスト", () => {
  timingTest("足したテスト", { timeout: 1_000 }, async () => {
    const started = performance.now();
    expect(performance.now() - started).toBeLessThan(500);
  });
  timingTest.each([1, 2])("足したテスト %i", (n) => {
    const started = Date.now();
    expect(Date.now() - started).toBeLessThan(500 * n);
  });
});
`,
      ),
    );
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("timingDescribe の中の関数で比べても通る", () => {
    const result = checkChange((root) =>
      edit(
        root,
        GROUPED,
        (text) => `${text}
timingDescribe("足したまとまり", () => {
  function expectFast(ms: number) {
    expect(ms).toBeLessThan(500);
  }
  it("足したテスト", () => {
    const started = Date.now();
    const ms = Date.now() - started;
    expectFast(ms);
  });
});
`,
      ),
    );
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("上限ではなく下限（toBeGreaterThan、真偽の >=）と比べるのは、速さの上限でないので通る", () => {
    const result = checkChange((root) =>
      edit(
        root,
        PLAIN,
        appendTest(`    const started = Date.now();
    expect(Date.now() - started).toBeGreaterThanOrEqual(0);
    expect(Date.now() - started >= 0).toBe(true);`),
      ),
    );
    expect(result.status).toBe(0);
  });

  it("偽の時計の長さは、印を書けば通り、印がなければ落ちる", () => {
    const body = (mark: string) => `    const started = Date.now();
    const elapsed = Date.now() - started;
${mark}    expect(elapsed).toBeLessThan(31_000);`;
    const marked = checkChange((root) =>
      edit(root, PLAIN, appendTest(body("    // check-timing-tests: 実の時間でない\n"))),
    );
    expect(marked.status).toBe(0);
    expect(checkChange((root) => edit(root, PLAIN, appendTest(body("")))).status).toBe(1);
  });

  it("割り算は正規表現と読まない（割った経過を比べると落ちる）", () => {
    const result = checkChange((root) =>
      edit(
        root,
        PLAIN,
        appendTest(`    const s = Date.now();
    const seconds = (Date.now() - s) / 1000 / 2;
    expect(seconds).toBeLessThan(1);`),
      ),
    );
    expect(result.status).toBe(1);
  });

  it("一覧に test/ の *.test.ts でないファイルを書くと落ちる", () => {
    const result = checkChange((root) => writeList(root, [...readList(root), "test/timing.ts"]));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${LIST} の test/timing.ts がない`);
  });

  it("コメントと文字列の中の expect は数えない", () => {
    const result = checkChange((root) =>
      edit(
        root,
        PLAIN,
        appendTest(`    // expect(performance.now() - started).toBeLessThan(500);
    const text = "expect(Date.now() - started).toBeLessThan(500)";
    expect(text).toContain("(");`),
      ),
    );
    expect(result.status).toBe(0);
  });

  it("timingTest を使うファイルが一覧にないと落ちる（どの組でも流れない）", () => {
    const result = checkChange((root) =>
      writeList(
        root,
        readList(root).filter((file) => file !== GROUPED),
      ),
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${GROUPED} は timingTest か timingDescribe を使うが`);
  });

  it("一覧のファイルが timingTest も timingDescribe も使わないと落ちる", () => {
    const result = checkChange((root) => writeList(root, [...readList(root), PLAIN]));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      `${LIST} の ${PLAIN} は timingTest も timingDescribe も使っていない`,
    );
  });

  it("一覧のファイルがないと落ちる", () => {
    const result = checkChange((root) =>
      writeList(root, [...readList(root), "test/fetcher/gone.test.ts"]),
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      `${LIST} の test/fetcher/gone.test.ts がない（test/ の *.test.ts のファイルを書く）`,
    );
  });

  it.each([
    ["文字列の配列でない", { files: [] }, "ファイルの名前（文字列）の配列にする"],
    ["同じファイルが 2 回ある", [GROUPED, GROUPED], "同じファイルが 2 回ある"],
  ])("一覧の形が違う（%s）と落ちる", (_, list, message) => {
    const result = checkChange((root) => writeList(root, list));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
  });
});
