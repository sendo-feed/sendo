// REST API（src/api/）と MCP（src/mcp/）が、db（src/db/）の書き込みの関数を直に読み込んでいないかを
// 確かめる。書き込みは、機能のモジュール（src/folders/、src/workspaces/ など）を通す（AGENTS.md の
// 「守る規約」、docs/tech-deck.md の「6. ディレクトリ構成」）。
//
//   node scripts/check-db-writes.mjs [--root <ディレクトリ>]
//
// 書き込みの関数かどうかは、名前の一覧を手で持たず、関数の中身から決める。
// - src/db/ の各ファイルの最上位の宣言（関数、定数、クラス）ごとに、コメントを除いた中身に、
//   drizzle の書き込み（.insert(、.update(、.delete(、.run(）、変更番号（nextSeq(）、SQL の
//   書き込み（insert into、replace into、update … set、delete from）があれば、書き込みとする
// - 書き込みの宣言を呼ぶ宣言も書き込みとする（同じファイルの宣言と、src/db/ のほかのファイルから
//   読み込んだもの。決まるまで繰り返す）
// - 型だけの読み込み（import type、{ type X }）は数えない
// - api と mcp と db の中で読み込んだ db の名前の宣言をたどれないとき（読み込みの書き方を拾えないとき）と、
//   db の中でほかの db のファイルをまるごと（import * as）読み込んだときは、書き込みかどうかを
//   決められないので落とす
//
// 読む名前でも書く関数で、api と mcp から直に呼んでよいものは、下の EXCEPTIONS に理由と一緒に書く。
//
// 次のとき落とす。
// - 例外にない書き込みの関数を読み込んだ
// - src/db/ をまるごと（import * as）読み込んだ
//
// CI は、pnpm と依存を入れる前にこれを動かす（docs/decisions/container.md の 12 の、検査の道具の
// 書き方にそろえる）。そのため、読み込むのは Node の組み込みだけにする。
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DB_DIR = "src/db";
const ENTRY_DIRS = ["src/api", "src/mcp"];

/** 読む名前でも書く関数で、api と mcp から直に呼んでよいもの（ファイルと名前から理由へ） */
const EXCEPTIONS = {
  "src/db/tokens.ts#authenticateToken":
    "アクセストークンを確かめる。最後に使った時刻を書き直すが、認証の一部で、機能の書き込みではない",
  "src/db/tokens.ts#touchToken":
    "アクセストークンの最後に使った時刻を書き直す。認証の一部（authenticateToken を、画面が名乗ったユーザーを比べる前後に分けたもの）で、機能の書き込みではない",
  "src/db/sessions.ts#renewSession":
    "ログインのセッションの最後に使った時刻と期限を書き直す。認証の一部で、機能の書き込みではない",
  "src/db/secrets.ts#imageSigner":
    "画像の中継の URL に署名する。鍵がなければ作って置くが、sendo の秘密で、利用者のデータではない",
};

/** 中身にあれば書き込みとする書き方（コメントを除いたあとの文に当てる） */
const WRITE_PATTERNS = [
  /\.(insert|update|delete|run)\s*\(/,
  /\bnextSeq\s*\(/,
  /\binsert\s+(or\s+\w+\s+)?into\b/i,
  /\breplace\s+into\b/i,
  /\bdelete\s+from\b/i,
  /\bupdate\s+(or\s+\w+\s+)?(\$\{[^}]*\}|"[^"]+"|`[^`]+`|\[[^\]]+\]|\w+)\s+set\b/i,
];

const DECLARATION =
  /^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?(?:function\*?|const|let|var|class|abstract\s+class|type|interface|enum)\s+([A-Za-z_$][\w$]*)/;
const TOP_LEVEL =
  /^(?:export|import|function|async|const|let|var|class|abstract|type|interface|enum|declare)\b/;

function parseArgs(argv) {
  const options = { root: fileURLToPath(new URL("../", import.meta.url)) };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--root") options.root = resolve(argv[++i] ?? "");
    else throw new Error(`知らない引数: ${argv[i]}`);
  }
  return options;
}

/**
 * コメントを空白に置き換える（行の数と位置は変えない）。文字列とテンプレートの中身は残す
 * （SQL の書き込みをテンプレートの中から探すため）
 */
