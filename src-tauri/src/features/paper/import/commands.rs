//! Magic-wand / identifier import commands.

use crate::core::error::{AppError, CommandError};
use crate::core::fs::resolve_vault;
use crate::core::log_util::{trunc, OpTimer};
use crate::core::remote::parse_remote_handle;
use crate::core::vault_session::{holder_key, VaultHolders};
use crate::features::paper::catalog::commands::{emit_catalog_changed, CatalogChangeKind};
use crate::features::paper::catalog::papers::PaperRecord;
use crate::features::paper::catalog::CapsCache;
use crate::features::paper::import::openreview::reviews;
use crate::features::paper::import::search_router::needs_s2_venue_enrichment;
use crate::features::paper::import::RemoteImportOps;
use crate::features::paper::import::{
    ImportLocalPdfArgs, ImportLocalPdfResult, LookupImportBatchArgs, LookupImportBatchResult,
    SkillImportResult, StageImportFileArgs, StageImportFileResult,
};
use crate::features::paper::scholar_api::sources::semantic_scholar::{
    better_publication, SemanticScholarApi,
};
use serde::Deserialize;
use std::sync::Arc;
use tauri::{Manager, State};

async fn held_local_vault(
    window: &tauri::Window,
    holders: &VaultHolders,
    vault_path: &str,
) -> Option<std::path::PathBuf> {
    if parse_remote_handle(vault_path).is_some() {
        return None;
    }
    let key = holder_key(vault_path).await;
    holders.holds(&key, window.label()).then(|| key.into())
}

#[tauri::command]
pub async fn paper_openreview_search(
    term: String,
    by_author: bool,
    group: String,
    offset: u32,
) -> Result<reviews::discovery::OpenReviewSearchPage, CommandError> {
    reviews::discovery::search(&term, by_author, &group, offset)
        .await
        .map_err(Into::into)
}

#[tauri::command]
pub async fn paper_openreview_link(
    window: tauri::Window,
    holders: State<'_, VaultHolders>,
    vault_path: String,
    choice: reviews::library::OpenReviewLink,
) -> Result<PaperRecord, CommandError> {
    let vault = held_local_vault(&window, &holders, &vault_path)
        .await
        .ok_or("This window no longer holds the local library")?;
    crate::core::blocking::run_blocking(move || {
        let result = reviews::library::link(&vault, choice).map_err(Into::into);
        emit_catalog_changed(
            window.app_handle(),
            &vault_path,
            CatalogChangeKind::Papers,
            result.is_ok().then(|| window.label()),
        );
        result
    })
    .await
}

#[tauri::command]
pub async fn paper_openreview_summaries(
    window: tauri::Window,
    holders: State<'_, VaultHolders>,
    vault_path: String,
    paths: Vec<String>,
) -> Result<Vec<reviews::library::OpenReviewSummary>, CommandError> {
    let Some(vault) = held_local_vault(&window, &holders, &vault_path).await else {
        return Ok(Vec::new());
    };
    crate::core::blocking::run_blocking(move || {
        reviews::library::cached_summaries(&vault, paths).map_err(Into::into)
    })
    .await
}

#[derive(Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct OpenReviewReadArgs {
    vault_path: String,
    /// No file destination until an unowned submission is imported.
    path: Option<String>,
}

/// Read public notes. Only a local paper in this window's vault can own a cache.
#[tauri::command]
pub async fn paper_openreview_reviews(
    window: tauri::Window,
    holders: State<'_, VaultHolders>,
    forum_url: String,
    action: reviews::OpenReviewAction,
    paper: Option<OpenReviewReadArgs>,
) -> Result<reviews::OpenReviewResult, CommandError> {
    let location = match paper {
        Some(paper) => held_local_vault(&window, &holders, &paper.vault_path)
            .await
            .map(|vault| reviews::ReviewLocation {
                vault,
                path: paper.path,
            }),
        _ => None,
    };
    reviews::fetch(&forum_url, action, location)
        .await
        .map_err(Into::into)
}

