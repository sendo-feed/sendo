/**
 * 同じホストへの取得を、1 つずつ順に動かす（docs/decisions/content.md の 17）。
 *
 * - 同じホストの取得は、同時に 1 つだけ。前の取得が終わってから intervalMs 空けて、次を始める
 * - 待っている取得は、並んだ順に動かす。ただし interactive（読者が開いたとき）は、background
 *   （抜く仕事）より前に並べる。並んだあとで interactive に上げることもできる（GateTicket.promote）
 * - 数えるのはプロセスのメモリ。Sendo は 1 つのプロセスで動く（docs/decisions/container.md の 7）
 *   ので、それで全体を絞れる
 * - ジョブの表が外の仕事を取り出す前に、そのホストの取得が動いているか、前の取得から間隔が空いていないかを
 *   waitBeforeStart で確かめる（docs/decisions/jobs.md の 2）。そのために、前の取得にかかった長さを覚える
 * - 確かめて取り出した仕事は、取りにいき始めるまでの間（ジョブの表から取り出してから、仕事がこの順番に並ぶまで）も、
 *   そのホストを取得中とみなすように reserve で予約する。そのホストの取得が始まるか、仕事が終わって予約を返したら
 *   外す。これがないと、同じ回に取り出した同じホストの仕事がどちらも通り、2 本目が枠と予算を持ったまま列で待つ
 * - 間隔は、テストだけ overrideInterval で差し替えられる（間隔を確かめないテストが、本番と同じ間隔を実際に待たないように）。
 *   覚えたホストの記録も、テストだけ forgetHosts で捨てられる（偽の時計で進めた時刻を、実の時計のテストに残さないように）
 */

export type GatePriority = "interactive" | "background";

/**
 * 順番を待つ取得の札。待っている間に promote すると、interactive の位置へ並び直す
 * （抜く仕事が待っている記事を、読者が開いたとき）
 */
export class GateTicket {
  #priority: GatePriority;
  /** 並んでいる間だけ、HostGate が入れる */
  onPromote: (() => void) | undefined;

  constructor(priority: GatePriority) {
    this.#priority = priority;
  }

  get priority(): GatePriority {
    return this.#priority;
  }

  promote(): void {
    if (this.#priority === "interactive") return;
    this.#priority = "interactive";
    this.onPromote?.();
  }
}

type Waiter = { ticket: GateTicket; resolve: () => void };

type HostState = {
  /** 取得が動いているか（順番を渡している間も含む） */
  busy: boolean;
  waiters: Waiter[];
  /** 前の取得が終わった時刻 */
  lastEndAt: number;
  /** 今の取得を始めた時刻（順番を受け取り、間隔を空け終えた時刻） */
  startedAt: number;
  /** 前の取得にかかった長さ。まだ終えた取得がなければ null */
  lastDurationMs: number | null;
  /** 取り出したが、まだ取りにいき始めていない仕事の予約 */
  reservations: Set<object>;
};

/** 使い終わったホストの記録を見直す数。これを超えたら、間隔が過ぎたホストの記録を捨てる */
const SWEEP_THRESHOLD = 1000;

export class HostGate {
  readonly #hosts = new Map<string, HostState>();
  #intervalMs: number;
  readonly #now: () => number;
  readonly #sleep: (ms: number) => Promise<void>;

  constructor(options: {
    intervalMs: number;
    /** テストで差し替える */
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
  }) {
    this.#intervalMs = options.intervalMs;
    this.#now = options.now ?? (() => Date.now());
    this.#sleep =
      options.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  }

  /** 前の取得が終わってから、次を始めるまで空ける長さ */
  get intervalMs(): number {
    return this.#intervalMs;
  }

  /**
   * 間隔を差し替え、元に戻す関数を返す。テストで、モジュールに 1 つの順番（polite-fetch.ts の hostGate）の間隔を、
   * 間隔を確かめないテストの間だけ縮めるためのもの（test/helpers.ts の useHostGateInterval）。本番では呼ばない
   */
  overrideInterval(ms: number): () => void {
    const previous = this.#intervalMs;
    this.#intervalMs = ms;
    return () => {
      this.#intervalMs = previous;
    };
  }

  /**
   * 覚えているホストの記録（前の取得が終わった時刻など）をすべて捨てる。テストで、偽の時計で進めた時刻（実の時刻より
   * 先）を覚えたまま、実の時計で動くあとのテストに残さないためのもの（test/helpers.ts の runWithFakeClock）。
   * 動いている取得と待っている取得は、それぞれが持つ記録で最後まで動く。本番では呼ばない
   */
  forgetHosts(): void {
    this.#hosts.clear();
  }

  /**
   * ホストの順番を待ってから task を動かす。task が終われば（失敗しても）、次に順番を渡す。
   *
   * options.signal が、順番を待つ間か、前の取得との間隔を空けている間に中断されたら、task を動かさずに
   * signal.reason を投げる（待ちの列から外し、順番を渡されていれば次に渡す）。task を動かし始めたあとの中断は
   * 見ない（task の中で扱う）
   */
  async run<T>(
    host: string,
    ticket: GateTicket | GatePriority,
    task: () => Promise<T>,
    options: { signal?: AbortSignal } = {},
  ): Promise<T> {
    const state = await this.#acquire(
      host,
      typeof ticket === "string" ? new GateTicket(ticket) : ticket,
      options.signal,
    );
    try {
      return await task();
    } finally {
      this.#release(state);
    }
  }