function stripComments(text) {
  let out = "";
  let i = 0;
  // テンプレートの ${ } の深さ。テンプレートの中なら -1 を積む
  const stack = [];
  const inTemplate = () => stack.length > 0 && stack[stack.length - 1] === -1;
  while (i < text.length) {
    const c = text[i];
    const next = text[i + 1];
    if (inTemplate()) {
      if (c === "\\") {
        out += c + (next ?? "");
        i += 2;
      } else if (c === "`") {
        stack.pop();
        out += c;
        i += 1;
      } else if (c === "$" && next === "{") {
        stack.push(0);
        out += "${";
        i += 2;
      } else {
        out += c;
        i += 1;
      }
      continue;
    }
    if (c === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") {
        out += " ";
        i += 1;
      }
    } else if (c === "/" && next === "*") {
      out += "  ";
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) {
        out += text[i] === "\n" ? "\n" : " ";
        i += 1;
      }
      out += "  ";
      i += 2;
    } else if (c === '"' || c === "'") {
      out += c;
      i += 1;
      while (i < text.length && text[i] !== c && text[i] !== "\n") {
        if (text[i] === "\\") {
          out += text[i];
          i += 1;
        }
        out += text[i] ?? "";
        i += 1;
      }
      out += text[i] ?? "";
      i += 1;
    } else if (c === "`") {
      stack.push(-1);
      out += c;
      i += 1;
    } else if (c === "{" && stack.length > 0) {
      stack[stack.length - 1] += 1;
      out += c;
      i += 1;
    } else if (c === "}" && stack.length > 0) {
      if (stack[stack.length - 1] === 0) stack.pop();
      else stack[stack.length - 1] -= 1;
      out += c;
      i += 1;
    } else {
      out += c;
      i += 1;
    }
  }
  return out;
}

function listTs(root, dir) {
  const result = [];
  const full = join(root, dir);
  if (!existsSync(full)) return result;
  for (const name of readdirSync(full)) {
    const path = join(full, name);
    if (statSync(path).isDirectory()) result.push(...listTs(root, join(dir, name)));
    else if (/\.[cm]?tsx?$/.test(name) && !name.endsWith(".d.ts")) result.push(join(dir, name));
  }
  return result.sort();
}

/** 読み込み先をリポジトリからの相対の名前にする。src/ のファイルでなければ null */
function resolveSpecifier(root, from, specifier) {
  if (!specifier.startsWith(".")) return null;
  const base = resolve(root, dirname(from), specifier);
  for (const candidate of [
    `${base}.ts`,
    `${base}.tsx`,
    join(base, "index.ts"),
    base.replace(/\.js$/, ".ts"),
  ]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return relative(root, candidate).split("\\").join("/");
    }
  }
  return null;
}

/**
 * 読み込み（と読み込み直し）を拾う。
 * @returns { specifier, names: [{ imported, local }], namespace, typeOnly }[]
 */
function parseImports(code) {
  const result = [];
  const named =
    /\b(import|export)\s+(type\s+)?(?:([A-Za-z_$][\w$]*)\s*,\s*)?\{([^}]*)\}\s*from\s*["']([^"']+)["']/g;
  for (const match of code.matchAll(named)) {
    const typeOnly = match[2] !== undefined;
    const names = [];
    for (const raw of match[4].split(",")) {
      const part = raw.trim();
      if (!part) continue;
      const isType = /^type\s+/.test(part);
      const [imported, local] = part
        .replace(/^type\s+/, "")
        .split(/\s+as\s+/)
        .map((s) => s.trim());
      if (typeOnly || isType) continue;
      names.push({ imported, local: local ?? imported });
    }
    if (match[3]) names.push({ imported: "default", local: match[3] });
    result.push({ kind: match[1], specifier: match[5], names, namespace: false });
  }
  for (const match of code.matchAll(
    /\bimport\s+(type\s+)?(?:[A-Za-z_$][\w$]*\s*,\s*)?\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\s*["']([^"']+)["']/g,
  )) {
    if (match[1]) continue;
    result.push({ kind: "import", specifier: match[3], names: [], namespace: true });
  }
  for (const match of code.matchAll(
    /\bimport\s+(?!type\s)([A-Za-z_$][\w$]*)\s+from\s*["']([^"']+)["']/g,
  )) {
    result.push({
      kind: "import",
      specifier: match[2],
      names: [{ imported: "default", local: match[1] }],
      namespace: false,
    });
  }
  for (const match of code.matchAll(/\bexport\s+\*\s+from\s*["']([^"']+)["']/g)) {
    result.push({ kind: "export-all", specifier: match[1], names: [], namespace: false });
  }
  for (const match of code.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g)) {
    result.push({ kind: "import", specifier: match[1], names: [], namespace: true });
  }
  return result;
}

