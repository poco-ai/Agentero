//! papers table CRUD. Catalog is the authority for paper metadata.

use super::schema::with_catalog;
use crate::error::AppError;
use crate::features::paper::identity::is_paper_marker_file;
use crate::features::paper::util::same_publication;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::Path;

/// Apple system color–inspired tag color ids (frontend palette).
const TAG_COLOR_IDS: &[&str] = &[
    "red", "orange", "yellow", "green", "teal", "blue", "indigo", "purple",
];

/// Canonical `papers` column list shared by every SELECT / INSERT in this
/// module. Order MUST match `map_row`'s positional `row.get(i)` indexes.
const PAPER_COLUMNS: &str = "\
    path, id, type, title, authors_json, year, abstract, tags_json, \
    arxiv_id, doi, pdf_url, html_url, source_url, \
    body_source, body_quality, bibtex_key, citation_count, status, summary, \
    added_at, updated_at, \
    creators_json, date, isbn, issn, pmid, publication, volume, issue, pages, \
    publisher, place, series, language, zotero_item_type, meta_source, extra, \
    is_read, zotero_item_id, zotero_last_synced, code_repo, openreview_url, \
    custom_props_json, journal_abbreviation";

/// Prefix for Connector provenance tags (hidden from user-facing tag UI).
pub const ZOTERO_INTERNAL_TAG_PREFIX: &str = "@zotero:";
/// Prefix for arXiv subject-class tags imported from Translator.
pub const ARXIV_INTERNAL_TAG_PREFIX: &str = "@arxiv:";

/// Zotero arXiv translator writes `"Archive - Sub-Field"` subject tags
/// (`cs.LG` → `Computer Science - Machine Learning`). These prefixes match
/// that display form so we can hide them without a full category table.
const ARXIV_CATEGORY_PREFIXES: &[&str] = &[
    "computer science - ",
    "economics - ",
    "electrical engineering and systems science - ",
    "mathematics - ",
    "nonlinear sciences - ",
    "physics - ",
    "quantitative finance - ",
    "statistics - ",
    "astrophysics - ",
    "condensed matter - ",
    "quantitative biology - ",
    "high energy physics - ",
];

/// One catalog tag: display name + optional color id.
/// JSON: bare string when uncolored; `{"name","color"}` when colored.
#[derive(Debug, Clone, PartialEq, Eq, specta::Type)]
pub struct PaperTag {
    pub name: String,
    pub color: Option<String>,
}

impl PaperTag {
    pub fn new(name: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            color: None,
        }
    }
}

impl From<&str> for PaperTag {
    fn from(s: &str) -> Self {
        PaperTag::new(s)
    }
}

impl From<String> for PaperTag {
    fn from(s: String) -> Self {
        PaperTag::new(s)
    }
}

/// Internal provenance tags (`@zotero:`, `@arxiv:`) plus legacy unprefixed
/// arXiv subject labels. Omitted from Library / Paper Info / CLI unless `--all`.
pub fn is_internal_tag_name(name: &str) -> bool {
    let n = name.trim();
    if n.is_empty() {
        return false;
    }
    let lower = n.to_ascii_lowercase();
    lower.starts_with(ZOTERO_INTERNAL_TAG_PREFIX)
        || lower.starts_with(ARXIV_INTERNAL_TAG_PREFIX)
        || is_arxiv_category_label(n)
}

/// Translator-style arXiv subject tag, e.g. `Computer Science - Machine Learning`.
pub fn is_arxiv_category_label(name: &str) -> bool {
    let lower = name.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return false;
    }
    ARXIV_CATEGORY_PREFIXES
        .iter()
        .any(|prefix| lower.starts_with(prefix))
}

/// Store an arXiv subject tag as hidden provenance (`@arxiv:…`).
/// Already-internal names are left unchanged.
pub fn hide_arxiv_category_tag(name: &str) -> String {
    let n = name.trim();
    if n.is_empty() {
        return String::new();
    }
    let lower = n.to_ascii_lowercase();
    if lower.starts_with(ZOTERO_INTERNAL_TAG_PREFIX) || lower.starts_with(ARXIV_INTERNAL_TAG_PREFIX)
    {
        return n.to_string();
    }
    if is_arxiv_category_label(n) {
        format!("{ARXIV_INTERNAL_TAG_PREFIX}{n}")
    } else {
        n.to_string()
    }
}

impl Serialize for PaperTag {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self
            .color
            .as_deref()
            .map(str::trim)
            .filter(|c| !c.is_empty())
        {
            Some(color) => {
                use serde::ser::SerializeMap;
                let mut map = serializer.serialize_map(Some(2))?;
                map.serialize_entry("name", &self.name)?;
                map.serialize_entry("color", color)?;
                map.end()
            }
            None => self.name.serialize(serializer),
        }
    }
}

impl<'de> Deserialize<'de> for PaperTag {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let v = serde_json::Value::deserialize(deserializer)?;
        match v {
            serde_json::Value::String(s) => Ok(PaperTag::new(s)),
            serde_json::Value::Object(map) => {
                let name = map
                    .get("name")
                    .and_then(|x| x.as_str())
                    .unwrap_or("")
                    .to_string();
                let color = map
                    .get("color")
                    .and_then(|x| x.as_str())
                    .map(|s| s.to_string());
                Ok(PaperTag { name, color })
            }
            _ => Ok(PaperTag::new("")),
        }
    }
}

fn normalize_color(color: Option<&str>) -> Option<String> {
    let c = color?.trim().to_ascii_lowercase();
    if c.is_empty() {
        return None;
    }
    TAG_COLOR_IDS
        .iter()
        .find(|id| **id == c.as_str())
        .map(|id| (*id).to_string())
}

/// What identifier the paper was resolved through. Serialized all-lowercase so
/// the wire form matches the frontend's `PaperMetadata["type"]` union exactly.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum PaperKind {
    Arxiv,
    Pdf,
    Html,
    Doi,
    Other,
}

impl PaperKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Arxiv => "arxiv",
            Self::Pdf => "pdf",
            Self::Html => "html",
            Self::Doi => "doi",
            Self::Other => "other",
        }
    }
}

impl From<&str> for PaperKind {
    fn from(raw: &str) -> Self {
        match raw {
            "arxiv" => Self::Arxiv,
            "pdf" => Self::Pdf,
            "html" => Self::Html,
            // `api_paper_to_meta` used to emit `"article"` for every DOI-only
            // paper; existing catalog rows and sidecars still carry it.
            "doi" | "article" => Self::Doi,
            _ => Self::Other,
        }
    }
}

impl From<String> for PaperKind {
    fn from(raw: String) -> Self {
        Self::from(raw.as_str())
    }
}

/// Infallible: any unrecognized legacy spelling collapses to [`PaperKind::Other`].
impl<'de> Deserialize<'de> for PaperKind {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        String::deserialize(deserializer).map(Self::from)
    }
}

impl rusqlite::types::ToSql for PaperKind {
    fn to_sql(&self) -> rusqlite::Result<rusqlite::types::ToSqlOutput<'_>> {
        Ok(rusqlite::types::ToSqlOutput::Borrowed(
            rusqlite::types::ValueRef::Text(self.as_str().as_bytes()),
        ))
    }
}

/// Reads through [`From<&str>`] so legacy `'article'` rows normalize on read;
/// the next upsert writes the canonical spelling back.
impl rusqlite::types::FromSql for PaperKind {
    fn column_result(value: rusqlite::types::ValueRef<'_>) -> rusqlite::types::FromSqlResult<Self> {
        value.as_str().map(Self::from)
    }
}

/// The single paper model: catalog row, `metadata.json` sidecar, IPC payload.
/// JSON stays snake_case to match the frontend's `PaperMetadata`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
pub struct PaperRecord {
    /// Vault-relative paper folder path (primary key).
    /// Defaults empty so sidecar files without `path` still parse; readers
    /// overwrite it with the on-disk location.
    #[serde(default)]
    pub path: String,
    pub id: String,
    #[serde(rename = "type")]
    pub paper_type: PaperKind,
    pub title: String,
    pub authors: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[specta(type = Option<crate::json::Json>)]
    pub creators: Option<serde_json::Value>,
    /// Publication year, kept for citation keys / tree labels.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub year: Option<i32>,
    /// Publication date at source precision: `YYYY`, `YYYY-MM` or `YYYY-MM-DD`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub date: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", rename = "abstract")]
    pub abstract_text: Option<String>,
    #[serde(default)]
    pub tags: Vec<PaperTag>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub arxiv_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub doi: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub isbn: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub issn: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pmid: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub publication: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub journal_abbreviation: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub volume: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub issue: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pages: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub publisher: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub place: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub series: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pdf_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub html_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_url: Option<String>,
    /// Code repository. Import fills this from the main PDF when it is empty
    /// and the user has not edited it; Edit Metadata can set or clear it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code_repo: Option<String>,
    /// Manually maintained OpenReview link; never resolved from identifiers.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub openreview_url: Option<String>,
    /// Custom property values: property_id -> option_id (select).
    #[serde(default, skip_serializing_if = "std::collections::HashMap::is_empty")]
    pub custom_props: std::collections::HashMap<String, String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub body_source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub body_quality: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bibtex_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub citation_count: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub zotero_item_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub meta_source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub extra: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    pub status: String,
    /// Whether paper-reader workflow has completed for this paper.
    #[serde(default)]
    pub is_read: bool,
    /// Zotero itemID this paper is linked to (bidirectional sync).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub zotero_item_id: Option<i64>,
    /// ISO 8601 watermark of the last Zotero sync touching this paper.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub zotero_last_synced: Option<String>,
    pub added_at: String,
    pub updated_at: String,
}

impl PaperRecord {
    /// Baseline metadata for a locally-imported PDF (no Translator lookup):
    /// `id` is a folder-safe slug, `title` comes from the filename. Callers
    /// overwrite the fields their source knows about.
    ///
    /// `path` stays empty — the import pipeline only learns the vault-relative
    /// folder after allocation; bind it with [`Self::at_path`].
    pub fn local_pdf(id: String, title: String) -> Self {
        let now = crate::time::now_rfc3339_millis();
        PaperRecord {
            path: String::new(),
            id,
            paper_type: PaperKind::Pdf,
            title,
            authors: Vec::new(),
            creators: None,
            year: None,
            date: None,
            abstract_text: None,
            tags: Vec::new(),
            arxiv_id: None,
            doi: None,
            isbn: None,
            issn: None,
            pmid: None,
            publication: None,
            journal_abbreviation: None,
            volume: None,
            issue: None,
            pages: None,
            publisher: None,
            place: None,
            series: None,
            language: None,
            pdf_url: None,
            html_url: None,
            source_url: None,
            code_repo: None,
            openreview_url: None,
            custom_props: std::collections::HashMap::new(),
            body_source: None,
            body_quality: None,
            bibtex_key: None,
            citation_count: None,
            zotero_item_type: None,
            meta_source: Some("local".into()),
            extra: None,
            summary: None,
            status: "completed".into(),
            is_read: false,
            zotero_item_id: None,
            zotero_last_synced: None,
            added_at: now.clone(),
            updated_at: now,
        }
    }

    /// Bind the record to its vault-relative paper folder. Separators are
    /// normalized because mixed `/` `\` is rejected under a Windows `\\?\`
    /// prefix (ERROR_INVALID_NAME, #181).
    pub fn at_path(mut self, path: &str) -> Self {
        self.path = path.replace('\\', "/");
        self
    }

    pub fn replace_publication(&mut self, publication: Option<String>) {
        if self
            .publication
            .as_deref()
            .is_some_and(|value| !value.trim().is_empty())
            && !same_publication(self.publication.as_deref(), publication.as_deref())
        {
            self.journal_abbreviation = None;
        }
        self.publication = publication;
    }

    /// Fill missing venue metadata; a short name is only backfilled for the same publication.
    pub fn fill_publication_metadata(
        &mut self,
        publication: Option<&str>,
        abbreviation: Option<&str>,
    ) -> bool {
        let Some(publication) = publication.map(str::trim).filter(|value| !value.is_empty()) else {
            return false;
        };
        let mut changed = false;
        if self
            .publication
            .as_deref()
            .is_none_or(|value| value.trim().is_empty())
        {
            self.replace_publication(Some(publication.to_owned()));
            changed = true;
        }
        if same_publication(self.publication.as_deref(), Some(publication))
            && self
                .journal_abbreviation
                .as_deref()
                .is_none_or(|value| value.trim().is_empty())
        {
            if let Some(abbreviation) = abbreviation.filter(|value| !value.trim().is_empty()) {
                self.journal_abbreviation = Some(abbreviation.to_owned());
                changed = true;
            }
        }
        changed
    }
}

/// Upsert paper row to catalog and project it into the paper's sidecar.
pub fn upsert_paper(vault_root: &Path, record: &PaperRecord) -> Result<PaperRecord, AppError> {
    let persisted = with_catalog(vault_root, |conn| upsert_conn(conn, record))?;
    with_catalog(vault_root, |conn| {
        super::sidecar::retry_pending(vault_root, conn, Some(&persisted.path));
        Ok(())
    })?;
    Ok(persisted)
}

/// Restore missing rows without overwriting a concurrent watcher/user update.
pub fn insert_paper_if_missing(vault_root: &Path, record: &PaperRecord) -> Result<(), AppError> {
    let path = crate::fs::normalize_rel_separators(&record.path);
    with_catalog(vault_root, |conn| {
        let tx =
            rusqlite::Transaction::new_unchecked(conn, rusqlite::TransactionBehavior::Immediate)?;
        if get_conn(&tx, &path)?.is_none() {
            upsert_conn(&tx, record)?;
        }
        tx.commit()?;
        super::sidecar::retry_pending(vault_root, conn, Some(&path));
        Ok(())
    })
}

pub fn get_by_path(vault_root: &Path, path: &str) -> Result<Option<PaperRecord>, AppError> {
    let path = crate::fs::normalize_rel_separators(path);
    // A same-vault directory link is another spelling of the canonical folder.
    let path = crate::fs::linked_dir_vault_rel(vault_root, &path).unwrap_or(path);
    with_catalog(vault_root, |conn| get_conn(conn, &path))
}

/// First paper with the given logical `id` (ordered by path). For ambiguity, use [`list_by_id`].
pub fn get_by_id(vault_root: &Path, id: &str) -> Result<Option<PaperRecord>, AppError> {
    Ok(list_by_id(vault_root, id)?.into_iter().next())
}

/// All catalog rows with the given logical `id` (may be multiple paths).
pub fn list_by_id(vault_root: &Path, id: &str) -> Result<Vec<PaperRecord>, AppError> {
    with_catalog(vault_root, |conn| {
        let mut stmt = conn
            .prepare(&format!(
                r#"
            SELECT {PAPER_COLUMNS}
            FROM papers
            WHERE id = ?1
            ORDER BY path ASC
            "#,
            ))
            .map_err(AppError::from)?;

        let rows = stmt
            .query_map(params![id], map_row)
            .map_err(AppError::from)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(AppError::from)?;
        Ok(rows)
    })
}

/// Outcome of resolving a user/agent supplied paper reference.
pub enum PaperRefLookup {
    /// Boxed because [`PaperRecord`] is an order of magnitude larger than the
    /// other variants.
    Found(Box<PaperRecord>),
    /// Several catalog rows share the logical id; carries their vault paths
    /// (ordered by path) for the caller to disambiguate.
    Ambiguous(Vec<String>),
    NotFound,
}

