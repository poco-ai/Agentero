//! Academic metadata/identifier/metrics API abstraction layer.
//!
//! This module unifies external scholarly HTTP services (Semantic Scholar,
//! Crossref, arXiv, OpenAlex, Unpaywall, Zotero Recognizer, EasyScholar, and
//! the Translator Runtime) behind a small set of capability-based traits.
//!
//! It intentionally depends only on `crate::core` so that `features/import`,
//! `features/refs`, `features/recommend`, and other domains can all use it
//! without creating feature-to-feature cycles.

pub mod client;
pub mod identifiers;
pub mod references;
pub mod scoring;
pub mod search;
pub mod sources;
pub mod traits;
pub mod urls;

use bitflags::bitflags;
use serde::{Deserialize, Serialize};

use crate::error::AppError;

/// A normalized query handed to an [`AcademicApi`](traits::AcademicApi) source.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ApiQuery {
    Title(String),
    Doi(String),
    ArxivId(String),
    Url(String),
    Isbn(String),
    Pmid(String),
}

impl ApiQuery {
    /// Human-readable query kind, useful for logs and error messages.
    pub fn kind(&self) -> &'static str {
        match self {
            Self::Title(_) => "title",
            Self::Doi(_) => "doi",
            Self::ArxivId(_) => "arxiv",
            Self::Url(_) => "url",
            Self::Isbn(_) => "isbn",
            Self::Pmid(_) => "pmid",
        }
    }
}

/// Ordering applied to multi-source literature discovery queries.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SearchSort {
    /// Blend query relevance, multi-source consensus (RRF), and impact.
    #[default]
    Relevance,
    /// Order by citation count descending (with relevance as tie-breaker).
    Citations,
    /// Order by publication date/year descending (newest first).
    Date,
}

impl SearchSort {
    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "" | "relevance" => Ok(Self::Relevance),
            "citations" | "cited" | "cited_by_count" => Ok(Self::Citations),
            "date" | "recent" | "newest" | "year" => Ok(Self::Date),
            other => Err(format!(
                "unknown sort: {other} (expected relevance, citations, or date)"
            )),
        }
    }
}

/// Inclusive publication-year filter parsed from `YYYY`, `YYYY-YYYY`, `YYYY-`,
/// or `-YYYY`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct YearRange {
    pub from: Option<i32>,
    pub to: Option<i32>,
}

impl YearRange {
    pub fn is_empty(&self) -> bool {
        self.from.is_none() && self.to.is_none()
    }

    pub fn parse(raw: &str) -> Result<Self, String> {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Ok(Self::default());
        }
        let parse_year = |s: &str| -> Result<i32, String> {
            let y: i32 = s
                .trim()
                .parse()
                .map_err(|_| format!("invalid year '{s}' (expected 4-digit year)"))?;
            if !(1800..=2100).contains(&y) {
                return Err(format!("year {y} out of supported range 1800..=2100"));
            }
            Ok(y)
        };
        if let Some((left, right)) = trimmed.split_once('-') {
            let from = (!left.trim().is_empty())
                .then(|| parse_year(left))
                .transpose()?;
            let to = (!right.trim().is_empty())
                .then(|| parse_year(right))
                .transpose()?;
            if from.is_none() && to.is_none() {
                return Err("year filter cannot be bare '-'".to_string());
            }
            if let (Some(f), Some(t)) = (from, to) {
                if f > t {
                    return Err(format!("invalid year range: start {f} is after end {t}"));
                }
            }
            Ok(Self { from, to })
        } else {
            let y = parse_year(trimmed)?;
            Ok(Self {
                from: Some(y),
                to: Some(y),
            })
        }
    }

    /// True when `year` satisfies the bounds. When a bound is active, papers
    /// with no known publication year are excluded.
    pub fn matches(&self, year: Option<i32>) -> bool {
        if self.is_empty() {
            return true;
        }
        let Some(y) = year else {
            return false;
        };
        if let Some(from) = self.from {
            if y < from {
                return false;
            }
        }
        if let Some(to) = self.to {
            if y > to {
                return false;
            }
        }
        true
    }
}

