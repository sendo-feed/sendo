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
//   （PATTERNS。「前の版の reader」「古い reader」「古い画面」「古い端末」「古いアプリ」「古いフロントエンド」
//   「版を名乗らない画面」「版のヘッダーを付けない画面」「Sendo-Api-Version を付けない画面」「reader v1」など。
//   英字の大文字と小文字は問わない）があれば落とす。印のない行だけを挙げる
// - 相手を書かずに古い版のために残すことを示す言い回し（「互換のため」「互換を保つため」「後方互換」「legacy」
//   「レガシー」「移行の間だけ」「移行期間」「移行中だけ」など）も、相手を問わずに拾う。相手を書かない
//   言い回しは、古い画面のための分岐の説明と見分けられないので。決定が対象外とした、DB に残った前の版の sendo が取った行の読み方は、
//   「前の版の sendo が取った行は null」のように相手を書き、これらの言い回しを使わない
// - 識別子の一部（legacyKey、legacy-key、readerV2 など）と、行をまたぐ書き方は見ない
// - 「事前の」「直前の」「手前の」の「前の」は、すぐあとに「版」「バージョン」が続くときだけ拾う（「直前の画面」は
//   版の話ではないが、「直前の版の reader」は版の話）。それでも版と関係のない文（「ログインの前の画面」
//   「前の端末で開いた閲覧」「古い端末の購読」など、端末を装置の意味で使う文。「IPv4 互換のアドレス」のように
//   「互換のため」と書かない文は当たらない）に当たったら、言い回しを変える
// - 対象のディレクトリがなければ落とす（名前を変えたら、一覧も直す）
//
// 読み込むのは Node の組み込みだけにする（docs/decisions/container.md の 12）。
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const TARGET_DIRECTORIES = ["src"];

/**
 * 古い版の sendo-reader を指す名前（sendo-reader、reader、リーダー、画面、端末、クライアント、アプリ、フロントエンド、
 * UI）
 */
const CLIENT_JA = "(?:リーダー|画面|端末|クライアント|アプリ(?:ケーション)?|フロント(?:エンド)?)";
const CLIENT = `(?:sendo-reader|reader|${CLIENT_JA}|UI)`;

/** 英語で書いた、古い版の sendo-reader を指す名前 */
const CLIENT_EN = "(?:sendo-reader|reader|client|app|application|front-?end|ui)s?";

const PATTERNS = [
  // 前の版の reader、古い版の reader、古い reader、旧版の画面、この決まりより前の画面、対応する前の reader、
  // 古いバージョンの画面など。受け入れる最も古い画面の版の名前（最も古い画面）は除く
  new RegExp(
    String.raw`(?:(?<![事直手])前の|(?<!最も)古い|旧)(?:(?:版|バージョン)の?)?\s*${CLIENT}|前の(?:版|バージョン)の?\s*${CLIENT}`,
    "i",
  ),
  // 版を名乗らない画面、版を名乗らない古い reader、版のヘッダーを付けない画面、版のヘッダーを送らないアプリなど。
  // 版でないヘッダー（Authorization ヘッダーを付けないクライアントなど）は拾わない
  new RegExp(
    String.raw`(?:版|バージョン|Sendo-Api-Version)(?:の?\s*ヘッダー)?\s*を(?:名乗ら|付け|送ら)(?:ない|ず)\s*(?:古い)?\s*${CLIENT}`,
    "i",
  ),
  // reader v1、画面 v2、v1 の reader、client v3 など（版の番号で古い reader を指す）。名前と版の間に空白のない
  // 英字の識別子（readerV2）と、ほかの語の一部（WebUI v2）は拾わない
  new RegExp(
    String.raw`(?<![A-Za-z])(?:${CLIENT_JA}\s*|${CLIENT_EN}\s+)v\d+|\bv\d+(?:\.\d+)*\s*の\s*${CLIENT}`,
    "i",
  ),
  // old reader、legacy client、previous sendo-reader、older app など
  new RegExp(String.raw`\b(?:old|older|legacy|outdated|previous|prior)\s+${CLIENT_EN}\b`, "i"),
  // 相手を書かずに、古い版のために残すことを示す言い回し（互換のため、後方互換、legacy、移行の間だけなど）。
  // 識別子の一部（legacyKey、LEGACY_KEY、legacy-key、x-legacy。ハイフンでつないだ英語の語も同じに外れる）と、
  // データの移行中は拾わない
  /互換(?:性)?(?:を(?:保つ|残す|維持する))?(?:の)?ため|後方互換|下位互換|\bbackwards?[-\s]?compat/i,
  /(?<![\w.-])legacy(?![\w-]|\.\w)|レガシー/i,
  /移行(?:の(?:間|期間)|期間|中だけ)|\btransition(?:al)?\s+period\b/i,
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
