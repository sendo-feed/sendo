import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import type { Platform } from "../platform";
import { isAdmin } from "./admin";
import type { AuthVariables } from "./auth";
import { defaultHook } from "./hook";

const UserSchema = z
  .object({
    id: z.string(),
    email: z.string().openapi({ example: "you@example.com" }),
  })
  .openapi("User");

const meRoute = createRoute({
  method: "get",
  path: "/me",
  summary: "認証しているユーザー",
  description: "ブラウザでは、ログインしているかを確かめるのに使う（していなければ 401）。",
  responses: {
    200: {
      description: "ユーザー",
      content: {
        "application/json": {
          schema: z.object({
            user: UserSchema,
            isAdmin: z.boolean().openapi({
              description:
                "管理者か（メールが ADMIN_EMAILS にある。docs/decisions/system-status.md の 5）。reader は、これで System の画面を出すかを決める",
            }),
          }),
        },
      },
    },
  },
});

export function meApi(platform: Platform) {
  return new OpenAPIHono<{ Variables: AuthVariables }>({ defaultHook }).openapi(meRoute, (c) => {
    const user = c.get("user");
    return c.json(
      { user: { id: user.id, email: user.email }, isAdmin: isAdmin(platform.auth, user) },
      200,
    );
  });
}
