use super::sigv4::TestClock;
use super::*;
use crate::features::sync::store::SyncStore;
use chrono::{TimeZone, Utc};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::sync::atomic::{AtomicI64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

#[derive(Debug)]
struct CapturedRequest {
    method: String,
    /// Raw request target (`/bucket/key?query`) as sent on the wire.
    target: String,
    headers: HashMap<String, String>,
    body: Vec<u8>,
    started_at: Instant,
}

fn test_s3_config(
    endpoint: &str,
    user_agent: Option<&str>,
    min_request_interval_ms: Option<u32>,
) -> SyncBackendConfig {
    SyncBackendConfig {
        endpoint: endpoint.to_string(),
        region: "us-east-1".into(),
        bucket: "vault".into(),
        prefix: "p".into(),
        access_key: "test-ak".into(),
        secret_key: "test-sk".into(),
        force_path_style: true,
        user_agent: user_agent.map(str::to_owned),
        min_request_interval_ms,
        ..SyncBackendConfig::default()
    }
}

/// Serve one HTTP/1.1 request on loopback and return the raw request header block.
fn serve_s3_once(response: &'static [u8]) -> (String, std::thread::JoinHandle<String>) {
    use std::io::{Read, Write};
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let handle = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        stream
            .set_read_timeout(Some(std::time::Duration::from_secs(5)))
            .unwrap();
        let mut request = Vec::new();
        let mut buf = [0u8; 8192];
        let header_end = loop {
            let n = stream.read(&mut buf).unwrap();
            assert!(n > 0, "client closed before request headers");
            request.extend_from_slice(&buf[..n]);
            if let Some(pos) = request.windows(4).position(|w| w == b"\r\n\r\n") {
                break pos + 4;
            }
        };
        stream.write_all(response).unwrap();
        stream.flush().unwrap();
        String::from_utf8_lossy(&request[..header_end]).into_owned()
    });
    (format!("http://{addr}"), handle)
}

#[test]
fn s3_client_new_rejects_invalid_user_agent() {
    for bad in [
        "rclone/v1.70.0\r\nX-Injected: 1",
        "rclone/v1.70.0\n",
        "\r\n",
        "bad\0ua",
        "bad\x7fua",
    ] {
        let cfg = test_s3_config("http://127.0.0.1:9000", Some(bad), None);
        let err = S3Client::new(&cfg)
            .err()
            .expect("invalid UA must be rejected")
            .to_string();
        assert!(
            err.contains("User-Agent"),
            "expected User-Agent error for {bad:?}, got {err}"
        );
    }
    assert!(S3Client::new(&test_s3_config("http://127.0.0.1:9000", Some("   "), None)).is_ok());
}

#[tokio::test]
async fn s3_client_sends_custom_user_agent_and_keeps_sigv4_unsigned_headers_clean() {
    let body = "<?xml version=\"1.0\"?><ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>";
    let ok_resp: &'static [u8] = Box::leak(
        format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/xml\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
        .into_bytes()
        .into_boxed_slice(),
    );

    // 1. Configured User-Agent (with surrounding whitespace) is trimmed and sent,
    //    and is NOT added to SigV4 SignedHeaders.
    let (endpoint, server) = serve_s3_once(ok_resp);
    let cfg = test_s3_config(&endpoint, Some("  rclone/v1.70.0  "), None);
    let client = S3Client::new(&cfg).unwrap();
    client.ensure_root().await.unwrap();
    let raw_headers = server.join().unwrap();
    let lower = raw_headers.to_ascii_lowercase();
    assert!(
        lower
            .lines()
            .any(|line| line == "user-agent: rclone/v1.70.0"),
        "expected exact User-Agent header, got:\n{raw_headers}"
    );
    let auth_line = lower
        .lines()
        .find(|line| line.starts_with("authorization:"))
        .expect("missing SigV4 authorization header");
    assert!(
        !auth_line.contains("user-agent"),
        "User-Agent must not appear in SigV4 SignedHeaders: {auth_line}"
    );

    // 2. Mirror store path (`SyncStore::new` used by `publish_mirror` / `test_mirror_connection`)
    //    also honors `user_agent`.
    let (mirror_endpoint, mirror_server) = serve_s3_once(ok_resp);
    let mirror_cfg = test_s3_config(&mirror_endpoint, Some("rclone/v1.70.0"), None).normalized();
    let mirror_store =
        crate::features::sync::store::SyncStore::new(&mirror_cfg, Path::new(".")).unwrap();
    mirror_store.ensure_root().await.unwrap();
    let mirror_headers = mirror_server.join().unwrap().to_ascii_lowercase();
    assert!(
        mirror_headers
            .lines()
            .any(|line| line == "user-agent: rclone/v1.70.0"),
        "mirror S3 SyncStore must send custom User-Agent:\n{mirror_headers}"
    );

    // 3. Omitted or whitespace-only User-Agent preserves default behavior (no forced UA header).
    for unset in [None, Some("   \t ")] {
        let (endpoint, server) = serve_s3_once(ok_resp);
        let client = S3Client::new(&test_s3_config(&endpoint, unset, None)).unwrap();
        client.ensure_root().await.unwrap();
        let raw_headers = server.join().unwrap();
        let lower = raw_headers.to_ascii_lowercase();
        assert!(
            !lower.lines().any(|line| line.starts_with("user-agent:")),
            "expected no User-Agent header when unset ({unset:?}), got:\n{raw_headers}"
        );
    }
}

