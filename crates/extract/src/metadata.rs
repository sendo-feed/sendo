//! 記事のページから、タイトル・公開日時・要約を読む（docs/decisions/page-feeds.md の 2、3、9）。
//!
//! ページに書かれた値をそのまま返す。一覧のページの見出しを先にすること、見つけた時刻と比べること、
//! 長さで切ることは、使う側（TypeScript）で行う。

use std::collections::HashMap;

use dom_query::{Document, NodeId, NodeRef};
use serde_json::Value;

/// 記事のページに書かれた、タイトル・公開日時・要約
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PageMetadata {
    /// `og:title`、なければ `<title>`。空白をまとめ、空なら None
    pub title: Option<String>,
    /// 公開者が書いた公開日時（UNIX 時刻のミリ秒）。日付と時刻と時差のある ISO 8601 だけを読む
    pub published_at_ms: Option<i64>,
    /// `<meta name="description">`。空白をまとめ、空なら None
    pub description: Option<String>,
}

/// schema.org の記事の種類（`Article` と、その下の種類）
const ARTICLE_TYPES: &[&str] = &[
    "Article",
    "AdvertiserContentArticle",
    "NewsArticle",
    "AnalysisNewsArticle",
    "AskPublicNewsArticle",
    "BackgroundNewsArticle",
    "OpinionNewsArticle",
    "ReportageNewsArticle",
    "ReviewNewsArticle",
    "Report",
    "SatiricalArticle",
    "ScholarlyArticle",
    "MedicalScholarlyArticle",
    "SocialMediaPosting",
    "BlogPosting",
    "LiveBlogPosting",
    "DiscussionForumPosting",
    "TechArticle",
    "APIReference",
];

/// `<title>` を探すときに見る要素の数（SVG の title を大量に並べたページで、祖先を何度もたどらないため）
const MAX_TITLE_ELEMENTS: usize = 16;

/// microdata の値として要素の文字を読むときに、たどる節の数（日時の文字は短いので、これで足りる）
const MAX_TEXT_NODES: usize = 64;

/// SVG か MathML の中の要素か
fn in_foreign_content(node: &NodeRef) -> bool {
    let mut current = node.parent();
    while let Some(parent) = current {
        if parent.node_name().is_some_and(|name| {
            name.eq_ignore_ascii_case("svg") || name.eq_ignore_ascii_case("math")
        }) {
            return true;
        }
        current = parent.parent();
    }
    false
}

/// 要素の文字（textContent）。たどる節が多い要素は読まない（入れ子の深いページで、部分木を何度も
/// つながないため）
fn bounded_text(node: &NodeRef) -> Option<String> {
    let mut text = String::new();
    let mut visited = 0;
    for descendant in node.descendants_it() {
        visited += 1;
        if visited > MAX_TEXT_NODES {
            return None;
        }
        if descendant.is_text() {
            text.push_str(&descendant.text());
        }
    }
    Some(text)
}

/// ページの HTML から読む。`url` はページの URL（JSON-LD の `url` と比べるのに使う）
pub fn read(doc: &Document, url: &url::Url) -> PageMetadata {
    PageMetadata {
        title: meta_content(doc, "property", "og:title").or_else(|| {
            // HTML の document.title と同じく、SVG と MathML の中にない最初の <title> を使う
            // （head の中の noscript などで body が早く始まり、title が body に入るページもあるため）
            doc.select("title")
                .nodes()
                .iter()
                .take(MAX_TITLE_ELEMENTS)
                .find(|title| !in_foreign_content(title))
                .and_then(|title| clean(&title.text()))
        }),
        published_at_ms: json_ld_published(doc, url)
            .or_else(|| {
                meta_values(doc, "property", "article:published_time")
                    .find_map(|value| parse_datetime(&value))
            })
            .or_else(|| microdata_published(doc)),
        description: meta_content(doc, "name", "description"),
    }
}

/// `<meta {key}="{name}" content="…">` の content の値（名前は大文字・小文字を区別しない）
fn meta_values<'a>(
    doc: &'a Document,
    key: &'a str,
    name: &'a str,
) -> impl Iterator<Item = String> + 'a {
    doc.select("meta")
        .nodes()
        .to_vec()
        .into_iter()
        .filter_map(move |node| {
            let found = node.attr(key)?;
            if !found.trim().eq_ignore_ascii_case(name) {
                return None;
            }
            node.attr("content").map(|content| content.to_string())
        })
}

