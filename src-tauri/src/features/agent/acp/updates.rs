use crate::features::agent::models::{
    AgentCollaborationEvent, AgentCommand, AgentCommandInput, AgentCommandsEvent, AgentCost,
    AgentEffortChoice, AgentEffortEvent, AgentFastModeEvent, AgentModeChoice, AgentModelChoice,
    AgentModelsEvent, AgentPlanEntry, AgentPlanEvent, AgentSessionInfoEvent, AgentStatusEvent,
    AgentStreamKind, AgentSubagentMeta, AgentToolEvent, AgentUsageEvent,
};
use crate::features::agent::prompt::skills::normalize_acp_command_name;
use crate::features::agent::runtime::events::AgentEventEmitter;
use agent_client_protocol::schema::MaybeUndefined;
use agent_client_protocol::v1::schema::{
    AvailableCommandInput, AvailableCommandsUpdate, PlanEntry, PlanEntryPriority, PlanEntryStatus,
    PlanUpdateContent, SessionConfigKind, SessionConfigOption, SessionConfigOptionCategory,
    SessionConfigOptionValue, SessionConfigSelect, SessionConfigSelectGroup,
    SessionConfigSelectOption, SessionConfigSelectOptions, SessionNotification, SessionUpdate,
    ToolCallContent, ToolCallStatus, ToolKind,
};
use std::collections::{HashMap, HashSet};

/// Extract normalized command/skill names advertised by ACP `AvailableCommandsUpdate`.
pub(crate) fn normalized_available_command_names(upd: &AvailableCommandsUpdate) -> HashSet<String> {
    upd.available_commands
        .iter()
        .map(|command| normalize_acp_command_name(&command.name))
        .filter(|name| !name.is_empty())
        .collect()
}

pub(crate) fn agent_cost_from_acp(
    cost: Option<&agent_client_protocol::v1::schema::Cost>,
) -> Option<AgentCost> {
    cost.map(|c| AgentCost {
        amount: c.amount,
        currency: c.currency.clone(),
    })
}

