/**
 * sendo の 2 つの版（docs/decisions/api-version.md の 1、7）。置くのはここだけにし、OpenAPI の info.version と、
 * 画面が名乗る版の確かめ（api-version.ts）は、ここから読む。設定できる値の一覧には載せない。
 *
 * - API_VERSION：`spec/openapi.json` を変えたら 1 つ上げる（決定の 4。scripts/check-api-version.mjs が CI で
 *   止める）。形を変えずに意味を変えたときも上げる（決定の 5。CI では見つけられない）
 * - MIN_CLIENT_API_VERSION：古い画面との互換を消すときにだけ上げる（決定の 6）。API_VERSION より大きくしない
 *
 * 版だけを別のファイルにしているのは、テストで版を差し替えて（vi.mock）、本番と同じ入口から確かめるため。
 */

/** sendo の API の形と意味の版 */
export const API_VERSION = 1;

/** 受け入れる最も古い画面の版 */
export const MIN_CLIENT_API_VERSION = 1;
