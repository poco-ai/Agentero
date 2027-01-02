#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OutputFormat {
    Text,
    Json,
}

use crate::{interface, style::Style};
use serde_json::Value;
use std::io::{self, IsTerminal, Write};

/// Use only positions that the operation actually returned.
fn position(locator: &Value) -> String {
    let mut parts = vec![];
    if let Some(page) = locator["page"].as_u64() {
        parts.push(format!("p.{page}"));
    }
    for field in ["section", "region"] {
        if let Some(value) = locator[field].as_str() {
            parts.push(value.to_owned());
        }
    }
    if let Some(from) = locator["line_from"].as_u64() {
        let to = locator["line_to"].as_u64().unwrap_or(from);
        parts.push(if to == from {
            format!("L{from}")
        } else {
            format!("L{from}-{to}")
        });
    }
    parts.join(" · ")
}

pub fn show_candidates(details: &Value, source: Option<&str>, part: Option<&str>) -> bool {
    let Some(rows) = details["candidates"]
        .as_array()
        .filter(|rows| !rows.is_empty())
    else {
        return false;
    };
    let prefix = interface::prefix();
    let mut first = None;
    for (i, row) in rows.iter().enumerate() {
        let loc = row.get("locator").unwrap_or(row);
        let mut label = position(loc);
        if let (Some(start), Some(end)) = (loc["char_from"].as_u64(), loc["char_to"].as_u64()) {
            label.push_str(&format!(" · chars {start}-{end}"));
        }
        if let Some(handle) = row["read_ref"].as_str() {
            label.push_str(&format!(" · {handle}"));
            first.get_or_insert_with(|| format!("{prefix} read {handle}"));
        } else if let (Some(path), Some(from)) = (source, loc["line_from"].as_u64()) {
            let to = loc["line_to"].as_u64().unwrap_or(from);
            let lines = format!("--lines {from}-{to}");
            if path
                .chars()
                .all(|c| c.is_alphanumeric() || "/._-".contains(c))
                && path != "-"
            {
                let part = part
                    .filter(|part| *part != "auto")
                    .map(|s| format!(" --part {s}"))
                    .unwrap_or_default();
                first.get_or_insert_with(|| format!("{prefix} read {path}{part} {lines}"));
            } else {
                label.push_str(&format!(" · {lines}"));
            }
        }
        if let Some(name) = row.as_str().or_else(|| row["path"].as_str()) {
            label.push_str(name);
        }
        if label.is_empty() {
            label = loc.to_string();
        }
        eprintln!("{}. {label}", i + 1);
    }
    if let Some(cmd) = first {
        eprintln!("To read the first match, run: {cmd}");
    } else {
        eprintln!("Choose a location or use --json to inspect candidate details.");
    }
    true
}

