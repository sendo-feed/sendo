/**
 * API の版と、画面が名乗る版の確かめ（docs/decisions/api-version.md）。
 *
 * - 2 つの版は api-versions.ts に置き（決定の 1、7）、OpenAPI の `info.version` と確かめは、そこから読む
 * - checkApiVersion は、アプリ（src/app.ts）のどの処理よりも先に登録する。ヘッダーがなければ確かめずに通し、
 *   合わなければ、本文を読まず、何も書き込まず、何も数えずに 412 で断る（決定の 3）
 * - ヘッダーの名前、誤りのコード、状態コードは、ずっと変えない（決定の 3）
 */
import type { MiddlewareHandler } from "hono";
import { API_VERSION, MIN_CLIENT_API_VERSION } from "./api-versions";
import { errorBody } from "./schemas";

/** 画面が前提の版を名乗るヘッダー */
export const API_VERSION_HEADER = "Sendo-Api-Version";

/** 版の合わないリクエストを断る状態コード */
export const API_VERSION_REJECTED_STATUS = 412;

export const API_VERSION_ERROR_CODES = [
  "client_outdated",
  "server_outdated",
  "invalid_api_version",
] as const;

export type ApiVersionErrorCode = (typeof API_VERSION_ERROR_CODES)[number];

/** 先頭に 0 のない 10 進の正の整数（9 桁まで） */
const VERSION_PATTERN = /^[1-9][0-9]{0,8}$/;

/** 名乗った版を比べる。通すなら null、断るなら誤りのコードを返す */
export function compareApiVersion(value: string): ApiVersionErrorCode | null {
  if (!VERSION_PATTERN.test(value)) return "invalid_api_version";
  const version = Number(value);
  if (version < MIN_CLIENT_API_VERSION) return "client_outdated";
  if (version > API_VERSION) return "server_outdated";
  return null;
}

const MESSAGES: Record<ApiVersionErrorCode, string> = {
  client_outdated: "The client is older than this server accepts. Update the client.",
  server_outdated: "The client is newer than this server. Update the server.",
  invalid_api_version: `The ${API_VERSION_HEADER} header must be a positive integer.`,
};

/** 画面が名乗った版を、どの処理よりも先に比べる */
export const checkApiVersion: MiddlewareHandler = async (c, next) => {
  // 空のヘッダーも「名乗った」ものとして比べる（空は invalid_api_version）
  const value = c.req.raw.headers.get(API_VERSION_HEADER);
  if (value === null) return next();
  const code = compareApiVersion(value);
  if (code === null) return next();
  return c.json(errorBody(code, MESSAGES[code]), API_VERSION_REJECTED_STATUS);
};

type OpenApiDocument = {
  info: { version: string };
  paths?: Record<string, object | undefined> | undefined;
  components?:
    | {
        parameters?: Record<string, unknown> | undefined;
        responses?: Record<string, unknown> | undefined;
      }
    | undefined;
};

type Operation = { parameters?: unknown[]; responses?: Record<string, unknown> };

const OPERATION_METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"];

const PARAMETER_NAME = "SendoApiVersion";
const RESPONSE_NAME = "ApiVersionRejected";

/**
 * OpenAPI の定義に、API の版（info.version。決定の 2）と、版のヘッダーと断る応答（決定の 3）を書き込む。
 * どの操作も、ヘッダーを付ければ同じに比べるので、すべての操作に載せる
 */
export function withApiVersion<D extends OpenApiDocument>(document: D): D {
  document.info.version = String(API_VERSION);
  const components = document.components ?? {};
  document.components = components;
  components.parameters = {
    ...components.parameters,
    [PARAMETER_NAME]: {
      name: API_VERSION_HEADER,
      in: "header",
      required: false,
      description: `画面が前提にする API の版（info.version）。付けると、sendo はどの処理よりも前に比べ、合わなければ ${API_VERSION_REJECTED_STATUS} で断る。付けなければ比べない（docs/decisions/api-version.md の 3）`,
      schema: { type: "string", pattern: VERSION_PATTERN.source, example: String(API_VERSION) },
    },
  };
  components.responses = {
    ...components.responses,
    [RESPONSE_NAME]: {
      description: `${API_VERSION_HEADER} のヘッダーの版が合わないので、何もせずに断った。error.code は、受け入れる最も古い版より古ければ client_outdated、sendo の API の版より新しければ server_outdated、先頭に 0 のない 10 進の正の整数（9 桁まで）でなければ invalid_api_version`,
      content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
    },
  };
  for (const item of Object.values(document.paths ?? {})) {
    for (const method of OPERATION_METHODS) {
      const operation = (item as Record<string, Operation | undefined> | undefined)?.[method];
      if (operation === undefined) continue;
      operation.parameters = [
        ...(operation.parameters ?? []),
        { $ref: `#/components/parameters/${PARAMETER_NAME}` },
      ];
      operation.responses = {
        ...operation.responses,
        [API_VERSION_REJECTED_STATUS]: { $ref: `#/components/responses/${RESPONSE_NAME}` },
      };
    }
  }
  return document;
}
