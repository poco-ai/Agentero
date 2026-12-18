//! Agentero Agent Swarm orchestration backend.

pub mod lock;
pub mod manager;
pub mod protocol;
pub mod types;

pub use manager::{SwarmManager, SWARM_POST_EVENT, SWARM_STREAM_EVENT, SWARM_UPDATED_EVENT};
pub use types::{
    SwarmAccessMode, SwarmAddMemberRequest, SwarmMemberSnapshot, SwarmMemberStatus, SwarmPost,
    SwarmPostEvent, SwarmPostKind, SwarmRoleHint, SwarmSendRequest, SwarmSnapshot,
    SwarmStartRequest, SwarmStatus, SwarmStreamEvent, SwarmUpdatedEvent,
};
