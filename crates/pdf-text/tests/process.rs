//! 子のプロセスとして動かしたとき（docs/decisions/content.md の 31）。作り込んだ PDF で、子のプロセスだけが
//! メモリの上限で落ち、抜いた結果を出さないこと
mod common;

use std::io::Write;
use std::process::{Command, Output, Stdio};

use common::{huge_xref_width, japanese_pdf, object_stream_bomb};

const MEMORY_BYTES: u64 = 400 * 1024 * 1024;

fn run(pdf: &[u8]) -> Output {
    let mut child = Command::new(env!("CARGO_BIN_EXE_sendo-pdf-text"))
        .args([
            "--memory-bytes",
            &MEMORY_BYTES.to_string(),
            "--seconds",
            "10",
            "--pages",
            "1000",
            "--html-bytes",
            "262144",
            "--title-chars",
            "500",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    // 子が先に落ちると書けないことがある
    let _ = child.stdin.take().unwrap().write_all(pdf);
    child.wait_with_output().unwrap()
}

#[test]
fn writes_the_text_in_the_output_form() {
    let output = run(&japanese_pdf(&[vec![vec!["伊藤忠商事"]]], Some("題")));
    assert!(output.status.success());
    assert_eq!(
        String::from_utf8(output.stdout).unwrap(),
        "sendo-pdf-text 1\n3 22\n題<p>伊藤忠商事</p>"
    );
}

#[cfg(target_os = "linux")]
#[test]
fn an_object_stream_that_inflates_past_the_memory_limit_stops_inside_the_child() {
    let output = run(&object_stream_bomb());
    // 伸ばす途中で上限に当たる。lopdf は確保の失敗を読み込みのエラーとして扱い、そこまでの分で続けるか、
    // 子のプロセスが落ちる。どちらでも、本文は出さない
    if output.status.success() {
        assert_eq!(
            String::from_utf8(output.stdout).unwrap(),
            "sendo-pdf-text 1\n0 0\n"
        );
    } else {
        assert!(output.stdout.is_empty());
    }
}

#[cfg(target_os = "linux")]
#[test]
fn a_huge_xref_width_aborts_only_the_child() {
    let output = run(&huge_xref_width());
    assert!(!output.status.success());
    assert!(output.stdout.is_empty());
}

#[test]
fn a_broken_pdf_exits_with_an_error() {
    let output = run(b"%PDF-1.7\nbroken");
    assert_eq!(output.status.code(), Some(2));
    assert!(output.stdout.is_empty());
}

#[test]
fn rejects_missing_limits() {
    let output = Command::new(env!("CARGO_BIN_EXE_sendo-pdf-text"))
        .stdin(Stdio::null())
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(64));
}
