//! Pure-SSH / local background run lifecycle: worktree isolation, GPU selection,
//! detached tmux/nohup launch, incremental `metrics.jsonl` polling, cancellation,
//! and frontier advancement.

use super::machines::{MachineConfig, MachineKind};
use super::model::{CampaignRecord, MetricPoint, RunDecision, RunRecord, RunStatus};
use super::ssh::{cd_target_expr, run_raw_shell, shell_quote};
use super::store::LabStore;
use crate::error::AppError;
use crate::time::now_rfc3339_millis;
use base64::Engine;
use std::collections::HashMap;
use std::path::Path;

#[derive(Debug, Clone)]
pub struct PollDelta {
    pub run: RunRecord,
    pub new_metrics_count: usize,
    pub became_terminal: bool,
}

const METRICS_HELPER_PY: &str = r#"import datetime, json, os

def log(step, **metrics):
    path = os.environ.get("AGENTERO_METRICS_FILE")
    if not path:
        return
    clean = {}
    for k, v in metrics.items():
        if isinstance(v, (int, float)) and not isinstance(v, bool):
            clean[str(k)] = float(v)
    if not clean:
        return
    rec = {
        "step": float(step),
        "at": datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00", "Z"),
        "metrics": clean,
    }
    with open(path, "a", encoding="utf-8") as f:
        f.write(json.dumps(rec) + "\n")
"#;

fn run_dir_expr(machine: &MachineConfig, vault: &Path, campaign_id: &str, run_id: &str) -> String {
    match machine.kind {
        MachineKind::Local => vault
            .join(".agentero")
            .join("local-runs")
            .join(campaign_id)
            .join(run_id)
            .display()
            .to_string(),
        MachineKind::Ssh => format!("$HOME/.agentero-runs/{campaign_id}/{run_id}"),
    }
}

