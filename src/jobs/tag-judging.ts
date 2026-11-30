import { recordBacklogProgress } from "../db/backlogs";
import {
  type ArticleTagState,
  advanceJudgingCursor,
  attachAutoTag,
  bumpAfterBackfillCompletion,
  bumpForRevisionChange,
  bumpForStatsGrowth,
  clearJudgeQueueWithoutTags,
  deleteJudgeQueueRows,
  deleteSimilarities,
  detachAutoTags,
  findPendingJudgeUsers,
  findQueuedJudgeUsers,
  findStalledJudging,
  isVectorCurrent,
  JUDGE_REVISION,
  type JudgedTag,
  type JudgingCursor,
  listJudgedTags,
  markTagsJudged,
  POSITIVE_WEIGHT,
  REJUDGE_DELAY_MS,
  readArticleTagStates,
  readArticleWordKeys,
  readExcludedFeeds,
  readJudgeQueue,
  readJudgingState,
  readManualEmbeddings,
  readRejudgePage,
  readSimilarities,
  readStatsSample,
  recordJudgingRevisions,
  SIMILARITY_SAVE_THRESHOLD,
  STATS_MIN_COUNT,
  STATS_MIN_STD_DEV,
  TAG_SCORE_THRESHOLD,
  TAG_WORD_BONUS,
  writeSimilarity,
  writeTagVector,
} from "../db/tag-judging";
import { sha256Hex } from "../lib/crypto";
import { notifySync } from "../lib/sync-notify";
import type { Platform } from "../platform";
import { normalizedTitle, tagWord, titleHasWord } from "../tags/word-match";

/*
 * 自動のタグ付けの判定し直しと判定（docs/decisions/auto-tagging.md の 1、2、5、6、7）。
 */

type JudgingPlatform = Pick<
  Platform,
  "db" | "jobs" | "now" | "articleAnalysis" | "syncUpdates" | "configValues"
>;

/**
 * その人の判定し直しの仕事を、版を上げた時刻の 1 分あとで積む（6）。未着手の仕事がすでにあれば積まない。
 * タグの API と手の付け外しの API が、書いたあとに呼ぶ（版が上がっていなければ、仕事は何もせずに終わる）
 */
export async function enqueueRejudge(
  platform: Pick<Platform, "db" | "jobs" | "now">,
  userId: string,
): Promise<void> {
  const state = await readJudgingState(platform.db, userId);
  if (!state) return;
  const waitMs = Math.max(0, state.revisedAt + REJUDGE_DELAY_MS - state.dbNow);
  await platform.jobs.enqueue([{ type: "rejudge-tags", userId }], {
    runAt: new Date(platform.now().getTime() + waitMs),
    unlessWaiting: true,
  });
}

/**
 * 起動したときに（仕事を動かし始める前に）、今の判定の版と埋め込みの版を書き、判定の版か埋め込みの版が変わった
 * 人の版を上げて判定し直しを積む（4）
 */
export async function prepareTagJudging(
  platform: Pick<Platform, "db" | "jobs" | "now" | "articleAnalysis">,
): Promise<void> {
  const revisions = {
    judgeRevision: JUDGE_REVISION,
    embeddingRevision: platform.articleAnalysis.embeddingRevision,
  };
  await recordJudgingRevisions(platform.db, revisions);
  for (const userId of await bumpForRevisionChange(platform.db, revisions)) {
    await enqueueRejudge(platform, userId);
  }
}

/**
 * タグの API と手の付け外しの API が、書いたあとに判定し直しを積む。積めなくても応答は止めない（定期実行が
 * 拾う）
 */
export async function enqueueRejudgeAfterWrite(
  platform: Pick<Platform, "db" | "jobs" | "now">,
  userId: string,
): Promise<void> {
  try {
    await enqueueRejudge(platform, userId);
  } catch (error) {
    console.warn("could not enqueue tag rejudge; the schedule will pick it up", { error });
  }
}

