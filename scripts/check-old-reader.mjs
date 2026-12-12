// アプリ本体（src/）に、古い版の sendo-reader のための分岐が戻っていないかを確かめる。
//
//   node scripts/check-old-reader.mjs [--root <ディレクトリ>]
//
// 決まり（docs/decisions/api-version.md の 6）：
// - sendo は、古い版の sendo-reader のための形と分岐を、版を答える口（決定の 2）と版の確かめ（決定の 3）のほかに
//   持たない。古い画面が頼る形や意味を変えるときは、分岐を足さずに、受け入れる最も古い画面の版を上げる
// - 分岐には、その理由を書いたコメントや説明が付くので、古い版の sendo-reader を指す言い回しで見つける
//   （sendo-reader の scripts/check-old-sendo.mjs と同じ形）
// - 次のものは、この決まりに当たらず、残してよい
//   - 版を答える口と版の確かめの処理と説明。その行か、すぐ前の行に、印のコメント「check-old-reader: 版の確かめ」
//     を付けると通す
//   - DB に残った、前の版の sendo が取った行の読み方（「前の版の sendo が取った標本」など）。reader を指さないので、
//     言い回しに当たらない
//   - 受け入れる最も古い画面の版（MIN_CLIENT_API_VERSION）の名前。「最も古い画面」は言い回しに当たらない
//
// 確かめ方：
// - 対象のディレクトリ（TARGET_DIRECTORIES）の中のすべてのファイルの行に、古い版の sendo-reader を指す言い回し
//   （PATTERNS。「前の版の reader」「古い reader」「古い画面」「古い端末」「版を名乗らない画面」など。reader の
//   大文字と小文字は問わない）があれば落とす。印のない行だけを挙げる
// - 「事前の」「直前の」「手前の」の「前の」は、すぐあとに「版」「バージョン」が続くときだけ拾う（「直前の画面」は
//   版の話ではないが、「直前の版の reader」は版の話）。それでも版と関係のない文（「ログインの前の画面」
//   「前の端末で開いた閲覧」「古い端末の購読」など、端末を装置の意味で使う文）に当たったら、言い回しを変える
// - 対象のディレクトリがなければ落とす（名前を変えたら、一覧も直す）
//
// 読み込むのは Node の組み込みだけにする（docs/decisions/container.md の 12）。
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const TARGET_DIRECTORIES = ["src"];

/** 古い版の sendo-reader を指す名前（sendo-reader、reader、リーダー、画面、端末、クライアント、UI） */
const CLIENT = "(?:sendo-reader|reader|リーダー|画面|端末|クライアント|UI)";

const PATTERNS = [
  // 前の版の reader、古い版の reader、古い reader、旧版の画面、この決まりより前の画面、対応する前の reader、
  // 古いバージョンの画面など。受け入れる最も古い画面の版の名前（最も古い画面）は除く
  new RegExp(
    String.raw`(?:(?<![事直手])前の|(?<!最も)古い|旧)(?:(?:版|バージョン)の?)?\s*${CLIENT}|前の(?:版|バージョン)の?\s*${CLIENT}`,
    "i",
  ),
  // 版を名乗らない画面、版を名乗らない古い reader など
  new RegExp(String.raw`版を名乗らない\s*(?:古い)?\s*${CLIENT}`, "i"),
  // old reader、legacy client、previous sendo-reader など
  /\b(?:old|older|legacy|outdated|previous|prior)\s+(?:sendo-)?(?:reader|client|ui)s?\b/i,
];

const MARKER = "check-old-reader: 版の確かめ";

function parseArgs(argv) {
  const options = { root: fileURLToPath(new URL("../", import.meta.url)) };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--root") options.root = resolve(argv[++i] ?? "");
    else throw new Error(`知らない引数: ${argv[i]}`);
  }
  return options;
}

/** ディレクトリの中のすべてのファイル（名前の順） */
function sourceFiles(directory) {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...sourceFiles(path));
    else if (entry.isFile()) files.push(path);
  }
  return files.sort();
}

function check(root) {
  const problems = [];
  for (const directory of TARGET_DIRECTORIES) {
    const path = join(root, directory);
    if (!existsSync(path)) {
      problems.push(
        `${directory}: 対象のディレクトリがない（名前を変えたら、TARGET_DIRECTORIES も直す）`,
      );
      continue;
    }
    for (const source of sourceFiles(path)) {
      const file = relative(root, source).split("\\").join("/");
      const lines = readFileSync(source, "utf8").split("\n");
      lines.forEach((line, i) => {
        if (!PATTERNS.some((pattern) => pattern.test(line))) return;
        if (line.includes(MARKER) || (lines[i - 1] ?? "").includes(MARKER)) return;
        problems.push(`${file}:${i + 1}: 古い sendo-reader のための言い回し：${line.trim()}`);
      });
    }
  }
  return problems;
}

const { root } = parseArgs(process.argv.slice(2));
const problems = check(root);
if (problems.length > 0) {
  for (const problem of problems) console.error(problem);
  console.error(
    "\n古い版の sendo-reader のための分岐は持たない（docs/decisions/api-version.md の 6）。版を答える口と版の確かめの" +
      `記述なら、その行かすぐ前の行に「${MARKER}」のコメントを付ける`,
  );
  process.exit(1);
}
