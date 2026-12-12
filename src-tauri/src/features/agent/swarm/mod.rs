//! Agentero Agent Swarm orchestration backend.

pub mod commands;
pub mod lock;
pub mod manager;
pub mod protocol;
pub mod types;

pub use commands::{
    agent_swarm_add_member, agent_swarm_delete, agent_swarm_get, agent_swarm_interrupt,
    agent_swarm_kill_member, agent_swarm_list, agent_swarm_send, agent_swarm_start,
    agent_swarm_stop,
};
pub use manager::{SwarmManager, SWARM_POST_EVENT, SWARM_STREAM_EVENT, SWARM_UPDATED_EVENT};
pub use types::{
    SwarmAccessMode, SwarmAddMemberRequest, SwarmMemberSnapshot, SwarmMemberStatus, SwarmPost,
    SwarmPostEvent, SwarmPostKind, SwarmRoleHint, SwarmSendRequest, SwarmSnapshot,
    SwarmStartRequest, SwarmStatus, SwarmStreamEvent, SwarmUpdatedEvent,
};