/**
 * 定期実行（裏の仕事の区切り。既定で 10 分）。埋め込みの版を変えたあとの最初の遡及が終わった人と、統計を求め直す人の版を上げて
 * 判定し直しを積み（2、4）、止まった判定し直しと、判定待ちの行が残った人の判定を拾う（5、6）
 */
export async function enqueueStalledTagJudging(platform: JudgingPlatform): Promise<void> {
  const bumped = [
    ...(await bumpAfterBackfillCompletion(platform.db)),
    ...(await bumpForStatsGrowth(platform.db, {
      embeddingRevision: platform.articleAnalysis.embeddingRevision,
      limit: platform.configValues.tagRejudgeStalledPerScheduleCount,
    })),
  ];
  for (const userId of new Set(bumped)) await enqueueRejudge(platform, userId);
  const userIds = await findStalledJudging(platform.db, {
    limit: platform.configValues.tagRejudgeStalledPerScheduleCount,
  });
  for (const userId of userIds) {
    await platform.jobs.enqueue([{ type: "rejudge-tags", userId }], { unlessWaiting: true });
  }
  await enqueueJudges(
    platform,
    await findPendingJudgeUsers(
      platform.db,
      platform.configValues.tagRejudgeStalledPerScheduleCount,
    ),
  );
}

/** 人ごとの判定の仕事を積む。未着手の判定の仕事がすでにあれば積まない（5） */
async function enqueueJudges(
  platform: Pick<Platform, "jobs">,
  userIds: readonly string[],
): Promise<void> {
  for (const userId of userIds) {
    await platform.jobs.enqueue([{ type: "judge-tags", userId }], { unlessWaiting: true });
  }
}

/**
 * 判定待ちの行を積んだ側（解析の仕事、取得の仕事、購読と取り込みの受信箱の補充、手直しの取り消しの API）が、
 * 行のある人の判定の仕事を積む（5）。積めなくても止めない（定期実行が裏の仕事の区切りで拾う）
 */
export async function enqueueQueuedJudges(
  platform: Pick<Platform, "db" | "jobs">,
  filter: { articleIds?: readonly string[]; feedId?: string; userId?: string },
): Promise<void> {
  try {
    await enqueueJudges(platform, await findQueuedJudgeUsers(platform.db, filter));
  } catch (error) {
    console.warn("could not enqueue tag judging; the schedule will pick it up", { error });
  }
}

/**
 * 判定の仕事（5）。はじめにその人の版を読む。タグのベクトルがその版で作られていなければ、行には手を付けずに、
 * 判定し直しの仕事を版を上げた時刻の 1 分あとで積んで終える（判定し直しがベクトルを作り直したあとで、判定の
 * 仕事を積む）。判定待ちの行を積んだ番号の順に 既定で 500 行（TAG_JUDGE_PER_JOB_COUNT）まで、その人の有効なタグすべてで判定し、処理した行を
 * 消して、残りがあれば続きを積む
 */
export async function runJudgeTags(platform: JudgingPlatform, userId: string): Promise<void> {
  const { db } = platform;
  await clearJudgeQueueWithoutTags(db, userId);
  const state = await readJudgingState(db, userId);
  if (!state) return;
  const tags = await listJudgedTags(db, userId);
  if (tags.length === 0) return;
  const revision = state.revision;
  const embeddingRevision = platform.articleAnalysis.embeddingRevision;
  if (tags.some((tag) => !isVectorCurrent(tag, { revision, embeddingRevision }))) {
    await enqueueRejudge(platform, userId);
    return;
  }
  const rows = await readJudgeQueue(db, {
    userId,
    limit: platform.configValues.tagJudgePerJobCount,
  });
  if (rows.length === 0) return;
  const result = await judgeArticles(platform, { userId, revision, tags, rows });
  if (result.changed > 0) await notifySync(platform.syncUpdates.notify, [userId]);
  // 止まった記事の行は消さずに残す（7）。続きは定期実行が拾う
  const deleted = await deleteJudgeQueueRows(db, {
    userId,
    revision,
    ids: rows.slice(0, result.judged).map((row) => row.id),
  });
  // 判定待ちの行を減らしたら、判定が進んだと記録する（docs/decisions/system-status.md の 2）
  if (deleted > 0) await recordBacklogProgress(db, "tag-judge");
  // 残りがあれば続きを積む（ちょうどその数だったときは、続きの仕事が空振りする）
  if (!result.stopped && rows.length === platform.configValues.tagJudgePerJobCount) {
    await enqueueJudges(platform, [userId]);
  }
}

