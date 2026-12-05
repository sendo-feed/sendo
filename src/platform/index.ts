/**
 * 実行環境の緩衝層。
 *
 * DB、ファイル、外への取得、Rust のネイティブのモジュール、タイマーなど、実行環境の I/O をまとめる。
 * アプリ（api/、jobs/ など）は、ここのインターフェース越しに使い、テストでは差し替える。
 * 実装と入口（main.ts）は platform/node/ にある（docs/decisions/tech-stack.md の 3、docs/decisions/container.md）。
 *
 * Rust の処理（pageContent、pdfText、languageDetection、articleAnalysis）は Platform の必須の項目で、読み込めなければ
 * 起動しない（docs/decisions/container.md の 2）。pdfText は、起動するときに実際に子のプロセスを起こして確かめる。
 */
import type { SQL } from "drizzle-orm";
import type { Context } from "hono";
import type { Database } from "../db";
import type { ArticleCursor, ArticleListInput, InboxArticle } from "../db/inbox";
import type { SessionIdentity } from "../db/sessions";
import type { Job } from "../jobs/job";
import type { SyncNotifier } from "../lib/sync-notify";
import type { HealthRegistry } from "../system-status/current-health";
import type { ExternalCallCounter } from "../system-status/external-calls";
import type { TranslationEffort } from "./config";
import type { ConfigValues } from "./config-values";

/** 重い処理を、API の応答と切り離して後で実行する */
export interface JobQueue {
  /**
   * 仕事を積む。runAt を指定すると、その時刻になるまで取り出さない。指定しなければ、すぐに取り出せる
   * （docs/decisions/jobs.md の 1）
   */
  enqueue(
    jobs: readonly Job[],
    options?: {
      runAt?: Date;
      /**
       * 同時に 1 本だけ動かす仕事（記事の解析の遡及）を、その枠に未着手の仕事も着手済みの仕事もないときだけ
       * 積む。定期実行が使う。枠のない仕事には使えない
       */
      onlyIfIdle?: boolean;
      /**
       * 枠のある仕事を、その枠に未着手の仕事がないときだけ積む（着手済みの仕事があっても積む。動いている仕事が
       * 自分の続きを積むときや、自動のタグ付けの判定し直し）。枠のない仕事には使えない
       */
      unlessWaiting?: boolean;
      /**
       * onlyIfIdle か unlessWaiting と一緒に使う。仕事の中身の userId ごとに、同じ種類の枠のある仕事でまだ終わっていない
       * ものがこの数未満のときだけ積む（読者が開いたときに積む抜く仕事。docs/decisions/long-responses.md の 4）
       */
      perUserLimit?: number;
    },
  ): Promise<void>;
  enqueueDueDiscordFetches(now: Date, limit: number): Promise<number>;
  /**
   * ジョブの表が変わった（仕事を積んで行ができた・取り出した・終えた）回数。書き込みが終わってから増える。
   * 今の状態の API が、ジョブの表の数を使い回してよいかを決めるのに使う（docs/decisions/system-status.md の 6、15）
   */
  revision(): number;
  /** 今動いている仕事。始めた順（docs/decisions/system-status.md の 6） */
  running(): RunningJob[];
}

/** sendo のプロセスのメモリ（バイト） */
export interface ProcessMemory {
  /** RSS（プロセスが実際に使っているメモリ） */
  rssBytes: number;
  /** V8 のヒープの使用量 */
  heapUsedBytes: number;
}

/** 今動いている仕事。対象（フィードや記事、ユーザーの ID）は持たない */
export interface RunningJob {
  type: string;
  /** 何回目か（取り出した回数） */
  attempt: number;
  startedAt: Date;
}

/** 提供元に登録した、OAuth のクライアント */
export interface OAuthClient {
  clientId: string;
  clientSecret: string;
}

/** セルフホストする人が Discord Developer Portal で登録したアプリ */
export interface DiscordConfig extends OAuthClient {
  botToken: string;
  redirectUri: string;
  /** Bot の読み取りを枠に合わせて送る。通信の期限も送り始めるときに決める。 */
  botFetch?: typeof fetch;
}

/**
 * Sendo が OAuth の認可サーバーになるための設定（docs/decisions/mcp.md の 3、4）。
 * Claude.ai や ChatGPT などが、OAuth で /mcp につなぐのに使う
 */
