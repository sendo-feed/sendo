import { describe, expect, it } from "vitest";
import {
  checkPdf,
  createPdfTextExtractor,
  parseOutput,
  pdfTextLimitArgs,
  verifyPdfTextExtractor,
} from "../../../src/platform/node/pdf-text";
import { PDF_TEXT_EXECUTABLE } from "../../db";
import {
  hugeXrefWidthPdf,
  imageOnlyPdf,
  irPdf,
  japanesePdf,
  objectStreamBomb,
} from "../../fixtures/pdfs";
import { timingTest } from "../../timing";

/*
 * PDF の文字を、抜くたびに起こす子のプロセスで抜く（docs/decisions/content.md の 31）。本物の実行ファイル
 * （pnpm build:native が作る native/sendo-pdf-text）を、本番と同じ上限の引数で起こす。止める・読む量・起こせない
 * ときは、実行ファイルの代わりにシェルを起こして確かめる
 */

const real = () => createPdfTextExtractor({ command: PDF_TEXT_EXECUTABLE });

/** 実行ファイルの代わりに、シェルのスクリプトを起こす（上限の引数は $1 から先に渡る） */
const shell = (script: string, killMs?: number) =>
  createPdfTextExtractor({
    command: "/bin/sh",
    prefixArgs: ["-c", script, "sh"],
    ...(killMs !== undefined && { killMs }),
  });

const header = (title: string, html: string) =>
  `sendo-pdf-text 1\n${new TextEncoder().encode(title).byteLength} ${new TextEncoder().encode(html).byteLength}\n`;

describe("本物の実行ファイル", () => {
  it("日本語の PDF から、段落とページの区切りの本文とタイトルを抜く", async () => {
    const result = await real().extract(irPdf());
    expect(result).toMatchObject({ status: "ok", title: "連結業績予想の修正に関するお知らせ" });
    if (result.status !== "ok") throw new Error("not ok");
    expect(result.html).toMatch(
      /^<p>2026年12月3日伊藤忠商事株式会社<\/p><p>連結業績予想の修正に関するお知らせ<\/p>/,
    );
    expect(result.html.split("<hr>")).toHaveLength(2);
  });

  it("文字のない PDF は、本文を空にして返す", async () => {
    expect(await real().extract(imageOnlyPdf())).toEqual({ status: "ok", html: "", title: "" });
  });

  it("壊れた PDF は failed", async () => {
    const result = await real().extract(new TextEncoder().encode("%PDF-1.7\nbroken"));
    expect(result).toMatchObject({ status: "failed", reason: expect.stringContaining("code 2") });
  });

  it("伸ばすと上限を超えるオブジェクトのストリームでも、sendo のプロセスのメモリは増えず、本文を返さない", async () => {
    const pdf = await objectStreamBomb();
    const before = process.memoryUsage().rss;
    const result = await real().extract(pdf);
    // 子は上限で落ちるか、伸ばすのをやめて読めたところまでで終わる。どちらも本文はない
    expect(result.status === "failed" || (result.status === "ok" && result.html === "")).toBe(true);
    expect(process.memoryUsage().rss - before).toBeLessThan(100 * 1024 * 1024);
  });

  it("xref の /W の大きな値で abort しても、落ちるのは子だけで、failed になる", async () => {
    const result = await real().extract(hugeXrefWidthPdf());
    expect(result).toMatchObject({ status: "failed", reason: expect.stringContaining("SIGABRT") });
  });

  it("起動するときの確かめが、本番と同じ上限の下で抜けることを確かめる", async () => {
    await expect(verifyPdfTextExtractor(real())).resolves.toBeUndefined();
    const result = await real().extract(checkPdf());
    expect(result).toMatchObject({ status: "ok", html: "<p>Sendo PDF text check</p>" });
  });

  it("1 ページに ASCII が多くても、本文の HTML が上限に収まるページは捨てない", async () => {
    const line = "a".repeat(90000);
    const result = await real().extract(japanesePdf([[[line]]]));
    expect(result).toMatchObject({ status: "ok", html: `<p>${line}</p>` });
  });

  it("子は上限の引数で起こす", () => {
    expect(pdfTextLimitArgs()).toEqual([
      "--memory-bytes",
      String(400 * 1024 * 1024),
      "--seconds",
      "10",
      "--pages",
      "1000",
      "--html-bytes",
      "262144",
      "--title-chars",
      "500",
    ]);
  });

  it("本文の大きさの上限（256KB）ちょうどまでのページを残し、超えるページの前で打ち切る", async () => {
    // 1 ページめは「あ」（3 バイト）を 43,700 字、2 ページめは「あ」を 43,675 字と「a」を 1 字。`<p>` `</p>` と
    // 区切りの `<hr>` を足して、ちょうど 262,144 バイトになる
    const first = "あ".repeat(43700);
    const second = `${"あ".repeat(43675)}a`;
    const kept = await real().extract(japanesePdf([[[first]], [[second]]]));
    if (kept.status !== "ok") throw new Error(kept.status);
    expect(new TextEncoder().encode(kept.html).byteLength).toBe(262144);
    expect(kept.html.split("<hr>")).toHaveLength(2);
    // 2 ページめを 1 文字長くすると、2 ページめを含めず 1 ページめの切れ目で打ち切る
    const cut = await real().extract(japanesePdf([[[first]], [[`${second}a`]]]));
    expect(cut).toMatchObject({ status: "ok", html: `<p>${first}</p>` });
  });
});

