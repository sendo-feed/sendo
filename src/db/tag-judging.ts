import { type SQL, sql } from "drizzle-orm";
import { FIXED_VALUES } from "../platform/config-values";
import { type Database, getRow } from ".";
import { CHAIN_STORAGE_SHARE } from "./article-analyses";
import { DB_NOW_MS } from "./clock";
import { articleTags } from "./schema";
import { nextSeq } from "./seq";

/*
 * 自動のタグ付けの判定（docs/decisions/auto-tagging.md の 1、2、4、6、7）。人ごとのタグの版と判定し直しの
 * 位置、タグのベクトルと統計、自動の書き込み。
 *
 * 版：人ごとのタグの版と判定し直しの位置は、tag_judging の 1 行に持つ。版は、タグと記事のタグと購読の表に付けた
 * トリガーが、API で行が実際に変わったとき（タグの名前・説明・有効さ、手で付けた記事の集まり、購読の自動のタグ付けの
 * 設定）に、同じ文の中で上げる。手で外すだけと、外したのを取り消すだけでは上げない。手で付けた記事に埋め込みが
 * 初めて入ったときは、解析の行のトリガーが上げる。判定の版（JUDGE_REVISION）か埋め込みの版が変わったときは起動した
 * ときに、埋め込みの版を変えたあとの最初の遡及が終わったときと、統計を求め直すときは定期実行が上げる。
 *
 * 自動の書き込み：タグが有効で本人のもの、記事が受信箱にある、版が読んだときのまま、行を作るなら使用量が 90% の
 * 手前であることを、書く文の中で確かめる。手で付け外しした行は変えない。
 *
 * ベクトルと判定：タグのベクトルは、名前と説明の埋め込みに、手で付けた記事の平均から受信箱の記事の平均の向きの成分を
 * 取り除いたものを足して作る。手で外した記事は使わない。付けるかは、タグごとに正規化した類似度に、記事にタグの語
 * （候補の鍵か元のタイトル）があれば加点した合計で決める。語は、判定するときに名前から、まとめの鍵の作り方で作る。
 * ベクトルと統計はタグの行に置き、API と同期には出さない（受信箱の記事の平均は置かない）。
 *
 * 購読ごとの設定：購読ごとに、自動のタグを付けないを選べる。付けない設定の購読の記事は、解析の有無によらず、自動で
 * 付いた行に消した印を付けて類似度の行を消す。切り替えたときと、付けない設定の購読をやめたときは、購読の行の
 * トリガーがその人のタグの版を上げる。判定し直しの対象を決めるハッシュに付けない設定の購読の集まりが入るので、
 * 全部のタグで受信箱を判定し直す。
 *
 * 判定し直し：判定し直すのは、判定し直しの対象を決めるハッシュ（受信箱の記事の平均と統計を含む）が、判定し終えた
 * ときと違うタグだけ。入力のハッシュ（統計と受信箱の記事の平均を除く）が同じタグは、統計の求め直しのときを除いて、
 * ベクトルと統計を使い回す。
 *
 * 新しい記事：判定待ちの表（tag_judge_queue）で判定する。積むのは、解析の行・受信箱の行・記事のタグの行に付けた
 * トリガー。受信箱に入った記事の版は、起動したときに tag_judging_revisions に書いた版と比べる。
 *
 * 類似度：組の合計（正規化した値＋語の加点）が保存の係数以上の組だけを、同期しない表（tag_similarities）に保存し、
 * 容量に数える。
 */

/**
 * 判定の版（4）。係数、語の加点、語の作り方と照らし方、保存の係数、手直しの重みと足し方、統計を求める件数、名前と
 * 説明の入力の形を変えたら上げる（記事の言語判定の pipeline_revision と同じ考え）
 */
export const JUDGE_REVISION = 4;
/** 正規化した類似度に語の加点を足した合計が、この値以上なら付ける（2） */
export const TAG_SCORE_THRESHOLD = FIXED_VALUES.tagScoreThreshold.value;
/** 記事にタグの語（候補の鍵か元のタイトル）があれば足す値（2）。語のある記事は正規化した値 1.5 以上で付く */
export const TAG_WORD_BONUS = FIXED_VALUES.tagWordBonus.value;
/** 手で付けた記事の平均を足す重み（1）。名前と説明の埋め込み 1 に対して */
export const POSITIVE_WEIGHT = FIXED_VALUES.tagPositiveWeight.value;
/** 統計を求める受信箱の記事の数（2） */
export const STATS_SAMPLE_SIZE = FIXED_VALUES.tagStatsSampleCount.value;
/** 統計がこれより少ない記事から求めたものなら、自動で付けない（2） */
export const STATS_MIN_COUNT = FIXED_VALUES.tagStatsLowestCount.value;
/** 標準偏差がこれより小さければ、自動で付けない（2） */
export const STATS_MIN_STD_DEV = FIXED_VALUES.tagStatsLowestStdDev.value;
/** 判定し直しは、版を上げてからこの長さ待って始める（6） */
export const REJUDGE_DELAY_MS = FIXED_VALUES.rejudgeDelaySeconds.value * 1000;
/** 記事のタグの 1 行が保存容量に数える大きさ（migrations/0084_article-tags-triggers.sql） */
const ARTICLE_TAG_ROW_BYTES = FIXED_VALUES.articleTagRowBytes.value;

