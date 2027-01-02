//! Structural architecture checks across `src-tauri/src` and workspace crates.
//!
//! Enforces:
//! - Layering rules (`core` / `features` / `integration` boundaries) and typed
//!   desktop event delivery (`events_contract`).
//! - No raw `Command::new` outside documented process adapters / launchers.
//! - No runtime `std::env::set_var` / `remove_var` outside single-threaded
//!   startup allowlist (`#[cfg(test)]` code is excluded).
//! - Headless crates under `crates/*/Cargo.toml` remain free of `tauri` / `wry`
//!   / `tao`.

use std::path::Path;
use syn::{visit::Visit, Attribute, ItemFn, ItemImpl, ItemMod, UseTree};

/// Exact files allowed to construct a `Command::new` directly (either because
/// they are the process-supervision primitive itself, feed the command straight
/// into `ProcessTree` / `BlockingProcessTree` / `command_output`, or are
/// fire-and-forget OS/app launchers and small synchronous OS metadata probes).
///
/// Do NOT add new entries here without a concrete reason — prefer
/// `agentero_core::process::ProcessSpec`.
const COMMAND_ALLOWLIST: &[&str] = &[
    // Core process supervision primitives themselves.
    "crates/agentero-core/src/process/spec.rs",
    "crates/agentero-core/src/process/mod.rs", // Windows kill_process_tree_by_pid taskkill
    // Callers that pass the Command immediately into ProcessTree / BlockingProcessTree / command_output.
    "crates/agentero-core/src/features/compile/mod.rs",
    "crates/agentero-core/src/features/compile/runner.rs",
    "crates/agentero-core/src/features/compile/tools.rs",
    "crates/agentero-core/src/features/paper/analyze/parse/mod.rs",
    "crates/agentero-core/src/features/paper/import/skill/mod.rs",
    "crates/agentero-core/src/features/sync/git.rs",
    "crates/agentero-core/src/features/writing/sync.rs",
    "crates/agentero-core/src/fs/dir_link.rs",
    "crates/agentero-agent/src/acp/launch.rs",
    "crates/agentero-agent/src/acp/terminal.rs",
    "crates/agentero-agent/src/doctor.rs",
    "crates/agentero-agent/src/env.rs",
    "crates/agentero-agent/src/install/mod.rs",
    "crates/agentero-agent/src/registry/bundled.rs",
    "crates/agentero-agent/src/registry/dsh.rs",
    "crates/agentero-agent/src/registry/lifecycle.rs",
    "src-tauri/src/features/compile/install.rs",
    "src-tauri/src/integration/mcp/tunnel.rs",
    // Desktop OS launchers, interactive terminals, and short metadata/automation probes.
    "src-tauri/src/app/finder_service/mod.rs",
    "src-tauri/src/app/open_request/mod.rs",
    "src-tauri/src/app/open_with/mod.rs",
    "src-tauri/src/core/telemetry/device.rs",
    "src-tauri/src/features/pdf/export/mod.rs",
    "src-tauri/src/features/system/desktop_apps/linux.rs",
    "src-tauri/src/features/system/desktop_apps/mod.rs",
    "src-tauri/src/features/system/desktop_apps/windows.rs",
    "src-tauri/src/features/terminal/mod.rs",
    "src-tauri/src/features/terminal/presets.rs",
    "src-tauri/src/integration/word/driver.rs",
    "src-tauri/src/integration/word/mod.rs",
];

fn has_cfg_test(attrs: &[Attribute]) -> bool {
    attrs.iter().any(|attr| {
        if !attr.path().is_ident("cfg") {
            return false;
        }
        let mut is_test = false;
        let _ = attr.parse_nested_meta(|meta| {
            if meta.path.is_ident("test") {
                is_test = true;
            } else if meta.path.is_ident("all") {
                let _ = meta.parse_nested_meta(|inner| {
                    if inner.path.is_ident("test") {
                        is_test = true;
                    }
                    Ok(())
                });
            }
            Ok(())
        });
        is_test
    })
}

