//! サイトマップの XML を読む（docs/decisions/page-feed-sitemaps.md の 2、4、14）。
//!
//! 外への取得と DB には触らない（docs/decisions/tech-stack.md の 5）。TypeScript の側が取ってきて、gzip を
//! 伸ばしたあとのバイト列と、一覧のページのホストを受け取り、目次の子のファイルの URL と、同じホストの URL と
//! `lastmod` を返す。URL の正規化、区切りでの絞り込み、プレビューのまとめは TypeScript の側で行う。
//!
//! XML の DTD は読まず、DTD で定義した実体（`&name;`）も展開しない（決定の 4）。実体を使った `<loc>` は、
//! 読めなかったものとして使わない。XML が定めた 5 つの実体（`&amp;` など）と文字の参照（`&#38;`）だけを戻す。

use quick_xml::Reader;
use quick_xml::events::{BytesRef, Event};

/// 1 つのファイルで読む `<loc>` の数（決定の 4）。超えたら読むのをやめ、上限を超えたことを返す
pub const MAX_LOCS: usize = 50_000;

/// ファイルの種類（いちばん外の要素）
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SitemapKind {
    /// `<urlset>`：記事などのページの URL の一覧
    UrlSet,
    /// `<sitemapindex>`：ほかのサイトマップのファイルの目次
    Index,
    /// サイトマップでない（いちばん外の要素が違う、XML として正しくない、UTF-8 でない、途中で切れている）
    Other,
}

impl SitemapKind {
    pub fn as_str(self) -> &'static str {
        match self {
            SitemapKind::UrlSet => "urlset",
            SitemapKind::Index => "sitemapindex",
            SitemapKind::Other => "other",
        }
    }
}

/// サイトマップに載っていたページ
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SitemapUrl {
    /// ページの URL（絶対の URL。フラグメントを除く。正規化していない）
    pub url: String,
    /// `<lastmod>`（UNIX 時刻のミリ秒。ミリ秒より細かい部分は切り捨てる）。日付だけならその日の 0 時（UTC）、
    /// 時差のない時刻は UTC とみなす。年だけ・年と月だけのものと読めないものは None
    /// （docs/decisions/page-feed-sitemaps.md の 6）
    pub lastmod_ms: Option<i64>,
}

/// サイトマップを読んだ結果
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Sitemap {
    pub kind: SitemapKind,
    /// 目次の子のファイルの URL（書かれたまま。前後の空白を除く）。ホストは確かめない（別のホストを指す目次を、
    /// 読めなかったものとするのは呼ぶ側。決定の 2）
    pub sitemaps: Vec<String>,
    /// 一覧のページと同じホスト（先頭の `www.` の有無は同じとみなす）の、http ／ https のページ。ファイルの順
    pub urls: Vec<SitemapUrl>,
    /// `<loc>` が MAX_LOCS を超えたか。超えたら、そこで読むのをやめる
    pub too_many_locs: bool,
}

impl Sitemap {
    fn other() -> Self {
        Sitemap {
            kind: SitemapKind::Other,
            sitemaps: Vec::new(),
            urls: Vec::new(),
            too_many_locs: false,
        }
    }
}

/// 読んでいる `<url>` か `<sitemap>` の中身
#[derive(Default)]
struct Entry {
    loc: Option<String>,
    lastmod: Option<String>,
}

/// 文字を集めている子の要素
#[derive(Clone, Copy, PartialEq, Eq)]
enum Field {
    Loc,
    Lastmod,
}

