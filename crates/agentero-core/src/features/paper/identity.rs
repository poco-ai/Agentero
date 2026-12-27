//! One-level paper identity shared by local and remote listings.
//!
//! [`classify_dir`] sees a single directory (the candidate paper folder). It
//! does not walk children: nested PDF/TeX under `source/` stays in
//! [`super::capabilities::probe_paper_caps`], which skips `attachments/`.
//! A directory named `attachments` is not an identity marker.

use std::{fs, path::Path};
use url::Url;

use crate::features::paper::catalog::papers::{PaperKind, PaperRecord};
use crate::features::paper::catalog::sidecar::SIDECAR_FILE;
use crate::features::paper::import::slug_from_stem;
use crate::features::paper::scholar_api::identifiers::{
    doi_slug, regex_ads, regex_pmid, strip_arxiv_version,
};
pub use crate::features::paper::scholar_api::identifiers::{
    normalized_arxiv_id, normalized_doi, normalized_isbn, normalized_pmid, strong_identifiers_agree,
};
pub use crate::features::paper::scholar_api::scoring::{
    authors_compatible, same_normalized_title, title_similarity_key,
};

/// Notes file that marks a paper folder.
const NOTES_FILE: &str = "NOTES.md";

/// Paper-internal directories. They may hold arbitrary assets and never become
/// nested paper units themselves (`source/` is an arXiv e-print bucket).
const PAPER_INTERNAL_DIRS: &[&str] = &["source", "assets", "marks", "attachments", "translations"];

/// App-owned, rebuildable sidecars inside a paper's `source/` bucket. A bucket
/// holding only these has no user content.
const PAPER_SOURCE_ARTIFACTS: &[&str] = &[
    "agentero-cite.json",
    "agentero-figures.json",
    "agentero-source.json",
    "layout.json",
    "layout-index.json",
    "layout-translate.json",
    ".paper-md-revision",
    ".paper-md-assets.json",
];

/// One directory entry. `name` is the file name only, never a path.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ListedEntry {
    pub name: String,
    pub is_dir: bool,
}

/// Classification of one directory level (the paper folder itself).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PaperUnit {
    pub is_paper: bool,
    /// File name of the primary PDF at this level, if any.
    pub primary_pdf_name: Option<String>,
    pub has_tex: bool,
    pub has_paper_md: bool,
}

/// File name that marks a folder as a paper leaf: `NOTES.md` or the catalog sidecar.
///
/// Comparison is ASCII case-insensitive so a case-preserving volume
/// (`notes.md` on macOS or Windows) still matches `Path::join("NOTES.md").is_file()`.
/// Callers must apply it to files; a directory with the same name is not a paper.
pub fn is_paper_marker_file(name: &str) -> bool {
    name.eq_ignore_ascii_case(NOTES_FILE) || name.eq_ignore_ascii_case(SIDECAR_FILE)
}

/// Classify one directory listing. Local `read_dir` and a remote `list` with
/// the same names produce the same [`PaperUnit`].
pub fn classify_dir(entries: &[ListedEntry]) -> PaperUnit {
    let mut is_paper = false;
    let mut has_tex = false;
    let mut has_paper_md = false;
    let mut pdfs: Vec<&str> = Vec::new();

    for entry in entries {
        if entry.is_dir {
            continue;
        }
        if is_paper_marker_file(&entry.name) {
            is_paper = true;
        }
        if entry.name.eq_ignore_ascii_case("PAPER.md") {
            has_paper_md = true;
        }
        if file_ext_eq(&entry.name, "pdf") {
            pdfs.push(entry.name.as_str());
        } else if file_ext_eq(&entry.name, "tex") || file_ext_eq(&entry.name, "ltx") {
            has_tex = true;
        }
    }

    pdfs.sort_unstable();
    PaperUnit {
        is_paper,
        primary_pdf_name: pdfs.first().copied().map(str::to_string),
        has_tex,
        has_paper_md,
    }
}

/// Whether a `source/` entry is an app-owned sidecar rather than user content.
pub fn is_paper_source_artifact(name: &str) -> bool {
    PAPER_SOURCE_ARTIFACTS
        .iter()
        .any(|artifact| name.eq_ignore_ascii_case(artifact))
}

/// Whether `dir` is a paper folder rather than an organization folder holding
/// nested papers. Catalog rows are authoritative; callers check those first.
///
/// A paper needs its own marker (NOTES.md / metadata.json), a top-level PDF or
/// TeX, PAPER.md, or real content under `source/`. A folder whose direct child
/// directories are themselves papers is an organization folder even when it has
/// an index NOTES.md.
pub fn looks_like_paper_dir(dir: &Path) -> bool {
    looks_like_paper_dir_at(dir, 3)
}

