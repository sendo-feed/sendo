import { createDeflate } from "node:zlib";

/*
 * テストで使う PDF（docs/decisions/content.md の 31）。本物の資料の形（Type0 のフォントと ToUnicode の対応表で
 * 書いた日本語、文書情報のタイトル）と、作り込んだ PDF（伸ばすと大きくなるオブジェクトのストリーム、xref の
 * `/W` の大きな値）を組み立てる。crates/pdf-text/tests/common と同じ形
 */

const encoder = new TextEncoder();

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

/** 番号の付いたオブジェクト（1 から）を並べ、xref の表と trailer を付けた PDF */
function build(objects: readonly Uint8Array[], trailerExtra = ""): Uint8Array {
  const parts: Uint8Array[] = [encoder.encode("%PDF-1.7\n")];
  let length = parts[0]?.byteLength ?? 0;
  const offsets: number[] = [];
  objects.forEach((object, i) => {
    offsets.push(length);
    for (const part of [encoder.encode(`${i + 1} 0 obj\n`), object, encoder.encode("\nendobj\n")]) {
      parts.push(part);
      length += part.byteLength;
    }
  });
  let tail = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) tail += `${String(offset).padStart(10, "0")} 00000 n \n`;
  tail += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R ${trailerExtra} >>\nstartxref\n${length}\n%%EOF\n`;
  parts.push(encoder.encode(tail));
  return concat(parts);
}

function stream(dict: string, data: Uint8Array): Uint8Array {
  return concat([
    encoder.encode(`<< ${dict} /Length ${data.byteLength} >>\nstream\n`),
    data,
    encoder.encode("\nendstream"),
  ]);
}

const hex4 = (n: number) => n.toString(16).toUpperCase().padStart(4, "0");

/** UTF-16BE の 16 進の文字列（文書情報のタイトル） */
function utf16Hex(text: string): string {
  let hex = "<FEFF";
  for (let i = 0; i < text.length; i++) hex += hex4(text.charCodeAt(i));
  return `${hex}>`;
}

/**
 * 日本語のページを並べた PDF。各ページは段落（行の並び）の並びで、段落の間を空ける。フォントは Type0
 * （Identity-H）で、文字の番号は ToUnicode の対応表で Unicode に戻す（日本語の IR の資料と同じ形）
 */
export function japanesePdf(pages: readonly string[][][], title?: string): Uint8Array {
  const chars: string[] = [];
  for (const page of pages)
    for (const paragraph of page)
      for (const line of paragraph) for (const c of line) if (!chars.includes(c)) chars.push(c);
  const code = (c: string) => chars.indexOf(c) + 1;
  let cmap =
    "/CIDInit /ProcSet findresource begin 12 dict begin begincmap\n/CMapName /Test def\n1 begincodespacerange <0000> <FFFF> endcodespacerange\n";
  for (let i = 0; i < chars.length; i += 100) {
    const chunk = chars.slice(i, i + 100);
    cmap += `${chunk.length} beginbfchar\n`;
    for (const c of chunk) cmap += `<${hex4(code(c))}> <${hex4(c.charCodeAt(0))}>\n`;
    cmap += "endbfchar\n";
  }
  cmap += "endcmap CMapName currentdict /CMap defineresource pop end end\n";

  // 1: Catalog, 2: Pages, 3: Type0, 4: CIDFont, 5: ToUnicode, 6: Info, 7..: ページと内容
  const pageIds = pages.map((_, i) => 7 + i * 2);
  const objects: Uint8Array[] = [
    encoder.encode("<< /Type /Catalog /Pages 2 0 R >>"),
    encoder.encode(
      `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pages.length} >>`,
    ),
    encoder.encode(
      "<< /Type /Font /Subtype /Type0 /BaseFont /TestGothic /Encoding /Identity-H /DescendantFonts [4 0 R] /ToUnicode 5 0 R >>",
    ),
    encoder.encode(
      "<< /Type /Font /Subtype /CIDFontType2 /BaseFont /TestGothic /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /DW 1000 /FontDescriptor << /Type /FontDescriptor /FontName /TestGothic /Flags 4 /FontBBox [0 -120 1000 880] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 700 /StemV 80 >> >>",
    ),
    stream("", encoder.encode(cmap)),
    encoder.encode(`<< /Title ${utf16Hex(title ?? "")} >>`),
  ];
  pages.forEach((page, i) => {
    let content = "BT /F1 12 Tf 14 TL 72 760 Td\n";
    for (const paragraph of page) {
      for (const line of paragraph) {
        content += `<${[...line].map((c) => hex4(code(c))).join("")}> Tj T*\n`;
      }
      content += "T*\n";
    }
    content += "ET\n";
    objects.push(
      encoder.encode(
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${(pageIds[i] ?? 0) + 1} 0 R >>`,
      ),
    );
    objects.push(stream("", encoder.encode(content)));
  });
  return build(objects, title === undefined ? "" : "/Info 6 0 R");
}