#[derive(serde::Serialize, specta::Type)]
pub struct OpenReviewPdfVerification {
    pub verified: bool,
    pub url: String,
}

/// Verify access to a PDF on the catalog entry the user chose to retry.
#[tauri::command]
pub async fn paper_verify_openreview_pdf(
    app: tauri::AppHandle,
    vault_path: String,
    path: String,
) -> Result<OpenReviewPdfVerification, CommandError> {
    let url = tauri::async_runtime::spawn_blocking(move || {
        let vault = resolve_vault(&vault_path).map_err(|error| error.to_string())?;
        let paper = crate::features::paper::catalog::papers::get_by_path(&vault, &path)
            .map_err(|error| error.to_string())?
            .ok_or_else(|| "Paper not found in the vault".to_string())?;
        agentero_core::features::paper::import::sources::openreview::paper_pdf_url(&paper)
            .ok_or_else(|| "This paper has no OpenReview PDF URL".to_string())
            .and_then(|url| tauri::Url::parse(&url).map_err(|error| error.to_string()))
    })
    .await
    .map_err(|error| error.to_string())??;
    let verified =
        crate::features::system::settings::commands::verify_openreview_pdf(app, url.clone()).await;
    let browser_url = if url.host_str() == Some("openreview.net") {
        url.into()
    } else if let Some((_, id)) = url
        .query_pairs()
        .find(|(key, value)| key == "id" && !value.is_empty())
    {
        let mut pdf =
            tauri::Url::parse("https://openreview.net/pdf").expect("static OpenReview PDF URL");
        pdf.query_pairs_mut().append_pair("id", &id);
        pdf.into()
    } else {
        "https://openreview.net/".into()
    };
    Ok(OpenReviewPdfVerification {
        verified,
        url: browser_url,
    })
}

/// Batch resolve identifiers and write papers into vault.
/// Deduplicates within the batch and against existing catalog entries.
#[tauri::command]
pub async fn lookup_import_batch(
    app: tauri::AppHandle,
    remote: State<'_, Arc<dyn RemoteImportOps>>,
    cache: State<'_, CapsCache>,
    args: LookupImportBatchArgs,
) -> Result<LookupImportBatchResult, CommandError> {
    let n = args.texts.len();
    let op = OpTimer::start_with("lookup_import_batch", format!("count={n}"));
    let cancel = args
        .task_id
        .as_deref()
        .and_then(crate::features::jobs::task_cancel_token);
    if args.task_id.is_some() && cancel.as_ref().is_none_or(|token| token.is_cancelled()) {
        return op.finish_result(Err(AppError::message("background task cancelled")));
    }
    let note_mode = crate::features::paper::import::note_mode_from_app(&app);
    let host_app = crate::features::host_hooks::wrap(&app);
    if let Some(session_id) = parse_remote_handle(&args.vault_path).map(str::to_owned) {
        let vault_id = std::path::PathBuf::from(&args.vault_path);
        let result = remote
            .import_by_identifier_batch_remote(&session_id, args, note_mode)
            .await;
        if let Ok(r) = &result {
            for paper in &r.imported {
                crate::features::lifecycle::emit_paper_imported(
                    Some(&host_app),
                    &vault_id,
                    &paper.id,
                    &paper.path,
                );
            }
        }
        return op.finish_result(result);
    }
    let vault_path = args.vault_path.clone();
    let result =
        super::import_by_identifier_batch(args, Some(&host_app), Some(&cache), note_mode).await;
    if cancel.is_some_and(|token| token.is_cancelled()) {
        return op.finish_result(result);
    }
    if let Ok(batch) = &result {
        if let Ok(vault) = resolve_vault(&vault_path) {
            let mut candidates = Vec::new();
            for paper in &batch.imported {
                crate::features::host_hooks::enqueue_preparation_plan(
                    &app,
                    &vault,
                    &paper.preparation,
                );
                // Recognition can rename the entry and owns its follow-ups.
                if paper.recognize_pending {
                    continue;
                }
                if paper.pdf {
                    crate::features::paper::import::job_runners::spawn_layout_after_import(
                        Some(&app),
                        &vault,
                        &paper.path,
                    );
                }
                if paper.openreview_pdf_issue.is_none() && !paper.preparation.has_parse_body() {
                    candidates.push(paper.path.clone());
                }
            }
            if !candidates.is_empty() {
                use super::job_commands::enqueue_missing_assets;
                use crate::features::jobs::JobLane;
                if let Err(error) =
                    enqueue_missing_assets(&app, &vault, Some(candidates), JobLane::Normal).await
                {
                    log::warn!(target: "agentero::import", "asset scheduling failed: {error}");
                }
            }
            // Dedupe preserves the catalog entry, but should not hide a missing
            // source behind an older OCR body when the user imports its ID again.
            for skipped in batch
                .skipped
                .iter()
                .filter(|item| item.kind == "arxiv" && item.reason == "already_in_library")
            {
                if let Ok(Some(paper)) = crate::features::paper::catalog::papers::find_by_identifier(
                    &vault,
                    "arxiv_id",
                    &skipped.value,
                ) {
                    if agentero_core::features::paper::source::needs_preparation(&vault, &paper) {
                        crate::features::paper::import::job_runners::spawn_parse_body_after_assets(
                            Some(&app),
                            &vault,
                            &paper.path,
                            false,
                        );
                    }
                }
            }
        }
    }
    op.finish_result(result)
}