fn stepping_clock() -> TestClock {
    let step = AtomicI64::new(0);
    Arc::new(move || {
        let offset = step.fetch_add(10, Ordering::SeqCst);
        Utc.timestamp_opt(1_760_000_000 + offset, 0).unwrap()
    })
}

fn read_http_request(stream: &mut std::net::TcpStream) -> CapturedRequest {
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    let mut raw = Vec::new();
    let mut buf = [0u8; 16 * 1024];
    let mut started_at = None;
    let header_end = loop {
        let n = stream.read(&mut buf).unwrap();
        assert!(n > 0, "unexpected EOF before request headers");
        if started_at.is_none() {
            started_at = Some(Instant::now());
        }
        raw.extend_from_slice(&buf[..n]);
        if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos + 4;
        }
    };
    let head = String::from_utf8_lossy(&raw[..header_end]).into_owned();
    let mut lines = head.lines();
    let first = lines.next().unwrap_or("");
    let mut parts = first.split_whitespace();
    let method = parts.next().unwrap_or("").to_string();
    let target = parts.next().unwrap_or("").to_string();
    let mut headers = HashMap::new();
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
        let n = stream.read(&mut buf).unwrap();
        assert!(n > 0, "unexpected EOF before request body");
        raw.extend_from_slice(&buf[..n]);
    }
    CapturedRequest {
        method,
        target,
        headers,
        body: raw[header_end..header_end + content_len].to_vec(),
        started_at: started_at.unwrap_or_else(Instant::now),
    }
}

fn spawn_scripted_server(
    responses: Vec<Vec<u8>>,
) -> (
    String,
    Arc<AtomicUsize>,
    std::thread::JoinHandle<Vec<CapturedRequest>>,
) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let accepted = Arc::new(AtomicUsize::new(0));
    let accepted_clone = accepted.clone();
    let handle = std::thread::spawn(move || {
        let mut captured = Vec::with_capacity(responses.len());
        for resp in responses {
            let (mut stream, _) = listener.accept().unwrap();
            accepted_clone.fetch_add(1, Ordering::SeqCst);
            let req = read_http_request(&mut stream);
            captured.push(req);
            stream.write_all(&resp).unwrap();
            stream.flush().unwrap();
        }
        captured
    });
    (format!("http://{addr}"), accepted, handle)
}