pub fn resolve_paper(vault: &Path, ref_: &str) -> Result<PaperRecord, AppError> {
    let reference = ref_.trim();
    match lookup_paper_ref(vault, reference)? {
        PaperRefLookup::Found(record) => Ok(*record),
        PaperRefLookup::NotFound => Err(AppError::domain(
            "source_not_found",
            format!("paper not found: {reference}"),
        )),
        PaperRefLookup::Ambiguous(paths) => Err(AppError::domain(
            "paper_ambiguous",
            format!(
                "paper id '{reference}' is ambiguous ({} matches): {}",
                paths.len(),
                paths.join(", ")
            ),
        )
        .with_details(serde_json::json!({"candidates":paths}))),
    }
}

/// Whether `reference` should be treated as a vault-relative path rather than
/// a logical paper id.
pub fn looks_like_path(reference: &str) -> bool {
    let t = reference.trim();
    t.contains('/') || t.contains('\\') || t.starts_with("papers")
}

/// Resolve a path-or-id reference against the catalog: path form goes through
/// [`get_by_path`] (normalized separators), id form through [`list_by_id`].
/// Returns [`PaperRefLookup::Ambiguous`] instead of picking one arbitrarily.
pub fn lookup_paper_ref(vault_root: &Path, reference: &str) -> Result<PaperRefLookup, AppError> {
    let reference = reference.trim();
    if reference.is_empty() {
        return Err(AppError::message("paper ref is required"));
    }
    if looks_like_path(reference) {
        let path = crate::fs::normalize_rel_separators(reference);
        return Ok(match get_by_path(vault_root, &path)? {
            Some(record) => PaperRefLookup::Found(Box::new(record)),
            None => PaperRefLookup::NotFound,
        });
    }
    let matches = list_by_id(vault_root, reference)?;
    match matches.len() {
        0 => Ok(PaperRefLookup::NotFound),
        1 => Ok(PaperRefLookup::Found(Box::new(
            matches.into_iter().next().expect("len 1"),
        ))),
        _ => Ok(PaperRefLookup::Ambiguous(
            matches.iter().map(|p| p.path.clone()).collect(),
        )),
    }
}

/// Parse a CLI/MCP tag spec `name[:color]` into a [`PaperTag`]. A trailing
/// `:color` only counts when the color id is known; anything else stays part
/// of the name.
pub fn parse_tag_spec(raw: &str) -> Result<PaperTag, AppError> {
    let value = raw.trim();
    if value.is_empty() {
        return Err(AppError::message("tag name must not be empty"));
    }
    let Some((name, color)) = value.rsplit_once(':') else {
        return Ok(PaperTag::new(value));
    };
    if name.trim().is_empty() {
        return Err(AppError::message("tag name must not be empty"));
    }
    if TAG_COLOR_IDS
        .iter()
        .any(|id| id.eq_ignore_ascii_case(color.trim()))
    {
        return Ok(PaperTag {
            name: name.trim().to_string(),
            color: Some(color.trim().to_ascii_lowercase()),
        });
    }
    Ok(PaperTag::new(value))
}

/// Find a paper by one of its canonical identifier columns.
/// `column` must be one of: `arxiv_id`, `doi`, `isbn`, `pmid`, `id`.
pub fn find_by_identifier(
    vault_root: &Path,
    column: &str,
    value: &str,
) -> Result<Option<PaperRecord>, AppError> {
    let allowed = ["arxiv_id", "doi", "isbn", "pmid", "id"];
    if !allowed.contains(&column) {
        return Err(AppError::message(format!(
            "invalid identifier column: {column}"
        )));
    }
    let sql = format!(
        r#"
        SELECT {PAPER_COLUMNS}
        FROM papers
        WHERE {column} = ?1
        ORDER BY path ASC
        LIMIT 1
        "#
    );
    with_catalog(vault_root, |conn| {
        let mut stmt = conn.prepare(&sql).map_err(AppError::from)?;
        let row = stmt
            .query_row(params![value], map_row)
            .optional()
            .map_err(AppError::from)?;
        Ok(row)
    })
}

/// Find the catalog row that already owns a web page URL.
///
/// Webpage entries carry no DOI/arXiv/PMID, so a re-import of the same page
/// (RSS article, context-menu "入库", pasted URL) can only be recognised by
/// its address. Both `source_url` and `html_url` are compared in
/// [`canonical_page_url`](crate::features::paper::identity::canonical_page_url)
/// form so a trailing slash, fragment, tracking parameters, or a canonical
/// `<link>` spelling still hit the same entry.
pub fn find_by_web_url(vault_root: &Path, url: &str) -> Result<Option<PaperRecord>, AppError> {
    use crate::features::paper::identity::canonical_page_url;

    let Some(target) = canonical_page_url(url) else {
        return Ok(None);
    };
    let sql = format!(
        r#"
        SELECT {PAPER_COLUMNS}
        FROM papers
        WHERE source_url IS NOT NULL OR html_url IS NOT NULL
        ORDER BY path ASC
        "#
    );
    with_catalog(vault_root, |conn| {
        let mut stmt = conn.prepare(&sql).map_err(AppError::from)?;
        let rows = stmt.query_map([], map_row).map_err(AppError::from)?;
        for row in rows {
            let row = row.map_err(AppError::from)?;
            let matches = [row.source_url.as_deref(), row.html_url.as_deref()]
                .into_iter()
                .flatten()
                .any(|candidate| canonical_page_url(candidate).as_deref() == Some(target.as_str()));
            if matches {
                return Ok(Some(row));
            }
        }
        Ok(None)
    })
}

/// List all papers for library table (newest first).
pub fn list_all(vault_root: &Path) -> Result<Vec<PaperRecord>, AppError> {
    with_catalog(vault_root, |conn| {
        repair_legacy_local_ids(vault_root, conn)?;
        list_all_conn(conn)
    })
}

/// Allocate a local placeholder id across the whole vault, keeping its path.
pub fn allocate_local_id(vault_root: &Path, base: &str, path: &str) -> Result<String, AppError> {
    with_catalog(vault_root, |conn| local_id_conn(conn, base, path))
}

fn local_id_conn(conn: &Connection, base: &str, path: &str) -> Result<String, AppError> {
    use sha2::{Digest, Sha256};
    let taken = |id: &str| -> Result<bool, AppError> {
        Ok(conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM papers WHERE id = ?1 AND path != ?2)",
            params![id, path],
            |row| row.get(0),
        )?)
    };
    if !taken(base)? {
        return Ok(base.to_string());
    }
    let digest = hex::encode(Sha256::digest(path.as_bytes()));
    let prefix = format!("{base}-{}", &digest[..12]);
    let mut id = prefix.clone();
    let mut suffix = 2;
    while taken(&id)? {
        id = format!("{prefix}-{suffix}");
        suffix += 1;
    }
    Ok(id)
}

// Old ASCII-only slugs collapsed unrelated CJK folders to `paper` (#937).
// Repair before id-based dedupe; project the correction through the existing
// durable sidecar queue so rescan cannot resurrect the bad id. Paths and
// resources stay in place. Canonical scholarly identifiers are left alone.
fn repair_legacy_local_ids(vault_root: &Path, conn: &Connection) -> Result<Vec<String>, AppError> {
    let paths = conn
        .prepare("SELECT path FROM papers WHERE id = 'paper' AND type = 'pdf' ORDER BY path")?
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    if paths.is_empty() {
        return Ok(Vec::new());
    }
    let tx = rusqlite::Transaction::new_unchecked(conn, rusqlite::TransactionBehavior::Immediate)?;
    let mut changed = Vec::new();
    for path in paths {
        let Some(mut record) = get_conn(&tx, &path)? else {
            continue;
        };
        if record.id != "paper" || !vault_root.join(&path).is_dir() {
            continue;
        }
        // Reconcile newer external edits before projecting the repaired row.
        if let Some(sidecar) = super::sidecar::read_sidecar(vault_root, &path) {
            if crate::time::rfc3339_after(&sidecar.updated_at, &record.updated_at) {
                record = sidecar;
            }
        }
        if record.id != "paper" || record.doi.is_some() || record.arxiv_id.is_some() {
            continue;
        }
        let name = path.rsplit('/').next().unwrap_or(&path);
        let mut base = crate::features::paper::import::slug_from_stem(name);
        if base == "paper" {
            use sha2::{Digest, Sha256};
            base = format!(
                "paper-{}",
                &hex::encode(Sha256::digest(path.as_bytes()))[..12]
            );
        }
        record.id = local_id_conn(&tx, &base, &path)?;
        let now = crate::time::now_rfc3339_millis();
        if crate::time::rfc3339_after(&now, &record.updated_at) {
            record.updated_at = now;
        }
        upsert_conn(&tx, &record)?;
        changed.push(path);
    }
    tx.commit()?;
    for path in &changed {
        super::sidecar::retry_pending(vault_root, conn, Some(path));
    }
    Ok(changed)
}

/// Read all papers from an already-open Catalog connection.
///
/// Doctor opens the database read-only so diagnosis never creates or migrates
/// Catalog state as a side effect.
pub fn list_all_conn(conn: &Connection) -> Result<Vec<PaperRecord>, AppError> {
    let mut stmt = conn
        .prepare(&format!(
            r#"
            SELECT {PAPER_COLUMNS}
            FROM papers
            ORDER BY updated_at DESC, title COLLATE NOCASE ASC
            "#,
        ))
        .map_err(AppError::from)?;

    let rows = stmt
        .query_map([], map_row)
        .map_err(AppError::from)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(AppError::from)?;
    Ok(rows)
}

/// One row in a duplicate group (lightweight, for diagnostics / repair).
#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct DuplicateRow {
    pub path: String,
    pub id: String,
    pub title: String,
    pub updated_at: String,
    pub path_exists: bool,
}

/// What kind of duplicate was detected.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum DuplicateKind {
    Id,
    Path,
}

/// A set of catalog rows sharing the same `id` or `path`.
#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct DuplicateGroup {
    pub kind: DuplicateKind,
    pub key: String,
    pub rows: Vec<DuplicateRow>,
}

/// Report of duplicate rows in the catalog.
#[derive(Debug, Clone, Serialize, Deserialize, Default, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct DuplicateReport {
    pub duplicate_ids: Vec<DuplicateGroup>,
    pub duplicate_paths: Vec<DuplicateGroup>,
    pub total_duplicate_rows: usize,
}

/// Scan the catalog for rows with duplicate `id` or `path`.
/// `path` duplicates are reported as a sanity check even though the schema
/// declares it PRIMARY KEY; older or damaged databases may contain them.
pub fn find_duplicates(vault_root: &Path) -> Result<DuplicateReport, AppError> {
    with_catalog(vault_root, |conn| find_duplicates_conn(vault_root, conn))
}

pub fn find_duplicates_conn(
    vault_root: &Path,
    conn: &Connection,
) -> Result<DuplicateReport, AppError> {
    let mut report = DuplicateReport::default();

    let mut stmt = conn
        .prepare("SELECT path, id, title, updated_at FROM papers ORDER BY id, updated_at DESC")
        .map_err(AppError::from)?;
    let raw_rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
            ))
        })
        .map_err(AppError::from)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(AppError::from)?;

    let mut by_id: std::collections::BTreeMap<String, Vec<DuplicateRow>> =
        std::collections::BTreeMap::new();
    let mut by_path: std::collections::BTreeMap<String, Vec<DuplicateRow>> =
        std::collections::BTreeMap::new();
    for (path, id, title, updated_at) in raw_rows {
        let row = DuplicateRow {
            path: path.clone(),
            id,
            title,
            updated_at,
            path_exists: vault_root.join(&path).is_dir(),
        };
        by_id.entry(row.id.clone()).or_default().push(row.clone());
        by_path.entry(path).or_default().push(row);
    }

    for (key, group_rows) in by_id {
        if group_rows.len() > 1 {
            report.total_duplicate_rows += group_rows.len() - 1;
            report.duplicate_ids.push(DuplicateGroup {
                kind: DuplicateKind::Id,
                key,
                rows: group_rows,
            });
        }
    }
    for (key, group_rows) in by_path {
        if group_rows.len() > 1 {
            report.total_duplicate_rows += group_rows.len() - 1;
            report.duplicate_paths.push(DuplicateGroup {
                kind: DuplicateKind::Path,
                key,
                rows: group_rows,
            });
        }
    }

    Ok(report)
}

/// List papers keeping one row per logical `id`.
///
/// Tie-breaking (deterministic, stable):
/// 1. Path whose folder exists on disk wins.
/// 2. Newer `updated_at` wins.
/// 3. Shorter path wins.
/// 4. Lexicographically smaller path wins.
///
/// This is a defensive view for the Library table: it hides duplicate catalog
/// rows caused by old bugs or manual folder copies without deleting anything.
pub fn list_all_unique_by_id(vault_root: &Path) -> Result<Vec<PaperRecord>, AppError> {
    let rows = list_all(vault_root)?;
    Ok(dedupe_records_by_id(vault_root, rows))
}

fn dedupe_records_by_id(vault_root: &Path, rows: Vec<PaperRecord>) -> Vec<PaperRecord> {
    use std::collections::HashMap;

    // Memoize per-path folder stats: duplicate groups re-check the current
    // best row's path for every contender, and on NTFS each stat is costly.
    let mut dir_exists: HashMap<String, bool> = HashMap::new();
    let mut path_exists = |path: &str| -> bool {
        *dir_exists
            .entry(path.to_string())
            .or_insert_with(|| vault_root.join(path).is_dir())
    };

    let mut best_by_id: HashMap<(String, Option<String>), PaperRecord> = HashMap::new();
    for row in rows {
        let existing_path_exists = path_exists(&row.path);
        best_by_id
            // A filename-derived local id is not a scholarly identity. Never
            // hide distinct local PDFs just because their names collide.
            .entry((
                row.id.clone(),
                (row.paper_type == PaperKind::Pdf && row.doi.is_none() && row.arxiv_id.is_none())
                    .then(|| row.path.clone()),
            ))
            .and_modify(|best| {
                let best_path_exists = path_exists(&best.path);
                let replace = match (
                    existing_path_exists,
                    best_path_exists,
                    row.updated_at.cmp(&best.updated_at),
                ) {
                    (true, false, _) => true,
                    (false, true, _) => false,
                    (_, _, std::cmp::Ordering::Greater) => true,
                    (_, _, std::cmp::Ordering::Less) => false,
                    _ => {
                        let row_len = row.path.len();
                        let best_len = best.path.len();
                        if row_len != best_len {
                            row_len < best_len
                        } else {
                            row.path < best.path
                        }
                    }
                };
                if replace {
                    *best = row.clone();
                }
            })
            .or_insert(row);
    }

    let mut out: Vec<PaperRecord> = best_by_id.into_values().collect();
    out.sort_by(|a, b| {
        b.updated_at
            .cmp(&a.updated_at)
            .then_with(|| a.title.cmp(&b.title))
    });
    out
}

/// Repair duplicate catalog rows.
///
/// For each duplicate `id` group, keeps the canonical row using the same rule
/// as `list_all_unique_by_id` and deletes the rest. `path` duplicates are
/// repaired by keeping the row with the newest `updated_at`.
///
/// Returns the number of rows removed. Deleted rows whose paper folders still
/// exist on disk are reported in `removed_paths` so the caller can follow up
/// manually.
#[derive(Debug, Clone, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct DuplicateRepairResult {
    pub removed_rows: usize,
    pub removed_paths: Vec<String>,
    pub kept_paths: Vec<String>,
}