pub async fn start_run(
    vault: &Path,
    machine: &MachineConfig,
    campaign: &CampaignRecord,
    mut run: RunRecord,
) -> Result<RunRecord, AppError> {
    let command = run
        .command
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| AppError::domain("run_invalid", "Run command cannot be empty"))?
        .to_string();

    let workdir = run
        .workdir
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or(campaign.repo_path.as_deref())
        .or(machine.default_workdir.as_deref())
        .map(str::to_owned);
    let env_cmd = campaign
        .env_cmd
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or(machine.env_cmd.as_deref())
        .map(str::to_owned);

    let run_dir = run_dir_expr(machine, vault, &campaign.id, &run.id);
    let helper_b64 = base64::engine::general_purpose::STANDARD.encode(METRICS_HELPER_PY);
    let cmd_b64 = base64::engine::general_purpose::STANDARD.encode(command.as_bytes());
    let env_b64 = env_cmd
        .as_deref()
        .map(|s| base64::engine::general_purpose::STANDARD.encode(s.as_bytes()))
        .unwrap_or_default();

    let cd_workdir = workdir
        .as_deref()
        .map(|w| format!("cd {} || exit 1", cd_target_expr(w)))
        .unwrap_or_default();
    let base_ref = campaign
        .frontier_branch
        .as_deref()
        .or(campaign.base_branch.as_deref())
        .unwrap_or("HEAD");
    let branch_name = format!("agentero/{}/{}", campaign.id, run.id);
    let tmux_name = format!(
        "ag_{}_{}",
        sanitize_tmux(&campaign.id),
        sanitize_tmux(&run.id)
    );
    let use_wt = if run.use_worktree && workdir.is_some() {
        "1"
    } else {
        "0"
    };

    let script = format!(
        r#"RUN_DIR={run_dir_q}
mkdir -p "$RUN_DIR"
printf '%s' {helper_b64_q} | base64 -d > "$RUN_DIR/agentero_metrics.py" 2>/dev/null || printf '%s' {helper_b64_q} | base64 -D > "$RUN_DIR/agentero_metrics.py"
: > "$RUN_DIR/metrics.jsonl"
: > "$RUN_DIR/stdout.log"
rm -f "$RUN_DIR/exit_code" "$RUN_DIR/pid" "$RUN_DIR/final_commit"

{cd_workdir}
EXEC_DIR=$(pwd)
BASE_COMMIT=""
BRANCH_USED=""
if [ "{use_wt}" = "1" ] && git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  BASE_REF={base_ref_q}
  if ! git rev-parse --verify "$BASE_REF" >/dev/null 2>&1; then
    BASE_REF="HEAD"
  fi
  BASE_COMMIT=$(git rev-parse "$BASE_REF" 2>/dev/null || true)
  WT_DIR="$RUN_DIR/wt"
  if [ -e "$WT_DIR" ]; then
    git worktree remove --force "$WT_DIR" >/dev/null 2>&1 || rm -rf "$WT_DIR"
  fi
  git branch -D {branch_q} >/dev/null 2>&1 || true
  if git worktree add -b {branch_q} "$WT_DIR" "$BASE_REF" >/dev/null 2>&1; then
    EXEC_DIR="$WT_DIR"
    BRANCH_USED={branch_q}
  fi
fi

CUDA_LINE=""
if [ {gpus} -gt 0 ] && command -v nvidia-smi >/dev/null 2>&1; then
  CUDA_LINE=$(nvidia-smi --query-gpu=index,memory.used --format=csv,noheader,nounits 2>/dev/null | sort -t, -k2 -n | head -n {gpus} | cut -d, -f1 | tr -d ' ' | paste -sd, -)
fi

cat > "$RUN_DIR/runner.sh" <<'__AG_RUNNER_EOF__'
#!/bin/sh
RUN_DIR="$1"
EXEC_DIR="$2"
CUDA_DEVS="$3"
export AGENTERO_RUN_ID="$4"
export AGENTERO_CAMPAIGN="$5"
export AGENTERO_METRICS_FILE="$RUN_DIR/metrics.jsonl"
export AGENTERO_RUN_MD="$RUN_DIR/RUN.md"
export PYTHONPATH="$RUN_DIR${{PYTHONPATH:+:$PYTHONPATH}}"
if [ -n "$CUDA_DEVS" ]; then
  export CUDA_VISIBLE_DEVICES="$CUDA_DEVS"
fi
cd "$EXEC_DIR" || {{ echo 1 > "$RUN_DIR/exit_code"; exit 1; }}
if [ -f "$RUN_DIR/env.sh" ]; then
  . "$RUN_DIR/env.sh" >> "$RUN_DIR/stdout.log" 2>&1 || {{ echo $? > "$RUN_DIR/exit_code"; exit 1; }}
fi
sh "$RUN_DIR/cmd.sh" >> "$RUN_DIR/stdout.log" 2>&1
RC=$?
if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  git rev-parse HEAD > "$RUN_DIR/final_commit" 2>/dev/null || true
fi
echo "$RC" > "$RUN_DIR/exit_code"
exit "$RC"
__AG_RUNNER_EOF__
chmod +x "$RUN_DIR/runner.sh"

printf '%s' {cmd_b64_q} | base64 -d > "$RUN_DIR/cmd.sh" 2>/dev/null || printf '%s' {cmd_b64_q} | base64 -D > "$RUN_DIR/cmd.sh"
if [ -n {env_b64_q} ]; then
  printf '%s' {env_b64_q} | base64 -d > "$RUN_DIR/env.sh" 2>/dev/null || printf '%s' {env_b64_q} | base64 -D > "$RUN_DIR/env.sh"
fi

TMUX_USED=""
PID_USED=""
if command -v tmux >/dev/null 2>&1; then
  tmux kill-session -t {tmux_q} >/dev/null 2>&1 || true
  if tmux new-session -d -s {tmux_q} "sh \"$RUN_DIR/runner.sh\" \"$RUN_DIR\" \"$EXEC_DIR\" \"$CUDA_LINE\" {run_id_q} {campaign_id_q}" >/dev/null 2>&1; then
    TMUX_USED={tmux_q}
  fi
fi
if [ -z "$TMUX_USED" ]; then
  nohup sh "$RUN_DIR/runner.sh" "$RUN_DIR" "$EXEC_DIR" "$CUDA_LINE" {run_id_q} {campaign_id_q} </dev/null >/dev/null 2>&1 &
  PID_USED=$!
  echo "$PID_USED" > "$RUN_DIR/pid"
fi

printf '__AG_START__\n'
printf 'RUN_DIR=%s\n' "$RUN_DIR"
printf 'EXEC_DIR=%s\n' "$EXEC_DIR"
printf 'BRANCH=%s\n' "$BRANCH_USED"
printf 'BASE_COMMIT=%s\n' "$BASE_COMMIT"
printf 'TMUX=%s\n' "$TMUX_USED"
printf 'PID=%s\n' "$PID_USED"
printf '__END_START__\n'"#,
        run_dir_q = if machine.kind == MachineKind::Ssh {
            format!("\"$HOME/.agentero-runs/{}/{}\"", campaign.id, run.id)
        } else {
            shell_quote(&run_dir)
        },
        helper_b64_q = shell_quote(&helper_b64),
        cd_workdir = cd_workdir,
        use_wt = use_wt,
        base_ref_q = shell_quote(base_ref),
        branch_q = shell_quote(&branch_name),
        gpus = run.gpus,
        cmd_b64_q = shell_quote(&cmd_b64),
        env_b64_q = shell_quote(&env_b64),
        tmux_q = shell_quote(&tmux_name),
        run_id_q = shell_quote(&run.id),
        campaign_id_q = shell_quote(&campaign.id),
    );

    let (code, stdout, stderr) = run_raw_shell(machine, &script, 30).await?;
    if code != 0 || !stdout.contains("__AG_START__") {
        return Err(AppError::domain(
            "run_start_failed",
            format!(
                "Failed starting run on {}: {}",
                machine.id,
                if stderr.trim().is_empty() {
                    format!("exit code {code}")
                } else {
                    stderr.trim().to_string()
                }
            ),
        ));
    }

    let kv = parse_kv_section(&stdout, "__AG_START__", "__END_START__");
    run.status = RunStatus::Running;
    run.status_reason = None;
    run.started_at = Some(now_rfc3339_millis());
    run.remote_run_dir = kv.get("RUN_DIR").filter(|s| !s.is_empty()).cloned();
    run.branch = kv.get("BRANCH").filter(|s| !s.is_empty()).cloned();
    run.base_commit = kv.get("BASE_COMMIT").filter(|s| !s.is_empty()).cloned();
    run.tmux_session = kv.get("TMUX").filter(|s| !s.is_empty()).cloned();
    run.pid = kv.get("PID").and_then(|s| s.parse::<u32>().ok());

    let store = LabStore::new(vault.to_path_buf());
    store.save_run(&run)?;
    store.sync_run_to_table(campaign, &run)?;
    Ok(run)
}

