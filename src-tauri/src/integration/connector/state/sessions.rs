//! Session identity, target changes, and finalization under the per-session IO gate.

use super::*;

impl ConnectorController {
    pub fn create_session(
        &self,
        session_id: &str,
        items: Vec<ProgressItem>,
    ) -> Result<SessionTarget, AppError> {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        self.gc_sessions_locked(&mut g);
        if g.sessions.contains_key(session_id) {
            return Err(AppError::message("SESSION_EXISTS"));
        }
        let vault_path = g.vault_handle.clone().ok_or_else(|| {
            AppError::message("No vault open — open a local or remote vault in Agentero first")
        })?;
        let handle = if crate::integration::remote::parse_remote_handle(&vault_path).is_some() {
            vault_path.clone()
        } else {
            crate::core::fs::canonicalize_best_effort(Path::new(&vault_path))
                .to_string_lossy()
                .into_owned()
        };
        let target = SessionTarget {
            handle,
            vault_path,
            window_label: g.window_label.clone(),
            parent_dir: g.parent_dir.clone(),
            io_gate: Arc::new(AsyncMutex::new(())),
        };
        g.sessions.insert(
            session_id.to_string(),
            SaveSession {
                created: std::time::Instant::now(),
                items,
                done: false,
                target: target.clone(),
                desired_parent: Some(target.parent_dir.clone()),
                paper_paths: Vec::new(),
                item_map: HashMap::new(),
                local_identities: HashMap::new(),
                attachment_phase: HashMap::new(),
                active_writers: 0,
                pending_saved: Vec::new(),
                pending_recognition: std::collections::HashSet::new(),
                initial_finalized: false,
            },
        );
        Ok(target)
    }

    pub fn session_target(&self, session_id: &str) -> Result<SessionTarget, AppError> {
        let g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.sessions
            .get(session_id)
            .map(|s| s.target.clone())
            .ok_or_else(|| AppError::message("SESSION_NOT_FOUND"))
    }

    /// Record one imported item. New papers remain pending until their primary
    /// attachment path is terminal; deduped papers are mapped but never moved.
    pub fn record_session_import(
        &self,
        session_id: &str,
        connector_item_id: &str,
        mut payload: ConnectorItemSaved,
        waits_for_attachment: bool,
    ) -> Result<(), AppError> {
        payload.path = payload.path.replace('\\', "/");
        // Capture outside the controller lock: a concurrent publisher may hold the guard.
        let target = self.session_target(session_id)?;
        let local_identity =
            if crate::integration::remote::parse_remote_handle(&target.handle).is_none() {
                Some(with_paper_target(
                    &Path::new(&target.handle).join(&payload.path),
                    None,
                    Ok,
                )?)
            } else {
                None
            };
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let session = g
            .sessions
            .get_mut(session_id)
            .ok_or_else(|| AppError::message("SESSION_NOT_FOUND"))?;
        if let Some(identity) = local_identity {
            session
                .local_identities
                .entry(payload.path.clone())
                .or_insert(identity);
        }
        let item_key = if connector_item_id.is_empty() {
            payload.id.clone()
        } else {
            connector_item_id.to_string()
        };
        if !item_key.is_empty() {
            session
                .item_map
                .insert(item_key.clone(), payload.path.clone());
        }
        if payload.deduped {
            return Ok(());
        }
        if !session.paper_paths.contains(&payload.path) {
            session.paper_paths.push(payload.path.clone());
        }
        session.attachment_phase.insert(
            item_key,
            if waits_for_attachment {
                AttachmentPhase::AwaitingBrowserOrResolver
            } else {
                AttachmentPhase::TerminalSuccess
            },
        );
        session.pending_saved.push(payload);
        Ok(())
    }

    /// Map a Connector item id (stringified) to its paper folder, so a later
    /// `saveAttachment` can resolve `parentItemID` → paper.
    pub fn record_session_item_paper(
        &self,
        session_id: &str,
        connector_item_id: &str,
        paper_path: &str,
    ) {
        if connector_item_id.is_empty() {
            return;
        }
        if let Ok(mut g) = self.inner.lock() {
            if let Some(s) = g.sessions.get_mut(session_id) {
                s.item_map
                    .insert(connector_item_id.to_string(), paper_path.replace('\\', "/"));
            }
        }
    }

