//! Vault storage for unified Lab campaigns, runs, metrics, and auto-sync into
//! `results.table.json`.

use super::machines::LOCAL_MACHINE_ID;
use super::model::{
    AutonomyMode, CampaignBudget, CampaignKind, CampaignRecord, MetricPoint, PrimaryMetric,
    RunDecision, RunRecord, RunStatus,
};
use crate::error::AppError;
use crate::features::research_table::{self, FieldInput, RowInput};
use crate::fs::atomic_write;
use crate::time::now_rfc3339_millis;
use serde_json::{Map, Value};
use std::collections::HashMap;
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};

pub const EXPERIMENTS_DIR: &str = "experiments";
const CAMPAIGN_FILE: &str = "campaign.json";
const RESULTS_TABLE_FILE: &str = "results.table.json";
const STUDY_NOTE_FILE: &str = "STUDY.md";
const RUNS_DIR: &str = "runs";
const RUN_FILE: &str = "run.json";
const METRICS_FILE: &str = "metrics.jsonl";
const RUN_MD_FILE: &str = "RUN.md";

#[derive(Debug, Clone)]
pub struct CreateCampaignInput {
    pub id: Option<String>,
    pub title: String,
    pub goal: Option<String>,
    pub kind: CampaignKind,
    pub autonomy: AutonomyMode,
    pub primary_metric: Option<PrimaryMetric>,
    pub default_machine: Option<String>,
    pub allowed_machines: Vec<String>,
    pub repo_path: Option<String>,
    pub base_branch: Option<String>,
    pub env_cmd: Option<String>,
    pub linked_papers: Vec<String>,
    pub linked_notes: Vec<String>,
    pub budget: CampaignBudget,
    /// UI locale for generated notes and table titles (`zh-CN`, `en`, …).
    pub locale: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct UpdateCampaignInput {
    pub title: Option<String>,
    pub goal: Option<String>,
    pub autonomy: Option<AutonomyMode>,
    pub primary_metric: Option<PrimaryMetric>,
    pub default_machine: Option<String>,
    pub allowed_machines: Option<Vec<String>>,
    pub repo_path: Option<String>,
    pub base_branch: Option<String>,
    pub frontier_branch: Option<String>,
    pub env_cmd: Option<String>,
    pub linked_papers: Option<Vec<String>>,
    pub linked_notes: Option<Vec<String>>,
    pub budget: Option<CampaignBudget>,
    pub agent_session_id: Option<String>,
}

#[derive(Debug, Clone)]
pub struct ProposeRunInput {
    pub campaign_id: String,
    pub title: String,
    pub hypothesis: Option<String>,
    pub machine_id: Option<String>,
    pub workdir: Option<String>,
    pub command: Option<String>,
    pub gpus: u32,
    pub use_worktree: bool,
    pub params: Map<String, Value>,
}

pub struct LabStore {
    vault_root: PathBuf,
}

impl LabStore {
    pub fn new(vault_root: PathBuf) -> Self {
        Self { vault_root }
    }

    pub fn vault_root(&self) -> &Path {
        &self.vault_root
    }

    pub fn experiments_dir(&self) -> PathBuf {
        self.vault_root.join(EXPERIMENTS_DIR)
    }

    pub fn campaign_dir(&self, campaign_id: &str) -> Result<PathBuf, AppError> {
        validate_slug(campaign_id, "campaign_id_invalid")?;
        Ok(self.experiments_dir().join(campaign_id))
    }

    pub fn results_table_rel(campaign_id: &str) -> String {
        format!("{EXPERIMENTS_DIR}/{campaign_id}/{RESULTS_TABLE_FILE}")
    }

    pub fn study_note_rel(campaign_id: &str) -> String {
        format!("{EXPERIMENTS_DIR}/{campaign_id}/{STUDY_NOTE_FILE}")
    }

    pub fn run_dir(&self, campaign_id: &str, run_id: &str) -> Result<PathBuf, AppError> {
        validate_slug(run_id, "run_id_invalid")?;
        Ok(self.campaign_dir(campaign_id)?.join(RUNS_DIR).join(run_id))
    }