pub fn print(
    path: &str,
    mut data: Value,
    json_mode: bool,
    plain: bool,
    style: Style,
) -> io::Result<()> {
    if path == "mcp serve" {
        return Ok(());
    }
    let lines = data.as_object_mut().and_then(|obj| obj.remove("lines"));
    let mut stdout = io::stdout().lock();
    if json_mode {
        return writeln!(stdout, "{data}");
    }
    if let Some(cursor) = data["next_cursor"].as_str() {
        let state = if data["truncated"] == true {
            "Output truncated"
        } else {
            "More results"
        };
        eprintln!("{state}. Repeat the same command with --cursor {cursor}");
    } else if data["truncated"] == true {
        eprintln!("Output truncated. Narrow the selection to a page or section.");
    }
    if data["preview"] == true && path != "paper update" {
        eprintln!("Preview only — no changes written.");
    } else if data["changed"] == false {
        eprintln!("No changes.");
    }
    if plain {
        // `search` and `paper regions` print a turn `read_ref` when hosted or
        // the durable `cite` otherwise; `paper search` prints the
        // importable identifier for piping into `paper import id`.
        for item in data["items"].as_array().into_iter().flatten() {
            let value = match path {
                "search" | "paper regions" => {
                    item["read_ref"].as_str().or_else(|| item["cite"].as_str())
                }
                "paper search" => item["identifier"].as_str(),
                _ => item["id"].as_str(),
            };
            if let Some(id) = value {
                writeln!(stdout, "{id}")?;
            }
        }
        Ok(())
    } else if compact(path) {
        render(&mut stdout, path, &data, style)
    } else if let Some(raw) = data["text"].as_str().or_else(|| data["content"].as_str()) {
        write!(stdout, "{raw}")
    } else if let Some(lines) = lines.as_ref().and_then(Value::as_array) {
        for line in lines.iter().filter_map(Value::as_str) {
            writeln!(stdout, "{line}")?;
        }
        Ok(())
    } else if let Some(items) = data["items"]
        .as_array()
        .or_else(|| data["tools"].as_array())
    {
        for item in items {
            if item["outcome"] == "failed" {
                writeln!(
                    stdout,
                    "Failed: {}",
                    join(&[text(item, "id"), text(item, "path"), text(item, "message")])
                )?;
                continue;
            }
            // `identifier` beats `source` as a label: for search/discover
            // candidates the identifier is what the user pastes into
            // `paper import id`, while the source is supporting metadata.
            let label = ["id", "path", "identifier", "region", "name", "source"]
                .iter()
                .find_map(|k| item[k].as_str());
            let detail = [
                "title",
                "excerpt",
                "outcome",
                "description",
                "name",
                "message",
            ]
            .iter()
            .find_map(|k| item[k].as_str())
            .unwrap_or("");
            if let Some(label) = label {
                write!(stdout, "{}", style.path(label))?;
                if !detail.is_empty() && detail != label {
                    write!(stdout, "  {detail}")?;
                }
                writeln!(stdout)?;
                if let Some(image) = item["image"].as_str() {
                    writeln!(stdout, "  {}", style.dim(image))?;
                }
                if let Some(cite) = item["cite"].as_str() {
                    writeln!(stdout, "  {}", style.dim(cite))?;
                }
            } else {
                writeln!(stdout, "{item}")?;
            }
        }
        Ok(())
    } else if let Some(obj) = data.as_object() {
        for (key, value) in obj {
            if value.is_null() || key == "data_base64" {
                continue;
            }
            write!(stdout, "{}  ", style.bold(key))?;
            if let Some(text) = value.as_str() {
                writeln!(stdout, "{text}")?;
            } else {
                writeln!(stdout, "{value}")?;
            }
        }
        Ok(())
    } else {
        writeln!(stdout, "{data}")
    }
}

// Only switch hosted defaults when the text view carries the next-step data.
pub fn compact(path: &str) -> bool {
    path.starts_with("workflow ")
        || matches!(
            path,
            "read"
                | "search"
                | "paper list"
                | "paper get"
                | "paper search"
                | "paper update"
                | "paper regions"
                | "paper relations"
                | "annotation list"
                | "paper render"
                | "job list"
                | "job status"
                | "job wait"
                | "job cancel"
        )
}

fn text<'a>(data: &'a Value, key: &str) -> &'a str {
    data[key].as_str().unwrap_or("").trim()
}

fn join(values: &[&str]) -> String {
    values
        .iter()
        .copied()
        .filter(|v| !v.is_empty())
        .collect::<Vec<_>>()
        .join("  ")
}

fn strings(value: &Value) -> String {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect::<Vec<_>>()
        .join(", ")
}

