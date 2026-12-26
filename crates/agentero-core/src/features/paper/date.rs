//! Publication date value object: parsing, calendar validation, precision
//! ordering, and canonical `YYYY` / `YYYY-MM` / `YYYY-MM-DD` formatting.
//!
//! Shared across scholarly API sources, import mappers, Zotero migration,
//! catalog persistence, and citation export so every boundary enforces the
//! same date contract instead of maintaining ad-hoc string slicers.

use std::fmt;

use chrono::NaiveDate;

/// Earliest accepted publication year.
pub const MIN_YEAR: i32 = 1000;
/// Latest accepted publication year.
pub const MAX_YEAR: i32 = 2100;

/// Precision carried by a [`PublicationDate`], ordered from coarsest to finest.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum DatePrecision {
    Year = 1,
    Month = 2,
    Day = 3,
}

/// Validated publication date at the precision its source provided.
///
/// Invariants guaranteed on construction:
/// - `year` lies in [`MIN_YEAR`..=`MAX_YEAR`].
/// - `month`, when present, lies in `1..=12`.
/// - `day`, when present, requires `month` and forms a valid calendar date.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PublicationDate {
    year: i32,
    month: Option<u32>,
    day: Option<u32>,
}

impl PublicationDate {
    /// Strict constructor: rejects out-of-range components, a day without a
    /// month, or impossible calendar dates such as `2024-02-30`.
    pub fn new(year: i32, month: Option<u32>, day: Option<u32>) -> Option<Self> {
        if !(MIN_YEAR..=MAX_YEAR).contains(&year) {
            return None;
        }
        match (month, day) {
            (None, Some(_)) => None,
            (Some(m), None) => (1..=12).contains(&m).then_some(Self {
                year,
                month: Some(m),
                day: None,
            }),
            (Some(m), Some(d)) => {
                NaiveDate::from_ymd_opt(year, m, d)?;
                Some(Self {
                    year,
                    month: Some(m),
                    day: Some(d),
                })
            }
            (None, None) => Some(Self {
                year,
                month: None,
                day: None,
            }),
        }
    }

    /// Construct a year-only publication date when `year` is in range.
    pub fn from_year(year: i32) -> Option<Self> {
        Self::new(year, None, None)
    }

    /// Construct from structured API parts (such as Crossref `date-parts` or
    /// PubMed `<PubDate>`), keeping only valid leading precision levels.
    pub fn from_parts(year: i32, month: Option<u32>, day: Option<u32>) -> Option<Self> {
        if !(MIN_YEAR..=MAX_YEAR).contains(&year) {
            return None;
        }
        let month = month.filter(|m| (1..=12).contains(m));
        let day =
            month.and_then(|m| day.filter(|&d| NaiveDate::from_ymd_opt(year, m, d).is_some()));
        Some(Self { year, month, day })
    }

    /// Parse a publication date string into a validated [`PublicationDate`].
    ///
    /// Supports:
    /// - ISO / separated year-first dates and timestamps (`2017`, `2017-06`,
    ///   `2017/6/2`, `2017-06-12T00:00:00Z`)
    /// - Compact 8-digit ISO basic dates (`20160612`)
    /// - Month-first and unambiguous day/month year-last dates (`06/2016`,
    ///   `16/03/2020`, `03/16/2020`; ambiguous `06/12/2016` keeps the year
    ///   without guessing month/day order)
    /// - English named months (`16 March 2020`, `March 16, 2020`, `June 2016`,
    ///   `7 Dec 2020, 4:40 p.m.`, `1987 Jan-Feb`, `June 12-15, 2016`)
    /// - CJK dates (`2016年6月`, `2016年6月12日`)
    /// - Lenient prose fallback (`Spring 2017`) using the first standalone
    ///   4-digit year in [`MIN_YEAR`..=`MAX_YEAR`]
    ///
    /// Explicitly malformed calendar dates (such as `2024-13`, `2024-02-30`,
    /// `13/2016`, `31 Feb 2020`, `2016年13月`) return `None`.
    pub fn parse(raw: &str) -> Option<Self> {
        let text = raw.trim();
        if text.is_empty() {
            return None;
        }
        let chars: Vec<char> = text.chars().collect();
        for outcome in [
            parse_cjk(&chars),
            parse_compact_iso(&chars),
            parse_named_month(&chars),
            parse_numeric_or_year(&chars),
        ] {
            match outcome {
                MatchOutcome::Valid(date) => return Some(date),
                MatchOutcome::Invalid => return None,
                MatchOutcome::NoMatch => {}
            }
        }
        None
    }