export interface OAuthServerConfig {
  /**
   * 発行者（issuer）。Sendo を外から呼ぶときのオリジン（https://sendo.example.com）。
   * 許可の画面の API は sendo-reader から中継されて届き、リクエストの URL からは Sendo の
   * オリジンが分からないので、設定で受け取る
   */
  issuer: string;
  /** 許可の画面（/oauth/authorize）を置く sendo-reader のオリジン */
  readerOrigin: string;
}

/** Web Push の設定（docs/decisions/web-push.md の 2、3）。両方そろったときだけ使える */
export interface PushConfig {
  /** VAPID の JWT の sub（mailto: か https: の URL） */
  subject: string;
  /** 通知から記事を開く sendo-reader のオリジン */
  readerOrigin: string;
}

/** ブラウザのログインの設定（docs/decisions/accounts.md） */
export interface AuthConfig {
  /** ユーザーになれるメールアドレス（小文字） */
  allowedEmails: ReadonlySet<string>;
  /**
   * 管理者のメールアドレス（小文字。docs/decisions/system-status.md の 5）。ユーザーのメールがここに
   * あれば管理者。空なら管理者はいない
   */
  adminEmails: ReadonlySet<string>;
  /** Google のクライアント。なければ Google ではログインできない */
  google: OAuthClient | undefined;
  /** OAuth の認可サーバー。なければ OAuth は使えない（/mcp は MCP 用のトークンだけで使う） */
  oauth: OAuthServerConfig | undefined;
}

/**
 * オブジェクトの置き場（docs/decisions/content.md の 3）。記事の本文と、記事の URL の PDF（28）を置く。置く、読む、消すだけを
 * 使う。実装は、データのボリュームの上のファイル（platform/node/file-store.ts）
 */
export interface ObjectStore {
  /** 置く。文字は UTF-8 で、バイト列（記事の URL の PDF。決定の 28）はそのまま置く。同じ名前があれば上書きする */
  put(key: string, data: string | Uint8Array): Promise<void>;
  /** 文字として読む。なければ null */
  get(key: string): Promise<string | null>;
  /** バイト列として読む（記事の URL の PDF。決定の 29）。なければ null */
  getBytes(key: string): Promise<Uint8Array<ArrayBuffer> | null>;
  /**
   * バイト列として少しずつ読む（記事の URL の PDF を配るとき。決定の 29）。全体をメモリに持たない。size は開いた
   * ときの大きさ。なければ null
   */
  openBytes(key: string): Promise<{ body: ReadableStream<Uint8Array>; size: number } | null>;
  /** 消す。ない名前は、そのまま通す。1 回に 1,000 個まで */
  delete(keys: readonly string[]): Promise<void>;
}

/** 記事のページから抜いた本文（サニタイズしていない HTML） */
export interface ExtractedPage {
  title: string;
  html: string;
  /** 本文の文字数（タグを除いたもの） */
  textLength: number;
}

/** 記事の一覧のページで見つけた記事のカード（docs/decisions/page-feed-discovery.md の 3） */
export interface PageCard {
  /** 記事の URL（絶対の URL。フラグメントを除く。正規化していない） */
  url: string;
  /** 見出しの文字。見つからなければ空 */
  title: string;
  /** カードの日付（UNIX 時刻のミリ秒）。日付だけならその日の 0 時（UTC） */
  publishedAt: number | null;
}

/** サイトマップに載っていたページ（docs/decisions/page-feed-sitemaps.md の 14） */
export interface SitemapEntry {
  /** ページの URL（絶対の URL。フラグメントを除く。正規化していない） */
  url: string;
  /**
   * `<lastmod>`（UNIX 時刻のミリ秒。ミリ秒より細かい部分は切り捨てる）。日付だけならその日の 0 時（UTC）、時差の
   * ない時刻は UTC とみなす。年だけ・年と月だけのものと読めないものは null（docs/decisions/page-feed-sitemaps.md の 6）
   */
  lastmod: number | null;
}

