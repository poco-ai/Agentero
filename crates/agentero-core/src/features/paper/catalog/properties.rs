//! Vault custom properties: `.agentero/properties.json` and `custom_properties` table.
//!
//! Authoritative store for custom metadata property definitions (`select` / `text`).
//! Each paper's custom property assignments are stored in `papers.custom_props_json`
//! and projected to `{paper}/metadata.json` sidecars.
//!
//! The value map is a plain `property_id -> String` regardless of type: a `select`
//! stores an `option_id`, a `text` stores the user's raw text. The property
//! definition's `type` decides how the value is validated and rendered, so adding
//! a type needs no schema migration.

use super::papers::{self, PaperRecord};
use super::schema::{with_catalog, with_catalog_readonly};
use crate::error::AppError;
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::Path;

pub const PROPERTIES_FILE: &str = "properties.json";

/// Property with a fixed option pool; paper value = `option_id`.
pub const PROPERTY_TYPE_SELECT: &str = "select";
/// Property with free text; paper value = the text itself.
pub const PROPERTY_TYPE_TEXT: &str = "text";

/// Upper bound for a text property value (characters), so one cell cannot
/// bloat `properties.json` / `metadata.json` sidecars without limit.
pub const TEXT_VALUE_MAX_CHARS: usize = 2000;

/// Normalize a user/IPC supplied type; unknown types are rejected so a typo
/// cannot create a column nothing knows how to render.
pub fn normalize_property_type(raw: &str) -> Result<String, AppError> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "" | PROPERTY_TYPE_SELECT => Ok(PROPERTY_TYPE_SELECT.to_string()),
        PROPERTY_TYPE_TEXT => Ok(PROPERTY_TYPE_TEXT.to_string()),
        other => Err(AppError::message(format!(
            "unsupported property type: {other}"
        ))),
    }
}

/// Apple system color–inspired tag color ids.
const TAG_COLOR_IDS: &[&str] = &[
    "red", "orange", "yellow", "green", "teal", "blue", "indigo", "purple",
];