#[derive(Debug, serde::Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ChatImportExtractArgs {
    /// Pasted chat text, or a bare AI-chat share URL (chatgpt.com/share/...).
    pub text: String,
}

#[derive(Debug, serde::Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ChatImportExtractResult {
    pub arxiv: Vec<String>,
    pub dois: Vec<String>,
    pub pmids: Vec<String>,
    /// Set when the input was a share link whose page we fetched.
    pub fetched_from: Option<String>,
}

/// Extract paper identifiers from pasted chat text or an AI-chat share URL
/// (#652). Deterministic scanner — no LLM; pasted text never leaves the
/// machine, share pages are fetched once and the page text is dropped after
/// extraction.
#[tauri::command]
pub async fn chat_import_extract(
    args: ChatImportExtractArgs,
) -> Result<ChatImportExtractResult, CommandError> {
    let share_url = super::chat_extract::is_share_url(&args.text);
    let op = OpTimer::start_with(
        "chat_import_extract",
        if share_url { "share-url" } else { "text" },
    );
    let result: Result<(super::chat_extract::ExtractedIdentifiers, Option<String>), AppError> =
        if share_url {
            let url = args.text.trim().to_string();
            super::chat_extract::extract_from_share_url(&url)
                .await
                .map(|ids| (ids, Some(url)))
        } else {
            Ok((super::chat_extract::extract_identifiers(&args.text), None))
        };
    op.finish_result(result.map(|(ids, fetched_from)| ChatImportExtractResult {
        arxiv: ids.arxiv,
        dois: ids.dois,
        pmids: ids.pmids,
        fetched_from,
    }))
}

#[derive(Debug, serde::Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct SkillInstallArgs {
    pub vault_path: String,
    pub discovery_id: String,
    #[serde(default)]
    pub selected_names: Vec<String>,
    #[serde(default)]
    pub task_id: Option<String>,
}

#[tauri::command]
pub async fn skill_install(args: SkillInstallArgs) -> Result<Vec<SkillImportResult>, CommandError> {
    let op = OpTimer::start_with(
        "skill_install",
        format!("discovery_id={}", trunc(&args.discovery_id, 40)),
    );
    let result = super::install_discovered_skills(
        std::path::Path::new(&args.vault_path),
        &args.discovery_id,
        &args.selected_names,
    )
    .await;
    op.finish_result(result)
}