/// 空でない最初の content の値
fn meta_content(doc: &Document, key: &str, name: &str) -> Option<String> {
    meta_values(doc, key, name).find_map(|value| clean(&value))
}

/// 空白をまとめて前後を除く。空なら None
fn clean(text: &str) -> Option<String> {
    let joined = text.split_whitespace().collect::<Vec<_>>().join(" ");
    (!joined.is_empty()).then_some(joined)
}

/// JSON-LD の記事の種類の物の `datePublished`。記事の種類の物が 1 つだけならそれを、2 つ以上なら
/// `url` か `mainEntityOfPage` がページの URL と合う物だけを読む
fn json_ld_published(doc: &Document, url: &url::Url) -> Option<i64> {
    let values: Vec<Value> = doc
        .select("script")
        .iter()
        .filter(|script| {
            script.attr("type").is_some_and(|kind| {
                kind.split(';')
                    .next()
                    .is_some_and(|kind| kind.trim().eq_ignore_ascii_case("application/ld+json"))
            })
        })
        // 読めない JSON は飛ばす
        .filter_map(|script| serde_json::from_str(script.text().trim()).ok())
        .collect();
    let mut articles = Vec::new();
    for value in &values {
        collect_articles(value, &mut articles);
    }
    if articles.len() == 1 {
        return articles[0].get("datePublished").and_then(date_value);
    }
    articles
        .iter()
        .filter(|article| same_page(article, url))
        .find_map(|article| article.get("datePublished").and_then(date_value))
}

/// 最上位の物（配列の要素を含む）と、その `@graph` の要素のうち、記事の種類の物を集める
fn collect_articles<'a>(value: &'a Value, articles: &mut Vec<&'a Value>) {
    match value {
        Value::Array(items) => {
            for item in items {
                collect_articles(item, articles);
            }
        }
        Value::Object(object) => {
            if is_article(value) {
                articles.push(value);
            }
            if let Some(Value::Array(graph)) = object.get("@graph") {
                for item in graph {
                    if let Value::Object(_) = item
                        && is_article(item)
                    {
                        articles.push(item);
                    }
                }
            }
        }
        _ => {}
    }
}

/// `@type` が記事の種類か（配列なら、どれか 1 つが記事の種類か）
fn is_article(value: &Value) -> bool {
    match value.get("@type") {
        Some(Value::String(kind)) => article_type(kind),
        Some(Value::Array(kinds)) => kinds
            .iter()
            .any(|kind| kind.as_str().is_some_and(article_type)),
        _ => false,
    }
}

/// `BlogPosting`、`schema:BlogPosting`、`https://schema.org/BlogPosting` を記事の種類とみなす
fn article_type(kind: &str) -> bool {
    let kind = kind.trim();
    let name = kind
        .strip_prefix("schema:")
        .or_else(|| {
            kind.strip_prefix("http://schema.org/")
                .or_else(|| kind.strip_prefix("https://schema.org/"))
        })
        .unwrap_or(kind);
    ARTICLE_TYPES.contains(&name)
}

/// `url` か `mainEntityOfPage`（文字か、`@id` ／ `url` を持つ物）がページの URL と合うか
fn same_page(article: &Value, url: &url::Url) -> bool {
    let matches = |value: Option<&Value>| match value {
        Some(Value::String(text)) => same_url(text, url),
        Some(Value::Object(object)) => ["@id", "url"].iter().any(|key| {
            object
                .get(*key)
                .and_then(Value::as_str)
                .is_some_and(|text| same_url(text, url))
        }),
        _ => false,
    };
    matches(article.get("url")) || matches(article.get("mainEntityOfPage"))
}

/// ページの URL を基準に読み、フラグメントと末尾の `/` を除いて比べる
fn same_url(text: &str, url: &url::Url) -> bool {
    let Ok(other) = url.join(text.trim()) else {
        return false;
    };
    comparable(&other) == comparable(url)
}

fn comparable(url: &url::Url) -> String {
    let mut url = url.clone();
    url.set_fragment(None);
    let path = url.path().trim_end_matches('/').to_owned();
    url.set_path(&path);
    // パスの末尾の `/` だけを除く（クエリの末尾は除かない。`?id=one` と `?id=one/` は別のページ）
    url.as_str().to_owned()
}