#[tokio::test]
async fn send_retries_429_and_503_with_fresh_sigv4_and_never_retries_other_4xx() {
    let responses = vec![
        b"HTTP/1.1 429 Too Many Requests\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            .to_vec(),
        b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            .to_vec(),
        b"HTTP/1.1 200 OK\r\nETag: \"v1\"\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok"
            .to_vec(),
        // Non-rate-limit 4xx responses must NEVER be retried:
        b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_vec(),
        b"HTTP/1.1 412 Precondition Failed\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            .to_vec(),
        b"HTTP/1.1 403 Forbidden\r\nContent-Length: 12\r\nConnection: close\r\n\r\nAccessDenied"
            .to_vec(),
    ];
    let (endpoint, accepted, server) = spawn_scripted_server(responses);
    let cfg = test_s3_config(&endpoint, None, None);
    let client = S3Client::new(&cfg)
        .unwrap()
        .with_backoff_delays([Duration::from_millis(10), Duration::from_millis(20)])
        .with_test_clock(stepping_clock());

    let got = client.get("HEAD").await.unwrap();
    assert_eq!(got, Some((b"ok".to_vec(), "\"v1\"".to_string())));
    assert_eq!(accepted.load(Ordering::SeqCst), 3);

    // 404 -> None in 1 request (no retry).
    assert_eq!(client.get("missing").await.unwrap(), None);
    assert_eq!(accepted.load(Ordering::SeqCst), 4);

    // 412 -> PreconditionFailed in 1 request (no retry).
    assert_eq!(
        client
            .put("HEAD", b"{}".to_vec(), PutCondition::IfNoneMatch)
            .await
            .unwrap(),
        PutOutcome::PreconditionFailed
    );
    assert_eq!(accepted.load(Ordering::SeqCst), 5);

    // 403 -> immediate error in 1 request (no retry).
    let err = client.get("forbidden").await.unwrap_err().to_string();
    assert!(err.contains("403"), "expected 403 error, got {err}");
    assert_eq!(accepted.load(Ordering::SeqCst), 6);

    let captured = server.join().unwrap();
    assert_eq!(captured.len(), 6);
    // Every retry attempt must re-sign with a fresh x-amz-date and signature.
    let d0 = &captured[0].headers["x-amz-date"];
    let d1 = &captured[1].headers["x-amz-date"];
    let d2 = &captured[2].headers["x-amz-date"];
    assert_ne!(d0, d1);
    assert_ne!(d1, d2);
    assert_ne!(
        captured[0].headers["authorization"],
        captured[1].headers["authorization"]
    );
    assert_ne!(
        captured[1].headers["authorization"],
        captured[2].headers["authorization"]
    );
}

#[tokio::test]
async fn send_honors_retry_after_header_when_larger_than_default_backoff() {
    let responses = vec![
        b"HTTP/1.1 429 Too Many Requests\r\nRetry-After: 1\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            .to_vec(),
        b"HTTP/1.1 200 OK\r\nETag: \"ok\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            .to_vec(),
    ];
    let (endpoint, _, server) = spawn_scripted_server(responses);
    let cfg = test_s3_config(&endpoint, None, None);
    let client = S3Client::new(&cfg)
        .unwrap()
        .with_backoff_delays([Duration::from_millis(10), Duration::from_millis(20)]);

    let started = Instant::now();
    let outcome = client
        .put("vault.json", b"{}".to_vec(), PutCondition::IfNoneMatch)
        .await
        .unwrap();
    let elapsed = started.elapsed();
    assert_eq!(outcome, PutOutcome::Ok);
    assert!(
        elapsed >= Duration::from_millis(900),
        "expected Retry-After: 1s to override 10ms test backoff, got {elapsed:?}"
    );
    server.join().unwrap();
}

#[tokio::test]
async fn put_file_with_progress_retries_429_and_503_restreaming_body_and_resigning() {
    let responses = vec![
        b"HTTP/1.1 429 Too Many Requests\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            .to_vec(),
        b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            .to_vec(),
        b"HTTP/1.1 200 OK\r\nETag: \"blob1\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            .to_vec(),
    ];
    let (endpoint, _, server) = spawn_scripted_server(responses);
    let cfg = test_s3_config(&endpoint, None, None);
    let client = S3Client::new(&cfg)
        .unwrap()
        .with_backoff_delays([Duration::from_millis(10), Duration::from_millis(20)])
        .with_test_clock(stepping_clock());

    let tmp = tempfile::NamedTempFile::new().unwrap();
    let payload: Vec<u8> = (0..180_000).map(|i| (i % 251) as u8).collect();
    std::fs::write(tmp.path(), &payload).unwrap();
    let digest = hex::encode(Sha256::digest(&payload));

    let samples = Mutex::new(Vec::<(u64, Option<u64>)>::new());
    let outcome = client
        .put_file_with_progress(
            "blobs/aa/test",
            tmp.path(),
            payload.len() as u64,
            Some(&digest),
            PutCondition::IfNoneMatch,
            &|done, total| samples.lock().unwrap().push((done, total)),
        )
        .await
        .unwrap();
    assert_eq!(outcome, PutOutcome::Ok);

    let captured = server.join().unwrap();
    assert_eq!(captured.len(), 3);
    for (idx, req) in captured.iter().enumerate() {
        assert_eq!(req.method, "PUT");
        assert_eq!(
            req.body, payload,
            "attempt {idx} must stream full file body"
        );
        assert_eq!(req.headers["x-amz-content-sha256"], digest);
        assert_eq!(req.headers["if-none-match"], "*");
    }
    assert_ne!(
        captured[0].headers["x-amz-date"],
        captured[1].headers["x-amz-date"]
    );
    assert_ne!(
        captured[1].headers["x-amz-date"],
        captured[2].headers["x-amz-date"]
    );
    assert_ne!(
        captured[0].headers["authorization"],
        captured[1].headers["authorization"]
    );

    let samples = samples.lock().unwrap();
    let resets = samples
        .iter()
        .filter(|&&(done, total)| done == 0 && total == Some(payload.len() as u64))
        .count();
    assert!(
        resets >= 2,
        "expected progress reset to 0 before each of the 2 retries, got {samples:?}"
    );
    assert_eq!(
        samples.last().copied(),
        Some((payload.len() as u64, Some(payload.len() as u64)))
    );
}