describe("子のプロセスの扱い", () => {
  timingTest("決めた時間で止め、子が終わってから failed を返す", async () => {
    const started = Date.now();
    const result = await shell("exec sleep 30", 300).extract(irPdf());
    expect(result).toMatchObject({ status: "failed", reason: expect.stringContaining("killed") });
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it("読む量の上限を超えたら、読むのをやめて子を止め、failed を返す", async () => {
    const result = await shell("head -c 400000 /dev/zero; sleep 30").extract(irPdf());
    expect(result).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("too much output"),
    });
  });

  it("読む量の上限ちょうど（本文 256KB、タイトル 2,000 バイト）の出力は受ける", async () => {
    const result = await shell(
      "printf 'sendo-pdf-text 1\\n2000 262144\\n'; head -c 264144 /dev/zero | tr '\\000' a",
    ).extract(irPdf());
    expect(result).toEqual({ status: "ok", title: "a".repeat(2000), html: "a".repeat(262144) });
  });

  it("形の違う出力は failed", async () => {
    const result = await shell("printf 'not the output'").extract(irPdf());
    expect(result).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("malformed"),
    });
  });

  it("0 以外で終われば、標準エラー出力の先頭を添えて failed", async () => {
    const result = await shell("echo 'something broke' >&2; exit 2").extract(irPdf());
    expect(result).toEqual({
      status: "failed",
      reason: expect.stringContaining("something broke"),
    });
  });

  it("子が PDF を読む前に終わった（上限を当てられない、引数の誤り、実行できない）ときは unavailable", async () => {
    for (const code of [3, 64, 126, 127]) {
      expect(await shell(`exit ${code}`).extract(irPdf())).toMatchObject({
        status: "unavailable",
      });
    }
  });

  it("起こせなければ unavailable", async () => {
    const result = await createPdfTextExtractor({ command: "/nonexistent/sendo-pdf-text" }).extract(
      irPdf(),
    );
    expect(result).toMatchObject({ status: "unavailable" });
  });

  it("起動するときの確かめは、抜けなければ投げる", async () => {
    await expect(
      verifyPdfTextExtractor(createPdfTextExtractor({ command: "/nonexistent/sendo-pdf-text" })),
    ).rejects.toThrow(/does not work/);
    await expect(verifyPdfTextExtractor(shell("exit 1"))).rejects.toThrow(/does not work/);
  });
});

describe("出力の形", () => {
  const encode = (text: string) => new TextEncoder().encode(text);

  it("長さのとおりのタイトルと本文を受ける", () => {
    expect(parseOutput(encode(`${header("題", "<p>本文</p>")}題<p>本文</p>`))).toEqual({
      status: "ok",
      title: "題",
      html: "<p>本文</p>",
    });
    expect(parseOutput(encode(`${header("", "")}`))).toEqual({ status: "ok", title: "", html: "" });
  });

  it.each([
    ["長さより短い", "sendo-pdf-text 1\n3 13\n題<p>本文</p"],
    ["長さより長い", "sendo-pdf-text 1\n3 13\n題<p>本文</p>!"],
    ["1 行目が違う", "sendo-pdf-text 2\n0 0\n"],
    ["長さの形が違う", "sendo-pdf-text 1\n-1 0\n"],
    ["本文が上限を超える", `sendo-pdf-text 1\n0 262145\n${"a".repeat(262145)}`],
    ["タイトルが上限を超える", `sendo-pdf-text 1\n2001 0\n${"a".repeat(2001)}`],
  ])("%s出力は受けない", (_, text) => {
    expect(parseOutput(encode(text))).toBeNull();
  });

  it("UTF-8 として読めない出力は受けない", () => {
    const bytes = new Uint8Array([...encode("sendo-pdf-text 1\n0 1\n"), 0xff]);
    expect(parseOutput(bytes)).toBeNull();
  });
});
