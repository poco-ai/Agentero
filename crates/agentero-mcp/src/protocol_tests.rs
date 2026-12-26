//! Existing protocol regressions, exercised against the published research tool interface.
use crate::{interface::ResearchServer, tools_list, McpController, McpHost, Permissions};
use agentero_core::features::catalog::papers::{self, PaperRecord};
use agentero_core::ops::execute::run_local;
use rmcp::{
    model::{CallToolRequestParams, CallToolResult},
    service::{RoleClient, RunningService},
    ServiceExt,
};
use serde_json::{json, Value};
use std::{fs, path::Path, sync::Arc};

struct Writer;
impl McpHost for Writer {
    fn permissions(&self) -> Permissions {
        Permissions {
            write: true,
            full_text: true,
            ..Default::default()
        }
    }
}
fn fixture(root: &Path) {
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../test/fixtures/mcp-search");
    for rel in [
        "papers/alpha/PAPER.md",
        "papers/alpha/NOTES.md",
        "papers/alpha/source/layout.json",
        "papers/beta/PAPER.md",
        "papers/beta/NOTES.md",
    ] {
        let target = root.join(rel);
        fs::create_dir_all(target.parent().unwrap()).unwrap();
        fs::copy(fixture.join(rel), target).unwrap();
    }
    let row = PaperRecord::local_pdf("alpha".into(), "Alpha Title".into()).at_path("papers/alpha");
    papers::upsert_paper(root, &row).unwrap();
}
async fn call(client: &RunningService<RoleClient, ()>, name: &str, args: Value) -> CallToolResult {
    client
        .call_tool(
            CallToolRequestParams::new(name.to_owned())
                .with_arguments(args.as_object().unwrap().clone()),
        )
        .await
        .unwrap()
}

#[test]
fn tool_schemas_match_the_grants_and_annotate_read_effects() {
    let basic = tools_list(Permissions::default()).tools;
    assert_eq!(basic.len(), 13);
    assert!(basic
        .iter()
        .all(|t| t.annotations.as_ref().and_then(|a| a.read_only_hint) == Some(true)));
    let online = tools_list(Permissions {
        online: true,
        ..Default::default()
    })
    .tools;
    assert_eq!(online.len(), 16);
    assert!(online.iter().any(|tool| tool.name == "paper_discover"));
    assert!(online.iter().any(|tool| tool.name == "paper_search"));
    let writes = tools_list(Permissions {
        write: true,
        ..Default::default()
    })
    .tools;
    assert_eq!(writes.len(), 26);
    assert!(!writes.iter().any(|tool| tool.name == "paper_import"));
    let all = tools_list(Permissions::all()).tools;
    assert_eq!(all.len(), 30);
    for t in all {
        assert!(t.output_schema.is_some());
        assert_eq!(t.input_schema.get("type"), Some(&json!("object")));
    }
}

