import { z } from "zod";
import { readLimited } from "../lib/read-limited";

/**
 * Discord のエラーコードで、チャンネル・サーバー・利用者ごとの権限や存在の問題と分かる応答か。プロキシや
 * 一時的な遮断（エラーコードのない 403 ／ 404）とは区別する。購読と権限の確認（client.ts）と、外のサービスの
 * 失敗の数え方（docs/decisions/system-status.md の 12 の external-service）が同じものを使う
 */
export function isDiscordAccessDeniedCode(
  status: number | undefined,
  discordCode: number | undefined,
): boolean {
  return (
    (status === 403 && (discordCode === 50001 || discordCode === 50013)) ||
    (status === 404 &&
      (discordCode === 10003 ||
        discordCode === 10004 ||
        discordCode === 10007 ||
        discordCode === 10013))
  );
}

/** Discord のエラーの応答の本文から、エラーコードを読む（4KB まで）。読めなければ undefined */
export async function readDiscordErrorCode(res: Response): Promise<number | undefined> {
  try {
    const bytes = await readLimited(res.body, res.headers.get("content-length"), 4096);
    const payload = z.object({ code: z.number() });
    return payload.safeParse(JSON.parse(new TextDecoder().decode(bytes))).data?.code;
  } catch {
    return undefined;
  }
}
