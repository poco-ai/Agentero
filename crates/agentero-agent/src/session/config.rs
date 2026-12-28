//! Session preferences and connection-scoped ACP config state.
//!
//! Warm applies the model preference only; live turns also apply reasoning
//! effort and fast mode, and can cancel each ACP write. Collaboration modes are
//! session-scoped state owned inside ACP rather than client preferences.

use crate::acp::client::{timed_acp_request, wait_for_cancellation};
use crate::acp::interaction::PermissionPolicy;
use crate::acp::updates::{
    effort_from_config_options, fast_mode_value_to_set, is_fast_option, models_from_config_options,
    permission_mode_value_to_set, resolve_dsh_model_preference, richer_models_event,
    store_richer_models,
};
use crate::models::AgentModelsEvent;
use agent_client_protocol::v1::schema::{
    SessionConfigId, SessionConfigOption, SessionConfigOptionValue, SessionId,
    SetSessionConfigOptionRequest, SetSessionConfigOptionResponse,
};
use agent_client_protocol::{v1::ConnectionTo, Agent};
use std::sync::Mutex;
use tokio::sync::watch;

/// Connection-scoped snapshot of the active ACP session's config options and
/// richest known model catalog.
///
/// Shared between transport notification handlers and the session/pool owner so
/// `ConfigOptionUpdate` pushes, vendor model pushes, and `set_config_option`
/// responses during warm setup, live turns, and warm-idle all converge on one
/// source of truth.
pub(crate) struct SessionConfigState {
    agent_id: String,
    inner: Mutex<SessionConfigInner>,
}

#[derive(Default)]
struct SessionConfigInner {
    session_id: Option<SessionId>,
    options: Vec<SessionConfigOption>,
    models: Option<AgentModelsEvent>,
}

impl SessionConfigState {
    pub fn new(agent_id: impl Into<String>) -> Self {
        Self {
            agent_id: agent_id.into(),
            inner: Mutex::new(SessionConfigInner::default()),
        }
    }

    pub fn agent_id(&self) -> &str {
        &self.agent_id
    }

    /// Bind a newly opened/resumed/loaded session's initial config snapshot.
    pub fn bind_session(
        &self,
        session_id: &SessionId,
        options: Vec<SessionConfigOption>,
        legacy_models: Option<AgentModelsEvent>,
    ) {
        let Ok(mut inner) = self.inner.lock() else {
            return;
        };
        inner.session_id = Some(session_id.clone());
        inner.options = options;
        let models = richer_models_event(
            models_from_config_options("", &self.agent_id, &inner.options),
            legacy_models,
        );
        if let Some(ev) = models {
            store_richer_models(&mut inner.models, ev);
        }
    }

    /// Apply fresh config options from a `set_config_option` response or an
    /// inbound `ConfigOptionUpdate` notification.
    pub fn update_options(&self, session_id: &SessionId, options: Vec<SessionConfigOption>) {
        let Ok(mut inner) = self.inner.lock() else {
            return;
        };
        if inner.session_id.as_ref() == Some(session_id) {
            inner.options = options;
            if let Some(ev) = models_from_config_options("", &self.agent_id, &inner.options) {
                store_richer_models(&mut inner.models, ev);
            }
        } else if inner.session_id.is_none() {
            // Keep richer model catalogs pushed right after `session/new`
            // before the response returns and binds the session (#638).
            if let Some(ev) = models_from_config_options("", &self.agent_id, &options) {
                store_richer_models(&mut inner.models, ev);
            }
        }
    }

    /// Record a vendor model-catalog push (e.g. Grok `_x.ai/models/update`).
    pub fn record_models(&self, event: AgentModelsEvent) {
        if let Ok(mut inner) = self.inner.lock() {
            store_richer_models(&mut inner.models, event);
        }
    }