    pub fn list_campaigns(&self) -> Result<Vec<CampaignRecord>, AppError> {
        let root = self.experiments_dir();
        if !root.is_dir() {
            return Ok(Vec::new());
        }
        let mut out = Vec::new();
        for entry in std::fs::read_dir(&root)? {
            let entry = entry?;
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            let file = path.join(CAMPAIGN_FILE);
            if !file.is_file() {
                continue;
            }
            if let Ok(raw) = std::fs::read_to_string(&file) {
                if let Ok(rec) = serde_json::from_str::<CampaignRecord>(&raw) {
                    out.push(rec);
                }
            }
        }
        out.sort_by(|a, b| {
            b.updated_at
                .cmp(&a.updated_at)
                .then_with(|| a.id.cmp(&b.id))
        });
        Ok(out)
    }

    pub fn load_campaign(&self, campaign_id: &str) -> Result<CampaignRecord, AppError> {
        let file = self.campaign_dir(campaign_id)?.join(CAMPAIGN_FILE);
        if !file.is_file() {
            return Err(AppError::domain(
                "campaign_not_found",
                format!("Campaign not found: {campaign_id}"),
            ));
        }
        let raw = std::fs::read_to_string(&file)?;
        serde_json::from_str(&raw).map_err(|e| {
            AppError::domain(
                "campaign_invalid",
                format!("Invalid campaign.json for {campaign_id}: {e}"),
            )
        })
    }

    pub fn save_campaign(&self, record: &CampaignRecord) -> Result<(), AppError> {
        let dir = self.campaign_dir(&record.id)?;
        std::fs::create_dir_all(&dir)?;
        let bytes = serde_json::to_vec_pretty(record)?;
        atomic_write(&dir.join(CAMPAIGN_FILE), &bytes)?;
        Ok(())
    }

    pub fn create_campaign(&self, input: CreateCampaignInput) -> Result<CampaignRecord, AppError> {
        let title = input.title.trim().to_string();
        if title.is_empty() {
            return Err(AppError::domain(
                "campaign_invalid",
                "Campaign title cannot be empty",
            ));
        }
        let base_slug = match input.id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(explicit) => {
                validate_slug(explicit, "campaign_id_invalid")?;
                explicit.to_string()
            }
            None => slugify(&title),
        };
        let mut id = base_slug.clone();
        let mut n = 2_usize;
        while self.campaign_dir(&id)?.exists() {
            id = format!("{base_slug}-{n}");
            n += 1;
        }
        let now = now_rfc3339_millis();
        let mut allowed = input.allowed_machines;
        if let Some(def) = input.default_machine.as_ref() {
            if !def.is_empty() && !allowed.iter().any(|m| m == def) {
                allowed.push(def.clone());
            }
        }
        let record = CampaignRecord {
            id: id.clone(),
            title: title.clone(),
            goal: input.goal.filter(|s| !s.trim().is_empty()),
            kind: input.kind,
            autonomy: input.autonomy,
            primary_metric: input.primary_metric.clone(),
            default_machine: input.default_machine.filter(|s| !s.trim().is_empty()),
            allowed_machines: allowed,
            repo_path: input.repo_path.filter(|s| !s.trim().is_empty()),
            base_branch: input.base_branch.filter(|s| !s.trim().is_empty()),
            frontier_branch: None,
            env_cmd: input.env_cmd.filter(|s| !s.trim().is_empty()),
            linked_papers: input.linked_papers,
            linked_notes: input.linked_notes,
            budget: input.budget,
            agent_session_id: None,
            created_at: now.clone(),
            updated_at: now,
        };
        let dir = self.campaign_dir(&id)?;
        std::fs::create_dir_all(dir.join(RUNS_DIR))?;