/** 例の伊藤忠商事の IR の資料と同じ形（日本語、2 ページ、文書情報のタイトル）の PDF */
export const IR_PDF_WORD = "連結業績予想の修正";
export function irPdf(): Uint8Array {
  const body =
    "当社は本日開催の取締役会において、通期の連結業績予想を修正することを決議いたしました。";
  return japanesePdf(
    [
      [
        ["2026年12月3日", "伊藤忠商事株式会社"],
        [IR_PDF_WORD, "に関するお知らせ"],
        [body, body],
      ],
      [["1．修正の理由"], [body]],
    ],
    "連結業績予想の修正に関するお知らせ",
  );
}

/** 文字のない（画像だけの）ページの PDF */
export function imageOnlyPdf(): Uint8Array {
  return build([
    encoder.encode("<< /Type /Catalog /Pages 2 0 R >>"),
    encoder.encode("<< /Type /Pages /Kids [3 0 R] /Count 1 >>"),
    encoder.encode(
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /XObject << /Im1 5 0 R >> >> /Contents 4 0 R >>",
    ),
    stream("", encoder.encode("q 200 0 0 200 100 500 cm /Im1 Do Q")),
    stream(
      "/Type /XObject /Subtype /Image /Width 16 /Height 16 /ColorSpace /DeviceGray /BitsPerComponent 8",
      new Uint8Array(16 * 16).fill(0x80),
    ),
  ]);
}

/**
 * 伸ばすと 512MiB（子のプロセスの上限の 400MiB より大きい）になるオブジェクトのストリームを持つ PDF。lopdf は
 * 読み込むときに上限なしで伸ばす（sendo-feed/sendo#656 の着手で確かめた）。テストのプロセスに 512MiB を持たない
 * よう、1MiB ずつ縮める
 */
export async function objectStreamBomb(): Promise<Uint8Array> {
  const deflate = createDeflate({ level: 1 });
  const chunks: Buffer[] = [];
  deflate.on("data", (chunk: Buffer) => chunks.push(chunk));
  const done = new Promise<void>((resolve, reject) => {
    deflate.on("end", resolve);
    deflate.on("error", reject);
  });
  const mib = Buffer.alloc(1024 * 1024, 0x20);
  for (let i = 0; i < 512; i++) {
    if (!deflate.write(mib)) await new Promise((resolve) => deflate.once("drain", resolve));
  }
  deflate.end();
  await done;
  return build([
    encoder.encode("<< /Type /Catalog /Pages 3 0 R >>"),
    stream("/Type /ObjStm /N 1 /First 4 /Filter /FlateDecode", Buffer.concat(chunks)),
    encoder.encode("<< /Type /Pages /Kids [] /Count 0 >>"),
  ]);
}

/**
 * xref のストリームの `/W` に大きな値を書いた PDF。lopdf は、その大きさの確保に失敗して abort する（panic では
 * ない。sendo-feed/sendo#656 の着手で確かめた）
 */
export function hugeXrefWidthPdf(): Uint8Array {
  const head = "%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n";
  const xref =
    "9 0 obj\n<< /Type /XRef /Size 2 /W [1 1000000000000000 1] /Root 1 0 R /Length 3 >>\nstream\nabc\nendstream\nendobj";
  return encoder.encode(`${head}${xref}\nstartxref\n${head.length}\n%%EOF\n`);
}
