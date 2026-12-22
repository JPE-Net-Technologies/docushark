//! Blob storage module for embedded files
//!
//! Provides content-addressed blob storage for files embedded in documents.
//! Blobs are stored with two-level directory sharding by hash prefix to avoid
//! filesystem issues with large numbers of files.
//!
//! Storage structure:
//! ```text
//! app_data_dir/relay_documents/
//!   blobs/
//!     ab/
//!       cd/
//!         abcd1234...  # Full SHA-256 hash as filename
//!   blob_index.json    # Metadata index
//! ```

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::io;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::RwLock;
use std::time::Instant;

use tokio::sync::mpsc::UnboundedSender;

use super::blob_backend::BlobBackend;
use super::documents::VersionRingObserver;
use super::protocol::{DocId, WorkspaceId};

/// Metadata for a stored blob
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlobMetadata {
    /// SHA-256 hash of the blob content (content ID)
    pub hash: String,
    /// Size of the blob in bytes
    pub size: u64,
    /// MIME type of the blob
    pub mime_type: String,
    /// Upload timestamp (Unix milliseconds)
    pub created_at: u64,
    /// User ID who uploaded the blob
    pub uploaded_by: String,
}

/// Per-`(workspace, hash)` access control entry. The bytes stay
/// content-addressed and globally deduplicated; this sidecar grants
/// access to a workspace. A blob with no ACL entry for the requesting
/// workspace is treated as nonexistent (404, not 403 — confirming
/// existence across workspaces would itself be a leak).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlobAcl {
    pub workspace: WorkspaceId,
    pub hash: String,
    pub uploaded_by: String,
    pub uploaded_at: u64,
}

/// One persisted row of the per-document blob-reference map (JP-120). The
/// in-memory form is `(workspace, doc_id) -> {hash}`; this is its
/// on-disk shape in `blob_refs.json` (a flat `Vec`, mirroring `BlobAcl`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocRefRow {
    pub workspace: WorkspaceId,
    pub doc_id: String,
    pub hashes: Vec<String>,
}

/// One persisted row of the version-reference map (DSK-271): the known blob
/// hashes one kept version of a document refers to. On disk in
/// `blob_version_refs.json`. An empty `hashes` records that the version was
/// read and refers to none, so the startup backfill doesn't read it again.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VersionRefRow {
    pub workspace: WorkspaceId,
    pub doc_id: String,
    pub point_id: String,
    pub hashes: Vec<String>,
}

/// The blob hashes a document's kept versions refer to, by version id.
type VersionRefs = HashMap<String, HashSet<String>>;

/// One persisted row of the per-`(workspace, hash)` provenance set: opaque
/// caller-supplied source/tag strings recorded at ingest (e.g. an importer
/// name), for audit + cleanup. **Additive** — a content-addressed blob
/// shared by several sources accumulates all their tags. Purely **advisory**
/// metadata: GC is still driven by ACLs/refcounts (JP-120), never by these tags.
/// On-disk shape in `blob_provenance.json` (a flat `Vec`, mirroring `BlobAcl`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlobProvenanceRow {
    pub workspace: WorkspaceId,
    pub hash: String,
    pub sources: Vec<String>,
}

/// Per-workspace durable projection of the blob bookkeeping (JP-232), mirrored
/// to R2 as `docs/<ws>/blob_ledger.json`. On a recycled machine whose on-volume
/// sidecars are gone, restoring this rehydrates a workspace's ACLs, per-document
/// refcounts, and size/mime — so reads, GC, and quota survive volume loss
/// without re-walking the doc corpus. Written from live in-memory state, so it
/// is **independent of the (best-effort) R2 document index**: a doc missing from
/// the index still has its blob refs preserved here.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceBlobLedger {
    /// Blob hashes this workspace holds an ACL grant for.
    pub acls: Vec<String>,
    /// Per-document blob references — the refcount source. (`DocRefRow.workspace`
    /// is redundant in a per-ws ledger; install trusts the ws it restores into.)
    pub doc_refs: Vec<DocRefRow>,
    /// Index metadata for every hash the workspace references.
    pub blobs: Vec<LedgerBlob>,
    /// The blobs each published copy lists (DSK-296), so a recycled machine
    /// keeps holding them. Absent in a ledger written before DSK-296, which
    /// reads as none; an older relay ignores the field.
    #[serde(default)]
    pub published_refs: Vec<DocRefRow>,
    /// The workspace's objects whose delete the orphan grace is holding back
    /// (DSK-64), so a recycled machine still deletes them. Absent in a ledger
    /// written before DSK-64, which reads as none; an older relay ignores it.
    #[serde(default)]
    pub pending_deletes: Vec<String>,
}

/// The reclaims the orphan grace is holding back (JP-127), saved so a restart
/// doesn't forget them (DSK-64). On disk in `blob_pending_reclaims.json`. It
/// saves which reclaims are pending, not since when: a restored one waits a
/// full grace from the restart, because the grace is there so a client can
/// correct a dropped reference, and none could while the relay was down.
#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PendingReclaims {
    /// Shared bytes (filesystem mode) that no workspace holds an ACL for.
    #[serde(default)]
    hashes: Vec<String>,
    /// Workspace objects (object-storage mode) whose ACL is gone.
    #[serde(default)]
    objects: Vec<PendingObject>,
}

/// One workspace object in [`PendingReclaims`].
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PendingObject {
    workspace: WorkspaceId,
    hash: String,
}

/// One blob's index metadata as carried in a [`WorkspaceBlobLedger`] — enough to
/// reconstruct a [`BlobMetadata`] exactly (the ledger is built from the live
/// index, so `created_at`/`uploaded_by` round-trip at full fidelity).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LedgerBlob {
    pub hash: String,
    pub size: u64,
    pub mime_type: String,
    pub created_at: u64,
    pub uploaded_by: String,
}

/// Failure modes of [`BlobStore::save_blob_with_quota`]. The HTTP layer
/// maps `QuotaExceeded` to **507 Insufficient Storage** (JP-81), a hash
/// mismatch to 400, and IO to 500.
#[derive(Debug)]
pub enum SaveBlobError {
    /// The uploaded bytes don't hash to the claimed `:hash`.
    HashMismatch { expected: String, actual: String },
    /// Granting this new `(ws, hash)` would push the workspace's
    /// full-size-per-grant total past its storage quota. A re-upload of
    /// an already-granted hash never produces this (dedup adds 0).
    /// NOTE (JP-443): callers pass the quota REMAINING after the workspace's
    /// recorded document bytes (`ServerState::blob_quota_remaining`), so the
    /// `used`/`quota` numbers here are blob-only / doc-adjusted respectively —
    /// clients key on the 507 status + the stable "storage quota exceeded"
    /// prefix, not on these figures.
    QuotaExceeded { used: u64, quota: u64, incoming: u64 },
    /// Filesystem / index-persistence failure.
    Io(String),
}

impl std::fmt::Display for SaveBlobError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            // Keep the "Hash mismatch" wording — the REST layer and tests
            // match on it.
            SaveBlobError::HashMismatch { expected, actual } => {
                write!(f, "Hash mismatch: expected {}, got {}", expected, actual)
            }
            SaveBlobError::QuotaExceeded { used, quota, incoming } => write!(
                f,
                "storage quota exceeded: {} used + {} incoming > {} quota",
                used, incoming, quota
            ),
            SaveBlobError::Io(e) => write!(f, "{}", e),
        }
    }
}

/// How long sending a blob's bytes lets the sender name the blob in a
/// document ([`BlobStore::holds_possession`]): long enough for an import that
/// uploads its files first and writes the documents that show them after.
pub const POSSESSION_TTL_MS: u64 = 24 * 60 * 60 * 1000;

/// The most bound upload links remembered at once. Past it, the oldest is
/// forgotten first, and its upload finalizes without possession.
pub const MINTED_UPLOADS_IN_ALL: usize = 100_000;

/// The upload links minted bound to their file, by nonce: for whom, for
/// which file, and until when. In memory only: after a restart, an upload
/// under way still finalizes, without possession.
#[derive(Default)]
struct MintedUploads {
    by_nonce: HashMap<String, MintedUpload>,
    /// Nonces by when they lapse, oldest first. A used one stays until it
    /// reaches the front.
    lapsing: std::collections::VecDeque<(u64, String)>,
}

struct MintedUpload {
    ws: WorkspaceId,
    user: String,
    hash: String,
    lapses_at: u64,
}

/// The most sends [`RecentSends`] keeps for one caller in one workspace. An
/// import sends one page's files and then writes that page, so the sends it
/// still needs are its newest: the files that one write names. A prose write
/// holds at most 1 MiB, and each `blob://<hash>` in it at least 71 bytes, so
/// it names at most 14,768 files, and this bound keeps them all. Past it, the
/// caller's own oldest send goes, and no one else's.
const SENDS_PER_HOLDER: usize = 16_384;

/// The most sends [`RecentSends`] keeps in all: 10 to 15 MB, or some 47 MB
/// when every send is a different caller's. Past it, lapsed sends go first,
/// looked for at most once a minute, then the oldest send of whoever holds
/// the most: of several who hold as many, the one whose oldest send is the
/// oldest. The send being recorded is never the one that goes.
const SENDS_IN_ALL: usize = 100_000;

/// How often, at most, a full [`RecentSends`] looks for lapsed sends.
const SENDS_PRUNE_EVERY_MS: u64 = 60 * 1000;

/// The sends of each `(workspace, user)`: hash → when it was last sent, in
/// milliseconds since the epoch.
#[derive(Default)]
struct Sends {
    by_holder: HashMap<(WorkspaceId, String), HashMap<String, u64>>,
    /// How many sends `by_holder` holds, over every holder.
    total: usize,
    /// When lapsed sends were last looked for.
    pruned_at: u64,
}

/// Who sent which blob's bytes, and when, for [`POSSESSION_TTL_MS`]. In memory
/// only: a restart forgets it.
struct RecentSends {
    sends: RwLock<Sends>,
    per_holder: usize,
    in_all: usize,
}

impl Default for RecentSends {
    fn default() -> Self {
        Self::with_limits(SENDS_PER_HOLDER, SENDS_IN_ALL)
    }
}

/// The hash of the oldest send in `held`.
fn oldest_send(held: &HashMap<String, u64>) -> Option<String> {
    held.iter().min_by_key(|(_, at)| **at).map(|(hash, _)| hash.clone())
}

/// Give a map's spare room back once it holds far fewer entries than it has
/// room for: a holder that filled up and then lapsed keeps no more than it
/// needs.
fn shrink_if_sparse<K: Eq + std::hash::Hash, V>(map: &mut HashMap<K, V>) {
    if map.capacity() > 64 && map.len() < map.capacity() / 4 {
        map.shrink_to(map.len() * 2);
    }
}

impl RecentSends {
    fn with_limits(per_holder: usize, in_all: usize) -> Self {
        Self { sends: RwLock::new(Sends::default()), per_holder, in_all }
    }

    fn record(&self, ws: &WorkspaceId, user: &str, hash: &str, at_ms: u64) {
        let Ok(mut sends) = self.sends.write() else {
            return;
        };
        let Sends { by_holder, total, pruned_at } = &mut *sends;
        {
            let held = by_holder.entry((ws.clone(), user.to_string())).or_default();
            if let Some(at) = held.get_mut(hash) {
                *at = (*at).max(at_ms);
                return;
            }
            if held.len() >= self.per_holder {
                if let Some(oldest) = oldest_send(held) {
                    held.remove(&oldest);
                    *total -= 1;
                }
            }
            held.insert(hash.to_string(), at_ms);
            *total += 1;
        }
        if *total <= self.in_all {
            return;
        }
        if at_ms.saturating_sub(*pruned_at) >= SENDS_PRUNE_EVERY_MS {
            *pruned_at = at_ms;
            for held in by_holder.values_mut() {
                let before = held.len();
                held.retain(|_, at| at_ms.saturating_sub(*at) < POSSESSION_TTL_MS);
                *total -= before - held.len();
                shrink_if_sparse(held);
            }
            by_holder.retain(|_, held| !held.is_empty());
            shrink_if_sparse(by_holder);
        }
        // The send just recorded is never the one to go: a holder whose only
        // send it is has none to give up.
        let recording = |key: &(WorkspaceId, String)| key.0 == *ws && key.1 == user;
        while *total > self.in_all {
            let Some(most) = by_holder.values().map(HashMap::len).max() else {
                break;
            };
            // Candidates by reference: only the one chosen is copied out.
            let victim = by_holder
                .iter()
                .filter(|(_, held)| held.len() == most)
                .filter_map(|(key, held)| {
                    held.iter()
                        .filter(|(sent, _)| !(recording(key) && sent.as_str() == hash))
                        .min_by_key(|(_, at)| **at)
                        .map(|(sent, at)| (*at, key, sent))
                })
                .min_by_key(|(at, _, _)| *at)
                .map(|(_, key, sent)| (key.clone(), sent.clone()));
            let Some((key, sent)) = victim else {
                break;
            };
            let Some(held) = by_holder.get_mut(&key) else {
                break;
            };
            held.remove(&sent);
            *total -= 1;
            if held.is_empty() {
                by_holder.remove(&key);
                shrink_if_sparse(by_holder);
            } else {
                shrink_if_sparse(held);
            }
        }
    }

    fn holds(&self, ws: &WorkspaceId, user: &str, hash: &str, now_ms: u64) -> bool {
        self.sends
            .read()
            .map(|sends| {
                sends
                    .by_holder
                    .get(&(ws.clone(), user.to_string()))
                    .and_then(|held| held.get(hash))
                    .is_some_and(|at| now_ms.saturating_sub(*at) < POSSESSION_TTL_MS)
            })
            .unwrap_or(false)
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.sends.read().map(|sends| sends.total).unwrap_or(0)
    }

    /// How many sends `(ws, user)`'s map has room for, and the outer map's room
    /// for holders.
    #[cfg(test)]
    fn room(&self, ws: &WorkspaceId, user: &str) -> (usize, usize) {
        self.sends
            .read()
            .map(|sends| {
                let held = sends.by_holder.get(&(ws.clone(), user.to_string())).map_or(0, HashMap::capacity);
                (held, sends.by_holder.capacity())
            })
            .unwrap_or((0, 0))
    }

    #[cfg(test)]
    fn held_by(&self, ws: &WorkspaceId, user: &str) -> usize {
        self.sends
            .read()
            .map(|sends| sends.by_holder.get(&(ws.clone(), user.to_string())).map_or(0, HashMap::len))
            .unwrap_or(0)
    }
}

/// Milliseconds since the epoch, for [`RecentSends`].
fn epoch_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

/// Content-addressed blob storage with per-`(workspace, hash)` ACLs.
pub struct BlobStore {
    /// Physical byte storage (filesystem today; object storage in future).
    /// Owns only the bytes — every map below is backend-agnostic bookkeeping.
    backend: BlobBackend,
    /// Directory holding the JSON sidecars (`blob_index.json`,
    /// `blob_acl.json`, `blob_refs.json`). Stays local regardless of where the
    /// blob *bytes* live.
    meta_dir: PathBuf,
    /// In-memory metadata index for fast lookups
    index: RwLock<HashMap<String, BlobMetadata>>,
    /// In-memory ACL set — `(workspace, hash)` is granted access.
    /// Persisted to `blob_acl.json` next to `blob_index.json`.
    acls: RwLock<HashSet<(WorkspaceId, String)>>,
    /// Per-document blob-reference map (JP-120): `(workspace, doc_id)` →
    /// the set of blob hashes that document references (its
    /// `blobReferences`). The refcount that decides when a `(ws,hash)` ACL
    /// can be released (no remaining doc in the workspace references it)
    /// and when the underlying bytes can be reclaimed (no workspace holds
    /// an ACL). Persisted to `blob_refs.json`. Keyed by doc-id `String` to
    /// avoid a `DocId: Hash` dependency. Kept with its reverse, hash →
    /// documents, for the read rule ([`Self::docs_referencing`]).
    doc_refs: RwLock<DocRefs>,
    /// The blob hashes each document's kept versions refer to (DSK-271):
    /// `(workspace, doc_id)` → version id → hashes. A blob stays while a kept
    /// version refers to it, so restoring the version brings its images and
    /// files back. Kept current by the document store's version-ring events
    /// ([`VersionRingObserver`]) and persisted to `blob_version_refs.json`.
    /// Volume-only, like the versions themselves: neither is in the R2 ledger.
    version_refs: RwLock<HashMap<(WorkspaceId, String), VersionRefs>>,
    /// The blob hashes each document's published copy lists (DSK-296):
    /// `(workspace, doc_id)` → hashes. A published copy reads this workspace's
    /// own blobs (its manifest lists their keys; nothing is copied), so a blob
    /// stays while a published copy lists it, as it does for a kept version.
    /// Set at publish and by a restore's carry, dropped when the publication
    /// ends; persisted to `blob_published_refs.json` and carried in the R2
    /// ledger.
    published_refs: RwLock<HashMap<(WorkspaceId, String), HashSet<String>>>,
    /// JP-127: when a hash's last ACL is released and `gc_grace_secs > 0`, its
    /// bytes aren't reclaimed immediately — the orphan time is recorded here and
    /// the bytes are reclaimed only once aged past the grace, so a transient
    /// reference-drop (e.g. a bad reconnect save) followed by a correction
    /// loses nothing. A re-grant removes the entry (cancels the reclaim).
    /// Saved to `blob_pending_reclaims.json` with `orphaned_objects_at`
    /// (DSK-64), so a restart keeps it.
    orphaned_at: RwLock<HashMap<String, Instant>>,
    /// Grace (seconds) before reclaiming an orphaned blob's bytes. `0` =
    /// immediate (default; preserves self-host behavior).
    gc_grace_secs: AtomicU64,
    /// Object-storage byte-delete sink. `Some` puts the store in **per-workspace
    /// object mode** (the s3/R2 backend): each `(workspace, hash)` is its own
    /// object, so GC reclaims a workspace's object the moment *that* workspace's
    /// ACL is released — independent of other workspaces — by sending
    /// `(workspace, hash)` here for a background worker to `DELETE`. `None` is
    /// the filesystem shared-byte mode, where bytes are reclaimed only when the
    /// last ACL across all workspaces is gone (see [`Self::gc_blob_if_orphaned`]).
    object_delete_tx: Option<UnboundedSender<(WorkspaceId, String)>>,
    /// JP-127 grace deferral for per-workspace objects (s3 mode): when a
    /// `(workspace, hash)` ACL is released and `gc_grace_secs > 0`, the object
    /// delete is deferred and recorded here, mirroring `orphaned_at` but keyed
    /// per workspace since each workspace owns a distinct object. Saved with
    /// `orphaned_at`, and carried in the workspace's R2 ledger (DSK-64).
    orphaned_objects_at: RwLock<HashMap<(WorkspaceId, String), Instant>>,
    /// Opaque per-`(workspace, hash)` provenance tags (caller-supplied source
    /// labels), recorded at ingest for audit + cleanup. Additive; advisory
    /// only (never affects GC). Persisted to `blob_provenance.json`.
    provenance: RwLock<HashMap<(WorkspaceId, String), BTreeSet<String>>>,
    /// JP-232 ledger-mirror sink. `Some` in object-storage mode: when a
    /// workspace's bookkeeping changes, its id is sent here for a background
    /// worker to serialize [`Self::ledger_for_workspace`] and PUT to R2. `None`
    /// is the filesystem mode (the on-volume sidecars are the only durable copy).
    ledger_mirror_tx: Option<UnboundedSender<WorkspaceId>>,
    /// Who sent which blob's bytes, and when ([`Self::record_possession`]).
    possession: RecentSends,
    /// The bound upload links minted and not yet used ([`Self::remember_upload_link`]).
    minted_uploads: std::sync::Mutex<MintedUploads>,
}

/// The blobs each document refers to, and the reverse: the documents that
/// refer to each blob. Both maps change together, under the one lock, so a
/// lookup by hash reads one entry instead of every document's set. Reads go
/// to the by-document map through `Deref`; every change goes through the
/// methods here, which keep the two maps the same.
#[derive(Default)]
struct DocRefs {
    /// `(workspace, doc_id)` → the hashes that document refers to.
    by_doc: HashMap<(WorkspaceId, String), HashSet<String>>,
    /// `(workspace, hash)` → the documents that refer to it.
    by_hash: HashMap<(WorkspaceId, String), HashSet<String>>,
}

impl std::ops::Deref for DocRefs {
    type Target = HashMap<(WorkspaceId, String), HashSet<String>>;

    fn deref(&self) -> &Self::Target {
        &self.by_doc
    }
}

impl DocRefs {
    /// Set what `key`'s document refers to; returns what it referred to before.
    fn insert(&mut self, key: (WorkspaceId, String), hashes: HashSet<String>) -> Option<HashSet<String>> {
        let (ws, doc) = (&key.0, &key.1);
        match self.by_doc.get(&key) {
            Some(old) => {
                for hash in old.difference(&hashes) {
                    Self::unlink(&mut self.by_hash, ws, hash, doc);
                }
                for hash in hashes.difference(old) {
                    self.by_hash.entry((ws.clone(), hash.clone())).or_default().insert(doc.clone());
                }
            }
            None => {
                for hash in &hashes {
                    self.by_hash.entry((ws.clone(), hash.clone())).or_default().insert(doc.clone());
                }
            }
        }
        self.by_doc.insert(key, hashes)
    }

    /// Add one reference; whether it is new.
    fn add(&mut self, ws: &WorkspaceId, doc: &str, hash: &str) -> bool {
        let added = self.by_doc.entry((ws.clone(), doc.to_string())).or_default().insert(hash.to_string());
        if added {
            self.by_hash.entry((ws.clone(), hash.to_string())).or_default().insert(doc.to_string());
        }
        added
    }

    /// Drop a document's references; returns them.
    fn remove(&mut self, key: &(WorkspaceId, String)) -> Option<HashSet<String>> {
        let old = self.by_doc.remove(key)?;
        for hash in &old {
            Self::unlink(&mut self.by_hash, &key.0, hash, &key.1);
        }
        Some(old)
    }

    fn clear(&mut self) {
        self.by_doc.clear();
        self.by_hash.clear();
    }

    /// The documents in `ws` that refer to `hash`.
    fn referencing(&self, ws: &WorkspaceId, hash: &str) -> Option<&HashSet<String>> {
        self.by_hash.get(&(ws.clone(), hash.to_string()))
    }

    fn unlink(by_hash: &mut HashMap<(WorkspaceId, String), HashSet<String>>, ws: &WorkspaceId, hash: &str, doc: &str) {
        let key = (ws.clone(), hash.to_string());
        if let Some(docs) = by_hash.get_mut(&key) {
            docs.remove(doc);
            if docs.is_empty() {
                by_hash.remove(&key);
            }
        }
    }
}

impl BlobStore {
    /// Create a filesystem-backed blob store rooted at `app_data_dir`,
    /// backfilling ACLs for any pre-existing content-addressed blobs (every
    /// legacy blob is granted to the single-tenant default workspace —
    /// preserves self-host behavior).
    pub fn new(app_data_dir: PathBuf) -> Self {
        let meta_dir = app_data_dir.join("relay_documents");
        let backend = BlobBackend::filesystem(meta_dir.join("blobs"));
        Self::with_backend(backend, meta_dir)
    }

