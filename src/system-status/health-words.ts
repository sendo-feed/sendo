/**
 * 健全性の指標の言葉（docs/decisions/system-status.md の 14）。管理者への知らせ（11）の title と body、今の状態の
 * API と記録の API の説明の文（6、10）は、このファイルからだけ作る。言葉は日本語だけで、指標と対象の名前は
 * 言葉にしない。指標、積み残しの口の仕組み、external-service のサービスを足すときは、同じ PR でここにも言葉を
 * 足す（test/system-status/health-words.test.ts が足し忘れを見つける）。言葉を変えるのは、このファイルだけでよい
 *
 * 言葉のない指標と対象（足し忘れたもの、外した指標の古い記録）は、知らせを名前と数の書き方（11。呼び名と値の
 * 書き方は health.ts の指標が持つ、決定の 12 の括弧の中）にし、説明の文を null にする
 */
import type { HealthEventRow } from "../db/health-events";
import { formatMinutes, HEALTH_METRICS } from "./health";

/** 影響を持つ悪い状態 */
type BadState = "critical" | "warning";

/** 指標（と対象）ごとの 1 組の言葉 */
export interface HealthWords {
  /** 何が起きているか（「。」なし）。知らせの title と、説明の文の始めに使う */
  happening: string;
  /** 利用者の何に響くか（「。」なし）。影響のない指標は空 */
  impact: Record<BadState, string>;
  /** 回復の言い方（「。」なし）。解けた知らせの title に使う */
  recovered: string;
  /** 値の続いている形（「。」で終える）。いちばん悪かった値から作る */
  ongoing(value: number): string;
  /** 値の解けた形（「。」で終える） */
  resolved(value: number): string;
}

/** <数>：整数を千の位ごとに「,」で区切る */
const count = (value: number) => value.toLocaleString("en-US");

/** 影響が critical と warning で同じもの */
const same = (impact: string): Record<BadState, string> => ({ critical: impact, warning: impact });

/**
 * backlog-delay の言葉（仕組みごと）。thing は値の <もの> で、起点がいちばん古い待ちの仕組みの形にする。
 * null は起点が最後に進んだ時刻の仕組みの形（決定の 2 の表の起点と合わせる）
 */
interface BacklogWords {
  happening: string;
  impact: string;
  recovered: string;
  thing: string | null;
}

const BACKLOG_WORDS: Record<string, BacklogWords> = {
  "feed-fetch": {
    happening: "フィードの取得が遅れています",
    impact: "新しい記事が届くのが遅れています",
    recovered: "フィードの取得の遅れが解消しました",
    thing: "フィード",
  },
  "discord-fetch": {
    happening: "Discord の取得が遅れています",
    impact: "Discord の新しい投稿が届くのが遅れています",
    recovered: "Discord の取得の遅れが解消しました",
    thing: "チャンネル",
  },
  "article-language": {
    happening: "記事の言語判定が遅れています",
    impact: "新しい記事を自動で訳すかが決まるのが遅れ、訳文が届くのも遅れています",
    recovered: "記事の言語判定の遅れが解消しました",
    thing: "記事",
  },
  "article-search": {
    happening: "検索の索引が遅れています",
    impact: "新しい記事が検索で見つかるまでに時間がかかっています",
    recovered: "検索の索引の遅れが解消しました",
    thing: "記事",
  },
  "article-analysis": {
    happening: "記事の解析が遅れています",
    impact: "新しい記事に自動のタグが付くのと、タグの候補に入るのが遅れています",
    recovered: "記事の解析の遅れが解消しました",
    thing: "記事",
  },
  "article-analysis-backfill": {
    happening: "記事の解析のさかのぼりが進んでいません",
    impact:
      "取り込んでから 1 日のうちに解析できなかった記事（フィードの予算で書けなかった記事を除く）と、解析の版を上げたあとの古い記事に、自動のタグが付かず、タグの候補にも入りません",
    recovered: "記事の解析のさかのぼりが進むようになりました",
    thing: null,
  },
  translation: {
    happening: "翻訳が遅れています",
    impact: "訳文が届くのが遅れています",
    recovered: "翻訳の遅れが解消しました",
    thing: "記事",
  },
  "tag-judge": {
    happening: "自動のタグ付けの判定が進んでいません",
    impact: "新しい記事に自動のタグが付くのが遅れています",
    recovered: "自動のタグ付けの判定が進むようになりました",
    thing: null,
  },
  "tag-rejudge": {
    happening: "自動のタグ付けの判定し直しが遅れています",
    impact:
      "タグや自動のタグ付けの設定を変えたあと、受信箱の記事のタグが付け直されるのが遅れています",
    recovered: "自動のタグ付けの判定し直しの遅れが解消しました",
    thing: "判定し直し",
  },
  "storage-measure": {
    happening: "保存容量の集計が進んでいません",
    impact: "集計が終わるまで、新しい記事と本文の取り込みと、容量の片付けが止まっています",
    recovered: "保存容量の集計が進むようになりました",
    thing: null,
  },
  "page-article": {
    happening: "記事の一覧のページから見つけた記事の取り込みが遅れています",
    impact: "記事の一覧のページから作るフィードの新しい記事が届くのが遅れています",
    recovered: "記事の一覧のページから見つけた記事の取り込みの遅れが解消しました",
    thing: "URL",
  },
};

