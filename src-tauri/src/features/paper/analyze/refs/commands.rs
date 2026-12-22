//! `paper_refs_parse` / `paper_refs_list` / `library_citing_scan` — reference
//! commands.

use crate::core::command_util::try_vault;
use crate::core::error::{AppError, CommandError};
use crate::core::log_util::{trunc, OpTimer};
use agentero_core::features::paper::import::download::AssetDownloadProgress;
use serde::Deserialize;

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PaperRefsParseArgs {
    pub vault_path: String,
    pub path: String,
    #[serde(default)]
    pub force: bool,
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PaperRefsListArgs {
    pub vault_path: String,
    pub path: String,
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct LibraryCitingScanArgs {
    pub vault_path: String,
    /// Background-task id: routes progress events and carries cancellation.
    #[serde(default)]
    pub task_id: Option<String>,
    /// How far back a citing paper still counts as "new" (default 183).
    #[serde(default)]
    pub since_days: Option<i64>,
    /// Maximum candidates returned (default 20).
    #[serde(default)]
    pub budget: Option<usize>,
    /// Ignore cached citation pages and refetch every seed.
    #[serde(default)]
    pub force: bool,
}

/// Parse (or refresh with `force`) the reference sidecar for one paper. Online
/// reference lookup is always on; local bib/bbl parsing still runs.
#[tauri::command]
pub async fn paper_refs_parse(
    args: PaperRefsParseArgs,
) -> Result<super::CiteSidecar, CommandError> {
    let op = OpTimer::start_with(
        "paper_refs_parse",
        format!("path={} force={}", trunc(&args.path, 120), args.force),
    );
    let vault = try_vault!(&args.vault_path, op);
    op.finish_result(super::parse_paper_refs(&vault, &args.path, true, args.force).await)
}

/// Read the existing reference sidecar; `None` when it has not been parsed yet.
#[tauri::command]
pub async fn paper_refs_list(
    args: PaperRefsListArgs,
) -> Result<Option<super::CiteSidecar>, CommandError> {
    crate::core::blocking::run_blocking(move || {
        let op = OpTimer::start_with(
            "paper_refs_list",
            format!("path={}", trunc(&args.path, 120)),
        );
        let vault = try_vault!(&args.vault_path, op);
        let rel = match crate::core::fs::sanitize_vault_rel(&args.path) {
            Ok(rel) => rel,
            Err(_) => {
                let err = AppError::message("invalid paper path");
                op.finish_err(&err);
                return Err(CommandError::from(err));
            }
        };
        let sidecar_path = vault.join(rel).join("source").join(super::SIDECAR_FILE);
        op.finish_result(Ok(super::read_sidecar(&sidecar_path)))
    })
    .await
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct CitationCitedByArgs {
    pub vault_path: String,
    /// Paper currently being read: its own bibliography never counts.
    pub exclude_path: String,
    #[serde(default)]
    pub doi: Option<String>,
    #[serde(default)]
    pub arxiv_id: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
}

/// Which other papers in the vault also cite one reference. Reads every
/// reference sidecar (same matching rules as the reference panel's
/// "In library" check), so it stays a lazy, per-expand lookup.
#[tauri::command]
pub async fn citation_cited_by(
    args: CitationCitedByArgs,
) -> Result<Vec<super::CitedByPaper>, CommandError> {
    crate::core::blocking::run_blocking(move || {
        let op = OpTimer::start_with(
            "citation_cited_by",
            format!("exclude={}", trunc(&args.exclude_path, 120)),
        );
        let vault = try_vault!(&args.vault_path, op);
        op.finish_result(super::citation_cited_by(
            &vault,
            &args.exclude_path,
            args.doi.as_deref(),
            args.arxiv_id.as_deref(),
            args.title.as_deref(),
            20,
        ))
    })
    .await
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PaperCitationCheckListArgs {
    pub vault_path: String,
    pub path: String,
}

/// Read the persisted citation-check sidecar; `null` when the check has not
/// run for this paper yet.
#[tauri::command]
pub async fn paper_citation_check_list(
    args: PaperCitationCheckListArgs,
) -> Result<Option<super::CitationCheckSidecar>, CommandError> {
    crate::core::blocking::run_blocking(move || {
        let op = OpTimer::start_with(
            "paper_citation_check_list",
            format!("path={}", trunc(&args.path, 120)),
        );
        let vault = try_vault!(&args.vault_path, op);
        let rel = match crate::core::fs::sanitize_vault_rel(&args.path) {
            Ok(rel) => rel,
            Err(_) => {
                let err = AppError::message("invalid paper path");
                op.finish_err(&err);
                return Err(CommandError::from(err));
            }
        };
        let sidecar_path = vault
            .join(rel)
            .join("source")
            .join(super::CHECK_SIDECAR_FILE);
        op.finish_result(Ok(super::read_check_sidecar(&sidecar_path)))
    })
    .await
}

/// Scan the whole library for new papers that cite it but are not imported yet.
#[tauri::command]
pub async fn library_citing_scan(
    app: tauri::AppHandle,
    args: LibraryCitingScanArgs,
) -> Result<super::citing::CitingScanResult, CommandError> {
    let op = OpTimer::start_with(
        "library_citing_scan",
        format!(
            "sinceDays={:?} budget={:?} force={}",
            args.since_days, args.budget, args.force
        ),
    );
    let vault = try_vault!(&args.vault_path, op);

    let mut opts = super::citing::ScanOptions::default();
    if let Some(days) = args.since_days {
        opts.since_days = days;
    }
    if let Some(budget) = args.budget {
        opts.budget = budget;
    }
    opts.force = args.force;

    let task_id = args.task_id.unwrap_or_default();
    let progress_id = task_id.clone();

    // Keep the token alive even if the renderer proxy settles during HTTP.
    let token = crate::features::jobs::task_cancel_token(&task_id);
    let cancelled = move || !task_id.is_empty() && token.as_ref().is_none_or(|t| t.is_cancelled());

    let progress_app = app.clone();
    let progress =
        move |phase: &str, done: Option<usize>, total: Option<usize>, pct: Option<u8>| {
            // Phases without counts would fall into the panel's byte-formatting
            // branch and render a meaningless "0 B"; the caller labels those.
            let (Some(current), Some(total)) = (done, total) else {
                return;
            };
            if progress_id.is_empty() {
                return;
            }
            crate::features::jobs::emit_job_progress(
                &progress_app,
                &AssetDownloadProgress {
                    task_id: progress_id.clone(),
                    phase: phase.to_string(),
                    downloaded_bytes: 0,
                    total_bytes: None,
                    progress: pct,
                    current_count: Some(current),
                    total_count: Some(total),
                },
            );
        };

    let result = super::citing::scan(
        &vault,
        &opts,
        super::citing::ScanHooks {
            cancelled: Some(&cancelled),
            progress: Some(&progress),
        },
    )
    .await;

    op.finish_result(result)
}

#[tauri::command]
pub async fn library_similarity_graph(
    vault_path: String,
    paths: Vec<String>,
    extra: Vec<String>,
) -> Result<super::similarity::SimilarityGraph, CommandError> {
    crate::core::blocking::run_blocking(move || {
        let vault = try_vault!(&vault_path);
        OpTimer::start("library_similarity_graph")
            .finish_result(super::similarity::snapshot(&vault, &paths, &extra))
    })
    .await
}

#[tauri::command]
pub async fn library_graph_enrich(
    vault_path: String,
    queries: Vec<String>,
) -> Result<(), CommandError> {
    let vault = try_vault!(&vault_path);
    OpTimer::start("library_graph_enrich")
        .finish_result(super::similarity::enrich(&vault, queries).await)
}

#[tauri::command]
pub async fn library_graph_discover(
    vault_path: String,
    query: String,
) -> Result<Vec<String>, CommandError> {
    let vault = try_vault!(&vault_path);
    OpTimer::start("library_graph_discover")
        .finish_result(super::similarity::discover(&vault, &query).await)
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PaperClaimEvidenceAttachArgs {
    pub vault_path: String,
    pub path: String,
    pub citation_id: String,
    /// Local file the user picked (PDF, TXT or Markdown).
    pub source_path: String,
}

/// Store a full text the user supplies for one cited reference, so the claim
/// check can read it when the open-access copy sits behind a login wall.
#[tauri::command]
pub async fn paper_claim_evidence_attach(
    args: PaperClaimEvidenceAttachArgs,
) -> Result<String, CommandError> {
    crate::core::blocking::run_blocking(move || {
        let op = OpTimer::start_with(
            "paper_claim_evidence_attach",
            format!("path={}", trunc(&args.path, 120)),
        );
        let vault = try_vault!(&args.vault_path, op);
        let rel = match crate::core::fs::sanitize_vault_rel(&args.path) {
            Ok(rel) => rel,
            Err(_) => {
                let err = AppError::message("invalid paper path");
                op.finish_err(&err);
                return Err(CommandError::from(err));
            }
        };
        op.finish_result(super::attach_claim_evidence(
            &vault,
            &rel,
            &args.citation_id,
            std::path::Path::new(args.source_path.trim()),
        ))
    })
    .await
}
