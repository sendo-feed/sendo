import { createGrant, deleteGrant } from "../db/oauth";
import type { OAuthServerConfig, Platform } from "../platform";
import { type AuthorizationRequest, authorizationResponseUrl } from "./authorize";

/*
 * OAuth の許可の書き込みの手続き（REST API の書き込みの入口。docs/tech-deck.md の「6. ディレクトリ
 * 構成」。許可の決まりは docs/decisions/mcp.md の 4、7）。
 *
 * 許可の画面で利用者が選んだ結果から、許可を作ってクライアントへ戻る先を作ることと、出した許可を
 * 取り消すことを持つ。認可のリクエストの確かめは authorize.ts、セッションでなければ断ることと誤りの
 * 返し方は入口（api/oauth.ts）が受け持つ。
 *
 * db の書き込みの関数を、名前だけ付け替えて書き出さない（scripts/check-db-writes.mjs をすり抜けるだけになる）。
 */

/**
 * 許可の画面の結果を受ける。許可なら、許可を作って認可コードを出し、拒否なら何も書かない。
 * 時刻は platform.now() を使う。request は、受けたその場で parseAuthorizationRequest で確かめたもの。
 * @returns クライアントへ戻る先（許可なら認可コード、拒否なら access_denied と、state と iss を付けたもの）
 */
export async function decideAuthorization(
  platform: Platform,
  config: OAuthServerConfig,
  input: { userId: string; request: AuthorizationRequest; approved: boolean },
): Promise<string> {
  const { request } = input;
  if (!input.approved) {
    return authorizationResponseUrl(request.redirectUri, config, {
      error: "access_denied",
      error_description: "the user denied the request",
      state: request.state,
    });
  }
  const { code } = await createGrant(platform.db, {
    userId: input.userId,
    clientId: request.client.id,
    clientName: request.client.name,
    scopes: request.scopes,
    resource: request.resource,
    redirectUri: request.redirectUri,
    codeChallenge: request.codeChallenge,
    now: platform.now(),
  });
  return authorizationResponseUrl(request.redirectUri, config, { code, state: request.state });
}

/**
 * 出した許可を取り消す。その人のものだけを消す。その許可のコードとトークンも消え、すぐに使えなくなる。
 * @returns 消したか。その人の許可になければ false
 */
export function revokeUserGrant(
  platform: Platform,
  input: { userId: string; id: string },
): Promise<boolean> {
  return deleteGrant(platform.db, input);
}