    /// Paper folders that still need the layout follow-up: everything in the
    /// session except papers whose recognition job owns it.
    pub fn session_layout_paths(&self, session_id: &str) -> Option<Vec<String>> {
        let g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.sessions.get(session_id).map(|session| {
            session
                .paper_paths
                .iter()
                .filter(|path| !session.pending_recognition.contains(*path))
                .cloned()
                .collect()
        })
    }

    /// Mark a paper as recognition-owned so the finalizer leaves its layout
    /// follow-up to the recognize runner (which runs against the final path).
    pub fn record_pending_recognition(&self, session_id: &str, paper_path: &str) {
        if let Ok(mut g) = self.inner.lock() {
            if let Some(session) = g.sessions.get_mut(session_id) {
                session
                    .pending_recognition
                    .insert(paper_path.replace('\\', "/"));
            }
        }
    }

    /// Resolve a saved paper by Connector item id, falling back to the only
    /// paper in the session for older saveSingleFile callers.
    pub fn session_item_paper(&self, session_id: &str, item_id: Option<&str>) -> Option<String> {
        let g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let session = g.sessions.get(session_id)?;
        session.paper_for(item_id).map(str::to_owned)
    }

    /// Exact Connector item id → paper path (no last-paper fallback).
    /// Used by OA resolvers so multi-item saves cannot attach the wrong PDF.
    pub fn session_item_paper_exact(
        &self,
        session_id: &str,
        item_id: &str,
    ) -> Result<Option<String>, AppError> {
        let g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let session = g
            .sessions
            .get(session_id)
            .ok_or_else(|| AppError::message("SESSION_NOT_FOUND"))?;
        Ok(session.item_map.get(item_id).cloned())
    }

    pub(super) fn session_io_gate(
        &self,
        session_id: &str,
    ) -> Result<Arc<AsyncMutex<()>>, AppError> {
        let g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.sessions
            .get(session_id)
            .map(|session| Arc::clone(&session.target.io_gate))
            .ok_or_else(|| AppError::message("SESSION_NOT_FOUND"))
    }

    pub(in crate::integration::connector) fn local_identity(
        &self,
        session_id: &str,
        path: &str,
    ) -> Result<String, AppError> {
        let g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.sessions
            .get(session_id)
            .and_then(|s| s.local_identities.get(path))
            .cloned()
            .ok_or_else(|| AppError::message("missing original paper identity"))
    }

    pub fn mark_session_done(&self, session_id: &str) {
        if let Ok(mut g) = self.inner.lock() {
            if let Some(s) = g.sessions.get_mut(session_id) {
                s.done = true;
            }
        }
    }

    fn path_is_in_parent(path: &str, parent: &str) -> bool {
        path.rsplit_once('/')
            .is_some_and(|(current_parent, _)| current_parent == parent)
    }

    fn rebase_path(value: &str, from: &str, to: &str) -> String {
        if value == from {
            return to.to_string();
        }
        value
            .strip_prefix(from)
            .filter(|suffix| suffix.starts_with('/'))
            .map(|suffix| format!("{to}{suffix}"))
            .unwrap_or_else(|| value.to_string())
    }

    pub(super) fn rebase_session_path(&self, session_id: &str, from: &str, to: &str) {
        if from == to {
            return;
        }
        if let Ok(mut g) = self.inner.lock() {
            if let Some(session) = g.sessions.get_mut(session_id) {
                if let Some(identity) = session.local_identities.remove(from) {
                    session.local_identities.insert(to.to_owned(), identity);
                }
                for path in &mut session.paper_paths {
                    *path = Self::rebase_path(path, from, to);
                }
                for path in session.item_map.values_mut() {
                    *path = Self::rebase_path(path, from, to);
                }
                for saved in &mut session.pending_saved {
                    saved.path = Self::rebase_path(&saved.path, from, to);
                }
                session.pending_recognition = session
                    .pending_recognition
                    .iter()
                    .map(|path| Self::rebase_path(path, from, to))
                    .collect();
            }
        }
    }

