//! Closing a workspace, for good.
//!
//! The control plane closes a workspace with
//! `POST /api/v1/internal/workspace/<ws>/close`. From then on the relay serves
//! nothing of it and writes nothing more of it to object storage: not on this
//! machine, and not on one that starts later over the same storage.
//!
//! A closure is kept as a record in two places: on the machine's volume, at
//! `relay_documents/closed/<ws>.json`, and in object storage, at
//! `closed/<ws>.json` under the backend's key prefix. Both sit outside the
//! workspace's own folders (`workspaces/<ws>/` on the volume, `docs/<ws>/` and
//! `ws/<ws>/` in storage), so removing those leaves the record. Nothing in the
//! relay deletes a record.
//!
//! A record's presence closes its workspace. One that can't be read, or doesn't
//! parse, leaves the workspace's state unknown, never open: the workspace is
//! refused as while storage can't be read, with a "try again", and nothing of
//! it is written to storage. Closing the workspace again writes a good record.
//!
//! The volume's record of a workspace is read the first time the workspace is
//! asked about, and remembered. Storage is asked only about a workspace the
//! volume doesn't hold, before it is restored ([`super::cold_start`]). That
//! relies on one relay machine serving a workspace: a closure made on another
//! machine, of a workspace this volume holds, would go unseen.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{PoisonError, RwLock};

use serde::{Deserialize, Serialize};
use tokio::sync::watch;

use super::blob_backend::{S3Backend, WriteGate};
use super::documents::{StorageUnreadable, WorkspaceUnavailable};
use super::protocol::WorkspaceId;

/// What the relay knows about whether a workspace is closed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Closure {
    /// No record of a closure.
    Open,
    /// Closed, for good.
    Closed,
    /// A record is there but can't be read or parsed: not open, and not known
    /// to be closed either.
    Unknown,
}

/// The record of a workspace's closure, the same on the volume and in storage.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClosureRecord {
    pub workspace: String,
    /// When the workspace was first closed, in Unix milliseconds.
    pub closed_at: u64,
}

impl ClosureRecord {
    /// The record of a closure made now.
    pub fn now(ws: &WorkspaceId) -> Self {
        Self { workspace: ws.as_str().to_string(), closed_at: super::documents::now_ms() }
    }

    /// A record from its stored bytes; `None` if they don't parse as one.
    pub fn parse(bytes: &[u8]) -> Option<Self> {
        serde_json::from_slice(bytes).ok()
    }

    pub fn to_bytes(&self) -> Vec<u8> {
        serde_json::to_vec(self).expect("a closure record serializes")
    }
}

/// The closed workspaces this relay knows of, and the record of each on the
/// volume. Shared, through the document store, by every way into a workspace.
pub struct Closures {
    /// `relay_documents/closed/`.
    dir: PathBuf,
    /// What is known by workspace: `true` closed, `false` no record on the
    /// volume. A record that can't be read isn't remembered, so it is read
    /// again the next time.
    known: RwLock<HashMap<WorkspaceId, bool>>,
    /// Moved on once a closure is recorded, so every connection rechecks its
    /// session.
    announced: watch::Sender<u64>,
}

impl Closures {
    /// The closures kept under `documents_dir`.
    pub fn new(documents_dir: &Path) -> Self {
        let dir = documents_dir.join("closed");
        let _ = std::fs::create_dir_all(&dir);
        Self { dir, known: RwLock::new(HashMap::new()), announced: watch::channel(0).0 }
    }

    /// Whether `ws` is closed, as far as this machine knows.
    pub fn status(&self, ws: &WorkspaceId) -> Closure {
        if let Some(&closed) = self.known.read().unwrap_or_else(PoisonError::into_inner).get(ws) {
            return if closed { Closure::Closed } else { Closure::Open };
        }
        let read = match self.on_volume(ws) {
            Ok(record) => record.is_some(),
            Err(StorageUnreadable) => return Closure::Unknown,
        };
        // A closure recorded since the read above stands.
        let mut known = self.known.write().unwrap_or_else(PoisonError::into_inner);
        if *known.entry(ws.clone()).or_insert(read) {
            Closure::Closed
        } else {
            Closure::Open
        }
    }

    /// Whether anything of `ws` may be written to storage: only while it is
    /// known to be open.
    pub fn writable(&self, ws: &WorkspaceId) -> bool {
        self.status(ws) == Closure::Open
    }

    /// [`Self::status`] as a gate: `Ok` only while `ws` is open.
    pub fn check(&self, ws: &WorkspaceId) -> Result<(), WorkspaceUnavailable> {
        match self.status(ws) {
            Closure::Open => Ok(()),
            Closure::Closed => Err(WorkspaceUnavailable::Closed),
            Closure::Unknown => Err(WorkspaceUnavailable::Unreadable),
        }
    }

    /// Close `ws` here, in memory: from now on nothing of it is served and
    /// nothing of it is written to storage. The records are the caller's to
    /// write ([`Self::keep_on_volume`]), and connections are told after
    /// ([`Self::announce`]).
    pub fn mark_closed(&self, ws: &WorkspaceId) {
        self.known.write().unwrap_or_else(PoisonError::into_inner).insert(ws.clone(), true);
    }

    /// A closure found recorded in storage: closed here too, kept on the
    /// volume, and announced.
    pub fn found(&self, ws: &WorkspaceId, record: &ClosureRecord) {
        self.mark_closed(ws);
        if let Err(e) = self.keep_on_volume(ws, record) {
            log::warn!("keeping the closure of {} on the volume failed: {}", ws.as_str(), e);
        }
        self.announce();
    }

