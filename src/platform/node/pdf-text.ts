/**
 * PDF の文字を、抜くたびに起こす短命の子のプロセスで抜く（docs/decisions/content.md の 31、tech-stack.md の 5）。
 * 子のプロセスを起こすのは、このファイルだけ。
 *
 * 子は、イメージに入れた Rust の実行ファイル（crates/pdf-text。pnpm build:native で native/sendo-pdf-text に作る）。
 *
 * - 上限は、一覧（config-values.ts）の値を引数で渡す。メモリ（アドレス空間）の上限は、子が何よりも先に自分に
 *   当てる（Node の child_process には当てる口がないため）。起動するときの確かめ（verifyPdfTextExtractor）が、
 *   同じ引数で起こして、上限の下で抜けることを見る
 * - PDF は標準入力で渡し、本文とタイトルを標準出力で受ける。読む量は、本文の上限（contentBytes）、タイトルの
 *   上限の UTF-8 の最大（pageArticleTitleChars × 4）、包む分（OUTPUT_ENVELOPE_BYTES）までにし、超えたら読むのを
 *   やめて子を止める
 * - 起こしてから pdfProcessKillSeconds で子を止める（SIGKILL）。止めたときも、返す Promise は子が終わった
 *   （close）あとに決める。Rust の作業の領域を、子が終わってから返すため（jobs.md の 2）
 * - 子の標準エラー出力は、STDERR_BYTES まで読んで、抜けなかった理由（ログにだけ出す）に添える。それより先は
 *   読み捨てる
 * - 子が 0 以外で終わった・シグナルで落ちた（メモリの上限で abort したときを含む）・止めた・出力の形が違うときは
 *   failed、起こせなかった（実行ファイルがない、権限がない、メモリが足りないなど）ときと、子が PDF を読む前に
 *   終わった（SETUP_FAILURE_CODES）ときは unavailable
 */
import { spawn } from "node:child_process";
import type { PdfTextExtractor, PdfTextResult } from "..";
import { FIXED_VALUES } from "../config-values";

/** 子が標準出力に書く形の 1 行目（crates/pdf-text の OUTPUT_MAGIC） */
const OUTPUT_MAGIC = "sendo-pdf-text 1";
/** 本文とタイトルを包む分（1 行目と、2 つの長さを書いた 2 行目）として読む余裕 */
const OUTPUT_ENVELOPE_BYTES = 64;
/**
 * 子が、PDF を読む前に終わったことを示す終わり方（crates/pdf-text の main.rs）。3 は上限を当てられない、64 は
 * 引数の誤り、126 と 127 はシェルなどが実行できなかったとき。起こせなかったときと同じく unavailable にする
 */
const SETUP_FAILURE_CODES = new Set([3, 64, 126, 127]);
/** 子の標準エラー出力を、ログに添えるために読む量 */
const STDERR_BYTES = 4096;

const MAX_HTML_BYTES = FIXED_VALUES.contentBytes.value;
/** タイトルの文字数の上限の、UTF-8 での最大のバイト数 */
const MAX_TITLE_BYTES = FIXED_VALUES.pageArticleTitleChars.value * 4;

/** 子に渡す上限の引数 */
export function pdfTextLimitArgs(): string[] {
  return [
    "--memory-bytes",
    String(FIXED_VALUES.pdfProcessMemoryBytes.value),
    "--seconds",
    String(FIXED_VALUES.pdfTextSeconds.value),
    "--pages",
    String(FIXED_VALUES.pdfPagesCount.value),
    "--html-bytes",
    String(MAX_HTML_BYTES),
    "--title-chars",
    String(FIXED_VALUES.pageArticleTitleChars.value),
  ];
}

export interface PdfTextProcessOptions {
  /** 実行ファイル */
  command: string;
  /** 上限の引数の前に置く引数（テストで、実行ファイルの代わりにシェルを起こすときに使う） */
  prefixArgs?: readonly string[];
  /** 起こしてから止めるまで（テストで短くする）。既定は pdfProcessKillSeconds */
  killMs?: number;
}

export function createPdfTextExtractor(options: PdfTextProcessOptions): PdfTextExtractor {
  const killMs = options.killMs ?? FIXED_VALUES.pdfProcessKillSeconds.value * 1000;
  return {
    extract: (bytes) =>
      runPdfTextProcess(options.command, [...(options.prefixArgs ?? []), ...pdfTextLimitArgs()], {
        bytes,
        killMs,
      }),
  };
}

