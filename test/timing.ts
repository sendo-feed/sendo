/**
 * 速さを確かめるテスト（実の時間を測って上限と比べるテスト）を、ほかのテストと並べずに流すための入れ物。
 *
 * ほかのテストのファイルと並べて流すと、CPU の取り合いで測る時間が揺れ、しきい値を超えて落ちることがある。
 * そこで vitest.config.ts は、テストを 2 つの組に分ける。
 *
 * - default：test/ のすべてのファイルを並べて流す。timingTest と timingDescribe の中は飛ばす
 * - timing：一覧（test/timing-tests.json）のファイルを、default が終わったあとに 1 ファイルずつ流す。
 *   timingTest と timingDescribe の中だけを流し、ほかは飛ばす（Vitest の only と同じ扱い）
 *
 * 実の時間を測って上限と比べる expect は、timingTest か timingDescribe の中に書き、そのファイルを一覧に足す。
 * 守っていないと scripts/check-timing-tests.mjs が落ちる。1 つのファイルだけを流すときも、`pnpm test <ファイル>`
 * で両方の組が流れる。
 */
import { describe, inject, it } from "vitest";

declare module "vitest" {
  export interface ProvidedContext {
    /** timing の組で流しているか（vitest.config.ts の provide） */
    timingGroup: boolean;
  }
}

const inTimingGroup = inject("timingGroup");

/** 速さを確かめるテスト。timing の組でだけ流す */
export const timingTest = inTimingGroup ? it.only : it.skip;

/** 速さを確かめるテストのまとまり。timing の組でだけ流す */
export const timingDescribe = inTimingGroup ? describe.only : describe.skip;
