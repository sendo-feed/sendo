import { z } from "zod";
import { FetchFeedError, parseRetryAfter } from "../fetcher/fetch-feed";
import { ExternalFetch } from "../fetcher/fetch-kinds";
import { inheritFetchSource, untaggedFetch } from "../fetcher/fetch-time-budget";
import { toFetchableUrl } from "../fetcher/url-guard";
import { readLimited } from "../lib/read-limited";
import type { DiscordConfig } from "../platform";
import { FIXED_VALUES } from "../platform/config-values";
import { isDiscordAccessDeniedCode, readDiscordErrorCode } from "./access-denied";
import type { BotRequestInit } from "./bot-request";

const DISCORD_API = "https://discord.com/api/v10";
const DISCORD_EPOCH_MS = Date.UTC(2015, 0, 1);
export const DISCORD_INTEGRATION_PATH = "/integrations/discord";
export const DISCORD_CALLBACK_PATH = `/api/v1${DISCORD_INTEGRATION_PATH}/callback`;
export const Snowflake = z.string().regex(/^[1-9][0-9]{0,19}$/);
const Bitfield = z
  .string()
  .regex(/^[0-9]{1,30}$/)
  .transform(BigInt);

const VIEW_CHANNEL = 1n << 10n;
const READ_MESSAGE_HISTORY = 1n << 16n;
const READ = VIEW_CHANNEL | READ_MESSAGE_HISTORY;
const ADMINISTRATOR = 1n << 3n;

const Guild = z.object({
  owner_id: Snowflake,
  // 形の違う値でも取得は止めず、アイコンだけを決めない（discordGuildIconUrl）
  icon: z.unknown().optional(),
  roles: z.array(z.object({ id: Snowflake, permissions: Bitfield })),
});
const Member = z.object({
  roles: z.array(Snowflake),
  pending: z.boolean().optional(),
});
const Channel = z.object({
  id: Snowflake,
  guild_id: Snowflake,
  name: z.string(),
  type: z.number(),
  nsfw: z.boolean().optional(),
  permission_overwrites: z
    .array(
      z.object({
        id: Snowflake,
        type: z.union([z.literal(0), z.literal(1)]),
        allow: Bitfield,
        deny: Bitfield,
      }),
    )
    .optional(),
});
const readChannel = permissionReader(Channel);
const readGuild = permissionReader(Guild);
const readMember = permissionReader(Member);
const Message = z.object({
  id: Snowflake,
  channel_id: Snowflake,
  timestamp: z.iso.datetime({ offset: true }),
  type: z.number(),
  content: z.string().max(4000),
  author: z.object({ username: z.string(), global_name: z.string().nullable().optional() }),
  attachments: z.array(z.unknown()),
  embeds: z.array(z.unknown()),
});

export const DISCORD_PAGE_SIZE = 30;
/** 購読したときに取り込む、直近の投稿の数（docs/decisions/discord.md の 3） */
export const DISCORD_INITIAL_MESSAGES = FIXED_VALUES.discordInitialMessagesCount.value;
/** まだ 1 回も取得していないフィードの取得位置。どのメッセージ ID よりも小さい */
export const DISCORD_CURSOR_START = "0";

/** 同じミリ秒に投稿されたメッセージも取得できるように、時刻の直前の ID を返す */
export function discordCursorBefore(date: Date): string {
  const sinceEpoch = date.getTime() - DISCORD_EPOCH_MS;
  return sinceEpoch <= 0 ? "0" : ((BigInt(sinceEpoch) << 22n) - 1n).toString();
}

export type ChannelAddress = { guildId: string; channelId: string };
export const discordChannelUrl = ({ guildId, channelId }: ChannelAddress) =>
  `https://discord.com/channels/${guildId}/${channelId}`;

export function parseDiscordChannelUrl(url: string): ChannelAddress | null {
  const match =
    /^https:\/\/discord\.com\/channels\/([1-9][0-9]{0,19})\/([1-9][0-9]{0,19})\/?$/.exec(url);
  return match?.[1] && match[2] ? { guildId: match[1], channelId: match[2] } : null;
}

export const discordInviteUrl = (config: DiscordConfig) =>
  authorizeUrl({
    client_id: config.clientId,
    scope: "bot",
    integration_type: "0",
    permissions: READ.toString(),
  });

export const discordAuthorizeUrl = (config: DiscordConfig, state: string) =>
  authorizeUrl({
    client_id: config.clientId,
    scope: "identify",
    response_type: "code",
    redirect_uri: config.redirectUri,
    state,
  });