    /// Create a blob store over an explicit byte [`BlobBackend`], with the JSON
    /// sidecars persisted under `meta_dir`. `new` is the filesystem convenience
    /// wrapper; an object-storage backend is constructed here.
    pub fn with_backend(backend: BlobBackend, meta_dir: PathBuf) -> Self {
        // The sidecars live in `meta_dir`; ensure it exists even if the backend
        // stores its bytes elsewhere (e.g. object storage).
        let _ = std::fs::create_dir_all(&meta_dir);

        let store = Self {
            backend,
            meta_dir,
            index: RwLock::new(HashMap::new()),
            acls: RwLock::new(HashSet::new()),
            doc_refs: RwLock::new(DocRefs::default()),
            version_refs: RwLock::new(HashMap::new()),
            published_refs: RwLock::new(HashMap::new()),
            orphaned_at: RwLock::new(HashMap::new()),
            gc_grace_secs: AtomicU64::new(0),
            object_delete_tx: None,
            orphaned_objects_at: RwLock::new(HashMap::new()),
            provenance: RwLock::new(HashMap::new()),
            ledger_mirror_tx: None,
            possession: RecentSends::default(),
            minted_uploads: std::sync::Mutex::new(MintedUploads::default()),
        };

        // Load existing index + ACLs + per-doc references + provenance.
        store.load_index();
        store.load_acls_or_backfill();
        store.load_doc_refs();
        store.load_version_refs();
        store.load_published_refs();
        store.load_provenance();
        store.load_pending_reclaims();

        store
    }

    /// Get path to the metadata index file
    fn index_path(&self) -> PathBuf {
        self.meta_dir.join("blob_index.json")
    }

    /// Path to the per-workspace ACL sidecar.
    fn acl_path(&self) -> PathBuf {
        self.meta_dir.join("blob_acl.json")
    }

    /// Path to the per-document blob-reference sidecar (JP-120).
    fn refs_path(&self) -> PathBuf {
        self.meta_dir.join("blob_refs.json")
    }

    /// Path to the version-reference sidecar (DSK-271).
    fn version_refs_path(&self) -> PathBuf {
        self.meta_dir.join("blob_version_refs.json")
    }

    /// Path to the published-copy reference sidecar (DSK-296).
    /// The reclaims the orphan grace is holding back (DSK-64).
    fn pending_reclaims_path(&self) -> PathBuf {
        self.meta_dir.join("blob_pending_reclaims.json")
    }

    fn published_refs_path(&self) -> PathBuf {
        self.meta_dir.join("blob_published_refs.json")
    }

    /// Path to the per-`(workspace, hash)` provenance sidecar.
    fn provenance_path(&self) -> PathBuf {
        self.meta_dir.join("blob_provenance.json")
    }

    /// Load the metadata index from disk
    fn load_index(&self) {
        let path = self.index_path();
        if let Ok(data) = std::fs::read_to_string(&path) {
            if let Ok(index) = serde_json::from_str::<HashMap<String, BlobMetadata>>(&data) {
                if let Ok(mut current) = self.index.write() {
                    *current = index;
                    log::info!("Loaded blob index with {} entries", current.len());
                }
            }
        }
    }

    /// Save the metadata index to disk
    fn save_index(&self) -> Result<(), String> {
        let index = self.index.read().map_err(|e| e.to_string())?;
        let json = serde_json::to_string_pretty(&*index)
            .map_err(|e| format!("Serialize error: {}", e))?;
        std::fs::write(self.index_path(), json)
            .map_err(|e| format!("Write error: {}", e))?;
        Ok(())
    }

