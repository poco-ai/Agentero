//! Paper discovery sources and recommendations.

pub mod coolpapers;
pub use agentero_core::features::paper::discovery::discover;
pub use agentero_core::features::paper::discovery::embeddings;
pub mod feeds;
pub mod proxy;
pub mod pwc;
pub mod recommend;
pub mod scratch;
