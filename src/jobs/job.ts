import { z } from "zod";
import { MAX_FOLDER_NAME_LENGTH } from "../db/folders";
import { MAX_URL_LENGTH } from "../opml";
import { CONFIG_VALUES } from "../platform/config-values";

/**
 * キューに流す仕事。表に積んだ中身は、取り出す側で必ず検証する（壊れた行や古い形の仕事を動かさない）。
 * 種類を足すときは、ここに足して runJob（index.ts）で受ける。
 */
export const jobSchema = z.discriminatedUnion("type", [
  /**
   * フィードの取得。サイトマップの方式のフィードは、フィードごとに、ジョブの表に 1 本だけ置く（未着手 1 つ・着手済み
   * 1 つの枠。docs/decisions/page-feed-sitemaps.md の 4）。枠は、積むときにジョブの表がフィードの行から決める
   */
  z.object({ type: z.literal("fetch-feed"), feedId: z.string().min(1) }),
  z.object({ type: z.literal("fetch-discord"), feedId: z.string().min(1) }),
  /** 1 日 1 回の片付け（docs/decisions/retention.md の 4、5）。定期実行が積む */
  z.object({ type: z.literal("clean-up") }),
  /**
   * フィードの予算による片付け（docs/decisions/retention.md の 8）。圧迫を検知した取得の仕事と、1 日 1 回の片付けが積む。
   * フィードごとに未着手は 1 つ（枠）
   */
  z.object({ type: z.literal("reclaim-feed-storage"), feedId: z.string().min(1) }),
  /**
   * 片付けで消しきれなかった通知の行の続き（docs/decisions/notifications.md の 10）。片付けと、この
   * 仕事が、最後の文まで満杯に消したときに積む
   */
  z.object({ type: z.literal("clean-up-bell-notifications") }),
  /**
   * 片付けで消しきれなかった、古い仕事の実行の記録の続き（docs/decisions/system-status.md の 4）。
   * 片付けと、この仕事が、最後の文まで満杯に消したときに積む
   */
  z.object({ type: z.literal("clean-up-job-runs") }),
  /**
   * 片付けで消しきれなかった、24 時間より古い PDF の試みの記録の続き（docs/decisions/content.md の 27）。片付けと、
   * この仕事が、最後の文まで満杯に消したときに積む
   */
  z.object({ type: z.literal("clean-up-pdf-fetch-attempts") }),
  z.object({ type: z.literal("index-article-search") }),
  /**
   * 未処理・古い版の言語判定を小分けに進める。定期実行と起動時に積む。articleIds があれば、その記事
   * だけ（取り込んだとき、ページを抜き終えたとき。docs/decisions/jobs.md の 13）
   */
  z.object({
    type: z.literal("detect-article-languages"),
    articleIds: z
      .array(z.string().min(1))
      .min(1)
      .max(CONFIG_VALUES.languageDetectionPerJobCount.max)
      .optional(),
    after: z
      .object({
        articleId: z.string().min(1),
        source: z.enum(["feed", "page", "metadata"]),
      })
      .optional(),
  }),
  /**
   * 訳文の行の手入れ（docs/decisions/translation.md の 1、7）。止まった翻訳を戻し、API キーがあれば
   * 訳すかどうかを決める。定期実行が 5 分おきに積む
   */
  z.object({ type: z.literal("maintain-translations") }),
  /**
   * 指定した記事について、訳すかどうかを決める（判定を保存したとき、ページを抜けなかったと記録した
   * とき。docs/decisions/jobs.md の 13）
   */
  z.object({
    type: z.literal("decide-translations"),
    articleIds: z
      .array(z.string().min(1))
      .min(1)
      .max(CONFIG_VALUES.languageDetectionPerJobCount.max),
  }),
  /**
   * その場の翻訳と訳し直し（docs/decisions/translation.md の 5、6）。startedAt は行の始めた時刻
   * （ミリ秒）。retranslation なら訳し直し（Opus で訳し、訳し直しの印を付ける）
   */
  z.object({
    type: z.literal("translate-article"),
    articleId: z.string().min(1),
    startedAt: z.int().nonnegative(),
    retranslation: z.boolean().optional(),
  }),
  /**
   * ベルの通知の行 1 つを、端末 1 つに送る（docs/decisions/web-push.md の 5）。取得の仕事が、
   * 送る行を作ったときに積む。中身は送るときに組み立てる
   */
  z.object({
    type: z.literal("send-bell-notification"),
    notificationId: z.string().min(1),
    registrationId: z.string().min(1),
  }),
  /**
   * 管理者への健全性の知らせを、端末 1 つに送る（docs/decisions/system-status.md の 11）。標本が、知らせる
   * 記録の行に印を付けたときと、知らせた行を終えたときに積む。中身は送るときに組み立てる
   */
  z.object({
    type: z.literal("send-health-alert"),
    eventId: z.string().min(1),
    registrationId: z.string().min(1),
  }),
  /**
   * 1 つの窓のまとめを作って送る（docs/decisions/notifications.md の 13）。取得の仕事が、窓の最初の
   * bundled の通知の記事の行を作ったときに、窓が閉じる時刻を指定して積む。windowStart は窓の
   * 始まり（ミリ秒）
   */
  z.object({
    type: z.literal("bundle-bell-notifications"),
    userId: z.string().min(1),
    bellId: z.string().min(1),
    windowStart: z.int().nonnegative(),
  }),
  /**
   * 指定した記事を解析する（docs/decisions/article-analysis.md の 1）。ページの本文を抜いた・抜けなかった
   * を記録したときと、ページから抜かない記事を取り込んだときに積む
   */
  z.object({
    type: z.literal("analyze-articles"),
    articleIds: z.array(z.string().min(1)).min(1).max(CONFIG_VALUES.articleAnalysisPerJobCount.max),
    /** 拾い直しの仕事。書いたあとの使用量が 80% を超えるなら書かない（決定の 4） */
    background: z.literal(true).optional(),
  }),
  /**
   * 記事の解析の遡及（docs/decisions/article-analysis.md の 2）。ジョブの表に 1 本だけ置き（未着手 1 つ・
   * 着手済み 1 つの枠）、位置から続ける。定期実行が、遡及が終わっておらず仕事がないときだけ積み、仕事が
   * 自分の続きを積む
   */
  z.object({ type: z.literal("backfill-article-analyses") }),
  /**
   * 自動のタグ付けの判定し直し（docs/decisions/auto-tagging.md の 6）。人ごとに、ジョブの表に 1 本だけ置く
   * （未着手 1 つ・着手済み 1 つの枠）。版を持たず、動いたときにその人の今の版を読む
   */
  z.object({ type: z.literal("rejudge-tags"), userId: z.string().min(1) }),
  /**
   * 自動のタグ付けの判定（docs/decisions/auto-tagging.md の 5）。判定待ちの表の行を処理する。人ごとに、ジョブの
   * 表に 1 本だけ置く。版を持たず、動いたときにその人の今の版を読む
   */
  z.object({ type: z.literal("judge-tags"), userId: z.string().min(1) }),
  /**
   * 記事の一覧のページで見つけた URL を、記事のページを読んでから記事にする（docs/decisions/page-feeds.md の 5）。
   * フィードごとに、ジョブの表に 1 本だけ置く（未着手 1 つ・着手済み 1 つの枠）。一覧のページを読んだ取得の仕事、
   * 続きの仕事、裏の区切りの拾い直しが積む
   */
  z.object({ type: z.literal("fetch-page-articles"), feedId: z.string().min(1) }),
  /**
   * 記事のページから本文を抜く（docs/decisions/content.md の 10）。取得の仕事のあとで積む。読者が開いたときに積む
   * 仕事は interactive の印を持ち、記事ごとの一意の枠に置く（決定の 14。extractPageSlot）
   */
  z.object({
    type: z.literal("extract-page"),
    articleId: z.string().min(1),
    interactive: z.literal(true).optional(),
    /**
     * 開いたときに積んだ仕事の、積んだ利用者（docs/decisions/long-responses.md の 4）。利用者ごとに、まだ終わっていない
     * ものを数える。前からある仕事には付いていない
     */
    userId: z.string().min(1).optional(),
  }),
  z.object({
    type: z.literal("import-feeds"),
    /** 誰の購読としてインポートするか */
    userId: z.string().min(1),
    feeds: z
      .array(
        z.object({
          url: z.string().min(1).max(MAX_URL_LENGTH),
          folder: z.string().min(1).max(MAX_FOLDER_NAME_LENGTH).nullable(),
        }),
      )
      .min(1)
      // 値を下げて起動し直しても、前に積んだ仕事を読めるよう、範囲の最大で確かめる（container.md の 11）
      .max(CONFIG_VALUES.opmlImportPerJobCount.max),
  }),
]);

export type Job = z.infer<typeof jobSchema>;

/**
 * 読者が開いたときに積む、ページから抜く仕事の枠の名前（記事ごとに 1 つ。docs/decisions/content.md の 14）。開いたとき
 * に、この枠にまだ終わっていない仕事があるかも、この名前で見る
 */
export function extractPageSlot(articleId: string): string {
  return `extract-page:${articleId}`;
}