/// `datePublished` の値（文字だけを読む）
fn date_value(value: &Value) -> Option<i64> {
    value.as_str().and_then(parse_datetime)
}

/// ほかの `itemscope` の中にない記事の種類の `itemscope` の、直下の `itemprop="datePublished"`。
///
/// 要素ごとにいちばん近い `itemscope` の祖先を、文書の順に 1 回たどって覚える（要素ごとに祖先を
/// たどると、深い入れ子のページで二乗の時間になるため）
fn microdata_published(doc: &Document) -> Option<i64> {
    let mut scopes: HashMap<NodeId, Option<NodeRef>> = HashMap::new();
    for node in doc.select("*").nodes() {
        let scope = node.parent().and_then(|parent| {
            if parent.is_element() && parent.has_attr("itemscope") {
                Some(parent)
            } else {
                scopes.get(&parent.id).copied().flatten()
            }
        });
        scopes.insert(node.id, scope);
        let Some(names) = node.attr("itemprop") else {
            continue;
        };
        if !names.split_whitespace().any(|name| name == "datePublished") {
            continue;
        }
        let Some(scope) = scope else {
            continue;
        };
        let article = scope
            .attr("itemtype")
            .is_some_and(|kinds| kinds.split_whitespace().any(article_type));
        let nested = scopes.get(&scope.id).copied().flatten().is_some();
        if !article || nested {
            continue;
        }
        let value = match node.attr("content").or_else(|| node.attr("datetime")) {
            Some(value) => Some(value.to_string()),
            None => bounded_text(node),
        };
        if let Some(published) = value.as_deref().and_then(parse_datetime) {
            return Some(published);
        }
    }
    None
}

/// 日付と時刻と時差のある ISO 8601（`2026-11-30T09:00:00+09:00`、`2026-11-30T00:00Z` など）を、
/// UNIX 時刻のミリ秒にする。秒と秒の小数は省いてよい。時差のないもの、日付だけのものは読まない
pub fn parse_datetime(text: &str) -> Option<i64> {
    let bytes = text.trim().as_bytes();
    let mut position = 0;
    let year = digits(bytes, &mut position, 4)?;
    expect(bytes, &mut position, b'-')?;
    let month = digits(bytes, &mut position, 2)?;
    expect(bytes, &mut position, b'-')?;
    let day = digits(bytes, &mut position, 2)?;
    if !matches!(bytes.get(position), Some(b'T' | b't')) {
        return None;
    }
    position += 1;
    let hour = digits(bytes, &mut position, 2)?;
    expect(bytes, &mut position, b':')?;
    let minute = digits(bytes, &mut position, 2)?;
    let mut second = 0;
    let mut millis = 0;
    if bytes.get(position) == Some(&b':') {
        position += 1;
        second = digits(bytes, &mut position, 2)?;
        if matches!(bytes.get(position), Some(b'.' | b',')) {
            position += 1;
            let start = position;
            while bytes.get(position).is_some_and(u8::is_ascii_digit) {
                position += 1;
            }
            if position == start {
                return None;
            }
            // ミリ秒より細かい桁は捨てる
            let fraction = &bytes[start..position.min(start + 3)];
            let scale = [100, 10, 1];
            millis = fraction
                .iter()
                .zip(scale)
                .map(|(digit, scale)| i64::from(digit - b'0') * scale)
                .sum();
        }
    }
    let offset_minutes = match bytes.get(position) {
        Some(b'Z' | b'z') => {
            position += 1;
            0
        }
        Some(sign @ (b'+' | b'-')) => {
            let negative = *sign == b'-';
            position += 1;
            let hours = digits(bytes, &mut position, 2)?;
            if bytes.get(position) == Some(&b':') {
                position += 1;
            }
            let minutes = digits(bytes, &mut position, 2)?;
            if hours > 23 || minutes > 59 {
                return None;
            }
            let total = hours * 60 + minutes;
            if negative { -total } else { total }
        }
        _ => return None,
    };
    if position != bytes.len() {
        return None;
    }
    if !(1..=12).contains(&month)
        || day < 1
        || day > days_in_month(year, month)
        || hour > 23
        || minute > 59
        || second > 59
    {
        return None;
    }
    let days = days_from_civil(year, month, day);
    let seconds = days * 86_400 + hour * 3_600 + minute * 60 + second - offset_minutes * 60;
    Some(seconds * 1_000 + millis)
}

