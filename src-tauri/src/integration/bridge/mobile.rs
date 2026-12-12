use super::host::{required_bridge_path, vault_relative_path};
use crate::core::error::AppError;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{fs, path::Path, sync::Mutex};

static NOTE_WRITES: Mutex<()> = Mutex::new(());

pub(super) fn note(root: &Path, params: &Value, write: bool) -> Result<Value, AppError> {
    let path = vault_relative_path(root, required_bridge_path(params)?, true)?;
    if path.file_name().and_then(|name| name.to_str()) != Some("NOTES.md") || path.is_symlink() {
        return Err(AppError::message("Expected a paper NOTES.md file"));
    }
    let _lock = NOTE_WRITES
        .lock()
        .map_err(|_| AppError::message("Notes unavailable"))?;
    let (current, version) = match fs::read_to_string(&path) {
        Ok(text) => {
            let version = hex::encode(Sha256::digest(text.as_bytes()));
            (text, version)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => (String::new(), "missing".into()),
        Err(e) => return Err(e.into()),
    };
    if !write {
        return Ok(json!({"content":current,"version":version}));
    }
    let content = params["content"]
        .as_str()
        .ok_or_else(|| AppError::message("Content required"))?;
    if content == current && version != "missing" {
        return Ok(json!({"content":content,"version":version}));
    }
    if params["version"].as_str() != Some(&version) {
        return Err(AppError::message("mobile_note_conflict"));
    }
    agentero_core::fs::atomic_write(&path, content.as_bytes())?;
    Ok(json!({"content":content,"version":hex::encode(Sha256::digest(content.as_bytes()))}))
}

#[cfg(not(target_os = "ios"))]
pub(super) async fn import(root: &Path, params: &Value) -> Result<Value, AppError> {
    use agentero_core::features::paper::import::{import_by_identifier, LookupImportArgs};
    let text = params["text"].as_str().unwrap_or_default().trim();
    if text.is_empty() || text.len() > 2048 || text.chars().any(char::is_whitespace) {
        return Err(AppError::message("Invalid identifier"));
    }
    let reason = params["reason"].as_str().unwrap_or_default().trim();
    if reason.len() > 2048 {
        return Err(AppError::message("Comment too long"));
    }
    let link = text.starts_with("https://") || text.starts_with("http://");
    if link {
        let url = url::Url::parse(text).map_err(|_| AppError::message("Invalid URL"))?;
        if !url.username().is_empty() || url.password().is_some() {
            return Err(AppError::message("Unexpected credentials"));
        }
        save_bookmark(root, text, reason)?;
        return Ok(json!({"title":text,"status":"bookmark"}));
    }
    if !(text.starts_with("10.") && text.contains('/') && !text.contains(':')
        || text
            .trim_start_matches("arXiv:")
            .split_once('.')
            .is_some_and(|(a, b)| {
                a.len() == 4
                    && a.bytes().all(|v| v.is_ascii_digit())
                    && b.bytes().all(|v| v.is_ascii_digit() || v == b'v')
            }))
    {
        return Err(AppError::message("Expected DOI or arXiv identifier"));
    }
    static IMPORTS: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _guard = IMPORTS.lock().await;
    let result = import_by_identifier(LookupImportArgs {
        vault_path: root.to_string_lossy().into_owned(),
        parent_dir: "papers".into(),
        text: text.to_string(),
        translator_base_url: None,
        task_id: None,
    })
    .await?;
    if !reason.is_empty() {
        save_bookmark(root, text, reason)?;
    }
    Ok(json!({"id":result.id,"path":result.path,"title":result.title,"status":result.status}))
}

#[cfg(not(target_os = "ios"))]
fn save_bookmark(root: &Path, text: &str, reason: &str) -> Result<(), AppError> {
    let dir = vault_relative_path(root, "Mobile Inbox", true)?;
    if dir.is_symlink() {
        return Err(AppError::message("Invalid inbox"));
    }
    fs::create_dir_all(&dir)?;
    let key = hex::encode(Sha256::digest(format!("{text}\0{reason}").as_bytes()));
    let path = vault_relative_path(root, &format!("Mobile Inbox/{key}.md"), true)?;
    let content = format!(
        "# Mobile Inbox\n\n    {text}\n\n    {}\n",
        reason.replace(['\n', '\r'], " ")
    );
    if !path.try_exists()? {
        agentero_core::fs::atomic_write(&path, content.as_bytes())?;
    }
    Ok(())
}

pub(super) fn browse(root: &Path, params: &Value) -> Result<Value, AppError> {
    use std::io::Read;
    let rel = params["path"].as_str().unwrap_or("");
    let readable = |p: &Path| {
        p.extension().and_then(|s| s.to_str()).is_some_and(|s| {
            matches!(
                s.to_ascii_lowercase().as_str(),
                "md" | "txt" | "csv" | "tsv" | "tex" | "bib"
            )
        })
    };
    let dir = if rel.is_empty() {
        root.to_owned()
    } else {
        vault_relative_path(root, rel, false)?
    };
    if dir.is_file() && readable(&dir) {
        let mut bytes = Vec::new();
        fs::File::open(dir)?
            .take(256 * 1024 + 1)
            .read_to_end(&mut bytes)?;
        let truncated = bytes.len() > 256 * 1024;
        bytes.truncate(256 * 1024);
        return Ok(json!({"text":String::from_utf8_lossy(&bytes),"truncated":truncated}));
    }
    let mut entries = Vec::new();
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().to_string();
        let kind = entry.file_type()?;
        if name.starts_with('.')
            || agentero_core::features::vault::tree::should_ignore(&name)
            || kind.is_symlink()
        {
            continue;
        }
        if kind.is_dir() || kind.is_file() && readable(&entry.path()) {
            entries.push((!kind.is_dir(), name));
        }
    }
    entries.sort_unstable();
    let offset = params["offset"].as_u64().unwrap_or_default() as usize;
    let rows = entries
        .iter()
        .skip(offset)
        .take(100)
        .map(|(file, name)| json!({"file":file,"name":name}))
        .collect::<Vec<_>>();
    Ok(json!({"items":rows,"more":entries.len()>offset.saturating_add(100)}))
}
