//! A legacy SFTP connection can compare resources but cannot replace them.
use super::*;
use crate::fs::VaultFs;

// Called only on explicit initialization of an empty remote directory.
// A concurrent creator wins the path, including the initial manifest.
pub async fn bootstrap(fs: &dyn VaultFs, created: &mut Vec<String>) -> Result<(), AppError> {
    let mut dirs = std::collections::BTreeSet::new();
    let state = serde_json::to_string(&initial_state())?;
    let mut resources: Vec<(&str, &str)> = files().collect();
    resources.push((STATE, &state));
    for (path, text) in resources {
        let mut dir = String::new();
        for part in path.split('/').take(path.matches('/').count()) {
            if !dir.is_empty() {
                dir.push('/');
            }
            dir.push_str(part);
            if dirs.insert(dir.clone()) {
                fs.mkdir(&dir).await?;
                if !fs.stat_no_follow(&dir).await?.is_dir {
                    return Err(AppError::message("Invalid instruction directory"));
                }
            }
        }
        fs.create_new(path, text.as_bytes()).await?;
        if path != STATE {
            created.push(path.to_owned());
        }
    }
    Ok(())
}

pub async fn read_package(
    fs: &dyn VaultFs,
    id: &str,
) -> Result<BTreeMap<String, Vec<u8>>, AppError> {
    let root = location(id);
    if !crate::fs::safe_relative_path(&root)
        || id.contains(['\\', ':'])
        || (id.contains('/') && !matches!(id, ".agents/README.md" | ".agents/skills/README.md"))
    {
        return Err(AppError::message("Invalid package name"));
    }
    let mut parent = String::new();
    for part in root.split('/').take(root.matches('/').count()) {
        if !parent.is_empty() {
            parent.push('/');
        }
        parent.push_str(part);
        if !fs.stat_no_follow(&parent).await?.is_dir {
            return Err(AppError::message("Invalid skill directory"));
        }
    }
    let mut pending = vec![root];
    let mut files = BTreeMap::new();
    let mut size = 0;
    let mut entries = 0;
    while let Some(path) = pending.pop() {
        let meta = fs.stat_no_follow(&path).await?;
        if meta.is_dir {
            for child in fs.list(&path).await? {
                entries += 1;
                if entries > 512
                    || !(child.is_file || child.is_dir)
                    || child.name.contains(['/', '\\', ':'])
                    || child.name.is_empty()
                    || matches!(child.name.as_str(), "." | "..")
                    || child.path != format!("{path}/{}", child.name)
                {
                    return Err(AppError::message("Invalid package resource"));
                }
                pending.push(child.path);
            }
        } else if meta.is_file && meta.size <= 8 * 1024 * 1024 - size {
            let bytes = fs.read(&path).await?;
            size += bytes.len() as u64;
            if size > 8 * 1024 * 1024 || bytes.len() as u64 != meta.size {
                return Err(AppError::message("Package resource changed"));
            }
            files.insert(path, bytes);
        } else {
            return Err(AppError::message("Unsupported package resource"));
        }
    }
    Ok(files)
}

async fn read_text_package(fs: &dyn VaultFs, id: &str) -> Result<Files, AppError> {
    read_package(fs, id)
        .await?
        .into_iter()
        .map(|(path, bytes)| {
            let text =
                String::from_utf8(bytes).map_err(|_| AppError::message("Non-text resource"))?;
            Ok((path, text))
        })
        .collect()
}

pub async fn readonly(fs: &dyn VaultFs, req: &InstructionRequest) -> Result<Plan, AppError> {
    let mut local = BTreeMap::new();
    for id in bundle().keys() {
        if fs.exists(&location(id)).await? {
            local.insert(id.clone(), read_text_package(fs, id).await);
        }
    }
    let mut plan = compare(&State::default(), |id| match local.get(id) {
        Some(Ok(files)) => Ok(Some(files.clone())),
        Some(Err(_)) => Err(AppError::message("Unreadable package")),
        None => Ok(None),
    });
    plan.readonly = true;
    if req.action == InstructionAction::Preview {
        if req.digest != plan.digest {
            return Err(AppError::message("Refresh instructions"));
        }
        for (id, new) in bundle() {
            if req.ids.contains(&id) {
                let current = local.remove(&id).transpose()?.unwrap_or_default();
                maintenance::propose(None, &current, &new, &mut plan);
            }
        }
    }
    Ok(plan)
}
