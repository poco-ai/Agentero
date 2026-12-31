//! Tauri commands for arXiv daily recommendation.

use super::{
    last_result, list_embedding_models as fetch_embedding_models, probe_embedding_endpoint,
    recommend, resolve_models_config, resolve_probe_config, ListEmbeddingModelsResult,
    ProbeEmbeddingResult, RecommendResult,
};
use crate::core::blocking::run_blocking;
use crate::core::command_util::try_vault;
use crate::core::error::CommandError;
use crate::features::system::settings::AppSettingsStore;
use serde::Deserialize;
use tauri::{AppHandle, Manager};

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct RecommendArxivArgs {
    pub vault_path: String,
    /// Categories to fetch; falls back to the last run, then the defaults.
    #[serde(default)]
    pub categories: Option<Vec<String>>,
    #[serde(default)]
    pub top_n: Option<usize>,
    /// Recompute even when today's stored run covers the same categories.
    #[serde(default)]
    pub force: bool,
}

/// Rank today's arXiv papers against the Vault library.
///
/// Reuses the stored same-day run unless `force` is set, so the vault-open
/// prewarm and repeated page opens stay free.
#[tauri::command]
pub async fn recommend_arxiv(
    app: AppHandle,
    args: RecommendArxivArgs,
) -> Result<RecommendResult, CommandError> {
    let vault = try_vault!(&args.vault_path);
    // Read managed state before awaiting: the guard must not cross an await.
    let embedding = app.state::<AppSettingsStore>().embedding_config();
    match recommend(&vault, args.categories, args.top_n, args.force, embedding).await {
        Ok(result) => Ok(result),
        Err(e) => Err(CommandError::from(e)),
    }
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct RecommendArxivLastArgs {
    pub vault_path: String,
}

/// Stored recommendation run, if any — lets the page render before refreshing.
#[tauri::command]
pub async fn recommend_arxiv_last(
    args: RecommendArxivLastArgs,
) -> Result<Option<RecommendResult>, CommandError> {
    run_blocking(move || {
        let vault = try_vault!(&args.vault_path);
        match last_result(&vault) {
            Ok(result) => Ok(result),
            Err(e) => Err(CommandError::from(e)),
        }
    })
    .await
}

#[derive(Debug, Default, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ProbeEmbeddingArgs {
    /// Override the stored base URL. Empty / missing keeps the stored value.
    #[serde(default)]
    pub base_url: Option<String>,
    /// Override the stored API key. Empty / missing keeps the stored value.
    /// The Host's `*` mask is also treated as "use the stored secret".
    #[serde(default)]
    pub api_key: Option<String>,
    /// Override the stored model. Empty / missing keeps the stored value.
    #[serde(default)]
    pub model: Option<String>,
}

/// Liveness check for the user's configured embedding endpoint.
///
/// Reads the stored embedding config; the optional args let the caller
/// (typically the Agent settings pane) probe a draft that has not been
/// committed yet. Returns `ERR_NO_EMBEDDING` when nothing is configured so
/// the UI can route the user to the settings page.
#[tauri::command]
pub async fn probe_embedding(
    app: AppHandle,
    args: ProbeEmbeddingArgs,
) -> Result<ProbeEmbeddingResult, CommandError> {
    // Read managed state before awaiting: the guard must not cross an await.
    let settings = app.state::<AppSettingsStore>();
    let uses_builtin = settings.embedding_is_builtin();
    let (builtin_config, stored_custom) = if uses_builtin {
        (
            settings.embedding_config(),
            (String::new(), None, String::new()),
        )
    } else {
        (None, settings.embedding_custom_fields())
    };
    let (resolved_base, resolved_key, resolved_model) = resolve_probe_config(
        uses_builtin,
        builtin_config,
        stored_custom,
        args.base_url.as_deref(),
        args.api_key.as_deref(),
        args.model.as_deref(),
    )
    .map_err(CommandError::from)?;
    match probe_embedding_endpoint(&resolved_base, resolved_key.as_deref(), &resolved_model).await {
        Ok(result) => Ok(result),
        Err(e) => Err(CommandError::from(e)),
    }
}

#[derive(Debug, Default, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ListEmbeddingModelsArgs {
    /// Override the stored base URL. Empty / missing keeps the stored value.
    #[serde(default)]
    pub base_url: Option<String>,
    /// Override the stored API key. Empty / missing keeps the stored value.
    /// The Host's `*` mask is also treated as "use the stored secret".
    #[serde(default)]
    pub api_key: Option<String>,
}

/// Fetch available models from an OpenAI-compatible embedding endpoint's
/// `/models` route (auto-handling optional `/v1`).
///
/// Mirrors `probe_embedding`'s credential resolution: built-in endpoints ignore
/// caller overrides, and custom drafts fall back to stored secrets when masked.
#[tauri::command]
pub async fn list_embedding_models(
    app: AppHandle,
    args: ListEmbeddingModelsArgs,
) -> Result<ListEmbeddingModelsResult, CommandError> {
    // Read managed state before awaiting: the guard must not cross an await.
    let settings = app.state::<AppSettingsStore>();
    let uses_builtin = settings.embedding_is_builtin();
    let (builtin_config, stored_custom) = if uses_builtin {
        (
            settings.embedding_config(),
            (String::new(), None, String::new()),
        )
    } else {
        (None, settings.embedding_custom_fields())
    };
    let (resolved_base, resolved_key) = resolve_models_config(
        uses_builtin,
        builtin_config,
        stored_custom,
        args.base_url.as_deref(),
        args.api_key.as_deref(),
    )
    .map_err(CommandError::from)?;
    match fetch_embedding_models(&resolved_base, resolved_key.as_deref()).await {
        Ok(result) => Ok(result),
        Err(e) => Err(CommandError::from(e)),
    }
}