pub async fn poll_run(
    vault: &Path,
    machine: &MachineConfig,
    campaign: &CampaignRecord,
    mut run: RunRecord,
) -> Result<PollDelta, AppError> {
    if run.status != RunStatus::Running {
        return Ok(PollDelta {
            run,
            new_metrics_count: 0,
            became_terminal: false,
        });
    }
    let run_dir = run
        .remote_run_dir
        .clone()
        .unwrap_or_else(|| run_dir_expr(machine, vault, &campaign.id, &run.id));
    let tmux_check = run
        .tmux_session
        .as_deref()
        .map(|t| {
            format!(
                "tmux has-session -t {} 2>/dev/null && ALIVE=1",
                shell_quote(t)
            )
        })
        .unwrap_or_default();
    let pid_check = run
        .pid
        .map(|p| format!("kill -0 {p} 2>/dev/null && ALIVE=1"))
        .unwrap_or_default();

    let script = format!(
        r#"RUN_DIR={run_dir_q}
EXIT_VAL=""
if [ -f "$RUN_DIR/exit_code" ]; then
  EXIT_VAL=$(tr -d ' \n\r' < "$RUN_DIR/exit_code")
fi
ALIVE=0
if [ -z "$EXIT_VAL" ]; then
  {tmux_check}
  {pid_check}
fi
METRICS_B64=""
if [ -f "$RUN_DIR/metrics.jsonl" ]; then
  SIZE=$(wc -c < "$RUN_DIR/metrics.jsonl" | tr -d ' ')
  if [ "$SIZE" -gt {offset} ]; then
    METRICS_B64=$(tail -c +{start_byte} "$RUN_DIR/metrics.jsonl" | base64 | tr -d '\n')
  fi
fi
COMMIT_VAL=""
RUNMD_B64=""
TAIL_B64=""
if [ -n "$EXIT_VAL" ] || [ "$ALIVE" = "0" ]; then
  if [ -f "$RUN_DIR/final_commit" ]; then
    COMMIT_VAL=$(tr -d ' \n\r' < "$RUN_DIR/final_commit")
  fi
  if [ -f "$RUN_DIR/RUN.md" ]; then
    RUNMD_B64=$(base64 < "$RUN_DIR/RUN.md" | tr -d '\n')
  fi
  if [ -f "$RUN_DIR/stdout.log" ]; then
    TAIL_B64=$(tail -n 30 "$RUN_DIR/stdout.log" | tail -c 8192 | base64 | tr -d '\n')
  fi
fi
printf '__AG_POLL__\n'
printf 'EXIT=%s\n' "$EXIT_VAL"
printf 'ALIVE=%s\n' "$ALIVE"
printf 'COMMIT=%s\n' "$COMMIT_VAL"
printf 'METRICS_B64=%s\n' "$METRICS_B64"
printf 'RUNMD_B64=%s\n' "$RUNMD_B64"
printf 'TAIL_B64=%s\n' "$TAIL_B64"
printf '__END_POLL__\n'"#,
        run_dir_q = shell_quote(&run_dir),
        tmux_check = tmux_check,
        pid_check = pid_check,
        offset = run.metrics_offset,
        start_byte = run.metrics_offset + 1,
    );

    let (code, stdout, stderr) = run_raw_shell(machine, &script, 15).await?;
    if code != 0 || !stdout.contains("__AG_POLL__") {
        return Err(AppError::domain(
            "run_poll_failed",
            format!(
                "Failed polling {} on {}: {}",
                run.id,
                machine.id,
                stderr.trim()
            ),
        ));
    }

    let kv = parse_kv_section(&stdout, "__AG_POLL__", "__END_POLL__");
    let store = LabStore::new(vault.to_path_buf());
    let mut new_points = Vec::new();
    if let Some(b64) = kv.get("METRICS_B64").filter(|s| !s.is_empty()) {
        if let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(b64) {
            if let Some(last_nl) = bytes.iter().rposition(|&b| b == b'\n') {
                let complete = &bytes[..=last_nl];
                run.metrics_offset += complete.len() as u64;
                let text = String::from_utf8_lossy(complete);
                for line in text.lines() {
                    let trimmed = line.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    if let Ok(pt) = serde_json::from_str::<MetricPoint>(trimmed) {
                        for (k, v) in &pt.metrics {
                            if v.is_finite() {
                                run.latest_metrics.insert(k.clone(), *v);
                            }
                        }
                        new_points.push(pt);
                    }
                }
            }
        }
    }
    let new_metrics_count = new_points.len();
    store.append_metrics(&campaign.id, &run.id, &new_points)?;

    let exit_str = kv.get("EXIT").map(String::as_str).unwrap_or("");
    let alive = kv.get("ALIVE").map(String::as_str) == Some("1");
    let mut became_terminal = false;

    if !exit_str.is_empty() || !alive {
        became_terminal = true;
        run.ended_at = Some(now_rfc3339_millis());
        if let Ok(rc) = exit_str.parse::<i32>() {
            run.exit_code = Some(rc);
            run.status = if rc == 0 {
                RunStatus::Succeeded
            } else {
                RunStatus::Failed
            };
        } else {
            run.status = RunStatus::Failed;
            run.status_reason = Some("Process exited without exit_code".to_string());
        }
        if let Some(commit) = kv.get("COMMIT").filter(|s| !s.is_empty()) {
            run.final_commit = Some(commit.clone());
        }
        let remote_md = kv
            .get("RUNMD_B64")
            .filter(|s| !s.is_empty())
            .and_then(|b| base64::engine::general_purpose::STANDARD.decode(b).ok())
            .map(|bytes| String::from_utf8_lossy(&bytes).to_string());
        let tail = kv
            .get("TAIL_B64")
            .filter(|s| !s.is_empty())
            .and_then(|b| base64::engine::general_purpose::STANDARD.decode(b).ok())
            .map(|bytes| String::from_utf8_lossy(&bytes).to_string())
            .unwrap_or_default();

        let md = remote_md.unwrap_or_else(|| render_default_run_md(&run, &tail));
        store.write_run_markdown(&campaign.id, &run.id, &md)?;
        if run.summary.is_none() {
            run.summary = Some(first_summary_line(&md, &run));
        }
    }

    if new_metrics_count > 0 || became_terminal {
        store.save_run(&run)?;
        store.sync_run_to_table(campaign, &run)?;
    }

    Ok(PollDelta {
        run,
        new_metrics_count,
        became_terminal,
    })
}