#[tokio::test]
async fn circuit_breaker_trips_on_sustained_429_and_short_circuits_subsequent_requests() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let hits = Arc::new(AtomicUsize::new(0));
    let hits_server = hits.clone();
    let server = std::thread::spawn(move || {
        // Expect exactly 3 attempts; keep listener alive briefly during assertions
        // so any unintended 4th connection would be counted.
        for _ in 0..3 {
            let (mut stream, _) = listener.accept().unwrap();
            let _ = read_http_request(&mut stream);
            hits_server.fetch_add(1, Ordering::SeqCst);
            stream
                .write_all(
                    b"HTTP/1.1 429 Too Many Requests\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                )
                .unwrap();
            stream.flush().unwrap();
        }
        listener.set_nonblocking(true).unwrap();
        std::thread::sleep(Duration::from_millis(40));
        if listener.accept().is_ok() {
            hits_server.fetch_add(1, Ordering::SeqCst);
        }
    });

    let cfg = test_s3_config(&format!("http://{addr}"), None, None);
    let client = S3Client::new(&cfg)
        .unwrap()
        .with_backoff_delays([Duration::from_millis(10), Duration::from_millis(15)]);

    let err = client
        .put(
            "blobs/01/first",
            b"data".to_vec(),
            PutCondition::IfNoneMatch,
        )
        .await
        .unwrap_err()
        .to_string();
    assert!(err.contains("429"), "expected 429 in message, got {err}");
    assert!(
        err.contains("preserved") && err.contains("resume"),
        "expected resume guidance in message, got {err}"
    );
    assert_eq!(hits.load(Ordering::SeqCst), 3);

    // Subsequent buffered and streamed requests abort immediately without hitting the server.
    let err2 = client.get("HEAD").await.unwrap_err().to_string();
    assert!(err2.contains("429"));

    let tmp = tempfile::NamedTempFile::new().unwrap();
    std::fs::write(tmp.path(), b"hello").unwrap();
    let err3 = client
        .put_file_with_progress(
            "blobs/02/second",
            tmp.path(),
            5,
            None,
            PutCondition::IfNoneMatch,
            &|_, _| {},
        )
        .await
        .unwrap_err()
        .to_string();
    assert!(err3.contains("429"));

    server.join().unwrap();
    assert_eq!(
        hits.load(Ordering::SeqCst),
        3,
        "circuit breaker must prevent any network request after tripping"
    );
}

