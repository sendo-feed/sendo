/**
 * sendo の 2 つの版（docs/decisions/api-version.md の 1、7）。置くのはここだけにし、OpenAPI の info.version と、
 * 画面が名乗る版の確かめ（api-version.ts）は、ここから読む。設定できる値の一覧には載せない。
 *
 * - API_VERSION：`spec/openapi.json` を変えたら 1 つ上げる（決定の 4。scripts/check-api-version.mjs が CI で
 *   止める）。形を変えずに意味を変えたときも上げる（決定の 5。CI では見つけられない）
 * - MIN_CLIENT_API_VERSION：API_VERSION より大きくしない。上げるのは次のとき（決定の 6）
 *   （check-old-reader: 版の確かめ）古い画面が頼る形や意味を変えるときと、同期する表を足すとき。古い画面のための
 *   分岐は足さない。変えたら spec/sync-tables.json を今の一覧と版に書き直す（同期する表を足したのに
 *   表を足した API の版まで上げていないと、scripts/check-sync-tables-version.mjs が止める）
 *
 * 版だけを別のファイルにしているのは、テストで版を差し替えて（vi.mock）、本番と同じ入口から確かめるため。
 */

/** sendo の API の形と意味の版 */
export const API_VERSION = 4;

/** 受け入れる最も古い画面の版 */
export const MIN_CLIENT_API_VERSION = 1;