function authorizeUrl(params: Record<string, string>): string {
  const url = new URL("https://discord.com/oauth2/authorize");
  url.search = new URLSearchParams(params).toString();
  return url.href;
}

export async function identifyDiscordUser(
  fetch: typeof globalThis.fetch,
  config: DiscordConfig,
  code: string,
  /** 接続の手続きの期限か相手の切断（docs/decisions/long-responses.md の 3）。中断されたら取得をやめる */
  signal?: AbortSignal,
): Promise<string> {
  const { access_token } = await request(
    fetch,
    "/oauth2/token",
    z.object({
      access_token: z.string().min(1),
    }),
    {
      method: "POST",
      body: new URLSearchParams({
        client_id: config.clientId,
        client_secret: config.clientSecret,
        grant_type: "authorization_code",
        code,
        redirect_uri: config.redirectUri,
      }),
    },
    true,
    signal,
  );
  const user = await request(
    fetch,
    "/users/@me",
    z.object({ id: Snowflake }),
    { headers: { authorization: `Bearer ${access_token}` } },
    true,
    signal,
  );
  return user.id;
}

/** セッションを作る前に、再起動をまたいで Discord が持つ Bot ごとの残り回数を確認する。 */
export async function getDiscordGatewayInfo(fetch: typeof globalThis.fetch, config: DiscordConfig) {
  const info = await requestBot(
    fetch,
    config,
    "/gateway/bot",
    z.object({
      url: z.string(),
      session_start_limit: z.object({
        remaining: z.int().nonnegative(),
        reset_after: z.int().nonnegative(),
      }),
    }),
  );
  return {
    url: info.url,
    remaining: info.session_start_limit.remaining,
    resetAfterMs: info.session_start_limit.reset_after,
  };
}

/**
 * 本人と Bot の両方が読める、通常のテキストチャンネルかアナウンスチャンネルだけを扱う。signal（購読の手続きの期限か
 * 相手の切断。docs/decisions/long-responses.md の 3）が中断されたら、応答を待たずに取れなかったときと同じ失敗にし、
 * ほかの確認と共有していない読み取りはやめる（permissionReader）
 */
export async function getReadableChannel(
  fetch: typeof globalThis.fetch,
  config: DiscordConfig,
  address: ChannelAddress,
  userId: string,
  signal?: AbortSignal,
): Promise<{ name: string; iconUrl: string | null | undefined } | null> {
  const { guildId, channelId } = address;
  // 1 本が先に失敗しても、残りの読み取りを待つのをやめて共有から外れる（中断を渡した確認だけなら読み取りもやめる）。
  // 購読の手続きの枠を返したあとに、読み取りが残らないようにする（docs/decisions/long-responses.md の 3）
  const settled = new AbortController();
  const waiting = signal === undefined ? undefined : AbortSignal.any([signal, settled.signal]);
  const [channel, guild, user, botMember] = await Promise.all([
    readChannel(fetch, config, `/channels/${channelId}`, waiting),
    readGuild(fetch, config, `/guilds/${guildId}`, waiting),
    readMember(fetch, config, `/guilds/${guildId}/members/${userId}`, waiting),
    readMember(fetch, config, `/guilds/${guildId}/members/${config.clientId}`, waiting),
  ])
    .catch((error: unknown) => {
      if (isDiscordAccessDenied(error)) return [null, null, null, null] as const;
      throw error;
    })
    .finally(() => settled.abort());
  if (
    !channel ||
    !guild ||
    !user ||
    !botMember ||
    channel.guild_id !== guildId ||
    channel.id !== channelId ||
    (channel.type !== 0 && channel.type !== 5) ||
    channel.nsfw ||
    !canRead(guild, channel, user, guildId, userId) ||
    !canRead(guild, channel, botMember, guildId, config.clientId)
  )
    return null;
  return { name: channel.name, iconUrl: discordGuildIconUrl(guildId, guild.icon) };
}

