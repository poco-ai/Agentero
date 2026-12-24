//! Content-pinned fonts used by the viewer and background PDF typesetter.
use super::download::{download_verified, Verification};
use crate::core::{
    error::{AppError, CommandError},
    fs::atomic_write,
    http,
};
use futures_util::{stream, StreamExt};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs, io,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, Weak},
    time::Duration,
};
use tauri::Manager;
use tokio::sync::OnceCell;

const REVISION: &str = "b956e9333a4e53ed9753c296877af6c7074d7b23";
const UPSTREAM: &str = "1eeeec2a63b05fe6fe7a1f45f0955a8fa98793c4";

#[derive(Clone, Copy, PartialOrd, Ord, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub enum ReflowFontRole {
    Regular,
    Bold,
    Italic,
    BoldItalic,
    Cjk,
    CjkBold,
}

struct Font {
    role: ReflowFontRole,
    name: &'static str,
    bytes: u64,
    sha256: &'static str,
}

const FONTS: &[Font; 6] = &[
    Font {
        role: ReflowFontRole::Regular,
        name: "NotoSerif-Regular.ttf",
        bytes: 504932,
        sha256: "76b746ed54a2f83fa41db9a85a43b4b39900dbdb8ae40ec3d93950b0b00c4bd7",
    },
    Font {
        role: ReflowFontRole::Bold,
        name: "NotoSerif-Bold.ttf",
        bytes: 506864,
        sha256: "2015eba9ca7ca5cf7320bd5e6740439f84b55eefad7208e63b9b6d32e8c82410",
    },
    Font {
        role: ReflowFontRole::Italic,
        name: "NotoSerif-Italic.ttf",
        bytes: 535340,
        sha256: "be429bb62448b615f62cf7817d6a801fbc209e6cd2c11ffa15801f6d7dfac7cf",
    },
    Font {
        role: ReflowFontRole::BoldItalic,
        name: "NotoSerif-BoldItalic.ttf",
        bytes: 535724,
        sha256: "c49e9f86cc43e05e8e5e8da53a7e00568fac08e2afb93b0d7979a2ea94fd6171",
    },
    Font {
        role: ReflowFontRole::Cjk,
        name: "SourceHanSerifCN-Regular.ttf",
        bytes: 14047768,
        sha256: "8ba5ec09db04b1d1599edeff3fb5627ca11eaaf85e339e5c32684cb94e806993",
    },
    Font {
        role: ReflowFontRole::CjkBold,
        name: "SourceHanSerifCN-Bold.ttf",
        bytes: 14134156,
        sha256: "fafd6dc09a0ba3be1ac224aec3ff0befab97964c4ffba6b16f789702106577aa",
    },
];

#[derive(Clone, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ReflowFontFiles {
    paths: BTreeMap<ReflowFontRole, PathBuf>,
    font_set_id: String,
}

struct FontFailure {
    code: &'static str,
    file: Option<&'static str>,
    message: String,
}

impl FontFailure {
    fn cache(file: Option<&'static str>, e: impl std::fmt::Display) -> Self {
        Self {
            code: "reflow_font_cache",
            file,
            message: e.to_string(),
        }
    }
    fn to_app_error(&self) -> AppError {
        AppError::domain(self.code, &self.message)
            .with_details(serde_json::json!({ "file": self.file }))
    }
}

fn verified_bytes(path: &Path, font: &Font) -> io::Result<Option<Vec<u8>>> {
    match fs::metadata(path) {
        Ok(meta) if meta.is_file() && meta.len() == font.bytes => {}
        Ok(_) => return Ok(None),
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e),
    }
    let bytes = fs::read(path)?;
    Ok((hex::encode(Sha256::digest(&bytes)) == font.sha256).then_some(bytes))
}

fn missing_fonts(root: &Path) -> Result<Vec<&'static Font>, FontFailure> {
    let dir = root.join(REVISION);
    fs::create_dir_all(&dir).map_err(|e| FontFailure::cache(None, e))?;
    let mut missing = Vec::new();
    for font in FONTS {
        let dest = dir.join(font.name);
        let cache_error = |e| FontFailure::cache(Some(font.name), e);
        if verified_bytes(&dest, font).map_err(cache_error)?.is_some() {
            continue;
        }
        // Older installations cached the same six files under the GitHub revision.
        if let Some(bytes) =
            verified_bytes(&root.join(UPSTREAM).join(font.name), font).map_err(cache_error)?
        {
            atomic_write(&dest, &bytes).map_err(cache_error)?;
        } else {
            missing.push(font);
        }
    }
    Ok(missing)
}

