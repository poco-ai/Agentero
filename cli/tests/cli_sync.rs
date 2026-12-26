//! Offline integration tests for `agentero sync` (no network): config
//! resolution, unconfigured errors and the secret-channel guard. The engine
//! itself (merge / conflicts / resume) is covered by the in-memory-store
//! tests in `agentero-core::features::sync`.

use assert_cmd::cargo::cargo_bin_cmd;
use predicates::prelude::*;
use std::fs;
use std::path::Path;
use tempfile::tempdir;

fn agentero() -> assert_cmd::Command {
    cargo_bin_cmd!("agentero-cli")
}

fn create_vault(dir: &Path) {
    let home = dir.parent().unwrap_or(dir).join(".test-home");
    fs::create_dir_all(&home).unwrap();
    agentero()
        .env("HOME", &home)
        .env("XDG_CONFIG_HOME", home.join(".config"))
        .args(["vault", "create", dir.to_str().unwrap(), "--json"])
        .assert()
        .success()
        .stdout(predicate::str::contains("\"outcome\":\"created\""));
}

#[test]
fn sync_status_reports_unconfigured_vault() {
    let tmp = tempdir().unwrap();
    let vault = tmp.path().join("vault");
    create_vault(&vault);

    agentero()
        .env("HOME", tmp.path().join(".test-home"))
        .env("XDG_CONFIG_HOME", tmp.path().join(".test-home/.config"))
        .args([
            "sync",
            "status",
            "--vault",
            vault.to_str().unwrap(),
            "--json",
        ])
        .assert()
        .code(0)
        .stdout(predicate::str::contains("\"backend\":null"))
        .stdout(predicate::str::contains("\"last_run\":null"));
}

#[test]
fn sync_now_without_binding_fails_with_stable_code() {
    let tmp = tempdir().unwrap();
    let vault = tmp.path().join("vault");
    create_vault(&vault);

    agentero()
        .env("HOME", tmp.path().join(".test-home"))
        .env("XDG_CONFIG_HOME", tmp.path().join(".test-home/.config"))
        .args(["sync", "run", "--vault", vault.to_str().unwrap(), "--json"])
        .assert()
        .code(1)
        .stderr(predicate::str::contains("\"code\":\"sync_not_configured\""));
}

#[test]
fn sync_configure_never_prompts_or_leaks_secret_guidance_in_json_mode() {
    let tmp = tempdir().unwrap();
    let vault = tmp.path().join("vault");
    create_vault(&vault);

    // Non-TTY + no env secrets: must fail (not hang on a prompt) and point
    // at the secret channels instead of argv.
    agentero()
        .env("HOME", tmp.path().join(".test-home"))
        .env("XDG_CONFIG_HOME", tmp.path().join(".test-home/.config"))
        .args([
            "sync",
            "connect",
            "s3",
            "--vault",
            vault.to_str().unwrap(),
            "--endpoint",
            "https://example.r2.cloudflarestorage.com",
            "--bucket",
            "b",
            "--json",
        ])
        .assert()
        .code(1)
        .stderr(predicate::str::contains("\"code\":\"sync_config_invalid\""))
        .stderr(predicate::str::contains("--credentials-input"));
}

#[test]
fn sync_configure_rejects_plain_http_endpoint_via_stdin() {
    let tmp = tempdir().unwrap();
    let vault = tmp.path().join("vault");
    create_vault(&vault);

    let cfg = r#"{
        "backend": "s3",
        "endpoint": "http://minio.example.com",
        "bucket": "b",
        "access_key": "a",
        "secret_key": "s"
    }"#;
    let mut cmd = agentero();
    cmd.env("HOME", tmp.path().join(".test-home"))
        .env("XDG_CONFIG_HOME", tmp.path().join(".test-home/.config"))
        .args([
            "sync",
            "connect",
            "s3",
            "--vault",
            vault.to_str().unwrap(),
            "--endpoint",
            "http://minio.example.com",
            "--bucket",
            "b",
            "--credentials-input",
            "-",
            "--json",
        ])
        .write_stdin(cfg)
        .assert()
        .code(1)
        .stderr(predicate::str::contains("must use https"));
}

fn git_available() -> bool {
    std::process::Command::new("git")
        .arg("--version")
        .output()
        .map(|out| out.status.success())
        .unwrap_or(false)
}