    /// Load ACLs from disk, or — if the sidecar doesn't yet exist —
    /// backfill one ACL entry per known blob for the single-tenant
    /// default workspace. Preserves the self-host invariant that every
    /// authenticated user can read every blob the host knows about.
    fn load_acls_or_backfill(&self) {
        let path = self.acl_path();
        if let Ok(data) = std::fs::read_to_string(&path) {
            if let Ok(rows) = serde_json::from_str::<Vec<BlobAcl>>(&data) {
                if let Ok(mut current) = self.acls.write() {
                    current.clear();
                    for row in rows {
                        current.insert((row.workspace, row.hash));
                    }
                    log::info!("Loaded blob ACL with {} entries", current.len());
                    return;
                }
            }
        }

        // No sidecar — backfill from the index.
        let default = WorkspaceId::single_tenant();
        let backfilled: Vec<BlobAcl> = {
            let index = match self.index.read() {
                Ok(g) => g,
                Err(_) => return,
            };
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);
            index
                .values()
                .map(|m| BlobAcl {
                    workspace: default.clone(),
                    hash: m.hash.clone(),
                    uploaded_by: m.uploaded_by.clone(),
                    uploaded_at: now,
                })
                .collect()
        };
        if !backfilled.is_empty() {
            log::info!(
                "backfilling {} blob ACL rows into single-tenant default workspace",
                backfilled.len()
            );
        }
        {
            if let Ok(mut acls) = self.acls.write() {
                for row in &backfilled {
                    acls.insert((row.workspace.clone(), row.hash.clone()));
                }
            }
        }
        // Best-effort persist; if disk is read-only we still have the
        // in-memory map and request handling continues.
        if let Err(e) = self.save_acls() {
            log::warn!("blob ACL persist failed: {}", e);
        }
    }

    fn save_acls(&self) -> Result<(), String> {
        let snapshot: Vec<BlobAcl> = {
            let acls = self.acls.read().map_err(|e| e.to_string())?;
            let index = self.index.read().map_err(|e| e.to_string())?;
            acls.iter()
                .map(|(ws, hash)| {
                    let meta = index.get(hash);
                    BlobAcl {
                        workspace: ws.clone(),
                        hash: hash.clone(),
                        uploaded_by: meta.map(|m| m.uploaded_by.clone()).unwrap_or_default(),
                        uploaded_at: meta.map(|m| m.created_at).unwrap_or(0),
                    }
                })
                .collect()
        };
        let json = serde_json::to_string_pretty(&snapshot)
            .map_err(|e| format!("Serialize error: {}", e))?;
        std::fs::write(self.acl_path(), json)
            .map_err(|e| format!("Write error: {}", e))?;
        Ok(())
    }

    /// Load the provenance sidecar from disk (absent = empty map).
    fn load_provenance(&self) {
        let path = self.provenance_path();
        if let Ok(data) = std::fs::read_to_string(&path) {
            if let Ok(rows) = serde_json::from_str::<Vec<BlobProvenanceRow>>(&data) {
                if let Ok(mut current) = self.provenance.write() {
                    current.clear();
                    for row in rows {
                        current.insert((row.workspace, row.hash), row.sources.into_iter().collect());
                    }
                    log::info!("Loaded blob provenance with {} entries", current.len());
                }
            }
        }
    }

    /// Persist the provenance sidecar to disk.
    fn save_provenance(&self) -> Result<(), String> {
        let snapshot: Vec<BlobProvenanceRow> = {
            let prov = self.provenance.read().map_err(|e| e.to_string())?;
            prov.iter()
                .map(|((ws, hash), sources)| BlobProvenanceRow {
                    workspace: ws.clone(),
                    hash: hash.clone(),
                    sources: sources.iter().cloned().collect(),
                })
                .collect()
        };
        let json = serde_json::to_string_pretty(&snapshot)
            .map_err(|e| format!("Serialize error: {}", e))?;
        std::fs::write(self.provenance_path(), json)
            .map_err(|e| format!("Write error: {}", e))?;
        Ok(())
    }

    /// Record opaque provenance tags for a `(workspace, hash)` grant — additive
    /// (a shared blob accumulates every source's tags). No-op when `tags` is
    /// empty after trimming. Advisory metadata only; never affects GC.
    pub fn record_provenance(
        &self,
        ws: &WorkspaceId,
        hash: &str,
        tags: &[String],
    ) -> Result<(), String> {
        let cleaned: Vec<String> = tags
            .iter()
            .map(|t| t.trim().to_string())
            .filter(|t| !t.is_empty())
            .collect();
        if cleaned.is_empty() {
            return Ok(());
        }
        let changed = {
            let mut prov = self.provenance.write().map_err(|e| e.to_string())?;
            let set = prov.entry((ws.clone(), hash.to_string())).or_default();
            let before = set.len();
            for t in cleaned {
                set.insert(t);
            }
            set.len() != before
        };
        if changed {
            self.save_provenance()?;
        }
        Ok(())
    }

    /// All provenance tags recorded for a `(workspace, hash)` (sorted; audit/tests).
    pub fn provenance_for(&self, ws: &WorkspaceId, hash: &str) -> Vec<String> {
        self.provenance
            .read()
            .ok()
            .and_then(|p| {
                p.get(&(ws.clone(), hash.to_string()))
                    .map(|s| s.iter().cloned().collect())
            })
            .unwrap_or_default()
    }

    /// The ids of documents in `ws` that reference `hash` (JP-370), from the
    /// reverse index: one lookup, whatever the number of documents. Used by
    /// the read rule to decide whether a caller who may read at least one of
    /// them may read the file. The ids are copied out, so the permission
    /// checks run after the lock is released. An empty result means no
    /// document references it (an orphan, or unknown hash).
    pub fn docs_referencing(&self, ws: &WorkspaceId, hash: &str) -> Vec<String> {
        self.doc_refs
            .read()
            .ok()
            .and_then(|refs| refs.referencing(ws, hash).map(|docs| docs.iter().cloned().collect()))
            .unwrap_or_default()
    }

    /// Whether the references recorded for `(ws, doc_id)` include `hash`: one
    /// lookup.
    pub fn doc_refers_to(&self, ws: &WorkspaceId, doc_id: &str, hash: &str) -> bool {
        self.doc_refs
            .read()
            .map(|refs| {
                refs.get(&(ws.clone(), doc_id.to_string()))
                    .is_some_and(|hashes| hashes.contains(hash))
            })
            .unwrap_or(false)
    }

    /// Record that `user` sent `hash`'s bytes to `ws` just now: an upload
    /// through the relay, or a file it fetched for them. For
    /// [`POSSESSION_TTL_MS`] they may then name the blob in a document, as a
    /// write that sends the bytes in the same call may: they have the file, so
    /// the document reveals nothing to them. Bytes put on an upload URL go
    /// straight to object storage, so the relay never sees who sent them, and
    /// a finalize records nothing here.
    pub fn record_possession(&self, ws: &WorkspaceId, user: &str, hash: &str) {
        self.record_possession_at(ws, user, hash, epoch_ms());
    }

    /// [`Self::record_possession`] at `at_ms`, in milliseconds since the epoch.
    pub(crate) fn record_possession_at(&self, ws: &WorkspaceId, user: &str, hash: &str, at_ms: u64) {
        self.possession.record(ws, user, hash, at_ms);
    }

    /// Remember that the bound upload link with `nonce` was minted for
    /// `user`'s upload of `hash` to `ws`, until `lapses_at` (ms since the
    /// epoch), the link's own lapse.
    pub fn remember_upload_link(&self, nonce: &str, ws: &WorkspaceId, user: &str, hash: &str, lapses_at: u64) {
        self.remember_upload_link_at(nonce, ws, user, hash, lapses_at, epoch_ms());
    }

    /// [`Self::remember_upload_link`] at `now_ms`.
    pub(crate) fn remember_upload_link_at(&self, nonce: &str, ws: &WorkspaceId, user: &str, hash: &str, lapses_at: u64, now_ms: u64) {
        let Ok(mut minted) = self.minted_uploads.lock() else {
            return;
        };
        let MintedUploads { by_nonce, lapsing } = &mut *minted;
        while let Some((at, _)) = lapsing.front() {
            let full = by_nonce.len() >= MINTED_UPLOADS_IN_ALL || lapsing.len() >= 2 * MINTED_UPLOADS_IN_ALL;
            if *at > now_ms && !full {
                break;
            }
            let Some((at, old)) = lapsing.pop_front() else {
                break;
            };
            if by_nonce.get(&old).is_some_and(|m| m.lapses_at == at) {
                by_nonce.remove(&old);
            }
        }
        let upload = MintedUpload { ws: ws.clone(), user: user.to_string(), hash: hash.to_string(), lapses_at };
        by_nonce.insert(nonce.to_string(), upload);
        lapsing.push_back((lapses_at, nonce.to_string()));
    }

    /// Whether `nonce` is that of a bound link minted for `user`'s upload of
    /// `hash` to `ws` that hasn't lapsed. A match is used up.
    pub fn take_upload_link(&self, nonce: &str, ws: &WorkspaceId, user: &str, hash: &str) -> bool {
        self.take_upload_link_at(nonce, ws, user, hash, epoch_ms())
    }

    /// [`Self::take_upload_link`] at `now_ms`.
    pub(crate) fn take_upload_link_at(&self, nonce: &str, ws: &WorkspaceId, user: &str, hash: &str, now_ms: u64) -> bool {
        let Ok(mut minted) = self.minted_uploads.lock() else {
            return false;
        };
        let matches = minted
            .by_nonce
            .get(nonce)
            .is_some_and(|m| m.lapses_at > now_ms && m.ws == *ws && m.user == user && m.hash == hash);
        if matches {
            minted.by_nonce.remove(nonce);
        }
        matches
    }

    /// Whether `user` sent `hash`'s bytes to `ws` within
    /// [`POSSESSION_TTL_MS`] ([`Self::record_possession`]).
    pub fn holds_possession(&self, ws: &WorkspaceId, user: &str, hash: &str) -> bool {
        self.possession.holds(ws, user, hash, epoch_ms())
    }

    /// Load the per-document blob-reference map from disk (JP-120). Absent
    /// sidecar = empty map; `ServerState` seeds it from existing docs at
    /// startup, so a cold boot still ends up with a complete map.
    fn load_doc_refs(&self) {
        let path = self.refs_path();
        if let Ok(data) = std::fs::read_to_string(&path) {
            if let Ok(rows) = serde_json::from_str::<Vec<DocRefRow>>(&data) {
                if let Ok(mut current) = self.doc_refs.write() {
                    current.clear();
                    for row in rows {
                        current.insert(
                            (row.workspace, row.doc_id),
                            row.hashes.into_iter().collect(),
                        );
                    }
                    log::info!("Loaded blob doc-refs with {} entries", current.len());
                }
            }
        }
    }

    /// Persist the per-document blob-reference map to disk (JP-120).
    fn save_doc_refs(&self) -> Result<(), String> {
        let snapshot: Vec<DocRefRow> = {
            let refs = self.doc_refs.read().map_err(|e| e.to_string())?;
            refs.iter()
                .map(|((ws, doc_id), hashes)| DocRefRow {
                    workspace: ws.clone(),
                    doc_id: doc_id.clone(),
                    hashes: hashes.iter().cloned().collect(),
                })
                .collect()
        };
        let json = serde_json::to_string_pretty(&snapshot)
            .map_err(|e| format!("Serialize error: {}", e))?;
        std::fs::write(self.refs_path(), json)
            .map_err(|e| format!("Write error: {}", e))?;
        Ok(())
    }

    /// Load the version-reference map from disk (DSK-271). Absent sidecar =
    /// empty map; `ServerState` backfills it from the versions on disk at
    /// startup, before anything is swept.
    fn load_version_refs(&self) {
        let Ok(data) = std::fs::read_to_string(self.version_refs_path()) else {
            return;
        };
        let Ok(rows) = serde_json::from_str::<Vec<VersionRefRow>>(&data) else {
            log::warn!("blob_version_refs.json unreadable; the startup backfill rebuilds it");
            return;
        };
        if let Ok(mut current) = self.version_refs.write() {
            current.clear();
            for row in rows {
                current
                    .entry((row.workspace, row.doc_id))
                    .or_default()
                    .insert(row.point_id, row.hashes.into_iter().collect());
            }
            log::info!("Loaded blob version-refs for {} documents", current.len());
        }
    }

    /// Persist the version-reference map to disk (DSK-271).
    pub(crate) fn save_version_refs(&self) -> Result<(), String> {
        let snapshot: Vec<VersionRefRow> = {
            let refs = self.version_refs.read().map_err(|e| e.to_string())?;
            refs.iter()
                .flat_map(|((ws, doc_id), points)| {
                    points.iter().map(move |(point_id, hashes)| VersionRefRow {
                        workspace: ws.clone(),
                        doc_id: doc_id.clone(),
                        point_id: point_id.clone(),
                        hashes: hashes.iter().cloned().collect(),
                    })
                })
                .collect()
        };
        let json = serde_json::to_string(&snapshot).map_err(|e| format!("Serialize error: {}", e))?;
        std::fs::write(self.version_refs_path(), json).map_err(|e| format!("Write error: {}", e))?;
        Ok(())
    }

    /// Load the published-copy reference map from disk (DSK-296). Absent
    /// sidecar = empty map; `ServerState` seeds it from the published copies'
    /// manifests at startup, before anything is swept.
    fn load_published_refs(&self) {
        let Ok(data) = std::fs::read_to_string(self.published_refs_path()) else {
            return;
        };
        let Ok(rows) = serde_json::from_str::<Vec<DocRefRow>>(&data) else {
            log::warn!("blob_published_refs.json unreadable; the startup backfill rebuilds it");
            return;
        };
        if let Ok(mut current) = self.published_refs.write() {
            current.clear();
            for row in rows {
                current.insert((row.workspace, row.doc_id), row.hashes.into_iter().collect());
            }
            log::info!("Loaded blob published-refs for {} documents", current.len());
        }
    }

    /// Persist the published-copy reference map to disk (DSK-296).
    pub(crate) fn save_published_refs(&self) -> Result<(), String> {
        let snapshot: Vec<DocRefRow> = {
            let refs = self.published_refs.read().map_err(|e| e.to_string())?;
            refs.iter()
                .map(|((ws, doc_id), hashes)| DocRefRow {
                    workspace: ws.clone(),
                    doc_id: doc_id.clone(),
                    hashes: hashes.iter().cloned().collect(),
                })
                .collect()
        };
        let json = serde_json::to_string(&snapshot).map_err(|e| format!("Serialize error: {}", e))?;
        std::fs::write(self.published_refs_path(), json).map_err(|e| format!("Write error: {}", e))?;
        Ok(())
    }

    /// Restore the reclaims that were pending when the relay stopped (DSK-64).
    /// Each waits a full grace from now (see [`PendingReclaims`]), and its
    /// reclaim still re-checks that no ACL has come back, as every reclaim does.
    fn load_pending_reclaims(&self) {
        let Ok(data) = std::fs::read_to_string(self.pending_reclaims_path()) else {
            return;
        };
        let Ok(saved) = serde_json::from_str::<PendingReclaims>(&data) else {
            log::warn!("blob_pending_reclaims.json unreadable; the startup scan finds what it held");
            return;
        };
        let now = Instant::now();
        if let Ok(mut pending) = self.orphaned_at.write() {
            for hash in &saved.hashes {
                pending.entry(hash.clone()).or_insert(now);
            }
        }
        if let Ok(mut pending) = self.orphaned_objects_at.write() {
            for o in &saved.objects {
                pending.entry((o.workspace.clone(), o.hash.clone())).or_insert(now);
            }
        }
        let restored = saved.hashes.len() + saved.objects.len();
        if restored > 0 {
            log::info!(
                "Restored {} pending blob reclaim(s); each waits a full grace from now",
                restored
            );
        }
    }

    /// Persist the pending reclaims (DSK-64). Best-effort, like the reclaim it
    /// records: a failed write is logged, and the startup scan finds whatever a
    /// lost record leaves behind.
    fn save_pending_reclaims(&self) {
        let snapshot = {
            let (Ok(hashes), Ok(objects)) = (self.orphaned_at.read(), self.orphaned_objects_at.read())
            else {
                return;
            };
            PendingReclaims {
                hashes: hashes.keys().cloned().collect(),
                objects: objects
                    .keys()
                    .map(|(workspace, hash)| PendingObject {
                        workspace: workspace.clone(),
                        hash: hash.clone(),
                    })
                    .collect(),
            }
        };
        let written = serde_json::to_string(&snapshot)
            .map_err(|e| e.to_string())
            .and_then(|json| {
                std::fs::write(self.pending_reclaims_path(), json).map_err(|e| e.to_string())
            });
        if let Err(e) = written {
            log::warn!("blob pending-reclaims save failed: {}", e);
        }
    }

    /// How many reclaims the orphan grace is holding back (DSK-64).
    pub fn pending_reclaim_count(&self) -> usize {
        self.orphaned_at.read().map(|o| o.len()).unwrap_or(0)
            + self.orphaned_objects_at.read().map(|o| o.len()).unwrap_or(0)
    }

    // ---- DSK-64: files a lost reclaim left behind ----
    //
    // A blob file is stranded when no workspace can read it, nothing refers to
    // it and no reclaim is pending for it: its reclaim was lost at a restart
    // (pending reclaims weren't saved before DSK-64) or its delete failed. The
    // startup scan finds them; these are its checks. Each errs towards
    // keeping: a lock it can't read counts as holding the file.

    /// Whether anything keeps `hash`, in `ws`, or in any workspace when `ws` is
    /// `None` (filesystem bytes are shared): a document that refers to it
    /// (JP-120); a kept version, since restoring it must bring the image or
    /// file back (DSK-271); or a published copy that lists it, since the copy
    /// reads the workspace's own blob, not a copy (DSK-296). The one definition
    /// of what holds a blob: release ([`Self::release_acl_if_unreferenced`])
    /// and the stranded-file scan both ask it, so a new holder joins here.
    fn is_referenced(&self, ws: Option<&WorkspaceId>, hash: &str) -> bool {
        let in_scope = |w: &WorkspaceId| ws.map_or(true, |ws| w == ws);
        // A poisoned lock keeps the blob, and says so: cleanup has stopped.
        let unreadable = |which: &str| {
            log::warn!("blob {} unreadable (poisoned lock); keeping {}", which, hash);
            true
        };
        let by_doc = self
            .doc_refs
            .read()
            .map(|r| r.iter().any(|((w, _), hs)| in_scope(w) && hs.contains(hash)))
            .unwrap_or_else(|_| unreadable("doc-refs"));
        let by_version = || {
            self.version_refs
                .read()
                .map(|r| {
                    r.iter()
                        .any(|((w, _), points)| in_scope(w) && points.values().any(|hs| hs.contains(hash)))
                })
                .unwrap_or_else(|_| unreadable("version-refs"))
        };
        let by_copy = || {
            self.published_refs
                .read()
                .map(|r| r.iter().any(|((w, _), hs)| in_scope(w) && hs.contains(hash)))
                .unwrap_or_else(|_| unreadable("published-refs"))
        };
        by_doc || by_version() || by_copy()
    }

    /// Filesystem mode: whether the stored blob `hash` is stranded.
    fn is_stranded_blob(&self, hash: &str) -> bool {
        let granted = self
            .acls
            .read()
            .map(|a| a.iter().any(|(_, h)| h == hash))
            .unwrap_or(true);
        let pending = self.orphaned_at.read().map(|o| o.contains_key(hash)).unwrap_or(true);
        !granted && !pending && !self.is_referenced(None, hash)
    }

    /// Object-storage mode: whether `ws`'s object of `hash` is stranded.
    fn is_stranded_object(&self, ws: &WorkspaceId, hash: &str) -> bool {
        let key = (ws.clone(), hash.to_string());
        let granted = self.acls.read().map(|a| a.contains(&key)).unwrap_or(true);
        let pending = self
            .orphaned_objects_at
            .read()
            .map(|o| o.contains_key(&key))
            .unwrap_or(true);
        !granted && !pending && !self.is_referenced(Some(ws), hash)
    }

    /// Filesystem mode: the stored blobs that are stranded and were recorded
    /// before `older_than_ms` (Unix ms), as `(hash, size)`.
    pub fn stranded_blobs(&self, older_than_ms: u64) -> Vec<(String, u64)> {
        let recorded: Vec<(String, u64, u64)> = match self.index.read() {
            Ok(index) => index.values().map(|m| (m.hash.clone(), m.size, m.created_at)).collect(),
            Err(_) => return Vec::new(),
        };
        recorded
            .into_iter()
            .filter(|(hash, _, created)| *created < older_than_ms && self.is_stranded_blob(hash))
            .map(|(hash, size, _)| (hash, size))
            .collect()
    }

    /// Object-storage mode: of the objects listed under `ws`'s prefix, as
    /// `(hash, size, last-modified ms)`, those that are stranded and were last
    /// modified before `older_than_ms`, as `(hash, size)`. An object whose age
    /// is unknown is never counted.
    pub fn stranded_objects(
        &self,
        ws: &WorkspaceId,
        listed: &[(String, u64, Option<u64>)],
        older_than_ms: u64,
    ) -> Vec<(String, u64)> {
        listed
            .iter()
            .filter(|(hash, _, modified)| {
                modified.is_some_and(|m| m < older_than_ms) && self.is_stranded_object(ws, hash)
            })
            .map(|(hash, size, _)| (hash.clone(), *size))
            .collect()
    }

    /// Release a stranded blob the way cleanup releases an orphan: through the
    /// grace when one is set. Checks again first, since the scan's findings
    /// can be stale by now; `true` if it was released.
    pub fn release_stranded_blob(&self, hash: &str) -> Result<bool, String> {
        if !self.is_stranded_blob(hash) {
            return Ok(false);
        }
        self.gc_blob_if_orphaned(hash)?;
        Ok(true)
    }

    /// [`Self::release_stranded_blob`] for a workspace's object.
    pub fn release_stranded_object(&self, ws: &WorkspaceId, hash: &str) -> Result<bool, String> {
        if !self.is_stranded_object(ws, hash) {
            return Ok(false);
        }
        self.gc_workspace_object(ws, hash)?;
        Ok(true)
    }

    /// The workspaces whose bookkeeping this store holds (see
    /// [`Self::has_workspace_bookkeeping`]), the only ones whose objects the
    /// scan may judge: in a workspace with nothing loaded, every object would
    /// look stranded.
    pub fn bookkept_workspaces(&self) -> Vec<WorkspaceId> {
        let mut found: HashSet<WorkspaceId> = HashSet::new();
        if let Ok(acls) = self.acls.read() {
            found.extend(acls.iter().map(|(w, _)| w.clone()));
        }
        if let Ok(refs) = self.doc_refs.read() {
            found.extend(refs.keys().map(|(w, _)| w.clone()));
        }
        let mut out: Vec<WorkspaceId> = found.into_iter().collect();
        out.sort_by(|a, b| a.as_str().cmp(b.as_str()));
        out
    }

    /// Record the blobs a document's published copy lists (DSK-296), at
    /// publish and when a restore carries the copy to a new document. Each one
    /// is held as a document's reference is: its ACL stays, and it stays
    /// metered, until no document, kept version or published copy in the
    /// workspace refers to it. A blob this copy no longer lists (a republish
    /// without it) is released if nothing else refers to it.
    ///
    /// In object mode, a listed blob whose ACL was released a moment before
    /// (a save dropped it while the publish read the document) gets its ACL
    /// back while its object's delete is still pending, so the copy never lists
    /// a deleted object. Only a pending delete of *this* workspace's object
    /// counts: the filesystem mode's pending reclaims are keyed by hash alone,
    /// and a hash is public in a manifest, so granting on it would let another
    /// workspace read the blob.
    pub fn set_published_refs(
        &self,
        ws: &WorkspaceId,
        doc_id: &str,
        hashes: HashSet<String>,
    ) -> Result<(), String> {
        self.take_back_pending_objects(ws, &hashes)?;
        let (dropped, changed): (Vec<String>, bool) = {
            let mut refs = self.published_refs.write().map_err(|e| e.to_string())?;
            let key = (ws.clone(), doc_id.to_string());
            let old = if hashes.is_empty() {
                refs.remove(&key)
            } else {
                refs.insert(key, hashes.clone())
            }
            .unwrap_or_default();
            (old.difference(&hashes).cloned().collect(), old != hashes)
        };
        if changed {
            self.save_published_refs()?;
            self.mark_ledger_dirty(ws);
        }
        for h in dropped {
            self.release_acl_if_unreferenced(ws, &h)?;
        }
        Ok(())
    }

    /// Give `ws` back the ACL of each listed blob whose object delete is still
    /// pending (object mode only; see [`Self::set_published_refs`]).
    fn take_back_pending_objects(&self, ws: &WorkspaceId, hashes: &HashSet<String>) -> Result<(), String> {
        if !self.per_workspace_objects() {
            return Ok(());
        }
        let pending: Vec<String> = {
            let mut orphaned = self.orphaned_objects_at.write().map_err(|e| e.to_string())?;
            hashes
                .iter()
                .filter(|h| orphaned.remove(&(ws.clone(), (*h).clone())).is_some())
                .cloned()
                .collect()
        };
        if pending.is_empty() {
            return Ok(());
        }
        {
            let mut acls = self.acls.write().map_err(|e| e.to_string())?;
            for h in &pending {
                acls.insert((ws.clone(), h.clone()));
            }
        }
        self.save_acls()?;
        self.save_pending_reclaims();
        self.mark_ledger_dirty(ws);
        for h in &pending {
            log::info!("published copy holds {}/{}: its pending delete is cancelled", ws.as_str(), h);
        }
        Ok(())
    }

    /// The publication ended (DSK-296): unpublished, its document deleted or
    /// retired by a restore. What only its copy listed is released.
    pub fn release_published_refs(&self, ws: &WorkspaceId, doc_id: &str) -> Result<(), String> {
        let dropped: Vec<String> = {
            let mut refs = self.published_refs.write().map_err(|e| e.to_string())?;
            match refs.remove(&(ws.clone(), doc_id.to_string())) {
                Some(hashes) => hashes.into_iter().collect(),
                None => return Ok(()),
            }
        };
        self.save_published_refs()?;
        self.mark_ledger_dirty(ws);
        for h in dropped {
            self.release_acl_if_unreferenced(ws, &h)?;
        }
        Ok(())
    }

    /// The blobs a document's published copy is recorded as listing (DSK-296).
    pub fn published_refs_of(&self, ws: &WorkspaceId, doc_id: &str) -> Option<HashSet<String>> {
        self.published_refs
            .read()
            .ok()
            .and_then(|refs| refs.get(&(ws.clone(), doc_id.to_string())).cloned())
    }

    /// Record what a published copy lists without persisting or releasing
    /// anything: the startup backfill, which saves once at the end. Returns
    /// whether the record changed.
    pub fn seed_published_refs(&self, ws: &WorkspaceId, doc_id: &str, hashes: HashSet<String>) -> bool {
        let Ok(mut refs) = self.published_refs.write() else {
            return false;
        };
        let key = (ws.clone(), doc_id.to_string());
        if hashes.is_empty() {
            return refs.remove(&key).is_some();
        }
        refs.insert(key, hashes.clone()).as_ref() != Some(&hashes)
    }

    /// Forget recorded publications that no longer exist (ended while the
    /// relay was down), keeping those `keep` accepts. Releases nothing: the
    /// startup sweep that follows does. Returns the workspaces whose record
    /// changed.
    pub fn retain_published_refs(&self, keep: impl Fn(&WorkspaceId, &str) -> bool) -> HashSet<WorkspaceId> {
        let mut changed = HashSet::new();
        if let Ok(mut refs) = self.published_refs.write() {
            refs.retain(|(ws, doc_id), _| {
                let kept = keep(ws, doc_id);
                if !kept {
                    changed.insert(ws.clone());
                }
                kept
            });
        }
        changed
    }

    /// The known blobs a version's bytes refer to (DSK-271): every run of 64
    /// lowercase hex characters in them that names a blob in the index. A
    /// version is a binary Y.Doc, and both reference shapes (a `blobRef` hash
    /// and a `blob://<hash>` URI inside prose) are stored in it as plain UTF-8,
    /// so this needs no decoding. Neighbouring bytes can extend a run (a
    /// following length byte can be a hex digit), so every 64-wide window of a
    /// longer run is tried. Matching only known blobs means a stray hash-like
    /// string in the text can at most keep a blob that exists a little longer.
    pub fn blobs_in_version(&self, bytes: &[u8]) -> HashSet<String> {
        let Ok(index) = self.index.read() else {
            return HashSet::new();
        };
        let is_hex = |b: u8| b.is_ascii_digit() || (b'a'..=b'f').contains(&b);
        let mut found = HashSet::new();
        let mut i = 0;
        while i < bytes.len() {
            if !is_hex(bytes[i]) {
                i += 1;
                continue;
            }
            let start = i;
            while i < bytes.len() && is_hex(bytes[i]) {
                i += 1;
            }
            if i - start >= 64 {
                for from in start..=(i - 64) {
                    // ASCII hex, so always valid UTF-8.
                    if let Ok(candidate) = std::str::from_utf8(&bytes[from..from + 64]) {
                        if index.contains_key(candidate) {
                            found.insert(candidate.to_string());
                        }
                    }
                }
            }
        }
        found
    }

    /// Whether a kept version of this document has been recorded (DSK-271).
    pub fn has_version_refs(&self, ws: &WorkspaceId, doc_id: &str, point_id: &str) -> bool {
        self.version_refs
            .read()
            .map(|refs| refs.get(&(ws.clone(), doc_id.to_string())).is_some_and(|p| p.contains_key(point_id)))
            .unwrap_or(false)
    }

    /// Record a kept version's references without persisting or releasing
    /// anything: the startup backfill, which saves once at the end.
    pub fn backfill_version_refs(&self, ws: &WorkspaceId, doc_id: &str, point_id: &str, bytes: &[u8]) {
        let hashes = self.blobs_in_version(bytes);
        if let Ok(mut refs) = self.version_refs.write() {
            refs.entry((ws.clone(), doc_id.to_string()))
                .or_default()
                .insert(point_id.to_string(), hashes);
        }
    }

    /// Forget recorded versions that are no longer on disk (removed while the
    /// relay was down, or a volume restored), keeping those `keep` accepts.
    /// Releases nothing: the startup sweep that follows does.
    pub fn retain_version_refs(&self, keep: impl Fn(&WorkspaceId, &str, &str) -> bool) {
        if let Ok(mut refs) = self.version_refs.write() {
            for ((ws, doc_id), points) in refs.iter_mut() {
                points.retain(|point_id, _| keep(ws, doc_id, point_id));
            }
            refs.retain(|_, points| !points.is_empty());
        }
    }

    /// Release each hash no longer referenced by anything in `ws` (DSK-271):
    /// after a version or all of a document's versions are dropped.
    fn release_dropped(&self, ws: &WorkspaceId, dropped: HashSet<String>) {
        if let Err(e) = self.save_version_refs() {
            log::warn!("blob version-refs save failed: {}", e);
        }
        for hash in dropped {
            if let Err(e) = self.release_acl_if_unreferenced(ws, &hash) {
                log::warn!("release after a version was dropped {}/{}: {}", ws.as_str(), hash, e);
            }
        }
    }

    /// True if `ws` is authorized to read `hash`.
    fn has_acl(&self, ws: &WorkspaceId, hash: &str) -> bool {
        self.acls
            .read()
            .map(|g| g.contains(&(ws.clone(), hash.to_string())))
            .unwrap_or(false)
    }

    /// Compute SHA-256 hash of data
    pub fn compute_hash(data: &[u8]) -> String {
        let mut hasher = Sha256::new();
        hasher.update(data);
        let result = hasher.finalize();
        hex::encode(result)
    }

    /// Check if a blob exists AND the requesting workspace is in its
    /// ACL. Returns false for cross-tenant probes — a blob the workspace
    /// can't read does not exist as far as that workspace is concerned.
    pub fn exists(&self, ws: &WorkspaceId, hash: &str) -> bool {
        if !self.has_acl(ws, hash) {
            return false;
        }
        if let Ok(index) = self.index.read() {
            if index.contains_key(hash) {
                return true;
            }
        }
        self.backend.has_bytes(hash)
    }

    /// Get blob metadata for a workspace-scoped read. Returns `None`
    /// if the workspace has no ACL row for `hash`, even when the bytes
    /// are present on disk — same opacity contract as `load_blob`.
    pub fn get_metadata(&self, ws: &WorkspaceId, hash: &str) -> Option<BlobMetadata> {
        if !self.has_acl(ws, hash) {
            return None;
        }
        self.index.read().ok()?.get(hash).cloned()
    }

    /// List all blobs
    pub fn list_blobs(&self) -> Vec<BlobMetadata> {
        self.index
            .read()
            .map(|index| index.values().cloned().collect())
            .unwrap_or_default()
    }

    /// Save a blob with hash verification and grant access to the
    /// uploading workspace. Bytes are content-addressed and globally
    /// deduplicated; the ACL row is `(ws, hash)`-scoped so two workspaces
    /// that upload identical bytes share the storage but neither can
    /// see the other's upload metadata without independently re-granting.
    /// Save a blob without quota enforcement (the legacy contract).
    /// Equivalent to [`Self::save_blob_with_quota`] with no quota. Kept for
    /// callers/tests that don't enforce storage limits.
    pub fn save_blob(
        &self,
        ws: &WorkspaceId,
        expected_hash: &str,
        data: &[u8],
        mime_type: &str,
        user_id: &str,
    ) -> Result<BlobMetadata, String> {
        self.save_blob_with_quota(ws, expected_hash, data, mime_type, user_id, None)
            .map_err(|e| e.to_string())
    }

    /// Save a blob with hash verification, optional per-workspace storage
    /// quota enforcement, and an ACL grant to the uploading workspace.
    ///
    /// `quota_bytes = Some(q)` refuses the upload with
    /// [`SaveBlobError::QuotaExceeded`] when granting a **new** `(ws, hash)`
    /// would push the workspace's full-size-per-grant total past `q`. A
    /// re-upload of an already-granted hash adds 0 (dedup) and is never
    /// refused; existing data therefore stays readable when a workspace is
    /// over quota — only new writes are refused (JP-81). `None` = unlimited.
    ///
    /// The quota check runs before any disk write so a refused upload writes
    /// nothing. It reads `acls` then `index` (matching `get_workspace_size`'s
    /// lock order); a small over-grant under concurrent *new* uploads is
    /// accepted for simplicity, consistent with the metering tolerance.
    pub fn save_blob_with_quota(
        &self,
        ws: &WorkspaceId,
        expected_hash: &str,
        data: &[u8],
        mime_type: &str,
        user_id: &str,
        quota_bytes: Option<u64>,
    ) -> Result<BlobMetadata, SaveBlobError> {
        let actual_hash = Self::compute_hash(data);
        if actual_hash != expected_hash {
            return Err(SaveBlobError::HashMismatch {
                expected: expected_hash.to_string(),
                actual: actual_hash,
            });
        }

        // JP-127: opportunistically reclaim any deferred orphans past grace.
        self.reclaim_expired_orphans();

        if let Some(quota) = quota_bytes {
            // Only a *new* grant counts toward the workspace total; a
            // re-upload of an already-granted hash adds 0.
            if !self.has_acl(ws, &actual_hash) {
                let incoming = data.len() as u64;
                let used = self.get_workspace_size(ws);
                if used.saturating_add(incoming) > quota {
                    return Err(SaveBlobError::QuotaExceeded {
                        used,
                        quota,
                        incoming,
                    });
                }
            }
        }

        // If the bytes are already stored, skip the rewrite — but
        // still ensure the requesting workspace has an ACL row.
        if !self.backend.has_bytes(&actual_hash) {
            self.backend
                .put_bytes(&actual_hash, data)
                .map_err(|e| SaveBlobError::Io(format!("Failed to write blob: {}", e)))?;
        } else {
            log::debug!("Blob {} bytes already stored, deduped", actual_hash);
        }

        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);

        let metadata = BlobMetadata {
            hash: actual_hash.clone(),
            size: data.len() as u64,
            mime_type: mime_type.to_string(),
            created_at: now,
            uploaded_by: user_id.to_string(),
        };

        let metadata_changed;
        {
            let mut index = self.index.write().map_err(|e| SaveBlobError::Io(e.to_string()))?;
            // Keep the original metadata if the blob was already known —
            // we only need to ensure presence, not overwrite uploader.
            metadata_changed = !index.contains_key(&actual_hash);
            index.entry(actual_hash.clone()).or_insert_with(|| metadata.clone());
        }
        let acl_changed;
        {
            let mut acls = self.acls.write().map_err(|e| SaveBlobError::Io(e.to_string()))?;
            acl_changed = acls.insert((ws.clone(), actual_hash.clone()));
        }
        // JP-127: the blob is referenced again — cancel any pending deferred GC.
        let cancelled = self
            .orphaned_at
            .write()
            .map(|mut orphaned| orphaned.remove(&actual_hash).is_some())
            .unwrap_or(false);
        if cancelled {
            self.save_pending_reclaims();
        }

        if metadata_changed {
            self.save_index().map_err(SaveBlobError::Io)?;
            log::info!(
                "Saved blob: {}/{} ({} bytes, {})",
                ws.as_str(),
                actual_hash,
                data.len(),
                mime_type
            );
        }
        if acl_changed {
            self.save_acls().map_err(SaveBlobError::Io)?;
        }
        if metadata_changed || acl_changed {
            self.mark_ledger_dirty(ws);
        }

        // Return the canonical (possibly pre-existing) metadata.
        let final_meta = self
            .get_metadata_unchecked(&actual_hash)
            .unwrap_or(metadata);
        Ok(final_meta)
    }

    /// Record a blob whose bytes were uploaded **directly to object storage**
    /// (the presigned-PUT path) and grant the uploading workspace an ACL.
    ///
    /// This is the bookkeeping tail of [`Self::save_blob_with_quota`] without
    /// the byte write or the hash recompute: with a direct-to-R2 upload the
    /// relay never sees the bytes, so `size` is the authoritative value the
    /// caller read from the object store's `HEAD` at finalize (not a
    /// client-asserted number). Quota is enforced by the finalize handler
    /// against that real size *before* calling this — a re-record of an
    /// already-granted hash is a harmless no-op (dedup).
    pub fn record_finalized_blob(
        &self,
        ws: &WorkspaceId,
        hash: &str,
        size: u64,
        mime_type: &str,
        user_id: &str,
    ) -> Result<BlobMetadata, String> {
        // JP-127: a finalize re-references the hash — cancel any deferred GC.
        self.reclaim_expired_orphans();

        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let metadata = BlobMetadata {
            hash: hash.to_string(),
            size,
            mime_type: mime_type.to_string(),
            created_at: now,
            uploaded_by: user_id.to_string(),
        };

        let metadata_changed = {
            let mut index = self.index.write().map_err(|e| e.to_string())?;
            let changed = !index.contains_key(hash);
            index.entry(hash.to_string()).or_insert_with(|| metadata.clone());
            changed
        };
        let acl_changed = {
            let mut acls = self.acls.write().map_err(|e| e.to_string())?;
            acls.insert((ws.clone(), hash.to_string()))
        };
        // Cancel any deferred GC — both the shared-byte (hash) and the
        // per-workspace ((ws, hash)) deferral — now that the blob is referenced
        // again.
        let cancelled_bytes = self
            .orphaned_at
            .write()
            .map(|mut orphaned| orphaned.remove(hash).is_some())
            .unwrap_or(false);
        let cancelled_object = self
            .orphaned_objects_at
            .write()
            .map(|mut orphaned| orphaned.remove(&(ws.clone(), hash.to_string())).is_some())
            .unwrap_or(false);
        if cancelled_bytes || cancelled_object {
            self.save_pending_reclaims();
        }
        if cancelled_object {
            // The ledger carries pending deletes (DSK-64).
            self.mark_ledger_dirty(ws);
        }

        if metadata_changed {
            self.save_index()?;
            log::info!(
                "Finalized blob: {}/{} ({} bytes, {})",
                ws.as_str(),
                hash,
                size,
                mime_type
            );
        }
        if acl_changed {
            self.save_acls()?;
        }
        if metadata_changed || acl_changed {
            self.mark_ledger_dirty(ws);
        }

        Ok(self.get_metadata_unchecked(hash).unwrap_or(metadata))
    }

    /// Load a blob by hash, scoped to the requesting workspace. Returns
    /// `Err("Blob not found: ...")` (404 by convention) for both
    /// genuinely-missing blobs and blobs the workspace lacks an ACL for —
    /// the same error so a cross-workspace probe can't confirm existence.
    pub fn load_blob(&self, ws: &WorkspaceId, hash: &str) -> Result<Vec<u8>, String> {
        if !self.has_acl(ws, hash) {
            return Err(format!("Blob not found: {}", hash));
        }

        match self.backend.get_bytes(hash) {
            Ok(data) => Ok(data),
            // Missing bytes get the same opaque 404 wording as a missing ACL;
            // a genuine IO failure stays distinguishable for a 500.
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                Err(format!("Blob not found: {}", hash))
            }
            Err(e) => Err(format!("Failed to read blob: {}", e)),
        }
    }

    /// Internal: lookup metadata without an ACL check. Reserved for
    /// `save_blob` post-write, and for the `/metrics`-shaped admin
    /// surfaces that need the global index (no such surface today).
    fn get_metadata_unchecked(&self, hash: &str) -> Option<BlobMetadata> {
        self.index.read().ok()?.get(hash).cloned()
    }

    /// Delete a blob
    pub fn delete_blob(&self, hash: &str) -> Result<bool, String> {
        // Remove from index first
        let existed = {
            let mut index = self.index.write().map_err(|e| e.to_string())?;
            index.remove(hash).is_some()
        };

        // Remove the bytes (no-op if already gone).
        self.backend
            .delete_bytes(hash)
            .map_err(|e| format!("Failed to delete blob file: {}", e))?;

        // Save index
        self.save_index()?;

        if existed {
            log::info!("Deleted blob: {}", hash);
        }
        Ok(existed)
    }

    /// Get total storage used by all blobs
    pub fn get_total_size(&self) -> u64 {
        self.index
            .read()
            .map(|index| index.values().map(|m| m.size).sum())
            .unwrap_or(0)
    }

    /// Get count of stored blobs
    pub fn get_blob_count(&self) -> usize {
        self.index
            .read()
            .map(|index| index.len())
            .unwrap_or(0)
    }

    /// Blob bytes attributed to a single workspace, summed over its ACL
    /// grants. **Attribution rule: full-size-per-grant** — a content-addressed
    /// blob shared (deduped) across N workspaces counts its full size against
    /// each. This is the observability/metering signal for the storage axis;
    /// it intentionally over-counts deduped bytes at the pod level. The
    /// *billing* attribution rule (full vs. split) is a separate decision
    /// deferred to the storage-enforcement work — do not assume this is it.
    pub fn get_workspace_size(&self, ws: &WorkspaceId) -> u64 {
        let acls = match self.acls.read() {
            Ok(g) => g,
            Err(_) => return 0,
        };
        let index = match self.index.read() {
            Ok(g) => g,
            Err(_) => return 0,
        };
        acls.iter()
            .filter(|(w, _)| w == ws)
            .filter_map(|(_, hash)| index.get(hash).map(|m| m.size))
            .sum()
    }

    /// Per-workspace blob bytes for every workspace with at least one grant,
    /// using the same full-size-per-grant rule as [`Self::get_workspace_size`].
    /// Computed in a single scrape-time pass over the ACL set; fine at launch
    /// scale. The scalable form is an incrementally-maintained per-workspace
    /// counter updated on grant/revoke — deferred until pod density warrants it.
    pub fn iter_workspace_sizes(&self) -> HashMap<WorkspaceId, u64> {
        let mut out: HashMap<WorkspaceId, u64> = HashMap::new();
        let acls = match self.acls.read() {
            Ok(g) => g,
            Err(_) => return out,
        };
        let index = match self.index.read() {
            Ok(g) => g,
            Err(_) => return out,
        };
        for (ws, hash) in acls.iter() {
            if let Some(meta) = index.get(hash) {
                *out.entry(ws.clone()).or_insert(0) += meta.size;
            }
        }
        out
    }

    // ---- JP-120: blob refcount + orphan GC ----

    /// Record the blob hashes a document references (its `blobReferences`).
    /// Called on each successful save. For any hash this doc *stops*
    /// referencing, release the `(ws,hash)` ACL when no other doc in the
    /// workspace still references it (and reclaim the bytes when the last
    /// ACL across all workspaces is gone). Best-effort: persistence errors
    /// surface to the caller but the save itself has already succeeded.
    pub fn sync_doc_refs(
        &self,
        ws: &WorkspaceId,
        doc_id: &str,
        hashes: HashSet<String>,
    ) -> Result<(), String> {
        let (dropped, changed): (Vec<String>, bool) = {
            let mut refs = self.doc_refs.write().map_err(|e| e.to_string())?;
            let old = refs
                .insert((ws.clone(), doc_id.to_string()), hashes.clone())
                .unwrap_or_default();
            let changed = old != hashes;
            (old.difference(&hashes).cloned().collect(), changed)
        };
        self.save_doc_refs()?;
        for h in dropped {
            self.release_acl_if_unreferenced(ws, &h)?;
        }
        // JP-232: a changed ref set alters the workspace ledger (added hashes
        // won't have fired a release signal). Coalesced by the mirror worker.
        if changed {
            self.mark_ledger_dirty(ws);
        }
        Ok(())
    }

    /// Additively register a single blob reference for `(ws, doc_id)`
    /// (JP-430 E3, the `add_file` live path): a live-CRDT attach touches only
    /// the resident Y.Doc, so the doc's JSON body — and with it the save-path
    /// ref sync — lags until the next snapshot flatten. This union keeps the
    /// refcount correct in that window. Never releases anything; the next
    /// full `sync_doc_refs` (flatten or save) recomputes the authoritative set.
    pub fn add_doc_ref(&self, ws: &WorkspaceId, doc_id: &str, hash: &str) -> Result<(), String> {
        let changed = {
            let mut refs = self.doc_refs.write().map_err(|e| e.to_string())?;
            refs.add(ws, doc_id, hash)
        };
        if changed {
            self.save_doc_refs()?;
            self.mark_ledger_dirty(ws);
        }
        Ok(())
    }

    /// Drop all of a document's blob references (called on doc delete) and
    /// release/GC anything the workspace no longer references.
    pub fn release_doc_refs(&self, ws: &WorkspaceId, doc_id: &str) -> Result<(), String> {
        let (dropped, existed): (Vec<String>, bool) = {
            let mut refs = self.doc_refs.write().map_err(|e| e.to_string())?;
            match refs.remove(&(ws.clone(), doc_id.to_string())) {
                Some(s) => (s.into_iter().collect(), true),
                None => (Vec::new(), false),
            }
        };
        self.save_doc_refs()?;
        for h in dropped {
            self.release_acl_if_unreferenced(ws, &h)?;
        }
        // JP-232: the doc-ref row is gone — reflect it in the ledger even if no
        // ACL was released (another doc may still reference the same hashes).
        if existed {
            self.mark_ledger_dirty(ws);
        }
        Ok(())
    }

    /// Seed a document's references at startup without releasing anything
    /// (JP-120 backfill). Makes `doc_refs` complete from a cold boot so the
    /// meter is accurate and [`Self::sweep_unreferenced`] is safe.
    pub fn seed_doc_refs(
        &self,
        ws: &WorkspaceId,
        doc_id: &str,
        hashes: HashSet<String>,
    ) -> Result<(), String> {
        {
            let mut refs = self.doc_refs.write().map_err(|e| e.to_string())?;
            refs.insert((ws.clone(), doc_id.to_string()), hashes);
        }
        self.save_doc_refs()
    }

    /// Reclaim blobs that no document references (JP-120 startup sweep) —
    /// catches the upload-then-abandon case the incremental path can't see.
    /// For every `(ws,hash)` ACL with no referencing doc in that workspace,
    /// release the ACL; bytes are GC'd once their last ACL is gone. Returns
    /// the number of ACLs released. Only safe once `doc_refs` is fully
    /// seeded from the live documents.
    pub fn sweep_unreferenced(&self) -> usize {
        let grace = self.gc_grace_secs.load(Ordering::Relaxed);
        let grace_ms = grace.saturating_mul(1000);
        let now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);

        let acl_pairs: Vec<(WorkspaceId, String)> = match self.acls.read() {
            Ok(g) => g.iter().cloned().collect(),
            Err(_) => return 0,
        };
        let mut released = 0usize;
        for (ws, hash) in acl_pairs {
            // JP-127: with a grace configured, never sweep-release a blob whose
            // bytes were uploaded within the grace window. The sweep can't tell
            // an abandoned upload from one whose owning doc-save is still in
            // flight (bytes uploaded, save not yet landed — e.g. a stalled save
            // at a relay restart). Releasing its ACL would 404 the asset before
            // the save records the reference, which is the data-loss the user
            // hit. A later sweep (post-grace) or the incremental ref-diff still
            // reclaims it if it truly stays unreferenced.
            if grace > 0 && self.uploaded_within_grace(&hash, grace_ms, now_ms) {
                log::info!(
                    "sweep: skipping {}/{} — uploaded within {}s grace (in-flight save?)",
                    ws.as_str(),
                    hash,
                    grace
                );
                continue;
            }
            // release_acl_if_unreferenced re-checks the referenced condition
            // and GCs orphaned bytes; count only ACLs it actually removes.
            match self.release_acl_if_unreferenced(&ws, &hash) {
                Ok(true) => released += 1,
                Ok(false) => {}
                Err(e) => log::warn!("sweep: release {}/{} failed: {}", ws.as_str(), hash, e),
            }
        }
        // JP-127: reclaim any deferred orphans whose grace has already elapsed.
        self.reclaim_expired_orphans();
        released
    }

    /// Whether `hash`'s bytes were recorded in the index within the grace
    /// window ending at `now_ms`. Shared by the sweep and the incremental
    /// release path (JP-127 / JP-430 E3).
    fn uploaded_within_grace(&self, hash: &str, grace_ms: u64, now_ms: u64) -> bool {
        self.index
            .read()
            .ok()
            .and_then(|idx| idx.get(hash).map(|m| m.created_at))
            .map(|created| now_ms.saturating_sub(created) < grace_ms)
            .unwrap_or(false)
    }

    /// Release the `(ws,hash)` ACL iff no document in `ws`, no kept version of
    /// one (DSK-271) and no published copy (DSK-296) still references `hash`,
    /// then GC the bytes if no workspace holds an ACL. Returns `true` if the
    /// ACL was removed.
    ///
    /// JP-430 E3: a blob uploaded within the JP-127 grace window is never
    /// released here either — previously only the sweep honored the grace,
    /// so a stale-body save landing between an upload and the save that
    /// records its reference (`sync_doc_refs` diffs against the *incoming*
    /// set) would release the fresh blob's bytes immediately at grace 0.
    /// The deferred reclaim still happens: a post-grace sweep or ref-diff
    /// releases it if it truly stays unreferenced.
    fn release_acl_if_unreferenced(&self, ws: &WorkspaceId, hash: &str) -> Result<bool, String> {
        let grace = self.gc_grace_secs.load(Ordering::Relaxed);
        if grace > 0 {
            let now_ms = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);
            if self.uploaded_within_grace(hash, grace.saturating_mul(1000), now_ms) {
                log::info!(
                    "release: skipping {}/{} — uploaded within {}s grace (in-flight save?)",
                    ws.as_str(),
                    hash,
                    grace
                );
                return Ok(false);
            }
        }
        if self.is_referenced(Some(ws), hash) {
            return Ok(false);
        }
        let removed = {
            let mut acls = self.acls.write().map_err(|e| e.to_string())?;
            acls.remove(&(ws.clone(), hash.to_string()))
        };
        if removed {
            self.save_acls()?;
            self.mark_ledger_dirty(ws);
            log::info!("released blob ACL {}/{}", ws.as_str(), hash);
            if self.per_workspace_objects() {
                // s3: this workspace's object is its own — reclaim it now,
                // regardless of what other workspaces still hold.
                self.gc_workspace_object(ws, hash)?;
            } else {
                // filesystem: shared bytes — reclaim only at the last ACL.
                self.gc_blob_if_orphaned(hash)?;
            }
        }
        Ok(removed)
    }

    /// Set the orphan-reclaim grace (seconds). `0` = reclaim immediately.
    /// Called once at startup from `ServerState` with the configured value.
    pub fn set_gc_grace_secs(&self, secs: u64) {
        self.gc_grace_secs.store(secs, Ordering::Relaxed);
    }

    /// The configured orphan-reclaim grace (seconds). `0` disables deferral.
    /// Lets the periodic sweeper decide whether to run a reclaim pass.
    pub fn gc_grace_secs(&self) -> u64 {
        self.gc_grace_secs.load(Ordering::Relaxed)
    }

    /// Switch the store into **per-workspace object mode** by installing the
    /// object-delete sink (the s3/R2 backend). Released objects are sent here
    /// for a background worker to `DELETE`. Called once at startup, before the
    /// store is shared, when `[storage] backend = "s3"`.
    pub fn set_object_delete_sink(&mut self, tx: UnboundedSender<(WorkspaceId, String)>) {
        self.object_delete_tx = Some(tx);
    }

    /// Install the JP-232 ledger-mirror sink (object-storage mode). A workspace
    /// whose bookkeeping changes is sent here for a background worker to PUT its
    /// `blob_ledger.json` to R2. Called once at startup, before the store is
    /// shared.
    pub fn set_ledger_mirror_sink(&mut self, tx: UnboundedSender<WorkspaceId>) {
        self.ledger_mirror_tx = Some(tx);
    }

    /// Signal that `ws`'s blob bookkeeping changed and its R2 ledger should be
    /// re-written. Best-effort: a closed channel (worker gone) is dropped. No-op
    /// in filesystem mode. Multiple signals coalesce — the worker re-reads live
    /// state via [`Self::ledger_for_workspace`] at process time.
    pub(crate) fn mark_ledger_dirty(&self, ws: &WorkspaceId) {
        if let Some(tx) = &self.ledger_mirror_tx {
            let _ = tx.send(ws.clone());
        }
    }

    /// Whether the store reclaims bytes per workspace (s3 object mode) vs. the
    /// filesystem shared-byte model.
    fn per_workspace_objects(&self) -> bool {
        self.object_delete_tx.is_some()
    }

    /// Queue a `(workspace, hash)` object for background `DELETE` from object
    /// storage. Best-effort: a closed channel (worker gone) is dropped — the
    /// bucket lifecycle rule is the backstop.
    fn enqueue_object_delete(&self, ws: &WorkspaceId, hash: &str) {
        if let Some(tx) = &self.object_delete_tx {
            let _ = tx.send((ws.clone(), hash.to_string()));
        }
    }

    /// Drop the shared per-hash metadata entry once no workspace holds an ACL
    /// for it (s3 mode). The bytes are per-workspace objects reclaimed via the
    /// delete sink, so this only prunes the in-memory index + sidecar.
    fn drop_index_if_no_acl(&self, hash: &str) -> Result<(), String> {
        let any_acl = {
            let acls = self.acls.read().map_err(|e| e.to_string())?;
            acls.iter().any(|(_w, h)| h == hash)
        };
        if any_acl {
            return Ok(());
        }
        let removed = {
            let mut index = self.index.write().map_err(|e| e.to_string())?;
            index.remove(hash).is_some()
        };
        if removed {
            self.save_index()?;
        }
        Ok(())
    }

    /// Reclaim a workspace's object after *its* ACL is released (s3 per-workspace
    /// mode). With `gc_grace_secs > 0` the delete is deferred (recorded in
    /// `orphaned_objects_at`) so a transient reference-drop followed by a
    /// correction keeps the object; otherwise it's enqueued immediately. Either
    /// way the shared metadata is pruned once the last ACL is gone.
    fn gc_workspace_object(&self, ws: &WorkspaceId, hash: &str) -> Result<(), String> {
        let grace = self.gc_grace_secs.load(Ordering::Relaxed);
        if grace == 0 {
            self.enqueue_object_delete(ws, hash);
            self.drop_index_if_no_acl(hash)?;
            log::info!("GC'd workspace object {}/{}", ws.as_str(), hash);
        } else {
            let deferred = self
                .orphaned_objects_at
                .write()
                .map(|mut orphaned| {
                    let key = (ws.clone(), hash.to_string());
                    let new = !orphaned.contains_key(&key);
                    orphaned.entry(key).or_insert_with(Instant::now);
                    new
                })
                .unwrap_or(false);
            if deferred {
                // Saved, and carried in the ledger, so a restart or a
                // recycled machine still deletes it (DSK-64).
                self.save_pending_reclaims();
                self.mark_ledger_dirty(ws);
            }
            log::info!(
                "workspace object {}/{} orphaned; deferring delete by {}s",
                ws.as_str(),
                hash,
                grace
            );
        }
        Ok(())
    }

    /// Reclaim bytes for deferred orphans whose grace has elapsed and that are
    /// still unreferenced (no ACL). No-op when grace is 0. Triggered
    /// opportunistically on blob uploads and from the startup sweep. Returns
    /// the number of blobs reclaimed.
    pub fn reclaim_expired_orphans(&self) -> usize {
        let grace = self.gc_grace_secs.load(Ordering::Relaxed);
        if grace == 0 {
            return 0;
        }
        let now = Instant::now();
        let expired: Vec<String> = match self.orphaned_at.read() {
            Ok(o) => o
                .iter()
                .filter(|(_, t)| now.duration_since(**t).as_secs() >= grace)
                .map(|(h, _)| h.clone())
                .collect(),
            Err(_) => return 0,
        };
        let mut reclaimed = 0usize;
        // Whether a pending reclaim was settled, so the record is saved once.
        let mut settled = !expired.is_empty();
        for hash in expired {
            // Re-check under the live ACL set — a re-grant may have rescued it.
            let still_orphaned = match self.acls.read() {
                Ok(acls) => !acls.iter().any(|(_ws, h)| h == &hash),
                Err(_) => false,
            };
            if still_orphaned && self.delete_blob(&hash).unwrap_or(false) {
                reclaimed += 1;
                log::info!("GC'd orphaned blob {} (grace elapsed)", hash);
            }
            if let Ok(mut o) = self.orphaned_at.write() {
                o.remove(&hash);
            }
        }

        // s3 per-workspace objects: same deferral, keyed per (workspace, hash).
        let expired_objs: Vec<(WorkspaceId, String)> = match self.orphaned_objects_at.read() {
            Ok(o) => o
                .iter()
                .filter(|(_, t)| now.duration_since(**t).as_secs() >= grace)
                .map(|(k, _)| k.clone())
                .collect(),
            Err(_) => Vec::new(),
        };
        for (ws, hash) in expired_objs {
            settled = true;
            // A re-grant of this exact (workspace, hash) rescues its object.
            let still_orphaned = match self.acls.read() {
                Ok(acls) => !acls.contains(&(ws.clone(), hash.clone())),
                Err(_) => false,
            };
            if still_orphaned {
                self.enqueue_object_delete(&ws, &hash);
                let _ = self.drop_index_if_no_acl(&hash);
                reclaimed += 1;
                log::info!(
                    "GC'd orphaned workspace object {}/{} (grace elapsed)",
                    ws.as_str(),
                    hash
                );
            }
            if let Ok(mut o) = self.orphaned_objects_at.write() {
                o.remove(&(ws.clone(), hash));
            }
            // The ledger no longer carries it as pending (DSK-64).
            self.mark_ledger_dirty(&ws);
        }
        if settled {
            self.save_pending_reclaims();
        }
        reclaimed
    }

    /// Reclaim a blob's bytes once no workspace holds an ACL for it.
    /// Content-addressed bytes are shared across workspaces, so this only
    /// fires when the *last* ACL for `hash` is gone. First caller of
    /// [`Self::delete_blob`]. With `gc_grace_secs > 0` the reclaim is
    /// **deferred** (JP-127): the orphan time is recorded and the bytes are
    /// kept until [`Self::reclaim_expired_orphans`] sees the grace elapse, so a
    /// transient reference-drop followed by a correction doesn't lose data.
    fn gc_blob_if_orphaned(&self, hash: &str) -> Result<(), String> {
        let any_acl = {
            let acls = self.acls.read().map_err(|e| e.to_string())?;
            acls.iter().any(|(_ws, h)| h == hash)
        };
        if any_acl {
            return Ok(());
        }
        let grace = self.gc_grace_secs.load(Ordering::Relaxed);
        if grace == 0 {
            self.delete_blob(hash)?;
            log::info!("GC'd orphaned blob {}", hash);
        } else {
            let deferred = self
                .orphaned_at
                .write()
                .map(|mut orphaned| {
                    let new = !orphaned.contains_key(hash);
                    orphaned.entry(hash.to_string()).or_insert_with(Instant::now);
                    new
                })
                .unwrap_or(false);
            if deferred {
                // Saved, so a restart still reclaims it (DSK-64).
                self.save_pending_reclaims();
            }
            log::info!("blob {} orphaned; deferring GC by {}s", hash, grace);
        }
        Ok(())
    }

    // ---- JP-232: per-workspace durable blob ledger ----

    /// Whether `ws` already has any in-memory bookkeeping (an ACL grant or a
    /// per-doc reference). On a healthy restart the on-volume sidecars populate
    /// these at boot, so a `true` here means recovery can be skipped; an empty
    /// `false` means the workspace is cold on this pod and should be recovered
    /// from R2 (JP-232).
    pub fn has_workspace_bookkeeping(&self, ws: &WorkspaceId) -> bool {
        if self
            .acls
            .read()
            .map(|a| a.iter().any(|(w, _)| w == ws))
            .unwrap_or(false)
        {
            return true;
        }
        self.doc_refs
            .read()
            .map(|r| r.keys().any(|(w, _)| w == ws))
            .unwrap_or(false)
    }

    /// Serialize `ws`'s slice of the bookkeeping into a [`WorkspaceBlobLedger`]
    /// (read-only; no mutation). The blob set is every hash the workspace holds
    /// an ACL for — exactly what [`Self::get_workspace_size`] meters.
    pub fn ledger_for_workspace(&self, ws: &WorkspaceId) -> WorkspaceBlobLedger {
        let acls: Vec<String> = self
            .acls
            .read()
            .map(|a| a.iter().filter(|(w, _)| w == ws).map(|(_, h)| h.clone()).collect())
            .unwrap_or_default();
        let doc_refs: Vec<DocRefRow> = self
            .doc_refs
            .read()
            .map(|r| {
                r.iter()
                    .filter(|((w, _), _)| w == ws)
                    .map(|((w, doc_id), hashes)| DocRefRow {
                        workspace: w.clone(),
                        doc_id: doc_id.clone(),
                        hashes: hashes.iter().cloned().collect(),
                    })
                    .collect()
            })
            .unwrap_or_default();
        let published_refs: Vec<DocRefRow> = self
            .published_refs
            .read()
            .map(|r| {
                r.iter()
                    .filter(|((w, _), _)| w == ws)
                    .map(|((w, doc_id), hashes)| DocRefRow {
                        workspace: w.clone(),
                        doc_id: doc_id.clone(),
                        hashes: hashes.iter().cloned().collect(),
                    })
                    .collect()
            })
            .unwrap_or_default();
        let pending_deletes: Vec<String> = self
            .orphaned_objects_at
            .read()
            .map(|o| o.keys().filter(|(w, _)| w == ws).map(|(_, h)| h.clone()).collect())
            .unwrap_or_default();
        let blobs: Vec<LedgerBlob> = {
            let index = match self.index.read() {
                Ok(g) => g,
                Err(_) => {
                    return WorkspaceBlobLedger {
                        acls,
                        doc_refs,
                        blobs: Vec::new(),
                        published_refs,
                        pending_deletes,
                    }
                }
            };
            acls.iter()
                .filter_map(|hash| {
                    index.get(hash).map(|m| LedgerBlob {
                        hash: m.hash.clone(),
                        size: m.size,
                        mime_type: m.mime_type.clone(),
                        created_at: m.created_at,
                        uploaded_by: m.uploaded_by.clone(),
                    })
                })
                .collect()
        };
        WorkspaceBlobLedger { acls, doc_refs, blobs, published_refs, pending_deletes }
    }

    /// Merge a restored [`WorkspaceBlobLedger`] into the live maps and persist
    /// the on-volume sidecars (JP-232 cold recovery). **Additive** — never
    /// removes another workspace's state, and never overwrites an existing index
    /// entry (a live blob's metadata wins over the ledger's). The ledger's
    /// pending deletes (DSK-64) are pending again, each a full grace from now,
    /// except one the same ledger also grants: a ledger is read from live state
    /// a map at a time, so it can catch a release between the two, and a
    /// granted object is never deleted. Does **not** signal a ledger re-write
    /// (we just loaded it).
    pub fn install_ledger(&self, ws: &WorkspaceId, ledger: WorkspaceBlobLedger) -> Result<(), String> {
        {
            let mut index = self.index.write().map_err(|e| e.to_string())?;
            for b in &ledger.blobs {
                index.entry(b.hash.clone()).or_insert_with(|| BlobMetadata {
                    hash: b.hash.clone(),
                    size: b.size,
                    mime_type: b.mime_type.clone(),
                    created_at: b.created_at,
                    uploaded_by: b.uploaded_by.clone(),
                });
            }
        }
        {
            let mut acls = self.acls.write().map_err(|e| e.to_string())?;
            for hash in &ledger.acls {
                acls.insert((ws.clone(), hash.clone()));
            }
        }
        {
            let mut refs = self.doc_refs.write().map_err(|e| e.to_string())?;
            for row in &ledger.doc_refs {
                refs.insert(
                    (ws.clone(), row.doc_id.clone()),
                    row.hashes.iter().cloned().collect(),
                );
            }
        }
        {
            let mut refs = self.published_refs.write().map_err(|e| e.to_string())?;
            for row in &ledger.published_refs {
                refs.insert(
                    (ws.clone(), row.doc_id.clone()),
                    row.hashes.iter().cloned().collect(),
                );
            }
        }
        let pending: Vec<&String> = {
            let granted: HashSet<&String> = ledger.acls.iter().collect();
            ledger.pending_deletes.iter().filter(|h| !granted.contains(h)).collect()
        };
        if !pending.is_empty() {
            let now = Instant::now();
            if let Ok(mut orphaned) = self.orphaned_objects_at.write() {
                for hash in &pending {
                    orphaned.entry((ws.clone(), (*hash).clone())).or_insert(now);
                }
            }
            self.save_pending_reclaims();
        }
        // What holds the files before the grants (DSK-314): killed in between,
        // the next start would take grants without a reference for unused.
        self.save_doc_refs()?;
        self.save_published_refs()?;
        self.save_index()?;
        self.save_acls()?;
        log::info!(
            "JP-232 restored blob ledger for {}: {} acl(s), {} doc-ref row(s), {} published copy row(s), {} pending delete(s)",
            ws.as_str(),
            ledger.acls.len(),
            ledger.doc_refs.len(),
            ledger.published_refs.len(),
            pending.len()
        );
        Ok(())
    }

    /// Reconstruct one document's blob bookkeeping from its `blobReferences`
    /// (JP-232 disaster fallback, used when no R2 ledger exists). `blobs` is the
    /// per-hash `(size, mime)` read from the object store's HEAD. **Release-free**
    /// — it only grants ACLs, records index metadata, and seeds the doc-ref set
    /// (via [`Self::seed_doc_refs`]); it never runs the GC path. The caller
    /// requests a single ledger write after the whole workspace is rebuilt.
    pub fn reconstruct_doc_blobs(
        &self,
        ws: &WorkspaceId,
        doc_id: &str,
        blobs: Vec<(String, u64, String)>,
    ) -> Result<(), String> {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let hashes: HashSet<String> = blobs.iter().map(|(h, _, _)| h.clone()).collect();
        {
            let mut index = self.index.write().map_err(|e| e.to_string())?;
            for (hash, size, mime) in &blobs {
                index.entry(hash.clone()).or_insert_with(|| BlobMetadata {
                    hash: hash.clone(),
                    size: *size,
                    mime_type: mime.clone(),
                    created_at: now,
                    uploaded_by: String::new(),
                });
            }
        }
        {
            let mut acls = self.acls.write().map_err(|e| e.to_string())?;
            for (hash, _, _) in &blobs {
                acls.insert((ws.clone(), hash.clone()));
            }
        }
        // What holds the files before the grants, as in `install_ledger`.
        self.seed_doc_refs(ws, doc_id, hashes)?;
        self.save_index()?;
        self.save_acls()
    }
}

