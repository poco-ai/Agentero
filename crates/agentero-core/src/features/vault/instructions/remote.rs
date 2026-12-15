//! A legacy SFTP connection can compare resources but cannot replace them.
use super::*;
use crate::fs::VaultFs;

pub async fn read_package(
    fs: &dyn VaultFs,
    id: &str,
) -> Result<BTreeMap<String, String>, AppError> {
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
    let mut files = Files::new();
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
            size += meta.size;
            let text = String::from_utf8(fs.read(&path).await?)
                .map_err(|_| AppError::message("Non-text resource"))?;
            files.insert(path, text);
        } else {
            return Err(AppError::message("Unsupported package resource"));
        }
    }
    Ok(files)
}

pub async fn readonly(fs: &dyn VaultFs, req: &InstructionRequest) -> Result<Plan, AppError> {
    let mut local = BTreeMap::new();
    for id in bundle().keys() {
        if fs.exists(&location(id)).await? {
            local.insert(id.clone(), read_package(fs, id).await);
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
