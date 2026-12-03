//! カードの日付を読む（docs/decisions/page-feed-discovery.md の 3、docs/decisions/page-feeds.md の 3）。
//!
//! 一覧のページの日付は、日付と時刻と時差がそろうときだけその時刻にし、日付だけ（時刻があっても時差が
//! ないものを含む）なら、その日の 0 時（UTC）にする。返すのは UNIX 時刻のミリ秒。

/// `<time datetime>` の値か、カードの中の文字から日付を読む
pub fn parse_card_date(text: &str) -> Option<i64> {
    let text = text.trim();
    iso(text, Precision::Card).or_else(|| find_in_text(text))
}

/// サイトマップの `<lastmod>` を読む（docs/decisions/page-feed-sitemaps.md の 6、14）。W3C Datetime の形で、
/// 日付（年月日）まで以上あるものだけを読み、年だけ・年と月だけの形は読まない。日付だけのものは UTC の 0 時、
/// 時刻があって時差のないものは UTC の時刻とみなす。ミリ秒より細かい部分は切り捨てる
pub(crate) fn parse_lastmod(text: &str) -> Option<i64> {
    iso(text.trim(), Precision::Lastmod)
}

/// ISO 8601 の日時の読み方
#[derive(Clone, Copy, PartialEq, Eq)]
enum Precision {
    /// カードの日付：時差のない時刻は日付だけとして扱い、秒より細かい部分は捨てる
    Card,
    /// サイトマップの `<lastmod>`：時差のない時刻は UTC とみなし、ミリ秒まで読む
    Lastmod,
}

/// ISO 8601 の日付（`2026-11-30`）か日時（`2026-11-30T09:00:00+09:00`）。文字列の全体が日付のときだけ読む
fn iso(text: &str, precision: Precision) -> Option<i64> {
    let bytes = text.as_bytes();
    let mut position = 0;
    let year = digits(bytes, &mut position, 4)?;
    expect(bytes, &mut position, b'-')?;
    let month = digits(bytes, &mut position, 2)?;
    expect(bytes, &mut position, b'-')?;
    let day = digits(bytes, &mut position, 2)?;
    let date = days(year, month, day)? * 86_400_000;
    if position == bytes.len() {
        return Some(date);
    }
    if !matches!(bytes.get(position), Some(b'T' | b't' | b' ')) {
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
                // ミリ秒より細かい桁は切り捨てる
                if position - start < 3 {
                    millis = millis * 10 + i64::from(bytes[position] - b'0');
                }
                position += 1;
            }
            if position == start && precision == Precision::Lastmod {
                return None;
            }
            for _ in (position - start)..3 {
                millis *= 10;
            }
        }
    }
    if precision == Precision::Card {
        millis = 0;
    }
    if hour > 23 || minute > 59 || second > 59 {
        return None;
    }
    let offset_minutes = match bytes.get(position) {
        // 時差がなければ、カードは日付だけとして扱い、サイトマップは UTC とみなす
        None if precision == Precision::Card => return Some(date),
        None => 0,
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
    Some(date + (hour * 3_600 + minute * 60 + second - offset_minutes * 60) * 1_000 + millis)
}

/// 文字の中から、最初の日付の形を探す：`2026-11-30`、`2026/11/30`、`2026.11.30`、`2026年11月30日`、
/// `Nov 30, 2026`、`November 30, 2026`、`30 Nov 2026`。見つけた日の 0 時（UTC）にする
fn find_in_text(text: &str) -> Option<i64> {
    let chars: Vec<char> = text.chars().collect();
    // 語は、英数字の続き。位置（文字の中の何文字目か）と、前の語との間の文字を持つ
    let mut words: Vec<Word> = Vec::new();
    let mut start = None;
    let mut previous_end = 0;
    for (position, c) in chars.iter().chain(std::iter::once(&' ')).enumerate() {
        if c.is_ascii_alphanumeric() {
            start.get_or_insert(position);
        } else if let Some(begin) = start.take() {
            words.push(Word {
                at: begin,
                text: chars[begin..position].iter().collect(),
                before: chars[previous_end..begin].iter().collect(),
            });
            previous_end = position;
        }
    }
    let numeric = (0..chars.len()).find_map(|start| numeric_date(&chars, start));
    let named = (0..words.len()).find_map(|index| named_date(&words, index));
    // 両方の形があれば、文字の中で先にあるほうを使う
    match (numeric, named) {
        (Some((at, date)), Some((word_at, other))) => {
            Some(if at <= word_at { date } else { other })
        }
        (Some((_, date)), None) | (None, Some((_, date))) => Some(date),
        (None, None) => None,
    }
}

