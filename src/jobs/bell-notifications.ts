import {
  BELL_WINDOW_MS,
  type BellCandidate,
  type BellWindow,
  type CreatedNotification,
  findBellCandidates,
  insertArticleNotifications,
  insertBundleNotification,
  type PushDelivery,
  readBundledArticles,
  readPushDelivery,
} from "../db/bell-notifications";
import { countUnread } from "../db/inbox";
import { listPushRegistrations } from "../db/push-registrations";
import { htmlToText } from "../fetcher/parse-feed";
import { loggableError } from "../lib/log-error";
import { sanitizeHtml } from "../lib/sanitize-html";
import { deliverPush } from "../notify/deliver";
import { type BellNotification, BUNDLE_LINES, buildNotificationPayload } from "../notify/payload";
import { matchesBellWords, toMatchText } from "../notify/words";
import type { Platform } from "../platform";
import { FIXED_VALUES } from "../platform/config-values";

/*
 * ベルの通知（docs/decisions/notifications.md の 8〜13、web-push.md の 5、6）。取得の仕事が、
 * 取り込んだ記事を判定して通知の記事の行を作り、送る行なら端末ごとに送る仕事を積む。窓の 4 件目
 * （最初の bundled）の行を作ったら、窓が閉じる時刻を指定して、まとめの仕事を積む。送る仕事は、
 * 送るときに中身を組み立てて、Web Push で送る。
 *
 * 判定は取得の仕事が受信箱に配ったあとに行い、送るのは端末ごとの仕事にして取り込みと切り離す。言葉の照合は、
 * DB で候補のベルを引いてから TypeScript で行う（notify/words.ts）。まとめの仕事は定期実行では拾わない。
 */

/** 判定に使うフィードの本文の長さ（プレーンテキストの先頭のコードポイントの数） */
const MAX_JUDGED_BODY_LENGTH = FIXED_VALUES.bellJudgedBodyChars.value;

/** 取得の仕事が行を入れた記事 */
export type IngestedArticle = {
  id: string;
  /** 記事の行の公開日時。フィードに日付がなければ、取得の時刻 */
  publishedAt: Date;
  /** フィードに日付があったか。なければ、取り込んだ時刻を公開日時とみなす */
  dated: boolean;
  /** 言葉で判定する欄。記事の行と同じタイトルと要約 */
  title: string | null;
  summary: string | null;
  /**
   * フィードの本文の HTML と、その URL の基準。置き場に置いたかどうかによらない。判定するときにだけ
   * サニタイズしてプレーンテキストにし（サニタイズで中身ごと落とす要素の文字は、読者に見えないので
   * 当てない）、保存も返しもしない。本文がなければ null
   */
  body: { html: string; baseUrl: string } | null;
};

/**
 * 取得の仕事が行を入れた記事を判定し、当たったら通知の行を作って、送る仕事を積む。受信箱に
 * 配ったあとに呼ぶ。
 *
 * - Web Push が使えない設定なら、何もしない
 * - 判定する記事は、公開日時の新しい順に 既定で 50 件（BELL_JUDGE_PER_JOB_COUNT）まで。行は、公開日時の古い順に 1 件ずつ作る
 * - 言葉のあるベルは、言葉ごとに、タイトル、要約、フィードの本文（プレーンテキストにした先頭
 *   20,000 文字）のどれかにあれば当たる（docs/decisions/notifications.md の 6、8）
 * - 窓の最初の bundled の行を作ったら、窓が閉じる時刻に、その窓のまとめの仕事を積む
 * - 判定や積むのに失敗しても、取得の仕事は失敗にしない（その回の通知は出ないことがある。まとめの
 *   仕事を積む前に落ちたら、その窓のまとめは出ない）。行を作るか積むのに失敗した記事は飛ばし、
 *   残りの記事を続ける
 *
 * @param previousSuccessAt 今回より前に、このフィードの取得に最後に成功した時刻
 */
