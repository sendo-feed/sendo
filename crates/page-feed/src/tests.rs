use super::*;

const BASE: &str = "https://example.com/blog";

fn cards(body: &str) -> Cards {
    let html =
        format!("<!doctype html><html><head><title>Blog</title></head><body>{body}</body></html>");
    find_cards(html.as_bytes(), Some("text/html"), BASE).unwrap()
}

fn urls(cards: &Cards) -> Vec<&str> {
    cards.cards.iter().map(|card| card.url.as_str()).collect()
}

fn card(slug: &str, title: &str, date: &str) -> String {
    format!(
        "<article class=\"PostCard_card__a1B2c\"><a href=\"/blog/{slug}\"><h3>{title}</h3></a>\
         <p>記事の要約の段落です。</p><time datetime=\"{date}\">{date}</time></article>"
    )
}

#[test]
fn finds_the_main_list_of_cards() {
    let list: String = (1..=5)
        .map(|i| card(&format!("post-{i}"), &format!("記事 {i}"), "2026-11-30"))
        .collect();
    let found = cards(&format!(
        "<header><a href=\"/blog/about\"><h1>ブログについて</h1></a></header>\
         <nav><ul><li><a href=\"/blog/tags\"><h2>タグの一覧</h2></a></li></ul></nav>\
         <main><section class=\"list\">{list}</section>\
         <div class=\"related\"><div><a href=\"/products/one\"><h4>製品</h4></a></div></div></main>\
         <aside><a href=\"/blog/popular\"><h3>人気の記事</h3></a></aside>\
         <footer><a href=\"/blog/contact\"><h3>連絡先</h3></a></footer>"
    ));
    assert_eq!(
        urls(&found),
        (1..=5)
            .map(|i| format!("https://example.com/blog/post-{i}"))
            .collect::<Vec<_>>()
    );
    assert_eq!(found.cards[0].title, "記事 1");
    assert_eq!(found.page_title.as_deref(), Some("Blog"));
    assert_eq!(
        found.cards[0].published_at_ms,
        parse_card_date("2026-11-30")
    );
    assert!(!found.truncated);
}

#[test]
fn prefers_the_heading_to_the_summary_and_reads_dates_in_text() {
    let list: String = (1..=3)
        .map(|i| {
            format!(
                "<li><a href=\"/blog/p{i}\">この記事の要約は見出しより長い文章です {i}</a>\
                 <h2><a href=\"/blog/p{i}\">見出し {i}</a></h2><span>2026年11月{i}日</span></li>"
            )
        })
        .collect();
    let found = cards(&format!("<ul>{list}</ul>"));
    assert_eq!(found.cards.len(), 3);
    assert_eq!(found.cards[1].title, "見出し 2");
    assert_eq!(
        found.cards[1].published_at_ms,
        parse_card_date("2026-11-02")
    );
}

#[test]
fn drops_category_links_the_list_page_itself_and_next_pages() {
    let list: String = (1..=4)
        .map(|i| {
            format!(
                "<div class=\"card\"><a href=\"/blog/category/news\"><h3>News</h3></a>\
                 <a href=\"/blog/p{i}#top\"><h3>記事 {i}</h3></a></div>"
            )
        })
        .collect();
    let found = cards(&format!(
        "<div class=\"grid\">{list}\
         <div class=\"card\"><a href=\"/blog/\"><h3>すべての記事</h3></a></div>\
         <div class=\"card\"><a href=\"/blog/page/2\"><h3>次のページ</h3></a></div>\
         <div class=\"card\"><a href=\"/blog?page=3\"><h3>3 ページ目</h3></a></div>\
         <div class=\"card\"><a rel=\"next\" href=\"/blog/older\"><h3>前の記事</h3></a></div></div>"
    ));
    assert_eq!(
        urls(&found),
        vec![
            "https://example.com/blog/p1",
            "https://example.com/blog/p2",
            "https://example.com/blog/p3",
            "https://example.com/blog/p4",
        ]
    );
}

