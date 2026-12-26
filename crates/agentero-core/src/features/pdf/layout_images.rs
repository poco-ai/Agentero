//! Materialize per-category PNG crops for `source/layout-index.json` items
//! under `{paper}/images/{figures,tables,algorithms,formulas}/<id>.png`.
//!
//! Files at the root of `{paper}/images/` (written by MinerU / LlamaParse for
//! `PAPER.md`) are never modified or pruned here.

use super::layout_region::{LayoutIndexItem, LayoutIndexSection, LAYOUT_INDEX_FILE};
use crate::error::AppError;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::fs;
use std::path::Path;

/// Subdirectories under `{paper}/images/` owned by layout region extraction.
pub const REGION_IMAGE_SUBDIRS: &[&str] = &["figures", "tables", "algorithms", "formulas"];

/// Subdirectory name for one sidebar layout section.
pub fn section_subdir(section: &str) -> Option<&'static str> {
    match section {
        "figure" => Some("figures"),
        "table" => Some("tables"),
        "algorithm" => Some("algorithms"),
        "formula" => Some("formulas"),
        _ => None,
    }
}

/// Sanitize a region identifier into a safe PNG file stem.
fn sanitize_stem(id: &str) -> String {
    let mut out = String::with_capacity(id.len());
    for ch in id.trim().chars() {
        if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
            out.push(ch.to_ascii_lowercase());
        } else {
            out.push('-');
        }
    }
    let trimmed = out.trim_matches('-');
    if trimmed.is_empty() {
        "region".to_string()
    } else {
        trimmed.to_string()
    }
}

/// Paper-relative PNG path for a sidebar layout item.
pub fn region_image_rel(section: LayoutIndexSection, id: &str) -> String {
    let subdir = match section {
        LayoutIndexSection::Figure => "figures",
        LayoutIndexSection::Table => "tables",
        LayoutIndexSection::Algorithm => "algorithms",
        LayoutIndexSection::Formula => "formulas",
    };
    format!("images/{subdir}/{}.png", sanitize_stem(id))
}

fn region_image_rel_str(section: &str, id: &str) -> Option<String> {
    let subdir = section_subdir(section)?;
    Some(format!("images/{subdir}/{}.png", sanitize_stem(id)))
}

/// Check that a stored `image` path stays strictly inside one of the four
/// managed layout image subdirectories (no traversal, absolute paths, or extra nesting).
pub fn is_valid_region_image_rel(rel: &str) -> bool {
    if rel.contains('\\') || rel.contains('\0') || rel.contains(':') {
        return false;
    }
    let mut parts = rel.split('/');
    let (Some(root), Some(subdir), Some(file), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return false;
    };
    root == "images"
        && REGION_IMAGE_SUBDIRS.contains(&subdir)
        && !file.is_empty()
        && file != "."
        && file != ".."
        && file.ends_with(".png")
}

/// True when `paper_dir/rel` is a valid non-symlink regular file inside `paper_dir`.
pub fn existing_region_image_file(paper_dir: &Path, rel: &str) -> bool {
    if !is_valid_region_image_rel(rel) {
        return false;
    }
    let mut cur = paper_dir.to_path_buf();
    for seg in rel.split('/') {
        cur.push(seg);
        if fs::symlink_metadata(&cur).is_ok_and(|m| m.is_symlink()) {
            return false;
        }
    }
    cur.is_file()
}

