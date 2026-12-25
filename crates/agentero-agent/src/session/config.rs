//! Session preferences. Warm sets model and collaboration only. A live turn
//! also sets reasoning effort and fast mode, and can cancel each ACP write.

use crate::acp::client::{timed_acp_request, wait_for_cancellation};
use crate::acp::updates::{
    collaboration_from_config_options, effort_from_config_options, fast_mode_value_to_set,
    is_fast_option, models_from_config_options, resolve_dsh_model_preference,
};
use crate::models::{AgentCollaborationEvent, AgentModelsEvent};
use agent_client_protocol::v1::schema::{
    SessionConfigId, SessionConfigOption, SessionConfigOptionValue, SessionId,
    SetSessionConfigOptionRequest, SetSessionConfigOptionResponse,
};
use agent_client_protocol::{v1::ConnectionTo, Agent};
use std::sync::Mutex;
use tokio::sync::watch;

// The slot and its notification handlers must read the same snapshot, including
// changes made by the agent during a prompt (e.g. a native slash command).
#[derive(Default)]
pub(crate) struct SessionConfigCache {
    current: Mutex<Option<(SessionId, Vec<SessionConfigOption>)>>,
}

impl SessionConfigCache {
    pub fn bind(&self, session_id: &SessionId, options: Vec<SessionConfigOption>) {
        if let Ok(mut current) = self.current.lock() {
            *current = Some((session_id.clone(), options));
        }
    }

    pub fn update(&self, session_id: &SessionId, options: &[SessionConfigOption]) {
        if let Ok(mut current) = self.current.lock() {
            if let Some((id, cached)) = current.as_mut() {
                if id == session_id {
                    options.clone_into(cached);
                }
            }
        }
    }

    pub fn options(&self) -> Vec<SessionConfigOption> {
        self.current
            .lock()
            .ok()
            .and_then(|g| g.as_ref().map(|(_, options)| options.clone()))
            .unwrap_or_default()
    }

    pub fn collaboration(
        &self,
        runtime_session_id: &str,
        agent_id: &str,
    ) -> Option<AgentCollaborationEvent> {
        let current = self.current.lock().ok()?;
        let (_, options) = current.as_ref()?;
        collaboration_from_config_options(runtime_session_id, agent_id, options)
    }
}

/// User-selected session preferences applied after the session opens.
#[derive(Debug, Clone, Default)]
pub(crate) struct RunPreferences {
    pub model_id: Option<String>,
    /// Set for an explicit user pick: always send one `set_config_option` even
    /// when the agent reports the same model as current (Fix #1087).
    pub force_model: bool,
    pub collaboration_mode_id: Option<String>,
    // An opening snapshot may not reflect the actual execution mode (#1477).
    pub force_collaboration: bool,
    pub reasoning_effort: Option<String>,
    pub prefer_highest_reasoning_effort: bool,
    /// Translation turns pick the lowest advertised effort (`none` / `off` /
    /// `minimal` / `low`, …) so the agent does not spend a reasoning pass on
    /// a closed transform. Ignored when an explicit effort is set.
    pub prefer_lowest_reasoning_effort: bool,
    pub fast_mode: Option<bool>,
}