/// 決まった桁数の数字を読む
fn digits(bytes: &[u8], position: &mut usize, count: usize) -> Option<i64> {
    let slice = bytes.get(*position..*position + count)?;
    if !slice.iter().all(u8::is_ascii_digit) {
        return None;
    }
    *position += count;
    Some(
        slice
            .iter()
            .fold(0, |value, digit| value * 10 + i64::from(digit - b'0')),
    )
}

fn expect(bytes: &[u8], position: &mut usize, byte: u8) -> Option<()> {
    if bytes.get(*position) == Some(&byte) {
        *position += 1;
        Some(())
    } else {
        None
    }
}

fn days_in_month(year: i64, month: i64) -> i64 {
    match month {
        2 if (year % 4 == 0 && year % 100 != 0) || year % 400 == 0 => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    }
}

/// 1970-01-01 からの日数（Howard Hinnant の days_from_civil）
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = year.div_euclid(400);
    let year_of_era = year - era * 400;
    let month_index = (month + 9) % 12;
    let day_of_year = (153 * month_index + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    era * 146_097 + day_of_era - 719_468
}

#[cfg(test)]
mod tests {
    use super::*;

    const PAGE_URL: &str = "https://example.com/posts/one";

    fn read_html(head: &str, body: &str) -> PageMetadata {
        let html = format!("<!doctype html><html><head>{head}</head><body>{body}</body></html>");
        read(&Document::from(html), &url::Url::parse(PAGE_URL).unwrap())
    }

    fn json_ld(value: &str) -> String {
        format!("<script type=\"application/ld+json\">{value}</script>")
    }

    fn ms(text: &str) -> i64 {
        parse_datetime(text).unwrap()
    }

    #[test]
    fn reads_the_title_from_og_title_then_the_title_element() {
        let both = read_html(
            "<title>記事 | サイト</title><meta property=\"og:title\" content=\"  記事の\n見出し \">",
            "",
        );
        assert_eq!(both.title.as_deref(), Some("記事の 見出し"));
        let title_only = read_html("<title> 記事 | サイト </title>", "");
        assert_eq!(title_only.title.as_deref(), Some("記事 | サイト"));
        let empty_og = read_html(
            "<title>記事</title><meta property=\"og:title\" content=\" \">",
            "",
        );
        assert_eq!(empty_og.title.as_deref(), Some("記事"));
        assert_eq!(read_html("", "<h1>見出し</h1>").title, None);
    }

    #[test]
    fn reads_the_description() {
        let page = read_html("<meta name=\"Description\" content=\"記事の\n要約\">", "");
        assert_eq!(page.description.as_deref(), Some("記事の 要約"));
        assert_eq!(read_html("", "").description, None);
    }

    #[test]
    fn reads_the_only_article_in_json_ld() {
        let page = read_html(
            &json_ld(
                r#"{"@context":"https://schema.org","@type":"BlogPosting","datePublished":"2026-11-30T09:00:00+09:00"}"#,
            ),
            "",
        );
        assert_eq!(page.published_at_ms, Some(ms("2026-11-30T00:00:00Z")));
    }

    #[test]
    fn reads_articles_in_a_graph_and_in_arrays() {
        let graph = read_html(
            &json_ld(
                r#"{"@context":"https://schema.org","@graph":[{"@type":"WebPage","datePublished":"2020-01-01T00:00:00Z"},{"@type":["NewsArticle"],"datePublished":"2026-11-30T00:00:00Z"}]}"#,
            ),
            "",
        );
        assert_eq!(graph.published_at_ms, Some(ms("2026-11-30T00:00:00Z")));
        let array = read_html(
            &json_ld(
                r#"[{"@type":"Organization"},{"@type":"schema:Article","datePublished":"2026-11-29T00:00:00Z"}]"#,
            ),
            "",
        );
        assert_eq!(array.published_at_ms, Some(ms("2026-11-29T00:00:00Z")));
    }

