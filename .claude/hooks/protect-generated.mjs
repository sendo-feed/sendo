// PreToolUse（Edit / Write）：生成物と、もう当たったマイグレーションを手で直させない。
// マイグレーション、OpenAPI の定義、当てたあとの DB のスキーマは、CI が生成し直して食い違いを検査している（README の「コマンド」）
import { spawnSync } from "node:child_process";
import { locate, readInput } from "./lib.mjs";

// main に入ったマイグレーションは、もう当たった DB がある。直しても当たり直さないので、新しいマイグレーションで直す。
// まだ main にないものは通す。トリガーのように drizzle-kit が扱わないものは、
// drizzle-kit generate --custom で作った枠に手で書くため（migrations/0001_seq_floor_triggers.sql など）。
// git がない、main を fetch していないなどで判定できないときは通す（最後は CI のマイグレーションの検査が守る）
function isInMain(root, path) {
  return ["origin/main", "main"].some(
    (ref) => spawnSync("git", ["cat-file", "-e", `${ref}:${path}`], { cwd: root }).status === 0,
  );
}

const rules = [
  {
    test: (path) => path.startsWith("migrations/meta/"),
    reason:
      "migrations/meta/ は pnpm db:generate が作る生成物で、手で直さない（AGENTS.md）。スキーマを直して pnpm db:generate を実行する",
  },
  {
    test: (path, root) => path.startsWith("migrations/") && isInMain(root, path),
    reason:
      "このマイグレーションは main に入っていて、もう当たった DB がある。直しても当たり直さないので、新しいマイグレーションで直す（スキーマなら src/db/schema-*.ts を直して pnpm db:generate、トリガーなら pnpm db:generate --custom で作った枠に書く）",
  },
  {
    test: (path) => path === "spec/openapi.json",
    reason:
      "spec/openapi.json は src/api/ から pnpm openapi:generate で書き出す生成物で、手で直さない（AGENTS.md）。API を直して pnpm openapi:generate を実行する",
  },
  {
    test: (path) => path === "spec/db-schema.sql",
    reason:
      "spec/db-schema.sql はマイグレーションを当てたあとのスキーマを pnpm db:schema で書き出す生成物で、手で直さない（AGENTS.md）。マイグレーションを足して pnpm db:schema を実行する",
  },
];

const location = locate(readInput());
const rule = location && rules.find(({ test }) => test(location.path, location.root));
if (rule) {
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: rule.reason,
      },
    }),
  );
}
