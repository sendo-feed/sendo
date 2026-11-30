import { DISCORD_CALLBACK_PATH } from "../discord/client";
/**
 * 数でない設定を読む（docs/decisions/container.md の 11）。環境変数から、値の入っているものだけを渡す。
 * 数の値は、設定できる値の一覧（config-values.ts）から resolve-config-values.ts で求める
 */
import {
  type AuthConfig,
  type DiscordConfig,
  type OAuthServerConfig,
  type PushConfig,
  parseEmailList,
  parseOrigin,
} from ".";

/** 認証の設定に使う名前 */
export type AuthEnvName =
  | "ADMIN_EMAILS"
  | "ALLOWED_EMAILS"
  | "GOOGLE_CLIENT_ID"
  | "GOOGLE_CLIENT_SECRET"
  | "PUBLIC_URL"
  | "READER_URL";

/**
 * ログインの設定を読む。秘密（メール、Google のクライアント）がなければ、ブラウザのログインは
 * 使えない（アクセストークンだけで使う）。
 *
 * OAuth（PUBLIC_URL と READER_URL）は、2 つともあるときだけ使う。形が正しくなければ、
 * エラーをログに出して OAuth を使わない
 */
export function readAuthConfig(env: Partial<Record<AuthEnvName, string>>): AuthConfig {
  const clientId = env.GOOGLE_CLIENT_ID?.trim();
  const clientSecret = env.GOOGLE_CLIENT_SECRET?.trim();
  return {
    allowedEmails: parseEmailList(env.ALLOWED_EMAILS),
    adminEmails: parseEmailList(env.ADMIN_EMAILS),
    google: clientId && clientSecret ? { clientId, clientSecret } : undefined,
    oauth: readOAuthServerConfig(env),
  };
}

function readOAuthServerConfig(
  env: Partial<Record<AuthEnvName, string>>,
): OAuthServerConfig | undefined {
  try {
    const issuer = parseOrigin(env.PUBLIC_URL);
    const readerOrigin = parseOrigin(env.READER_URL);
    return issuer && readerOrigin ? { issuer, readerOrigin } : undefined;
  } catch (error) {
    console.error("OAuth is disabled: PUBLIC_URL and READER_URL must be https origins", error);
    return undefined;
  }
}

/** 翻訳の思考量（docs/decisions/translation.md の 9） */
export const TRANSLATION_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type TranslationEffort = (typeof TRANSLATION_EFFORTS)[number];

/** 系列の名前（その系列の最新を選ぶ。同じく 9） */
export const TRANSLATION_MODEL_FAMILIES = ["sonnet", "haiku", "opus"] as const;
export type TranslationModelFamily = (typeof TRANSLATION_MODEL_FAMILIES)[number];

/** 段階のモデル。系列の名前ならその系列の最新、ID ならそのモデルに固定する */
export type TranslationModelChoice = { family: TranslationModelFamily } | { id: string };

/** 1 つの段階のモデルと思考量 */
export interface TranslationTierConfig {
  model: TranslationModelChoice;
  effort: TranslationEffort;
}

export interface TranslationConfig {
  apiKey: string;
  /** 通常の段階（その場の翻訳と、閾値より短い自動の翻訳） */
  normal: TranslationTierConfig;
  /** 長文の段階（送る本文が閾値以上の自動の翻訳） */
  long: TranslationTierConfig;
  /** 品質優先の段階（訳し直し） */
  quality: TranslationTierConfig;
  /** 長文とみなす、送る本文の文字数（これ以上が長文） */
  longThresholdChars: number;
}

/** 段階の既定（docs/decisions/translation.md の 9） */
export const DEFAULT_TRANSLATION_TIERS: Readonly<
  Record<"normal" | "long" | "quality", TranslationTierConfig>
> = {
  normal: { model: { family: "sonnet" }, effort: "medium" },
  long: { model: { family: "haiku" }, effort: "low" },
  quality: { model: { family: "opus" }, effort: "medium" },
};

export type TranslationEnvName =
  | "ANTHROPIC_API_KEY"
  | "TRANSLATION_MODEL"
  | "TRANSLATION_EFFORT"
  | "TRANSLATION_LONG_MODEL"
  | "TRANSLATION_LONG_EFFORT"
  | "RETRANSLATION_MODEL"
  | "RETRANSLATION_EFFORT";

/**
 * 記事の翻訳の設定を読む（docs/decisions/translation.md の 9、15）。API キーがなければ翻訳は動かない。
 * 段階ごとのモデル（系列の名前かモデルの ID）と思考量を読む。知らない系列の名前と知らない思考量は、
 * エラーをログに出して、その項目だけ既定で動く（空の値は書いていないものとする）。長文の閾値は数の値で、
 * 設定できる値の一覧から求めたもの（`configValues.translationLongThresholdChars`）を受け取る。翻訳は、
 * 作るとき（起動したとき）に受けた値を持ち続ける。値は起動したときに 1 回だけ決まるので、
 * `platform.configValues` と食い違わない
 */
