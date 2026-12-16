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
//! A workspace is known here by its id in Unicode NFC, the form object storage
//! names its objects in. An id in another form names the same stored objects,
//! so it is the same workspace here and can't stay open while its twin is
//! closed. Neither form is refused.
//!
//! A record's presence closes its workspace. A record on the volume that can't
//! be read, or doesn't parse, leaves the workspace's state unknown, never open:
//! the workspace is refused as while storage can't be read, with a "try
//! again", and nothing of it is written to storage. Closing the workspace again
//! writes a good record.
//!
//! A relay with object storage lists the records there when it starts, before
//! it serves, restores or uploads anything, so a closure the volume doesn't
//! have (a record lost in a crash, or a volume older than the closure) still
//! holds. Until that list has been read, every workspace not known to be
//! closed is unknown. After it, the volume's record of a workspace is read the
//! first time the workspace is asked about, and remembered. Storage is asked
//! again only about a workspace this machine doesn't hold
//! ([`super::cold_start`]), which also finds a closure made by another machine
//! since this one started.
//!
//! A write to a workspace's objects is counted while it's under way
//! ([`Closures::begin_write`]). Closing waits for the writes already under way
//! to end ([`Closures::writes_done`]), so once the close is answered the
//! relay writes nothing more of the workspace to storage. An upload URL handed
//! out before the close stays usable until it expires: a file a client uploads
//! through it lands in storage, but finalizing it is refused, so no document
//! refers to it.

use std::borrow::Cow;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError, RwLock, RwLockReadGuard, RwLockWriteGuard};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio::sync::{watch, Notify, OwnedMutexGuard};

use super::blob_backend::{S3Backend, WriteGate};
use super::documents::{StorageUnreadable, WorkspaceUnavailable};
use super::protocol::WorkspaceId;

/// The most a caller that mustn't keep a client waiting (a sign-in) waits on
/// storage for a closure record, in one attempt.
const QUICK_READ: Duration = Duration::from_secs(2);

/// What the relay knows about whether a workspace is closed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Closure {
    /// No record of a closure.
    Open,
    /// Closed, for good.
    Closed,
    /// A record is there but can't be read or parsed, or the closures in
    /// object storage haven't been read yet: not open, and not known to be
    /// closed either.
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
        Self { workspace: nfc(ws.as_str()).into_owned(), closed_at: super::documents::now_ms() }
    }

    /// A record from its stored bytes; `None` if they don't parse as one.
    pub fn parse(bytes: &[u8]) -> Option<Self> {
        serde_json::from_slice(bytes).ok()
    }

    pub fn to_bytes(&self) -> Vec<u8> {
        serde_json::to_vec(self).expect("a closure record serializes")
    }
}

/// What object storage holds of a workspace's closure.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InStorage {
    /// No record: not closed there.
    Nothing,
    /// Closed, as the record says.
    Record(ClosureRecord),
    /// Closed, by a record that doesn't parse: when isn't known.
    Unparsed,
}

/// The closed workspaces this relay knows of, and the record of each on the
/// volume. Shared, through the document store, by every way into a workspace.
pub struct Closures {
    /// `relay_documents/closed/`.
    dir: PathBuf,
    shared: Arc<Shared>,
    /// Moved on once a closure is recorded, so every connection rechecks its
    /// session.
    announced: watch::Sender<u64>,
    /// One close of a workspace at a time, by its id in NFC.
    closing: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    /// A test's chance to act between reading a volume record and noting what
    /// it said: where a closure can land.
    #[cfg(test)]
    between_read_and_note: Mutex<Option<Box<dyn FnOnce(&Closures) + Send>>>,
}

/// What the closures and the writes under way share.
struct Shared {
    state: RwLock<State>,
    /// Woken when a workspace's last write under way ends.
    writes_ended: Notify,
}

struct State {
    /// By NFC id: `true` closed, `false` no record on the volume. A record
    /// that can't be read isn't remembered, so it is read again the next time.
    known: HashMap<String, bool>,
    /// Whether the closures in object storage have been read (or there are
    /// none to read). Until then a workspace not known to be closed is unknown.
    listed: bool,
    /// By NFC id: the writes to the workspace's objects under way.
    writing: HashMap<String, usize>,
}

