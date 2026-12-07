import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { listFolders, MAX_FOLDER_NAME_LENGTH } from "../db/folders";
import { createFolder, deleteFolder, renameFolder } from "../folders/folders";
import type { Platform } from "../platform";
import type { AuthVariables } from "./auth";
import { defaultHook } from "./hook";
import { ErrorSchema, errorBody, FolderSchema, toFolderResponse } from "./schemas";

const IdParamSchema = z.object({
  id: z
    .string()
    .min(1)
    .max(64)
    .openapi({ param: { name: "id", in: "path" } }),
});

const FolderNameSchema = z
  .string()
  .max(MAX_FOLDER_NAME_LENGTH * 2)
  .openapi({ description: `前後の空白を除き、${MAX_FOLDER_NAME_LENGTH} 文字までに切り詰める` });

const FolderBodySchema = z.object({ name: FolderNameSchema }).openapi("FolderRequest");

const CreateFolderBodySchema = z
  .object({
    name: FolderNameSchema,
    id: z
      .string()
      .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
      .optional()
      .openapi({
        description:
          "クライアントが決めた ID（小文字の UUID）。省けば Sendo が決める。" +
          "同じ ID で送り直すと、作らずに今のフォルダを返す（オフラインで作ったフォルダを、" +
          "ID を付け替えずに送れる）",
      }),
  })
  .openapi("CreateFolderRequest");

const error = (description: string) => ({
  description,
  content: { "application/json": { schema: ErrorSchema } },
});

const folderResponse = (description: string) => ({
  description,
  content: { "application/json": { schema: z.object({ folder: FolderSchema }) } },
});

const listRoute = createRoute({
  method: "get",
  path: "/folders",
  summary: "フォルダの一覧",
  responses: {
    200: {
      description: "フォルダ（名前の順）",
      content: { "application/json": { schema: z.object({ items: z.array(FolderSchema) }) } },
    },
  },
});

const createFolderRoute = createRoute({
  method: "post",
  path: "/folders",
  summary: "フォルダを作る",
  request: {
    body: { required: true, content: { "application/json": { schema: CreateFolderBodySchema } } },
  },
  responses: {
    200: folderResponse("同じ ID のフォルダがもうある（送り直し）。作らずに、今のフォルダを返す"),
    201: folderResponse("作った"),
    400: error("名前が空か、ID が小文字の UUID でない"),
    409: error(
      "同じ名前の別のフォルダがある（folder_exists）か、その ID は使えない（folder_id_taken：" +
        "消したフォルダか、ほかの人のフォルダが使っている）",
    ),
  },
});

const renameRoute = createRoute({
  method: "patch",
  path: "/folders/{id}",
  summary: "フォルダの名前を変える",
  request: {
    params: IdParamSchema,
    body: { required: true, content: { "application/json": { schema: FolderBodySchema } } },
  },
  responses: {
    200: folderResponse("変えた"),
    400: error("名前が空"),
    404: error("フォルダがない"),
    409: error("同じ名前のフォルダがある"),
  },
});

const deleteRoute = createRoute({
  method: "delete",
  path: "/folders/{id}",
  summary: "フォルダを消す",
  description: "入っていたフィードは消さず、フォルダなしに戻す。",
  request: { params: IdParamSchema },
  responses: {
    204: { description: "消した" },
    404: error("フォルダがない"),
  },
});

export function foldersApi(platform: Platform) {
  const { db } = platform;
  return new OpenAPIHono<{ Variables: AuthVariables }>({ defaultHook })
    .openapi(listRoute, async (c) => {
      const folders = await listFolders(db, c.get("user").id);
      return c.json({ items: folders.map(toFolderResponse) }, 200);
    })
    .openapi(createFolderRoute, async (c) => {
      const body = c.req.valid("json");
      const result = await createFolder(platform, {
        userId: c.get("user").id,
        id: body.id ?? crypto.randomUUID(),
        name: body.name,
      });
      if (result === "empty_name") return c.json(errorBody("invalid_request", "name: empty"), 400);
      if (result === "name_taken") {
        return c.json(errorBody("folder_exists", "a folder with this name exists"), 409);
      }
      if (result === "id_taken") {
        return c.json(errorBody("folder_id_taken", "this folder id cannot be used"), 409);
      }
      return c.json({ folder: toFolderResponse(result.folder) }, result.created ? 201 : 200);
    })
    .openapi(renameRoute, async (c) => {
      const { id } = c.req.valid("param");
      const result = await renameFolder(platform, {
        userId: c.get("user").id,
        id,
        name: c.req.valid("json").name,
      });
      if (result === "empty_name") return c.json(errorBody("invalid_request", "name: empty"), 400);
      if (result === "not_found") {
        return c.json(errorBody("not_found", "folder does not exist"), 404);
      }
      if (result === "name_taken") {
        return c.json(errorBody("folder_exists", "a folder with this name exists"), 409);
      }
      return c.json({ folder: toFolderResponse(result.folder) }, 200);
    })
    .openapi(deleteRoute, async (c) => {
      const { id } = c.req.valid("param");
      if (!(await deleteFolder(platform, { userId: c.get("user").id, id }))) {
        return c.json(errorBody("not_found", "folder does not exist"), 404);
      }
      return c.body(null, 204);
    });
}