/// Outcome of a layout image materialization pass.
#[derive(Debug, Default, Clone)]
pub struct MaterializeReport {
    pub written: usize,
    pub skipped: usize,
    pub pruned: usize,
    pub index_updated: bool,
    pub warnings: Vec<String>,
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
fn read_contained_pdf(paper_dir: &Path, pdf_path: &Path) -> Result<Vec<u8>, AppError> {
    if fs::symlink_metadata(pdf_path)?.is_symlink() {
        return Err(AppError::domain(
            "permission_denied",
            format!(
                "refusing to read layout images from symlinked PDF: {}",
                pdf_path.display()
            ),
        ));
    }
    let canonical_paper = paper_dir.canonicalize()?;
    let canonical_pdf = pdf_path.canonicalize()?;
    if !canonical_pdf.starts_with(&canonical_paper) {
        return Err(AppError::domain(
            "permission_denied",
            format!("PDF escapes paper directory: {}", pdf_path.display()),
        ));
    }
    Ok(fs::read(&canonical_pdf)?)
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
fn ensure_safe_subdir(paper_dir: &Path, rel: &str) -> Result<std::path::PathBuf, AppError> {
    let target = paper_dir.join(rel);
    let mut cur = paper_dir.to_path_buf();
    for seg in rel.split('/').take(2) {
        cur.push(seg);
        if fs::symlink_metadata(&cur).is_ok_and(|m| m.is_symlink()) {
            return Err(AppError::domain(
                "permission_denied",
                format!(
                    "refusing to write layout images through symlink: {}",
                    cur.display()
                ),
            ));
        }
    }
    if fs::symlink_metadata(&target).is_ok_and(|m| m.is_symlink()) {
        return Err(AppError::domain(
            "permission_denied",
            format!("refusing to overwrite symlink: {}", target.display()),
        ));
    }
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent)?;
    }
    Ok(target)
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
fn prune_stale_images(paper_dir: &Path, keep: &HashSet<String>) -> usize {
    let mut pruned = 0usize;
    let images_root = paper_dir.join("images");
    if fs::symlink_metadata(&images_root).is_ok_and(|m| m.is_symlink()) || !images_root.is_dir() {
        return 0;
    }
    for subdir in REGION_IMAGE_SUBDIRS {
        let dir = images_root.join(subdir);
        if fs::symlink_metadata(&dir).is_ok_and(|m| m.is_symlink()) || !dir.is_dir() {
            continue;
        }
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if fs::symlink_metadata(&path).is_ok_and(|m| m.is_symlink()) || !path.is_file() {
                continue;
            }
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if !name.ends_with(".png") {
                continue;
            }
            let rel = format!("images/{subdir}/{name}");
            if !keep.contains(&rel) && fs::remove_file(&path).is_ok() {
                pruned += 1;
            }
        }
    }
    pruned
}

/// Materialize PNG crops for typed [`LayoutIndexItem`]s (used when writing a
/// fresh `source/layout-index.json` from `layout_sidebar::write_layout_index`).
///
/// When `rebuild` is true, every item is re-rendered and stale PNGs in the four
/// managed subdirectories are pruned. When `rebuild` is false, only missing
/// files are rendered. Errors degrade into `report.warnings` so layout
/// analysis still completes without PDFium or on a bad page.
#[cfg(not(any(target_os = "ios", target_os = "android")))]
pub fn materialize_index_items(
    paper_dir: &Path,
    items: &mut [LayoutIndexItem],
    rebuild: bool,
) -> MaterializeReport {
    let mut report = MaterializeReport::default();
    if items.is_empty() {
        if rebuild {
            report.pruned = prune_stale_images(paper_dir, &HashSet::new());
        }
        return report;
    }
    let Some(pdf_path) = crate::features::paper::capabilities::probe_paper_caps(paper_dir).pdf_path
    else {
        return report;
    };

    let mut targets: Vec<(usize, String, super::render::RegionRenderRequest)> = Vec::new();
    let mut keep = HashSet::new();
    for (idx, item) in items.iter_mut().enumerate() {
        let rel = region_image_rel(item.section, &item.id);
        keep.insert(rel.clone());
        if !rebuild && existing_region_image_file(paper_dir, &rel) {
            item.image = Some(rel);
            report.skipped += 1;
            continue;
        }
        targets.push((
            idx,
            rel,
            super::render::RegionRenderRequest {
                page_1based: item.page,
                crop_xywh: Some([
                    item.bbox.x as f32,
                    item.bbox.y as f32,
                    item.bbox.w as f32,
                    item.bbox.h as f32,
                ]),
                max_px: Some(super::render::DEFAULT_RENDER_MAX_PX),
            },
        ));
    }

    if targets.is_empty() {
        if rebuild {
            report.pruned = prune_stale_images(paper_dir, &keep);
        }
        return report;
    }

    // Fail fast before reading large PDFs when PDFium is unavailable.
    if let Err(err) = super::open_library().map(|_| ()) {
        report
            .warnings
            .push(format!("layout image extraction skipped: {err}"));
        return report;
    }

    let pdf_bytes = match read_contained_pdf(paper_dir, &pdf_path) {
        Ok(bytes) => bytes,
        Err(err) => {
            report
                .warnings
                .push(format!("read pdf for layout images: {err}"));
            return report;
        }
    };
    let requests: Vec<_> = targets.iter().map(|(_, _, r)| *r).collect();
    let rendered = match super::render::render_regions_png(&pdf_bytes, &requests) {
        Ok(list) => list,
        Err(err) => {
            report
                .warnings
                .push(format!("render layout images failed: {err}"));
            return report;
        }
    };

    for ((idx, rel, _), outcome) in targets.into_iter().zip(rendered) {
        match outcome {
            Ok(page) => match ensure_safe_subdir(paper_dir, &rel)
                .and_then(|dest| crate::fs::atomic_write(&dest, &page.png).map_err(Into::into))
            {
                Ok(()) => {
                    items[idx].image = Some(rel);
                    report.written += 1;
                }
                Err(err) => {
                    report
                        .warnings
                        .push(format!("write layout image {rel}: {err}"));
                }
            },
            Err(err) => {
                report
                    .warnings
                    .push(format!("render layout image {rel}: {err}"));
            }
        }
    }

    if rebuild {
        report.pruned = prune_stale_images(paper_dir, &keep);
    }
    report
}