pub async fn tail_run_logs(
    machine: &MachineConfig,
    run: &RunRecord,
    tail_lines: u32,
) -> Result<String, AppError> {
    let Some(run_dir) = run.remote_run_dir.as_deref() else {
        return Ok(String::new());
    };
    let n = tail_lines.clamp(1, 1000);
    let script = format!(
        "if [ -f {dir}/stdout.log ]; then tail -n {n} {dir}/stdout.log; fi",
        dir = shell_quote(run_dir)
    );
    let (_code, stdout, _stderr) = run_raw_shell(machine, &script, 15).await?;
    Ok(stdout)
}

pub async fn cancel_run(
    vault: &Path,
    machine: &MachineConfig,
    campaign: &CampaignRecord,
    mut run: RunRecord,
) -> Result<RunRecord, AppError> {
    if run.status.is_terminal() {
        return Ok(run);
    }
    if run.status == RunStatus::Running {
        let mut kill_parts = Vec::new();
        if let Some(tmux) = &run.tmux_session {
            kill_parts.push(format!(
                "tmux kill-session -t {} >/dev/null 2>&1 || true",
                shell_quote(tmux)
            ));
        }
        if let Some(pid) = run.pid {
            kill_parts.push(format!("kill -TERM {pid} >/dev/null 2>&1 || true"));
        }
        if let Some(run_dir) = &run.remote_run_dir {
            kill_parts.push(format!("echo 130 > {}/exit_code", shell_quote(run_dir)));
        }
        if !kill_parts.is_empty() {
            let _ = run_raw_shell(machine, &kill_parts.join("\n"), 10).await;
        }
    }
    run.status = RunStatus::Cancelled;
    run.ended_at = Some(now_rfc3339_millis());
    let store = LabStore::new(vault.to_path_buf());
    store.save_run(&run)?;
    store.sync_run_to_table(campaign, &run)?;
    Ok(run)
}