/**
 * 判定し直しの仕事（6）。その人の今の版を読み、版を上げてから 1 分たっていなければ積み直して終わる。ベクトルを
 * 作り直してから、受信箱を位置から新しい記事の順に 既定で 500 件（TAG_REJUDGE_PER_JOB_COUNT）まで判定し、続きを積む
 */
export async function runRejudgeTags(platform: JudgingPlatform, userId: string): Promise<void> {
  const { db } = platform;
  const state = await readJudgingState(db, userId);
  if (!state) return;
  const waitMs = state.revisedAt + REJUDGE_DELAY_MS - state.dbNow;
  if (waitMs > 0) {
    await platform.jobs.enqueue([{ type: "rejudge-tags", userId }], {
      runAt: new Date(platform.now().getTime() + waitMs),
      unlessWaiting: true,
    });
    return;
  }
  // 判定し直しを終えていれば何もしない（埋め込みの版や判定の版が変わったときは、版を上げて判定し直す。4）
  if (state.finished) return;
  const embeddingRevision = platform.articleAnalysis.embeddingRevision;
  const revision = state.revision;
  let tags = await listJudgedTags(db, userId);
  if (tags.length === 0) {
    // 有効なタグがなければ、判定待ちの行を消し、位置を終わりにして終える（有効なタグのない人は、判定し直しの
    // 待ちに数えないので、進んだとは記録しない）
    await clearJudgeQueueWithoutTags(db, userId);
    await advanceJudgingCursor(db, { userId, revision, from: state.cursor, to: null });
    return;
  }
  // その人の自動のタグを付けない設定の購読の集まり（9）。読んだあとに変われば版が変わるので、ベクトルを書く文
  // と判定の書き込みが通らない
  const excludedFeeds = await readExcludedFeeds(db, userId);
  if (tags.some((tag) => !isVectorCurrent(tag, { revision, embeddingRevision }))) {
    if (
      !(await rebuildVectors(platform, {
        userId,
        revision,
        tags,
        excludedFeeds,
        statsPending: state.statsPending,
        // ベクトルを作り始めた時刻は、遡及の記録（completed_at）と同じ DB の時計で持つ
        startedAt: new Date(state.dbNow),
      }))
    ) {
      return;
    }
    tags = await listJudgedTags(db, userId);
    // ベクトルを作り直したら、待っていた判定待ちの行を判定する（5）
    await enqueueQueuedJudges(platform, { userId });
  }
  // 判定し直すのは、判定し直しの対象を決めるハッシュ（受信箱の記事の平均と統計、付けない設定の購読の集まりを
  // 含む。1、9）が、前に判定し終えたときと違うタグだけ（6）
  const keys = new Map<string, string>();
  for (const tag of tags) {
    if (tag.vectorHash) keys.set(tag.id, await judgedKey(tag.vectorHash, excludedFeeds));
  }
  const targets = tags.filter(
    (tag) => tag.vectorHash === null || tag.judgedHash !== keys.get(tag.id),
  );
  if (targets.length === 0) {
    // 判定し直すタグがなければ、位置を終わりにする。その人は判定し直しの待ちから外れる
    // （docs/decisions/system-status.md の 2）
    if (await advanceJudgingCursor(db, { userId, revision, from: state.cursor, to: null })) {
      await recordBacklogProgress(db, "tag-rejudge");
    }
    return;
  }
  /** たどり終えたら、対象のタグに使ったハッシュを書いてから、位置を終わりにする */
  const finish = async () => {
    const marked = await markTagsJudged(db, {
      userId,
      revision,
      cursor: state.cursor,
      tags: targets.flatMap((tag) => {
        const judged = keys.get(tag.id);
        return tag.vectorHash && judged ? [{ id: tag.id, hash: tag.vectorHash, judged }] : [];
      }),
    });
    if (!marked) return false;
    const advanced = await advanceJudgingCursor(db, {
      userId,
      revision,
      from: state.cursor,
      to: null,
    });
    // たどり終えたら、判定し直しの待ちから外れる（docs/decisions/system-status.md の 2）
    if (advanced) await recordBacklogProgress(db, "tag-rejudge");
    return advanced;
  };

  const page = await readRejudgePage(db, {
    userId,
    cursor: state.cursor,
    limit: platform.configValues.tagRejudgePerJobCount,
  });
  if (page.length === 0) {
    await finish();
    return;
  }
  const result = await judgeArticles(platform, { userId, revision, tags: targets, rows: page });
  const stopped = result.stopped;
  const last = page[result.judged - 1];
  const reached: JudgingCursor | null = last
    ? { createdAt: last.createdAt, articleId: last.articleId }
    : state.cursor;
  if (result.changed > 0) await notifySync(platform.syncUpdates.notify, [userId]);

  const done = !stopped && page.length < platform.configValues.tagRejudgePerJobCount;
  if (done) {
    await finish();
    return;
  }
  if (reached !== state.cursor) {
    const moved = await advanceJudgingCursor(db, {
      userId,
      revision,
      from: state.cursor,
      to: reached,
    });
    // 版か位置が変わっていれば、新しい版の判定し直しがやり直す
    if (!moved) return;
  }
  // 止まったときの続きは、定期実行が拾う（位置を最後に動かしてから 10 分たったとき）
  if (!stopped) {
    await platform.jobs.enqueue([{ type: "rejudge-tags", userId }], { unlessWaiting: true });
  }
}