/// サイトマップのバイト列（gzip を伸ばしたあと）を読む。
///
/// - `host`：一覧のページのホスト。これと同じホスト（大文字と小文字、先頭の `www.` の有無を区別しない）の
///   URL だけを返す
///
/// 読むのは、いちばん外の要素の子の `<url>` ／ `<sitemap>` の、子の `<loc>` と `<lastmod>` だけ（画像の
/// サイトマップの `<image:loc>` などは読まない）。名前の接頭辞（`sm:loc` など）は見ない
pub fn read_sitemap(bytes: &[u8], host: &str) -> Sitemap {
    let bytes = bytes.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(bytes);
    let Ok(text) = std::str::from_utf8(bytes) else {
        return Sitemap::other();
    };
    let mut state = State {
        host: comparable_host(host),
        kind: None,
        sitemap: Sitemap::other(),
        locs: 0,
        depth: 0,
        entry: None,
        field: None,
    };
    let mut reader = Reader::from_str(text);
    loop {
        let Ok(event) = reader.read_event() else {
            return Sitemap::other();
        };
        let step = match event {
            Event::Start(start) => state.open(start.local_name().as_ref(), false),
            Event::Empty(start) => state.open(start.local_name().as_ref(), true),
            Event::End(_) => state.close(),
            Event::Text(content) => {
                state.push_str(&content.xml10_content());
                Step::Continue
            }
            Event::CData(content) => {
                state.push_str(&content.xml10_content());
                Step::Continue
            }
            Event::GeneralRef(reference) => {
                state.push_reference(&reference);
                Step::Continue
            }
            // 途中で切れた XML は、最後まで読めなかったものとする
            Event::Eof if state.depth != 0 || state.kind.is_none() => Step::Invalid,
            Event::Eof => Step::Done,
            // DTD（<!DOCTYPE>）、XML の宣言、処理の指示、コメントは読まない
            _ => Step::Continue,
        };
        match step {
            Step::Continue => {}
            Step::Invalid => return Sitemap::other(),
            Step::Done => {
                let mut sitemap = state.sitemap;
                sitemap.kind = state.kind.unwrap_or(SitemapKind::Other);
                return sitemap;
            }
        }
    }
}

/// 1 つの事象を読んだあとに、続けるか
enum Step {
    Continue,
    /// サイトマップとして読めない
    Invalid,
    /// 読み終えた（最後まで読んだか、`<loc>` の上限を超えた）
    Done,
}

/// 読んでいる途中の状態
struct State {
    /// 比べる形にした、一覧のページのホスト
    host: String,
    /// いちばん外の要素で決めたファイルの種類
    kind: Option<SitemapKind>,
    sitemap: Sitemap,
    /// これまでに読んだ <url> ／ <sitemap> の子の <loc> の数
    locs: usize,
    /// いま開いている要素の段の数（いちばん外の要素の中が 1）
    depth: usize,
    /// 2 段目の要素が <url> か <sitemap> のとき、その中身
    entry: Option<Entry>,
    /// 3 段目の <loc> か <lastmod> の中で集めている文字。実体を展開できなければ None にする
    field: Option<(Field, Option<String>)>,
}

impl State {
    fn open(&mut self, name: &str, empty: bool) -> Step {
        self.depth += 1;
        match self.depth {
            // いちばん外の要素が 2 つある XML は正しくない
            1 if self.kind.is_some() => return Step::Invalid,
            1 => {
                self.kind = Some(match name {
                    "urlset" => SitemapKind::UrlSet,
                    "sitemapindex" => SitemapKind::Index,
                    _ => return Step::Invalid,
                });
            }
            2 => {
                let wanted = match self.kind {
                    Some(SitemapKind::UrlSet) => "url",
                    _ => "sitemap",
                };
                self.entry = (name == wanted).then(Entry::default);
            }
            3 if self.entry.is_some() => {
                let which = match name {
                    "loc" => Some(Field::Loc),
                    "lastmod" => Some(Field::Lastmod),
                    _ => None,
                };
                if which == Some(Field::Loc) {
                    self.locs += 1;
                    if self.locs > MAX_LOCS {
                        self.sitemap.too_many_locs = true;
                        return Step::Done;
                    }
                }
                self.field = which.map(|which| (which, Some(String::new())));
            }
            _ => {}
        }
        if empty { self.close() } else { Step::Continue }
    }

    /// いま開いている要素を閉じる
    fn close(&mut self) -> Step {
        match self.depth {
            0 => return Step::Invalid,
            3 => {
                if let (Some((which, text)), Some(entry)) = (self.field.take(), self.entry.as_mut())
                {
                    let text = text.map(|text| text.trim().to_owned());
                    match which {
                        Field::Loc => entry.loc = text,
                        Field::Lastmod => entry.lastmod = text,
                    }
                }
            }
            2 => self.finish_entry(),
            _ => {}
        }
        self.depth -= 1;
        Step::Continue
    }