    /// Parse a month number (`1`–`12`) or English month name/abbreviation
    /// (`Jan`, `January`, `Sept.`, …). Exact token match to avoid false hits
    /// on prose words like `"Marine"` or `"Novel"`.
    pub fn parse_month_name(raw: &str) -> Option<u32> {
        let trimmed = raw.trim();
        if let Ok(value) = trimmed.parse::<u32>() {
            return (1..=12).contains(&value).then_some(value);
        }
        parse_month_word(trimmed)
    }

    /// Resolve a [`PublicationDate`] from an optional `date` string and
    /// fallback `year`, preferring the parsed `date` when valid.
    pub fn from_fields(date: Option<&str>, year: Option<i32>) -> Option<Self> {
        date.and_then(Self::parse)
            .or_else(|| year.and_then(Self::from_year))
    }

    /// Normalize a raw source date string into `(date, year)`:
    /// - blank/missing → `(None, None)`
    /// - parseable → `(Some(canonical), Some(year))`
    /// - unparseable prose (e.g. `"in press"`) → `(Some(trimmed), None)`
    pub fn normalize_raw(raw: Option<&str>) -> (Option<String>, Option<i32>) {
        let Some(trimmed) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
            return (None, None);
        };
        match Self::parse(trimmed) {
            Some(parsed) => (Some(parsed.canonical()), Some(parsed.year())),
            None => (Some(trimmed.to_string()), None),
        }
    }

    /// Normalize a `(date, year)` pair from a source that may supply either or
    /// both fields, preserving `None` for `date` when the source supplied only
    /// `year` and no date string.
    pub fn normalize_pair(
        raw_date: Option<&str>,
        raw_year: Option<i32>,
    ) -> (Option<String>, Option<i32>) {
        let trimmed_date = raw_date.map(str::trim).filter(|s| !s.is_empty());
        if let Some(d) = trimmed_date {
            if let Some(parsed) = Self::parse(d) {
                return (Some(parsed.canonical()), Some(parsed.year()));
            }
            return (
                Some(d.to_string()),
                raw_year.filter(|y| (MIN_YEAR..=MAX_YEAR).contains(y)),
            );
        }
        (None, raw_year.filter(|y| (MIN_YEAR..=MAX_YEAR).contains(y)))
    }

    pub fn year(self) -> i32 {
        self.year
    }

    pub fn month(self) -> Option<u32> {
        self.month
    }

    pub fn day(self) -> Option<u32> {
        self.day
    }

    pub fn precision(self) -> DatePrecision {
        match (self.month, self.day) {
            (Some(_), Some(_)) => DatePrecision::Day,
            (Some(_), None) => DatePrecision::Month,
            _ => DatePrecision::Year,
        }
    }

    /// Zero-padded `YYYY` / `YYYY-MM` / `YYYY-MM-DD`.
    pub fn canonical(self) -> String {
        self.to_string()
    }
}

impl fmt::Display for PublicationDate {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match (self.month, self.day) {
            (Some(month), Some(day)) => write!(f, "{:04}-{:02}-{:02}", self.year, month, day),
            (Some(month), None) => write!(f, "{:04}-{:02}", self.year, month),
            _ => write!(f, "{:04}", self.year),
        }
    }
}

enum MatchOutcome {
    Valid(PublicationDate),
    Invalid,
    NoMatch,
}