    pub fn options(&self) -> Vec<SessionConfigOption> {
        self.inner
            .lock()
            .map(|inner| inner.options.clone())
            .unwrap_or_default()
    }

    pub fn models(&self, runtime_session_id: &str) -> Option<AgentModelsEvent> {
        self.inner.lock().ok().and_then(|inner| {
            inner.models.as_ref().map(|ev| AgentModelsEvent {
                session_id: runtime_session_id.to_string(),
                ..ev.clone()
            })
        })
    }
}

/// User-selected session preferences applied after the session opens.
#[derive(Debug, Clone, Default)]
pub(crate) struct RunPreferences {
    pub model_id: Option<String>,
    /// Set for an explicit user pick: always send one `set_config_option` even
    /// when the agent reports the same model as current (Fix #1087).
    pub force_model: bool,
    pub reasoning_effort: Option<String>,
    pub prefer_highest_reasoning_effort: bool,
    /// Translation turns pick the lowest advertised effort (`none` / `off` /
    /// `minimal` / `low`, …) so the agent does not spend a reasoning pass on
    /// a closed transform. Ignored when an explicit effort is set.
    pub prefer_lowest_reasoning_effort: bool,
    pub fast_mode: Option<bool>,
    /// Best-effort ACP session permission/sandbox mode sync (e.g. Codex `mode`
    /// `read-only` / `auto` / `full-access` or Claude `default` / `bypassPermissions`).
    pub permission_policy: Option<PermissionPolicy>,
}

impl RunPreferences {
    /// Translation is a closed transform: do not request the agent's highest
    /// reasoning effort. An explicit user effort still wins.
    #[allow(clippy::too_many_arguments)]
    pub fn for_workflow(
        workflow: Option<&str>,
        model_id: Option<String>,
        force_model: bool,
        reasoning_effort: Option<String>,
        prefer_highest_reasoning_effort: bool,
        fast_mode: Option<bool>,
        permission_policy: Option<PermissionPolicy>,
    ) -> Self {
        let prefer_lowest = workflow == Some("translate") && reasoning_effort.is_none();
        Self {
            model_id,
            force_model,
            reasoning_effort,
            prefer_highest_reasoning_effort: prefer_highest_reasoning_effort && !prefer_lowest,
            prefer_lowest_reasoning_effort: prefer_lowest,
            fast_mode,
            permission_policy,
        }
    }

    pub fn resolve_reasoning_effort(
        &self,
        choices: &[crate::models::AgentEffortChoice],
    ) -> Option<String> {
        if self.reasoning_effort.is_some() {
            return self.reasoning_effort.clone();
        }
        let lowest = self.prefer_lowest_reasoning_effort;
        if !lowest && !self.prefer_highest_reasoning_effort {
            return None;
        }
        // ACP supplies no rank. Keep this known ordering in sync with reasoning-effort.ts.
        let order = [
            "none", "off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra",
        ];
        let mut selected = None;
        for choice in choices {
            // One unrecognized id makes the entire ordering ambiguous.
            let rank = order
                .iter()
                .position(|id| id.eq_ignore_ascii_case(&choice.id))?;
            let score = if lowest { order.len() - rank } else { rank };
            if selected.is_none_or(|(best, _)| score > best) {
                selected = Some((score, choice.id.as_str()));
            }
        }
        selected.map(|(_, id)| id.to_string())
    }
}

/// Whether the model preference needs a `session/set_config_option` request.
///
/// `force` marks an explicit user pick. The agent's reported `current` is not
/// proof of the running model (claude-acp reports the settings-file model while
/// the process runs `env.ANTHROPIC_MODEL`, see #1087), so a pick — including
/// re-picking the model the agent claims is current — is always sent. Automatic
/// warm / restore keeps the dedupe. An unreported current is unknown and always
/// sends.
pub(crate) fn model_change_needed(current_id: &str, model_id: &str, force: bool) -> bool {
    let pref = model_id.trim();
    if pref.is_empty() {
        return false;
    }
    force || current_id.trim().is_empty() || pref != current_id.trim()
}