/** libsql は blob を ArrayBuffer で返すので、Uint8Array にそろえる */
function asBytes(value: unknown): Uint8Array | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  throw new TypeError("blob column is not bytes");
}

export type JudgingCursor = { createdAt: number; articleId: string };

export type JudgingState = {
  revision: number;
  revisedAt: number;
  cursor: JudgingCursor | null;
  finished: boolean;
  cursorMovedAt: number;
  /** 統計の求め直しの印 */
  statsPending: boolean;
  /** 読んだときの DB の時計 */
  dbNow: number;
};

/** 人ごとのタグの版と判定し直しの位置。まだ版を上げたことがなければ undefined */
export async function readJudgingState(
  db: Database,
  userId: string,
): Promise<JudgingState | undefined> {
  const row = await getRow<{
    revision: number;
    revisedAt: number;
    cursorCreatedAt: number | null;
    cursorArticleId: string | null;
    finished: number;
    cursorMovedAt: number;
    statsPending: number;
    dbNow: number;
  }>(
    db,
    sql`select revision, revised_at as "revisedAt", cursor_created_at as "cursorCreatedAt",
      cursor_article_id as "cursorArticleId", finished, cursor_moved_at as "cursorMovedAt",
      stats_pending as "statsPending", ${DB_NOW_MS} as "dbNow"
    from tag_judging where user_id = ${userId}`,
  );
  if (!row) return undefined;
  return {
    revision: row.revision,
    revisedAt: row.revisedAt,
    cursor:
      row.cursorCreatedAt !== null && row.cursorArticleId !== null
        ? { createdAt: row.cursorCreatedAt, articleId: row.cursorArticleId }
        : null,
    finished: row.finished !== 0,
    cursorMovedAt: row.cursorMovedAt,
    statsPending: row.statsPending !== 0,
    dbNow: row.dbNow,
  };
}

export type JudgedTag = {
  id: string;
  name: string;
  description: string;
  nameEmbeddingInput: string | null;
  nameEmbedding: Uint8Array | null;
  vector: Uint8Array | null;
  vectorTagRevision: number | null;
  vectorEmbeddingRevision: number | null;
  vectorJudgeRevision: number | null;
  statsMean: number | null;
  statsStdDev: number | null;
  statsCount: number | null;
  vectorSourceHash: string | null;
  vectorHash: string | null;
  judgedHash: string | null;
};

/** その人の有効なタグ（作った順） */
export async function listJudgedTags(db: Database, userId: string): Promise<JudgedTag[]> {
  const rows = await db.all<JudgedTag>(sql`
    select id, name, description, name_embedding_input as "nameEmbeddingInput",
      name_embedding as "nameEmbedding", vector, vector_tag_revision as "vectorTagRevision",
      vector_embedding_revision as "vectorEmbeddingRevision",
      vector_judge_revision as "vectorJudgeRevision", stats_mean as "statsMean",
      stats_std_dev as "statsStdDev", stats_count as "statsCount",
      vector_source_hash as "vectorSourceHash", vector_hash as "vectorHash",
      judged_hash as "judgedHash"
    from tags
    where user_id = ${userId} and deleted_at is null
    order by created_at, rowid
  `);
  return rows.map((row) => ({
    ...row,
    nameEmbedding: asBytes(row.nameEmbedding),
    vector: asBytes(row.vector),
  }));
}

/** タグのベクトルが、その人の今の版で作られているか（判定し直しの残りと、定期実行が拾う人。6） */
export function isVectorAtRevision(
  tag: Pick<JudgedTag, "vectorTagRevision">,
  revision: number,
): boolean {
  return tag.vectorTagRevision === revision;
}

/** タグのベクトルが、その人の今の版と、今の埋め込みの版・判定の版で作られているか（作り直すか。1） */
export function isVectorCurrent(
  tag: Pick<JudgedTag, "vectorTagRevision" | "vectorEmbeddingRevision" | "vectorJudgeRevision">,
  input: { revision: number; embeddingRevision: number },
): boolean {
  return (
    tag.vectorTagRevision === input.revision &&
    tag.vectorEmbeddingRevision === input.embeddingRevision &&
    tag.vectorJudgeRevision === JUDGE_REVISION
  );
}

/**
 * 手で付けた記事の埋め込み（1）。消した印のない、手で付けた行のうち、記事に今の埋め込みの版の埋め込みがある
 * ものだけ。手で外した記事はベクトルに使わないので読まない
 */
export async function readManualEmbeddings(
  db: Database,
  input: { userId: string; embeddingRevision: number },
): Promise<{ tagId: string; articleId: string; embedding: Uint8Array }[]> {
  const rows = await db.all<{
    tagId: string;
    articleId: string;
    embedding: unknown;
  }>(sql`
    select g.tag_id as "tagId", g.article_id as "articleId", x.embedding
    from article_tags g
    join article_analyses x on x.article_id = g.article_id
    where g.user_id = ${input.userId} and g.kind = 'manual' and g."on" = 1 and g.deleted_at is null
      and x.embedding_revision = ${input.embeddingRevision} and x.embedding is not null
    -- 足す順を決める（浮動小数の足し算の順で、ベクトルとハッシュが揺れないように）
    order by g.tag_id, g.article_id
  `);
  return rows.map((row) => ({ ...row, embedding: asBytes(row.embedding) ?? new Uint8Array() }));
}

