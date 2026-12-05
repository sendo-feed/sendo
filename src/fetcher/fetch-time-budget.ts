import { FIXED_VALUES } from "../platform/config-values";

/*
 * 外への取得の時間の予算（docs/decisions/fetch.md の 3）。裏の仕事の取得のもと（その仕事のもとのフィード。Discord は
 * 購読ごとのフィード）ごとに、ホストを問わず、相手の応答を待った時間の合計を数える。
 *
 * - 記録は、取得を終えた（読み終えたか切れた）時刻に、その取得の長さの全部を 1 つ入れる。長さを測るのは、共通の取得の
 *   仕組み（fetch-kinds.ts の ExternalFetch）
 * - 直近の窓の記録は、記録した時刻が「今 − 窓」より後のもの（ちょうど窓の長さ前のものは含めない）。その合計が予算以上の
 *   もとを、使い切ったもととする。ジョブの表は、使い切ったもとの仕事を後回しにする（同じく 4。job-queue.ts）
 * - 取得のもとは、取得に使う fetch に印として付ける（withFetchSource）。取得のジョブ（jobs/index.ts の runJob）が、
 *   仕事のもとのフィードの印を付けた fetch を仕事に渡す。印のない fetch（読者が開いたときの取得、購読の手続き）は
 *   数えない。取得を裏の仕事と読者とで共有するときは、送った側の fetch で取るので、送った側に数え、合流した側には
 *   数えない（同じく 3）。fetch を包んで別の fetch を作るときは、inheritFetchSource で印を写す
 * - プロセスのメモリに持つ（同じホストへの順番と robots.txt の結果と同じ）。起動し直すと空からになる。記録が窓を過ぎた
 *   もとは捨てる
 */

/** 窓の長さ */
export const FETCH_SOURCE_WINDOW_MS = FIXED_VALUES.fetchSourceWindowMinutes.value * 60 * 1000;

/** 窓の中の予算 */
export const FETCH_SOURCE_BUDGET_MS = FIXED_VALUES.fetchSourceBudgetMinutes.value * 60 * 1000;

type FetchRecord = { at: number; ms: number };

/** 取得のもとごとの、相手の応答を待った時間の記録 */
export class FetchTimeBudget {
  readonly #records = new Map<string, FetchRecord[]>();
  readonly #now: () => number;

  constructor(options: { now?: () => number } = {}) {
    this.#now = options.now ?? (() => Date.now());
  }

  /** 取得の長さを測る時計（ミリ秒） */
  now(): number {
    return this.#now();
  }

  /** 取得を終えた時刻（省くと今）に、その取得の長さを記録する */
  record(source: string, ms: number, at: number = this.#now()): void {
    const records = this.#live(source, at) ?? [];
    records.push({ at, ms: Math.max(0, ms) });
    this.#records.set(source, records);
  }

  /** at の時点の、直近の窓の合計 */
  total(source: string, at: number): number {
    return (this.#live(source, at) ?? []).reduce((sum, record) => sum + record.ms, 0);
  }

  /** at の時点で、予算を使い切ったか（合計がちょうど予算のときを含める） */
  exhausted(source: string, at: number): boolean {
    return this.total(source, at) >= FETCH_SOURCE_BUDGET_MS;
  }

  /** at の時点で予算を使い切ったもと。記録が窓を過ぎたもとは、ここで捨てる */
  exhaustedSources(at: number): string[] {
    const exhausted: string[] = [];
    for (const source of [...this.#records.keys()]) {
      if (this.exhausted(source, at)) exhausted.push(source);
    }
    return exhausted;
  }

  /** 窓の中の記録だけを残して返す。残らなければ、もとごと捨てて undefined */
  #live(source: string, at: number): FetchRecord[] | undefined {
    const records = this.#records.get(source);
    if (records === undefined) return undefined;
    const since = at - FETCH_SOURCE_WINDOW_MS;
    const live = records.filter((record) => record.at > since);
    if (live.length === 0) {
      this.#records.delete(source);
      return undefined;
    }
    if (live.length !== records.length) this.#records.set(source, live);
    return live;
  }
}

/** プロセスの中で 1 つの予算。ジョブの表と取得のジョブが同じものを使う */
export const fetchTimeBudget = new FetchTimeBudget();

/** fetch に付ける、取得のもとの印 */
export type FetchSource = { source: string; budget: FetchTimeBudget };

const FETCH_SOURCE = Symbol("fetchSource");
const UNTAGGED = Symbol("untaggedFetch");

type TaggedFetch = typeof fetch & { [FETCH_SOURCE]?: FetchSource; [UNTAGGED]?: typeof fetch };

/** fetch に付いた取得のもとの印。なければ null（数えない取得） */
export function fetchSourceOf(fetcher: typeof fetch): FetchSource | null {
  return (fetcher as TaggedFetch)[FETCH_SOURCE] ?? null;
}

/**
 * 印を付ける前の fetch。印を付けた fetch は仕事ごとに別のものになるので、fetch ごとに取得を共有するとき（Discord の
 * 権限の照会）は、これで比べる
 */
export function untaggedFetch(fetcher: typeof fetch): typeof fetch {
  return (fetcher as TaggedFetch)[UNTAGGED] ?? fetcher;
}

/** from に付いた印を、to に写した fetch を返す（fetch を包んで別の fetch を作るとき）。印がなければ to のまま */
export function inheritFetchSource(from: typeof fetch, to: typeof fetch): typeof fetch {
  const tag = fetchSourceOf(from);
  return tag === null ? to : tagged(to, tag);
}

/**
 * platform の fetch に、取得のもとの印を付けた platform を返す。これで取った裏の仕事の取得を、そのもとの予算に数える
 */
export function withFetchSource<P extends { fetch: typeof fetch }>(
  platform: P,
  source: string,
  budget: FetchTimeBudget = fetchTimeBudget,
): P {
  return { ...platform, fetch: tagged(platform.fetch, { source, budget }) };
}

function tagged(fetcher: typeof fetch, tag: FetchSource): typeof fetch {
  const wrapped = ((input, init) => fetcher(input, init)) as TaggedFetch;
  wrapped[FETCH_SOURCE] = tag;
  wrapped[UNTAGGED] = untaggedFetch(fetcher);
  return wrapped;
}
