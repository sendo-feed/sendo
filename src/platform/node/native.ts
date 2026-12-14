/**
 * Rust の処理（crates/）を、napi-rs のネイティブのモジュールとして読み込む
 * （docs/decisions/tech-stack.md の 5）。ネイティブのモジュールを読み込むのは、このファイルだけ。Node から呼ぶ結びは
 * crates/node/。
 *
 * モジュールは pnpm build:native で native/sendo.node に作る（イメージでは /app/native/sendo.node）。
 */
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import type {
  AnalysisCandidate,
  ArticleAnalysisInput,
  ArticleAnalyzer,
  ArticlePage,
  ExtractedPage,
  LanguageDetectionResult,
  LanguageDetector,
  PageCard,
  PageContentExtractor,
  PageFeedReader,
  PageImageLink,
  SitemapFile,
} from "..";

interface MediaResult {
  links: PageImageLink[];
  candidates: string[];
  eligible: boolean;
  matches: boolean;
  html: string;
  lead: string[];
  later: string[];
}

/** crates/node が出す関数（napi-rs が名前を camelCase にする） */
export interface NativeModule {
  languageDetectorInfo(): { detector: string; pipelineRevision: number };
  detectArticleLanguage(html: string): Promise<LanguageDetectionResult>;
  pageImageLinks(html: string, url: string): Promise<MediaResult>;
  pageImageCandidates(
    bytes: Uint8Array,
    contentType: string | null,
    url: string,
  ): Promise<MediaResult>;
  comparePageImages(thumbnail: Uint8Array, candidate: Uint8Array | null): Promise<MediaResult>;
  replacePageImage(
    html: string,
    thumbnail: string,
    target: string,
    replacement: string,
  ): Promise<MediaResult>;
  pageLeadImages(html: string, url: string): Promise<MediaResult>;
  samePageImages(image: Uint8Array, other: Uint8Array): Promise<MediaResult>;
  removePageImage(html: string, src: string, url: string): Promise<MediaResult>;
  extractPageContent(
    bytes: Uint8Array,
    contentType: string | null,
    url: string,
  ): Promise<ExtractedPage | null>;
  /** napi-rs は、値のない項目を省く（null にしない） */
  findPageCards(
    bytes: Uint8Array,
    contentType: string | null,
    url: string,
  ): Promise<{
    cards: (Omit<PageCard, "publishedAt"> & { publishedAt?: number | null })[];
    truncated: boolean;
    pageTitle?: string | null;
    tooDeep: boolean;
  }>;
  /** napi-rs は、値のない項目を省く（null にしない） */
  readSitemap(
    bytes: Uint8Array,
    host: string,
  ): Promise<{
    kind: string;
    sitemaps: string[];
    urls: { url: string; lastmod?: number | null }[];
    tooManyLocs: boolean;
  }>;
  /** napi-rs は、値のない項目を省く（null にしない） */
  readArticlePage(
    bytes: Uint8Array,
    contentType: string | null,
    url: string,
  ): Promise<{
    metadata: { title?: string | null; publishedAt?: number | null; description?: string | null };
    content?: ExtractedPage | null;
  }>;
  analysisInfo(): { candidateRevision: number; embeddingRevision: number; dimension: number };
  loadEmbeddingModel(tokenizer: Uint8Array, model: Uint8Array, config: Uint8Array): Promise<void>;
  analyzeArticle(input: ArticleAnalysisInput): Promise<{
    candidates?: AnalysisCandidate[] | null;
    embedding?: Float32Array | null;
  }>;
  embedText(text: string): Promise<Float32Array | null>;
}

/** 埋め込みのモデルのファイル（docs/decisions/article-analysis.md の 6） */
export interface EmbeddingModelFiles {
  tokenizer: Uint8Array;
  model: Uint8Array;
  config: Uint8Array;
}

/**
 * 埋め込みのモデルのファイルを読む（pnpm model:prepare で用意したディレクトリ）。Rust の側はファイルを
 * 読まない（docs/decisions/article-analysis.md の 6）。読めなければ例外
 */