        let fields = default_table_fields(record.kind, record.primary_metric.as_ref());
        let table_rel = Self::results_table_rel(&id);
        let zh = input
            .locale
            .as_deref()
            .map(|l| l.to_ascii_lowercase().starts_with("zh"))
            .unwrap_or(false);
        let results_label = if zh { "结果" } else { "Results" };
        let table = research_table::create_table(
            &self.vault_root,
            &table_rel,
            &format!("{title} {results_label}"),
            "result",
            "RUN",
            &fields,
        )
        .map_err(|e| {
            AppError::domain(
                "table_error",
                format!("Failed to create results table: {e}"),
            )
        })?;

        let goal_heading = if zh { "目标" } else { "Goal" };
        let results_heading = if zh {
            "结果数据表"
        } else {
            "Results Table"
        };
        let synthesis_heading = if zh {
            "结论与观察"
        } else {
            "Synthesis & Observations"
        };
        let goal_line = record
            .goal
            .as_deref()
            .map(|g| format!("## {goal_heading}\n\n{g}\n"))
            .unwrap_or_default();
        let study = format!(
            "# {title}\n{goal_line}\n## {results_heading}\n\n::research-table{{id=\"{}\" path=\"{table_rel}\"}}\n\n## {synthesis_heading}\n\n",
            table.id
        );
        atomic_write(&dir.join(STUDY_NOTE_FILE), study.as_bytes())?;
        self.save_campaign(&record)?;
        Ok(record)
    }

    pub fn update_campaign(
        &self,
        campaign_id: &str,
        patch: UpdateCampaignInput,
    ) -> Result<CampaignRecord, AppError> {
        let mut rec = self.load_campaign(campaign_id)?;
        if let Some(title) = patch.title {
            if !title.trim().is_empty() {
                rec.title = title.trim().to_string();
            }
        }
        if let Some(goal) = patch.goal {
            rec.goal = if goal.trim().is_empty() {
                None
            } else {
                Some(goal)
            };
        }
        if let Some(autonomy) = patch.autonomy {
            rec.autonomy = autonomy;
        }
        if let Some(metric) = patch.primary_metric {
            rec.primary_metric = Some(metric);
        }
        if let Some(machine) = patch.default_machine {
            rec.default_machine = if machine.trim().is_empty() {
                None
            } else {
                Some(machine)
            };
        }
        if let Some(allowed) = patch.allowed_machines {
            rec.allowed_machines = allowed;
        }
        if let Some(repo) = patch.repo_path {
            rec.repo_path = if repo.trim().is_empty() {
                None
            } else {
                Some(repo)
            };
        }
        if let Some(branch) = patch.base_branch {
            rec.base_branch = if branch.trim().is_empty() {
                None
            } else {
                Some(branch)
            };
        }
        if let Some(frontier) = patch.frontier_branch {
            rec.frontier_branch = if frontier.trim().is_empty() {
                None
            } else {
                Some(frontier)
            };
        }
        if let Some(env) = patch.env_cmd {
            rec.env_cmd = if env.trim().is_empty() {
                None
            } else {
                Some(env)
            };
        }
        if let Some(papers) = patch.linked_papers {
            rec.linked_papers = papers;
        }
        if let Some(notes) = patch.linked_notes {
            rec.linked_notes = notes;
        }
        if let Some(budget) = patch.budget {
            rec.budget = budget;
        }
        if let Some(sid) = patch.agent_session_id {
            rec.agent_session_id = if sid.trim().is_empty() {
                None
            } else {
                Some(sid)
            };
        }
        rec.updated_at = now_rfc3339_millis();
        self.save_campaign(&rec)?;
        Ok(rec)
    }

    pub fn delete_campaign(&self, campaign_id: &str) -> Result<bool, AppError> {
        let dir = self.campaign_dir(campaign_id)?;
        if !dir.exists() {
            return Ok(false);
        }
        std::fs::remove_dir_all(&dir)?;
        Ok(true)
    }