fn is_env_mut_allowed(rel_path: &str, current_fn: Option<&str>) -> bool {
    match (rel_path, current_fn) {
        // Single-threaded CLI bindings-export helper (not called by the GUI runtime).
        ("src-tauri/src/lib.rs", Some("export_bindings")) => true,
        // Called once at the start of `app::run()` before Tokio/Tauri spawns threads.
        ("src-tauri/src/features/rtex/mod.rs", Some("init_environment_single_threaded")) => true,
        _ => false,
    }
}

struct Boundaries<'a> {
    file: &'a str,
    violations: &'a mut Vec<String>,
}

impl Boundaries<'_> {
    fn check(&mut self, root: &str, name: &str) {
        let forbidden = match root {
            "crate" if self.file.starts_with("core/") => {
                matches!(name, "app" | "features" | "integration")
            }
            "crate" if self.file.starts_with("features/") => matches!(name, "app" | "integration"),
            "tauri" => name == "Emitter" && self.file != "integration/bridge/client.rs",
            _ => false,
        };
        if forbidden {
            self.violations
                .push(format!("{}: {root}::{name}", self.file));
        }
    }

    fn check_integration_app(&mut self, segments: &[String]) {
        if !self.file.starts_with("integration/") || segments.len() < 2 {
            return;
        }
        if segments[0] != "crate" || segments[1] != "app" {
            return;
        }
        let target = segments.get(2).map(String::as_str);
        // Existing typed event contract and one tracked desktop layout hook.
        if target == Some("events_contract") {
            return;
        }
        if self.file == "integration/mcp/host.rs" && target == Some("workspace_cli") {
            return;
        }
        self.violations.push(format!(
            "{}: integration -> {}",
            self.file,
            segments.join("::")
        ));
    }

    fn import(&mut self, prefix: &[String], tree: &UseTree) {
        match tree {
            UseTree::Group(g) => {
                for item in &g.items {
                    self.import(prefix, item);
                }
            }
            UseTree::Path(p) => {
                let mut next = prefix.to_vec();
                next.push(p.ident.to_string());
                self.import(&next, &p.tree);
            }
            UseTree::Name(n) => {
                let mut full = prefix.to_vec();
                full.push(n.ident.to_string());
                if full.len() >= 2 {
                    self.check(&full[0], &full[1]);
                    self.check_integration_app(&full);
                }
            }
            UseTree::Rename(r) => {
                let mut full = prefix.to_vec();
                full.push(r.ident.to_string());
                if full.len() >= 2 {
                    self.check(&full[0], &full[1]);
                    self.check_integration_app(&full);
                }
            }
            UseTree::Glob(_) => {
                if prefix.len() >= 2 {
                    self.check(&prefix[0], &prefix[1]);
                    self.check_integration_app(prefix);
                }
            }
        }
    }
}

impl<'ast> Visit<'ast> for Boundaries<'_> {
    fn visit_item_use(&mut self, item: &syn::ItemUse) {
        self.import(&[], &item.tree);
    }

    fn visit_path(&mut self, path: &syn::Path) {
        if path.segments.len() >= 2 {
            let segs: Vec<String> = path.segments.iter().map(|s| s.ident.to_string()).collect();
            self.check(&segs[0], &segs[1]);
            self.check_integration_app(&segs);
        }
        syn::visit::visit_path(self, path);
    }

    fn visit_expr_method_call(&mut self, call: &syn::ExprMethodCall) {
        if !matches!(
            self.file,
            "core/events_contract.rs" | "integration/bridge/client.rs"
        ) {
            let method = call.method.to_string();
            if matches!(
                method.as_str(),
                "emit_to"
                    | "emit_all"
                    | "emit_filter"
                    | "emit_str"
                    | "emit_str_to"
                    | "emit_str_filter"
            ) || (method == "emit" && matches!(call.args.first(), Some(syn::Expr::Lit(_))))
            {
                self.violations.push(format!("{}: raw {method}", self.file));
            }
        }
        syn::visit::visit_expr_method_call(self, call);
    }
}