#[tokio::test]
async fn evidence_and_paper_updates_round_trip_over_the_protocol() {
    let vault = tempfile::tempdir().unwrap();
    fixture(vault.path());
    let ctrl = Arc::new(McpController::new());
    ctrl.set_vault(Some(vault.path().to_string_lossy().into_owned()));
    let (server_io, client_io) = tokio::io::duplex(65536);
    let backend = ctrl.clone();
    let task =
        tokio::spawn(async move { ResearchServer::new(backend).serve(server_io).await.unwrap() });
    let mut client = ().serve(client_io).await.unwrap();
    let mut server = task.await.unwrap();
    let peer = client.peer_info().unwrap();
    let info = peer.server_info.as_ref().unwrap();
    assert_eq!(info.name, "agentero");
    assert!(info.icons.as_ref().unwrap()[0]
        .src
        .starts_with("data:image/png;base64,"));
    let listed = client.list_all_tools().await.unwrap();
    assert!(!listed.iter().any(|t| t.name == "file_write"));
    let denied = call(
        &client,
        "file_write",
        json!({"path":"notes/x.md","content":"x"}),
    )
    .await;
    assert_eq!(denied.is_error, Some(true));
    assert!(!vault.path().join("notes/x.md").exists());
    let selected = call(&client, "vault_list", json!({}))
        .await
        .structured_content
        .unwrap();
    let vault_id = &selected["items"][0]["id"];
    assert!(vault_id.as_str().unwrap().starts_with("v-"));
    assert!(selected["items"][0].get("path").is_none());
    let hits = call(
        &client,
        "evidence_search",
        json!({"query":"Transformer attention","vault":vault_id}),
    )
    .await
    .structured_content
    .unwrap();
    assert!(!hits["items"].as_array().unwrap().is_empty());
    let bounded = hits["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|v| v["kind"] == "body")
        .unwrap();
    let replay = call(&client, "evidence_read", json!({"source":bounded["cite"]}))
        .await
        .structured_content
        .unwrap();
    assert_eq!(replay["text"], bounded["excerpt"]);
    assert!(replay["next_cursor"].is_null());
    let expanded = client
        .call_tool(
            CallToolRequestParams::new("evidence_read").with_arguments(
                json!({"source":bounded["cite"],"pages":[1]})
                    .as_object()
                    .unwrap()
                    .clone(),
            ),
        )
        .await;
    assert!(
        expanded.is_err(),
        "A citation cannot be combined with page selection"
    );
    let stripped = call(
        &client,
        "evidence_read",
        json!({"source":"papers/alpha","pages":[2]}),
    )
    .await;
    assert_eq!(stripped.is_error, Some(true));
    ctrl.set_host(Arc::new(Writer));
    for (args, expected) in [
        (
            json!({"path":"assets/图.png","content":"AP+A","encoding":"base64"}),
            vec![0, 255, 128],
        ),
        (
            json!({"path":"drafts/main.tex","content":"hello"}),
            b"hello".to_vec(),
        ),
        (
            json!({"path":"drafts/main.tex","content":" world","mode":"append","request_id":"tail"}),
            b"hello world".to_vec(),
        ),
    ] {
        let result = call(&client, "file_write", args.clone())
            .await
            .structured_content
            .unwrap();
        assert_eq!(result["bytes"], expected.len());
        assert_eq!(
            fs::read(vault.path().join(args["path"].as_str().unwrap())).unwrap(),
            expected
        );
    }
    assert_eq!(
        call(
            &client,
            "file_write",
            json!({"path":"invalid/out.bin","encoding":"base64","content":"bad!"})
        )
        .await
        .is_error,
        Some(true)
    );
    assert!(!vault.path().join("invalid").exists());
    let filtered = call(
        &client,
        "evidence_search",
        json!({"query":"Transformer attention","in":["papers/alpha"],"kind":["body"]}),
    )
    .await
    .structured_content
    .unwrap();
    let passages = filtered["items"].as_array().unwrap();
    assert!(passages
        .iter()
        .all(|v| v["source"].as_str().unwrap().starts_with("papers/alpha")));
    assert!(passages.iter().any(|v| v["locator"]["page"] == 2));
    let alien = call(
        &client,
        "paper_list",
        json!({"vault":"/arbitrary/local/vault"}),
    )
    .await;
    assert_eq!(alien.is_error, Some(true));
    let page = call(
        &client,
        "evidence_read",
        json!({"source":"papers/alpha","pages":[2]}),
    )
    .await
    .structured_content
    .unwrap();
    assert!(page["text"]
        .as_str()
        .unwrap()
        .contains("Transformer attention"));
    assert_eq!(
        call(
            &client,
            "evidence_read",
            json!({"source":"papers/alpha","pages":[9999]})
        )
        .await
        .is_error,
        Some(true)
    );
    let first = call(&client, "paper_get", json!({"paper":"alpha"}))
        .await
        .structured_content
        .unwrap();
    let args = json!({"paper":"alpha","title":"Updated title","venue":"NeurIPS","date":"2024-12","doi":"10.1234/demo","author":["Alice","Bob"],"if_revision":first["revision"]});
    let changed = call(&client, "paper_update", args.clone())
        .await
        .structured_content
        .unwrap();
    assert_eq!(changed["authors"], json!(["Alice", "Bob"]));
    assert_eq!(changed["venue"], "NeurIPS");
    assert_eq!(
        call(&client, "paper_update", args).await.is_error,
        Some(true)
    );
    let file: Value =
        serde_json::from_slice(&fs::read(vault.path().join("papers/alpha/metadata.json")).unwrap())
            .unwrap();
    assert_eq!(file["doi"], "10.1234/demo");
    assert_eq!(file["title"], "Updated title");
    client.close().await.unwrap();
    server.close().await.unwrap();
}

#[cfg(unix)]
#[tokio::test]
async fn search_stays_inside_the_selected_vault() {
    let vault = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    fs::write(outside.path().join("secret.md"), "needle outside").unwrap();
    std::os::unix::fs::symlink(outside.path(), vault.path().join("linked")).unwrap();
    fs::create_dir_all(vault.path().join("draft.pdf")).unwrap();
    fs::write(vault.path().join("draft.pdf/note.md"), "needle inside").unwrap();
    let result = run_local(
        vault.path(),
        "evidence_search",
        json!({"query":"needle"}),
        None,
    )
    .await
    .unwrap();
    let items = result["items"].as_array().unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["source"], "draft.pdf/note.md");
}

