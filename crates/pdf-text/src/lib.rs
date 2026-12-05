//! PDF から文字を抜く（docs/decisions/content.md の 31）。
//!
//! この crate は、抜くたびに起こす短命の子のプロセス（`src/main.rs`）が使う。sendo のプロセス（napi-rs）には
//! 読み込まない。`pdf-extract` が使う `lopdf` は、作り込んだ PDF で伸ばす量を外から限れず、確保に失敗すると
//! abort するので、メモリを OS で限った子のプロセスの中だけで動かす（docs/decisions/tech-stack.md の 5）。
//!
//! - DB・外への取得・ファイルには触れない。PDF のバイト列を受け取り、本文の HTML と文書情報のタイトルを返す
//! - 本文は、段落を `<p>`、ページの区切りを `<hr>` にする。見出しは推し量らない。文字は HTML のために
//!   エスケープする。サニタイズは TypeScript の側で行う（content.md の 2）
//! - 上限（ページ数、時間、本文の大きさ）に届いたら、残りのページを抜かずに打ち切り、そこまでに抜けたページ
//!   （ページの切れ目まで）を返す。時間は、ページの間と、1 文字を書くたびに確かめる。大きさは、足すと上限を
//!   超えるページを含めず、その前のページの切れ目で打ち切る（ちょうど上限は残す）
//! - 1 ページの中でエラーになったページは、文字を足さずに次のページへ進む。panic は止めず、子のプロセスごと
//!   落とす（親が抜けなかったものとして記録する）
//! - タイトルは `max_title_chars` 文字までにする
#![forbid(unsafe_code)]

use std::time::Instant;

use pdf_extract::{
    Document, MediaBox, Object, OutputDev, OutputError, PlainTextOutput, Transform,
    decode_text_string, output_doc_page,
};

/// 抜く上限
#[derive(Debug, Clone, Copy)]
pub struct Limits {
    /// 抜くページの数
    pub pages: usize,
    /// この時刻を過ぎたら打ち切る
    pub deadline: Instant,
    /// 本文の HTML のバイト数
    pub html_bytes: usize,
    /// タイトルの文字数
    pub title_chars: usize,
}

/// 打ち切った理由
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Stop {
    Pages,
    Time,
    Size,
}

/// 抜いた結果
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PdfText {
    /// 本文の HTML（`<p>` と `<hr>` だけ）。文字がなければ空
    pub html: String,
    /// 文書情報のタイトル。なければ空
    pub title: String,
    /// 本文に入れたページの数（文字のないページは数えない）
    pub pages: usize,
    /// 上限で打ち切ったか
    pub stopped: Option<Stop>,
}

/// 抜けなかった
#[derive(Debug)]
pub enum PdfError {
    /// PDF として読めない
    Load(String),
    /// 暗号を解けない（空のパスワードで開けない）
    Encrypted,
}

impl std::fmt::Display for PdfError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            PdfError::Load(message) => write!(f, "could not load the pdf: {message}"),
            PdfError::Encrypted => write!(f, "the pdf is encrypted"),
        }
    }
}

/// PDF のバイト列から、本文の HTML とタイトルを抜く
pub fn extract(bytes: &[u8], limits: Limits) -> Result<PdfText, PdfError> {
    // 所有者のパスワードだけで暗号化した PDF は、lopdf が読むときに空のパスワードで解く
    let doc = Document::load_mem(bytes).map_err(|error| PdfError::Load(error.to_string()))?;
    if doc.is_encrypted() {
        return Err(PdfError::Encrypted);
    }
    let title = document_title(&doc, limits.title_chars);

    let mut html = String::new();
    let mut pages = 0;
    let mut stopped = None;
    for (index, page_num) in doc.get_pages().into_keys().enumerate() {
        if index >= limits.pages {
            stopped = Some(Stop::Pages);
            break;
        }
        if Instant::now() >= limits.deadline {
            stopped = Some(Stop::Time);
            break;
        }
        let page = match page_text(&doc, page_num, limits) {
            PageText::Done(text) => text,
            // 1 ページの中のエラーは、そのページを飛ばす
            PageText::Failed => continue,
            PageText::Stopped(stop) => {
                stopped = Some(stop);
                break;
            }
        };
        let page_html = paragraphs_html(&page);
        if page_html.is_empty() {
            continue;
        }
        let separator = if html.is_empty() { "" } else { "<hr>" };
        if html.len() + separator.len() + page_html.len() > limits.html_bytes {
            stopped = Some(Stop::Size);
            break;
        }
        html.push_str(separator);
        html.push_str(&page_html);
        pages += 1;
    }
    Ok(PdfText {
        html,
        title,
        pages,
        stopped,
    })
}