  async #acquire(host: string, ticket: GateTicket, signal?: AbortSignal): Promise<HostState> {
    signal?.throwIfAborted();
    const state = this.#stateOf(host);
    if (state.busy) {
      const { waiters } = state;
      // 前の取得から順番を渡されるまで待つ（渡されたときも busy のまま）
      let onAbort: (() => void) | undefined;
      try {
        await new Promise<void>((resolve, reject) => {
          const waiter = { ticket, resolve };
          enqueue(waiters, waiter);
          ticket.onPromote = () => {
            const index = waiters.indexOf(waiter);
            if (index === -1) return;
            waiters.splice(index, 1);
            enqueue(waiters, waiter);
          };
          onAbort = () => {
            // まだ列にいれば外して投げる。順番を渡されたあと（列にいない）なら、受け取ってから下で確かめる
            const index = waiters.indexOf(waiter);
            if (index === -1) return;
            waiters.splice(index, 1);
            reject(signal?.reason);
          };
          signal?.addEventListener("abort", onAbort, { once: true });
        });
      } finally {
        ticket.onPromote = undefined;
        if (onAbort) signal?.removeEventListener("abort", onAbort);
      }
    } else {
      state.busy = true;
    }
    const wait = state.lastEndAt + this.#intervalMs - this.#now();
    if (wait > 0) await this.#sleep(wait);
    if (signal?.aborted) {
      // 順番は受け取ったが、取りにいかない。取得をしていないので、間隔の起点（lastEndAt）は変えずに次へ渡す
      this.#handOver(state);
      throw signal.reason;
    }
    state.startedAt = this.#now();
    // そのホストの取得が始まったので、いちばん古い予約を外す（以後は busy で取得中と分かる）
    const reserved = state.reservations.values().next();
    if (!reserved.done) state.reservations.delete(reserved.value);
    return state;
  }

  /** ホストの記録。なければ作る */
  #stateOf(host: string): HostState {
    let state = this.#hosts.get(host);
    if (state === undefined) {
      this.#sweep();
      state = {
        busy: false,
        waiters: [],
        lastEndAt: Number.NEGATIVE_INFINITY,
        startedAt: Number.NEGATIVE_INFINITY,
        lastDurationMs: null,
        reservations: new Set(),
      };
      this.#hosts.set(host, state);
    }
    return state;
  }

  #release(state: HostState): void {
    state.lastEndAt = this.#now();
    state.lastDurationMs = Math.max(0, state.lastEndAt - state.startedAt);
    this.#handOver(state);
  }

  /**
   * 今そのホストへ取りにいくと、順番を待つか（取得が動いているか、前の取得が終わってから間隔が空いていない）。待つなら、
   * 積み直して先へ送る長さ（前の取得にかかった長さ ＋ 間隔。maxMs で切る。前の取得の記録がなければ間隔）を返し、
   * 待たないなら null を返す（docs/decisions/jobs.md の 2）。何も変えない
   */
  waitBeforeStart(host: string, maxMs: number): number | null {
    const state = this.#hosts.get(host);
    if (state === undefined) return null;
    if (
      !state.busy &&
      state.reservations.size === 0 &&
      state.lastEndAt + this.#intervalMs <= this.#now()
    ) {
      return null;
    }
    return Math.min((state.lastDurationMs ?? 0) + this.#intervalMs, maxMs);
  }

  /**
   * 取り出した仕事が、まだ取りにいき始めていないホストを予約する（waitBeforeStart が取得中とみなす）。返した関数で、
   * まだ外れていなければ外す（仕事が終わったとき。何度呼んでもよい）
   */
  reserve(host: string): () => void {
    const state = this.#stateOf(host);
    const token = {};
    state.reservations.add(token);
    const { reservations } = state;
    return () => {
      reservations.delete(token);
    };
  }

  /** 待っている次の取得に順番を渡す。いなければ空ける */
  #handOver(state: HostState): void {
    const next = state.waiters.shift();
    if (next) next.resolve();
    else state.busy = false;
  }

  /** 動いておらず、間隔も過ぎたホストの記録を捨てる（記録が増え続けないように） */
  #sweep(): void {
    if (this.#hosts.size < SWEEP_THRESHOLD) return;
    const now = this.#now();
    for (const [host, state] of this.#hosts) {
      if (
        !state.busy &&
        state.reservations.size === 0 &&
        state.lastEndAt + this.#intervalMs <= now
      ) {
        this.#hosts.delete(host);
      }
    }
  }
}

/** 並ぶ。interactive は、最初の background の前に入れる（interactive どうしは来た順） */
function enqueue(waiters: Waiter[], waiter: Waiter): void {
  const index =
    waiter.ticket.priority === "interactive"
      ? waiters.findIndex((w) => w.ticket.priority === "background")
      : -1;
  if (index === -1) waiters.push(waiter);
  else waiters.splice(index, 0, waiter);
}