type JudgeRow = {
  articleId: string;
  /** 記事の元のタイトル（2） */
  title: string | null;
  /** 記事のフィードに、その人の自動のタグを付けない設定の購読があるか（9） */
  excluded: number;
  candidateGeneration: string | null;
  embeddingRevision: number | null;
  embedding: Uint8Array | null;
};

/**
 * 記事を順に、指定したタグで判定して書く（2、7）。正規化した類似度に、記事にタグの語（候補の鍵か元のタイトル）
 * があれば加点し、その合計が係数以上なら付け、下回った自動の行に消した印を付ける。手で付け外しした行は変えない。解析の済んでいない記事と、埋め込みの版の古い記事は書き換えずに
 * 飛ばし、今の版で埋め込みが空・失敗の記事の自動の行には消した印を付ける。行を新しく作れなければ、その記事で
 * 止める（使用量が足りないか、版・タグ・受信箱が変わった）。判定し直しの仕事と判定の仕事で使う。
 *
 * @returns 書いた記事のタグの数、止まる前に判定し終えた記事の数、止まったか
 */
async function judgeArticles(
  platform: JudgingPlatform,
  input: {
    userId: string;
    revision: number;
    tags: readonly JudgedTag[];
    rows: readonly JudgeRow[];
  },
): Promise<{ changed: number; judged: number; stopped: boolean }> {
  const { db } = platform;
  const { userId, revision, tags } = input;
  const embeddingRevision = platform.articleAnalysis.embeddingRevision;
  const judges = new Map<string, Judge>();
  for (const tag of tags) {
    const judge = toJudge(tag);
    if (judge) judges.set(tag.id, judge);
  }
  const states = new Map<string, ArticleTagState>();
  for (const row of await readArticleTagStates(db, {
    userId,
    articleIds: input.rows.map((row) => row.articleId),
  })) {
    states.set(`${row.tagId}\n${row.articleId}`, row);
  }
  // タグの語（判定するときに名前から作る）と、記事の候補の鍵のうちタグの語と同じもの（2）
  const words = new Map(tags.map((tag) => [tag.id, tagWord(tag.name)]));
  const candidateWords = new Set<string>();
  for (const row of await readArticleWordKeys(db, {
    articleIds: input.rows.map((row) => row.articleId),
    words: [...new Set(words.values())],
  })) {
    candidateWords.add(`${row.articleId}\n${row.key}`);
  }
  const similarities = new Map<string, number>();
  for (const row of await readSimilarities(db, {
    userId,
    articleIds: input.rows.map((row) => row.articleId),
  })) {
    similarities.set(`${row.tagId}\n${row.articleId}`, row.similarity);
  }
  let changed = 0;
  let judged = 0;
  for (const row of input.rows) {
    if (row.excluded) {
      // 自動のタグを付けない設定の購読の記事：解析の有無や埋め込みの版によらず、自動で付いた行に消した印を付け、
      // 類似度の行を消す（9）。判定のあいだに設定が変われば版が変わるので、版の確かめで書かない
      changed += await detachAutoTags(db, { userId, articleId: row.articleId, revision });
      await deleteSimilarities(db, { userId, articleId: row.articleId, revision });
      judged++;
      continue;
    }
    if (row.embeddingRevision === null || row.embeddingRevision !== embeddingRevision) {
      // 解析の済んでいない記事は飛ばす。埋め込みの版の古い記事（解析し直しを待っている）は書き換えずに残す
      judged++;
      continue;
    }
    // 判定に使った解析の状態。書く文の中で、読んだときのままか確かめる（2）
    const analysis = {
      embeddingRevision: row.embeddingRevision,
      candidateGeneration: row.candidateGeneration,
    };
    if (row.embedding === null) {
      // 今の版で解析済みで、埋め込みが入力が空・失敗：自動で付いた行に消した印を付け、類似度の行を消す
      changed += await detachAutoTags(db, { userId, articleId: row.articleId, revision, analysis });
      await deleteSimilarities(db, { userId, articleId: row.articleId, revision, analysis });
      judged++;
      continue;
    }
    const article = fromLittleEndian(row.embedding);
    const title = normalizedTitle(row.title ?? "");
    for (const tag of tags) {
      const current = states.get(`${tag.id}\n${row.articleId}`);
      const judge = judges.get(tag.id);
      const similarity = judge ? cosine(judge.vector, judge.norm, article) : null;
      const normalized =
        judge && similarity !== null ? (similarity - judge.mean) / judge.stdDev : null;
      const word = words.get(tag.id) ?? "";
      const hasWord = candidateWords.has(`${row.articleId}\n${word}`) || titleHasWord(title, word);
      const score = tagScore(normalized, hasWord);
      // 記事のタグ：合計が係数以上なら付け、自動で付いた行が下回れば消した印を付ける（2）
      const on = score !== null && score >= TAG_SCORE_THRESHOLD;
      if (on && !(current && !current.deleted)) {
        // 付いている行（手で付けた・外した行、自動で付いた行）は変えない
        const written = await attachAutoTag(db, {
          userId,
          tagId: tag.id,
          articleId: row.articleId,
          revision,
          analysis,
        });
        if (written === "written") changed++;
        // present：消した印のない行がすでにある（判定し直しと判定の仕事が重なって相手が先に付けたか、利用者が
        // 手で付け外しした）。変えずに続ける。not_written：理由によらず、この記事で止める（使用量が足りなければ
        // 7 のとおり）。版が変われば、位置を進める文と判定待ちの行を消す文が通らない。受信箱の行が消えたときは、
        // 定期実行が拾い、新しい状態で判定する
        else if (written === "not_written") return { changed, judged, stopped: true };
      } else if (!on && current && current.kind === "auto" && !current.deleted) {
        changed += await detachAutoTags(db, {
          userId,
          articleId: row.articleId,
          revision,
          tagId: tag.id,
          analysis,
        });
      }
      // 類似度：組の合計が保存の係数以上なら書き（値が変わらなければ書かない）、下回れば消す（3）。統計が
      // 条件を満たさないタグでは保存しない。記事のタグのあとに書くので、類似度の行を作れずに止まっても、記事の
      // タグの生き返り（使用量によらない）は済んでいる
      const saved = similarities.get(`${tag.id}\n${row.articleId}`);
      if (similarity !== null && score !== null && score >= SIMILARITY_SAVE_THRESHOLD) {
        if (saved !== similarity) {
          const written = await writeSimilarity(db, {
            userId,
            tagId: tag.id,
            articleId: row.articleId,
            revision,
            similarity,
            exists: saved !== undefined,
            analysis,
          });
          // 書けなかった：記事のタグと同じく、この記事で止める（7）
          if (written === "not_written") return { changed, judged, stopped: true };
        }
      } else if (saved !== undefined) {
        await deleteSimilarities(db, {
          userId,
          articleId: row.articleId,
          revision,
          tagId: tag.id,
          analysis,
        });
      }
    }
    judged++;
  }
  return { changed, judged, stopped: false };
}