#[test]
fn sync_configure_git_pushes_to_a_local_bare_remote() {
    if !git_available() {
        return;
    }
    let tmp = tempdir().unwrap();
    let vault = tmp.path().join("vault");
    create_vault(&vault);
    let home = tmp.path().join(".test-home");
    let remote = tmp.path().join("remote.git");
    let init = std::process::Command::new("git")
        .args(["init", "--bare"])
        .arg(&remote)
        .output()
        .unwrap();
    assert!(init.status.success());

    fs::write(vault.join("note.md"), "# hi\n").unwrap();

    agentero()
        .env("HOME", &home)
        .env("XDG_CONFIG_HOME", home.join(".config"))
        .args([
            "sync",
            "connect",
            "git",
            "--vault",
            vault.to_str().unwrap(),
            remote.to_str().unwrap(),
            "--branch",
            "main",
            "--json",
        ])
        .assert()
        .success()
        .stdout(predicate::str::contains("\"backend\":\"git\""))
        .stdout(predicate::str::contains("\"location\":"));

    agentero()
        .env("HOME", &home)
        .env("XDG_CONFIG_HOME", home.join(".config"))
        .args(["sync", "run", "--vault", vault.to_str().unwrap(), "--json"])
        .assert()
        .success()
        .stdout(predicate::str::contains("\"uploaded\":"));

    let tree = std::process::Command::new("git")
        .args([
            "--git-dir",
            remote.to_str().unwrap(),
            "ls-tree",
            "-r",
            "--name-only",
            "main",
        ])
        .output()
        .unwrap();
    assert!(tree.status.success());
    let tree = String::from_utf8_lossy(&tree.stdout);
    assert!(tree.contains("note.md"), "{tree}");
    assert!(!tree.contains(".agentero"), "{tree}");
}

#[test]
fn sync_test_and_disconnect_without_binding_fail_fast() {
    let tmp = tempdir().unwrap();
    let vault = tmp.path().join("vault");
    create_vault(&vault);

    for sub in ["test", "disconnect"] {
        agentero()
            .env("HOME", tmp.path().join(".test-home"))
            .env("XDG_CONFIG_HOME", tmp.path().join(".test-home/.config"))
            .args(["sync", sub, "--vault", vault.to_str().unwrap(), "--json"])
            .assert()
            .code(1)
            .stderr(predicate::str::contains("\"code\":\"sync_not_configured\""));
    }
}

/// Minimal loopback S3 stub supporting ListObjectsV2 and conditional-write probe
/// (`PUT` / `GET` / `DELETE`), recording every incoming `User-Agent` header.
fn spawn_loopback_s3_stub(
    expected_requests: usize,
) -> (String, std::thread::JoinHandle<Vec<Option<String>>>) {
    use std::collections::HashMap;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::time::Duration;

    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let handle = std::thread::spawn(move || {
        let mut objects: HashMap<String, (Vec<u8>, String)> = HashMap::new();
        let mut rev = 0usize;
        let mut recorded_uas = Vec::new();

        for _ in 0..expected_requests {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut raw = Vec::new();
            let mut buf = [0u8; 8192];
            let header_end = loop {
                let n = stream.read(&mut buf).unwrap();
                assert!(n > 0, "unexpected EOF before headers");
                raw.extend_from_slice(&buf[..n]);
                if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                    break pos + 4;
                }
            };
            let head_str = String::from_utf8_lossy(&raw[..header_end]).into_owned();
            let mut lines = head_str.lines();
            let req_line = lines.next().unwrap_or("");
            let mut parts = req_line.split_whitespace();
            let method = parts.next().unwrap_or("");
            let target = parts.next().unwrap_or("");
            let path = target.split('?').next().unwrap_or("");

            let mut content_len = 0usize;
            let mut if_match: Option<String> = None;
            let mut if_none_match = false;
            let mut ua: Option<String> = None;
            for line in lines {
                if let Some((name, val)) = line.split_once(':') {
                    let val = val.trim();
                    if name.eq_ignore_ascii_case("content-length") {
                        content_len = val.parse().unwrap_or(0);
                    } else if name.eq_ignore_ascii_case("if-match") {
                        if_match = Some(val.to_string());
                    } else if name.eq_ignore_ascii_case("if-none-match") && val == "*" {
                        if_none_match = true;
                    } else if name.eq_ignore_ascii_case("user-agent") {
                        ua = Some(val.to_string());
                    }
                }
            }
            while raw.len() < header_end + content_len {
                let n = stream.read(&mut buf).unwrap();
                if n == 0 {
                    break;
                }
                raw.extend_from_slice(&buf[..n]);
            }
            let body = raw[header_end..header_end + content_len].to_vec();
            recorded_uas.push(ua);

            let resp = match method {
                "GET" if target.contains("list-type=2") => {
                    let xml = "<?xml version=\"1.0\"?><ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>";
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/xml\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{xml}",
                        xml.len()
                    )
                    .into_bytes()
                }
                "GET" => match objects.get(path) {
                    Some((bytes, etag)) => {
                        let mut r = format!(
                            "HTTP/1.1 200 OK\r\nETag: {etag}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            bytes.len()
                        )
                        .into_bytes();
                        r.extend_from_slice(bytes);
                        r
                    }
                    None => b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_vec(),
                },
                "PUT" => {
                    let current = objects.get(path).map(|(_, tag)| tag.as_str());
                    let failed = (if_none_match && current.is_some())
                        || if_match.as_deref().is_some_and(|want| current != Some(want));
                    if failed {
                        b"HTTP/1.1 412 Precondition Failed\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_vec()
                    } else {
                        rev += 1;
                        let etag = format!("\"e{rev}\"");
                        objects.insert(path.to_string(), (body, etag.clone()));
                        format!(
                            "HTTP/1.1 200 OK\r\nETag: {etag}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                        )
                        .into_bytes()
                    }
                }
                "DELETE" => {
                    objects.remove(path);
                    b"HTTP/1.1 204 No Content\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                        .to_vec()
                }
                _ => b"HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_vec(),
            };
            stream.write_all(&resp).unwrap();
            stream.flush().unwrap();
        }
        recorded_uas
    });
    (format!("{}://{addr}", "http"), handle)
}