export async function readEmbeddingModelFiles(directory: string): Promise<EmbeddingModelFiles> {
  try {
    const read = (name: string) => readFile(path.join(directory, name));
    const [tokenizer, model, config] = await Promise.all([
      read("tokenizer.json"),
      read("model.safetensors"),
      read("config.json"),
    ]);
    return { tokenizer, model, config };
  } catch (error) {
    throw new Error(`could not read the embedding model: ${directory}`, { cause: error });
  }
}

/**
 * 埋め込みのモデルを読み込み、記事を解析する実装を作る。読み込めなければ例外
 * （docs/decisions/container.md の 2）
 */
export async function createArticleAnalyzer(
  native: NativeModule,
  files: EmbeddingModelFiles,
): Promise<ArticleAnalyzer> {
  await native.loadEmbeddingModel(files.tokenizer, files.model, files.config);
  return {
    ...native.analysisInfo(),
    analyze: async (input) => {
      const result = await native.analyzeArticle({ ...input, categories: [...input.categories] });
      return {
        ...(input.candidates ? { candidates: result.candidates ?? [] } : {}),
        ...(input.embedding ? { embedding: result.embedding ?? null } : {}),
      };
    },
    embedText: (text) => native.embedText(text),
  };
}

export function createLanguageDetector(native: NativeModule): LanguageDetector {
  return {
    ...native.languageDetectorInfo(),
    detect: (html) => native.detectArticleLanguage(html),
  };
}

/** ネイティブのモジュールを読み込む。なければ例外 */
export function loadNativeModule(file: string): NativeModule {
  return createRequire(import.meta.url)(file) as NativeModule;
}

/** 記事のページから本文を抜く（docs/decisions/content.md の 11）。重い処理はスレッドプールで動く */
export function createPageContentExtractor(native: NativeModule): PageContentExtractor {
  return {
    images: {
      links: async (html, url) => (await native.pageImageLinks(html, url)).links,
      candidates: async ({ bytes, contentType, url }) =>
        (await native.pageImageCandidates(bytes, contentType, url)).candidates,
      compare: (thumbnail, candidate) => native.comparePageImages(thumbnail, candidate),
      replace: async (html, link, replacement) =>
        (await native.replacePageImage(html, link.thumbnail, link.target, replacement)).html,
      leadImages: async (html, url) => {
        const { lead, later } = await native.pageLeadImages(html, url);
        return { lead, later };
      },
      samePicture: async (image, other) => (await native.samePageImages(image, other)).matches,
      removeImage: async (html, src, url) => (await native.removePageImage(html, src, url)).html,
    },
    extract: ({ bytes, contentType, url }) => native.extractPageContent(bytes, contentType, url),
    readArticlePage: async ({ bytes, contentType, url }): Promise<ArticlePage> => {
      const { metadata, content } = await native.readArticlePage(bytes, contentType, url);
      return {
        metadata: {
          title: metadata.title ?? null,
          publishedAt: metadata.publishedAt ?? null,
          description: metadata.description ?? null,
        },
        content: content ?? null,
      };
    },
  };
}

export function createPageFeedReader(native: NativeModule): PageFeedReader {
  return {
    findCards: async ({ bytes, contentType, url }) => {
      const { cards, truncated, pageTitle, tooDeep } = await native.findPageCards(
        bytes,
        contentType,
        url,
      );
      return {
        cards: cards.map((card) => ({
          url: card.url,
          title: card.title,
          publishedAt: card.publishedAt ?? null,
        })),
        truncated,
        pageTitle: pageTitle ?? null,
        tooDeep,
      };
    },
    // async にしない：napi が写したあとは、渡されたバイト列を読み終えるまで持ち続けない
    readSitemap: ({ bytes, host }): Promise<SitemapFile> =>
      native.readSitemap(bytes, host).then(({ kind, sitemaps, urls, tooManyLocs }) => ({
        kind: kind === "urlset" || kind === "sitemapindex" ? kind : "other",
        sitemaps,
        urls: urls.map((entry) => ({ url: entry.url, lastmod: entry.lastmod ?? null })),
        tooManyLocs,
      })),
  };
}