/**
 * 判定し終えたハッシュとして書く値（6、9）。ベクトルのハッシュに、その人の自動のタグを付けない設定の購読の集まりを
 * 合わせる。付けない設定の購読がなければ、ベクトルのハッシュのまま
 */
export async function judgedKey(
  vectorHash: string,
  excludedFeeds: readonly string[],
): Promise<string> {
  return excludedFeeds.length === 0
    ? vectorHash
    : sha256Hex(JSON.stringify([vectorHash, excludedFeeds]));
}

/**
 * 組の合計（正規化した値＋語の加点。2）。統計が条件を満たさないタグ（正規化した値がない）は null。合計が係数
 * 以上なら付け、保存の係数以上なら類似度を保存する（3）
 */
export function tagScore(normalized: number | null, hasWord: boolean): number | null {
  return normalized === null ? null : normalized + (hasWord ? TAG_WORD_BONUS : 0);
}

/** 正規化に使えるタグ（ベクトルがあり、統計が条件を満たす。2） */
type Judge = { id: string; vector: Float32Array; norm: number; mean: number; stdDev: number };

function toJudge(tag: JudgedTag): Judge | null {
  if (
    tag.vector === null ||
    tag.statsMean === null ||
    tag.statsStdDev === null ||
    tag.statsCount === null ||
    tag.statsCount < STATS_MIN_COUNT ||
    tag.statsStdDev < STATS_MIN_STD_DEV
  ) {
    return null;
  }
  const vector = fromLittleEndian(tag.vector);
  return { id: tag.id, vector, norm: norm(vector), mean: tag.statsMean, stdDev: tag.statsStdDev };
}

