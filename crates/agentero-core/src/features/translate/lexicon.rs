//! Read-only, indexed lookup in the dictionary shipped with the desktop app.
use crate::error::AppError;
use rusqlite::{Connection, OpenFlags};
use serde::Serialize;
use std::path::Path;

#[derive(Debug, Clone, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct DictionaryEntry {
    pub word: String,
    pub phonetic: String,
    pub translation: String,
    pub definition: String,
    pub source: String,
    pub source_url: String,
}

pub fn lookup(path: &Path, query: &str, target: &str) -> Result<Vec<DictionaryEntry>, AppError> {
    Ok(lookup_many(path, &[query.to_owned()], target)?
        .pop()
        .unwrap_or_default())
}

/// Reuse one read-only connection and prepared statement for a sentence.
pub fn lookup_many(
    path: &Path,
    queries: &[String],
    target: &str,
) -> Result<Vec<Vec<DictionaryEntry>>, AppError> {
    if queries.is_empty() || !matches!(target, "en" | "zh-CN") {
        return Ok(vec![vec![]; queries.len()]);
    }
    let db = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    let mut stmt = db.prepare("SELECT word, phonetic, translation, definition, source, source_url FROM entries WHERE lookup = ?1 OR (NOT EXISTS(SELECT 1 FROM entries WHERE lookup = ?1) AND lookup IN (SELECT canonical FROM aliases WHERE lookup = ?1 LIMIT 2)) ORDER BY priority DESC LIMIT 4")?;
    queries
        .iter()
        .map(|query| {
            let query = super::glossary::lookup_key(query);
            if query.is_empty() || query.chars().count() > 80 {
                return Ok(vec![]);
            }
            let mut entries = stmt
                .query_map([&query], |row| {
                    Ok(DictionaryEntry {
                        word: row.get(0)?,
                        phonetic: row.get(1)?,
                        translation: row.get(2)?,
                        definition: row.get(3)?,
                        source: row.get(4)?,
                        source_url: row.get(5)?,
                    })
                })?
                .collect::<Result<Vec<_>, _>>()?;
            entries.retain(|e| {
                if target == "en" {
                    !e.definition.is_empty()
                } else {
                    !e.translation.is_empty()
                }
            });
            Ok(entries)
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn indexed_lookup_is_case_insensitive_and_never_executes_query_text() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("dictionary.sqlite");
        let db = Connection::open(&path).unwrap();
        db.execute_batch("CREATE TABLE entries(lookup TEXT, word TEXT, phonetic TEXT, translation TEXT, definition TEXT, source TEXT, source_url TEXT, priority INTEGER); CREATE INDEX lookup_index ON entries(lookup); CREATE TABLE aliases(lookup TEXT, canonical TEXT); INSERT INTO aliases VALUES('examples','example'); INSERT INTO entries VALUES('example','example','','示例','an illustration','test','https://example.org',0);").unwrap();
        db.execute_batch("INSERT INTO entries VALUES('llm as a judge','LLM-as-a-Judge','','大模型评审','model evaluation','test','https://example.org',10);").unwrap();
        drop(db);
        assert_eq!(
            lookup(&path, " Example ", "zh-CN").unwrap()[0].word,
            "example"
        );
        assert!(lookup(&path, "' OR 1=1 --", "zh-CN").unwrap().is_empty());
        assert!(lookup(&path, "example", "fr").unwrap().is_empty());
        for query in ["LLM-as-a-Judge", "llm as a judge", "LLM‑as‑a‑Judge"] {
            assert_eq!(
                lookup(&path, query, "zh-CN").unwrap()[0].translation,
                "大模型评审"
            );
        }
        assert_eq!(
            lookup(&path, "examples", "zh-CN").unwrap()[0].word,
            "example"
        );
    }
}