/** サイトマップのファイルを読んだ結果（docs/decisions/page-feed-sitemaps.md の 14） */
export interface SitemapFile {
  /** `urlset`、`sitemapindex`、`other`（サイトマップでない、XML として正しくない、UTF-8 でない、途中で切れている） */
  kind: "urlset" | "sitemapindex" | "other";
  /** 目次の子のファイルの URL（書かれたまま）。ホストは確かめていない */
  sitemaps: string[];
  /** 一覧のページと同じホスト（先頭の `www.` の有無は同じとみなす）の http ／ https のページ。ファイルの順 */
  urls: SitemapEntry[];
  /** `<loc>` が 1 つのファイルの上限（50,000 件）を超えたか。超えたら、そこで読むのをやめる */
  tooManyLocs: boolean;
}

/**
 * 記事の一覧のページから、記事のカードを見つける（docs/decisions/page-feed-discovery.md の 3、13）。サイトマップも
 * 読む（docs/decisions/page-feed-sitemaps.md の 14）。Rust の処理を napi-rs で読み込む。外への取得はしない
 */
export interface PageFeedReader {
  findCards(input: {
    bytes: Uint8Array;
    contentType: string | null;
    /** 一覧のページの URL（リダイレクトのあと）。相対のリンクの基準にする */
    url: string;
  }): Promise<{
    /** ページの上から順のカード（URL の重なりを除き、200 枚まで） */
    cards: PageCard[];
    /** 200 枚の上限に届いたか（ちょうど 200 枚も含む。届いた回は、一覧を最後まで読めたとみなさない） */
    truncated: boolean;
    /** 一覧のページの名前：`<title>`、なければ `og:site_name`。空白をまとめたもの */
    pageTitle: string | null;
    /** 要素の入れ子が深すぎて、読まなかったか（解析が二乗の時間になるページを断る） */
    tooDeep: boolean;
  }>;
  /**
   * サイトマップのバイト列（gzip を伸ばしたあと）を読む。DTD で定義した実体は展開せず、その実体を使った
   * `<loc>` は使わない
   */
  readSitemap(input: {
    bytes: Uint8Array;
    /** 一覧のページのホスト。同じホストの URL だけを返す */
    host: string;
  }): Promise<SitemapFile>;
}

/**
 * 記事のページに書かれたタイトル・公開日時・要約（docs/decisions/page-feeds.md の 2、3、9）。
 * ページに書かれた値で、一覧のページの見出しを先にすること、見つけた時刻と比べること、長さで切ることは使う側で行う
 */
export interface ArticlePageMetadata {
  /** `og:title`、なければ `<title>`。空白をまとめたもの */
  title: string | null;
  /**
   * 公開者が書いた公開日時（UNIX 時刻のミリ秒）。記事の種類の JSON-LD の `datePublished`、
   * `article:published_time`、記事の種類の `itemscope` の直下の `itemprop="datePublished"` の順に、
   * 日付と時刻と時差のある ISO 8601 だけを読む
   */
  publishedAt: number | null;
  /** `<meta name="description">`。空白をまとめたもの */
  description: string | null;
}

/** 記事のページを読んだ結果 */
export interface ArticlePage {
  /** 本文が見つからなくても返す */
  metadata: ArticlePageMetadata;
  /** 抜いた本文。見つからなければ null */
  content: ExtractedPage | null;
}

/** 本文中の画像と、その画像だけを含むリンク */
export interface PageImageLink {
  thumbnail: string;
  target: string;
}

/** 画像の解析は Rust、取得は fetcher が担当する */
export interface PageImageProcessor {
  links(html: string, url: string): Promise<PageImageLink[]>;
  candidates(input: {
    bytes: Uint8Array;
    contentType: string | null;
    url: string;
  }): Promise<string[]>;
  compare(
    thumbnail: Uint8Array,
    candidate: Uint8Array | null,
  ): Promise<{ eligible: boolean; matches: boolean }>;
  replace(html: string, link: PageImageLink, replacement: string): Promise<string>;
  /** 導入の画像（3 枚まで）と、そのあとの画像（12 枚まで）の URL（docs/decisions/content.md の 21） */
  leadImages(html: string, url: string): Promise<{ lead: string[]; later: string[] }>;
  /** 縁の帯を除いてから、同じ写真かを見る。大きさは問わない */
  samePicture(image: Uint8Array, other: Uint8Array): Promise<boolean>;
  /** URL（leadImages が返したもの）が同じ最初の画像を落とす。空になったリンクも落とす */
  removeImage(html: string, src: string, url: string): Promise<string>;
}

/**
 * 記事のページのバイト列から本文を抜く（docs/decisions/content.md の 11、12）。Rust の処理を
 * napi-rs で読み込む。外への取得はしない。本文が見つからなければ null
 */
