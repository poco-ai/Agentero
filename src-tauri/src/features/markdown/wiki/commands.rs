use crate::app::command_util::{lock_wiki_index, try_vault};
use crate::core::blocking::run_blocking;
use crate::core::error::{map_err, ApiResult, AppError};
use crate::features::markdown::wiki::graph::{
    build_vault_graph_snapshot_from_inputs, VaultGraphSnapshot, VaultGraphSnapshotOptions,
    WikiGraphInputs,
};
use crate::features::markdown::wiki::heading_rename::run_heading_rename_transaction;
use crate::features::markdown::wiki::index::WikiPathApply;
use crate::features::markdown::wiki::models::{
    BacklinksResponse, InternalLinkSyntax, RebuildResult, WikiEmbedResponse,
    WikiRenameHeadingResult, WikiResolveResponse, WikiSearchCandidate, WikiSearchCandidateKind,
};
use crate::features::markdown::wiki::WikiIndexState;
use tauri::State;

#[derive(Debug, serde::Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct WikiRenameHeadingArgs {
    pub vault_path: String,
    pub path: String,
    pub heading_path: Vec<String>,
    pub heading_line: u32,
    pub expected_content: String,
    pub new_text: String,
    #[serde(default)]
    pub dirty_paths: Vec<String>,
}

// Every command here may lazily (re)build the whole Wiki index behind the
// global Mutex, so each one is async and runs the lock+work inside
// `run_blocking` — never on the main thread (Windows UI message pump).

#[tauri::command]
#[specta::specta]
pub async fn graph_get_backlinks(
    index: State<'_, WikiIndexState>,
    vault_path: String,
    path: String,
) -> Result<ApiResult<BacklinksResponse>, String> {
    let index = index.handle();
    Ok(run_blocking(move || {
        let guard = lock_wiki_index!(index, &vault_path);
        ApiResult::ok(guard.get_backlinks(&vault_path, &path))
    })
    .await)
}

#[tauri::command]
#[specta::specta]
pub async fn wiki_resolve(
    index: State<'_, WikiIndexState>,
    vault_path: String,
    source_path: String,
    link_text: String,
    syntax: Option<InternalLinkSyntax>,
) -> Result<ApiResult<WikiResolveResponse>, String> {
    let index = index.handle();
    Ok(run_blocking(move || {
        let guard = lock_wiki_index!(index, &vault_path);
        ApiResult::ok(guard.resolve_text(
            &vault_path,
            &source_path,
            &link_text,
            syntax.unwrap_or(InternalLinkSyntax::Wikilink),
        ))
    })
    .await)
}

/// Resolve and read the exact source projection for one `![[...]]` embed.
#[tauri::command]
#[specta::specta]
pub async fn wiki_embed_read(
    index: State<'_, WikiIndexState>,
    vault_path: String,
    source_path: String,
    link_text: String,
) -> Result<ApiResult<WikiEmbedResponse>, String> {
    let index = index.handle();
    Ok(run_blocking(move || {
        let guard = lock_wiki_index!(index, &vault_path);
        match guard.read_embed(&vault_path, &source_path, &link_text) {
            Ok(response) => ApiResult::ok(response),
            Err(error) => map_err(AppError::message(error)),
        }
    })
    .await)
}

#[tauri::command]
#[specta::specta]
pub async fn wiki_search(
    index: State<'_, WikiIndexState>,
    vault_path: String,
    query: String,
    path: Option<String>,
    kind: Option<WikiSearchCandidateKind>,
) -> Result<ApiResult<Vec<WikiSearchCandidate>>, String> {
    let index = index.handle();
    Ok(run_blocking(move || {
        let guard = lock_wiki_index!(index, &vault_path);
        ApiResult::ok(guard.search_scoped(&query, path.as_deref(), kind.as_ref()))
    })
    .await)
}

/// Explicitly rename one saved heading and rewrite every resolved inbound
/// heading fragment as one rollback-capable local transaction.
#[tauri::command]
#[specta::specta]
pub async fn wiki_rename_heading(
    args: WikiRenameHeadingArgs,
    index: State<'_, WikiIndexState>,
) -> Result<ApiResult<WikiRenameHeadingResult>, String> {
    let index = index.handle();
    Ok(run_blocking(move || {
        let vault = try_vault!(&args.vault_path);
        let mut guard = lock_wiki_index!(index);
        match run_heading_rename_transaction(
            &vault,
            &mut guard,
            &args.path,
            &args.heading_path,
            args.heading_line,
            &args.expected_content,
            &args.new_text,
            &args.dirty_paths,
        ) {
            Ok(result) => ApiResult::ok(result),
            Err(error) => ApiResult::err_with_details(
                AppError::message(error.to_string()),
                serde_json::json!({
                    "code": error.code,
                    "rollback": error.rollback,
                    "paths": error.paths,
                }),
            ),
        }
    })
    .await)
}