    pub fn list_runs(&self, campaign_id: &str) -> Result<Vec<RunRecord>, AppError> {
        let runs_root = self.campaign_dir(campaign_id)?.join(RUNS_DIR);
        if !runs_root.is_dir() {
            return Ok(Vec::new());
        }
        let mut out = Vec::new();
        for entry in std::fs::read_dir(&runs_root)? {
            let entry = entry?;
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            let file = path.join(RUN_FILE);
            if !file.is_file() {
                continue;
            }
            if let Ok(raw) = std::fs::read_to_string(&file) {
                if let Ok(rec) = serde_json::from_str::<RunRecord>(&raw) {
                    out.push(rec);
                }
            }
        }
        out.sort_by(|a, b| {
            a.created_at
                .cmp(&b.created_at)
                .then_with(|| a.id.cmp(&b.id))
        });
        Ok(out)
    }

    pub fn list_all_runs(&self) -> Result<Vec<RunRecord>, AppError> {
        let mut all = Vec::new();
        for c in self.list_campaigns()? {
            all.extend(self.list_runs(&c.id)?);
        }
        all.sort_by(|a, b| {
            b.created_at
                .cmp(&a.created_at)
                .then_with(|| a.id.cmp(&b.id))
        });
        Ok(all)
    }

    pub fn load_run(&self, campaign_id: &str, run_id: &str) -> Result<RunRecord, AppError> {
        let file = self.run_dir(campaign_id, run_id)?.join(RUN_FILE);
        if !file.is_file() {
            return Err(AppError::domain(
                "run_not_found",
                format!("Run not found: {campaign_id}/{run_id}"),
            ));
        }
        let raw = std::fs::read_to_string(&file)?;
        serde_json::from_str(&raw).map_err(|e| {
            AppError::domain(
                "run_invalid",
                format!("Invalid run.json for {campaign_id}/{run_id}: {e}"),
            )
        })
    }

    pub fn find_run(&self, run_id: &str) -> Result<RunRecord, AppError> {
        validate_slug(run_id, "run_id_invalid")?;
        for c in self.list_campaigns()? {
            let candidate = self.run_dir(&c.id, run_id)?.join(RUN_FILE);
            if candidate.is_file() {
                return self.load_run(&c.id, run_id);
            }
        }
        Err(AppError::domain(
            "run_not_found",
            format!("Run not found: {run_id}"),
        ))
    }

    pub fn save_run(&self, run: &RunRecord) -> Result<(), AppError> {
        let dir = self.run_dir(&run.campaign_id, &run.id)?;
        std::fs::create_dir_all(&dir)?;
        let bytes = serde_json::to_vec_pretty(run)?;
        atomic_write(&dir.join(RUN_FILE), &bytes)?;
        Ok(())
    }

    pub fn create_run(&self, input: ProposeRunInput) -> Result<RunRecord, AppError> {
        let campaign = self.load_campaign(&input.campaign_id)?;
        let existing = self.list_runs(&campaign.id)?;
        let max_seq = existing
            .iter()
            .filter_map(|r| r.id.strip_prefix("run-")?.parse::<u64>().ok())
            .max()
            .unwrap_or(0);
        let next_seq = max_seq + 1;
        let run_id = format!("run-{next_seq:04}");
        let registry_id = format!("RUN-{next_seq:04}");
        let machine_id = input
            .machine_id
            .filter(|s| !s.trim().is_empty())
            .or_else(|| campaign.default_machine.clone())
            .unwrap_or_else(|| LOCAL_MACHINE_ID.to_string());
        let workdir = input
            .workdir
            .filter(|s| !s.trim().is_empty())
            .or_else(|| campaign.repo_path.clone());
        let now = now_rfc3339_millis();
        let run = RunRecord {
            id: run_id,
            campaign_id: campaign.id.clone(),
            registry_id: Some(registry_id),
            title: input.title.trim().to_string(),
            hypothesis: input.hypothesis.filter(|s| !s.trim().is_empty()),
            machine_id,
            workdir,
            command: input.command.filter(|s| !s.trim().is_empty()),
            gpus: input.gpus,
            use_worktree: input.use_worktree,
            branch: None,
            base_commit: None,
            final_commit: None,
            remote_run_dir: None,
            pid: None,
            tmux_session: None,
            status: RunStatus::Proposed,
            decision: RunDecision::Pending,
            status_reason: None,
            params: input.params,
            latest_metrics: HashMap::new(),
            summary: None,
            exit_code: None,
            metrics_offset: 0,
            created_at: now,
            started_at: None,
            ended_at: None,
        };
        self.save_run(&run)?;
        self.sync_run_to_table(&campaign, &run)?;
        Ok(run)
    }