function runPdfTextProcess(
  command: string,
  args: readonly string[],
  input: { bytes: Uint8Array; killMs: number },
): Promise<PdfTextResult> {
  return new Promise((resolve) => {
    let settled = false;
    const settle = (result: PdfTextResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
    } catch (error) {
      settle({ status: "unavailable", reason: describeError(error) });
      return;
    }
    let started = false;
    let timedOut = false;
    let overflowed = false;
    const stdout: Buffer[] = [];
    let stdoutBytes = 0;
    const stderr: Buffer[] = [];
    let stderrBytes = 0;
    const maxRead = MAX_HTML_BYTES + MAX_TITLE_BYTES + OUTPUT_ENVELOPE_BYTES;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, input.killMs);

    child.once("spawn", () => {
      started = true;
    });
    child.once("error", (error) => {
      // 起こせなかった。起こしたあとの失敗（止める合図を送れないなど）は、close で決める
      if (started) return;
      clearTimeout(timer);
      settle({ status: "unavailable", reason: describeError(error) });
    });
    child.stdout?.on("data", (chunk: Buffer) => {
      if (overflowed) return;
      stdoutBytes += chunk.byteLength;
      if (stdoutBytes > maxRead) {
        // 読む量の上限を超えた。読むのをやめて子を止める
        overflowed = true;
        stdout.length = 0;
        child.kill("SIGKILL");
        return;
      }
      stdout.push(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrBytes >= STDERR_BYTES) return;
      const part = chunk.subarray(0, STDERR_BYTES - stderrBytes);
      stderr.push(part);
      stderrBytes += part.byteLength;
    });
    // 子が先に終わると書けない（EPIPE）。結果は close で決める
    child.stdin?.on("error", () => {});
    child.stdin?.end(input.bytes);

    child.once("close", (code, signal) => {
      clearTimeout(timer);
      if (!started) return;
      const detail = Buffer.concat(stderr).toString("utf8").trim();
      const failed = (reason: string): PdfTextResult => ({
        status: "failed",
        reason: detail ? `${reason}: ${detail}` : reason,
      });
      if (timedOut) return settle(failed("the pdf text process was killed after the time limit"));
      if (overflowed) return settle(failed("the pdf text process wrote too much output"));
      if (code !== null && SETUP_FAILURE_CODES.has(code)) {
        // 子の中で上限を当てられない、引数が誤っている、実行できない。PDF ではなく sendo の側の問題
        return settle({
          status: "unavailable",
          reason: `the pdf text process could not start (code ${code})${detail ? `: ${detail}` : ""}`,
        });
      }
      if (code !== 0) {
        return settle(failed(`the pdf text process exited with ${signal ?? `code ${code}`}`));
      }
      const parsed = parseOutput(Buffer.concat(stdout));
      settle(parsed ?? failed("the pdf text process wrote a malformed output"));
    });
  });
}

/**
 * 子の出力を読む。1 行目が OUTPUT_MAGIC、2 行目がタイトルと本文のバイト数で、そのあとにちょうどその長さの
 * タイトルと本文が続くものだけを受ける。形が違えば null
 */
export function parseOutput(output: Uint8Array): PdfTextResult | null {
  const firstLineEnd = output.indexOf(0x0a);
  if (firstLineEnd < 0) return null;
  const secondLineEnd = output.indexOf(0x0a, firstLineEnd + 1);
  if (secondLineEnd < 0) return null;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  try {
    if (decoder.decode(output.subarray(0, firstLineEnd)) !== OUTPUT_MAGIC) return null;
    const lengths = /^(\d{1,7}) (\d{1,7})$/.exec(
      decoder.decode(output.subarray(firstLineEnd + 1, secondLineEnd)),
    );
    if (!lengths) return null;
    const titleBytes = Number(lengths[1]);
    const htmlBytes = Number(lengths[2]);
    if (titleBytes > MAX_TITLE_BYTES || htmlBytes > MAX_HTML_BYTES) return null;
    const start = secondLineEnd + 1;
    if (output.byteLength !== start + titleBytes + htmlBytes) return null;
    const title = decoder.decode(output.subarray(start, start + titleBytes));
    const html = decoder.decode(output.subarray(start + titleBytes));
    return { status: "ok", html, title };
  } catch {
    // UTF-8 として読めない
    return null;
  }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 起動するときに抜いて確かめる、小さな PDF の文字 */
const CHECK_TEXT = "Sendo PDF text check";

/**
 * 起動するときに、本番と同じ上限の下で実際に子のプロセスを起こし、小さな PDF から文字を抜けることを確かめる
 * （docs/decisions/content.md の 31、container.md の 2）。抜けなければ投げて、起動を止める
 */
export async function verifyPdfTextExtractor(extractor: PdfTextExtractor): Promise<void> {
  const result = await extractor.extract(checkPdf());
  if (result.status !== "ok" || !result.html.includes(CHECK_TEXT)) {
    const reason = result.status === "ok" ? "the text was not extracted" : result.reason;
    throw new Error(`the pdf text process does not work: ${reason}`);
  }
}

/** CHECK_TEXT を Helvetica で 1 行書いた、1 ページの PDF */
export function checkPdf(): Uint8Array {
  const content = `BT /F1 12 Tf 72 720 Td (${CHECK_TEXT}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
  ];
  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((object, i) => {
    offsets.push(pdf.length);
    pdf += `${i + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(pdf);
}