/**
 * 記事の候補の鍵のうち、words と同じものを、記事と鍵の組で返す（2）。読むのは、解析の行と世代が同じ候補の行だけ
 * （記事の解析の 5）
 */
export async function readArticleWordKeys(
  db: Database,
  input: { articleIds: readonly string[]; words: readonly string[] },
): Promise<{ articleId: string; key: string }[]> {
  if (input.articleIds.length === 0 || input.words.length === 0) return [];
  return db.all<{ articleId: string; key: string }>(sql`
    select c.article_id as "articleId", c.key
    from article_analyses x
    join article_candidates c on c.article_id = x.article_id and c.generation = x.candidate_generation
    where x.article_id in (select value from json_each(${JSON.stringify(input.articleIds)}))
      and c.key in (select value from json_each(${JSON.stringify(input.words)}))
  `);
}

/** 統計を求める記事の埋め込み（2）。受信箱の、今の埋め込みの版の埋め込みがある記事のうち新しいもの */
export async function readStatsSample(
  db: Database,
  input: { userId: string; embeddingRevision: number },
): Promise<Uint8Array[]> {
  const rows = await db.all<{ embedding: unknown }>(sql`
    select x.embedding
    from user_articles ua
    join article_analyses x on x.article_id = ua.article_id
    where ua.user_id = ${input.userId}
      and x.embedding_revision = ${input.embeddingRevision} and x.embedding is not null
    order by ua.created_at desc, ua.article_id desc
    limit ${STATS_SAMPLE_SIZE}
  `);
  return rows.map((row) => asBytes(row.embedding) ?? new Uint8Array());
}

/** その人のタグの版が、読んだときのままであること（書く文の中で確かめる） */
const sameRevision = (userId: string, revision: number) =>
  sql`(select revision from tag_judging where user_id = ${userId}) = ${revision}`;

/**
 * タグのベクトルと統計を書く（1、2）。その人の版と、ベクトルのタグの版が読んだときのままで、タグが有効な
 * ときだけ書く。書けなければ
 * false（版が変わった。新しい版の判定し直しがやり直す）
 */
export async function writeTagVector(
  db: Database,
  input: {
    userId: string;
    tagId: string;
    revision: number;
    /** 読んだときのベクトルのタグの版 */
    readVectorTagRevision: number | null;
    embeddingRevision: number;
    startedAt: Date;
    nameEmbeddingInput: string;
    nameEmbedding: Uint8Array | null;
    vector: Uint8Array | null;
    stats: { mean: number; stdDev: number; count: number } | null;
    /**
     * 入力のハッシュ（統計と受信箱の記事の平均を除く）と、判定し直しの対象を決めるハッシュ（受信箱の記事の
     * 平均（手で付けた記事を足したときだけ）と統計を含む）。1
     */
    sourceHash: string;
    vectorHash: string;
    /**
     * このベクトルで判定し終えたときに書く値（判定し直しの対象を決めるハッシュに、付けない設定の購読の集まりを
     * 合わせたもの。6、9）。判定し終えたハッシュがこれと違えば、判定を書き始める前に空にする
     */
    judgedKey: string;
  },
): Promise<boolean> {
  const row = await getRow<{ id: string }>(
    db,
    sql`update tags set
      name_embedding_input = ${input.nameEmbeddingInput},
      name_embedding = ${input.nameEmbedding},
      vector = ${input.vector},
      vector_tag_revision = ${input.revision},
      vector_embedding_revision = ${input.embeddingRevision},
      vector_judge_revision = ${JUDGE_REVISION},
      vector_started_at = ${input.startedAt.getTime()},
      stats_mean = ${input.stats?.mean ?? null},
      stats_std_dev = ${input.stats?.stdDev ?? null},
      stats_count = ${input.stats?.count ?? null},
      vector_source_hash = ${input.sourceHash},
      vector_hash = ${input.vectorHash},
      -- 判定し直しの対象を決めるハッシュ（付けない設定の購読の集まりを含む）が変わったタグは、判定を書き始める
      -- 前に、判定し終えたハッシュを空にする（6、9）。途中で設定を元に戻しても、空にしてあるので判定し直す
      judged_hash = case when judged_hash = ${input.judgedKey} then judged_hash else null end
    where id = ${input.tagId} and user_id = ${input.userId} and deleted_at is null
      and vector_tag_revision is ${input.readVectorTagRevision}
      and ${sameRevision(input.userId, input.revision)}
    returning id`,
  );
  return row !== undefined;
}

export type RejudgeRow = {
  createdAt: number;
  articleId: string;
  /** 記事の元のタイトル（訳したタイトルではない。2） */
  title: string | null;
  /** 記事のフィードに、その人の自動のタグを付けない設定の購読（消した印のないもの）があるか（9） */
  excluded: number;
  candidateGeneration: string | null;
  embeddingRevision: number | null;
  embedding: Uint8Array | null;
};

/** 記事のフィードに、その人の自動のタグを付けない設定の購読（消した印のないもの）があるか（9） */
const excludedFeed = (userId: SQL, feedId: SQL) => sql`exists (
    select 1 from subscriptions s
    where s.user_id = ${userId} and s.feed_id = ${feedId} and s.deleted_at is null and s.auto_tagging = 0
  )`;