fn looks_like_paper_dir_at(dir: &Path, depth: u8) -> bool {
    let Ok(entries) = fs::read_dir(dir) else {
        return false;
    };
    let mut listed = Vec::new();
    let mut child_dirs = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        let is_dir = file_type.is_dir();
        if is_dir && !is_paper_internal_dir(&name) {
            child_dirs.push(entry.path());
        }
        listed.push(ListedEntry { name, is_dir });
    }

    let unit = classify_dir(&listed);
    if unit.primary_pdf_name.is_some() || unit.has_tex || unit.has_paper_md {
        return true;
    }
    if depth > 0
        && child_dirs
            .iter()
            .any(|child| looks_like_paper_dir_at(child, depth - 1))
    {
        return false;
    }
    unit.is_paper || source_has_user_content(&dir.join("source"))
}

pub(crate) fn is_paper_internal_dir(name: &str) -> bool {
    name.starts_with('.')
        || PAPER_INTERNAL_DIRS
            .iter()
            .any(|internal| name.eq_ignore_ascii_case(internal))
}

/// A `source/` bucket with only rebuildable sidecars is not evidence of a paper.
fn source_has_user_content(source: &Path) -> bool {
    let Ok(entries) = fs::read_dir(source) else {
        return false;
    };
    entries.flatten().any(|entry| {
        let name = entry.file_name().to_string_lossy().into_owned();
        !name.starts_with('.') && !is_paper_source_artifact(&name)
    })
}

/// Extension of a file name, compared without treating `\` or `/` as separators.
fn file_ext_eq(name: &str, ext: &str) -> bool {
    let Some((stem, found)) = name.rsplit_once('.') else {
        return false;
    };
    !stem.is_empty() && found.eq_ignore_ascii_case(ext)
}

/// Canonical spelling of a web page URL, for URL-based dedupe of webpage
/// entries (which carry no DOI/arXiv/PMID).
///
/// The `url` crate already lowercases scheme and host and drops default ports.
/// Beyond that, a `#fragment`, a trailing slash, and marketing/tracking query
/// parameters (`utm_*`, `fbclid`, `gclid`) do not change which page a URL
/// points at, so they are normalized away. `http` and `https` stay distinct.
pub fn canonical_page_url(raw: &str) -> Option<String> {
    let mut url = Url::parse(raw.trim()).ok()?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return None;
    }
    url.set_fragment(None);
    let path = url.path().to_string();
    if path.len() > 1 && path.ends_with('/') {
        url.set_path(path.trim_end_matches('/'));
    }
    if url.query().is_some() {
        let kept: Vec<(String, String)> = url
            .query_pairs()
            .filter(|(key, _)| !is_tracking_query_param(key))
            .map(|(key, value)| (key.into_owned(), value.into_owned()))
            .collect();
        url.set_query(None);
        for (key, value) in &kept {
            url.query_pairs_mut().append_pair(key, value);
        }
    }
    Some(url.to_string())
}

/// Query parameters used for campaign/click attribution, never page identity.
fn is_tracking_query_param(key: &str) -> bool {
    matches!(key, "fbclid" | "gclid" | "mc_cid" | "mc_eid" | "ref_src") || key.starts_with("utm_")
}

/// True when `record` carries at least one globally unique single-work
/// identifier (`arxiv_id`, `doi`, or `pmid`). ISBN is deliberately excluded
/// because conference proceedings share one ISBN across many papers.
pub fn has_strong_work_identifier(record: &PaperRecord) -> bool {
    record
        .arxiv_id
        .as_deref()
        .and_then(normalized_arxiv_id)
        .is_some()
        || record.doi.as_deref().and_then(normalized_doi).is_some()
        || record.pmid.as_deref().and_then(normalized_pmid).is_some()
}

/// True when `record.id` itself corresponds to a globally unique single-work
/// identifier (arXiv ID, DOI slug, PMID, ADS bibcode, or an external catalog
/// registry ID), rather than a weak title/filename slug or shared ISBN.
pub fn has_canonical_work_id(record: &PaperRecord) -> bool {
    if record
        .arxiv_id
        .as_deref()
        .is_some_and(|id| strip_arxiv_version(id) == record.id || slug_from_stem(id) == record.id)
    {
        return true;
    }
    if record
        .doi
        .as_deref()
        .is_some_and(|doi| doi_slug(doi) == record.id)
    {
        return true;
    }
    if record
        .pmid
        .as_deref()
        .and_then(regex_pmid)
        .is_some_and(|pmid| record.id == pmid || record.id == format!("pmid-{pmid}"))
    {
        return true;
    }
    matches!(
        record.meta_source.as_deref(),
        Some("papers.cool" | "paperswithcode")
    ) || regex_ads(&record.id).is_some()
}

/// True when two records can describe the same paper: every strong single-work
/// identifier (`doi`, `arxiv_id`, `pmid`) carried by both sides must agree
/// after normalization. A missing identifier on either side is not a conflict.
pub fn records_identities_agree(a: &PaperRecord, b: &PaperRecord) -> bool {
    strong_identifiers_agree(
        a.doi.as_deref(),
        a.arxiv_id.as_deref(),
        a.pmid.as_deref(),
        b.doi.as_deref(),
        b.arxiv_id.as_deref(),
        b.pmid.as_deref(),
    )
}

