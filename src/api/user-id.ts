/**
 * 画面が名乗る手元のユーザーの確かめ（docs/decisions/accounts.md の 6）。
 *
 * - 比べるのは認証のミドルウェア（auth.ts）。クッキーやトークンからユーザーを引いたすぐあと、ほかのどの処理
 *   （状態を変えるリクエストの確かめ、セッションの期限の延長、トークンの最後に使った時刻の書き直し、同時の数の
 *   上限、本文を読むこと）よりも前に比べる。版の確かめ（api-version.ts）は認証より前なので、順は「版 → 認証 →
 *   ユーザー」になる
 * - ヘッダーがなければ比べずに通す（API トークンのクライアント、ヘッダーを付けない画面）。値が認証したユーザーの
 *   ID と同じでなければ（空や ID の形でない値も）、何も書き込まず、何も数えずに 409 で断る
 * - 認証を通らない入口（ログイン、ログアウト、同期の通知や管理者の知らせの WebSocket、MCP、OAuth の認可
 *   サーバー）では比べない。ログインしていないリクエストは、ヘッダーがあっても先に 401 で断る
 * - ヘッダーの名前、誤りのコード、状態コードは、ずっと変えない
 */
import type { Context } from "hono";
import { errorBody } from "./schemas";

/** 画面が手元のユーザーの ID を名乗るヘッダー */
export const USER_ID_HEADER = "Sendo-User-Id";

/** 名乗ったユーザーと認証したユーザーが違うリクエストを断る状態コードと、誤りのコード */
export const USER_MISMATCH_STATUS = 409;
export const USER_MISMATCH_CODE = "user_mismatch";

/** 名乗ったユーザーが、認証したユーザーと違うか。名乗っていなければ false */
export function isUserMismatch(c: Context, userId: string): boolean {
  // 空のヘッダーも「名乗った」ものとして比べる（空は違う ID）
  const value = c.req.raw.headers.get(USER_ID_HEADER);
  return value !== null && value !== userId;
}

export function userMismatch(c: Context) {
  return c.json(
    errorBody(
      USER_MISMATCH_CODE,
      `The ${USER_ID_HEADER} header does not match the signed-in user.`,
    ),
    USER_MISMATCH_STATUS,
  );
}

type OpenApiDocument = {
  paths?: Record<string, object | undefined> | undefined;
  components?:
    | {
        parameters?: Record<string, unknown> | undefined;
        responses?: Record<string, unknown> | undefined;
      }
    | undefined;
};

type Response = { description?: string } & Record<string, unknown>;
type Operation = { parameters?: unknown[]; responses?: Record<string, Response | undefined> };

const PARAMETER_NAME = "SendoUserId";
const RESPONSE_NAME = "UserMismatch";
const RESPONSE_DESCRIPTION = `${USER_ID_HEADER} のヘッダーの ID が、認証したユーザーの ID と違う（空や ID の形でない値も含む）ので、何もせずに断った（${USER_MISMATCH_CODE}）`;

/** 操作を見分ける鍵（小文字のメソッドと、OpenAPI の形のパス） */
export function operationKey(method: string, path: string): string {
  return `${method.toLowerCase()} ${path}`;
}

/**
 * OpenAPI の定義に、名乗るヘッダーと断る応答を書き込む。載せるのは、認証のミドルウェアを通る操作（operations）
 * だけにする。ほかの 409 を持つ操作は、その応答の説明に足す（OpenAPI では 1 つの状態コードに応答は 1 つ）
 */
export function withUserIdCheck<D extends OpenApiDocument>(
  document: D,
  operations: ReadonlySet<string>,
): D {
  const components = document.components ?? {};
  document.components = components;
  components.parameters = {
    ...components.parameters,
    [PARAMETER_NAME]: {
      name: USER_ID_HEADER,
      in: "header",
      required: false,
      description: `画面の手元のユーザーの ID（GET /me の id）。付けると、sendo は認証のすぐあと、ほかのどの処理よりも前に、認証したユーザーと比べ、違えば ${USER_MISMATCH_STATUS}（${USER_MISMATCH_CODE}）で断る。付けなければ比べない（docs/decisions/accounts.md の 6）`,
      schema: { type: "string" },
    },
  };
  components.responses = {
    ...components.responses,
    [RESPONSE_NAME]: {
      description: RESPONSE_DESCRIPTION,
      content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
    },
  };
  for (const [path, item] of Object.entries(document.paths ?? {})) {
    for (const [method, value] of Object.entries(item ?? {})) {
      if (!operations.has(operationKey(method, path))) continue;
      const operation = value as Operation;
      operation.parameters = [
        ...(operation.parameters ?? []),
        { $ref: `#/components/parameters/${PARAMETER_NAME}` },
      ];
      const responses = operation.responses ?? {};
      operation.responses = responses;
      const existing = responses[USER_MISMATCH_STATUS];
      responses[USER_MISMATCH_STATUS] =
        existing === undefined
          ? { $ref: `#/components/responses/${RESPONSE_NAME}` }
          : {
              ...existing,
              description: `${existing.description ?? ""}。または、${RESPONSE_DESCRIPTION}`,
            };
    }
  }
  return document;
}