    async fn move_paper_to_parent(
        &self,
        vault_handle: &str,
        from: &str,
        parent: &str,
    ) -> Result<String, AppError> {
        if Self::path_is_in_parent(from, parent) {
            return Ok(from.to_string());
        }
        if let Some(sid) = crate::integration::remote::parse_remote_handle(vault_handle) {
            let reg = self
                .remote_registry()
                .ok_or_else(|| AppError::message("remote registry unavailable"))?;
            let session = reg.get(sid).await?;
            return crate::integration::connector::import::move_paper_folder_remote(
                &session, from, parent,
            )
            .await;
        }

        let app = self
            .app_handle()
            .ok_or_else(|| AppError::message("Connector app handle unavailable"))?;
        let index = app
            .state::<crate::features::markdown::wiki::WikiIndexState>()
            .handle();
        let result = crate::features::paper::catalog::service::paper_move_service(
            crate::features::paper::catalog::service::PaperMoveArgs {
                vault_path: vault_handle.to_string(),
                from_rel: from.to_string(),
                dest_parent_rel: parent.to_string(),
                dirty_paths: Vec::new(),
            },
            index,
        )
        .await?;
        Ok(result.new_rel)
    }

    /// Apply a ready desired target while the caller holds this session's IO gate.
    pub(super) async fn apply_ready_session_target(
        &self,
        session_id: &str,
    ) -> Result<(), AppError> {
        let (vault_handle, desired_parent, paths) = {
            let g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            let session = g
                .sessions
                .get(session_id)
                .ok_or_else(|| AppError::message("SESSION_NOT_FOUND"))?;
            if session.active_writers != 0
                || session.attachment_phase.is_empty()
                || session
                    .attachment_phase
                    .values()
                    .any(|phase| !phase.is_terminal())
            {
                return Ok(());
            }
            let Some(parent) = session.desired_parent.clone() else {
                return Ok(());
            };
            (
                session.target.handle.clone(),
                parent,
                session.paper_paths.clone(),
            )
        };

        let moved = !paths.is_empty();
        for from in paths {
            if crate::integration::remote::parse_remote_handle(&vault_handle).is_none() {
                let identity = self.local_identity(session_id, &from)?;
                with_paper_target(
                    &Path::new(&vault_handle).join(&from),
                    Some(&identity),
                    |_| Ok(()),
                )?;
            }
            let new_rel = match self
                .move_paper_to_parent(&vault_handle, &from, &desired_parent)
                .await
            {
                Ok(path) => path,
                Err(error) => {
                    self.emit_error(
                        &format!("move {from} to {desired_parent}: {error}"),
                        Some(session_id),
                    );
                    return Err(error);
                }
            };
            self.rebase_session_path(session_id, &from, &new_rel);
        }

        let (pending, first_finalize) = {
            let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            let session = g
                .sessions
                .get_mut(session_id)
                .ok_or_else(|| AppError::message("SESSION_NOT_FOUND"))?;
            session.desired_parent = None;
            if session.initial_finalized {
                (Vec::new(), false)
            } else {
                session.initial_finalized = true;
                (std::mem::take(&mut session.pending_saved), true)
            }
        };
        for saved in pending {
            self.emit_item_saved(saved);
        }
        if first_finalize || moved {
            // Every attachment has landed and the papers are now at their final
            // collection path: queue the layout follow-up (+ optional import
            // translation) that the JobCenter never ran for this browser-driven
            // save. A later collection move re-queues against the new path too.
            crate::integration::connector::import::spawn_layout_after_session_papers(
                self, session_id,
            );
        }
        Ok(())
    }

    pub async fn finalize_session_if_ready(&self, session_id: &str) -> Result<(), AppError> {
        let gate = self.session_io_gate(session_id)?;
        let _guard = gate.lock().await;
        self.apply_ready_session_target(session_id).await
    }