pub async fn decide_run(
    vault: &Path,
    machine: Option<&MachineConfig>,
    campaign: &mut CampaignRecord,
    mut run: RunRecord,
    decision: RunDecision,
    summary: Option<String>,
) -> Result<RunRecord, AppError> {
    let store = LabStore::new(vault.to_path_buf());
    run.decision = decision;
    if let Some(text) = summary.filter(|s| !s.trim().is_empty()) {
        run.summary = Some(text);
    }
    if decision == RunDecision::Keep {
        if let (Some(branch), Some(m), Some(repo)) = (
            run.branch.as_deref(),
            machine,
            campaign.repo_path.as_deref(),
        ) {
            let frontier = format!("agentero/{}/frontier", campaign.id);
            let script = format!(
                "cd {} && git branch -f {} {} >/dev/null 2>&1",
                cd_target_expr(repo),
                shell_quote(&frontier),
                shell_quote(branch)
            );
            if let Ok((0, _, _)) = run_raw_shell(m, &script, 15).await {
                campaign.frontier_branch = Some(frontier);
                campaign.updated_at = now_rfc3339_millis();
                store.save_campaign(campaign)?;
            }
        }
    }
    store.save_run(&run)?;
    store.sync_run_to_table(campaign, &run)?;
    Ok(run)
}

fn parse_kv_section(raw: &str, start: &str, end: &str) -> HashMap<String, String> {
    let after = raw.split_once(start).map(|(_, s)| s).unwrap_or("");
    let section = after.split_once(end).map(|(s, _)| s).unwrap_or(after);
    let mut map = HashMap::new();
    for line in section.lines() {
        if let Some((k, v)) = line.split_once('=') {
            map.insert(k.trim().to_string(), v.trim().to_string());
        }
    }
    map
}

