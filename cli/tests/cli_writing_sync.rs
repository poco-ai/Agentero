//! Offline integration tests for `agentero writing sync`.

use assert_cmd::cargo::cargo_bin_cmd;
use predicates::prelude::*;
use serde_json::Value;
use std::fs;
use std::path::Path;
use tempfile::tempdir;

fn agentero() -> assert_cmd::Command {
    cargo_bin_cmd!("agentero-cli")
}

fn create_vault(home: &Path, vault: &Path) {
    fs::create_dir_all(home).unwrap();
    agentero()
        .env("HOME", home)
        .env("XDG_CONFIG_HOME", home.join(".config"))
        .args(["vault", "create", vault.to_str().unwrap(), "--json"])
        .assert()
        .success()
        .stdout(predicate::str::contains("\"outcome\":\"created\""));
}

fn write_project(dir: &Path, id: &str, name: &str) {
    fs::create_dir_all(dir).unwrap();
    fs::write(dir.join("main.tex"), "\\documentclass{article}\n").unwrap();
    fs::write(
        dir.join("agentero.project.json"),
        serde_json::to_string_pretty(&serde_json::json!({
            "schemaVersion": 1,
            "projectId": id,
            "name": name,
            "mainFile": "main.tex",
            "compiler": "xelatex",
            "futureField": "keep-me"
        }))
        .unwrap(),
    )
    .unwrap();
}

#[test]
fn writing_sync_connect_status_update_and_disconnect_roundtrip() {
    let tmp = tempdir().unwrap();
    let home = tmp.path().join(".test-home");
    let vault = tmp.path().join("vault");
    create_vault(&home, &vault);

    let project_dir = vault.join("thesis/2026/paper-a");
    let id = "11111111-2222-4333-8444-555555555555";
    write_project(&project_dir, id, "Paper A");

    // Initially unconfigured.
    agentero()
        .env("HOME", &home)
        .env("XDG_CONFIG_HOME", home.join(".config"))
        .args([
            "writing",
            "sync",
            "status",
            "--vault",
            vault.to_str().unwrap(),
            "--json",
        ])
        .assert()
        .success()
        .stdout(predicate::str::contains("\"path\":\"thesis/2026/paper-a\""))
        .stdout(predicate::str::contains("\"github_sync\":null"));

    // Connect with SSH URL + explicit options.
    agentero()
        .env("HOME", &home)
        .env("XDG_CONFIG_HOME", home.join(".config"))
        .args([
            "writing",
            "sync",
            "connect",
            "thesis/2026/paper-a",
            "git@github.com:ada/paper-a.git",
            "--branch",
            "draft",
            "--mode",
            "interval",
            "--interval",
            "30",
            "--vault",
            vault.to_str().unwrap(),
            "--json",
        ])
        .assert()
        .success()
        .stdout(predicate::str::contains(
            "\"remote\":\"https://github.com/ada/paper-a.git\"",
        ))
        .stdout(predicate::str::contains("\"branch\":\"draft\""))
        .stdout(predicate::str::contains("\"mode\":\"interval\""))
        .stdout(predicate::str::contains("\"intervalMinutes\":30"));

    // Updating remote alone preserves existing branch/mode/interval and extra fields.
    agentero()
        .env("HOME", &home)
        .env("XDG_CONFIG_HOME", home.join(".config"))
        .args([
            "writing",
            "sync",
            "connect",
            id,
            "https://github.com/ada/paper-a-renamed",
            "--vault",
            vault.to_str().unwrap(),
            "--json",
        ])
        .assert()
        .success()
        .stdout(predicate::str::contains(
            "\"remote\":\"https://github.com/ada/paper-a-renamed.git\"",
        ))
        .stdout(predicate::str::contains("\"branch\":\"draft\""))
        .stdout(predicate::str::contains("\"mode\":\"interval\""))
        .stdout(predicate::str::contains("\"intervalMinutes\":30"));

    let manifest: Value =
        serde_json::from_slice(&fs::read(project_dir.join("agentero.project.json")).unwrap())
            .unwrap();
    assert_eq!(manifest["futureField"], "keep-me");
    assert_eq!(
        manifest["githubSync"]["remote"],
        "https://github.com/ada/paper-a-renamed.git"
    );

    // Disconnect requires --yes in non-interactive JSON mode.
    agentero()
        .env("HOME", &home)
        .env("XDG_CONFIG_HOME", home.join(".config"))
        .args([
            "writing",
            "sync",
            "disconnect",
            "thesis/2026/paper-a",
            "--vault",
            vault.to_str().unwrap(),
            "--json",
        ])
        .assert()
        .code(5)
        .stderr(predicate::str::contains("\"code\":\"needs_confirmation\""));

    agentero()
        .env("HOME", &home)
        .env("XDG_CONFIG_HOME", home.join(".config"))
        .args([
            "writing",
            "sync",
            "disconnect",
            "thesis/2026/paper-a",
            "--yes",
            "--vault",
            vault.to_str().unwrap(),
            "--json",
        ])
        .assert()
        .success()
        .stdout(predicate::str::contains("\"changed\":true"))
        .stdout(predicate::str::contains("\"outcome\":\"disconnected\""));

    let manifest: Value =
        serde_json::from_slice(&fs::read(project_dir.join("agentero.project.json")).unwrap())
            .unwrap();
    assert_eq!(manifest["futureField"], "keep-me");
    assert!(manifest.get("githubSync").is_none());

    // Disconnect / run without binding fail with stable error code.
    for sub in ["disconnect", "run"] {
        let mut args = vec!["writing", "sync", sub, "thesis/2026/paper-a"];
        if sub == "disconnect" {
            args.push("--yes");
        }
        args.extend(["--vault", vault.to_str().unwrap(), "--json"]);
        agentero()
            .env("HOME", &home)
            .env("XDG_CONFIG_HOME", home.join(".config"))
            .args(args)
            .assert()
            .code(1)
            .stderr(predicate::str::contains(
                "\"code\":\"writing_sync_not_configured\"",
            ));
    }
}