fn render(out: &mut impl Write, path: &str, data: &Value, style: Style) -> io::Result<()> {
    if path == "job list" {
        for item in data["items"].as_array().into_iter().flatten() {
            writeln!(
                out,
                "{}",
                join(&[
                    &style.dim(text(item, "id")),
                    text(item, "workflow"),
                    text(item, "state"),
                    text(item, "target"),
                    &item["progress"]
                        .as_u64()
                        .map(|p| format!("{p}%"))
                        .unwrap_or_default(),
                    text(item, "phase"),
                ])
            )?;
        }
        return Ok(());
    }
    if path == "workflow review" && data["state"] == "preview" {
        writeln!(out, "{}", crate::commands::workflow::preview_text(data))?;
        return Ok(());
    }
    if path.starts_with("workflow ") || matches!(path, "job status" | "job wait" | "job cancel") {
        writeln!(
            out,
            "{}",
            join(&[
                &style.bold(text(data, "workflow")),
                text(data, "state"),
                &style.dim(text(data, "id")),
            ])
        )?;
        let target = text(data, "target");
        if !target.is_empty() {
            writeln!(out, "target  {}", style.path(target))?;
        }
        if let Some(progress) = data["progress"].as_u64() {
            writeln!(out, "progress  {progress}%")?;
        }
        let phase = text(data, "phase");
        if !phase.is_empty() {
            writeln!(out, "phase  {phase}")?;
        }
        if let Some(deps) = data["depends_on"].as_array().filter(|d| !d.is_empty()) {
            writeln!(out, "depends_on  {}", strings(&Value::Array(deps.clone())))?;
        }
        if !data["result"].is_null() {
            writeln!(out, "result  {}", data["result"])?;
        }
        if !data["error"].is_null() {
            writeln!(
                out,
                "error  {}",
                join(&[
                    text(&data["error"], "code"),
                    text(&data["error"], "message")
                ])
            )?;
        }
        return Ok(());
    }
    match path {
        "read" => return read(out, data),
        "paper get" => return paper(out, data, style),
        "paper update" => {
            let preview = data["preview"] == true;
            let edits = data["_changed_fields"].as_array();
            let label = match (preview, edits) {
                (true, _) => "Preview only — no changes written.",
                (false, Some(v)) if v.is_empty() => "Metadata unchanged",
                (false, Some(_)) => "Updated",
                (false, None) => "Saved",
            };
            writeln!(out, "{label} {}", style.path(text(data, "path")))?;
            if let Some(keys) = edits {
                if preview && keys.is_empty() {
                    writeln!(out, "  Metadata unchanged")?;
                }
                for key in keys.iter().filter_map(Value::as_str) {
                    let val = if key == "authors" {
                        strings(&data[key])
                    } else {
                        text(data, key).to_owned()
                    };
                    writeln!(
                        out,
                        "  {key}: {}",
                        if val.is_empty() { "(cleared)" } else { &val }
                    )?;
                }
            }
            return Ok(());
        }
        "paper render" => {
            if let Some(file) = data["output"].as_str() {
                writeln!(out, "Saved {}", style.path(file))?;
            } else {
                eprintln!("No file saved. Repeat with --output PATH to save the PNG or --json for inline data.");
            }
            return writeln!(
                out,
                "Page {} · {} × {} · PNG",
                data["page"], data["width"], data["height"]
            );
        }
        "paper relations" => writeln!(
            out,
            "Coverage: {} · {}",
            text(data, "coverage"),
            text(data, "cache_state")
        )?,
        _ => {}
    }
    for item in data["items"].as_array().into_iter().flatten() {
        let title = text(item, "title");
        let location = position(&item["locator"]);
        let handle = text(item, "read_ref");
        let row = match path {
            "paper list" => join(&[&style.path(text(item, "path")), title, text(item, "state")]),
            "paper search" => {
                let id = text(item, "identifier");
                writeln!(out, "{}  {}", style.path(id), style.bold(title))?;
                let mut meta: Vec<String> = Vec::new();
                if let Some(authors) = item["authors"].as_array() {
                    let names: Vec<&str> = authors.iter().filter_map(Value::as_str).collect();
                    if !names.is_empty() {
                        let summary = if names.len() > 2 {
                            format!("{} et al.", names[0])
                        } else {
                            names.join(", ")
                        };
                        meta.push(summary);
                    }
                }
                if let Some(year) = item["year"].as_i64() {
                    meta.push(year.to_string());
                }
                let venue = text(item, "venue");
                if !venue.is_empty() {
                    meta.push(venue.to_string());
                }
                if let Some(cites) = item["citationCount"].as_i64() {
                    meta.push(format!("{cites} cites"));
                }
                if item["isOpenAccess"] == true || item["pdfUrl"].is_string() {
                    meta.push("OA PDF".to_string());
                }
                let sources = strings(&item["sources"]);
                let source_label = if !sources.is_empty() {
                    format!("[{sources}]")
                } else {
                    let src = text(item, "source");
                    if src.is_empty() {
                        String::new()
                    } else {
                        format!("[{src}]")
                    }
                };
                if !source_label.is_empty() {
                    meta.push(source_label);
                }
                if !meta.is_empty() {
                    writeln!(out, "  {}", style.dim(&meta.join(" · ")))?;
                }
                continue;
            }
            "paper regions" => {
                writeln!(
                    out,
                    "{}",
                    join(&[
                        text(item, "region"),
                        &format!("p.{}", item["page"]),
                        handle,
                        if title.is_empty() {
                            text(item, "caption")
                        } else {
                            title
                        }
                    ])
                )?;
                if let Some(image) = item["image"].as_str() {
                    writeln!(out, "  {}", style.path(image))?;
                }
                continue;
            }
            "paper relations" => join(&[title, text(item, "paper"), text(item, "identifier")]),
            "annotation list" => {
                let excerpt = ["quote", "comment", "question", "translation"]
                    .iter()
                    .map(|k| text(item, k))
                    .find(|v| !v.is_empty())
                    .unwrap_or("");
                let mut chars = excerpt.chars();
                let mut preview = chars.by_ref().take(160).collect::<String>();
                if chars.next().is_some() {
                    preview.push('…');
                }
                join(&[text(item, "id"), text(item, "kind"), &location, &preview])
            }
            "search" => join(&[
                text(item, "source"),
                &location,
                handle,
                text(item, "excerpt"),
            ]),
            _ => unreachable!("missing list presentation"),
        };
        writeln!(out, "{row}")?;
    }
    Ok(())
}