    pub fn append_metrics(
        &self,
        campaign_id: &str,
        run_id: &str,
        points: &[MetricPoint],
    ) -> Result<(), AppError> {
        if points.is_empty() {
            return Ok(());
        }
        let dir = self.run_dir(campaign_id, run_id)?;
        std::fs::create_dir_all(&dir)?;
        let mut file = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(dir.join(METRICS_FILE))?;
        for pt in points {
            let line = serde_json::to_string(pt)?;
            writeln!(file, "{line}")?;
        }
        file.flush()?;
        Ok(())
    }

    pub fn read_metrics(
        &self,
        campaign_id: &str,
        run_id: &str,
    ) -> Result<Vec<MetricPoint>, AppError> {
        let path = self.run_dir(campaign_id, run_id)?.join(METRICS_FILE);
        if !path.is_file() {
            return Ok(Vec::new());
        }
        let file = std::fs::File::open(path)?;
        let reader = std::io::BufReader::new(file);
        let mut out = Vec::new();
        for line in reader.lines() {
            let line = line?;
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            if let Ok(pt) = serde_json::from_str::<MetricPoint>(trimmed) {
                out.push(pt);
            }
        }
        Ok(out)
    }

    pub fn write_run_markdown(
        &self,
        campaign_id: &str,
        run_id: &str,
        markdown: &str,
    ) -> Result<(), AppError> {
        let dir = self.run_dir(campaign_id, run_id)?;
        std::fs::create_dir_all(&dir)?;
        atomic_write(&dir.join(RUN_MD_FILE), markdown.as_bytes())?;
        Ok(())
    }

    pub fn read_run_markdown(
        &self,
        campaign_id: &str,
        run_id: &str,
    ) -> Result<Option<String>, AppError> {
        let path = self.run_dir(campaign_id, run_id)?.join(RUN_MD_FILE);
        if !path.is_file() {
            return Ok(None);
        }
        Ok(Some(std::fs::read_to_string(path)?))
    }