pub fn repair_duplicates(vault_root: &Path) -> Result<DuplicateRepairResult, AppError> {
    with_catalog(vault_root, |conn| {
        let tx = conn.unchecked_transaction().map_err(AppError::from)?;

        let mut stmt = tx
            .prepare("SELECT path, id, title, updated_at FROM papers ORDER BY id, updated_at DESC")
            .map_err(AppError::from)?;
        let rows = stmt
            .query_map([], |r| {
                Ok(DuplicateRow {
                    path: r.get(0)?,
                    id: r.get(1)?,
                    title: r.get(2)?,
                    updated_at: r.get(3)?,
                    path_exists: false,
                })
            })
            .map_err(AppError::from)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(AppError::from)?;
        drop(stmt);

        let mut by_id: std::collections::BTreeMap<String, Vec<DuplicateRow>> =
            std::collections::BTreeMap::new();
        let mut by_path: std::collections::BTreeMap<String, Vec<DuplicateRow>> =
            std::collections::BTreeMap::new();
        for row in rows {
            by_id.entry(row.id.clone()).or_default().push(row.clone());
            by_path.entry(row.path.clone()).or_default().push(row);
        }

        let mut removed_paths: Vec<String> = Vec::new();
        let mut kept_paths: Vec<String> = Vec::new();

        let choose_canonical = |group: &[DuplicateRow]| -> DuplicateRow {
            group
                .iter()
                .cloned()
                .max_by(|a, b| {
                    let a_exists = vault_root.join(&a.path).is_dir() as i32;
                    let b_exists = vault_root.join(&b.path).is_dir() as i32;
                    a_exists
                        .cmp(&b_exists)
                        .then_with(|| a.updated_at.cmp(&b.updated_at))
                        .then_with(|| b.path.len().cmp(&a.path.len()))
                        .then_with(|| b.path.cmp(&a.path))
                })
                .unwrap_or_else(|| group[0].clone())
        };

        for group in by_id.into_values().filter(|g| g.len() > 1) {
            let canonical = choose_canonical(&group);
            kept_paths.push(canonical.path.clone());
            for row in group {
                if row.path == canonical.path {
                    continue;
                }
                tx.execute("DELETE FROM papers WHERE path = ?1", params![row.path])
                    .map_err(AppError::from)?;
                removed_paths.push(row.path);
            }
        }

        for group in by_path.into_values().filter(|g| g.len() > 1) {
            let canonical = choose_canonical(&group);
            kept_paths.push(canonical.path.clone());
            for row in group {
                if row.path == canonical.path {
                    continue;
                }
                tx.execute("DELETE FROM papers WHERE path = ?1", params![row.path])
                    .map_err(AppError::from)?;
                removed_paths.push(row.path);
            }
        }

        tx.commit().map_err(AppError::from)?;

        removed_paths.sort();
        removed_paths.dedup();
        kept_paths.sort();
        kept_paths.dedup();

        Ok(DuplicateRepairResult {
            removed_rows: removed_paths.len(),
            removed_paths,
            kept_paths,
        })
    })
}

/// A direct child file of `dir` is a paper marker (`NOTES.md` or `metadata.json`).
fn dir_is_paper(dir: &Path) -> bool {
    let Ok(entries) = fs::read_dir(dir) else {
        return false;
    };
    entries.flatten().any(|ent| {
        ent.path().is_file() && ent.file_name().to_str().is_some_and(is_paper_marker_file)
    })
}

/// Rebuild catalog rows by scanning `papers/` on disk.
/// Detects paper folders by NOTES.md / metadata.json presence. Idempotent —
/// disk-only papers are re-added (sidecar metadata preferred over a minimal
/// folder-name record) and rows whose sidecar is newer are refreshed.
/// Returns the count of rows written.
pub fn rebuild_from_disk(vault_root: &Path) -> Result<usize, AppError> {
    let papers_dir = vault_root.join("papers");
    if !papers_dir.is_dir() {
        return Ok(0);
    }
    with_catalog(vault_root, |conn| {
        let mut written = std::collections::HashSet::new();
        let mut stack = vec![papers_dir];
        while let Some(dir) = stack.pop() {
            // A directory link is an alias of a paper already stored at its
            // target. Importing it would insert a second row for the same files.
            if crate::fs::is_linked_dir(&dir) {
                continue;
            }
            if dir_is_paper(&dir) {
                // A paper folder is a leaf: reconcile and do not descend.
                let rel = dir
                    .strip_prefix(vault_root)
                    .ok()
                    .and_then(|p| p.to_str())
                    .map(crate::fs::normalize_rel_separators);
                if let Some(rel_path) = rel.filter(|r| !r.is_empty()) {
                    let existing = get_conn(conn, &rel_path).ok().flatten();
                    let sidecar = super::sidecar::read_sidecar(vault_root, &rel_path);
                    let next = match (existing, sidecar) {
                        // Sidecar newer than the row (e.g. pulled in by sync).
                        // Compare by parsed instant: legacy sidecars may carry
                        // second-precision timestamps that never lose (and
                        // re-pollute) under plain string compare.
                        (Some(row), Some(sc))
                            if crate::time::rfc3339_after(&sc.updated_at, &row.updated_at) =>
                        {
                            Some(sc)
                        }
                        (Some(_), _) => None,
                        (None, Some(sc)) => Some(sc),
                        (None, None) => Some(minimal_record_for(&dir, &rel_path)),
                    };
                    if let Some(record) = next {
                        if import_disk_row(conn, &record).is_ok() {
                            written.insert(rel_path);
                        }
                    }
                }
                continue;
            }
            if let Ok(read) = fs::read_dir(&dir) {
                for ent in read.flatten() {
                    let p = ent.path();
                    if crate::fs::is_linked_dir(&p) {
                        continue;
                    }
                    if p.is_dir() {
                        stack.push(p);
                    }
                }
            }
        }
        written.extend(repair_legacy_local_ids(vault_root, conn)?);
        Ok(written.len())
    })
}

/// Ensure a catalog row exists for the paper folder at `rel_path`.
/// Single-path variant of [`rebuild_from_disk`]: missing rows are rebuilt
/// from the sidecar (preferred) or a minimal folder-name record, so orphaned
/// folders left behind by a failed import become visible to the Library again.
/// Returns the row (existing or freshly written).
pub fn ensure_row_for_path(
    vault_root: &Path,
    rel_path: &str,
) -> Result<Option<PaperRecord>, AppError> {
    let rel_path = crate::fs::normalize_rel_separators(rel_path);
    if let Some(canon) = crate::fs::linked_dir_vault_rel(vault_root, &rel_path) {
        return ensure_row_for_path(vault_root, &canon);
    }
    if crate::fs::is_linked_dir(&vault_root.join(&rel_path)) {
        return Ok(None);
    }
    with_catalog(vault_root, |conn| {
        if let Some(row) = get_conn(conn, &rel_path)? {
            // Same sidecar rule as `rebuild_from_disk`: a newer metadata.json
            // (sync, or an external replace) updates this one row.
            if let Some(sidecar) = super::sidecar::read_sidecar(vault_root, &rel_path) {
                if crate::time::rfc3339_after(&sidecar.updated_at, &row.updated_at) {
                    return import_disk_row(conn, &sidecar).map(Some);
                }
            }
            return Ok(Some(row));
        }
        let record = super::sidecar::read_sidecar(vault_root, &rel_path)
            .unwrap_or_else(|| minimal_record_for(&vault_root.join(&rel_path), &rel_path));
        import_disk_row(conn, &record).map(Some)
    })
}

/// How a batch of watcher paths was reconciled into the catalog.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PaperRowsTouch {
    /// Each path mapped onto one paper folder. `count` is rows inserted.
    /// An existing row is left in place unless its sidecar is newer.
    Ensured { count: usize },
    /// A path under `papers/` did not belong to a single paper folder, so
    /// the whole library was rebuilt.
    Rescanned { count: usize },
}

/// Ensure catalog rows for watcher paths under `papers/`.
///
/// Each file or paper folder is resolved to the nearest paper directory
/// (`NOTES.md` / `metadata.json`) and passed to [`ensure_row_for_path`].
/// A `papers/` root, an organization folder, or any other path that does not
/// belong to one paper falls back to [`rebuild_from_disk`].
pub fn ensure_rows_for_paths(
    vault_root: &Path,
    paths: &[String],
) -> Result<PaperRowsTouch, AppError> {
    let mut papers = std::collections::BTreeSet::new();
    let mut unmapped = false;
    for raw in paths {
        match locate_paper_rel(vault_root, raw) {
            PaperLocate::Paper(rel) => {
                papers.insert(rel);
            }
            PaperLocate::Unmapped => unmapped = true,
            PaperLocate::Ignore => {}
        }
    }
    if unmapped {
        let count = rebuild_from_disk(vault_root)?;
        return Ok(PaperRowsTouch::Rescanned { count });
    }
    let mut count = 0usize;
    for rel in papers {
        let existing = get_by_path(vault_root, &rel)?.is_some();
        if ensure_row_for_path(vault_root, &rel)?.is_some() && !existing {
            count += 1;
        }
    }
    Ok(PaperRowsTouch::Ensured { count })
}

enum PaperLocate {
    Paper(String),
    Unmapped,
    Ignore,
}

fn locate_paper_rel(vault_root: &Path, raw: &str) -> PaperLocate {
    let rel = vault_rel_for_catalog(vault_root, raw);
    if rel.is_empty() || rel.split('/').any(|part| part == "..") {
        return PaperLocate::Ignore;
    }
    if rel == "papers" {
        return PaperLocate::Unmapped;
    }
    if !rel.starts_with("papers/") {
        return PaperLocate::Ignore;
    }
    let absolute = vault_root.join(&rel);
    let mut cursor = if absolute.is_file() {
        absolute.parent().map(std::path::Path::to_path_buf)
    } else {
        Some(absolute)
    };
    let papers_root = vault_root.join("papers");
    while let Some(dir) = cursor {
        if dir == papers_root || !dir.starts_with(&papers_root) {
            break;
        }
        if dir_is_paper(&dir) {
            let Some(found) = dir
                .strip_prefix(vault_root)
                .ok()
                .and_then(|path| path.to_str())
                .map(crate::fs::normalize_rel_separators)
            else {
                return PaperLocate::Unmapped;
            };
            if found.is_empty() || found == "papers" {
                return PaperLocate::Unmapped;
            }
            return PaperLocate::Paper(found);
        }
        cursor = dir.parent().map(std::path::Path::to_path_buf);
    }
    PaperLocate::Unmapped
}

fn vault_rel_for_catalog(vault_root: &Path, raw: &str) -> String {
    crate::fs::vault_relative(vault_root, raw).unwrap_or_default()
}

/// Fallback record when a paper folder has no sidecar: folder name as id/title.
fn minimal_record_for(dir: &Path, rel_path: &str) -> PaperRecord {
    let folder_name = dir
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(rel_path)
        .to_string();
    let mut record = PaperRecord::local_pdf(folder_name.clone(), folder_name).at_path(rel_path);
    // A folder-name fallback carries no import provenance.
    record.meta_source = None;
    record
}

/// Publication date at the precision its source provided.
struct PublicationDate {
    year: i32,
    month: Option<u32>,
    day: Option<u32>,
}

impl PublicationDate {
    /// Zero-padded `YYYY` / `YYYY-MM` / `YYYY-MM-DD`.
    fn canonical(&self) -> String {
        match (self.month, self.day) {
            (Some(month), Some(day)) => format!("{:04}-{:02}-{:02}", self.year, month, day),
            (Some(month), None) => format!("{:04}-{:02}", self.year, month),
            _ => format!("{:04}", self.year),
        }
    }
}

const DATE_SEPARATORS: &[char] = &['-', '/', '.', ' '];

/// `(value, index after it)` for up to two digits behind a separator.
fn number_after_separator(chars: &[char], at: usize) -> Option<(u32, usize)> {
    if !chars.get(at).is_some_and(|c| DATE_SEPARATORS.contains(c)) {
        return None;
    }
    let mut end = at + 1;
    while end < chars.len() && end < at + 3 && chars[end].is_ascii_digit() {
        end += 1;
    }
    let digits: String = chars[at + 1..end].iter().collect();
    digits.parse().ok().map(|value| (value, end))
}

/// Lenient partial-date parse: the first standalone 4-digit year in
/// `1000..=2100` wins, so `Spring 2017` and `2017-06-12T00:00:00Z` both yield a
/// usable date. A month/day behind a separator must be a real calendar value.
fn parse_publication_date(text: &str) -> Option<PublicationDate> {
    let chars: Vec<char> = text.trim().chars().collect();
    let mut year_at = None;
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
        let digits: String = chars[i..i + 4].iter().collect();
        let year: i32 = digits.parse().ok()?;
        if (1000..=2100).contains(&year) {
            year_at = Some((year, i + 4));
            break;
        }
    }
    let (year, after_year) = year_at?;

    let mut month = None;
    let mut day = None;
    if let Some((value, next)) = number_after_separator(&chars, after_year) {
        if !(1..=12).contains(&value) {
            return None;
        }
        month = Some(value);
        if let Some((value, _)) = number_after_separator(&chars, next) {
            if !(1..=31).contains(&value) {
                return None;
            }
            day = Some(value);
        }
    }
    if let (Some(month), Some(day)) = (month, day) {
        chrono::NaiveDate::from_ymd_opt(year, month, day)?;
    }
    Some(PublicationDate { year, month, day })
}

/// Manual metadata patch: `None` keeps the current value; a provided value is
/// trimmed and an empty string clears the column (stored as NULL).
#[derive(Debug, Default, Clone, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PaperMetaPatch {
    pub title: Option<String>,
    pub authors: Option<Vec<String>>,
    /// Publication date as text — `YYYY`, `YYYY-MM` or `YYYY-MM-DD` — so an
    /// empty string can clear it. `year` is derived from it.
    pub date: Option<String>,
    pub doi: Option<String>,
    pub arxiv_id: Option<String>,
    pub publication: Option<String>,
    pub journal_abbreviation: Option<String>,
    pub volume: Option<String>,
    pub issue: Option<String>,
    pub pages: Option<String>,
    pub publisher: Option<String>,
    #[serde(rename = "abstract")]
    pub abstract_text: Option<String>,
    pub pdf_url: Option<String>,
    pub html_url: Option<String>,
    pub code_repo: Option<String>,
    pub openreview_url: Option<String>,
}

/// Whether Edit Metadata has written `code_repo` for this paper.
/// A missing row is not manual. The column is not part of [`PaperRecord`].
pub fn code_repo_is_manual(vault_root: &Path, path: &str) -> Result<bool, AppError> {
    let path = crate::fs::normalize_rel_separators(path);
    with_catalog(vault_root, |conn| code_repo_is_manual_conn(conn, &path))
}

fn code_repo_is_manual_conn(conn: &Connection, path: &str) -> Result<bool, AppError> {
    let flagged: Option<i64> = conn
        .query_row(
            "SELECT code_repo_manual FROM papers WHERE path = ?1",
            params![path],
            |row| row.get(0),
        )
        .optional()?;
    Ok(flagged.unwrap_or(0) != 0)
}

/// Apply a manual metadata patch; returns the updated row.
/// Marks `meta_source = "manual"` so sync/rescan flows know the user edited it.
/// A title change appends the new title to NOTES.md frontmatter aliases
/// (best-effort, old aliases kept for wiki-link compatibility).
pub fn update_meta(
    vault_root: &Path,
    path: &str,
    patch: &PaperMetaPatch,
) -> Result<PaperRecord, AppError> {
    update_meta_checked(vault_root, path, patch, None, None, |_| Ok(()))
}