#[tokio::test]
async fn shared_cooldown_pauses_concurrent_callers_when_any_request_gets_429() {
    let responses = vec![
        b"HTTP/1.1 429 Too Many Requests\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            .to_vec(),
        b"HTTP/1.1 200 OK\r\nETag: \"1\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            .to_vec(),
        b"HTTP/1.1 200 OK\r\nETag: \"2\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            .to_vec(),
    ];
    let (endpoint, _, server) = spawn_scripted_server(responses);
    let cfg = test_s3_config(&endpoint, None, None);
    let client = Arc::new(
        S3Client::new(&cfg)
            .unwrap()
            .with_backoff_delays([Duration::from_millis(200), Duration::from_millis(400)]),
    );

    let c1 = client.clone();
    let t1 = tokio::spawn(async move {
        c1.put("blobs/aa/1", b"one".to_vec(), PutCondition::IfNoneMatch)
            .await
            .unwrap()
    });
    // Wait deterministically for t1 to receive the 429 and install the shared
    // cooldown instead of racing a fixed sleep against runner scheduling.
    let wait_started = Instant::now();
    let cooldown_deadline = loop {
        if let Some(deadline) = client.cooldown_until() {
            break deadline;
        }
        assert!(
            wait_started.elapsed() < Duration::from_secs(5),
            "timed out waiting for t1 to install shared cooldown"
        );
        tokio::time::sleep(Duration::from_millis(2)).await;
    };

    let c2 = client.clone();
    let t2 = tokio::spawn(async move {
        let outcome = c2
            .put("blobs/bb/2", b"two".to_vec(), PutCondition::IfNoneMatch)
            .await
            .unwrap();
        (outcome, Instant::now())
    });

    let (o1, o2) = tokio::join!(t1, t2);
    assert_eq!(o1.unwrap(), PutOutcome::Ok);
    let (o2_outcome, t2_finished_at) = o2.unwrap();
    assert_eq!(o2_outcome, PutOutcome::Ok);
    assert!(
        t2_finished_at + Duration::from_millis(15) >= cooldown_deadline,
        "second caller should pause until the shared cooldown expires instead of hammering immediately"
    );

    let captured = server.join().unwrap();
    assert_eq!(captured.len(), 3);
    for (idx, req) in captured.iter().enumerate().skip(1) {
        let gap = req.started_at.duration_since(captured[0].started_at);
        assert!(
            gap >= Duration::from_millis(160),
            "expected request #{idx} to wait >=160ms for shared cooldown after 429, got {gap:?}"
        );
    }
}

#[tokio::test]
async fn concurrent_unpaced_429_wave_shares_one_cooldown_without_tripping_breaker() {
    // 4 concurrent unpaced PUTs (no `min_request_interval_ms`) all rejected
    // with 429 on attempt 0: only the first failure counts toward the
    // breaker, sibling failures from the same wave join the shared cooldown,
    // everyone waits one cooldown together, and attempt 1 succeeds — the
    // breaker must not trip on a single initial burst.
    let responses = vec![
        b"HTTP/1.1 429 Too Many Requests\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            .to_vec(),
        b"HTTP/1.1 429 Too Many Requests\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            .to_vec(),
        b"HTTP/1.1 429 Too Many Requests\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            .to_vec(),
        b"HTTP/1.1 429 Too Many Requests\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            .to_vec(),
        b"HTTP/1.1 200 OK\r\nETag: \"ok\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            .to_vec(),
        b"HTTP/1.1 200 OK\r\nETag: \"ok\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            .to_vec(),
        b"HTTP/1.1 200 OK\r\nETag: \"ok\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            .to_vec(),
        b"HTTP/1.1 200 OK\r\nETag: \"ok\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            .to_vec(),
    ];
    let (endpoint, accepted, server) = spawn_scripted_server(responses);
    let cfg = test_s3_config(&endpoint, None, None);
    let client = Arc::new(
        S3Client::new(&cfg)
            .unwrap()
            .with_backoff_delays([Duration::from_millis(150), Duration::from_millis(300)]),
    );

    let mut tasks = Vec::new();
    for i in 0..4 {
        let client = client.clone();
        tasks.push(tokio::spawn(async move {
            client
                .put(
                    &format!("blobs/0{i}/wave"),
                    format!("payload-{i}").into_bytes(),
                    PutCondition::IfNoneMatch,
                )
                .await
        }));
    }
    for task in tasks {
        assert_eq!(task.await.unwrap().unwrap(), PutOutcome::Ok);
    }
    assert_eq!(accepted.load(Ordering::SeqCst), 8);

    let captured = server.join().unwrap();
    assert_eq!(captured.len(), 8);
    // All 4 distinct attempt-0 requests finish before attempt 1 begins.
    let wave0_targets: std::collections::HashSet<&str> = captured[..4]
        .iter()
        .map(|req| req.target.as_str())
        .collect();
    let wave1_targets: std::collections::HashSet<&str> = captured[4..]
        .iter()
        .map(|req| req.target.as_str())
        .collect();
    assert_eq!(wave0_targets.len(), 4);
    assert_eq!(wave1_targets, wave0_targets);
    // Attempt 1 waits for the shared cooldown installed after the first 429.
    let wave_gap = captured[4]
        .started_at
        .duration_since(captured[0].started_at);
    assert!(
        wave_gap >= Duration::from_millis(120),
        "expected the second wave to wait >=120ms for the shared cooldown, got {wave_gap:?}"
    );
}