function backlogWords(words: BacklogWords): HealthWords {
  const { thing } = words;
  return {
    happening: words.happening,
    impact: same(words.impact),
    recovered: words.recovered,
    ongoing: (value) =>
      thing === null
        ? `${formatMinutes(value)}進んでいません。`
        : `いちばん古い${thing}は ${formatMinutes(value)}待っています。`,
    resolved: (value) =>
      thing === null
        ? `止まっていたのは最長 ${formatMinutes(value)}でした。`
        : `いちばん長く待った${thing}は ${formatMinutes(value)}でした。`,
  };
}

/** external-service の値の形（サービスによらず同じ） */
const externalValue = {
  ongoing: (value: number) => `前に状態を記録してから ${count(value)} 件の要求が失敗しています。`,
  resolved: (value: number) => `状態を記録する間に失敗した要求は最大 ${count(value)} 件でした。`,
};

const EXTERNAL_SERVICE_WORDS: Record<string, HealthWords> = {
  "claude-api": {
    happening: "Claude API への要求が失敗しています",
    impact: { critical: "翻訳が進んでいません", warning: "一部の翻訳が遅れています" },
    recovered: "Claude API への要求が成功するようになりました",
    ...externalValue,
  },
  "discord-api": {
    happening: "Discord への要求が失敗しています",
    impact: {
      critical: "Discord の新しい投稿が届いていません",
      warning: "Discord の新しい投稿の一部が届くのが遅れています",
    },
    recovered: "Discord への要求が成功するようになりました",
    ...externalValue,
  },
  "web-push": {
    happening: "通知の送信が失敗しています",
    impact: { critical: "通知が届いていません", warning: "一部の端末に通知が届いていません" },
    recovered: "通知の送信が成功するようになりました",
    ...externalValue,
  },
};

