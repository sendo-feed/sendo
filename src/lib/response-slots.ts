import { FIXED_VALUES } from "../platform/config-values";

/**
 * 長く続く応答の枠（docs/decisions/long-responses.md）。入口ごとに、利用者ごとと全体の数を、HTTP と仕事が動く同じ
 * プロセスのメモリに持つ（docs/decisions/container.md の 7）。DB には持たない。
 *
 * 枠は、取ったときから、送り終えるか、相手が切断するか、期限で打ち切るか、送る前に終わるまで持つ。返すのは 1 回だけ
 * （何度呼んでも 1 回分しか返さない）。WebSocket の 2 つ（同期の通知と管理者の知らせ）は、接続そのものを数えるので
 * ここを使わない（platform/node/sync-updates.ts、status-updates.ts）
 */
export interface ResponseSlots {
  /** 枠を取る。どちらかの上限に達していれば null。取れたら、枠を返す関数を返す */
  acquire(userId: string): (() => void) | null;
  /** 今使っている枠の数（テストと確かめ用） */
  inUse(): { total: number; byUser: (userId: string) => number };
}

/** perUser を省くと、全体だけで数える（読者が開いたときの全文の抜き取り。決定の 4） */
export function createResponseSlots(limits: { perUser?: number; total: number }): ResponseSlots {
  const byUser = new Map<string, number>();
  let total = 0;
  return {
    acquire(userId) {
      const mine = byUser.get(userId) ?? 0;
      if (total >= limits.total) return null;
      if (limits.perUser !== undefined && mine >= limits.perUser) return null;
      total++;
      byUser.set(userId, mine + 1);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        total--;
        const left = (byUser.get(userId) ?? 1) - 1;
        if (left <= 0) byUser.delete(userId);
        else byUser.set(userId, left);
      };
    },
    inUse() {
      return { total, byUser: (userId) => byUser.get(userId) ?? 0 };
    },
  };
}

/** 枠で数える入口（決定の 2 の表。WebSocket の 2 つを除く） */
export type LongResponseEntry = "pdf" | "image" | "pageContentOnOpen" | "subscribe" | "discord";

const LIMITS: Record<LongResponseEntry, { perUser?: number; total: number }> = {
  pdf: {
    perUser: FIXED_VALUES.pdfResponsesPerUserCount.value,
    total: FIXED_VALUES.pdfResponsesCount.value,
  },
  image: {
    perUser: FIXED_VALUES.imageResponsesPerUserCount.value,
    total: FIXED_VALUES.imageResponsesCount.value,
  },
  pageContentOnOpen: { total: FIXED_VALUES.pageContentOnOpenCount.value },
  subscribe: {
    perUser: FIXED_VALUES.subscribeRequestsPerUserCount.value,
    total: FIXED_VALUES.subscribeRequestsCount.value,
  },
  discord: {
    perUser: FIXED_VALUES.discordRequestsPerUserCount.value,
    total: FIXED_VALUES.discordRequestsCount.value,
  },
};

/** 送り始めてから送り終えるまでの期限（PDF と画像）と、リクエスト全体の期限（購読と Discord の手続き）。ミリ秒 */
export const LONG_RESPONSE_TIMEOUT_MS = {
  pdf: FIXED_VALUES.pdfResponseMinutes.value * 60_000,
  image: FIXED_VALUES.imageResponseMinutes.value * 60_000,
  subscribe: FIXED_VALUES.subscribeRequestMinutes.value * 60_000,
  discord: FIXED_VALUES.discordRequestMinutes.value * 60_000,
} as const;

/** 上限に当たったときに、取り直すまで待たせる秒数（決定の 3 は、秒数を使う場所に置く） */
export const LONG_RESPONSE_RETRY_AFTER_SECONDS = 5;

/**
 * 入口ごとの枠。持ち主（Platform）ごとに 1 組（本番では 1 つ。テストでは Platform を作るたびに新しくなる）
 */
const slotsByOwner = new WeakMap<object, Map<LongResponseEntry, ResponseSlots>>();

export function longResponseSlots(owner: object, entry: LongResponseEntry): ResponseSlots {
  let entries = slotsByOwner.get(owner);
  if (entries === undefined) {
    entries = new Map();
    slotsByOwner.set(owner, entries);
  }
  let slots = entries.get(entry);
  if (slots === undefined) {
    slots = createResponseSlots(LIMITS[entry]);
    entries.set(entry, slots);
  }
  return slots;
}

/**
 * リクエスト全体の期限（購読の手続きと Discord の手続き。決定の 3）。timeoutMs たつか、相手が切断する（clientSignal）と
 * signal が中断される。終えたら dispose を呼ぶ
 */
export function startRequestDeadline(
  timeoutMs: number,
  clientSignal?: AbortSignal,
): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController();
  const abort = () => controller.abort(new Error("the request took too long or was cancelled"));
  const timer = setTimeout(abort, timeoutMs);
  if (clientSignal?.aborted) abort();
  else clientSignal?.addEventListener("abort", abort, { once: true });
  return {
    signal: controller.signal,
    dispose() {
      clearTimeout(timer);
      clientSignal?.removeEventListener("abort", abort);
    },
  };
}

/** signal が中断されたら、取得（本体を読むのも）をやめる fetch にする */
export function abortableFetch(fetcher: typeof fetch, signal: AbortSignal): typeof fetch {
  return (input, init) =>
    fetcher(input, {
      ...init,
      signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal,
    });
}

/**
 * 送る本文を包み、送り終えたとき・相手が切断したとき・送り始めてから timeoutMs で打ち切ったとき・読む途中で失敗した
 * ときに、元の本文を閉じて release を呼ぶ（docs/decisions/long-responses.md の 3）。signal は要求の中断の合図で、応答を書き
 * 始める前に相手が切断したときも、ここで閉じて返す（HTTP のサーバーは、書き始める前の切断では本文を取り消さない）
 */
export function guardResponseBody(
  source: ReadableStream<Uint8Array>,
  options: { release: () => void; timeoutMs: number; signal?: AbortSignal },
): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let finished = false;
  let removeAbort: (() => void) | undefined;
  const finish = () => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    removeAbort?.();
    options.release();
  };
  return new ReadableStream<Uint8Array>(
    {
      start(controller) {
        // 相手はもう切れているので、エラーにせず閉じる（エラーにすると、HTTP のサーバーが切断のたびに応答の失敗として
        // 記録する）
        const abort = () => {
          if (finished) return;
          finish();
          reader.cancel().catch(() => {});
          controller.close();
        };
        if (options.signal?.aborted) {
          abort();
          return;
        }
        options.signal?.addEventListener("abort", abort, { once: true });
        removeAbort = () => options.signal?.removeEventListener("abort", abort);
        timer = setTimeout(() => {
          if (finished) return;
          finish();
          reader.cancel().catch(() => {});
          controller.error(new Error("the response took too long to send"));
        }, options.timeoutMs);
      },
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (finished) return;
          if (done) {
            finish();
            controller.close();
            return;
          }
          controller.enqueue(value);
        } catch (error) {
          if (finished) return;
          finish();
          controller.error(error);
        }
      },
      async cancel(reason) {
        finish();
        await reader.cancel(reason).catch(() => {});
      },
    },
    { highWaterMark: 0 },
  );
}