    /// <url> か <sitemap> を読み終えた
    fn finish_entry(&mut self) {
        let Some(Entry { loc, lastmod }) = self.entry.take() else {
            return;
        };
        let Some(loc) = loc.filter(|loc| !loc.is_empty()) else {
            return;
        };
        match self.kind {
            Some(SitemapKind::Index) => self.sitemap.sitemaps.push(loc),
            Some(SitemapKind::UrlSet) => {
                if let Some(url) = same_host_url(&loc, &self.host) {
                    self.sitemap.urls.push(SitemapUrl {
                        url,
                        lastmod_ms: lastmod.as_deref().and_then(crate::dates::parse_lastmod),
                    });
                }
            }
            _ => {}
        }
    }

    /// 3 段目の <loc> ／ <lastmod> の中の文字を足す（その中の要素の中の文字は足さない）
    fn push_str(&mut self, text: &str) {
        if self.depth != 3 {
            return;
        }
        if let Some((_, Some(buffer))) = self.field.as_mut() {
            buffer.push_str(text);
        }
    }

    fn push_reference(&mut self, reference: &BytesRef<'_>) {
        if self.depth != 3 {
            return;
        }
        if let Some((_, text)) = self.field.as_mut() {
            match (text.as_mut(), resolve(reference)) {
                (Some(buffer), Some(resolved)) => buffer.push(resolved),
                // DTD で定義した実体は展開しない。その <loc> ／ <lastmod> は使わない
                _ => *text = None,
            }
        }
    }
}

/// XML が定めた 5 つの実体と、文字の参照を戻す。DTD で定義した実体（ほかの名前）は None
fn resolve(reference: &BytesRef<'_>) -> Option<char> {
    if reference.is_char_ref() {
        return reference.resolve_char_ref().ok().flatten();
    }
    match reference.as_ref() {
        "amp" => Some('&'),
        "lt" => Some('<'),
        "gt" => Some('>'),
        "quot" => Some('"'),
        "apos" => Some('\''),
        _ => None,
    }
}

/// 同じホストの http ／ https の URL なら、フラグメントを除いた形
fn same_host_url(loc: &str, host: &str) -> Option<String> {
    let mut url = url::Url::parse(loc).ok()?;
    if !matches!(url.scheme(), "http" | "https") {
        return None;
    }
    if comparable_host(url.host_str()?) != host {
        return None;
    }
    url.set_fragment(None);
    Some(url.into())
}