impl Shared {
    fn read(&self) -> RwLockReadGuard<'_, State> {
        self.state.read().unwrap_or_else(PoisonError::into_inner)
    }

    fn write(&self) -> RwLockWriteGuard<'_, State> {
        self.state.write().unwrap_or_else(PoisonError::into_inner)
    }
}

impl State {
    fn settle(&self, closed: bool) -> Closure {
        match (closed, self.listed) {
            (true, _) => Closure::Closed,
            (false, true) => Closure::Open,
            (false, false) => Closure::Unknown,
        }
    }
}

/// A write to a workspace's objects, under way until dropped.
pub struct WriteUnderWay {
    shared: Arc<Shared>,
    key: String,
}

impl Drop for WriteUnderWay {
    fn drop(&mut self) {
        let last = {
            let mut state = self.shared.write();
            match state.writing.get_mut(&self.key) {
                Some(n) if *n > 1 => {
                    *n -= 1;
                    false
                }
                Some(_) => {
                    state.writing.remove(&self.key);
                    true
                }
                None => false,
            }
        };
        if last {
            self.shared.writes_ended.notify_waiters();
        }
    }
}

/// An id in Unicode NFC: what names its closure.
fn nfc(id: &str) -> Cow<'_, str> {
    icu_normalizer::ComposingNormalizerBorrowed::new_nfc().normalize(id)
}

impl Closures {
    /// The closures kept under `documents_dir`.
    pub fn new(documents_dir: &Path) -> Self {
        let dir = documents_dir.join("closed");
        let _ = std::fs::create_dir_all(&dir);
        let state = State { known: HashMap::new(), listed: true, writing: HashMap::new() };
        Self {
            dir,
            shared: Arc::new(Shared { state: RwLock::new(state), writes_ended: Notify::new() }),
            announced: watch::channel(0).0,
            closing: Mutex::new(HashMap::new()),
            #[cfg(test)]
            between_read_and_note: Mutex::new(None),
        }
    }

    /// Until [`Self::listed`], a workspace not known to be closed is unknown:
    /// for a relay whose object storage holds closures to read first.
    pub fn await_listing(&self) {
        self.shared.write().listed = false;
    }

    /// The closures read from object storage, by workspace id in any form:
    /// each is closed here from now on, and every other workspace is what its
    /// volume record says. Connections recheck their sessions.
    pub fn listed(&self, closed: impl IntoIterator<Item = String>) {
        {
            let mut state = self.shared.write();
            for id in closed {
                state.known.insert(nfc(&id).into_owned(), true);
            }
            state.listed = true;
        }
        self.announce();
    }

