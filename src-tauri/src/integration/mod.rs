//! External integrations: bridge, connector, MCP, remote vault, cloud sync.
//! These depend on the desktop runtime and are not available to the headless CLI.

pub mod bridge;
pub mod connector;
pub mod mcp;
pub mod remote;
pub mod sync;

pub mod word;