/** その人の自動のタグを付けない設定の購読のフィード（消した印のないもの。ID の順。9） */
export async function readExcludedFeeds(db: Database, userId: string): Promise<string[]> {
  const rows = await db.all<{ feedId: string }>(sql`
    select feed_id as "feedId" from subscriptions
    where user_id = ${userId} and deleted_at is null and auto_tagging = 0
    order by feed_id
  `);
  return rows.map((row) => row.feedId);
}

/** 判定し直しの次の受信箱の行（受信箱に入った時刻と記事の ID の新しい順に、位置のあとから） */
export async function readRejudgePage(
  db: Database,
  input: { userId: string; cursor: JudgingCursor | null; limit: number },
): Promise<RejudgeRow[]> {
  const after = input.cursor
    ? sql`and (ua.created_at < ${input.cursor.createdAt}
        or (ua.created_at = ${input.cursor.createdAt} and ua.article_id < ${input.cursor.articleId}))`
    : sql``;
  const rows = await db.all<RejudgeRow>(sql`
    select ua.created_at as "createdAt", ua.article_id as "articleId", a.title,
      ${excludedFeed(sql`ua.user_id`, sql`a.feed_id`)} as "excluded", x.candidate_generation as "candidateGeneration", x.embedding_revision as "embeddingRevision",
      x.embedding
    from user_articles ua
    left join articles a on a.id = ua.article_id
    left join article_analyses x on x.article_id = ua.article_id
    where ua.user_id = ${input.userId} ${after}
    order by ua.created_at desc, ua.article_id desc
    limit ${input.limit}
  `);
  return rows.map((row) => ({ ...row, embedding: asBytes(row.embedding) }));
}

export type ArticleTagState = {
  tagId: string;
  articleId: string;
  kind: "auto" | "manual";
  on: number;
  deleted: number;
};

/** その人の、指定した記事の記事のタグの行（消した印のある行も） */
export function readArticleTagStates(
  db: Database,
  input: { userId: string; articleIds: readonly string[] },
): Promise<ArticleTagState[]> {
  if (input.articleIds.length === 0) return Promise.resolve([]);
  return db.all<ArticleTagState>(sql`
    select tag_id as "tagId", article_id as "articleId", kind, "on", deleted_at is not null as deleted
    from article_tags
    where user_id = ${input.userId}
      and article_id in (select value from json_each(${JSON.stringify(input.articleIds)}))
  `);
}

/**
 * 判定に使った記事の解析の状態（2）。書く文の中で、解析の行の埋め込みの版と候補の世代が読んだときのままか確かめる
 * （判定のあいだに解析し直されたら書かない。解析し直した記事は、トリガーが判定待ちの表に積み直している。5）
 */
export type JudgedAnalysis = {
  embeddingRevision: number | null;
  candidateGeneration: string | null;
};

/**
 * 自動の書き込みの確かめ（2）。タグが有効で本人のもの、記事が本人の受信箱にある、版が読んだときのまま。analysis
 * を渡したら、記事の解析の行が読んだときのままであることも確かめる
 */
function autoWriteAllowed(input: {
  userId: string;
  tagId: SQL | string;
  articleId: string;
  revision: number;
  analysis?: JudgedAnalysis | undefined;
}) {
  const sameAnalysis = input.analysis
    ? sql` and exists (
      select 1 from article_analyses x
      where x.article_id = ${input.articleId}
        and x.embedding_revision is ${input.analysis.embeddingRevision}
        and x.candidate_generation is ${input.analysis.candidateGeneration}
    )`
    : sql``;
  return sql`exists (
      select 1 from tags t
      where t.id = ${input.tagId} and t.user_id = ${input.userId} and t.deleted_at is null
    ) and exists (
      select 1 from user_articles ua
      where ua.user_id = ${input.userId} and ua.article_id = ${input.articleId}
    ) and ${sameRevision(input.userId, input.revision)}${sameAnalysis}`;
}

/** 行を 1 つ作ったあとの使用量が、片付けの始まる 90% の手前に収まること（7。書く文の中で確かめる） */
const fitsAfterNewRow = (rowBytes: number) => sql`(
    select su.bytes + ${rowBytes} < su.limit_bytes * ${CHAIN_STORAGE_SHARE.share}
    from storage_usage su where su.id = 1
  ) and not exists (select 1 from content_sizes where bytes is null)`;

/**
 * 自動で付ける（2、7）。消した印の行があれば生き返らせ（使用量によらない）、なければ行を作る（書いたあとの
 * 使用量が 90% 以上になるなら作らない）。消した印のない行（手で付け外しした行と、自動で付いた行）は変えない。
 *
 * @returns 見える状態を変えたら written。消した印のない行がすでにあれば present（ほかの仕事が先に付けたか、
 *   利用者が手で付け外しした。どちらも変えない）。書けなかったら not_written（版やタグや受信箱が変わったか、
 *   使用量が足りない）
 */