    /// Synchronize a [`RunRecord`] into `experiments/<campaign>/results.table.json`.
    pub fn sync_run_to_table(
        &self,
        campaign: &CampaignRecord,
        run: &RunRecord,
    ) -> Result<(), AppError> {
        let table_rel = Self::results_table_rel(&campaign.id);
        let table_abs = self.vault_root.join(&table_rel);
        if !table_abs.is_file() {
            let fields = default_table_fields(campaign.kind, campaign.primary_metric.as_ref());
            let _ = research_table::create_table(
                &self.vault_root,
                &table_rel,
                &format!("{} Results", campaign.title),
                "result",
                "RUN",
                &fields,
            );
        }

        let mut needed_fields = Vec::new();
        for (k, v) in &run.params {
            let kind = if v.is_number() {
                "number"
            } else if v.is_boolean() {
                "boolean"
            } else {
                "text"
            };
            needed_fields.push(FieldInput {
                name: format!("param.{k}"),
                kind: kind.to_string(),
                unit: None,
                options: Vec::new(),
                target: None,
            });
        }
        for k in run.latest_metrics.keys() {
            needed_fields.push(FieldInput {
                name: k.clone(),
                kind: "number".to_string(),
                unit: None,
                options: Vec::new(),
                target: None,
            });
        }

        let mut values = Map::new();
        values.insert("run_id".into(), Value::String(run.id.clone()));
        values.insert("title".into(), Value::String(run.title.clone()));
        values.insert(
            "status".into(),
            Value::String(run.status.as_str().to_string()),
        );
        values.insert(
            "decision".into(),
            Value::String(run.decision.as_str().to_string()),
        );
        if let Some(h) = &run.hypothesis {
            values.insert("hypothesis".into(), Value::String(h.clone()));
        }
        if campaign.kind == CampaignKind::Ml {
            values.insert("machine".into(), Value::String(run.machine_id.clone()));
            if let Some(branch) = &run.branch {
                values.insert("branch".into(), Value::String(branch.clone()));
            }
            if let Some(secs) = duration_secs(run.started_at.as_deref(), run.ended_at.as_deref()) {
                if let Some(num) = serde_json::Number::from_f64(secs) {
                    values.insert("duration_s".into(), Value::Number(num));
                }
            }
        } else {
            values.insert("condition".into(), Value::String(run.machine_id.clone()));
            if let Some(s) = &run.summary {
                values.insert("notes".into(), Value::String(s.clone()));
            }
        }
        for (k, v) in &run.params {
            values.insert(format!("param.{k}"), v.clone());
        }
        for (k, v) in &run.latest_metrics {
            if let Some(num) = serde_json::Number::from_f64(*v) {
                values.insert(k.clone(), Value::Number(num));
            }
        }

        let row = RowInput {
            registry_id: run.registry_id.clone(),
            values,
        };

        for attempt in 0..3 {
            let snap = research_table::snapshot(&self.vault_root, &table_rel).map_err(|e| {
                AppError::domain("table_error", format!("Failed reading results table: {e}"))
            })?;
            let rev = match research_table::ensure_fields(
                &self.vault_root,
                &table_rel,
                snap.revision,
                &needed_fields,
            ) {
                Ok(r) => r,
                Err(e) if e.stable_code() == "revision_conflict" && attempt < 2 => continue,
                Err(e) => {
                    return Err(AppError::domain(
                        "table_error",
                        format!("Failed updating results table schema: {e}"),
                    ))
                }
            };
            let key = format!("lab-{}-{}", run.id, uuid::Uuid::new_v4());
            match research_table::upsert(
                &self.vault_root,
                &table_rel,
                rev,
                std::slice::from_ref(&row),
                Some(&key),
                true,
            ) {
                Ok(_) => return Ok(()),
                Err(e) if e.stable_code() == "revision_conflict" && attempt < 2 => continue,
                Err(e) => {
                    return Err(AppError::domain(
                        "table_error",
                        format!("Failed upserting run row: {e}"),
                    ))
                }
            }
        }
        Ok(())
    }
}

fn default_table_fields(
    kind: CampaignKind,
    primary_metric: Option<&PrimaryMetric>,
) -> Vec<FieldInput> {
    let status_opts = vec![
        "proposed".into(),
        "queued".into(),
        "running".into(),
        "succeeded".into(),
        "failed".into(),
        "cancelled".into(),
    ];
    let decision_opts = vec!["pending".into(), "keep".into(), "discard".into()];
    let mut fields = match kind {
        CampaignKind::Ml => vec![
            field_text("run_id"),
            field_text("title"),
            field_text("machine"),
            field_select("status", status_opts),
            field_select("decision", decision_opts),
            field_text("hypothesis"),
            field_text("branch"),
            FieldInput {
                name: "duration_s".into(),
                kind: "number".into(),
                unit: Some("s".into()),
                options: Vec::new(),
                target: None,
            },
        ],
        CampaignKind::Eln => vec![
            field_text("run_id"),
            field_text("title"),
            field_text("condition"),
            field_select("status", status_opts),
            field_select("decision", decision_opts),
            field_text("hypothesis"),
            field_text("notes"),
        ],
    };
    if let Some(metric) = primary_metric {
        if !fields
            .iter()
            .any(|f| f.name.eq_ignore_ascii_case(&metric.name))
        {
            fields.push(FieldInput {
                name: metric.name.clone(),
                kind: "number".into(),
                unit: None,
                options: Vec::new(),
                target: None,
            });
        }
    }
    fields
}

