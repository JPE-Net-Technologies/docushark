//! Bringing a workspace back from object storage onto a machine that doesn't
//! have it (DSK-314).
//!
//! A relay keeps its documents on its volume, with a copy in object storage
//! (JP-200). When the volume is lost, the next machine starts with an empty
//! one, and that looks like an empty workspace: a save would create a document
//! that exists, and the list it left here would replace the workspace's own in
//! storage. So nothing may act on a workspace before [`ColdStart::ensure`] has
//! succeeded for it.
//!
//! Storage is only asked about a workspace that wasn't on the volume at
//! start-up, so the ones that were don't notice it being down.
//!
//! A closed workspace is never restored: its closure record in storage is read
//! first ([`super::closure`]), and while it can't be read, nothing is.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, PoisonError};

use futures_util::future::{BoxFuture, Shared};
use futures_util::{FutureExt, StreamExt, TryStreamExt};

use super::blob_backend::S3Backend;
use super::blobs::{BlobStore, WorkspaceBlobLedger};
use super::closure;
use super::documents::{DocumentMetadata, DocumentStore, StorageUnreadable, WorkspaceUnavailable};
use super::protocol::{DocId, WorkspaceId};

/// How many documents are read at a time when a workspace's files are found
/// again from them.
const BODIES_AT_ONCE: usize = 16;

type Restore = Shared<BoxFuture<'static, Result<(), WorkspaceUnavailable>>>;
type Running = Arc<Mutex<HashMap<WorkspaceId, Restore>>>;

pub(super) struct ColdStart {
    stores: Arc<Stores>,
    /// The restores under way. Every request that needs a workspace waits for
    /// the same one, so a burst asks storage once, also while it's failing.
    running: Running,
}

struct Stores {
    docs: Arc<DocumentStore>,
    blobs: Arc<BlobStore>,
    s3: Arc<S3Backend>,
}

impl ColdStart {
    pub fn new(docs: Arc<DocumentStore>, blobs: Arc<BlobStore>, s3: Arc<S3Backend>) -> Self {
        Self { stores: Arc::new(Stores { docs, blobs, s3 }), running: Running::default() }
    }

    /// Restore `ws` unless it's here. `Unreadable` means storage couldn't say
    /// what the workspace holds, and the caller must answer "try again";
    /// `Closed`, that it was closed, and is never restored.
    pub async fn ensure(&self, ws: &WorkspaceId) -> Result<(), WorkspaceUnavailable> {
        if self.stores.docs.is_restored(ws) {
            return Ok(());
        }
        self.join(ws).await
    }

    /// Whether storage holds a record of `ws`'s closure, which is then kept
    /// here too, asked in one quick attempt: for a sign-in to a workspace this
    /// machine doesn't hold, which a closure made by another machine since this
    /// one started would close. An error when storage didn't answer in time.
    pub async fn closed_in_storage_quickly(&self, ws: &WorkspaceId) -> Result<bool, StorageUnreadable> {
        let stored = closure::in_storage_quickly(&self.stores.s3, ws).await?;
        Ok(self.stores.docs.closures().noted(ws, stored))
    }

    /// The restore of `ws` under way, or a new one. It's a task of its own, so
    /// it's carried through when the request that began it goes away. The task
    /// begins when the restore is first awaited, not under this lock: a runtime
    /// that's shutting down drops a new task at once, and [`Done`] then needs
    /// the lock.
    fn join(&self, ws: &WorkspaceId) -> Restore {
        let mut running = self.running.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(restore) = running.get(ws) {
            return restore.clone();
        }
        let stores = self.stores.clone();
        let done = Done { running: self.running.clone(), ws: ws.clone() };
        let restore = async move { tokio::spawn(async move { stores.restore(&done.ws).await }).await }
            .map(|ended| ended.unwrap_or(Err(WorkspaceUnavailable::Unreadable)))
            .boxed()
            .shared();
        running.insert(ws.clone(), restore.clone());
        restore
    }
}

/// Takes a restore off the list when its task ends, however it ends, so the
/// next request begins a new one.
struct Done {
    running: Running,
    ws: WorkspaceId,
}

impl Drop for Done {
    fn drop(&mut self) {
        self.running.lock().unwrap_or_else(PoisonError::into_inner).remove(&self.ws);
    }
}

impl Stores {
    /// The tombstones and the registries are read only if this machine has
    /// none: its own are never older. The files' bookkeeping is always installed
    /// again, since a relay killed while writing it leaves only part of it on the
    /// volume. The index is installed last, since a workspace with an index on
    /// the volume is taken to be all there.
    ///
    /// Before any of it, the closure: a workspace closed here, or whose closure
    /// record is in storage, is never restored, and while that record can't be
    /// read, nothing of the workspace is.
    async fn restore(&self, ws: &WorkspaceId) -> Result<(), WorkspaceUnavailable> {
        let (docs, s3) = (&self.docs, self.s3.as_ref());
        if docs.is_restored(ws) {
            return Ok(());
        }
        docs.closures().check(ws)?;
        // Nothing is restored before the closed workspaces in storage are read
        // (see `closure`): wait for a reading, asking for one now.
        if !docs.closures().listing_read(closure::LIST_WAIT).await {
            return Err(WorkspaceUnavailable::Unreadable);
        }
        if self.closure(ws).await? {
            return Err(WorkspaceUnavailable::Closed);
        }
        // The tombstones first (JP-375): what follows leaves deleted documents
        // out.
        docs.restore_workspace_deleted_ids_from(s3, ws).await?;
        let (listed, ..) = tokio::try_join!(
            docs.read_index_from(s3, ws),
            docs.restore_workspace_published_from(s3, ws),
            docs.restore_workspace_collections_from(s3, ws),
            docs.restore_workspace_style_profiles_from(s3, ws),
        )?;
        self.restore_bookkeeping(ws, &listed).await?;
        Ok(docs.install_restored_index(ws, listed)?)
    }