#[test]
fn sync_connect_s3_honors_and_reports_custom_user_agent() {
    let tmp = tempdir().unwrap();
    let vault = tmp.path().join("vault");
    create_vault(&vault);
    let home = tmp.path().join(".test-home");
    let creds = r#"{"access_key":"ak","secret_key":"sk"}"#;

    // Invalid User-Agent (contains control char) fails validation before network IO.
    agentero()
        .env("HOME", &home)
        .env("XDG_CONFIG_HOME", home.join(".config"))
        .args([
            "sync",
            "connect",
            "s3",
            "--vault",
            vault.to_str().unwrap(),
            "--endpoint",
            "http://127.0.0.1:9000",
            "--bucket",
            "b",
            "--user-agent",
            "rclone/v1.70.0\nX-Injected: 1",
            "--credentials-input",
            "-",
            "--json",
        ])
        .write_stdin(creds)
        .assert()
        .code(1)
        .stderr(predicate::str::contains("\"code\":\"sync_config_invalid\""))
        .stderr(predicate::str::contains("User-Agent"));

    // test_connection performs 6 S3 requests:
    // 1 LIST (ensure_root) + PUT + GET + PUT(match) + PUT(stale->412) + DELETE.
    let (endpoint, server) = spawn_loopback_s3_stub(12);

    agentero()
        .env("HOME", &home)
        .env("XDG_CONFIG_HOME", home.join(".config"))
        .args([
            "sync",
            "connect",
            "s3",
            "--vault",
            vault.to_str().unwrap(),
            "--endpoint",
            &endpoint,
            "--bucket",
            "b",
            "--user-agent",
            "  rclone/v1.70.0  ",
            "--credentials-input",
            "-",
            "--json",
        ])
        .write_stdin(creds)
        .assert()
        .success()
        .stdout(predicate::str::contains("\"backend\":\"s3\""))
        .stdout(predicate::str::contains(
            "\"user_agent\":\"rclone/v1.70.0\"",
        ));

    agentero()
        .env("HOME", &home)
        .env("XDG_CONFIG_HOME", home.join(".config"))
        .args([
            "sync",
            "status",
            "--vault",
            vault.to_str().unwrap(),
            "--text",
        ])
        .assert()
        .success()
        .stdout(predicate::str::contains("rclone/v1.70.0"));

    // Clearing --user-agent "" on the existing S3 bucket reuses the saved endpoint/secrets
    // and omits the User-Agent header again.
    agentero()
        .env("HOME", &home)
        .env("XDG_CONFIG_HOME", home.join(".config"))
        .args([
            "sync",
            "connect",
            "s3",
            "--vault",
            vault.to_str().unwrap(),
            "--bucket",
            "b",
            "--user-agent",
            "   ",
            "--json",
        ])
        .assert()
        .success()
        .stdout(predicate::str::contains("\"user_agent\"").not());

    let uas = server.join().unwrap();
    assert_eq!(uas.len(), 12);
    assert!(uas[..6]
        .iter()
        .all(|ua| ua.as_deref() == Some("rclone/v1.70.0")));
    assert!(uas[6..].iter().all(Option::is_none));
}