#[tauri::command]
#[specta::specta]
pub async fn graph_rebuild(
    index: State<'_, WikiIndexState>,
    vault_path: String,
) -> Result<ApiResult<RebuildResult>, String> {
    use crate::core::log_util::OpTimer;

    let index = index.handle();
    Ok(run_blocking(move || {
        let op = OpTimer::start("graph_rebuild");
        let mut guard = lock_wiki_index!(index; op);
        match guard.rebuild(&vault_path) {
            Ok(r) => {
                op.finish_ok();
                ApiResult::ok(r)
            }
            Err(e) => {
                let err = AppError::message(e);
                op.finish_err(&err);
                map_err(err)
            }
        }
    })
    .await)
}

#[derive(Debug, serde::Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct GraphApplyPathsArgs {
    pub vault_path: String,
    /// Absolute or vault-relative files and paper folders to fold into the index.
    pub paths: Vec<String>,
}

/// Update the wiki index from known paths. A cold index, or a path that is not
/// a file or a single paper folder, falls back to [`graph_rebuild`].
#[tauri::command]
#[specta::specta]
pub async fn graph_apply_paths(
    index: State<'_, WikiIndexState>,
    args: GraphApplyPathsArgs,
) -> Result<ApiResult<RebuildResult>, String> {
    use crate::core::log_util::OpTimer;

    let index = index.handle();
    Ok(run_blocking(move || {
        let op = OpTimer::start("graph_apply");
        let mut guard = lock_wiki_index!(index; op);
        match guard.apply_known_paths(&args.vault_path, &args.paths) {
            Ok(WikiPathApply::Applied(result)) => {
                op.finish_ok();
                ApiResult::ok(result)
            }
            Ok(WikiPathApply::NeedsRebuild) => {
                op.finish_ok_extra("fallback=rebuild");
                let rebuild = OpTimer::start("graph_rebuild");
                match guard.rebuild(&args.vault_path) {
                    Ok(result) => {
                        rebuild.finish_ok();
                        ApiResult::ok(result)
                    }
                    Err(error) => {
                        let err = AppError::message(error);
                        rebuild.finish_err(&err);
                        map_err(err)
                    }
                }
            }
            Err(error) => {
                let err = AppError::message(error);
                op.finish_err(&err);
                map_err(err)
            }
        }
    })
    .await)
}

#[derive(Debug, serde::Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct VaultGraphSnapshotArgs {
    pub vault_path: String,
    /// Minimum distinct library papers citing an unimported paper before it
    /// appears as a ghost node. Defaults to `2`.
    #[serde(default)]
    pub min_ghost_co_citations: Option<u32>,
    /// Maximum number of ghost nodes to return, ranked by co-citation count.
    /// Defaults to `80` (capped at `500`).
    #[serde(default)]
    pub max_ghost_nodes: Option<u32>,
}

/// Build the unified Vault knowledge graph snapshot (Markdown wikilinks,
/// library papers, paper-attached notes, and co-cited unimported ghost papers).
#[tauri::command]
#[specta::specta]
pub async fn vault_graph_snapshot(
    index: State<'_, WikiIndexState>,
    args: VaultGraphSnapshotArgs,
) -> Result<ApiResult<VaultGraphSnapshot>, String> {
    use crate::core::log_util::OpTimer;

    let index = index.handle();
    Ok(run_blocking(move || {
        let op = OpTimer::start("vault_graph_snapshot");
        let vault = try_vault!(&args.vault_path, op);
        let inputs = {
            let mut guard = lock_wiki_index!(index; op);
            if let Err(error) = guard.rebuild(&args.vault_path) {
                let err = AppError::message(error);
                op.finish_err(&err);
                return map_err(err);
            }
            WikiGraphInputs::from_index(&guard)
        };
        let options = VaultGraphSnapshotOptions {
            min_ghost_co_citations: args.min_ghost_co_citations,
            max_ghost_nodes: args.max_ghost_nodes,
        };
        match build_vault_graph_snapshot_from_inputs(&vault, inputs, &options) {
            Ok(snapshot) => {
                op.finish_ok_extra(format!(
                    "nodes={} edges={} ghosts={}",
                    snapshot.nodes.len(),
                    snapshot.edges.len(),
                    snapshot.total_ghost_candidates,
                ));
                ApiResult::ok(snapshot)
            }
            Err(err) => {
                op.finish_err(&err);
                map_err(err)
            }
        }
    })
    .await)
}