export interface PageContentExtractor {
  images?: PageImageProcessor;
  extract(input: {
    bytes: Uint8Array;
    contentType: string | null;
    /** ページの URL。本文の中のリンクと画像の URL の基準にする */
    url: string;
  }): Promise<ExtractedPage | null>;
  /**
   * 記事のページから、本文と、タイトル・公開日時・要約を一度に読む（docs/decisions/page-feeds.md の 9）。
   * 引数は extract と同じ。本文は extract と同じものを返す
   */
  readArticlePage(input: {
    bytes: Uint8Array;
    contentType: string | null;
    url: string;
  }): Promise<ArticlePage>;
}

/**
 * PDF から抜いた文字（docs/decisions/content.md の 31）。html は段落の `<p>` とページの区切りの `<hr>` だけで、
 * サニタイズしていない（サニタイズは呼ぶ側）。title は文書情報のタイトル（なければ空）
 */
export type PdfTextResult =
  | { status: "ok"; html: string; title: string }
  /** 子のプロセスが落ちた・止めた・出力の形が違う、または読めない PDF。抜けなかったものとして記録する */
  | { status: "failed"; reason: string }
  /** 子のプロセスを起こせなかった（sendo の側の問題）。仕事をやり直す */
  | { status: "unavailable"; reason: string };

/**
 * PDF のバイト列から文字を抜く（docs/decisions/content.md の 31）。抜くたびに、メモリを OS で限った短命の子の
 * プロセス（Rust の実行ファイル）を起こす。返す Promise は、子のプロセスが終わってから決まる（Rust の作業の
 * 領域を、そこで返すため。docs/decisions/jobs.md の 2）
 */
export interface PdfTextExtractor {
  extract(bytes: Uint8Array): Promise<PdfTextResult>;
}

export interface LanguageDetectionResult {
  language: string;
  status: "detected" | "insufficient" | "uncertain";
  score: number;
  margin: number;
  inputHash: string;
}

/** LLM や外部への通信を使わず、本文の自然文を判定する */
export interface LanguageDetector {
  detector: string;
  pipelineRevision: number;
  detect(html: string): Promise<LanguageDetectionResult>;
}

/** 記事の候補の語（docs/decisions/article-analysis.md の 8〜11） */
export interface AnalysisCandidate {
  /** 表記（NFKC のあと） */
  surface: string;
  /** まとめの鍵 */
  key: string;
  /** 出どころ。フィードのカテゴリか、記事の文字 */
  source: "category" | "text";
}

export interface ArticleAnalysisInput {
  title: string;
  /** 解析の入力に使う要約。同じフィードで同じ要約なら空にする（記事の解析の 8） */
  summary: string;
  /** 抜いた本文（なければフィードの本文）の HTML */
  html: string;
  categories: readonly string[];
  /** 候補の語を作るか */
  candidates: boolean;
  /** 埋め込みを作るか */
  embedding: boolean;
}

export interface ArticleAnalysisResult {
  /** 候補の語を求めたときだけ */
  candidates?: AnalysisCandidate[];
  /** 埋め込みを求めたときだけ。入力が空なら null（「入力が空」） */
  embedding?: Float32Array | null;
}

/** 記事から候補の語と埋め込みを作る（Rust。docs/decisions/article-analysis.md） */
export interface ArticleAnalyzer {
  candidateRevision: number;
  embeddingRevision: number;
  /** 埋め込みの次元 */
  dimension: number;
  analyze(input: ArticleAnalysisInput): Promise<ArticleAnalysisResult>;
  /** 文の埋め込み（タグの名前と説明など）。空なら null */
  embedText(text: string): Promise<Float32Array | null>;
}

/** SQLite の索引を作るための、共有記事の現在の入力。 */
export type SearchInput = {
  articleId: string;
  title: string | null;
  summary: string | null;
  contentKey: string | null;
  pageHtml: string | null;
  revision: string;
};

/**
 * 索引を書いた結果。stored：書いた。stale：入力が変わったか、同じ版の索引がすでにある。storage-full：書いたあとの
 * 使用量が上限の 80% を超えるので書かなかった（docs/decisions/article-search.md の 3）。feed-budget：記事のフィードの
 * 予算を超えるので書かなかった（docs/decisions/retention.md の 8）
 */