enum PageText {
    Done(String),
    Failed,
    Stopped(Stop),
}

/// 1 ページの文字。時間か大きさの上限に届いたら、そのページは使わない
fn page_text(doc: &Document, page_num: u32, limits: Limits) -> PageText {
    let mut text = String::new();
    let mut stopped = None;
    let result = {
        let mut output = LimitedOutput {
            inner: PlainTextOutput::new(&mut text),
            deadline: limits.deadline,
            // エスケープと段落のタグで膨らむ前の文字でも、上限を超えればこのページは入らない
            bytes_left: limits.html_bytes,
            stopped: &mut stopped,
        };
        output_doc_page(doc, &mut output, page_num)
    };
    if let Some(stop) = stopped {
        return PageText::Stopped(stop);
    }
    match result {
        Ok(()) => PageText::Done(text),
        Err(_) => PageText::Failed,
    }
}

/// 文字を書くたびに、時間と大きさを確かめる
struct LimitedOutput<'a, 'b> {
    inner: PlainTextOutput<&'a mut String>,
    deadline: Instant,
    bytes_left: usize,
    stopped: &'b mut Option<Stop>,
}

impl LimitedOutput<'_, '_> {
    fn stop(&mut self, stop: Stop) -> Result<(), OutputError> {
        *self.stopped = Some(stop);
        Err(OutputError::FormatError(std::fmt::Error))
    }
}

impl OutputDev for LimitedOutput<'_, '_> {
    fn begin_page(
        &mut self,
        page_num: u32,
        media_box: &MediaBox,
        art_box: Option<(f64, f64, f64, f64)>,
    ) -> Result<(), OutputError> {
        self.inner.begin_page(page_num, media_box, art_box)
    }

    fn end_page(&mut self) -> Result<(), OutputError> {
        self.inner.end_page()
    }

    fn output_character(
        &mut self,
        trm: &Transform,
        width: f64,
        spacing: f64,
        font_size: f64,
        char: &str,
    ) -> Result<(), OutputError> {
        if Instant::now() >= self.deadline {
            return self.stop(Stop::Time);
        }
        // 文字そのもののバイト数で数える（上限を超えないページを捨てないため）。本文の HTML は、行の頭と末尾の
        // 空白と制御文字を除けば、エスケープと段落のタグで、これより小さくはならない。中身の空の文字（ToUnicode で
        // 空の文字列に対応させたもの）も 1 と数え、1 回ごとに足される改行と空白（2 バイトまで）を含めて、ページの
        // 文字を上限の 3 倍までに抑える
        let cost = char.len().max(1);
        if cost > self.bytes_left {
            return self.stop(Stop::Size);
        }
        self.bytes_left -= cost;
        self.inner
            .output_character(trm, width, spacing, font_size, char)
    }

    fn begin_word(&mut self) -> Result<(), OutputError> {
        self.inner.begin_word()
    }

    fn end_word(&mut self) -> Result<(), OutputError> {
        self.inner.end_word()
    }

    fn end_line(&mut self) -> Result<(), OutputError> {
        self.inner.end_line()
    }
}

/// ページの文字を段落の HTML にする。空の行で段落を分け、段落の中の改行はつなぐ
fn paragraphs_html(text: &str) -> String {
    let mut html = String::new();
    let mut paragraph = String::new();
    let flush = |paragraph: &mut String, html: &mut String| {
        let trimmed = paragraph.trim();
        if !trimmed.is_empty() {
            html.push_str("<p>");
            escape_into(trimmed, html);
            html.push_str("</p>");
        }
        paragraph.clear();
    };
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() {
            flush(&mut paragraph, &mut html);
            continue;
        }
        if let (Some(last), Some(first)) = (paragraph.chars().last(), line.chars().next()) {
            // 日本語や中国語のように語を空白で分けない文字の隣では、行をそのままつなぐ。ほかの文字（アクセント付きの
            // ラテン文字、キリル文字、ハングルなど）の間には空白を残す
            if !joins_without_space(last) && !joins_without_space(first) {
                paragraph.push(' ');
            }
        }
        paragraph.push_str(line);
    }
    flush(&mut paragraph, &mut html);
    html
}