#[tokio::test]
async fn min_request_interval_ms_enforces_spacing_and_single_concurrency_via_sync_store() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let active = Arc::new(AtomicUsize::new(0));
    let max_active = Arc::new(AtomicUsize::new(0));
    let active_srv = active.clone();
    let max_active_srv = max_active.clone();

    let server = std::thread::spawn(move || {
        let mut starts = Vec::new();
        for _ in 0..4 {
            let (mut stream, _) = listener.accept().unwrap();
            let req = read_http_request(&mut stream);
            let cur = active_srv.fetch_add(1, Ordering::SeqCst) + 1;
            max_active_srv.fetch_max(cur, Ordering::SeqCst);
            starts.push(req.started_at);
            // Hold the request open briefly so unserialized callers would overlap.
            std::thread::sleep(Duration::from_millis(25));
            active_srv.fetch_sub(1, Ordering::SeqCst);
            stream
                .write_all(
                    b"HTTP/1.1 200 OK\r\nETag: \"ok\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                )
                .unwrap();
            stream.flush().unwrap();
        }
        starts
    });

    let cfg = test_s3_config(&format!("http://{addr}"), None, Some(65));
    let tmp_dir = tempfile::tempdir().unwrap();
    // Exercise SyncStore::new (used by both primary sync and S3 mirror backups).
    let store = Arc::new(SyncStore::new(&cfg, tmp_dir.path()).unwrap());

    let file_path = tmp_dir.path().join("blob.bin");
    std::fs::write(&file_path, b"paced-payload").unwrap();

    let mut tasks = Vec::new();
    for i in 0..4 {
        let store = store.clone();
        let path = file_path.clone();
        tasks.push(tokio::spawn(async move {
            store
                .put_file_with_progress(
                    &format!("blobs/0{i}/blob"),
                    &path,
                    13,
                    None,
                    PutCondition::IfNoneMatch,
                    &|_, _| {},
                )
                .await
                .unwrap()
        }));
    }
    for task in tasks {
        assert_eq!(task.await.unwrap(), PutOutcome::Ok);
    }

    let starts = server.join().unwrap();
    assert_eq!(starts.len(), 4);
    assert_eq!(
        max_active.load(Ordering::SeqCst),
        1,
        "paced S3 store must serialize requests to single concurrency"
    );
    for pair in starts.windows(2) {
        let delta = pair[1].duration_since(pair[0]);
        assert!(
            delta >= Duration::from_millis(55),
            "expected consecutive request starts spaced by ~65ms, got {delta:?}"
        );
    }
}

fn http_response(status: &str, headers: &[(&str, &str)], body: &str) -> Vec<u8> {
    let mut head = format!(
        "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n",
        body.len()
    );
    for (name, value) in headers {
        head.push_str(&format!("{name}: {value}\r\n"));
    }
    head.push_str("\r\n");
    let mut out = head.into_bytes();
    out.extend_from_slice(body.as_bytes());
    out
}

fn initiate_ok() -> Vec<u8> {
    http_response(
        "200 OK",
        &[("Content-Type", "application/xml")],
        "<InitiateMultipartUploadResult><UploadId>up-1</UploadId></InitiateMultipartUploadResult>",
    )
}

fn part_ok(etag: &str) -> Vec<u8> {
    http_response("200 OK", &[("ETag", etag)], "")
}

fn complete_ok() -> Vec<u8> {
    http_response(
        "200 OK",
        &[],
        "<CompleteMultipartUploadResult><ETag>\"final-3\"</ETag></CompleteMultipartUploadResult>",
    )
}

/// 18 MiB payload → parts of 8 + 8 + 2 MiB under `PART_SIZE`.
fn large_tmp_file() -> (tempfile::NamedTempFile, Vec<u8>) {
    let payload: Vec<u8> = (0..18 * 1024 * 1024).map(|i| (i % 251) as u8).collect();
    let tmp = tempfile::NamedTempFile::new().unwrap();
    std::fs::write(tmp.path(), &payload).unwrap();
    (tmp, payload)
}

const PART_SIZES: [usize; 3] = [8 * 1024 * 1024, 8 * 1024 * 1024, 2 * 1024 * 1024];