    #[test]
    fn reads_only_the_article_for_this_page_when_there_are_several() {
        let related = r#"{"@type":"BlogPosting","url":"https://example.com/posts/two","datePublished":"2020-01-01T00:00:00Z"}"#;
        let own = r#"{"@type":"BlogPosting","mainEntityOfPage":{"@id":"https://example.com/posts/one/#main"},"datePublished":"2026-11-30T00:00:00Z"}"#;
        let page = read_html(&format!("{}{}", json_ld(related), json_ld(own)), "");
        assert_eq!(page.published_at_ms, Some(ms("2026-11-30T00:00:00Z")));

        // どれもページの URL と合わなければ、JSON-LD を使わずに次の手掛かりへ進む
        let other = r#"{"@type":"BlogPosting","url":"/posts/three","datePublished":"2021-01-01T00:00:00Z"}"#;
        let none = read_html(
            &format!(
                "{}{}<meta property=\"article:published_time\" content=\"2026-11-28T00:00:00Z\">",
                json_ld(related),
                json_ld(other)
            ),
            "",
        );
        assert_eq!(none.published_at_ms, Some(ms("2026-11-28T00:00:00Z")));

        // クエリで記事を見分けるページでは、クエリの末尾の `/` を除かない
        let query_page = |related: &str, own: &str| {
            let html = format!(
                "<!doctype html><html><head>{}{}</head><body></body></html>",
                json_ld(related),
                json_ld(own)
            );
            read(
                &Document::from(html),
                &url::Url::parse("https://example.com/article?id=one").unwrap(),
            )
        };
        let by_query = query_page(
            r#"{"@type":"Article","url":"https://example.com/article?id=one/","datePublished":"2020-01-01T00:00:00Z"}"#,
            r#"{"@type":"Article","url":"https://example.com/article/?id=one","datePublished":"2026-11-25T00:00:00Z"}"#,
        );
        assert_eq!(by_query.published_at_ms, Some(ms("2026-11-25T00:00:00Z")));

        // 相対の URL も、ページの URL を基準に比べる
        let relative =
            r#"{"@type":"Article","url":"/posts/one","datePublished":"2026-11-27T00:00:00Z"}"#;
        let page = read_html(&format!("{}{}", json_ld(related), json_ld(relative)), "");
        assert_eq!(page.published_at_ms, Some(ms("2026-11-27T00:00:00Z")));
    }