/// The blob store keeps what a document's kept versions refer to (DSK-271):
/// the document store reports each change to its version rings here.
impl VersionRingObserver for BlobStore {
    fn version_added(&self, ws: &WorkspaceId, doc_id: &DocId, point_id: &str, bytes: &[u8]) {
        let hashes = self.blobs_in_version(bytes);
        if let Ok(mut refs) = self.version_refs.write() {
            refs.entry((ws.clone(), doc_id.as_str().to_string()))
                .or_default()
                .insert(point_id.to_string(), hashes);
        }
        if let Err(e) = self.save_version_refs() {
            log::warn!("blob version-refs save failed: {}", e);
        }
    }

    fn versions_removed(&self, ws: &WorkspaceId, doc_id: &DocId, point_ids: &[String]) {
        let dropped: HashSet<String> = {
            let Ok(mut refs) = self.version_refs.write() else {
                return;
            };
            let key = (ws.clone(), doc_id.as_str().to_string());
            let mut dropped = HashSet::new();
            if let Some(points) = refs.get_mut(&key) {
                for id in point_ids {
                    dropped.extend(points.remove(id).unwrap_or_default());
                }
                if points.is_empty() {
                    refs.remove(&key);
                }
            }
            dropped
        };
        self.release_dropped(ws, dropped);
    }