/** signal が中断されたら、task を待たずに取れなかったときの失敗にし、onAbort を呼ぶ（task の失敗は捨てる） */
function untilAborted<T>(task: Promise<T>, signal: AbortSignal, onAbort: () => void): Promise<T> {
  task.catch(() => {});
  return new Promise<T>((resolve, reject) => {
    const abort = () => {
      onAbort();
      reject(new FetchFeedError("network", "Discord API request was cancelled"));
    };
    if (signal.aborted) return abort();
    signal.addEventListener("abort", abort, { once: true });
    task.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

/**
 * 応答が確定したあとに始まる権限確認は、改めて Discord に問い合わせる。
 *
 * 同時に行う確認は 1 つの読み取りを共有する（docs/decisions/discord.md の 5）。signal を渡した確認（購読の手続き。
 * docs/decisions/long-responses.md の 3）は、中断されたら待つのをやめ、共有している確認がすべて中断を渡した確認で、
 * どれも中断されたら、読み取りそのものも中断する（Bot の順番を待っている間なら送らない）。中断した読み取りは、それ
 * 以降の確認と共有しない
 */
function permissionReader<T>(schema: z.ZodType<T>) {
  type Shared = {
    reading: Promise<T>;
    controller: AbortController;
    waiters: number;
    pinned: boolean;
  };
  const pendingByFetch = new WeakMap<typeof globalThis.fetch, Map<string, Shared>>();
  return (
    fetch: typeof globalThis.fetch,
    config: DiscordConfig,
    path: string,
    signal?: AbortSignal,
  ): Promise<T> => {
    // 仕事ごとに取得のもとの印を付けた fetch は別のものなので、印を付ける前の fetch で共有する。共有した取得は、送った
    // 側の取得として数える（docs/decisions/fetch.md の 3）
    const transport = config.botFetch ?? untaggedFetch(fetch);
    let pending = pendingByFetch.get(transport);
    if (!pending) {
      pending = new Map();
      pendingByFetch.set(transport, pending);
    }
    const requests = pending;
    const key = JSON.stringify([config.botToken, path]);
    let shared = requests.get(key);
    if (!shared) {
      const controller = new AbortController();
      const entry: Shared = {
        reading: requestBot(fetch, config, path, schema, controller.signal).finally(() => {
          if (requests.get(key) === entry) requests.delete(key);
        }),
        controller,
        waiters: 0,
        pinned: false,
      };
      shared = entry;
      requests.set(key, entry);
    }
    const entry = shared;
    if (signal === undefined) {
      entry.pinned = true;
      return entry.reading;
    }
    entry.waiters++;
    return untilAborted(entry.reading, signal, () => {
      entry.waiters--;
      if (entry.waiters > 0 || entry.pinned) return;
      if (requests.get(key) === entry) requests.delete(key);
      entry.controller.abort();
    });
  };
}

/** サーバーにアイコンがないときに、Discord のアイコンを探すサイト（docs/decisions/discord.md の 7） */
export const DISCORD_ICON_SITE_URL = "https://discord.com/";

/** サーバーのアイコンの URL か。Discord の CDN の URL の形で見分ける（docs/decisions/discord.md の 7） */
export function isDiscordGuildIconUrl(guildId: string, url: string): boolean {
  return url.startsWith(`https://cdn.discordapp.com/icons/${guildId}/`);
}

/**
 * サーバーのアイコンの URL（docs/decisions/discord.md の 7）。アイコンがなければ（null）null。
 * 項目がないか、値の形が違えば undefined（今のアイコンを変えない）。動くアイコン（a_）も png で
 * 静止画を取る
 */
export function discordGuildIconUrl(guildId: string, icon: unknown): string | null | undefined {
  if (icon === null) return null;
  if (typeof icon !== "string" || !/^(a_)?[0-9a-f]{32}$/.test(icon)) return undefined;
  return `https://cdn.discordapp.com/icons/${guildId}/${icon}.png`;
}

function canRead(
  guild: z.infer<typeof Guild>,
  channel: z.infer<typeof Channel>,
  member: z.infer<typeof Member>,
  guildId: string,
  memberId: string,
): boolean {
  if (member.pending) return false;
  if (memberId === guild.owner_id) return true;

  const roleIds = new Set(member.roles);
  let permissions = 0n;
  for (const role of guild.roles) {
    if (role.id === guildId || roleIds.has(role.id)) permissions |= role.permissions;
  }
  if (permissions & ADMINISTRATOR) return true;
  const overwrites = channel.permission_overwrites;
  if (overwrites === undefined || !guild.roles.some((role) => role.id === guildId)) {
    throw new FetchFeedError("network", "Discord did not return channel permissions");
  }
  const everyone = overwrites.find((entry) => entry.type === 0 && entry.id === guildId);
  if (everyone) permissions = (permissions & ~everyone.deny) | everyone.allow;
  let denied = 0n;
  let allowed = 0n;
  for (const entry of overwrites) {
    if (entry.type === 0 && roleIds.has(entry.id) && entry.id !== guildId) {
      denied |= entry.deny;
      allowed |= entry.allow;
    }
  }
  permissions = (permissions & ~denied) | allowed;
  const individual = overwrites.find((entry) => entry.type === 1 && entry.id === memberId);
  if (individual) permissions = (permissions & ~individual.deny) | individual.allow;

  // Discord のタイムアウトでも、閲覧と履歴読み取りの権限は残る。
  return (permissions & READ) === READ;
}

class DiscordHttpError extends FetchFeedError {
  constructor(
    status: number,
    retryAfterMs: number | undefined,
    readonly discordCode?: number,
  ) {
    super(
      status === 429 ? "rate_limited" : "http_status",
      `Discord returned HTTP ${status}`,
      status,
      retryAfterMs,
    );
  }
}

export function isDiscordAccessDenied(error: unknown): boolean {
  if (!(error instanceof DiscordHttpError)) return false;
  // Discord のエラーコードで、プロキシや一時的な遮断と区別する。
  return isDiscordAccessDeniedCode(error.status, error.discordCode);
}

/**
 * 取得位置より後の投稿を、古いほうから 1 ページ分返す。まだ 1 回も取得していなければ
 * （DISCORD_CURSOR_START）、直近の投稿を返す
 */
export async function getDiscordMessages(
  fetch: typeof globalThis.fetch,
  config: DiscordConfig,
  channelId: string,
  after: string,
) {
  const range =
    after === DISCORD_CURSOR_START
      ? `limit=${DISCORD_INITIAL_MESSAGES}`
      : `after=${after}&limit=${DISCORD_PAGE_SIZE}`;
  const messages = await requestBot(
    fetch,
    config,
    `/channels/${channelId}/messages?${range}`,
    z.array(Message).max(DISCORD_PAGE_SIZE),
  );
  if (
    messages.some(
      (message) => message.channel_id !== channelId || BigInt(message.id) <= BigInt(after),
    )
  ) {
    throw new FetchFeedError("network", "Discord returned messages outside the requested range");
  }
  return messages;
}

function requestBot<T>(
  fetch: typeof globalThis.fetch,
  config: DiscordConfig,
  path: string,
  schema: z.ZodType<T>,
  signal?: AbortSignal,
) {
  // Bot の取得の順番を待つ fetch にも、取得のもとの印を写す（docs/decisions/fetch.md の 3）
  return request(
    config.botFetch ? inheritFetchSource(fetch, config.botFetch) : fetch,
    path,
    schema,
    { headers: { authorization: `Bot ${config.botToken}` } },
    config.botFetch === undefined,
    signal,
  );
}

/**
 * Discord の REST を 1 回取る。期限と大きさは「Discord の REST」として、共通の取得の仕組みが当てる
 * （docs/decisions/fetch.md の 2）。applyTimeout が false（Bot の取得）なら、期限は、順番を待ったあとに Bot の fetch
 * （platform/node/discord-rest.ts）が同じ値で当てる
 */
async function request<T>(
  fetch: typeof globalThis.fetch,
  path: string,
  schema: z.ZodType<T>,
  init: RequestInit,
  applyTimeout = true,
  signal?: AbortSignal,
): Promise<T> {
  const external = new ExternalFetch("discord-rest", fetch, {
    transportDeadline: !applyTimeout,
    signal,
  });
  try {
    const url = toFetchableUrl(DISCORD_API + path);
    const headers = new Headers(init.headers);
    headers.set("user-agent", "DiscordBot (https://github.com/sendo-feed/sendo, 0.0)");
    // Bot の fetch は、順番を待ち終えて送り始めるときに onSend を呼ぶ（順番を待つ時間は数えない）
    const sendInit: BotRequestInit = {
      ...init,
      headers,
      redirect: "manual",
      onSend: () => external.sending(),
    };
    const res = await external.fetch(url, sendInit);
    if (!res.ok) {
      const retryHeader = res.headers.get("retry-after")?.trim() ?? null;
      // Discord のレート制限は、秒数に小数が入る場合がある。
      const retryAfter =
        res.status === 429 && retryHeader && /^\d{1,15}(?:\.\d+)?$/.test(retryHeader)
          ? Math.ceil(Number(retryHeader) * 1000)
          : parseRetryAfter(retryHeader, { date: res.headers.get("date"), now: new Date() });
      const discordCode =
        res.status === 403 || res.status === 404 ? await readDiscordErrorCode(res) : undefined;
      if (!res.bodyUsed) await res.body?.cancel();
      throw new DiscordHttpError(res.status, retryAfter, discordCode);
    }
    const bytes = await readLimited(res.body, res.headers.get("content-length"), external.maxBytes);
    return schema.parse(JSON.parse(new TextDecoder().decode(bytes)));
  } catch (error) {
    if (error instanceof FetchFeedError) throw error;
    // レスポンス本文、トークン、認可コードをエラーやログに出さない。
    throw new FetchFeedError("network", "Discord API request failed");
  } finally {
    external.end();
  }
}