struct ProcessAndEnvGuard<'a> {
    rel_path: &'a str,
    command_allowed: bool,
    in_test: bool,
    current_fn: Option<String>,
    violations: &'a mut Vec<String>,
}

impl ProcessAndEnvGuard<'_> {
    fn check_path(&mut self, path: &syn::Path) {
        if self.in_test {
            return;
        }
        let segs: Vec<String> = path.segments.iter().map(|s| s.ident.to_string()).collect();
        if segs.len() >= 2 {
            let last = segs[segs.len() - 1].as_str();
            let prev = segs[segs.len() - 2].as_str();

            if !self.command_allowed && last == "new" && matches!(prev, "Command" | "StdCommand") {
                self.violations.push(format!(
                    "{}: raw {} (use agentero_core::process::ProcessSpec or document in COMMAND_ALLOWLIST)",
                    self.rel_path,
                    segs.join("::")
                ));
            }

            if matches!(last, "set_var" | "remove_var")
                && prev == "env"
                && !is_env_mut_allowed(self.rel_path, self.current_fn.as_deref())
            {
                self.violations.push(format!(
                    "{}: runtime {} in {:?} (avoid mutating process env outside single-threaded startup)",
                    self.rel_path,
                    segs.join("::"),
                    self.current_fn
                ));
            }
        }
    }
}

impl<'ast> Visit<'ast> for ProcessAndEnvGuard<'_> {
    fn visit_item_mod(&mut self, item: &'ast ItemMod) {
        if has_cfg_test(&item.attrs) {
            return;
        }
        syn::visit::visit_item_mod(self, item);
    }

    fn visit_item_fn(&mut self, item: &'ast ItemFn) {
        if has_cfg_test(&item.attrs) {
            return;
        }
        let prev_fn = self.current_fn.replace(item.sig.ident.to_string());
        syn::visit::visit_item_fn(self, item);
        self.current_fn = prev_fn;
    }

    fn visit_item_impl(&mut self, item: &'ast ItemImpl) {
        if has_cfg_test(&item.attrs) {
            return;
        }
        syn::visit::visit_item_impl(self, item);
    }

    fn visit_impl_item_fn(&mut self, item: &'ast syn::ImplItemFn) {
        if has_cfg_test(&item.attrs) {
            return;
        }
        let prev_fn = self.current_fn.replace(item.sig.ident.to_string());
        syn::visit::visit_impl_item_fn(self, item);
        self.current_fn = prev_fn;
    }

    fn visit_item_use(&mut self, item: &'ast syn::ItemUse) {
        if self.in_test || has_cfg_test(&item.attrs) {
            return;
        }
        let mut names = Vec::new();
        collect_use_names(&[], &item.tree, &mut names);
        for full in names {
            if full.len() >= 2
                && full[full.len() - 2] == "env"
                && matches!(full[full.len() - 1].as_str(), "set_var" | "remove_var")
                && !is_env_mut_allowed(self.rel_path, self.current_fn.as_deref())
            {
                self.violations.push(format!(
                    "{}: imports {} (avoid mutating process env outside single-threaded startup)",
                    self.rel_path,
                    full.join("::")
                ));
            }
        }
    }

    fn visit_path(&mut self, path: &'ast syn::Path) {
        self.check_path(path);
        syn::visit::visit_path(self, path);
    }
}

fn collect_use_names(prefix: &[String], tree: &UseTree, out: &mut Vec<Vec<String>>) {
    match tree {
        UseTree::Group(g) => {
            for item in &g.items {
                collect_use_names(prefix, item, out);
            }
        }
        UseTree::Path(p) => {
            let mut next = prefix.to_vec();
            next.push(p.ident.to_string());
            collect_use_names(&next, &p.tree, out);
        }
        UseTree::Name(n) => {
            let mut full = prefix.to_vec();
            full.push(n.ident.to_string());
            out.push(full);
        }
        UseTree::Rename(r) => {
            let mut full = prefix.to_vec();
            full.push(r.ident.to_string());
            out.push(full);
        }
        UseTree::Glob(_) => {}
    }
}