#[test]
fn search_uses_the_blocking_pool_without_stalling_the_runtime() {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .max_blocking_threads(1)
        .build()
        .unwrap();
    let (release, wait) = std::sync::mpsc::channel();
    let (ready, started) = std::sync::mpsc::channel();
    let blocker = runtime.spawn_blocking(move || {
        ready.send(()).unwrap();
        wait.recv().unwrap();
    });
    started.recv().unwrap();
    let vault = tempfile::tempdir().unwrap();
    fs::write(vault.path().join("test.md"), "needle test material").unwrap();
    runtime.block_on(async move {
        let search = tokio::spawn(async move {
            run_local(
                vault.path(),
                "evidence_search",
                json!({"query":"needle"}),
                None,
            )
            .await
            .unwrap()
        });
        tokio::time::sleep(std::time::Duration::from_millis(30)).await;
        let queued = !search.is_finished();
        release.send(()).unwrap();
        blocker.await.unwrap();
        assert!(queued);
        assert_eq!(search.await.unwrap()["items"].as_array().unwrap().len(), 1);
    });
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
fn tiny_pdf(text: &str) -> Vec<u8> {
    let content = format!("BT /F1 12 Tf 20 60 Td ({text}) Tj ET\n");
    let objects = [
        "<< /Type /Catalog /Pages 2 0 R >>".to_string(),
        "<< /Type /Pages /Kids [4 0 R] /Count 1 >>".to_string(),
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_string(),
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Contents 5 0 R /Resources << /Font << /F1 3 0 R >> >> >>".to_string(),
        format!("<< /Length {} >>\nstream\n{content}endstream", content.len()),
    ];
    let mut out = String::from("%PDF-1.4\n");
    let mut offsets = Vec::with_capacity(objects.len());
    for (i, body) in objects.iter().enumerate() {
        offsets.push(out.len());
        out.push_str(&format!("{} 0 obj\n{body}\nendobj\n", i + 1));
    }
    let xref_at = out.len();
    out.push_str(&format!(
        "xref\n0 {}\n0000000000 65535 f \n",
        objects.len() + 1
    ));
    for offset in &offsets {
        out.push_str(&format!("{offset:010} 00000 n \n"));
    }
    out.push_str(&format!(
        "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref_at}\n%%EOF\n",
        objects.len() + 1
    ));
    out.into_bytes()
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
#[tokio::test]
async fn paper_render_and_regions_round_trip_over_mcp() {
    use base64::{engine::general_purpose::STANDARD as BASE64, Engine};

    let vault = tempfile::tempdir().unwrap();
    let paper_dir = vault.path().join("papers/alpha");
    fs::create_dir_all(paper_dir.join("source")).unwrap();
    fs::write(paper_dir.join("alpha.pdf"), tiny_pdf("Figure 1: Overview")).unwrap();
    fs::write(
        paper_dir.join("source/layout.json"),
        r#"{
          "schemaVersion": 3,
          "source": {"mode": "embedpdf-layout", "generatedAt": "test"},
          "regions": [
            {"id":"fig-1","pageIndex":0,"readingOrder":0,"kind":"image","score":0.95,"bbox":{"x":0.1,"y":0.12,"w":0.8,"h":0.42},"title":"Figure 1: Architecture"}
          ]
        }"#,
    )
    .unwrap();
    fs::write(
        paper_dir.join("source/layout-index.json"),
        r#"{
          "schemaVersion": 1,
          "source": {"mode": "sidebar", "from": "layout.json", "generatedAt": "test", "minScore": 0.3},
          "items": [
            {"id":"fig-1","stableKey":"a","kind":"image","section":"figure","page":1,"pageIndex":0,"bbox":{"x":0.1,"y":0.12,"w":0.8,"h":0.42},"score":0.95,"title":"Figure 1: Architecture","layoutRegionId":"fig-1"}
          ]
        }"#,
    )
    .unwrap();
    let row = PaperRecord::local_pdf("alpha".into(), "Alpha Title".into()).at_path("papers/alpha");
    papers::upsert_paper(vault.path(), &row).unwrap();

    let ctrl = Arc::new(McpController::new());
    ctrl.set_vault(Some(vault.path().to_string_lossy().into_owned()));
    let (server_io, client_io) = tokio::io::duplex(262_144);
    let backend = ctrl.clone();
    let task =
        tokio::spawn(async move { ResearchServer::new(backend).serve(server_io).await.unwrap() });
    let mut client = ().serve(client_io).await.unwrap();
    let mut server = task.await.unwrap();

    // Default host lacks full_text grant: paper_render must fail with full_text_required.
    let denied_render = call(
        &client,
        "paper_render",
        json!({"paper": "alpha", "page": 1}),
    )
    .await;
    assert_eq!(denied_render.is_error, Some(true));
    let denied_text = serde_json::to_value(&denied_render.content).unwrap();
    assert!(denied_text.to_string().contains("full_text_required"));

    // Grant full_text permissions.
    ctrl.set_host(Arc::new(Writer));

    // paper_regions automatically backfills PNG crop under images/figures/ and exposes image + caption.
    let regions = call(
        &client,
        "paper_regions",
        json!({"paper": "alpha", "kind": ["figure"]}),
    )
    .await;
    assert_ne!(regions.is_error, Some(true));
    let reg_item = &regions.structured_content.as_ref().unwrap()["items"][0];
    assert_eq!(reg_item["region"], "fig-1");
    assert_eq!(reg_item["image"], "papers/alpha/images/figures/fig-1.png");
    assert_eq!(reg_item["caption"], "Figure 1: Architecture");
    assert!(fs::read(paper_dir.join("images/figures/fig-1.png"))
        .unwrap()
        .starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]));

    // paper_render by region strips data_base64 from structured metadata and attaches native image/png block.
    let rendered = call(
        &client,
        "paper_render",
        json!({"paper": "alpha", "region": "fig-1", "padding": 0.01}),
    )
    .await;
    assert_ne!(rendered.is_error, Some(true));
    let meta = rendered.structured_content.as_ref().unwrap();
    assert_eq!(meta["paper"], "papers/alpha");
    assert_eq!(meta["pdf"], "papers/alpha/alpha.pdf");
    assert_eq!(meta["pdf_link"], "papers/alpha/alpha.pdf#page=1");
    assert_eq!(meta["region"], "fig-1");
    assert_eq!(meta["kind"], "image");
    assert_eq!(meta["title"], "Figure 1: Architecture");
    assert!(meta.get("data_base64").is_none());
    let blocks = serde_json::to_value(&rendered.content).unwrap();
    let img_block = blocks
        .as_array()
        .unwrap()
        .iter()
        .find(|b| b["type"] == "image")
        .expect("native image content block");
    assert_eq!(img_block["mimeType"], "image/png");
    let png = BASE64.decode(img_block["data"].as_str().unwrap()).unwrap();
    assert!(png.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]));

    // paper_render by page + box + padding returns native image block.
    let cropped = call(
        &client,
        "paper_render",
        json!({"paper": "alpha", "page": 1, "box": [0.1, 0.2, 0.5, 0.4], "padding": 0.02}),
    )
    .await;
    assert_ne!(cropped.is_error, Some(true));
    let crop_blocks = serde_json::to_value(&cropped.content).unwrap();
    assert!(crop_blocks
        .as_array()
        .unwrap()
        .iter()
        .any(|b| b["type"] == "image" && b["mimeType"] == "image/png"));

    // Invalid parameter combinations are rejected as invalid params.
    for invalid_args in [
        json!({"paper": "alpha", "region": "fig-1", "page": 1}),
        json!({"paper": "alpha", "region": "fig-1", "box": [0.1, 0.1, 0.5, 0.5]}),
        json!({"paper": "alpha", "page": 1, "box": [1.5, 0.1, 0.2, 0.2]}),
        json!({"paper": "alpha"}),
    ] {
        let err = client
            .call_tool(
                CallToolRequestParams::new("paper_render")
                    .with_arguments(invalid_args.as_object().unwrap().clone()),
            )
            .await;
        assert!(err.is_err(), "expected invalid_params for {invalid_args}");
    }

    client.close().await.unwrap();
    server.close().await.unwrap();
}