export function readTranslationConfig(
  env: Partial<Record<TranslationEnvName, string>>,
  longThresholdChars: number,
): TranslationConfig | undefined {
  const apiKey = env.ANTHROPIC_API_KEY?.trim();
  if (!apiKey) return undefined;
  const tier = (
    name: "normal" | "long" | "quality",
    modelEnv: TranslationEnvName,
    effortEnv: TranslationEnvName,
  ): TranslationTierConfig => {
    const fallback = DEFAULT_TRANSLATION_TIERS[name];
    return {
      model: readModelChoice(modelEnv, env[modelEnv]) ?? fallback.model,
      effort: readEffort(effortEnv, env[effortEnv]) ?? fallback.effort,
    };
  };
  return {
    apiKey,
    normal: tier("normal", "TRANSLATION_MODEL", "TRANSLATION_EFFORT"),
    long: tier("long", "TRANSLATION_LONG_MODEL", "TRANSLATION_LONG_EFFORT"),
    quality: tier("quality", "RETRANSLATION_MODEL", "RETRANSLATION_EFFORT"),
    longThresholdChars,
  };
}

/** `claude-` で始まればモデルの ID、それ以外は系列の名前（大文字と小文字は区別しない） */
function readModelChoice(
  name: TranslationEnvName,
  raw: string | undefined,
): TranslationModelChoice | undefined {
  const value = raw?.trim();
  if (!value) return undefined;
  if (value.startsWith("claude-")) return { id: value };
  const family = TRANSLATION_MODEL_FAMILIES.find((f) => f === value.toLowerCase());
  if (family !== undefined) return { family };
  console.error(
    `${name} is not a model family (sonnet, haiku, opus) or a model ID; using the default`,
  );
  return undefined;
}

function readEffort(name: TranslationEnvName, raw: string | undefined) {
  const value = raw?.trim();
  if (!value) return undefined;
  const effort = TRANSLATION_EFFORTS.find((e) => e === value.toLowerCase());
  if (effort !== undefined) return effort;
  console.error(`${name} must be one of ${TRANSLATION_EFFORTS.join(", ")}; using the default`);
  return undefined;
}

export type PushEnvName = "VAPID_SUBJECT" | "READER_URL";

/**
 * Web Push の設定を読む（docs/decisions/web-push.md の 2、3）。VAPID_SUBJECT と READER_URL が
 * そろっているときだけ使える。形が正しくなければ、エラーをログに出して使わない。VAPID_SUBJECT だけが
 * あるときは、Web Push を使うつもりで入れたとみて、READER_URL がないことを警告に出す
 */
export function readPushConfig(env: Partial<Record<PushEnvName, string>>): PushConfig | undefined {
  const text = env.VAPID_SUBJECT?.trim();
  if (!text) return undefined;
  const subject = parseVapidSubject(text);
  if (subject === undefined) {
    console.error("Web Push is disabled: VAPID_SUBJECT must be a mailto: address or an https: URL");
    return undefined;
  }
  let readerOrigin: string | undefined;
  try {
    readerOrigin = parseOrigin(env.READER_URL);
  } catch (error) {
    console.error("Web Push is disabled: READER_URL must be an https origin", error);
    return undefined;
  }
  if (readerOrigin === undefined) {
    console.warn("Web Push is disabled: READER_URL is not set");
    return undefined;
  }
  return { subject, readerOrigin };
}

/** 宛先 1 つの mailto:（local@domain）。パーセントの符号化、`?`・`#`、宛先の区切りの `,` は使わせない */
const MAILTO_SUBJECT = /^mailto:[A-Za-z0-9.!$&'*+/=^_{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*$/i;

/**
 * 宛先 1 つの mailto: か、https: の URL だけを受ける。プッシュサービスが送り手に連絡する先。
 * 断る文字を並べると漏れるので、生の文字列に許す形の式を当てる。https: は空白と制御文字のない
 * ASCII で、URL として読めるものだけ
 */
function parseVapidSubject(text: string): string | undefined {
  if (MAILTO_SUBJECT.test(text)) return new URL(text).href;
  if (!/^https:[\x21-\x7e]+$/i.test(text)) return undefined;
  try {
    const url = new URL(text);
    return url.protocol === "https:" ? url.href : undefined;
  } catch {
    return undefined;
  }
}

export type DiscordEnvName =
  | "DISCORD_CLIENT_ID"
  | "DISCORD_CLIENT_SECRET"
  | "DISCORD_BOT_TOKEN"
  | "READER_URL";

export function readDiscordConfig(
  env: Partial<Record<DiscordEnvName, string>>,
): DiscordConfig | undefined {
  const clientId = env.DISCORD_CLIENT_ID?.trim();
  const clientSecret = env.DISCORD_CLIENT_SECRET?.trim();
  const botToken = env.DISCORD_BOT_TOKEN?.trim();
  if (!clientId || !/^[1-9][0-9]{0,19}$/.test(clientId) || !clientSecret || !botToken) {
    return undefined;
  }
  try {
    const origin = parseOrigin(env.READER_URL);
    return origin
      ? { clientId, clientSecret, botToken, redirectUri: origin + DISCORD_CALLBACK_PATH }
      : undefined;
  } catch {
    console.error("Discord is disabled: READER_URL must be an https origin");
    return undefined;
  }
}