#[tauri::command]
pub fn skill_discard(discovery_id: String) -> Result<(), CommandError> {
    let op = OpTimer::start_with(
        "skill_discard",
        format!("discovery_id={}", trunc(&discovery_id, 40)),
    );
    op.finish_result(super::discard_skill_discovery(&discovery_id))
}

/// Import local PDF file(s) into the vault as paper folders (copy + catalog + liteparse).
#[tauri::command]
pub async fn paper_import_local_pdf(
    app: tauri::AppHandle,
    remote: State<'_, Arc<dyn RemoteImportOps>>,
    cache: State<'_, CapsCache>,
    args: ImportLocalPdfArgs,
) -> Result<ImportLocalPdfResult, CommandError> {
    let n = args.file_paths.len();
    let op = OpTimer::start_with("paper_import_local_pdf", format!("count={n}"));
    let cancel = args
        .task_id
        .as_deref()
        .and_then(crate::features::jobs::task_cancel_token);
    if args.task_id.is_some() && cancel.as_ref().is_none_or(|token| token.is_cancelled()) {
        return op.finish_result(Err(AppError::message("background task cancelled")));
    }
    let note_mode = crate::features::paper::import::note_mode_from_app(&app);
    let host_app = crate::features::host_hooks::wrap(&app);
    let result = if let Some(session_id) = parse_remote_handle(&args.vault_path).map(str::to_owned)
    {
        let vault_id = std::path::PathBuf::from(&args.vault_path);
        let result = remote
            .import_local_pdfs_remote(&session_id, args, note_mode)
            .await;
        if let Ok(r) = &result {
            for paper in &r.papers {
                crate::features::lifecycle::emit_paper_imported(
                    Some(&host_app),
                    &vault_id,
                    &paper.id,
                    &paper.path,
                );
            }
        }
        result
    } else {
        let vault_path = args.vault_path.clone();
        let result = super::import_local_pdfs(args, Some(&host_app), Some(&cache), note_mode).await;
        if cancel.is_some_and(|token| token.is_cancelled()) {
            return op.finish_result(result);
        }
        if let Ok(imported) = &result {
            if let Ok(vault) = resolve_vault(&vault_path) {
                for paper in &imported.papers {
                    crate::features::host_hooks::enqueue_preparation_plan(
                        &app,
                        &vault,
                        &paper.preparation,
                    );
                }
            }
        }
        result
    };
    op.finish_result_ok_extra(result, |r| {
        format!("imported={} errors={}", r.papers.len(), r.errors.len())
    })
}

/// Stage a path-less OS drop (File bytes as base64) into `~/.agentero/import-tmp/`.
#[tauri::command]
pub async fn paper_stage_import_file(
    args: StageImportFileArgs,
) -> Result<StageImportFileResult, CommandError> {
    crate::core::blocking::run_blocking(move || {
        let name = trunc(&args.file_name, 80);
        let op = OpTimer::start_with("paper_stage_import_file", format!("name={name}"));
        op.finish_result(super::stage_import_file(args))
    })
    .await
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PaperResolveIdentifierArgs {
    /// DOI / arXiv id / URL / title text.
    pub text: String,
}

#[derive(Debug, serde::Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct WebpageSnapshotResult {
    /// Vault-relative paper folder that now holds the snapshot.
    pub path: String,
    /// Bytes written: `webpage.html` + `PAPER.md`.
    pub bytes: u64,
}

/// Re-fetch the readable snapshot (`webpage.html` + `PAPER.md`) of a webpage
/// entry. Backs the library "recapture" action for pages imported while the
/// origin was unreachable or behind a WAF.
#[tauri::command]
pub async fn paper_recapture_webpage(
    cache: State<'_, CapsCache>,
    vault_path: String,
    path: String,
) -> Result<WebpageSnapshotResult, CommandError> {
    let rel = path.trim().replace('\\', "/").trim_matches('/').to_string();
    let op = OpTimer::start_with(
        "paper_recapture_webpage",
        format!("path={}", trunc(&rel, 60)),
    );
    let result = if parse_remote_handle(&vault_path).is_some() {
        Err(AppError::message(
            "remote vaults do not store page snapshots",
        ))
    } else {
        match resolve_vault(&vault_path) {
            Ok(vault) => agentero_core::features::paper::import::recapture_webpage_snapshot(
                &vault,
                &rel,
                Some(&cache),
            )
            .await
            .map(|bytes| WebpageSnapshotResult { path: rel, bytes }),
            Err(err) => Err(err),
        }
    };
    op.finish_result(result)
}