    /// Whether `ws` is closed, as far as this machine knows.
    pub fn status(&self, ws: &WorkspaceId) -> Closure {
        let key = nfc(ws.as_str());
        {
            let state = self.shared.read();
            if let Some(&closed) = state.known.get(key.as_ref()) {
                return state.settle(closed);
            }
        }
        let read = match self.on_volume(ws) {
            Ok(record) => record.is_some(),
            Err(StorageUnreadable) => return Closure::Unknown,
        };
        self.between_read_and_note();
        let mut state = self.shared.write();
        // A closure noted since the read above stands.
        let closed = *state.known.entry(key.into_owned()).or_insert(read);
        state.settle(closed)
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

    /// Close `ws` here, in memory: from now on nothing of it is served and no
    /// write to its objects begins. The records are the caller's to write
    /// ([`Self::keep_on_volume`]), connections are told after
    /// ([`Self::announce`]), and the writes already under way are waited for
    /// ([`Self::writes_done`]).
    pub fn mark_closed(&self, ws: &WorkspaceId) {
        self.shared.write().known.insert(nfc(ws.as_str()).into_owned(), true);
    }

    /// Begin a write to `ws`'s objects: `None`, refused, unless the workspace
    /// is open. The write is under way until the returned value is dropped.
    pub fn begin_write(&self, ws: &WorkspaceId) -> Option<WriteUnderWay> {
        // Reads the volume's record first if it hasn't been read yet.
        if self.status(ws) != Closure::Open {
            return None;
        }
        let key = nfc(ws.as_str()).into_owned();
        let mut state = self.shared.write();
        // Closed since the line above: a closure is noted under this lock, so
        // a write is either counted before it, and waited for, or refused.
        let closed = state.known.get(&key).copied().unwrap_or(true);
        if state.settle(closed) != Closure::Open {
            return None;
        }
        *state.writing.entry(key.clone()).or_insert(0) += 1;
        Some(WriteUnderWay { shared: Arc::clone(&self.shared), key })
    }

    /// Wait, for at most `within`, until no write to `ws`'s objects is under
    /// way: whether none is.
    pub async fn writes_done(&self, ws: &WorkspaceId, within: Duration) -> bool {
        let key = nfc(ws.as_str()).into_owned();
        let until = tokio::time::Instant::now() + within;
        loop {
            let ended = self.shared.writes_ended.notified();
            tokio::pin!(ended);
            ended.as_mut().enable();
            if !self.shared.read().writing.contains_key(&key) {
                return true;
            }
            if tokio::time::timeout_at(until, ended).await.is_err() {
                return false;
            }
        }
    }

    /// Wait for the closes of `ws` under way, then hold off others until the
    /// returned guard drops: closes of a workspace take turns.
    pub async fn one_close_at_a_time(&self, ws: &WorkspaceId) -> OwnedMutexGuard<()> {
        let turn = {
            let mut closing = self.closing.lock().unwrap_or_else(PoisonError::into_inner);
            Arc::clone(closing.entry(nfc(ws.as_str()).into_owned()).or_default())
        };
        turn.lock_owned().await
    }

    /// What storage holds of `ws`'s closure, noted here: a closure found there
    /// is [`Self::found`]. Whether `ws` is closed.
    pub fn noted(&self, ws: &WorkspaceId, stored: InStorage) -> bool {
        let record = match stored {
            InStorage::Nothing => return false,
            InStorage::Record(record) => Some(record),
            InStorage::Unparsed => None,
        };
        log::info!("{} was closed: its closure record is in storage", ws.as_str());
        self.found(ws, record.as_ref());
        true
    }

    /// A closure found recorded in storage: closed here too, kept on the
    /// volume when its record parses, and announced.
    pub fn found(&self, ws: &WorkspaceId, record: Option<&ClosureRecord>) {
        self.mark_closed(ws);
        if let Some(record) = record {
            if let Err(e) = self.keep_on_volume(ws, record) {
                log::warn!("keeping the closure of {} on the volume failed: {}", ws.as_str(), e);
            }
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

    /// Write `record` to the volume, whole or not at all, and durably: the
    /// folder is synced after the rename, since a record lost in a crash would
    /// leave the workspace open on this machine.
    pub fn keep_on_volume(&self, ws: &WorkspaceId, record: &ClosureRecord) -> Result<(), String> {
        let _ = std::fs::create_dir_all(&self.dir);
        super::documents::write_atomic(&self.path(ws), &record.to_bytes()).map_err(|e| e.to_string())?;
        std::fs::File::open(&self.dir).and_then(|dir| dir.sync_all()).map_err(|e| e.to_string())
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
        self.dir.join(format!("{}.json", nfc(ws.as_str())))
    }

    #[cfg(test)]
    fn between_read_and_note(&self) {
        let between = self.between_read_and_note.lock().unwrap_or_else(PoisonError::into_inner).take();
        if let Some(between) = between {
            between(self);
        }
    }

    #[cfg(not(test))]
    fn between_read_and_note(&self) {}
}

/// Storage takes writes for a workspace only while it is open, and counts
/// them while they're under way.
impl WriteGate for Closures {
    fn begin(&self, ws: &WorkspaceId) -> Option<Box<dyn Send>> {
        self.begin_write(ws).map(|under_way| Box::new(under_way) as Box<dyn Send>)
    }

    fn writable(&self, ws: &WorkspaceId) -> bool {
        Closures::writable(self, ws)
    }
}

/// What object storage holds of `ws`'s closure; an error when it can't be
/// read.
pub(super) async fn in_storage(s3: &S3Backend, ws: &WorkspaceId) -> Result<InStorage, StorageUnreadable> {
    let key = s3.closure_key(ws);
    stored(&key, s3.get_object_at(&key).await)
}

/// [`in_storage`] in one attempt of at most a couple of seconds, for a caller
/// that mustn't keep a client waiting.
pub(super) async fn in_storage_quickly(s3: &S3Backend, ws: &WorkspaceId) -> Result<InStorage, StorageUnreadable> {
    let key = s3.closure_key(ws);
    stored(&key, s3.get_object_at_once(&key, QUICK_READ).await)
}

fn stored(key: &str, read: Result<Option<Vec<u8>>, String>) -> Result<InStorage, StorageUnreadable> {
    match read {
        Ok(None) => Ok(InStorage::Nothing),
        Ok(Some(bytes)) => Ok(match ClosureRecord::parse(&bytes) {
            Some(record) => InStorage::Record(record),
            None => {
                log::warn!("the closure record {} in storage doesn't parse", key);
                InStorage::Unparsed
            }
        }),
        Err(e) => {
            log::warn!("reading the closure record {} failed: {}", key, e);
            Err(StorageUnreadable)
        }
    }
}

/// The workspaces whose closure is recorded in object storage, by the names
/// of their records.
pub(super) async fn listed_in_storage(s3: &S3Backend) -> Result<Vec<String>, String> {
    let prefix = s3.closures_prefix();
    let listed = s3.list_objects(&prefix).await?;
    Ok(listed
        .into_iter()
        .filter_map(|object| {
            let id = object.key.strip_prefix(prefix.as_str())?.strip_suffix(".json")?;
            (!id.is_empty() && !id.contains('/')).then(|| id.to_string())
        })
        .collect())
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

    /// A close that lands while the workspace's volume record is being read
    /// (none there) isn't undone by what the read found.
    #[test]
    fn a_closure_noted_while_the_volume_is_read_stands() {
        let dir = tempfile::tempdir().unwrap();
        let closures = Closures::new(dir.path());
        *closures.between_read_and_note.lock().unwrap() = Some(Box::new(|closures| closures.mark_closed(&ws("w1"))));
        assert_eq!(closures.status(&ws("w1")), Closure::Closed, "the read found no record, after the close");
        assert_eq!(closures.status(&ws("w1")), Closure::Closed, "and kept");
        assert!(closures.begin_write(&ws("w1")).is_none());
    }

    #[test]
    fn a_closure_found_in_storage_is_kept_and_announced() {
        let dir = tempfile::tempdir().unwrap();
        let closures = Closures::new(dir.path());
        let announced = closures.subscribe();
        let record = ClosureRecord { workspace: "w1".into(), closed_at: 42 };
        closures.found(&ws("w1"), Some(&record));
        assert!(announced.has_changed().unwrap(), "announced");
        assert_eq!(closures.status(&ws("w1")), Closure::Closed);
        assert_eq!(Closures::new(dir.path()).on_volume(&ws("w1")), Ok(Some(record)), "kept on the volume");

        // One whose record doesn't parse closes the workspace all the same.
        closures.found(&ws("w2"), None);
        assert_eq!(closures.status(&ws("w2")), Closure::Closed);
        assert_eq!(closures.on_volume(&ws("w2")), Ok(None), "nothing to keep");
    }

    /// Until the closures in storage are read, no workspace is open, and none
    /// is written: one closed there may have lost its record here.
    #[test]
    fn until_the_closures_in_storage_are_read_no_workspace_is_open() {
        let dir = tempfile::tempdir().unwrap();
        let closures = Closures::new(dir.path());
        closures.keep_on_volume(&ws("here"), &ClosureRecord::now(&ws("here"))).unwrap();
        closures.await_listing();
        assert_eq!(closures.status(&ws("w1")), Closure::Unknown);
        assert_eq!(closures.check(&ws("w1")), Err(WorkspaceUnavailable::Unreadable));
        assert!(closures.begin_write(&ws("w1")).is_none());
        assert_eq!(closures.status(&ws("here")), Closure::Closed, "a closure on the volume holds meanwhile");

        let announced = closures.subscribe();
        closures.listed(["w2".to_string()]);
        assert!(announced.has_changed().unwrap(), "connections recheck");
        assert_eq!(closures.status(&ws("w1")), Closure::Open);
        assert_eq!(closures.status(&ws("w2")), Closure::Closed, "closed in storage, not on this volume");
        assert_eq!(closures.status(&ws("here")), Closure::Closed);
    }

    /// A write that began before the closure is waited for; none begins
    /// after it.
    #[tokio::test]
    async fn a_write_under_way_is_waited_for() {
        let dir = tempfile::tempdir().unwrap();
        let closures = Closures::new(dir.path());
        let (first, second) = (closures.begin_write(&ws("w1")).unwrap(), closures.begin_write(&ws("w1")).unwrap());
        let other = closures.begin_write(&ws("w2")).unwrap();
        closures.mark_closed(&ws("w1"));
        assert!(closures.begin_write(&ws("w1")).is_none(), "none begins once closed");
        assert!(!closures.writes_done(&ws("w1"), Duration::from_millis(20)).await, "two under way");
        drop(first);
        assert!(!closures.writes_done(&ws("w1"), Duration::from_millis(20)).await, "one under way");
        let w1 = ws("w1");
        let done = closures.writes_done(&w1, Duration::from_secs(5));
        let ending = async {
            tokio::time::sleep(Duration::from_millis(20)).await;
            drop(second);
        };
        let (done, ()) = tokio::join!(done, ending);
        assert!(done, "the last one ended");
        assert!(!closures.writes_done(&ws("w2"), Duration::ZERO).await, "another workspace's is its own");
        drop(other);
        assert!(closures.writes_done(&ws("w2"), Duration::ZERO).await);
    }

    /// Two spellings of an id, in Unicode NFC and NFD, are one workspace:
    /// closing either closes both, in memory and on the volume.
    #[test]
    fn every_spelling_of_a_workspace_is_closed_together() {
        let dir = tempfile::tempdir().unwrap();
        let closures = Closures::new(dir.path());
        let (composed, decomposed) = (ws("w\u{e9}"), ws("we\u{301}"));
        let under_way = closures.begin_write(&decomposed).unwrap();
        closures.mark_closed(&composed);
        assert_eq!(closures.status(&decomposed), Closure::Closed);
        assert!(closures.begin_write(&decomposed).is_none());
        closures.keep_on_volume(&decomposed, &ClosureRecord::now(&decomposed)).unwrap();
        assert!(dir.path().join("closed/w\u{e9}.json").exists(), "recorded under the NFC spelling");
        assert!(!dir.path().join("closed/we\u{301}.json").exists());
        let restarted = Closures::new(dir.path());
        assert_eq!(restarted.status(&composed), Closure::Closed);
        assert_eq!(restarted.status(&decomposed), Closure::Closed);
        drop(under_way);
        let elsewhere = tempfile::tempdir().unwrap();
        let fresh = Closures::new(elsewhere.path());
        fresh.listed(["we\u{301}".to_string()]);
        assert_eq!(fresh.status(&composed), Closure::Closed, "listed in either form");
    }

    /// Closes of one workspace take turns, in either spelling; another
    /// workspace's don't wait.
    #[tokio::test]
    async fn closes_of_a_workspace_take_turns() {
        let dir = tempfile::tempdir().unwrap();
        let closures = Closures::new(dir.path());
        let first = closures.one_close_at_a_time(&ws("w\u{e9}")).await;
        let waited = tokio::time::timeout(Duration::from_millis(20), closures.one_close_at_a_time(&ws("we\u{301}"))).await;
        assert!(waited.is_err(), "the second waits its turn");
        assert!(tokio::time::timeout(Duration::from_millis(20), closures.one_close_at_a_time(&ws("w2"))).await.is_ok());
        drop(first);
        assert!(tokio::time::timeout(Duration::from_secs(5), closures.one_close_at_a_time(&ws("we\u{301}"))).await.is_ok());
    }
}