fn outcome_from_option(parsed: Option<PublicationDate>) -> MatchOutcome {
    match parsed {
        Some(d) => MatchOutcome::Valid(d),
        None => MatchOutcome::Invalid,
    }
}

fn parse_digits_u32(chars: &[char]) -> Option<u32> {
    let mut value = 0u32;
    for &c in chars {
        let d = c.to_digit(10)?;
        value = value.checked_mul(10)?.checked_add(d)?;
    }
    Some(value)
}

fn parse_year_digits(chars: &[char]) -> Option<i32> {
    if chars.len() != 4 {
        return None;
    }
    let year = parse_digits_u32(chars)? as i32;
    (MIN_YEAR..=MAX_YEAR).contains(&year).then_some(year)
}

fn parse_month_word(raw: &str) -> Option<u32> {
    let trimmed = raw.trim().trim_end_matches('.');
    if trimmed.is_empty() || !trimmed.bytes().all(|b| b.is_ascii_alphabetic()) {
        return None;
    }
    Some(match trimmed.to_ascii_lowercase().as_str() {
        "jan" | "january" => 1,
        "feb" | "february" => 2,
        "mar" | "march" => 3,
        "apr" | "april" => 4,
        "may" => 5,
        "jun" | "june" => 6,
        "jul" | "july" => 7,
        "aug" | "august" => 8,
        "sep" | "sept" | "september" => 9,
        "oct" | "october" => 10,
        "nov" | "november" => 11,
        "dec" | "december" => 12,
        _ => return None,
    })
}

/// CJK dates: `YYYY年`, `YYYY年M月`, `YYYY年M月D日`, `YYYY年M月D号`.
fn parse_cjk(chars: &[char]) -> MatchOutcome {
    for (idx, &ch) in chars.iter().enumerate() {
        if ch != '年' {
            continue;
        }
        let mut y_end = idx;
        while y_end > 0 && chars[y_end - 1].is_whitespace() {
            y_end -= 1;
        }
        let mut y_start = y_end;
        while y_start > 0 && chars[y_start - 1].is_ascii_digit() {
            y_start -= 1;
        }
        let Some(year) = parse_year_digits(&chars[y_start..y_end]) else {
            continue;
        };

        let mut pos = idx + 1;
        while pos < chars.len() && chars[pos].is_whitespace() {
            pos += 1;
        }
        let m_start = pos;
        while pos < chars.len() && chars[pos].is_ascii_digit() {
            pos += 1;
        }
        let m_end = pos;
        while pos < chars.len() && chars[pos].is_whitespace() {
            pos += 1;
        }
        if m_end > m_start && chars.get(pos) == Some(&'月') {
            let Some(month) = parse_digits_u32(&chars[m_start..m_end]) else {
                return MatchOutcome::Invalid;
            };
            if !(1..=12).contains(&month) {
                return MatchOutcome::Invalid;
            }
            pos += 1;
            while pos < chars.len() && chars[pos].is_whitespace() {
                pos += 1;
            }
            let d_start = pos;
            while pos < chars.len() && chars[pos].is_ascii_digit() {
                pos += 1;
            }
            let d_end = pos;
            while pos < chars.len() && chars[pos].is_whitespace() {
                pos += 1;
            }
            if d_end > d_start && matches!(chars.get(pos), Some('日' | '号')) {
                let Some(day) = parse_digits_u32(&chars[d_start..d_end]) else {
                    return MatchOutcome::Invalid;
                };
                return outcome_from_option(PublicationDate::new(year, Some(month), Some(day)));
            }
            return outcome_from_option(PublicationDate::new(year, Some(month), None));
        }

        return outcome_from_option(PublicationDate::from_year(year));
    }
    MatchOutcome::NoMatch
}

