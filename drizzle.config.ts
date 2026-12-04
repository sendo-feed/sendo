import { defineConfig } from "drizzle-kit";

// マイグレーションの SQL を、スキーマ（src/db/schema.ts）から作る。
// 作った SQL は、起動したときに当てる（src/platform/node/database.ts）。
// スキーマを変えたら pnpm db:generate で作り、一緒にコミットする。作ったマイグレーションは手で直さない
// （CI で、作り直したものとコミットしたものの食い違いを検査している）。
export default defineConfig({
  dialect: "sqlite",
  schema: "./src/db/schema.ts",
  out: "./migrations",
});