#[test]
fn sync_connect_s3_rejects_min_request_interval_ms_above_limit() {
    let tmp = tempdir().unwrap();
    let vault = tmp.path().join("vault");
    create_vault(&vault);

    agentero()
        .env("HOME", tmp.path().join(".test-home"))
        .env("XDG_CONFIG_HOME", tmp.path().join(".test-home/.config"))
        .args([
            "sync",
            "connect",
            "s3",
            "--vault",
            vault.to_str().unwrap(),
            "--endpoint",
            "https://example.r2.cloudflarestorage.com",
            "--bucket",
            "b",
            "--min-request-interval-ms",
            "60001",
            "--json",
        ])
        .assert()
        .failure();
}

#[test]
fn sync_connect_s3_sets_updates_and_clears_min_request_interval_ms_and_surfaces_in_status() {
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    };

    // Minimal loopback S3 mock that handles ListObjectsV2, PUT, GET, DELETE for test_connection.
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let stop = Arc::new(AtomicBool::new(false));
    let stop_srv = stop.clone();
    let server = std::thread::spawn(move || {
        listener.set_nonblocking(true).unwrap();
        let mut objects: std::collections::HashMap<String, (Vec<u8>, String)> =
            std::collections::HashMap::new();
        let mut rev = 0usize;
        while !stop_srv.load(Ordering::SeqCst) {
            let Ok((mut stream, _)) = listener.accept() else {
                std::thread::sleep(std::time::Duration::from_millis(5));
                continue;
            };
            stream.set_nonblocking(false).unwrap();
            stream
                .set_read_timeout(Some(std::time::Duration::from_secs(5)))
                .unwrap();
            let mut raw = Vec::new();
            let mut buf = [0u8; 8192];
            let header_end = loop {
                let n = stream.read(&mut buf).unwrap_or(0);
                if n == 0 {
                    break 0;
                }
                raw.extend_from_slice(&buf[..n]);
                if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                    break pos + 4;
                }
            };
            if header_end == 0 {
                continue;
            }
            let head = String::from_utf8_lossy(&raw[..header_end]).into_owned();
            let mut lines = head.lines();
            let first = lines.next().unwrap_or("");
            let mut parts = first.split_whitespace();
            let method = parts.next().unwrap_or("");
            let target = parts.next().unwrap_or("");
            let (path, query) = target.split_once('?').unwrap_or((target, ""));
            let mut headers = std::collections::HashMap::new();
            for line in lines {
                if let Some((k, v)) = line.split_once(':') {
                    headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
                }
            }
            let content_len = headers
                .get("content-length")
                .and_then(|v| v.parse::<usize>().ok())
                .unwrap_or(0);
            while raw.len() < header_end + content_len {
                let n = stream.read(&mut buf).unwrap_or(0);
                if n == 0 {
                    break;
                }
                raw.extend_from_slice(&buf[..n]);
            }
            let body = raw[header_end..header_end + content_len].to_vec();

            let resp: Vec<u8> = match method {
                "GET" if query.contains("list-type=2") => {
                    let xml = b"<?xml version=\"1.0\" encoding=\"UTF-8\"?><ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>";
                    let mut out = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        xml.len()
                    )
                    .into_bytes();
                    out.extend_from_slice(xml);
                    out
                }
                "GET" => match objects.get(path) {
                    Some((data, etag)) => {
                        let mut out = format!(
                            "HTTP/1.1 200 OK\r\nETag: {etag}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            data.len()
                        )
                        .into_bytes();
                        out.extend_from_slice(data);
                        out
                    }
                    None => {
                        b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                            .to_vec()
                    }
                },
                "PUT" => {
                    let existing_etag = objects.get(path).map(|(_, etag)| etag.as_str());
                    let precondition_failed = match (
                        headers.get("if-none-match").map(String::as_str),
                        headers.get("if-match").map(String::as_str),
                    ) {
                        (Some("*"), _) => existing_etag.is_some(),
                        (_, Some(expected)) => existing_etag != Some(expected),
                        _ => false,
                    };
                    if precondition_failed {
                        b"HTTP/1.1 412 Precondition Failed\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                            .to_vec()
                    } else {
                        rev += 1;
                        let etag = format!("\"r{rev}\"");
                        objects.insert(path.to_string(), (body, etag.clone()));
                        format!(
                            "HTTP/1.1 200 OK\r\nETag: {etag}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                        )
                        .into_bytes()
                    }
                }
                "DELETE" => {
                    objects.remove(path);
                    b"HTTP/1.1 204 No Content\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                        .to_vec()
                }
                _ => b"HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    .to_vec(),
            };
            let _ = stream.write_all(&resp);
            let _ = stream.flush();
        }
    });

    let tmp = tempdir().unwrap();
    let vault = tmp.path().join("vault");
    create_vault(&vault);
    let home = tmp.path().join(".test-home");
    let config_home = home.join(".config");
    let endpoint = format!("http://{addr}");
    let creds = r#"{"access_key":"ak","secret_key":"sk"}"#;

    // 1. Initial connect with --min-request-interval-ms 1200.
    agentero()
        .env("HOME", &home)
        .env("XDG_CONFIG_HOME", &config_home)
        .args([
            "sync",
            "connect",
            "s3",
            "--vault",
            vault.to_str().unwrap(),
            "--endpoint",
            &endpoint,
            "--bucket",
            "capsule",
            "--min-request-interval-ms",
            "50",
            "--credentials-input",
            "-",
            "--json",
        ])
        .write_stdin(creds)
        .assert()
        .success()
        .stdout(predicate::str::contains("\"min_request_interval_ms\":50"));

    // 2. Update pacing on existing S3 connection without re-entering endpoint or credentials.
    agentero()
        .env("HOME", &home)
        .env("XDG_CONFIG_HOME", &config_home)
        .args([
            "sync",
            "connect",
            "s3",
            "--vault",
            vault.to_str().unwrap(),
            "--bucket",
            "capsule",
            "--min-request-interval-ms",
            "120",
            "--json",
        ])
        .assert()
        .success()
        .stdout(predicate::str::contains("\"min_request_interval_ms\":120"))
        .stdout(predicate::str::contains(&endpoint));

    // 3. Clear pacing with --min-request-interval-ms 0 without re-entering endpoint or credentials.
    agentero()
        .env("HOME", &home)
        .env("XDG_CONFIG_HOME", &config_home)
        .args([
            "sync",
            "connect",
            "s3",
            "--vault",
            vault.to_str().unwrap(),
            "--bucket",
            "capsule",
            "--min-request-interval-ms",
            "0",
            "--json",
        ])
        .assert()
        .success()
        .stdout(predicate::str::contains("min_request_interval_ms").not());

    // 4. Verify S3 mirror minRequestIntervalMs surfaces in `sync status`.
    let sync_json_path = config_home.join("agentero/sync.json");
    let mut stored: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(&sync_json_path).unwrap()).unwrap();
    let entry = stored["vaults"]
        .as_object_mut()
        .unwrap()
        .values_mut()
        .next()
        .unwrap();
    let primary = entry.clone();
    *entry = serde_json::json!({
        "primary": primary,
        "mirrors": [
            {
                "backend": "s3",
                "endpoint": endpoint,
                "region": "us-east-1",
                "bucket": "mirror-bucket",
                "prefix": "",
                "accessKey": "ak",
                "secretKey": "sk",
                "forcePathStyle": true,
                "minRequestIntervalMs": 1500
            }
        ]
    });
    fs::write(
        &sync_json_path,
        serde_json::to_string_pretty(&stored).unwrap(),
    )
    .unwrap();

    agentero()
        .env("HOME", &home)
        .env("XDG_CONFIG_HOME", &config_home)
        .args([
            "sync",
            "status",
            "--vault",
            vault.to_str().unwrap(),
            "--json",
        ])
        .assert()
        .success()
        .stdout(predicate::str::contains("\"minRequestIntervalMs\":1500"));

    stop.store(true, Ordering::SeqCst);
    let _ = server.join();
}