/// Check the caller's expected record inside the same write transaction as all edits.
pub fn update_meta_checked(
    vault_root: &Path,
    path: &str,
    patch: &PaperMetaPatch,
    is_read: Option<bool>,
    status: Option<&str>,
    check: impl FnOnce(&PaperRecord) -> Result<(), AppError>,
) -> Result<PaperRecord, AppError> {
    apply_meta_patch(
        vault_root,
        path,
        patch,
        is_read,
        status,
        check,
        VenueEdit::Replace,
    )
}

#[derive(Clone, Copy)]
enum VenueEdit {
    Replace,
    Backfill,
}

pub fn update_meta_backfilling_venue(
    vault_root: &Path,
    path: &str,
    patch: &PaperMetaPatch,
) -> Result<PaperRecord, AppError> {
    apply_meta_patch(
        vault_root,
        path,
        patch,
        None,
        None,
        |_| Ok(()),
        VenueEdit::Backfill,
    )
}

fn apply_meta_patch(
    vault_root: &Path,
    path: &str,
    patch: &PaperMetaPatch,
    is_read: Option<bool>,
    status: Option<&str>,
    check: impl FnOnce(&PaperRecord) -> Result<(), AppError>,
    venue_edit: VenueEdit,
) -> Result<PaperRecord, AppError> {
    let mut old_title = String::new();
    let mut title_changed = false;
    let updated = mutate_paper_inner(
        vault_root,
        path,
        |_, row| {
            check(row)?;
            let before = matches!(venue_edit, VenueEdit::Backfill).then(|| row.clone());
            if let Some(is_read) = is_read {
                row.is_read = is_read;
            }
            if let Some(status) = status {
                row.status = status.trim().to_owned();
            }
            fn norm(value: &str) -> Option<String> {
                let trimmed = value.trim();
                (!trimmed.is_empty()).then(|| trimmed.to_string())
            }

            if let Some(title) = patch.title.as_deref() {
                let title = title.trim();
                if title.is_empty() {
                    return Err(AppError::message("title cannot be empty"));
                }
                old_title = row.title.clone();
                title_changed = title != row.title;
                row.title = title.to_string();
            }
            if let Some(authors) = &patch.authors {
                row.authors = authors
                    .iter()
                    .map(|a| a.trim().to_string())
                    .filter(|a| !a.is_empty())
                    .collect();
            }
            if let Some(date) = patch.date.as_deref() {
                match norm(date) {
                    None => {
                        row.date = None;
                        row.year = None;
                    }
                    Some(text) => {
                        let parsed = parse_publication_date(&text).ok_or_else(|| {
                        AppError::message(
                            "date must be a year (YYYY), year-month (YYYY-MM) or full date (YYYY-MM-DD)",
                        )
                    })?;
                        row.year = Some(parsed.year);
                        row.date = Some(parsed.canonical());
                    }
                }
            }
            if let Some(v) = patch.doi.as_deref() {
                row.doi = norm(v);
            }
            if let Some(v) = patch.arxiv_id.as_deref() {
                row.arxiv_id = norm(v);
            }
            let previous_publication = row.publication.clone();
            if matches!(venue_edit, VenueEdit::Replace) {
                if let Some(value) = patch.publication.as_deref() {
                    row.replace_publication(norm(value));
                }
                if let Some(value) = patch.journal_abbreviation.as_deref() {
                    row.journal_abbreviation = norm(value);
                }
            } else {
                row.fill_publication_metadata(
                    patch.publication.as_deref(),
                    patch.journal_abbreviation.as_deref(),
                );
            }
            if row.publication != previous_publication {
                row.tags.retain(|tag| {
                    !tag.name
                        .trim()
                        .to_ascii_lowercase()
                        .starts_with("#easyscholar:")
                });
            }
            if let Some(v) = patch.volume.as_deref() {
                row.volume = norm(v);
            }
            if let Some(v) = patch.issue.as_deref() {
                row.issue = norm(v);
            }
            if let Some(v) = patch.pages.as_deref() {
                row.pages = norm(v);
            }
            if let Some(v) = patch.publisher.as_deref() {
                row.publisher = norm(v);
            }
            if let Some(v) = patch.abstract_text.as_deref() {
                row.abstract_text = norm(v);
            }
            if let Some(v) = patch.pdf_url.as_deref() {
                row.pdf_url = norm(v);
            }
            if let Some(v) = patch.html_url.as_deref() {
                row.html_url = norm(v);
            }
            if let Some(v) = patch.code_repo.as_deref() {
                row.code_repo = norm(v);
            }
            if let Some(v) = patch.openreview_url.as_deref() {
                row.openreview_url = norm(v);
            }

            if before.as_ref() == Some(row) {
                return Ok(false);
            }
            row.meta_source = Some("manual".to_string());
            Ok(true)
        },
        patch.code_repo.is_some(),
    )?;
    if title_changed {
        log::info!(
            target: "agentero::catalog",
            "paper title changed for {path}: old_title={:?}, new_title={:?}",
            old_title,
            updated.title
        );
        crate::features::wiki::sync_notes_title_and_alias(
            vault_root,
            &updated.path,
            &old_title,
            &updated.title,
        );
    }
    Ok(updated)
}

/// Set `is_read` for a paper path; returns the updated row.
pub fn set_is_read(vault_root: &Path, path: &str, is_read: bool) -> Result<PaperRecord, AppError> {
    mutate_paper(vault_root, path, |row| {
        row.is_read = is_read;
        Ok(())
    })
}

/// Replace tags for a paper path; returns the updated row.
/// Tags are trimmed, empty strings dropped, and de-duplicated case-insensitively
/// (first occurrence keeps its original casing).
pub fn set_tags(vault_root: &Path, path: &str, tags: &[PaperTag]) -> Result<PaperRecord, AppError> {
    mutate_paper(vault_root, path, |row| {
        row.tags = normalize_tags(tags);
        Ok(())
    })
}

/// Replace user tags while preserving internal `@zotero:` / `@arxiv:` tags.
/// This is the `paper tag set` / `paper_tag_set` semantics.
pub fn set_user_tags(
    vault_root: &Path,
    path: &str,
    tags: &[PaperTag],
) -> Result<PaperRecord, AppError> {
    set_user_tags_checked(vault_root, path, tags, |_| Ok(()))
}

pub fn set_user_tags_checked(
    vault_root: &Path,
    path: &str,
    tags: &[PaperTag],
    check: impl FnOnce(&PaperRecord) -> Result<(), AppError>,
) -> Result<PaperRecord, AppError> {
    mutate_paper(vault_root, path, |row| {
        check(row)?;
        let mut next: Vec<PaperTag> = row
            .tags
            .iter()
            .filter(|tag| is_internal_tag_name(&tag.name))
            .cloned()
            .collect();
        next.extend(tags.iter().cloned());
        row.tags = normalize_tags(&next);
        Ok(())
    })
}

/// Append tags to a paper (trim + case-insensitive dedupe). Returns the updated row.
pub fn add_tags(vault_root: &Path, path: &str, tags: &[PaperTag]) -> Result<PaperRecord, AppError> {
    mutate_paper(vault_root, path, |row| {
        row.tags.extend(tags.iter().cloned());
        row.tags = normalize_tags(&row.tags);
        Ok(())
    })
}

/// Remove tags from a paper (case-insensitive). Returns the updated row.
pub fn remove_tags(
    vault_root: &Path,
    path: &str,
    tags: &[String],
) -> Result<PaperRecord, AppError> {
    mutate_paper(vault_root, path, |row| {
        let drop: Vec<String> = tags
            .iter()
            .map(|t| t.trim().to_string())
            .filter(|t| !t.is_empty())
            .collect();
        row.tags
            .retain(|existing| !drop.iter().any(|d| d.eq_ignore_ascii_case(&existing.name)));
        Ok(())
    })
}

pub fn set_body_source(
    vault_root: &Path,
    path: &str,
    body: Option<(&str, &str)>,
) -> Result<PaperRecord, AppError> {
    mutate_paper(vault_root, path, |row| {
        row.body_source = body.map(|(source, _)| source.to_string());
        row.body_quality = body.map(|(_, quality)| quality.to_string());
        Ok(())
    })
}

pub fn mutate_paper(
    vault_root: &Path,
    path: &str,
    patch: impl FnOnce(&mut PaperRecord) -> Result<(), AppError>,
) -> Result<PaperRecord, AppError> {
    mutate_paper_if_changed(vault_root, path, |row| patch(row).map(|()| true))
}

/// Patch the current row; returning false leaves its timestamp and sidecar untouched.
pub fn mutate_paper_if_changed(
    vault_root: &Path,
    path: &str,
    patch: impl FnOnce(&mut PaperRecord) -> Result<bool, AppError>,
) -> Result<PaperRecord, AppError> {
    mutate_paper_inner(vault_root, path, |_, row| patch(row), false)
}

pub(crate) fn mutate_paper_with_code_repo_status(
    vault_root: &Path,
    path: &str,
    patch: impl FnOnce(&mut PaperRecord, bool) -> bool,
) -> Result<PaperRecord, AppError> {
    mutate_paper_inner(
        vault_root,
        path,
        |conn, row| {
            let manual = code_repo_is_manual_conn(conn, &row.path)?;
            Ok(patch(row, manual))
        },
        false,
    )
}

/// Keep the read/patch/write under one SQLite write reservation, including
/// writers in other processes (e.g. CLI alongside desktop). A deferred
/// transaction would allow a stale read before acquiring the write lock.
///
/// `mark_code_repo` records that Edit Metadata wrote `code_repo`, including a
/// clear. The flag lives beside the row so a later PDF scan does not put the
/// automatic value back. Upsert leaves the column alone.
fn mutate_paper_inner(
    vault_root: &Path,
    path: &str,
    patch: impl FnOnce(&Connection, &mut PaperRecord) -> Result<bool, AppError>,
    mark_code_repo: bool,
) -> Result<PaperRecord, AppError> {
    let path = crate::fs::normalize_rel_separators(path);
    let (persisted, changed) = with_catalog(vault_root, |conn| {
        let tx =
            rusqlite::Transaction::new_unchecked(conn, rusqlite::TransactionBehavior::Immediate)?;
        let mut row =
            get_conn(&tx, &path)?.ok_or_else(|| AppError::message("paper not found in catalog"))?;
        let changed = patch(&tx, &mut row)?;
        let mark_code_repo = mark_code_repo && !code_repo_is_manual_conn(&tx, &path)?;
        if changed || mark_code_repo {
            row.updated_at = crate::time::now_rfc3339_millis();
            upsert_conn_impl(&tx, &row, false)?;
            if mark_code_repo {
                tx.execute(
                    "UPDATE papers SET code_repo_manual = 1 WHERE path = ?1",
                    params![path],
                )?;
            }
        }
        let persisted =
            get_conn(&tx, &path)?.ok_or_else(|| AppError::message("paper not found in catalog"))?;
        tx.commit()?;
        Ok((persisted, changed || mark_code_repo))
    })?;
    // The durable pending path survives a failed projection.
    if changed {
        with_catalog(vault_root, |conn| {
            super::sidecar::retry_pending(vault_root, conn, Some(&persisted.path));
            Ok(())
        })?;
    }
    Ok(persisted)
}

/// Catalog-wide tag inventory entry (name + optional color + count).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TagCount {
    pub name: String,
    pub color: Option<String>,
    pub count: usize,
}

/// Unique tags across the catalog with occurrence counts (sorted by tag name).
/// First-seen casing is preserved; first non-empty color wins.
pub fn list_all_tags(vault_root: &Path) -> Result<Vec<TagCount>, AppError> {
    let rows = list_all(vault_root)?;
    // key = lowercase name → (display name, color, count)
    let mut map: std::collections::BTreeMap<String, (String, Option<String>, usize)> =
        std::collections::BTreeMap::new();
    for r in rows {
        for tag in r.tags {
            let key = tag.name.to_ascii_lowercase();
            map.entry(key)
                .and_modify(|(name, color, n)| {
                    *n += 1;
                    if color.is_none() {
                        *color = normalize_color(tag.color.as_deref());
                    }
                    let _ = name; // casing from first insert
                })
                .or_insert((tag.name, normalize_color(tag.color.as_deref()), 1));
        }
    }
    Ok(map
        .into_values()
        .map(|(name, color, count)| TagCount { name, color, count })
        .collect())
}

/// Catalog-wide tag inventory, optionally hiding internal `@zotero:` /
/// `@arxiv:` tags. Shared by CLI `paper tag list` and MCP `paper_tag_list`.
pub fn list_tags(vault_root: &Path, include_internal: bool) -> Result<Vec<TagCount>, AppError> {
    let mut tags = list_all_tags(vault_root)?;
    if !include_internal {
        tags.retain(|tag| !is_internal_tag_name(&tag.name));
    }
    Ok(tags)
}

/// True if the paper has every tag in `required` (exact match, case-insensitive).
pub fn paper_has_all_tags(paper: &PaperRecord, required: &[String]) -> bool {
    required.iter().all(|need| {
        let n = need.trim();
        if n.is_empty() {
            return true;
        }
        paper.tags.iter().any(|t| t.name.eq_ignore_ascii_case(n))
    })
}

pub fn normalize_tags(tags: &[PaperTag]) -> Vec<PaperTag> {
    let mut out: Vec<PaperTag> = Vec::new();
    for raw in tags {
        let t = raw.name.trim();
        if t.is_empty() {
            continue;
        }
        if let Some(existing) = out
            .iter_mut()
            .find(|existing| existing.name.eq_ignore_ascii_case(t))
        {
            // First-seen casing wins; fill color if the earlier entry had none.
            if existing.color.is_none() {
                existing.color = normalize_color(raw.color.as_deref());
            }
            continue;
        }
        out.push(PaperTag {
            name: t.to_string(),
            color: normalize_color(raw.color.as_deref()),
        });
    }
    out
}

/// Snapshot the paper row at `path` and any papers nested under `path/`.
/// Used by the recycle bin so a delete can be undone (see `services::trash`).
pub fn list_under_path(vault_root: &Path, path: &str) -> Result<Vec<PaperRecord>, AppError> {
    let path = crate::fs::normalize_rel_separators(path);
    if path.is_empty() {
        return Ok(Vec::new());
    }
    let like = crate::sqlite::descendant_path_pattern(&path);
    with_catalog(vault_root, |conn| {
        let mut stmt = conn
            .prepare(&format!(
                r#"
            SELECT {PAPER_COLUMNS}
            FROM papers
            WHERE path = ?1 OR path LIKE ?2 ESCAPE '!'
            ORDER BY path ASC
            "#,
            ))
            .map_err(AppError::from)?;
        let rows = stmt
            .query_map(params![path, like], map_row)
            .map_err(AppError::from)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(AppError::from)?;
        Ok(rows)
    })
}

/// Delete a paper row and any papers nested under `path/` (org folder delete).
/// Returns the number of catalog rows removed.
pub fn delete_under_path(vault_root: &Path, path: &str) -> Result<usize, AppError> {
    let path = crate::fs::normalize_rel_separators(path);
    if path.is_empty() {
        return Err(AppError::message("path is required"));
    }
    let like = crate::sqlite::descendant_path_pattern(&path);
    with_catalog(vault_root, |conn| {
        let n = conn
            .execute(
                "DELETE FROM papers WHERE path = ?1 OR path LIKE ?2 ESCAPE '!'",
                params![path, like],
            )
            .map_err(AppError::from)?;
        conn.execute(
            "DELETE FROM pdf_page_counts WHERE path = ?1 OR path LIKE ?2 ESCAPE '!'",
            params![path, like],
        )
        .map_err(AppError::from)?;
        Ok(n)
    })
}