export type SearchStoreResult = "stored" | "stale" | "storage-full" | "feed-budget";

/** 検索の索引（docs/decisions/article-search.md の 3） */
export interface ArticleSearch {
  /**
   * 時期の来た待ちを limit 件まで返す。新しい記事の待ち（積んだ時刻のある行）を積んだ時刻の古い順に、そのあと
   * 遡及の待ち（積んだ時刻のない行）を記事の ID の順に返す
   */
  pending(limit: number): Promise<SearchInput[]>;
  /** 時期の来た待ちが残っているか */
  hasDue(): Promise<boolean>;
  /**
   * 遡及を進める。時期の来た新しい記事の待ちがなければ、索引のない記事を、前回の位置から記事の ID の順に
   * limit 件まで遡及の待ちに入れる。入れた数を返す
   */
  backfill(limit: number): Promise<number>;
  /**
   * その記事の再試行の時刻を後へ回す。feedBudget なら、フィードの予算で後回しにした印を付け（積み残しの遅れに
   * 数えない。docs/decisions/system-status.md の 2）、そうでなければ印を消す
   */
  retry(
    input: Pick<SearchInput, "articleId" | "revision">,
    options?: { feedBudget?: boolean },
  ): Promise<void>;
  store(input: {
    articleId: string;
    revision: string;
    content: string;
    bytes: number;
  }): Promise<SearchStoreResult>;
  find(input: ArticleListInput & { keyword: string }): Promise<{
    items: (InboxArticle & { snippet: string })[];
    next: ArticleCursor | null;
  }>;
}

/** 人ごとの同期の対象が変わったことを、利用者の接続に知らせる（docs/decisions/sync.md の 9）。 */
export interface SyncUpdates {
  connect(context: Context, session: SessionIdentity): Promise<Response>;
  notify: SyncNotifier;
}

/**
 * 今の状態が変わったことの知らせ（docs/decisions/system-status.md の 15）。管理者だけがつなげる WebSocket の接続に、
 * 値を載せずに知らせる
 */
export interface StatusUpdates {
  /** 101 を返す前の確かめ（オリジン、セッション、管理者）を終えたリクエストをつなぐ */
  connect(context: Context, session: SessionIdentity): Promise<Response>;
  /**
   * 今の状態が変わった。プロセス全体でまとめて、窓の終わりに 1 回だけ送る。つないでいる管理者がいなければ
   * 貯めない。失敗しても投げない
   */
  notify(): void;
}

/** 訳す文。断片ごとに ID を付ける（docs/decisions/translation.md の 10） */
export interface TranslationSegment {
  id: string;
  text: string;
}

/**
 * 訳せた呼び出しのトークン数（応答の usage。docs/decisions/translation.md の 18）。代わりのモデルに
 * 替わったときは、応答が返す合計
 */
export interface TranslationUsage {
  /** 入力のトークン数（キャッシュに書いた・読んだ分も足す） */
  inputTokens: number;
  outputTokens: number;
}

export type TranslationResult =
  /**
   * 訳せた。返ってこなかった断片は入らない。model は応答が返したモデル（代わりのモデルに替わったら、
   * 代わりのモデル）
   */
  | {
      status: "translated";
      segments: TranslationSegment[];
      model: string;
      usage: TranslationUsage;
    }
  /**
   * 拒否された（代わりのモデルでも訳せなかった）。category は拒否の応答の stop_details.category
   * （cyber など。なければ null。docs/decisions/translation.md の 17）
   */
  | { status: "refused"; category: string | null }
  /** 上限で切れた、または形の読めない応答 */
  | { status: "invalid" };

/**
 * 呼び出しの失敗。やり直しても通らないもの（要求の形の誤り）は retryable が false。responded は、
 * Claude API が受け付けずに断ったと分かる応答（400、401、403、404、413、429、529）のとき true。
 * 届かない・時間切れ・ほかの 5xx などでは false（受け付けられたかどうか分からない）
 */
export class TranslatorError extends Error {
  readonly responded: boolean;
  constructor(
    message: string,
    readonly retryable: boolean,
    options?: { cause?: unknown; responded?: boolean },
  ) {
    super(message, options);
    this.name = "TranslatorError";
    this.responded = options?.responded ?? false;
  }
}

/** 翻訳の段階（docs/decisions/translation.md の 9）。通常 ／ 長文 ／ 品質優先 */
export type TranslationTier = "normal" | "long" | "quality";

