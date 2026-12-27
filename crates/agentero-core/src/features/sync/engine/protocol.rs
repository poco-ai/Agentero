//! The remote identity fixes the publication protocol for every device.
//! v1 includes unmarked legacy stores. It cannot be safely reclassified by
//! a single client. v2 is the independent WebDAV journal. v3 makes older
//! clients reject locked vaults before they can publish a conditional HEAD.
use super::*;
use crate::features::sync::store::{validate_etag, LockOutcome, PUBLISH_LOCK_TTL_SECS};
use std::time::Duration;

const LOCKED_FORMAT: u32 = 3;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WriteMode {
    Conditional,
    Locked,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Target {
    Primary,
    Mirror,
}

impl RemoteVaultInfo {
    pub(super) async fn read(client: &impl RemoteStore) -> Result<Option<Self>, AppError> {
        client
            .get(VAULT_KEY)
            .await?
            .map(|(bytes, _)| {
                serde_json::from_slice(&bytes)
                    .map_err(|_| AppError::message("remote vault.json is not a sync store"))
            })
            .transpose()
    }

    pub(super) fn mode(&self) -> Result<WriteMode, AppError> {
        match self.format_version {
            FORMAT_VERSION => Ok(WriteMode::Conditional),
            LOCKED_FORMAT => Ok(WriteMode::Locked),
            2 => Err(AppError::message(
                "use the WebDAV journal to open this store",
            )),
            _ => Err(AppError::message(
                "unsupported remote sync format; update the app",
            )),
        }
    }

    pub(super) fn bind(&self, vault: &Path, target: Target) -> Result<(), AppError> {
        if self.vault_id.is_empty() {
            return Err(AppError::message("remote vault id is missing"));
        }
        if local::ensure_vault_id(vault)? == self.vault_id {
            return Ok(());
        }
        if target == Target::Primary
            && local::read_base(vault)?.version == 0
            && local::read_meta(vault)?.last_sync_at.is_none()
        {
            return local::set_vault_id(vault, &self.vault_id);
        }
        Err(AppError::message(
            "remote sync store belongs to a different vault; pick an empty prefix",
        ))
    }
}

impl Target {
    async fn negotiate(
        self,
        client: &impl RemoteStore,
        info: Option<&RemoteVaultInfo>,
    ) -> Result<WriteMode, AppError> {
        use WriteMode::*;
        let required = info.map(RemoteVaultInfo::mode).transpose()?;
        let mode = match required {
            Some(Locked) => Locked,
            _ if client.probe_conditional_writes().await? => Conditional,
            None => Locked,
            Some(Conditional) => return Err(AppError::domain(
                crate::features::sync::SYNC_NO_CONDITIONAL_WRITES,
                "existing vault requires conditional writes; restore support or sync a complete local copy to an empty prefix",
            )),
        };
        if self == Self::Mirror && mode == Locked {
            return Err(AppError::message(
                "mirror storage requires conditional writes",
            ));
        }
        Ok(mode)
    }

    /// Connection tests only touch disposable objects, never vault.json or HEAD.
    pub(super) async fn test(self, client: &impl RemoteStore) -> Result<WriteMode, AppError> {
        client.ensure_root().await?;
        let remote = RemoteVaultInfo::read(client).await?;
        let mode = self.negotiate(client, remote.as_ref()).await?;
        if remote.is_none() || mode == WriteMode::Locked {
            mode.verify_lock(client).await?;
        }
        Ok(mode)
    }

    pub(super) async fn open(
        self,
        vault: &Path,
        client: &impl RemoteStore,
    ) -> Result<WriteMode, AppError> {
        let remote = RemoteVaultInfo::read(client).await?;
        let mut mode = self.negotiate(client, remote.as_ref()).await?;
        let info = match remote {
            Some(info) => {
                if mode == WriteMode::Locked {
                    mode.verify_lock(client).await?;
                }
                info
            }
            None => {
                let info = mode
                    .initialize(client, local::ensure_vault_id(vault)?)
                    .await?;
                if info.mode()? != mode {
                    // A concurrent creator chose the protocol. Join it using
                    // the same checks as any subsequent device.
                    mode = self.negotiate(client, Some(&info)).await?;
                }
                info
            }
        };
        info.bind(vault, self)?;
        Ok(mode)
    }
}

struct PublishLock {
    id: String,
    deadline: tokio::time::Instant,
}

impl WriteMode {
    // All creators on lock-capable stores share this boundary, even when
    // their probes disagree. Only the first one writes the identity.
    async fn initialize(
        self,
        client: &impl RemoteStore,
        vault_id: String,
    ) -> Result<RemoteVaultInfo, AppError> {
        let initialize = async {
            if let Some(info) = RemoteVaultInfo::read(client).await? {
                return Ok(info);
            }
            if client.get(HEAD_KEY).await?.is_some() {
                return Err(AppError::message("remote HEAD exists without vault.json"));
            }
            let info = RemoteVaultInfo {
                vault_id,
                format_version: match self {
                    Self::Conditional => FORMAT_VERSION,
                    Self::Locked => LOCKED_FORMAT,
                },
                encryption: "none".into(),
            };
            let created = client
                .put(VAULT_KEY, serde_json::to_vec_pretty(&info)?, self.create())
                .await?;
            let saved = RemoteVaultInfo::read(client)
                .await?
                .ok_or_else(|| AppError::message("remote vault.json vanished after creation"))?;
            if created == PutOutcome::Ok
                && (saved.vault_id != info.vault_id || saved.format_version != info.format_version)
            {
                return Err(AppError::message(
                    "remote vault identity changed during creation",
                ));
            }
            Ok(saved)
        };
        match self.acquire(client).await? {
            Some(lock) => lock.run(client, initialize).await,
            None => initialize.await,
        }
    }

    async fn acquire(self, client: &impl RemoteStore) -> Result<Option<PublishLock>, AppError> {
        for attempt in 0..MAX_CAS_RETRIES {
            if attempt > 0 {
                tokio::time::sleep(Duration::from_millis(300 * attempt as u64)).await;
            }
            let id = uuid::Uuid::new_v4().simple().to_string();
            // Include PUT and LIST in the lease, reserving half the TTL for
            // in-flight requests and network delays.
            let deadline =
                tokio::time::Instant::now() + Duration::from_secs(PUBLISH_LOCK_TTL_SECS as u64 / 2);
            match client.try_acquire_publish_lock(&id).await? {
                LockOutcome::Busy => continue,
                // The official cloud only supports conditional publication.
                LockOutcome::Unsupported if self == Self::Conditional => return Ok(None),
                LockOutcome::Unsupported => {
                    return Err(AppError::message("storage does not support publish locks"))
                }
                LockOutcome::Acquired => return Ok(Some(PublishLock { id, deadline })),
            }
        }
        Err(AppError::message(
            "sync contention: publish lock busy, try again",
        ))
    }

    async fn verify_lock(self, client: &impl RemoteStore) -> Result<(), AppError> {
        if let Some(lock) = self.acquire(client).await? {
            client.release_publish_lock(&lock.id).await?;
        }
        Ok(())
    }

    // Blobs are content-addressed, manifests have per-attempt keys and
    // vault.json is verified after creation. HEAD needs separate arbitration.
    pub(super) fn create(self) -> PutCondition {
        match self {
            Self::Conditional => PutCondition::IfNoneMatch,
            Self::Locked => PutCondition::Unconditional,
        }
    }

    pub(super) fn validate_head(self, etag: Option<&str>) -> Result<(), AppError> {
        if let (Self::Conditional, Some(tag)) = (self, etag) {
            validate_etag(tag)?;
        }
        Ok(())
    }

    // A collision on the create-only manifest key is retried by the caller.
    // Keep publication separate: normal sync persists recovery state in between.
    pub(super) async fn upload_manifest(
        self,
        client: &impl RemoteStore,
        previous: Option<&HeadPointer>,
        files: &BTreeMap<String, FileEntry>,
        scope: SyncScope,
    ) -> Result<Option<HeadPointer>, AppError> {
        let version = previous
            .map_or(0, |p| p.version)
            .checked_add(1)
            .ok_or_else(|| AppError::message("sync version exhausted"))?;
        let manifest_key = format!(
            "manifests/{version:010}-{}.json.gz",
            &uuid::Uuid::new_v4().simple().to_string()[..8]
        );
        let manifest = Manifest {
            version,
            files: files.clone(),
            scope,
        };
        validate_manifest(&manifest)?;
        let bytes = gzip(&serde_json::to_vec(&manifest)?)?;
        if client.put(&manifest_key, bytes, self.create()).await? != PutOutcome::Ok {
            return Ok(None);
        }
        Ok(Some(HeadPointer {
            version,
            manifest_key,
            updated_at: now(),
        }))
    }

    pub(super) async fn publish_head(
        self,
        client: &impl RemoteStore,
        next: &HeadPointer,
        previous: Option<&HeadPointer>,
        etag: Option<String>,
    ) -> Result<bool, AppError> {
        // Only replacement has a prior ETag. Serialize the first publication
        // on stores that may ignore If-None-Match even when If-Match works.
        let lock = if self == Self::Locked || previous.is_none() {
            self.acquire(client).await?
        } else {
            None
        };
        let condition = match (self, etag) {
            (Self::Conditional, Some(tag)) => PutCondition::IfMatch(tag),
            _ => self.create(),
        };
        let bytes = serde_json::to_vec(next)?;
        let publish =
            async { Ok(client.put(HEAD_KEY, bytes.clone(), condition).await? == PutOutcome::Ok) };
        let Some(lock) = lock else {
            return publish.await;
        };
        lock.run(client, async {
            let (current, _) = read_head(client).await?;
            if current.as_ref() != previous || !publish.await? {
                return Ok(false);
            }
            Ok(client
                .get(HEAD_KEY)
                .await?
                .is_some_and(|(actual, _)| actual == bytes))
        })
        .await
    }
}

impl PublishLock {
    async fn run<T>(
        self,
        client: &impl RemoteStore,
        operation: impl std::future::Future<Output = Result<T, AppError>>,
    ) -> Result<T, AppError> {
        let result = tokio::time::timeout_at(self.deadline, operation).await;
        // Cleanup cannot undo a successful publication. A leftover lock
        // expires on the server clock.
        let _ = client.release_publish_lock(&self.id).await;
        result.map_err(|_| AppError::message("publish lock expired"))?
    }
}