fn sanitize_tmux(s: &str) -> String {
    s.chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
        .take(20)
        .collect()
}

fn render_default_run_md(run: &RunRecord, tail: &str) -> String {
    let mut out = format!("# {} ({})\n\n", run.title, run.id);
    out.push_str(&format!(
        "- Machine: `{}`\n- Status: `{}`\n",
        run.machine_id,
        run.status.as_str()
    ));
    if let Some(rc) = run.exit_code {
        out.push_str(&format!("- Exit code: `{rc}`\n"));
    }
    if let Some(h) = &run.hypothesis {
        out.push_str(&format!("\n## Hypothesis\n\n{h}\n"));
    }
    if !run.latest_metrics.is_empty() {
        out.push_str("\n## Latest Metrics\n\n");
        let mut keys: Vec<_> = run.latest_metrics.keys().collect();
        keys.sort();
        for k in keys {
            out.push_str(&format!("- **{k}**: `{}`\n", run.latest_metrics[k]));
        }
    }
    if !tail.trim().is_empty() {
        out.push_str(&format!("\n## Tail Log\n\n```\n{}\n```\n", tail.trim_end()));
    }
    out
}

fn first_summary_line(md: &str, run: &RunRecord) -> String {
    if !run.latest_metrics.is_empty() {
        let mut keys: Vec<_> = run.latest_metrics.keys().collect();
        keys.sort();
        let pairs: Vec<String> = keys
            .into_iter()
            .take(4)
            .map(|k| format!("{k}={:.4}", run.latest_metrics[k]))
            .collect();
        return format!("{} ({})", run.status.as_str(), pairs.join(", "));
    }
    md.lines()
        .map(str::trim)
        .find(|l| !l.is_empty() && !l.starts_with('#'))
        .unwrap_or(run.status.as_str())
        .to_string()
}

#[cfg(test)]
mod tests {
    // This exercises the POSIX tmux/nohup runner script. Windows CI only has
    // Git Bash's compatibility shell, which can terminate intermittently with
    // STATUS_SINGLE_STEP while the rest of the suite spawns processes.
    #[cfg(unix)]
    #[tokio::test]
    async fn local_run_executes_logs_metrics_and_syncs_table() {
        use super::*;
        use crate::features::lab::machines::default_local_machine;
        use crate::features::lab::model::{AutonomyMode, CampaignBudget, CampaignKind};
        use crate::features::lab::store::{CreateCampaignInput, ProposeRunInput};

        let dir = tempfile::tempdir().unwrap();
        let store = LabStore::new(dir.path().to_path_buf());
        let campaign = store
            .create_campaign(CreateCampaignInput {
                id: Some("local-smoke".into()),
                title: "Local Smoke".into(),
                goal: None,
                kind: CampaignKind::Ml,
                autonomy: AutonomyMode::Copilot,
                primary_metric: None,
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

        let run = store
            .create_run(ProposeRunInput {
                campaign_id: campaign.id.clone(),
                title: "Emit metric".into(),
                hypothesis: None,
                machine_id: Some("local".into()),
                workdir: Some(dir.path().display().to_string()),
                command: Some(
                    r#"printf '{"step":1,"at":"2026-12-07T00:00:00Z","metrics":{"loss":0.42}}\n' >> "$AGENTERO_METRICS_FILE"; echo done_ok"#
                        .into(),
                ),
                gpus: 0,
                use_worktree: false,
                params: serde_json::Map::new(),
            })
            .unwrap();

        let machine = default_local_machine();
        let mut active = start_run(dir.path(), &machine, &campaign, run)
            .await
            .unwrap();
        assert_eq!(active.status, RunStatus::Running);

        for _ in 0..40 {
            let delta = poll_run(dir.path(), &machine, &campaign, active.clone())
                .await
                .unwrap();
            active = delta.run;
            if active.status.is_terminal() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
        assert_eq!(active.status, RunStatus::Succeeded);
        assert_eq!(active.latest_metrics.get("loss").copied(), Some(0.42));
        let metrics = store.read_metrics(&campaign.id, &active.id).unwrap();
        assert_eq!(metrics.len(), 1);
    }
}