impl RunPreferences {
    /// Translation is a closed transform: do not request the agent's highest
    /// reasoning effort. An explicit user effort still wins.
    pub fn for_workflow(
        workflow: Option<&str>,
        model_id: Option<String>,
        force_model: bool,
        collaboration_mode_id: Option<String>,
        reasoning_effort: Option<String>,
        prefer_highest_reasoning_effort: bool,
        fast_mode: Option<bool>,
    ) -> Self {
        let prefer_lowest = workflow == Some("translate") && reasoning_effort.is_none();
        Self {
            model_id,
            force_model,
            collaboration_mode_id,
            force_collaboration: true,
            reasoning_effort,
            prefer_highest_reasoning_effort: prefer_highest_reasoning_effort && !prefer_lowest,
            prefer_lowest_reasoning_effort: prefer_lowest,
            fast_mode,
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
    /// Each response replaces the entire option set. A model switch can change
    /// the available modes, efforts and service tiers. Only cancellation stops the turn.
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn apply(
        &self,
        connection: &ConnectionTo<Agent>,
        runtime_session_id: &str,
        agent_id: &str,
        session_id: &SessionId,
        options: &mut Vec<SessionConfigOption>,
        dsh_account_model_fallback: bool,
        mut cancellation: Option<&mut watch::Receiver<bool>>,
    ) -> Option<()> {
        let (effective_model, effective_force) = if dsh_account_model_fallback {
            resolve_dsh_model_preference(options, self.model_id.as_deref(), self.force_model)
        } else {
            (self.model_id.clone(), self.force_model)
        };
        if let Some(model) = effective_model.as_deref() {
            if let Some(models) = models_from_config_options(runtime_session_id, agent_id, options)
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
                    ModelApply::Updated(next) => *options = next,
                    ModelApply::Unchanged => {}
                    ModelApply::Cancelled => return None,
                }
            }
        }
        let collaboration = self.collaboration_mode_id.as_deref().and_then(|pref| {
            let ev = collaboration_from_config_options(runtime_session_id, agent_id, options)?;
            ((self.force_collaboration || pref != ev.current_id)
                && ev.modes.iter().any(|mode| mode.id == pref))
            .then_some((ev, pref))
        });
        if let Some((ev, pref)) = collaboration {
            match set_option(
                connection,
                session_id,
                "set collaboration mode",
                SessionConfigId::new(ev.config_id),
                SessionConfigOptionValue::value_id(pref.to_owned()),
                cancellation.as_deref_mut(),
            )
            .await?
            {
                Ok(response) => {
                    *options = response.config_options;
                    let current =
                        collaboration_from_config_options(runtime_session_id, agent_id, options)
                            .map(|ev| ev.current_id);
                    if current.as_deref() == Some(pref) {
                        log::debug!(target: "agentero::agent", "agent={agent_id} set collaboration mode: {pref}");
                    } else {
                        log::warn!(
                            target: "agentero::agent",
                            "agent={agent_id} collaboration mode not confirmed: pref={pref} current={current:?}"
                        );
                    }
                }
                Err(error) => log::warn!(
                    target: "agentero::agent",
                    "agent={agent_id} set collaboration mode failed: pref={pref} last_reported={} err={error}",
                    ev.current_id
                ),
            }
        }
        let effort =
            effort_from_config_options(runtime_session_id, agent_id, options).and_then(|ev| {
                let pref = self.resolve_reasoning_effort(&ev.efforts)?;
                (pref != ev.current_id && ev.efforts.iter().any(|effort| effort.id == pref))
                    .then_some((ev.config_id, pref))
            });
        if let Some((id, pref)) = effort {
            if let Ok(response) = set_option(
                connection,
                session_id,
                "set effort",
                SessionConfigId::new(id),
                SessionConfigOptionValue::value_id(pref),
                cancellation.as_deref_mut(),
            )
            .await?
            {
                *options = response.config_options;
            }
        }
        let fast = self.fast_mode.and_then(|enabled| {
            let opt = options.iter().find(|opt| is_fast_option(opt))?;
            Some((opt.id.clone(), fast_mode_value_to_set(opt, enabled)?))
        });
        if let Some((id, value)) = fast {
            if let Ok(response) = set_option(
                connection,
                session_id,
                "set fast mode",
                id,
                value,
                cancellation,
            )
            .await?
            {
                *options = response.config_options;
            }
        }
        Some(())
    }
}

/// Apply preferred model (free-form) and collaboration mode after session/new.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn apply_model_and_collaboration_prefs(
    connection: &ConnectionTo<Agent>,
    runtime_session_id: &str,
    agent_id: &str,
    acp_session_id: &SessionId,
    mut config_options: Vec<SessionConfigOption>,
    preferred_model: Option<String>,
    force_model: bool,
    preferred_collab: Option<String>,
    dsh_account_model_fallback: bool,
) -> Vec<SessionConfigOption> {
    RunPreferences {
        model_id: preferred_model,
        force_model,
        collaboration_mode_id: preferred_collab,
        force_collaboration: true,
        ..Default::default()
    }
    .apply(
        connection,
        runtime_session_id,
        agent_id,
        acp_session_id,
        &mut config_options,
        dsh_account_model_fallback,
        None,
    )
    .await
    .expect("warm preferences have no cancellation receiver");
    config_options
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
            RunPreferences::for_workflow(Some("translate"), None, false, None, None, true, None);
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
            None,
            Some("high".into()),
            false,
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
}