/** 対象を分けない指標の言葉 */
const SINGLE_WORDS: Record<string, HealthWords> = {
  "storage-usage": {
    happening: "保存容量が上限に近づいています",
    impact: {
      critical:
        "古い記事の自動の片付けが始まり、検索の索引、自動のタグ付け、記事の解析が止まっています",
      warning: "検索の索引と、記事の解析の拾い直しとさかのぼりが後回しになっています",
    },
    recovered: "保存容量の使用量が下がりました",
    ongoing: (value) => `使用量は上限の ${count(value)}% です。`,
    resolved: (value) => `使用量は最大で上限の ${count(value)}% でした。`,
  },
  memory: {
    happening: "sendo のメモリの使用量が多すぎます",
    impact: same("sendo が落ちるおそれがあります"),
    recovered: "sendo のメモリの使用量が下がりました",
    ongoing: (value) => `使用量（RSS）は ${count(value)} MiB です。`,
    resolved: (value) => `使用量（RSS）は最大 ${count(value)} MiB でした。`,
  },
  "article-intake": {
    happening: "新しい記事が入っていません",
    impact: same(""),
    recovered: "新しい記事が入るようになりました",
    ongoing: (value) => `最後に記事が入ってから ${formatMinutes(value)}たっています。`,
    resolved: (value) => `記事が入らなかったのは最長 ${formatMinutes(value)}でした。`,
  },
  "feed-fetch-failure": {
    happening: "フィードの取得の多くが失敗しています",
    impact: same("新しい記事が届いていないフィードがあります"),
    recovered: "フィードの取得の失敗が減りました",
    ongoing: (value) => `直近 1 時間に取得したフィードの ${count(value)}% が失敗しています。`,
    resolved: (value) => `失敗したフィードの割合は最大 ${count(value)}% でした。`,
  },
  "sampling-stall": {
    happening: "sendo の定期の処理が止まっています",
    impact: same(
      "ほかの健全性の指標の判定が止まっています。フィードの取得も止まっているおそれがあります",
    ),
    recovered: "sendo の定期の処理が動くようになりました",
    ongoing: (value) => `最後に状態を記録してから ${formatMinutes(value)}たっています。`,
    resolved: (value) => `状態を記録できなかったのは最長 ${formatMinutes(value)}でした。`,
  },
};

/** 仕事の種類ごとの指標の言葉。<種類> に仕事の種類の名前をそのまま入れる */
const JOB_WORDS: Record<string, (type: string) => HealthWords> = {
  "job-queue-delay": (type) => ({
    happening: `仕事（${type}）が待たされています`,
    impact: same("取得や通知の送信など、裏の処理が遅れているおそれがあります"),
    recovered: `仕事（${type}）の待ちが解消しました`,
    ongoing: (value) => `いちばん古い仕事は ${formatMinutes(value)}待っています。`,
    resolved: (value) => `いちばん長く待った仕事は ${formatMinutes(value)}でした。`,
  }),
  "job-gave-up": (type) => ({
    happening: `仕事（${type}）が失敗し、やり直しを諦めました`,
    impact: same("諦めた仕事の分の処理が行われていません"),
    recovered: `仕事（${type}）を諦めることがなくなりました`,
    ongoing: (value) => `直近 1 時間に ${count(value)} 件を諦めています。`,
    resolved: (value) => `直近 1 時間に諦めた仕事は最大 ${count(value)} 件でした。`,
  }),
  "job-lease-expired": (type) => ({
    happening: `仕事（${type}）が途中で止まり、消されました`,
    impact: same(
      "消した仕事の分の処理が行われていません。sendo がメモリ不足などで落ちているおそれがあります",
    ),
    recovered: `仕事（${type}）が途中で止まることがなくなりました`,
    ongoing: (value) => `直近 1 時間に ${count(value)} 件が途中で止まっています。`,
    resolved: (value) => `直近 1 時間に途中で止まった仕事は最大 ${count(value)} 件でした。`,
  }),
};

/** 言葉の引き方の種類。足し忘れのテストが、指標ごとに対象の集まりと照らすのに使う */
export const HEALTH_WORDS_TARGETS = {
  /** 対象を分けない指標 */
  single: Object.keys(SINGLE_WORDS),
  /** backlog-delay の仕組み */
  backlog: Object.keys(BACKLOG_WORDS),
  /** external-service のサービス */
  externalService: Object.keys(EXTERNAL_SERVICE_WORDS),
  /** 仕事の種類ごとの指標 */
  job: Object.keys(JOB_WORDS),
} as const;

/** 起点が最後に進んだ時刻の形の仕組み（足し忘れのテストが、決定の 2 の表の起点と照らす） */
export const PROGRESS_FORM_BACKLOGS: readonly string[] = Object.entries(BACKLOG_WORDS)
  .filter(([, words]) => words.thing === null)
  .map(([name]) => name);

const own = <T>(record: Record<string, T>, key: string): T | undefined =>
  Object.hasOwn(record, key) ? record[key] : undefined;

