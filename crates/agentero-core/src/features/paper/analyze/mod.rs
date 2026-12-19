//! Paper analysis: citation refs and PAPER.md body parse (tauri-free subset).

#[cfg(not(any(target_os = "ios", target_os = "android")))]
pub mod body_engines;

pub mod refs;

pub mod layout;

pub mod parse;
