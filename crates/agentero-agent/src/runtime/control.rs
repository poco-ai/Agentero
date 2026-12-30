use crate::models::AgentSteerOutcome;
use agentero_core::error::AppError;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, oneshot, watch};

/// Mid-turn steer request sent from the UI/service to the active ACP session.
pub struct SteerRequest {
    pub prompt: String,
    pub reply: oneshot::Sender<AgentSteerOutcome>,
}

struct ActiveRun {
    cancel: watch::Sender<bool>,
    steer: Option<mpsc::Sender<SteerRequest>>,
    hide_from_history: bool,
}

/// In-memory controls for active one-shot ACP sessions.
///
/// Cancellation and steering state are runtime-only and are removed as soon as
/// the corresponding session finishes. Connections themselves may outlive a turn
/// in the warm pool (`session::AgentWarmPool`), but pooled turns still key
/// their controls here for the duration of the prompt.
#[derive(Clone)]
pub struct AgentRunController {
    runs: Arc<Mutex<HashMap<String, ActiveRun>>>,
}

impl AgentRunController {
    pub fn new() -> Self {
        Self {
            runs: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn register(&self, session_id: &str) -> Result<watch::Receiver<bool>, AppError> {
        self.register_with_history(session_id, false)
    }

    pub(crate) fn register_with_history(
        &self,
        session_id: &str,
        hide_from_history: bool,
    ) -> Result<watch::Receiver<bool>, AppError> {
        let (sender, receiver) = watch::channel(false);
        let mut runs = self
            .runs
            .lock()
            .map_err(|_| AppError::message("agent run controller lock poisoned"))?;
        if runs.contains_key(session_id) {
            return Err(AppError::message("agent run is already active"));
        }
        runs.insert(
            session_id.to_string(),
            ActiveRun {
                cancel: sender,
                steer: None,
                hide_from_history,
            },
        );
        Ok(receiver)
    }

    pub(crate) fn hides_from_history(&self, session_id: &str) -> bool {
        self.runs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(session_id)
            .is_some_and(|run| run.hide_from_history)
    }

    pub fn cancel(&self, session_id: &str) -> Result<(), AppError> {
        let sender = self
            .runs
            .lock()
            .map_err(|_| AppError::message("agent run controller lock poisoned"))?
            .get(session_id)
            .map(|run| run.cancel.clone())
            .ok_or_else(|| AppError::message("agent run is no longer active"))?;
        sender.send_replace(true);
        Ok(())
    }

    /// Signal cancellation to every in-flight one-shot agent run (app shutdown).
    pub fn cancel_all(&self) {
        let senders: Vec<_> = self
            .runs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .values()
            .map(|run| run.cancel.clone())
            .collect();
        for sender in senders {
            sender.send_replace(true);
        }
    }

    /// Attach a steer request channel once the live ACP prompt phase starts.
    pub fn bind_steering(
        &self,
        session_id: &str,
    ) -> Result<mpsc::Receiver<SteerRequest>, AppError> {
        let mut runs = self
            .runs
            .lock()
            .map_err(|_| AppError::message("agent run controller lock poisoned"))?;
        let run = runs
            .get_mut(session_id)
            .ok_or_else(|| AppError::message("agent run is no longer active"))?;
        if *run.cancel.borrow() {
            return Err(AppError::message("agent run has already been cancelled"));
        }
        let (tx, rx) = mpsc::channel(16);
        run.steer = Some(tx);
        Ok(rx)
    }

    /// Detach the steer request channel when leaving prompt phase.
    pub fn unbind_steering(&self, session_id: &str) {
        if let Ok(mut runs) = self.runs.lock() {
            if let Some(run) = runs.get_mut(session_id) {
                run.steer = None;
            }
        }
    }

    /// Deliver a mid-turn steer prompt to an active run, or report `PromptRequired`
    /// when the run is idle, not yet bound, or has already ended.
    pub async fn steer(
        &self,
        session_id: &str,
        prompt: String,
    ) -> Result<AgentSteerOutcome, AppError> {
        if prompt.trim().is_empty() {
            return Err(AppError::message("prompt is required"));
        }
        let steer_tx = {
            let runs = self
                .runs
                .lock()
                .map_err(|_| AppError::message("agent run controller lock poisoned"))?;
            runs.get(session_id).and_then(|run| run.steer.clone())
        };
        let Some(steer_tx) = steer_tx else {
            return Ok(AgentSteerOutcome::PromptRequired);
        };
        let (reply_tx, reply_rx) = oneshot::channel();
        if steer_tx
            .send(SteerRequest {
                prompt,
                reply: reply_tx,
            })
            .await
            .is_err()
        {
            return Ok(AgentSteerOutcome::PromptRequired);
        }
        Ok(reply_rx.await.unwrap_or(AgentSteerOutcome::PromptRequired))
    }

    pub fn finish(&self, session_id: &str) -> Result<(), AppError> {
        self.runs
            .lock()
            .map_err(|_| AppError::message("agent run controller lock poisoned"))?
            .remove(session_id);
        Ok(())
    }
}

impl Default for AgentRunController {
    fn default() -> Self {
        Self::new()
    }
}

/// Cooldown before background ACP spawns (warm / list sessions) retry an agent
/// whose last background spawn failed. Prevents every panel mount from
/// re-spawning a CLI that cannot start a session.
const WARM_GATE_COOLDOWN: Duration = Duration::from_secs(120);

#[derive(Clone)]
pub struct AgentWarmGate {
    cooldown: Duration,
    failures: Arc<Mutex<HashMap<String, (Instant, String)>>>,
}

impl AgentWarmGate {
    pub fn new() -> Self {
        Self::with_cooldown(WARM_GATE_COOLDOWN)
    }

    fn with_cooldown(cooldown: Duration) -> Self {
        Self {
            cooldown,
            failures: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    /// Returns the last failure message while the agent is still cooling down.
    pub fn blocked(&self, agent_id: &str) -> Option<String> {
        let mut failures = self.failures.lock().ok()?;
        match failures.get(agent_id) {
            Some((at, error)) if at.elapsed() < self.cooldown => Some(error.clone()),
            Some(_) => {
                failures.remove(agent_id);
                None
            }
            None => None,
        }
    }

    pub fn record_failure(&self, agent_id: &str, error: &str) {
        if let Ok(mut failures) = self.failures.lock() {
            failures.insert(agent_id.to_string(), (Instant::now(), error.to_string()));
        }
    }

    pub fn clear(&self, agent_id: &str) {
        if let Ok(mut failures) = self.failures.lock() {
            failures.remove(agent_id);
        }
    }
}

impl Default for AgentWarmGate {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::{AgentRunController, AgentWarmGate};
    use std::time::Duration;

    #[test]
    fn warm_gate_blocks_during_cooldown_and_clears_on_success() {
        let gate = AgentWarmGate::new();
        assert_eq!(gate.blocked("test-agent"), None);

        gate.record_failure("test-agent", "new_session timed out after 15s");
        assert_eq!(
            gate.blocked("test-agent"),
            Some("new_session timed out after 15s".to_string())
        );
        assert_eq!(gate.blocked("other"), None);

        gate.clear("test-agent");
        assert_eq!(gate.blocked("test-agent"), None);
    }

    #[test]
    fn warm_gate_expires_after_cooldown() {
        let gate = AgentWarmGate::with_cooldown(Duration::ZERO);
        gate.record_failure("test-agent", "boom");
        assert_eq!(gate.blocked("test-agent"), None);
        // Expired entry is removed, not just ignored.
        assert_eq!(gate.blocked("test-agent"), None);
    }

    #[test]
    fn cancellation_is_signalled_only_while_the_run_is_registered() {
        let controller = AgentRunController::new();
        let receiver = controller.register("session-1").expect("register run");

        controller.cancel("session-1").expect("cancel run");
        assert!(*receiver.borrow());

        controller.finish("session-1").expect("finish run");
        assert!(controller.cancel("session-1").is_err());
    }

    #[test]
    fn duplicate_registration_does_not_replace_the_active_run() {
        let controller = AgentRunController::new();
        let receiver = controller.register("session-1").expect("register run");

        assert!(controller.register("session-1").is_err());
        controller.cancel("session-1").expect("cancel original run");
        assert!(*receiver.borrow());
    }

    #[tokio::test]
    async fn steer_handles_unbound_bound_unbound_and_dropped_channels() {
        use crate::models::AgentSteerOutcome;

        let controller = AgentRunController::new();

        // Unknown session -> PromptRequired.
        assert_eq!(
            controller
                .steer("missing", "Adjust plan".into())
                .await
                .unwrap(),
            AgentSteerOutcome::PromptRequired
        );

        // Empty prompt -> error.
        assert!(controller.steer("missing", "   ".into()).await.is_err());

        // Registered but not yet bound -> PromptRequired.
        let _cancel = controller.register("session-1").unwrap();
        assert_eq!(
            controller
                .steer("session-1", "Adjust plan".into())
                .await
                .unwrap(),
            AgentSteerOutcome::PromptRequired
        );

        // Bound -> delivers prompt and forwards outcome.
        let mut rx = controller.bind_steering("session-1").unwrap();
        let ctl = controller.clone();
        let steer_fut =
            tokio::spawn(async move { ctl.steer("session-1", "Adjust plan".into()).await });
        let req = rx.recv().await.expect("steer request");
        assert_eq!(req.prompt, "Adjust plan");
        let _ = req.reply.send(AgentSteerOutcome::Injected);
        assert_eq!(
            steer_fut.await.unwrap().unwrap(),
            AgentSteerOutcome::Injected
        );

        // Dropped reply channel -> PromptRequired.
        let ctl = controller.clone();
        let steer_fut = tokio::spawn(async move { ctl.steer("session-1", "Retry".into()).await });
        let req = rx.recv().await.expect("second steer request");
        drop(req.reply);
        assert_eq!(
            steer_fut.await.unwrap().unwrap(),
            AgentSteerOutcome::PromptRequired
        );

        // Unbind -> PromptRequired.
        controller.unbind_steering("session-1");
        assert_eq!(
            controller
                .steer("session-1", "After unbind".into())
                .await
                .unwrap(),
            AgentSteerOutcome::PromptRequired
        );

        // Re-bind then drop receiver -> PromptRequired.
        let rx = controller.bind_steering("session-1").unwrap();
        drop(rx);
        assert_eq!(
            controller
                .steer("session-1", "After drop".into())
                .await
                .unwrap(),
            AgentSteerOutcome::PromptRequired
        );

        // Finish -> PromptRequired and bind fails.
        controller.finish("session-1").unwrap();
        assert!(controller.bind_steering("session-1").is_err());
        assert_eq!(
            controller
                .steer("session-1", "After finish".into())
                .await
                .unwrap(),
            AgentSteerOutcome::PromptRequired
        );
    }
}