/// chars の start から始まる数字の日付。前後が数字なら読まない（ほかの数の一部）
fn numeric_date(chars: &[char], start: usize) -> Option<(usize, i64)> {
    if start > 0 && chars[start - 1].is_ascii_digit() {
        return None;
    }
    let mut position = start;
    let year = number(chars, &mut position, 4, 4)?;
    let separator = *chars.get(position)?;
    if !matches!(separator, '-' | '/' | '.' | '年') {
        return None;
    }
    position += 1;
    let month = number(chars, &mut position, 1, 2)?;
    let expected = if separator == '年' { '月' } else { separator };
    if chars.get(position) != Some(&expected) {
        return None;
    }
    position += 1;
    let day = number(chars, &mut position, 1, 2)?;
    if separator == '年' {
        if chars.get(position) != Some(&'日') {
            return None;
        }
    } else if chars.get(position).is_some_and(char::is_ascii_digit)
        || (chars.get(position) == Some(&separator)
            && chars.get(position + 1).is_some_and(char::is_ascii_digit))
    {
        // ほかの数の一部（`2026.1.2.3` のような版の番号）
        return None;
    }
    Some((start, days(year, month, day)? * 86_400_000))
}

/// 文字の中の語
struct Word {
    /// 語が始まる文字の位置
    at: usize,
    text: String,
    /// 前の語との間の文字（最初の語は、文字の始めからの文字）
    before: String,
}

/// 英語の月の名前を使う日付（`Nov 30, 2026`、`30 November 2026`）。返す位置は、日付が始まる文字の位置。
/// 日付の中の語の間は空白・`,`・`.` だけにし、日付の前が数と記号でつながるもの（`10:30 Dec 2026` の `30`、
/// `Issue 12 · Nov 2026`）は読まない
fn named_date(words: &[Word], index: usize) -> Option<(usize, i64)> {
    const FULL: [&str; 12] = [
        "january",
        "february",
        "march",
        "april",
        "may",
        "june",
        "july",
        "august",
        "september",
        "october",
        "november",
        "december",
    ];
    // 3 文字以上の名前の頭（`Nov`、`Sept`、`November`）
    let month_of = |word: &str| {
        let word = word.to_ascii_lowercase();
        if word.len() < 3 || !word.chars().all(|c| c.is_ascii_alphabetic()) {
            return None;
        }
        FULL.iter().position(|name| name.starts_with(&word))
    };
    // `30th` のような序数も読む
    let day_of = |word: &str| {
        let digits = word.trim_end_matches(|c: char| c.is_ascii_alphabetic());
        (1..=2)
            .contains(&digits.len())
            .then(|| digits.parse::<i64>().ok())
            .flatten()
    };
    let year_of = |word: &str| {
        (word.len() == 4 && word.chars().all(|c| c.is_ascii_digit()))
            .then(|| word.parse::<i64>().ok())
            .flatten()
    };
    let joined = |offset: usize| {
        words.get(index + offset).is_some_and(|word| {
            !word.before.is_empty()
                && word
                    .before
                    .chars()
                    .all(|c| c.is_whitespace() || c == ',' || c == '.')
        })
    };
    if !(joined(1) && joined(2)) {
        return None;
    }
    // 日付の前：文字の始め、空白か括弧、文字の語のあとの `:`（`Published:Nov 30, 2026`）
    let first = words.get(index)?;
    let start_ok = index == 0 && first.before.chars().all(|c| !c.is_ascii_digit())
        || first
            .before
            .chars()
            .last()
            .is_some_and(|c| c.is_whitespace() || matches!(c, '(' | '[' | '（' | '「'))
        || (first.before.ends_with(':')
            && words[index - 1]
                .text
                .chars()
                .all(|c| c.is_ascii_alphabetic()));
    if !start_ok {
        return None;
    }
    let word = |offset: usize| words.get(index + offset).map(|word| word.text.as_str());
    let at = first.at;
    if let Some(month) = month_of(word(0)?) {
        // Nov 30, 2026
        let day = day_of(word(1)?)?;
        let year = year_of(word(2)?)?;
        return Some((at, days(year, month as i64 + 1, day)? * 86_400_000));
    }
    // 30 Nov 2026
    let day = day_of(word(0)?)?;
    let month = month_of(word(1)?)?;
    let year = year_of(word(2)?)?;
    Some((at, days(year, month as i64 + 1, day)? * 86_400_000))
}