async fn install_font(
    client: &reqwest::Client,
    dir: &Path,
    font: &Font,
) -> Result<(), FontFailure> {
    let dest = dir.join(font.name);
    let mut failures = Vec::new();
    let mut code = "reflow_font_download";
    for (source, base) in [
        (
            "ModelScope",
            format!(
                "https://www.modelscope.cn/datasets/awwaawwa/BabelDOCAssets/resolve/{REVISION}"
            ),
        ),
        (
            "GitHub",
            format!("https://raw.githubusercontent.com/funstory-ai/BabelDOC-Assets/{UPSTREAM}"),
        ),
    ] {
        let url = format!("{base}/fonts/{}", font.name);
        match download_verified(
            client,
            &url,
            &dest,
            Verification::Pinned {
                bytes: font.bytes,
                sha256: font.sha256,
            },
            |_, _| Ok(()),
        )
        .await
        {
            Ok(_) => {
                log::debug!("pdf.reflow.fonts installed {} from {source}", font.name);
                return Ok(());
            }
            Err(AppError::Io(e)) => return Err(FontFailure::cache(Some(font.name), e)),
            Err(e) => {
                log::warn!("pdf.reflow.fonts {} from {source}: {e}", font.name);
                if e.code() == "integrity" {
                    code = "reflow_font_integrity";
                }
                failures.push(format!("{source}: {e}"));
            }
        }
    }
    Err(FontFailure {
        code,
        file: Some(font.name),
        message: format!("{}: {}", font.name, failures.join(", ")),
    })
}

async fn prepare(root: PathBuf) -> Result<ReflowFontFiles, FontFailure> {
    let dir = root.join(REVISION);
    let missing = tokio::task::spawn_blocking(move || missing_fonts(&root))
        .await
        .map_err(|e| FontFailure::cache(None, e))??;
    if !missing.is_empty() {
        let client = http::streaming_client(Duration::from_secs(60)).map_err(|e| FontFailure {
            code: "reflow_font_download",
            file: None,
            message: e.to_string(),
        })?;
        // Let successful siblings finish even when one mirror pair fails.
        let installs: Vec<_> = missing
            .into_iter()
            .map(|font| install_font(&client, &dir, font))
            .collect();
        let mut installs = stream::iter(installs).buffer_unordered(3);
        let mut failure = None;
        while let Some(result) = installs.next().await {
            if let Err(e) = result {
                failure.get_or_insert(e);
            }
        }
        if let Some(e) = failure {
            return Err(e);
        }
    }
    let paths = FONTS.iter().map(|f| (f.role, dir.join(f.name))).collect();
    let pins: BTreeMap<_, _> = FONTS.iter().map(|f| (f.role, f.sha256)).collect();
    let font_set_id = hex::encode(Sha256::digest(
        serde_json::to_vec(&pins).expect("font pins serialize"),
    ));
    Ok(ReflowFontFiles { paths, font_set_id })
}

/// Prepare all six pinned fonts in the application cache. Concurrent windows
/// share both success and failure. A later call verifies the cache again.
#[tauri::command]
pub async fn ensure_reflow_fonts(app: tauri::AppHandle) -> Result<ReflowFontFiles, CommandError> {
    type Preparation = OnceCell<Result<ReflowFontFiles, FontFailure>>;
    static PENDING: Mutex<Weak<Preparation>> = Mutex::new(Weak::new());
    let root = match app.path().app_cache_dir() {
        Ok(root) => root.join("pdf-fonts"),
        Err(e) => {
            return Err(CommandError::from(
                FontFailure::cache(None, e).to_app_error(),
            ))
        }
    };
    let task = {
        let mut pending = PENDING.lock().unwrap_or_else(|e| e.into_inner());
        pending.upgrade().unwrap_or_else(|| {
            let task = Arc::new(OnceCell::new());
            *pending = Arc::downgrade(&task);
            task
        })
    };
    match task.get_or_init(|| prepare(root)).await {
        Ok(files) => Ok(files.clone()),
        Err(e) => Err(CommandError::from(e.to_app_error())),
    }
}