pub fn normalize_color(color: Option<&str>) -> Option<String> {
    let c = color?.trim().to_ascii_lowercase();
    if c.is_empty() {
        return None;
    }
    TAG_COLOR_IDS
        .iter()
        .find(|id| **id == c.as_str())
        .map(|id| (*id).to_string())
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, specta::Type)]
pub struct PropertyOption {
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct CustomProperty {
    pub id: String,
    pub name: String,
    #[serde(rename = "type")]
    pub property_type: String,
    pub order_index: i32,
    pub options: Vec<PropertyOption>,
    #[serde(alias = "created_at")]
    pub created_at: String,
    #[serde(alias = "updated_at")]
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PropertiesConfigFile {
    pub version: i32,
    pub properties: Vec<CustomProperty>,
}

pub fn properties_file_path(vault_root: &Path) -> std::path::PathBuf {
    vault_root.join(".agentero").join(PROPERTIES_FILE)
}

/// Read `.agentero/properties.json` if it exists.
pub fn read_properties_file(vault_root: &Path) -> Result<Option<PropertiesConfigFile>, AppError> {
    let path = properties_file_path(vault_root);
    if !path.is_file() {
        return Ok(None);
    }
    let raw = fs::read_to_string(&path)?;
    let parsed: PropertiesConfigFile = serde_json::from_str(&raw)
        .map_err(|e| AppError::message(format!("failed to parse properties.json: {e}")))?;
    Ok(Some(parsed))
}

/// Atomically write `.agentero/properties.json`.
pub fn write_properties_file(
    vault_root: &Path,
    properties: &[CustomProperty],
) -> Result<(), AppError> {
    let agentero_dir = vault_root.join(".agentero");
    fs::create_dir_all(&agentero_dir)?;
    let config = PropertiesConfigFile {
        version: 1,
        properties: properties.to_vec(),
    };
    let raw = serde_json::to_vec_pretty(&config)
        .map_err(|e| AppError::message(format!("failed to serialize properties.json: {e}")))?;
    crate::fs::atomic_write(&properties_file_path(vault_root), &raw)?;
    Ok(())
}

fn read_properties_rows(conn: &Connection) -> Result<Vec<CustomProperty>, AppError> {
    let mut stmt = conn
        .prepare(
            "SELECT id, name, type, options_json, order_index, created_at, updated_at \
             FROM custom_properties \
             ORDER BY order_index ASC, created_at ASC",
        )
        .map_err(AppError::from)?;

    let rows = stmt
        .query_map([], |row| {
            let options_json: String = row.get(3)?;
            let options: Vec<PropertyOption> =
                serde_json::from_str(&options_json).unwrap_or_default();
            Ok(CustomProperty {
                id: row.get(0)?,
                name: row.get(1)?,
                property_type: row.get(2)?,
                options,
                order_index: row.get(4)?,
                created_at: row.get(5)?,
                updated_at: row.get(6)?,
            })
        })
        .map_err(AppError::from)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(AppError::from)?;
    Ok(rows)
}

/// Read all custom properties, synchronizing SQLite and properties.json if needed.
pub fn list_properties(vault_root: &Path) -> Result<Vec<CustomProperty>, AppError> {
    let rows = with_catalog_readonly(vault_root, read_properties_rows)?;
    if !rows.is_empty() || !properties_file_path(vault_root).is_file() {
        return Ok(rows);
    }
    with_catalog(vault_root, |conn| list_properties_conn(vault_root, conn))
}

pub fn list_properties_conn(
    vault_root: &Path,
    conn: &Connection,
) -> Result<Vec<CustomProperty>, AppError> {
    let mut rows = read_properties_rows(conn)?;
    if rows.is_empty() {
        if let Some(config) = read_properties_file(vault_root)? {
            rows = config.properties;
            // Creation already owns a transaction for the property and its initial values.
            if conn.is_autocommit() {
                save_properties_to_conn(conn, &rows)?;
            } else {
                insert_properties(conn, &rows)?;
            }
        }
    }
    Ok(rows)
}

fn insert_properties(conn: &Connection, props: &[CustomProperty]) -> Result<(), AppError> {
    let mut stmt = conn.prepare(
        "INSERT INTO custom_properties (id, name, type, options_json, order_index, created_at, updated_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
    )?;
    for p in props {
        let options_json =
            serde_json::to_string(&p.options).map_err(|e| AppError::message(e.to_string()))?;
        stmt.execute(params![
            p.id,
            p.name,
            p.property_type,
            options_json,
            p.order_index,
            p.created_at,
            p.updated_at,
        ])
        .map_err(AppError::from)?;
    }
    Ok(())
}

pub fn save_properties_to_conn(
    conn: &Connection,
    props: &[CustomProperty],
) -> Result<(), AppError> {
    crate::sqlite::write_tx(conn, |tx| {
        tx.execute("DELETE FROM custom_properties", [])
            .map_err(AppError::from)?;
        insert_properties(tx, props)?;
        Ok(())
    })
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ExtraFieldSummary {
    pub key: String,
    pub paper_count: usize,
    pub duplicate_count: usize,
    pub sample: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct CreatePropertyResult {
    pub property: CustomProperty,
    pub imported_count: usize,
    pub skipped_duplicate_count: usize,
    pub skipped_too_long_count: usize,
    pub file_write_failed: bool,
}

const EXTRA_KEY_MAX_CHARS: usize = 64;

/// Parse one clear single-line `Key: Value` entry from Zotero's `extra` field.
/// Splits on the first colon so colons inside the value survive unchanged.
pub fn parse_extra_line(line: &str) -> Option<(&str, &str)> {
    let (raw_key, raw_value) = line.split_once(':')?;
    // Skip URLs such as `https://example.com`.
    if raw_value.starts_with("//") {
        return None;
    }
    let key = raw_key.trim();
    if key.chars().count() > EXTRA_KEY_MAX_CHARS
        || !key.starts_with(char::is_alphanumeric)
        || !key.chars().any(char::is_alphabetic)
        || key.chars().any(char::is_control)
    {
        return None;
    }
    Some((key, raw_value.trim()))
}

enum ExtraValue<'a> {
    Empty,
    Value(&'a str),
    Duplicate,
    TooLong,
}

// Preview and import must agree, including duplicate keys with an empty value.
fn extra_fields(extra: &str) -> HashMap<String, (&str, ExtraValue<'_>)> {
    let mut fields: HashMap<String, (&str, ExtraValue<'_>)> = HashMap::new();
    for (key, value) in extra.lines().filter_map(parse_extra_line) {
        fields
            .entry(key.to_lowercase())
            .and_modify(|entry| entry.1 = ExtraValue::Duplicate)
            .or_insert_with(|| {
                (
                    key,
                    if value.is_empty() {
                        ExtraValue::Empty
                    } else if value.chars().count() > TEXT_VALUE_MAX_CHARS {
                        ExtraValue::TooLong
                    } else {
                        ExtraValue::Value(value)
                    },
                )
            });
    }
    fields
}

/// Discover extractable single-line `Key: Value` fields across all papers in the vault.
pub fn list_extra_fields(vault_root: &Path) -> Result<Vec<ExtraFieldSummary>, AppError> {
    with_catalog_readonly(vault_root, |conn| {
        let mut stmt = conn
            .prepare("SELECT extra FROM papers WHERE extra IS NOT NULL AND extra != ''")
            .map_err(AppError::from)?;
        let rows = stmt
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(AppError::from)?;

        let mut summary: BTreeMap<String, ExtraFieldSummary> = BTreeMap::new();
        for row in rows {
            let extra = row.map_err(AppError::from)?;
            for (lower, (display_key, value)) in extra_fields(&extra) {
                let item = summary.entry(lower).or_insert_with(|| ExtraFieldSummary {
                    key: display_key.to_string(),
                    paper_count: 0,
                    duplicate_count: 0,
                    sample: String::new(),
                });
                match value {
                    ExtraValue::Duplicate => item.duplicate_count += 1,
                    ExtraValue::Value(value) => {
                        if item.paper_count == 0 {
                            item.sample = value.chars().take(100).collect();
                            if item.sample.len() < value.len() {
                                item.sample.push('…');
                            }
                        }
                        item.paper_count += 1;
                    }
                    _ => {}
                }
            }
        }

        let mut list: Vec<_> = summary
            .into_values()
            .filter(|field| field.paper_count > 0)
            .collect();
        // Preserve the case-insensitive key order of the BTreeMap for ties.
        list.sort_by_key(|field| std::cmp::Reverse(field.paper_count));
        Ok(list)
    })
}

/// Create a new custom property (`select` or `text`).
///
/// `options` only applies to `select`; a `text` property always starts with an
/// empty option pool.
pub fn create_property(
    vault_root: &Path,
    name: &str,
    property_type: &str,
    options: Vec<PropertyOption>,
) -> Result<CustomProperty, AppError> {
    create_property_with_extra(vault_root, name, property_type, options, None)
        .map(|result| result.property)
}

/// Create a new custom property, optionally copying one Extra key's values once
/// across all existing papers in the vault inside a single SQLite transaction.
pub fn create_property_with_extra(
    vault_root: &Path,
    name: &str,
    property_type: &str,
    options: Vec<PropertyOption>,
    import_extra_key: Option<&str>,
) -> Result<CreatePropertyResult, AppError> {
    let name = name.trim();
    if name.is_empty() {
        return Err(AppError::message("property name cannot be empty"));
    }
    let property_type = normalize_property_type(property_type)?;
    let import_key = import_extra_key
        .map(str::trim)
        .filter(|key| !key.is_empty())
        .map(str::to_lowercase);
    if import_key.is_some() && property_type != PROPERTY_TYPE_TEXT {
        return Err(AppError::message(
            "importing initial values from Extra is only supported for text properties",
        ));
    }

    let now = crate::time::now_rfc3339_millis();
    let prop_id = format!("prop_{}", uuid::Uuid::new_v4().simple());
    let clean_options: Vec<PropertyOption> = if property_type == PROPERTY_TYPE_TEXT {
        Vec::new()
    } else {
        options
            .into_iter()
            .map(|opt| {
                let opt_id = if opt.id.trim().is_empty() {
                    format!("opt_{}", uuid::Uuid::new_v4().simple())
                } else {
                    opt.id.trim().to_string()
                };
                PropertyOption {
                    id: opt_id,
                    name: opt.name.trim().to_string(),
                    color: normalize_color(opt.color.as_deref()),
                }
            })
            .filter(|opt| !opt.name.is_empty())
            .collect()
    };

    with_catalog(vault_root, |conn| {
        let tx =
            rusqlite::Transaction::new_unchecked(conn, rusqlite::TransactionBehavior::Immediate)?;
        let mut props = list_properties_conn(vault_root, &tx)?;
        let order_index = props.last().map_or(0, |p| p.order_index + 1);
        let new_prop = CustomProperty {
            id: prop_id,
            name: name.to_string(),
            property_type,
            order_index,
            options: clean_options,
            created_at: now.clone(),
            updated_at: now.clone(),
        };
        insert_properties(&tx, std::slice::from_ref(&new_prop))?;
        props.push(new_prop.clone());

        let mut imported_count = 0;
        let mut skipped_duplicate_count = 0;
        let mut skipped_too_long_count = 0;

        if let Some(target_key_lower) = import_key.as_deref() {
            // Page by the immutable primary key without splitting the import transaction.
            let mut read = tx.prepare(
                "SELECT path, extra, custom_props_json FROM papers
                 WHERE path > ?1 AND extra IS NOT NULL AND extra != ''
                 ORDER BY path LIMIT 256",
            )?;
            let mut update_stmt = tx
                .prepare(
                    "UPDATE papers SET custom_props_json = ?1, updated_at = ?2 WHERE path = ?3",
                )
                .map_err(AppError::from)?;

            let mut after = String::new();
            loop {
                let batch = read
                    .query_map([&after], |row| {
                        Ok((
                            row.get::<_, String>(0)?,
                            row.get::<_, String>(1)?,
                            row.get::<_, Option<String>>(2)?,
                        ))
                    })?
                    .collect::<Result<Vec<_>, _>>()?;
                let Some((last, _, _)) = batch.last() else {
                    break;
                };
                after.clone_from(last);
                for (path, extra, custom_props_json) in batch {
                    let fields = extra_fields(&extra);
                    let Some((_, value)) = fields.get(target_key_lower) else {
                        continue;
                    };
                    match value {
                        ExtraValue::Empty => {}
                        ExtraValue::Duplicate => {
                            skipped_duplicate_count += 1;
                        }
                        ExtraValue::TooLong => {
                            skipped_too_long_count += 1;
                        }
                        ExtraValue::Value(value) => {
                            let mut map: HashMap<String, String> = match custom_props_json
                                .as_deref()
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                            {
                                Some(raw) => serde_json::from_str(raw).map_err(|e| {
                                    AppError::message(format!(
                                        "failed to parse custom_props_json for {path}: {e}"
                                    ))
                                })?,
                                None => HashMap::new(),
                            };
                            map.insert(new_prop.id.clone(), (*value).to_owned());
                            let next_json = serde_json::to_string(&map)
                                .map_err(|e| AppError::message(e.to_string()))?;
                            update_stmt
                                .execute(params![next_json, now, path])
                                .map_err(AppError::from)?;
                            imported_count += 1;
                        }
                    }
                }
            }
        }

        tx.commit()?;

        // The catalog is committed. Report projection errors without inviting a second import.
        let mut file_write_failed = false;
        if let Err(error) = write_properties_file(vault_root, &props) {
            log::warn!(target: "agentero::catalog", "properties.json write failed: {error}");
            file_write_failed = true;
        }
        if imported_count > 0 {
            if let Err(error) = super::sidecar::flush_pending_conn(vault_root, conn, None) {
                log::warn!(target: "agentero::catalog", "sidecar projection remains pending: {error}");
                file_write_failed = true;
            }
        }
        Ok(CreatePropertyResult {
            property: new_prop,
            imported_count,
            skipped_duplicate_count,
            skipped_too_long_count,
            file_write_failed,
        })
    })
}

/// Update property name, order_index, or options.
/// If any options were removed, removes those options from all papers' custom_props.
pub fn update_property(
    vault_root: &Path,
    prop: &CustomProperty,
) -> Result<CustomProperty, AppError> {
    let name = prop.name.trim();
    if name.is_empty() {
        return Err(AppError::message("property name cannot be empty"));
    }
    let mut props = list_properties(vault_root)?;
    let existing_idx = props
        .iter()
        .position(|p| p.id == prop.id)
        .ok_or_else(|| AppError::message(format!("property not found: {}", prop.id)))?;

    let old_prop = &props[existing_idx];
    let new_option_ids: HashSet<String> = prop.options.iter().map(|o| o.id.clone()).collect();
    let removed_option_ids: Vec<String> = old_prop
        .options
        .iter()
        .filter(|o| !new_option_ids.contains(&o.id))
        .map(|o| o.id.clone())
        .collect();

    let now = crate::time::now_rfc3339_millis();
    // The type is immutable after creation: switching select <-> text would
    // invalidate every stored value (option ids vs raw text).
    let existing_type = props[existing_idx].property_type.clone();
    let mut updated = prop.clone();
    updated.name = name.to_string();
    updated.property_type = existing_type.clone();
    if existing_type == PROPERTY_TYPE_TEXT {
        updated.options = Vec::new();
    }
    updated.updated_at = now;
    props[existing_idx] = updated.clone();

    with_catalog(vault_root, |conn| save_properties_to_conn(conn, &props))?;
    write_properties_file(vault_root, &props)?;

    if !removed_option_ids.is_empty() {
        cleanup_paper_options(vault_root, &prop.id, &removed_option_ids)?;
    }

    Ok(updated)
}

/// Delete a custom property, and remove its assignment from all papers.
pub fn delete_property(vault_root: &Path, property_id: &str) -> Result<(), AppError> {
    let mut props = list_properties(vault_root)?;
    let initial_len = props.len();
    props.retain(|p| p.id != property_id);
    if props.len() == initial_len {
        return Ok(());
    }

    with_catalog(vault_root, |conn| save_properties_to_conn(conn, &props))?;
    write_properties_file(vault_root, &props)?;

    cleanup_paper_property(vault_root, property_id)?;
    Ok(())
}

/// Atomically create a new option and set it on a paper.
pub fn create_option_and_set(
    vault_root: &Path,
    paper_path: &str,
    property_id: &str,
    option_name: &str,
    option_color: Option<&str>,
) -> Result<(CustomProperty, PaperRecord), AppError> {
    let option_name = option_name.trim();
    if option_name.is_empty() {
        return Err(AppError::message("option name cannot be empty"));
    }
    let mut props = list_properties(vault_root)?;
    let prop_idx = props
        .iter()
        .position(|p| p.id == property_id)
        .ok_or_else(|| AppError::message(format!("property not found: {property_id}")))?;
    if props[prop_idx].property_type == PROPERTY_TYPE_TEXT {
        return Err(AppError::message(
            "text properties have no options; set the text value instead",
        ));
    }

    let opt_id = if let Some(existing) = props[prop_idx]
        .options
        .iter()
        .find(|o| o.name.eq_ignore_ascii_case(option_name))
    {
        existing.id.clone()
    } else {
        let new_id = format!("opt_{}", uuid::Uuid::new_v4().simple());
        let opt = PropertyOption {
            id: new_id.clone(),
            name: option_name.to_string(),
            color: normalize_color(option_color),
        };
        props[prop_idx].options.push(opt);
        props[prop_idx].updated_at = crate::time::now_rfc3339_millis();
        with_catalog(vault_root, |conn| save_properties_to_conn(conn, &props))?;
        write_properties_file(vault_root, &props)?;
        new_id
    };

    let updated_prop = props[prop_idx].clone();
    let updated_paper = set_paper_property(vault_root, paper_path, property_id, Some(&opt_id))?;
    Ok((updated_prop, updated_paper))
}

/// Delete an option from a property and clean up papers referencing it.
pub fn delete_property_option(
    vault_root: &Path,
    property_id: &str,
    option_id: &str,
) -> Result<CustomProperty, AppError> {
    let mut props = list_properties(vault_root)?;
    let prop_idx = props
        .iter()
        .position(|p| p.id == property_id)
        .ok_or_else(|| AppError::message(format!("property not found: {property_id}")))?;

    props[prop_idx].options.retain(|o| o.id != option_id);
    props[prop_idx].updated_at = crate::time::now_rfc3339_millis();
    let updated = props[prop_idx].clone();

    with_catalog(vault_root, |conn| save_properties_to_conn(conn, &props))?;
    write_properties_file(vault_root, &props)?;

    cleanup_paper_options(vault_root, property_id, &[option_id.to_string()])?;
    Ok(updated)
}

/// Set or clear a paper's property value.
///
/// `value` is an `option_id` for `select` properties and the raw text for
/// `text` properties; `None` or a blank value clears the assignment.
pub fn set_paper_property(
    vault_root: &Path,
    paper_path: &str,
    property_id: &str,
    value: Option<&str>,
) -> Result<PaperRecord, AppError> {
    let props = list_properties(vault_root)?;
    let prop = props
        .iter()
        .find(|p| p.id == property_id)
        .ok_or_else(|| AppError::message(format!("property not found: {property_id}")))?;

    let next_value = match value.map(str::trim).filter(|v| !v.is_empty()) {
        None => None,
        Some(raw) if prop.property_type == PROPERTY_TYPE_TEXT => {
            if raw.chars().count() > TEXT_VALUE_MAX_CHARS {
                return Err(AppError::message(format!(
                    "text value is longer than {TEXT_VALUE_MAX_CHARS} characters"
                )));
            }
            Some(raw.to_string())
        }
        Some(opt_id) => {
            if !prop.options.iter().any(|o| o.id == opt_id) {
                return Err(AppError::message(format!(
                    "option {} does not exist in property {}",
                    opt_id, property_id
                )));
            }
            Some(opt_id.to_string())
        }
    };

    papers::mutate_paper_custom_props(vault_root, paper_path, |map| match next_value {
        Some(value) => {
            map.insert(property_id.to_string(), value);
        }
        None => {
            map.remove(property_id);
        }
    })
}

fn cleanup_paper_property(vault_root: &Path, property_id: &str) -> Result<(), AppError> {
    let all_papers = papers::list_all(vault_root)?;
    for mut paper in all_papers {
        if paper.custom_props.remove(property_id).is_some() {
            papers::direct_update_paper_custom_props(vault_root, &paper.path, &paper.custom_props)?;
        }
    }
    Ok(())
}

fn cleanup_paper_options(
    vault_root: &Path,
    property_id: &str,
    removed_option_ids: &[String],
) -> Result<(), AppError> {
    let all_papers = papers::list_all(vault_root)?;
    for mut paper in all_papers {
        if let Some(val) = paper.custom_props.get(property_id) {
            if removed_option_ids.contains(val) {
                paper.custom_props.remove(property_id);
                papers::direct_update_paper_custom_props(
                    vault_root,
                    &paper.path,
                    &paper.custom_props,
                )?;
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn test_custom_properties_lifecycle() {
        let dir = tempdir().unwrap();
        let vault = dir.path();
        crate::features::paper::catalog::schema::ensure_catalog(vault).unwrap();

        // 1. Create property
        let prop = create_property(
            vault,
            "Status",
            "select",
            vec![
                PropertyOption {
                    id: "opt_reading".into(),
                    name: "Reading".into(),
                    color: Some("yellow".into()),
                },
                PropertyOption {
                    id: "opt_done".into(),
                    name: "Done".into(),
                    color: Some("green".into()),
                },
            ],
        )
        .unwrap();

        assert_eq!(prop.name, "Status");
        assert_eq!(prop.options.len(), 2);

        // 2. List properties
        let listed = list_properties(vault).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, prop.id);

        // 3. Create paper and set property
        let paper = PaperRecord {
            path: "papers/test".into(),
            id: "test".into(),
            paper_type: papers::PaperKind::Other,
            title: "Test".into(),
            authors: vec![],
            creators: None,
            year: None,
            date: None,
            abstract_text: None,
            tags: vec![],
            arxiv_id: None,
            doi: None,
            isbn: None,
            issn: None,
            pmid: None,
            publication: None,
            volume: None,
            issue: None,
            pages: None,
            publisher: None,
            place: None,
            series: None,
            language: None,
            pdf_url: None,
            html_url: None,
            source_url: None,
            code_repo: None,
            openreview_url: None,
            body_source: None,
            body_quality: None,
            bibtex_key: None,
            citation_count: None,
            zotero_item_type: None,
            meta_source: None,
            extra: None,
            summary: None,
            status: "completed".into(),
            is_read: false,
            zotero_item_id: None,
            zotero_last_synced: None,
            custom_props: Default::default(),
            added_at: "t".into(),
            updated_at: "t".into(),
        };
        std::fs::create_dir_all(vault.join("papers/test")).unwrap();
        papers::upsert_paper(vault, &paper).unwrap();

        let updated_paper =
            set_paper_property(vault, "papers/test", &prop.id, Some("opt_reading")).unwrap();
        assert_eq!(
            updated_paper.custom_props.get(&prop.id),
            Some(&"opt_reading".to_string())
        );

        // 4. Create option and set
        let (updated_prop, updated_paper2) =
            create_option_and_set(vault, "papers/test", &prop.id, "To Read", Some("blue")).unwrap();
        assert_eq!(updated_prop.options.len(), 3);
        let new_opt_id = updated_paper2.custom_props.get(&prop.id).unwrap();
        assert!(updated_prop
            .options
            .iter()
            .any(|o| &o.id == new_opt_id && o.name == "To Read"));

        // 5. Delete option cleans up paper
        let updated_prop2 = delete_property_option(vault, &prop.id, new_opt_id).unwrap();
        assert_eq!(updated_prop2.options.len(), 2);
        let p = papers::get_by_path(vault, "papers/test").unwrap().unwrap();
        assert_eq!(p.custom_props.get(&prop.id), None);

        // 6. Delete property cleans up
        delete_property(vault, &prop.id).unwrap();
        assert!(list_properties(vault).unwrap().is_empty());
    }

    fn insert_test_paper(vault: &Path, path: &str) {
        let paper = PaperRecord {
            path: path.into(),
            id: "test".into(),
            paper_type: papers::PaperKind::Other,
            title: "Test".into(),
            authors: vec![],
            creators: None,
            year: None,
            date: None,
            abstract_text: None,
            tags: vec![],
            arxiv_id: None,
            doi: None,
            isbn: None,
            issn: None,
            pmid: None,
            publication: None,
            volume: None,
            issue: None,
            pages: None,
            publisher: None,
            place: None,
            series: None,
            language: None,
            pdf_url: None,
            html_url: None,
            source_url: None,
            code_repo: None,
            openreview_url: None,
            body_source: None,
            body_quality: None,
            bibtex_key: None,
            citation_count: None,
            zotero_item_type: None,
            meta_source: None,
            extra: None,
            summary: None,
            status: "completed".into(),
            is_read: false,
            zotero_item_id: None,
            zotero_last_synced: None,
            custom_props: Default::default(),
            added_at: "t".into(),
            updated_at: "t".into(),
        };
        std::fs::create_dir_all(vault.join(path)).unwrap();
        papers::upsert_paper(vault, &paper).unwrap();
    }

    #[test]
    fn test_text_property_lifecycle() {
        let dir = tempdir().unwrap();
        let vault = dir.path();
        crate::features::paper::catalog::schema::ensure_catalog(vault).unwrap();

        // A text property never carries an option pool, even if one is passed.
        let prop = create_property(
            vault,
            "Lab Note",
            "text",
            vec![PropertyOption {
                id: "opt_ignored".into(),
                name: "Ignored".into(),
                color: None,
            }],
        )
        .unwrap();
        assert_eq!(prop.property_type, PROPERTY_TYPE_TEXT);
        assert!(prop.options.is_empty());

        insert_test_paper(vault, "papers/text-prop");

        // Free text is stored verbatim (trimmed) and cleared by blank input.
        let updated =
            set_paper_property(vault, "papers/text-prop", &prop.id, Some("  see  §3  ")).unwrap();
        assert_eq!(
            updated.custom_props.get(&prop.id),
            Some(&"see  §3".to_string())
        );
        let cleared = set_paper_property(vault, "papers/text-prop", &prop.id, Some("   ")).unwrap();
        assert_eq!(cleared.custom_props.get(&prop.id), None);

        // Length guard rejects oversized values instead of silently truncating.
        let too_long = "x".repeat(TEXT_VALUE_MAX_CHARS + 1);
        assert!(set_paper_property(vault, "papers/text-prop", &prop.id, Some(&too_long)).is_err());

        // Text properties have no options to create.
        assert!(create_option_and_set(vault, "papers/text-prop", &prop.id, "nope", None).is_err());

        // Type is immutable across rename.
        let renamed = update_property(
            vault,
            &CustomProperty {
                property_type: "select".into(),
                name: "Lab Note 2".into(),
                ..prop.clone()
            },
        )
        .unwrap();
        assert_eq!(renamed.name, "Lab Note 2");
        assert_eq!(renamed.property_type, PROPERTY_TYPE_TEXT);

        // Unknown types are rejected up front.
        assert!(create_property(vault, "Bad", "number", vec![]).is_err());

        // Deleting the property clears the value from papers and the file.
        delete_property(vault, &prop.id).unwrap();
        assert!(list_properties(vault).unwrap().is_empty());
        let p = papers::get_by_path(vault, "papers/text-prop")
            .unwrap()
            .unwrap();
        assert!(p.custom_props.is_empty());
    }

    fn insert_test_paper_with_extra(
        vault: &Path,
        path: &str,
        id: &str,
        extra: Option<&str>,
        existing_props: HashMap<String, String>,
    ) {
        let mut paper = PaperRecord::local_pdf(id.into(), format!("Title {id}")).at_path(path);
        paper.extra = extra.map(str::to_string);
        paper.custom_props = existing_props;
        std::fs::create_dir_all(vault.join(path)).unwrap();
        papers::upsert_paper(vault, &paper).unwrap();
    }

    #[test]
    fn test_parse_extra_line_and_list_extra_fields() {
        assert_eq!(
            parse_extra_line("remark: 中文: a:b"),
            Some(("remark", "中文: a:b"))
        );
        assert_eq!(
            parse_extra_line("  Citation Key : smith:2099  "),
            Some(("Citation Key", "smith:2099"))
        );
        assert_eq!(
            parse_extra_line("TL;DR: short: summary"),
            Some(("TL;DR", "short: summary"))
        );
        assert_eq!(parse_extra_line("https://example.com/a:b"), None);
        assert_eq!(parse_extra_line("12:30"), None);
        assert_eq!(
            parse_extra_line("Notes on the main result (中文): summary"),
            Some(("Notes on the main result (中文)", "summary"))
        );
        assert_eq!(parse_extra_line(&format!("{}: x", "a".repeat(65))), None);
        assert_eq!(parse_extra_line("no colon here"), None);

        let dir = tempdir().unwrap();
        let vault = dir.path();
        crate::features::paper::catalog::schema::ensure_catalog(vault).unwrap();

        insert_test_paper_with_extra(
            vault,
            "papers/p1",
            "p1",
            Some(&format!(
                "remark: first: note\r\nTL;DR: {}\r\nhttps://example.com",
                "文".repeat(101)
            )),
            HashMap::new(),
        );
        insert_test_paper_with_extra(
            vault,
            "papers/p2",
            "p2",
            Some("Remark: second note\nempty_key:   "),
            HashMap::new(),
        );
        insert_test_paper_with_extra(
            vault,
            "papers/p3",
            "p3",
            Some("remark: a\nRemark: b\nTL;DR: second summary"),
            HashMap::new(),
        );

        let fields = list_extra_fields(vault).unwrap();
        assert_eq!(
            fields,
            vec![
                ExtraFieldSummary {
                    key: "remark".into(),
                    paper_count: 2,
                    duplicate_count: 1,
                    sample: "first: note".into(),
                },
                ExtraFieldSummary {
                    key: "TL;DR".into(),
                    paper_count: 2,
                    duplicate_count: 0,
                    sample: format!("{}…", "文".repeat(100)),
                },
            ]
        );
    }

    #[test]
    fn test_create_property_with_extra_copies_once_and_preserves_state() {
        let dir = tempdir().unwrap();
        let vault = dir.path();
        crate::features::paper::catalog::schema::ensure_catalog(vault).unwrap();

        let existing = create_property(vault, "Keep", "text", vec![]).unwrap();
        let mut keep_map = HashMap::new();
        keep_map.insert(existing.id.clone(), "untouched".into());

        let too_long_line = format!("remark: {}", "x".repeat(TEXT_VALUE_MAX_CHARS + 1));
        insert_test_paper_with_extra(
            vault,
            "papers/p1",
            "p1",
            Some("remark: 核心结论: A:B\r\nProject: alpha"),
            keep_map.clone(),
        );
        insert_test_paper_with_extra(
            vault,
            "papers/p2",
            "p2",
            Some("remark: a\nRemark: b\nproject: beta"),
            HashMap::new(),
        );
        insert_test_paper_with_extra(
            vault,
            "papers/p3",
            "p3",
            Some(&too_long_line),
            HashMap::new(),
        );
        insert_test_paper_with_extra(vault, "papers/p4", "p4", Some("remark:   "), HashMap::new());

        let fields = list_extra_fields(vault).unwrap();
        let preview = fields
            .iter()
            .find(|field| field.key.eq_ignore_ascii_case("remark"))
            .unwrap();
        assert_eq!((preview.paper_count, preview.duplicate_count), (1, 1));
        assert_eq!(preview.sample, "核心结论: A:B");

        // Select properties cannot import from Extra.
        assert!(
            create_property_with_extra(vault, "Bad", "select", vec![], Some("remark")).is_err()
        );

        // 1. Import `remark` into a user-named property "简记".
        let res_remark =
            create_property_with_extra(vault, "简记", "text", vec![], Some("remark")).unwrap();
        assert_eq!(res_remark.property.name, "简记");
        assert_eq!(res_remark.imported_count, preview.paper_count);
        assert!(!res_remark.file_write_failed);
        assert_eq!(res_remark.skipped_duplicate_count, 1);
        assert_eq!(res_remark.skipped_too_long_count, 1);

        let p1 = papers::get_by_path(vault, "papers/p1").unwrap().unwrap();
        assert_eq!(
            p1.custom_props
                .get(&res_remark.property.id)
                .map(String::as_str),
            Some("核心结论: A:B")
        );
        assert_eq!(
            p1.custom_props.get(&existing.id).map(String::as_str),
            Some("untouched")
        );
        // Extra stays verbatim.
        assert_eq!(
            p1.extra.as_deref(),
            Some("remark: 核心结论: A:B\r\nProject: alpha")
        );
        // Sidecar projected on disk.
        let sidecar = super::super::sidecar::read_sidecar(vault, "papers/p1").unwrap();
        assert_eq!(
            sidecar
                .custom_props
                .get(&res_remark.property.id)
                .map(String::as_str),
            Some("核心结论: A:B")
        );

        // Duplicate, too-long, and blank papers stay empty.
        for skipped in ["papers/p2", "papers/p3", "papers/p4"] {
            let p = papers::get_by_path(vault, skipped).unwrap().unwrap();
            assert!(!p.custom_props.contains_key(&res_remark.property.id));
        }

        // Subsequent edit leaves Extra untouched.
        let edited =
            set_paper_property(vault, "papers/p1", &res_remark.property.id, Some("edited"))
                .unwrap();
        assert_eq!(
            edited.extra.as_deref(),
            Some("remark: 核心结论: A:B\r\nProject: alpha")
        );

        // 2. Import a second arbitrary Extra field (`project`) to verify generality.
        let res_project =
            create_property_with_extra(vault, "所属课题", "text", vec![], Some("project")).unwrap();
        assert_eq!(res_project.imported_count, 2);
        assert_eq!(res_project.skipped_duplicate_count, 0);
        assert_eq!(
            papers::get_by_path(vault, "papers/p1")
                .unwrap()
                .unwrap()
                .custom_props
                .get(&res_project.property.id)
                .map(String::as_str),
            Some("alpha")
        );
        assert_eq!(
            papers::get_by_path(vault, "papers/p2")
                .unwrap()
                .unwrap()
                .custom_props
                .get(&res_project.property.id)
                .map(String::as_str),
            Some("beta")
        );
    }

    #[test]
    fn committed_import_reports_file_failure_without_losing_values() {
        let dir = tempdir().unwrap();
        let vault = dir.path();
        insert_test_paper_with_extra(vault, "papers/p1", "p1", Some("remark: ok"), HashMap::new());
        // A directory prevents atomic replacement of the properties file.
        fs::create_dir(properties_file_path(vault)).unwrap();
        let result =
            create_property_with_extra(vault, "Note", "text", vec![], Some("remark")).unwrap();
        assert!(result.file_write_failed);
        assert_eq!(list_properties(vault).unwrap().len(), 1);
        let row = papers::get_by_path(vault, "papers/p1").unwrap().unwrap();
        assert_eq!(row.custom_props[&result.property.id], "ok");
    }

    #[test]
    fn test_create_property_with_extra_rolls_back_on_batch_error() {
        let dir = tempdir().unwrap();
        let vault = dir.path();
        crate::features::paper::catalog::schema::ensure_catalog(vault).unwrap();

        insert_test_paper_with_extra(vault, "papers/p1", "p1", Some("remark: ok"), HashMap::new());
        insert_test_paper_with_extra(
            vault,
            "papers/p2",
            "p2",
            Some("remark: boom"),
            HashMap::new(),
        );
        // Put the corrupt row on the next page to exercise cross-page rollback.
        with_catalog(vault, |conn| {
            conn.execute(
                "WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i < 255)
                 INSERT INTO papers(path, id, type, title, extra, added_at, updated_at)
                 SELECT 'papers/p1-' || i, i, 'article', 'test', 'other: x', '', '' FROM seq",
                [],
            )?;
            conn.execute(
                "UPDATE papers SET custom_props_json = '{bad json' WHERE path = 'papers/p2'",
                [],
            )
            .map_err(AppError::from)?;
            Ok(())
        })
        .unwrap();

        assert!(create_property_with_extra(vault, "简记", "text", vec![], Some("remark")).is_err());
        // Neither the property nor the first paper's update was committed.
        assert!(list_properties(vault).unwrap().is_empty());
        let p1 = papers::get_by_path(vault, "papers/p1").unwrap().unwrap();
        assert!(p1.custom_props.is_empty());
    }
}