export async function attachAutoTag(
  db: Database,
  input: {
    userId: string;
    tagId: string;
    articleId: string;
    revision: number;
    analysis?: JudgedAnalysis;
  },
): Promise<"written" | "present" | "not_written"> {
  const revived = await getRow<{ id: string }>(
    db,
    sql`update article_tags set kind = 'auto', "on" = 1, deleted_at = null, seq = ${nextSeq(articleTags)}
    where tag_id = ${input.tagId} and article_id = ${input.articleId} and user_id = ${input.userId}
      and deleted_at is not null and ${autoWriteAllowed(input)}
    returning id`,
  );
  if (revived) return "written";
  const inserted = await getRow<{ id: string }>(
    db,
    sql`insert into article_tags (id, tag_id, user_id, article_id, kind, "on", seq)
    select ${crypto.randomUUID()}, ${input.tagId}, ${input.userId}, ${input.articleId}, 'auto', 1,
      ${nextSeq(articleTags)}
    where ${autoWriteAllowed(input)} and ${fitsAfterNewRow(ARTICLE_TAG_ROW_BYTES)}
    on conflict (tag_id, article_id) do nothing
    returning id`,
  );
  if (inserted) return "written";
  // 消した印のない行がすでにあれば（ほかの仕事が先に付けたか、利用者が手で付け外しした）、変えない
  const present = await getRow<{ found: number }>(
    db,
    sql`select 1 as found from article_tags
    where tag_id = ${input.tagId} and article_id = ${input.articleId} and user_id = ${input.userId}
      and deleted_at is null`,
  );
  return present ? "present" : "not_written";
}

/**
 * 自動で付いた行に、消した印と新しい変更番号を付ける（2）。手で付け外しした行は変えない。tagId を省くと、その
 * 記事のその人の自動で付いた行すべて（埋め込みが空・失敗の記事。2）。
 *
 * @returns 印を付けた行の数
 */
export async function detachAutoTags(
  db: Database,
  input: {
    userId: string;
    articleId: string;
    revision: number;
    tagId?: string;
    analysis?: JudgedAnalysis;
  },
): Promise<number> {
  const rows = await db.all<{ id: string }>(sql`
    update article_tags set deleted_at = ${DB_NOW_MS}, seq = ${nextSeq(articleTags)}
    where user_id = ${input.userId} and article_id = ${input.articleId}
      and kind = 'auto' and deleted_at is null
      ${input.tagId === undefined ? sql`` : sql`and tag_id = ${input.tagId}`}
      and ${autoWriteAllowed({ ...input, tagId: sql`article_tags.tag_id` })}
    returning id
  `);
  return rows.length;
}

/**
 * 判定し直しをたどり終えたタグに、その仕事が使ったハッシュを判定し終えたハッシュとして書く（6）。版と位置が
 * 読んだときのままで、タグの行のハッシュが使ったハッシュのままのときだけ書く。位置を終わりにする前に呼ぶ。
 *
 * @returns 版と位置が読んだときのままだったか
 */
export async function markTagsJudged(
  db: Database,
  input: {
    userId: string;
    revision: number;
    cursor: JudgingCursor | null;
    /** hash は判定に使ったベクトルのハッシュ、judged は判定し終えたハッシュとして書く値（9） */
    tags: readonly { id: string; hash: string; judged: string }[];
  },
): Promise<boolean> {
  const cursor = input.cursor
    ? sql`j.cursor_created_at = ${input.cursor.createdAt} and j.cursor_article_id = ${input.cursor.articleId}`
    : sql`j.cursor_created_at is null and j.cursor_article_id is null`;
  const unchanged = sql`exists (
      select 1 from tag_judging j
      where j.user_id = ${input.userId} and j.revision = ${input.revision} and j.finished = 0 and ${cursor}
    )`;
  if (input.tags.length > 0) {
    await db.run(sql`
      update tags set judged_hash = (
          select used.value ->> 'judged' from json_each(${JSON.stringify(input.tags)}) used
          where used.value ->> 'id' = tags.id
        )
      where user_id = ${input.userId} and deleted_at is null
        and exists (
          select 1 from json_each(${JSON.stringify(input.tags)}) used
          where used.value ->> 'id' = tags.id and used.value ->> 'hash' = tags.vector_hash
        )
        and ${unchanged}
    `);
  }
  const row = await getRow<{ ok: number }>(db, sql`select ${unchanged} as ok`);
  return row?.ok === 1;
}

/**
 * 判定し直しの位置を進める（6）。版と位置が読んだときのままのときだけ動かす。to が null なら終わりにする。
 *
 * @returns 動かせたか。通らなければ、仕事はそこで終わる
 */
export async function advanceJudgingCursor(
  db: Database,
  input: {
    userId: string;
    revision: number;
    from: JudgingCursor | null;
    to: JudgingCursor | null;
  },
): Promise<boolean> {
  const from = input.from
    ? sql`cursor_created_at = ${input.from.createdAt} and cursor_article_id = ${input.from.articleId}`
    : sql`cursor_created_at is null and cursor_article_id is null`;
  const row = await getRow<{ userId: string }>(
    db,
    sql`update tag_judging set
      cursor_created_at = ${input.to?.createdAt ?? null},
      cursor_article_id = ${input.to?.articleId ?? null},
      finished = ${input.to === null ? 1 : 0},
      -- たどり終えたら、統計の求め直しの印を消す（2）
      stats_pending = case when ${input.to === null ? 1 : 0} = 1 then 0 else stats_pending end,
      cursor_moved_at = ${DB_NOW_MS}
    where user_id = ${input.userId} and revision = ${input.revision} and finished = 0 and ${from}
    returning user_id as "userId"`,
  );
  return row !== undefined;
}

/**
 * 判定し直しの残りの記事の数（6）。有効なタグがなければ 0。ベクトルがその人の今の版で作られていないタグが
 * あれば受信箱の全部、終わっていれば 0、そうでなければ位置よりあとの記事の数
 */