/** バッチで送る記事の段階（docs/decisions/translation.md の 9。送る本文が閾値以上なら長文） */
export type BatchTier = Exclude<TranslationTier, "quality">;

/** その場で訳す段階（その場の翻訳は通常、訳し直しは品質優先。docs/decisions/translation.md の 9） */
export type OnDemandTier = Exclude<TranslationTier, "long">;

/**
 * 段階で送るときの条件（思考量とプロンプトの版）。訳文の行に残す（docs/decisions/translation.md の 9、
 * 18）
 */
export interface TranslationConditions {
  effort: TranslationEffort;
  /** プロンプトの版（システムプロンプトと送る形を変えるたびに上げる、コードに持つ番号） */
  promptVersion: number;
}

/**
 * バッチで訳してもらう 1 件（docs/decisions/translation.md の 4）。id は記事の ID。tier の段階の
 * モデルと思考量で送る
 */
export interface BatchTranslationRequest {
  id: string;
  segments: readonly TranslationSegment[];
  tier: BatchTier;
}

/**
 * バッチの 1 件の結果。訳せた ／ 拒否 ／ 読めない応答（TranslationResult。訳せたときの断片は、送った
 * ものに絞っていない）か、errored ／ expired ／ canceled
 */
export type BatchTranslationResult = { id: string } & (
  | TranslationResult
  /**
   * 要求が通らなかった。errorType は Claude API の誤りの種類（invalid_request_error など）。
   * countedForModel は、要求の形の誤りをモデルを外す判断に数えた（回数には数えない。決定の 8、9）
   */
  | { status: "errored"; errorType: string | null; countedForModel: boolean }
  | { status: "expired" }
  | { status: "canceled" }
);

export type BatchTranslationStatus =
  /** まだ終わっていない */
  | { status: "in_progress" }
  /** 終わった。結果は記事ごと（返らなかった記事は入らない） */
  | { status: "ended"; results: BatchTranslationResult[] }
  /** もう見られない（404） */
  | { status: "gone" };

/** 記事を日本語に訳す（Claude API。docs/decisions/translation.md） */
export interface Translator {
  /**
   * バッチで送る記事の段階。送る本文（写す本文と、タイトル・要約は数えない。本文を送らなければ 0）の
   * Unicode の文字数が、設定の閾値以上なら長文（docs/decisions/translation.md の 9）
   */
  batchTier(sentBodyChars: number): BatchTier;
  /**
   * その段階で送るときの思考量とプロンプトの版（docs/decisions/translation.md の 18）。バッチは送る印を
   * 付けるときに、その場の翻訳は結果を書くときに、行に書く
   */
  conditions(tier: TranslationTier): TranslationConditions;
  /**
   * その場で訳す（通常の Messages API）。その場の翻訳は通常の段階、訳し直しは品質優先の段階で訳す
   * （docs/decisions/translation.md の 6、9）。呼び出しが失敗したら TranslatorError を投げる
   */
  translate(
    segments: readonly TranslationSegment[],
    options: { tier: OnDemandTier },
  ): Promise<TranslationResult>;
  /** バッチで使えなかった本文断片だけを、指定された条件で 1 回補う（決定の 4） */
  repairBatchBody(
    segments: readonly TranslationSegment[],
    options: { model: string; effort: TranslationEffort; timeoutMs: number },
  ): Promise<{
    segments: TranslationSegment[];
    usage: { inputTokens: number | null; outputTokens: number | null } | null;
  }>;
  /**
   * バッチを作って送る（Message Batches API）。バッチの ID を返す。失敗したら TranslatorError を投げる
   * （作れたかどうか分からないこともある）
   */
  createBatch(requests: readonly BatchTranslationRequest[]): Promise<string>;
  /** バッチを見にいき、終わっていれば結果を読む。見にいけなければ TranslatorError を投げる */
  checkBatch(batchId: string): Promise<BatchTranslationStatus>;
}

/**
 * 重い読み取り（docs/decisions/container.md の 5）。1 回で数百 ms を超える集計を、主のスレッドとは別の
 * スレッドの、書き込めない接続で流す。重い読み取りは 1 つずつ流す
 */
