import { FIXED_VALUES } from "../platform/config-values";

/**
 * Rust の作業の領域（docs/decisions/jobs.md の 2）。本文の画像の照合のデコード（docs/decisions/content.md の 20、21。
 * sendo のプロセスの中）と、PDF の文字を抜く子のプロセス（同じく 31。メモリを OS で 400MiB に限る）は、1 つで
 * 最大 400MiB を使うので、外の仕事の全体で同時に rustWorkAreaConcurrencyCount（1）つまでにする。メモリの予算
 * （FETCH_JOBS_MEMORY_MIB）では数えない。
 *
 * - 外の仕事は、1 回の照合か 1 回の PDF の抜き出しの前に取り、Rust の処理か子のプロセスが実際に終わったとき
 *   （渡した処理の Promise が決まったとき）に返す。JavaScript の側の時間切れでは返さない。渡す処理は、照合なら
 *   Rust の処理が終わるまで決まらないもの（napi-rs の AsyncTask）、PDF なら子のプロセスが終わるまで決まらないもの
 *   （platform.pdfText。止めたときも、子が終わってから決まる）にし、時間の競争は、ここで包んだ外側でする。子の
 *   プロセスを起こせなかったときは、すぐに決まるので、すぐに返す
 * - 空いていなければ、仕事の枠と予算を持ったまま待つ。待っている処理は並んだ順に動かす
 * - 読者が開いたときの抜き取り（docs/decisions/content.md の 10、14）は使わない（呼ぶ側が渡さない）
 * - 数えるのはプロセスのメモリ。sendo は 1 つのプロセスで動く（docs/decisions/container.md の 7）
 */
export class RustWorkArea {
  readonly #capacity: number;
  #inUse = 0;
  readonly #waiters: (() => void)[] = [];

  constructor(capacity: number) {
    this.#capacity = capacity;
  }

  /** 今使っている数（テストで見る） */
  get inUse(): number {
    return this.#inUse;
  }

  /** 空くのを待っている数（テストで見る） */
  get waiting(): number {
    return this.#waiters.length;
  }

  /** 領域を 1 つ取ってから task を動かし、task が決まったら（失敗しても）返す */
  async run<T>(task: () => Promise<T>): Promise<T> {
    await this.#acquire();
    try {
      return await task();
    } finally {
      this.#release();
    }
  }

  #acquire(): Promise<void> {
    if (this.#inUse < this.#capacity) {
      this.#inUse++;
      return Promise.resolve();
    }
    // 返す側が数を減らさずに渡す（並んだ順を守り、割り込ませない）
    return new Promise((resolve) => this.#waiters.push(resolve));
  }

  #release(): void {
    const next = this.#waiters.shift();
    if (next) next();
    else this.#inUse--;
  }
}

/** 外の仕事の全体で分け合う、Rust の作業の領域 */
export const rustWorkArea = new RustWorkArea(FIXED_VALUES.rustWorkAreaConcurrencyCount.value);