fn read(out: &mut impl Write, data: &Value) -> io::Result<()> {
    let source = text(data, "source");
    let terminal = io::stdout().is_terminal();
    let mut info = |line: &str| -> io::Result<()> {
        if terminal {
            writeln!(out, "{line}")
        } else {
            writeln!(io::stderr().lock(), "{line}")
        }
    };
    let locations = data["evidence"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|e| join(&[&position(&e["locator"]), text(e, "read_ref")]))
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>();
    if !source.is_empty() {
        info(&join(&[source, &locations.join(", ")]))?;
    }
    if let Some(coverage) = data["coverage"].as_object() {
        let available = coverage
            .iter()
            .filter_map(|(k, v)| (v == true).then_some(k.as_str()))
            .collect::<Vec<_>>();
        let pages = coverage
            .get("page_count")
            .and_then(Value::as_u64)
            .map(|n| format!(" · {n} page{}", if n == 1 { "" } else { "s" }))
            .unwrap_or_default();
        info(&format!(
            "Available: {}{pages}",
            if available.is_empty() {
                "metadata only".into()
            } else {
                available.join(", ")
            }
        ))?;
    }
    let outline = strings(&data["outline"]);
    if !outline.is_empty() {
        info(&format!("Sections: {outline}"))?;
    }
    let attachment_pdfs = strings(&data["metadata"]["assets"]["attachment_pdfs"]);
    if !attachment_pdfs.is_empty() {
        info(&format!("Attachment PDFs: {attachment_pdfs}"))?;
    }
    let start = &data["section_start"];
    if let Some(page) = start["page"].as_u64() {
        info(&join(&[
            &format!("Heading on p.{page}"),
            text(start, "read_ref"),
        ]))?;
    }
    for entry in data["entries"].as_array().into_iter().flatten() {
        writeln!(out, "{}", text(entry, "path"))?;
    }
    if let Some(body) = data["text"].as_str() {
        write!(out, "{body}")?;
    }
    Ok(())
}

fn paper(out: &mut impl Write, data: &Value, style: Style) -> io::Result<()> {
    writeln!(
        out,
        "{}",
        join(&[
            &style.bold(text(data, "title")),
            &style.path(text(data, "path"))
        ])
    )?;
    let publication = join(&[
        &strings(&data["authors"]),
        text(data, "venue"),
        text(data, "date"),
    ]);
    if !publication.is_empty() {
        writeln!(out, "{publication}")?;
    }
    for (label, key) in [
        ("DOI", "doi"),
        ("arXiv", "arxiv"),
        ("State", "state"),
        ("Status", "status"),
    ] {
        let val = text(data, key);
        if !val.is_empty() {
            writeln!(out, "{label}: {val}")?;
        }
    }
    let tags = strings(&data["tags"]);
    if !tags.is_empty() {
        writeln!(out, "Tags: {tags}")?;
    }
    if let Some(assets) = data["assets"].as_object() {
        for (kind, value) in assets {
            if kind == "folder" {
                continue;
            }
            if let Some(file) = value.as_str() {
                writeln!(out, "{kind}: {}", style.path(file))?;
            } else if let Some(files) = value.as_array() {
                let list = files
                    .iter()
                    .filter_map(Value::as_str)
                    .map(|file| style.path(file))
                    .collect::<Vec<_>>()
                    .join(", ");
                if !list.is_empty() {
                    writeln!(out, "{kind}: {list}")?;
                }
            }
        }
    }
    Ok(())
}