fn field_text(name: &str) -> FieldInput {
    FieldInput {
        name: name.into(),
        kind: "text".into(),
        unit: None,
        options: Vec::new(),
        target: None,
    }
}

fn field_select(name: &str, options: Vec<String>) -> FieldInput {
    FieldInput {
        name: name.into(),
        kind: "select".into(),
        unit: None,
        options,
        target: None,
    }
}

fn duration_secs(started: Option<&str>, ended: Option<&str>) -> Option<f64> {
    let s = chrono::DateTime::parse_from_rfc3339(started?).ok()?;
    let e = chrono::DateTime::parse_from_rfc3339(ended?).ok()?;
    let ms = (e - s).num_milliseconds();
    Some(((ms.max(0) as f64) / 100.0).round() / 10.0)
}

pub fn validate_slug(id: &str, code: &'static str) -> Result<(), AppError> {
    let trimmed = id.trim();
    if trimmed.is_empty()
        || trimmed.len() > 64
        || !trimmed
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_')
    {
        return Err(AppError::domain(code, format!("Invalid identifier: {id}")));
    }
    Ok(())
}

fn slugify(raw: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if !prev_dash && !out.is_empty() {
            out.push('-');
            prev_dash = true;
        }
    }
    let trimmed = out.trim_matches('-').to_string();
    if trimmed.is_empty() {
        format!(
            "campaign-{}",
            &uuid::Uuid::new_v4().simple().to_string()[..6]
        )
    } else {
        trimmed.chars().take(48).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::features::lab::model::MetricDirection;

    #[test]
    fn creates_campaign_and_syncs_runs_to_results_table() {
        let dir = tempfile::tempdir().unwrap();
        let store = LabStore::new(dir.path().to_path_buf());
        let campaign = store
            .create_campaign(CreateCampaignInput {
                id: None,
                title: "ViT Scaling Study".into(),
                goal: Some("Improve ImageNet top-1".into()),
                kind: CampaignKind::Ml,
                autonomy: AutonomyMode::Copilot,
                primary_metric: Some(PrimaryMetric {
                    name: "val_acc".into(),
                    direction: MetricDirection::Higher,
                    baseline: Some(78.2),
                    target: Some(82.0),
                }),
                default_machine: Some("local".into()),
                allowed_machines: vec!["local".into()],
                repo_path: None,
                base_branch: None,
                env_cmd: None,
                linked_papers: Vec::new(),
                linked_notes: Vec::new(),
                budget: CampaignBudget::default(),
                locale: None,
            })
            .unwrap();

        assert_eq!(campaign.id, "vit-scaling-study");
        let mut params = Map::new();
        params.insert("lr".into(), serde_json::json!(0.001));
        let mut run = store
            .create_run(ProposeRunInput {
                campaign_id: campaign.id.clone(),
                title: "Cosine LR".into(),
                hypothesis: Some("Smooth decay stabilizes epoch 30+".into()),
                machine_id: None,
                workdir: None,
                command: Some("python train.py".into()),
                gpus: 0,
                use_worktree: false,
                params,
            })
            .unwrap();
        assert_eq!(run.id, "run-0001");
        assert_eq!(run.registry_id.as_deref(), Some("RUN-0001"));

        run.latest_metrics.insert("val_acc".into(), 80.5);
        run.latest_metrics.insert("train_loss".into(), 0.21);
        run.status = RunStatus::Succeeded;
        store.save_run(&run).unwrap();
        store.sync_run_to_table(&campaign, &run).unwrap();

        let snap = research_table::snapshot(dir.path(), &LabStore::results_table_rel(&campaign.id))
            .unwrap();
        assert_eq!(snap.rows.len(), 1);
        assert_eq!(snap.rows[0].registry_id.as_deref(), Some("RUN-0001"));
        assert_eq!(snap.rows[0].values["val_acc"], serde_json::json!(80.5));
        assert_eq!(snap.rows[0].values["param.lr"], serde_json::json!(0.001));
    }
}
