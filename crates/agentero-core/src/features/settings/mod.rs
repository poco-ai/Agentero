//! Application UI settings — XDG config file `settings.json`.
//!
//! Frontend `AppSettings` (camelCase JSON) is the source of shape; Host owns
//! the durable file under [`crate::paths::settings_path`].
//!
//! Coupling contract: settings provides read/write/persist/broadcast only and
//! never calls into domain features. Domains that must react to changes
//! (connector port, agent proxy, import parser, jobs layout cap) register
//! [`AppSettingsStore::subscribe`] listeners at app assembly; domain defaults
//! needed at deserialize time (e.g. [`DEFAULT_CONNECTOR_PORT`]) live here and
//! are re-exported by the owning domain.

mod normalize;
mod schema;
mod store;

#[cfg(test)]
mod tests;

pub use normalize::{commercial_provider_settings_key, layout_provider_settings_key};
pub use schema::*;
pub use store::{AppSettingsStore, SettingsGetResult, SettingsListener};