#[test]
fn keeps_cards_for_other_hosts_in_the_main_list() {
    let mut list: String = (1..=3)
        .map(|i| card(&format!("p{i}"), "記事", ""))
        .collect();
    list.push_str(
        "<article class=\"PostCard_card__zz99\"><a href=\"https://other.example.org/post\"><h3>外の記事</h3></a></article>",
    );
    let found = cards(&format!("<section>{list}</section>"));
    assert_eq!(found.cards.len(), 4);
    assert_eq!(found.cards[3].url, "https://other.example.org/post");
}

#[test]
fn adds_featured_groups_in_the_same_section() {
    let featured = "<div class=\"featured\"><div class=\"hero\"><a href=\"/blog/featured\"><h2>特集の記事</h2></a></div></div>";
    let list: String = (1..=4)
        .map(|i| format!("<li class=\"item\"><a href=\"/blog/p{i}\"><h3>記事 {i}</h3></a></li>"))
        .collect();
    // 別の区切り（/products/）だけのまとまりは足さない
    let products = "<div class=\"promo\"><div class=\"tile\"><a href=\"/products/x\"><h3>製品</h3></a></div></div>";
    let found = cards(&format!("{featured}<ul>{list}</ul>{products}"));
    assert_eq!(
        urls(&found),
        vec![
            "https://example.com/blog/featured",
            "https://example.com/blog/p1",
            "https://example.com/blog/p2",
            "https://example.com/blog/p3",
            "https://example.com/blog/p4",
        ]
    );
}

#[test]
fn falls_back_to_link_lists_without_headings() {
    let list: String = (1..=4)
        .map(|i| format!("<li class=\"LinkList_item__x1\"><a href=\"/essay/essay-{i}\">Essay number {i} title</a></li>"))
        .collect();
    let found = cards(&format!(
        "<main><h1>Essays</h1><ul>{list}</ul><p><a href=\"/x\">短い</a></p></main>"
    ));
    assert_eq!(found.cards.len(), 4);
    assert_eq!(found.cards[0].title, "Essay number 1 title");
    // 短い文字のリンクは数えない
    assert!(!urls(&found).contains(&"https://example.com/x"));
}

#[test]
fn reads_at_most_200_cards() {
    let list: String = (0..201)
        .map(|i| card(&format!("p{i}"), "記事", ""))
        .collect();
    let found = cards(&format!("<section>{list}</section>"));
    assert_eq!(found.cards.len(), MAX_CARDS);
    assert!(found.truncated);
    let exact: String = (0..200)
        .map(|i| card(&format!("p{i}"), "記事", ""))
        .collect();
    let found = cards(&format!("<section>{exact}</section>"));
    assert_eq!(found.cards.len(), MAX_CARDS);
    // ちょうど 200 枚も上限に届いた回とみなす（決定の 6）。199 枚なら届いていない
    assert!(found.truncated);
    let fewer: String = (0..199)
        .map(|i| card(&format!("p{i}"), "記事", ""))
        .collect();
    let found = cards(&format!("<section>{fewer}</section>"));
    assert_eq!(found.cards.len(), 199);
    assert!(!found.truncated);
}

#[test]
fn reads_the_site_name_when_there_is_no_title() {
    let html = "<html><head><meta property=\"og:site_name\" content=\" Example \"></head><body><svg><title>icon</title></svg></body></html>";
    let found = find_cards(html.as_bytes(), None, BASE).unwrap();
    assert_eq!(found.page_title.as_deref(), Some("Example"));
}

#[test]
fn returns_nothing_for_pages_without_cards() {
    assert!(cards("<p>本文だけのページ</p>").cards.is_empty());
    assert!(cards("").cards.is_empty());
    assert!(matches!(
        find_cards(b"", None, "ftp://example.com/"),
        Err(CardsError::InvalidInput(_))
    ));
}

#[test]
fn ignores_build_hashes_in_class_names() {
    assert_eq!(
        stable_classes("PostCard_card__a1B2c css-1x2y3z  grid"),
        "PostCard_card grid"
    );
    assert_eq!(stable_classes(""), "");
}

