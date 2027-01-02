use super::snapshot::SyncScope;
use crate::features::paper::identity::is_paper_marker_file;
use std::collections::HashSet;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Category {
    Pdf,
    Source,
    Attachments,
    Translation,
    Images,
}

impl Category {
    pub(super) fn enabled(self, scope: &SyncScope) -> bool {
        match self {
            Self::Pdf => scope.pdf,
            Self::Source => scope.source,
            Self::Attachments => scope.attachments,
            Self::Translation => scope.translation,
            Self::Images => scope.images,
        }
    }

    pub(super) fn is_directory(self) -> bool {
        matches!(
            self,
            Self::Source | Self::Attachments | Self::Translation | Self::Images
        )
    }
}

#[derive(Default)]
pub(super) struct PaperRoots {
    papers: HashSet<String>,
    collections: HashSet<String>,
}

pub(super) fn paper_roots<'a>(paths: impl IntoIterator<Item = &'a str>) -> PaperRoots {
    let papers: HashSet<String> = paths
        .into_iter()
        .filter(|path| path.starts_with("papers/"))
        .filter_map(|path| {
            let (parent, name) = path.rsplit_once('/')?;
            let main_pdf = name.rsplit_once('.').is_some_and(|(stem, ext)| {
                ext.eq_ignore_ascii_case("pdf")
                    && parent
                        .rsplit('/')
                        .next()
                        .is_some_and(|folder| stem.eq_ignore_ascii_case(folder))
            });
            (is_paper_marker_file(name) || main_pdf).then(|| parent.to_owned())
        })
        .collect();
    let collections = papers
        .iter()
        .flat_map(|path| {
            path.match_indices('/')
                .map(|(end, _)| path[..end].to_owned())
        })
        .collect();
    PaperRoots {
        papers,
        collections,
    }
}

fn enclosing_paper<'a>(path: &'a str, roots: &PaperRoots) -> Option<&'a str> {
    path.match_indices('/')
        .map(|(pos, _)| &path[..pos])
        .find(|prefix| roots.papers.contains(*prefix))
}

const REVIEW_CACHE: &str = "/openreview/reviews.json";

pub(super) fn has_review_cache<'a>(paths: impl IntoIterator<Item = &'a str>) -> bool {
    paths
        .into_iter()
        .any(|path| path.starts_with("papers/") && path.ends_with(REVIEW_CACHE))
}

/// Classify a vault-relative path and return the file or asset directory that
/// controls its scope. The first paper-internal directory owns its subtree.
pub(super) fn classify<'a>(path: &'a str, roots: &PaperRoots) -> Option<(Category, &'a str)> {
    let rest = path.strip_prefix("papers/")?;
    let (first_dir, _) = rest.split_once('/')?;
    let legacy = &path[.."papers/".len() + first_dir.len()];
    let root = enclosing_paper(path, roots)
        .or_else(|| (!roots.collections.contains(legacy)).then_some(legacy));
    if let Some(root) = root {
        let component = path[root.len() + 1..].split('/').next()?;
        let end = root.len() + 1 + component.len();
        match component {
            "source" => return Some((Category::Source, &path[..end])),
            "attachments" => return Some((Category::Attachments, &path[..end])),
            "translations" => return Some((Category::Translation, &path[..end])),
            "images" => {
                if let Some(sub) = path[end..]
                    .strip_prefix('/')
                    .and_then(|rest| rest.split('/').next())
                {
                    if crate::features::pdf::layout_images::REGION_IMAGE_SUBDIRS.contains(&sub) {
                        let sub_end = end + 1 + sub.len();
                        return Some((Category::Images, &path[..sub_end]));
                    }
                }
                return None;
            }
            "assets" | "marks" => return None,
            _ => {}
        }
    }
    let (parent, file) = path.rsplit_once('/')?;
    let (stem, ext) = file.rsplit_once('.')?;
    let (groups, folder) = parent.rsplit_once('/')?;
    if ext.eq_ignore_ascii_case("pdf")
        && (groups == "papers"
            || stem.eq_ignore_ascii_case(folder)
            || roots.papers.contains(parent))
    {
        return Some((Category::Pdf, path));
    }
    None
}

pub(super) fn excluded(scope: &SyncScope, path: &str, roots: &PaperRoots) -> bool {
    // Only a direct child of a paper is a cache. Preserve user files with
    // the same name under attachments, source, or a collection.
    if path
        .strip_suffix(REVIEW_CACHE)
        .is_some_and(|dir| enclosing_paper(path, roots) == Some(dir))
    {
        return true;
    }
    let Some((category, _)) = classify(path, roots) else {
        return false;
    };
    if category.enabled(scope) {
        return false;
    }
    // `is_all()` ignores `translation`, so a closed translation directory is
    // still excluded when PDF, source, and attachments are all on.
    matches!(category, Category::Translation) || !scope.is_all()
}