    /// Whether storage holds a record of `ws`'s closure. One found is kept here
    /// as well, on the volume and in memory, and announced to the connections.
    async fn closure(&self, ws: &WorkspaceId) -> Result<bool, StorageUnreadable> {
        let stored = closure::in_storage(&self.s3, ws).await?;
        Ok(self.docs.closures().noted(ws, stored))
    }

    /// The workspace's file bookkeeping (JP-232): who may read each file, and
    /// which documents use it. From the ledger in storage, or without one from
    /// the documents.
    async fn restore_bookkeeping(
        &self,
        ws: &WorkspaceId,
        listed: &HashMap<String, DocumentMetadata>,
    ) -> Result<(), StorageUnreadable> {
        let stored = self.s3.get_object_at(&self.s3.blob_ledger_key(ws)).await.map_err(|e| {
            log::warn!("JP-232 ledger GET failed for {}: {} — will retry", ws.as_str(), e);
            StorageUnreadable
        })?;
        let ledger = stored.and_then(|bytes| {
            serde_json::from_slice::<WorkspaceBlobLedger>(&bytes)
                .inspect_err(|e| log::warn!("JP-232 ledger for {} corrupt ({}); rebuilding from docs", ws.as_str(), e))
                .ok()
        });
        match ledger {
            Some(ledger) => self.blobs.install_ledger(ws, ledger).map_err(|e| {
                log::error!("JP-232 ledger install failed for {}: {}", ws.as_str(), e);
                StorageUnreadable
            }),
            None => self.rebuild_bookkeeping(ws, listed).await,
        }
    }

    /// JP-232 disaster fallback: rebuild the bookkeeping from the documents in
    /// storage. Reads each body, extracts `blobReferences`, HEADs each blob for
    /// size + content-type, and reconstructs ACLs/refs/index release-free.
    /// Writes a fresh ledger at the end so the next cold boot fast-paths.
    ///
    /// Reads every body before changing anything (DSK-314): stopped halfway by
    /// an unreadable one, what it had rebuilt would pass for the whole, here
    /// and in the ledger.
    async fn rebuild_bookkeeping(
        &self,
        ws: &WorkspaceId,
        listed: &HashMap<String, DocumentMetadata>,
    ) -> Result<(), StorageUnreadable> {
        let rebuilt: Vec<(DocId, Vec<(String, u64, String)>)> =
            futures_util::stream::iter(listed.values().map(|meta| meta.id.clone()).collect::<Vec<_>>())
                .map(|id| async move { self.files_of(ws, &id).await.map(|files| (id, files)) })
                .buffer_unordered(BODIES_AT_ONCE)
                .try_collect()
                .await?;
        for (id, files) in rebuilt {
            if let Err(e) = self.blobs.reconstruct_doc_blobs(ws, id.as_str(), files) {
                log::warn!("JP-232 reconstruct: rebuild {}/{} failed: {}", ws.as_str(), id.as_str(), e);
            }
        }
        // A blob-less workspace converges to an empty ledger.
        self.blobs.mark_ledger_dirty(ws);
        log::info!("JP-232 rebuilt blob bookkeeping for {} from doc corpus", ws.as_str());
        Ok(())
    }

    /// The files a stored document refers to, with their sizes and types. None
    /// for a document whose body isn't in storage, or can't be parsed.
    async fn files_of(&self, ws: &WorkspaceId, id: &DocId) -> Result<Vec<(String, u64, String)>, StorageUnreadable> {
        let key = self.s3.doc_object_key(ws, id, "json");
        let body = self.s3.get_object_at(&key).await.map_err(|e| {
            log::warn!("JP-232 reconstruct: R2 get {} failed: {}", key, e);
            StorageUnreadable
        })?;
        let Some(body) = body else { return Ok(Vec::new()) };
        let doc: serde_json::Value = match serde_json::from_slice(&body) {
            Ok(doc) => doc,
            Err(e) => {
                log::warn!("JP-232 reconstruct: parse {} failed: {}", key, e);
                return Ok(Vec::new());
            }
        };
        let mut files = Vec::new();
        for hash in crate::api::blob_refs_from_doc(&doc) {
            let (size, mime) = match self.s3.head_object_typed(ws, &hash).await {
                Ok(Some((size, mime))) => (size, mime.unwrap_or_else(default_blob_mime)),
                // Bytes missing/unreadable in R2: still record the ref + ACL
                // (size 0) so GC never treats a referenced blob as orphaned;
                // size self-corrects on the next upload/finalize of that hash.
                Ok(None) => {
                    log::warn!(
                        "JP-232 reconstruct: blob {}/{} absent in R2; recording ref with size 0",
                        ws.as_str(),
                        hash
                    );
                    (0, default_blob_mime())
                }
                Err(e) => {
                    log::warn!("JP-232 reconstruct: HEAD {}/{} failed: {}", ws.as_str(), hash, e);
                    (0, default_blob_mime())
                }
            };
            files.push((hash, size, mime));
        }
        Ok(files)
    }
}

/// Default MIME for a blob whose stored content-type can't be read during the
/// JP-232 reconstruct fallback. Display-only; never affects GC or quota.
fn default_blob_mime() -> String {
    "application/octet-stream".to_string()
}