/// True when `record` is a local PDF whose metadata still reflects only its
/// filename placeholder rather than resolved bibliographic metadata.
pub fn is_local_placeholder(record: &PaperRecord) -> bool {
    record.paper_type == PaperKind::Pdf
        && !has_strong_work_identifier(record)
        && matches!(
            record.meta_source.as_deref(),
            Some("local" | "local-unresolved")
        )
}

/// True when two bibliographic records represent the same work by normalized
/// title, without contradicting strong identifiers or author lists.
pub fn is_same_work_by_title(existing: &PaperRecord, incoming: &PaperRecord) -> bool {
    same_normalized_title(&existing.title, &incoming.title)
        && records_identities_agree(existing, incoming)
        && authors_compatible(&existing.authors, &incoming.authors)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn file(name: &str) -> ListedEntry {
        ListedEntry {
            name: name.to_string(),
            is_dir: false,
        }
    }

    fn dir(name: &str) -> ListedEntry {
        ListedEntry {
            name: name.to_string(),
            is_dir: true,
        }
    }

    #[test]
    fn marker_file_names_are_notes_or_sidecar_only() {
        assert!(is_paper_marker_file("NOTES.md"));
        assert!(is_paper_marker_file("notes.md"));
        assert!(is_paper_marker_file(SIDECAR_FILE));
        assert!(is_paper_marker_file("metadata.JSON"));
        for name in ["PAPER.md", "highlights.md", "source", "attachments"] {
            assert!(!is_paper_marker_file(name), "{name}");
        }
    }

    #[test]
    fn notes_or_sidecar_mark_a_paper_body_and_buckets_do_not() {
        assert!(classify_dir(&[file("NOTES.md")]).is_paper);
        assert!(classify_dir(&[file("metadata.json")]).is_paper);
        assert!(classify_dir(&[file("NOTES.md"), file("metadata.json")]).is_paper);

        let body_only = classify_dir(&[file("paper.md")]);
        assert!(!body_only.is_paper);
        assert!(body_only.has_paper_md);

        let buckets = classify_dir(&[
            dir("source"),
            dir("assets"),
            dir("marks"),
            dir("attachments"),
            file("highlights.md"),
        ]);
        assert!(!buckets.is_paper);
        assert!(!buckets.has_paper_md);
        assert!(buckets.primary_pdf_name.is_none());
        assert!(!buckets.has_tex);

        let notes_dir = classify_dir(&[dir("NOTES.md"), dir("metadata.json")]);
        assert!(!notes_dir.is_paper);
    }

    #[test]
    fn root_pdf_and_tex_are_files_at_this_level_only() {
        let unit = classify_dir(&[
            file("b.pdf"),
            file("a.PDF"),
            dir("nested.pdf"),
            file("main.TEX"),
            file("other.ltx"),
            dir("skip.tex"),
            file("PAPER.md"),
        ]);
        assert_eq!(unit.primary_pdf_name.as_deref(), Some("a.PDF"));
        assert!(unit.has_tex);
        assert!(unit.has_paper_md);
        assert!(!unit.is_paper);

        let attachments_only = classify_dir(&[file("NOTES.md"), dir("attachments")]);
        assert!(attachments_only.is_paper);
        assert!(attachments_only.primary_pdf_name.is_none());
        assert!(!attachments_only.has_tex);
    }

    #[test]
    fn same_listing_classifies_once() {
        let entries = [
            file("NOTES.md"),
            file("PAPER.md"),
            file("highlights.md"),
            dir("source"),
            dir("assets"),
            dir("marks"),
            dir("attachments"),
            file("z.pdf"),
            file("a.pdf"),
            file("main.tex"),
        ];
        let first = classify_dir(&entries);
        let second = classify_dir(&entries);
        assert_eq!(first, second);
        assert!(first.is_paper);
        assert!(first.has_paper_md);
        assert!(first.has_tex);
        assert_eq!(first.primary_pdf_name.as_deref(), Some("a.pdf"));
    }

    #[test]
    fn page_urls_canonicalize_away_fragments_case_and_tracking() {
        let canonical = canonical_page_url("https://example.com/notes/post").unwrap();
        for spelling in [
            "https://example.com/notes/post/",
            "https://example.com/notes/post#section-2",
            "HTTPS://Example.COM/notes/post",
            "https://example.com/notes/post?utm_source=rss&fbclid=abc",
            "  https://example.com/notes/post  ",
        ] {
            assert_eq!(
                canonical_page_url(spelling).as_deref(),
                Some(canonical.as_str()),
                "{spelling}"
            );
        }
        // A meaningful query parameter still distinguishes pages…
        assert_ne!(
            canonical_page_url("https://example.com/post?id=1"),
            canonical_page_url("https://example.com/post?id=2")
        );
        // …and http/https stay distinct (redirects are resolved before import).
        assert_ne!(
            canonical_page_url("http://example.com/post"),
            canonical_page_url("https://example.com/post")
        );
        assert_eq!(
            canonical_page_url("https://example.com/").as_deref(),
            Some("https://example.com/")
        );
        assert_eq!(canonical_page_url("not a url"), None);
        assert_eq!(canonical_page_url("ftp://example.com/x"), None);
    }
}
