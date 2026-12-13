//! The ACP connection time-budget landscape, in one place.
//!
//! One RPC request: [`ACP_TIMEOUT`]. Agent bring-up: [`ACP_INITIALIZE_TIMEOUT`],
//! then [`ACP_NEW_SESSION_TIMEOUT`] for `session/new` and
//! [`ACP_RESUME_SESSION_TIMEOUT`] for `session/resume`, cold or warm.
//! Transcript replay: [`ACP_LOAD_SESSION_TIMEOUT`]. A whole warm setup, spawn
//! to publishable slot: [`WARM_SETUP_TIMEOUT`]. Warm pool: [`POOL_TAKE_WAIT`]
//! to borrow an in-flight setup, [`POOL_IDLE_TTL`] before an idle slot is torn
//! down. Query pool for history browsing: [`QUERY_MAX_CONNECTIONS`] warm
//! processes, [`QUERY_IDLE_TTL`] idle lifetime, [`QUERY_READY_SLACK`] on top
//! of the initialize budget to publish.
//!
//! These budgets used to live beside each consumer; collecting them here
//! keeps the landscape readable and the trade-offs (warm patience vs. cold
//! responsiveness) comparable at a glance.

use std::time::Duration;

/// Shared budget for ACP session RPCs.
pub(crate) const ACP_TIMEOUT: Duration = Duration::from_secs(15);

/// Initialize gets a longer budget: BYOA agents bootstrap heavy runtimes
/// (python venvs, plugin and MCP discovery) before answering, and cold
/// starts routinely exceed a 15s window — two cold spawns racing after an
/// app start made Hermes miss it repeatedly. A hard 15s turns slow-but-
/// working agents into hard "agent unavailable" failures.
pub(crate) const ACP_INITIALIZE_TIMEOUT: Duration = Duration::from_secs(30);

/// `session/new` gets the same allowance as `initialize`: heavy BYOA agents
/// (Hermes profiles) build the full agent — provider inventory, tools, MCP — on
/// session create, and a cold spawn racing other warm-ups blows the shared 15s
/// budget even though the agent is healthy. Codex measured ~23s for an empty
/// session (#1378), so cold turns wait just as long: failing a healthy agent at
/// 15s costs more than the slower error on a hung one.
pub(crate) const ACP_NEW_SESSION_TIMEOUT: Duration = Duration::from_secs(30);

/// `session/resume` can cost as much as `session/new`: it rebuilds the agent
/// around an existing session, so a heavy agent needs the same allowance to
/// reopen one as to open one (#1378). Transcript replay (`session/load`)
/// keeps its own, larger budget.
pub(crate) const ACP_RESUME_SESSION_TIMEOUT: Duration = Duration::from_secs(30);

/// Loading can bootstrap an agent runtime and replay the entire transcript.
/// Keep this separate from interactive RPCs and cancellable by the caller.
pub(crate) const ACP_LOAD_SESSION_TIMEOUT: Duration = Duration::from_secs(60);

/// Best-effort budget for `session/close` when releasing an idle session
/// after history replay, fork, or a warm-slot switch. Short enough never to
/// stall navigation, long enough for a healthy adapter to unsubscribe cleanly.
pub(crate) const ACP_CLOSE_SESSION_TIMEOUT: Duration = Duration::from_secs(2);

/// Upper bound for the setup half of warm-up (initialize + session/new can be
/// slow on cold disks / first login). Timeout cancels the connection task.
pub(crate) const WARM_SETUP_TIMEOUT: Duration = Duration::from_secs(60);

/// How long `take` waits for an in-flight warm setup before falling back to
/// the cold path (session/new alone measured 1–10s, so the wait is capped).
pub(crate) const POOL_TAKE_WAIT: Duration = Duration::from_secs(5);

/// Idle time before a pooled connection is torn down (and its empty session
/// deleted when never used). Long-lived agent processes can grow memory and
/// drift, so the pool trades a little warmth for bounded resource use.
pub(crate) const POOL_IDLE_TTL: Duration = Duration::from_secs(600);

/// Idle time before a query connection is torn down. History browsing is
/// bursty (open Zen → click a session), so a few minutes of warmth is enough.
pub(crate) const QUERY_IDLE_TTL: Duration = Duration::from_secs(300);

/// Upper bound on warm query processes, oldest-idle evicted first.
pub(crate) const QUERY_MAX_CONNECTIONS: usize = 4;

/// Extra slack on top of the initialize budget for publishing the connection.
pub(crate) const QUERY_READY_SLACK: Duration = Duration::from_secs(5);