/// ホストを比べる形（小文字にし、先頭の `www.` を除く）
fn comparable_host(host: &str) -> String {
    let host = host.to_ascii_lowercase();
    match host.strip_prefix("www.") {
        Some(rest) => rest.to_owned(),
        None => host,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const HOST: &str = "example.com";
    /// 2026-11-30T00:00:00Z
    const NOV_30: i64 = 1_795_996_800_000;

    fn urlset(body: &str) -> String {
        format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\
             <urlset xmlns=\"http://www.sitemaps.org/schemas/sitemap/0.9\">{body}</urlset>"
        )
    }

    fn url(loc: &str) -> String {
        format!("<url><loc>{loc}</loc></url>")
    }

    fn urls(sitemap: &Sitemap) -> Vec<&str> {
        sitemap.urls.iter().map(|url| url.url.as_str()).collect()
    }

    #[test]
    fn reads_same_host_urls_in_file_order() {
        let body = [
            url("https://example.com/inside/a"),
            url("  https://WWW.Example.com/inside/b#top \n"),
            url("http://example.com/news/c"),
            url("https://other.example.org/inside/d"),
            url("https://example.com.evil.test/inside/e"),
            url("ftp://example.com/inside/f"),
            url("/inside/relative"),
            "<url><lastmod>2026-11-30</lastmod></url>".into(),
            url(""),
        ]
        .concat();
        let found = read_sitemap(urlset(&body).as_bytes(), "www.example.com");
        assert_eq!(found.kind, SitemapKind::UrlSet);
        assert_eq!(
            urls(&found),
            [
                "https://example.com/inside/a",
                "https://www.example.com/inside/b",
                "http://example.com/news/c"
            ]
        );
        assert!(found.sitemaps.is_empty());
        assert!(!found.too_many_locs);
    }

    #[test]
    fn strips_www_from_the_list_host_only_once() {
        let body = [
            url("https://www.example.com/a"),
            url("https://www.www.example.com/b"),
            url("https://example.com/c"),
        ]
        .concat();
        // 一覧のページのホストと URL のホストの両方から、先頭の `www.` を 1 回だけ外して比べる（2 回は外さない）。
        // www.example.com/a は example.com、一覧は www.example.com になるので合わない
        let found = read_sitemap(urlset(&body).as_bytes(), "www.www.example.com");
        assert_eq!(urls(&found), ["https://www.www.example.com/b"]);
    }

    #[test]
    fn reads_lastmod() {
        let body = "<url><loc>https://example.com/a</loc><lastmod>2026-11-30</lastmod></url>\
                    <url><lastmod> 2026-11-30T09:00:00+09:00 </lastmod><loc>https://example.com/b</loc></url>\
                    <url><loc>https://example.com/c</loc><lastmod>2026-11</lastmod></url>\
                    <url><loc>https://example.com/d</loc><lastmod>昨日</lastmod></url>\
                    <url><loc>https://example.com/e</loc></url>";
        let found = read_sitemap(urlset(body).as_bytes(), HOST);
        let lastmods: Vec<_> = found.urls.iter().map(|url| url.lastmod_ms).collect();
        assert_eq!(lastmods, [Some(NOV_30), Some(NOV_30), None, None, None]);
    }

    #[test]
    fn returns_index_children_as_written() {
        let index = "<?xml version=\"1.0\"?>\
                     <sitemapindex xmlns=\"http://www.sitemaps.org/schemas/sitemap/0.9\">\
                     <sitemap><loc> https://example.com/sitemap-1.xml </loc><lastmod>2026-11-30</lastmod></sitemap>\
                     <sitemap><loc>https://cdn.example.net/sitemap-2.xml.gz</loc></sitemap>\
                     <sitemap><loc>/relative.xml</loc></sitemap>\
                     <sitemap></sitemap>\
                     <url><loc>https://example.com/not-a-child</loc></url>\
                     </sitemapindex>";
        let found = read_sitemap(index.as_bytes(), HOST);
        assert_eq!(found.kind, SitemapKind::Index);
        // 別のホストを指す子も返す。読めなかったものとするのは呼ぶ側
        assert_eq!(
            found.sitemaps,
            [
                "https://example.com/sitemap-1.xml",
                "https://cdn.example.net/sitemap-2.xml.gz",
                "/relative.xml"
            ]
        );
        assert!(found.urls.is_empty());
    }

    #[test]
    fn reads_only_page_locs_and_ignores_prefixes() {
        let body = "<sm:url><sm:loc>https://example.com/a</sm:loc>\
                    <image:image><image:loc>https://example.com/image.png</image:loc></image:image>\
                    <xhtml:link rel=\"alternate\" href=\"https://example.com/en/a\"/></sm:url>\
                    <video><loc>https://example.com/video</loc></video>\
                    <url><loc><b>https://example.com/nested</b></loc></url>";
        let xml = format!(
            "<sm:urlset xmlns:sm=\"http://www.sitemaps.org/schemas/sitemap/0.9\">{body}</sm:urlset>"
        );
        let found = read_sitemap(xml.as_bytes(), HOST);
        assert_eq!(found.kind, SitemapKind::UrlSet);
        assert_eq!(urls(&found), ["https://example.com/a"]);
    }

    #[test]
    fn does_not_expand_entities_defined_in_the_dtd() {
        let xml = "<?xml version=\"1.0\"?>\
                   <!DOCTYPE urlset [<!ENTITY secret \"/inside/secret\"><!ENTITY host \"https://example.com\">]>\
                   <urlset>\
                   <url><loc>https://example.com&secret;</loc></url>\
                   <url><loc>&host;/inside/a</loc></url>\
                   <url><loc>https://example.com/inside/b?x=1&amp;y=&#50;&#x33;&lt;</loc></url>\
                   <url><loc><![CDATA[https://example.com/inside/c?x=1&y=2]]></loc></url>\
                   </urlset>";
        let found = read_sitemap(xml.as_bytes(), HOST);
        assert_eq!(found.kind, SitemapKind::UrlSet);
        assert_eq!(
            urls(&found),
            [
                "https://example.com/inside/b?x=1&y=23%3C",
                "https://example.com/inside/c?x=1&y=2"
            ]
        );
    }

    #[test]
    fn nested_entities_are_not_expanded() {
        // 実体を重ねて大きくする XML（billion laughs）も、展開しないのですぐに終わる
        let mut dtd = String::from("<!ENTITY lol0 \"lol\">");
        for i in 1..=30 {
            let previous = format!("&lol{};", i - 1);
            dtd.push_str(&format!("<!ENTITY lol{i} \"{}\">", previous.repeat(10)));
        }
        let xml = format!(
            "<!DOCTYPE urlset [{dtd}]><urlset><url><loc>https://example.com/&lol30;</loc></url>\
             <url><loc>https://example.com/ok</loc></url></urlset>"
        );
        let found = read_sitemap(xml.as_bytes(), HOST);
        assert_eq!(urls(&found), ["https://example.com/ok"]);
    }

    #[test]
    fn stops_after_the_loc_limit() {
        let exact = urlset(&url("https://example.com/a").repeat(MAX_LOCS));
        let found = read_sitemap(exact.as_bytes(), HOST);
        assert!(!found.too_many_locs);
        assert_eq!(found.urls.len(), MAX_LOCS);

        let over = urlset(&url("https://other.example.org/a").repeat(MAX_LOCS + 1));
        let found = read_sitemap(over.as_bytes(), HOST);
        assert!(found.too_many_locs);
        assert_eq!(found.kind, SitemapKind::UrlSet);

        // 目次の <loc> も数える
        let index = format!(
            "<sitemapindex>{}</sitemapindex>",
            "<sitemap><loc>https://example.com/s.xml</loc></sitemap>".repeat(MAX_LOCS + 1)
        );
        let found = read_sitemap(index.as_bytes(), HOST);
        assert!(found.too_many_locs);
        assert_eq!(found.kind, SitemapKind::Index);
    }

    #[test]
    fn files_that_are_not_sitemaps() {
        let cases: [&[u8]; 9] = [
            b"<!doctype html><html><body><a href=\"https://example.com/a\">a</a></body></html>",
            b"<rss><channel><item><link>https://example.com/a</link></item></channel></rss>",
            // 閉じていない
            b"<urlset><url><loc>https://example.com/a</loc></url>",
            // 名前が合わない
            b"<urlset><url><loc>https://example.com/a</url></loc></urlset>",
            // 閉じたあとに閉じる
            b"<urlset></urlset></urlset>",
            // いちばん外の要素が 2 つ
            b"<urlset></urlset><urlset><url><loc>https://example.com/a</loc></url></urlset>",
            // UTF-8 でない
            b"<urlset><url><loc>https://example.com/\xff</loc></url></urlset>",
            b"",
            b"not xml at all",
        ];
        for bytes in cases {
            let found = read_sitemap(bytes, HOST);
            assert_eq!(
                found.kind,
                SitemapKind::Other,
                "{}",
                String::from_utf8_lossy(bytes)
            );
            assert!(found.urls.is_empty());
        }
    }

    #[test]
    fn reads_a_file_with_a_byte_order_mark() {
        let xml = format!("\u{feff}{}", urlset(&url("https://example.com/a")));
        let found = read_sitemap(xml.as_bytes(), HOST);
        assert_eq!(urls(&found), ["https://example.com/a"]);
    }

    #[test]
    fn an_empty_urlset_is_a_sitemap() {
        let found = read_sitemap(b"<urlset/>", HOST);
        assert_eq!(found.kind, SitemapKind::UrlSet);
        assert!(found.urls.is_empty());
    }
}
