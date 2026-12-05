//! テストで使う PDF を組み立てる。本物の PDF の形（Type0 のフォントと ToUnicode の対応表で書いた日本語、
//! 文書情報のタイトル）と、作り込んだ PDF（伸ばすと大きくなるオブジェクトのストリーム、xref の `/W` の
//! 大きな値）を作る
#![allow(dead_code)]

use std::io::Write;

/// 番号の付いたオブジェクト（1 から）を並べ、xref の表と trailer を付けた PDF
pub fn build(objects: &[Vec<u8>], trailer_extra: &str) -> Vec<u8> {
    let mut out = b"%PDF-1.7\n".to_vec();
    let mut offsets = vec![];
    for (i, object) in objects.iter().enumerate() {
        offsets.push(out.len());
        out.extend_from_slice(format!("{} 0 obj\n", i + 1).as_bytes());
        out.extend_from_slice(object);
        out.extend_from_slice(b"\nendobj\n");
    }
    let xref = out.len();
    out.extend_from_slice(
        format!("xref\n0 {}\n0000000000 65535 f \n", objects.len() + 1).as_bytes(),
    );
    for offset in offsets {
        out.extend_from_slice(format!("{offset:010} 00000 n \n").as_bytes());
    }
    out.extend_from_slice(
        format!(
            "trailer\n<< /Size {} /Root 1 0 R {trailer_extra} >>\nstartxref\n{xref}\n%%EOF\n",
            objects.len() + 1
        )
        .as_bytes(),
    );
    out
}

pub fn stream(dict: &str, data: &[u8]) -> Vec<u8> {
    let mut out = format!("<< {dict} /Length {} >>\nstream\n", data.len()).into_bytes();
    out.extend_from_slice(data);
    out.extend_from_slice(b"\nendstream");
    out
}

/// UTF-16BE の 16 進の文字列（文書情報のタイトルなど）
pub fn utf16_hex(text: &str) -> String {
    let mut hex = String::from("<FEFF");
    for unit in text.encode_utf16() {
        hex.push_str(&format!("{unit:04X}"));
    }
    hex.push('>');
    hex
}

/// 日本語のページを並べた PDF。各ページは段落（行の並び）の並びで、段落の間を空ける。
/// フォントは Type0（Identity-H）で、文字の番号は ToUnicode の対応表で Unicode に戻す
pub fn japanese_pdf(pages: &[Vec<Vec<&str>>], title: Option<&str>) -> Vec<u8> {
    // 使う文字に番号を振る
    let mut chars: Vec<char> = vec![];
    for page in pages {
        for paragraph in page {
            for line in paragraph {
                for c in line.chars() {
                    if !chars.contains(&c) {
                        chars.push(c);
                    }
                }
            }
        }
    }
    let code = |c: char| chars.iter().position(|x| *x == c).unwrap() + 1;
    let mut cmap = String::from(
        "/CIDInit /ProcSet findresource begin 12 dict begin begincmap\n/CMapName /Test def\n1 begincodespacerange <0000> <FFFF> endcodespacerange\n",
    );
    for chunk in chars.chunks(100) {
        cmap.push_str(&format!("{} beginbfchar\n", chunk.len()));
        for c in chunk {
            cmap.push_str(&format!("<{:04X}> <{:04X}>\n", code(*c), *c as u32));
        }
        cmap.push_str("endbfchar\n");
    }
    cmap.push_str("endcmap CMapName currentdict /CMap defineresource pop end end\n");

    // 1: Catalog, 2: Pages, 3: Type0, 4: CIDFont, 5: ToUnicode, 6: Info, 7..: ページと内容
    let page_ids: Vec<usize> = (0..pages.len()).map(|i| 7 + i * 2).collect();
    let kids = page_ids
        .iter()
        .map(|id| format!("{id} 0 R"))
        .collect::<Vec<_>>()
        .join(" ");
    let mut objects = vec![
        b"<< /Type /Catalog /Pages 2 0 R >>".to_vec(),
        format!("<< /Type /Pages /Kids [{kids}] /Count {} >>", pages.len()).into_bytes(),
        b"<< /Type /Font /Subtype /Type0 /BaseFont /TestGothic /Encoding /Identity-H /DescendantFonts [4 0 R] /ToUnicode 5 0 R >>".to_vec(),
        b"<< /Type /Font /Subtype /CIDFontType2 /BaseFont /TestGothic /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /DW 1000 /FontDescriptor << /Type /FontDescriptor /FontName /TestGothic /Flags 4 /FontBBox [0 -120 1000 880] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 700 /StemV 80 >> >>".to_vec(),
        stream("", cmap.as_bytes()),
        format!("<< /Title {} >>", utf16_hex(title.unwrap_or(""))).into_bytes(),
    ];
    for (i, page) in pages.iter().enumerate() {
        let mut content = String::from("BT /F1 12 Tf 14 TL 72 760 Td\n");
        for paragraph in page {
            for line in paragraph {
                let hex: String = line.chars().map(|c| format!("{:04X}", code(c))).collect();
                content.push_str(&format!("<{hex}> Tj T*\n"));
            }
            // 段落の間は 1 行空ける
            content.push_str("T*\n");
        }
        content.push_str("ET\n");
        objects.push(
            format!(
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents {} 0 R >>",
                page_ids[i] + 1
            )
            .into_bytes(),
        );
        objects.push(stream("", content.as_bytes()));
    }
    let trailer = if title.is_some() { "/Info 6 0 R" } else { "" };
    build(&objects, trailer)
}