fn number(chars: &[char], position: &mut usize, min: usize, max: usize) -> Option<i64> {
    let start = *position;
    let mut value = 0;
    while *position - start < max {
        match chars.get(*position).and_then(|c| c.to_digit(10)) {
            Some(digit) if chars[*position].is_ascii_digit() => {
                value = value * 10 + i64::from(digit);
                *position += 1;
            }
            _ => break,
        }
    }
    (*position - start >= min).then_some(value)
}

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
    (bytes.get(*position) == Some(&byte)).then(|| *position += 1)
}

/// 1970-01-01 からの日数。正しくない日付なら None。1970 年より前と 2200 年より後も読まない
fn days(year: i64, month: i64, day: i64) -> Option<i64> {
    let leap = (year % 4 == 0 && year % 100 != 0) || year % 400 == 0;
    let length = match month {
        2 if leap => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        _ => return None,
    };
    if !(1970..=2200).contains(&year) || day < 1 || day > length {
        return None;
    }
    // Howard Hinnant の days_from_civil
    let shifted = if month <= 2 { year - 1 } else { year };
    let era = shifted.div_euclid(400);
    let year_of_era = shifted - era * 400;
    let day_of_year = (153 * ((month + 9) % 12) + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    Some(era * 146_097 + day_of_era - 719_468)
}

#[cfg(test)]
mod tests {
    use super::*;

    const DAY: i64 = 86_400_000;
    /// 2026-11-30T00:00:00Z
    const NOV_30: i64 = 1_795_996_800_000;

    #[test]
    fn reads_iso_dates_and_times() {
        assert_eq!(parse_card_date("2026-11-30"), Some(NOV_30));
        assert_eq!(parse_card_date("2026-11-30T09:00:00+09:00"), Some(NOV_30));
        assert_eq!(
            parse_card_date("2026-11-30T12:34:56.789Z"),
            Some(NOV_30 + 45_296_000)
        );
        // 時差がなければ日付だけとして扱う
        assert_eq!(parse_card_date("2026-11-30T23:00:00"), Some(NOV_30));
        assert_eq!(parse_card_date(" 2026-11-30 "), Some(NOV_30));
        // 時差が読めなければ、文字の中の日付として読む
        assert_eq!(parse_card_date("2026-11-30T09:00:00+24:00"), Some(NOV_30));
    }

    #[test]
    fn reads_sitemap_lastmod() {
        assert_eq!(parse_lastmod("2026-11-30"), Some(NOV_30));
        assert_eq!(parse_lastmod("2026-11-30T09:00:00+09:00"), Some(NOV_30));
        assert_eq!(
            parse_lastmod("2026-11-30T09:30+09:00"),
            Some(NOV_30 + 1_800_000)
        );
        // ミリ秒まで読み、より細かい桁は切り捨てる
        assert_eq!(
            parse_lastmod("2026-11-30T12:34:56.789Z"),
            Some(NOV_30 + 45_296_789)
        );
        assert_eq!(
            parse_lastmod("2026-11-30T12:34:56.7899999Z"),
            Some(NOV_30 + 45_296_789)
        );
        assert_eq!(
            parse_lastmod("2026-11-30T12:34:56.5Z"),
            Some(NOV_30 + 45_296_500)
        );
        // 時差のない時刻は UTC とみなす
        assert_eq!(
            parse_lastmod("2026-11-30T23:00:00"),
            Some(NOV_30 + 23 * 3_600_000)
        );
        assert_eq!(parse_lastmod(" 2026-11-30 "), Some(NOV_30));
        // 年だけ・年と月だけ・読めないものは読まない
        assert_eq!(parse_lastmod("2026"), None);
        assert_eq!(parse_lastmod("2026-11"), None);
        assert_eq!(parse_lastmod("2026-11-30T12:34:56.Z"), None);
        assert_eq!(parse_lastmod("2026-11-30T09:00:00+24:00"), None);
        assert_eq!(parse_lastmod("昨日"), None);
    }

    #[test]
    fn finds_dates_in_text() {
        assert_eq!(parse_card_date("公開：2026年11月30日 12時"), Some(NOV_30));
        assert_eq!(parse_card_date("2026/11/30 更新"), Some(NOV_30));
        assert_eq!(parse_card_date("2026.11.30"), Some(NOV_30));
        assert_eq!(
            parse_card_date("Posted Nov 30, 2026 by someone"),
            Some(NOV_30)
        );
        assert_eq!(parse_card_date("November 30, 2026"), Some(NOV_30));
        assert_eq!(parse_card_date("30 Nov 2026"), Some(NOV_30));
        assert_eq!(parse_card_date("Sept 1, 2026"), Some(NOV_30 - 90 * DAY));
        // 先に書かれた日付を使う
        assert_eq!(
            parse_card_date("2026-11-29 / updated Nov 30, 2026"),
            Some(NOV_30 - DAY)
        );
        assert_eq!(
            parse_card_date("3 min read · 2026-11-29 · 3 Dec 2026"),
            Some(NOV_30 - DAY)
        );
        assert_eq!(
            parse_card_date("Nov 2026-11-29 Nov 30, 2026"),
            Some(NOV_30 - DAY)
        );
        // 記号に挟まれた日付、序数、1 桁の月日、閏日
        for text in [
            "Nov 30, 2026.",
            "(Nov 30, 2026)",
            "Published:Nov 30, 2026",
            "November 30th, 2026",
            "30 November 2026",
        ] {
            assert_eq!(parse_card_date(text), Some(NOV_30), "{text}");
        }
        assert_eq!(parse_card_date("2026/1/5"), parse_card_date("2026-01-05"));
        // 記号でつながる数と月と年は、日付として読まない
        for text in [
            "Issue 12 · Nov 2026",
            "♡ 5 | Dec 2026",
            "10:30 Dec 2026",
            "30-Nov-2026",
        ] {
            assert_eq!(parse_card_date(text), None, "{text}");
        }
        assert_eq!(parse_card_date("2028-02-29"), Some(NOV_30 + 456 * DAY));
    }

    #[test]
    fn ignores_things_that_are_not_dates() {
        for text in [
            "",
            "2026-13-01",
            "2026-02-29",
            "12026-11-30",
            "2026-11-300",
            "Nov 31, 2026",
            "Nova 30, 2026",
            "Version 2026.1.2.3",
            "May the force",
            "1969-12-31",
            "２０２６年１１月３０日",
        ] {
            assert_eq!(parse_card_date(text), None, "{text}");
        }
    }
}
