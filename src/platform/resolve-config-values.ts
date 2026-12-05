import {
  CONFIG_VALUES,
  type ConfigValueDefinition,
  type ConfigValues,
  RETIRED_CONFIG_ENV,
} from "./config-values";

/**
 * 一覧（config-values.ts）と環境変数から、使う値を求める（docs/decisions/container.md の 11）。
 * 環境変数を読んで渡すのは緩衝層の実装（platform/node/）。ここは受け取った組だけを見る。
 */

/** 誤った値 1 つ */
export interface ConfigValueError {
  env: string;
  /** 受けた値（前後の空白を除き、長ければ切る） */
  value: string;
  /** 受ける形 */
  expected: string;
}

export interface ResolvedConfigValues<Name extends string> {
  values: { readonly [Key in Name]: number };
  errors: ConfigValueError[];
  /** 入っていた、使わなくなった環境変数 */
  retired: Array<{ env: string; instead: string }>;
}

/** ログに出す、受けた値の長さの上限 */
const MAX_ECHOED_LENGTH = 40;

/** ログに出す単位の書き方 */
const UNIT_LABELS: Record<ConfigValueDefinition["unit"], string> = {
  seconds: "seconds",
  minutes: "minutes",
  hours: "hours",
  days: "days",
  mib: "MiB",
  percent: "percent",
  chars: "characters",
  count: "items",
  rows: "rows",
  users: "users",
  times: "times",
  batches: "batches",
  utcHour: "hour of the day in UTC",
};

/** 受ける形（ログに出す） */
export function describeExpected(definition: ConfigValueDefinition): string {
  const step = definition.step === undefined ? "" : ` in steps of ${definition.step}`;
  return `an integer from ${definition.min} to ${definition.max}${step} (${UNIT_LABELS[definition.unit]})`;
}

/**
 * 1 つの値を読む。前後の空白を除いて空か、なければ既定。10 進の数字だけで書いた整数で、範囲と刻みに
 * 合えばその値。それ以外は undefined（誤り）
 */
export function parseConfigValue(
  definition: ConfigValueDefinition,
  raw: string | undefined,
): number | undefined {
  const text = raw?.trim() ?? "";
  if (text === "") return definition.default;
  if (!/^[0-9]+$/.test(text)) return undefined;
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < definition.min || value > definition.max) {
    return undefined;
  }
  if (definition.step !== undefined && value % definition.step !== 0) return undefined;
  return value;
}

/**
 * 一覧の全部に同じ決まりを当てて、値を求める。誤りは全部を集めて返す（止めるかは呼ぶ側が決める。
 * 起動では、誤りが 1 つでもあれば止める）
 */
export function resolveConfigValuesFrom<Name extends string>(
  definitions: { readonly [Key in Name]: ConfigValueDefinition },
  env: Readonly<Record<string, string | undefined>>,
): ResolvedConfigValues<Name> {
  const values = {} as Record<Name, number>;
  const errors: ConfigValueError[] = [];
  for (const name of Object.keys(definitions) as Name[]) {
    const definition = definitions[name];
    const raw = env[definition.env];
    const value = parseConfigValue(definition, raw);
    if (value === undefined) {
      errors.push({
        env: definition.env,
        value: (raw ?? "").trim().slice(0, MAX_ECHOED_LENGTH),
        expected: describeExpected(definition),
      });
      values[name] = definition.default;
    } else {
      values[name] = value;
    }
  }
  const retired = RETIRED_CONFIG_ENV.filter(({ env: name }) => env[name]?.trim()).map((entry) => ({
    ...entry,
  }));
  return { values, errors, retired };
}

/** 設定できる値の一覧（CONFIG_VALUES）から求める */
export function resolveConfigValues(
  env: Readonly<Record<string, string | undefined>>,
): ResolvedConfigValues<keyof ConfigValues> {
  return resolveConfigValuesFrom(CONFIG_VALUES, env);
}

/** 一覧の既定だけの値（テストで、一部を差し替えて使う） */
export function defaultConfigValues(overrides: Partial<ConfigValues> = {}): ConfigValues {
  const values = resolveConfigValues({}).values;
  return { ...values, ...overrides };
}

/** 保存容量（バイト）。値は MiB で持つ（docs/decisions/retention.md の 1） */
export function storageLimitBytes(values: Pick<ConfigValues, "storageLimitMib">): number {
  return values.storageLimitMib * 1024 * 1024;
}

/**
 * 1 つのフィードが使ってよい保存容量（バイト。docs/decisions/retention.md の 8）。保存容量の上限の FEED_STORAGE_PERCENT で、
 * 端数は切り捨てる
 */
export function feedStorageLimitBytes(
  values: Pick<ConfigValues, "storageLimitMib" | "feedStoragePercent">,
): number {
  return Math.floor((storageLimitBytes(values) * values.feedStoragePercent) / 100);
}

/** 保存のトリガーが見る上限（全体とフィードごと） */
export function storageLimits(
  values: Pick<ConfigValues, "storageLimitMib" | "feedStoragePercent">,
): { limitBytes: number; feedLimitBytes: number } {
  return { limitBytes: storageLimitBytes(values), feedLimitBytes: feedStorageLimitBytes(values) };
}

/** 取得の間隔の下限（ミリ秒。docs/decisions/jobs.md の 6） */
export function fetchIntervalMs(values: Pick<ConfigValues, "fetchIntervalMinutes">): number {
  return values.fetchIntervalMinutes * 60 * 1000;
}

/**
 * 記事の一覧のページから作るフィードの取得の間隔の下限（ミリ秒）。設定の間隔と PAGE_FEED_FETCH_INTERVAL_MINUTES の
 * 長いほう（docs/decisions/page-feed-discovery.md の 8、jobs.md の 7）
 */
export function pageFeedFetchIntervalMs(
  values: Pick<ConfigValues, "fetchIntervalMinutes" | "pageFeedFetchIntervalMinutes">,
): number {
  return Math.max(values.fetchIntervalMinutes, values.pageFeedFetchIntervalMinutes) * 60 * 1000;
}
