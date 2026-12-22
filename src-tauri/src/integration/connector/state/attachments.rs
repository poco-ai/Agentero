//! Browser and fallback attachment writers share the session gate with collection moves.

use super::*;

impl ConnectorController {
    pub(super) fn attachment_key(session: &SaveSession, item_id: Option<&str>) -> Option<String> {
        if let Some(id) = item_id.filter(|id| session.attachment_phase.contains_key(*id)) {
            return Some(id.to_owned());
        }
        // A deduped item has a path but no attachment phase. An alias may
        // settle only a phase belonging to the very same paper.
        let path = session.paper_for(item_id)?;
        let mut matches = session.attachment_phase.keys().filter(|key| {
            session
                .item_map
                .get(*key)
                .is_some_and(|candidate| candidate == path)
        });
        let key = matches.next()?;
        matches.next().is_none().then(|| key.clone())
    }

    fn set_attachment_writing(
        &self,
        session_id: &str,
        item_id: Option<&str>,
        phase: AttachmentPhase,
    ) -> Result<(), AppError> {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let session = g
            .sessions
            .get_mut(session_id)
            .ok_or_else(|| AppError::message("SESSION_NOT_FOUND"))?;
        if session.paper_for(item_id).is_none() {
            return Err(AppError::message("no unambiguous paper for attachment"));
        }
        session.active_writers += 1;
        if let Some(key) = Self::attachment_key(session, item_id) {
            session.attachment_phase.insert(key, phase);
        }
        Ok(())
    }

    pub async fn begin_browser_attachment(
        &self,
        session_id: &str,
        item_id: Option<&str>,
    ) -> Result<(), AppError> {
        let gate = self.session_io_gate(session_id)?;
        let _guard = gate.lock().await;
        self.set_attachment_writing(session_id, item_id, AttachmentPhase::WritingBrowser)
    }

    pub async fn begin_fallback_attachment(
        &self,
        session_id: &str,
        item_id: &str,
    ) -> Result<(), AppError> {
        let gate = self.session_io_gate(session_id)?;
        let _guard = gate.lock().await;
        self.set_attachment_writing(session_id, Some(item_id), AttachmentPhase::WritingFallback)
    }

    /// One id per actual writer, independent of a collection rename, other
    /// overlapping writers or retries for the same Connector item.
    pub fn attachment_progress(
        &self,
        session_id: &str,
        item_id: Option<&str>,
        detail: &str,
    ) -> Option<ConnectorProgress> {
        let g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let session = g.sessions.get(session_id)?;
        let path = session.paper_for(item_id)?.to_owned();
        let title = session
            .pending_saved
            .iter()
            .find(|saved| saved.path == path)
            .map(|saved| saved.title.clone())
            .unwrap_or_else(|| path.rsplit('/').next().unwrap_or("paper").to_owned());
        Some(ConnectorProgress {
            key: uuid::Uuid::new_v4().to_string(),
            vault_path: session.target.vault_path.clone(),
            window_label: session.target.window_label.clone(),
            session_id: session_id.to_string(),
            path,
            title,
            status: ConnectorAttachmentStatus::Running,
            progress: None,
            detail: Some(detail.to_string()),
            error: None,
        })
    }

    /// Resolve the Vault and relative path together for a browser upload.
    fn resolve_attachment(
        &self,
        session_id: &str,
        parent_item_id: Option<&str>,
    ) -> Result<(String, String), AppError> {
        let g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let session = g
            .sessions
            .get(session_id)
            .ok_or_else(|| AppError::message("SESSION_NOT_FOUND"))?;
        let path = session
            .paper_for(parent_item_id)
            .ok_or_else(|| AppError::message("no paper folder for attachment"))?
            .to_owned();
        Ok((session.target.handle.clone(), path))
    }

    /// Write a browser-uploaded attachment as the paper's `{id}.pdf` (login-wall PDFs).
    /// Local vault: sync write. Remote vault: SFTP via async runtime.
    pub async fn write_attachment_pdf(
        &self,
        session_id: &str,
        parent_item_id: Option<&str>,
        bytes: &[u8],
    ) -> Result<String, AppError> {
        if bytes.len() < 4 || &bytes[..4] != b"%PDF" {
            return Err(AppError::message("uploaded attachment is not a PDF"));
        }
        let gate = self.session_io_gate(session_id)?;
        let _guard = gate.lock().await;
        let (handle, rel) = self.resolve_attachment(session_id, parent_item_id)?;

        if let Some(sid) = crate::integration::remote::parse_remote_handle(&handle) {
            let reg = self
                .remote_registry()
                .ok_or_else(|| AppError::message("remote registry unavailable"))?;
            let session = reg.get(sid).await?;
            return crate::integration::connector::import::write_attachment_pdf_remote(
                session, &rel, bytes,
            )
            .await;
        }

        let identity = self.local_identity(session_id, &rel)?;
        let id = rel.rsplit('/').next().unwrap_or("paper");
        crate::features::paper::import::download::publish_attachment_pdf(
            &Path::new(&handle).join(&rel),
            id,
            bytes,
            Some(&identity),
        )?;
        Ok(rel)
    }

    pub async fn complete_attachment(
        &self,
        session_id: &str,
        item_id: Option<&str>,
        success: bool,
        writer_finished: bool,
    ) -> Result<(), AppError> {
        let gate = self.session_io_gate(session_id)?;
        let _guard = gate.lock().await;
        let enqueue_single = {
            let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            let session = g
                .sessions
                .get_mut(session_id)
                .ok_or_else(|| AppError::message("SESSION_NOT_FOUND"))?;
            if writer_finished {
                session.active_writers =
                    session.active_writers.checked_sub(1).ok_or_else(|| {
                        AppError::message("attachment writer completion without a matching start")
                    })?;
            }
            if let Some(key) = Self::attachment_key(session, item_id) {
                session.attachment_phase.insert(
                    key,
                    if success {
                        AttachmentPhase::TerminalSuccess
                    } else {
                        AttachmentPhase::TerminalFailure
                    },
                );
            }
            // The session finalizer owns layout for its new papers. A
            // deduped paper or a later upload has no such pending handoff.
            success
                && (session.initial_finalized
                    || session
                        .paper_for(item_id)
                        .is_some_and(|path| !session.paper_paths.iter().any(|paper| paper == path)))
        };
        self.apply_ready_session_target(session_id).await?;
        if enqueue_single {
            crate::integration::connector::import::spawn_layout_after_connector_pdf(
                self, session_id, item_id,
            );
        }
        Ok(())
    }
}