export async function countRejudgeRemaining(db: Database, userId: string): Promise<number> {
  const state = await readJudgingState(db, userId);
  if (!state) return 0;
  // ベクトルは読まず、版だけを読む
  const tags = await db.all<{ vectorTagRevision: number | null }>(sql`
    select vector_tag_revision as "vectorTagRevision" from tags
    where user_id = ${userId} and deleted_at is null
  `);
  if (tags.length === 0) return 0;
  const stale = tags.some((tag) => !isVectorAtRevision(tag, state.revision));
  if (!stale && state.finished) return 0;
  const after =
    !stale && state.cursor
      ? sql`and (created_at < ${state.cursor.createdAt}
          or (created_at = ${state.cursor.createdAt} and article_id < ${state.cursor.articleId}))`
      : sql``;
  const row = await getRow<{ n: number }>(
    db,
    sql`select count(*) as n from user_articles where user_id = ${userId} ${after}`,
  );
  return row?.n ?? 0;
}

/**
 * 判定し直しを拾う人（6）。版を上げてから 1 分たち、判定し直しが終わっていないか、ベクトルがその人の今の版で
 * 作られていない有効なタグがあり、位置を最後に動かしてから 10 分たった人。未着手の判定し直しの仕事がすでに
 * ある人は外し、位置を動かした時刻の古い順に拾う
 */
export async function findStalledJudging(
  db: Database,
  input: { limit: number },
): Promise<string[]> {
  const rows = await db.all<{ userId: string }>(sql`
    select j.user_id as "userId" from tag_judging j
    where j.revised_at <= ${DB_NOW_MS} - ${REJUDGE_DELAY_MS}
      and j.cursor_moved_at <= ${DB_NOW_MS} - ${FIXED_VALUES.rejudgeStallMinutes.value * 60 * 1000}
      and exists (select 1 from tags t where t.user_id = j.user_id and t.deleted_at is null)
      and (
        j.finished = 0 or exists (
          select 1 from tags t
          where t.user_id = j.user_id and t.deleted_at is null
            and t.vector_tag_revision is not j.revision
        )
      )
      -- 判定し直しの仕事の枠の名前（src/platform/node/job-queue.ts の slotOf）
      and not exists (
        select 1 from job_queue q where q.slot = 'tag-rejudge:' || j.user_id and q.attempts = 0
      )
    order by j.cursor_moved_at
    limit ${input.limit}
  `);
  return rows.map((row) => row.userId);
}

/**
 * 起動したときに、今の判定の版と埋め込みの版を書く（4）。受信箱に入った記事を積むトリガーが、この行と比べる
 */
export async function recordJudgingRevisions(
  db: Database,
  input: { judgeRevision: number; embeddingRevision: number },
): Promise<void> {
  await db.run(sql`
    insert into tag_judging_revisions (id, judge_revision, embedding_revision)
    values (1, ${input.judgeRevision}, ${input.embeddingRevision})
    on conflict (id) do update set
      judge_revision = excluded.judge_revision, embedding_revision = excluded.embedding_revision
  `);
}

export type JudgeQueueRow = {
  id: number;
  articleId: string;
  /** 記事の元のタイトル（2） */
  title: string | null;
  /** 記事のフィードに、その人の自動のタグを付けない設定の購読があるか（9） */
  excluded: number;
  candidateGeneration: string | null;
  embeddingRevision: number | null;
  embedding: Uint8Array | null;
};

/** その人の判定待ちの行を、積んだ番号の順に読む（記事の解析と一緒に） */
export async function readJudgeQueue(
  db: Database,
  input: { userId: string; limit: number },
): Promise<JudgeQueueRow[]> {
  const rows = await db.all<JudgeQueueRow>(sql`
    select q.id, q.article_id as "articleId", a.title,
      ${excludedFeed(sql`q.user_id`, sql`a.feed_id`)} as "excluded", x.candidate_generation as "candidateGeneration",
      x.embedding_revision as "embeddingRevision", x.embedding
    from tag_judge_queue q
    left join articles a on a.id = q.article_id
    left join article_analyses x on x.article_id = q.article_id
    where q.user_id = ${input.userId}
    order by q.id
    limit ${input.limit}
  `);
  return rows.map((row) => ({ ...row, embedding: asBytes(row.embedding) }));
}

/**
 * 処理した判定待ちの行を消す（5）。積んだ番号が読んだときのままで（積み直した行は番号が変わるので消えない）、
 * その人の版も読んだときのままのときだけ消す
 */
export async function deleteJudgeQueueRows(
  db: Database,
  input: { userId: string; revision: number; ids: readonly number[] },
): Promise<number> {
  if (input.ids.length === 0) return 0;
  const rows = await db.all<{ id: number }>(sql`
    delete from tag_judge_queue
    where user_id = ${input.userId}
      and id in (select value from json_each(${JSON.stringify(input.ids)}))
      and ${sameRevision(input.userId, input.revision)}
    returning id
  `);
  return rows.length;
}

/** 有効なタグのない人の判定待ちの行を消す（5）。有効なタグがあれば消さない（同じ文で確かめる） */
export async function clearJudgeQueueWithoutTags(db: Database, userId: string): Promise<void> {
  await db.run(sql`
    delete from tag_judge_queue
    where user_id = ${userId}
      and not exists (select 1 from tags where user_id = ${userId} and deleted_at is null)
  `);
}

