//! In-memory recovery for one Bridge host (one vault). Never persist prompts,
//! credentials, tool inputs, or tool outputs in the recovery registry.
use super::BridgeDevice;
use crate::core::error::AppError;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    future::Future,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tauri::{AppHandle, EventId, Listener};

type Owner = (String, String, String);

pub(super) struct MobileRuns {
    app: AppHandle,
    listeners: Vec<EventId>,
    state: Arc<Mutex<Registry>>,
}

#[derive(Default)]
struct Registry {
    runs: HashMap<String, Run>,
    // The service can emit before returning its generated run id.
    starting: usize,
    submissions: Vec<(Owner, String)>,
    early: Vec<(&'static str, Value)>,
}

struct Run {
    owner: Owner,
    operation: Option<String>,
    updated: Instant,
    events: HashMap<String, (&'static str, Value)>,
    finished: bool,
}

fn owner(device: &BridgeDevice) -> Owner {
    (
        device.device_id.clone(),
        device.public_key_b64.clone(),
        device.paired_at.to_rfc3339(),
    )
}

fn field<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key)?.as_str().filter(|s| !s.is_empty())
}

fn denied() -> AppError {
    AppError::message("Agent run unavailable or expired")
}

impl Registry {
    fn observe(&mut self, name: &'static str, mut payload: Value) {
        let Some(id) = field(&payload, "sessionId") else {
            return;
        };
        let Some(run) = self.runs.get_mut(id) else {
            if self.starting > 0 && self.early.len() < 32 {
                self.early.push((name, payload));
            }
            return;
        };
        if run.finished {
            return;
        }
        run.updated = Instant::now();
        let key = match name {
            "agent:completed" | "agent:failed" => {
                run.finished = true;
                run.events.retain(|k, _| !k.starts_with("request:"));
                if let Some(obj) = payload.as_object_mut() {
                    obj.remove("reasoning");
                }
                "terminal".to_owned()
            }
            "agent:permission-request" | "agent:ask-user-request" | "agent:elicitation-request" => {
                let Some(request) = field(&payload, "requestId") else {
                    return;
                };
                format!("request:{request}")
            }
            "agent:tool" => {
                if let Some(obj) = payload.as_object_mut() {
                    obj.remove("input");
                    obj.remove("output");
                    obj.remove("subagent");
                }
                let Some(tool) = field(&payload, "toolCallId") else {
                    return;
                };
                format!("tool:{tool}")
            }
            _ => name.to_owned(),
        };
        if run.events.len() < 64 || run.events.contains_key(&key) || !key.starts_with("tool:") {
            run.events.insert(key, (name, payload));
        }
    }

    fn state(&self, device: &BridgeDevice, params: &Value) -> Result<Value, AppError> {
        let user = owner(device);
        let session = field(params, "sessionId");
        let op = field(params, "operationId");
        let (id, run) = self
            .runs
            .iter()
            .find(|(id, run)| {
                run.owner == user
                    && if let Some(session) = session {
                        id.as_str() == session
                    } else {
                        op.is_some() && run.operation.as_deref() == op
                    }
            })
            .ok_or_else(denied)?;
        let mut events = run.events.values().collect::<Vec<_>>();
        events.sort_by_key(|(name, _)| matches!(*name, "agent:completed" | "agent:failed"));
        Ok(json!({"sessionId":id,"events":events}))
    }
}