/**
 * from のない書き出し（export { a as b }、export default a）。書き出す名前から、ファイルの中の名前へ。
 * export default function f と export default class C は、宣言として declarations が拾う
 */
function localExports(code) {
  const result = new Map();
  for (const match of code.matchAll(/\bexport\s+(?:type\s+)?\{([^}]*)\}(?!\s*from)/g)) {
    for (const raw of match[1].split(",")) {
      const part = raw.trim();
      if (!part || /^type\s+/.test(part)) continue;
      const [local, exported] = part.split(/\s+as\s+/).map((s) => s.trim());
      result.set(exported ?? local, local);
    }
  }
  for (const match of code.matchAll(
    /^export\s+default\s+(?!(?:async\s+)?function\b|class\b|abstract\b)([A-Za-z_$][\w$]*)/gm,
  )) {
    result.set("default", match[1]);
  }
  for (const match of code.matchAll(
    /^export\s+default\s+(?:async\s+)?(?:function\*?|class|abstract\s+class)\s+([A-Za-z_$][\w$]*)/gm,
  )) {
    result.set("default", match[1]);
  }
  return result;
}

/** 最上位の宣言ごとに、名前と中身（コメントを除いたもの）に分ける */
function declarations(code) {
  const result = new Map();
  let current = null;
  for (const line of code.split("\n")) {
    if (TOP_LEVEL.test(line)) {
      const match = DECLARATION.exec(line);
      current = match ? { name: match[1], body: "" } : null;
      if (current) {
        // 同じ名前の重ね書き（関数の多重定義）は、中身をつなげる
        const previous = result.get(current.name);
        if (previous) current = previous;
        else result.set(current.name, current);
      }
    }
    if (current) current.body += `${line}\n`;
  }
  return result;
}