/// 語を空白で分けない文字（漢字、かな、全角の記号と句読点）か
fn joins_without_space(c: char) -> bool {
    matches!(
        c,
        '\u{3000}'..='\u{303F}' // CJK の記号と句読点
            | '\u{3040}'..='\u{30FF}' // ひらがな、カタカナ
            | '\u{31F0}'..='\u{31FF}' // カタカナの拡張
            | '\u{3400}'..='\u{4DBF}' // CJK 統合漢字の拡張 A
            | '\u{4E00}'..='\u{9FFF}' // CJK 統合漢字
            | '\u{F900}'..='\u{FAFF}' // CJK 互換漢字
            | '\u{FF00}'..='\u{FFEF}' // 全角と半角の形
            | '\u{20000}'..='\u{3FFFF}' // CJK 統合漢字の拡張 B〜
    )
}

/// HTML の特別な文字をエスケープし、制御文字を落とす
fn escape_into(text: &str, html: &mut String) {
    for c in text.chars() {
        match c {
            '&' => html.push_str("&amp;"),
            '<' => html.push_str("&lt;"),
            '>' => html.push_str("&gt;"),
            '"' => html.push_str("&quot;"),
            '\'' => html.push_str("&#39;"),
            c if c.is_control() => html.push(' '),
            c => html.push(c),
        }
    }
}

/// 文書情報のタイトル。制御文字を空白にし、前後の空白を除いて、max_chars 文字までにする
fn document_title(doc: &Document, max_chars: usize) -> String {
    let title = doc
        .trailer
        .get(b"Info")
        .ok()
        .and_then(|info| match info {
            Object::Reference(id) => doc.get_dictionary(*id).ok(),
            Object::Dictionary(dict) => Some(dict),
            _ => None,
        })
        .and_then(|info| info.get(b"Title").ok())
        .and_then(|title| decode_text_string(title).ok())
        .unwrap_or_default();
    title
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect::<String>()
        .trim()
        .chars()
        .take(max_chars)
        .collect()
}

/// 子のプロセスが標準出力に書く形の始まり（docs/decisions/content.md の 31）
pub const OUTPUT_MAGIC: &str = "sendo-pdf-text 1";

/// 標準出力に書く形にする。1 行目に形の名前、2 行目にタイトルと本文のバイト数を書き、そのあとにタイトルと本文を
/// そのまま続ける（包む分は、本文とタイトルのバイト数を変えない）
pub fn encode_output(text: &PdfText) -> Vec<u8> {
    let mut out =
        format!("{OUTPUT_MAGIC}\n{} {}\n", text.title.len(), text.html.len()).into_bytes();
    out.extend_from_slice(text.title.as_bytes());
    out.extend_from_slice(text.html.as_bytes());
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paragraphs_split_on_blank_lines_and_join_lines() {
        let html = paragraphs_html("Hello\nworld\n\n日本\n語の<文>\n\n\n");
        assert_eq!(html, "<p>Hello world</p><p>日本語の&lt;文&gt;</p>");
    }

    #[test]
    fn lines_of_non_cjk_words_keep_the_space() {
        assert_eq!(
            paragraphs_html("café\nau lait\nПривет\nмир\n안녕\n하세요"),
            "<p>café au lait Привет мир 안녕 하세요</p>"
        );
        // かなや漢字の隣は、ASCII でも空白を入れない
        assert_eq!(
            paragraphs_html("決算\nIR\n資料。\n（注）"),
            "<p>決算IR資料。（注）</p>"
        );
    }

    #[test]
    fn output_keeps_title_and_html_bytes() {
        let out = encode_output(&PdfText {
            html: "<p>本文</p>".into(),
            title: "題".into(),
            pages: 1,
            stopped: None,
        });
        assert_eq!(
            String::from_utf8(out).unwrap(),
            "sendo-pdf-text 1\n3 13\n題<p>本文</p>"
        );
    }
}