/// ToUnicode で中身の空の文字に対応させた文字を、行を変えながら count 回書いた 1 ページの PDF
pub fn empty_glyphs_pdf(count: usize) -> Vec<u8> {
    let cmap = "/CIDInit /ProcSet findresource begin 12 dict begin begincmap\n/CMapName /Test def\n1 begincodespacerange <0000> <FFFF> endcodespacerange\n1 beginbfchar\n<0001> <>\nendbfchar\nendcmap CMapName currentdict /CMap defineresource pop end end\n";
    let content = format!(
        "BT /F1 12 Tf 14 TL 72 760 Td\n{}ET\n",
        "<0001> Tj T*\n".repeat(count)
    );
    let objects = vec![
        b"<< /Type /Catalog /Pages 2 0 R >>".to_vec(),
        b"<< /Type /Pages /Kids [6 0 R] /Count 1 >>".to_vec(),
        b"<< /Type /Font /Subtype /Type0 /BaseFont /TestGothic /Encoding /Identity-H /DescendantFonts [4 0 R] /ToUnicode 5 0 R >>".to_vec(),
        b"<< /Type /Font /Subtype /CIDFontType2 /BaseFont /TestGothic /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /DW 1000 /FontDescriptor << /Type /FontDescriptor /FontName /TestGothic /Flags 4 /FontBBox [0 -120 1000 880] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 700 /StemV 80 >> >>".to_vec(),
        stream("", cmap.as_bytes()),
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents 7 0 R >>".to_vec(),
        stream("", content.as_bytes()),
    ];
    build(&objects, "")
}

/// 文字のない（画像だけの）ページの PDF
pub fn image_only_pdf() -> Vec<u8> {
    let pixels = vec![0x80u8; 16 * 16];
    let objects = vec![
        b"<< /Type /Catalog /Pages 2 0 R >>".to_vec(),
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_vec(),
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /XObject << /Im1 5 0 R >> >> /Contents 4 0 R >>".to_vec(),
        stream("", b"q 200 0 0 200 100 500 cm /Im1 Do Q"),
        stream(
            "/Type /XObject /Subtype /Image /Width 16 /Height 16 /ColorSpace /DeviceGray /BitsPerComponent 8",
            &pixels,
        ),
    ];
    build(&objects, "")
}

/// 伸ばすと 512MiB（子のプロセスの上限の 400MiB より大きい）になるオブジェクトのストリームを持つ PDF（lopdf は読み込むときに上限なしで伸ばす）
pub fn object_stream_bomb() -> Vec<u8> {
    let mut encoder = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::fast());
    let chunk = vec![b' '; 1 << 20];
    for _ in 0..512 {
        encoder.write_all(&chunk).unwrap();
    }
    let data = encoder.finish().unwrap();
    let objects = vec![
        b"<< /Type /Catalog /Pages 3 0 R >>".to_vec(),
        stream("/Type /ObjStm /N 1 /First 4 /Filter /FlateDecode", &data),
        b"<< /Type /Pages /Kids [] /Count 0 >>".to_vec(),
    ];
    build(&objects, "")
}

/// xref のストリームの `/W` に大きな値を書いた PDF（lopdf は、その大きさの確保に失敗して abort する）
pub fn huge_xref_width() -> Vec<u8> {
    let mut out = b"%PDF-1.7\n".to_vec();
    out.extend_from_slice(b"1 0 obj\n<< /Type /Catalog >>\nendobj\n");
    let start = out.len();
    out.extend_from_slice(
        b"9 0 obj\n<< /Type /XRef /Size 2 /W [1 1000000000000000 1] /Root 1 0 R /Length 3 >>\nstream\nabc\nendstream\nendobj",
    );
    out.extend_from_slice(format!("\nstartxref\n{start}\n%%EOF\n").as_bytes());
    out
}