/** src/db/ の各ファイルの宣言と、書き込みかどうか */
function analyzeDb(root, errors) {
  const modules = new Map();
  for (const file of listTs(root, DB_DIR)) {
    const code = stripComments(readFileSync(join(root, file), "utf8"));
    const decls = declarations(code);
    const imports = new Map(); // ローカルの名前 → { file, name }
    const reexports = new Map(); // 公開する名前 → { file, name }
    const exportAll = [];
    for (const entry of parseImports(code)) {
      const target = resolveSpecifier(root, file, entry.specifier);
      if (!target?.startsWith(`${DB_DIR}/`)) continue;
      if (entry.kind === "export-all") exportAll.push(target);
      // まるごと読み込むと、どの関数を呼ぶかをたどれない
      if (entry.namespace) {
        errors.push(
          `${file}: ${entry.specifier} をまるごと読み込んでいる。使う名前を書いて読み込む`,
        );
      }
      for (const { imported, local } of entry.names) {
        if (entry.kind === "import") imports.set(local, { file: target, name: imported });
        else reexports.set(local, { file: target, name: imported });
      }
    }
    const writes = new Map();
    for (const [name, decl] of decls) {
      writes.set(
        name,
        WRITE_PATTERNS.some((pattern) => pattern.test(decl.body)),
      );
    }
    modules.set(file, {
      decls,
      imports,
      reexports,
      exportAll,
      writes,
      locals: localExports(code),
    });
  }

  // 公開する名前から、宣言したファイルと名前をたどる
  const lookup = (file, name, seen = new Set()) => {
    const key = `${file}#${name}`;
    if (seen.has(key)) return null;
    seen.add(key);
    const mod = modules.get(file);
    if (!mod) return null;
    const local = mod.locals.get(name);
    if (local !== undefined && local !== name) {
      if (mod.decls.has(local)) return { file, name: local };
      const imported = mod.imports.get(local);
      if (imported) return lookup(imported.file, imported.name, seen);
    }
    if (mod.decls.has(name)) return { file, name };
    const viaImport = local === name ? mod.imports.get(name) : undefined;
    if (viaImport) return lookup(viaImport.file, viaImport.name, seen);
    const re = mod.reexports.get(name);
    if (re) return lookup(re.file, re.name, seen);
    for (const target of mod.exportAll) {
      const found = lookup(target, name, seen);
      if (found) return found;
    }
    return null;
  };

  // db の中の読み込みも、たどれなければ書き込みかどうかを決められないので落とす
  for (const [file, mod] of modules) {
    for (const [local, target] of mod.imports) {
      if (!lookup(target.file, target.name)) {
        errors.push(
          `${file}: ${target.file} の ${target.name}（${local}）の宣言をたどれない。名前を付けて宣言し、名前を書いて読み込む`,
        );
      }
    }
  }

  const isWrite = (ref) => (ref ? (modules.get(ref.file)?.writes.get(ref.name) ?? false) : false);

  // 書き込みを呼ぶ宣言も書き込みにする。変わらなくなるまで繰り返す
  let changed = true;
  while (changed) {
    changed = false;
    for (const [file, mod] of modules) {
      for (const [name, decl] of mod.decls) {
        if (mod.writes.get(name)) continue;
        const identifiers = new Set(decl.body.match(/[A-Za-z_$][\w$]*/g) ?? []);
        identifiers.delete(name);
        for (const id of identifiers) {
          const ref = mod.decls.has(id)
            ? { file, name: id }
            : mod.imports.has(id)
              ? lookup(mod.imports.get(id).file, mod.imports.get(id).name)
              : null;
          if (isWrite(ref)) {
            mod.writes.set(name, true);
            changed = true;
            break;
          }
        }
      }
    }
  }
  return { modules, lookup, isWrite };
}

/** api と mcp が読み込んでいる、db の書き込みの関数（ファイル → 名前の集合）と、ほかの誤り */
function findWriteImports(root, db, errors) {
  const found = new Map();
  for (const dir of ENTRY_DIRS) {
    for (const file of listTs(root, dir)) {
      const code = stripComments(readFileSync(join(root, file), "utf8"));
      for (const entry of parseImports(code)) {
        const target = resolveSpecifier(root, file, entry.specifier);
        if (!target?.startsWith(`${DB_DIR}/`)) continue;
        if (entry.namespace || entry.kind === "export-all") {
          errors.push(
            `${file}: ${entry.specifier} をまるごと読み込んでいる。使う名前を書いて読み込む`,
          );
          continue;
        }
        for (const { imported } of entry.names) {
          const ref = db.lookup(target, imported);
          if (!ref) {
            // たどれない名前は、書き込みかどうかを決められないので落とす
            errors.push(
              `${file}: ${entry.specifier} の ${imported} の宣言をたどれない。宣言したファイルから、名前を書いて読み込む`,
            );
            continue;
          }
          if (!db.isWrite(ref)) continue;
          if (Object.hasOwn(EXCEPTIONS, `${ref.file}#${ref.name}`)) continue;
          if (!found.has(file)) found.set(file, new Set());
          found.get(file).add(imported);
        }
      }
    }
  }
  return found;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const errors = [];

  const db = analyzeDb(options.root, errors);
  for (const key of Object.keys(EXCEPTIONS)) {
    const [file, name] = key.split("#");
    if (!db.modules.get(file)?.decls.has(name)) {
      errors.push(`例外の ${key} が見つからない。名前を変えたなら、例外も直す`);
    }
  }
  const found = findWriteImports(options.root, db, errors);

  for (const [file, names] of found) {
    for (const name of names) {
      errors.push(
        `${file}: db の書き込みの関数 ${name} を直に読み込んでいる。機能のモジュール（src/folders/ など）を通す`,
      );
    }
  }

  if (errors.length > 0) {
    for (const error of errors) console.error(error);
    process.exitCode = 1;
  } else {
    console.log("api と mcp からの db の書き込みの読み込みを確認した");
  }
}

main();