/// Move a paper folder (and any papers nested under it) in the catalog by
/// rewriting the `from` path prefix to `to`. Returns the number of rows updated.
pub fn move_under_path(vault_root: &Path, from: &str, to: &str) -> Result<usize, AppError> {
    let from = crate::fs::normalize_rel_separators(from);
    let to = crate::fs::normalize_rel_separators(to);
    if from.is_empty() || to.is_empty() {
        return Err(AppError::message("from and to are required"));
    }
    let like = crate::sqlite::descendant_path_pattern(&from);
    let now = crate::time::now_rfc3339_millis();
    // Exact row -> `to`; nested rows -> `to` + the suffix after `from`.
    // substr uses a 1-based CHARACTER index so non-ASCII folder names are safe.
    let offset = from.chars().count() as i64 + 1;
    with_catalog(vault_root, |conn| {
        let tx =
            rusqlite::Transaction::new_unchecked(conn, rusqlite::TransactionBehavior::Immediate)?;
        let n = tx
            .execute(
                "UPDATE papers SET path = ?1 || substr(path, ?2), updated_at = ?3 \
                 WHERE path = ?4 OR path LIKE ?5 ESCAPE '!'",
                params![to, offset, now, from, like],
            )
            .map_err(AppError::from)?;
        tx.execute(
            "UPDATE pdf_page_counts SET path = ?1 || substr(path, ?2) \
             WHERE path = ?3 OR path LIKE ?4 ESCAPE '!'",
            params![to, offset, from, like],
        )
        .map_err(AppError::from)?;
        tx.commit()?;
        Ok(n)
    })
}

/// Remove catalog rows whose paper folder no longer exists on disk (orphans left
/// by deleting folders outside the app). Returns the number of rows removed.
pub fn prune_missing(vault_root: &Path) -> Result<usize, AppError> {
    with_catalog(vault_root, |conn| {
        let mut stmt = conn
            .prepare("SELECT path FROM papers")
            .map_err(AppError::from)?;
        let paths = stmt
            .query_map([], |r| r.get::<_, String>(0))
            .map_err(AppError::from)?
            .collect::<Result<Vec<String>, _>>()
            .map_err(AppError::from)?;
        drop(stmt);
        let mut removed = 0usize;
        for path in paths {
            if !vault_root.join(&path).is_dir() {
                removed += conn
                    .execute("DELETE FROM papers WHERE path = ?1", params![path])
                    .map_err(AppError::from)?;
            }
        }
        Ok(removed)
    })
}

/// Cached PDF page counts keyed by vault-relative paper path.
/// Lets the reading heatmap skip reopening every PDF just to count pages.
pub fn list_page_counts(
    vault_root: &Path,
) -> Result<std::collections::HashMap<String, i64>, AppError> {
    with_catalog(vault_root, |conn| {
        let mut stmt = conn
            .prepare("SELECT path, page_count FROM pdf_page_counts")
            .map_err(AppError::from)?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))
            .map_err(AppError::from)?
            .collect::<Result<std::collections::HashMap<_, _>, _>>()
            .map_err(AppError::from)?;
        Ok(rows)
    })
}

/// Cached page count for one paper path, if a probe ever recorded it.
pub fn get_page_count(vault_root: &Path, path: &str) -> Result<Option<i64>, AppError> {
    let path = crate::fs::normalize_rel_separators(path);
    with_catalog(vault_root, |conn| {
        let mut stmt = conn
            .prepare("SELECT page_count FROM pdf_page_counts WHERE path = ?1")
            .map_err(AppError::from)?;
        let mut rows = stmt
            .query_map(params![path], |row| row.get::<_, i64>(0))
            .map_err(AppError::from)?;
        match rows.next() {
            Some(value) => Ok(Some(value.map_err(AppError::from)?)),
            None => Ok(None),
        }
    })
}

/// Batch-upsert cached page counts. Deliberately does not touch `papers`
/// (no `updated_at` bump) so caching never reorders the library.
pub fn set_page_counts(vault_root: &Path, counts: &[(String, i64)]) -> Result<(), AppError> {
    if counts.is_empty() {
        return Ok(());
    }
    with_catalog(vault_root, |conn| {
        let tx = conn.unchecked_transaction().map_err(AppError::from)?;
        {
            let mut stmt = tx
                .prepare(
                    "INSERT INTO pdf_page_counts (path, page_count) VALUES (?1, ?2) \
                     ON CONFLICT(path) DO UPDATE SET page_count = excluded.page_count",
                )
                .map_err(AppError::from)?;
            for (path, count) in counts {
                stmt.execute(params![path, count]).map_err(AppError::from)?;
            }
        }
        tx.commit().map_err(AppError::from)?;
        Ok(())
    })
}

// Reconciliation imports an existing disk representation; it must not generate
// a new sidecar for NOTES-only papers or turn a sync download into a new upload.
fn import_disk_row(conn: &Connection, record: &PaperRecord) -> Result<PaperRecord, AppError> {
    let tx = conn.unchecked_transaction()?;
    let persisted = upsert_conn(&tx, record)?;
    tx.execute(
        "DELETE FROM pending_sidecars WHERE path = ?1",
        [&persisted.path],
    )?;
    tx.commit()?;
    Ok(persisted)
}

/// Single funnel for catalog writes. `path` is normalized and required here:
/// an empty one upserts a row whose sidecar would land on the vault root.
fn upsert_conn(conn: &Connection, r: &PaperRecord) -> Result<PaperRecord, AppError> {
    upsert_conn_impl(conn, r, true)
}

fn upsert_conn_impl(
    conn: &Connection,
    r: &PaperRecord,
    inherit_custom_props_if_empty: bool,
) -> Result<PaperRecord, AppError> {
    let mut r = r.clone();
    r.path = crate::fs::normalize_rel_separators(&r.path);
    if r.path.is_empty() {
        return Err(AppError::message(format!(
            "paper record missing vault-relative path (id `{}`)",
            r.id
        )));
    }
    // Merge protection: preserve existing custom_props if new record has none.
    if inherit_custom_props_if_empty && r.custom_props.is_empty() {
        if let Ok(Some(existing)) = get_conn(conn, &r.path) {
            if !existing.custom_props.is_empty() {
                r.custom_props = existing.custom_props;
            }
        }
    }
    // Legacy sidecars may carry second-precision timestamps; normalize on the
    // write path so Secs/Millis never mix inside the string-ordered catalog.
    if let Some(fixed) = crate::time::normalize_rfc3339_millis(&r.updated_at) {
        r.updated_at = fixed;
    }
    if let Some(fixed) = crate::time::normalize_rfc3339_millis(&r.added_at) {
        r.added_at = fixed;
    }
    let authors_json =
        serde_json::to_string(&r.authors).map_err(|e| AppError::message(e.to_string()))?;
    let tags_json = serde_json::to_string(&r.tags).map_err(|e| AppError::message(e.to_string()))?;
    let creators_json = r
        .creators
        .as_ref()
        .map(serde_json::to_string)
        .transpose()
        .map_err(|e| AppError::message(e.to_string()))?;
    let custom_props_json =
        serde_json::to_string(&r.custom_props).map_err(|e| AppError::message(e.to_string()))?;

    conn.execute(
        &format!(
            r#"
        INSERT INTO papers ({PAPER_COLUMNS}) VALUES (
            ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8,
            ?9, ?10, ?11, ?12, ?13,
            ?14, ?15, ?16, ?17, ?18, ?19,
            ?20, ?21,
            ?22, ?23, ?24, ?25, ?26, ?27, ?28, ?29, ?30,
            ?31, ?32, ?33, ?34, ?35, ?36, ?37,
            ?38, ?39, ?40, ?41, ?42, ?43, ?44
        )
        ON CONFLICT(path) DO UPDATE SET
            id = excluded.id,
            type = excluded.type,
            title = excluded.title,
            authors_json = excluded.authors_json,
            year = excluded.year,
            abstract = excluded.abstract,
            tags_json = excluded.tags_json,
            arxiv_id = excluded.arxiv_id,
            doi = excluded.doi,
            pdf_url = excluded.pdf_url,
            html_url = excluded.html_url,
            source_url = excluded.source_url,
            body_source = excluded.body_source,
            body_quality = excluded.body_quality,
            bibtex_key = excluded.bibtex_key,
            citation_count = excluded.citation_count,
            status = excluded.status,
            summary = excluded.summary,
            updated_at = excluded.updated_at,
            creators_json = excluded.creators_json,
            date = excluded.date,
            isbn = excluded.isbn,
            issn = excluded.issn,
            pmid = excluded.pmid,
            publication = excluded.publication,
            volume = excluded.volume,
            issue = excluded.issue,
            pages = excluded.pages,
            publisher = excluded.publisher,
            place = excluded.place,
            series = excluded.series,
            language = excluded.language,
            zotero_item_type = excluded.zotero_item_type,
            meta_source = excluded.meta_source,
            extra = excluded.extra,
            is_read = excluded.is_read,
            zotero_item_id = excluded.zotero_item_id,
            zotero_last_synced = excluded.zotero_last_synced,
            code_repo = excluded.code_repo,
            openreview_url = excluded.openreview_url,
            custom_props_json = excluded.custom_props_json,
            journal_abbreviation = excluded.journal_abbreviation
        "#,
        ),
        params![
            r.path,
            r.id,
            r.paper_type,
            r.title,
            authors_json,
            r.year,
            r.abstract_text,
            tags_json,
            r.arxiv_id,
            r.doi,
            r.pdf_url,
            r.html_url,
            r.source_url,
            r.body_source,
            r.body_quality,
            r.bibtex_key,
            r.citation_count,
            r.status,
            r.summary,
            r.added_at,
            r.updated_at,
            creators_json,
            r.date,
            r.isbn,
            r.issn,
            r.pmid,
            r.publication,
            r.volume,
            r.issue,
            r.pages,
            r.publisher,
            r.place,
            r.series,
            r.language,
            r.zotero_item_type,
            r.meta_source,
            r.extra,
            if r.is_read { 1i32 } else { 0i32 },
            r.zotero_item_id,
            r.zotero_last_synced,
            r.code_repo,
            r.openreview_url,
            custom_props_json,
            r.journal_abbreviation,
        ],
    )
    .map_err(AppError::from)?;
    Ok(r)
}

fn map_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<PaperRecord> {
    let authors_json: String = row.get(4)?;
    let tags_json: String = row.get(7)?;
    let creators_json: Option<String> = row.get(21)?;
    let is_read_i: i32 = row.get(37)?;
    let zotero_item_id: Option<i64> = row.get(38)?;
    let zotero_last_synced: Option<String> = row.get(39)?;
    let code_repo: Option<String> = row.get(40)?;
    let openreview_url: Option<String> = row.get(41)?;
    let custom_props_json: Option<String> = row.get(42)?;
    let custom_props = custom_props_json
        .as_deref()
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or_default();
    Ok(PaperRecord {
        path: row.get(0)?,
        id: row.get(1)?,
        paper_type: row.get(2)?,
        title: row.get(3)?,
        authors: serde_json::from_str(&authors_json).unwrap_or_default(),
        year: row.get(5)?,
        abstract_text: row.get(6)?,
        tags: serde_json::from_str(&tags_json).unwrap_or_default(),
        arxiv_id: row.get(8)?,
        doi: row.get(9)?,
        pdf_url: row.get(10)?,
        html_url: row.get(11)?,
        source_url: row.get(12)?,
        body_source: row.get(13)?,
        body_quality: row.get(14)?,
        bibtex_key: row.get(15)?,
        citation_count: row.get(16)?,
        status: row.get(17)?,
        summary: row.get(18)?,
        added_at: row.get(19)?,
        updated_at: row.get(20)?,
        creators: creators_json
            .as_deref()
            .and_then(|s| serde_json::from_str(s).ok()),
        date: row.get(22)?,
        isbn: row.get(23)?,
        issn: row.get(24)?,
        pmid: row.get(25)?,
        publication: row.get(26)?,
        journal_abbreviation: row.get(43)?,
        volume: row.get(27)?,
        issue: row.get(28)?,
        pages: row.get(29)?,
        publisher: row.get(30)?,
        place: row.get(31)?,
        series: row.get(32)?,
        language: row.get(33)?,
        zotero_item_type: row.get(34)?,
        meta_source: row.get(35)?,
        extra: row.get(36)?,
        is_read: is_read_i != 0,
        zotero_item_id,
        zotero_last_synced,
        code_repo,
        openreview_url,
        custom_props,
    })
}

pub(crate) fn get_conn(conn: &Connection, path: &str) -> Result<Option<PaperRecord>, AppError> {
    let mut stmt = conn
        .prepare(&format!(
            r#"
            SELECT {PAPER_COLUMNS}
            FROM papers WHERE path = ?1
            "#,
        ))
        .map_err(AppError::from)?;

    let row = stmt
        .query_row(params![path], map_row)
        .optional()
        .map_err(AppError::from)?;

    Ok(row)
}

pub fn mutate_paper_custom_props(
    vault_root: &Path,
    path: &str,
    patch: impl FnOnce(&mut std::collections::HashMap<String, String>),
) -> Result<PaperRecord, AppError> {
    mutate_paper(vault_root, path, |row| {
        patch(&mut row.custom_props);
        Ok(())
    })
}