/// Compact 8-digit ISO basic date (`YYYYMMDD`, optionally followed by `T…` or
/// whitespace). Strict calendar check prevents misreading `DDMMYYYY`/`MMDDYYYY`
/// (where digits 4..6 are `19` or `20`) or arbitrary long integers.
fn parse_compact_iso(chars: &[char]) -> MatchOutcome {
    if chars.len() < 8 || !chars[..8].iter().all(char::is_ascii_digit) {
        return MatchOutcome::NoMatch;
    }
    if let Some(&next) = chars.get(8) {
        if next.is_ascii_digit() || (!next.is_whitespace() && !matches!(next, 'T' | 't')) {
            return MatchOutcome::NoMatch;
        }
    }
    let Some(year) = parse_year_digits(&chars[..4]) else {
        return MatchOutcome::NoMatch;
    };
    let (Some(month), Some(day)) = (
        parse_digits_u32(&chars[4..6]),
        parse_digits_u32(&chars[6..8]),
    ) else {
        return MatchOutcome::NoMatch;
    };
    match PublicationDate::new(year, Some(month), Some(day)) {
        Some(date) => MatchOutcome::Valid(date),
        None => MatchOutcome::NoMatch,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DateToken {
    Year(i32),
    SmallNum(u32),
    Month(u32),
    DayRange,
    MonthRange,
    RangeSep,
    Comma,
    Other,
}

fn is_ordinal_suffix(a: char, b: char) -> bool {
    matches!(
        (a.to_ascii_lowercase(), b.to_ascii_lowercase()),
        ('s', 't') | ('n', 'd') | ('r', 'd') | ('t', 'h')
    )
}

fn tokenize_named_date(chars: &[char]) -> Vec<DateToken> {
    let mut tokens = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        if ch.is_whitespace() {
            i += 1;
            continue;
        }
        if ch == ',' {
            tokens.push(DateToken::Comma);
            i += 1;
            continue;
        }
        if matches!(ch, '-' | '–' | '—' | '/') {
            tokens.push(DateToken::RangeSep);
            i += 1;
            continue;
        }
        if ch.is_ascii_digit() {
            let start = i;
            while i < chars.len() && chars[i].is_ascii_digit() {
                i += 1;
            }
            let len = i - start;

            // Clock time such as `4:40` or `14:30:00`: consume whole run as `Other`
            // so hour/minute fields never masquerade as a day or month.
            if chars.get(i) == Some(&':') && chars.get(i + 1).is_some_and(char::is_ascii_digit) {
                while i < chars.len()
                    && (chars[i].is_ascii_digit() || matches!(chars[i], ':' | '.'))
                {
                    i += 1;
                }
                tokens.push(DateToken::Other);
                continue;
            }

            // English ordinal day (`1st`, `2nd`, `3rd`, `16th`).
            if len <= 2
                && i + 1 < chars.len()
                && is_ordinal_suffix(chars[i], chars[i + 1])
                && !chars.get(i + 2).is_some_and(char::is_ascii_alphabetic)
            {
                if let Some(n) = parse_digits_u32(&chars[start..i]) {
                    tokens.push(DateToken::SmallNum(n));
                } else {
                    tokens.push(DateToken::Other);
                }
                i += 2;
                continue;
            }

            // Digits attached to letters (e.g. `5pm`, `2020a`): not a standalone date part.
            if chars.get(i).is_some_and(char::is_ascii_alphabetic) {
                while i < chars.len() && chars[i].is_ascii_alphanumeric() {
                    i += 1;
                }
                tokens.push(DateToken::Other);
                continue;
            }

            if len == 4 {
                if let Some(year) = parse_year_digits(&chars[start..i]) {
                    tokens.push(DateToken::Year(year));
                } else {
                    tokens.push(DateToken::Other);
                }
            } else if len <= 2 {
                if let Some(n) = parse_digits_u32(&chars[start..i]) {
                    tokens.push(DateToken::SmallNum(n));
                    // Optional European ordinal dot after day (`16. March 2020`).
                    if chars.get(i) == Some(&'.')
                        && !chars.get(i + 1).is_some_and(char::is_ascii_digit)
                    {
                        i += 1;
                    }
                } else {
                    tokens.push(DateToken::Other);
                }
            } else {
                tokens.push(DateToken::Other);
            }
            continue;
        }
        if ch.is_ascii_alphabetic() {
            let start = i;
            while i < chars.len() && chars[i].is_ascii_alphabetic() {
                i += 1;
            }
            let word: String = chars[start..i].iter().collect();
            // Dotted abbreviations like `p.m.` or `a.m.` stay `Other`.
            if chars.get(i) == Some(&'.') && chars.get(i + 1).is_some_and(char::is_ascii_alphabetic)
            {
                while i < chars.len() && (chars[i].is_ascii_alphabetic() || chars[i] == '.') {
                    i += 1;
                }
                tokens.push(DateToken::Other);
                continue;
            }
            if chars.get(i) == Some(&'.') {
                i += 1;
            }
            if let Some(month) = parse_month_word(&word) {
                tokens.push(DateToken::Month(month));
            } else {
                tokens.push(DateToken::Other);
            }
            continue;
        }
        tokens.push(DateToken::Other);
        i += 1;
    }
    tokens
}

fn parse_named_month(chars: &[char]) -> MatchOutcome {
    let raw_tokens = tokenize_named_date(chars);
    if !raw_tokens.iter().any(|t| matches!(t, DateToken::Month(_))) {
        return MatchOutcome::NoMatch;
    }

    // Collapse `Month-Month` and `Day-Day` ranges; drop bare date-part dashes
    // (such as `16-Mar-2020` or `Jun-2016`).
    let mut tokens = Vec::with_capacity(raw_tokens.len());
    let mut i = 0;
    while i < raw_tokens.len() {
        match raw_tokens.get(i..i + 3) {
            Some([DateToken::Month(_), DateToken::RangeSep, DateToken::Month(_)]) => {
                tokens.push(DateToken::MonthRange);
                i += 3;
                continue;
            }
            Some([DateToken::SmallNum(_), DateToken::RangeSep, DateToken::SmallNum(_)]) => {
                tokens.push(DateToken::DayRange);
                i += 3;
                continue;
            }
            _ => {}
        }
        if raw_tokens[i] != DateToken::RangeSep {
            tokens.push(raw_tokens[i]);
        }
        i += 1;
    }

    // 1. Full day-precision patterns (keep `Comma` between Day and Month
    // disallowed so `"Vol 3, March 2020"` does not read `3` as a day).
    for idx in 0..tokens.len() {
        match tokens.get(idx..idx + 4) {
            Some(
                [DateToken::SmallNum(d), DateToken::Month(m), DateToken::Comma, DateToken::Year(y)],
            )
            | Some(
                [DateToken::Month(m), DateToken::SmallNum(d), DateToken::Comma, DateToken::Year(y)],
            )
            | Some(
                [DateToken::Year(y), DateToken::Comma, DateToken::Month(m), DateToken::SmallNum(d)],
            ) => {
                return outcome_from_option(PublicationDate::new(*y, Some(*m), Some(*d)));
            }
            _ => {}
        }
        match tokens.get(idx..idx + 3) {
            Some([DateToken::SmallNum(d), DateToken::Month(m), DateToken::Year(y)])
            | Some([DateToken::Month(m), DateToken::SmallNum(d), DateToken::Year(y)])
            | Some([DateToken::Year(y), DateToken::Month(m), DateToken::SmallNum(d)]) => {
                return outcome_from_option(PublicationDate::new(*y, Some(*m), Some(*d)));
            }
            _ => {}
        }
    }

    // 2. Conference day-range patterns (`June 12-15, 2016`, `12-15 June 2016`).
    for idx in 0..tokens.len() {
        match tokens.get(idx..idx + 4) {
            Some(
                [DateToken::DayRange, DateToken::Month(m), DateToken::Comma, DateToken::Year(y)],
            )
            | Some(
                [DateToken::Month(m), DateToken::DayRange, DateToken::Comma, DateToken::Year(y)],
            )
            | Some(
                [DateToken::Year(y), DateToken::Comma, DateToken::Month(m), DateToken::DayRange],
            ) => {
                return outcome_from_option(PublicationDate::new(*y, Some(*m), None));
            }
            _ => {}
        }
        match tokens.get(idx..idx + 3) {
            Some([DateToken::DayRange, DateToken::Month(m), DateToken::Year(y)])
            | Some([DateToken::Month(m), DateToken::DayRange, DateToken::Year(y)])
            | Some([DateToken::Year(y), DateToken::Month(m), DateToken::DayRange]) => {
                return outcome_from_option(PublicationDate::new(*y, Some(*m), None));
            }
            _ => {}
        }
    }

    // 3. Month-precision patterns (`June 2016`, `2020 March`).
    for idx in 0..tokens.len() {
        match tokens.get(idx..idx + 3) {
            Some([DateToken::Month(m), DateToken::Comma, DateToken::Year(y)])
            | Some([DateToken::Year(y), DateToken::Comma, DateToken::Month(m)]) => {
                return outcome_from_option(PublicationDate::new(*y, Some(*m), None));
            }
            _ => {}
        }
        match tokens.get(idx..idx + 2) {
            Some([DateToken::Month(m), DateToken::Year(y)])
            | Some([DateToken::Year(y), DateToken::Month(m)]) => {
                return outcome_from_option(PublicationDate::new(*y, Some(*m), None));
            }
            _ => {}
        }
    }

    // 4. Month-range patterns (`1987 Jan-Feb`, `Jan-Feb 1987`): year only.
    for idx in 0..tokens.len() {
        match tokens.get(idx..idx + 3) {
            Some([DateToken::MonthRange, DateToken::Comma, DateToken::Year(y)])
            | Some([DateToken::Year(y), DateToken::Comma, DateToken::MonthRange]) => {
                return outcome_from_option(PublicationDate::from_year(*y));
            }
            _ => {}
        }
        match tokens.get(idx..idx + 2) {
            Some([DateToken::MonthRange, DateToken::Year(y)])
            | Some([DateToken::Year(y), DateToken::MonthRange]) => {
                return outcome_from_option(PublicationDate::from_year(*y));
            }
            _ => {}
        }
    }

    MatchOutcome::NoMatch
}

const YEAR_LAST_SEPARATORS: &[char] = &['/', '-', '.'];
const YEAR_FIRST_SEPARATORS: &[char] = &['-', '/', '.', ' '];

/// Scan a complete 1–2 digit date part right after a separator, rejecting clock
/// times (`04:40`) and numbers glued to words (`12th`, `5pm`) while allowing
/// ISO `T` timestamp suffixes on day components (`2017-06-12T00:00:00Z`).
fn read_trailing_part(
    chars: &[char],
    sep_idx: usize,
    expected_sep: Option<char>,
    allow_iso_t: bool,
) -> Option<(u32, char, usize)> {
    let &sep = chars.get(sep_idx)?;
    if let Some(expected) = expected_sep {
        if sep != expected {
            return None;
        }
    } else if !YEAR_FIRST_SEPARATORS.contains(&sep) {
        return None;
    }
    let start = sep_idx + 1;
    let mut end = start;
    while end < chars.len() && chars[end].is_ascii_digit() {
        end += 1;
    }
    let len = end - start;
    if len == 0 || len > 2 {
        return None;
    }
    if let Some(&after) = chars.get(end) {
        if after == ':' {
            return None;
        }
        if after.is_ascii_alphabetic() {
            let iso_t = allow_iso_t
                && matches!(after, 'T' | 't')
                && chars.get(end + 1).is_some_and(char::is_ascii_digit);
            if !iso_t {
                return None;
            }
        }
    }
    let value = parse_digits_u32(&chars[start..end])?;
    Some((value, sep, end))
}

/// Read a complete 1–2 digit component immediately before `sep_idx`.
fn read_preceding_part(chars: &[char], sep_idx: usize) -> Option<(u32, usize)> {
    let mut start = sep_idx;
    while start > 0 && chars[start - 1].is_ascii_digit() {
        start -= 1;
    }
    let len = sep_idx - start;
    if len == 0 || len > 2 {
        return None;
    }
    if start > 0 && chars[start - 1] == ':' {
        return None;
    }
    let value = parse_digits_u32(&chars[start..sep_idx])?;
    Some((value, start))
}

/// Check year-last numeric dates ending at `y_start`: `A<sep>B<sep>YYYY` and
/// `M<sep>YYYY`.
fn parse_year_last_before(chars: &[char], year: i32, y_start: usize) -> MatchOutcome {
    if y_start < 2 {
        return MatchOutcome::NoMatch;
    }
    let sep = chars[y_start - 1];
    if !YEAR_LAST_SEPARATORS.contains(&sep) {
        return MatchOutcome::NoMatch;
    }
    let Some((second, second_start)) = read_preceding_part(chars, y_start - 1) else {
        return MatchOutcome::NoMatch;
    };

    // Check for 3-part `A<sep>B<sep>YYYY`.
    if second_start >= 2 && chars[second_start - 1] == sep {
        if let Some((first, first_start)) = read_preceding_part(chars, second_start - 1) {
            let clean_left = first_start == 0
                || (!chars[first_start - 1].is_ascii_alphanumeric()
                    && chars[first_start - 1] != sep);
            if clean_left {
                if first == 0
                    || second == 0
                    || first > 31
                    || second > 31
                    || (first > 12 && second > 12)
                {
                    return MatchOutcome::Invalid;
                }
                if first > 12 {
                    return outcome_from_option(PublicationDate::new(
                        year,
                        Some(second),
                        Some(first),
                    ));
                }
                if second > 12 || first == second {
                    return outcome_from_option(PublicationDate::new(
                        year,
                        Some(first),
                        Some(second),
                    ));
                }
                // Both components are in `1..=12` and distinct (`06/12/2016`):
                // genuinely ambiguous between MM/DD and DD/MM, so keep the verified year.
                return outcome_from_option(PublicationDate::from_year(year));
            }
        }
    }

    // 2-part `M<sep>YYYY` (e.g. Crossref's `06/2016`).
    let clean_left = second_start == 0
        || (!chars[second_start - 1].is_ascii_alphanumeric() && chars[second_start - 1] != sep);
    if !clean_left {
        return MatchOutcome::NoMatch;
    }
    if !(1..=12).contains(&second) {
        return MatchOutcome::Invalid;
    }
    outcome_from_option(PublicationDate::new(year, Some(second), None))
}

/// Numeric separated dates (`YYYY-MM-DD`, `YYYY-MM`, `MM/YYYY`, `DD/MM/YYYY`)
/// and lenient standalone 4-digit year fallback (`Spring 2017`).
fn parse_numeric_or_year(chars: &[char]) -> MatchOutcome {
    let mut year_span = None;
    for i in 0..chars.len().saturating_sub(3) {
        if !chars[i..i + 4].iter().all(char::is_ascii_digit) {
            continue;
        }
        if i > 0 && chars[i - 1].is_ascii_digit() {
            continue;
        }
        if chars.get(i + 4).is_some_and(char::is_ascii_digit) {
            continue;
        }
        if let Some(year) = parse_year_digits(&chars[i..i + 4]) {
            year_span = Some((year, i, i + 4));
            break;
        }
    }
    let Some((year, y_start, y_end)) = year_span else {
        return MatchOutcome::NoMatch;
    };

    match parse_year_last_before(chars, year, y_start) {
        MatchOutcome::NoMatch => {}
        outcome => return outcome,
    }

    if let Some((month, sep, after_month)) = read_trailing_part(chars, y_end, None, false) {
        if !(1..=12).contains(&month) {
            return MatchOutcome::Invalid;
        }
        if let Some((day, _, _)) = read_trailing_part(chars, after_month, Some(sep), true) {
            return outcome_from_option(PublicationDate::new(year, Some(month), Some(day)));
        }
        return outcome_from_option(PublicationDate::new(year, Some(month), None));
    }

    outcome_from_option(PublicationDate::from_year(year))
}