/// Structured query options for literature discovery (`paper search` and
/// `scholar_api::search`).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SearchQuery {
    pub query: String,
    pub limit: usize,
    pub year: YearRange,
    pub sort: SearchSort,
    pub open_access: bool,
    pub min_citations: Option<u64>,
    pub venue: Option<String>,
    pub author: Option<String>,
}

impl SearchQuery {
    pub fn new(query: impl Into<String>, limit: usize) -> Self {
        Self {
            query: query.into(),
            limit: limit.clamp(1, 50),
            ..Self::default()
        }
    }

    /// Normalized per-source fetch limit (bounded to 5..=50 so multi-source
    /// fusion has enough candidates to deduplicate and filter cleanly).
    pub fn per_source_limit(&self) -> usize {
        let base = self.limit.max(5);
        if !self.year.is_empty()
            || self.open_access
            || self.min_citations.is_some()
            || self.venue.is_some()
            || self.author.is_some()
        {
            base.saturating_mul(2).clamp(10, 50)
        } else {
            base.clamp(10, 50)
        }
    }
}

/// External identifiers returned or consumed by academic sources.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PaperIdentifiers {
    pub doi: Option<String>,
    pub arxiv_id: Option<String>,
    pub isbn: Option<String>,
    pub pmid: Option<String>,
}

/// URLs associated with a paper.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PaperUrls {
    pub pdf: Option<String>,
    pub html: Option<String>,
    pub landing: Option<String>,
}

/// A unified paper candidate produced by any [`AcademicApi`](traits::AcademicApi)
/// source. It intentionally does **not** contain storage-level fields such as
/// `status` or `added_at`; those belong to
/// [`PaperRecord`](crate::features::catalog::papers::PaperRecord).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiPaper {
    pub identifiers: PaperIdentifiers,
    pub title: String,
    pub authors: Vec<String>,
    pub year: Option<i32>,
    pub date: Option<String>,
    pub venue: Option<String>,
    pub volume: Option<String>,
    pub issue: Option<String>,
    pub pages: Option<String>,
    pub publisher: Option<String>,
    #[serde(rename = "abstract")]
    pub abstract_text: Option<String>,
    pub urls: PaperUrls,
    pub citation_count: Option<i64>,
    pub language: Option<String>,
    pub source: &'static str,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw: Option<String>,
}

bitflags! {
    /// Capabilities advertised by an [`AcademicApi`](traits::AcademicApi) source.
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub struct ApiCapability: u32 {
        /// Free-form title or keyword search.
        const SEARCH_BY_TITLE = 1 << 0;
        /// Metadata lookup by DOI.
        const FETCH_BY_DOI = 1 << 1;
        /// Metadata lookup by arXiv id.
        const FETCH_BY_ARXIV = 1 << 2;
        /// Metadata lookup by ISBN.
        const FETCH_BY_ISBN = 1 << 3;
        /// Metadata lookup by PMID.
        const FETCH_BY_PMID = 1 << 4;
        /// Metadata lookup by arbitrary URL.
        const FETCH_BY_URL = 1 << 5;
        /// Can return an abstract.
        const PROVIDE_ABSTRACT = 1 << 6;
        /// Can return a paper-level citation count.
        const PROVIDE_CITATION_COUNT = 1 << 7;
        /// Can return venue/publication information.
        const PROVIDE_VENUE = 1 << 8;
        /// Can fetch outgoing references for a paper.
        const FETCH_REFERENCES = 1 << 9;
    }
}

/// Errors that can occur inside the `scholar_api` layer.
#[derive(Debug, Clone, thiserror::Error)]
pub enum ApiError {
    #[error("network: {0}")]
    Network(String),
    #[error("parse: {0}")]
    Parse(String),
    #[error("not found")]
    NotFound,
    #[error("rate limited")]
    RateLimited,
    #[error("unsupported query: {0:?}")]
    UnsupportedQuery(ApiQuery),
    #[error("cancelled")]
    Cancelled,
    /// Upstream answered, but the service cannot handle the request right now.
    /// `code` is a provider or CDN code parsed from the body (Cloudflare 1102
    /// is the worker resource-limit page that arrives as HTTP 503).
    #[error("{0}")]
    Unavailable(HttpUnavailable),
    #[error("other: {0}")]
    Other(String),
}