/** 指標と対象の言葉。言葉がなければ undefined */
export function healthWords(metric: string, target: string): HealthWords | undefined {
  if (metric === "backlog-delay") {
    const words = own(BACKLOG_WORDS, target);
    return words === undefined ? undefined : backlogWords(words);
  }
  if (metric === "external-service") return own(EXTERNAL_SERVICE_WORDS, target);
  const job = own(JOB_WORDS, metric);
  if (job !== undefined) return target === "" ? undefined : job(target);
  return target === "" ? own(SINGLE_WORDS, metric) : undefined;
}

const isBad = (state: string): state is BadState => state === "critical" || state === "warning";

/** 「影響。」。影響が空なら空 */
const impactSentence = (words: HealthWords, state: BadState) =>
  words.impact[state] === "" ? "" : `${words.impact[state]}。`;

/**
 * 説明の文（決定の 6、10）。「何が起きているか。影響。」（影響が空なら「何が起きているか。」）で、値は入れない。
 * warning と critical のときだけ作り、ok と unknown と、言葉のない指標と対象は null
 */
export function describeHealth(metric: string, target: string, state: string): string | null {
  if (!isBad(state)) return null;
  const words = healthWords(metric, target);
  if (words === undefined) return null;
  return `${words.happening}。${impactSentence(words, state)}`;
}

/** 知らせの印（決定の 11） */
const MARKS: Record<BadState, string> = { critical: "[要対応]", warning: "[注意]" };
const RECOVERED_MARK = "[回復]";

/** 言葉のない指標と対象の、状態の言い方（名前と数の書き方。決定の 11） */
const FALLBACK_STATE_WORDS: Record<BadState, string> = { critical: "危険", warning: "注意" };

/** 言葉のない指標と対象の、いちばん悪かった値の書き方。指標を外したあとの記録は、数と単位をそのまま */
function fallbackWorst(event: HealthEventRow): string | null {
  if (event.worstValue === null) return null;
  const metric = HEALTH_METRICS.find((candidate) => candidate.name === event.metric);
  if (metric !== undefined) return metric.describeWorst(event.worstValue);
  return `値は最大 ${event.worstValue}${event.unit === null ? "" : ` ${event.unit}`}`;
}

/**
 * 記録の行から、知らせの title と body を作る（決定の 11）。続いていれば悪い状態の知らせ（印と影響は最後の
 * 状態、長さは始めてから最後に悪かった標本まで）、終えていれば解けた知らせ（長さは始めてから終えた標本まで）。
 * 値はいちばん悪かった値
 */
export function healthAlertText(event: HealthEventRow): { title: string; body: string } {
  const lasted = (until: Date) =>
    formatMinutes(Math.max(0, Math.floor((until.getTime() - event.startedAt.getTime()) / 60_000)));
  const words = healthWords(event.metric, event.target);
  if (words !== undefined) {
    if (event.endedAt === null) {
      const value = event.worstValue === null ? "" : words.ongoing(event.worstValue);
      return {
        title: `${MARKS[event.lastState]} ${words.happening}`,
        body: `${impactSentence(words, event.lastState)}${value}この状態が ${lasted(event.lastBadAt)}続いています。`,
      };
    }
    const value = event.worstValue === null ? "" : words.resolved(event.worstValue);
    return {
      title: `${RECOVERED_MARK} ${words.recovered}`,
      body: `${lasted(event.endedAt)}続いていました。${value}`,
    };
  }
  const label =
    HEALTH_METRICS.find((metric) => metric.name === event.metric)?.label ?? event.metric;
  const worst = fallbackWorst(event);
  return {
    title: event.target === "" ? label : `${label} · ${event.target}`,
    body:
      event.endedAt === null
        ? `悪い状態が ${lasted(event.lastBadAt)}続き、${FALLBACK_STATE_WORDS[event.lastState]}です${worst === null ? "" : `（${worst}）`}`
        : `解けました（悪い状態は ${lasted(event.endedAt)}続きました${worst === null ? "" : `。${worst}`}）`,
  };
}