export async function notifyBells(
  platform: Pick<Platform, "db" | "jobs" | "push" | "configValues">,
  input: { previousSuccessAt: Date | null; articles: readonly IngestedArticle[] },
): Promise<void> {
  const { previousSuccessAt } = input;
  if (!platform.push || previousSuccessAt === null || input.articles.length === 0) return;
  const judged = [...input.articles]
    .sort((a, b) => b.publishedAt.getTime() - a.publishedAt.getTime())
    // 1 回の取得の仕事で判定する記事の数。公開日時の新しい順に選ぶ
    .slice(0, platform.configValues.bellJudgePerJobCount)
    .reverse();
  let candidates: BellCandidate[];
  try {
    candidates = await findBellCandidates(platform.db, {
      articleIds: judged.map((article) => article.id),
      previousSuccessAt,
    });
  } catch (error) {
    console.error("could not notify bells", { error: loggableError(error) });
    return;
  }
  // 1 件の失敗で、残りの記事の通知を捨てない
  for (const article of judged) {
    try {
      const found = matchWords(
        article,
        candidates.filter((candidate) => candidate.articleId === article.id),
      );
      if (found.length === 0) continue;
      const { created, bundles } = await insertArticleNotifications(platform.db, {
        articleId: article.id,
        publishedAt: article.dated ? article.publishedAt : null,
        hits: found,
      });
      await enqueueSends(platform, created);
      for (const window of bundles) {
        await platform.jobs.enqueue([{ type: "bundle-bell-notifications", ...window }], {
          runAt: new Date(window.windowStart + BELL_WINDOW_MS),
        });
      }
    } catch (error) {
      console.error("could not notify bells", {
        articleId: article.id,
        error: loggableError(error),
      });
    }
  }
}

/**
 * 候補のベルのうち、記事に当たるものを返す。言葉のないベルはそのまま当たり、言葉のあるベルは、
 * すべての言葉が記事の文字にあれば当たる。記事の文字は、言葉のあるベルがあるときだけ作る
 */
function matchWords(
  article: IngestedArticle,
  candidates: readonly BellCandidate[],
): BellCandidate[] {
  let judged: { text: string; end: number } | undefined;
  return candidates.filter(({ matchKey }) => {
    if (matchKey === null) return true;
    judged ??= judgedText(article);
    return matchesBellWords(judged.text, matchKey, judged.end);
  });
}

/**
 * 言葉と比べる記事の文字（toMatchText にしたもの）。タイトル、要約、フィードの本文を、空でないもの
 * だけ改行でつなぐ。本文は、空白をまとめたプレーンテキストを、コードポイントでちょうど 20,000 文字に
 * 切る。切った印は付けない（「…」は NFKC で「...」になり、言葉の文字に当たる）。検索の索引の、19,999 文字と
 * 「…」の切り方とは違う。
 *
 * 切った位置のすぐあとの 1 文字は残し、当てる範囲の終わり（end）をその前に置く。その文字は、言葉の
 * すぐあとに英数字があるかを見るためだけに使う（「Go|ogle」で切っても「Go」に当てない）
 */
function judgedText(article: IngestedArticle): { text: string; end: number } {
  const { body } = article;
  const plain =
    body === null
      ? null
      : htmlToText(sanitizeHtml(body.html, body.baseUrl), Number.POSITIVE_INFINITY);
  // 先頭の 20,001 コードポイントは、UTF-16 で 40,002 単位までに収まる
  const chars = plain ? Array.from(plain.slice(0, 2 * (MAX_JUDGED_BODY_LENGTH + 1))) : [];
  const cut = chars.slice(0, MAX_JUDGED_BODY_LENGTH).join("");
  const text = toMatchText([article.title, article.summary, cut].filter(Boolean).join("\n"));
  return { text: text + toMatchText(chars[MAX_JUDGED_BODY_LENGTH] ?? ""), end: text.length };
}