export interface HeavyRead {
  /**
   * 文を流して行を返す。書き込む文は失敗する。関数を渡すと、前の読み取りが終わって、この文を流す直前に呼んで
   * 文を作る（読み始めた時刻を文に入れるとき。docs/decisions/system-status.md の 6）
   */
  all<T>(query: SQL | (() => SQL)): Promise<T[]>;
}

/** アプリが実行環境から受け取るもの */
export interface Platform {
  db: Database;
  /** 重い読み取りを流す（主のスレッドを止めない） */
  heavyRead: HeavyRead;
  articleSearch: ArticleSearch;
  jobs: JobQueue;
  /** 記事の本文の置き場 */
  content: ObjectStore;
  /** 外部の URL を取得する。SSRF の確認は呼ぶ側（fetcher/）で行う */
  fetch: typeof fetch;
  now: () => Date;
  auth: AuthConfig;
  discord?: DiscordConfig;
  /** Web Push。設定がそろっていなければない（docs/decisions/web-push.md の 3） */
  push?: PushConfig;
  /**
   * 設定できる数の値（docs/decisions/container.md の 11）。起動したときに一覧（config-values.ts）と
   * 環境変数から 1 回だけ求める。名前で読み、環境変数・既定・範囲を使う場所に書かない
   */
  configValues: ConfigValues;
  /** 記事のページから本文を抜く（Rust） */
  pageContent: PageContentExtractor;
  /** PDF から文字を抜く（Rust の実行ファイルを子のプロセスで起こす） */
  pdfText: PdfTextExtractor;
  /** 記事の一覧のページから記事のカードを見つける（Rust） */
  pageFeed: PageFeedReader;
  /** 記事の主言語を調べる（Rust） */
  languageDetection: LanguageDetector;
  /** 記事から候補の語と埋め込みを作る（Rust） */
  articleAnalysis: ArticleAnalyzer;
  syncUpdates: SyncUpdates;
  /** 今の状態が変わったことの知らせ（docs/decisions/system-status.md の 15） */
  statusUpdates: StatusUpdates;
  /** sendo のプロセスのメモリ（docs/decisions/system-status.md の 3） */
  memory(): ProcessMemory;
  /**
   * sendo のプロセスが起動した時刻。積み残しのうち、最後に進んだ時刻から遅れを測る仕組みの起点に使う
   * （docs/decisions/system-status.md の 2）
   */
  startedAt: Date;
  /**
   * 外のサービス（Claude API、Discord の REST API、プッシュサービス）への要求と失敗の数。プロセスのメモリに持ち、
   * 標本が使う（docs/decisions/system-status.md の 12 の external-service）
   */
  externalCalls: ExternalCallCounter;
  /**
   * 健全性の指標の一覧と、標本と見張りが最後に判定した結果（プロセスのメモリ）。今の状態の API が、指標ごとの
   * 今の判定を返すのに使う（docs/decisions/system-status.md の 6、8）
   */
  health: HealthRegistry;
  /** 記事を訳す。API キーがなければない（docs/decisions/translation.md の 15） */
  translator?: Translator;
}

/**
 * 許可するメールの並び（カンマか空白で区切る）を読む。小文字にそろえ、空のものは除く。
 * 設定は実行環境ごとに渡し方が違うので、読むのは緩衝層の実装で行い、形だけここで決める。
 */
export function parseEmailList(value: string | undefined): ReadonlySet<string> {
  return new Set(
    (value ?? "")
      .split(/[\s,]+/)
      .map((email) => email.trim().toLowerCase())
      .filter((email) => email !== ""),
  );
}

/** 手元で動かすときに、http でもよいホスト */
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * 設定に書いたオリジン（https://sendo.example.com）を読む。末尾の / は除く。
 * https（手元で動かすなら http://localhost なども）で、パス・クエリ・フラグメント・
 * ユーザー名のないものだけを受ける。空なら undefined、形が正しくなければ例外
 */
export function parseOrigin(value: string | undefined): string | undefined {
  const text = value?.trim() ?? "";
  if (text === "") return undefined;
  const url = new URL(text);
  const secure =
    url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname));
  if (
    !secure ||
    url.username !== "" ||
    url.password !== "" ||
    url.pathname !== "/" ||
    url.search !== "" ||
    url.hash !== "" ||
    text.endsWith("?") ||
    text.endsWith("#")
  ) {
    throw new Error(`not an https origin: ${text}`);
  }
  return url.origin;
}