// None means the caller cancelled. An ACP rejection or timeout is best-effort:
// the next preference must still be resolved against the last accepted options.
async fn set_option(
    connection: &ConnectionTo<Agent>,
    session_id: &SessionId,
    label: &str,
    id: SessionConfigId,
    value: SessionConfigOptionValue,
    cancellation: Option<&mut watch::Receiver<bool>>,
) -> Option<Result<SetSessionConfigOptionResponse, agent_client_protocol::Error>> {
    let request = timed_acp_request(
        label,
        connection
            .send_request(SetSessionConfigOptionRequest::new(
                session_id.clone(),
                id,
                value,
            ))
            .block_task(),
    );
    match cancellation {
        Some(cancel) => tokio::select! {
            result = request => Some(result),
            () = wait_for_cancellation(cancel) => None,
        },
        None => Some(request.await),
    }
}

/// Result of applying the model preference to an open ACP session.
pub(crate) enum ModelApply {
    /// Nothing changed: the preference already matched, or the set failed.
    Unchanged,
    /// The agent returned fresh config options after a successful set.
    Updated(Vec<SessionConfigOption>),
    /// The caller's cancellation fired before the set settled.
    Cancelled,
}

/// Send the model preference through ACP when [`model_change_needed`] says so.
///
/// Shared by the warm and run paths so the "same model" decision, the attempt
/// for ids outside the advertised catalog, and the failure log cannot drift
/// apart. A rejected/timed-out set is logged as a warning and leaves the config
/// options unchanged; the caller decides whether that ends the turn.
pub(crate) async fn apply_model_preference(
    connection: &ConnectionTo<Agent>,
    agent_id: &str,
    acp_session_id: &SessionId,
    models: &AgentModelsEvent,
    model_id: &str,
    force: bool,
    cancellation: Option<&mut watch::Receiver<bool>>,
) -> ModelApply {
    if !model_change_needed(&models.current_id, model_id, force) {
        return ModelApply::Unchanged;
    }
    let pref = model_id.trim();
    // Attempt the preferred model even when it is not in the advertised
    // catalog (third-party / gateway free-form ids).
    let listed = models.models.iter().any(|m| m.id == pref);
    let Some(response) = set_option(
        connection,
        acp_session_id,
        "set model",
        SessionConfigId::new(models.config_id.as_str()),
        SessionConfigOptionValue::value_id(pref.to_owned()),
        cancellation,
    )
    .await
    else {
        return ModelApply::Cancelled;
    };
    match response {
        Ok(response) => ModelApply::Updated(response.config_options),
        Err(error) => {
            log::warn!(
                target: "agentero::agent",
                "agent={} set model failed (listed={} force={}): pref={} err={}",
                agent_id,
                listed,
                force,
                pref,
                error
            );
            ModelApply::Unchanged
        }
    }
}