#[test]
fn handles_deep_nesting_in_linear_time() {
    // 入れ子の深さの上限（MAX_NESTING）より浅いところで、いちばん深くする
    let depth = MAX_NESTING - 16;
    let list: String = (1..=3)
        .map(|i| card(&format!("p{i}"), "記事", ""))
        .collect();
    let html = format!(
        "<html><body>{}<a href=\"/blog/deep\"><h3>深い</h3></a>{}<section>{list}</section></body></html>",
        "<div><a href=\"/x\">リンクの文字の長いもの</a>".repeat(depth),
        "</div>".repeat(depth)
    );
    let started = std::time::Instant::now();
    let found = find_cards(html.as_bytes(), None, BASE).unwrap();
    assert!(!found.cards.is_empty());
    assert!(started.elapsed() < std::time::Duration::from_secs(10));
}

/// 調査で保存したページで確かめる（PAGE_FEED_SAMPLES に、ページを置いたディレクトリを渡したときだけ動く）
#[test]
fn samples() {
    let Ok(dir) = std::env::var("PAGE_FEED_SAMPLES") else {
        return;
    };
    for (name, base) in [
        ("dario", "https://darioamodei.com/"),
        ("anews", "https://www.anthropic.com/news"),
        ("aeng", "https://www.anthropic.com/engineering"),
        ("ares", "https://www.anthropic.com/research"),
        ("meta", "https://research.meta.ai/"),
        ("vercel", "https://vercel.com/blog"),
        ("gigazine", "https://gigazine.net/"),
        ("simon", "https://simonwillison.net/"),
        ("block", "https://block.xyz/news"),
    ] {
        let bytes = std::fs::read(format!("{dir}/{name}.html")).unwrap();
        let started = std::time::Instant::now();
        let found = find_cards(&bytes, None, base).unwrap();
        let dated = found
            .cards
            .iter()
            .filter(|card| card.published_at_ms.is_some())
            .count();
        println!(
            "== {name} {} cards, {dated} dated, {:?}",
            found.cards.len(),
            started.elapsed()
        );
        for card in &found.cards {
            println!(
                "  {} | {} | {:?}",
                card.url,
                card.title.chars().take(60).collect::<String>(),
                card.published_at_ms
            );
        }
    }
}

#[test]
fn keeps_query_article_urls_and_other_paths_with_page() {
    // WordPress の既定の記事の URL（?p=<数>）は記事として読む。page= は一覧のページと同じパスのときだけ外す
    let list: String = (1..=3)
        .map(|i| format!("<div class=\"card\"><a href=\"/?p={i}\"><h3>記事 {i}</h3></a></div>"))
        .collect();
    let found = cards(&format!(
        "<div class=\"grid\">{list}<div class=\"card\"><a href=\"/viewer?page=4\"><h3>記事 4</h3></a></div></div>"
    ));
    assert_eq!(
        urls(&found),
        vec![
            "https://example.com/?p=1",
            "https://example.com/?p=2",
            "https://example.com/?p=3",
            "https://example.com/viewer?page=4",
        ]
    );
}

#[test]
fn does_not_use_a_few_long_links_when_headings_find_too_few_cards() {
    // JavaScript で描くページ：HTML には別のホストのカード 1 枚と、長い文字のリンクが 2 本だけある
    let found = cards(
        "<main><article><a href=\"https://news.example.org/a\"><h3>Latest News</h3></a></article>\
         <p><a href=\"/privacy-policy\">Privacy Policy</a></p><p><a href=\"/terms-of-service\">Terms of Service</a></p></main>",
    );
    assert_eq!(urls(&found), vec!["https://news.example.org/a"]);
}

#[test]
fn does_not_add_groups_of_single_segment_urls() {
    // 記事が /<slug> の形のサイトで、/about などの別のまとまりを足さない
    let list: String = (1..=4)
        .map(|i| format!("<li class=\"item\"><a href=\"/post-{i}\"><h3>記事 {i}</h3></a></li>"))
        .collect();
    let found = cards(&format!(
        "<ul>{list}</ul><div class=\"links\"><div class=\"x\"><a href=\"/about\"><h2>About</h2></a></div></div>"
    ));
    assert_eq!(found.cards.len(), 4);
    assert!(!urls(&found).contains(&"https://example.com/about"));
}