impl MobileRuns {
    pub(super) fn new(app: &AppHandle, names: &[&'static str]) -> Self {
        let state = Arc::new(Mutex::new(Registry::default()));
        let listeners = names
            .iter()
            .copied()
            .filter(|name| *name != "agent:stream")
            .map(|name| {
                let state = Arc::clone(&state);
                app.listen_any(name, move |event| {
                    let Ok(mut registry) = state.lock() else {
                        return;
                    };
                    if registry.starting == 0 && registry.runs.is_empty() {
                        return;
                    }
                    if let Ok(payload) = serde_json::from_str(event.payload()) {
                        registry.observe(name, payload);
                    }
                })
            })
            .collect();
        Self {
            app: app.clone(),
            listeners,
            state,
        }
    }

    pub(super) fn owns(&self, device: &BridgeDevice, payload: &Value) -> bool {
        let Some(id) = field(payload, "sessionId") else {
            return false;
        };
        self.state
            .lock()
            .is_ok_and(|s| s.runs.get(id).is_some_and(|r| r.owner == owner(device)))
    }

    pub(super) async fn dispatch<F: Future<Output = Result<Value, AppError>>>(
        &self,
        device: &BridgeDevice,
        method: &str,
        mut params: Value,
        call: impl FnOnce(Value) -> F,
    ) -> Result<Value, AppError> {
        if !method.starts_with("agent_") {
            return call(params).await;
        }
        let lock = || self.state.lock().map_err(|_| denied());
        let user = owner(device);
        let mut answered = None;
        {
            let mut state = lock()?;
            state.runs.retain(|_, run| {
                run.updated.elapsed() < Duration::from_secs(if run.finished { 3600 } else { 86400 })
            });
            match method {
                "agent_run_state" => return state.state(device, &params),
                "agent_cancel_run" => {
                    let id = field(&params, "sessionId").ok_or_else(denied)?;
                    if !state
                        .runs
                        .get(id)
                        .is_some_and(|r| r.owner == user && !r.finished)
                    {
                        return Err(denied());
                    }
                }
                "agent_respond_permission"
                | "agent_respond_ask_user"
                | "agent_respond_elicitation" => {
                    let key = format!(
                        "request:{}",
                        field(&params, "requestId").ok_or_else(denied)?
                    );
                    let expected = match method {
                        "agent_respond_permission" => "agent:permission-request",
                        "agent_respond_ask_user" => "agent:ask-user-request",
                        _ => "agent:elicitation-request",
                    };
                    let Some((id, _)) = state.runs.iter().find(|(_, run)| {
                        run.owner == user
                            && run
                                .events
                                .get(&key)
                                .is_some_and(|(name, _)| *name == expected)
                    }) else {
                        return Ok(json!({"resolved":false}));
                    };
                    answered = Some((id.clone(), key));
                }
                _ => {}
            }
        }
        if method != "agent_run_once" {
            let result = call(params).await?;
            if let Some((id, key)) = answered {
                if let Some(run) = lock()?.runs.get_mut(&id) {
                    run.events.remove(&key);
                }
            }
            return Ok(result);
        }

        let operation = params
            .as_object_mut()
            .and_then(|obj| obj.remove("operationId"))
            .and_then(|v| v.as_str().map(str::to_owned));
        {
            let mut state = lock()?;
            if operation.is_some()
                && state
                    .runs
                    .values()
                    .any(|run| run.owner == user && run.operation == operation)
            {
                return Err(AppError::message("Agent operation already submitted"));
            }
            if state.runs.len() + state.starting >= 64 {
                if let Some(old) = state
                    .runs
                    .iter()
                    .filter(|(_, r)| r.finished)
                    .min_by_key(|(_, r)| r.updated)
                    .map(|(id, _)| id.clone())
                {
                    state.runs.remove(&old);
                } else {
                    return Err(AppError::message("Too many active Agent runs"));
                }
            }
            if let Some(op) = &operation {
                if op.len() > 128
                    || op.is_empty()
                    || state.submissions.iter().any(|(o, k)| o == &user && k == op)
                {
                    return Err(AppError::message("Invalid or pending Agent operation"));
                }
                state.submissions.push((user.clone(), op.clone()));
            }
            state.starting += 1;
        }
        let result = call(params).await;
        let mut state = lock()?;
        state.starting -= 1;
        state
            .submissions
            .retain(|(o, k)| o != &user || Some(k) != operation.as_ref());
        if let Ok(data) = &result {
            if let Some(id) = field(data, "sessionId") {
                state.runs.insert(
                    id.to_owned(),
                    Run {
                        owner: user,
                        operation,
                        updated: Instant::now(),
                        events: HashMap::new(),
                        finished: false,
                    },
                );
                let early = std::mem::take(&mut state.early);
                for (name, payload) in early {
                    state.observe(name, payload);
                }
            }
        }
        if state.starting == 0 {
            state.early.clear();
        }
        result
    }
}

impl Drop for MobileRuns {
    fn drop(&mut self) {
        for id in self.listeners.drain(..) {
            self.app.unlisten(id);
        }
    }
}