fn repo_root() -> &'static Path {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("src-tauri parent is repo root")
}

fn is_test_rs_file(rel: &str) -> bool {
    rel.ends_with("/tests.rs") || rel.ends_with("_test.rs") || rel.contains("/tests/")
}

#[test]
fn rust_layering_and_event_delivery() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut violations = Vec::new();
    for entry in walkdir::WalkDir::new(&root) {
        let entry = entry.unwrap();
        let path = entry.path();
        if path.extension().is_none_or(|ext| ext != "rs") {
            continue;
        }
        let file = path
            .strip_prefix(&root)
            .unwrap()
            .to_string_lossy()
            .replace('\\', "/");
        let source = std::fs::read_to_string(path).unwrap();
        let parsed = syn::parse_file(&source).unwrap_or_else(|err| panic!("{file}: {err}"));
        Boundaries {
            file: &file,
            violations: &mut violations,
        }
        .visit_file(&parsed);
    }
    assert!(violations.is_empty(), "{}", violations.join("\n"));
}

#[test]
fn process_spawning_and_env_mutation_guardrails() {
    let root = repo_root();
    let scan_roots = [
        root.join("src-tauri/src"),
        root.join("crates/agentero-core/src"),
        root.join("crates/agentero-agent/src"),
        root.join("crates/agentero-remote/src"),
        root.join("crates/agentero-mcp/src"),
    ];
    let mut violations = Vec::new();
    for scan_root in scan_roots {
        if !scan_root.is_dir() {
            continue;
        }
        for entry in walkdir::WalkDir::new(&scan_root) {
            let entry = entry.unwrap();
            let path = entry.path();
            if path.extension().is_none_or(|ext| ext != "rs") {
                continue;
            }
            let rel_path = path
                .strip_prefix(root)
                .unwrap()
                .to_string_lossy()
                .replace('\\', "/");
            if is_test_rs_file(&rel_path) {
                continue;
            }
            let source = std::fs::read_to_string(path).unwrap();
            let parsed = syn::parse_file(&source).unwrap_or_else(|err| panic!("{rel_path}: {err}"));
            ProcessAndEnvGuard {
                rel_path: &rel_path,
                command_allowed: COMMAND_ALLOWLIST.contains(&rel_path.as_str()),
                in_test: false,
                current_fn: None,
                violations: &mut violations,
            }
            .visit_file(&parsed);
        }
    }
    assert!(violations.is_empty(), "{}", violations.join("\n"));
}

#[test]
fn headless_crates_remain_free_of_gui_runtimes() {
    let crates_dir = repo_root().join("crates");
    let mut violations = Vec::new();
    for entry in std::fs::read_dir(&crates_dir).unwrap() {
        let entry = entry.unwrap();
        let manifest = entry.path().join("Cargo.toml");
        if !manifest.is_file() {
            continue;
        }
        let rel = manifest
            .strip_prefix(repo_root())
            .unwrap()
            .to_string_lossy()
            .replace('\\', "/");
        let text = std::fs::read_to_string(&manifest).unwrap();
        let mut in_deps = false;
        for (idx, raw_line) in text.lines().enumerate() {
            let line = raw_line.split('#').next().unwrap_or("").trim();
            if line.is_empty() {
                continue;
            }
            if line.starts_with('[') && line.ends_with(']') {
                in_deps = line.contains("dependencies");
                continue;
            }
            if !in_deps {
                continue;
            }
            let Some((key, _)) = line.split_once('=') else {
                continue;
            };
            let dep = key.trim().trim_matches('"').split('.').next().unwrap_or("");
            if dep == "tauri" || dep.starts_with("tauri-") || dep == "wry" || dep == "tao" {
                violations.push(format!(
                    "{rel}:{}: forbidden GUI runtime dep `{dep}`",
                    idx + 1
                ));
            }
        }
    }
    assert!(violations.is_empty(), "{}", violations.join("\n"));
}
