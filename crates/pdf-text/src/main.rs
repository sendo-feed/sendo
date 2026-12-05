//! PDF の文字を抜く子のプロセス（docs/decisions/content.md の 31、docs/decisions/tech-stack.md の 5）。
//!
//! sendo のプロセス（src/platform/node/pdf-text.ts）が、抜くたびにこの実行ファイルを起こし、PDF のバイト列を
//! 標準入力で渡す。上限は、親が引数で渡す（値の一覧は src/platform/config-values.ts）。
//!
//! 1. 何よりも先に、アドレス空間の上限（`--memory-bytes`）を OS に当てる。当てられなければ、抜かずに終わる
//! 2. 標準入力を読み終えてから抜き、標準出力に `sendo_pdf_text::encode_output` の形で書いて、0 で終わる
//!    （core も書かない）。引数が誤っている（64）か上限を当てられない（3）ときは、sendo の側の問題として、親が
//!    仕事をやり直す
//! 3. 読めない PDF は、標準エラー出力に理由を 1 行書いて 2 で終わる。上限を超えたメモリの確保（abort）や
//!    panic で落ちたときも、親は抜けなかったものとして記録する
//!
//! 時間は、子の中で `--seconds`（起こされてから）で打ち切り、守れなかったときは親が止める。DB・外への取得・
//! ファイルには触れない。
#![forbid(unsafe_code)]

use std::io::{Read, Write};
use std::process::ExitCode;
use std::time::{Duration, Instant};

use rustix::process::{Resource, Rlimit, setrlimit};
use sendo_pdf_text::{Limits, encode_output, extract};

struct Args {
    memory_bytes: u64,
    seconds: u64,
    pages: usize,
    html_bytes: usize,
    title_chars: usize,
}

fn parse_args() -> Result<Args, String> {
    let mut memory_bytes = None;
    let mut seconds = None;
    let mut pages = None;
    let mut html_bytes = None;
    let mut title_chars = None;
    let mut args = std::env::args().skip(1);
    while let Some(name) = args.next() {
        let value = args
            .next()
            .ok_or_else(|| format!("missing the value of {name}"))?;
        let number: u64 = value
            .parse()
            .map_err(|_| format!("invalid value of {name}: {value}"))?;
        let slot = match name.as_str() {
            "--memory-bytes" => &mut memory_bytes,
            "--seconds" => &mut seconds,
            "--pages" => &mut pages,
            "--html-bytes" => &mut html_bytes,
            "--title-chars" => &mut title_chars,
            _ => return Err(format!("unknown argument: {name}")),
        };
        *slot = Some(number);
    }
    let required = |value: Option<u64>, name: &str| value.ok_or_else(|| format!("missing {name}"));
    let size = |value: u64| usize::try_from(value).map_err(|_| "too large".to_string());
    Ok(Args {
        memory_bytes: required(memory_bytes, "--memory-bytes")?,
        seconds: required(seconds, "--seconds")?,
        pages: size(required(pages, "--pages")?)?,
        html_bytes: size(required(html_bytes, "--html-bytes")?)?,
        title_chars: size(required(title_chars, "--title-chars")?)?,
    })
}

fn main() -> ExitCode {
    let started = Instant::now();
    let args = match parse_args() {
        Ok(args) => args,
        Err(message) => {
            eprintln!("{message}");
            return ExitCode::from(64);
        }
    };
    // 何よりも先に、メモリの上限を当てる（docs/decisions/content.md の 31）
    let limit = Rlimit {
        current: Some(args.memory_bytes),
        maximum: Some(args.memory_bytes),
    };
    if let Err(error) = setrlimit(Resource::As, limit) {
        eprintln!("could not limit the address space: {error}");
        return ExitCode::from(3);
    }
    // 上限で abort したときに、core を書かない
    let no_core = Rlimit {
        current: Some(0),
        maximum: Some(0),
    };
    if let Err(error) = setrlimit(Resource::Core, no_core) {
        eprintln!("could not disable core dumps: {error}");
        return ExitCode::from(3);
    }

    let mut bytes = Vec::new();
    if let Err(error) = std::io::stdin().read_to_end(&mut bytes) {
        eprintln!("could not read the pdf: {error}");
        return ExitCode::from(2);
    }
    let limits = Limits {
        pages: args.pages,
        deadline: started + Duration::from_secs(args.seconds),
        html_bytes: args.html_bytes,
        title_chars: args.title_chars,
    };
    let text = match extract(&bytes, limits) {
        Ok(text) => text,
        Err(error) => {
            eprintln!("{error}");
            return ExitCode::from(2);
        }
    };
    drop(bytes);
    let mut stdout = std::io::stdout().lock();
    if stdout
        .write_all(&encode_output(&text))
        .and_then(|()| stdout.flush())
        .is_err()
    {
        return ExitCode::from(2);
    }
    ExitCode::SUCCESS
}