#[cfg(any(target_os = "ios", target_os = "android"))]
pub fn materialize_index_items(
    _paper_dir: &Path,
    _items: &mut [LayoutIndexItem],
    _rebuild: bool,
) -> MaterializeReport {
    MaterializeReport::default()
}

/// Ensure `source/layout-index.json` has materialized PNG crops for its items.
///
/// When `rebuild` is false (auto-backfill on `paper regions`, cache hits, and
/// post-sync recovery), returns quickly without loading the PDF if every item
/// already points to an existing managed PNG. When `rebuild` is true, renders
/// all items fresh and prunes stale files inside the four managed subdirs.
/// Preserves `source.generatedAt` and unknown fields in `layout-index.json`.
#[cfg(not(any(target_os = "ios", target_os = "android")))]
pub fn sync_layout_index_images(
    paper_dir: &Path,
    rebuild: bool,
) -> Result<MaterializeReport, AppError> {
    let mut report = MaterializeReport::default();
    let index_path = paper_dir.join("source").join(LAYOUT_INDEX_FILE);
    if !index_path.is_file() || fs::symlink_metadata(&index_path).is_ok_and(|m| m.is_symlink()) {
        return Ok(report);
    }
    let raw = fs::read_to_string(&index_path)?;
    let mut doc: Value = serde_json::from_str(&raw)?;
    if doc.get("schemaVersion").and_then(Value::as_u64) != Some(1) {
        return Ok(report);
    }
    let Some(items) = doc.get_mut("items").and_then(Value::as_array_mut) else {
        return Ok(report);
    };

    let mut targets: Vec<(usize, String, super::render::RegionRenderRequest)> = Vec::new();
    let mut keep = HashSet::new();
    let mut dirty = false;

    for (idx, item) in items.iter_mut().enumerate() {
        let (Some(id), Some(section), Some(page), Some(bbox)) = (
            item.get("id").and_then(Value::as_str),
            item.get("section").and_then(Value::as_str),
            item.get("page").and_then(Value::as_u64),
            item.get("bbox"),
        ) else {
            continue;
        };
        let Some(rel) = region_image_rel_str(section, id) else {
            continue;
        };
        keep.insert(rel.clone());
        let existing_rel = item.get("image").and_then(Value::as_str).map(str::to_owned);
        let file_ok = existing_region_image_file(paper_dir, &rel);
        if !rebuild && file_ok {
            if existing_rel.as_deref() != Some(rel.as_str()) {
                item["image"] = json!(rel);
                dirty = true;
            }
            report.skipped += 1;
            continue;
        }
        let (Some(x), Some(y), Some(w), Some(h)) = (
            bbox.get("x").and_then(Value::as_f64),
            bbox.get("y").and_then(Value::as_f64),
            bbox.get("w").and_then(Value::as_f64),
            bbox.get("h").and_then(Value::as_f64),
        ) else {
            continue;
        };
        targets.push((
            idx,
            rel,
            super::render::RegionRenderRequest {
                page_1based: page as u32,
                crop_xywh: Some([x as f32, y as f32, w as f32, h as f32]),
                max_px: Some(super::render::DEFAULT_RENDER_MAX_PX),
            },
        ));
    }

    if !targets.is_empty() {
        if let Some(pdf_path) =
            crate::features::paper::capabilities::probe_paper_caps(paper_dir).pdf_path
        {
            if let Err(err) = super::open_library().map(|_| ()) {
                report
                    .warnings
                    .push(format!("layout image extraction skipped: {err}"));
            } else {
                let pdf_bytes = read_contained_pdf(paper_dir, &pdf_path)?;
                let requests: Vec<_> = targets.iter().map(|(_, _, r)| *r).collect();
                match super::render::render_regions_png(&pdf_bytes, &requests) {
                    Ok(rendered) => {
                        for ((idx, rel, _), outcome) in targets.into_iter().zip(rendered) {
                            match outcome {
                                Ok(page) => {
                                    match ensure_safe_subdir(paper_dir, &rel).and_then(|dest| {
                                        crate::fs::atomic_write(&dest, &page.png)
                                            .map_err(Into::into)
                                    }) {
                                        Ok(()) => {
                                            if items[idx].get("image").and_then(Value::as_str)
                                                != Some(rel.as_str())
                                            {
                                                items[idx]["image"] = json!(rel);
                                                dirty = true;
                                            }
                                            report.written += 1;
                                        }
                                        Err(err) => {
                                            report
                                                .warnings
                                                .push(format!("write layout image {rel}: {err}"));
                                        }
                                    }
                                }
                                Err(err) => {
                                    report
                                        .warnings
                                        .push(format!("render layout image {rel}: {err}"));
                                }
                            }
                        }
                        if rebuild {
                            report.pruned = prune_stale_images(paper_dir, &keep);
                        }
                    }
                    Err(err) => {
                        report
                            .warnings
                            .push(format!("render layout images failed: {err}"));
                    }
                }
            }
        }
    } else if rebuild {
        report.pruned = prune_stale_images(paper_dir, &keep);
    }

    if dirty {
        let mut body = serde_json::to_string_pretty(&doc)?;
        body.push('\n');
        crate::fs::atomic_write(&index_path, body.as_bytes())?;
        report.index_updated = true;
    }

    Ok(report)
}