impl RunPreferences {
    /// Each accepted write updates `config` immediately so partial progress
    /// survives cancellation and concurrent `ConfigOptionUpdate` pushes are not
    /// overwritten when no write occurs. Only cancellation stops the turn.
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn apply(
        &self,
        connection: &ConnectionTo<Agent>,
        runtime_session_id: &str,
        agent_id: &str,
        session_id: &SessionId,
        config: &SessionConfigState,
        dsh_account_model_fallback: bool,
        mut cancellation: Option<&mut watch::Receiver<bool>>,
    ) -> Option<Vec<SessionConfigOption>> {
        let options = config.options();
        let (effective_model, effective_force) = if dsh_account_model_fallback {
            resolve_dsh_model_preference(&options, self.model_id.as_deref(), self.force_model)
        } else {
            (self.model_id.clone(), self.force_model)
        };
        if let Some(model) = effective_model.as_deref() {
            if let Some(models) = models_from_config_options(runtime_session_id, agent_id, &options)
            {
                match apply_model_preference(
                    connection,
                    agent_id,
                    session_id,
                    &models,
                    model,
                    effective_force,
                    cancellation.as_deref_mut(),
                )
                .await
                {
                    ModelApply::Updated(next) => config.update_options(session_id, next),
                    ModelApply::Unchanged => {}
                    ModelApply::Cancelled => return None,
                }
            }
        }
        let effort = effort_from_config_options(runtime_session_id, agent_id, &config.options())
            .and_then(|ev| {
                let pref = self.resolve_reasoning_effort(&ev.efforts)?;
                (pref != ev.current_id && ev.efforts.iter().any(|effort| effort.id == pref))
                    .then_some((ev.config_id, pref))
            });
        if let Some((id, pref)) = effort {
            match set_option(
                connection,
                session_id,
                "set effort",
                SessionConfigId::new(id),
                SessionConfigOptionValue::value_id(pref.clone()),
                cancellation.as_deref_mut(),
            )
            .await?
            {
                Ok(response) => config.update_options(session_id, response.config_options),
                Err(error) => log::warn!(
                    target: "agentero::agent",
                    "agent={agent_id} set effort failed: pref={pref} err={error}"
                ),
            }
        }
        let fast = self.fast_mode.and_then(|enabled| {
            let options = config.options();
            let opt = options.iter().find(|opt| is_fast_option(opt))?;
            Some((
                opt.id.clone(),
                fast_mode_value_to_set(opt, enabled)?,
                enabled,
            ))
        });
        if let Some((id, value, enabled)) = fast {
            match set_option(
                connection,
                session_id,
                "set fast mode",
                id,
                value,
                cancellation.as_deref_mut(),
            )
            .await?
            {
                Ok(response) => config.update_options(session_id, response.config_options),
                Err(error) => log::warn!(
                    target: "agentero::agent",
                    "agent={agent_id} set fast mode failed: enabled={enabled} err={error}"
                ),
            }
        }
        if let Some(policy) = self.permission_policy {
            if let Some((id, value_id)) = permission_mode_value_to_set(&config.options(), policy) {
                match set_option(
                    connection,
                    session_id,
                    "set permission mode",
                    id,
                    SessionConfigOptionValue::value_id(value_id.clone()),
                    cancellation,
                )
                .await?
                {
                    Ok(response) => config.update_options(session_id, response.config_options),
                    Err(error) => log::warn!(
                        target: "agentero::agent",
                        "agent={agent_id} set permission mode failed: policy={policy:?} value={value_id} err={error}"
                    ),
                }
            }
        }
        Some(config.options())
    }
}

/// Apply preferred model (free-form) after warm `session/new`.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn apply_warm_model_pref(
    connection: &ConnectionTo<Agent>,
    runtime_session_id: &str,
    agent_id: &str,
    acp_session_id: &SessionId,
    config: &SessionConfigState,
    preferred_model: Option<String>,
    force_model: bool,
    dsh_account_model_fallback: bool,
) -> Vec<SessionConfigOption> {
    RunPreferences {
        model_id: preferred_model,
        force_model,
        ..Default::default()
    }
    .apply(
        connection,
        runtime_session_id,
        agent_id,
        acp_session_id,
        config,
        dsh_account_model_fallback,
        None,
    )
    .await
    .expect("warm preferences have no cancellation receiver")
}

#[cfg(test)]
mod tests {
    use super::{model_change_needed, RunPreferences};
    use crate::models::AgentEffortChoice;

    fn choices(ids: &[&str]) -> Vec<AgentEffortChoice> {
        ids.iter()
            .map(|id| AgentEffortChoice {
                id: id.to_string(),
                name: id.to_string(),
                description: None,
            })
            .collect()
    }