/**
 * 有効なタグのベクトルと統計を作り直す（1、2）。入力のハッシュ（統計と受信箱の記事の平均を除いた入力）が前と
 * 同じタグは、統計の求め直しのときを除いて、ベクトルと統計を使い回す（別のタグを変えて版が上がっただけでは、
 * ほかのタグの統計は求め直さない）。名前と説明の埋め込みは、入力が変わったタグだけ推論する。受信箱の記事の
 * 平均は、作り直すタグがあるときに、統計と同じ記事から 1 回だけ求め、タグの行には置かない。
 *
 * @returns 書けたか。その人の版が変わっていれば false（新しい版の判定し直しがやり直す）
 */
async function rebuildVectors(
  platform: JudgingPlatform,
  input: {
    userId: string;
    revision: number;
    tags: JudgedTag[];
    /** その人の自動のタグを付けない設定の購読の集まり（9） */
    excludedFeeds: readonly string[];
    statsPending: boolean;
    startedAt: Date;
  },
): Promise<boolean> {
  const { db, articleAnalysis } = platform;
  const embeddingRevision = articleAnalysis.embeddingRevision;
  const { startedAt } = input;
  const manual = await readManualEmbeddings(db, { userId: input.userId, embeddingRevision });
  let sample: Float32Array[] | undefined;
  let inboxMean: { vector: Float32Array; hash: string } | undefined;
  for (const tag of input.tags) {
    const text = tag.description === "" ? tag.name : `${tag.name}。${tag.description}`;
    const tagManual = manual.filter((row) => row.tagId === tag.id);
    const sourceHash = await sha256Hex(
      JSON.stringify([
        tag.name,
        tag.description,
        tagManual.map((row) => row.articleId).sort(),
        embeddingRevision,
        JUDGE_REVISION,
      ]),
    );
    // 統計の求め直しの印があれば、入力が同じタグも、受信箱の記事の平均と統計を求め直してベクトルを作り直す（2）
    if (!input.statsPending && tag.vectorSourceHash === sourceHash && tag.vectorHash !== null) {
      // 入力が同じ：ベクトルと統計を使い回し、版だけを今の版にする
      const reused = await writeTagVector(db, {
        userId: input.userId,
        tagId: tag.id,
        revision: input.revision,
        readVectorTagRevision: tag.vectorTagRevision,
        embeddingRevision,
        startedAt,
        nameEmbeddingInput: tag.nameEmbeddingInput ?? "",
        nameEmbedding: tag.nameEmbedding,
        vector: tag.vector,
        stats:
          tag.statsMean !== null && tag.statsStdDev !== null && tag.statsCount !== null
            ? { mean: tag.statsMean, stdDev: tag.statsStdDev, count: tag.statsCount }
            : null,
        sourceHash,
        vectorHash: tag.vectorHash,
        judgedKey: await judgedKey(tag.vectorHash, input.excludedFeeds),
      });
      if (!reused) return false;
      continue;
    }
    const nameEmbeddingInput = `${embeddingRevision}:${JUDGE_REVISION}:${text}`;
    const nameEmbedding =
      tag.nameEmbeddingInput === nameEmbeddingInput
        ? tag.nameEmbedding && fromLittleEndian(tag.nameEmbedding)
        : await articleAnalysis.embedText(text);
    sample ??= (await readStatsSample(db, { userId: input.userId, embeddingRevision })).map(
      fromLittleEndian,
    );
    if (inboxMean === undefined) {
      const vector = meanVector(sample, nameEmbedding?.length ?? 0);
      inboxMean = { vector, hash: await sha256Hex(JSON.stringify(Array.from(vector))) };
    }
    const vector = nameEmbedding
      ? buildTagVector(
          nameEmbedding,
          tagManual.map((row) => row.embedding),
          inboxMean.vector,
        )
      : null;
    const stats = vector ? similarityStats(vector, sample) : null;
    const vectorHash = await sha256Hex(
      JSON.stringify([
        sourceHash,
        vector !== null && tagManual.length > 0 ? inboxMean.hash : null,
        stats,
      ]),
    );
    const written = await writeTagVector(db, {
      userId: input.userId,
      tagId: tag.id,
      revision: input.revision,
      readVectorTagRevision: tag.vectorTagRevision,
      embeddingRevision,
      startedAt,
      nameEmbeddingInput,
      nameEmbedding: nameEmbedding ? toLittleEndian(nameEmbedding) : null,
      vector: vector ? toLittleEndian(vector) : null,
      stats,
      sourceHash,
      // 判定し直しの対象を決めるハッシュ。受信箱の記事の平均は、手で付けた記事を足したときだけベクトルに効く
      vectorHash,
      judgedKey: await judgedKey(vectorHash, input.excludedFeeds),
    });
    if (!written) return false;
  }
  return true;
}