#[test]
fn reads_headers_inside_articles_but_not_the_page_header() {
    // WordPress などの <article><header><h2><a> の形
    let list: String = (1..=3)
        .map(|i| {
            format!(
                "<article class=\"post\"><header class=\"entry-header\"><h2><a href=\"/blog/p{i}\">記事 {i}</a></h2></header>\
                 <footer><a href=\"/blog/category/news\">News</a></footer></article>"
            )
        })
        .collect();
    let found = cards(&format!(
        "<header><div><a href=\"/blog/top\"><h1>ページの見出しの帯</h1></a></div></header><main>{list}</main>\
         <footer><div><a href=\"/blog/contact\"><h3>連絡先</h3></a></div></footer>"
    ));
    assert_eq!(
        urls(&found),
        vec![
            "https://example.com/blog/p1",
            "https://example.com/blog/p2",
            "https://example.com/blog/p3",
        ]
    );
}

#[test]
fn finds_cards_with_same_url_links_deep_inside_in_linear_time() {
    // 深い入れ子の底に、同じ URL のリンクを並べたページ（リンクごとに根まで上がると二乗になる）
    // 入れ子の深さの上限（MAX_NESTING）より浅いところで、いちばん深くする
    let depth = MAX_NESTING - 16;
    let html = format!(
        "<html><body>{}{}{}</body></html>",
        "<div>".repeat(depth),
        "<span><a href=\"/blog/x\">リンクの文字の長いもの</a></span>".repeat(5_000),
        "</div>".repeat(depth)
    );
    let doc_started = std::time::Instant::now();
    let _ = Document::from(html.as_str());
    let parse = doc_started.elapsed();
    let started = std::time::Instant::now();
    find_cards(html.as_bytes(), None, BASE).unwrap();
    // 解析を除いた分が、解析の数倍に収まる（二乗なら数十秒かかる）
    assert!(started.elapsed() < parse * 3 + std::time::Duration::from_secs(2));
}

#[test]
fn keeps_urls_from_two_cards_and_drops_urls_from_three() {
    let list = |shared: usize| -> String {
        (1..=4)
            .map(|i| {
                let tag = if i <= shared {
                    "<a href=\"/blog/tag/x\">x</a>"
                } else {
                    ""
                };
                format!(
                    "<div class=\"card\"><a href=\"/blog/p{i}\"><h3>記事 {i}</h3></a>{tag}</div>"
                )
            })
            .collect()
    };
    // 2 枚から向く URL は記事のまま（カードの URL でもないので影響しない）、3 枚から向くカードの URL は外す
    let two = cards(&format!(
        "<div class=\"grid\">{}<div class=\"card\"><a href=\"/blog/tag/x\"><h3>タグ</h3></a></div></div>",
        list(1)
    ));
    assert!(urls(&two).contains(&"https://example.com/blog/tag/x"));
    let three = cards(&format!(
        "<div class=\"grid\">{}<div class=\"card\"><a href=\"/blog/tag/x\"><h3>タグ</h3></a></div></div>",
        list(2)
    ));
    // 印のリンクを持つ 2 枚と、タグのカード自身で、ちょうど 3 枚から向く
    assert!(!urls(&three).contains(&"https://example.com/blog/tag/x"));
    assert_eq!(three.cards.len(), 4);
}

#[test]
fn keeps_the_first_card_of_the_same_url() {
    let list: String = [
        ("p1", "先の見出し"),
        ("p2", "二つめ"),
        ("p1", "あとの見出し"),
        ("p3", "三つめ"),
    ]
    .iter()
    .map(|(slug, title)| card(slug, title, ""))
    .collect();
    let found = cards(&format!("<section>{list}</section>"));
    assert_eq!(found.cards.len(), 3);
    assert_eq!(found.cards[0].title, "先の見出し");
}