    /// The record of `ws`'s closure on the volume: `None` when there is none,
    /// an error when one is there but can't be read or parsed.
    pub fn on_volume(&self, ws: &WorkspaceId) -> Result<Option<ClosureRecord>, StorageUnreadable> {
        let path = self.path(ws);
        match std::fs::read(&path) {
            Ok(bytes) => match ClosureRecord::parse(&bytes) {
                Some(record) => Ok(Some(record)),
                None => {
                    log::warn!("the closure record {} doesn't parse", path.display());
                    Err(StorageUnreadable)
                }
            },
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => {
                log::warn!("the closure record {} can't be read: {}", path.display(), e);
                Err(StorageUnreadable)
            }
        }
    }

    /// Write `record` to the volume, whole or not at all.
    pub fn keep_on_volume(&self, ws: &WorkspaceId, record: &ClosureRecord) -> Result<(), String> {
        let _ = std::fs::create_dir_all(&self.dir);
        super::documents::write_atomic(&self.path(ws), &record.to_bytes()).map_err(|e| e.to_string())
    }

    /// Have every connection recheck its session now.
    pub fn announce(&self) {
        self.announced.send_modify(|n| *n = n.wrapping_add(1));
    }

    /// What [`Self::announce`] wakes.
    pub fn subscribe(&self) -> watch::Receiver<u64> {
        self.announced.subscribe()
    }

    fn path(&self, ws: &WorkspaceId) -> PathBuf {
        self.dir.join(format!("{}.json", ws.as_str()))
    }
}

/// Storage takes writes for a workspace only while it is open.
impl WriteGate for Closures {
    fn writable(&self, ws: &WorkspaceId) -> bool {
        Closures::writable(self, ws)
    }
}

/// The record of `ws`'s closure in object storage: `None` when there is none,
/// an error when storage can't be read, or the record doesn't parse.
pub(super) async fn in_storage(s3: &S3Backend, ws: &WorkspaceId) -> Result<Option<ClosureRecord>, StorageUnreadable> {
    let key = s3.closure_key(ws);
    match s3.get_object_at(&key).await {
        Ok(None) => Ok(None),
        Ok(Some(bytes)) => ClosureRecord::parse(&bytes).map(Some).ok_or_else(|| {
            log::warn!("the closure record {} in storage doesn't parse", key);
            StorageUnreadable
        }),
        Err(e) => {
            log::warn!("reading the closure record {} failed: {}", key, e);
            Err(StorageUnreadable)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ws(id: &str) -> WorkspaceId {
        WorkspaceId::from_configured(id).unwrap()
    }

    #[test]
    fn a_workspace_without_a_record_is_open() {
        let dir = tempfile::tempdir().unwrap();
        let closures = Closures::new(dir.path());
        assert_eq!(closures.status(&ws("w1")), Closure::Open);
        assert_eq!(closures.check(&ws("w1")), Ok(()));
        assert!(closures.writable(&ws("w1")));
    }

    #[test]
    fn a_closure_kept_on_the_volume_holds_on_the_next_start() {
        let dir = tempfile::tempdir().unwrap();
        let closures = Closures::new(dir.path());
        let record = ClosureRecord::now(&ws("w1"));
        closures.mark_closed(&ws("w1"));
        closures.keep_on_volume(&ws("w1"), &record).unwrap();
        assert_eq!(closures.check(&ws("w1")), Err(WorkspaceUnavailable::Closed));

        let restarted = Closures::new(dir.path());
        assert_eq!(restarted.status(&ws("w1")), Closure::Closed);
        assert_eq!(restarted.on_volume(&ws("w1")), Ok(Some(record)));
        assert!(!restarted.writable(&ws("w1")));
        assert_eq!(restarted.status(&ws("w2")), Closure::Open, "only that one");
    }

    #[test]
    fn a_record_that_does_not_parse_is_neither_open_nor_closed() {
        let dir = tempfile::tempdir().unwrap();
        let closures = Closures::new(dir.path());
        std::fs::write(dir.path().join("closed/w1.json"), b"not a closure").unwrap();
        assert_eq!(closures.status(&ws("w1")), Closure::Unknown);
        assert_eq!(closures.check(&ws("w1")), Err(WorkspaceUnavailable::Unreadable));
        assert!(!closures.writable(&ws("w1")), "nothing of it is written");
        // Not remembered: a good record, written again, is read.
        closures.keep_on_volume(&ws("w1"), &ClosureRecord::now(&ws("w1"))).unwrap();
        assert_eq!(closures.status(&ws("w1")), Closure::Closed);
    }

    #[test]
    fn a_closure_made_after_a_workspace_was_asked_about_stands() {
        let dir = tempfile::tempdir().unwrap();
        let closures = Closures::new(dir.path());
        assert_eq!(closures.status(&ws("w1")), Closure::Open);
        closures.mark_closed(&ws("w1"));
        assert_eq!(closures.status(&ws("w1")), Closure::Closed);
    }

    #[test]
    fn a_closure_found_in_storage_is_kept_and_announced() {
        let dir = tempfile::tempdir().unwrap();
        let closures = Closures::new(dir.path());
        let announced = closures.subscribe();
        let record = ClosureRecord { workspace: "w1".into(), closed_at: 42 };
        closures.found(&ws("w1"), &record);
        assert!(announced.has_changed().unwrap(), "announced");
        assert_eq!(closures.status(&ws("w1")), Closure::Closed);
        assert_eq!(Closures::new(dir.path()).on_volume(&ws("w1")), Ok(Some(record)), "kept on the volume");
    }
}