    #[test]
    fn changing_to_the_reported_current_is_skipped_unless_forced() {
        // Automatic warm / restore: the agent reports the same model.
        assert!(!model_change_needed("sonnet", "sonnet", false));
        // Explicit pick, including re-picking the reported current: always send.
        assert!(model_change_needed("sonnet", "sonnet", true));
        // Different model either way.
        assert!(model_change_needed("opus", "sonnet", false));
        // Unknown current (legacy payload without currentModelId) always sends.
        assert!(model_change_needed("", "sonnet", false));
        // No preference is never a request, forced or not.
        assert!(!model_change_needed("sonnet", "  ", true));
        // Whitespace is not a different model.
        assert!(!model_change_needed(" sonnet ", "sonnet", false));
    }

    #[test]
    fn resolves_highest_after_model_setup_without_warm_options() {
        let prefs = RunPreferences {
            prefer_highest_reasoning_effort: true,
            ..Default::default()
        };
        assert_eq!(
            prefs
                .resolve_reasoning_effort(&choices(&["xhigh", "low", "high"]))
                .as_deref(),
            Some("xhigh")
        );
        assert_eq!(
            prefs
                .resolve_reasoning_effort(&choices(&["low", "max", "xhigh"]))
                .as_deref(),
            Some("max")
        );
    }

    #[test]
    fn explicit_effort_takes_precedence_over_highest() {
        let prefs = RunPreferences {
            reasoning_effort: Some("medium".into()),
            prefer_highest_reasoning_effort: true,
            ..Default::default()
        };
        assert_eq!(
            prefs
                .resolve_reasoning_effort(&choices(&["low", "medium", "xhigh"]))
                .as_deref(),
            Some("medium")
        );
    }

    #[test]
    fn no_override_for_other_callers_or_unknown_orderings() {
        assert!(RunPreferences::default()
            .resolve_reasoning_effort(&choices(&["low", "high"]))
            .is_none());
        let prefs = RunPreferences {
            prefer_highest_reasoning_effort: true,
            ..Default::default()
        };
        assert!(prefs
            .resolve_reasoning_effort(&choices(&["deep", "high"]))
            .is_none());
        assert!(prefs.resolve_reasoning_effort(&[]).is_none());
    }

    #[test]
    fn translate_workflow_requests_the_lowest_advertised_effort() {
        let prefs =
            RunPreferences::for_workflow(Some("translate"), None, false, None, true, None, None);
        assert!(prefs.prefer_lowest_reasoning_effort);
        assert!(!prefs.prefer_highest_reasoning_effort);
        assert_eq!(
            prefs
                .resolve_reasoning_effort(&choices(&["high", "none", "low"]))
                .as_deref(),
            Some("none")
        );
        assert_eq!(
            prefs
                .resolve_reasoning_effort(&choices(&["high", "low"]))
                .as_deref(),
            Some("low")
        );
        // Unknown ordering: do not guess a value the session did not advertise
        // under a name we can rank.
        assert!(prefs
            .resolve_reasoning_effort(&choices(&["deep", "high"]))
            .is_none());
    }

    #[test]
    fn explicit_effort_beats_translate_lowest() {
        let prefs = RunPreferences::for_workflow(
            Some("translate"),
            None,
            false,
            Some("high".into()),
            false,
            None,
            None,
        );
        assert!(!prefs.prefer_lowest_reasoning_effort);
        assert_eq!(
            prefs
                .resolve_reasoning_effort(&choices(&["none", "low", "high"]))
                .as_deref(),
            Some("high")
        );
    }

    #[test]
    fn workflow_preserves_permission_policy_for_acp_sync() {
        let prefs = RunPreferences::for_workflow(
            Some("free"),
            None,
            false,
            None,
            false,
            None,
            Some(crate::acp::interaction::PermissionPolicy::Auto),
        );
        assert!(matches!(
            prefs.permission_policy,
            Some(crate::acp::interaction::PermissionPolicy::Auto)
        ));
    }
}