/// Resolve an identifier (DOI/arXiv) to metadata without importing — backs
/// Edit Metadata's identifier refresh. Identifier lookup first (so a DOI /
/// arXiv id is not sent to title search); S2 `publicationVenue` enriches
/// truncated Crossref / empty Translator venues. Title search is fallback.
#[tauri::command]
pub async fn paper_resolve_identifier(
    args: PaperResolveIdentifierArgs,
) -> Result<PaperRecord, CommandError> {
    let text = trunc(args.text.trim(), 60);
    let op = OpTimer::start_with("paper_resolve_identifier", format!("text={text}"));

    // Skill 分流不在 resolver 表内：由 extract_skill_source 判定。
    let try_identifier =
        agentero_core::features::paper::scholar_api::identifiers::extract_skill_source(&args.text)
            .is_none()
            && super::search_router::extract_primary_identifier(&args.text).is_some();

    if try_identifier {
        let base = super::DEFAULT_TRANSLATOR_BASE_URL.to_string();
        match super::resolve_metadata(&args.text, &base, None).await {
            Ok(resolved) => {
                let mut meta = resolved.record;
                enrich_publication_from_s2(&mut meta).await;
                if meta.citation_count.is_none() {
                    meta.citation_count =
                        crate::features::paper::citations::fetch_citation_count_for_ids(
                            meta.doi.as_deref(),
                            meta.arxiv_id.as_deref(),
                        )
                        .await;
                }
                super::enrich_remote_urls(&mut meta);
                op.finish_ok();
                return Ok(meta);
            }
            Err(e) => {
                log::warn!("identifier resolve failed for {text}: {e}");
            }
        }
    }

    match super::recognize::chain_resolve::resolve_metadata_chain(&args.text).await {
        Ok(mut meta) => {
            super::enrich_remote_urls(&mut meta);
            op.finish_ok();
            return Ok(meta);
        }
        Err(e) => {
            log::warn!("chain resolve failed for {text}: {e}");
        }
    }

    let err = AppError::message(format!("could not resolve metadata for {text}"));
    op.finish_err(&err);
    Err(CommandError::from(err))
}

/// Fill / replace `publication` from S2 when the current value is empty,
/// generic (`arXiv`), or a likely-truncated Crossref proceedings title.
async fn enrich_publication_from_s2(meta: &mut PaperRecord) {
    if !needs_s2_venue_enrichment(meta.publication.as_deref()) {
        return;
    }
    let s2 = SemanticScholarApi
        .fetch_venue_by_ids(meta.arxiv_id.as_deref(), meta.doi.as_deref())
        .await;
    if let Some(best) = better_publication(meta.publication.as_deref(), s2.as_deref()) {
        meta.publication = Some(best);
    }
}

#[derive(Debug, serde::Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct NotesTemplateSeedResult {
    pub created: bool,
}

/// Seed `{vault}/.agentero/templates/NOTES.md` with a starting template for
/// the `custom` paper-note mode. Never overwrites an existing template.
#[tauri::command]
pub fn notes_template_seed(vault_path: String) -> Result<NotesTemplateSeedResult, CommandError> {
    let op = OpTimer::start_with(
        "notes_template_seed",
        format!("vault={}", trunc(&vault_path, 120)),
    );
    let result = resolve_vault(&vault_path)
        .and_then(|vault| super::seed_notes_template(&vault))
        .map(|created| NotesTemplateSeedResult { created });
    op.finish_result(result)
}