/**
 * タグのベクトル（1）。手で付けた記事の平均から、受信箱の記事の平均の向きの成分を取り除き、名前と説明の埋め込み
 * に 0.5 の重みで足して正規化する。記事の埋め込みはどれも共通の成分を大きく持ち、手直しの記事の平均もその向きに
 * 寄るので、そのまま足すと、よくある記事ほど値が上がる。手で外した記事は使わない
 */
export function buildTagVector(
  nameEmbedding: Float32Array,
  positives: readonly Uint8Array[],
  inboxMean: Float32Array,
): Float32Array {
  const vector = Float32Array.from(nameEmbedding);
  if (positives.length > 0) {
    const average = meanVector(positives.map(fromLittleEndian), vector.length);
    const meanLength = norm(inboxMean);
    if (meanLength > 0) {
      let dot = 0;
      for (let i = 0; i < average.length; i++) dot += (average[i] ?? 0) * (inboxMean[i] ?? 0);
      const scale = dot / (meanLength * meanLength);
      for (let i = 0; i < average.length; i++)
        average[i] = (average[i] ?? 0) - scale * (inboxMean[i] ?? 0);
    }
    for (let i = 0; i < vector.length; i++)
      vector[i] = (vector[i] ?? 0) + POSITIVE_WEIGHT * (average[i] ?? 0);
  }
  const length = norm(vector);
  if (length > 0) for (let i = 0; i < vector.length; i++) vector[i] = (vector[i] ?? 0) / length;
  return vector;
}