/** 判定待ちの行がある人（記事か人で絞る）。判定の仕事を積む側が使う */
export async function findQueuedJudgeUsers(
  db: Database,
  input: { articleIds?: readonly string[]; feedId?: string; userId?: string },
): Promise<string[]> {
  const filter =
    input.articleIds !== undefined
      ? sql`q.article_id in (select value from json_each(${JSON.stringify(input.articleIds)}))`
      : input.feedId !== undefined
        ? sql`q.article_id in (select id from articles where feed_id = ${input.feedId})`
        : input.userId !== undefined
          ? sql`q.user_id = ${input.userId}`
          : undefined;
  if (filter === undefined) throw new Error("findQueuedJudgeUsers needs a filter");
  const rows = await db.all<{ userId: string }>(sql`
    select distinct q.user_id as "userId" from tag_judge_queue q where ${filter}
  `);
  return rows.map((row) => row.userId);
}

/**
 * 定期実行が判定の仕事を積む人（5）。判定待ちの行があり、未着手の判定の仕事がない人を、いちばん古い行の順に
 */
export async function findPendingJudgeUsers(db: Database, limit: number): Promise<string[]> {
  const rows = await db.all<{ userId: string }>(sql`
    select q.user_id as "userId" from tag_judge_queue q
    -- 判定の仕事の枠の名前（src/platform/node/job-queue.ts の slotOf）
    where not exists (
      select 1 from job_queue j where j.slot = 'tag-judge:' || q.user_id and j.attempts = 0
    )
    group by q.user_id
    order by min(q.id)
    limit ${limit}
  `);
  return rows.map((row) => row.userId);
}

/** 正規化した値がこの値以上の組の類似度を保存する（3。判定の版に含める） */
export const SIMILARITY_SAVE_THRESHOLD = FIXED_VALUES.similaritySaveThreshold.value;
/** 類似度の 1 行が保存容量に数える大きさ（docs/decisions/retention.md の 2。migrations/0094_tag-similarities-triggers.sql） */
const SIMILARITY_ROW_BYTES = FIXED_VALUES.tagSimilarityRowBytes.value;

/** その人の、指定した記事の類似度の行（タグと記事の組ごと） */
export async function readSimilarities(
  db: Database,
  input: { userId: string; articleIds: readonly string[] },
): Promise<{ tagId: string; articleId: string; similarity: number }[]> {
  if (input.articleIds.length === 0) return [];
  return db.all(sql`
    select tag_id as "tagId", article_id as "articleId", similarity from tag_similarities
    where user_id = ${input.userId}
      and article_id in (select value from json_each(${JSON.stringify(input.articleIds)}))
  `);
}

/**
 * 類似度を書く（3）。行があれば値を変え（使用量によらない）、なければ行を作る（書いたあとの使用量が 90% 以上に
 * なるなら作らない。7）。どちらも、タグが有効で本人のもの、記事が本人の受信箱にある、版が読んだときのままで
 * あることを、書く文の中で確かめる。
 *
 * @returns 書いたら written。行を作ろうとして、ほかの仕事が先に作っていたら present。書けなかったら not_written
 */
export async function writeSimilarity(
  db: Database,
  input: {
    userId: string;
    tagId: string;
    articleId: string;
    revision: number;
    similarity: number;
    exists: boolean;
    analysis?: JudgedAnalysis;
  },
): Promise<"written" | "present" | "not_written"> {
  if (input.exists) {
    const updated = await getRow<{ tagId: string }>(
      db,
      sql`update tag_similarities set similarity = ${input.similarity}
      where tag_id = ${input.tagId} and article_id = ${input.articleId} and user_id = ${input.userId}
        and ${autoWriteAllowed(input)}
      returning tag_id as "tagId"`,
    );
    return updated ? "written" : "not_written";
  }
  const inserted = await getRow<{ tagId: string }>(
    db,
    sql`insert into tag_similarities (tag_id, user_id, article_id, similarity)
    select ${input.tagId}, ${input.userId}, ${input.articleId}, ${input.similarity}
    where ${autoWriteAllowed(input)} and ${fitsAfterNewRow(SIMILARITY_ROW_BYTES)}
    on conflict (tag_id, article_id) do nothing
    returning tag_id as "tagId"`,
  );
  if (inserted) return "written";
  const present = await getRow<{ found: number }>(
    db,
    sql`select 1 as found from tag_similarities
    where tag_id = ${input.tagId} and article_id = ${input.articleId} and user_id = ${input.userId}`,
  );
  return present ? "present" : "not_written";
}

/**
 * 類似度の行を消す（3）。tagId を省くと、その記事のその人の行すべて（埋め込みが空・失敗の記事）。タグが有効で
 * 本人のもの、記事が本人の受信箱にある、版が読んだときのままであることを、消す文の中で確かめる
 */
export async function deleteSimilarities(
  db: Database,
  input: {
    userId: string;
    articleId: string;
    revision: number;
    tagId?: string;
    analysis?: JudgedAnalysis;
  },
): Promise<void> {
  await db.run(sql`
    delete from tag_similarities
    where user_id = ${input.userId} and article_id = ${input.articleId}
      ${input.tagId === undefined ? sql`` : sql`and tag_id = ${input.tagId}`}
      and ${autoWriteAllowed({ ...input, tagId: sql`tag_similarities.tag_id` })}
  `);
}