    fn all_versions_removed(&self, ws: &WorkspaceId, doc_id: &DocId) {
        let dropped: HashSet<String> = {
            let Ok(mut refs) = self.version_refs.write() else {
                return;
            };
            match refs.remove(&(ws.clone(), doc_id.as_str().to_string())) {
                Some(points) => points.into_values().flatten().collect(),
                None => return,
            }
        };
        self.release_dropped(ws, dropped);
    }

    fn versions_copied(&self, ws: &WorkspaceId, from: &DocId, to: &DocId) {
        {
            let Ok(mut refs) = self.version_refs.write() else {
                return;
            };
            let Some(points) = refs.get(&(ws.clone(), from.as_str().to_string())).cloned() else {
                return;
            };
            refs.entry((ws.clone(), to.as_str().to_string())).or_default().extend(points);
        }
        if let Err(e) = self.save_version_refs() {
            log::warn!("blob version-refs save failed: {}", e);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    /// A bound upload link counts once, for whom and for what it was minted,
    /// until it lapses with its link.
    #[test]
    fn an_upload_link_counts_once_for_whom_and_what_it_was_minted() {
        let dir = tempdir().unwrap();
        let store = BlobStore::new(dir.path().to_path_buf());
        let (ws, other) = (WorkspaceId::single_tenant(), WorkspaceId::from_configured("other").unwrap());
        store.remember_upload_link_at("n1", &ws, "dana", "h1", 2_000, 1_000);
        assert!(!store.take_upload_link_at("n1", &ws, "bob", "h1", 1_500), "another caller");
        assert!(!store.take_upload_link_at("n1", &ws, "dana", "h2", 1_500), "another file");
        assert!(!store.take_upload_link_at("n1", &other, "dana", "h1", 1_500), "another workspace");
        assert!(!store.take_upload_link_at("n2", &ws, "dana", "h1", 1_500), "another link");
        assert!(store.take_upload_link_at("n1", &ws, "dana", "h1", 1_500));
        assert!(!store.take_upload_link_at("n1", &ws, "dana", "h1", 1_500), "used up");
        store.remember_upload_link_at("n3", &ws, "dana", "h1", 2_000, 1_000);
        assert!(store.take_upload_link_at("n3", &ws, "dana", "h1", 1_999), "until its link lapses");
        store.remember_upload_link_at("n4", &ws, "dana", "h1", 2_000, 1_000);
        assert!(!store.take_upload_link_at("n4", &ws, "dana", "h1", 2_000), "and not after");
    }

    /// The links remembered are bounded: past the bound the oldest goes
    /// first, and lapsed ones go as new ones come.
    #[test]
    fn the_upload_links_remembered_are_bounded() {
        let dir = tempdir().unwrap();
        let store = BlobStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        for n in 0..=MINTED_UPLOADS_IN_ALL {
            store.remember_upload_link_at(&format!("n{n}"), &ws, "dana", "h", 10_000_000, 1_000);
        }
        assert_eq!(store.minted_uploads.lock().unwrap().by_nonce.len(), MINTED_UPLOADS_IN_ALL);
        assert!(!store.take_upload_link_at("n0", &ws, "dana", "h", 2_000), "the oldest is forgotten first");
        assert!(store.take_upload_link_at("n1", &ws, "dana", "h", 2_000));
        assert!(store.take_upload_link_at(&format!("n{MINTED_UPLOADS_IN_ALL}"), &ws, "dana", "h", 2_000));
        store.remember_upload_link_at("late", &ws, "dana", "h", 20_000_000, 10_000_001);
        let minted = store.minted_uploads.lock().unwrap();
        assert_eq!((minted.by_nonce.len(), minted.lapsing.len()), (1, 1), "every earlier link had lapsed");
    }

    // JP-370 (C1): the reverse lookup powering the blob read gate — which docs
    // in a workspace reference a given hash, scoped to that workspace.
    /// The documents referring to a file come from the reverse index. Every
    /// change to the references keeps it the same as a scan of them: saves
    /// that add and drop files, an added reference, a deletion, seeds, a
    /// restore from the ledger, and a reload from the volume.
    #[test]
    fn the_documents_referring_to_a_file_match_a_scan_through_every_change() {
        let dir = tempdir().unwrap();
        let store = BlobStore::new(dir.path().to_path_buf());
        let alpha = WorkspaceId::from_configured("alpha").unwrap();
        let beta = WorkspaceId::from_configured("beta").unwrap();
        let h = |c: char| c.to_string().repeat(64);
        let sorted = |mut docs: Vec<String>| {
            docs.sort();
            docs
        };
        let check = |store: &BlobStore, step: &str| {
            let refs = store.doc_refs.read().unwrap();
            for ws in [&alpha, &beta] {
                for c in ['a', 'b', 'c', 'd'] {
                    let scanned: Vec<String> = refs
                        .iter()
                        .filter(|((w, _), hashes)| w == ws && hashes.contains(&h(c)))
                        .map(|((_, doc), _)| doc.clone())
                        .collect();
                    let indexed: Vec<String> =
                        refs.referencing(ws, &h(c)).map(|docs| docs.iter().cloned().collect()).unwrap_or_default();
                    assert_eq!(sorted(indexed), sorted(scanned), "{step}: {} {c}", ws.as_str());
                }
            }
            assert!(refs.by_hash.values().all(|docs| !docs.is_empty()), "{step}: an empty entry is kept");
        };
        store.sync_doc_refs(&alpha, "d1", HashSet::from([h('a'), h('b')])).unwrap();
        check(&store, "a first save");
        store.sync_doc_refs(&alpha, "d2", HashSet::from([h('b'), h('c')])).unwrap();
        check(&store, "a second document");
        store.sync_doc_refs(&alpha, "d1", HashSet::from([h('c')])).unwrap();
        check(&store, "a save that drops two files");
        store.add_doc_ref(&alpha, "d3", &h('a')).unwrap();
        check(&store, "an added reference");
        store.sync_doc_refs(&beta, "d1", HashSet::from([h('a')])).unwrap();
        check(&store, "the same ids in another workspace");
        store.release_doc_refs(&alpha, "d2").unwrap();
        check(&store, "a deleted document");
        store.seed_doc_refs(&alpha, "d4", HashSet::from([h('d'), h('a')])).unwrap();
        check(&store, "a seed");
        store.seed_doc_refs(&alpha, "d4", HashSet::new()).unwrap();
        check(&store, "a seed to nothing");
        assert_eq!(sorted(store.docs_referencing(&alpha, &h('a'))), vec!["d3"]);
        assert_eq!(sorted(store.docs_referencing(&alpha, &h('c'))), vec!["d1"]);
        assert!(store.docs_referencing(&alpha, &h('b')).is_empty());
        assert_eq!(store.docs_referencing(&beta, &h('a')), vec!["d1"]);

        let elsewhere = tempdir().unwrap();
        let restored = BlobStore::new(elsewhere.path().to_path_buf());
        restored.install_ledger(&alpha, store.ledger_for_workspace(&alpha)).unwrap();
        check(&restored, "a restore from the ledger");
        assert_eq!(sorted(restored.docs_referencing(&alpha, &h('a'))), vec!["d3"]);
        let reloaded = BlobStore::new(dir.path().to_path_buf());
        check(&reloaded, "a reload from the volume");
        assert_eq!(sorted(reloaded.docs_referencing(&alpha, &h('c'))), vec!["d1"]);
        assert_eq!(reloaded.docs_referencing(&beta, &h('a')), vec!["d1"]);
    }

    #[test]
    fn docs_referencing_is_workspace_scoped_reverse_of_doc_refs() {
        let dir = tempdir().unwrap();
        let store = BlobStore::new(dir.path().to_path_buf());
        let alpha = WorkspaceId::from_configured("alpha").unwrap();
        let beta = WorkspaceId::from_configured("beta").unwrap();
        let h = "a".repeat(64);
        let other = "b".repeat(64);

        // alpha: doc1 + doc2 reference h; doc3 references only `other`.
        store.sync_doc_refs(&alpha, "doc1", HashSet::from([h.clone()])).unwrap();
        store.sync_doc_refs(&alpha, "doc2", HashSet::from([h.clone(), other.clone()])).unwrap();
        store.sync_doc_refs(&alpha, "doc3", HashSet::from([other.clone()])).unwrap();
        // beta references h from its own doc — must NOT bleed into alpha's result.
        store.sync_doc_refs(&beta, "bdoc", HashSet::from([h.clone()])).unwrap();

        let mut got = store.docs_referencing(&alpha, &h);
        got.sort();
        assert_eq!(got, vec!["doc1".to_string(), "doc2".to_string()]);

        // An orphan / unknown hash → no referencing docs.
        assert!(store.docs_referencing(&alpha, &"c".repeat(64)).is_empty());
        // Cross-workspace isolation: beta's reference is invisible to alpha.
        assert_eq!(store.docs_referencing(&beta, &h), vec!["bdoc".to_string()]);
    }

    #[test]
    fn test_compute_hash() {
        let data = b"hello world";
        let hash = BlobStore::compute_hash(data);
        // SHA-256 of "hello world"
        assert_eq!(
            hash,
            "b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9"
        );
    }

    #[test]
    fn test_blob_store_lifecycle() {
        let dir = tempdir().unwrap();
        let store = BlobStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();

        let data = b"test blob content";
        let hash = BlobStore::compute_hash(data);

        // Initially blob doesn't exist
        assert!(!store.exists(&ws, &hash));
        assert_eq!(store.get_blob_count(), 0);

        // Save blob
        let metadata = store
            .save_blob(&ws, &hash, data, "text/plain", "user-1")
            .unwrap();
        assert_eq!(metadata.hash, hash);
        assert_eq!(metadata.size, data.len() as u64);
        assert_eq!(metadata.mime_type, "text/plain");

        // Blob now exists
        assert!(store.exists(&ws, &hash));
        assert_eq!(store.get_blob_count(), 1);

        // Load blob
        let loaded = store.load_blob(&ws, &hash).unwrap();
        assert_eq!(loaded, data);

        // Delete blob
        let deleted = store.delete_blob(&hash).unwrap();
        assert!(deleted);
        assert!(!store.exists(&ws, &hash));
        assert_eq!(store.get_blob_count(), 0);
    }

    // The periodic sweeper reads `gc_grace_secs()` to decide whether to run a
    // reclaim pass, so it must reflect what `set_gc_grace_secs` stored.
    #[test]
    fn gc_grace_secs_getter_round_trips() {
        let dir = tempdir().unwrap();
        let store = BlobStore::new(dir.path().to_path_buf());
        assert_eq!(store.gc_grace_secs(), 0, "defaults to immediate reclaim");
        store.set_gc_grace_secs(900);
        assert_eq!(store.gc_grace_secs(), 900);
    }

    // JP-127: with a grace, dropping the last reference must NOT reclaim the
    // bytes immediately — a transient ref-drop followed by a correction keeps
    // the asset. Since JP-430 E3 a *recently-uploaded* blob doesn't even lose
    // its ACL here (the release path shares the sweep's grace skip), so this
    // fresh-blob sequence rides the skip; the aged-blob deferral path is
    // pinned separately below.
    #[test]
    fn gc_grace_defers_reclaim_and_regrant_cancels_it() {
        let dir = tempdir().unwrap();
        let store = BlobStore::new(dir.path().to_path_buf());
        store.set_gc_grace_secs(3600); // 1h grace
        let ws = WorkspaceId::single_tenant();
        let data = b"deferred asset bytes";
        let hash = BlobStore::compute_hash(data);

        store.save_blob(&ws, &hash, data, "application/octet-stream", "u1").unwrap();
        store.sync_doc_refs(&ws, "doc-1", HashSet::from([hash.clone()])).unwrap();
        assert_eq!(store.get_blob_count(), 1);

        // Drop the reference (the data-loss trigger) — the blob survives the
        // grace window.
        store.sync_doc_refs(&ws, "doc-1", HashSet::new()).unwrap();
        assert_eq!(store.get_blob_count(), 1, "bytes must survive the grace window");
        // Not yet aged → reclaim is a no-op.
        assert_eq!(store.reclaim_expired_orphans(), 0);
        assert_eq!(store.get_blob_count(), 1);

        // A correction re-uploads + re-references → the asset is intact.
        store.save_blob(&ws, &hash, data, "application/octet-stream", "u1").unwrap();
        store.sync_doc_refs(&ws, "doc-1", HashSet::from([hash.clone()])).unwrap();
        assert!(store.exists(&ws, &hash), "blob restored after the correction");
        assert_eq!(store.get_blob_count(), 1);
    }

    // JP-430 E3 (review-found race): a stale-body save landing between an
    // upload and the save that records its reference used to release the
    // fresh blob's ACL instantly — `sync_doc_refs` diffs against the incoming
    // set and the incremental release path had no grace skip (only the sweep
    // did). The fresh blob must now keep its ACL through the grace window.
    #[test]
    fn release_skips_recently_uploaded_blob_within_grace() {
        let dir = tempdir().unwrap();
        let store = BlobStore::new(dir.path().to_path_buf());
        store.set_gc_grace_secs(3600);
        let ws = WorkspaceId::single_tenant();
        let data = b"freshly uploaded, save in flight";
        let hash = BlobStore::compute_hash(data);

        store.save_blob(&ws, &hash, data, "application/pdf", "u1").unwrap();
        store.sync_doc_refs(&ws, "doc-1", HashSet::from([hash.clone()])).unwrap();

        // The stale-body save: a reconnecting client re-sends a pre-upload
        // body → the ref set no longer carries the hash.
        store.sync_doc_refs(&ws, "doc-1", HashSet::new()).unwrap();

        assert!(
            store.exists(&ws, &hash),
            "a recently-uploaded blob must keep its ACL through the grace window"
        );
        assert_eq!(store.get_blob_count(), 1);
    }

    // The aged-blob counterpart: past the grace window the incremental release
    // path behaves as before — ACL released, bytes deferred (JP-127), a
    // post-grace sweep/reclaim owns the actual delete.
    #[test]
    fn release_still_frees_aged_blobs_after_grace() {
        let dir = tempdir().unwrap();
        let store = BlobStore::new(dir.path().to_path_buf());
        store.set_gc_grace_secs(3600);
        let ws = WorkspaceId::single_tenant();
        let data = b"old asset, genuinely dropped";
        let hash = BlobStore::compute_hash(data);

        store.save_blob(&ws, &hash, data, "application/pdf", "u1").unwrap();
        store.sync_doc_refs(&ws, "doc-1", HashSet::from([hash.clone()])).unwrap();
        // Age the upload past the grace window (tests share the module, so we
        // can backdate the index row directly).
        {
            let mut idx = store.index.write().unwrap();
            idx.get_mut(&hash).unwrap().created_at -= 2 * 3600 * 1000;
        }

        store.sync_doc_refs(&ws, "doc-1", HashSet::new()).unwrap();
        assert!(!store.exists(&ws, &hash), "aged orphan's ACL is released");
        assert_eq!(store.get_blob_count(), 1, "bytes deferred, not deleted (JP-127)");
    }

    // JP-430 E3: `add_doc_ref` is the live-attach registration — additive
    // only, idempotent, never a release trigger.
    #[test]
    fn add_doc_ref_is_additive_and_idempotent() {
        let dir = tempdir().unwrap();
        let store = BlobStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        let a = BlobStore::compute_hash(b"aaa");
        let b = BlobStore::compute_hash(b"bbb");

        store.save_blob(&ws, &a, b"aaa", "text/plain", "u1").unwrap();
        store.save_blob(&ws, &b, b"bbb", "text/plain", "u1").unwrap();
        store.sync_doc_refs(&ws, "doc-1", HashSet::from([a.clone()])).unwrap();

        // Union in a second hash — the first stays.
        store.add_doc_ref(&ws, "doc-1", &b).unwrap();
        assert_eq!(store.docs_referencing(&ws, &a), vec!["doc-1"]);
        assert_eq!(store.docs_referencing(&ws, &b), vec!["doc-1"]);
        // Idempotent.
        store.add_doc_ref(&ws, "doc-1", &b).unwrap();
        assert_eq!(store.docs_referencing(&ws, &b), vec!["doc-1"]);

        // Both survive a destructive sweep at grace 0 — they're referenced.
        assert_eq!(store.sweep_unreferenced(), 0);
        assert!(store.exists(&ws, &a));
        assert!(store.exists(&ws, &b));
    }

    #[test]
    fn gc_grace_zero_reclaims_immediately() {
        let dir = tempdir().unwrap();
        let store = BlobStore::new(dir.path().to_path_buf()); // grace 0 (default)
        let ws = WorkspaceId::single_tenant();
        let data = b"immediate gc bytes";
        let hash = BlobStore::compute_hash(data);

        store.save_blob(&ws, &hash, data, "application/octet-stream", "u1").unwrap();
        store.sync_doc_refs(&ws, "doc-1", HashSet::from([hash.clone()])).unwrap();
        assert_eq!(store.get_blob_count(), 1);

        // No grace → dropping the last reference reclaims the bytes at once.
        store.sync_doc_refs(&ws, "doc-1", HashSet::new()).unwrap();
        assert_eq!(store.get_blob_count(), 0);
    }

    // JP-127: a relay restart's startup sweep must NOT release the ACL of a
    // freshly-uploaded blob whose owning doc-save hasn't landed yet (an
    // in-flight / interrupted save). This was the data-loss the user hit:
    // deploy a secret → relay restarts → sweep releases the just-uploaded
    // blob's ACL → asset 404s before the save records its reference.
    #[test]
    fn sweep_skips_freshly_uploaded_unreferenced_blob_under_grace() {
        let dir = tempdir().unwrap();
        let store = BlobStore::new(dir.path().to_path_buf());
        store.set_gc_grace_secs(3600); // 1h grace
        let ws = WorkspaceId::single_tenant();
        let data = b"in-flight upload, doc save not landed yet";
        let hash = BlobStore::compute_hash(data);

        // Uploaded (ACL granted) but no doc references it yet.
        store.save_blob(&ws, &hash, data, "application/octet-stream", "u1").unwrap();

        // The startup sweep must leave the freshly-uploaded blob alone.
        assert_eq!(store.sweep_unreferenced(), 0, "fresh upload must survive the sweep");
        assert!(store.exists(&ws, &hash), "ACL must still grant access after the sweep");

        // A subsequent doc-save that references it keeps it permanently.
        store.sync_doc_refs(&ws, "doc-1", HashSet::from([hash.clone()])).unwrap();
        assert!(store.exists(&ws, &hash));
        assert_eq!(store.get_blob_count(), 1);
    }

    #[test]
    fn cross_workspace_blob_load_returns_not_found() {
        let dir = tempdir().unwrap();
        let store = BlobStore::new(dir.path().to_path_buf());
        let alpha = WorkspaceId::from_configured("alpha").unwrap();
        let beta = WorkspaceId::from_configured("beta").unwrap();

        let data = b"cross-tenant content";
        let hash = BlobStore::compute_hash(data);

        store.save_blob(&alpha, &hash, data, "text/plain", "alice").unwrap();
        assert!(store.exists(&alpha, &hash));
        assert!(!store.exists(&beta, &hash));
        // Beta gets the same opaque "not found" — not a 403 disambiguation.
        let err = store.load_blob(&beta, &hash).unwrap_err();
        assert!(err.contains("not found"), "got {err}");
        assert!(store.get_metadata(&beta, &hash).is_none());
    }

    #[test]
    fn dedup_preserves_acl_per_workspace() {
        let dir = tempdir().unwrap();
        let store = BlobStore::new(dir.path().to_path_buf());
        let alpha = WorkspaceId::from_configured("alpha").unwrap();
        let beta = WorkspaceId::from_configured("beta").unwrap();

        let data = b"shared bytes";
        let hash = BlobStore::compute_hash(data);

        store.save_blob(&alpha, &hash, data, "text/plain", "alice").unwrap();
        store.save_blob(&beta, &hash, data, "text/plain", "bob").unwrap();

        // One blob on disk (dedup), two ACL grants.
        assert_eq!(store.get_blob_count(), 1);
        assert!(store.exists(&alpha, &hash));
        assert!(store.exists(&beta, &hash));
    }

    #[test]
    fn workspace_size_full_attribution_per_grant() {
        let dir = tempdir().unwrap();
        let store = BlobStore::new(dir.path().to_path_buf());
        let alpha = WorkspaceId::from_configured("alpha").unwrap();
        let beta = WorkspaceId::from_configured("beta").unwrap();

        let shared = b"shared deduped bytes"; // 20 bytes
        let shared_hash = BlobStore::compute_hash(shared);
        let alpha_only = b"alpha exclusive payload"; // 23 bytes
        let alpha_hash = BlobStore::compute_hash(alpha_only);

        store.save_blob(&alpha, &shared_hash, shared, "text/plain", "alice").unwrap();
        store.save_blob(&beta, &shared_hash, shared, "text/plain", "bob").unwrap();
        store.save_blob(&alpha, &alpha_hash, alpha_only, "text/plain", "alice").unwrap();

        // Dedup: one copy of the shared bytes on disk, total = 20 + 23.
        assert_eq!(store.get_blob_count(), 2);
        assert_eq!(store.get_total_size(), (shared.len() + alpha_only.len()) as u64);

        // Full-size-per-grant: the shared blob counts in full against both.
        assert_eq!(store.get_workspace_size(&alpha), (shared.len() + alpha_only.len()) as u64);
        assert_eq!(store.get_workspace_size(&beta), shared.len() as u64);

        let per_ws = store.iter_workspace_sizes();
        assert_eq!(per_ws.get(&alpha).copied(), Some((shared.len() + alpha_only.len()) as u64));
        assert_eq!(per_ws.get(&beta).copied(), Some(shared.len() as u64));
    }

    // ---- direct-to-R2 finalize: bookkeeping without a local byte write ----

    #[test]
    fn record_finalized_blob_grants_acl_and_meters_head_size() {
        let dir = tempdir().unwrap();
        let store = BlobStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        // A hash whose bytes the relay never sees (they went straight to R2).
        let hash = "a".repeat(64);

        // No local bytes are written — only the index + ACL are recorded, with
        // the authoritative size the caller read from the object store's HEAD.
        let meta = store
            .record_finalized_blob(&ws, &hash, 4096, "image/png", "user-1")
            .unwrap();
        assert_eq!(meta.size, 4096);
        assert_eq!(meta.mime_type, "image/png");

        // Visible to the granting workspace; metered at the HEAD size; counted
        // in the index — all without any bytes on the local filesystem.
        assert!(store.exists(&ws, &hash));
        assert_eq!(store.get_workspace_size(&ws), 4096);
        assert_eq!(store.get_blob_count(), 1);
        assert_eq!(store.get_metadata(&ws, &hash).unwrap().size, 4096);
    }

    #[test]
    fn record_finalized_blob_is_workspace_scoped_and_dedup_safe() {
        let dir = tempdir().unwrap();
        let store = BlobStore::new(dir.path().to_path_buf());
        let alpha = WorkspaceId::from_configured("alpha").unwrap();
        let beta = WorkspaceId::from_configured("beta").unwrap();
        let hash = "b".repeat(64);

        store.record_finalized_blob(&alpha, &hash, 100, "application/octet-stream", "a").unwrap();
        // Beta can't see alpha's blob until it finalizes its own grant.
        assert!(store.exists(&alpha, &hash));
        assert!(!store.exists(&beta, &hash));

        store.record_finalized_blob(&beta, &hash, 100, "application/octet-stream", "b").unwrap();
        assert!(store.exists(&beta, &hash));
        // One index entry (per-hash metadata), two grants → full-size-per-grant.
        assert_eq!(store.get_blob_count(), 1);
        assert_eq!(store.get_workspace_size(&alpha), 100);
        assert_eq!(store.get_workspace_size(&beta), 100);

        // A re-finalize of an already-granted hash is a no-op (idempotent).
        store.record_finalized_blob(&alpha, &hash, 100, "application/octet-stream", "a").unwrap();
        assert_eq!(store.get_workspace_size(&alpha), 100);
    }

    // ---- s3 per-workspace object GC (the delete sink is observed in tests) ----

    type DeleteRx = tokio::sync::mpsc::UnboundedReceiver<(WorkspaceId, String)>;

    /// A blob store in s3 (per-workspace object) mode, returning the receiver
    /// the GC enqueues object deletes onto so tests can assert them.
    fn s3_mode_store(dir: &std::path::Path) -> (BlobStore, DeleteRx) {
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        let mut store = BlobStore::new(dir.to_path_buf());
        store.set_object_delete_sink(tx);
        (store, rx)
    }

    fn drain(rx: &mut DeleteRx) -> Vec<(WorkspaceId, String)> {
        let mut out = Vec::new();
        while let Ok(v) = rx.try_recv() {
            out.push(v);
        }
        out
    }

    #[test]
    fn s3_release_enqueues_object_delete_and_prunes_index() {
        let dir = tempdir().unwrap();
        let (store, mut rx) = s3_mode_store(dir.path());
        let ws = WorkspaceId::single_tenant();
        let hash = "a".repeat(64);

        // Finalize records the index + ACL with the HEAD size — no local bytes.
        store.record_finalized_blob(&ws, &hash, 100, "image/png", "u").unwrap();
        store.sync_doc_refs(&ws, "doc1", refs(&[&hash])).unwrap();
        assert_eq!(store.get_blob_count(), 1);

        // Drop the only reference → the workspace object is enqueued for R2
        // delete and the shared metadata is pruned (last ACL gone).
        store.sync_doc_refs(&ws, "doc1", HashSet::new()).unwrap();
        assert_eq!(drain(&mut rx), vec![(ws.clone(), hash.clone())]);
        assert_eq!(store.get_blob_count(), 0);
        assert!(!store.exists(&ws, &hash));
    }

    #[test]
    fn s3_release_reclaims_only_the_releasing_workspaces_object() {
        let dir = tempdir().unwrap();
        let (store, mut rx) = s3_mode_store(dir.path());
        let alpha = WorkspaceId::from_configured("alpha").unwrap();
        let beta = WorkspaceId::from_configured("beta").unwrap();
        let hash = "b".repeat(64);

        // Per-workspace keys → each workspace has its own R2 object for the hash.
        store.record_finalized_blob(&alpha, &hash, 50, "x", "a").unwrap();
        store.record_finalized_blob(&beta, &hash, 50, "x", "b").unwrap();
        store.sync_doc_refs(&alpha, "dA", refs(&[&hash])).unwrap();
        store.sync_doc_refs(&beta, "dB", refs(&[&hash])).unwrap();

        // Alpha drops → only alpha's object is reclaimed; metadata kept (beta
        // still holds an ACL), and beta can still read.
        store.release_doc_refs(&alpha, "dA").unwrap();
        assert_eq!(drain(&mut rx), vec![(alpha.clone(), hash.clone())]);
        assert_eq!(store.get_blob_count(), 1);
        assert!(store.exists(&beta, &hash));

        // Beta drops the last grant → beta's object reclaimed + metadata pruned.
        store.release_doc_refs(&beta, "dB").unwrap();
        assert_eq!(drain(&mut rx), vec![(beta.clone(), hash.clone())]);
        assert_eq!(store.get_blob_count(), 0);
    }

    #[test]
    fn s3_grace_defers_object_delete_and_refinalize_cancels_it() {
        let dir = tempdir().unwrap();
        let (store, mut rx) = s3_mode_store(dir.path());
        store.set_gc_grace_secs(3600); // 1h grace
        let ws = WorkspaceId::single_tenant();
        let hash = "c".repeat(64);

        store.record_finalized_blob(&ws, &hash, 10, "x", "u").unwrap();
        store.sync_doc_refs(&ws, "d1", refs(&[&hash])).unwrap();

        // Drop the reference under grace → the delete is deferred, not enqueued.
        // The ACL is released (so the workspace can't see it), but the object's
        // metadata survives the window — same shape as the filesystem grace path.
        store.sync_doc_refs(&ws, "d1", HashSet::new()).unwrap();
        assert!(drain(&mut rx).is_empty(), "delete deferred under grace");
        assert_eq!(store.reclaim_expired_orphans(), 0); // not yet aged
        assert!(drain(&mut rx).is_empty());
        assert_eq!(store.get_blob_count(), 1, "object metadata survives the grace window");

        // A correction re-finalizes + re-references → cancels the deferred GC.
        store.record_finalized_blob(&ws, &hash, 10, "x", "u").unwrap();
        store.sync_doc_refs(&ws, "d1", refs(&[&hash])).unwrap();
        assert_eq!(store.reclaim_expired_orphans(), 0);
        assert!(drain(&mut rx).is_empty(), "re-finalize cancels the deferred delete");
        assert!(store.exists(&ws, &hash));
    }

    #[test]
    fn test_hash_mismatch() {
        let dir = tempdir().unwrap();
        let store = BlobStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();

        let data = b"test data";
        let wrong_hash = "0000000000000000000000000000000000000000000000000000000000000000";

        let result = store.save_blob(&ws, wrong_hash, data, "text/plain", "user-1");
        assert!(result.is_err());
        assert!(result.unwrap_err().contains("Hash mismatch"));
    }

    #[test]
    fn test_deduplication() {
        let dir = tempdir().unwrap();
        let store = BlobStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();

        let data = b"duplicate content";
        let hash = BlobStore::compute_hash(data);

        // Save same blob twice in the same workspace
        store.save_blob(&ws, &hash, data, "text/plain", "user-1").unwrap();
        store.save_blob(&ws, &hash, data, "text/plain", "user-2").unwrap();

        // Should only have one blob
        assert_eq!(store.get_blob_count(), 1);
    }

    #[test]
    fn test_persistence() {
        let dir = tempdir().unwrap();
        let ws = WorkspaceId::single_tenant();
        let data = b"persistent content";
        let hash = BlobStore::compute_hash(data);

        // Create store and save blob
        {
            let store = BlobStore::new(dir.path().to_path_buf());
            store.save_blob(&ws, &hash, data, "application/octet-stream", "user-1").unwrap();
        }

        // Create new store instance - should load from disk
        {
            let store = BlobStore::new(dir.path().to_path_buf());
            assert!(store.exists(&ws, &hash));
            let loaded = store.load_blob(&ws, &hash).unwrap();
            assert_eq!(loaded, data);
        }
    }

    // ---- JP-81: per-workspace storage quota (507) ----

    #[test]
    fn quota_allows_under_and_rejects_over() {
        let dir = tempdir().unwrap();
        let store = BlobStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();

        let a = b"0123456789"; // 10 bytes
        let a_hash = BlobStore::compute_hash(a);
        store.save_blob_with_quota(&ws, &a_hash, a, "text/plain", "u", Some(25)).unwrap();

        let b = b"abcdefghij"; // 10 bytes, distinct content → 20 total
        let b_hash = BlobStore::compute_hash(b);
        store.save_blob_with_quota(&ws, &b_hash, b, "text/plain", "u", Some(25)).unwrap();

        // A third distinct 10-byte blob would be 30 > 25 → refused.
        let c = b"klmnopqrst";
        let c_hash = BlobStore::compute_hash(c);
        let err = store
            .save_blob_with_quota(&ws, &c_hash, c, "text/plain", "u", Some(25))
            .unwrap_err();
        assert!(matches!(err, SaveBlobError::QuotaExceeded { .. }));
        // The refused upload granted no ACL → workspace size stays at 20.
        assert_eq!(store.get_workspace_size(&ws), 20);
    }

    #[test]
    fn quota_dedup_reupload_of_granted_hash_adds_zero() {
        let dir = tempdir().unwrap();
        let store = BlobStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        let data = b"0123456789"; // 10 bytes
        let hash = BlobStore::compute_hash(data);

        // Quota exactly 10: the first upload fits.
        store.save_blob_with_quota(&ws, &hash, data, "text/plain", "u", Some(10)).unwrap();
        // Re-upload of the already-granted hash adds 0 → still OK at quota.
        store.save_blob_with_quota(&ws, &hash, data, "text/plain", "u", Some(10)).unwrap();
        assert_eq!(store.get_workspace_size(&ws), 10);
    }

    #[test]
    fn quota_is_per_workspace_isolated() {
        let dir = tempdir().unwrap();
        let store = BlobStore::new(dir.path().to_path_buf());
        let alpha = WorkspaceId::from_configured("alpha").unwrap();
        let beta = WorkspaceId::from_configured("beta").unwrap();

        let data = b"0123456789"; // 10 bytes
        let hash = BlobStore::compute_hash(data);
        // Alpha fills its 10-byte quota.
        store.save_blob_with_quota(&alpha, &hash, data, "text/plain", "a", Some(10)).unwrap();
        // Alpha is full: a new distinct blob is refused.
        let data2 = b"xyz";
        let hash2 = BlobStore::compute_hash(data2);
        assert!(matches!(
            store
                .save_blob_with_quota(&alpha, &hash2, data2, "text/plain", "a", Some(10))
                .unwrap_err(),
            SaveBlobError::QuotaExceeded { .. }
        ));
        // Beta is unaffected — it can still grant the shared hash (deduped
        // bytes, fresh ACL) within its own 10-byte quota.
        store.save_blob_with_quota(&beta, &hash, data, "text/plain", "b", Some(10)).unwrap();
        assert_eq!(store.get_workspace_size(&beta), 10);
    }

    // ---- JP-120: refcount release + orphan GC ----

    fn refs(hashes: &[&str]) -> HashSet<String> {
        hashes.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn delete_doc_releases_acls_and_reclaims_bytes() {
        let dir = tempdir().unwrap();
        let store = BlobStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();

        let a = b"0123456789"; // 10
        let b = b"abcde"; // 5
        let ha = BlobStore::compute_hash(a);
        let hb = BlobStore::compute_hash(b);
        store.save_blob(&ws, &ha, a, "text/plain", "u").unwrap();
        store.save_blob(&ws, &hb, b, "text/plain", "u").unwrap();
        store.sync_doc_refs(&ws, "doc1", refs(&[&ha, &hb])).unwrap();
        assert_eq!(store.get_workspace_size(&ws), 15);
        assert_eq!(store.get_blob_count(), 2);

        // Deleting the only doc that referenced them releases both ACLs and,
        // since no workspace holds an ACL anymore, reclaims the bytes.
        store.release_doc_refs(&ws, "doc1").unwrap();
        assert_eq!(store.get_workspace_size(&ws), 0);
        assert_eq!(store.get_total_size(), 0);
        assert_eq!(store.get_blob_count(), 0);
        assert!(!store.exists(&ws, &ha));
    }

    #[test]
    fn shared_blob_survives_until_last_workspace_drops() {
        let dir = tempdir().unwrap();
        let store = BlobStore::new(dir.path().to_path_buf());
        let alpha = WorkspaceId::from_configured("alpha").unwrap();
        let beta = WorkspaceId::from_configured("beta").unwrap();

        let data = b"shared-bytes";
        let h = BlobStore::compute_hash(data);
        // Same bytes uploaded to two workspaces — deduped on disk, one ACL each.
        store.save_blob(&alpha, &h, data, "text/plain", "a").unwrap();
        store.save_blob(&beta, &h, data, "text/plain", "b").unwrap();
        store.sync_doc_refs(&alpha, "docA", refs(&[&h])).unwrap();
        store.sync_doc_refs(&beta, "docB", refs(&[&h])).unwrap();
        assert_eq!(store.get_blob_count(), 1);

        // Alpha drops its doc → alpha ACL released, but beta still holds one,
        // so the bytes survive and beta can still read them.
        store.release_doc_refs(&alpha, "docA").unwrap();
        assert_eq!(store.get_workspace_size(&alpha), 0);
        assert!(store.exists(&beta, &h));
        assert_eq!(store.get_blob_count(), 1);

        // Beta drops the last reference → last ACL gone → bytes reclaimed.
        store.release_doc_refs(&beta, "docB").unwrap();
        assert!(!store.exists(&beta, &h));
        assert_eq!(store.get_blob_count(), 0);
    }

    #[test]
    fn save_dropping_a_hash_releases_only_that_one() {
        let dir = tempdir().unwrap();
        let store = BlobStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        let a = b"aaaa";
        let b = b"bbbbbb";
        let ha = BlobStore::compute_hash(a);
        let hb = BlobStore::compute_hash(b);
        store.save_blob(&ws, &ha, a, "text/plain", "u").unwrap();
        store.save_blob(&ws, &hb, b, "text/plain", "u").unwrap();
        store.sync_doc_refs(&ws, "doc1", refs(&[&ha, &hb])).unwrap();

        // Re-save dropping hb → hb released + reclaimed; ha kept.
        store.sync_doc_refs(&ws, "doc1", refs(&[&ha])).unwrap();
        assert!(store.exists(&ws, &ha));
        assert!(!store.exists(&ws, &hb));
        assert_eq!(store.get_workspace_size(&ws), a.len() as u64);
    }

    #[test]
    fn hash_referenced_by_another_doc_in_same_workspace_is_kept() {
        let dir = tempdir().unwrap();
        let store = BlobStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        let data = b"two-docs-one-blob";
        let h = BlobStore::compute_hash(data);
        store.save_blob(&ws, &h, data, "text/plain", "u").unwrap();
        store.sync_doc_refs(&ws, "docA", refs(&[&h])).unwrap();
        store.sync_doc_refs(&ws, "docB", refs(&[&h])).unwrap();

        // Deleting docA leaves docB still referencing the hash → ACL kept.
        store.release_doc_refs(&ws, "docA").unwrap();
        assert!(store.exists(&ws, &h));
        assert_eq!(store.get_workspace_size(&ws), data.len() as u64);

        // Deleting docB drops the last reference → released + reclaimed.
        store.release_doc_refs(&ws, "docB").unwrap();
        assert!(!store.exists(&ws, &h));
        assert_eq!(store.get_blob_count(), 0);
    }

    #[test]
    fn sweep_reclaims_unreferenced_uploads_but_keeps_referenced() {
        let dir = tempdir().unwrap();
        let store = BlobStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        let orphan = b"never-saved-into-a-doc";
        let kept = b"referenced";
        let ho = BlobStore::compute_hash(orphan);
        let hk = BlobStore::compute_hash(kept);
        // Both uploaded (ACL granted); only `kept` is referenced by a doc.
        store.save_blob(&ws, &ho, orphan, "text/plain", "u").unwrap();
        store.save_blob(&ws, &hk, kept, "text/plain", "u").unwrap();
        store.sync_doc_refs(&ws, "doc1", refs(&[&hk])).unwrap();

        let reclaimed = store.sweep_unreferenced();
        assert_eq!(reclaimed, 1);
        assert!(!store.exists(&ws, &ho)); // orphan reclaimed
        assert!(store.exists(&ws, &hk)); // referenced kept
        assert_eq!(store.get_workspace_size(&ws), kept.len() as u64);
    }

    #[test]
    fn doc_refs_persist_across_reload() {
        let dir = tempdir().unwrap();
        let ws = WorkspaceId::single_tenant();
        let data = b"persist-refs";
        let h = BlobStore::compute_hash(data);
        {
            let store = BlobStore::new(dir.path().to_path_buf());
            store.save_blob(&ws, &h, data, "text/plain", "u").unwrap();
            store.sync_doc_refs(&ws, "doc1", refs(&[&h])).unwrap();
        }
        // New instance loads blob_refs.json — a later sweep must NOT reclaim
        // the still-referenced blob.
        {
            let store = BlobStore::new(dir.path().to_path_buf());
            assert_eq!(store.sweep_unreferenced(), 0);
            assert!(store.exists(&ws, &h));
        }
    }

    // ---- DSK-271: a kept version keeps the blobs it refers to ----

    /// A version's bytes as a Y.Doc would hold them: an image's bare hash
    /// (`blobRef`) and a file's `blob://` URI in prose, among binary framing.
    fn version_bytes(blob_ref: &str, prose_uri: &str) -> Vec<u8> {
        let mut bytes = vec![0x01, 0x40];
        bytes.extend_from_slice(blob_ref.as_bytes());
        // A following length byte that happens to be a hex digit ('c').
        bytes.extend_from_slice(b"c<img src=\"blob://");
        bytes.extend_from_slice(prose_uri.as_bytes());
        bytes.extend_from_slice(b"\"></p>\x00");
        bytes
    }

    fn ring_ids(ids: &[&str]) -> Vec<String> {
        ids.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn blobs_in_version_finds_both_reference_shapes_and_only_known_blobs() {
        let dir = tempdir().unwrap();
        let store = BlobStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        let image = b"an image";
        let file = b"a file";
        let hi = BlobStore::compute_hash(image);
        let hf = BlobStore::compute_hash(file);
        store.save_blob(&ws, &hi, image, "image/png", "u").unwrap();
        store.save_blob(&ws, &hf, file, "application/pdf", "u").unwrap();
        let unknown = "d".repeat(64);

        let found = store.blobs_in_version(&version_bytes(&hi, &hf));
        assert_eq!(found, refs(&[&hi, &hf]));
        // A hash-shaped string that names no blob keeps nothing.
        assert!(store.blobs_in_version(unknown.as_bytes()).is_empty());
        // Too short to be a hash.
        assert!(store.blobs_in_version(&hi.as_bytes()[..63]).is_empty());
    }

    #[test]
    fn a_kept_version_keeps_an_image_its_document_dropped_until_the_version_goes() {
        let dir = tempdir().unwrap();
        let store = BlobStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        let doc = DocId::from_http_path("doc1".to_string()).unwrap();
        let image = b"the image";
        let h = BlobStore::compute_hash(image);
        store.save_blob(&ws, &h, image, "image/png", "u").unwrap();
        store.sync_doc_refs(&ws, "doc1", refs(&[&h])).unwrap();
        store.version_added(&ws, &doc, "1000-v1", &version_bytes(&h, ""));

        // The image is removed from the document: the version still refers to it.
        store.sync_doc_refs(&ws, "doc1", HashSet::new()).unwrap();
        assert!(store.exists(&ws, &h));
        assert_eq!(store.sweep_unreferenced(), 0);
        assert!(store.exists(&ws, &h));

        // The version is pruned: nothing refers to the image any more.
        store.versions_removed(&ws, &doc, &ring_ids(&["1000-v1"]));
        assert!(!store.exists(&ws, &h));
    }

    #[test]
    fn deleting_a_document_lets_go_of_what_its_versions_kept() {
        let dir = tempdir().unwrap();
        let store = BlobStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        let doc = DocId::from_http_path("doc1".to_string()).unwrap();
        let image = b"kept by two versions";
        let h = BlobStore::compute_hash(image);
        store.save_blob(&ws, &h, image, "image/png", "u").unwrap();
        store.version_added(&ws, &doc, "1000-v1", &version_bytes(&h, ""));
        store.version_added(&ws, &doc, "2000-v2", &version_bytes(&h, ""));

        // One of the two versions goes: the other still keeps it.
        store.versions_removed(&ws, &doc, &ring_ids(&["1000-v1"]));
        assert!(store.exists(&ws, &h));

        store.all_versions_removed(&ws, &doc);
        assert!(!store.exists(&ws, &h));
    }

    #[test]
    fn a_restore_copies_what_the_versions_keep_to_the_new_document() {
        let dir = tempdir().unwrap();
        let store = BlobStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        let old = DocId::from_http_path("old".to_string()).unwrap();
        let new = DocId::from_http_path("new".to_string()).unwrap();
        let image = b"restored image";
        let h = BlobStore::compute_hash(image);
        store.save_blob(&ws, &h, image, "image/png", "u").unwrap();
        store.version_added(&ws, &old, "1000-v1", &version_bytes(&h, ""));

        // The restore copies the ring, then deletes the original.
        store.versions_copied(&ws, &old, &new);
        store.all_versions_removed(&ws, &old);
        assert!(store.exists(&ws, &h));
        assert!(store.has_version_refs(&ws, "new", "1000-v1"));
    }

    #[test]
    fn a_version_kept_in_another_workspace_does_not_keep_this_ones_blob() {
        let dir = tempdir().unwrap();
        let store = BlobStore::new(dir.path().to_path_buf());
        let alpha = WorkspaceId::from_configured("alpha").unwrap();
        let beta = WorkspaceId::from_configured("beta").unwrap();
        let doc = DocId::from_http_path("doc1".to_string()).unwrap();
        let image = b"shared bytes";
        let h = BlobStore::compute_hash(image);
        store.save_blob(&alpha, &h, image, "image/png", "u").unwrap();
        store.save_blob(&beta, &h, image, "image/png", "u").unwrap();
        store.version_added(&beta, &doc, "1000-v1", &version_bytes(&h, ""));

        // alpha has no document and no version referring to it.
        assert_eq!(store.sweep_unreferenced(), 1);
        assert!(!store.exists(&alpha, &h));
        assert!(store.exists(&beta, &h));
    }

    #[test]
    fn version_refs_persist_across_reload_and_forget_versions_gone_from_disk() {
        let dir = tempdir().unwrap();
        let ws = WorkspaceId::single_tenant();
        let doc = DocId::from_http_path("doc1".to_string()).unwrap();
        let image = b"persisted";
        let h = BlobStore::compute_hash(image);
        {
            let store = BlobStore::new(dir.path().to_path_buf());
            store.save_blob(&ws, &h, image, "image/png", "u").unwrap();
            store.version_added(&ws, &doc, "1000-v1", &version_bytes(&h, ""));
        }
        {
            // A restart: the version's record is read back, so the sweep keeps it.
            let store = BlobStore::new(dir.path().to_path_buf());
            assert!(store.has_version_refs(&ws, "doc1", "1000-v1"));
            assert_eq!(store.sweep_unreferenced(), 0);
            assert!(store.exists(&ws, &h));

            // The version is gone from disk: forgotten, then swept.
            store.retain_version_refs(|_, _, _| false);
            assert!(!store.has_version_refs(&ws, "doc1", "1000-v1"));
            assert_eq!(store.sweep_unreferenced(), 1);
            assert!(!store.exists(&ws, &h));
        }
    }

    // ---- DSK-296: a published copy holds the files its manifest lists ----

    /// Backdate a blob's upload past the grace window, so a release isn't
    /// skipped as an upload whose save is still in flight.
    fn age_past_grace(store: &BlobStore, hash: &str, grace_secs: u64) {
        let mut index = store.index.write().unwrap();
        index.get_mut(hash).unwrap().created_at -= 2 * grace_secs * 1000;
    }

    #[test]
    fn a_published_copy_keeps_an_image_its_document_dropped_until_it_ends() {
        let dir = tempdir().unwrap();
        let store = BlobStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        let image = b"the published image";
        let h = BlobStore::compute_hash(image);
        store.save_blob(&ws, &h, image, "image/png", "u").unwrap();
        store.sync_doc_refs(&ws, "doc1", refs(&[&h])).unwrap();
        store.set_published_refs(&ws, "doc1", refs(&[&h])).unwrap();

        // The image is removed from the document: the published copy still lists it.
        store.sync_doc_refs(&ws, "doc1", HashSet::new()).unwrap();
        assert!(store.exists(&ws, &h));
        assert_eq!(store.sweep_unreferenced(), 0);
        assert!(store.exists(&ws, &h), "the sweep keeps it too");
        assert_eq!(store.get_workspace_size(&ws), image.len() as u64, "and it's still metered");

        // The publication ends: nothing refers to the image any more.
        store.release_published_refs(&ws, "doc1").unwrap();
        assert!(!store.exists(&ws, &h));
        assert_eq!(store.get_blob_count(), 0, "reclaimed (grace 0)");
    }

    #[test]
    fn a_republish_without_a_file_lets_it_go() {
        let dir = tempdir().unwrap();
        let store = BlobStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        let (dropped, kept) = (b"the dropped image".as_slice(), b"the kept image".as_slice());
        let (hd, hk) = (BlobStore::compute_hash(dropped), BlobStore::compute_hash(kept));
        store.save_blob(&ws, &hd, dropped, "image/png", "u").unwrap();
        store.save_blob(&ws, &hk, kept, "image/png", "u").unwrap();
        store.sync_doc_refs(&ws, "doc1", refs(&[&hd, &hk])).unwrap();
        store.set_published_refs(&ws, "doc1", refs(&[&hd, &hk])).unwrap();
        store.sync_doc_refs(&ws, "doc1", refs(&[&hk])).unwrap();
        assert!(store.exists(&ws, &hd), "the first copy lists it");

        store.set_published_refs(&ws, "doc1", refs(&[&hk])).unwrap();
        assert!(!store.exists(&ws, &hd), "the new copy doesn't");
        assert!(store.exists(&ws, &hk));

        // A copy that lists nothing holds nothing.
        store.sync_doc_refs(&ws, "doc1", HashSet::new()).unwrap();
        store.set_published_refs(&ws, "doc1", HashSet::new()).unwrap();
        assert!(!store.exists(&ws, &hk));
        assert!(store.published_refs_of(&ws, "doc1").is_none());
    }

    #[test]
    fn a_published_copy_in_another_workspace_does_not_keep_this_ones_blob() {
        let dir = tempdir().unwrap();
        let store = BlobStore::new(dir.path().to_path_buf());
        let alpha = WorkspaceId::from_configured("alpha").unwrap();
        let beta = WorkspaceId::from_configured("beta").unwrap();
        let image = b"an image in both workspaces";
        let h = BlobStore::compute_hash(image);
        store.save_blob(&alpha, &h, image, "image/png", "u").unwrap();
        store.save_blob(&beta, &h, image, "image/png", "u").unwrap();
        store.sync_doc_refs(&alpha, "a1", refs(&[&h])).unwrap();
        store.sync_doc_refs(&beta, "b1", refs(&[&h])).unwrap();
        store.set_published_refs(&beta, "b1", refs(&[&h])).unwrap();

        store.sync_doc_refs(&alpha, "a1", HashSet::new()).unwrap();
        assert!(!store.exists(&alpha, &h), "beta's copy doesn't hold alpha's grant");
        assert!(store.exists(&beta, &h));
    }

    // A hash is public in a manifest, so listing one must never grant it: in
    // the filesystem mode a pending reclaim is keyed by hash alone, and this
    // workspace never held the blob.
    #[test]
    fn a_publish_never_grants_a_blob_by_its_hash_alone() {
        let dir = tempdir().unwrap();
        let store = BlobStore::new(dir.path().to_path_buf());
        store.set_gc_grace_secs(3600);
        let alpha = WorkspaceId::from_configured("alpha").unwrap();
        let other = WorkspaceId::from_configured("other").unwrap();
        let private = b"alpha's private image";
        let h = BlobStore::compute_hash(private);
        store.save_blob(&alpha, &h, private, "image/png", "u").unwrap();
        store.sync_doc_refs(&alpha, "a1", refs(&[&h])).unwrap();
        age_past_grace(&store, &h, 3600);
        store.sync_doc_refs(&alpha, "a1", HashSet::new()).unwrap();
        assert!(!store.exists(&alpha, &h), "released; its bytes await the grace");

        store.set_published_refs(&other, "o1", refs(&[&h])).unwrap();
        assert!(!store.exists(&other, &h), "no grant from a listed hash");
    }

    #[test]
    fn s3_a_published_copy_keeps_its_workspace_object() {
        let dir = tempdir().unwrap();
        let (store, mut rx) = s3_mode_store(dir.path());
        let ws = WorkspaceId::single_tenant();
        let h = "a".repeat(64);
        store.record_finalized_blob(&ws, &h, 100, "image/png", "u").unwrap();
        store.sync_doc_refs(&ws, "doc1", refs(&[&h])).unwrap();
        store.set_published_refs(&ws, "doc1", refs(&[&h])).unwrap();

        store.sync_doc_refs(&ws, "doc1", HashSet::new()).unwrap();
        assert!(drain(&mut rx).is_empty(), "no delete while the copy lists it");
        assert!(store.exists(&ws, &h));

        store.release_published_refs(&ws, "doc1").unwrap();
        assert_eq!(drain(&mut rx), vec![(ws.clone(), h.clone())]);
    }

    // The race: a save drops a file while the publish reads the document, so
    // the copy lists a file whose object delete is pending. The publish takes
    // this workspace's object back, never another's.
    #[test]
    fn s3_a_publish_takes_back_its_own_object_whose_delete_is_pending() {
        let dir = tempdir().unwrap();
        let (store, mut rx) = s3_mode_store(dir.path());
        store.set_gc_grace_secs(3600);
        let ws = WorkspaceId::from_configured("alpha").unwrap();
        let other = WorkspaceId::from_configured("other").unwrap();
        let h = "b".repeat(64);
        store.record_finalized_blob(&ws, &h, 100, "image/png", "u").unwrap();
        store.sync_doc_refs(&ws, "doc1", refs(&[&h])).unwrap();
        age_past_grace(&store, &h, 3600);
        store.sync_doc_refs(&ws, "doc1", HashSet::new()).unwrap();
        assert!(!store.exists(&ws, &h), "released, its delete pending");

        store.set_published_refs(&other, "o1", refs(&[&h])).unwrap();
        assert!(!store.exists(&other, &h), "another workspace gets nothing");

        store.set_published_refs(&ws, "doc1", refs(&[&h])).unwrap();
        assert!(store.exists(&ws, &h), "the copy's file is held again");
        assert!(store.orphaned_objects_at.read().unwrap().is_empty(), "its delete is cancelled");
        assert_eq!(store.reclaim_expired_orphans(), 0);
        assert!(drain(&mut rx).is_empty());
    }

    #[test]
    fn published_refs_persist_across_reload() {
        let dir = tempdir().unwrap();
        let ws = WorkspaceId::single_tenant();
        let image = b"published before a restart";
        let h = BlobStore::compute_hash(image);
        {
            let store = BlobStore::new(dir.path().to_path_buf());
            store.save_blob(&ws, &h, image, "image/png", "u").unwrap();
            store.sync_doc_refs(&ws, "doc1", refs(&[&h])).unwrap();
            store.set_published_refs(&ws, "doc1", refs(&[&h])).unwrap();
        }
        let reloaded = BlobStore::new(dir.path().to_path_buf());
        reloaded.sync_doc_refs(&ws, "doc1", HashSet::new()).unwrap();
        assert!(reloaded.exists(&ws, &h), "the reloaded store still holds the copy's file");
    }

    #[test]
    fn startup_forgets_ended_copies_only_in_workspaces_it_knows() {
        let dir = tempdir().unwrap();
        let store = BlobStore::new(dir.path().to_path_buf());
        let known = WorkspaceId::from_configured("known").unwrap();
        let unknown = WorkspaceId::from_configured("unknown").unwrap();
        let h = "c".repeat(64);
        assert!(store.seed_published_refs(&known, "ended", refs(&[&h])));
        assert!(store.seed_published_refs(&known, "live", refs(&[&h])));
        assert!(store.seed_published_refs(&unknown, "maybe", refs(&[&h])));
        assert!(!store.seed_published_refs(&known, "live", refs(&[&h])), "unchanged");

        // As the startup backfill keeps: a workspace it doesn't know, or a
        // publication its registry still has.
        let changed = store.retain_published_refs(|ws, doc| ws != &known || doc == "live");
        assert_eq!(changed, HashSet::from([known.clone()]));
        assert!(store.published_refs_of(&known, "ended").is_none());
        assert!(store.published_refs_of(&known, "live").is_some());
        assert!(store.published_refs_of(&unknown, "maybe").is_some());
    }

    #[test]
    fn the_ledger_carries_published_copies_and_reads_one_from_before_them() {
        let ws = WorkspaceId::from_configured("alpha").unwrap();
        let image = b"published, then dropped from its document";
        let h = BlobStore::compute_hash(image);
        let dir = tempdir().unwrap();
        let store = BlobStore::new(dir.path().to_path_buf());
        store.save_blob(&ws, &h, image, "image/png", "u").unwrap();
        store.sync_doc_refs(&ws, "doc1", refs(&[&h])).unwrap();
        store.set_published_refs(&ws, "doc1", refs(&[&h])).unwrap();
        store.sync_doc_refs(&ws, "doc1", HashSet::new()).unwrap();

        let ledger = store.ledger_for_workspace(&ws);
        assert_eq!(ledger.published_refs.len(), 1);

        // A recycled machine restores the ledger: the copy still holds its file.
        let dir2 = tempdir().unwrap();
        let restored = BlobStore::new(dir2.path().to_path_buf());
        restored.install_ledger(&ws, ledger.clone()).unwrap();
        assert_eq!(restored.sweep_unreferenced(), 0);
        assert!(restored.exists(&ws, &h), "held after recovery");

        // A ledger written before DSK-296 has no such field: it reads as none.
        let mut older = serde_json::to_value(&ledger).unwrap();
        older.as_object_mut().unwrap().remove("publishedRefs");
        let older: WorkspaceBlobLedger = serde_json::from_value(older).unwrap();
        assert!(older.published_refs.is_empty());
    }

    // ---- JP-232: per-workspace ledger round-trip + reconstruct fallback ----

    // The core volume-loss case, modeled without R2: build a workspace's
    // bookkeeping, snapshot it to a ledger, then `install_ledger` into a *fresh*
    // store (the recycled volume). Reads, refcounts, and quota must all survive,
    // and the GC must not reclaim a blob still referenced by an un-touched doc.
    #[test]
    fn ledger_round_trips_acls_refs_quota_and_survives_gc() {
        let ws = WorkspaceId::from_configured("alpha").unwrap();
        let a = b"shared file A"; // referenced by docA + docB
        let ha = BlobStore::compute_hash(a);
        let b = b"file B only in docA";
        let hb = BlobStore::compute_hash(b);

        let dir = tempdir().unwrap();
        let store = BlobStore::new(dir.path().to_path_buf());
        store.save_blob(&ws, &ha, a, "image/png", "u1").unwrap();
        store.save_blob(&ws, &hb, b, "text/plain", "u1").unwrap();
        store.sync_doc_refs(&ws, "docA", refs(&[ha.as_str(), hb.as_str()])).unwrap();
        store.sync_doc_refs(&ws, "docB", refs(&[ha.as_str()])).unwrap();
        let expected_size = store.get_workspace_size(&ws);

        let ledger = store.ledger_for_workspace(&ws);
        assert_eq!(ledger.acls.len(), 2);
        assert_eq!(ledger.blobs.len(), 2);
        assert_eq!(ledger.doc_refs.len(), 2);

        // Recycled machine: fresh volume, restore the ledger.
        let dir2 = tempdir().unwrap();
        let restored = BlobStore::new(dir2.path().to_path_buf());
        restored.install_ledger(&ws, ledger).unwrap();

        // Reads + quota survive (mime/size round-trip at full fidelity).
        assert!(restored.exists(&ws, &ha));
        assert!(restored.exists(&ws, &hb));
        assert_eq!(restored.get_workspace_size(&ws), expected_size);
        assert_eq!(restored.get_metadata(&ws, &ha).unwrap().mime_type, "image/png");

        // A sweep right after recovery must reclaim nothing (full ref graph).
        assert_eq!(restored.sweep_unreferenced(), 0);
        assert!(restored.exists(&ws, &ha));

        // Acceptance: dropping docA must NOT reclaim `ha` (docB still refs it),
        // but `hb` (docA-only) is correctly released.
        restored.release_doc_refs(&ws, "docA").unwrap();
        assert!(restored.exists(&ws, &ha), "shared blob still referenced by docB");
        assert!(!restored.exists(&ws, &hb), "docA-only blob correctly reclaimed");
        assert_eq!(restored.get_workspace_size(&ws), a.len() as u64);
    }

    // The disaster fallback (no ledger): rebuild a doc's bookkeeping directly
    // from its hashes + HEAD sizes/mimes. Release-free; quota + reads correct.
    #[test]
    fn reconstruct_doc_blobs_seeds_refs_acls_and_quota() {
        let dir = tempdir().unwrap();
        let store = BlobStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::from_configured("beta").unwrap();
        let h1 = "a".repeat(64);
        let h2 = "b".repeat(64);

        store
            .reconstruct_doc_blobs(
                &ws,
                "doc1",
                vec![
                    (h1.clone(), 100, "image/png".to_string()),
                    (h2.clone(), 200, "application/pdf".to_string()),
                ],
            )
            .unwrap();

        assert!(store.exists(&ws, &h1));
        assert!(store.exists(&ws, &h2));
        assert_eq!(store.get_workspace_size(&ws), 300);
        assert_eq!(store.get_metadata(&ws, &h1).unwrap().mime_type, "image/png");
        // Release-free: the freshly-seeded refs keep both blobs through a sweep.
        assert_eq!(store.sweep_unreferenced(), 0);
    }

    // ---- DSK-64: pending reclaims are saved ----

    /// Backdate every pending reclaim past a 1 s grace. (A CI machine may have
    /// been up for less than a long grace, so tests keep it short.)
    fn age_pending(store: &BlobStore) {
        let past = Instant::now()
            .checked_sub(std::time::Duration::from_secs(2))
            .expect("the clock reaches back 2 s");
        for t in store.orphaned_at.write().unwrap().values_mut() {
            *t = past;
        }
        for t in store.orphaned_objects_at.write().unwrap().values_mut() {
            *t = past;
        }
    }

    /// A filesystem store with a 1 s grace, holding one released blob whose
    /// reclaim is pending. Returns its hash.
    fn store_with_a_pending_reclaim(dir: &std::path::Path) -> (BlobStore, String) {
        let store = BlobStore::new(dir.to_path_buf());
        store.set_gc_grace_secs(1);
        let ws = WorkspaceId::single_tenant();
        let data = b"pending reclaim";
        let hash = BlobStore::compute_hash(data);
        store.save_blob(&ws, &hash, data, "image/png", "u").unwrap();
        store.sync_doc_refs(&ws, "doc", refs(&[&hash])).unwrap();
        age_past_grace(&store, &hash, 1);
        store.sync_doc_refs(&ws, "doc", HashSet::new()).unwrap();
        assert_eq!(store.pending_reclaim_count(), 1, "its reclaim waits out the grace");
        (store, hash)
    }

    #[test]
    fn a_pending_reclaim_is_restored_and_waits_a_full_grace() {
        let dir = tempdir().unwrap();
        let (store, hash) = store_with_a_pending_reclaim(dir.path());
        age_pending(&store);
        drop(store);

        let store = BlobStore::new(dir.path().to_path_buf());
        store.set_gc_grace_secs(1);
        assert_eq!(store.pending_reclaim_count(), 1, "restored");
        assert_eq!(store.reclaim_expired_orphans(), 0, "a restored reclaim waits a full grace");
        assert_eq!(store.get_blob_count(), 1);
        age_pending(&store);
        assert_eq!(store.reclaim_expired_orphans(), 1);
        assert!(store.get_metadata_unchecked(&hash).is_none(), "reclaimed");

        let store = BlobStore::new(dir.path().to_path_buf());
        assert_eq!(store.pending_reclaim_count(), 0, "a reclaim that happened is no longer saved");
    }

    #[test]
    fn a_regrant_cancels_a_saved_reclaim() {
        let dir = tempdir().unwrap();
        let (store, hash) = store_with_a_pending_reclaim(dir.path());
        store
            .save_blob(&WorkspaceId::single_tenant(), &hash, b"pending reclaim", "image/png", "u")
            .unwrap();
        drop(store);

        let store = BlobStore::new(dir.path().to_path_buf());
        assert_eq!(store.pending_reclaim_count(), 0, "the cancelled reclaim isn't restored");
    }

    #[test]
    fn a_restored_reclaim_still_yields_to_a_grant() {
        let dir = tempdir().unwrap();
        let (store, hash) = store_with_a_pending_reclaim(dir.path());
        // Granted again behind the reclaim's back: the ACL sidecar alone.
        store.acls.write().unwrap().insert((WorkspaceId::single_tenant(), hash.clone()));
        store.save_acls().unwrap();
        drop(store);

        let store = BlobStore::new(dir.path().to_path_buf());
        store.set_gc_grace_secs(1);
        age_pending(&store);
        assert_eq!(store.reclaim_expired_orphans(), 0, "the reclaim re-checks the ACL");
        assert!(store.exists(&WorkspaceId::single_tenant(), &hash));
    }

    /// An object-mode store with a 1 s grace, holding one released workspace
    /// object whose delete is pending. Returns its workspace and hash.
    fn s3_store_with_a_pending_delete(dir: &std::path::Path) -> (BlobStore, DeleteRx, WorkspaceId, String) {
        let (store, rx) = s3_mode_store(dir);
        store.set_gc_grace_secs(1);
        let ws = WorkspaceId::from_configured("alpha").unwrap();
        let hash = "d".repeat(64);
        store.record_finalized_blob(&ws, &hash, 10, "image/png", "u").unwrap();
        store.sync_doc_refs(&ws, "doc", refs(&[&hash])).unwrap();
        age_past_grace(&store, &hash, 1);
        store.sync_doc_refs(&ws, "doc", HashSet::new()).unwrap();
        assert_eq!(store.pending_reclaim_count(), 1, "its delete waits out the grace");
        (store, rx, ws, hash)
    }

    #[test]
    fn s3_a_pending_delete_is_restored_and_waits_a_full_grace() {
        let dir = tempdir().unwrap();
        let (store, _rx, ws, hash) = s3_store_with_a_pending_delete(dir.path());
        drop(store);

        let (store, mut rx) = s3_mode_store(dir.path());
        store.set_gc_grace_secs(1);
        assert_eq!(store.reclaim_expired_orphans(), 0, "a restored delete waits a full grace");
        assert!(drain(&mut rx).is_empty());
        age_pending(&store);
        assert_eq!(store.reclaim_expired_orphans(), 1);
        assert_eq!(drain(&mut rx), vec![(ws, hash)], "the delete pending at the restart happens");
    }

    #[test]
    fn s3_a_refinalize_cancels_a_saved_delete() {
        let dir = tempdir().unwrap();
        let (store, _rx, ws, hash) = s3_store_with_a_pending_delete(dir.path());
        store.record_finalized_blob(&ws, &hash, 10, "image/png", "u").unwrap();
        drop(store);

        let (store, _rx) = s3_mode_store(dir.path());
        assert_eq!(store.pending_reclaim_count(), 0, "the cancelled delete isn't restored");
    }

    #[test]
    fn the_ledger_carries_pending_deletes_and_reads_one_from_before_them() {
        let dir = tempdir().unwrap();
        let (store, _rx, ws, hash) = s3_store_with_a_pending_delete(dir.path());
        let ledger = store.ledger_for_workspace(&ws);
        assert_eq!(ledger.pending_deletes, vec![hash.clone()]);
        assert!(
            store.ledger_for_workspace(&WorkspaceId::from_configured("beta").unwrap()).pending_deletes.is_empty(),
            "only the workspace's own"
        );
        let json = serde_json::to_value(&ledger).unwrap();
        assert_eq!(json["pendingDeletes"], serde_json::json!([hash]));

        // A recycled machine restores the delete, a full grace from now.
        let fresh = tempdir().unwrap();
        let (restored, mut rx) = s3_mode_store(fresh.path());
        restored.set_gc_grace_secs(1);
        restored.install_ledger(&ws, serde_json::from_value(json.clone()).unwrap()).unwrap();
        assert_eq!(restored.reclaim_expired_orphans(), 0);
        age_pending(&restored);
        assert_eq!(restored.reclaim_expired_orphans(), 1);
        assert_eq!(drain(&mut rx), vec![(ws.clone(), hash.clone())]);

        // One the same ledger also grants was released mid-read: never deleted.
        let mut torn = json.clone();
        torn["acls"] = serde_json::json!([hash]);
        let fresh = tempdir().unwrap();
        let (restored, _rx) = s3_mode_store(fresh.path());
        restored.install_ledger(&ws, serde_json::from_value(torn).unwrap()).unwrap();
        assert_eq!(restored.pending_reclaim_count(), 0);

        // A ledger from before DSK-64 has none.
        let mut older = json;
        older.as_object_mut().unwrap().remove("pendingDeletes");
        let older: WorkspaceBlobLedger = serde_json::from_value(older).unwrap();
        assert!(older.pending_deletes.is_empty());
    }

    // ---- DSK-64: the scan for stranded files ----

    /// Two hours, in ms: older than the scan's cutoff.
    const OLD_MS: u64 = 2 * 3600 * 1000;

    fn now_ms() -> u64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64
    }

    /// The scan's cutoff: an hour ago.
    fn cutoff() -> u64 {
        now_ms() - 3600 * 1000
    }

    /// Store `data` in `ws`, then lose its ACL behind cleanup's back, as a
    /// reclaim lost at a restart did, recorded `age_ms` ago. Returns its hash.
    fn stranded_blob(store: &BlobStore, ws: &WorkspaceId, data: &[u8], age_ms: u64) -> String {
        let hash = BlobStore::compute_hash(data);
        store.save_blob(ws, &hash, data, "image/png", "u").unwrap();
        store.acls.write().unwrap().remove(&(ws.clone(), hash.clone()));
        store.index.write().unwrap().get_mut(&hash).unwrap().created_at -= age_ms;
        hash
    }

    #[test]
    fn the_scan_counts_a_stored_blob_only_when_nothing_holds_it() {
        let dir = tempdir().unwrap();
        let store = BlobStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        let other = WorkspaceId::from_configured("other").unwrap();

        let granted = BlobStore::compute_hash(b"granted");
        store.save_blob(&ws, &granted, b"granted", "image/png", "u").unwrap();
        store.index.write().unwrap().get_mut(&granted).unwrap().created_at -= OLD_MS;
        let stranded = stranded_blob(&store, &ws, b"stranded", OLD_MS);
        let _fresh = stranded_blob(&store, &ws, b"fresh", 0);
        let in_a_doc = stranded_blob(&store, &ws, b"in a doc", OLD_MS);
        store.seed_doc_refs(&ws, "doc", refs(&[&in_a_doc])).unwrap();
        // Filesystem bytes are shared: any workspace's reference holds them.
        let in_another_ws = stranded_blob(&store, &ws, b"in another workspace", OLD_MS);
        store.seed_doc_refs(&other, "doc", refs(&[&in_another_ws])).unwrap();
        let in_a_version = stranded_blob(&store, &ws, b"in a version", OLD_MS);
        store
            .version_refs
            .write()
            .unwrap()
            .insert((ws.clone(), "doc".into()), HashMap::from([("v1".to_string(), refs(&[&in_a_version]))]));
        let in_a_copy = stranded_blob(&store, &ws, b"in a published copy", OLD_MS);
        store.published_refs.write().unwrap().insert((ws.clone(), "doc".into()), refs(&[&in_a_copy]));
        let pending = stranded_blob(&store, &ws, b"pending", OLD_MS);
        store.orphaned_at.write().unwrap().insert(pending, Instant::now());

        assert_eq!(store.stranded_blobs(cutoff()), vec![(stranded, 8)]);
    }

    #[test]
    fn the_scan_releases_a_stranded_blob_through_the_grace() {
        let dir = tempdir().unwrap();
        let store = BlobStore::new(dir.path().to_path_buf());
        store.set_gc_grace_secs(1);
        let ws = WorkspaceId::single_tenant();
        let hash = stranded_blob(&store, &ws, b"stranded", OLD_MS);
        assert!(store.release_stranded_blob(&hash).unwrap());
        assert!(store.get_metadata_unchecked(&hash).is_some(), "kept through the grace");
        assert!(!store.release_stranded_blob(&hash).unwrap(), "pending now, so not stranded");
        age_pending(&store);
        assert_eq!(store.reclaim_expired_orphans(), 1);
        assert!(store.get_metadata_unchecked(&hash).is_none(), "reclaimed");

        // A blob granted since the scan looked is left alone.
        let granted = BlobStore::compute_hash(b"granted");
        store.save_blob(&ws, &granted, b"granted", "image/png", "u").unwrap();
        assert!(!store.release_stranded_blob(&granted).unwrap());

        // With no grace configured, released at once, as cleanup would.
        store.set_gc_grace_secs(0);
        let at_once = stranded_blob(&store, &ws, b"no grace", OLD_MS);
        assert!(store.release_stranded_blob(&at_once).unwrap());
        assert!(store.get_metadata_unchecked(&at_once).is_none());
    }

    #[test]
    fn s3_the_scan_judges_a_workspaces_objects_by_that_workspace_alone() {
        let dir = tempdir().unwrap();
        let (store, mut rx) = s3_mode_store(dir.path());
        store.set_gc_grace_secs(1);
        let alpha = WorkspaceId::from_configured("alpha").unwrap();
        let beta = WorkspaceId::from_configured("beta").unwrap();
        let h = |c: char| c.to_string().repeat(64);
        let [granted, stranded, fresh, unknown_age, in_a_doc, in_betas_doc, betas_grant, pending, in_a_copy, in_a_version] =
            ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'a'].map(h);
        store.record_finalized_blob(&alpha, &granted, 1, "x", "u").unwrap();
        store.seed_doc_refs(&alpha, "doc", refs(&[&in_a_doc])).unwrap();
        store.seed_doc_refs(&beta, "doc", refs(&[&in_betas_doc])).unwrap();
        store.record_finalized_blob(&beta, &betas_grant, 1, "x", "u").unwrap();
        store
            .orphaned_objects_at
            .write()
            .unwrap()
            .insert((alpha.clone(), pending.clone()), Instant::now());
        store.published_refs.write().unwrap().insert((alpha.clone(), "doc".into()), refs(&[&in_a_copy]));
        store
            .version_refs
            .write()
            .unwrap()
            .insert((alpha.clone(), "doc".into()), HashMap::from([("v1".to_string(), refs(&[&in_a_version]))]));

        let now = now_ms();
        let old = Some(now - OLD_MS);
        let listed = vec![
            (granted.clone(), 1, old),
            (stranded.clone(), 2, old),
            (fresh, 3, Some(now)),
            (unknown_age, 4, None),
            (in_a_doc, 5, old),
            // Each workspace owns its object: another's reference or grant
            // doesn't hold this one.
            (in_betas_doc.clone(), 6, old),
            (betas_grant.clone(), 7, old),
            (pending, 8, old),
            (in_a_copy, 9, old),
            (in_a_version, 10, old),
        ];
        assert_eq!(
            store.stranded_objects(&alpha, &listed, cutoff()),
            vec![(stranded.clone(), 2), (in_betas_doc, 6), (betas_grant, 7)]
        );

        assert!(store.release_stranded_object(&alpha, &stranded).unwrap());
        assert!(drain(&mut rx).is_empty(), "deferred by the grace");
        assert!(
            store.ledger_for_workspace(&alpha).pending_deletes.contains(&stranded),
            "and carried in the ledger"
        );
        assert!(!store.release_stranded_object(&alpha, &granted).unwrap(), "granted: left alone");
        age_pending(&store);
        store.reclaim_expired_orphans();
        let deleted = drain(&mut rx);
        assert!(deleted.contains(&(alpha.clone(), stranded)));
        assert!(!deleted.contains(&(alpha, granted)));
    }

    /// A pending delete changes what the workspace's ledger carries, so each
    /// change asks the mirror to rewrite it: when the scan defers a delete
    /// (nothing else signals then) and when the grace settles one.
    #[test]
    fn s3_a_pending_delete_asks_for_the_ledger_to_be_rewritten() {
        let dir = tempdir().unwrap();
        let (mut store, mut rx) = s3_mode_store(dir.path());
        let (led_tx, mut led_rx) = tokio::sync::mpsc::unbounded_channel();
        store.set_ledger_mirror_sink(led_tx);
        store.set_gc_grace_secs(1);
        let ws = WorkspaceId::from_configured("alpha").unwrap();
        let hash = "e".repeat(64);
        let signalled = |rx: &mut tokio::sync::mpsc::UnboundedReceiver<WorkspaceId>| {
            let mut got = Vec::new();
            while let Ok(w) = rx.try_recv() {
                got.push(w);
            }
            got
        };

        assert!(store.release_stranded_object(&ws, &hash).unwrap());
        assert_eq!(signalled(&mut led_rx), vec![ws.clone()], "the scan's deferral");
        age_pending(&store);
        assert_eq!(store.reclaim_expired_orphans(), 1);
        assert_eq!(drain(&mut rx), vec![(ws.clone(), hash)]);
        assert_eq!(signalled(&mut led_rx), vec![ws], "the settled delete");
    }

    #[test]
    fn only_workspaces_with_bookkeeping_here_are_judged() {
        let dir = tempdir().unwrap();
        let (store, _rx) = s3_mode_store(dir.path());
        let alpha = WorkspaceId::from_configured("alpha").unwrap();
        let beta = WorkspaceId::from_configured("beta").unwrap();
        let gamma = WorkspaceId::from_configured("gamma").unwrap();
        store.record_finalized_blob(&alpha, &"a".repeat(64), 1, "x", "u").unwrap();
        store.seed_doc_refs(&beta, "doc", HashSet::new()).unwrap();
        // A pending delete alone isn't bookkeeping: gamma is cold here.
        store
            .orphaned_objects_at
            .write()
            .unwrap()
            .insert((gamma, "b".repeat(64)), Instant::now());
        assert_eq!(store.bookkept_workspaces(), vec![alpha, beta]);
    }

    /// Possession is the sender's own, in the workspace they sent the bytes
    /// to, for 24 hours from the latest send.
    #[test]
    fn possession_is_the_senders_in_their_workspace_for_a_day() {
        let dir = tempdir().unwrap();
        let store = BlobStore::new(dir.path().to_path_buf());
        let alpha = WorkspaceId::from_configured("alpha").unwrap();
        let beta = WorkspaceId::from_configured("beta").unwrap();
        let hash = "a".repeat(64);
        let sent = 1_000_000_000_000;
        store.record_possession_at(&alpha, "bob", &hash, sent);

        let held = |ws: &WorkspaceId, user: &str, hash: &str, now: u64| store.possession.holds(ws, user, hash, now);
        assert!(held(&alpha, "bob", &hash, sent));
        assert!(held(&alpha, "bob", &hash, sent + POSSESSION_TTL_MS - 1));
        assert!(!held(&alpha, "bob", &hash, sent + POSSESSION_TTL_MS), "a day on, it has lapsed");
        assert!(!held(&alpha, "carol", &hash, sent), "another member didn't send it");
        assert!(!held(&beta, "bob", &hash, sent), "nor did Bob, in another workspace");
        assert!(!held(&alpha, "bob", &"b".repeat(64), sent), "nor another file");

        // A later send renews it; an older one recorded after it doesn't undo that.
        store.record_possession_at(&alpha, "bob", &hash, sent + 1000);
        store.record_possession_at(&alpha, "bob", &hash, sent);
        assert!(held(&alpha, "bob", &hash, sent + POSSESSION_TTL_MS));
        assert!(!held(&alpha, "bob", &hash, sent + 1000 + POSSESSION_TTL_MS));

        // The live clock: a send just now holds, one a day old doesn't.
        store.record_possession(&alpha, "dave", &hash);
        assert!(store.holds_possession(&alpha, "dave", &hash));
        store.record_possession_at(&alpha, "erin", &hash, epoch_ms() - POSSESSION_TTL_MS - 1);
        assert!(!store.holds_possession(&alpha, "erin", &hash));
    }

    /// A caller who sends far more than any shared bound would hold loses only
    /// their own oldest sends in that workspace: another caller's stay there,
    /// and every send in another workspace stays, theirs included.
    #[test]
    fn a_flood_of_sends_evicts_only_the_senders_own_oldest() {
        let sends = RecentSends::with_limits(5, 12);
        let alpha = WorkspaceId::from_configured("alpha").unwrap();
        let beta = WorkspaceId::from_configured("beta").unwrap();
        let start = 1_000_000_000_000;
        sends.record(&alpha, "bob", "bob's picture", start);
        sends.record(&beta, "carol", "carol's picture", start);
        sends.record(&beta, "mallory", "mallory's picture", start);
        let flood = 1_000;
        for i in 0..flood {
            sends.record(&alpha, "mallory", &format!("m{i}"), start + 1 + i);
        }
        let now = start + flood + 1;
        assert!(sends.holds(&alpha, "bob", "bob's picture", now), "another caller's send in the flooded workspace stays");
        assert!(sends.holds(&beta, "carol", "carol's picture", now), "a send in another workspace stays");
        assert!(sends.holds(&beta, "mallory", "mallory's picture", now), "and so does her own there");
        assert_eq!(sends.held_by(&alpha, "mallory"), 5);
        assert!(!sends.holds(&alpha, "mallory", &format!("m{}", flood - 6), now), "her oldest went");
        for i in flood - 5..flood {
            assert!(sends.holds(&alpha, "mallory", &format!("m{i}"), now), "her newest stay");
        }
        assert_eq!(sends.len(), 8);
    }

    /// The bound itself: a caller keeps their newest 16,384 sends in a
    /// workspace.
    #[test]
    fn a_caller_keeps_their_newest_sends_up_to_the_bound() {
        let sends = RecentSends::default();
        let ws = WorkspaceId::single_tenant();
        let start = 1_000_000_000_000;
        let flood = SENDS_PER_HOLDER as u64 + 100;
        for i in 0..flood {
            sends.record(&ws, "mallory", &format!("{i:064}"), start + i);
        }
        let now = start + flood;
        assert_eq!(sends.held_by(&ws, "mallory"), 16_384);
        assert!(!sends.holds(&ws, "mallory", &format!("{:064}", 99), now), "her oldest went");
        assert!(sends.holds(&ws, "mallory", &format!("{:064}", 100), now));
        assert!(sends.holds(&ws, "mallory", &format!("{:064}", flood - 1), now), "her newest stays");
    }

    /// An import writes a page after sending its files, so a caller's bound
    /// must keep every file one prose write can name: the write holds at most
    /// `MAX_PROSE_CONTENT_BYTES`, and a reference takes at least `blob://` and
    /// 64 hex digits.
    #[test]
    fn a_callers_bound_keeps_every_file_one_prose_write_names() {
        let reference = "blob://".len() + 64;
        assert!(SENDS_PER_HOLDER >= crate::mcp::tools::MAX_PROSE_CONTENT_BYTES / reference);
    }

    /// Past the ceiling, the oldest send of whoever holds the most goes.
    #[test]
    fn the_ceiling_evicts_whoever_holds_the_most_first() {
        let sends = RecentSends::with_limits(5, 12);
        let alpha = WorkspaceId::from_configured("alpha").unwrap();
        let beta = WorkspaceId::from_configured("beta").unwrap();
        let at = |n: u64| 1_000_000_000_000 + n;
        sends.record(&alpha, "bob", "b0", at(0));
        sends.record(&alpha, "bob", "b1", at(1));
        for i in 0..5 {
            sends.record(&alpha, "mallory", &format!("ma{i}"), at(10 + i));
        }
        for i in 0..4 {
            sends.record(&beta, "mallory", &format!("mb{i}"), at(20 + i));
        }
        sends.record(&alpha, "carol", "c0", at(30));
        assert_eq!(sends.len(), 12, "at the ceiling, nothing has gone");
        sends.record(&beta, "dave", "d0", at(31));
        assert_eq!(sends.len(), 12);
        assert_eq!(sends.held_by(&alpha, "mallory"), 4, "the largest holder gave one up");
        assert!(!sends.holds(&alpha, "mallory", "ma0", at(32)), "her oldest");
        assert!(sends.holds(&alpha, "mallory", "ma4", at(32)));
        assert_eq!(sends.held_by(&beta, "mallory"), 4);
        for (ws, user, hash) in [(&alpha, "bob", "b0"), (&alpha, "bob", "b1"), (&alpha, "carol", "c0"), (&beta, "dave", "d0")] {
            assert!(sends.holds(ws, user, hash, at(32)), "{user} keeps {hash}");
        }
    }

    /// Of holders who hold as many, the one whose oldest send is the oldest
    /// gives it up; map order never decides.
    #[test]
    fn at_the_ceiling_the_oldest_of_the_largest_holders_goes() {
        let sends = RecentSends::with_limits(5, 100);
        let ws = WorkspaceId::single_tenant();
        let at = |n: u64| 1_000_000_000_000 + n;
        for n in 0..100 {
            sends.record(&ws, &format!("u{n}"), "only", at(n));
        }
        sends.record(&ws, "u100", "only", at(100));
        assert_eq!(sends.len(), 100);
        assert!(!sends.holds(&ws, "u0", "only", at(101)), "the oldest of a hundred equal holders");
        for n in 1..=100 {
            assert!(sends.holds(&ws, &format!("u{n}"), "only", at(101)), "u{n} keeps its send");
        }
    }

    /// The send being recorded stays even when it is the oldest there is, or
    /// its caller's only one.
    #[test]
    fn the_send_being_recorded_is_never_the_one_that_goes() {
        let sends = RecentSends::with_limits(5, 3);
        let ws = WorkspaceId::single_tenant();
        let at = |n: u64| 1_000_000_000_000 + n;
        for (n, user) in ["ann", "ben", "cal"].into_iter().enumerate() {
            sends.record(&ws, user, "only", at(10 + n as u64));
        }
        // Recorded late, with an older time than any other send.
        sends.record(&ws, "dee", "only", at(1));
        assert!(sends.holds(&ws, "dee", "only", at(20)), "the send being recorded");
        assert!(!sends.holds(&ws, "ann", "only", at(20)), "the oldest of the others went instead");
        assert!(sends.holds(&ws, "ben", "only", at(20)));
        assert!(sends.holds(&ws, "cal", "only", at(20)));
        // The largest holder gives up its oldest, never the send it is recording.
        sends.record(&ws, "ben", "second", at(0));
        assert!(sends.holds(&ws, "ben", "second", at(20)), "recorded, though older than ben's other send");
        assert!(!sends.holds(&ws, "ben", "only", at(20)));
        assert_eq!(sends.len(), 3);
    }

    /// A holder that filled up and then lapsed gives its room back, and so
    /// does the map of holders.
    #[test]
    fn a_holder_that_lapses_gives_its_room_back() {
        // At the ceiling once everything is recorded, so only the last send goes over it.
        let sends = RecentSends::with_limits(2_000, 1_501);
        let ws = WorkspaceId::single_tenant();
        let start = 1_000_000_000_000;
        for i in 0..1_000 {
            sends.record(&ws, "mallory", &format!("m{i}"), start);
        }
        for n in 0..500 {
            sends.record(&ws, &format!("u{n}"), "only", start);
        }
        sends.record(&ws, "mallory", "fresh", start + POSSESSION_TTL_MS - 5);
        assert!(sends.room(&ws, "mallory").0 >= 1_000);
        assert!(sends.room(&ws, "mallory").1 >= 500);
        // Over the ceiling a day later: everything but the fresh send lapsed.
        sends.record(&ws, "bob", "later", start + POSSESSION_TTL_MS);
        assert_eq!(sends.held_by(&ws, "mallory"), 1);
        assert_eq!(sends.len(), 2);
        let (held, holders) = sends.room(&ws, "mallory");
        assert!(held < 16, "mallory's map keeps room for {held}");
        assert!(holders < 16, "the map of holders keeps room for {holders}");
    }

    /// Lapsed sends are looked for at most once a minute; in between, the
    /// largest holder gives up its oldest live send instead.
    #[test]
    fn lapsed_sends_are_looked_for_at_most_once_a_minute() {
        let sends = RecentSends::with_limits(5, 4);
        let ws = WorkspaceId::single_tenant();
        let start = 1_000_000_000_000;
        let lapse = start + POSSESSION_TTL_MS;
        sends.record(&ws, "ann", "a1", start);
        sends.record(&ws, "ben", "b1", start + 1);
        sends.record(&ws, "mal", "m1", lapse - 100);
        sends.record(&ws, "mal", "m2", lapse - 99);
        assert_eq!(sends.len(), 4);
        // ann's send has lapsed: the first look drops it.
        sends.record(&ws, "cal", "c1", lapse);
        assert_eq!(sends.held_by(&ws, "ann"), 0);
        assert_eq!(sends.held_by(&ws, "ben"), 1);
        // Half a minute on, ben's send has lapsed too, but it is too soon to
        // look again: mal, who holds the most, gives up m1.
        sends.record(&ws, "mal", "m3", lapse + 30_000);
        assert_eq!(sends.held_by(&ws, "ben"), 1, "not looked for again within the minute");
        assert!(!sends.holds(&ws, "mal", "m1", lapse + 30_000));
        assert!(sends.holds(&ws, "mal", "m2", lapse + 30_000));
        // A minute after the first look, ben's lapsed send goes and mal keeps both.
        sends.record(&ws, "dee", "d1", lapse + 60_000);
        assert_eq!(sends.held_by(&ws, "ben"), 0);
        assert_eq!(sends.held_by(&ws, "mal"), 2);
        assert_eq!(sends.len(), 4);
    }

    /// Past the ceiling, lapsed sends go before anyone's live ones.
    #[test]
    fn the_ceiling_drops_lapsed_sends_first() {
        let sends = RecentSends::with_limits(5, 6);
        let ws = WorkspaceId::single_tenant();
        let start = 1_000_000_000_000;
        sends.record(&ws, "bob", "lapsing", start);
        for i in 0..5 {
            sends.record(&ws, "mallory", &format!("m{i}"), start + POSSESSION_TTL_MS - 10 + i);
        }
        let now = start + POSSESSION_TTL_MS;
        sends.record(&ws, "carol", "c0", now);
        assert_eq!(sends.len(), 6);
        assert_eq!(sends.held_by(&ws, "bob"), 0, "the lapsed send went");
        assert_eq!(sends.held_by(&ws, "mallory"), 5, "and nobody's live one");
        assert!(sends.holds(&ws, "carol", "c0", now));
    }
}