/** ベクトルの平均。空なら長さ dimension の 0 のベクトル */
function meanVector(vectors: readonly Float32Array[], dimension: number): Float32Array {
  const mean = new Float32Array(vectors[0]?.length || dimension);
  if (vectors.length === 0) return mean;
  for (const vector of vectors)
    for (let i = 0; i < mean.length; i++)
      mean[i] = (mean[i] ?? 0) + (vector[i] ?? 0) / vectors.length;
  return mean;
}

/** タグのベクトルと記事の類似度の平均と標準偏差（2） */
export function similarityStats(
  vector: Float32Array,
  sample: readonly Float32Array[],
): { mean: number; stdDev: number; count: number } {
  const length = norm(vector);
  const values = sample.map((article) => cosine(vector, length, article));
  const count = values.length;
  if (count === 0) return { mean: 0, stdDev: 0, count: 0 };
  const mean = values.reduce((sum, value) => sum + value, 0) / count;
  const variance = values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / count;
  return { mean, stdDev: Math.sqrt(variance), count };
}

function norm(vector: Float32Array): number {
  let sum = 0;
  for (const value of vector) sum += value * value;
  return Math.sqrt(sum);
}

function cosine(vector: Float32Array, vectorNorm: number, other: Float32Array): number {
  let dot = 0;
  let otherSum = 0;
  for (let i = 0; i < vector.length; i++) {
    const value = other[i] ?? 0;
    dot += (vector[i] ?? 0) * value;
    otherSum += value * value;
  }
  const denominator = vectorNorm * Math.sqrt(otherSum);
  return denominator === 0 ? 0 : dot / denominator;
}

/** float32 のリトルエンディアンのバイト列から読む（記事の解析の埋め込みと同じ形） */
function fromLittleEndian(bytes: Uint8Array): Float32Array {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const vector = new Float32Array(bytes.byteLength / 4);
  for (let i = 0; i < vector.length; i++) vector[i] = view.getFloat32(i * 4, true);
  return vector;
}

function toLittleEndian(vector: Float32Array): Uint8Array {
  const bytes = new Uint8Array(vector.length * 4);
  const view = new DataView(bytes.buffer);
  vector.forEach((value, index) => {
    view.setFloat32(index * 4, value, true);
  });
  return bytes;
}