#[test]
fn counts_link_text_by_code_points_without_spaces() {
    let list = |text: &str| -> String {
        (1..=3)
            .map(|i| format!("<li class=\"i\"><a href=\"/essay/e{i}\">{text}</a></li>"))
            .collect()
    };
    // 空白を除いて 10 文字ちょうど（全角）は数え、9 文字は数えない
    assert_eq!(
        cards(&format!("<ul>{}</ul>", list("一二三四五 六七八九十")))
            .cards
            .len(),
        3
    );
    assert_eq!(
        cards(&format!("<ul>{}</ul>", list("一二三四五 六七八九")))
            .cards
            .len(),
        0
    );
}

#[test]
fn uses_link_lists_only_when_they_find_more_cards() {
    // 見出しのカードが 2 枚、長いリンクの一覧も 2 枚なら、見出しのカードのまま
    let headings = "<article><a href=\"/blog/a\"><h3>見出し A</h3></a></article><article><a href=\"/blog/b\"><h3>見出し B</h3></a></article>";
    let links: String = (1..=2)
        .map(|i| {
            format!("<li class=\"i\"><a href=\"/essay/e{i}\">長いリンクの文字の並び {i}</a></li>")
        })
        .collect();
    let found = cards(&format!("<main>{headings}<ul>{links}</ul></main>"));
    assert_eq!(
        urls(&found),
        vec!["https://example.com/blog/a", "https://example.com/blog/b"]
    );
}

#[test]
fn prefers_the_heading_tied_to_the_link() {
    // カードの最初の見出しより、記事のリンクを持つ見出しを先にする。見出しそのものがカードでも、その見出しを使う
    let list: String = (1..=3)
        .map(|i| {
            format!(
                "<div class=\"c\"><h4>カテゴリ</h4><a href=\"/blog/p{i}\"><img src=\"/i.png\"></a>\
                 <h3><a href=\"/blog/p{i}\">記事の見出し {i}</a></h3></div>"
            )
        })
        .collect();
    let found = cards(&format!("<section>{list}</section>"));
    assert_eq!(found.cards[0].title, "記事の見出し 1");
    let flat: String = (1..=3)
        .map(|i| format!("<h2><a href=\"/h/{i}\">Link</a> 続きの見出し {i}</h2>"))
        .collect();
    let found = cards(&format!("<div>{flat}</div>"));
    assert_eq!(found.cards[0].title, "Link 続きの見出し 1");
}

#[test]
fn adds_featured_groups_ignoring_www_and_picks_the_first_of_equal_groups() {
    let featured = "<div class=\"hero\"><div><a href=\"https://www.example.com/blog/featured\"><h2>特集</h2></a></div></div>";
    let first: String = (1..=2)
        .map(|i| format!("<li class=\"a\"><a href=\"/blog/a{i}\"><h3>A {i}</h3></a></li>"))
        .collect();
    let second: String = (1..=2)
        .map(|i| format!("<li class=\"b\"><a href=\"/news/b{i}\"><h3>B {i}</h3></a></li>"))
        .collect();
    // 同じ数のまとまり（2 枚ずつ）は、先に出る /blog/ のほうが本流になり、/news/ のまとまりは足さない
    let found = cards(&format!("{featured}<ul>{first}</ul><ul>{second}</ul>"));
    assert_eq!(
        urls(&found),
        vec![
            "https://www.example.com/blog/featured",
            "https://example.com/blog/a1",
            "https://example.com/blog/a2",
        ]
    );
}

#[test]
fn picks_the_first_section_when_sections_tie_in_the_main_list() {
    // 本流の中で /news と /blog が 2 件ずつなら、先に出る /news の特集だけを足す
    let main: String = ["/news/n1", "/blog/b1", "/news/n2", "/blog/b2"]
        .iter()
        .map(|href| format!("<li class=\"m\"><a href=\"{href}\"><h3>記事 {href}</h3></a></li>"))
        .collect();
    let found = cards(&format!(
        "<div class=\"feature-blog\"><div><a href=\"/blog/feat\"><h2>特集 B</h2></a></div></div>\
         <div class=\"feature-news\"><section><a href=\"/news/feat\"><h2>特集 N</h2></a></section></div><ul>{main}</ul>"
    ));
    assert!(
        urls(&found).contains(&"https://example.com/news/feat"),
        "{:?}",
        urls(&found)
    );
    assert!(!urls(&found).contains(&"https://example.com/blog/feat"));
}

