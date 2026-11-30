/**
 * 設定できる数の値の一覧（docs/decisions/container.md の 11、12、docs/decisions/config-values.md）。
 *
 * 環境変数で変えられる値の、名前、環境変数の名前、既定、範囲、単位、もとの決定、既定の理由、変えるときを
 * ここに集める。使う値は resolve-config-values.ts が起動したときに 1 回だけ求め、`Platform` の
 * `configValues` で渡す。使う側は名前で読むだけにし、環境変数・既定・範囲を書かない。
 *
 * `.env.example` の数の値の節と、セルフホストの手引き（docs/self-hosting.md）の設定の表は、この一覧から
 * `node scripts/config-docs.mjs` で作る。Markdown だけの PR でも、依存を入れずに Node だけで食い違いを
 * 確かめるため、このファイルは次を守る（container.md の 12）
 * - ほかのモジュールを読み込まない（`import type` も使わない）
 * - 型を消すだけで JavaScript になる書き方だけにする（tsconfig.config-values.json の erasableSyntaxOnly）
 */

/** 値の単位。名前の最後の単位（_MINUTES など）と合わせる */
export type ConfigValueUnit = "minutes" | "days" | "mib" | "chars";

/** 環境変数で変えられる値の 1 行 */
export interface ConfigValueDefinition {
  /** 環境変数の名前。一覧の名前（キー）は、これを camelCase にしたもの */
  readonly env: string;
  readonly default: number;
  /** 範囲（両端を含む） */
  readonly min: number;
  readonly max: number;
  /** 刻み。この数の倍数だけを受ける。定期実行の区切りに合わせる値だけが持つ */
  readonly step?: number;
  readonly unit: ConfigValueUnit;
  /** もとの決定（docs/decisions/ からの相対のファイルと、項の番号） */
  readonly decision: { readonly file: string; readonly item: string };
  /** 何の値か（手引きの表と `.env.example` に出す） */
  readonly summary: string;
  /** なぜその既定か */
  readonly reason: string;
  /** どういうときに変えるか */
  readonly whenToChange: string;
}

export const CONFIG_VALUES = {
  fetchIntervalMinutes: {
    env: "FETCH_INTERVAL_MINUTES",
    default: 30,
    min: 10,
    max: 10080,
    unit: "minutes",
    decision: { file: "jobs.md", item: "6" },
    summary: "フィードを定期取得する間隔の下限",
    reason:
      "記事の多いフィードでも、新しい記事に気づくまで平均 15 分で済み、相手への取得は 1 フィード 1 日 48 回まで。静かなフィードは、記事の出るペースに合わせて自動で 1 日まで延びる",
    whenToChange:
      "相手への取得を減らしたい、または速く気づかなくてよいときは延ばす。新しい記事に早く気づきたいときは縮める（10 分より短くはできない）。最大の 7 日は、取得に失敗し続けるフィードの間隔と同じ",
  },
  storageLimitMib: {
    env: "STORAGE_LIMIT_MIB",
    default: 10240,
    min: 16,
    max: 16777216,
    unit: "mib",
    decision: { file: "retention.md", item: "1" },
    summary: "記事と本文の保存容量",
    reason:
      "数人で使い、数年分の記事を残せる大きさで、数十 GB のディスクの VPS でも、WAL と更新のときのバックアップ 1 組を合わせて収まる",
    whenToChange:
      "ディスクに余裕があり、古い記事を長く残したいときは増やす。ディスクが小さいときは減らし、WAL とバックアップの分の空きを残す。誤った値では起動しない",
  },
  jobRunRetentionDays: {
    env: "JOB_RUN_RETENTION_DAYS",
    default: 7,
    min: 1,
    max: 30,
    unit: "days",
    decision: { file: "system-status.md", item: "4" },
    summary: "仕事の実行の記録を残す日数",
    reason:
      "1 週間あれば、曜日ごとの偏りと、週の初めの失敗を見返せる。記録は 1 日数千行増えるので、長く残すと DB が育つ",
    whenToChange: "失敗を長く見返したいときは延ばす。ディスクが小さいときは縮める",
  },
  systemSampleRetentionDays: {
    env: "SYSTEM_SAMPLE_RETENTION_DAYS",
    default: 30,
    min: 1,
    max: 90,
    unit: "days",
    decision: { file: "system-status.md", item: "4" },
    summary: "裏の仕組みの標本（10 分ごと）を残す日数",
    reason:
      "1 か月あれば、積み残しや容量の傾きを見られる。標本は 10 分に 1 行で、30 日で約 4,300 行",
    whenToChange: "長い傾きを見たいときは延ばす",
  },
  translationLongThresholdChars: {
    env: "TRANSLATION_LONG_THRESHOLD_CHARS",
    default: 3000,
    min: 1,
    max: 60000,
    unit: "chars",
    decision: { file: "translation.md", item: "9" },
    summary: "自動の翻訳で、長文の段階にする、送る本文の文字数（これ以上が長文）",
    reason:
      "3,000 文字を超える本文は、送るトークンの大半を占める。長文だけを安いモデルにすれば、費用の多くを抑え、短い記事の訳の質は保てる",
    whenToChange:
      "費用を抑えたいときは下げ、質を上げたいときは上げる。API キー（ANTHROPIC_API_KEY）がなくても確かめる",
  },
} as const satisfies Record<string, ConfigValueDefinition>;

/** 一覧の名前 */
export type ConfigValueName = keyof typeof CONFIG_VALUES;

/** 求めた値。名前ごとに、その単位の整数 */
export type ConfigValues = { readonly [Name in ConfigValueName]: number };

/**
 * 使わなくなった数の環境変数。入っていれば警告を出して無視する（起動は止めない。container.md の 11）
 */
export const RETIRED_CONFIG_ENV: ReadonlyArray<{ readonly env: string; readonly instead: string }> =
  [{ env: "ARTICLE_RETENTION_DAYS", instead: "STORAGE_LIMIT_MIB" }];