    #[test]
    fn falls_back_when_json_ld_has_no_usable_date() {
        let page = read_html(
            &format!(
                "{}<meta property=\"article:published_time\" content=\"2026-11-28T10:00:00+09:00\">",
                json_ld(r#"{"@type":"Article","datePublished":"2026-11-30"}"#)
            ),
            "",
        );
        assert_eq!(page.published_at_ms, Some(ms("2026-11-28T01:00:00Z")));
        // 読めない JSON は飛ばす
        let broken = read_html(
            &format!(
                "<script type=\"application/ld+json\">{{</script>{}",
                json_ld(r#"{"@type":"Article","datePublished":"2026-11-26T00:00:00Z"}"#)
            ),
            "",
        );
        assert_eq!(broken.published_at_ms, Some(ms("2026-11-26T00:00:00Z")));
    }

    #[test]
    fn reads_microdata_only_directly_under_a_top_level_article_scope() {
        let page = read_html(
            "",
            "<article itemscope itemtype=\"https://schema.org/BlogPosting\">\
               <div itemprop=\"comment\" itemscope itemtype=\"https://schema.org/Comment\">\
                 <time itemprop=\"datePublished\" datetime=\"2020-01-01T00:00:00Z\"></time>\
               </div>\
               <div><meta itemprop=\"datePublished\" content=\"2026-11-30T00:00:00Z\"></div>\
             </article>",
        );
        assert_eq!(page.published_at_ms, Some(ms("2026-11-30T00:00:00Z")));

        // 記事の種類の itemscope が、ほかの itemscope の中にあれば読まない
        let nested = read_html(
            "",
            "<div itemscope itemtype=\"https://schema.org/WebPage\">\
               <article itemscope itemtype=\"https://schema.org/Article\">\
                 <time itemprop=\"datePublished\" datetime=\"2026-11-30T00:00:00Z\"></time>\
               </article>\
             </div>",
        );
        assert_eq!(nested.published_at_ms, None);

        // 記事でない itemscope の直下も読まない
        let other = read_html(
            "",
            "<div itemscope itemtype=\"https://schema.org/Event\">\
               <span itemprop=\"datePublished\">2026-11-30T00:00:00Z</span>\
             </div>",
        );
        assert_eq!(other.published_at_ms, None);
    }

    #[test]
    fn reads_the_title_element_outside_svg_and_math() {
        let page = read_html("", "<svg><title>Search icon</title></svg><h1>見出し</h1>");
        assert_eq!(page.title, None);
        let after_svg = read_html(
            "",
            "<svg><title>Search icon</title></svg><math><title>式</title></math><title>記事</title>",
        );
        assert_eq!(after_svg.title.as_deref(), Some("記事"));
    }

    #[test]
    fn moves_on_when_json_ld_has_no_article_and_reads_a_single_article_of_another_url() {
        let web_page = read_html(
            &format!(
                "{}<meta property=\"article:published_time\" content=\"2026-11-28T00:00:00Z\">",
                json_ld(r#"{"@type":"WebPage","datePublished":"2020-01-01T00:00:00Z"}"#)
            ),
            "",
        );
        assert_eq!(web_page.published_at_ms, Some(ms("2026-11-28T00:00:00Z")));
        // 記事の種類の物が 1 つだけなら、URL が違っても読む
        let single = read_html(
            &json_ld(
                r#"{"@type":"Article","url":"https://example.com/elsewhere","datePublished":"2026-11-27T00:00:00Z"}"#,
            ),
            "",
        );
        assert_eq!(single.published_at_ms, Some(ms("2026-11-27T00:00:00Z")));
    }

    #[test]
    fn reads_microdata_text_content() {
        let page = read_html(
            "",
            "<article itemscope itemtype=\"https://schema.org/Article\">\
               <time itemprop=\"datePublished\"><span>2026-11-30</span>T00:00:00Z</time>\
             </article>",
        );
        assert_eq!(page.published_at_ms, Some(ms("2026-11-30T00:00:00Z")));
        // 節の多い要素の文字は読まない
        let long = read_html(
            "",
            &format!(
                "<article itemscope itemtype=\"https://schema.org/Article\">\
                   <div itemprop=\"datePublished\">2026-11-30T00:00:00Z{}</div>\
                 </article>",
                "<span></span>".repeat(64)
            ),
        );
        assert_eq!(long.published_at_ms, None);
    }

    #[test]
    fn reads_microdata_in_deeply_nested_pages_in_linear_time() {
        // 日時の要素が深く入れ子になったページ。外側の要素の文字は「x…x2026-…」で読めない
        let depth = 5_000;
        let html = format!(
            "<html><head></head><body><article itemscope itemtype=\"https://schema.org/Article\">{}<span itemprop=\"datePublished\">2026-11-30T00:00:00Z</span>{}</article></body></html>",
            "<div itemprop=\"datePublished\">x".repeat(depth),
            "</div>".repeat(depth)
        );
        let doc = Document::from(html);
        let started = std::time::Instant::now();
        let page = read(&doc, &url::Url::parse(PAGE_URL).unwrap());
        assert_eq!(page.published_at_ms, Some(ms("2026-11-30T00:00:00Z")));
        // 要素ごとに祖先や部分木をたどると、デバッグのビルドで数秒かかる（線形なら数十 ms）
        assert!(started.elapsed() < std::time::Duration::from_secs(1));
    }

    #[test]
    fn does_not_read_time_elements() {
        let page = read_html(
            "",
            "<time datetime=\"2026-11-30T00:00:00Z\">11月30日</time>",
        );
        assert_eq!(page.published_at_ms, None);
    }

    #[test]
    fn parses_only_datetimes_with_an_offset() {
        assert_eq!(ms("1970-01-01T00:00:00Z"), 0);
        assert_eq!(ms("1970-01-01T09:00+09:00"), 0);
        assert_eq!(ms("1970-01-01T00:00:00.1234Z"), 123);
        assert_eq!(ms("1969-12-31T23:00:00-0100"), 0);
        assert_eq!(ms("2024-02-29T00:00:00Z"), 1_709_164_800_000);
        assert_eq!(ms(" 2026-11-30t00:00:00z "), ms("2026-11-30T00:00:00Z"));
        for text in [
            "2026-11-30",
            "2026-11-30T00:00:00",
            "2026-11-30 00:00:00Z",
            "2026-02-29T00:00:00Z",
            "2026-13-01T00:00:00Z",
            "2026-11-30T24:00:00Z",
            "2026-11-30T00:00:60Z",
            "2026-11-30T00:00:00.Z",
            "2026-11-30T00:00:00+24:00",
            "2026-11-30T00:00:00Zjunk",
            "２０２６-11-30T00:00:00Z",
            "",
        ] {
            assert_eq!(parse_datetime(text), None, "{text}");
        }
    }
}