fn json_str_at(value: Option<&serde_json::Value>, keys: &[&str]) -> Option<String> {
    let obj = value?.as_object()?;
    for key in keys {
        if let Some(s) = obj.get(*key).and_then(|v| v.as_str()) {
            let trimmed = s.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

fn meta_str_at(
    meta: Option<&serde_json::Map<String, serde_json::Value>>,
    keys: &[&str],
) -> Option<String> {
    let obj = meta?;
    for key in keys {
        if let Some(s) = obj.get(*key).and_then(|v| v.as_str()) {
            let trimmed = s.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

/// Detect whether a tool call represents a spawned subagent (Claude Code `Agent`/`Task`,
/// OpenCode `task`/`subtask`, Codex/Dsh/Antigravity subagent calls) and extract
/// lightweight metadata for the subagent card & tree UI.
pub(crate) fn detect_subagent_meta(
    title: Option<&str>,
    kind: Option<&str>,
    input: Option<&serde_json::Value>,
    output: Option<&serde_json::Value>,
    meta: Option<&serde_json::Map<String, serde_json::Value>>,
) -> Option<AgentSubagentMeta> {
    let title_lower = title.unwrap_or("").trim().to_ascii_lowercase();
    let kind_lower = kind.unwrap_or("").trim().to_ascii_lowercase();
    let agent_type = json_str_at(
        input,
        &[
            "subagent_type",
            "subagentType",
            "agent_type",
            "agentType",
            "agent",
            "role",
            "type_name",
            "TypeName",
        ],
    )
    .or_else(|| meta_str_at(meta, &["subagentType", "agentType", "agent"]));
    let child_session_id = meta_str_at(
        meta,
        &[
            "childSessionId",
            "child_session_id",
            "subagentSessionId",
            "subagent_session_id",
            "sessionId",
            "session_id",
        ],
    )
    .or_else(|| {
        json_str_at(
            output,
            &[
                "childSessionId",
                "child_session_id",
                "sessionId",
                "session_id",
                "conversationId",
                "agentId",
                "task_id",
            ],
        )
    })
    .or_else(|| {
        json_str_at(
            input,
            &[
                "childSessionId",
                "child_session_id",
                "sessionId",
                "session_id",
            ],
        )
    });
    let description =
        json_str_at(input, &["description", "prompt", "task", "Role", "Prompt"]).map(|s| {
            let first_line = s.lines().next().unwrap_or(&s).trim();
            if first_line.chars().count() > 160 {
                let truncated: String = first_line.chars().take(157).collect();
                format!("{truncated}...")
            } else {
                first_line.to_string()
            }
        });
    let background = input
        .and_then(|v| v.as_object())
        .and_then(|obj| {
            obj.get("run_in_background")
                .or_else(|| obj.get("background"))
                .and_then(|v| v.as_bool())
        })
        .unwrap_or(false);

    let title_looks_subagent = title_lower == "task"
        || title_lower == "agent"
        || title_lower == "subtask"
        || title_lower == "subagent"
        || title_lower.starts_with("task:")
        || title_lower.starts_with("task ")
        || title_lower.starts_with("agent:")
        || title_lower.starts_with("agent ")
        || title_lower.starts_with("subagent")
        || title_lower.contains("sub-agent")
        || title_lower.contains("invoke_subagent");
    let kind_looks_subagent = kind_lower == "subagent" || kind_lower == "task";

    if title_looks_subagent
        || kind_looks_subagent
        || agent_type.is_some()
        || child_session_id.is_some()
    {
        Some(AgentSubagentMeta {
            child_session_id,
            agent_type,
            description,
            background,
        })
    } else {
        None
    }
}

pub(crate) fn stream_from_update(update: &SessionUpdate) -> Option<(String, AgentStreamKind)> {
    match update {
        SessionUpdate::AgentMessageChunk(chunk) => {
            text_from_content_block(&chunk.content).map(|t| (t, AgentStreamKind::Message))
        }
        SessionUpdate::AgentThoughtChunk(chunk) => {
            text_from_content_block(&chunk.content).map(|t| (t, AgentStreamKind::Thought))
        }
        _ => None,
    }
}

pub(crate) fn text_from_content_block(
    block: &agent_client_protocol::v1::schema::ContentBlock,
) -> Option<String> {
    match block {
        agent_client_protocol::v1::schema::ContentBlock::Text(t) => Some(t.text.clone()),
        _ => None,
    }
}

/// `pi-acp` forwards pi's CLI startup banner (`pi v0.84.1` followed by a
/// Context / Skills / Extensions inventory) as a plain agent message right after
/// `session/new`, so it would otherwise render ahead of the actual answer.
pub(crate) fn is_pi_startup_banner(text: &str) -> bool {
    let mut lines = text.trim_start().lines();
    let Some(version) = lines.next().and_then(|l| l.trim().strip_prefix("pi v")) else {
        return false;
    };
    if !version.starts_with(|c: char| c.is_ascii_digit()) {
        return false;
    }
    lines
        .map(str::trim)
        .find(|line| !line.is_empty())
        .is_some_and(|line| line == "---" || line.starts_with("## "))
}

/// Recognize only the legacy instruction-budget advisory, not arbitrary assistant warnings.
pub(crate) fn is_codex_instruction_warning(text: &str) -> bool {
    let body = text.trim();
    body.strip_prefix("Warning: ")
        .or_else(|| body.strip_prefix("Config warning: "))
        .is_some_and(|message| {
            message.starts_with("Combined user instructions use ")
                && message.contains("project_doc_max_bytes")
        })
}

/// Same window as the pi startup banner: Codex message chunks, and only before
/// this turn has any assistant text.
pub(crate) fn should_drop_codex_instruction_warning(
    drop_warnings: bool,
    kind: AgentStreamKind,
    chunk: &str,
    content_empty: bool,
) -> bool {
    drop_warnings
        && kind == AgentStreamKind::Message
        && content_empty
        && is_codex_instruction_warning(chunk)
}

pub(crate) fn tool_status_str(s: ToolCallStatus) -> &'static str {
    match s {
        ToolCallStatus::Pending => "pending",
        ToolCallStatus::InProgress => "in_progress",
        ToolCallStatus::Completed => "completed",
        ToolCallStatus::Failed => "failed",
        _ => "pending",
    }
}

pub(crate) fn tool_kind_str(k: ToolKind) -> &'static str {
    match k {
        ToolKind::Read => "read",
        ToolKind::Edit => "edit",
        ToolKind::Delete => "delete",
        ToolKind::Move => "move",
        ToolKind::Search => "search",
        ToolKind::Execute => "execute",
        ToolKind::Think => "think",
        ToolKind::Fetch => "fetch",
        ToolKind::SwitchMode => "switch_mode",
        ToolKind::Other => "other",
        _ => "other",
    }
}

fn plan_status_str(s: &PlanEntryStatus) -> &'static str {
    match s {
        PlanEntryStatus::Pending => "pending",
        PlanEntryStatus::InProgress => "in_progress",
        PlanEntryStatus::Completed => "completed",
        _ => "pending",
    }
}

fn plan_priority_str(p: &PlanEntryPriority) -> &'static str {
    match p {
        PlanEntryPriority::High => "high",
        PlanEntryPriority::Medium => "medium",
        PlanEntryPriority::Low => "low",
        _ => "medium",
    }
}

fn native_plan_entries(entries: &[PlanEntry]) -> Vec<AgentPlanEntry> {
    entries
        .iter()
        .map(|entry| AgentPlanEntry {
            content: entry.content.clone(),
            status: plan_status_str(&entry.status).to_string(),
            priority: plan_priority_str(&entry.priority).to_string(),
        })
        .collect()
}

fn tool_plan_entries(input: &serde_json::Value, key: &str) -> Option<Vec<AgentPlanEntry>> {
    let entries: Vec<_> = input
        .get(key)?
        .as_array()?
        .iter()
        .filter_map(|entry| {
            let content = json_str_at(Some(entry), &["content", "step", "title", "text"])?;
            let status = match entry
                .get("status")?
                .as_str()?
                .trim()
                .to_ascii_lowercase()
                .as_str()
            {
                "pending" | "todo" | "not_started" => "pending",
                "in_progress" | "in-progress" | "inprogress" => "in_progress",
                "completed" | "complete" | "done" => "completed",
                _ => return None,
            };
            let priority = match entry.get("priority").and_then(|value| value.as_str()) {
                Some("high") => "high",
                Some("low") => "low",
                _ => "medium",
            };
            Some(AgentPlanEntry {
                content,
                status: status.to_owned(),
                priority: priority.to_owned(),
            })
        })
        .collect();
    (!entries.is_empty()).then_some(entries)
}

fn is_explicit_model_category(opt: &SessionConfigOption) -> bool {
    matches!(
        opt.category.as_ref(),
        Some(SessionConfigOptionCategory::Model)
    )
}

fn is_model_name_fallback(opt: &SessionConfigOption) -> bool {
    // Only used when no category=Model option exists. Avoid matching
    // "model_config" / "thought model" style options when possible.
    let n = opt.name.to_ascii_lowercase();
    n == "model" || n == "models" || n.ends_with(" model") || n.starts_with("model ")
}

fn model_config_candidates(opts: &[SessionConfigOption]) -> Vec<&SessionConfigOption> {
    // Prefer explicit category=model so we don't accidentally pick model_config etc.
    let mut candidates: Vec<&SessionConfigOption> = opts
        .iter()
        .filter(|o| is_explicit_model_category(o))
        .collect();
    if candidates.is_empty() {
        candidates = opts.iter().filter(|o| is_model_name_fallback(o)).collect();
    }
    candidates
}

fn find_model_config_select(
    opts: &[SessionConfigOption],
) -> Option<(&SessionConfigOption, &SessionConfigSelect)> {
    model_config_candidates(opts)
        .into_iter()
        .find_map(|opt| match &opt.kind {
            SessionConfigKind::Select(sel) => Some((opt, sel)),
            _ => None,
        })
}

/// Parse Dsh's opaque ACP model value (`["<provider>","<model>"]`).
pub(crate) fn parse_dsh_model_route(value: &str) -> Option<(String, String)> {
    let trimmed = value.trim();
    if !trimmed.starts_with('[') {
        return None;
    }
    let [provider, model]: [String; 2] = serde_json::from_str(trimmed).ok()?;
    let provider = provider.trim();
    let model = model.trim();
    if provider.is_empty() || model.is_empty() {
        return None;
    }
    Some((provider.to_string(), model.to_string()))
}

fn is_synthetic_dsh_official_option(opt: &SessionConfigSelectOption, current_value: &str) -> bool {
    if opt.value.0.as_ref() != current_value || opt.description.is_some() {
        return false;
    }
    parse_dsh_model_route(opt.value.0.as_ref())
        .is_some_and(|(provider, model_id)| provider == "deepseek-official" && opt.name == model_id)
}

fn is_unconfigured_dsh_official_group(
    group: &SessionConfigSelectGroup,
    current_value: &str,
) -> bool {
    group.group.0.as_ref() == "deepseek-official"
        && group.options.len() == 1
        && is_synthetic_dsh_official_option(&group.options[0], current_value)
}

/// Resolve the effective model preference for Dsh (`dsh --profile acp`).
///
/// Dsh defaults to `["deepseek-official","deepseek-v4-flash"]` even when
/// `DEEPSEEK_API_KEY` is unset. When `deepseek-account` (or another configured
/// provider) has models and `deepseek-official` is unconfigured — or the
/// session is still on the unconfigured default synthetic placeholder — switch
/// directly to the account model and ignore stale `deepseek-official` prefs.
pub(crate) fn resolve_dsh_model_preference(
    opts: &[SessionConfigOption],
    preferred_model: Option<&str>,
    force_model: bool,
) -> (Option<String>, bool) {
    let Some((_, sel)) = find_model_config_select(opts) else {
        return (preferred_model.map(str::to_string), force_model);
    };
    let SessionConfigSelectOptions::Grouped(groups) = &sel.options else {
        return (preferred_model.map(str::to_string), force_model);
    };

    let current = sel.current_value.0.as_ref();
    let official_group = groups
        .iter()
        .find(|g| g.group.0.as_ref() == "deepseek-official");
    let official_unconfigured = official_group.is_none()
        || official_group.is_some_and(|g| is_unconfigured_dsh_official_group(g, current));
    let account_first = groups
        .iter()
        .find(|g| g.group.0.as_ref() == "deepseek-account")
        .and_then(|g| g.options.first())
        .map(|o| o.value.0.as_ref());
    let other_configured_first = groups
        .iter()
        .filter(|g| {
            g.group.0.as_ref() != "deepseek-official" && g.group.0.as_ref() != "deepseek-account"
        })
        .find_map(|g| g.options.first())
        .map(|o| o.value.0.as_ref());
    let fallback = account_first.or(other_configured_first);
    let current_is_official =
        parse_dsh_model_route(current).is_some_and(|(provider, _)| provider == "deepseek-official");

    match preferred_model.map(str::trim).filter(|s| !s.is_empty()) {
        Some(pref) => {
            if parse_dsh_model_route(pref)
                .is_some_and(|(provider, _)| provider == "deepseek-official")
                && official_unconfigured
            {
                if current_is_official {
                    (fallback.map(str::to_string), false)
                } else {
                    (None, false)
                }
            } else {
                (Some(pref.to_string()), force_model)
            }
        }
        None => {
            if official_group.is_some_and(|g| is_unconfigured_dsh_official_group(g, current)) {
                (fallback.map(str::to_string), false)
            } else if account_first.is_some()
                && official_group.is_some_and(|g| {
                    g.options
                        .iter()
                        .any(|o| is_synthetic_dsh_official_option(o, current))
                })
            {
                (account_first.map(str::to_string), false)
            } else {
                (None, false)
            }
        }
    }
}

/// Deduplicate model choices: agents often list the same model under multiple
/// groups (e.g. Recent + All) or with the same display name and different ids.
fn dedupe_model_choices(models: Vec<AgentModelChoice>) -> Vec<AgentModelChoice> {
    let mut seen_ids: HashSet<String> = HashSet::new();
    let mut seen_names: HashSet<(Option<String>, String)> = HashSet::new();
    let mut out = Vec::with_capacity(models.len());
    let mut dropped = 0u32;

    for m in models {
        let id_key = m.id.trim().to_string();
        let name_key = m.name.trim().to_ascii_lowercase();
        if id_key.is_empty() || name_key.is_empty() {
            dropped += 1;
            continue;
        }
        // Dsh exposes distinct provider routes (e.g. deepseek-official vs
        // deepseek-account) that share display names like DeepSeek-V4.1-Flash.
        let route_provider = parse_dsh_model_route(&id_key).map(|(provider, _)| provider);
        let dedupe_name_key = (route_provider, name_key);
        if seen_ids.contains(&id_key) || seen_names.contains(&dedupe_name_key) {
            dropped += 1;
            continue;
        }
        seen_ids.insert(id_key);
        seen_names.insert(dedupe_name_key);
        out.push(AgentModelChoice {
            id: m.id.trim().to_string(),
            name: m.name.trim().to_string(),
            group: m.group,
        });
    }

    if dropped > 0 {
        log::debug!(
            target: "agentero::agent",
            "model catalog deduped: kept={}, dropped_duplicates={}",
            out.len(),
            dropped
        );
    }
    out
}

fn collect_model_choices_from_select(
    sel: &agent_client_protocol::v1::schema::SessionConfigSelect,
) -> (Vec<AgentModelChoice>, bool) {
    let mut models = Vec::new();
    let mut dropped_unconfigured_current = false;
    let current_value = sel.current_value.0.as_ref();
    match &sel.options {
        SessionConfigSelectOptions::Ungrouped(list) => {
            for o in list {
                models.push(AgentModelChoice {
                    id: o.value.to_string(),
                    name: o.name.clone(),
                    group: None,
                });
            }
        }
        SessionConfigSelectOptions::Grouped(groups) => {
            for g in groups {
                if is_unconfigured_dsh_official_group(g, current_value) {
                    dropped_unconfigured_current = true;
                    continue;
                }
                for o in &g.options {
                    models.push(AgentModelChoice {
                        id: o.value.to_string(),
                        name: o.name.clone(),
                        // Keep first group only after dedupe-by-name; still useful for UI.
                        group: Some(g.name.clone()),
                    });
                }
            }
        }
        _ => {}
    }
    (models, dropped_unconfigured_current)
}

fn collect_choices_from_select(
    sel: &agent_client_protocol::v1::schema::SessionConfigSelect,
) -> Vec<AgentModelChoice> {
    let mut models = Vec::new();
    match &sel.options {
        SessionConfigSelectOptions::Ungrouped(list) => {
            for o in list {
                models.push(AgentModelChoice {
                    id: o.value.to_string(),
                    name: o.name.clone(),
                    group: None,
                });
            }
        }
        SessionConfigSelectOptions::Grouped(groups) => {
            for g in groups {
                for o in &g.options {
                    models.push(AgentModelChoice {
                        id: o.value.to_string(),
                        name: o.name.clone(),
                        // Keep first group only after dedupe-by-name; still useful for UI.
                        group: Some(g.name.clone()),
                    });
                }
            }
        }
        _ => {}
    }
    models
}

fn model_group_from_id(id: &str) -> Option<String> {
    id.split_once(':')
        .or_else(|| id.split_once('/'))
        .map(|(prefix, _)| prefix.trim().to_string())
        .filter(|g| !g.is_empty())
}

fn first_string<'a>(value: &'a serde_json::Value, keys: &[&str]) -> Option<&'a str> {
    keys.iter()
        .find_map(|key| value.get(*key).and_then(|v| v.as_str()))
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn session_models_object(value: &serde_json::Value) -> Option<&serde_json::Value> {
    value
        .get("models")
        .or_else(|| value.pointer("/_meta/models"))
        .or_else(|| value.pointer("/_meta/opencode/models"))
}

pub(crate) fn richer_models_event(
    config: Option<AgentModelsEvent>,
    raw: Option<AgentModelsEvent>,
) -> Option<AgentModelsEvent> {
    match (config, raw) {
        (Some(config), Some(raw)) => {
            let use_raw = raw.models.len() > config.models.len();
            // Size picks the catalog, but either payload may be the only one
            // that reports a current model (legacy `models` objects omit it).
            // Keep a reported current instead of letting the richer list blank
            // it, and never fabricate one (#1087).
            let current_id = if use_raw && !raw.current_id.is_empty() {
                raw.current_id.clone()
            } else if !config.current_id.is_empty() {
                config.current_id.clone()
            } else {
                raw.current_id.clone()
            };
            if use_raw {
                log::debug!(
                    target: "agentero::agent",
                    "agent={} using raw session models over config options: raw={} config={} current={}",
                    raw.agent_id,
                    raw.models.len(),
                    config.models.len(),
                    current_id
                );
                Some(AgentModelsEvent { current_id, ..raw })
            } else {
                Some(AgentModelsEvent {
                    current_id,
                    ..config
                })
            }
        }
        (Some(config), None) => Some(config),
        (None, Some(raw)) => Some(raw),
        (None, None) => None,
    }
}

/// Store `event` only when it is at least as large as the current catalog.
///
/// opencode 2.x reports a partial model catalog on `session/new` and pushes the
/// complete one moments later via `config_option_update`. A warm result (or
/// pooled-slot snapshot) captured before that push still carries the partial
/// list, so replacing unconditionally would shrink the picker and hide custom
/// providers (#638). Richer wins; equal counts refresh to the newer event.
pub(crate) fn store_richer_models(slot: &mut Option<AgentModelsEvent>, event: AgentModelsEvent) {
    let replace = slot
        .as_ref()
        .is_none_or(|prev| event.models.len() >= prev.models.len());
    if replace {
        *slot = Some(event);
    }
}

/// Fallback model selector extraction for agents that still expose the
/// pre-stabilization top-level `models` field on `session/new` (e.g. hermes-agent
/// before it migrated to `configOptions`, see NousResearch/hermes-agent#81067).
///
/// The official ACP Rust schema drops the field on deserialize, so the caller
/// passes the raw `session/new` response `serde_json::Value` (obtained via an
/// `UntypedMessage` request) and we read `result.models` here.
///
/// Shape: `{ "models": { "availableModels": [{ "modelId", "name", ... }],
///                       "currentModelId": "..." } }`.
/// OpenCode 2.x can also place this object under `_meta.models`; keep parsing
/// both so a partial ACP `configOptions` catalog does not hide custom providers.
pub(crate) fn models_from_session_models_value(
    session_id: &str,
    agent_id: &str,
    value: &serde_json::Value,
) -> Option<AgentModelsEvent> {
    let models_obj = session_models_object(value)?;
    let event = models_from_models_object(session_id, agent_id, models_obj)?;
    log::debug!(
        target: "agentero::agent",
        "agent={} using legacy top-level session models field: count={} current={}",
        agent_id,
        event.models.len(),
        event.current_id
    );
    Some(event)
}

/// Grok Build's `_x.ai/models/update` params carry the same catalog shape as
/// the legacy top-level `models` object (`currentModelId` / `availableModels`).
pub(crate) fn models_from_grok_update(
    session_id: &str,
    agent_id: &str,
    params: &crate::features::agent::acp::grok_models::GrokModelsUpdateParams,
) -> Option<AgentModelsEvent> {
    let models_obj = serde_json::to_value(params).ok()?;
    let event = models_from_models_object(session_id, agent_id, &models_obj)?;
    log::debug!(
        target: "agentero::agent",
        "agent={} grok models update: count={} current={}",
        agent_id,
        event.models.len(),
        event.current_id
    );
    Some(event)
}

fn models_from_models_object(
    session_id: &str,
    agent_id: &str,
    models_obj: &serde_json::Value,
) -> Option<AgentModelsEvent> {
    let available = models_obj
        .get("availableModels")
        .or_else(|| models_obj.get("available_models"))?
        .as_array()?;
    let mut models = Vec::with_capacity(available.len());
    for entry in available {
        let id = first_string(entry, &["modelId", "model_id", "id", "value"])?.to_string();
        if id.is_empty() {
            continue;
        }
        let name = first_string(entry, &["name", "label", "displayName", "title"])
            .unwrap_or(&id)
            .to_string();
        let group =
            first_string(entry, &["provider", "providerId", "provider_id"]).map(str::to_string);
        let group = group.or_else(|| model_group_from_id(&id));
        models.push(AgentModelChoice { id, name, group });
    }
    let mut models = dedupe_model_choices(models);
    if models.is_empty() {
        return None;
    }

    let current_id = first_string(
        models_obj,
        &[
            "currentModelId",
            "current_model_id",
            "currentModel",
            "current",
        ],
    )
    .unwrap_or_default()
    .to_string();
    if !current_id.is_empty() && !models.iter().any(|m| m.id == current_id) {
        models.insert(
            0,
            AgentModelChoice {
                id: current_id.clone(),
                name: current_id.clone(),
                group: None,
            },
        );
    }
    // A missing current stays unknown (empty) instead of borrowing the first
    // catalog entry: a fabricated current makes callers skip the model switch
    // that would really apply the user's pick (#1087).

    Some(AgentModelsEvent {
        session_id: session_id.to_string(),
        agent_id: agent_id.to_string(),
        // The vendor field carries no config option id; the picker only needs a
        // stable key for persistence, and "model" matches the standard option id.
        config_id: "model".to_string(),
        current_id,
        models,
    })
}

/// Extract model selector catalog from ACP session config options.
pub(crate) fn models_from_config_options(
    session_id: &str,
    agent_id: &str,
    opts: &[SessionConfigOption],
) -> Option<AgentModelsEvent> {
    for opt in model_config_candidates(opts) {
        let SessionConfigKind::Select(sel) = &opt.kind else {
            continue;
        };
        let (raw, dropped_unconfigured_current) = collect_model_choices_from_select(sel);
        let raw_len = raw.len();
        let mut models = dedupe_model_choices(raw);
        let current_id = if dropped_unconfigured_current {
            String::new()
        } else {
            sel.current_value.to_string()
        };
        // Third-party / gateway defaults (e.g. DeepSeek via cc-switch) may set a
        // current model id that is not present in the advertised selector catalog.
        // Surface it so the client can select and persist it.
        let current_trim = current_id.trim();
        if !dropped_unconfigured_current
            && !current_trim.is_empty()
            && !models.iter().any(|m| m.id == current_trim)
        {
            models.insert(
                0,
                AgentModelChoice {
                    id: current_trim.to_string(),
                    name: current_trim.to_string(),
                    group: None,
                },
            );
            log::debug!(
                target: "agentero::agent",
                "agent={} config_id={} injected current model not in catalog: {}",
                agent_id,
                opt.id,
                current_trim
            );
        }
        if models.is_empty() {
            continue;
        }
        if raw_len != models.len() {
            log::debug!(
                target: "agentero::agent",
                "agent={} config_id={} model list: raw={} unique={}",
                agent_id,
                opt.id,
                raw_len,
                models.len()
            );
        }
        return Some(AgentModelsEvent {
            session_id: session_id.to_string(),
            agent_id: agent_id.to_string(),
            config_id: opt.id.to_string(),
            current_id,
            models,
        });
    }
    None
}

fn is_effort_option(opt: &SessionConfigOption) -> bool {
    matches!(
        opt.category.as_ref(),
        Some(SessionConfigOptionCategory::ThoughtLevel)
    ) || matches!(opt.id.0.as_ref(), "reasoning_effort" | "effort")
}

pub(crate) fn is_fast_option(opt: &SessionConfigOption) -> bool {
    let id = opt.id.0.as_ref();
    match opt.category.as_ref() {
        Some(SessionConfigOptionCategory::Speed) => matches!(id, "fast" | "fast-mode"),
        Some(SessionConfigOptionCategory::ModelConfig) => {
            id == "fast-mode"
                || (id != "ultrafast-mode" && opt.name.to_ascii_lowercase().contains("fast"))
        }
        _ => false,
    }
}

fn is_collaboration_option(opt: &SessionConfigOption) -> bool {
    let SessionConfigKind::Select(sel) = &opt.kind else {
        return false;
    };
    if is_explicit_model_category(opt) || is_effort_option(opt) || is_fast_option(opt) {
        return false;
    }

    let choices = collect_mode_choices_from_select(sel);
    if choices.is_empty() {
        return false;
    }

    // 1. Explicit plan option: any selector offering a "plan" choice (e.g. Codex
    //    `collaboration_mode`, Antigravity native `mode`).
    let has_plan = choices
        .iter()
        .any(|m| m.id.eq_ignore_ascii_case("plan") || m.name.eq_ignore_ascii_case("plan"));
    if has_plan {
        return true;
    }

    // Pure permission/sandbox selectors (e.g. read-only / agent without plan) are handled
    // by Agentero's permission system, not surfaced as session/collaboration mode.
    let is_pure_sandbox = choices.iter().any(|m| {
        let mid = m.id.to_ascii_lowercase();
        mid == "read-only" || mid == "read_only" || mid == "readonly"
    });
    if is_pure_sandbox {
        return false;
    }

    // 2. Vendor collaboration naming (Codex `collaboration_mode`).
    let id = opt.id.0.to_ascii_lowercase();
    if id == "collaboration_mode"
        || id == "collaboration-mode"
        || id == "session_mode"
        || id == "session-mode"
    {
        return true;
    }
    if let Some(SessionConfigOptionCategory::Other(cat)) = opt.category.as_ref() {
        let cat_lower = cat.to_ascii_lowercase();
        if cat_lower == "collaboration_mode"
            || cat_lower == "collaboration-mode"
            || cat_lower == "session_mode"
        {
            return true;
        }
    }
    let name_lower = opt.name.to_ascii_lowercase();
    if name_lower == "collaboration mode" || name_lower == "collaboration" {
        return true;
    }

    // 3. ACP standard Mode category or id="mode"
    matches!(
        opt.category.as_ref(),
        Some(SessionConfigOptionCategory::Mode)
    ) || id == "mode"
        || name_lower == "mode"
        || name_lower == "session mode"
}

fn collect_mode_choices_from_select(
    sel: &agent_client_protocol::v1::schema::SessionConfigSelect,
) -> Vec<AgentModeChoice> {
    let mut modes = Vec::new();
    match &sel.options {
        SessionConfigSelectOptions::Ungrouped(list) => {
            for o in list {
                modes.push(AgentModeChoice {
                    id: o.value.to_string(),
                    name: o.name.clone(),
                    description: o.description.clone(),
                });
            }
        }
        SessionConfigSelectOptions::Grouped(groups) => {
            for g in groups {
                for o in &g.options {
                    modes.push(AgentModeChoice {
                        id: o.value.to_string(),
                        name: o.name.clone(),
                        description: o.description.clone(),
                    });
                }
            }
        }
        _ => {}
    }
    modes
}

/// Extract collaboration mode (Codex Default / Plan) from ACP config options.
pub(crate) fn collaboration_from_config_options(
    session_id: &str,
    agent_id: &str,
    opts: &[SessionConfigOption],
) -> Option<AgentCollaborationEvent> {
    // When an agent provides multiple mode-like options (e.g. Codex exposes both
    // permission-sandbox `mode` and workflow `collaboration_mode`), prioritize the
    // one that explicitly offers a "plan" mode choice.
    let opt = opts
        .iter()
        .filter(|opt| is_collaboration_option(opt))
        .max_by_key(|opt| {
            if let SessionConfigKind::Select(sel) = &opt.kind {
                let choices = collect_mode_choices_from_select(sel);
                if choices.iter().any(|m| {
                    m.id.eq_ignore_ascii_case("plan") || m.name.eq_ignore_ascii_case("plan")
                }) {
                    return 2;
                }
            }
            1
        })?;
    let SessionConfigKind::Select(sel) = &opt.kind else {
        return None;
    };
    let modes = collect_mode_choices_from_select(sel)
        .into_iter()
        .filter(|m| !m.id.trim().is_empty() && !m.name.trim().is_empty())
        .collect::<Vec<_>>();
    if modes.is_empty() {
        return None;
    }
    Some(AgentCollaborationEvent {
        session_id: session_id.to_string(),
        agent_id: agent_id.to_string(),
        config_id: opt.id.to_string(),
        current_id: sel.current_value.to_string(),
        modes,
    })
}

pub(crate) fn effort_from_config_options(
    session_id: &str,
    agent_id: &str,
    opts: &[SessionConfigOption],
) -> Option<AgentEffortEvent> {
    let opt = opts.iter().find(|opt| is_effort_option(opt))?;
    let SessionConfigKind::Select(sel) = &opt.kind else {
        return None;
    };
    let efforts = collect_choices_from_select(sel)
        .into_iter()
        .map(|choice| AgentEffortChoice {
            id: choice.id,
            name: choice.name,
            description: None,
        })
        .collect::<Vec<_>>();
    if efforts.is_empty() {
        return None;
    }
    Some(AgentEffortEvent {
        session_id: session_id.to_string(),
        agent_id: agent_id.to_string(),
        config_id: opt.id.to_string(),
        current_id: sel.current_value.to_string(),
        efforts,
    })
}

pub(crate) fn fast_mode_from_config_options(
    session_id: &str,
    agent_id: &str,
    opts: &[SessionConfigOption],
) -> Option<AgentFastModeEvent> {
    let opt = opts.iter().find(|opt| is_fast_option(opt))?;
    let enabled = match &opt.kind {
        SessionConfigKind::Boolean(value) => value.current_value,
        SessionConfigKind::Select(value) => value.current_value.0.as_ref() == "on",
        _ => return None,
    };
    Some(AgentFastModeEvent {
        session_id: session_id.to_string(),
        agent_id: agent_id.to_string(),
        config_id: opt.id.to_string(),
        enabled,
    })
}

/// Value to write for the fast-mode option, or `None` when the session already
/// holds the requested value. Mirrors the `pref != current_id` guards used for
/// model/collaboration/effort so unchanged config skips the set_config RPC.
pub(crate) fn fast_mode_value_to_set(
    opt: &SessionConfigOption,
    enabled: bool,
) -> Option<SessionConfigOptionValue> {
    let target_id = if enabled { "on" } else { "off" };
    match &opt.kind {
        SessionConfigKind::Boolean(current) if current.current_value != enabled => {
            Some(SessionConfigOptionValue::boolean(enabled))
        }
        SessionConfigKind::Select(current) if current.current_value.0.as_ref() != target_id => {
            Some(SessionConfigOptionValue::value_id(target_id))
        }
        _ => None,
    }
}

pub(crate) fn emit_session_config_options(
    app: &AgentEventEmitter,
    session_id: &str,
    agent_id: &str,
    opts: &[SessionConfigOption],
) {
    if let Some(ev) = models_from_config_options(session_id, agent_id, opts) {
        let _ = app.emit("agent:models", ev);
    }
    if let Some(ev) = collaboration_from_config_options(session_id, agent_id, opts) {
        let _ = app.emit("agent:collaboration", ev);
    }
    if let Some(ev) = effort_from_config_options(session_id, agent_id, opts) {
        let _ = app.emit("agent:effort", ev);
    }
    if let Some(ev) = fast_mode_from_config_options(session_id, agent_id, opts) {
        let _ = app.emit("agent:fast-mode", ev);
    }
}

/// Cap tool payloads relayed to the webview. `raw_input`/`raw_output` of
/// read/fetch-style tools can carry whole files (MBs) per ToolCallUpdate; the
/// transcript only renders a preview, so ship a bounded head + marker instead.
pub(crate) const TOOL_PAYLOAD_MAX_BYTES: usize = 32 * 1024;
const TOOL_TERMINAL_OUTPUT_MAX_BYTES: usize = TOOL_PAYLOAD_MAX_BYTES / 2;

/// State shared by tool calls and their partial ACP updates in one run/replay.
#[derive(Clone, Default)]
pub(crate) struct ToolUpdateState {
    children: HashMap<String, AgentSubagentMeta>,
    tool_children: HashMap<String, String>,
    native_plans: Vec<(String, Vec<AgentPlanEntry>)>,
    outputs: HashMap<String, serde_json::Value>,
    plans: HashMap<String, ToolPlanState>,
}

#[derive(Clone, Default)]
struct ToolPlanState {
    name: Option<String>,
    title: Option<String>,
    plan: Option<Vec<AgentPlanEntry>>,
    todos: Option<Vec<AgentPlanEntry>>,
    emitted: Option<(&'static str, Vec<AgentPlanEntry>)>,
}

impl ToolUpdateState {
    // A plan update replaces one named snapshot. Removing it reveals the
    // previous active plan, including when replaying a durable transcript.
    pub(crate) fn observe(&mut self, update: &SessionUpdate) -> Option<Vec<AgentPlanEntry>> {
        match update {
            SessionUpdate::Plan(plan) => return Some(native_plan_entries(&plan.entries)),
            SessionUpdate::PlanUpdate(update) => {
                let (id, entries) = match &update.plan {
                    PlanUpdateContent::Items(items) => {
                        (&items.plan_id, native_plan_entries(&items.entries))
                    }
                    PlanUpdateContent::Markdown(md) => (
                        &md.plan_id,
                        if md.content.trim().is_empty() {
                            vec![]
                        } else {
                            vec![AgentPlanEntry {
                                content: md.content.clone(),
                                status: "pending".into(),
                                priority: "medium".into(),
                            }]
                        },
                    ),
                    _ => return None,
                };
                self.native_plans.retain(|(key, _)| key != id.0.as_ref());
                self.native_plans.push((id.0.to_string(), entries));
            }
            SessionUpdate::PlanRemoved(removed) => {
                self.native_plans
                    .retain(|(key, _)| key != removed.plan_id.0.as_ref());
            }
            SessionUpdate::SubagentUpdate(update) => {
                let id = update.session_id.to_string();
                let child = self
                    .children
                    .entry(id.clone())
                    .or_insert_with(|| AgentSubagentMeta {
                        child_session_id: Some(id),
                        ..Default::default()
                    });
                for (field, value) in [
                    (&mut child.agent_type, &update.title),
                    (&mut child.description, &update.description),
                ] {
                    match value {
                        MaybeUndefined::Value(value) => *field = Some(value.clone()),
                        MaybeUndefined::Null => *field = None,
                        _ => {}
                    }
                }
                return None;
            }
            _ => return None,
        }
        Some(
            self.native_plans
                .last()
                .map(|(_, entries)| entries.clone())
                .unwrap_or_default(),
        )
    }

    pub(crate) fn child_for_tool(&self, id: &str) -> Option<AgentSubagentMeta> {
        self.children.get(self.tool_children.get(id)?).cloned()
    }

    // Normalize full and incremental calls once for both streaming and replay.
    pub(crate) fn tool_event(
        &mut self,
        session_id: &str,
        update: &SessionUpdate,
    ) -> Option<(AgentToolEvent, Option<Vec<AgentPlanEntry>>)> {
        let (id, name, title, kind, status, input, raw_output, content, meta, full) = match update {
            SessionUpdate::ToolCall(t) => (
                t.tool_call_id.to_string(),
                t.name.as_deref(),
                Some(t.title.clone()),
                Some(t.kind),
                Some(t.status),
                t.raw_input.clone(),
                t.raw_output.clone(),
                t.content.as_slice(),
                t.meta.as_ref(),
                true,
            ),
            SessionUpdate::ToolCallUpdate(t) => {
                let f = &t.fields;
                (
                    t.tool_call_id.to_string(),
                    f.name.as_deref(),
                    f.title.clone(),
                    f.kind,
                    f.status,
                    f.raw_input.clone(),
                    f.raw_output.clone(),
                    f.content.as_deref().unwrap_or_default(),
                    t.meta.as_ref(),
                    false,
                )
            }
            _ => return None,
        };
        if let Some(child) = content.iter().find_map(|part| match part {
            ToolCallContent::Session(reference) => Some(reference.session_id.to_string()),
            _ => None,
        }) {
            self.children
                .entry(child.clone())
                .or_insert_with(|| AgentSubagentMeta {
                    child_session_id: Some(child.clone()),
                    ..Default::default()
                });
            self.tool_children.insert(id.clone(), child);
        }
        let output = self.output_for_update(&id, raw_output, content, meta);
        let plan = if self.native_plans.is_empty() {
            self.plan_for_update(&id, name, title.as_deref(), input.as_ref())
        } else {
            None
        };
        let kind = kind.map(tool_kind_str).map(str::to_owned);
        let subagent = self.child_for_tool(&id).or_else(|| {
            detect_subagent_meta(
                title.as_deref(),
                kind.as_deref(),
                input.as_ref(),
                output.as_ref(),
                meta,
            )
        });
        Some((
            AgentToolEvent {
                session_id: session_id.to_owned(),
                tool_call_id: id,
                title,
                kind,
                status: status.map(tool_status_str).map(str::to_owned),
                input,
                output,
                full,
                subagent,
            },
            plan,
        ))
    }

    /// `Some(empty)` withdraws this tool's previously emitted plan.
    pub(crate) fn plan_for_update(
        &mut self,
        id: &str,
        name: Option<&str>,
        title: Option<&str>,
        input: Option<&serde_json::Value>,
    ) -> Option<Vec<AgentPlanEntry>> {
        if name.is_none() && title.is_none() && input.is_none() {
            return None;
        }
        let state = self.plans.entry(id.to_owned()).or_default();
        if let Some(name) = name {
            state.name = Some(name.to_owned());
        }
        if let Some(title) = title {
            state.title = Some(title.to_owned());
        }
        if let Some(input) = input {
            // Keep just the plan-shaped fields: identity can arrive after rawInput,
            // and unrelated tool inputs can be large.
            state.plan = tool_plan_entries(input, "plan");
            state.todos = tool_plan_entries(input, "todos");
        }
        let label = state.name.as_deref().or(state.title.as_deref())?.trim();
        let (key, entries) = if label.eq_ignore_ascii_case("update_plan") {
            ("plan", state.plan.as_ref())
        } else if label.eq_ignore_ascii_case("TodoWrite")
            || label.eq_ignore_ascii_case("todo_write")
        {
            ("todos", state.todos.as_ref())
        } else {
            ("", None)
        };
        if let Some(entries) = entries {
            // Some adapters echo the input at completion after a newer plan has arrived.
            if state
                .emitted
                .as_ref()
                .is_some_and(|(previous, snapshot)| *previous == key && snapshot == entries)
            {
                return None;
            }
            state.emitted = Some((key, entries.clone()));
            return Some(entries.clone());
        }
        // An authoritative name can disprove an earlier title match. Missing
        // or malformed input alone does not invalidate an existing snapshot.
        if state.name.is_some()
            && state
                .emitted
                .as_ref()
                .is_some_and(|(previous, _)| *previous != key)
        {
            state.emitted = None;
            return Some(Vec::new());
        }
        None
    }

    /// Accumulates terminal deltas because the webview replaces tool output on every update.
    pub(crate) fn output_for_update(
        &mut self,
        tool_call_id: &str,
        raw_output: Option<serde_json::Value>,
        content: &[ToolCallContent],
        meta: Option<&agent_client_protocol::v1::schema::Meta>,
    ) -> Option<serde_json::Value> {
        let delta = meta.and_then(|meta| meta.get("terminal_output_delta"));
        let exit = meta.and_then(|meta| meta.get("terminal_exit"));
        if delta.is_none() && exit.is_none() {
            let output = tool_output_payload(raw_output, content);
            if !self.outputs.contains_key(tool_call_id) {
                if let Some(output) = output.clone() {
                    self.outputs.insert(tool_call_id.to_string(), output);
                }
            }
            return output;
        }

        let output = self
            .outputs
            .entry(tool_call_id.to_string())
            .or_insert_with(|| match tool_output_payload(raw_output, content) {
                Some(serde_json::Value::Object(output)) => serde_json::Value::Object(output),
                Some(serde_json::Value::String(stdout)) => {
                    serde_json::json!({ "stdout": stdout })
                }
                Some(raw) => serde_json::json!({ "stdout": "", "rawOutput": raw }),
                None => serde_json::json!({ "stdout": "" }),
            });
        if !output.is_object() {
            let previous = std::mem::replace(output, serde_json::json!({ "stdout": "" }));
            if let Some(stdout) = previous.as_str() {
                output["stdout"] = serde_json::Value::String(stdout.to_string());
            } else {
                output["rawOutput"] = previous;
            }
        }
        let object = output
            .as_object_mut()
            .expect("tool output accumulator stores objects");
        if !object.contains_key("stdout") && !object.contains_key("stderr") {
            object.insert(
                "stdout".to_string(),
                serde_json::Value::String(String::new()),
            );
        }

        if let Some(data) = delta
            .and_then(|value| value.get("data").or(Some(value)))
            .and_then(serde_json::Value::as_str)
        {
            let stream = delta
                .and_then(|value| value.get("stream"))
                .and_then(serde_json::Value::as_str)
                .unwrap_or("stdout");
            let key = if stream.eq_ignore_ascii_case("stderr") {
                "stderr"
            } else {
                "stdout"
            };
            let current = object
                .get(key)
                .and_then(serde_json::Value::as_str)
                .unwrap_or_default();
            let other_key = if key == "stdout" { "stderr" } else { "stdout" };
            let other_len = object
                .get(other_key)
                .and_then(serde_json::Value::as_str)
                .map_or(0, str::len);
            let remaining = TOOL_TERMINAL_OUTPUT_MAX_BYTES
                .saturating_sub(other_len)
                .saturating_sub(current.len());
            let needs_marker = data.len() > remaining;
            let marker = "\n[output truncated]";
            let content_budget = if needs_marker {
                remaining.saturating_sub(marker.len())
            } else {
                remaining
            };
            let mut end = content_budget.min(data.len());
            while end > 0 && !data.is_char_boundary(end) {
                end -= 1;
            }
            let mut next = String::with_capacity(current.len() + end + marker.len());
            next.push_str(current);
            next.push_str(&data[..end]);
            if needs_marker && remaining >= marker.len() {
                next.push_str(marker);
            }
            object.insert(key.to_string(), serde_json::Value::String(next));
        }

        if let Some(exit_code) = exit
            .and_then(|value| value.get("exit_code").or_else(|| value.get("exitCode")))
            .and_then(serde_json::Value::as_i64)
        {
            object.insert(
                "exitCode".to_string(),
                serde_json::Value::Number(exit_code.into()),
            );
        }
        let output = cap_terminal_output(output);
        if exit.is_some() {
            self.outputs.remove(tool_call_id);
        }
        output
    }
}

fn cap_terminal_output(output: &serde_json::Value) -> Option<serde_json::Value> {
    let mut output = output.clone();
    if let Some(object) = output.as_object_mut() {
        let mut remaining = TOOL_TERMINAL_OUTPUT_MAX_BYTES;
        for key in ["stdout", "stderr"] {
            let Some(text) = object.get(key).and_then(serde_json::Value::as_str) else {
                continue;
            };
            let mut end = remaining.min(text.len());
            while end > 0 && !text.is_char_boundary(end) {
                end -= 1;
            }
            let marker = "\n[output truncated]";
            let clipped = if end < text.len() && remaining >= marker.len() {
                let mut marker_start = end.min(remaining - marker.len());
                while marker_start > 0 && !text.is_char_boundary(marker_start) {
                    marker_start -= 1;
                }
                format!("{}{}", &text[..marker_start], marker)
            } else {
                text[..end].to_string()
            };
            remaining = remaining.saturating_sub(clipped.len());
            object.insert(key.to_string(), serde_json::Value::String(clipped));
        }
    }
    cap_tool_payload(Some(output))
}

// ACP updates can carry output only in native content blocks. Retain those
// alongside raw provider metadata; updates need not repeat the initial kind.
fn tool_output_payload(
    raw_output: Option<serde_json::Value>,
    content: &[ToolCallContent],
) -> Option<serde_json::Value> {
    let text: Vec<_> = content
        .iter()
        .filter_map(|item| match item {
            ToolCallContent::Content(item) => text_from_content_block(&item.content),
            _ => None,
        })
        .collect();
    if text.is_empty() {
        return cap_tool_payload(raw_output);
    }
    let mut output = match raw_output {
        Some(serde_json::Value::Object(output)) => output,
        Some(raw) => serde_json::Map::from_iter([("rawOutput".into(), raw)]),
        None => serde_json::Map::new(),
    };
    output
        .entry("stdout")
        .or_insert_with(|| serde_json::Value::String(text.join("\n")));
    cap_tool_payload(Some(serde_json::Value::Object(output)))
}

pub(crate) fn cap_tool_payload(value: Option<serde_json::Value>) -> Option<serde_json::Value> {
    let value = value?;
    let serialized = serde_json::to_string(&value).unwrap_or_default();
    if serialized.len() <= TOOL_PAYLOAD_MAX_BYTES {
        return Some(value);
    }
    // Keep raw text for string payloads; other shapes fall back to their JSON.
    let source = match value {
        serde_json::Value::String(s) => s,
        _ => serialized,
    };
    let total = source.len();
    let mut cut = TOOL_PAYLOAD_MAX_BYTES.min(total);
    while cut > 0 && !source.is_char_boundary(cut) {
        cut -= 1;
    }
    Some(serde_json::Value::String(format!(
        "{}\n… [truncated {} of {} bytes]",
        &source[..cut],
        total - cut,
        total
    )))
}

/// Extract file-mutation signals (`ToolCallContent::Diff` old/new text and
/// `locations` on Edit/Delete/Move tools) from an ACP `SessionUpdate` so the
/// vault review tracker can record pre-edit fallback baselines.
pub(crate) fn extract_acp_tool_file_signals(
    update: &SessionUpdate,
) -> Vec<crate::features::vault::review::AcpFileSignal> {
    use crate::features::vault::review::AcpFileSignal;

    let mut signals = Vec::new();
    let collect_content = |content: &[ToolCallContent], out: &mut Vec<AcpFileSignal>| {
        for item in content {
            if let ToolCallContent::Diff(diff) = item {
                out.push(AcpFileSignal {
                    path: diff.path.to_string_lossy().into_owned(),
                    old_text: diff.old_text.clone(),
                });
            }
        }
    };
    let is_mutation_kind =
        |k: ToolKind| matches!(k, ToolKind::Edit | ToolKind::Delete | ToolKind::Move);

    match update {
        SessionUpdate::ToolCall(tc) => {
            collect_content(&tc.content, &mut signals);
            if is_mutation_kind(tc.kind) {
                for loc in &tc.locations {
                    signals.push(AcpFileSignal {
                        path: loc.path.to_string_lossy().into_owned(),
                        old_text: None,
                    });
                }
            }
        }
        SessionUpdate::ToolCallUpdate(upd) => {
            if let Some(content) = upd.fields.content.as_deref() {
                collect_content(content, &mut signals);
            }
            if upd.fields.kind.is_none_or(is_mutation_kind) {
                if let Some(locations) = upd.fields.locations.as_deref() {
                    for loc in locations {
                        signals.push(AcpFileSignal {
                            path: loc.path.to_string_lossy().into_owned(),
                            old_text: None,
                        });
                    }
                }
            }
        }
        _ => {}
    }
    signals
}

fn emit_plan(
    app: &AgentEventEmitter,
    session_id: &str,
    entries: Vec<AgentPlanEntry>,
    tool_call_id: Option<&str>,
) {
    let _ = app.emit(
        "agent:plan",
        AgentPlanEvent {
            session_id: session_id.to_owned(),
            entries,
            tool_call_id: tool_call_id.map(str::to_owned),
        },
    );
}

pub(crate) fn emit_rich_session_update(
    app: &AgentEventEmitter,
    session_id: &str,
    agent_id: &str,
    notification: &SessionNotification,
    tools: Option<&std::sync::Mutex<ToolUpdateState>>,
) {
    match &notification.update {
        SessionUpdate::Notice(notice) => {
            use agent_client_protocol::v1::schema::NoticeSeverity;
            let phase = match &notice.severity {
                NoticeSeverity::Error => "notice-error",
                NoticeSeverity::Warning => "notice-warning",
                _ => "notice-info",
            };
            let detail = match &notice.description {
                Some(description) => format!("{}\n{}", notice.title, description),
                None => notice.title.clone(),
            };
            let _ = app.emit(
                "agent:status",
                AgentStatusEvent {
                    session_id: session_id.to_owned(),
                    phase: phase.to_owned(),
                    detail: Some(detail),
                },
            );
        }
        SessionUpdate::AvailableCommandsUpdate(upd) => {
            let commands = upd
                .available_commands
                .iter()
                .map(|command| AgentCommand {
                    name: command.name.clone(),
                    description: command.description.clone(),
                    input: match &command.input {
                        Some(AvailableCommandInput::Unstructured(input)) => {
                            Some(AgentCommandInput {
                                hint: input.hint.clone(),
                            })
                        }
                        _ => None,
                    },
                })
                .filter(|command| !command.name.trim().is_empty())
                .collect();
            let _ = app.emit(
                "agent:commands",
                AgentCommandsEvent {
                    session_id: session_id.to_string(),
                    agent_id: agent_id.to_string(),
                    commands,
                },
            );
        }
        SessionUpdate::ConfigOptionUpdate(upd) => {
            emit_session_config_options(app, session_id, agent_id, &upd.config_options);
        }
        SessionUpdate::ToolCall(_) | SessionUpdate::ToolCallUpdate(_) => {
            if let Some((mut tool, plan)) = tools
                .and_then(|state| state.lock().ok())
                .and_then(|mut state| state.tool_event(session_id, &notification.update))
            {
                if let Some(entries) = plan {
                    emit_plan(app, session_id, entries, Some(&tool.tool_call_id));
                }
                tool.input = cap_tool_payload(tool.input);
                let _ = app.emit("agent:tool", tool);
            }
        }
        SessionUpdate::Plan(_)
        | SessionUpdate::PlanUpdate(_)
        | SessionUpdate::PlanRemoved(_)
        | SessionUpdate::SubagentUpdate(_) => {
            if let Some(entries) = tools
                .and_then(|state| state.lock().ok())
                .and_then(|mut state| state.observe(&notification.update))
            {
                emit_plan(app, session_id, entries, None);
            }
        }
        SessionUpdate::UsageUpdate(u) => {
            let _ = app.emit(
                "agent:usage",
                AgentUsageEvent {
                    session_id: session_id.to_string(),
                    used: u.used,
                    size: u.size,
                    cost: agent_cost_from_acp(u.cost.as_ref()),
                },
            );
        }
        SessionUpdate::SessionInfoUpdate(info) => {
            // Upstream reconnects surface as `_meta.error` (e.g. codex-acp's
            // "Reconnecting... 2/5") with no title/updated_at — forward them as
            // `agent:status` so the UI can show a reconnecting state.
            if let Some(detail) = reconnect_detail(info) {
                let _ = app.emit(
                    "agent:status",
                    AgentStatusEvent::reconnecting(session_id, Some(detail)),
                );
            }
            let pick = |v: &MaybeUndefined<String>| match v {
                MaybeUndefined::Value(s) if !s.trim().is_empty() => Some(s.clone()),
                _ => None,
            };
            let title = pick(&info.title);
            let updated_at = pick(&info.updated_at);
            if title.is_none() && updated_at.is_none() {
                return;
            }
            let _ = app.emit(
                "agent:session-info",
                AgentSessionInfoEvent {
                    session_id: session_id.to_string(),
                    agent_id: agent_id.to_string(),
                    provider_session_id: Some(notification.session_id.to_string()),
                    title,
                    updated_at,
                },
            );
        }
        _ => {}
    }
}

/// Extract the upstream reconnect counter from a `SessionInfoUpdate`'s
/// `_meta.error` (codex-acp emits `"Reconnecting... 2/5"` on upstream loss).
/// Returns `Some("2/5")` only for reconnect messages carrying a `n/m` token;
/// missing meta, unrelated errors, or a missing counter yield `None`.
pub(crate) fn reconnect_detail(
    info: &agent_client_protocol::v1::schema::SessionInfoUpdate,
) -> Option<String> {
    let error = info.meta.as_ref()?.get("error")?.as_str()?.trim();
    if !error.to_ascii_lowercase().starts_with("reconnect") {
        return None;
    }
    let token = error.split_whitespace().next_back()?;
    let (attempts, total) = token.split_once('/')?;
    if attempts.is_empty()
        || total.is_empty()
        || !attempts.bytes().all(|b| b.is_ascii_digit())
        || !total.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    Some(token.to_string())
}

#[cfg(test)]
mod reconnect_detail_tests {
    use super::reconnect_detail;
    use agent_client_protocol::v1::schema::SessionInfoUpdate;

    fn info_with_meta(error: Option<&str>) -> SessionInfoUpdate {
        let mut info = SessionInfoUpdate::new();
        if let Some(error) = error {
            let mut meta = serde_json::Map::new();
            meta.insert("error".to_string(), serde_json::json!(error));
            info.meta = Some(meta);
        }
        info
    }

    #[test]
    fn extracts_reconnect_counter() {
        assert_eq!(
            reconnect_detail(&info_with_meta(Some("Reconnecting... 2/5"))),
            Some("2/5".to_string())
        );
        assert_eq!(
            reconnect_detail(&info_with_meta(Some("reconnecting 10/30"))),
            Some("10/30".to_string())
        );
    }

    #[test]
    fn missing_meta_or_unrelated_error_yields_none() {
        assert_eq!(reconnect_detail(&info_with_meta(None)), None);
        assert_eq!(
            reconnect_detail(&info_with_meta(Some("request timed out"))),
            None
        );
        assert_eq!(
            reconnect_detail(&info_with_meta(Some("responseStreamDisconnected"))),
            None
        );
    }

    #[test]
    fn reconnect_without_counter_yields_none() {
        assert_eq!(
            reconnect_detail(&info_with_meta(Some("Reconnecting..."))),
            None
        );
        assert_eq!(
            reconnect_detail(&info_with_meta(Some("Reconnecting soon 2/x"))),
            None
        );
    }
}

#[cfg(test)]
mod pi_startup_banner_tests {
    use super::is_pi_startup_banner;

    #[test]
    fn matches_pi_acp_startup_banner() {
        let banner = "pi v0.84.1\n---\n\n## Context\n- /vault/AGENTS.md\n\n\
                      ## Skills\n- /home/me/.agents/skills/paper-reader/SKILL.md\n";
        assert!(is_pi_startup_banner(banner));
    }

    #[test]
    fn matches_banner_without_version_separator() {
        assert!(is_pi_startup_banner(
            "pi v1.0.0\n\n## Extensions\n- npm:pi-ext\n"
        ));
    }

    #[test]
    fn rejects_normal_answers() {
        assert!(!is_pi_startup_banner(""));
        assert!(!is_pi_startup_banner("Hello, here is the summary."));
        assert!(!is_pi_startup_banner(
            "pi v0.84.1 is the installed version."
        ));
        assert!(!is_pi_startup_banner("pi version\n---\n"));
    }
}

#[cfg(test)]
mod codex_instruction_warning_tests {
    use super::{is_codex_instruction_warning, should_drop_codex_instruction_warning};
    use crate::features::agent::models::AgentStreamKind;

    const BUDGET_WARNING: &str =
        "Warning: Combined user instructions use 72713 bytes, above the 32768-byte\n\
project_doc_max_bytes setting. The total includes global and thread\n\
instructions. The limit applies only to project files.\n\n";

    #[test]
    fn matches_codex_acp_warning_fallback() {
        assert!(is_codex_instruction_warning(BUDGET_WARNING));
        assert!(!is_codex_instruction_warning(
            "Config warning: project_doc_max_bytes is unset\n\n"
        ));
        assert!(!is_codex_instruction_warning(
            "  Config warning: hooks failed\n\ndetails\n\n"
        ));
    }

    #[test]
    fn rejects_model_text_that_only_shares_the_prefix() {
        assert!(!is_codex_instruction_warning(""));
        assert!(!is_codex_instruction_warning(
            "Warning: the derivation assumes a closed system."
        ));
        assert!(!is_codex_instruction_warning("warning: lower case\n\n"));
        assert!(!is_codex_instruction_warning(
            "Config warning:missing-space\n\n"
        ));
        assert!(!is_codex_instruction_warning(
            "Hello.\nWarning: Combined user instructions use 1 bytes\n\n"
        ));
    }

    #[test]
    fn drops_only_an_early_codex_message_chunk() {
        assert!(should_drop_codex_instruction_warning(
            true,
            AgentStreamKind::Message,
            BUDGET_WARNING,
            true,
        ));
        assert!(!should_drop_codex_instruction_warning(
            false,
            AgentStreamKind::Message,
            BUDGET_WARNING,
            true,
        ));
        assert!(!should_drop_codex_instruction_warning(
            true,
            AgentStreamKind::Thought,
            BUDGET_WARNING,
            true,
        ));
        assert!(!should_drop_codex_instruction_warning(
            true,
            AgentStreamKind::Message,
            BUDGET_WARNING,
            false,
        ));
        assert!(!should_drop_codex_instruction_warning(
            true,
            AgentStreamKind::Message,
            "Warning: the derivation assumes a closed system.",
            true,
        ));
    }
}

#[cfg(test)]
mod config_option_tests {
    use super::{
        collaboration_from_config_options, effort_from_config_options,
        fast_mode_from_config_options, fast_mode_value_to_set, models_from_config_options,
    };
    use agent_client_protocol::v1::schema::{
        SessionConfigOption, SessionConfigOptionCategory, SessionConfigOptionValue,
        SessionConfigSelectOption,
    };

    #[test]
    fn ignores_permission_sandbox_mode_category() {
        let options = vec![SessionConfigOption::select(
            "mode",
            "Session mode",
            "read-only",
            vec![
                SessionConfigSelectOption::new("read-only", "Read-only").description("No writes"),
                SessionConfigSelectOption::new("agent", "Agent"),
            ],
        )
        .category(SessionConfigOptionCategory::Mode)];

        // Host does not surface ACP category:mode (sandbox); only collaboration_mode.
        assert!(collaboration_from_config_options("session", "codex", &options).is_none());
    }

    #[test]
    fn extracts_codex_collaboration_mode() {
        let options = vec![
            SessionConfigOption::select(
                "mode",
                "Session mode",
                "read-only",
                vec![
                    SessionConfigSelectOption::new("read-only", "Read-only"),
                    SessionConfigSelectOption::new("agent", "Agent"),
                ],
            )
            .category(SessionConfigOptionCategory::Mode),
            SessionConfigOption::select(
                "collaboration_mode",
                "Collaboration mode",
                "default",
                vec![
                    SessionConfigSelectOption::new("default", "Default"),
                    SessionConfigSelectOption::new("plan", "Plan")
                        .description("Plan before making changes"),
                ],
            )
            .category(SessionConfigOptionCategory::Other(
                "collaboration_mode".into(),
            )),
        ];

        let collab = collaboration_from_config_options("session", "codex", &options)
            .expect("collaboration mode should be exposed");
        assert_eq!(collab.config_id, "collaboration_mode");
        assert_eq!(collab.current_id, "default");
        assert_eq!(collab.modes.len(), 2);
        assert_eq!(collab.modes[1].id, "plan");
        assert_eq!(collab.modes[1].name, "Plan");
    }

    #[test]
    fn extracts_antigravity_mode_with_plan() {
        let options = vec![SessionConfigOption::select(
            "mode",
            "Mode",
            "default",
            vec![
                SessionConfigSelectOption::new("default", "Default"),
                SessionConfigSelectOption::new("accept-edits", "Accept edits"),
                SessionConfigSelectOption::new("plan", "Plan")
                    .description("Plan carefully before executing a task"),
            ],
        )
        .category(SessionConfigOptionCategory::Mode)];

        let collab = collaboration_from_config_options("session", "antigravity", &options)
            .expect("antigravity mode should be exposed");
        assert_eq!(collab.config_id, "mode");
        assert_eq!(collab.current_id, "default");
        assert_eq!(collab.modes.len(), 3);
        assert_eq!(collab.modes[0].id, "default");
        assert_eq!(collab.modes[1].id, "accept-edits");
        assert_eq!(collab.modes[2].id, "plan");
        assert_eq!(collab.modes[2].name, "Plan");
    }

    #[test]
    fn does_not_treat_fast_mode_as_session_mode() {
        let options = vec![SessionConfigOption::select(
            "fast-mode",
            "Fast mode",
            "on",
            vec![
                SessionConfigSelectOption::new("off", "Off"),
                SessionConfigSelectOption::new("on", "On"),
            ],
        )
        .category(SessionConfigOptionCategory::ModelConfig)];

        assert!(collaboration_from_config_options("session", "codex", &options).is_none());
    }

    #[test]
    fn extracts_codex_reasoning_effort_from_thought_level() {
        let options = vec![SessionConfigOption::select(
            "reasoning_effort",
            "Reasoning effort",
            "xhigh",
            vec![
                SessionConfigSelectOption::new("medium", "medium"),
                SessionConfigSelectOption::new("xhigh", "xhigh"),
            ],
        )
        .category(SessionConfigOptionCategory::ThoughtLevel)];

        let effort = effort_from_config_options("session", "codex", &options)
            .expect("Codex thought level should be exposed");
        assert_eq!(effort.current_id, "xhigh");
        assert_eq!(effort.efforts.len(), 2);
    }

    #[test]
    fn extracts_codex_fast_mode_from_model_config() {
        let options = vec![SessionConfigOption::select(
            "fast-mode",
            "Fast mode",
            "on",
            vec![
                SessionConfigSelectOption::new("off", "Off"),
                SessionConfigSelectOption::new("on", "On"),
            ],
        )
        .category(SessionConfigOptionCategory::ModelConfig)];

        let fast = fast_mode_from_config_options("session", "codex", &options)
            .expect("Codex fast mode should be exposed");
        assert!(fast.enabled);
    }

    #[test]
    fn skips_fast_mode_set_when_select_already_matches() {
        let option = SessionConfigOption::select(
            "fast-mode",
            "Fast mode",
            "on",
            vec![
                SessionConfigSelectOption::new("off", "Off"),
                SessionConfigSelectOption::new("on", "On"),
            ],
        )
        .category(SessionConfigOptionCategory::ModelConfig);

        assert_eq!(fast_mode_value_to_set(&option, true), None);
        assert_eq!(
            fast_mode_value_to_set(&option, false),
            Some(SessionConfigOptionValue::value_id("off"))
        );
    }

    #[test]
    fn skips_fast_mode_set_when_boolean_already_matches() {
        let option = SessionConfigOption::boolean("fast-mode", "Fast mode", true)
            .category(SessionConfigOptionCategory::ModelConfig);

        assert_eq!(fast_mode_value_to_set(&option, true), None);
        assert_eq!(
            fast_mode_value_to_set(&option, false),
            Some(SessionConfigOptionValue::boolean(false))
        );
    }

    #[test]
    fn injects_current_model_when_missing_from_catalog() {
        let options = vec![SessionConfigOption::select(
            "model",
            "Model",
            "deepseek-chat",
            vec![
                SessionConfigSelectOption::new("gpt-5", "GPT-5"),
                SessionConfigSelectOption::new("gpt-4.1", "GPT-4.1"),
            ],
        )
        .category(SessionConfigOptionCategory::Model)];

        let models = models_from_config_options("session", "codex", &options)
            .expect("model selector should be exposed");
        assert_eq!(models.current_id, "deepseek-chat");
        assert_eq!(models.models[0].id, "deepseek-chat");
        assert!(models.models.iter().any(|m| m.id == "gpt-5"));
    }

    #[test]
    fn does_not_duplicate_current_when_already_listed() {
        let options = vec![SessionConfigOption::select(
            "model",
            "Model",
            "gpt-5",
            vec![
                SessionConfigSelectOption::new("gpt-5", "GPT-5"),
                SessionConfigSelectOption::new("gpt-4.1", "GPT-4.1"),
            ],
        )
        .category(SessionConfigOptionCategory::Model)];

        let models = models_from_config_options("session", "codex", &options)
            .expect("model selector should be exposed");
        assert_eq!(models.models.iter().filter(|m| m.id == "gpt-5").count(), 1);
    }
}

#[cfg(test)]
mod session_models_fallback_tests {
    #[test]
    fn native_opencode_terminal_content_keeps_stdout_and_metadata() {
        let content: Vec<agent_client_protocol::v1::schema::ToolCallContent> = serde_json::from_value(serde_json::json!([
			{ "type": "content", "content": { "type": "text", "text": "component_migration_probe" } }
		])).unwrap();
        let metadata = serde_json::json!({ "metadata": { "status": "completed", "truncated": false, "exit": 0 }});
        let output = super::tool_output_payload(Some(metadata.clone()), &content).unwrap();
        assert_eq!(output["stdout"], "component_migration_probe");
        assert_eq!(output["metadata"], metadata["metadata"]);
        let existing = serde_json::json!({ "stdout": "provider output", "extra": "preserve" });
        assert_eq!(
            super::tool_output_payload(Some(existing.clone()), &content),
            Some(existing)
        );
        assert_eq!(
            super::tool_output_payload(Some(serde_json::json!("raw")), &content).unwrap()
                ["rawOutput"],
            "raw"
        );
    }
    use super::{
        models_from_config_options, models_from_grok_update, models_from_session_models_value,
        richer_models_event, store_richer_models,
    };
    use agent_client_protocol::v1::schema::{
        SessionConfigOption, SessionConfigOptionCategory, SessionConfigSelectOption,
    };

    #[test]
    fn parses_legacy_top_level_models_field() {
        let value = serde_json::json!({
            "sessionId": "sess-1",
            "models": {
                "availableModels": [
                    { "modelId": "moa:default", "name": "Mixture of Agents · default", "description": "Provider: Mixture of Agents" },
                    { "modelId": "opencode-zen:claude-fable-5-1", "name": "OpenCode Zen · claude-fable-5-1" },
                    { "modelId": "opencode-zen:deepseek-v4.1-flash", "name": "OpenCode Zen · deepseek-v4.1-flash" }
                ],
                "currentModelId": "opencode-zen:claude-fable-5-1"
            }
        });

        let ev = models_from_session_models_value("sess-1", "hermes", &value)
            .expect("legacy models field should be parsed");
        assert_eq!(ev.config_id, "model");
        assert_eq!(ev.current_id, "opencode-zen:claude-fable-5-1");
        assert_eq!(ev.models.len(), 3);
        assert!(ev.models.iter().any(|m| m.id == "moa:default"));
        // provider prefix becomes the picker group
        let zen = ev
            .models
            .iter()
            .find(|m| m.id == "opencode-zen:deepseek-v4.1-flash")
            .expect("zen model");
        assert_eq!(zen.group.as_deref(), Some("opencode-zen"));
    }

    #[test]
    fn parses_opencode_meta_models_and_slash_provider_groups() {
        let value = serde_json::json!({
            "sessionId": "sess-1",
            "_meta": {
                "models": {
                    "availableModels": [
                        { "modelId": "github-copilot/claude-sonnet-4.5", "name": "Claude Sonnet 4.5" },
                        { "modelId": "custom-gateway/my-model", "name": "My Model" }
                    ],
                    "currentModelId": "custom-gateway/my-model"
                }
            }
        });

        let ev = models_from_session_models_value("sess-1", "opencode", &value)
            .expect("opencode meta models should be parsed");
        assert_eq!(ev.current_id, "custom-gateway/my-model");
        assert_eq!(ev.models.len(), 2);
        let custom = ev
            .models
            .iter()
            .find(|m| m.id == "custom-gateway/my-model")
            .expect("custom provider model");
        assert_eq!(custom.group.as_deref(), Some("custom-gateway"));
    }

    #[test]
    fn grok_models_push_replaces_a_stale_session_snapshot() {
        let params = crate::features::agent::acp::grok_models::GrokModelsUpdateParams {
            current_model_id: Some("grok-4.7-build-fast".into()),
            available_models: serde_json::json!([
                { "modelId": "grok-4.7", "name": "Grok 4.7" },
                { "modelId": "grok-4.7-build-fast", "name": "Grok 4.7 Fast" },
                { "modelId": "grok-4.6", "name": "Grok 4.6" },
                { "modelId": "grok-4.5", "name": "Grok 4.5" },
                { "modelId": "grok-4.6", "name": "Grok 4.6 (dup id)" }
            ])
            .as_array()
            .unwrap()
            .clone(),
        };

        let ev = models_from_grok_update("sess-1", "catalog-grok-build", &params)
            .expect("grok models push should parse");
        assert_eq!(ev.config_id, "model");
        assert_eq!(ev.current_id, "grok-4.7-build-fast");
        assert_eq!(ev.models.len(), 4);
        assert_eq!(ev.models[0].id, "grok-4.7");
    }

    #[test]
    fn raw_session_models_win_when_catalog_is_more_complete() {
        let config_options = vec![SessionConfigOption::select(
            "model",
            "Model",
            "opencode/gpt-5",
            vec![SessionConfigSelectOption::new(
                "opencode/gpt-5",
                "OpenCode · GPT-5",
            )],
        )
        .category(SessionConfigOptionCategory::Model)];
        let config = models_from_config_options("sess-1", "opencode", &config_options);
        let raw = models_from_session_models_value(
            "sess-1",
            "opencode",
            &serde_json::json!({
                "sessionId": "sess-1",
                "models": {
                    "availableModels": [
                        { "modelId": "opencode/gpt-5", "name": "OpenCode · GPT-5" },
                        { "modelId": "custom-gateway/deepseek-chat", "name": "Custom · deepseek-chat" }
                    ],
                    "currentModelId": "custom-gateway/deepseek-chat"
                }
            }),
        );

        let ev = richer_models_event(config, raw).expect("models");
        assert_eq!(ev.current_id, "custom-gateway/deepseek-chat");
        assert_eq!(ev.models.len(), 2);
        assert!(ev
            .models
            .iter()
            .any(|m| m.id == "custom-gateway/deepseek-chat"));
    }

    #[test]
    fn returns_none_when_models_field_missing() {
        let value = serde_json::json!({ "sessionId": "sess-1" });
        assert!(models_from_session_models_value("sess-1", "hermes", &value).is_none());
    }

    #[test]
    fn returns_none_when_available_models_empty() {
        let value = serde_json::json!({
            "sessionId": "sess-1",
            "models": { "availableModels": [], "currentModelId": "x" }
        });
        assert!(models_from_session_models_value("sess-1", "hermes", &value).is_none());
    }

    #[test]
    fn injects_current_model_when_not_in_available_list() {
        let value = serde_json::json!({
            "sessionId": "sess-1",
            "models": {
                "availableModels": [
                    { "modelId": "moa:default", "name": "Mixture of Agents · default" }
                ],
                "currentModelId": "gateway:custom-model"
            }
        });

        let ev = models_from_session_models_value("sess-1", "hermes", &value).expect("models");
        assert_eq!(ev.current_id, "gateway:custom-model");
        assert_eq!(ev.models[0].id, "gateway:custom-model");
        assert!(ev.models.iter().any(|m| m.id == "moa:default"));
    }

    #[test]
    fn leaves_current_unknown_when_absent() {
        let value = serde_json::json!({
            "sessionId": "sess-1",
            "models": {
                "availableModels": [
                    { "modelId": "moa:default", "name": "Mixture of Agents · default" }
                ]
            }
        });

        let ev = models_from_session_models_value("sess-1", "hermes", &value).expect("models");
        // Never borrow models[0]: a fabricated current makes the switch a no-op.
        assert_eq!(ev.current_id, "");
    }

    #[test]
    fn richer_models_event_keeps_a_reported_current_from_the_other_source() {
        use crate::features::agent::models::{AgentModelChoice, AgentModelsEvent};

        let event = |ids: &[&str], current: &str| AgentModelsEvent {
            session_id: "sess-1".into(),
            agent_id: "opencode".into(),
            config_id: "model".into(),
            current_id: current.into(),
            models: ids
                .iter()
                .map(|id| AgentModelChoice {
                    id: id.to_string(),
                    name: id.to_string(),
                    group: None,
                })
                .collect(),
        };

        // Richer raw catalog omits current; keep the config-reported one.
        let merged = richer_models_event(
            Some(event(&["moa:default"], "moa:default")),
            Some(event(&["moa:default", "gateway:custom"], "")),
        )
        .expect("models");
        assert_eq!(merged.models.len(), 2);
        assert_eq!(merged.current_id, "moa:default");

        // Richer config catalog has no current; keep the raw-reported one.
        let merged = richer_models_event(
            Some(event(&["moa:default", "gateway:custom"], "")),
            Some(event(&["moa:default"], "moa:default")),
        )
        .expect("models");
        assert_eq!(merged.models.len(), 2);
        assert_eq!(merged.current_id, "moa:default");

        // Neither reports one: stay unknown.
        let merged = richer_models_event(
            Some(event(&["moa:default"], "")),
            Some(event(&["moa:default", "gateway:custom"], "")),
        )
        .expect("models");
        assert_eq!(merged.current_id, "");
    }

    #[test]
    fn store_richer_models_ignores_stale_partial_snapshot() {
        use crate::features::agent::models::{AgentModelChoice, AgentModelsEvent};

        let event = |ids: &[&str]| AgentModelsEvent {
            session_id: "sess-1".into(),
            agent_id: "opencode".into(),
            config_id: "model".into(),
            current_id: ids[0].to_string(),
            models: ids
                .iter()
                .map(|id| AgentModelChoice {
                    id: id.to_string(),
                    name: id.to_string(),
                    group: None,
                })
                .collect(),
        };

        let mut slot: Option<AgentModelsEvent> = None;
        store_richer_models(&mut slot, event(&["deepseek/deepseek-flash"]));
        assert_eq!(slot.as_ref().expect("stored").models.len(), 1);

        // opencode 2.0.22 pushes the complete catalog after session/new.
        store_richer_models(
            &mut slot,
            event(&["opencode/gpt-5", "deepseek/deepseek-flash"]),
        );
        assert_eq!(slot.as_ref().expect("stored").models.len(), 2);

        // A stale partial snapshot must not shrink it again.
        store_richer_models(&mut slot, event(&["deepseek/deepseek-flash"]));
        assert_eq!(slot.as_ref().expect("stored").models.len(), 2);
    }

    #[test]
    fn extracts_acp_diff_and_location_file_signals() {
        use super::extract_acp_tool_file_signals;
        use agent_client_protocol::v1::schema::{
            Diff, SessionUpdate, ToolCall, ToolCallContent, ToolCallLocation, ToolKind,
        };
        use std::path::PathBuf;

        let diff = Diff::new(PathBuf::from("notes/draft.md"), "new body")
            .old_text(Some("old body".to_string()));
        let tc = ToolCall::new("tc-1", "Edit note")
            .kind(ToolKind::Edit)
            .content(vec![ToolCallContent::Diff(diff)])
            .locations(vec![ToolCallLocation::new(PathBuf::from("notes/other.md"))]);
        let signals = extract_acp_tool_file_signals(&SessionUpdate::ToolCall(tc));
        assert_eq!(signals.len(), 2);
        assert_eq!(signals[0].path, "notes/draft.md");
        assert_eq!(signals[0].old_text.as_deref(), Some("old body"));
        assert_eq!(signals[1].path, "notes/other.md");
        assert_eq!(signals[1].old_text, None);
    }

    #[test]
    fn normalizes_available_command_names_from_acp_update() {
        use super::normalized_available_command_names;
        use agent_client_protocol::v1::schema::{AvailableCommand, AvailableCommandsUpdate};

        let upd = AvailableCommandsUpdate::new(vec![
            AvailableCommand::new("$paper-reader", "Read papers"),
            AvailableCommand::new("/$Deep-Research", "Research"),
            AvailableCommand::new("  /summary  ", "Summarize"),
            AvailableCommand::new("/$", "Empty after strip"),
            AvailableCommand::new("   ", "Whitespace only"),
        ]);
        let names = normalized_available_command_names(&upd);
        assert_eq!(names.len(), 3);
        assert!(names.contains("paper-reader"));
        assert!(names.contains("deep-research"));
        assert!(names.contains("summary"));
    }

    fn dsh_model_options(
        current: &str,
        groups: Vec<agent_client_protocol::v1::schema::SessionConfigSelectGroup>,
    ) -> Vec<agent_client_protocol::v1::schema::SessionConfigOption> {
        use agent_client_protocol::v1::schema::{
            SessionConfigOption, SessionConfigOptionCategory, SessionConfigSelectOptions,
        };
        vec![SessionConfigOption::select(
            "model",
            "Model",
            current.to_string(),
            SessionConfigSelectOptions::Grouped(groups),
        )
        .category(SessionConfigOptionCategory::Model)]
    }

    fn dsh_unconfigured_official_group(
    ) -> agent_client_protocol::v1::schema::SessionConfigSelectGroup {
        use agent_client_protocol::v1::schema::{
            SessionConfigSelectGroup, SessionConfigSelectOption,
        };
        SessionConfigSelectGroup::new(
            "deepseek-official",
            "DeepSeek",
            vec![SessionConfigSelectOption::new(
                r#"["deepseek-official","deepseek-v4-flash"]"#,
                "deepseek-v4-flash",
            )],
        )
    }

    fn dsh_configured_official_group(
        include_synthetic_current: bool,
    ) -> agent_client_protocol::v1::schema::SessionConfigSelectGroup {
        use agent_client_protocol::v1::schema::{
            SessionConfigSelectGroup, SessionConfigSelectOption,
        };
        let mut opts = Vec::new();
        if include_synthetic_current {
            opts.push(SessionConfigSelectOption::new(
                r#"["deepseek-official","deepseek-v4-flash"]"#,
                "deepseek-v4-flash",
            ));
        }
        opts.push(SessionConfigSelectOption::new(
            r#"["deepseek-official","deepseek-flash"]"#,
            "DeepSeek-V4.1-Flash",
        ));
        opts.push(
            SessionConfigSelectOption::new(
                r#"["deepseek-official","deepseek-v4-pro"]"#,
                "DeepSeek-V4-Pro",
            )
            .description("Pro model"),
        );
        SessionConfigSelectGroup::new("deepseek-official", "DeepSeek", opts)
    }

    fn dsh_account_group() -> agent_client_protocol::v1::schema::SessionConfigSelectGroup {
        use agent_client_protocol::v1::schema::{
            SessionConfigSelectGroup, SessionConfigSelectOption,
        };
        SessionConfigSelectGroup::new(
            "deepseek-account",
            "DeepSeek Account",
            vec![
                SessionConfigSelectOption::new(
                    r#"["deepseek-account","deepseek-flash"]"#,
                    "DeepSeek-V4.1-Flash",
                ),
                SessionConfigSelectOption::new(
                    r#"["deepseek-account","deepseek-v4-pro"]"#,
                    "DeepSeek-V4-Pro",
                )
                .description("Pro model"),
            ],
        )
    }

    fn dsh_custom_group() -> agent_client_protocol::v1::schema::SessionConfigSelectGroup {
        use agent_client_protocol::v1::schema::{
            SessionConfigSelectGroup, SessionConfigSelectOption,
        };
        SessionConfigSelectGroup::new(
            "openrouter",
            "OpenRouter",
            vec![SessionConfigSelectOption::new(
                r#"["openrouter","step-5"]"#,
                "step-5",
            )],
        )
    }

    #[test]
    fn dsh_strips_unconfigured_official_placeholder_and_keeps_account_models() {
        let options = dsh_model_options(
            r#"["deepseek-official","deepseek-v4-flash"]"#,
            vec![dsh_unconfigured_official_group(), dsh_account_group()],
        );
        let event = super::models_from_config_options("sess-1", "catalog-dsh", &options)
            .expect("account models should remain");
        assert_eq!(event.current_id, "");
        assert_eq!(event.models.len(), 2);
        assert_eq!(
            event.models[0].id,
            r#"["deepseek-account","deepseek-flash"]"#
        );
        assert_eq!(
            event.models[1].id,
            r#"["deepseek-account","deepseek-v4-pro"]"#
        );
    }

    #[test]
    fn dsh_strips_unconfigured_official_placeholder_returns_none_when_no_other_provider() {
        let options = dsh_model_options(
            r#"["deepseek-official","deepseek-v4-flash"]"#,
            vec![dsh_unconfigured_official_group()],
        );
        assert!(super::models_from_config_options("sess-1", "catalog-dsh", &options).is_none());
    }

    #[test]
    fn dsh_keeps_configured_official_and_account_models_with_same_display_names() {
        let options = dsh_model_options(
            r#"["deepseek-official","deepseek-flash"]"#,
            vec![dsh_configured_official_group(false), dsh_account_group()],
        );
        let event = super::models_from_config_options("sess-1", "catalog-dsh", &options)
            .expect("both providers should remain");
        assert_eq!(event.models.len(), 4);
        assert!(event
            .models
            .iter()
            .any(|m| m.id == r#"["deepseek-official","deepseek-flash"]"#));
        assert!(event
            .models
            .iter()
            .any(|m| m.id == r#"["deepseek-account","deepseek-flash"]"#));
    }

    #[test]
    fn dsh_resolve_preference_switches_to_account_when_official_unconfigured_and_no_pref() {
        let options = dsh_model_options(
            r#"["deepseek-official","deepseek-v4-flash"]"#,
            vec![dsh_unconfigured_official_group(), dsh_account_group()],
        );
        assert_eq!(
            super::resolve_dsh_model_preference(&options, None, false),
            (
                Some(r#"["deepseek-account","deepseek-flash"]"#.to_string()),
                false
            )
        );
    }

    #[test]
    fn dsh_resolve_preference_replaces_stale_official_pref_with_account_when_unconfigured() {
        let options = dsh_model_options(
            r#"["deepseek-official","deepseek-v4-flash"]"#,
            vec![dsh_unconfigured_official_group(), dsh_account_group()],
        );
        assert_eq!(
            super::resolve_dsh_model_preference(
                &options,
                Some(r#"["deepseek-official","deepseek-v4-flash"]"#),
                true,
            ),
            (
                Some(r#"["deepseek-account","deepseek-flash"]"#.to_string()),
                false
            )
        );
    }

    #[test]
    fn dsh_resolve_preference_skips_stale_official_pref_when_already_on_account() {
        let options = dsh_model_options(
            r#"["deepseek-account","deepseek-flash"]"#,
            vec![dsh_account_group()],
        );
        assert_eq!(
            super::resolve_dsh_model_preference(
                &options,
                Some(r#"["deepseek-official","deepseek-v4-flash"]"#),
                false,
            ),
            (None, false)
        );
    }

    #[test]
    fn dsh_resolve_preference_returns_none_when_unconfigured_and_no_fallback() {
        let options = dsh_model_options(
            r#"["deepseek-official","deepseek-v4-flash"]"#,
            vec![dsh_unconfigured_official_group()],
        );
        assert_eq!(
            super::resolve_dsh_model_preference(
                &options,
                Some(r#"["deepseek-official","deepseek-v4-flash"]"#),
                true,
            ),
            (None, false)
        );
        assert_eq!(
            super::resolve_dsh_model_preference(&options, None, false),
            (None, false)
        );
    }

    #[test]
    fn dsh_resolve_preference_falls_back_to_custom_provider_when_no_account() {
        let options = dsh_model_options(
            r#"["deepseek-official","deepseek-v4-flash"]"#,
            vec![dsh_unconfigured_official_group(), dsh_custom_group()],
        );
        assert_eq!(
            super::resolve_dsh_model_preference(&options, None, false),
            (Some(r#"["openrouter","step-5"]"#.to_string()), false)
        );
    }

    #[test]
    fn dsh_resolve_preference_prefers_account_over_synthetic_default_even_when_api_configured() {
        let options = dsh_model_options(
            r#"["deepseek-official","deepseek-v4-flash"]"#,
            vec![dsh_configured_official_group(true), dsh_account_group()],
        );
        assert_eq!(
            super::resolve_dsh_model_preference(&options, None, false),
            (
                Some(r#"["deepseek-account","deepseek-flash"]"#.to_string()),
                false
            )
        );
    }

    #[test]
    fn dsh_resolve_preference_respects_explicit_official_pref_when_api_configured() {
        let options = dsh_model_options(
            r#"["deepseek-account","deepseek-flash"]"#,
            vec![dsh_configured_official_group(false), dsh_account_group()],
        );
        assert_eq!(
            super::resolve_dsh_model_preference(
                &options,
                Some(r#"["deepseek-official","deepseek-v4-pro"]"#),
                true,
            ),
            (
                Some(r#"["deepseek-official","deepseek-v4-pro"]"#.to_string()),
                true
            )
        );
    }

    #[test]
    fn dsh_resolve_preference_keeps_official_only_when_api_configured_and_no_account() {
        let options = dsh_model_options(
            r#"["deepseek-official","deepseek-flash"]"#,
            vec![dsh_configured_official_group(false)],
        );
        assert_eq!(
            super::resolve_dsh_model_preference(&options, None, false),
            (None, false)
        );
    }
}
