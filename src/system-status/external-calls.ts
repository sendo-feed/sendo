/**
 * 外のサービスへの要求と失敗の数（docs/decisions/system-status.md の 3、12 の external-service）。デプロイする
 * 人が鍵を設定する外のサービス（Claude API、Discord の REST API を Bot のトークンで呼ぶもの、Web Push の
 * プッシュサービス）への要求を、緩衝層の fetch で送る 1 回ごとに数える。数はプロセスのメモリに持ち、標本の行を
 * 入れたら、その分を引く（取れなかった標本の分は、次の標本に入る）。起動し直すと 0 から数える。
 *
 * 失敗の種類は、応答の状態コード（"503" など）か、応答がないこと（"no_response"）だけにする。送り先、
 * エンドポイント、メッセージは持たない（決定の 6）
 */

export const EXTERNAL_SERVICES = ["claude-api", "discord-api", "web-push"] as const;
export type ExternalService = (typeof EXTERNAL_SERVICES)[number];

/** 応答がない（つながらない、時間切れ）ときの失敗の種類 */
export const NO_RESPONSE = "no_response";

/** 1 回の要求の結果 */
export type ExternalCallOutcome =
  | { failed: false }
  | {
      failed: true;
      /** 応答の状態コードの文字列か、NO_RESPONSE */
      kind: string;
      /** Web Push の送り先の登録の ID（失敗が何台にわたるかを数えるため）。ほかのサービスは持たない */
      registrationId?: string;
    };

/** サービスごとの数 */
export interface ExternalCallCounts {
  service: ExternalService;
  /** 要求の数 */
  requests: number;
  /** 失敗の種類ごとの数（失敗のない種類は載せない） */
  failures: Record<string, number>;
  /** 失敗した要求の送り先の登録の数（web-push だけ。ほかは 0） */
  failedRegistrations: number;
}

export interface ExternalCallCounter {
  /** 要求を 1 回数える。数えることで、もとの要求の結果を変えない */
  record(service: ExternalService, outcome: ExternalCallOutcome): void;
  /** 今の数。どのサービスも、要求がなくても載せる */
  snapshot(): ExternalCallCounts[];
  /** 標本に入れた分を引く。引いたあとに数えた分は残る */
  subtract(taken: readonly ExternalCallCounts[]): void;
}

interface Tally {
  requests: number;
  failures: Map<string, number>;
  /** 失敗した登録ごとの、失敗の数 */
  failedRegistrations: Map<string, number>;
}

export function createExternalCallCounter(): ExternalCallCounter {
  const tallies = new Map<ExternalService, Tally>(
    EXTERNAL_SERVICES.map((service) => [
      service,
      { requests: 0, failures: new Map(), failedRegistrations: new Map() },
    ]),
  );
  const tallyOf = (service: ExternalService) => tallies.get(service) as Tally;
  /** 登録ごとの失敗の数を、引いた分だけ減らすため、snapshot が返した登録を覚える */
  const snapshotRegistrations = new WeakMap<ExternalCallCounts, Map<string, number>>();
  return {
    record(service, outcome) {
      const tally = tallyOf(service);
      tally.requests += 1;
      if (!outcome.failed) return;
      tally.failures.set(outcome.kind, (tally.failures.get(outcome.kind) ?? 0) + 1);
      if (outcome.registrationId !== undefined) {
        tally.failedRegistrations.set(
          outcome.registrationId,
          (tally.failedRegistrations.get(outcome.registrationId) ?? 0) + 1,
        );
      }
    },
    snapshot() {
      return EXTERNAL_SERVICES.map((service) => {
        const tally = tallyOf(service);
        const counts: ExternalCallCounts = {
          service,
          requests: tally.requests,
          failures: Object.fromEntries(tally.failures),
          failedRegistrations: tally.failedRegistrations.size,
        };
        snapshotRegistrations.set(counts, new Map(tally.failedRegistrations));
        return counts;
      });
    },
    subtract(taken) {
      for (const counts of taken) {
        const tally = tallyOf(counts.service);
        tally.requests = Math.max(0, tally.requests - counts.requests);
        for (const [kind, count] of Object.entries(counts.failures)) {
          const left = (tally.failures.get(kind) ?? 0) - count;
          if (left > 0) tally.failures.set(kind, left);
          else tally.failures.delete(kind);
        }
        for (const [id, count] of snapshotRegistrations.get(counts) ?? []) {
          const left = (tally.failedRegistrations.get(id) ?? 0) - count;
          if (left > 0) tally.failedRegistrations.set(id, left);
          else tally.failedRegistrations.delete(id);
        }
      }
    },
  };
}

/** 2xx 以外の応答と、応答がないことを失敗に数える */
export function classifyResponse(response: Response): ExternalCallOutcome {
  return response.ok ? { failed: false } : { failed: true, kind: String(response.status) };
}

/**
 * fetch を包み、要求を 1 回ごとに数える（Claude API。SDK の中のやり直しも、fetch を呼ぶので 1 回ずつ数える）。
 * 数えることが失敗しても、もとの要求の結果は変えない
 */
export function countingFetch(
  fetch: typeof globalThis.fetch,
  counter: ExternalCallCounter,
  service: ExternalService,
): typeof globalThis.fetch {
  return async (input, init) => {
    let response: Response;
    try {
      response = await fetch(input, init);
    } catch (error) {
      recordSafely(counter, service, { failed: true, kind: NO_RESPONSE });
      throw error;
    }
    recordSafely(counter, service, classifyResponse(response));
    return response;
  };
}

/** 数えることが失敗しても、もとの要求の結果は変えない */
export function recordSafely(
  counter: ExternalCallCounter | undefined,
  service: ExternalService,
  outcome: ExternalCallOutcome,
): void {
  try {
    counter?.record(service, outcome);
  } catch (error) {
    console.warn("could not count an external call", { service, error: String(error) });
  }
}