#[test]
fn keeps_an_anchor_that_contains_another_heading_link() {
    let list: String = (1..=3)
        .map(|i| card(&format!("p{i}"), "記事", ""))
        .collect();
    let found = cards(&format!(
        "<section>{list}</section><a href=\"/blog/outer\"><table><tr><td><a href=\"/blog/inner\"><h3>Inner</h3></a></td></tr></table><h3>Outer</h3></a>"
    ));
    // 外側のリンクも、カードとして残る（本流と同じパスの先頭の部分なので記事になる）
    assert!(urls(&found).contains(&"https://example.com/blog/outer"));
}

#[test]
fn reads_dates_split_by_inline_elements_and_separates_blocks() {
    let list: String = (1..=3)
        .map(|i| {
            format!(
                "<article><a href=\"/blog/p{i}\"><h3>記事 {i}</h3></a>\
                 <time><span>2026</span>/<span>11</span>/<span>30</span></time></article>"
            )
        })
        .collect();
    let found = cards(&format!("<section>{list}</section>"));
    assert_eq!(
        found.cards[0].published_at_ms,
        parse_card_date("2026-11-30")
    );
    // ブロックの境目では語がつながらない
    let blocks: String = (1..=3)
        .map(|i| {
            format!(
                "<article><a href=\"/blog/q{i}\"><h3>記事 {i}</h3></a><p>2026-11-29</p><p>12 min read</p></article>"
            )
        })
        .collect();
    let found = cards(&format!("<section>{blocks}</section>"));
    assert_eq!(
        found.cards[0].published_at_ms,
        parse_card_date("2026-11-29")
    );
}

#[test]
fn does_not_parse_too_deeply_nested_pages() {
    let list: String = (1..=3)
        .map(|i| card(&format!("p{i}"), "記事", ""))
        .collect();
    // html・body と閉じない div と、カードの article・a・h3 で、いちばん深いところが 1,025 段なら、解析せずに断る
    let deep = format!(
        "<html><body>{}{list}</body></html>",
        "<div>".repeat(MAX_NESTING - 4)
    );
    let found = find_cards(deep.as_bytes(), None, BASE).unwrap();
    assert!(found.too_deep);
    assert!(found.cards.is_empty());
    // 1,024 段ちょうどは読む
    let exact = format!(
        "<html><body>{}{list}</body></html>",
        "<div>".repeat(MAX_NESTING - 5)
    );
    let found = find_cards(exact.as_bytes(), None, BASE).unwrap();
    assert!(!found.too_deep);
    assert_eq!(found.cards.len(), 3);
    // 閉じタグを省いた p や li、script の中の `<div>`、コメントは数えない
    let loose = format!(
        "<html><body><ul>{}</ul><script>{}</script><!--{}-->{list}</body></html>",
        "<li><p>項目".repeat(5_000),
        "'<div>'".repeat(5_000),
        "<div>".repeat(5_000)
    );
    let found = find_cards(loose.as_bytes(), None, BASE).unwrap();
    assert!(!found.too_deep);
    // 3MB の深い入れ子でも、すぐに断る
    let huge = "<div>".repeat(600_000);
    let started = std::time::Instant::now();
    assert!(find_cards(huge.as_bytes(), None, BASE).unwrap().too_deep);
    assert!(started.elapsed() < std::time::Duration::from_secs(2));
}

