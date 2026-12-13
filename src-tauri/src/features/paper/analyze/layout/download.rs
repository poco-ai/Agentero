//! Stage a desktop PDF dependency next to its destination and publish only a
//! verified response. Dropping the future also drops its private temp file.
use crate::core::error::AppError;
use sha2::{Digest, Sha256};
use std::{io::Write, path::Path};

pub(super) enum Verification<'a> {
    MinimumSize(u64),
    Pinned { bytes: u64, sha256: &'a str },
}

pub(super) async fn download_verified(
    client: &reqwest::Client,
    url: &str,
    dest: &Path,
    verification: Verification<'_>,
    mut observe: impl FnMut(u64, Option<u64>) -> Result<(), AppError>,
) -> Result<u64, AppError> {
    let network_error = |e: reqwest::Error| {
        // Redirect targets may contain signed query parameters.
        AppError::domain("download", e.without_url().to_string())
    };
    let mut res = client
        .get(url)
        .header("Accept", "application/octet-stream,*/*")
        .send()
        .await
        .map_err(network_error)?
        .error_for_status()
        .map_err(network_error)?;
    if !res.status().is_success() {
        return Err(AppError::domain(
            "download",
            format!("HTTP {}", res.status()),
        ));
    }
    let total = res.content_length();
    observe(0, total)?;
    let mut temp = tempfile::NamedTempFile::new_in(dest.parent().expect("asset directory"))?;
    let mut written = 0;
    let mut hash = matches!(verification, Verification::Pinned { .. }).then(Sha256::new);
    while let Some(chunk) = res.chunk().await.map_err(network_error)? {
        written += chunk.len() as u64;
        observe(written, total)?;
        if let Verification::Pinned { bytes, .. } = verification {
            if written > bytes {
                return Err(AppError::domain(
                    "integrity",
                    "response larger than pinned size",
                ));
            }
        }
        temp.write_all(&chunk)?;
        if let Some(hash) = &mut hash {
            hash.update(&chunk);
        }
    }
    let verified = match verification {
        Verification::MinimumSize(minimum) => written >= minimum,
        Verification::Pinned { bytes, sha256 } => {
            written == bytes && hex::encode(hash.expect("pinned digest").finalize()) == sha256
        }
    };
    if !verified {
        return Err(AppError::domain(
            "integrity",
            format!("unexpected asset content ({written} bytes)"),
        ));
    }
    temp.flush()?;
    crate::core::fs::persist_temp_file(temp, dest)?;
    Ok(written)
}