/// HTTP failure that is not a transport error. Display is the diagnosable
/// status line; `detail` keeps a short body snippet for logs.
#[derive(Debug, Clone)]
pub struct HttpUnavailable {
    pub status: u16,
    pub code: Option<u16>,
    pub detail: String,
}

impl std::fmt::Display for HttpUnavailable {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "HTTP {}", self.status)?;
        if self.status == 503 {
            write!(f, " Service Unavailable")?;
        }
        if let Some(code) = self.code {
            write!(f, ", error code: {code}")?;
        }
        Ok(())
    }
}

impl From<ApiError> for AppError {
    fn from(value: ApiError) -> Self {
        match value {
            // Stable wire code so callers (e.g. PDF recognize) can branch on
            // arXiv / Crossref 429 without string-matching Display text.
            ApiError::RateLimited => AppError::domain("rate_limited", "rate limited"),
            ApiError::Cancelled => AppError::domain("cancelled", "cancelled"),
            ApiError::NotFound => AppError::domain("not_found", "not found"),
            ApiError::Network(message) => {
                AppError::domain("service_unavailable", format!("network: {message}"))
            }
            ApiError::Unavailable(err) => AppError::domain("service_unavailable", err.to_string()),
            other => AppError::message(other.to_string()),
        }
    }
}

/// ISSN-style identifiers for a venue/source.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VenueIdentifiers {
    pub issn: Vec<String>,
    pub issn_l: Option<String>,
}

/// A single categorical rank/grade for a venue, e.g. SCI Q1 or CCF-A.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VenueRank {
    pub system: String,
    pub value: String,
    pub category: Option<String>,
}

/// Quantitative and qualitative metrics for a journal or conference.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VenueMetrics {
    pub venue_name: String,
    pub identifiers: VenueIdentifiers,
    pub impact_factor: Option<f64>,
    pub impact_factor_5yr: Option<f64>,
    pub jci: Option<f64>,
    pub h_index: Option<i64>,
    pub i10_index: Option<i64>,
    pub two_year_mean_citedness: Option<f64>,
    pub total_works: Option<i64>,
    pub total_citations: Option<i64>,
    pub ranks: Vec<VenueRank>,
    pub source: &'static str,
    pub source_detail: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_year_ranges_and_matches_bounds() {
        let single = YearRange::parse("2024").unwrap();
        assert!(single.matches(Some(2024)));
        assert!(!single.matches(Some(2023)));
        assert!(!single.matches(None));

        let span = YearRange::parse("2022-2025").unwrap();
        assert!(span.matches(Some(2022)));
        assert!(span.matches(Some(2025)));
        assert!(!span.matches(Some(2021)));
        assert!(!span.matches(Some(2026)));

        let open_end = YearRange::parse("2024-").unwrap();
        assert!(open_end.matches(Some(2026)));
        assert!(!open_end.matches(Some(2023)));

        let open_start = YearRange::parse("-2020").unwrap();
        assert!(open_start.matches(Some(2019)));
        assert!(!open_start.matches(Some(2021)));

        assert!(YearRange::parse("2025-2020").is_err());
        assert!(YearRange::parse("-").is_err());
        assert!(YearRange::parse("abc").is_err());
    }

    #[test]
    fn parses_search_sort_variants() {
        assert_eq!(SearchSort::parse("").unwrap(), SearchSort::Relevance);
        assert_eq!(
            SearchSort::parse("relevance").unwrap(),
            SearchSort::Relevance
        );
        assert_eq!(
            SearchSort::parse("citations").unwrap(),
            SearchSort::Citations
        );
        assert_eq!(SearchSort::parse("date").unwrap(), SearchSort::Date);
        assert!(SearchSort::parse("popularity").is_err());
    }
}