#[test]
fn counts_self_closing_html_elements_but_not_svg_ones() {
    let list: String = (1..=3)
        .map(|i| card(&format!("p{i}"), "記事", ""))
        .collect();
    // HTML の解析は <div/> の `/` を無視して入れ子にする
    let slashes = format!(
        "<html><body>{}{list}</body></html>",
        "<div/>".repeat(10_000)
    );
    assert!(find_cards(slashes.as_bytes(), None, BASE).unwrap().too_deep);
    // 自己終了した <svg/> と <math/> のあとの <div/> も数える
    for opener in ["<svg/>", "<math/>", "<SVG />"] {
        let after = format!(
            "<html><body>{opener}{}{list}</body></html>",
            "<div/>".repeat(10_000)
        );
        assert!(
            find_cards(after.as_bytes(), None, BASE).unwrap().too_deep,
            "{opener}"
        );
    }
    // SVG の中でも、HTML の要素（div）が来ると SVG の外に出る。foreignObject の中は HTML として読む
    for opener in ["<svg>", "<svg><foreignObject>", "<math><mi>"] {
        let inside = format!(
            "<html><body>{opener}{}{list}</body></html>",
            "<div/>".repeat(10_000)
        );
        assert!(
            find_cards(inside.as_bytes(), None, BASE).unwrap().too_deep,
            "{opener}"
        );
    }
    // HTML を読む MathML の annotation-xml の中は、`<x/>` を閉じない
    let annotation = format!(
        "<html><body><math><annotation-xml encoding=\"text/html\">{}{list}</body></html>",
        "<x/>".repeat(2_000)
    );
    assert!(
        find_cards(annotation.as_bytes(), None, BASE)
            .unwrap()
            .too_deep
    );
    // HTML を読まない annotation-xml の中は MathML なので、`<x/>` は閉じる
    let plain = format!(
        "<html><body><math><annotation-xml>{}</annotation-xml></math>{list}</body></html>",
        "<x/>".repeat(2_000)
    );
    assert!(!find_cards(plain.as_bytes(), None, BASE).unwrap().too_deep);
    // 表のセルは、外の閉じタグを効かせない（`</div>` は無視され、入れ子が深くなる）
    let cells = format!(
        "<html><body>{}{list}</body></html>",
        "<div><table><tr><td></div>".repeat(2_000)
    );
    assert!(find_cards(cells.as_bytes(), None, BASE).unwrap().too_deep);
    // 属性値の中の `>` と閉じタグを、タグと取り違えない
    let quoted = format!(
        "<html><body>{}{list}</body></html>",
        "<div title='></div>'>".repeat(10_000)
    );
    assert!(find_cards(quoted.as_bytes(), None, BASE).unwrap().too_deep);
    // SVG の中の <path/> は閉じる。アイコンの多いページを深すぎるとみなさない
    let icons = format!(
        "<html><body>{}{list}</body></html>",
        "<span><svg viewBox=\"0 0 1 1\"><g><path d=\"M0\"/><path d=\"M1\"/></g></svg></span>"
            .repeat(5_000)
    );
    let found = find_cards(icons.as_bytes(), None, BASE).unwrap();
    assert!(!found.too_deep);
    assert_eq!(found.cards.len(), 3);
    // 閉じ忘れた span は、外側の閉じタグで閉じる
    let unclosed = format!(
        "<html><body>{}{list}</body></html>",
        "<div><span>文字</div>".repeat(5_000)
    );
    assert!(
        !find_cards(unclosed.as_bytes(), None, BASE)
            .unwrap()
            .too_deep
    );
}

#[test]
fn estimates_nesting_in_linear_time() {
    // 深さ 1,000 の上で、開いていない名前の閉じタグと、開いて閉じるタグを並べる。量を 2 倍にしても、
    // かかる時間はおおむね 2 倍に収まる（二乗なら 4 倍になる）
    let page = |n: usize| {
        format!(
            "{}{}{}",
            "<div>".repeat(1_000),
            "</nope>".repeat(30 * n),
            "<b></b>".repeat(20 * n)
        )
    };
    let time = |html: &str| {
        let started = std::time::Instant::now();
        assert!(nesting_depth(html) <= MAX_NESTING);
        started.elapsed()
    };
    let (small, large) = (page(1_000), page(4_000));
    let short = time(&small);
    let long = time(&large);
    assert!(
        long < short * 8 + std::time::Duration::from_millis(200),
        "{short:?} {long:?}"
    );
}
