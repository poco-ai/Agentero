//! System-level application features.

pub mod builtin;
pub mod desktop_apps;
pub mod layout;
pub mod network;
pub mod settings;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub mod updater;
