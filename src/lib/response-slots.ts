/**
 * 同時に送っている応答の枠（docs/decisions/content.md の 29。PDF を配る API）。利用者ごとと全体の数を、HTTP と仕事が
 * 動く同じプロセスのメモリに持つ（docs/decisions/container.md の 7）。
 *
 * 枠は、取ったときから、送り終えるか、相手が切断するか、期限で打ち切るか、送る前に終わるまで持つ。返すのは 1 回だけ
 * （何度呼んでも 1 回分しか返さない）
 */
export interface ResponseSlots {
  /** 枠を取る。どちらかの上限に達していれば null。取れたら、枠を返す関数を返す */
  acquire(userId: string): (() => void) | null;
  /** 今使っている枠の数（テストと確かめ用） */
  inUse(): { total: number; byUser: (userId: string) => number };
}

export function createResponseSlots(limits: { perUser: number; total: number }): ResponseSlots {
  const byUser = new Map<string, number>();
  let total = 0;
  return {
    acquire(userId) {
      const mine = byUser.get(userId) ?? 0;
      if (total >= limits.total || mine >= limits.perUser) return null;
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

/**
 * 送る本文を包み、送り終えたとき・相手が切断したとき・送り始めてから timeoutMs で打ち切ったとき・読む途中で失敗した
 * ときに、元の本文を閉じて release を呼ぶ（docs/decisions/content.md の 29）。signal は要求の中断の合図で、応答を書き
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
