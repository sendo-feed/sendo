//! PDF から文字を抜く処理（docs/decisions/content.md の 31）
mod common;

use std::time::{Duration, Instant};

use common::{empty_glyphs_pdf, image_only_pdf, japanese_pdf};
use sendo_pdf_text::{Limits, Stop, extract};

fn limits() -> Limits {
    Limits {
        pages: 1000,
        deadline: Instant::now() + Duration::from_secs(10),
        html_bytes: 256 * 1024,
        title_chars: 500,
    }
}

fn ir_pdf() -> Vec<u8> {
    japanese_pdf(
        &[
            vec![
                vec!["2026年12月3日", "伊藤忠商事株式会社"],
                vec!["中期経営計画の進捗について", "お知らせいたします。"],
            ],
            vec![vec!["連結業績予想の修正"]],
        ],
        Some("中期経営計画の進捗について"),
    )
}

#[test]
fn extracts_japanese_paragraphs_pages_and_title() {
    let text = extract(&ir_pdf(), limits()).unwrap();
    assert_eq!(
        text.html,
        "<p>2026年12月3日伊藤忠商事株式会社</p><p>中期経営計画の進捗についてお知らせいたします。</p><hr><p>連結業績予想の修正</p>"
    );
    assert_eq!(text.title, "中期経営計画の進捗について");
    assert_eq!(text.pages, 2);
    assert_eq!(text.stopped, None);
}

#[test]
fn title_is_cut_to_the_limit() {
    let long = "長".repeat(600);
    let pdf = japanese_pdf(&[vec![vec!["本文"]]], Some(&long));
    let text = extract(&pdf, limits()).unwrap();
    assert_eq!(text.title.chars().count(), 500);
}

#[test]
fn stops_at_the_page_limit() {
    let pages: Vec<Vec<Vec<&str>>> = vec![vec![vec!["一"]], vec![vec!["二"]], vec![vec!["三"]]];
    let pdf = japanese_pdf(&pages, None);
    let text = extract(
        &pdf,
        Limits {
            pages: 2,
            ..limits()
        },
    )
    .unwrap();
    assert_eq!(text.html, "<p>一</p><hr><p>二</p>");
    assert_eq!(text.stopped, Some(Stop::Pages));
    // ちょうどのページ数なら打ち切らない
    let text = extract(
        &pdf,
        Limits {
            pages: 3,
            ..limits()
        },
    )
    .unwrap();
    assert_eq!(text.pages, 3);
    assert_eq!(text.stopped, None);
}

#[test]
fn keeps_pages_up_to_exactly_the_size_and_cuts_at_a_page_boundary() {
    let pages: Vec<Vec<Vec<&str>>> = vec![vec![vec!["一ページめ"]], vec![vec!["二ページめ"]]];
    let pdf = japanese_pdf(&pages, None);
    let whole = extract(&pdf, limits()).unwrap().html;
    // ちょうど上限なら、すべてのページを残す
    let exact = extract(
        &pdf,
        Limits {
            html_bytes: whole.len(),
            ..limits()
        },
    )
    .unwrap();
    assert_eq!(exact.html, whole);
    assert_eq!(exact.stopped, None);
    // 1 バイト足りなければ、2 ページめを含めず、1 ページめの切れ目で打ち切る
    let cut = extract(
        &pdf,
        Limits {
            html_bytes: whole.len() - 1,
            ..limits()
        },
    )
    .unwrap();
    assert_eq!(cut.html, "<p>一ページめ</p>");
    assert_eq!(cut.stopped, Some(Stop::Size));
}

#[test]
fn a_long_ascii_page_within_the_size_is_kept() {
    let line = "a".repeat(90_000);
    let pdf = japanese_pdf(&[vec![vec![line.as_str()]]], None);
    let text = extract(&pdf, limits()).unwrap();
    assert_eq!(text.html, format!("<p>{line}</p>"));
    assert_eq!(text.stopped, None);
}

#[test]
fn empty_glyphs_count_toward_the_size_of_a_page() {
    // 中身の空の文字でも、1 文字ずつ数えて、ページの文字をためすぎずに打ち切る
    let text = extract(
        &empty_glyphs_pdf(3000),
        Limits {
            html_bytes: 1000,
            ..limits()
        },
    )
    .unwrap();
    assert_eq!(text.html, "");
    assert_eq!(text.stopped, Some(Stop::Size));
    // 上限に届かなければ、空のページとして扱う
    let text = extract(&empty_glyphs_pdf(500), limits()).unwrap();
    assert_eq!(text.stopped, None);
}

#[test]
fn a_first_page_over_the_size_leaves_nothing() {
    let text = extract(
        &ir_pdf(),
        Limits {
            html_bytes: 10,
            ..limits()
        },
    )
    .unwrap();
    assert_eq!(text.html, "");
    assert_eq!(text.stopped, Some(Stop::Size));
}

#[test]
fn stops_when_the_time_is_up() {
    let text = extract(
        &ir_pdf(),
        Limits {
            deadline: Instant::now(),
            ..limits()
        },
    )
    .unwrap();
    assert_eq!(text.html, "");
    assert_eq!(text.stopped, Some(Stop::Time));
}

#[test]
fn an_image_only_pdf_has_no_text() {
    let text = extract(&image_only_pdf(), limits()).unwrap();
    assert_eq!(text.html, "");
    assert_eq!(text.stopped, None);
}

#[test]
fn a_broken_pdf_is_an_error() {
    assert!(extract(b"%PDF-1.7\nnot really a pdf", limits()).is_err());
}

#[test]
fn text_is_escaped() {
    let pdf = japanese_pdf(&[vec![vec!["<script>&\"'"]]], None);
    let text = extract(&pdf, limits()).unwrap();
    assert_eq!(text.html, "<p>&lt;script&gt;&amp;&quot;&#39;</p>");
}