pub fn direct_update_paper_custom_props(
    vault_root: &Path,
    path: &str,
    props: &std::collections::HashMap<String, String>,
) -> Result<PaperRecord, AppError> {
    mutate_paper(vault_root, path, |row| {
        row.custom_props = props.clone();
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::super::schema::{catalog_open_count, ensure_catalog};
    use super::*;
    use std::env;

    fn insert(conn: &Connection, path: &str) {
        conn.execute(
            "INSERT INTO papers (path, id, type, title, added_at, updated_at) \
             VALUES (?1, ?2, 'article', ?2, 't', 't')",
            params![path, path],
        )
        .unwrap();
    }

    #[test]
    fn path_prefix_crud_treats_wildcards_and_escape_as_literals() {
        let root = tempfile::tempdir().unwrap();
        let conn = ensure_catalog(root.path()).unwrap();
        let from = "papers/a%_!论文";
        let to = "papers/moved%_!论文";
        let matching = [
            from.to_string(),
            format!("{from}/child"),
            format!("{from}/child/deep"),
        ];
        let siblings = [
            "papers/aXY!论文/child",
            "papers/a%_!论文-more/child",
            "papers/a%_论文/child",
            "papers/other/a%_!论文/child",
            "papers/movedXY!论文/child",
            "papers/moved%_!论文-more/child",
        ];
        for path in matching.iter().map(String::as_str).chain(siblings) {
            insert(&conn, path);
            set_page_counts(root.path(), &[(path.to_string(), 7)]).unwrap();
        }
        let source_windows = from.replace('/', "\\");
        let listed = list_under_path(root.path(), &source_windows).unwrap();
        assert_eq!(
            listed
                .iter()
                .map(|row| row.path.as_str())
                .collect::<Vec<_>>(),
            matching.iter().map(String::as_str).collect::<Vec<_>>()
        );
        assert_eq!(
            move_under_path(root.path(), &source_windows, &to.replace('/', "\\")).unwrap(),
            3
        );
        for path in &matching {
            let moved = path.replacen(from, to, 1);
            assert!(get_by_path(root.path(), path).unwrap().is_none());
            assert!(get_by_path(root.path(), &moved).unwrap().is_some());
            assert_eq!(
                conn.query_row(
                    "SELECT page_count FROM pdf_page_counts WHERE path=?1",
                    [&moved],
                    |r| r.get::<_, i64>(0)
                )
                .unwrap(),
                7
            );
        }
        assert_eq!(
            delete_under_path(root.path(), &to.replace('/', "\\")).unwrap(),
            3
        );
        assert!(list_under_path(root.path(), to).unwrap().is_empty());
        for path in siblings {
            assert!(get_by_path(root.path(), path).unwrap().is_some());
            assert_eq!(
                conn.query_row(
                    "SELECT page_count FROM pdf_page_counts WHERE path=?1",
                    [path],
                    |r| r.get::<_, i64>(0)
                )
                .unwrap(),
                7
            );
        }
        assert_eq!(
            conn.query_row("SELECT count(*) FROM pdf_page_counts", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            siblings.len() as i64
        );
        super::super::evict_catalog_conn(root.path());
    }

    #[test]
    fn move_under_path_rewrites_prefix() {
        let dir = env::temp_dir().join(format!("agentero-move-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        {
            let conn = ensure_catalog(&dir).unwrap();
            insert(&conn, "papers/a");
            insert(&conn, "papers/nlp/b");
            insert(&conn, "papers/other/c");
        }
        // Org folder move rewrites nested paper rows.
        assert_eq!(
            move_under_path(&dir, "papers/nlp", "papers/archive/nlp").unwrap(),
            1
        );
        // Leaf paper move rewrites the exact row.
        assert_eq!(
            move_under_path(&dir, "papers/a", "papers/archive/a").unwrap(),
            1
        );

        let conn = ensure_catalog(&dir).unwrap();
        let count = |p: &str| -> i64 {
            conn.query_row(
                "SELECT COUNT(*) FROM papers WHERE path = ?1",
                params![p],
                |r| r.get(0),
            )
            .unwrap()
        };
        assert_eq!(count("papers/archive/nlp/b"), 1);
        assert_eq!(count("papers/archive/a"), 1);
        assert_eq!(count("papers/other/c"), 1);
        assert_eq!(count("papers/nlp/b"), 0);
        assert_eq!(count("papers/a"), 0);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn paper_patch_reserves_writer_before_read_modify_write() {
        let dir = env::temp_dir().join(format!("agentero-patch-lock-{}", uuid::Uuid::new_v4()));
        let other = ensure_catalog(&dir).unwrap();
        insert(&other, "papers/x");
        other.busy_timeout(std::time::Duration::ZERO).unwrap();

        let updated = mutate_paper(&dir, "papers\\x", |row| {
            // An independent connection models a CLI writer. The reservation
            // must already exist while a patch computes from the current row.
            let err = other.execute_batch("BEGIN IMMEDIATE").unwrap_err();
            assert_eq!(
                err.sqlite_error_code(),
                Some(rusqlite::ErrorCode::DatabaseBusy)
            );
            row.is_read = true;
            Ok(())
        })
        .unwrap();
        assert!(updated.is_read);
        assert_eq!(updated.path, "papers/x");
        assert!(get_conn(&other, "papers/x").unwrap().unwrap().is_read);

        // Both success and validation failure release the write reservation.
        let err = mutate_paper(&dir, "papers/x", |row| {
            row.is_read = false;
            Err(AppError::message("invalid patch"))
        });
        assert!(err.is_err());
        other.execute_batch("BEGIN IMMEDIATE; COMMIT;").unwrap();
        assert!(get_conn(&other, "papers/x").unwrap().unwrap().is_read);
        super::super::evict_catalog_conn(&dir);
        drop(other);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn user_tag_replace_keeps_internal_tags_and_inventory_filters_them() {
        let dir = env::temp_dir().join(format!("agentero-tag-replace-{}", uuid::Uuid::new_v4()));
        let conn = ensure_catalog(&dir).unwrap();
        insert(&conn, "papers/x");
        drop(conn);
        set_tags(
            &dir,
            "papers/x",
            &[PaperTag::new("@zotero:ABCD"), PaperTag::new("old")],
        )
        .unwrap();

        let row = set_user_tags(&dir, "papers/x", &[PaperTag::new("new")]).unwrap();
        let names: Vec<_> = row.tags.iter().map(|tag| tag.name.as_str()).collect();
        assert_eq!(names, vec!["@zotero:ABCD", "new"]);

        let public = list_tags(&dir, false).unwrap();
        assert_eq!(public.len(), 1);
        assert_eq!(public[0].name, "new");
        let all = list_tags(&dir, true).unwrap();
        assert_eq!(all.len(), 2);

        super::super::evict_catalog_conn(&dir);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn concurrent_paper_patches_preserve_fields_and_tag_sets() {
        use std::sync::{Arc, Barrier};
        let dir = env::temp_dir().join(format!(
            "agentero-patch-concurrent-{}",
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(dir.join("papers/x")).unwrap();
        let conn = ensure_catalog(&dir).unwrap();
        insert(&conn, "papers/x");
        drop(conn);
        let count = 32;
        let initial: Vec<_> = (0..count)
            .map(|i| PaperTag::new(format!("remove-{i}")))
            .collect();
        set_tags(&dir, "papers/x", &initial).unwrap();
        let barrier = Arc::new(Barrier::new(4));
        std::thread::scope(|scope| {
            for worker in 0..4 {
                let dir = &dir;
                let barrier = Arc::clone(&barrier);
                scope.spawn(move || {
                    for i in 0..count {
                        barrier.wait();
                        match worker {
                            0 => {
                                add_tags(dir, "papers/x", &[PaperTag::new(format!("add-{i}"))])
                                    .unwrap();
                            }
                            1 => {
                                remove_tags(dir, "papers/x", &[format!("REMOVE-{i}")]).unwrap();
                            }
                            2 => {
                                update_meta(
                                    dir,
                                    "papers/x",
                                    &PaperMetaPatch {
                                        publication: Some(format!("Journal {i}")),
                                        ..Default::default()
                                    },
                                )
                                .unwrap();
                            }
                            _ => {
                                set_is_read(dir, "papers/x", true).unwrap();
                            }
                        }
                    }
                });
            }
        });
        let row = get_by_path(&dir, "papers/x").unwrap().unwrap();
        assert!(row.is_read);
        assert_eq!(row.publication.as_deref(), Some("Journal 31"));
        assert_eq!(row.tags.len(), count);
        assert_eq!(
            serde_json::to_value(super::super::sidecar::read_sidecar(&dir, "papers/x").unwrap())
                .unwrap(),
            serde_json::to_value(&row).unwrap()
        );
        for i in 0..count {
            assert!(row.tags.iter().any(|tag| tag.name == format!("add-{i}")));
        }
        super::super::evict_catalog_conn(&dir);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn update_meta_patches_fields_and_syncs_aliases() {
        let dir = env::temp_dir().join(format!("agentero-update-meta-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let paper_dir = dir.join("papers").join("x");
        fs::create_dir_all(&paper_dir).unwrap();
        fs::write(
            paper_dir.join("NOTES.md"),
            "---\naliases:\n  - \"Old Title\"\n---\n# Old Title\n",
        )
        .unwrap();
        {
            let conn = ensure_catalog(&dir).unwrap();
            conn.execute(
                "INSERT INTO papers (path, id, type, title, doi, added_at, updated_at) \
                 VALUES ('papers/x', 'x', 'article', 'Old Title', '10.1/old', 't', 't')",
                [],
            )
            .unwrap();
        }

        // Patch semantics: provided fields update, omitted fields stay.
        let row = update_meta(
            &dir,
            "papers/x",
            &PaperMetaPatch {
                title: Some("New Title".into()),
                authors: Some(vec![" A ".into(), "".into(), "B".into()]),
                date: Some("2024-06-12".into()),
                publication: Some("NeurIPS".into()),
                code_repo: Some("https://github.com/foo/bar".into()),
                openreview_url: Some("  https://openreview.net/forum?id=paper  ".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(row.title, "New Title");
        assert_eq!(row.authors, vec!["A".to_string(), "B".to_string()]);
        assert_eq!(row.date.as_deref(), Some("2024-06-12"));
        // `year` is derived from the date.
        assert_eq!(row.year, Some(2024));
        assert_eq!(row.publication.as_deref(), Some("NeurIPS"));
        assert_eq!(row.doi.as_deref(), Some("10.1/old")); // untouched
        assert_eq!(row.code_repo.as_deref(), Some("https://github.com/foo/bar"));
        assert_eq!(
            get_by_path(&dir, "papers/x")
                .unwrap()
                .unwrap()
                .openreview_url
                .as_deref(),
            Some("https://openreview.net/forum?id=paper")
        );
        assert_eq!(
            super::super::sidecar::read_sidecar(&dir, "papers/x")
                .unwrap()
                .openreview_url,
            row.openreview_url
        );
        assert_eq!(row.meta_source.as_deref(), Some("manual"));

        // New title appended to aliases; old alias kept.
        let notes = fs::read_to_string(paper_dir.join("NOTES.md")).unwrap();
        assert!(notes.contains("Old Title"));
        assert!(notes.contains("New Title"));

        // Partial precision is kept as typed (padded); ISO timestamps accepted.
        let row = update_meta(
            &dir,
            "papers/x",
            &PaperMetaPatch {
                date: Some(" 2019-7 ".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(row.date.as_deref(), Some("2019-07"));
        assert_eq!(row.year, Some(2019));
        assert_eq!(
            row.openreview_url.as_deref(),
            Some("https://openreview.net/forum?id=paper")
        );
        let row = update_meta(
            &dir,
            "papers/x",
            &PaperMetaPatch {
                date: Some("2017-06-12T00:00:00Z".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(row.date.as_deref(), Some("2017-06-12"));

        // Empty string clears a column; empty date clears date and year.
        let row = update_meta(
            &dir,
            "papers/x",
            &PaperMetaPatch {
                doi: Some("  ".into()),
                date: Some("".into()),
                code_repo: Some("  ".into()),
                openreview_url: Some("  ".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(row.doi, None);
        assert_eq!(row.date, None);
        assert_eq!(row.year, None);
        assert_eq!(row.code_repo, None);
        assert_eq!(row.openreview_url, None);
        assert_eq!(
            get_by_path(&dir, "papers/x")
                .unwrap()
                .unwrap()
                .openreview_url,
            None
        );
        assert_eq!(
            super::super::sidecar::read_sidecar(&dir, "papers/x")
                .unwrap()
                .openreview_url,
            None
        );

        // Validation errors.
        assert!(update_meta(
            &dir,
            "papers/x",
            &PaperMetaPatch {
                title: Some("  ".into()),
                ..Default::default()
            },
        )
        .is_err());
        for bad in ["99", "n.d.", "2024-13", "2024-02-30", "12000"] {
            assert!(
                update_meta(
                    &dir,
                    "papers/x",
                    &PaperMetaPatch {
                        date: Some(bad.into()),
                        ..Default::default()
                    },
                )
                .is_err(),
                "{bad} should be rejected"
            );
        }
        assert!(update_meta(&dir, "papers/missing", &PaperMetaPatch::default()).is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn internal_arxiv_tags_are_hidden() {
        assert!(is_internal_tag_name("@zotero:imported"));
        assert!(is_internal_tag_name(
            "@arxiv:Computer Science - Machine Learning"
        ));
        assert!(is_internal_tag_name("Computer Science - Machine Learning"));
        assert!(is_internal_tag_name("Statistics - Machine Learning"));
        assert!(is_arxiv_category_label("High Energy Physics - Theory"));
        assert!(!is_internal_tag_name("survey"));
        assert!(!is_arxiv_category_label("Machine Learning"));
        assert_eq!(
            hide_arxiv_category_tag("Computer Science - Machine Learning"),
            "@arxiv:Computer Science - Machine Learning"
        );
        assert_eq!(hide_arxiv_category_tag("survey"), "survey");
        assert_eq!(hide_arxiv_category_tag("@arxiv:cs.LG"), "@arxiv:cs.LG");
        assert_eq!(
            hide_arxiv_category_tag("@zotero:Computer Science - Machine Learning"),
            "@zotero:Computer Science - Machine Learning"
        );
    }

    #[test]
    fn normalize_tags_trims_dedupes_case_insensitive() {
        let tags = normalize_tags(&[
            PaperTag {
                name: "  NLP ".into(),
                color: Some("green".into()),
            },
            "nlp".into(),
            "".into(),
            "  ".into(),
            "RL".into(),
            "rl".into(),
            "CV".into(),
        ]);
        assert_eq!(
            tags,
            vec![
                PaperTag {
                    name: "NLP".into(),
                    color: Some("green".into()),
                },
                PaperTag::new("RL"),
                PaperTag::new("CV"),
            ]
        );
    }

    #[test]
    fn paper_tag_json_roundtrip_string_and_object() {
        let raw = r#"["NLP",{"name":"survey","color":"red"},"x"]"#;
        let tags: Vec<PaperTag> = serde_json::from_str(raw).unwrap();
        assert_eq!(tags[0], PaperTag::new("NLP"));
        assert_eq!(
            tags[1],
            PaperTag {
                name: "survey".into(),
                color: Some("red".into()),
            }
        );
        let out = serde_json::to_string(&tags).unwrap();
        assert!(out.contains(r#""NLP""#));
        assert!(out.contains(r#""color":"red""#));
    }

    #[test]
    fn paper_has_all_tags_and_match() {
        let mut p = PaperRecord {
            path: "papers/x".into(),
            id: "x".into(),
            paper_type: PaperKind::Other,
            title: "T".into(),
            authors: vec![],
            creators: None,
            year: None,
            date: None,
            abstract_text: None,
            tags: vec![PaperTag::new("NLP"), PaperTag::new("rl")],
            arxiv_id: None,
            doi: None,
            isbn: None,
            issn: None,
            pmid: None,
            publication: None,
            journal_abbreviation: None,
            volume: None,
            issue: None,
            pages: None,
            publisher: None,
            place: None,
            series: None,
            language: None,
            pdf_url: None,
            html_url: None,
            source_url: None,
            code_repo: None,
            openreview_url: None,
            body_source: None,
            body_quality: None,
            bibtex_key: None,
            citation_count: None,
            zotero_item_type: None,
            meta_source: None,
            extra: None,
            summary: None,
            status: "completed".into(),
            is_read: false,
            zotero_item_id: None,
            zotero_last_synced: None,
            custom_props: Default::default(),
            added_at: "t".into(),
            updated_at: "t".into(),
        };
        assert!(paper_has_all_tags(&p, &["nlp".into(), "RL".into()]));
        assert!(!paper_has_all_tags(&p, &["nlp".into(), "cv".into()]));
        p.tags.clear();
        assert!(paper_has_all_tags(&p, &[]));
    }

    #[test]
    fn lookup_backfills_missing_full_name_without_replacing_the_abbreviation() {
        let vault = tempfile::tempdir().unwrap();
        for (id, original_publication, source_abbreviation) in [
            ("no-short-name", None, None),
            ("with-short-name", None, Some("Phys. Rev. B")),
            ("blank-full-name", Some("  "), Some("Phys. Rev. B")),
        ] {
            let path = format!("papers/{id}");
            let mut paper = PaperRecord::local_pdf(id.into(), "Example".into()).at_path(&path);
            paper.publication = original_publication.map(str::to_owned);
            paper.journal_abbreviation = Some("PRB".into());
            fs::create_dir_all(vault.path().join(&path)).unwrap();
            upsert_paper(vault.path(), &paper).unwrap();

            let updated = update_meta_backfilling_venue(
                vault.path(),
                &path,
                &PaperMetaPatch {
                    publication: Some("Physical Review B".into()),
                    journal_abbreviation: source_abbreviation.map(str::to_owned),
                    ..Default::default()
                },
            )
            .unwrap();
            assert_eq!(updated.publication.as_deref(), Some("Physical Review B"));
            assert_eq!(updated.journal_abbreviation.as_deref(), Some("PRB"));
            assert_eq!(
                super::super::sidecar::read_sidecar(vault.path(), &path),
                Some(updated)
            );
        }
    }

    #[test]
    fn lookup_rejected_or_unchanged_venue_skips_writing() {
        let vault = tempfile::tempdir().unwrap();
        let root = vault.path();
        let path = "papers/review";
        let mut paper = PaperRecord::local_pdf("review".into(), "Review".into()).at_path(path);
        paper.publication = Some("Physical Review B".into());
        paper.journal_abbreviation = Some("PRB".into());
        paper.updated_at = "2000-01-01T00:00:00.000Z".into();
        fs::create_dir_all(root.join(path)).unwrap();
        upsert_paper(root, &paper).unwrap();

        for publication in ["Physical Review B", "Physical Review Letters"] {
            let updated = update_meta_backfilling_venue(
                root,
                path,
                &PaperMetaPatch {
                    title: Some(paper.title.clone()),
                    publication: Some(publication.into()),
                    journal_abbreviation: Some("Provider abbreviation".into()),
                    ..Default::default()
                },
            )
            .unwrap();
            assert_eq!(updated, paper);
            assert_eq!(
                super::super::sidecar::read_sidecar(root, path),
                Some(paper.clone())
            );
        }
    }

    #[test]
    fn journal_abbreviation_roundtrips_through_patch_sidecar_and_rebuild() {
        let vault = tempfile::tempdir().unwrap();
        let root = vault.path();
        let path = "papers/review";
        let folder = root.join(path);
        fs::create_dir_all(&folder).unwrap();
        fs::write(folder.join("NOTES.md"), "# Notes\n").unwrap();
        fs::write(
            folder.join("metadata.json"),
            r#"{
                "id": "review", "type": "doi", "title": "Example", "authors": ["A. Author"],
                "publication": "Physical Review B", "doi": "10.1103/PhysRevB.103.224505",
                "status": "completed", "added_at": "2026-01-01T00:00:00.000Z",
                "updated_at": "2026-01-02T00:00:00.000Z"
            }"#,
        )
        .unwrap();
        assert_eq!(rebuild_from_disk(root).unwrap(), 1);
        let original = get_by_path(root, path).unwrap().unwrap();
        assert_eq!(original.journal_abbreviation, None);
        assert_eq!(original.publication.as_deref(), Some("Physical Review B"));

        let patch: PaperMetaPatch =
            serde_json::from_value(serde_json::json!({"journalAbbreviation": "Phys. Rev. B"}))
                .unwrap();
        let updated = update_meta(root, path, &patch).unwrap();
        let wire = serde_json::to_value(&updated).unwrap();
        assert_eq!(wire["journal_abbreviation"], "Phys. Rev. B");
        assert!(wire.get("journalAbbreviation").is_none());
        let decoded: PaperRecord = serde_json::from_value(wire).unwrap();
        assert_eq!(
            decoded.journal_abbreviation.as_deref(),
            Some("Phys. Rev. B")
        );
        let stored = get_by_path(root, path).unwrap().unwrap();
        assert_eq!(stored.journal_abbreviation, updated.journal_abbreviation);
        let unchanged = update_meta(root, path, &PaperMetaPatch::default()).unwrap();
        assert_eq!(unchanged.journal_abbreviation, stored.journal_abbreviation);

        assert_eq!(delete_under_path(root, path).unwrap(), 1);
        assert_eq!(rebuild_from_disk(root).unwrap(), 1);
        let restored = get_by_path(root, path).unwrap().unwrap();
        assert_eq!(restored.journal_abbreviation, stored.journal_abbreviation);
        assert_eq!(restored.publication, original.publication);
        assert_eq!(restored.doi, original.doi);

        let patch: PaperMetaPatch =
            serde_json::from_value(serde_json::json!({"journalAbbreviation": ""})).unwrap();
        let cleared = update_meta(root, path, &patch).unwrap();
        assert_eq!(cleared.journal_abbreviation, None);
        let stored = get_by_path(root, path).unwrap().unwrap();
        assert_eq!(stored.journal_abbreviation, None);
        assert_eq!(stored.publication, original.publication);
        let sidecar: serde_json::Value =
            serde_json::from_slice(&fs::read(folder.join("metadata.json")).unwrap()).unwrap();
        assert!(sidecar.get("journal_abbreviation").is_none());

        update_meta(
            root,
            path,
            &PaperMetaPatch {
                journal_abbreviation: Some("PRB".into()),
                ..Default::default()
            },
        )
        .unwrap();
        let updated = update_meta(
            root,
            path,
            &PaperMetaPatch {
                publication: Some("Physical Review Letters".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(
            updated.publication.as_deref(),
            Some("Physical Review Letters")
        );
        assert!(updated.journal_abbreviation.is_none());
        super::super::schema::evict_catalog_conn(root);
    }

    #[test]
    fn rebuild_from_disk_reimports_from_notes() {
        let dir = env::temp_dir().join(format!("agentero-rescan-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let paper_dir = dir.join("papers").join("x");
        fs::create_dir_all(&paper_dir).unwrap();
        // Catalog is authoritative; disk recovery keys off NOTES.md only.
        fs::write(paper_dir.join("NOTES.md"), "# notes\n").unwrap();
        let record = PaperRecord {
            path: "papers/x".into(),
            id: "x".into(),
            paper_type: PaperKind::Doi,
            title: "Attention".into(),
            authors: vec!["A".into()],
            creators: None,
            year: Some(2017),
            date: None,
            abstract_text: None,
            tags: vec![],
            arxiv_id: None,
            doi: None,
            isbn: None,
            issn: None,
            pmid: None,
            publication: None,
            journal_abbreviation: None,
            volume: None,
            issue: None,
            pages: None,
            publisher: None,
            place: None,
            series: None,
            language: None,
            pdf_url: None,
            html_url: None,
            source_url: None,
            code_repo: None,
            openreview_url: None,
            body_source: None,
            body_quality: None,
            bibtex_key: None,
            citation_count: None,
            zotero_item_type: None,
            meta_source: None,
            extra: None,
            summary: None,
            status: "completed".into(),
            is_read: false,
            zotero_item_id: None,
            zotero_last_synced: None,
            custom_props: Default::default(),
            added_at: "t".into(),
            updated_at: "t".into(),
        };
        upsert_paper(&dir, &record).unwrap();
        // Simulate a lost catalog row (folder + NOTES.md + sidecar stay on disk).
        delete_under_path(&dir, "papers/x").unwrap();
        assert!(get_by_path(&dir, "papers/x").unwrap().is_none());

        // Rescan restores the full row from the metadata.json sidecar.
        assert_eq!(rebuild_from_disk(&dir).unwrap(), 1);
        let row = get_by_path(&dir, "papers/x").unwrap().unwrap();
        assert_eq!(row.path, "papers/x");
        assert_eq!(row.id, "x");
        assert_eq!(row.title, "Attention");
        assert_eq!(row.year, Some(2017));

        // Without a sidecar, rescan falls back to a minimal folder-name row.
        fs::remove_file(dir.join("papers/x/metadata.json")).unwrap();
        delete_under_path(&dir, "papers/x").unwrap();
        assert_eq!(rebuild_from_disk(&dir).unwrap(), 1);
        let row = get_by_path(&dir, "papers/x").unwrap().unwrap();
        assert_eq!(row.title, "x");
        assert_eq!(row.year, None);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn ensure_row_for_path_heals_orphaned_folder() {
        let dir = env::temp_dir().join(format!("agentero-ensure-row-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let paper_dir = dir.join("papers").join("x");
        fs::create_dir_all(&paper_dir).unwrap();
        fs::write(paper_dir.join("NOTES.md"), "# notes\n").unwrap();
        let record = PaperRecord {
            path: "papers/x".into(),
            id: "x".into(),
            paper_type: PaperKind::Doi,
            title: "Attention".into(),
            authors: vec![],
            creators: None,
            year: Some(2017),
            date: None,
            abstract_text: None,
            tags: vec![],
            arxiv_id: None,
            doi: None,
            isbn: None,
            issn: None,
            pmid: None,
            publication: None,
            journal_abbreviation: None,
            volume: None,
            issue: None,
            pages: None,
            publisher: None,
            place: None,
            series: None,
            language: None,
            pdf_url: None,
            html_url: None,
            source_url: None,
            code_repo: None,
            openreview_url: None,
            body_source: None,
            body_quality: None,
            bibtex_key: None,
            citation_count: None,
            zotero_item_type: None,
            meta_source: None,
            extra: None,
            summary: None,
            status: "completed".into(),
            is_read: false,
            zotero_item_id: None,
            zotero_last_synced: None,
            custom_props: Default::default(),
            added_at: "t".into(),
            updated_at: "t".into(),
        };
        upsert_paper(&dir, &record).unwrap();
        // Simulate a failed import's aftermath: folder + sidecar exist, row lost.
        delete_under_path(&dir, "papers/x").unwrap();

        // Heals from the metadata.json sidecar.
        let healed = ensure_row_for_path(&dir, "papers/x").unwrap().unwrap();
        assert_eq!(healed.title, "Attention");
        let row = get_by_path(&dir, "papers/x").unwrap().unwrap();
        assert_eq!(row.year, Some(2017));

        // Idempotent: existing rows pass through untouched.
        let again = ensure_row_for_path(&dir, "papers/x").unwrap().unwrap();
        assert_eq!(again.title, "Attention");

        // Without a sidecar, falls back to a minimal folder-name record.
        fs::remove_file(paper_dir.join("metadata.json")).unwrap();
        delete_under_path(&dir, "papers/x").unwrap();
        let minimal = ensure_row_for_path(&dir, "papers/x").unwrap().unwrap();
        assert_eq!(minimal.title, "x");
        assert_eq!(minimal.year, None);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn ensure_rows_for_paths_targets_one_paper_and_rescans_when_unmapped() {
        let dir = env::temp_dir().join(format!("agentero-ensure-rows-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("papers/a")).unwrap();
        fs::create_dir_all(dir.join("papers/b")).unwrap();
        fs::write(dir.join("papers/a/NOTES.md"), "# a\n").unwrap();
        fs::write(dir.join("papers/b/NOTES.md"), "# b\n").unwrap();
        upsert_paper(
            &dir,
            &PaperRecord::local_pdf("a".into(), "Paper A".into()).at_path("papers/a"),
        )
        .unwrap();
        upsert_paper(
            &dir,
            &PaperRecord::local_pdf("b".into(), "Paper B".into()).at_path("papers/b"),
        )
        .unwrap();
        delete_under_path(&dir, "papers/b").unwrap();

        let notes = dir.join("papers/b/NOTES.md");
        let touched = ensure_rows_for_paths(&dir, &[notes.to_string_lossy().to_string()]).unwrap();
        assert_eq!(touched, PaperRowsTouch::Ensured { count: 1 });
        assert_eq!(
            get_by_path(&dir, "papers/b").unwrap().unwrap().title,
            "Paper B"
        );
        assert_eq!(
            get_by_path(&dir, "papers/a").unwrap().unwrap().title,
            "Paper A"
        );

        delete_under_path(&dir, "papers/a").unwrap();
        delete_under_path(&dir, "papers/b").unwrap();
        let org = dir.join("papers");
        let rescanned = ensure_rows_for_paths(&dir, &[org.to_string_lossy().to_string()]).unwrap();
        assert!(matches!(rescanned, PaperRowsTouch::Rescanned { count: 2 }));
        assert!(get_by_path(&dir, "papers/a").unwrap().is_some());
        assert!(get_by_path(&dir, "papers/b").unwrap().is_some());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn ensure_row_for_path_refreshes_a_newer_sidecar() {
        let dir = env::temp_dir().join(format!("agentero-ensure-sidecar-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("papers/x")).unwrap();
        fs::write(dir.join("papers/x/NOTES.md"), "# notes\n").unwrap();
        upsert_paper(
            &dir,
            &PaperRecord::local_pdf("x".into(), "Old".into()).at_path("papers/x"),
        )
        .unwrap();
        let mut sidecar: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(dir.join("papers/x/metadata.json")).unwrap())
                .unwrap();
        sidecar["title"] = serde_json::json!("New");
        sidecar["updated_at"] = serde_json::json!("2099-01-01T00:00:00.000Z");
        fs::write(
            dir.join("papers/x/metadata.json"),
            serde_json::to_vec_pretty(&sidecar).unwrap(),
        )
        .unwrap();

        let row = ensure_row_for_path(&dir, "papers/x").unwrap().unwrap();
        assert_eq!(row.title, "New");
        assert_eq!(get_by_path(&dir, "papers/x").unwrap().unwrap().title, "New");

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn ensure_rows_for_paths_follows_a_symlink_spelling() {
        let base = env::temp_dir().join(format!("agentero-ensure-canon-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let real = base.join("real");
        fs::create_dir_all(real.join("papers/a")).unwrap();
        fs::write(real.join("papers/a/NOTES.md"), "# A\n").unwrap();
        let link = base.join("link");
        std::os::unix::fs::symlink(&real, &link).unwrap();

        let notes = real.join("papers/a/NOTES.md");
        let touched = ensure_rows_for_paths(&link, &[notes.to_string_lossy().to_string()]).unwrap();
        assert_eq!(touched, PaperRowsTouch::Ensured { count: 1 });
        assert!(get_by_path(&link, "papers/a").unwrap().is_some());

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn upsert_rejects_missing_path_and_normalizes_separators() {
        let dir = env::temp_dir().join(format!("agentero-upsert-path-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("papers/x")).unwrap();

        // An unbound record must not become a `path = ''` row: its sidecar
        // would resolve to the vault root itself.
        let unbound = PaperRecord::local_pdf("x".into(), "T".into());
        let err = upsert_paper(&dir, &unbound).unwrap_err().to_string();
        assert!(err.contains("missing vault-relative path"), "{err}");
        assert!(!dir.join("metadata.json").exists());

        let persisted = upsert_paper(&dir, &unbound.at_path("\\papers\\x\\")).unwrap();
        assert_eq!(persisted.path, "papers/x");
        assert_eq!(get_by_path(&dir, "papers/x").unwrap().unwrap().title, "T");
        assert!(dir.join("papers/x/metadata.json").is_file());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn citation_count_survives_upsert_sidecar_and_partial_updates() {
        let dir = env::temp_dir().join(format!("agentero-cites-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("papers/x")).unwrap();

        // Wider than i32: the model and the INTEGER column are both i64.
        const CITES: i64 = 3_000_000_000;
        let mut record = PaperRecord::local_pdf("x".into(), "T".into()).at_path("papers/x");
        record.citation_count = Some(CITES);
        upsert_paper(&dir, &record).unwrap();
        assert_eq!(
            get_by_path(&dir, "papers/x")
                .unwrap()
                .unwrap()
                .citation_count,
            Some(CITES)
        );
        assert_eq!(
            super::super::sidecar::read_sidecar(&dir, "papers/x")
                .unwrap()
                .citation_count,
            Some(CITES)
        );

        // The upsert SQL overwrites every column from `excluded`, so each of
        // these partial updates must read the row first to keep the count.
        set_is_read(&dir, "papers/x", true).unwrap();
        set_tags(&dir, "papers/x", &[PaperTag::new("nlp")]).unwrap();
        update_meta(
            &dir,
            "papers/x",
            &PaperMetaPatch {
                publication: Some("NeurIPS".into()),
                ..Default::default()
            },
        )
        .unwrap();
        let row = get_by_path(&dir, "papers/x").unwrap().unwrap();
        assert!(row.is_read);
        assert_eq!(row.publication.as_deref(), Some("NeurIPS"));
        assert_eq!(row.citation_count, Some(CITES));

        // A lost row is rebuilt from the sidecar projection, count included.
        delete_under_path(&dir, "papers/x").unwrap();
        assert_eq!(rebuild_from_disk(&dir).unwrap(), 1);
        assert_eq!(
            get_by_path(&dir, "papers/x")
                .unwrap()
                .unwrap()
                .citation_count,
            Some(CITES)
        );

        let _ = fs::remove_dir_all(&dir);
    }

    fn insert_with_id(conn: &Connection, path: &str, id: &str, updated_at: &str) {
        conn.execute(
            "INSERT INTO papers (path, id, type, title, added_at, updated_at) \
             VALUES (?1, ?2, 'article', ?2, 't', ?3)",
            params![path, id, updated_at],
        )
        .unwrap();
    }

    #[test]
    fn find_duplicates_reports_duplicate_ids_and_paths() {
        let dir = env::temp_dir().join(format!("agentero-dup-detect-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        {
            let conn = ensure_catalog(&dir).unwrap();
            insert_with_id(&conn, "papers/a", "shared", "2024-01-01T00:00:00Z");
            insert_with_id(&conn, "papers/b", "shared", "2024-01-02T00:00:00Z");
            insert_with_id(&conn, "papers/c", "other", "2024-01-03T00:00:00Z");
        }

        let report = find_duplicates(&dir).unwrap();
        assert_eq!(report.duplicate_ids.len(), 1);
        assert_eq!(report.duplicate_ids[0].key, "shared");
        assert_eq!(report.duplicate_ids[0].rows.len(), 2);
        assert!(report.duplicate_paths.is_empty());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn find_by_identifier_returns_zotero_fields() {
        let dir = env::temp_dir().join(format!("agentero-find-id-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        {
            let conn = ensure_catalog(&dir).unwrap();
            conn.execute(
                "INSERT INTO papers (path, id, type, title, doi, added_at, updated_at, \
                 zotero_item_id, zotero_last_synced) VALUES \
                 ('papers/z', 'z', 'article', 'Zotero Paper', '10.1/z', 't', 't', 12345, \
                 '2024-01-01T00:00:00Z')",
                [],
            )
            .unwrap();
        }

        let row = find_by_identifier(&dir, "doi", "10.1/z").unwrap().unwrap();
        assert_eq!(row.zotero_item_id, Some(12345));
        assert_eq!(
            row.zotero_last_synced.as_deref(),
            Some("2024-01-01T00:00:00Z")
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn chinese_legacy_ids_recover_without_losing_files_or_sidecar_metadata() {
        let vault = tempfile::tempdir().unwrap();
        let root = vault.path();
        let names = ["舞蹈概论", "舞蹈学中国学派的构成及其方向"];
        for name in names {
            let path = format!("papers/{name}");
            let folder = root.join(&path);
            fs::create_dir_all(folder.join("marks")).unwrap();
            fs::write(folder.join("NOTES.md"), "中文阅读笔记").unwrap();
            fs::write(folder.join("paper.pdf"), b"%PDF-1.4 original").unwrap();
            fs::write(folder.join("marks/1.json"), b"{}").unwrap();
            let mut record = PaperRecord::local_pdf("paper".into(), name.into()).at_path(&path);
            record.tags = vec![PaperTag::new("舞蹈")];
            record.is_read = true;
            upsert_paper(root, &record).unwrap();
            // Reproduce the pre-fix catalog AND sidecars, bypassing new writes.
            with_catalog(root, |conn| {
                conn.execute("UPDATE papers SET id = 'paper' WHERE path = ?1", [&path])?;
                Ok(())
            })
            .unwrap();
            fs::write(
                folder.join("metadata.json"),
                serde_json::to_vec(&record).unwrap(),
            )
            .unwrap();
        }
        // A newer externally edited sidecar must survive the repair, even
        // when its timestamp is ahead of the local clock.
        let newer_path = format!("papers/{}", names[1]);
        let mut newer = super::super::sidecar::read_sidecar(root, &newer_path).unwrap();
        newer.title = "外部更新的中文标题".into();
        newer.updated_at = "2099-01-01T00:00:00.000Z".into();
        fs::write(
            root.join(&newer_path).join("metadata.json"),
            serde_json::to_vec(&newer).unwrap(),
        )
        .unwrap();
        let rows = list_all_unique_by_id(root).unwrap();
        assert_eq!(rows.len(), 2);
        assert_ne!(rows[0].id, rows[1].id);
        assert!(rows.iter().all(|row| row.id != "paper"));
        assert_eq!(
            rows.iter()
                .find(|row| row.path == newer_path)
                .unwrap()
                .title,
            newer.title
        );
        for row in &rows {
            let sidecar = super::super::sidecar::read_sidecar(root, &row.path).unwrap();
            assert_eq!(sidecar.id, row.id);
            assert_eq!(sidecar.tags, [PaperTag::new("舞蹈")]);
            assert!(sidecar.is_read);
            assert_eq!(
                fs::read_to_string(root.join(&row.path).join("NOTES.md")).unwrap(),
                "中文阅读笔记"
            );
            assert_eq!(
                fs::read(root.join(&row.path).join("paper.pdf")).unwrap(),
                b"%PDF-1.4 original"
            );
            assert!(root.join(&row.path).join("marks/1.json").is_file());
        }
        // Recovery remains stable across rescan, database loss and reopening.
        assert_eq!(rebuild_from_disk(root).unwrap(), 0);
        with_catalog(root, |conn| {
            conn.execute("DELETE FROM papers", [])?;
            Ok(())
        })
        .unwrap();
        // Old backups may still carry `paper` in both sidecars. Count each
        // recovered paper once even when import and id repair both write it.
        for row in &rows {
            let mut sidecar = super::super::sidecar::read_sidecar(root, &row.path).unwrap();
            sidecar.id = "paper".into();
            fs::write(
                root.join(&row.path).join("metadata.json"),
                serde_json::to_vec(&sidecar).unwrap(),
            )
            .unwrap();
        }
        assert_eq!(rebuild_from_disk(root).unwrap(), 2);
        super::super::evict_catalog_conn(root);
        let restored = list_all_unique_by_id(root).unwrap();
        for row in rows {
            assert_eq!(
                restored.iter().find(|r| r.path == row.path).unwrap().id,
                row.id
            );
        }
    }

    #[test]
    fn local_pdf_name_collisions_are_distinct_but_canonical_duplicates_stay_deduped() {
        let vault = tempfile::tempdir().unwrap();
        let root = vault.path();
        let a =
            PaperRecord::local_pdf("中文论文".into(), "甲".into()).at_path("papers/甲/中文论文");
        let a = upsert_paper(root, &a).unwrap();
        let id = allocate_local_id(root, "中文论文", "papers/乙/中文论文").unwrap();
        let b = PaperRecord::local_pdf(id, "乙".into()).at_path("papers/乙/中文论文");
        let b = upsert_paper(root, &b).unwrap();
        assert_ne!(a.id, b.id);
        assert_eq!(upsert_paper(root, &b).unwrap().id, b.id);
        // Defensive list behavior also protects legacy non-`paper` collisions.
        let mut legacy_b = b.clone();
        legacy_b.id = a.id.clone();
        assert_eq!(
            dedupe_records_by_id(root, vec![a.clone(), legacy_b.clone()]).len(),
            2
        );
        let mut canonical_a = a;
        canonical_a.doi = Some("10.1234/example".into());
        legacy_b.doi = canonical_a.doi.clone();
        assert_eq!(
            dedupe_records_by_id(root, vec![canonical_a, legacy_b]).len(),
            1
        );
    }

    #[test]
    fn list_all_unique_by_id_prefers_existing_path_then_newest() {
        let dir = env::temp_dir().join(format!("agentero-dup-view-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        fs::create_dir_all(dir.join("papers/a")).unwrap();
        fs::create_dir_all(dir.join("papers/b")).unwrap();
        {
            let conn = ensure_catalog(&dir).unwrap();
            insert_with_id(&conn, "papers/a", "shared", "2024-01-01T00:00:00Z");
            insert_with_id(&conn, "papers/b", "shared", "2024-01-02T00:00:00Z");
            insert_with_id(&conn, "papers/c", "other", "2024-01-03T00:00:00Z");
        }

        let rows = list_all_unique_by_id(&dir).unwrap();
        let shared = rows.iter().find(|r| r.id == "shared").unwrap();
        // Both paths exist; newer updated_at wins.
        assert_eq!(shared.path, "papers/b");
        assert_eq!(rows.len(), 2);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn list_all_unique_by_id_prefers_path_that_exists_on_disk() {
        let dir = env::temp_dir().join(format!("agentero-dup-exists-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        fs::create_dir_all(dir.join("papers/old")).unwrap();
        {
            let conn = ensure_catalog(&dir).unwrap();
            insert_with_id(&conn, "papers/old", "shared", "2024-01-01T00:00:00Z");
            insert_with_id(&conn, "papers/ghost", "shared", "2024-01-03T00:00:00Z");
        }

        let rows = list_all_unique_by_id(&dir).unwrap();
        let shared = rows.iter().find(|r| r.id == "shared").unwrap();
        // Existing path wins even though it is older.
        assert_eq!(shared.path, "papers/old");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn repair_duplicates_removes_extra_rows() {
        let dir = env::temp_dir().join(format!("agentero-dup-repair-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        fs::create_dir_all(dir.join("papers/keep")).unwrap();
        {
            let conn = ensure_catalog(&dir).unwrap();
            insert_with_id(&conn, "papers/keep", "shared", "2024-01-02T00:00:00Z");
            insert_with_id(&conn, "papers/drop", "shared", "2024-01-01T00:00:00Z");
        }

        let result = repair_duplicates(&dir).unwrap();
        assert_eq!(result.removed_rows, 1);
        assert!(result.removed_paths.contains(&"papers/drop".to_string()));
        assert!(result.kept_paths.contains(&"papers/keep".to_string()));

        let rows = list_all_conn(&ensure_catalog(&dir).unwrap()).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].path, "papers/keep");

        let _ = fs::remove_dir_all(&dir);
    }

    /// Quantifies the persistent-connection win: 200 `list_all` calls must
    /// reuse one cached connection instead of paying open + PRAGMAs +
    /// migrate() per call (the old behavior, timed here as the baseline).
    /// Prints both durations (`cargo test ... -- --nocapture`).
    #[test]
    fn list_all_reuses_persistent_connection() {
        let dir = env::temp_dir().join(format!("agentero-conn-cache-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        {
            let conn = ensure_catalog(&dir).unwrap();
            for i in 0..50 {
                insert(&conn, &format!("papers/p{i:02}"));
            }
        }

        // Baseline = old behavior: fresh connection + PRAGMAs + migrate per call.
        let fresh_start = std::time::Instant::now();
        for _ in 0..200 {
            let conn = ensure_catalog(&dir).unwrap();
            assert_eq!(list_all_conn(&conn).unwrap().len(), 50);
        }
        let fresh = fresh_start.elapsed();

        let opens_before = catalog_open_count(&dir);
        let cached_start = std::time::Instant::now();
        for _ in 0..200 {
            assert_eq!(list_all(&dir).unwrap().len(), 50);
        }
        let cached = cached_start.elapsed();
        let opens = catalog_open_count(&dir) - opens_before;

        eprintln!(
            "200x list_all (50 rows): fresh-open per call={fresh:?} cached-conn={cached:?} \
             ({:.1}x), physical opens={opens}",
            fresh.as_secs_f64() / cached.as_secs_f64().max(f64::EPSILON)
        );
        assert!(opens <= 1, "expected at most 1 physical open, got {opens}");
        // Timing comparison intentionally not asserted: on loaded CI runners
        // the cached loop can lose to per-call opens (OS page cache, WAL
        // state), flipping this test without any regression — the physical
        // open count above is the deterministic guard. Durations stay in the
        // eprintln for manual inspection.

        let _ = fs::remove_dir_all(&dir);
    }

    /// Unix can unlink an open SQLite file; Windows returns os error 32, so the
    /// stale-handle recovery this exercises cannot be set up there.
    #[cfg(unix)]
    #[test]
    fn with_catalog_recovers_after_db_deleted_externally() {
        let dir = env::temp_dir().join(format!("agentero-conn-stale-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        // Populate through the cached connection.
        with_catalog(&dir, |conn| {
            insert(conn, "papers/a");
            Ok(())
        })
        .unwrap();
        assert_eq!(list_all(&dir).unwrap().len(), 1);

        // Simulate the vault's catalog being deleted externally. WAL keeps the
        // unlinked inode alive, so a stale handle would still "work" against a
        // ghost database; with_catalog must detect the missing file and reopen.
        fs::remove_dir_all(dir.join(".agentero")).unwrap();
        assert_eq!(list_all(&dir).unwrap().len(), 0);
        assert!(super::super::schema::catalog_db_path(&dir).is_file());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn paper_kind_normalizes_legacy_spellings() {
        assert_eq!(PaperKind::from("article"), PaperKind::Doi);
        assert_eq!(PaperKind::from(String::from("article")), PaperKind::Doi);
        assert_eq!(PaperKind::from(""), PaperKind::Other);
        assert_eq!(PaperKind::from("journalArticle"), PaperKind::Other);
    }

    #[test]
    fn paper_kind_serde_roundtrips_canonical_literals() {
        let all = [
            PaperKind::Arxiv,
            PaperKind::Pdf,
            PaperKind::Html,
            PaperKind::Doi,
            PaperKind::Other,
        ];
        for kind in all {
            let json = serde_json::to_string(&kind).unwrap();
            assert_eq!(json, format!(r#""{}""#, kind.as_str()));
            assert_eq!(serde_json::from_str::<PaperKind>(&json).unwrap(), kind);
        }
        // Legacy spellings deserialize instead of failing the whole record.
        assert_eq!(
            serde_json::from_str::<PaperKind>(r#""article""#).unwrap(),
            PaperKind::Doi
        );
        assert_eq!(
            serde_json::from_str::<PaperKind>(r#""journalArticle""#).unwrap(),
            PaperKind::Other
        );
    }

    #[test]
    fn paper_kind_sql_roundtrips_and_heals_legacy_row() {
        let dir = env::temp_dir().join(format!("agentero-kind-sql-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        // Pre-PaperKind builds wrote the raw `'article'` TEXT.
        with_catalog(&dir, |conn| {
            insert(conn, "papers/legacy");
            Ok(())
        })
        .unwrap();
        let legacy = get_by_path(&dir, "papers/legacy").unwrap().unwrap();
        assert_eq!(legacy.paper_type, PaperKind::Doi);
        // Next upsert persists the canonical spelling.
        upsert_paper(&dir, &legacy).unwrap();
        let raw: String = with_catalog(&dir, |conn| {
            conn.query_row(
                "SELECT type FROM papers WHERE path = 'papers/legacy'",
                [],
                |r| r.get(0),
            )
            .map_err(AppError::from)
        })
        .unwrap();
        assert_eq!(raw, "doi");

        for kind in [
            PaperKind::Arxiv,
            PaperKind::Pdf,
            PaperKind::Html,
            PaperKind::Doi,
            PaperKind::Other,
        ] {
            let mut record = PaperRecord::local_pdf("k".into(), "T".into()).at_path("papers/k");
            record.paper_type = kind;
            upsert_paper(&dir, &record).unwrap();
            let raw: String = with_catalog(&dir, |conn| {
                conn.query_row("SELECT type FROM papers WHERE path = 'papers/k'", [], |r| {
                    r.get(0)
                })
                .map_err(AppError::from)
            })
            .unwrap();
            assert_eq!(raw, kind.as_str());
            assert_eq!(
                get_by_path(&dir, "papers/k").unwrap().unwrap().paper_type,
                kind
            );
        }

        let _ = fs::remove_dir_all(&dir);
    }
}