    /// Remember the latest collection picker target. Pending attachment IO only
    /// changes desired state; terminal sessions use the shared paper move.
    pub async fn update_session_target(
        &self,
        session_id: &str,
        target: &str,
    ) -> Result<String, AppError> {
        let parent = crate::integration::connector::targets::resolve_target_parent(target)
            .ok_or_else(|| {
                AppError::message(format!("unknown or invalid save target: {target}"))
            })?;

        let target = self.session_target(session_id)?;
        let _guard = target.io_gate.lock().await;
        {
            let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            let session = g
                .sessions
                .get_mut(session_id)
                .ok_or_else(|| AppError::message("SESSION_NOT_FOUND"))?;
            session.desired_parent = Some(parent.clone());
            // A late collection change for another vault must not reconfigure
            // the next save in the currently active workspace.
            if g.vault_handle.as_ref() == Some(&target.vault_path)
                && g.window_label == target.window_label
            {
                g.parent_dir = parent.clone();
            }
        }
        self.apply_ready_session_target(session_id).await?;
        Ok(parent)
    }

    /// Apply Connector's post-save tags to every paper in a session.
    pub async fn update_session_tags(
        &self,
        session_id: &str,
        tags: &[String],
    ) -> Result<(), AppError> {
        let target = self.session_target(session_id)?;
        let _guard = target.io_gate.lock().await;
        let handle = target.handle;
        let paths = {
            let g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            g.sessions
                .get(session_id)
                .ok_or_else(|| AppError::message("SESSION_NOT_FOUND"))?
                .paper_paths
                .clone()
        };
        let paper_tags: Vec<crate::features::paper::catalog::papers::PaperTag> =
            tags.iter().cloned().map(Into::into).collect();
        if let Some(sid) = crate::integration::remote::parse_remote_handle(&handle) {
            let reg = self
                .remote_registry()
                .ok_or_else(|| AppError::message("remote registry unavailable"))?;
            let session = reg.get(sid).await?;
            for path in paths {
                let row = crate::features::paper::catalog::papers::add_tags(
                    &session.work_root,
                    &path,
                    &paper_tags,
                )?;
                let metadata = serde_json::to_vec_pretty(&row)
                    .map_err(|e| AppError::message(e.to_string()))?;
                session
                    .fs
                    .write(
                        &format!("{path}/metadata.json"),
                        &metadata,
                        crate::core::fs::WriteOpts {
                            create_parents: true,
                        },
                    )
                    .await?;
            }
            session
                .catalog
                .lock()
                .await
                .push(session.fs.clone())
                .await?;
        } else {
            let vault = PathBuf::from(handle);
            for path in paths {
                let identity = self.local_identity(session_id, &path)?;
                with_paper_target(&vault.join(&path), Some(&identity), |_| {
                    crate::features::paper::catalog::papers::add_tags(&vault, &path, &paper_tags)
                })?;
            }
        }
        Ok(())
    }

    pub fn session_progress_json(&self, session_id: &str) -> Result<serde_json::Value, AppError> {
        let g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let session = g
            .sessions
            .get(session_id)
            .ok_or_else(|| AppError::message("SESSION_NOT_FOUND"))?;
        let items: Vec<serde_json::Value> = session
            .items
            .iter()
            .map(|it| {
                let atts: Vec<serde_json::Value> = it
                    .attachments
                    .iter()
                    .map(|a| {
                        serde_json::json!({
                            "id": format!("{}_{}", session_id, a.id),
                            "title": a.title,
                            "contentType": a.content_type,
                            "mimeType": a.content_type,
                            "progress": a.progress,
                        })
                    })
                    .collect();
                serde_json::json!({
                    "id": it.id,
                    "title": it.title,
                    "itemType": it.item_type,
                    "attachments": atts,
                })
            })
            .collect();
        Ok(serde_json::json!({
            "items": items,
            "done": session.done,
        }))
    }

    fn gc_sessions_locked(&self, g: &mut Inner) {
        let ttl = if g.sessions.len() >= 10 {
            std::time::Duration::from_secs(60)
        } else {
            std::time::Duration::from_secs(600)
        };
        g.sessions.retain(|_, s| {
            s.active_writers != 0
                || Arc::strong_count(&s.target.io_gate) > 1
                || s.created.elapsed() < ttl
        });
    }
}