#[tokio::test]
async fn large_blob_uploads_via_multipart_with_uniform_parts_and_signed_queries() {
    let (tmp, payload) = large_tmp_file();
    let len = payload.len() as u64;
    let responses = vec![
        initiate_ok(),
        part_ok("\"p1\""),
        part_ok("\"p2\""),
        part_ok("\"p3\""),
        complete_ok(),
    ];
    let (endpoint, _, server) = spawn_scripted_server(responses);
    let client = S3Client::new(&test_s3_config(&endpoint, None, None)).unwrap();
    let samples = Mutex::new(Vec::<(u64, Option<u64>)>::new());
    let outcome = client
        .put_file_with_progress(
            "blobs/aa/big",
            tmp.path(),
            len,
            None,
            PutCondition::IfNoneMatch,
            &|done, total| samples.lock().unwrap().push((done, total)),
        )
        .await
        .unwrap();
    assert_eq!(outcome, PutOutcome::Ok);

    let captured = server.join().unwrap();
    assert_eq!(captured.len(), 5);
    assert_eq!(captured[0].method, "POST");
    assert!(
        captured[0].target.ends_with("?uploads="),
        "initiate must sign the uploads subresource: {}",
        captured[0].target
    );
    let mut off = 0;
    for (i, size) in PART_SIZES.iter().enumerate() {
        let req = &captured[i + 1];
        assert_eq!(req.method, "PUT");
        assert!(req.target.contains(&format!("partNumber={}", i + 1)));
        assert!(req.target.contains("uploadId=up-1"));
        assert_eq!(req.body, payload[off..off + size], "part {} bytes", i + 1);
        assert_eq!(
            req.headers["x-amz-content-sha256"],
            hex::encode(Sha256::digest(&payload[off..off + size])),
            "each part signs its own payload hash"
        );
        off += size;
    }
    let complete = &captured[4];
    assert_eq!(complete.method, "POST");
    assert!(complete.target.contains("uploadId=up-1"));
    assert_eq!(complete.headers["if-none-match"], "*");
    let xml = String::from_utf8(complete.body.clone()).unwrap();
    assert!(xml.contains("<ETag>&quot;p1&quot;</ETag>"), "got {xml}");
    assert!(xml.contains("<PartNumber>3</PartNumber>"));

    let samples = samples.lock().unwrap();
    assert_eq!(samples.last().copied(), Some((len, Some(len))));
    assert!(
        samples.windows(2).all(|w| w[1].0 >= w[0].0),
        "happy-path progress must be monotonic: {samples:?}"
    );
}

#[tokio::test]
async fn failed_part_retries_in_place_without_resending_other_parts() {
    let (tmp, payload) = large_tmp_file();
    let len = payload.len() as u64;
    let responses = vec![
        initiate_ok(),
        // Part 1: connection dropped before any response byte.
        Vec::new(),
        part_ok("\"p1\""),
        // Part 2: rate limited once, then accepted.
        http_response("429 Too Many Requests", &[], ""),
        part_ok("\"p2\""),
        part_ok("\"p3\""),
        complete_ok(),
    ];
    let (endpoint, _, server) = spawn_scripted_server(responses);
    let client = S3Client::new(&test_s3_config(&endpoint, None, None))
        .unwrap()
        .with_backoff_delays([Duration::from_millis(10), Duration::from_millis(20)]);
    let outcome = client
        .put_file_with_progress(
            "blobs/aa/big",
            tmp.path(),
            len,
            None,
            PutCondition::IfNoneMatch,
            &|_, _| {},
        )
        .await
        .unwrap();
    assert_eq!(outcome, PutOutcome::Ok);

    let captured = server.join().unwrap();
    assert_eq!(captured.len(), 7);
    let p1 = &payload[..PART_SIZES[0]];
    assert_eq!(captured[1].body, p1, "part 1 first attempt");
    assert_eq!(captured[2].body, p1, "part 1 must be re-sent in place");
    let p2 = &payload[PART_SIZES[0]..PART_SIZES[0] + PART_SIZES[1]];
    assert_eq!(captured[3].body, p2);
    assert_eq!(captured[4].body, p2);
    assert_eq!(
        captured[5].body,
        payload[PART_SIZES[0] + PART_SIZES[1]..],
        "part 3 sent exactly once"
    );
    assert_eq!(captured[6].method, "POST");
}