/** 版を上げる SET 句（版を上げ、位置を先頭に戻す。docs/decisions/auto-tagging.md の 4） */
const bumpRevision = sql`revision = revision + 1, revised_at = ${DB_NOW_MS},
  cursor_created_at = null, cursor_article_id = null, finished = 0, cursor_moved_at = ${DB_NOW_MS}`;

/**
 * 起動したときに、判定の版か埋め込みの版が変わった人の版を上げる（4）。有効なタグのベクトルの判定の版か埋め込み
 * の版が今の版と違い、その人の版がそのタグのベクトルのタグの版と同じ人だけ（上げたあとは版がずれるので、二度は
 * 上がらない。名前と説明の推論が失敗したタグも版を残すので、起動のたびに上がり続けない）。
 *
 * @returns 版を上げた人
 */
export async function bumpForRevisionChange(
  db: Database,
  input: { judgeRevision: number; embeddingRevision: number },
): Promise<string[]> {
  const rows = await db.all<{ userId: string }>(sql`
    update tag_judging set ${bumpRevision}
    where exists (
      select 1 from tags t
      where t.user_id = tag_judging.user_id and t.deleted_at is null
        and t.vector_tag_revision = tag_judging.revision
        and (t.vector_judge_revision is not ${input.judgeRevision}
          or t.vector_embedding_revision is not ${input.embeddingRevision})
    )
    returning user_id as "userId"
  `);
  return rows.map((row) => row.userId);
}

/**
 * 埋め込みの版を変えたあとの最初の遡及が終わったら、その間の手直しを取り込むために版を上げる（4）。ベクトルの
 * 埋め込みの版が記録の版と同じで、ベクトルを作り始めた時刻が記録の時刻以前で、その人の版がベクトルのタグの版と
 * 同じ人だけ（上げたあとは版がずれ、作り直したあとは時刻が記録より後になるので一度だけ）。
 *
 * @returns 版を上げた人
 */
export async function bumpAfterBackfillCompletion(db: Database): Promise<string[]> {
  const rows = await db.all<{ userId: string }>(sql`
    update tag_judging set ${bumpRevision}
    where exists (
      select 1 from tags t, article_analysis_backfill b
      where b.id = 1 and b.completed_at is not null
        and t.user_id = tag_judging.user_id and t.deleted_at is null
        and t.vector_tag_revision = tag_judging.revision
        and t.vector_embedding_revision = b.completed_embedding_revision
        -- 同じミリ秒に記録されたときも、取り込み漏れのないよう上げる（作り直したあとは時刻が後になる）
        and t.vector_started_at <= b.completed_at
    )
    returning user_id as "userId"
  `);
  return rows.map((row) => row.userId);
}

/**
 * 統計の求め直し（2）。その人の解析済みの受信箱の記事（今の埋め込みの版の埋め込みがある記事）の数が、有効なタグの
 * 統計を求めたときの数から 100 件をまたいだか、2 倍以上になった（2,000 件に達するまで）人の版を上げ、印を付ける。
 * その人の版がベクトルのタグの版と同じで、印のない人だけ。
 *
 * @returns 版を上げた人
 */
export async function bumpForStatsGrowth(
  db: Database,
  input: { embeddingRevision: number; limit: number },
): Promise<string[]> {
  const rows = await db.all<{ userId: string }>(sql`
    with counted as materialized (
      -- 1 人 1 回だけ数える（materialized にしないと、条件を見るタグの行ごとに数え直す）。
      -- 判定に要る数は 4,000 未満まで（100 件の境と、2,000 件未満で求めた統計の 2 倍）なので、そこで数えるのを
      -- やめる（受信箱が大きい人でも、1 人あたりの手間を一定にする）
      select j.user_id, (
        select count(*) from (
          select 1 from user_articles ua
          join article_analyses x on x.article_id = ua.article_id
          where ua.user_id = j.user_id
            and x.embedding_revision = ${input.embeddingRevision} and x.embedding is not null
          limit ${STATS_SAMPLE_SIZE * FIXED_VALUES.tagStatsGrowthFactor.value}
        )
      ) as n
      from tag_judging j
      where j.stats_pending = 0
        and exists (select 1 from tags t where t.user_id = j.user_id and t.deleted_at is null)
    )
    update tag_judging set ${bumpRevision}, stats_pending = 1
    where user_id in (
      -- 条件に当たる人を絞ってから上限を掛ける（当たらない人で枠を使い切らない）
      select c.user_id from counted c
      where exists (
        select 1 from tags t
        where t.user_id = c.user_id and t.deleted_at is null
          and t.vector_tag_revision = (select revision from tag_judging where user_id = c.user_id)
          and t.stats_count is not null
          and (
            (t.stats_count < ${STATS_MIN_COUNT}) != (c.n < ${STATS_MIN_COUNT})
            or (t.stats_count >= ${STATS_MIN_COUNT} and t.stats_count < ${STATS_SAMPLE_SIZE}
              and c.n >= t.stats_count * ${FIXED_VALUES.tagStatsGrowthFactor.value})
          )
      )
      limit ${input.limit}
    )
      and stats_pending = 0
    returning user_id as "userId"
  `);
  return rows.map((row) => row.userId);
}