#[cfg(any(target_os = "ios", target_os = "android"))]
pub fn sync_layout_index_images(
    _paper_dir: &Path,
    _rebuild: bool,
) -> Result<MaterializeReport, AppError> {
    Ok(MaterializeReport::default())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::features::pdf::tiny_pdf;

    #[test]
    fn validates_region_image_paths_strictly() {
        assert!(is_valid_region_image_rel("images/figures/figure-1.png"));
        assert!(is_valid_region_image_rel("images/tables/table-2.png"));
        assert!(is_valid_region_image_rel(
            "images/algorithms/algorithm-1.png"
        ));
        assert!(is_valid_region_image_rel("images/formulas/formula-3.png"));
        assert!(!is_valid_region_image_rel("images/hash.png"));
        assert!(!is_valid_region_image_rel("images/figures/../secret.png"));
        assert!(!is_valid_region_image_rel("images/figures/a/b.png"));
        assert!(!is_valid_region_image_rel("assets/figure-1.png"));
        assert!(!is_valid_region_image_rel("images/figures/figure-1.jpg"));
    }

    #[test]
    fn backfills_missing_images_and_preserves_body_parse_images() {
        let dir = tempfile::tempdir().unwrap();
        let paper = dir.path();
        fs::create_dir_all(paper.join("source")).unwrap();
        fs::create_dir_all(paper.join("images/figures")).unwrap();
        fs::write(paper.join("paper.pdf"), tiny_pdf("Figure 1: Test")).unwrap();
        // Body-parse image at images/ root must remain untouched.
        fs::write(paper.join("images/mineru-raw.jpg"), b"keep-me").unwrap();
        // Stale image in managed subdir must be pruned on rebuild.
        fs::write(paper.join("images/figures/stale.png"), b"old").unwrap();

        let index = json!({
            "schemaVersion": 1,
            "source": {
                "mode": "sidebar",
                "from": "layout.json",
                "generatedAt": "2026-12-25T00:00:00.000Z",
                "minScore": 0.3
            },
            "items": [
                {
                    "id": "figure-1",
                    "stableKey": "p1:figure:1",
                    "kind": "image",
                    "section": "figure",
                    "page": 1,
                    "pageIndex": 0,
                    "bbox": { "x": 0.05, "y": 0.1, "w": 0.6, "h": 0.5 },
                    "score": 0.9,
                    "title": "Figure 1: Test",
                    "layoutRegionId": "r1"
                },
                {
                    "id": "formula-1",
                    "stableKey": "p1:formula:1",
                    "kind": "formula",
                    "section": "formula",
                    "page": 1,
                    "pageIndex": 0,
                    "bbox": { "x": 0.1, "y": 0.2, "w": 0.5, "h": 0.2 },
                    "score": 0.85,
                    "layoutRegionId": "r2"
                }
            ]
        });
        fs::write(
            paper.join("source/layout-index.json"),
            serde_json::to_string_pretty(&index).unwrap(),
        )
        .unwrap();

        // First call with rebuild=true writes both PNGs, stamps `image`, prunes stale.png.
        let r1 = sync_layout_index_images(paper, true).unwrap();
        assert_eq!(r1.written, 2);
        assert_eq!(r1.pruned, 1);
        assert!(r1.index_updated);
        assert!(paper.join("images/figures/figure-1.png").is_file());
        assert!(paper.join("images/formulas/formula-1.png").is_file());
        assert!(!paper.join("images/figures/stale.png").exists());
        assert_eq!(
            fs::read(paper.join("images/mineru-raw.jpg")).unwrap(),
            b"keep-me"
        );

        // Second call with rebuild=false is a fast no-op.
        let r2 = sync_layout_index_images(paper, false).unwrap();
        assert_eq!(r2.written, 0);
        assert_eq!(r2.skipped, 2);
        assert!(!r2.index_updated);

        // Removing one PNG triggers automatic backfill of only the missing file.
        fs::remove_file(paper.join("images/formulas/formula-1.png")).unwrap();
        let r3 = sync_layout_index_images(paper, false).unwrap();
        assert_eq!(r3.written, 1);
        assert_eq!(r3.skipped, 1);
        assert!(paper.join("images/formulas/formula-1.png").is_file());
        let saved: Value = serde_json::from_str(
            &fs::read_to_string(paper.join("source/layout-index.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(
            saved["items"][0]["image"].as_str(),
            Some("images/figures/figure-1.png")
        );
        assert_eq!(
            saved["items"][1]["image"].as_str(),
            Some("images/formulas/formula-1.png")
        );
        assert_eq!(
            saved["source"]["generatedAt"].as_str(),
            Some("2026-12-25T00:00:00.000Z")
        );
    }

    #[cfg(all(unix, not(any(target_os = "ios", target_os = "android"))))]
    #[test]
    fn refuses_symlinked_pdf_during_backfill() {
        let dir = tempfile::tempdir().unwrap();
        let outside = dir.path().join("outside");
        let paper = dir.path().join("paper");
        fs::create_dir_all(&outside).unwrap();
        fs::create_dir_all(paper.join("source")).unwrap();
        let secret_pdf = outside.join("secret.pdf");
        fs::write(&secret_pdf, tiny_pdf("Secret content")).unwrap();
        std::os::unix::fs::symlink(&secret_pdf, paper.join("paper.pdf")).unwrap();

        let index = json!({
            "schemaVersion": 1,
            "source": {
                "mode": "sidebar",
                "from": "layout.json",
                "generatedAt": "2026-12-25T00:00:00.000Z",
                "minScore": 0.3
            },
            "items": [
                {
                    "id": "figure-1",
                    "stableKey": "p1:figure:1",
                    "kind": "image",
                    "section": "figure",
                    "page": 1,
                    "pageIndex": 0,
                    "bbox": { "x": 0.1, "y": 0.1, "w": 0.5, "h": 0.5 },
                    "score": 0.9,
                    "title": "Figure 1",
                    "layoutRegionId": "r1"
                }
            ]
        });
        fs::write(
            paper.join("source/layout-index.json"),
            serde_json::to_string_pretty(&index).unwrap(),
        )
        .unwrap();

        let err = sync_layout_index_images(&paper, false).unwrap_err();
        assert_eq!(err.code(), "permission_denied");
        assert!(!paper.join("images/figures/figure-1.png").exists());
    }
}
