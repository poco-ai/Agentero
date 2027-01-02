//! Serialized read/merge/atomic-write for the translation sidecar across windows.

use crate::core::error::{AppError, CommandError};
use crate::features::paper::analyze::layout::sidecar::{write_sidecar, LayoutWriteTarget};
use serde::Deserialize;
use serde_json::Value;
use std::path::Path;
use std::sync::Mutex;

static CACHE_WRITE: Mutex<()> = Mutex::new(());

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct LayoutTranslateCacheWriteArgs {
    pub paper_abs_path: String,
    #[serde(default)]
    pub target: Option<LayoutWriteTarget>,
    #[specta(type = crate::core::json::Json)]
    pub sidecar: Value,
    pub preserve_existing: bool,
}

fn same_language(a: &Value, b: &Value) -> bool {
    a["schemaVersion"] == b["schemaVersion"]
        && ["sourceLang", "targetLang"]
            .iter()
            .all(|key| a["source"][key] == b["source"][key])
}

fn same_provider_key(a: &Value, b: &Value) -> bool {
    a["source"]["mixed"].as_bool() != Some(true)
        && b["source"]["mixed"].as_bool() != Some(true)
        && ["providerId", "serviceKey"]
            .iter()
            .all(|key| a["source"][key] == b["source"][key])
}

fn take_items(sidecar: &mut Value) -> Vec<Value> {
    sidecar
        .get_mut("items")
        .and_then(Value::as_array_mut)
        .map(std::mem::take)
        .unwrap_or_default()
}

fn write_cache(path: &Path, mut sidecar: Value, preserve: bool) -> Result<(), AppError> {
    let _guard = CACHE_WRITE
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    let incoming = take_items(&mut sidecar);
    let incoming_ids: std::collections::HashSet<&str> = incoming
        .iter()
        .filter_map(|item| item["id"].as_str())
        .collect();
    let mut items = std::collections::BTreeMap::<String, Value>::new();
    let mut mark_mixed = false;
    if preserve {
        if let Ok(bytes) = std::fs::read(path) {
            if let Ok(mut existing) = serde_json::from_slice::<Value>(&bytes) {
                if same_language(&existing, &sidecar) {
                    let mut retained_existing_only = false;
                    for item in take_items(&mut existing) {
                        if let Some(id) = item["id"].as_str() {
                            if !incoming_ids.contains(id) {
                                retained_existing_only = true;
                            }
                            items.insert(id.to_string(), item);
                        }
                    }
                    if retained_existing_only && !same_provider_key(&existing, &sidecar) {
                        mark_mixed = true;
                    }
                }
            }
        }
    }
    for item in incoming {
        if let Some(id) = item["id"].as_str() {
            items.insert(id.to_string(), item);
        }
    }
    if mark_mixed {
        if let Some(source) = sidecar["source"].as_object_mut() {
            source.insert("mixed".to_string(), Value::Bool(true));
        }
    }
    let mut items: Vec<_> = items.into_values().collect();
    items.sort_by(|a, b| {
        for key in ["pageIndex", "readingOrder"] {
            let order = a[key]
                .as_f64()
                .unwrap_or(0.0)
                .total_cmp(&b[key].as_f64().unwrap_or(0.0));
            if !order.is_eq() {
                return order;
            }
        }
        for key in ["y", "x"] {
            let order = a["bbox"][key]
                .as_f64()
                .unwrap_or(0.0)
                .total_cmp(&b["bbox"][key].as_f64().unwrap_or(0.0));
            if !order.is_eq() {
                return order;
            }
        }
        std::cmp::Ordering::Equal
    });
    sidecar["items"] = Value::Array(items);
    store_cache(path, &sidecar).map_err(|e| AppError::message(e.to_string()))
}

fn store_cache(path: &Path, sidecar: &Value) -> Result<(), AppError> {
    let bytes = serde_json::to_vec(sidecar)?;
    crate::core::fs::atomic_write(path, &bytes)?;
    Ok(())
}

#[tauri::command]
pub async fn layout_translate_cache_write(
    app: tauri::AppHandle,
    args: LayoutTranslateCacheWriteArgs,
) -> Result<(), CommandError> {
    write_sidecar(
        app,
        args.paper_abs_path,
        args.target,
        "layout-translate.json",
        move |path| write_cache(path, args.sidecar, args.preserve_existing),
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn cache(id: &str, service: &str) -> Value {
        cache_lang(id, service, "en", "zh")
    }

    fn cache_lang(id: &str, service: &str, source_lang: &str, target_lang: &str) -> Value {
        json!({
            "schemaVersion": 2,
            "source": {
                "providerId": "test",
                "sourceLang": source_lang,
                "targetLang": target_lang,
                "serviceKey": service,
            },
            "items": [{"id": id, "pageIndex": 0, "readingOrder": 0}],
        })
    }

    #[test]
    fn concurrent_page_and_document_writes_keep_both_results() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("source")).unwrap();
        let path = dir.path().join("source/layout-translate.json");
        std::thread::scope(|scope| {
            for id in ["page", "document"] {
                let path = &path;
                scope.spawn(move || write_cache(path, cache(id, "a"), true).unwrap());
            }
        });
        let result: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(result["items"].as_array().unwrap().len(), 2);
        assert_eq!(result["source"].get("mixed"), None);

        // Cross-provider same-language incremental write preserves prior items and marks mixed.
        write_cache(&path, cache("new-key", "b"), true).unwrap();
        let result: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(result["items"].as_array().unwrap().len(), 3);
        assert_eq!(result["source"]["serviceKey"], "b");
        assert_eq!(result["source"]["mixed"], Value::Bool(true));

        // Full retranslation (preserve=false) replaces all items and clears mixed.
        write_cache(&path, cache("fresh", "b"), false).unwrap();
        let result: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(result["items"].as_array().unwrap().len(), 1);
        assert_eq!(result["items"][0]["id"], "fresh");
        assert_eq!(result["source"].get("mixed"), None);

        // Different language drops prior items even when preserve=true.
        write_cache(&path, cache_lang("ja-only", "b", "en", "ja"), true).unwrap();
        let result: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(result["items"].as_array().unwrap().len(), 1);
        assert_eq!(result["items"][0]["id"], "ja-only");
        assert_eq!(result["source"].get("mixed"), None);
    }
}