#[tokio::test]
async fn multipart_rejection_falls_back_to_single_put_and_caches_the_verdict() {
    let (tmp, payload) = large_tmp_file();
    let len = payload.len() as u64;
    let digest = hex::encode(Sha256::digest(&payload));
    let responses = vec![
        http_response(
            "501 Not Implemented",
            &[],
            "<Error><Code>NotImplemented</Code></Error>",
        ),
        part_ok("\"blob\""),
        part_ok("\"blob\""),
    ];
    let (endpoint, _, server) = spawn_scripted_server(responses);
    let client = S3Client::new(&test_s3_config(&endpoint, None, None)).unwrap();
    for _ in 0..2 {
        let outcome = client
            .put_file_with_progress(
                "blobs/aa/big",
                tmp.path(),
                len,
                Some(&digest),
                PutCondition::IfNoneMatch,
                &|_, _| {},
            )
            .await
            .unwrap();
        assert_eq!(outcome, PutOutcome::Ok);
    }
    let captured = server.join().unwrap();
    assert_eq!(
        captured.len(),
        3,
        "second upload must skip the multipart probe entirely"
    );
    for req in &captured[1..] {
        assert_eq!(req.method, "PUT");
        assert!(!req.target.contains('?'), "single PUT has no subresource");
        assert_eq!(req.body, payload);
        assert_eq!(req.headers["x-amz-content-sha256"], digest);
        assert_eq!(req.headers["if-none-match"], "*");
    }
}

#[tokio::test]
async fn complete_retries_without_if_none_match_when_the_store_rejects_the_header() {
    let (tmp, payload) = large_tmp_file();
    let responses = vec![
        initiate_ok(),
        part_ok("\"p1\""),
        part_ok("\"p2\""),
        part_ok("\"p3\""),
        http_response(
            "400 Bad Request",
            &[],
            "<Error><Code>NotImplemented</Code></Error>",
        ),
        complete_ok(),
    ];
    let (endpoint, _, server) = spawn_scripted_server(responses);
    let client = S3Client::new(&test_s3_config(&endpoint, None, None)).unwrap();
    let outcome = client
        .put_file_with_progress(
            "blobs/aa/big",
            tmp.path(),
            payload.len() as u64,
            None,
            PutCondition::IfNoneMatch,
            &|_, _| {},
        )
        .await
        .unwrap();
    assert_eq!(outcome, PutOutcome::Ok);
    let captured = server.join().unwrap();
    assert_eq!(captured.len(), 6);
    assert_eq!(captured[4].headers["if-none-match"], "*");
    assert!(
        !captured[5].headers.contains_key("if-none-match"),
        "retry must drop the rejected conditional header"
    );
    assert_eq!(captured[5].body, captured[4].body, "same Complete payload");
}

#[tokio::test]
async fn complete_precondition_failure_aborts_the_upload() {
    let (tmp, payload) = large_tmp_file();
    let responses = vec![
        initiate_ok(),
        part_ok("\"p1\""),
        part_ok("\"p2\""),
        part_ok("\"p3\""),
        http_response("412 Precondition Failed", &[], ""),
        http_response("204 No Content", &[], ""),
    ];
    let (endpoint, _, server) = spawn_scripted_server(responses);
    let client = S3Client::new(&test_s3_config(&endpoint, None, None)).unwrap();
    let outcome = client
        .put_file_with_progress(
            "blobs/aa/big",
            tmp.path(),
            payload.len() as u64,
            None,
            PutCondition::IfNoneMatch,
            &|_, _| {},
        )
        .await
        .unwrap();
    assert_eq!(outcome, PutOutcome::PreconditionFailed);
    let captured = server.join().unwrap();
    assert_eq!(captured.len(), 6);
    assert_eq!(captured[5].method, "DELETE");
    assert!(captured[5].target.contains("uploadId=up-1"));
}

#[tokio::test]
async fn complete_error_inside_200_body_fails_and_aborts() {
    let (tmp, payload) = large_tmp_file();
    let responses = vec![
        initiate_ok(),
        part_ok("\"p1\""),
        part_ok("\"p2\""),
        part_ok("\"p3\""),
        http_response("200 OK", &[], "<Error><Code>InternalError</Code></Error>"),
        http_response("204 No Content", &[], ""),
    ];
    let (endpoint, _, server) = spawn_scripted_server(responses);
    let client = S3Client::new(&test_s3_config(&endpoint, None, None)).unwrap();
    let err = client
        .put_file_with_progress(
            "blobs/aa/big",
            tmp.path(),
            payload.len() as u64,
            None,
            PutCondition::IfNoneMatch,
            &|_, _| {},
        )
        .await
        .unwrap_err()
        .to_string();
    assert!(err.contains("CompleteMultipartUpload"), "got {err}");
    assert!(err.contains("InternalError"), "got {err}");
    let captured = server.join().unwrap();
    assert_eq!(captured.len(), 6);
    assert_eq!(captured[5].method, "DELETE");
}
