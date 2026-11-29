// PreToolUse（Edit / Write）：生成物を手で直させない。
// マイグレーションと OpenAPI の定義は、CI が生成し直して食い違いを検査している（AGENTS.md の「開発コマンド」）
import { locate, readInput } from "./lib.mjs";

const generated = [
  {
    test: (path) => path.startsWith("migrations/"),
    reason:
      "migrations/ は src/db/schema.ts から pnpm db:generate で作る生成物で、手で直さない（AGENTS.md）。スキーマを直して pnpm db:generate を実行する",
  },
  {
    test: (path) => path === "spec/openapi.json",
    reason:
      "spec/openapi.json は src/api/ から pnpm openapi:generate で書き出す生成物で、手で直さない（AGENTS.md）。API を直して pnpm openapi:generate を実行する",
  },
];

const location = locate(readInput());
const rule = location && generated.find(({ test }) => test(location.path));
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