#[test]
fn writing_sync_validates_inputs_legacy_dirs_ambiguity_and_repairs_bad_config() {
    let tmp = tempdir().unwrap();
    let home = tmp.path().join(".test-home");
    let vault = tmp.path().join("vault");
    create_vault(&home, &vault);

    write_project(
        &vault.join("thesis/a/paper"),
        "11111111-1111-4111-8111-111111111111",
        "Paper One",
    );
    write_project(
        &vault.join("thesis/b/paper"),
        "22222222-2222-4222-8222-222222222222",
        "Paper Two",
    );
    fs::create_dir_all(vault.join("thesis/legacy")).unwrap();

    // Ambiguous selector fails with exit code 4.
    agentero()
        .env("HOME", &home)
        .env("XDG_CONFIG_HOME", home.join(".config"))
        .args([
            "writing",
            "sync",
            "status",
            "paper",
            "--vault",
            vault.to_str().unwrap(),
            "--json",
        ])
        .assert()
        .code(4)
        .stderr(predicate::str::contains("\"code\":\"ambiguous\""));

    // Legacy folder without manifest fails clearly.
    agentero()
        .env("HOME", &home)
        .env("XDG_CONFIG_HOME", home.join(".config"))
        .args([
            "writing",
            "sync",
            "connect",
            "thesis/legacy",
            "https://github.com/ada/legacy",
            "--vault",
            vault.to_str().unwrap(),
            "--json",
        ])
        .assert()
        .code(1)
        .stderr(predicate::str::contains(
            "\"code\":\"writing_project_manifest_missing\"",
        ));

    // Reject non-GitHub remote and non-preset interval.
    agentero()
        .env("HOME", &home)
        .env("XDG_CONFIG_HOME", home.join(".config"))
        .args([
            "writing",
            "sync",
            "connect",
            "thesis/a/paper",
            "https://gitlab.com/ada/paper",
            "--vault",
            vault.to_str().unwrap(),
            "--json",
        ])
        .assert()
        .code(1)
        .stderr(predicate::str::contains(
            "\"code\":\"writing_sync_invalid\"",
        ));

    agentero()
        .env("HOME", &home)
        .env("XDG_CONFIG_HOME", home.join(".config"))
        .args([
            "writing",
            "sync",
            "connect",
            "thesis/a/paper",
            "https://github.com/ada/paper",
            "--mode",
            "interval",
            "--interval",
            "10",
            "--vault",
            vault.to_str().unwrap(),
            "--json",
        ])
        .assert()
        .code(1)
        .stderr(predicate::str::contains(
            "\"code\":\"writing_sync_invalid\"",
        ));

    // Repair a malformed githubSync entry via connect.
    let broken_path = vault.join("thesis/a/paper/agentero.project.json");
    let mut broken: Value = serde_json::from_slice(&fs::read(&broken_path).unwrap()).unwrap();
    broken["githubSync"] = serde_json::json!({ "remote": "bad", "branch": "main" });
    fs::write(&broken_path, serde_json::to_string_pretty(&broken).unwrap()).unwrap();

    agentero()
        .env("HOME", &home)
        .env("XDG_CONFIG_HOME", home.join(".config"))
        .args([
            "writing",
            "sync",
            "connect",
            "thesis/a/paper",
            "github.com/ada/fixed",
            "--vault",
            vault.to_str().unwrap(),
            "--json",
        ])
        .assert()
        .success()
        .stdout(predicate::str::contains(
            "\"remote\":\"https://github.com/ada/fixed.git\"",
        ));
}