/**
 * 1 つの窓の通知のまとめの行を作り、送る行なら端末ごとに送る仕事を積む（docs/decisions/
 * notifications.md の 13）。取得の仕事が、窓が閉じる時刻を指定して積んだ仕事で動く。同じ窓の仕事が
 * 2 度動いても、まとめの行は窓に 1 つなので 1 通になる。まとめの行を作ってから積む前に落ちたら、
 * そのまとめは出ない（やり直した仕事は、窓にまとめの行があるので作らない）
 */
export async function runBundleBellNotification(
  platform: Pick<Platform, "db" | "jobs" | "push">,
  window: BellWindow,
): Promise<void> {
  if (!platform.push) return;
  const created = await insertBundleNotification(platform.db, window);
  if (created) await enqueueSends(platform, [created]);
}

/** 作った行のうち sent のものについて、その人の端末ごとに送る仕事を積む */
async function enqueueSends(
  platform: Pick<Platform, "db" | "jobs">,
  created: readonly CreatedNotification[],
): Promise<void> {
  const sent = created.filter((row) => row.state === "sent");
  if (sent.length === 0) return;
  const registrations = await listPushRegistrations(platform.db, [
    ...new Set(sent.map((row) => row.userId)),
  ]);
  const jobs = sent.flatMap((row) =>
    registrations
      .filter((registration) => registration.userId === row.userId)
      .map((registration) => ({
        type: "send-bell-notification" as const,
        notificationId: row.id,
        registrationId: registration.id,
      })),
  );
  if (jobs.length > 0) await platform.jobs.enqueue(jobs);
}

/**
 * 通知の行 1 つを、端末 1 つに送る。中身は送るときに組み立てる。登録の行がもうない、セッションの
 * 期限が切れた、ベルが外された、記事がもう受信箱に未読でない（まとめは、未読の記事が 1 件もない）、
 * のどれかなら送らない。送り方と応答の扱いは notify/deliver.ts（管理者への健全性の知らせと同じ）
 */
export async function runSendBellNotification(
  platform: Pick<Platform, "db" | "fetch" | "now" | "push" | "externalCalls">,
  job: { notificationId: string; registrationId: string },
): Promise<void> {
  const { db, push } = platform;
  if (!push) return;
  const delivery = await readPushDelivery(db, { ...job, now: platform.now() });
  if (!delivery) return;
  const content = await loadContent(platform, delivery);
  if (!content) return;
  await deliverPush(
    { ...platform, push },
    {
      registrationId: job.registrationId,
      registration: delivery.registration,
      payload: buildNotificationPayload(content, push.readerOrigin),
    },
  );
}

/**
 * 通知の行から、通知の中身を組み立てる。通知の記事の行はその記事、通知のまとめの行は窓の bundled の
 * 記事のうち受信箱に未読のもの（新しい順に 3 件と、その数）。まとめる記事がもうなければ undefined
 */
async function loadContent(
  platform: Pick<Platform, "db">,
  delivery: PushDelivery,
): Promise<BellNotification | undefined> {
  const { db } = platform;
  const { count, articles } = delivery.article
    ? { count: 1, articles: [delivery.article] }
    : await readBundledArticles(db, { ...delivery, limit: BUNDLE_LINES });
  if (articles.length === 0) return undefined;
  const { total: unread } = await countUnread(db, delivery.userId);
  return {
    bellId: delivery.bellId,
    words: delivery.words,
    feedName: delivery.feed === null ? null : feedName(delivery.feed),
    articles,
    count,
    unread,
  };
}

/** フィード名。購読の表示名、フィードの名前、フィードの URL のホストの順に、空でないものを使う */
function feedName(feed: NonNullable<PushDelivery["feed"]>): string {
  const named = [feed.displayName, feed.title].find((name) => name && name.trim() !== "");
  return named ?? new URL(feed.url).host;
}
