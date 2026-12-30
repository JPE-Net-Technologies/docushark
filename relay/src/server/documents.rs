//! Relay document storage and management
//!
//! Provides file-based storage for relay documents that are shared across clients.
//! Documents are stored as JSON files in the app data directory.

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};
use tokio::sync::mpsc::UnboundedSender;
use tokio::sync::oneshot;

use super::blob_backend::DocObjectStore;
use super::protocol::{DocId, ObjectStem, WorkspaceId};
use super::publish::{parse_published_file, PublishedEntry, PublishedRegistry};
use super::style_profiles::{
    parse_style_profiles_file, SetStyleProfilesOutcome, StyleProfileDef, StyleProfilesFile,
    StyleProfilesRegistry,
};

/// Crash-safe file write (JP-424): write to a sibling temp file in the same
/// directory (same filesystem — required for an atomic `rename`), fsync, then
/// rename over the destination. A crash mid-write leaves only a stray temp
/// file, never a torn destination — load paths that treat a malformed file as
/// empty (e.g. the collections registry) can't be tripped by a partial write.
/// The temp suffix is unique per process+call because writers of the *same*
/// path (doc saves) are not serialized by any per-doc lock. The directory isn't
/// synced, so after a crash the rename may not have reached the disk: the file
/// is then as it was before the write, or absent if it is new, as after a plain
/// write. A caller that can't accept that syncs the directory itself, as the
/// record of a workspace's closure does.
pub(crate) fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    stage_atomic(path, bytes)?.commit()
}

/// A file written and synced beside its destination, [`write_atomic`]'s
/// first step: [`Self::commit`] renames it into place, and dropping it
/// uncommitted removes it. A caller writes the bytes before taking a lock, and
/// renames them into place holding it.
pub(crate) struct Staged {
    tmp: PathBuf,
    path: PathBuf,
    committed: bool,
}

impl Staged {
    /// Rename the file into place.
    pub(crate) fn commit(mut self) -> std::io::Result<()> {
        std::fs::rename(&self.tmp, &self.path)?;
        self.committed = true;
        Ok(())
    }
}

impl Drop for Staged {
    fn drop(&mut self) {
        if !self.committed {
            let _ = std::fs::remove_file(&self.tmp);
        }
    }
}

/// Write `bytes` beside `path` and sync them, for [`Staged::commit`] to put in
/// place ([`write_atomic`]).
pub(crate) fn stage_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<Staged> {
    use std::io::Write;
    static TMP_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let dir = match path.parent() {
        Some(p) if !p.as_os_str().is_empty() => p.to_path_buf(),
        _ => PathBuf::from("."),
    };
    let file_name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "file".to_string());
    let tmp = dir.join(format!(
        ".{}.tmp-{}-{}",
        file_name,
        std::process::id(),
        TMP_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    ));
    // Removed again if a step fails: it's dropped uncommitted.
    let staged = Staged { tmp, path: path.to_path_buf(), committed: false };
    let mut f = std::fs::File::create(&staged.tmp)?;
    f.write_all(bytes)?;
    f.sync_all()?;
    Ok(staged)
}

/// A document-mirror operation enqueued for the background R2 worker (JP-200).
/// Writes stay synchronous against the local volume; the worker re-reads the
/// just-written file at processing time and mirrors it to R2. A single FIFO
/// worker preserves order across ops.
pub enum MirrorOp {
    /// Upload a doc object — `ext` is `"json"` or `"ydoc"`. The worker re-reads
    /// the local file; a missing file is skipped (a trailing `Delete` cleans R2).
    Put {
        ws: WorkspaceId,
        doc_id: DocId,
        ext: &'static str,
    },
    /// Upload a workspace's `index.json` (best-effort listing restore).
    PutIndex { ws: WorkspaceId },
    /// Upload a workspace's `collections.json` (collection definitions registry).
    PutCollections { ws: WorkspaceId },
    /// Upload a workspace's `style-profiles.json` (style profile registry).
    PutStyleProfiles { ws: WorkspaceId },
    /// Upload a workspace's `deleted-ids.json` tombstone registry (JP-375) so a
    /// cold machine knows which ids are dead and won't resurrect them from R2.
    PutDeleted { ws: WorkspaceId },
    /// Delete a doc's objects (`json` + `ydoc`) from R2.
    Delete { ws: WorkspaceId, doc_id: DocId },
    /// Make R2's sidecar this machine's: upload the local one, or delete R2's
    /// when there is none here. For a twin in another Unicode form, whose
    /// stored sidecar may be a deleted document's (DSK-324). Decided when the
    /// worker runs, so a sidecar written after it was queued is uploaded.
    SyncSidecar { ws: WorkspaceId, doc_id: DocId },
    /// Drain marker: the worker acks once every prior op has been processed.
    Flush(oneshot::Sender<()>),
}

impl MirrorOp {
    /// The workspace the op writes to; none for a flush.
    pub fn workspace(&self) -> Option<&WorkspaceId> {
        match self {
            MirrorOp::Put { ws, .. }
            | MirrorOp::PutIndex { ws }
            | MirrorOp::PutCollections { ws }
            | MirrorOp::PutStyleProfiles { ws }
            | MirrorOp::PutDeleted { ws }
            | MirrorOp::Delete { ws, .. }
            | MirrorOp::SyncSidecar { ws, .. } => Some(ws),
            MirrorOp::Flush(_) => None,
        }
    }
}

/// Document share entry for tracking who has access
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentShare {
    pub user_id: String,
    pub user_name: String,
    pub permission: String, // "view" or "edit"
    pub shared_at: u64,
}

/// What [`DocumentStore::retain_workspace_shares`] changed, or in a dry run
/// would change (DSK-17).
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct RetainReport {
    pub documents: Vec<DocId>,
    pub grants_dropped: usize,
    pub names_cleared: usize,
}

/// A change of grants across a workspace's documents that couldn't write
/// some of them. It goes on past a failed write, so `done` is all it could
/// change (for the caller to act on: the documents' readers re-checked), and
/// a retry has only the rest left.
#[derive(Debug)]
pub struct PartlyDone<T> {
    pub done: T,
    /// The first write's error.
    pub error: String,
}

impl<T> PartlyDone<T> {
    /// `Ok(done)` when no write failed.
    fn of(done: T, error: Option<String>) -> Result<T, Self> {
        match error {
            None => Ok(done),
            Some(error) => Err(Self { done, error }),
        }
    }
}

/// Whether a name field holds an account id rather than a name (DSK-17). An
/// editor with no display name wrote the account id it was given: the
/// document's own owner or last-modifier id, or a UUID, the shape the identity
/// provider gives account ids.
fn holds_account_id(name: &str, owner_id: Option<&str>, modified_by: Option<&str>) -> bool {
    !name.is_empty() && (Some(name) == owner_id || Some(name) == modified_by || is_uuid(name))
}

/// `8-4-4-4-12` hex digits.
fn is_uuid(s: &str) -> bool {
    s.len() == 36
        && s.bytes().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => b == b'-',
            _ => b.is_ascii_hexdigit(),
        })
}

/// A collection **definition** — name/colour/order for one collection in a
/// workspace. Definitions are client-authoritative (the editor owns them) and
/// stored per-workspace in `collections.json` so docushark-web can render a
/// collection's title/colour. Membership (which documents are in a collection)
/// is NOT here — it lives on each document's `collection_id`
/// ([`DocumentMetadata`]). Flat by design: no nesting, no parent links.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CollectionDef {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    pub order: i64,
}

/// In-memory per-workspace collections registry: the defs plus a monotonic
/// version bumped on every accepted write (JP-424). The version backs the
/// optimistic-concurrency check on `PUT /api/collections`, closing the
/// lost-update window between two clients' read-modify-write cycles.
#[derive(Debug, Clone, Default)]
pub struct CollectionsRegistry {
    pub version: u64,
    pub defs: Vec<CollectionDef>,
}

/// On-disk shape of `collections.json` (JP-424): a version wrapper around the
/// defs. Legacy files are a bare `[CollectionDef]` array — the loader accepts
/// both (bare array ⇒ version 0) and the next accepted write rewrites the file
/// in wrapper form.
#[derive(Debug, Serialize, Deserialize)]
struct CollectionsFile {
    version: u64,
    collections: Vec<CollectionDef>,
}

/// Parse `collections.json` content in either shape: the JP-424 version
/// wrapper, or the legacy bare `[CollectionDef]` array (⇒ version 0). `None`
/// when neither shape parses.
fn parse_collections_file(data: &str) -> Option<CollectionsRegistry> {
    if let Ok(file) = serde_json::from_str::<CollectionsFile>(data) {
        return Some(CollectionsRegistry { version: file.version, defs: file.collections });
    }
    let defs = serde_json::from_str::<Vec<CollectionDef>>(data).ok()?;
    Some(CollectionsRegistry { version: 0, defs })
}

/// Result of a collections-registry write attempt (JP-424) — mirrors the
/// document-save `SaveOutcome` split so the handler can map a conflict to the
/// same 409 wire shape.
#[derive(Debug)]
pub enum SetCollectionsOutcome {
    /// The write landed; `version` is the new registry version.
    Updated { version: u64 },
    /// `expectedVersion` didn't match — nothing was written. Carries the
    /// current state so the client can rebase without another GET.
    VersionConflict { current_version: u64, current: Vec<CollectionDef> },
}

/// Registry caps enforced on `PUT /api/collections` (JP-424). Generous for
/// interactive use; they exist to bound the sidecar file, not to police UX.
pub const MAX_COLLECTIONS_PER_WORKSPACE: usize = 200;
pub const MAX_COLLECTION_NAME_LEN: usize = 120;
pub const MAX_COLLECTION_ID_LEN: usize = 64;
pub const MAX_COLLECTION_COLOR_LEN: usize = 32;

/// Validate + heal an incoming definition set (JP-424): duplicate ids are
/// deduped keep-first (a heal for client bugs, not a user error), and a colour
/// that isn't one is left out: a list is sent whole, so refusing it would keep
/// everyone's later changes out too. Structural
/// violations — empty/oversized fields or an oversized set — are rejected with
/// a technical message the handler surfaces as a 400.
pub fn sanitize_collection_defs(defs: Vec<CollectionDef>) -> Result<Vec<CollectionDef>, String> {
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(defs.len());
    for mut def in defs {
        if !seen.insert(def.id.clone()) {
            continue;
        }
        if def.id.is_empty() || def.id.len() > MAX_COLLECTION_ID_LEN {
            return Err(format!(
                "collection id must be 1..={} bytes",
                MAX_COLLECTION_ID_LEN
            ));
        }
        if def.name.trim().is_empty() || def.name.chars().count() > MAX_COLLECTION_NAME_LEN {
            return Err(format!(
                "collection name must be non-empty and at most {} characters",
                MAX_COLLECTION_NAME_LEN
            ));
        }
        if def.color.as_ref().is_some_and(|c| c.len() > MAX_COLLECTION_COLOR_LEN) {
            return Err(format!(
                "collection color exceeds {} bytes",
                MAX_COLLECTION_COLOR_LEN
            ));
        }
        def.color = def.color.filter(|color| is_plain_color(color));
        out.push(def);
    }
    if out.len() > MAX_COLLECTIONS_PER_WORKSPACE {
        return Err(format!(
            "workspace exceeds {} collections",
            MAX_COLLECTIONS_PER_WORKSPACE
        ));
    }
    Ok(out)
}

/// Whether `color` is a colour and can be nothing else: `#` with 3, 4, 6 or 8 hex
/// digits, or a CSS colour's name. Clients put it into a style as it stands.
fn is_plain_color(color: &str) -> bool {
    match color.strip_prefix('#') {
        Some(hex) => matches!(hex.len(), 3 | 4 | 6 | 8) && hex.bytes().all(|b| b.is_ascii_hexdigit()),
        None => !color.is_empty() && color.bytes().all(|b| b.is_ascii_alphabetic()),
    }
}

/// Lightweight metadata for document listing
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentMetadata {
    pub id: DocId,
    pub name: String,
    /// Total pages across BOTH collections — canvas (`pageOrder`) + prose
    /// (`richTextPages.pageOrder`). Was canvas-only, which made the MCP doc
    /// list read as if prose pages had vanished (JP-349). Derived in
    /// `metadata_from_body`; the canvas/prose split is recoverable as
    /// `page_count - prose_page_count`.
    pub page_count: usize,
    /// Number of prose pages, so the MCP doc list can report a canvas/prose
    /// breakdown (JP-349). `None` on entries written before JP-349 — backfilled
    /// from the body in `load_workspace_index`. `#[serde(default)]` keeps a
    /// pre-JP-349 `index.json` loadable.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prose_page_count: Option<usize>,
    /// Byte length of the persisted doc JSON (`docs/<id>.json`), recorded at
    /// write time. Counts toward the workspace storage meter alongside blob
    /// bytes (JP-443). Lives in the mirrored `index.json`, so the number
    /// survives eviction and R2 restore. `None` on entries written before
    /// this field — backfilled from the local body in `load_workspace_index`;
    /// an evicted legacy entry stays `None` until its next save/restore.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size_bytes: Option<u64>,
    pub modified_at: u64,
    pub created_at: u64,

    // Relay document fields
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_relay_document: Option<bool>,
    /// Monotonically increasing server-side version used by REST
    /// `PUT /api/docs/:id` for optimistic concurrency. Bumped on every
    /// successful save. None for documents predating v2.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_version: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub locked_by: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub locked_by_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub locked_at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner_name: Option<String>,
    /// Membership in a single collection ("workspace inside your workspace").
    /// `None` means unassigned. Carried on the document body under `collectionId`
    /// and lifted here by `metadata_from_body`, so it rides the existing save +
    /// R2-mirror path and surfaces in the metadata-only listing without a
    /// separate membership store. Additive + optional → backward-compatible
    /// (absent in pre-collections `index.json` entries).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub collection_id: Option<String>,
    /// Free-form organizational tags (JP-388). Unlike `collection_id` these
    /// are document *content*, not scope-bound membership: they carry on the
    /// body under `tags` and are lifted here by `metadata_from_body` so the
    /// browser can filter/search without fetching bodies. `None` covers both
    /// "untagged" and pre-tags entries (additive + optional →
    /// backward-compatible `index.json`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tags: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shared_with: Option<Vec<DocumentShare>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_modified_by: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_modified_by_name: Option<String>,
}

/// One recovery point for a document (JP-180). A copy of the binary `Y.Doc`
/// sidecar taken just before a suspicious N→0 zeroing snapshot, so a single
/// bad client can't permanently zero a document. Surfaced over the REST
/// recovery routes and (eventually) the web interface.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryPoint {
    /// Opaque id addressing this point — the sidecar filename stem
    /// (`<createdAtMs>-v<serverVersion>`).
    pub id: String,
    /// Wall-clock millis when the recovery point was captured.
    pub created_at: u64,
    /// The document `serverVersion` carried by the backed-up state.
    pub server_version: u64,
    /// Size of the backed-up sidecar on disk.
    pub size_bytes: u64,
}

/// Default recovery-ring depth per document. Points are captured periodically
/// while a doc is actively edited, at session end, and by the poison guard
/// (JP-180/JP-185); the ring keeps the newest N. Overridden per store via
/// [`DocumentStore::set_recovery_ring`] from `[sync] version_ring`.
const DEFAULT_RECOVERY_RING: usize = 20;

/// Extension of the empty marker file beside an on-demand recovery point
/// (`<stem>.ondemand` next to `<stem>.ydoc`), DSK-270. A marker rather than a
/// name change, so the point's name keeps the `<ms>-v<version>` shape every
/// build parses.
const ON_DEMAND_MARKER: &str = "ondemand";

/// What an ordinary capture did (DSK-309).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CaptureOutcome {
    /// A new version was written.
    Written,
    /// The newest version already held the state and was an on-demand one: it
    /// is now an ordinary version.
    Kept,
    /// Nothing to do: no sidecar, or the newest ordinary version already
    /// holds the state.
    Unchanged,
}

/// Remove a recovery point and its on-demand marker, if any. Best-effort.
fn remove_point(ydoc: &std::path::Path) {
    let _ = std::fs::remove_file(ydoc);
    let _ = std::fs::remove_file(ydoc.with_extension(ON_DEMAND_MARKER));
}

/// A recovery point's id: its file stem (`<ms>-v<version>`).
fn point_id(ydoc: &std::path::Path) -> Option<String> {
    ydoc.file_stem().and_then(|s| s.to_str()).map(str::to_string)
}

/// Told whenever a document's kept versions change (DSK-271), so blob cleanup
/// can keep the images and files a kept version still refers to: restoring a
/// version must bring them back. Set on the store before it's shared, like
/// [`DocumentStore::set_mirror_sink`]; the blob store implements it.
pub trait VersionRingObserver: Send + Sync {
    /// A version was written: its id and its bytes.
    fn version_added(&self, ws: &WorkspaceId, doc_id: &DocId, point_id: &str, bytes: &[u8]);
    /// Versions were removed: pruned past the ring's depth, or replaced.
    fn versions_removed(&self, ws: &WorkspaceId, doc_id: &DocId, point_ids: &[String]);
    /// All of a document's versions are gone: the document was deleted, or its
    /// local files evicted.
    fn all_versions_removed(&self, ws: &WorkspaceId, doc_id: &DocId);
    /// A document's versions were copied to another document (a restore).
    fn versions_copied(&self, ws: &WorkspaceId, from: &DocId, to: &DocId);
}

/// The live state a server keeps of the documents in a store (its sync
/// registry), closed by a delete holding the document's save lock: no live
/// state of a deleted document outlives its delete, so a save waiting for the
/// lock, a restore over the id among them, finds none, and nothing of it is
/// served as a later document's. Set on the store before it's shared, like
/// [`DocumentStore::set_version_observer`].
pub trait LiveDocuments: Send + Sync {
    /// Drop the live state of `doc_id`, unsaved, once an opening of it under
    /// way has ended. Called holding the document's save lock, so it takes
    /// none.
    fn close(&self, ws: &WorkspaceId, doc_id: &DocId);
}

/// Default tombstone retention window (JP-375). A deleted id is fenced for this
/// long so a returning offline editor's stale state can't merge back into a
/// re-created/restored doc; after the window the record is pruned so
/// `deleted-ids.json` stays bounded. Override with `RELAY_TOMBSTONE_TTL_DAYS`.
const DEFAULT_TOMBSTONE_TTL_DAYS: u64 = 30;

/// One tombstone entry (JP-375): a document id that was deleted, with enough
/// context to fence stale rejoins and to prune the record once it ages out.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeletedRecord {
    /// Wall-clock millis when the id was tombstoned (prune key).
    pub deleted_at_ms: u64,
    /// The `serverVersion` the doc carried at deletion (diagnostic / future
    /// version-fence use).
    #[serde(default)]
    pub last_server_version: u64,
    /// The doc's owner at deletion. The deliberate resurrection override is
    /// gated on this (the doc's metadata is gone, so there's nothing else to
    /// authorize against): only the original owner — or a workspace admin —
    /// may lift the tombstone. `None` if the doc had no recorded owner.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_id: Option<String>,
}

/// Drop tombstone records older than `ttl_ms` relative to `now_ms`. Pure (no IO)
/// so the prune policy is unit-testable. Returns whether anything was removed.
fn prune_deleted_records(
    map: &mut std::collections::BTreeMap<String, DeletedRecord>,
    now_ms: u64,
    ttl_ms: u64,
) -> bool {
    let before = map.len();
    map.retain(|_, rec| now_ms.saturating_sub(rec.deleted_at_ms) < ttl_ms);
    map.len() != before
}

/// Whether a body read from storage may be the document `doc_id` names
/// (DSK-324): false only when it names another, byte for byte. One that names
/// none, or can't be parsed, passes: the install that follows reports it.
fn body_is_of(json: &[u8], doc_id: &DocId) -> bool {
    match serde_json::from_slice::<serde_json::Value>(json) {
        Ok(doc) => doc.get("id").and_then(|v| v.as_str()).is_none_or(|id| id == doc_id.as_str()),
        Err(_) => true,
    }
}

/// Outcome of a save attempt with optimistic-concurrency support.
/// IO and validation errors continue to surface via the `Result::Err`
/// channel; this enum carries only application-level outcomes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SaveOutcome {
    /// New document created with the given version (always 1).
    Created { version: u64 },
    /// Existing document updated to the given version.
    Updated { version: u64 },
    /// Caller's `expected_version` did not match the stored version.
    /// `current` is the server's view; clients should refetch + retry.
    VersionConflict { current: u64 },
    /// The id is tombstoned (JP-375): it was deleted and the write would
    /// resurrect it. Refused unless the caller first clears the tombstone via
    /// an explicit, permission-gated override (`clear_tombstone`).
    Tombstoned,
    /// The document doesn't exist and no new document may have its id
    /// (DSK-324): it fails [`DocId::may_be_created`], or another document,
    /// listed or recently deleted, would share its stored objects. Nothing was
    /// written.
    IdNotCreatable,
    /// The save would grow the workspace's storage (doc + blob bytes) past its
    /// quota (JP-443). Only a *growing* save is refused — shrinking/equal-size
    /// saves and deletes always pass, so a caller can dig out of an over-quota
    /// state by removing content.
    QuotaExceeded {
        /// Combined doc+blob bytes before this save.
        used: u64,
        /// The effective storage quota that refused the write.
        quota: u64,
        /// Serialized size of the incoming document.
        incoming: u64,
    },
    /// The serialized document exceeds the per-document size ceiling (JP-443).
    DocTooLarge { size: u64, max: u64 },
}

/// Caller-supplied storage-gate inputs for a document save (JP-443). `None`
/// fields disable that check. Built by the HTTP/MCP layers from the request's
/// effective limits; the store enforces raw numbers only and never learns
/// where they came from (claim vs config).
#[derive(Debug, Clone, Default)]
pub struct DocSaveGate {
    /// Effective workspace storage quota (doc + blob bytes).
    pub quota_bytes: Option<u64>,
    /// Workspace blob usage snapshot (the caller reads the blob store; this
    /// store only knows documents).
    pub blob_bytes: u64,
    /// Per-document byte ceiling for the serialized JSON body.
    pub max_doc_bytes: Option<u64>,
}

/// Wall-clock millis since the epoch (0 if the clock is before 1970).
pub(super) fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// JP-231 per-doc cache bookkeeping — **machine-local, never mirrored to R2**.
/// Tracks LRU recency, the local↔R2 mirror generation, on-disk size, and whether
/// the doc's files are currently resident on this volume. Kept in a map parallel
/// to `index` (which *is* mirrored) so eviction state never leaks into R2.
#[derive(Debug, Clone)]
struct CacheState {
    /// Last read/write touch (LRU key).
    last_access_ms: u64,
    /// Bumped after each local json write that enqueues a mirror `Put`.
    local_gen: u64,
    /// Set by the mirror worker after a confirmed json upload (monotonic).
    /// `mirrored_gen >= local_gen` ⇒ the latest local content is durable in R2.
    mirrored_gen: u64,
    /// On-disk footprint of this doc (json + ydoc + recovery), 0 once evicted.
    size_bytes: u64,
    /// `false` after eviction — files gone, index entry kept (restore-on-miss).
    present: bool,
}

/// A read-only view of one cache entry for the eviction sweep (JP-231).
#[derive(Debug, Clone)]
pub(crate) struct CacheEntrySnapshot {
    pub ws: WorkspaceId,
    pub doc_id: DocId,
    pub last_access_ms: u64,
    /// `mirrored_gen >= local_gen` — the local content is confirmed in R2.
    pub evictable_by_gen: bool,
    pub size_bytes: u64,
}

/// Pure victim selection for the eviction sweep (JP-231) — no IO, no registry,
/// unit-testable. Given the present-doc `entries`, the set of docs `resident` in
/// the sync registry, and the byte `max`/`low` watermarks: if the total footprint
/// is over `max`, return the coldest docs that are **confirmed mirrored and not
/// resident**, in eviction order, until the projected footprint drops to `low`
/// (or no more are evictable). Dirty-but-unmirrored and actively-synced docs are
/// never selected.
pub(crate) fn select_victims(
    entries: &[CacheEntrySnapshot],
    resident: &HashSet<(WorkspaceId, DocId)>,
    max_bytes: u64,
    low_bytes: u64,
) -> Vec<(WorkspaceId, DocId, u64)> {
    let total: u64 = entries.iter().map(|e| e.size_bytes).sum();
    if max_bytes == 0 || total <= max_bytes {
        return Vec::new();
    }
    let mut candidates: Vec<&CacheEntrySnapshot> = entries
        .iter()
        .filter(|e| e.evictable_by_gen && !resident.contains(&(e.ws.clone(), e.doc_id.clone())))
        .collect();
    // Coldest (smallest last_access) first.
    candidates.sort_by_key(|e| e.last_access_ms);
    let mut victims = Vec::new();
    let mut remaining = total;
    for e in candidates {
        if remaining <= low_bytes {
            break;
        }
        victims.push((e.ws.clone(), e.doc_id.clone(), e.size_bytes));
        remaining = remaining.saturating_sub(e.size_bytes);
    }
    victims
}

/// Relay document store with file-based persistence.
///
/// Per the storage-scoping follow-up to Phase 21.5, on-disk layout is
/// `<documents_dir>/workspaces/<ws>/{index.json, docs/<doc_id>.json}`.
/// The in-memory index mirrors that: outer key is the workspace, inner
/// map is the same per-doc metadata as before. Methods that don't yet
/// take a `WorkspaceId` would silently merge tenants and are no longer
/// part of the public API.
pub struct DocumentStore {
    /// Root for relay-owned doc state — contains `workspaces/<ws>/...`.
    documents_dir: PathBuf,
    /// In-memory metadata index keyed by workspace, then by doc id.
    /// Loaded eagerly at startup; subsequent loads happen on demand
    /// when a new workspace is touched.
    index: RwLock<HashMap<WorkspaceId, HashMap<String, DocumentMetadata>>>,
    /// Per-workspace collection **definitions** (name/colour/order), loaded from
    /// `workspaces/<ws>/collections.json`. Client-authoritative; the relay stores
    /// them so the web can render collection titles. Membership is not here (it's
    /// `DocumentMetadata.collection_id`). Key presence (even with empty defs)
    /// means "loaded/probed" — [`ensure_workspace_collections_local`] keys its
    /// cold-start R2 restore off that, so an emptied registry isn't re-fetched
    /// (and resurrected) from a stale mirror (JP-424).
    collections: RwLock<HashMap<WorkspaceId, CollectionsRegistry>>,
    /// Per-workspace style-profile registry (`style-profiles.json`): the saved
    /// profiles, their registry version, and the serialized file size that
    /// feeds the `config` share of the storage meter. Client-authoritative and
    /// presence-keyed for cold-start restore, exactly like `collections`.
    style_profiles: RwLock<HashMap<WorkspaceId, StyleProfilesRegistry>>,
    /// Per-workspace published-document registry (`published.json`): which
    /// docs have a public projection artifact, its size (counted toward the
    /// storage meter), and the source `modified_at` it froze — the staleness
    /// baseline. Same presence-keyed cold-start semantics as `collections`.
    published: RwLock<HashMap<WorkspaceId, PublishedRegistry>>,
    /// JP-200 write-through R2 mirror sink. `Some` enqueues a [`MirrorOp`] after
    /// each successful local write for a background worker to upload; `None`
    /// (self-host / filesystem backend) keeps the store volume-only. The same
    /// sender is set once on this single shared store (JP-230), so MCP-authored
    /// docs are mirrored too.
    mirror_tx: Option<UnboundedSender<MirrorOp>>,
    /// JP-231 working-set cache bookkeeping, keyed like `index` (workspace →
    /// doc id). Machine-local LRU recency + mirror-generation + footprint; drives
    /// eviction of cold, R2-confirmed docs. Never serialized / mirrored.
    cache: RwLock<HashMap<WorkspaceId, HashMap<String, CacheState>>>,
    /// JP-230: serializes `index.json` file writes. The in-memory index is shared
    /// (a single store), but `write_workspace_index_file` snapshots then writes —
    /// without this, two interleaved writers could land a stale snapshot after a
    /// fresher one and drop an entry. Held across snapshot+write.
    index_write_lock: std::sync::Mutex<()>,
    /// One save of a document at a time, from its version check to its index
    /// entry (DSK-316): two that both passed the check lost one of them. Shared
    /// by id hash.
    save_locks: [std::sync::Mutex<()>; 64],
    /// JP-375 tombstone registry: deleted document ids per workspace, persisted to
    /// `workspaces/<ws>/deleted-ids.json` (and mirrored to R2). Fences stale
    /// offline rejoins / blind re-creates so a deleted (or restored) doc can't be
    /// silently resurrected. Loaded on boot like `index`; pruned by TTL.
    deleted_ids: RwLock<HashMap<WorkspaceId, std::collections::BTreeMap<String, DeletedRecord>>>,
    /// JP-375 tombstone retention window in millis (from `RELAY_TOMBSTONE_TTL_DAYS`,
    /// default [`DEFAULT_TOMBSTONE_TTL_DAYS`]). Records older than this are pruned.
    tombstone_ttl_ms: u64,
    /// Recovery-ring depth (JP-185): how many recovery points each document
    /// retains. Set from `[sync] version_ring` via [`Self::set_recovery_ring`].
    recovery_ring: usize,
    /// Deletes to fail on purpose, by workspace and document id: integration
    /// tests of a restore's rollback (DSK-270). Never compiled into a release.
    #[cfg(feature = "test-helpers")]
    fail_deletes: std::sync::Mutex<std::collections::HashSet<(String, String)>>,
    /// Told when a document's kept versions change (DSK-271), so the blobs a
    /// kept version refers to are kept. `None` when nothing listens.
    version_observer: Option<Arc<dyn VersionRingObserver>>,
    /// The server's live documents, which a delete closes
    /// ([`LiveDocuments`]). `None` when nothing keeps any.
    live_documents: Option<Arc<dyn LiveDocuments>>,
    /// Versions a restore is reading, by workspace, document and version id,
    /// with how many restores hold each (DSK-311). Pruning leaves them alone;
    /// see [`Self::protect_point`].
    protected_points: std::sync::Mutex<HashMap<(String, String, String), usize>>,
    /// Workspaces that are all here (DSK-314); see [`Self::is_restored`].
    restored: RwLock<HashSet<WorkspaceId>>,
    /// Set on a relay with object storage; see [`Restorer`].
    restorer: std::sync::OnceLock<std::sync::Weak<dyn Restorer>>,
    /// The workspaces closed for good, kept under `closed/`; see
    /// [`super::closure`].
    closures: Arc<super::closure::Closures>,
    /// See [`Self::at_window`].
    #[cfg(any(test, feature = "test-helpers"))]
    window_hook: std::sync::Mutex<Option<StoreWindowHook>>,
}

/// Called at a named point inside a write, where a test lands another write
/// (see `DocumentStore::at_window`). Test builds only.
#[cfg(any(test, feature = "test-helpers"))]
pub type StoreWindowHook = Arc<dyn Fn(&DocumentStore, &str) + Send + Sync>;

/// A stored document's owner, the owner's name and its shares, as its body
/// has them: what every write but a change of access keeps. Absent and null
/// are the same.
#[derive(Debug, Default, Deserialize)]
struct StoredAccess {
    #[serde(rename = "ownerId")]
    owner_id: Option<serde_json::Value>,
    #[serde(rename = "ownerName")]
    owner_name: Option<serde_json::Value>,
    #[serde(rename = "sharedWith")]
    shared_with: Option<serde_json::Value>,
}

impl StoredAccess {
    /// From an index entry, for a body that can't be read.
    fn listed(meta: &DocumentMetadata) -> Self {
        Self {
            owner_id: meta.owner_id.clone().map(serde_json::Value::String),
            owner_name: meta.owner_name.clone().map(serde_json::Value::String),
            shared_with: meta.shared_with.as_ref().and_then(|shares| serde_json::to_value(shares).ok()),
        }
    }

    /// Put them into `doc` in place of its own, taking out any the stored
    /// body doesn't have.
    fn put_into(self, doc: &mut serde_json::Value) {
        let Some(body) = doc.as_object_mut() else { return };
        for (field, value) in [("ownerId", self.owner_id), ("ownerName", self.owner_name), ("sharedWith", self.shared_with)] {
            match value {
                Some(value) => {
                    body.insert(field.to_string(), value);
                }
                None => {
                    body.remove(field);
                }
            }
        }
    }
}

/// Who a write is for, which decides what it does with the owner and shares
/// (see [`DocumentStore::save_document_with_expected_version`]).
#[derive(Debug, Clone, Copy)]
enum Writer<'a> {
    /// The store or an internal caller: a document that exists keeps the
    /// stored owner and shares, and a new one takes the body's.
    Store,
    /// A client's save (see [`ClientSave`]): a document that exists keeps
    /// the stored owner and shares, and needs the caller's write access; a
    /// new one is the caller's and unshared.
    Client(ClientSave<'a>),
    /// A change of access ([`HeldForAccess`]): the body's are written.
    AccessChange,
}

/// Who a client's save is from (see [`DocumentStore::save_client_document`]).
#[derive(Debug, Clone, Copy)]
pub struct ClientSave<'a> {
    /// The caller's user id. A document the save creates is theirs.
    pub caller: &'a str,
    /// The caller's role in the workspace.
    pub role: crate::auth::WorkspaceRole,
    /// Whether private documents are enforced, as for the route's checks.
    pub enforce: bool,
    /// `overrideTombstone`: re-create a deleted document. Its recorded owner
    /// or a workspace owner may.
    pub restore: bool,
}

impl ClientSave<'_> {
    fn principal(&self) -> super::permissions::Principal<'_> {
        super::permissions::Principal::User { user_id: self.caller, workspace_role: self.role }
    }
}

/// Why a client's save wasn't made.
#[derive(Debug)]
pub enum ClientSaveError {
    /// The caller can't write the document, which exists: the route's write
    /// check, made holding the document.
    Refused(super::permissions::PermissionError),
    /// A restore of a deleted document by someone who is neither its recorded
    /// owner nor a workspace owner.
    RestoreRefused,
    /// The save failed.
    Failed(String),
}

impl From<String> for ClientSaveError {
    fn from(error: String) -> Self {
        Self::Failed(error)
    }
}

impl From<&str> for ClientSaveError {
    fn from(error: &str) -> Self {
        Self::Failed(error.to_string())
    }
}

impl ClientSaveError {
    /// As a message, for the writers no refusal comes from: the store's own,
    /// and a change of access.
    fn into_message(self) -> String {
        match self {
            Self::Failed(error) => error,
            Self::Refused(error) => error.to_string(),
            Self::RestoreRefused => "restore refused".to_string(),
        }
    }
}

/// Why a change of access wasn't made.
#[derive(Debug)]
pub enum AccessError {
    /// The caller may not make it. Checked holding the document, so a change
    /// that landed first, a transfer say, counts.
    Refused(super::permissions::PermissionError),
    /// The document couldn't be read or written.
    Failed(String),
}

/// A stored document held for a change of access: its save lock, from
/// reading the body to writing it back, so nothing written meanwhile is
/// undone by the write (see [`DocumentStore::hold_for_access`]).
struct HeldForAccess<'a> {
    store: &'a DocumentStore,
    ws: &'a WorkspaceId,
    doc_id: DocId,
    _one_at_a_time: std::sync::MutexGuard<'a, ()>,
}

impl HeldForAccess<'_> {
    /// Whether `by` may change who can read the document, as the sharing
    /// routes require (its owner, or a workspace owner), now that it's held.
    /// Asked before, a transfer landing in between went unseen.
    fn allows(&self, by: &super::permissions::Principal<'_>, enforce: bool) -> Result<(), AccessError> {
        super::permissions::check_delete_permission(self.store, self.ws, &self.doc_id, by, enforce)
            .map(|_| ())
            .map_err(AccessError::Refused)
    }

    /// The body as stored now.
    fn read(&self) -> Result<serde_json::Value, String> {
        let doc = self.store.get_document(self.ws, &self.doc_id)?;
        self.store.at_window("access-read");
        Ok(doc)
    }

    /// Write it back with the owner and shares it has now.
    fn write(self, doc: serde_json::Value) -> Result<(), String> {
        match self.store.save_locked(self.ws, doc, self.doc_id.clone(), None, None, Writer::AccessChange).map_err(ClientSaveError::into_message)? {
            SaveOutcome::Created { .. } | SaveOutcome::Updated { .. } => Ok(()),
            SaveOutcome::Tombstoned => Err("document is tombstoned (deleted)".to_string()),
            other => Err(format!("unexpected outcome of a change of access: {other:?}")),
        }
    }
}

/// Object storage couldn't be read, so what it holds is unknown (DSK-314).
/// Never to be taken for "nothing there": the caller says to try again.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StorageUnreadable;

/// Why nothing may be done in a workspace now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WorkspaceUnavailable {
    /// What storage holds of it can't be read: try again.
    Unreadable,
    /// It was closed, for good (see [`super::closure`]).
    Closed,
}

impl From<StorageUnreadable> for WorkspaceUnavailable {
    fn from(_: StorageUnreadable) -> Self {
        Self::Unreadable
    }
}

/// Brings a workspace back from object storage onto a machine that doesn't
/// have it, and a document in it (DSK-314): the server state. MCP, which
/// reaches documents only through the store, asks for it here.
pub trait Restorer: Send + Sync {
    fn restore<'a>(
        &'a self,
        ws: &'a WorkspaceId,
        doc_id: Option<&'a DocId>,
    ) -> futures_util::future::BoxFuture<'a, Result<(), WorkspaceUnavailable>>;

    /// Whether `ws` is known to be closed, storage asked if this machine
    /// doesn't hold it; see [`DocumentStore::is_closed`].
    fn closed<'a>(&'a self, ws: &'a WorkspaceId) -> futures_util::future::BoxFuture<'a, bool>;
}

/// A version kept out of pruning while this is held (DSK-311). See
/// [`DocumentStore::protect_point`].
pub struct ProtectedPoint<'a> {
    store: &'a DocumentStore,
    key: (String, String, String),
}

impl Drop for ProtectedPoint<'_> {
    fn drop(&mut self) {
        let mut protected = self.store.protected_points.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(holders) = protected.get_mut(&self.key) {
            *holders -= 1;
            if *holders == 0 {
                protected.remove(&self.key);
            }
        }
    }
}

impl DocumentStore {
    /// Create a new document store, applying the legacy-layout
    /// migration if needed.
    pub fn new(app_data_dir: PathBuf) -> Self {
        let documents_dir = app_data_dir.join("relay_documents");

        // Ensure the root and workspaces dir exist.
        let _ = std::fs::create_dir_all(&documents_dir);
        let _ = std::fs::create_dir_all(documents_dir.join("workspaces"));

        // One-shot migration from the pre-21.5 flat layout.
        Self::migrate_legacy_layout(&documents_dir);

        let tombstone_ttl_ms = std::env::var("RELAY_TOMBSTONE_TTL_DAYS")
            .ok()
            .and_then(|v| v.parse::<u64>().ok())
            .unwrap_or(DEFAULT_TOMBSTONE_TTL_DAYS)
            .saturating_mul(24 * 60 * 60 * 1000);

        let store = Self {
            documents_dir: documents_dir.clone(),
            index: RwLock::new(HashMap::new()),
            collections: RwLock::new(HashMap::new()),
            style_profiles: RwLock::new(HashMap::new()),
            published: RwLock::new(HashMap::new()),
            mirror_tx: None,
            cache: RwLock::new(HashMap::new()),
            index_write_lock: std::sync::Mutex::new(()),
            save_locks: std::array::from_fn(|_| std::sync::Mutex::new(())),
            deleted_ids: RwLock::new(HashMap::new()),
            tombstone_ttl_ms,
            recovery_ring: DEFAULT_RECOVERY_RING,
            #[cfg(feature = "test-helpers")]
            fail_deletes: std::sync::Mutex::new(std::collections::HashSet::new()),
            version_observer: None,
            live_documents: None,
            protected_points: std::sync::Mutex::new(HashMap::new()),
            restored: RwLock::new(HashSet::new()),
            restorer: std::sync::OnceLock::new(),
            closures: Arc::new(super::closure::Closures::new(&documents_dir)),
            #[cfg(any(test, feature = "test-helpers"))]
            window_hook: std::sync::Mutex::new(None),
        };

        // Eagerly preload every workspace index (and collection registry) so
        // `list_documents` / `list_collections` for a known-but-not-yet-touched
        // workspace doesn't miss its entries on a cold start.
        store.preload_all_workspace_indexes();
        // A workspace on the volume is all here (DSK-314).
        for ws in store.known_workspaces() {
            store.mark_restored(&ws);
        }

        store
    }

    /// Set what brings workspaces back from object storage (DSK-314). Only a
    /// relay that has one: without it, what's on the volume is all there is.
    pub fn set_restorer(&self, restorer: std::sync::Weak<dyn Restorer>) {
        let _ = self.restorer.set(restorer);
    }

    /// Bring `ws` back from object storage if this machine doesn't have it,
    /// and then `doc_id` (DSK-314). Await this before acting on a workspace or
    /// a document outside the REST handlers, which do it on their way in. A
    /// closed workspace is refused, with or without object storage.
    pub async fn ensure_restored(&self, ws: &WorkspaceId, doc_id: Option<&DocId>) -> Result<(), WorkspaceUnavailable> {
        match self.restorer.get().and_then(std::sync::Weak::upgrade) {
            Some(restorer) => restorer.restore(ws, doc_id).await,
            None => self.closures.check(ws),
        }
    }

    /// The workspaces closed for good; see [`super::closure`].
    pub fn closures(&self) -> &Arc<super::closure::Closures> {
        &self.closures
    }

    /// Whether `ws` is known to be closed, for a caller that reads nothing of
    /// it and so needs it neither restored nor readable. Storage is asked when
    /// this machine doesn't hold the workspace; a closure that can't be read
    /// doesn't count.
    pub async fn is_closed(&self, ws: &WorkspaceId) -> bool {
        match self.restorer.get().and_then(std::sync::Weak::upgrade) {
            Some(restorer) => restorer.closed(ws).await,
            None => self.closures.status(ws) == super::closure::Closure::Closed,
        }
    }

    /// Whether `ws` is all here: it was on the volume at start-up, or has been
    /// restored since (DSK-314).
    pub fn is_restored(&self, ws: &WorkspaceId) -> bool {
        self.restored.read().map(|restored| restored.contains(ws)).unwrap_or(false)
    }

    /// The workspaces that are all here; see [`Self::is_restored`].
    pub fn restored_workspaces(&self) -> Vec<WorkspaceId> {
        self.restored.read().map(|restored| restored.iter().cloned().collect()).unwrap_or_default()
    }

    fn mark_restored(&self, ws: &WorkspaceId) {
        if let Ok(mut restored) = self.restored.write() {
            restored.insert(ws.clone());
        }
    }

    /// Attach the R2 mirror sink (JP-200). Call on the `&mut` store **before**
    /// `Arc::new`, mirroring `BlobStore::set_object_delete_sink`. Wired only when
    /// the s3 backend is active; shared into the MCP store too.
    pub fn set_mirror_sink(&mut self, tx: UnboundedSender<MirrorOp>) {
        self.mirror_tx = Some(tx);
    }

    /// Attach the observer told when a document's kept versions change
    /// (DSK-271): the blob store, which keeps what a kept version refers to.
    /// Call on the `&mut` store before `Arc::new`, like [`Self::set_mirror_sink`].
    pub fn set_version_observer(&mut self, observer: Arc<dyn VersionRingObserver>) {
        self.version_observer = Some(observer);
    }

    /// Attach the live documents a delete closes ([`LiveDocuments`]): the
    /// server's sync registry. Call on the `&mut` store before `Arc::new`,
    /// like [`Self::set_version_observer`].
    pub fn set_live_documents(&mut self, live: Arc<dyn LiveDocuments>) {
        self.live_documents = Some(live);
    }

    /// Set the recovery-ring depth (JP-185, `[sync] version_ring`). Call on the
    /// `&mut` store before `Arc::new`, like [`Self::set_mirror_sink`]. Clamped
    /// to at least 1 so the poison guard always has somewhere to back up to.
    pub fn set_recovery_ring(&mut self, n: usize) {
        self.recovery_ring = n.max(1);
    }

    /// Best-effort enqueue of a mirror op. No-op when no sink is attached
    /// (filesystem backend). A closed channel (worker gone at shutdown) is
    /// dropped silently — durability of the local write already succeeded.
    fn enqueue_mirror(&self, op: MirrorOp) {
        if let Some(tx) = &self.mirror_tx {
            let _ = tx.send(op);
        }
    }

    /// Read a document object's raw bytes off the local volume for the mirror
    /// worker. `ext` is `"json"` or `"ydoc"`; `None` if the file is absent or
    /// unreadable (worker skips — a trailing `Delete` reconciles R2).
    pub fn read_doc_object(&self, ws: &WorkspaceId, doc_id: &DocId, ext: &str) -> Option<Vec<u8>> {
        let path = match ext {
            "json" => self.doc_path(ws, doc_id),
            "ydoc" => self.ydoc_path(ws, doc_id),
            _ => return None,
        };
        std::fs::read(path).ok()
    }

    /// Read a workspace's `index.json` bytes off the local volume for the mirror
    /// worker. `None` if absent/unreadable.
    pub fn read_workspace_index_bytes(&self, ws: &WorkspaceId) -> Option<Vec<u8>> {
        std::fs::read(self.index_path(ws)).ok()
    }

    /// Enqueue a mirror of every locally-indexed document (JP-200 startup
    /// backfill) so a pre-existing volume's corpus becomes durable in R2 without
    /// waiting for an edit. Idempotent (the worker overwrites). A missing `ydoc`
    /// sidecar is skipped by the worker. No-op without a sink.
    pub fn backfill_mirror(&self) {
        if self.mirror_tx.is_none() {
            return;
        }
        // Snapshot (ws, doc-ids) under the read lock, then enqueue outside it.
        let by_ws: Vec<(WorkspaceId, Vec<String>)> = match self.index.read() {
            Ok(index) => index
                .iter()
                .map(|(ws, docs)| (ws.clone(), docs.keys().cloned().collect()))
                .collect(),
            Err(_) => return,
        };
        let mut count = 0usize;
        for (ws, ids) in by_ws {
            // An index without documents or tombstones says nothing (DSK-314).
            // Made while the relay looked for storage in the wrong place, it
            // would replace the real one.
            let says_something = !ids.is_empty() || self.has_workspace_deleted_ids(&ws);
            for id in ids {
                if let Ok(doc_id) = DocId::from_body_id(id) {
                    self.enqueue_mirror(MirrorOp::Put {
                        ws: ws.clone(),
                        doc_id: doc_id.clone(),
                        ext: "json",
                    });
                    self.enqueue_mirror(MirrorOp::Put {
                        ws: ws.clone(),
                        doc_id,
                        ext: "ydoc",
                    });
                    count += 1;
                }
            }
            if says_something {
                self.enqueue_mirror(MirrorOp::PutIndex { ws });
            }
        }
        if count > 0 {
            log::info!("R2 doc mirror: enqueued startup backfill for {count} document(s)");
        }
    }

    // ---- JP-231 working-set cache (LRU eviction) ----------------------------

    /// On-disk footprint of a single doc: json + ydoc + recovery points.
    fn doc_local_size_bytes(&self, ws: &WorkspaceId, doc_id: &DocId) -> u64 {
        let mut total = 0u64;
        for p in [self.doc_path(ws, doc_id), self.ydoc_path(ws, doc_id)] {
            if let Ok(m) = std::fs::metadata(&p) {
                total += m.len();
            }
        }
        if let Some(Ok(entries)) = self.recovery_dir(ws, doc_id).map(std::fs::read_dir) {
            for e in entries.flatten() {
                if let Ok(m) = e.metadata() {
                    total += m.len();
                }
            }
        }
        total
    }

    /// Insert-or-get a cache entry, defaulting a fresh one (present, gen 0).
    fn cache_upsert<'a>(
        cache: &'a mut HashMap<WorkspaceId, HashMap<String, CacheState>>,
        ws: &WorkspaceId,
        id: &str,
    ) -> &'a mut CacheState {
        cache
            .entry(ws.clone())
            .or_default()
            .entry(id.to_string())
            .or_insert(CacheState {
                last_access_ms: now_ms(),
                local_gen: 0,
                mirrored_gen: 0,
                size_bytes: 0,
                present: true,
            })
    }

    /// JP-231: record a **read** access — refresh LRU recency. No-op-safe.
    pub fn touch(&self, ws: &WorkspaceId, doc_id: &DocId) {
        if let Ok(mut cache) = self.cache.write() {
            let e = Self::cache_upsert(&mut cache, ws, doc_id.as_str());
            e.last_access_ms = now_ms();
            e.present = true;
        }
    }

    /// JP-231: record a **local write** — refresh recency + on-disk size, and for
    /// json writes that enqueue a mirror `Put` (`bump_gen`) advance `local_gen`,
    /// so the doc is non-evictable until the mirror worker confirms the upload.
    fn note_local_write(&self, ws: &WorkspaceId, doc_id: &DocId, bump_gen: bool) {
        let size = self.doc_local_size_bytes(ws, doc_id);
        if let Ok(mut cache) = self.cache.write() {
            let e = Self::cache_upsert(&mut cache, ws, doc_id.as_str());
            e.last_access_ms = now_ms();
            e.size_bytes = size;
            e.present = true;
            if bump_gen {
                e.local_gen += 1;
            }
        }
    }

    /// JP-231: the doc's current local generation (0 if unknown). The mirror
    /// worker captures this **before** reading the file, so the gen it records
    /// can only lag the uploaded content, never lead it.
    pub fn current_local_gen(&self, ws: &WorkspaceId, doc_id: &DocId) -> u64 {
        self.cache
            .read()
            .ok()
            .and_then(|c| c.get(ws).and_then(|m| m.get(doc_id.as_str())).map(|e| e.local_gen))
            .unwrap_or(0)
    }

    /// Whether the body's last write is still to be confirmed in R2 (DSK-313):
    /// its upload is under way, or failed, and only another write tries again.
    /// Never without a mirror.
    pub fn upload_unconfirmed(&self, ws: &WorkspaceId, doc_id: &DocId) -> bool {
        self.mirror_tx.is_some()
            && self
                .cache
                .read()
                .ok()
                .and_then(|c| c.get(ws).and_then(|m| m.get(doc_id.as_str())).map(|e| e.local_gen > e.mirrored_gen))
                .unwrap_or(false)
    }

    /// JP-231: mark a json upload confirmed in R2 at generation `gen` (monotonic
    /// — never regresses). Called by the mirror worker after a successful PUT.
    pub fn set_mirrored_gen(&self, ws: &WorkspaceId, doc_id: &DocId, gen: u64) {
        if let Ok(mut cache) = self.cache.write() {
            let e = Self::cache_upsert(&mut cache, ws, doc_id.as_str());
            if gen > e.mirrored_gen {
                e.mirrored_gen = gen;
            }
        }
    }

    /// JP-231: total local footprint of present (non-evicted) docs, in bytes.
    pub fn cache_bytes(&self) -> u64 {
        self.cache
            .read()
            .map(|c| {
                c.values()
                    .flat_map(|m| m.values())
                    .filter(|e| e.present)
                    .map(|e| e.size_bytes)
                    .sum()
            })
            .unwrap_or(0)
    }

    /// JP-443: recorded document bytes for one workspace — the document half of
    /// the storage meter (serialized JSON only; sidecars and recovery points
    /// are operational copies and never counted). Sums the mirrored index, so
    /// the number survives eviction; legacy entries without a recorded size
    /// contribute 0 until their next save/restore.
    pub fn workspace_doc_bytes(&self, ws: &WorkspaceId) -> u64 {
        self.index
            .read()
            .ok()
            .and_then(|index| {
                index
                    .get(ws)
                    .map(|m| m.values().map(|meta| meta.size_bytes.unwrap_or(0)).sum())
            })
            .unwrap_or(0)
    }

    /// JP-443: recorded document bytes across all workspaces (pod-wide, for
    /// `/metrics`). Indexes are preloaded at startup, so this sum is complete.
    pub fn total_doc_bytes(&self) -> u64 {
        self.index
            .read()
            .map(|index| {
                index
                    .values()
                    .flat_map(|m| m.values())
                    .map(|meta| meta.size_bytes.unwrap_or(0))
                    .sum()
            })
            .unwrap_or(0)
    }

    /// JP-457: pod-wide count of documents with no recorded owner — the size of
    /// the legacy carve-out in `permissions::resolve`, which keeps such
    /// documents workspace-visible so they aren't orphaned by private-by-default.
    ///
    /// Exposed on `/metrics` so the population is observable rather than
    /// assumed. It should trend to zero: the REST write path stamps an owner on
    /// every save, so a document leaves this set the next time anyone edits it.
    /// A number that stays high means documents nobody writes are relying on
    /// the carve-out for access, and a one-time backfill is worth considering.
    pub fn unowned_doc_count(&self) -> usize {
        self.index
            .read()
            .map(|index| {
                crate::server::permissions::unowned_count(index.values().flat_map(|m| m.values()))
            })
            .unwrap_or(0)
    }

    /// Root of the relay-owned document tree — the filesystem the /metrics
    /// volume gauges describe (JP-443).
    pub fn documents_dir(&self) -> &std::path::Path {
        &self.documents_dir
    }

    /// JP-231: number of docs currently resident on this volume.
    pub fn cache_present_count(&self) -> usize {
        self.cache
            .read()
            .map(|c| c.values().flat_map(|m| m.values()).filter(|e| e.present).count())
            .unwrap_or(0)
    }

    /// JP-231: snapshot the present cache entries for the eviction sweep.
    pub(crate) fn cache_snapshot(&self) -> Vec<CacheEntrySnapshot> {
        let Some(shared) = self.stems_with_forms() else {
            return Vec::new();
        };
        let Ok(cache) = self.cache.read() else {
            return Vec::new();
        };
        let mut out = Vec::new();
        for (ws, docs) in cache.iter() {
            for (id, e) in docs.iter() {
                if !e.present {
                    continue;
                }
                let Ok(doc_id) = DocId::from_body_id(id.clone()) else {
                    continue;
                };
                let has_form_twin = shared.get(ws).is_some_and(|stems| stems.contains(&doc_id.object_stem()));
                out.push(CacheEntrySnapshot {
                    ws: ws.clone(),
                    doc_id,
                    last_access_ms: e.last_access_ms,
                    evictable_by_gen: e.mirrored_gen >= e.local_gen && !has_form_twin,
                    size_bytes: e.size_bytes,
                });
            }
        }
        out
    }

    /// Per workspace, the stems two or more listed ids share: ids in different
    /// Unicode forms of one another (DSK-324). Storage holds one body and one
    /// sidecar for all of them, whichever form wrote last, so none of them is
    /// evicted: restored from storage, a form would get another's content, or
    /// none. `None` when the index can't be read.
    fn stems_with_forms(&self) -> Option<HashMap<WorkspaceId, HashSet<ObjectStem>>> {
        let index = self.index.read().ok()?;
        let mut out = HashMap::new();
        for (ws, docs) in index.iter() {
            let mut seen = HashSet::new();
            let mut shared = HashSet::new();
            for id in docs.keys() {
                let Ok(doc_id) = DocId::from_body_id(id.clone()) else { continue };
                let stem = doc_id.object_stem();
                if !seen.insert(stem.clone()) {
                    shared.insert(stem);
                }
            }
            if !shared.is_empty() {
                out.insert(ws.clone(), shared);
            }
        }
        Some(out)
    }

    /// JP-231: evict a doc's local files (json + ydoc + recovery), **keeping** the
    /// index entry so the doc stays listable and `ensure_doc_local` restores it
    /// from R2 on next touch. Enqueues **no** mirror op (the R2 copy is durable).
    /// Returns bytes freed. The caller guarantees the doc is confirmed-mirrored
    /// and not resident in the sync registry.
    pub fn evict_doc_files(&self, ws: &WorkspaceId, doc_id: &DocId) -> u64 {
        let freed = self
            .cache
            .read()
            .ok()
            .and_then(|c| c.get(ws).and_then(|m| m.get(doc_id.as_str())).map(|e| e.size_bytes))
            .unwrap_or(0);
        let _ = std::fs::remove_file(self.doc_path(ws, doc_id));
        let _ = std::fs::remove_file(self.ydoc_path(ws, doc_id));
        if let Some(rec) = self.recovery_dir(ws, doc_id) {
            if rec.exists() {
                let _ = std::fs::remove_dir_all(&rec);
            }
        }
        // Its versions are volume-only, so they're gone with it (DSK-271).
        if let Some(observer) = &self.version_observer {
            observer.all_versions_removed(ws, doc_id);
        }
        if let Ok(mut cache) = self.cache.write() {
            if let Some(e) = cache.get_mut(ws).and_then(|m| m.get_mut(doc_id.as_str())) {
                e.present = false;
                e.size_bytes = 0;
            }
        }
        log::info!(
            "JP-231 evicting {}/{} from volume ({} bytes freed; durable copy kept in R2)",
            ws.as_str(),
            doc_id.as_str(),
            freed
        );
        freed
    }

    /// JP-231: seed cache entries for a freshly-loaded workspace index. Idempotent
    /// — existing entries (with live gen state) are preserved; only doc ids new to
    /// the cache are seeded. New entries start `local_gen=1, mirrored_gen=0`
    /// ("dirty until the startup backfill confirms R2"), so a doc is never
    /// evictable before its bytes are uploaded.
    fn seed_cache_for_workspace(&self, ws: &WorkspaceId, ids: &[String]) {
        let sized: Vec<(String, u64)> = ids
            .iter()
            .filter_map(|id| {
                DocId::from_body_id(id.clone())
                    .ok()
                    .map(|doc_id| (id.clone(), self.doc_local_size_bytes(ws, &doc_id)))
            })
            .collect();
        let now = now_ms();
        if let Ok(mut cache) = self.cache.write() {
            let m = cache.entry(ws.clone()).or_default();
            for (id, size) in sized {
                m.entry(id).or_insert(CacheState {
                    last_access_ms: now,
                    local_gen: 1,
                    mirrored_gen: 0,
                    size_bytes: size,
                    present: size > 0,
                });
            }
        }
    }

    /// Install a document restored from R2 onto the local volume + in-memory
    /// index (JP-200), **bypassing every mirror enqueue** — the bytes just came
    /// from R2, so re-uploading would be wasteful and could clobber a newer copy.
    /// The doc body is written verbatim (no re-serialize) to preserve exactly
    /// what R2 holds. Returns `Err` on a malformed body.
    pub fn install_restored_doc(
        &self,
        ws: &WorkspaceId,
        json_bytes: &[u8],
        ydoc_bytes: Option<&[u8]>,
    ) -> Result<(), String> {
        let metadata = Self::metadata_from_stored(json_bytes)?;
        let doc_id = metadata.id.clone();

        let _ = std::fs::create_dir_all(self.workspace_root(ws).join("docs"));
        write_atomic(&self.doc_path(ws, &doc_id), json_bytes)
            .map_err(|e| format!("restore: write json: {}", e))?;
        if let Some(bin) = ydoc_bytes {
            write_atomic(&self.ydoc_path(ws, &doc_id), bin)
                .map_err(|e| format!("restore: write ydoc: {}", e))?;
        }

        {
            let mut index = self.index.write().map_err(|e| e.to_string())?;
            index.entry(ws.clone()).or_default().insert(doc_id.as_str().to_string(), metadata);
        }
        // Enqueue-free index write — restore must not feed the mirror back.
        self.write_workspace_index_file(ws)?;
        // JP-231: the bytes just came from R2, so this content is already durable
        // there — mark recency/size and pin mirrored_gen == local_gen so the
        // freshly-restored doc is immediately re-evictable once it goes cold.
        self.note_local_write(ws, &doc_id, false);
        self.set_mirrored_gen(ws, &doc_id, self.current_local_gen(ws, &doc_id));
        Ok(())
    }

    /// Whether `doc_id` may name a document created in `ws` (DSK-324):
    /// [`DocId::may_be_created`], and no other document there, listed or
    /// recently deleted, shares its stored objects ([`Self::twin_listed`]).
    pub fn id_is_storable(&self, ws: &WorkspaceId, doc_id: &DocId) -> bool {
        doc_id.may_be_created() && !self.twin_listed(ws, doc_id)
    }

    /// Whether another document in `ws`, listed or deleted within the tombstone
    /// window, would share `doc_id`'s stored objects (DSK-324). A deleted one
    /// counts: storage deletes are best-effort, so its objects may still be
    /// there, and its published copy may still be served. Fails closed: an
    /// index that can't be read counts as a twin.
    pub fn twin_listed(&self, ws: &WorkspaceId, doc_id: &DocId) -> bool {
        self.twin_listed_by(ws, doc_id, ObjectStem::shares_with)
    }

    /// Like [`Self::twin_listed`], for a twin that is `doc_id` in another
    /// Unicode form: the only kind that shares the body and its binary sidecar,
    /// not only the published copy.
    fn form_twin_listed(&self, ws: &WorkspaceId, doc_id: &DocId) -> bool {
        self.twin_listed_by(ws, doc_id, ObjectStem::is_form_of)
    }

    fn twin_listed_by(&self, ws: &WorkspaceId, doc_id: &DocId, relation: fn(&ObjectStem, &str) -> bool) -> bool {
        let stem = doc_id.object_stem();
        let is_twin = |other: &str| other != doc_id.as_str() && relation(&stem, other);
        let listed = match self.index.read() {
            Ok(index) => index.get(ws).is_some_and(|m| m.keys().any(|k| is_twin(k))),
            Err(_) => true,
        };
        // The two locks are never held together.
        listed || self.twin_deleted(ws, &is_twin)
    }

    /// The deleted half of [`Self::twin_listed`]: a tombstoned id, within the
    /// window, that `is_twin` matches.
    fn twin_deleted(&self, ws: &WorkspaceId, is_twin: &dyn Fn(&str) -> bool) -> bool {
        let now = now_ms();
        match self.deleted_ids.read() {
            Ok(deleted) => deleted.get(ws).is_some_and(|t| {
                t.iter()
                    .any(|(k, rec)| now.saturating_sub(rec.deleted_at_ms) < self.tombstone_ttl_ms && is_twin(k))
            }),
            Err(_) => true,
        }
    }

    /// The index entry for a body read from R2.
    fn metadata_from_stored(json_bytes: &[u8]) -> Result<DocumentMetadata, String> {
        let doc: serde_json::Value = serde_json::from_slice(json_bytes)
            .map_err(|e| format!("restore: parse doc json: {}", e))?;
        let id = doc.get("id").and_then(|v| v.as_str()).ok_or("restore: doc missing 'id'")?;
        let doc_id = DocId::from_body_id(id.to_string()).map_err(|e| format!("restore: invalid id: {}", e))?;
        let version = doc.get("serverVersion").and_then(|v| v.as_u64()).unwrap_or(0);
        let mut metadata = Self::metadata_from_body(&doc, doc_id, version);
        // Restores stay size-accurate even when the mirrored index copy was
        // stale — the body bytes in hand are the exact on-disk length (JP-443).
        metadata.size_bytes = Some(json_bytes.len() as u64);
        Ok(metadata)
    }

    /// Restore a document **by id** from an object store on a local miss (JP-200
    /// hydrate-on-join). Reachability never depends on the workspace index being
    /// complete — the id comes from the request. `false` when the doc is truly
    /// absent in R2 (404); the caller then falls through to its normal not-found
    /// handling. An error when R2 couldn't say (DSK-314).
    pub async fn restore_doc_from<S: DocObjectStore>(
        &self,
        store: &S,
        ws: &WorkspaceId,
        doc_id: &DocId,
    ) -> Result<bool, StorageUnreadable> {
        // A restore by id writes files named by the id and indexes it, and the
        // id may come straight off the wire (JOIN_DOC calls this before its
        // gates): refuse one that was never valid (DSK-266).
        if let Err(e) = doc_id.validate() {
            log::warn!("restore: refusing doc id {}/{:?}: {}", ws.as_str(), doc_id.as_str(), e);
            return Ok(false);
        }
        let json = match store.get_doc_object(ws, doc_id, "json").await {
            Ok(Some(bytes)) => bytes,
            Ok(None) => return Ok(false), // truly absent — not a relay doc
            Err(e) => {
                log::warn!(
                    "restore: R2 get json {}/{}: {}",
                    ws.as_str(),
                    doc_id.as_str(),
                    e
                );
                return Err(StorageUnreadable);
            }
        };
        // The binary sidecar is optional; a missing/older one is reconciled on
        // hydrate (the sync layer prefers JSON when the binary is stale). One
        // that can't be read isn't missing (DSK-314): without it the document
        // gets new CRDT identities, and an open tab that rejoins doubles it.
        let ydoc = match store.get_doc_object(ws, doc_id, "ydoc").await {
            Ok(opt) => opt,
            Err(e) => {
                log::warn!("restore: R2 get ydoc {}/{}: {}", ws.as_str(), doc_id.as_str(), e);
                return Err(StorageUnreadable);
            }
        };
        // It may have been deleted or saved here while storage was being read
        // (DSK-314): what's here now is newer.
        if self.is_deleted(ws, doc_id) {
            return Ok(false);
        }
        if self.has_local_body(ws, doc_id) {
            return Ok(true);
        }
        // Object storage normalizes keys to NFC, so a request for an id in
        // another form reads its twin's object (DSK-324). A body that names
        // another document is no copy of this one: installed, it would replace
        // the twin's newer local copy.
        if !body_is_of(&json, doc_id) {
            log::warn!(
                "restore: {}/{:?} found another document's body; treated as absent",
                ws.as_str(),
                doc_id.as_str()
            );
            return Ok(false);
        }
        // A twin in another Unicode form shares this id's binary sidecar key,
        // and a sidecar carries no id of its own (DSK-324). With one listed,
        // live or recently deleted, the body checked above is the only copy
        // known to be this document's: the sync layer rebuilds from it. A
        // `.manifest` twin shares only the published copy, so the sidecar
        // stays this document's.
        let ydoc = if self.form_twin_listed(ws, doc_id) {
            log::warn!(
                "restore: {}/{:?} has a twin; its binary sidecar is not used",
                ws.as_str(),
                doc_id.as_str()
            );
            None
        } else {
            ydoc
        };
        match self.install_restored_doc(ws, &json, ydoc.as_deref()) {
            Ok(()) => {
                log::info!("restored {}/{} from R2", ws.as_str(), doc_id.as_str());
                Ok(true)
            }
            Err(e) => {
                log::warn!(
                    "restore: install {}/{}: {}",
                    ws.as_str(),
                    doc_id.as_str(),
                    e
                );
                // A body that can't be parsed is no document. One the volume
                // couldn't take is, so it isn't called missing (DSK-314).
                match Self::metadata_from_stored(&json) {
                    Ok(_) => Err(StorageUnreadable),
                    Err(_) => Ok(false),
                }
            }
        }
    }

    /// A workspace's documents, from its index in object storage (JP-200 listing
    /// restore) and the ones that index may have missed. Nothing is installed:
    /// [`Self::install_restored_index`] does that.
    ///
    /// An index that can't be parsed counts as unreadable (DSK-314). Taken for
    /// an empty one, it would be replaced by the next save.
    pub async fn read_index_from<S: DocObjectStore>(
        &self,
        store: &S,
        ws: &WorkspaceId,
    ) -> Result<HashMap<String, DocumentMetadata>, StorageUnreadable> {
        let unreadable = |what: &str, e: String| {
            log::error!("restore: {} of workspace {}: {}", what, ws.as_str(), e);
            StorageUnreadable
        };
        let stored = store.get_workspace_index(ws).await.map_err(|e| unreadable("R2 get index", e))?;
        let mut listed: HashMap<String, DocumentMetadata> = match stored {
            Some(bytes) => serde_json::from_slice(&bytes).map_err(|e| unreadable("parse index", e.to_string()))?,
            None => HashMap::new(),
        };
        // Without a stored index, this is all there is to say that documents
        // exist, so a listing that fails counts as unreadable too.
        let since = store.documents_since_index(ws).await.map_err(|e| unreadable("R2 list documents", e))?;
        for doc_id in since.into_iter().filter(|id| !listed.contains_key(id.as_str())).collect::<Vec<_>>() {
            match store.get_doc_object(ws, &doc_id, "json").await.map_err(|e| unreadable("R2 get document", e))? {
                Some(bytes) => match Self::metadata_from_stored(&bytes) {
                    Ok(metadata) => {
                        log::info!("restore: {}/{} wasn't in the stored index", ws.as_str(), doc_id.as_str());
                        listed.insert(metadata.id.as_str().to_string(), metadata);
                    }
                    Err(e) => log::warn!("restore: {}/{}: {}", ws.as_str(), doc_id.as_str(), e),
                },
                None => continue,
            }
        }
        Ok(listed)
    }

    /// Make `listed` ([`Self::read_index_from`]) the workspace's index here,
    /// the last step of restoring it: from then on it's all here (DSK-314). A
    /// document this machine already lists stays as it is here, and a deleted
    /// one isn't listed again: restore the tombstones first. Also for a new
    /// workspace, so that the volume knows it after a restart.
    pub fn install_restored_index(
        &self,
        ws: &WorkspaceId,
        mut listed: HashMap<String, DocumentMetadata>,
    ) -> Result<(), StorageUnreadable> {
        let ids: Vec<String> = {
            let mut index = self.index.write().map_err(|_| StorageUnreadable)?;
            let here = index.entry(ws.clone()).or_default();
            listed.extend(std::mem::take(here));
            listed.retain(|_, meta| !self.is_deleted(ws, &meta.id));
            *here = listed;
            here.keys().cloned().collect()
        };
        if let Err(e) = self.write_workspace_index_file(ws) {
            log::error!("restore: write index of workspace {}: {}", ws.as_str(), e);
            return Err(StorageUnreadable);
        }
        self.seed_cache_for_workspace(ws, &ids);
        self.mark_restored(ws);
        log::info!("workspace {} is restored from R2: {} document(s)", ws.as_str(), ids.len());
        Ok(())
    }

    /// Put a workspace's file, as `read` from object storage, on the volume;
    /// `false` when storage has none. One that can't be read, parsed or written
    /// is an error (DSK-314): taken for absent, what's made here would replace
    /// it.
    fn install_restored_file(
        &self,
        ws: &WorkspaceId,
        path: &std::path::Path,
        read: Result<Option<Vec<u8>>, String>,
        parses: fn(&str) -> bool,
    ) -> Result<bool, StorageUnreadable> {
        let _ = std::fs::create_dir_all(self.workspace_root(ws));
        let installed = match read {
            Ok(None) => return Ok(false),
            Ok(Some(bytes)) if !std::str::from_utf8(&bytes).is_ok_and(parses) => Err("can't be parsed".to_string()),
            Ok(Some(bytes)) => write_atomic(path, &bytes).map_err(|e| e.to_string()),
            Err(e) => Err(e),
        };
        let name = path.file_name().and_then(|n| n.to_str()).unwrap_or_default();
        match installed {
            Ok(()) => {
                log::info!("restored {} of workspace {} from R2", name, ws.as_str());
                Ok(true)
            }
            Err(e) => {
                log::warn!("restore: {} of workspace {}: {}", name, ws.as_str(), e);
                Err(StorageUnreadable)
            }
        }
    }

    /// Move a pre-21.5 flat layout (`<root>/{index.json, docs/}`) into
    /// `<root>/workspaces/default/{index.json, docs/}`. Idempotent —
    /// re-running with the new layout already in place is a no-op.
    /// Aborts the migration on partial failure rather than booting in
    /// a half-migrated state. Pre-GA so a one-time on-disk break is
    /// allowed (see `docushark-app/AGENTS.md`).
    fn migrate_legacy_layout(documents_dir: &std::path::Path) {
        let legacy_index = documents_dir.join("index.json");
        let legacy_docs = documents_dir.join("docs");
        let new_root = documents_dir
            .join("workspaces")
            .join(WorkspaceId::single_tenant().as_str());

        let legacy_present = legacy_index.exists() || legacy_docs.exists();
        if !legacy_present {
            return;
        }
        // If the destination already has content, the migration ran
        // before — don't overwrite.
        if new_root.join("index.json").exists() {
            return;
        }

        log::info!(
            "migrating legacy relay_documents layout into workspaces/{}/",
            WorkspaceId::single_tenant().as_str()
        );
        if let Err(e) = std::fs::create_dir_all(&new_root) {
            panic!("storage migration: create_dir_all {:?}: {}", new_root, e);
        }
        if legacy_index.exists() {
            let dest = new_root.join("index.json");
            if let Err(e) = std::fs::rename(&legacy_index, &dest) {
                panic!("storage migration: rename index.json: {}", e);
            }
        }
        if legacy_docs.exists() {
            let dest = new_root.join("docs");
            if let Err(e) = std::fs::rename(&legacy_docs, &dest) {
                panic!("storage migration: rename docs/: {}", e);
            }
        }
        log::info!("storage migration complete");
    }

    /// Path to a workspace's index file.
    fn index_path(&self, ws: &WorkspaceId) -> PathBuf {
        self.workspace_root(ws).join("index.json")
    }

    /// Path to a workspace's per-doc directory.
    fn workspace_root(&self, ws: &WorkspaceId) -> PathBuf {
        self.documents_dir.join("workspaces").join(ws.as_str())
    }

    /// Path to a single document file under its workspace.
    fn doc_path(&self, ws: &WorkspaceId, doc_id: &DocId) -> PathBuf {
        self.workspace_root(ws).join("docs").join(format!("{}.json", doc_id.as_str()))
    }

    /// Path to a document's binary `Y.Doc` sidecar (JP-108), next to its JSON.
    fn ydoc_path(&self, ws: &WorkspaceId, doc_id: &DocId) -> PathBuf {
        self.workspace_root(ws).join("docs").join(format!("{}.ydoc", doc_id.as_str()))
    }

    /// Write the binary `Y.Doc` sidecar (JP-108). `bytes` already carries the
    /// self-describing header (`sync::binary`); this layer is format-agnostic.
    /// Best-effort: callers log and retry on the next snapshot rather than
    /// failing a save. A snapshot writes through
    /// [`Self::persist_snapshot_sidecar`], which checks the document holding
    /// its save lock.
    pub fn persist_ydoc_binary(
        &self,
        ws: &WorkspaceId,
        doc_id: &DocId,
        bytes: &[u8],
    ) -> Result<(), String> {
        let _ = std::fs::create_dir_all(self.workspace_root(ws).join("docs"));
        write_atomic(&self.ydoc_path(ws, doc_id), bytes)
            .map_err(|e| format!("Write error: {}", e))?;
        // JP-231: refresh size/recency. No gen bump — json is the eviction gate;
        // restore is json-authoritative, a lagging ydoc is reconciled on hydrate.
        self.note_local_write(ws, doc_id, false);
        self.enqueue_mirror(MirrorOp::Put {
            ws: ws.clone(),
            doc_id: doc_id.clone(),
            ext: "ydoc",
        });
        Ok(())
    }

    /// Write a snapshot's sidecar ([`Self::persist_ydoc_binary`]) holding the
    /// document's save lock, as its body is ([`Self::persist_snapshot`]):
    /// only while the document is listed and not deleted, and `live` says
    /// the state is its live one. A delete removes the sidecar holding the
    /// lock, so none written after it comes back for a document later
    /// restored over the id to open as its own. The bytes are written and
    /// synced before the lock is taken, which is held only for the checks and
    /// the rename. Returns whether it was written.
    pub fn persist_snapshot_sidecar(
        &self,
        ws: &WorkspaceId,
        doc_id: &DocId,
        bytes: &[u8],
        live: &dyn Fn() -> bool,
    ) -> Result<bool, String> {
        let _ = std::fs::create_dir_all(self.workspace_root(ws).join("docs"));
        let staged = stage_atomic(&self.ydoc_path(ws, doc_id), bytes).map_err(|e| format!("Write error: {}", e))?;
        let _one_at_a_time = self.save_lock(ws, doc_id);
        if !self.snapshot_may_write(ws, doc_id, live) {
            return Ok(false);
        }
        self.at_window("sidecar-checked");
        staged.commit().map_err(|e| format!("Write error: {}", e))?;
        self.note_local_write(ws, doc_id, false);
        self.enqueue_mirror(MirrorOp::Put {
            ws: ws.clone(),
            doc_id: doc_id.clone(),
            ext: "ydoc",
        });
        Ok(true)
    }

    /// Whether a snapshot may write the document's state, checked holding its
    /// save lock: it is listed and not deleted, and `live` says the state is
    /// its live one.
    fn snapshot_may_write(&self, ws: &WorkspaceId, doc_id: &DocId, live: &dyn Fn() -> bool) -> bool {
        self.get_metadata(ws, doc_id).is_some() && !self.is_deleted(ws, doc_id) && live()
    }

    /// [`Self::push_recovery_point_bytes`] for a snapshot's empty-page guard,
    /// holding the document's save lock as the snapshot's writes are
    /// ([`Self::persist_snapshot_sidecar`]): a delete removes the versions
    /// holding the lock, so none kept after it comes back for a document later
    /// restored over the id. Returns whether a version was kept.
    pub fn push_snapshot_recovery_point(
        &self,
        ws: &WorkspaceId,
        doc_id: &DocId,
        bytes: &[u8],
        live: &dyn Fn() -> bool,
    ) -> bool {
        let _one_at_a_time = self.save_lock(ws, doc_id);
        if !self.snapshot_may_write(ws, doc_id, live) {
            return false;
        }
        self.at_window("version-checked");
        self.push_recovery_point_bytes(ws, doc_id, bytes)
    }

    /// Read a document's binary `Y.Doc` sidecar (JP-108), or `None` if there
    /// is none yet (pre-binary / MCP-created doc) or it can't be read.
    pub fn load_ydoc_binary(&self, ws: &WorkspaceId, doc_id: &DocId) -> Option<Vec<u8>> {
        std::fs::read(self.ydoc_path(ws, doc_id)).ok()
    }

    /// Directory holding a document's recovery points (JP-180), under its
    /// workspace next to the doc's JSON + sidecar.
    ///
    /// None for an id that isn't one plain path component (DSK-266): such an
    /// id names no folder of its own, so nothing reads, writes or removes
    /// version files for it.
    pub(crate) fn recovery_dir(&self, ws: &WorkspaceId, doc_id: &DocId) -> Option<PathBuf> {
        if !doc_id.is_plain_path_component() {
            log::warn!(
                "refusing version files for unsafe doc id {}/{:?}",
                ws.as_str(),
                doc_id.as_str()
            );
            return None;
        }
        Some(
            self.workspace_root(ws)
                .join("docs")
                .join("recovery")
                .join(doc_id.as_str()),
        )
    }

    /// Copy the current binary sidecar into the doc's recovery ring
    /// (JP-180/JP-185): periodically while a doc is edited, at session end,
    /// and just before a suspicious N→0 zeroing snapshot overwrites it.
    /// Best-effort: a missing source or any IO error is logged, never fatal.
    /// Retains the newest `recovery_ring` points.
    /// Whether a point was written: there's nothing to keep without a sidecar.
    pub fn push_recovery_point(&self, ws: &WorkspaceId, doc_id: &DocId) -> bool {
        self.push_point(ws, doc_id, false)
    }

    /// Keep `bytes`, a sidecar, as a new ordinary version (DSK-307): what the
    /// empty-page guard keeps of a document about to be emptied, from the
    /// sidecar it read or one built from the stored body. Nothing is written
    /// for a document being deleted. Returns whether a point was written.
    pub fn push_recovery_point_bytes(&self, ws: &WorkspaceId, doc_id: &DocId, bytes: &[u8]) -> bool {
        self.push_point_from(ws, doc_id, false, Some(bytes))
    }

    /// Whether the document has a binary sidecar on disk (DSK-307).
    #[cfg(test)]
    pub fn has_ydoc_binary(&self, ws: &WorkspaceId, doc_id: &DocId) -> bool {
        self.ydoc_path(ws, doc_id).exists()
    }

    /// Copy the current sidecar into the ring as a new point; `on_demand`
    /// marks it as a capture someone asked for (DSK-270). Returns whether a
    /// point was written.
    fn push_point(&self, ws: &WorkspaceId, doc_id: &DocId, on_demand: bool) -> bool {
        self.push_point_from(ws, doc_id, on_demand, None)
    }

    /// [`Self::push_point`] from `bytes` when given, rather than a copy of
    /// the current sidecar (DSK-307).
    fn push_point_from(&self, ws: &WorkspaceId, doc_id: &DocId, on_demand: bool, bytes: Option<&[u8]>) -> bool {
        let src = self.ydoc_path(ws, doc_id);
        if bytes.is_none() && !src.exists() {
            return false; // nothing persisted yet — nothing to back up
        }
        // A delete removes the body first and the versions after it, without
        // the snapshot lock: a version written once the body is gone would
        // make the folder again, with nothing left to remove it (DSK-307). A
        // copy needs the sidecar, which goes next, so only bytes check.
        if bytes.is_some() && !self.doc_path(ws, doc_id).exists() {
            return false;
        }
        let Some(dir) = self.recovery_dir(ws, doc_id) else {
            return false;
        };
        if let Err(e) = std::fs::create_dir_all(&dir) {
            log::warn!(
                "recovery dir create failed {}/{}: {}",
                ws.as_str(),
                doc_id.as_str(),
                e
            );
            return false;
        }
        let mut ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        // A point is never older than the newest one (DSK-270, R10). If the
        // server clock steps back, a point stamped from it would sort as the
        // oldest and be the first pruned, so versions would stop being kept.
        if let Some(newest) = self.newest_recovery_point(ws, doc_id) {
            ts = ts.max(newest.created_at.saturating_add(1));
        }
        let version = self
            .get_metadata(ws, doc_id)
            .and_then(|m| m.server_version)
            .unwrap_or(0);
        // Two captures inside the same millisecond at the same version would
        // collide on the filename and silently overwrite — nudge forward. A
        // name whose on-demand marker was left behind (a removal that failed)
        // is taken too: the marker would make a new ordinary point on-demand,
        // and the next opening of Version history would replace it (DSK-309).
        let mut dest = dir.join(format!("{ts}-v{version}.ydoc"));
        while dest.exists() || dest.with_extension(ON_DEMAND_MARKER).exists() {
            ts += 1;
            dest = dir.join(format!("{ts}-v{version}.ydoc"));
        }
        let written = match bytes {
            Some(bytes) => std::fs::write(&dest, bytes),
            None => std::fs::copy(&src, &dest).map(|_| ()),
        };
        if let Err(e) = written {
            log::warn!(
                "recovery point copy failed {}/{}: {}",
                ws.as_str(),
                doc_id.as_str(),
                e
            );
            return false;
        }
        if on_demand {
            // Marked before pruning, so the prune doesn't count it.
            let marker = dest.with_extension(ON_DEMAND_MARKER);
            if let Err(e) = std::fs::write(&marker, b"") {
                log::warn!("on-demand marker write failed {}/{}: {}", ws.as_str(), doc_id.as_str(), e);
            }
        }
        // Before pruning: a point recorded and then pruned at once leaves no
        // trace, but one pruned before it was recorded would linger.
        if let (Some(observer), Some(id)) = (&self.version_observer, point_id(&dest)) {
            match std::fs::read(&dest) {
                Ok(bytes) => observer.version_added(ws, doc_id, &id, &bytes),
                Err(e) => log::warn!("recovery point read failed {}/{}: {}", ws.as_str(), doc_id.as_str(), e),
            }
        }
        self.prune_recovery_points(ws, doc_id, &dir);
        true
    }

    /// Keep version `point_id` of a document out of every prune until the
    /// returned guard is dropped (DSK-311). A restore holds it on the version
    /// it restores: the "before-restore" version it takes, or any other
    /// capture meanwhile, could otherwise push that version out of a full
    /// ring. The restore would fail, and the files only that version refers
    /// to would be released, while the restore was putting them back.
    pub fn protect_point(&self, ws: &WorkspaceId, doc_id: &DocId, point_id: &str) -> ProtectedPoint<'_> {
        let key = (ws.as_str().to_string(), doc_id.as_str().to_string(), point_id.to_string());
        let mut protected = self.protected_points.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        *protected.entry(key.clone()).or_insert(0) += 1;
        ProtectedPoint { store: self, key }
    }

    /// The ids of a document's versions a restore is reading (DSK-311).
    fn protected_point_ids(&self, ws: &WorkspaceId, doc_id: &DocId) -> HashSet<String> {
        let protected = self.protected_points.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        protected
            .keys()
            .filter(|(w, d, _)| w == ws.as_str() && d == doc_id.as_str())
            .map(|(_, _, id)| id.clone())
            .collect()
    }

    /// Drop all but the newest `recovery_ring` recovery points in `dir`.
    /// Filenames lead with the millisecond timestamp, so a lexical sort is
    /// chronological. An on-demand point (DSK-270) isn't counted: at most one
    /// is kept, beside the ring, so asking for one never pushes an older
    /// version out.
    fn prune_recovery_points(&self, ws: &WorkspaceId, doc_id: &DocId, dir: &std::path::Path) {
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        let mut removed: Vec<String> = Vec::new();
        let mut files: Vec<PathBuf> = entries
            .filter_map(|e| e.ok().map(|e| e.path()))
            .filter(|p| p.extension().is_some_and(|x| x == "ydoc"))
            .collect();
        files.sort();
        // A version a restore is reading is neither counted nor removed
        // (DSK-311): the ring holds one more until the restore ends.
        let protected = self.protected_point_ids(ws, doc_id);
        files.retain(|p| point_id(p).is_none_or(|id| !protected.contains(&id)));
        let (on_demand, regular): (Vec<PathBuf>, Vec<PathBuf>) =
            files.into_iter().partition(|p| p.with_extension(ON_DEMAND_MARKER).exists());
        if regular.len() > self.recovery_ring {
            for p in &regular[..regular.len() - self.recovery_ring] {
                let _ = std::fs::remove_file(p);
                removed.extend(point_id(p));
            }
        }
        // Keep only the newest on-demand point: a new one replaces the last.
        if on_demand.len() > 1 {
            for p in &on_demand[..on_demand.len() - 1] {
                remove_point(p);
                removed.extend(point_id(p));
            }
        }
        if let Some(observer) = &self.version_observer {
            if !removed.is_empty() {
                observer.versions_removed(ws, doc_id, &removed);
            }
        }
    }

    /// Capture the current sidecar as an on-demand point unless it's
    /// the same document as the newest point (DSK-270). It replaces the previous
    /// on-demand point, so repeated captures (opening Version history again
    /// and again) can't push older versions out. Returns whether a point was
    /// written.
    pub fn push_on_demand_point_if_changed(&self, ws: &WorkspaceId, doc_id: &DocId) -> bool {
        if !self.sidecar_differs_from_newest_point(ws, doc_id) {
            return false;
        }
        // The new point is written first; the prune then keeps only the
        // newest on-demand point, so a failed copy can't lose the old one.
        self.push_point(ws, doc_id, true)
    }

    /// Whether the current sidecar exists and holds another document than the
    /// newest point. Compared as documents, not as bytes (DSK-313): those
    /// differ each time a document is loaded, so every reading of a diagram
    /// added a version, and enough of them pushed out its whole history.
    fn sidecar_differs_from_newest_point(&self, ws: &WorkspaceId, doc_id: &DocId) -> bool {
        let src = self.ydoc_path(ws, doc_id);
        if !src.exists() {
            return false; // nothing persisted yet — nothing to back up
        }
        let Some(dir) = self.recovery_dir(ws, doc_id) else {
            return false;
        };
        let Some(newest) = self.newest_recovery_point(ws, doc_id) else {
            return true;
        };
        match (std::fs::read(&src), std::fs::read(dir.join(format!("{}.ydoc", newest.id)))) {
            (Ok(now), Ok(kept)) => !crate::sync::same_document(&now, &kept),
            _ => true,
        }
    }

    /// The newest recovery point for a doc, if any (JP-185 capture gating).
    pub fn newest_recovery_point(&self, ws: &WorkspaceId, doc_id: &DocId) -> Option<RecoveryPoint> {
        self.list_recovery_points(ws, doc_id).into_iter().next()
    }

    /// Push a recovery point unless the newest existing point already holds
    /// the current sidecar's document (JP-185 session-end capture).
    /// `serverVersion` can't discriminate here — quiet CRDT snapshots preserve
    /// it — so the two are compared ([`crate::sync::same_document`]). Returns
    /// whether a point now holds the state as an ordinary version.
    ///
    /// When the identical newest point is an on-demand one (opening Version
    /// history saved it), it's made ordinary instead of skipped (DSK-309): the
    /// next opening replaces an on-demand point, and the state this capture is
    /// for (a session's end, what a restore is about to replace) would go.
    pub fn push_recovery_point_if_changed(&self, ws: &WorkspaceId, doc_id: &DocId) -> bool {
        self.capture_if_changed(ws, doc_id) != CaptureOutcome::Unchanged
    }

    /// [`Self::push_recovery_point_if_changed`], saying what it did: a new
    /// version written, the identical on-demand version kept as an ordinary
    /// one, or nothing to do.
    pub fn capture_if_changed(&self, ws: &WorkspaceId, doc_id: &DocId) -> CaptureOutcome {
        if !self.ydoc_path(ws, doc_id).exists() {
            return CaptureOutcome::Unchanged; // nothing persisted yet: nothing to keep
        }
        if self.sidecar_differs_from_newest_point(ws, doc_id) {
            return self.written(self.push_point(ws, doc_id, false));
        }
        self.keep_newest_on_demand_point(ws, doc_id)
    }

    fn written(&self, wrote: bool) -> CaptureOutcome {
        if wrote { CaptureOutcome::Written } else { CaptureOutcome::Unchanged }
    }

    /// Make the newest point an ordinary version when it's an on-demand one
    /// (DSK-270, DSK-309): its marker goes, so the next on-demand capture can't
    /// replace it, and it counts in the ring from now on, which is pruned as
    /// for a new point. Its id and bytes don't change, so what the version
    /// refers to stays recorded. If that can't be done (the marker won't go,
    /// or a concurrent capture replaced the point meanwhile), the state is
    /// written as a new ordinary version instead.
    fn keep_newest_on_demand_point(&self, ws: &WorkspaceId, doc_id: &DocId) -> CaptureOutcome {
        let (Some(newest), Some(dir)) = (self.newest_recovery_point(ws, doc_id), self.recovery_dir(ws, doc_id)) else {
            return CaptureOutcome::Unchanged;
        };
        let marker = dir.join(format!("{}.{ON_DEMAND_MARKER}", newest.id));
        if !marker.exists() {
            return CaptureOutcome::Unchanged; // already an ordinary version
        }
        if let Err(e) = std::fs::remove_file(&marker) {
            log::warn!("on-demand marker remove failed {}/{}: {}", ws.as_str(), doc_id.as_str(), e);
        }
        let point = dir.join(format!("{}.ydoc", newest.id));
        if marker.exists() || !point.exists() {
            return self.written(self.push_point(ws, doc_id, false));
        }
        self.prune_recovery_points(ws, doc_id, &dir);
        CaptureOutcome::Kept
    }

    /// The newest ordinary version, passing over an on-demand one: what the
    /// periodic capture measures its interval from (DSK-309). Measured from an
    /// on-demand version, opening Version history more often than the
    /// interval would hold periodic versions off indefinitely, while each
    /// opening replaced the last.
    pub fn newest_regular_recovery_point(&self, ws: &WorkspaceId, doc_id: &DocId) -> Option<RecoveryPoint> {
        let dir = self.recovery_dir(ws, doc_id)?;
        self.list_recovery_points(ws, doc_id)
            .into_iter()
            .find(|p| !dir.join(format!("{}.{ON_DEMAND_MARKER}", p.id)).exists())
    }

    /// Read one recovery point's raw binary `.ydoc` bytes by its filename stem
    /// (`<createdAtMs>-v<serverVersion>`), JP-183. `None` if the id is malformed,
    /// absent, or pruned. The caller validates the stem shape (no path
    /// separators) before calling; the join here also can't escape the recovery
    /// dir because a stem containing `/` or `..` won't match an actual file.
    pub fn read_recovery_point(
        &self,
        ws: &WorkspaceId,
        doc_id: &DocId,
        point_id: &str,
    ) -> Option<Vec<u8>> {
        let path = self.recovery_dir(ws, doc_id)?.join(format!("{point_id}.ydoc"));
        std::fs::read(path).ok()
    }

    /// Copy a document's recovery ring to another doc id (JP-183) so a restored
    /// doc inherits its source's backup history (you can restore further back
    /// after a restore). Best-effort: per-file errors are logged, never fatal.
    pub fn copy_recovery_ring(&self, ws: &WorkspaceId, from: &DocId, to: &DocId) {
        let (Some(src), Some(dest_dir)) = (self.recovery_dir(ws, from), self.recovery_dir(ws, to)) else {
            return;
        };
        let Ok(entries) = std::fs::read_dir(&src) else {
            return;
        };
        if std::fs::create_dir_all(&dest_dir).is_err() {
            return;
        }
        for e in entries.flatten() {
            let p = e.path();
            if p.extension().is_some_and(|x| x == "ydoc" || x == ON_DEMAND_MARKER) {
                if let Some(name) = p.file_name() {
                    let _ = std::fs::copy(&p, dest_dir.join(name));
                }
            }
        }
        if let Some(observer) = &self.version_observer {
            observer.versions_copied(ws, from, to);
        }
    }

    /// List a document's recovery points (JP-180), newest first. Empty when the
    /// doc has never been backed up or the directory can't be read.
    pub fn list_recovery_points(&self, ws: &WorkspaceId, doc_id: &DocId) -> Vec<RecoveryPoint> {
        let Some(dir) = self.recovery_dir(ws, doc_id) else {
            return Vec::new();
        };
        let Ok(entries) = std::fs::read_dir(&dir) else {
            return Vec::new();
        };
        let mut points: Vec<RecoveryPoint> = entries
            .filter_map(|e| e.ok())
            .filter_map(|e| {
                let path = e.path();
                if path.extension().is_none_or(|x| x != "ydoc") {
                    return None;
                }
                // Stem is `<createdAtMs>-v<serverVersion>`.
                let stem = path.file_stem()?.to_str()?.to_string();
                let (ts_str, ver_str) = stem.split_once("-v")?;
                let created_at = ts_str.parse::<u64>().ok()?;
                let server_version = ver_str.parse::<u64>().ok()?;
                let size_bytes = e.metadata().map(|m| m.len()).unwrap_or(0);
                Some(RecoveryPoint {
                    id: stem,
                    created_at,
                    server_version,
                    size_bytes,
                })
            })
            .collect();
        points.sort_by(|a, b| b.created_at.cmp(&a.created_at));
        points
    }

    /// Walk `workspaces/*` and load every workspace's `index.json` into
    /// the in-memory map. Best-effort — missing or malformed index files
    /// surface as empty maps.
    fn preload_all_workspace_indexes(&self) {
        let workspaces_root = self.documents_dir.join("workspaces");
        let Ok(entries) = std::fs::read_dir(&workspaces_root) else { return };
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            let name = match path.file_name().and_then(|n| n.to_str()) {
                Some(s) => s.to_string(),
                None => continue,
            };
            // Reuse the path-traversal validator: an attacker-supplied
            // directory like `workspaces/../etc` is rejected and the
            // entry is silently skipped, which is the safest behavior
            // on load.
            let Some(ws) = WorkspaceId::from_configured(&name) else { continue };
            self.load_workspace_index(&ws);
            self.load_workspace_collections(&ws);
            self.load_workspace_style_profiles(&ws);
            self.load_workspace_published(&ws);
            self.load_workspace_deleted_ids(&ws);
        }
    }

    /// Load a single workspace's index from disk into memory. No-op if
    /// the file is missing or unparseable — the in-memory map for that
    /// workspace stays at whatever it was (empty on first touch).
    fn load_workspace_index(&self, ws: &WorkspaceId) {
        let path = self.index_path(ws);
        let Ok(data) = std::fs::read_to_string(&path) else { return };
        let Ok(mut parsed) = serde_json::from_str::<HashMap<String, DocumentMetadata>>(&data) else {
            log::warn!("index for workspace {} is malformed — leaving empty", ws.as_str());
            return;
        };
        // JP-349 backfill: pre-JP-349 entries lack `prose_page_count` and their
        // `page_count` is canvas-only — so without this an existing (cold) doc
        // would keep reporting the canvas-only count, the very thing JP-349
        // fixes. Re-derive both from the local body. Best-effort: an
        // evicted-to-R2 body that isn't local stays `None` until its next save
        // (acceptable pre-GA). `meta.id` is the doc's `DocId`, so no key parse.
        let mut backfilled = false;
        for meta in parsed.values_mut() {
            // JP-443 backfill: pre-JP-443 entries lack `size_bytes` — derive it
            // from the local body's on-disk length (`write_atomic` writes
            // exactly the serialized bytes, so the stat is exact). An
            // evicted-to-R2 body stays `None` until its next save/restore; the
            // save gate is deliberately lenient for that case.
            if meta.size_bytes.is_none() {
                if let Ok(m) = std::fs::metadata(self.doc_path(ws, &meta.id)) {
                    meta.size_bytes = Some(m.len());
                    backfilled = true;
                }
            }
            if meta.prose_page_count.is_some() {
                continue;
            }
            let path = self.doc_path(ws, &meta.id);
            if let Some(body) = std::fs::read_to_string(&path)
                .ok()
                .and_then(|d| serde_json::from_str::<serde_json::Value>(&d).ok())
            {
                let (canvas, prose) = Self::page_counts_of(&body);
                meta.page_count = (canvas + prose).max(1);
                meta.prose_page_count = Some(prose);
                backfilled = true;
            }
        }
        let ids: Vec<String> = parsed.keys().cloned().collect();
        if let Ok(mut current) = self.index.write() {
            current.insert(ws.clone(), parsed);
        }
        // Persist the backfilled counts once (raw file write, no R2 enqueue) so
        // subsequent boots skip the re-derive. Best-effort — a failure just
        // means we re-derive next boot.
        if backfilled {
            if let Err(e) = self.write_workspace_index_file(ws) {
                log::warn!("JP-349 index backfill persist failed for {}: {}", ws.as_str(), e);
            }
        }
        // JP-231: seed working-set cache state for these docs (idempotent).
        self.seed_cache_for_workspace(ws, &ids);
    }

    /// Write a single workspace's index to disk. The raw file write with **no**
    /// R2 enqueue — used by the restore path (`install_restored_doc`) so a
    /// restore doesn't re-upload (and risk clobbering a newer R2 copy).
    fn write_workspace_index_file(&self, ws: &WorkspaceId) -> Result<(), String> {
        // JP-230: serialize index writes so two interleaved writers can't drop an
        // entry (a stale snapshot's write landing after a fresher one). The
        // snapshot is taken **under** this lock, so each serialized write flushes
        // the latest complete in-memory map. Poisoned-lock recovery: take the
        // inner guard anyway — the data it guards is `()`, never corrupt.
        let _guard = self
            .index_write_lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let snapshot = {
            let index = self.index.read().map_err(|e| e.to_string())?;
            index.get(ws).cloned().unwrap_or_default()
        };
        let json = serde_json::to_string_pretty(&snapshot)
            .map_err(|e| format!("Serialize error: {}", e))?;
        // Ensure the workspace dir exists before writing.
        let _ = std::fs::create_dir_all(self.workspace_root(ws).join("docs"));
        write_atomic(&self.index_path(ws), json.as_bytes())
            .map_err(|e| format!("Write error: {}", e))?;
        Ok(())
    }

    /// Persist a single workspace's index back to disk and mirror it to R2
    /// (JP-200). The single chokepoint for `PutIndex` enqueues — index mirroring
    /// is never duplicated by the per-doc write paths that call this.
    ///
    /// Never for a workspace that wasn't restored (DSK-314): what's here lists
    /// only what this machine has seen. In storage it would replace the list of
    /// everything, and on the volume it would pass for that after a restart.
    fn save_workspace_index(&self, ws: &WorkspaceId) -> Result<(), String> {
        if self.restorer.get().is_some() && !self.is_restored(ws) {
            log::error!("index for workspace {} not saved: the workspace was never restored", ws.as_str());
            return Ok(());
        }
        self.write_workspace_index_file(ws)?;
        self.enqueue_mirror(MirrorOp::PutIndex { ws: ws.clone() });
        Ok(())
    }

    // ── Collection definitions registry (`collections.json`) ──────────────────

    /// Path to a workspace's collection-definitions file.
    fn collections_path(&self, ws: &WorkspaceId) -> PathBuf {
        self.workspace_root(ws).join("collections.json")
    }

    /// Load a single workspace's collection definitions from disk into memory.
    /// No-op (leaves the in-memory entry untouched) if the file is missing or
    /// unparseable — collections are client-authoritative and re-pushed on change.
    fn load_workspace_collections(&self, ws: &WorkspaceId) {
        let path = self.collections_path(ws);
        let Ok(data) = std::fs::read_to_string(&path) else { return };
        let Some(registry) = parse_collections_file(&data) else {
            log::warn!("collections for workspace {} are malformed — leaving empty", ws.as_str());
            return;
        };
        if let Ok(mut current) = self.collections.write() {
            current.insert(ws.clone(), registry);
        }
    }

    /// Snapshot the in-memory registry for a workspace and write it to disk in
    /// the version-wrapper shape. A wholesale replace (the client PUTs the full
    /// set), so unlike the index there's no per-entry merge race; the
    /// `index_write_lock` still serializes concurrent file writes for this
    /// workspace's sidecars.
    fn write_workspace_collections_file(&self, ws: &WorkspaceId) -> Result<(), String> {
        let _guard = self
            .index_write_lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let snapshot = {
            let collections = self.collections.read().map_err(|e| e.to_string())?;
            collections.get(ws).cloned().unwrap_or_default()
        };
        let file = CollectionsFile { version: snapshot.version, collections: snapshot.defs };
        let json = serde_json::to_string_pretty(&file)
            .map_err(|e| format!("Serialize error: {}", e))?;
        let _ = std::fs::create_dir_all(self.workspace_root(ws));
        write_atomic(&self.collections_path(ws), json.as_bytes())
            .map_err(|e| format!("Write error: {}", e))?;
        Ok(())
    }

    /// Read a workspace's `collections.json` bytes off the local volume for the
    /// mirror worker. `None` if absent/unreadable.
    pub fn read_workspace_collections_bytes(&self, ws: &WorkspaceId) -> Option<Vec<u8>> {
        std::fs::read(self.collections_path(ws)).ok()
    }

    /// List a workspace's collection definitions (sorted by `order`).
    pub fn list_collections(&self, ws: &WorkspaceId) -> Vec<CollectionDef> {
        self.collections_snapshot(ws).0
    }

    /// A workspace's definitions (sorted by `order`) plus the registry version,
    /// for the GET handler's optimistic-concurrency handshake (JP-424).
    pub fn collections_snapshot(&self, ws: &WorkspaceId) -> (Vec<CollectionDef>, u64) {
        let registry = self
            .collections
            .read()
            .ok()
            .and_then(|c| c.get(ws).cloned())
            .unwrap_or_default();
        let mut defs = registry.defs;
        defs.sort_by_key(|c| c.order);
        (defs, registry.version)
    }

    /// Whether a workspace's registry has been loaded or probed (key presence —
    /// an empty entry counts). Gates the cold-start R2 restore so an emptied
    /// registry isn't re-fetched from a stale mirror (JP-424).
    pub fn has_workspace_collections_loaded(&self, ws: &WorkspaceId) -> bool {
        self.collections.read().ok().is_some_and(|c| c.contains_key(ws))
    }

    /// Ensure a workspace has an in-memory registry entry (default empty, v0).
    /// Called once the cold-start restore attempt has run — hit or miss — so
    /// repeated reads don't re-probe R2.
    pub fn memoize_collections_probe(&self, ws: &WorkspaceId) {
        if let Ok(mut current) = self.collections.write() {
            current.entry(ws.clone()).or_default();
        }
    }

    /// Replace a workspace's collection definitions wholesale (the editor owns
    /// the set and PUTs it whole). When `expected` is `Some`, the write only
    /// lands if it matches the current registry version (optimistic concurrency,
    /// JP-424) — a mismatch returns the current state for the client to rebase
    /// onto. `None` preserves the legacy blind write. Every accepted write bumps
    /// the version, persists locally, and mirrors to R2.
    pub fn set_collections(
        &self,
        ws: &WorkspaceId,
        defs: Vec<CollectionDef>,
        expected: Option<u64>,
    ) -> Result<SetCollectionsOutcome, String> {
        let version = {
            let mut current = self.collections.write().map_err(|e| e.to_string())?;
            let entry = current.entry(ws.clone()).or_default();
            if let Some(expected) = expected {
                if expected != entry.version {
                    let mut defs = entry.defs.clone();
                    defs.sort_by_key(|c| c.order);
                    return Ok(SetCollectionsOutcome::VersionConflict {
                        current_version: entry.version,
                        current: defs,
                    });
                }
            }
            entry.version += 1;
            entry.defs = defs;
            entry.version
        };
        self.write_workspace_collections_file(ws)?;
        self.enqueue_mirror(MirrorOp::PutCollections { ws: ws.clone() });
        Ok(SetCollectionsOutcome::Updated { version })
    }

    /// Restore a workspace's collection definitions from R2, once, if this
    /// machine has none. Asked by presence, not emptiness (JP-424): a registry
    /// emptied here isn't brought back. That storage has none is remembered on
    /// the volume, as an empty list, so after a restart nothing here waits on
    /// storage again (DSK-314). A read that fails isn't remembered: the next one
    /// asks again.
    pub async fn restore_workspace_collections_from<S: DocObjectStore>(
        &self,
        store: &S,
        ws: &WorkspaceId,
    ) -> Result<(), StorageUnreadable> {
        if self.has_workspace_collections_loaded(ws) {
            return Ok(());
        }
        let read = store.get_workspace_collections(ws).await;
        // It may have been set here while storage was being read.
        if !self.has_workspace_collections_loaded(ws) {
            let parses = |text: &str| parse_collections_file(text).is_some();
            if self.install_restored_file(ws, &self.collections_path(ws), read, parses)? {
                self.load_workspace_collections(ws);
            } else if let Err(e) = self.write_workspace_collections_file(ws) {
                log::warn!("restore: write collections of workspace {}: {}", ws.as_str(), e);
            }
        }
        self.memoize_collections_probe(ws);
        Ok(())
    }

    // ── Style-profile registry (`style-profiles.json`) ────────────────────────
    //
    // Same contract as the collections registry above: client-authoritative,
    // wholesale PUT, version-gated writes, atomic local write + R2 mirror. The
    // one addition is `bytes` — the serialized file size, which is this
    // workspace's `config` contribution to the storage meter.

    /// Path to a workspace's style-profile registry file.
    fn style_profiles_path(&self, ws: &WorkspaceId) -> PathBuf {
        self.workspace_root(ws).join("style-profiles.json")
    }

    /// Load one workspace's style profiles from disk into memory. No-op if the
    /// file is missing or unparseable — the set is client-authoritative and
    /// re-pushed on the next mutation.
    fn load_workspace_style_profiles(&self, ws: &WorkspaceId) {
        let path = self.style_profiles_path(ws);
        let Ok(data) = std::fs::read_to_string(&path) else { return };
        let Some(registry) = parse_style_profiles_file(&data) else {
            log::warn!(
                "style profiles for workspace {} are malformed — leaving empty",
                ws.as_str()
            );
            return;
        };
        if let Ok(mut current) = self.style_profiles.write() {
            current.insert(ws.clone(), registry);
        }
    }

    /// Persist the in-memory registry in version-wrapper shape and record the
    /// serialized size back onto the entry, so `workspace_config_bytes` is a
    /// field read rather than a re-serialization on every usage request.
    fn write_workspace_style_profiles_file(&self, ws: &WorkspaceId) -> Result<(), String> {
        let _guard = self
            .index_write_lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let snapshot = {
            let registry = self.style_profiles.read().map_err(|e| e.to_string())?;
            registry.get(ws).cloned().unwrap_or_default()
        };
        let file = StyleProfilesFile {
            version: snapshot.version,
            profiles: snapshot.profiles,
        };
        let json =
            serde_json::to_string_pretty(&file).map_err(|e| format!("Serialize error: {}", e))?;
        let _ = std::fs::create_dir_all(self.workspace_root(ws));
        write_atomic(&self.style_profiles_path(ws), json.as_bytes())
            .map_err(|e| format!("Write error: {}", e))?;
        if let Ok(mut current) = self.style_profiles.write() {
            if let Some(entry) = current.get_mut(ws) {
                entry.bytes = json.len() as u64;
            }
        }
        Ok(())
    }

    /// Read a workspace's `style-profiles.json` bytes off the local volume for
    /// the mirror worker. `None` if absent/unreadable.
    pub fn read_workspace_style_profiles_bytes(&self, ws: &WorkspaceId) -> Option<Vec<u8>> {
        std::fs::read(self.style_profiles_path(ws)).ok()
    }

    /// A workspace's profiles plus the registry version, for the GET handler's
    /// optimistic-concurrency handshake.
    pub fn style_profiles_snapshot(&self, ws: &WorkspaceId) -> (Vec<StyleProfileDef>, u64) {
        let registry = self
            .style_profiles
            .read()
            .ok()
            .and_then(|c| c.get(ws).cloned())
            .unwrap_or_default();
        (registry.profiles, registry.version)
    }

    /// The `config` share of one workspace's storage meter: the serialized size
    /// of its style-profile registry. Zero when the workspace has none.
    pub fn workspace_config_bytes(&self, ws: &WorkspaceId) -> u64 {
        self.style_profiles
            .read()
            .ok()
            .and_then(|c| c.get(ws).filter(|r| !r.profiles.is_empty()).map(|r| r.bytes))
            .unwrap_or(0)
    }

    /// Config bytes across all workspaces (pod-wide, for `/metrics`).
    pub fn total_config_bytes(&self) -> u64 {
        self.style_profiles
            .read()
            .map(|c| c.values().filter(|r| !r.profiles.is_empty()).map(|r| r.bytes).sum())
            .unwrap_or(0)
    }

    /// Whether a workspace's registry has been loaded or probed (key presence).
    /// Gates the cold-start R2 restore so an emptied registry isn't re-fetched
    /// from a stale mirror.
    pub fn has_workspace_style_profiles_loaded(&self, ws: &WorkspaceId) -> bool {
        self.style_profiles.read().ok().is_some_and(|c| c.contains_key(ws))
    }

    /// Ensure an in-memory entry exists (default empty, v0) once the cold-start
    /// restore attempt has run — hit or miss — so reads don't re-probe R2.
    pub fn memoize_style_profiles_probe(&self, ws: &WorkspaceId) {
        if let Ok(mut current) = self.style_profiles.write() {
            current.entry(ws.clone()).or_default();
        }
    }

    /// Replace a workspace's style profiles wholesale. When `expected` is
    /// `Some`, the write only lands if it matches the current registry version
    /// — a mismatch returns the current state for the client to rebase onto.
    /// Every accepted write bumps the version, persists locally, and mirrors.
    pub fn set_style_profiles(
        &self,
        ws: &WorkspaceId,
        profiles: Vec<StyleProfileDef>,
        expected: Option<u64>,
    ) -> Result<SetStyleProfilesOutcome, String> {
        let version = {
            let mut current = self.style_profiles.write().map_err(|e| e.to_string())?;
            let entry = current.entry(ws.clone()).or_default();
            if let Some(expected) = expected {
                if expected != entry.version {
                    return Ok(SetStyleProfilesOutcome::VersionConflict {
                        current_version: entry.version,
                        current: entry.profiles.clone(),
                    });
                }
            }
            entry.version += 1;
            entry.profiles = profiles;
            entry.version
        };
        self.write_workspace_style_profiles_file(ws)?;
        self.enqueue_mirror(MirrorOp::PutStyleProfiles { ws: ws.clone() });
        Ok(SetStyleProfilesOutcome::Updated { version })
    }

    /// The serialized size a candidate profile set *would* occupy, so the
    /// handler can gate on quota before committing the write. Mirrors exactly
    /// what `write_workspace_style_profiles_file` persists.
    pub fn projected_style_profiles_bytes(
        &self,
        ws: &WorkspaceId,
        profiles: &[StyleProfileDef],
    ) -> u64 {
        let version = self
            .style_profiles
            .read()
            .ok()
            .and_then(|c| c.get(ws).map(|r| r.version))
            .unwrap_or(0);
        let file = StyleProfilesFile {
            version: version.saturating_add(1),
            profiles: profiles.to_vec(),
        };
        serde_json::to_string_pretty(&file)
            .map(|s| s.len() as u64)
            .unwrap_or(0)
    }

    /// Restore a workspace's style profiles from R2 if this machine has none,
    /// as [`Self::restore_workspace_collections_from`] does.
    pub async fn restore_workspace_style_profiles_from<S: DocObjectStore>(
        &self,
        store: &S,
        ws: &WorkspaceId,
    ) -> Result<(), StorageUnreadable> {
        if self.has_workspace_style_profiles_loaded(ws) {
            return Ok(());
        }
        let read = store.get_workspace_style_profiles(ws).await;
        // It may have been set here while storage was being read.
        if !self.has_workspace_style_profiles_loaded(ws) {
            let parses = |text: &str| parse_style_profiles_file(text).is_some();
            if self.install_restored_file(ws, &self.style_profiles_path(ws), read, parses)? {
                self.load_workspace_style_profiles(ws);
            } else if let Err(e) = self.write_workspace_style_profiles_file(ws) {
                log::warn!("restore: write style_profiles of workspace {}: {}", ws.as_str(), e);
            }
        }
        self.memoize_style_profiles_probe(ws);
        Ok(())
    }

    // ── Published-projection registry (`published.json`) ──────────────────────
    //
    // Which documents have a public projection artifact under `public/`, how
    // many bytes it holds (metered), and the source `modified_at` it froze.
    // Same lifecycle as the collections registry: local file + object-store
    // mirror + presence-keyed cold restore. Unlike collections the content is
    // relay-authoritative — only the publish/unpublish handlers write it.

    /// Path to a workspace's published-registry file.
    fn published_path(&self, ws: &WorkspaceId) -> PathBuf {
        self.workspace_root(ws).join("published.json")
    }

    /// Directory holding a workspace's public projection artifacts.
    fn public_dir(&self, ws: &WorkspaceId) -> PathBuf {
        self.workspace_root(ws).join("public")
    }

    /// Local path of a doc's public artifact (`public/<id>.json`).
    pub fn public_doc_path(&self, ws: &WorkspaceId, doc_id: &DocId) -> PathBuf {
        self.public_dir(ws).join(format!("{}.json", doc_id.as_str()))
    }

    /// Local path of a doc's public manifest (`public/<id>.manifest.json`).
    pub fn public_manifest_path(&self, ws: &WorkspaceId, doc_id: &DocId) -> PathBuf {
        self.public_dir(ws).join(format!("{}.manifest.json", doc_id.as_str()))
    }

    /// Load a single workspace's published registry from disk into memory.
    /// No-op if the file is missing or unparseable.
    fn load_workspace_published(&self, ws: &WorkspaceId) {
        let path = self.published_path(ws);
        let Ok(data) = std::fs::read_to_string(&path) else { return };
        let Some(registry) = parse_published_file(&data) else {
            log::warn!(
                "published registry for workspace {} is malformed — leaving empty",
                ws.as_str()
            );
            return;
        };
        if let Ok(mut current) = self.published.write() {
            current.insert(ws.clone(), registry);
        }
    }

    /// Snapshot the in-memory published registry for a workspace and write it
    /// to disk. `index_write_lock` serializes sidecar writes, as elsewhere.
    fn write_workspace_published_file(&self, ws: &WorkspaceId) -> Result<(), String> {
        let _guard = self
            .index_write_lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let snapshot = {
            let published = self.published.read().map_err(|e| e.to_string())?;
            published.get(ws).cloned().unwrap_or_default()
        };
        let json = serde_json::to_string_pretty(&snapshot)
            .map_err(|e| format!("Serialize error: {}", e))?;
        let _ = std::fs::create_dir_all(self.workspace_root(ws));
        write_atomic(&self.published_path(ws), json.as_bytes())
            .map_err(|e| format!("Write error: {}", e))
    }

    /// Read a workspace's `published.json` bytes off the local volume (for the
    /// object-store upload). `None` if absent/unreadable.
    pub fn read_workspace_published_bytes(&self, ws: &WorkspaceId) -> Option<Vec<u8>> {
        std::fs::read(self.published_path(ws)).ok()
    }

    /// A doc's published entry, if any.
    pub fn published_entry(&self, ws: &WorkspaceId, doc_id: &DocId) -> Option<PublishedEntry> {
        self.published
            .read()
            .ok()
            .and_then(|p| p.get(ws).and_then(|r| r.entries.get(doc_id.as_str()).cloned()))
    }

    /// The workspaces whose published registry is loaded, with the documents
    /// each has published (DSK-296: the startup backfill reads what their
    /// copies list). A workspace absent here is unknown, not empty, and so is one
    /// that never published: its list may be the empty one a restore leaves when
    /// storage has none (DSK-314).
    pub fn published_docs(&self) -> Vec<(WorkspaceId, Vec<DocId>)> {
        self.published
            .read()
            .map(|p| {
                p.iter()
                    .filter(|(_, registry)| registry.version > 0 || !registry.entries.is_empty())
                    .map(|(ws, registry)| {
                        let docs = registry
                            .entries
                            .keys()
                            .filter_map(|id| DocId::from_http_path(id.clone()).ok())
                            .collect();
                        (ws.clone(), docs)
                    })
                    .collect()
            })
            .unwrap_or_default()
    }

    /// The blob hashes a published copy lists, read from its manifest on the
    /// volume (DSK-296). `None` when the manifest isn't here (a registry
    /// restored from the object store brings no manifests back) or can't be
    /// read: the caller keeps what it recorded.
    pub fn published_manifest_hashes(&self, ws: &WorkspaceId, doc_id: &DocId) -> Option<HashSet<String>> {
        let data = std::fs::read_to_string(self.public_manifest_path(ws, doc_id)).ok()?;
        let manifest: serde_json::Value = serde_json::from_str(&data).ok()?;
        crate::server::publish::manifest_blob_hashes(&manifest)
    }

    /// Total artifact bytes a workspace has published — these count toward the
    /// storage meter beside blob bytes and live doc bytes. `exclude` omits one
    /// doc's current entry, for the check that *replaces* that entry.
    pub fn published_bytes_total(&self, ws: &WorkspaceId, exclude: Option<&DocId>) -> u64 {
        self.published
            .read()
            .ok()
            .and_then(|p| {
                p.get(ws).map(|r| {
                    r.entries
                        .iter()
                        .filter(|(id, _)| exclude.map(|d| d.as_str() != *id).unwrap_or(true))
                        .map(|(_, e)| e.bytes)
                        .sum()
                })
            })
            .unwrap_or(0)
    }

    /// Record (or replace) a doc's published entry, write the artifact +
    /// manifest locally, persist the registry, and hand the registry bytes to
    /// the mirror. The artifact bytes themselves are the caller's to upload —
    /// publish awaits object-store durability directly rather than riding the
    /// FIFO mirror queue, so success means the artifact is really there.
    pub fn set_published(
        &self,
        ws: &WorkspaceId,
        doc_id: &DocId,
        entry: PublishedEntry,
        artifact_json: &str,
        manifest_json: &str,
    ) -> Result<(), String> {
        let _ = std::fs::create_dir_all(self.public_dir(ws));
        write_atomic(&self.public_doc_path(ws, doc_id), artifact_json.as_bytes())
            .map_err(|e| format!("Write error: {}", e))?;
        write_atomic(&self.public_manifest_path(ws, doc_id), manifest_json.as_bytes())
            .map_err(|e| format!("Write error: {}", e))?;
        {
            let mut published = self.published.write().map_err(|e| e.to_string())?;
            let registry = published.entry(ws.clone()).or_default();
            registry.version += 1;
            registry.entries.insert(doc_id.as_str().to_string(), entry);
        }
        self.write_workspace_published_file(ws)
    }

    /// Remove a doc's published entry and delete its local artifact files.
    /// Returns the removed entry (its `bytes` leave the meter), `None` if the
    /// doc wasn't published.
    pub fn remove_published(
        &self,
        ws: &WorkspaceId,
        doc_id: &DocId,
    ) -> Result<Option<PublishedEntry>, String> {
        let removed = {
            let mut published = self.published.write().map_err(|e| e.to_string())?;
            let registry = published.entry(ws.clone()).or_default();
            let removed = registry.entries.remove(doc_id.as_str());
            if removed.is_some() {
                registry.version += 1;
            }
            removed
        };
        if removed.is_some() {
            let _ = std::fs::remove_file(self.public_doc_path(ws, doc_id));
            let _ = std::fs::remove_file(self.public_manifest_path(ws, doc_id));
            self.write_workspace_published_file(ws)?;
        }
        Ok(removed)
    }

    /// Whether a workspace's published registry has been loaded or probed —
    /// gates the cold-start restore exactly like the collections registry.
    pub fn has_workspace_published_loaded(&self, ws: &WorkspaceId) -> bool {
        self.published.read().ok().is_some_and(|p| p.contains_key(ws))
    }

    /// Memoize a cold-start probe (hit or miss) so reads don't re-probe.
    pub fn memoize_published_probe(&self, ws: &WorkspaceId) {
        if let Ok(mut current) = self.published.write() {
            current.entry(ws.clone()).or_default();
        }
    }

    /// Restore `published.json` from the object store if this machine has
    /// none, as [`Self::restore_workspace_collections_from`] does. The registry
    /// only — artifacts already live in the object store and are never read
    /// back by the relay.
    pub async fn restore_workspace_published_from<S: DocObjectStore>(
        &self,
        store: &S,
        ws: &WorkspaceId,
    ) -> Result<(), StorageUnreadable> {
        if self.has_workspace_published_loaded(ws) {
            return Ok(());
        }
        let read = store.get_workspace_published(ws).await;
        // It may have been set here while storage was being read.
        if !self.has_workspace_published_loaded(ws) {
            let parses = |text: &str| parse_published_file(text).is_some();
            if self.install_restored_file(ws, &self.published_path(ws), read, parses)? {
                self.load_workspace_published(ws);
            } else if let Err(e) = self.write_workspace_published_file(ws) {
                log::warn!("restore: write published of workspace {}: {}", ws.as_str(), e);
            }
        }
        self.memoize_published_probe(ws);
        Ok(())
    }

    // ── Deleted-doc tombstones (`deleted-ids.json`, JP-375) ────────────────────

    /// Path to a workspace's tombstone registry file.
    fn deleted_ids_path(&self, ws: &WorkspaceId) -> PathBuf {
        self.workspace_root(ws).join("deleted-ids.json")
    }

    /// Load a workspace's tombstone registry from disk into memory, pruning any
    /// records that have aged past the TTL. No-op (leaves the in-memory entry
    /// untouched) if the file is missing or unparseable.
    fn load_workspace_deleted_ids(&self, ws: &WorkspaceId) {
        let path = self.deleted_ids_path(ws);
        let Ok(data) = std::fs::read_to_string(&path) else { return };
        let Ok(mut parsed) =
            serde_json::from_str::<std::collections::BTreeMap<String, DeletedRecord>>(&data)
        else {
            log::warn!("deleted-ids for workspace {} are malformed — leaving empty", ws.as_str());
            return;
        };
        let pruned = prune_deleted_records(&mut parsed, now_ms(), self.tombstone_ttl_ms);
        if let Ok(mut current) = self.deleted_ids.write() {
            current.insert(ws.clone(), parsed);
        }
        // Persist back if the load-time prune removed anything (raw write, no
        // mirror — boot housekeeping).
        if pruned {
            if let Err(e) = self.write_deleted_ids_file(ws) {
                log::warn!("JP-375 tombstone prune persist failed for {}: {}", ws.as_str(), e);
            }
        }
    }

    /// Read a workspace's `deleted-ids.json` bytes off the local volume for the
    /// mirror worker. `None` if absent/unreadable.
    pub fn read_workspace_deleted_ids_bytes(&self, ws: &WorkspaceId) -> Option<Vec<u8>> {
        std::fs::read(self.deleted_ids_path(ws)).ok()
    }

    /// Snapshot the in-memory tombstones for a workspace and write them to disk
    /// (raw, no mirror enqueue). Serialized with the other sidecar writes.
    fn write_deleted_ids_file(&self, ws: &WorkspaceId) -> Result<(), String> {
        let _guard = self
            .index_write_lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let snapshot = {
            let map = self.deleted_ids.read().map_err(|e| e.to_string())?;
            map.get(ws).cloned().unwrap_or_default()
        };
        let json = serde_json::to_string_pretty(&snapshot)
            .map_err(|e| format!("Serialize error: {}", e))?;
        let _ = std::fs::create_dir_all(self.workspace_root(ws));
        write_atomic(&self.deleted_ids_path(ws), json.as_bytes())
            .map_err(|e| format!("Write error: {}", e))?;
        Ok(())
    }

    /// Persist a workspace's tombstones locally and mirror to R2 (JP-375).
    fn save_deleted_ids(&self, ws: &WorkspaceId) -> Result<(), String> {
        self.write_deleted_ids_file(ws)?;
        self.enqueue_mirror(MirrorOp::PutDeleted { ws: ws.clone() });
        Ok(())
    }

    /// Whether a document id is tombstoned in this workspace (JP-375). Stale
    /// records past the TTL are treated as absent (the load-time prune reclaims
    /// them lazily).
    pub fn is_deleted(&self, ws: &WorkspaceId, doc_id: &DocId) -> bool {
        let now = now_ms();
        self.deleted_ids
            .read()
            .ok()
            .and_then(|m| {
                m.get(ws)
                    .and_then(|t| t.get(doc_id.as_str()))
                    .map(|rec| now.saturating_sub(rec.deleted_at_ms) < self.tombstone_ttl_ms)
            })
            .unwrap_or(false)
    }

    /// Tombstone a document id (JP-375), recording the version + owner it
    /// carried. Called from `delete_document`; persists + mirrors. Best-effort —
    /// a failure to persist is logged, never fatal to the delete.
    fn tombstone(
        &self,
        ws: &WorkspaceId,
        doc_id: &DocId,
        last_server_version: u64,
        owner_id: Option<String>,
    ) {
        {
            let mut map = match self.deleted_ids.write() {
                Ok(m) => m,
                Err(_) => return,
            };
            map.entry(ws.clone()).or_default().insert(
                doc_id.as_str().to_string(),
                DeletedRecord { deleted_at_ms: now_ms(), last_server_version, owner_id },
            );
        }
        if let Err(e) = self.save_deleted_ids(ws) {
            log::warn!("JP-375 tombstone persist failed for {}/{}: {}", ws.as_str(), doc_id.as_str(), e);
        }
    }

    /// The recorded owner of a tombstoned id, if any (JP-375). `None` when the id
    /// isn't tombstoned or had no owner. Used to authorize the resurrection
    /// override, since the doc's live metadata is already gone.
    pub fn tombstone_owner(&self, ws: &WorkspaceId, doc_id: &DocId) -> Option<String> {
        self.deleted_ids
            .read()
            .ok()
            .and_then(|m| m.get(ws).and_then(|t| t.get(doc_id.as_str())).and_then(|r| r.owner_id.clone()))
    }

    /// Clear a document id's tombstone (JP-375) — the deliberate,
    /// permission-gated override that lets an explicit human re-create a deleted
    /// doc. Persists + mirrors. Returns whether a record was present.
    pub fn clear_tombstone(&self, ws: &WorkspaceId, doc_id: &DocId) -> bool {
        let removed = {
            let mut map = match self.deleted_ids.write() {
                Ok(m) => m,
                Err(_) => return false,
            };
            map.get_mut(ws).map(|t| t.remove(doc_id.as_str()).is_some()).unwrap_or(false)
        };
        if removed {
            if let Err(e) = self.save_deleted_ids(ws) {
                log::warn!(
                    "JP-375 tombstone clear persist failed for {}/{}: {}",
                    ws.as_str(),
                    doc_id.as_str(),
                    e
                );
            }
        }
        removed
    }

    /// Whether this machine has tombstones of `ws`, on the volume or since.
    fn has_workspace_deleted_ids(&self, ws: &WorkspaceId) -> bool {
        self.deleted_ids.read().is_ok_and(|deleted| deleted.contains_key(ws))
    }

    /// Restore a workspace's tombstones from R2 (JP-375) if this machine has
    /// none: its own are never older (DSK-314). Pruned on load.
    pub async fn restore_workspace_deleted_ids_from<S: DocObjectStore>(
        &self,
        store: &S,
        ws: &WorkspaceId,
    ) -> Result<(), StorageUnreadable> {
        if self.has_workspace_deleted_ids(ws) {
            return Ok(());
        }
        let read = store.get_workspace_deleted_ids(ws).await;
        // It may have been set here while storage was being read.
        let parses = |text: &str| serde_json::from_str::<std::collections::BTreeMap<String, DeletedRecord>>(text).is_ok();
        if !self.has_workspace_deleted_ids(ws) && self.install_restored_file(ws, &self.deleted_ids_path(ws), read, parses)? {
            self.load_workspace_deleted_ids(ws);
        }
        Ok(())
    }

    /// List all documents for a single workspace.
    pub fn list_documents(&self, ws: &WorkspaceId) -> Vec<DocumentMetadata> {
        self.index
            .read()
            .map(|index| {
                index
                    .get(ws)
                    .map(|m| m.values().cloned().collect())
                    .unwrap_or_default()
            })
            .unwrap_or_default()
    }

    /// List every workspace this store currently knows about. Used by
    /// the legacy WS save handler that doesn't yet carry a workspace
    /// id and by future admin tooling; **not** used by per-request
    /// handlers, which always have a workspace from the JWT.
    pub fn known_workspaces(&self) -> Vec<WorkspaceId> {
        self.index
            .read()
            .map(|index| index.keys().cloned().collect())
            .unwrap_or_default()
    }

    /// Get a document by ID (returns full document as JSON value).
    /// Returns `Document not found` if the doc isn't in the requesting
    /// workspace's index, regardless of whether another workspace
    /// happens to own a doc with the same id.
    pub fn get_document(
        &self,
        ws: &WorkspaceId,
        doc_id: &DocId,
    ) -> Result<serde_json::Value, String> {
        // Check if document exists in this workspace's index.
        {
            let index = self.index.read().map_err(|e| e.to_string())?;
            let in_workspace = index
                .get(ws)
                .map(|m| m.contains_key(doc_id.as_str()))
                .unwrap_or(false);
            if !in_workspace {
                return Err("Document not found".to_string());
            }
        }

        // Load document from file.
        let path = self.doc_path(ws, doc_id);
        let data = std::fs::read_to_string(&path)
            .map_err(|e| format!("Failed to read document: {}", e))?;
        let doc: serde_json::Value = serde_json::from_str(&data)
            .map_err(|e| format!("Failed to parse document: {}", e))?;

        self.touch(ws, doc_id); // JP-231: refresh LRU recency on read.
        Ok(doc)
    }

    /// Save a document (creates or updates). Convenience wrapper for
    /// callers that don't need optimistic-concurrency semantics — used
    /// by the WS save handler, which never carried version fields on
    /// the wire. The REST handler uses
    /// `save_document_with_expected_version` directly.
    pub fn save_document(
        &self,
        ws: &WorkspaceId,
        doc: serde_json::Value,
    ) -> Result<(), String> {
        match self.save_document_with_expected_version(ws, doc, None, None)? {
            SaveOutcome::Created { .. } | SaveOutcome::Updated { .. } => Ok(()),
            // `expected = None` cannot produce a conflict — collapse to
            // a string error to preserve the existing signature.
            SaveOutcome::VersionConflict { current } => Err(format!(
                "unexpected version conflict (current={})",
                current
            )),
            // This non-versioned helper is used for internal writes to existing
            // docs (locks, collections); a tombstoned id here is a logic error.
            SaveOutcome::Tombstoned => Err("document is tombstoned (deleted)".to_string()),
            SaveOutcome::IdNotCreatable => Err("no new document may have this id".to_string()),
            // `gate = None` cannot produce storage outcomes (JP-443).
            SaveOutcome::QuotaExceeded { .. } | SaveOutcome::DocTooLarge { .. } => {
                Err("unexpected storage-gate outcome on ungated save".to_string())
            }
        }
    }

    /// Save without a version expectation but **with** the JP-443 storage gate
    /// — the create/last-writer-wins twin of
    /// [`Self::save_document_with_expected_version`] for callers (MCP create)
    /// that need quota/size enforcement and the full [`SaveOutcome`].
    pub fn save_document_gated(
        &self,
        ws: &WorkspaceId,
        doc: serde_json::Value,
        gate: &DocSaveGate,
    ) -> Result<SaveOutcome, String> {
        self.save_document_with_expected_version(ws, doc, None, Some(gate))
    }

    /// Build [`DocumentMetadata`] from a document body at a given server
    /// version. Shared by the save / snapshot / restore write paths so the
    /// derived index fields can't drift between them (JP-200 de-dup).
    /// Count a document body's two independent page collections (JP-349):
    /// canvas pages (top-level `pageOrder`) and prose pages
    /// (`richTextPages.pageOrder`). Either is 0 when its array is absent. The
    /// single derivation shared by `metadata_from_body` and the local-mirror
    /// extractor so the two can't drift.
    pub(crate) fn page_counts_of(doc: &serde_json::Value) -> (usize, usize) {
        let canvas = doc
            .get("pageOrder")
            .and_then(|v| v.as_array())
            .map(|arr| arr.len())
            .unwrap_or(0);
        let prose = doc
            .get("richTextPages")
            .and_then(|rtp| rtp.get("pageOrder"))
            .and_then(|v| v.as_array())
            .map(|arr| arr.len())
            .unwrap_or(0);
        (canvas, prose)
    }

    fn metadata_from_body(
        doc: &serde_json::Value,
        doc_id: DocId,
        version: u64,
    ) -> DocumentMetadata {
        let modified_at = doc.get("modifiedAt").and_then(|v| v.as_u64()).unwrap_or_else(|| {
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0)
        });
        let created_at = doc.get("createdAt").and_then(|v| v.as_u64()).unwrap_or(modified_at);
        let (canvas, prose) = Self::page_counts_of(doc);
        DocumentMetadata {
            id: doc_id,
            name: doc.get("name").and_then(|v| v.as_str()).unwrap_or("Untitled").to_string(),
            // Combined total, floored to 1 so a doc never reports 0 pages (the
            // historical canvas-only `unwrap_or(1)` floor, now applied to the
            // total). JP-349.
            page_count: (canvas + prose).max(1),
            prose_page_count: Some(prose),
            // Set by the write seams (save / snapshot / restore) that hold the
            // serialized bytes; this body-only derivation has none (JP-443).
            size_bytes: None,
            modified_at,
            created_at,
            is_relay_document: doc
                .get("isRelayDocument")
                .or_else(|| doc.get("isTeamDocument"))
                .and_then(|v| v.as_bool()),
            server_version: Some(version),
            locked_by: doc.get("lockedBy").and_then(|v| v.as_str()).map(String::from),
            locked_by_name: doc.get("lockedByName").and_then(|v| v.as_str()).map(String::from),
            locked_at: doc.get("lockedAt").and_then(|v| v.as_u64()),
            owner_id: doc.get("ownerId").and_then(|v| v.as_str()).map(String::from),
            owner_name: doc.get("ownerName").and_then(|v| v.as_str()).map(String::from),
            collection_id: doc.get("collectionId").and_then(|v| v.as_str()).map(String::from),
            // Non-string members are dropped, an empty list lifts as `None`
            // (keeps the index lean; absent ≡ untagged).
            tags: doc
                .get("tags")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|t| t.as_str())
                        .map(String::from)
                        .collect::<Vec<_>>()
                })
                .filter(|v| !v.is_empty()),
            shared_with: doc
                .get("sharedWith")
                .and_then(|v| serde_json::from_value(v.clone()).ok()),
            last_modified_by: doc.get("lastModifiedBy").and_then(|v| v.as_str()).map(String::from),
            last_modified_by_name: doc
                .get("lastModifiedByName")
                .and_then(|v| v.as_str())
                .map(String::from),
        }
    }

    /// Save a document with optimistic-concurrency check.
    ///
    /// When `expected` is `Some(N)`, refuses the write if the stored
    /// `server_version` for this doc is not `N`, returning
    /// `SaveOutcome::VersionConflict { current }`. When `expected` is
    /// `None`, the write proceeds unconditionally (last-writer-wins —
    /// matches pre-v2 behavior for callers that don't opt in).
    ///
    /// On success, the stored `server_version` is bumped (or set to 1
    /// for first creation) and returned. The version is also injected
    /// into the doc body under `serverVersion` so clients can read it
    /// back via `GET /api/docs/:id` without consulting metadata.
    ///
    /// The owner, the owner's name and the shares of a document that exists
    /// are kept as stored, whatever `doc` says: only a change of access sets
    /// them (`DocumentStore::hold_for_access`).
    pub fn save_document_with_expected_version(
        &self,
        ws: &WorkspaceId,
        doc: serde_json::Value,
        expected: Option<u64>,
        gate: Option<&DocSaveGate>,
    ) -> Result<SaveOutcome, String> {
        self.save_as(ws, doc, expected, gate, Writer::Store).map_err(ClientSaveError::into_message)
    }

    /// [`Self::save_document_with_expected_version`] for a client's save.
    /// What the route looked at before the store held the document may be out
    /// of date, so it's settled here, holding the document's lock:
    ///
    /// - A deleted document is refused, unless `client.restore` and the caller
    ///   may restore it; its tombstone is then cleared, and the save made, in
    ///   the same hold, so no other save lands in between.
    /// - A document that exists needs the caller's write access, as on the
    ///   route, and keeps its stored owner and shares.
    /// - A document the save creates is the caller's, and unshared, whatever
    ///   the body says.
    pub fn save_client_document(
        &self,
        ws: &WorkspaceId,
        doc: serde_json::Value,
        expected: Option<u64>,
        gate: Option<&DocSaveGate>,
        client: ClientSave<'_>,
    ) -> Result<SaveOutcome, ClientSaveError> {
        self.save_as(ws, doc, expected, gate, Writer::Client(client))
    }

    fn save_as(
        &self,
        ws: &WorkspaceId,
        doc: serde_json::Value,
        expected: Option<u64>,
        gate: Option<&DocSaveGate>,
        writer: Writer<'_>,
    ) -> Result<SaveOutcome, ClientSaveError> {
        let id_str = doc.get("id")
            .and_then(|v| v.as_str())
            .ok_or("Document missing 'id' field")?
            .to_string();
        let doc_id = DocId::from_body_id(id_str)
            .map_err(|e| format!("Invalid document id: {}", e))?;
        let _one_at_a_time = self.save_lock(ws, &doc_id);
        self.save_locked(ws, doc, doc_id, expected, gate, writer)
    }

    /// The lock a save of a document holds from its version check to its
    /// index entry (DSK-316), shared by id hash. A change of access holds it
    /// from its read on, a snapshot while it writes, and a delete: no write
    /// lands between another's read of the stored owner and shares and its
    /// write.
    fn save_lock(&self, ws: &WorkspaceId, doc_id: &DocId) -> std::sync::MutexGuard<'_, ()> {
        use std::hash::{Hash, Hasher};
        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        (ws.as_str(), doc_id.as_str()).hash(&mut hasher);
        let lock = &self.save_locks[hasher.finish() as usize % self.save_locks.len()];
        lock.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Hold a stored document for a change of access: the sharing routes,
    /// and the control plane's purge and retain of grants. The change starts
    /// from the body as stored, and no other write lands before it's written.
    fn hold_for_access<'a>(&'a self, ws: &'a WorkspaceId, doc_id: &DocId) -> HeldForAccess<'a> {
        HeldForAccess { store: self, ws, doc_id: doc_id.clone(), _one_at_a_time: self.save_lock(ws, doc_id) }
    }

    /// The owner and shares a write keeps: the stored body's, which is the
    /// truth (after a save cut short, the index is behind it), or those of
    /// `listed`, the index entry the write found, if the body can't be read.
    fn stored_access(&self, ws: &WorkspaceId, doc_id: &DocId, listed: &DocumentMetadata) -> StoredAccess {
        std::fs::read(self.doc_path(ws, doc_id))
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_else(|| StoredAccess::listed(listed))
    }

    /// Whether `client` may restore the deleted document: its recorded owner,
    /// or a workspace owner, who manages every document. (The route once read
    /// `role_str(role) == "admin"`, a value nothing ever produced, so only the
    /// document's own owner could restore.)
    fn may_restore(&self, ws: &WorkspaceId, doc_id: &DocId, client: &ClientSave<'_>) -> bool {
        client.role == crate::auth::WorkspaceRole::Owner
            || self.tombstone_owner(ws, doc_id).is_some_and(|owner| owner == client.caller)
    }

    /// A client's new document: the caller's, and unshared. The owner's name
    /// stays only if the body named no other owner.
    fn make_callers(doc: &mut serde_json::Value, caller: &str) {
        let Some(body) = doc.as_object_mut() else { return };
        let named_another = body.get("ownerId").and_then(|v| v.as_str()).is_some_and(|owner| owner != caller);
        body.insert("ownerId".to_string(), serde_json::json!(caller));
        body.remove("sharedWith");
        if named_another {
            body.remove("ownerName");
        }
    }

    /// [`Self::save_document_with_expected_version`], for a caller holding
    /// the document's save lock, writing for `writer`.
    fn save_locked(
        &self,
        ws: &WorkspaceId,
        mut doc: serde_json::Value,
        doc_id: DocId,
        expected: Option<u64>,
        gate: Option<&DocSaveGate>,
        writer: Writer<'_>,
    ) -> Result<SaveOutcome, ClientSaveError> {
        let id = doc_id.as_str().to_string();

        // JP-375: refuse to resurrect a tombstoned id. A blind re-create (a
        // returning offline editor's transfer, a stale PUT) would undo a delete
        // or a restore and re-introduce the old state. A client's deliberate
        // override restores it, as its recorded owner or a workspace owner.
        // The tombstone stays until the restore is stored (below), holding
        // the document all along: a restore refused on the way, or whose
        // write fails, leaves the document deleted, and no save can take its
        // id.
        let restoring = self.is_deleted(ws, &doc_id);
        if restoring {
            let Writer::Client(client) = writer else { return Ok(SaveOutcome::Tombstoned) };
            if !client.restore {
                return Ok(SaveOutcome::Tombstoned);
            }
            if !self.may_restore(ws, &doc_id, &client) {
                return Err(ClientSaveError::RestoreRefused);
            }
            // DSK-324: an id no new document may take.
            if !self.id_is_storable(ws, &doc_id) {
                return Ok(SaveOutcome::IdNotCreatable);
            }
        }

        // Read current stored version (if any) for the concurrency check, plus
        // the storage-gate inputs (this doc's recorded size + the workspace
        // doc-bytes sum) in the same lock hold so they're mutually consistent.
        // Holding the read lock briefly is fine; the rest of the save runs
        // outside the lock.
        let (prior_version, doc_existed, old_size, ws_doc_bytes, listed) = {
            let index = self.index.read().map_err(|e| e.to_string())?;
            let ws_map = index.get(ws);
            let ws_doc_bytes: u64 = ws_map
                .map(|m| m.values().map(|meta| meta.size_bytes.unwrap_or(0)).sum())
                .unwrap_or(0);
            match ws_map.and_then(|m| m.get(&id)) {
                // `old_size = None` means the entry predates size recording and
                // its body isn't locally stat-able (evicted) — see the lenient
                // branch in the gate below.
                Some(meta) => (meta.server_version.unwrap_or(0), true, meta.size_bytes, ws_doc_bytes, Some(meta.clone())),
                None => {
                    // DSK-324: a new document may only take an id whose stored
                    // objects can't be another document's, an existing one's
                    // included. An existing one keeps the id it has.
                    let stem = doc_id.object_stem();
                    if !doc_id.may_be_created()
                        || ws_map.is_some_and(|m| m.keys().any(|other| stem.shares_with(other)))
                    {
                        return Ok(SaveOutcome::IdNotCreatable);
                    }
                    (0, false, Some(0), ws_doc_bytes, None)
                }
            }
        };
        self.at_window("after-existence-read");

        // A client's save of a document that exists needs write access to it,
        // checked here, holding the document, against the entry this save
        // updates: the route looked before, and a document it found missing
        // may exist by now, created or restored meanwhile. Before the version
        // check, so a caller without access learns nothing from that.
        if let (Some(listed), Writer::Client(client)) = (&listed, writer) {
            super::permissions::check_permission_on(
                listed,
                &client.principal(),
                client.enforce,
                super::permissions::Permission::Editor,
            )
            .map_err(ClientSaveError::Refused)?;
        }
        // One that doesn't exist takes a role that may add to the workspace.
        if let (None, Writer::Client(client)) = (&listed, writer) {
            super::permissions::check_workspace_write(client.role).map_err(ClientSaveError::Refused)?;
        }

        // DSK-324: nor a recently deleted one's (checked here, outside the
        // index lock).
        if !doc_existed {
            let stem = doc_id.object_stem();
            if self.twin_deleted(ws, &|other: &str| other != doc_id.as_str() && stem.shares_with(other)) {
                return Ok(SaveOutcome::IdNotCreatable);
            }
        }

        if let Some(expected_version) = expected {
            if expected_version != prior_version {
                return Ok(SaveOutcome::VersionConflict {
                    current: prior_version,
                });
            }
        }

        match (&listed, writer) {
            // Only a change of access sets who can read a document. Any other
            // write to one that exists keeps the owner, the owner's name and
            // the shares stored now, under this lock: a body read before a
            // share was revoked would put it back (a restore, the collection
            // route), and a client's own would choose the document's readers.
            (Some(listed), Writer::Store | Writer::Client(_)) => {
                let stored = self.stored_access(ws, &doc_id, listed);
                self.at_window("access-read");
                stored.put_into(&mut doc);
            }
            (None, Writer::Client(client)) => Self::make_callers(&mut doc, client.caller),
            _ => {}
        }

        let new_version = prior_version + 1;

        // Mirror the new version into the doc body so reads pick it up.
        if let Some(obj) = doc.as_object_mut() {
            obj.insert("serverVersion".to_string(), serde_json::json!(new_version));
        }

        let mut metadata = Self::metadata_from_body(&doc, doc_id.clone(), new_version);

        let doc_json = serde_json::to_string_pretty(&doc)
            .map_err(|e| format!("Serialize error: {}", e))?;
        let new_size = doc_json.len() as u64;
        metadata.size_bytes = Some(new_size);

        // JP-443 storage gate — runs before any byte hits the disk.
        if let Some(gate) = gate {
            if let Some(max) = gate.max_doc_bytes {
                if max > 0 && new_size > max {
                    return Ok(SaveOutcome::DocTooLarge { size: new_size, max });
                }
            }
            if let Some(quota) = gate.quota_bytes {
                match old_size {
                    // Refuse only a GROWING save that lands over quota. A
                    // shrinking or equal-size save always passes — deleting
                    // content is how a caller digs out of an over-quota state.
                    Some(old) if new_size > old => {
                        let used = gate.blob_bytes.saturating_add(ws_doc_bytes);
                        let projected = used.saturating_sub(old).saturating_add(new_size);
                        if projected > quota {
                            return Ok(SaveOutcome::QuotaExceeded {
                                used,
                                quota,
                                incoming: new_size,
                            });
                        }
                    }
                    Some(_) => {}
                    // Legacy entry with unknown recorded size: skip the quota
                    // check for this one save (the projection would over-charge
                    // by the full new size and could refuse a non-growing
                    // edit). The save records the true size, so the next one
                    // is gated normally — a false lockout is worse than one
                    // lenient write.
                    None => {}
                }
            }
        }

        // A document created, or restored over a deleted one's id, starts from
        // its body alone: a sidecar under the id now is a deleted document's
        // (one a snapshot wrote back racing the delete, in an older build), and
        // its opening would take it for this one's state. Removed before the
        // body is stored, so a restore whose index write fails, stored when
        // it's retried as an update, has had it removed too.
        if restoring || !doc_existed {
            self.remove_leftover_sidecar(ws, &doc_id)?;
        }

        // Ensure the per-workspace docs dir exists (first-touch for a
        // new tenant on shared-mode Cloud).
        let _ = std::fs::create_dir_all(self.workspace_root(ws).join("docs"));
        write_atomic(&self.doc_path(ws, &doc_id), doc_json.as_bytes())
            .map_err(|e| format!("Write error: {}", e))?;

        {
            let mut index = self.index.write().map_err(|e| e.to_string())?;
            index
                .entry(ws.clone())
                .or_default()
                .insert(id.clone(), metadata);
        }

        self.save_workspace_index(ws)?;
        // JP-231: file written → bump local gen → enqueue (the worker captures
        // the gen before re-reading, so it can only confirm content it uploaded).
        self.note_local_write(ws, &doc_id, true);
        self.enqueue_mirror(MirrorOp::Put {
            ws: ws.clone(),
            doc_id: doc_id.clone(),
            ext: "json",
        });
        // A restore is stored: only now is its tombstone cleared.
        if restoring {
            self.clear_tombstone(ws, &doc_id);
        }

        log::info!("Saved relay document: {}/{} (v{})", ws.as_str(), id, new_version);

        Ok(if doc_existed {
            SaveOutcome::Updated { version: new_version }
        } else {
            SaveOutcome::Created { version: new_version }
        })
    }

    /// Remove a sidecar left under `doc_id` by a document deleted before it
    /// ([`Self::save_locked`]), here and in object storage, where another
    /// machine opening the document would read it: the upload queue deletes
    /// storage's copy unless the new document has a sidecar here by the time
    /// it runs ([`MirrorOp::SyncSidecar`]). No other document shares the id's
    /// stored objects: a create or a restore is refused when a twin in
    /// another Unicode form is listed or recently deleted.
    fn remove_leftover_sidecar(&self, ws: &WorkspaceId, doc_id: &DocId) -> Result<(), String> {
        match std::fs::remove_file(self.ydoc_path(ws, doc_id)) {
            Ok(()) => log::info!(
                "removed a sidecar left under {}/{} before the document was stored",
                ws.as_str(),
                doc_id.as_str()
            ),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(format!("Failed to remove a leftover sidecar: {e}")),
        }
        self.enqueue_mirror(MirrorOp::SyncSidecar {
            ws: ws.clone(),
            doc_id: doc_id.clone(),
        });
        Ok(())
    }

    /// Persist a relay-authored snapshot of an **existing** document (JP-36).
    ///
    /// Unlike [`save_document_with_expected_version`], this **preserves**
    /// `serverVersion` (no bump) and emits no `DocEvent`: the relay's periodic
    /// `Y.Doc → JSON` flush is a quiet durability mechanism, not a client save.
    /// Bumping the version would make a connected client's next REST save
    /// spuriously conflict, and a `DocEvent` would trigger needless reloads —
    /// the clients are already CRDT-synced with this exact content.
    ///
    /// Returns `Err` if the doc isn't in this workspace's index (the relay only
    /// snapshots docs it hydrated from an existing body). On success returns the
    /// serialized byte size that was written, so the caller can observe
    /// per-document size overages (JP-443) — the snapshot itself is **never**
    /// gated: refusing a CRDT flush would drop already-merged edits.
    ///
    /// Like any write but a change of access, it keeps the owner and shares
    /// stored when it writes, holding the document's save lock: the body was
    /// read before the snapshot flattened into it, and would undo a change of
    /// access made since.
    ///
    /// Only the document's live state is written, checked holding that lock:
    /// `Ok(None)`, with nothing written, when the document is deleted, or
    /// `live` says the state isn't the document's live one any more (a handle
    /// a sweep listed before the document was deleted and restored over its
    /// id, which holds the deleted document's state).
    pub fn persist_snapshot(
        &self,
        ws: &WorkspaceId,
        mut doc: serde_json::Value,
        live: &dyn Fn() -> bool,
    ) -> Result<Option<u64>, String> {
        let id = doc
            .get("id")
            .and_then(|v| v.as_str())
            .ok_or("Document missing 'id' field")?
            .to_string();
        let doc_id = DocId::from_body_id(id.clone())
            .map_err(|e| format!("Invalid document id: {}", e))?;

        let _one_at_a_time = self.save_lock(ws, &doc_id);

        // Preserve the stored version; refuse to snapshot a doc that doesn't
        // already exist (no version to preserve, and persist_snapshot is never
        // a create path).
        let listed = {
            let index = self.index.read().map_err(|e| e.to_string())?;
            match index.get(ws).and_then(|m| m.get(&id)) {
                Some(meta) => meta.clone(),
                None => return Err("Document not found".to_string()),
            }
        };
        let version = listed.server_version.unwrap_or(0);
        self.at_window("after-existence-read");
        if !self.snapshot_may_write(ws, &doc_id, live) {
            return Ok(None);
        }

        // Keep the body's serverVersion in lockstep with the preserved index
        // version so a subsequent read doesn't see a stale number.
        if let Some(obj) = doc.as_object_mut() {
            obj.insert("serverVersion".to_string(), serde_json::json!(version));
        }
        let stored = self.stored_access(ws, &doc_id, &listed);
        self.at_window("access-read");
        stored.put_into(&mut doc);

        let mut metadata = Self::metadata_from_body(&doc, doc_id.clone(), version);

        let doc_json = serde_json::to_string_pretty(&doc).map_err(|e| format!("Serialize error: {}", e))?;
        let written_size = doc_json.len() as u64;
        metadata.size_bytes = Some(written_size);
        let _ = std::fs::create_dir_all(self.workspace_root(ws).join("docs"));
        write_atomic(&self.doc_path(ws, &doc_id), doc_json.as_bytes())
            .map_err(|e| format!("Write error: {}", e))?;

        {
            let mut index = self.index.write().map_err(|e| e.to_string())?;
            index.entry(ws.clone()).or_default().insert(id.clone(), metadata);
        }
        self.save_workspace_index(ws)?;
        // JP-231: snapshot preserves serverVersion (no bump), so the version
        // number can't signal "new bytes pending" — the local gen does.
        self.note_local_write(ws, &doc_id, true);
        self.enqueue_mirror(MirrorOp::Put {
            ws: ws.clone(),
            doc_id: doc_id.clone(),
            ext: "json",
        });

        log::debug!("relay snapshot persisted: {}/{} (v{}, unchanged)", ws.as_str(), id, version);
        Ok(Some(written_size))
    }

    /// Delete a document scoped to the requesting workspace. Returns
    /// `Ok(false)` if the doc isn't in this workspace's index — even
    /// when another workspace holds a doc with the same id.
    pub fn delete_document(&self, ws: &WorkspaceId, doc_id: &DocId) -> Result<bool, String> {
        // A delete holds the document's save lock too: a write waiting for it
        // then finds the document gone and its tombstone, and one under way
        // ends first and is deleted with the rest. Taking no lock, it could
        // land in a save that had found the document listed, which wrote it
        // back with no owner and no shares.
        let _one_at_a_time = self.save_lock(ws, doc_id);
        // Check if document exists in this workspace, and capture its version +
        // owner for the tombstone record.
        let (last_server_version, owner_id) = {
            let index = self.index.read().map_err(|e| e.to_string())?;
            let Some(ws_map) = index.get(ws) else {
                return Ok(false);
            };
            match ws_map.get(doc_id.as_str()) {
                Some(meta) => (meta.server_version.unwrap_or(0), meta.owner_id.clone()),
                None => return Ok(false),
            }
        };
        #[cfg(feature = "test-helpers")]
        {
            let fail = self
                .fail_deletes
                .lock()
                .map(|mut f| f.remove(&(ws.as_str().to_string(), doc_id.as_str().to_string())))
                .unwrap_or(false);
            if fail {
                return Err("delete failed on purpose (test)".to_string());
            }
        }

        // Remove document file. Failing here, the delete has removed nothing,
        // and the document stays as it was.
        let path = self.doc_path(ws, doc_id);
        if path.exists() {
            std::fs::remove_file(&path)
                .map_err(|e| format!("Failed to delete document file: {}", e))?;
        }

        // The body is gone, so the document is deleted from here, whatever
        // fails: the rest of it is removed, its id tombstoned and its live
        // state closed, and a failure is reported once that is done.
        let removed = self.remove_rest_of_deleted(ws, doc_id);

        // JP-375: record the tombstone so the id can't be silently resurrected
        // by a stale offline rejoin or a blind re-create.
        self.tombstone(ws, doc_id, last_server_version, owner_id);
        // Its live state goes too, while the save lock is held: a restore
        // waiting for the lock finds none, so a document restored over the id
        // never opens from the deleted one's state, and a snapshot of a
        // handle still held finds it isn't the document's live state.
        if let Some(live) = &self.live_documents {
            live.close(ws, doc_id);
        }

        if let Err(e) = removed {
            log::warn!("Deleted relay document {}/{}, but not all of it: {}", ws.as_str(), doc_id.as_str(), e);
            return Err(e);
        }
        log::info!("Deleted relay document: {}/{}", ws.as_str(), doc_id.as_str());
        Ok(true)
    }

    /// The rest of a delete once its body is removed
    /// ([`Self::delete_document`]): the sidecar, the versions, the cache and
    /// index entries, the index's persist, and the stored objects. A failure
    /// to write the index is returned once the rest is done; one to change the
    /// index stops the rest, and leaves the document listed, to be deleted
    /// again as any listed document is.
    fn remove_rest_of_deleted(&self, ws: &WorkspaceId, doc_id: &DocId) -> Result<(), String> {
        // Remove the binary Y.Doc sidecar if present (JP-108). Best-effort: a
        // leftover sidecar is removed when a document is next stored under the
        // id ([`Self::save_locked`]), so don't fail the delete on it.
        let ydoc = self.ydoc_path(ws, doc_id);
        if ydoc.exists() {
            if let Err(e) = std::fs::remove_file(&ydoc) {
                log::warn!("Failed to delete Y.Doc sidecar {}/{}: {}", ws.as_str(), doc_id.as_str(), e);
            }
        }

        // Remove the document's recovery points too (JP-180). Best-effort —
        // a leftover recovery dir is harmless once the doc id is gone.
        if let Some(recovery) = self.recovery_dir(ws, doc_id) {
            if recovery.exists() {
                if let Err(e) = std::fs::remove_dir_all(&recovery) {
                    log::warn!("Failed to delete recovery dir {}/{}: {}", ws.as_str(), doc_id.as_str(), e);
                }
            }
        }
        // Even a leftover dir can't be restored from once the id is gone, so
        // its versions no longer keep blobs (DSK-271).
        if let Some(observer) = &self.version_observer {
            observer.all_versions_removed(ws, doc_id);
        }
        // Its cache entry too: it counted bytes no longer here, and the
        // eviction sweep could pick it.
        if let Ok(mut cache) = self.cache.write() {
            if let Some(docs) = cache.get_mut(ws) {
                docs.remove(doc_id.as_str());
            }
        }

        // Remove from this workspace's index, and see which listed documents
        // are this one in another Unicode form: object storage names objects
        // in NFC, so they share its body and sidecar there (DSK-324). Read in
        // the same lock as the removal, so of two such documents deleted at
        // once, the later finds no twin and deletes the shared objects.
        let form_twins: Vec<String> = {
            let mut index = self.index.write().map_err(|e| e.to_string())?;
            match index.get_mut(ws) {
                Some(listed) => {
                    listed.remove(doc_id.as_str());
                    let stem = doc_id.object_stem();
                    listed.keys().filter(|k| stem.is_form_of(k)).cloned().collect()
                }
                None => Vec::new(),
            }
        };

        let listed = self.save_workspace_index(ws);
        if form_twins.is_empty() {
            self.enqueue_mirror(MirrorOp::Delete {
                ws: ws.clone(),
                doc_id: doc_id.clone(),
            });
        } else {
            // Deleting the shared objects would delete the twins' durable
            // copies. A twin's own are written there instead (DSK-324).
            self.keep_twin_objects(ws, &form_twins);
        }
        listed
    }

    /// Keep the objects that a deleted document shared with its twins in
    /// another Unicode form (DSK-324): one twin's own body and sidecar replace
    /// whatever object storage holds there, the deleted document's included,
    /// and a sidecar it doesn't have is removed. The twin is the first in byte
    /// order, whatever order the index lists them in, and its body counts as
    /// unconfirmed until that upload lands, so it isn't evicted on the strength
    /// of a stored copy that may be the deleted one's. When a twin's body isn't
    /// on this machine, storage may hold its only copy, so it is left alone.
    fn keep_twin_objects(&self, ws: &WorkspaceId, twins: &[String]) {
        let mut local: Vec<DocId> = Vec::with_capacity(twins.len());
        for twin in twins {
            match DocId::from_body_id(twin.clone()) {
                Ok(id) if self.doc_path(ws, &id).exists() => local.push(id),
                _ => return,
            }
        }
        let Some(owner) = local.into_iter().min_by(|a, b| a.as_str().cmp(b.as_str())) else {
            return;
        };
        self.note_local_write(ws, &owner, true);
        // The sidecar first: the body's upload confirms the owner, and only
        // then may it be evicted, so its sidecar is synced while it is here.
        self.enqueue_mirror(MirrorOp::SyncSidecar {
            ws: ws.clone(),
            doc_id: owner.clone(),
        });
        self.enqueue_mirror(MirrorOp::Put {
            ws: ws.clone(),
            doc_id: owner,
            ext: "json",
        });
    }

    /// Make the next delete of this document fail, as a full disk or a
    /// permissions fault would (DSK-270: tests of a restore's rollback).
    #[cfg(feature = "test-helpers")]
    pub fn fail_next_delete(&self, ws: &WorkspaceId, doc_id: &DocId) {
        if let Ok(mut f) = self.fail_deletes.lock() {
            f.insert((ws.as_str().to_string(), doc_id.as_str().to_string()));
        }
    }

    /// Get document metadata by ID, scoped to the requesting workspace.
    pub fn get_metadata(&self, ws: &WorkspaceId, doc_id: &DocId) -> Option<DocumentMetadata> {
        self.index.read().ok()?.get(ws)?.get(doc_id.as_str()).cloned()
    }

    /// Whether `pred` holds for the metadata of any of `doc_ids` in `ws`, read
    /// under one hold of the index's lock with nothing cloned: for a check over
    /// many documents, such as a blob's read rule over every document that
    /// records it. An id the index doesn't hold matches nothing.
    pub fn any_metadata<'a>(
        &self,
        ws: &WorkspaceId,
        doc_ids: impl IntoIterator<Item = &'a str>,
        mut pred: impl FnMut(&DocumentMetadata) -> bool,
    ) -> bool {
        let Ok(index) = self.index.read() else {
            return false;
        };
        let Some(docs) = index.get(ws) else {
            return false;
        };
        doc_ids.into_iter().any(|id| docs.get(id).is_some_and(&mut pred))
    }

    /// Whether the document's JSON **body** is present on the local volume
    /// (JP-279). The index can list a doc whose body isn't local — after a
    /// JP-200 R2 `index.json` restore (index eager, bodies lazy-by-id) or a
    /// JP-231 eviction (index entry kept, body removed) — so body presence, not
    /// index/metadata presence, is the correct "is it local" signal for
    /// restore-on-miss. Using metadata instead would short-circuit the restore
    /// and ENOENT on the subsequent `get_document` read.
    pub fn has_local_body(&self, ws: &WorkspaceId, doc_id: &DocId) -> bool {
        self.doc_path(ws, doc_id).exists()
    }

    /// Update document lock status
    pub fn set_lock(
        &self,
        ws: &WorkspaceId,
        doc_id: &DocId,
        user_id: Option<&str>,
        user_name: Option<&str>,
    ) -> Result<(), String> {
        // Load document
        let mut doc = self.get_document(ws, doc_id)?;

        // Update lock fields
        if let Some(uid) = user_id {
            doc["lockedBy"] = serde_json::json!(uid);
            doc["lockedByName"] = serde_json::json!(user_name.unwrap_or("Unknown"));
            doc["lockedAt"] = serde_json::json!(
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_millis() as u64)
                    .unwrap_or(0)
            );
        } else {
            doc["lockedBy"] = serde_json::Value::Null;
            doc["lockedByName"] = serde_json::Value::Null;
            doc["lockedAt"] = serde_json::Value::Null;
        }

        // Save document
        self.save_document(ws, doc)
    }

    /// Check if a document is locked by another user
    pub fn is_locked_by_other(&self, ws: &WorkspaceId, doc_id: &DocId, user_id: &str) -> bool {
        if let Some(metadata) = self.get_metadata(ws, doc_id) {
            if let Some(locked_by) = &metadata.locked_by {
                return locked_by != user_id;
            }
        }
        false
    }

    /// A named point inside a write, where a test lands another write. The
    /// hook is called without holding its own lock, so it may write too.
    /// Does nothing outside test builds.
    #[cfg(any(test, feature = "test-helpers"))]
    pub(crate) fn at_window(&self, point: &str) {
        let hook = self.window_hook.lock().unwrap_or_else(std::sync::PoisonError::into_inner).clone();
        if let Some(hook) = hook {
            hook(self, point);
        }
    }

    /// See the test build's [`Self::at_window`].
    #[cfg(not(any(test, feature = "test-helpers")))]
    #[inline(always)]
    pub(crate) fn at_window(&self, _point: &str) {}

    /// Set the hook `at_window` calls, or clear it with `None`: for tests,
    /// which land a write at a named point inside another.
    #[cfg(any(test, feature = "test-helpers"))]
    pub fn set_window_hook(&self, hook: Option<StoreWindowHook>) {
        *self.window_hook.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = hook;
    }

    /// Get document metadata (alias for get_metadata)
    pub fn get_document_metadata(
        &self,
        ws: &WorkspaceId,
        doc_id: &DocId,
    ) -> Option<DocumentMetadata> {
        self.get_metadata(ws, doc_id)
    }

    /// Update document sharing permissions, as `by`: its owner or a
    /// workspace owner, checked holding the document.
    pub fn update_document_shares_as(
        &self,
        ws: &WorkspaceId,
        doc_id: &DocId,
        shares: &[super::protocol::ShareEntry],
        by: &super::permissions::Principal<'_>,
        enforce: bool,
    ) -> Result<(), AccessError> {
        self.write_shares(ws, doc_id, shares, Some((by, enforce)))
    }

    /// [`Self::update_document_shares_as`] with nobody to check, as tests
    /// seed a document's grants.
    #[cfg(test)]
    pub fn update_document_shares(
        &self,
        ws: &WorkspaceId,
        doc_id: &DocId,
        shares: &[super::protocol::ShareEntry],
    ) -> Result<(), String> {
        self.write_shares(ws, doc_id, shares, None).map_err(|e| format!("{e:?}"))
    }

    fn write_shares(
        &self,
        ws: &WorkspaceId,
        doc_id: &DocId,
        shares: &[super::protocol::ShareEntry],
        by: Option<(&super::permissions::Principal<'_>, bool)>,
    ) -> Result<(), AccessError> {
        // Load document, held until it's written back.
        let held = self.hold_for_access(ws, doc_id);
        if let Some((by, enforce)) = by {
            held.allows(by, enforce)?;
        }
        let mut doc = held.read().map_err(AccessError::Failed)?;

        // Build new shares list
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);

        let new_shares: Vec<DocumentShare> = shares
            .iter()
            .filter(|s| s.permission != "none") // "none" means remove access
            .map(|s| DocumentShare {
                user_id: s.user_id.clone(),
                user_name: s.user_name.clone(),
                permission: s.permission.clone(),
                shared_at: now,
            })
            .collect();

        // Update document JSON
        doc["sharedWith"] = serde_json::to_value(&new_shares)
            .map_err(|e| AccessError::Failed(format!("Failed to serialize shares: {}", e)))?;

        // Save document
        held.write(doc).map_err(AccessError::Failed)?;

        log::info!(
            "Updated shares for document {}: {} users",
            doc_id.as_str(),
            new_shares.len()
        );
        Ok(())
    }

    /// The documents whose index entry shares them with `user_id`: the ones
    /// [`Self::purge_user_from_workspace_shares`] needs the bodies of. Restore
    /// them first (DSK-314), since it can only change what's on the volume.
    /// In id order, so a purge goes the same way each time.
    pub fn documents_shared_with(&self, ws: &WorkspaceId, user_id: &str) -> Vec<DocId> {
        let mut ids: Vec<DocId> = self
            .list_documents(ws)
            .into_iter()
            .filter(|m| m.shared_with.as_ref().is_some_and(|s| s.iter().any(|e| e.user_id == user_id)))
            .map(|m| m.id)
            .collect();
        ids.sort_by(|a, b| a.as_str().cmp(b.as_str()));
        ids
    }

    /// Drop a single user's share grant (`sharedWith`) from every document in a
    /// workspace. For each document that currently shares with `user_id`, the
    /// entry is removed and the remaining grants are kept verbatim — including
    /// their original `sharedAt` (unlike [`update_document_shares`], which
    /// rebuilds the whole list with a fresh timestamp). Documents the user was
    /// never shared on are left untouched (no version bump, no R2 write).
    /// Ownership (`owner_id`) is never affected. Returns the ids of the
    /// documents actually modified; a write that fails doesn't stop the purge
    /// ([`PartlyDone`]).
    pub fn purge_user_from_workspace_shares(
        &self,
        ws: &WorkspaceId,
        user_id: &str,
    ) -> Result<Vec<DocId>, PartlyDone<Vec<DocId>>> {
        let mut purged = Vec::new();
        let mut failed = None;
        for doc_id in self.documents_shared_with(ws, user_id) {
            let held = self.hold_for_access(ws, &doc_id);
            let mut doc = match held.read() {
                Ok(d) => d,
                Err(e) => {
                    log::warn!(
                        "purge-member: skip {}/{}: {}",
                        ws.as_str(),
                        doc_id.as_str(),
                        e
                    );
                    continue;
                }
            };

            // Re-read the body's shares (authoritative over the index snapshot)
            // and drop the target user, keeping every other grant verbatim.
            let existing: Vec<DocumentShare> = doc
                .get("sharedWith")
                .and_then(|v| serde_json::from_value(v.clone()).ok())
                .unwrap_or_default();
            let before = existing.len();
            let kept: Vec<DocumentShare> = existing
                .into_iter()
                .filter(|e| e.user_id != user_id)
                .collect();
            // Index said this doc shared with the user but the body disagrees
            // (stale index) — nothing to write, skip to avoid a needless bump.
            if kept.len() == before {
                continue;
            }

            // Written as a change of access, holding the document: a plain
            // save would take its lock again, and keep the stored shares.
            let written = serde_json::to_value(&kept)
                .map_err(|e| format!("Failed to serialize shares: {}", e))
                .and_then(|kept| {
                    doc["sharedWith"] = kept;
                    held.write(doc)
                });
            if let Err(e) = written {
                log::warn!("purge-member: couldn't write {}/{}: {}", ws.as_str(), doc_id.as_str(), e);
                failed.get_or_insert(e);
                continue;
            }
            log::info!(
                "purge-member: dropped a share grant from {}/{} ({} grants remain)",
                ws.as_str(),
                doc_id.as_str(),
                kept.len()
            );
            purged.push(doc_id);
        }

        PartlyDone::of(purged, failed)
    }

    /// The documents [`Self::retain_workspace_shares`] needs the bodies of, by
    /// their index entries: one naming a non-member, or with a name field that
    /// may hold an id. Restore them first (DSK-314), as for a purge. In id
    /// order, as for a purge.
    pub fn documents_to_review(&self, ws: &WorkspaceId, members: &HashSet<String>) -> Vec<DocId> {
        let mut ids: Vec<DocId> = self
            .list_documents(ws)
            .into_iter()
            .filter(|meta| {
                let stale_grant =
                    meta.shared_with.as_ref().is_some_and(|s| s.iter().any(|e| !members.contains(&e.user_id)));
                let owner_id = meta.owner_id.as_deref();
                let modified_by = meta.last_modified_by.as_deref();
                let id_in_name = [meta.owner_name.as_deref(), meta.last_modified_by_name.as_deref()]
                    .into_iter()
                    .flatten()
                    .any(|name| holds_account_id(name, owner_id, modified_by));
                stale_grant || id_in_name
            })
            .map(|meta| meta.id)
            .collect();
        ids.sort_by(|a, b| a.as_str().cmp(b.as_str()));
        ids
    }

    /// Keep only `members`' share grants in every document of `ws`, and clear
    /// `ownerName` / `lastModifiedByName` where they hold an account id rather
    /// than a name (DSK-17). The whole-workspace form of
    /// [`Self::purge_user_from_workspace_shares`], for grants a departure left
    /// behind before that hook existed or out of its reach. A kept grant stays
    /// verbatim, ids themselves (`ownerId`, `lastModifiedBy`) are never touched,
    /// and a document with nothing to change isn't rewritten. With `dry_run`
    /// nothing is written; the report says what would change. A write that
    /// fails doesn't stop it ([`PartlyDone`]).
    pub fn retain_workspace_shares(
        &self,
        ws: &WorkspaceId,
        members: &HashSet<String>,
        dry_run: bool,
    ) -> Result<RetainReport, PartlyDone<RetainReport>> {
        let mut report = RetainReport::default();
        let mut failed = None;
        for doc_id in self.documents_to_review(ws, members) {
            let held = self.hold_for_access(ws, &doc_id);
            let mut doc = match held.read() {
                Ok(d) => d,
                Err(e) => {
                    log::warn!("retain-members: skip {}/{}: {}", ws.as_str(), doc_id.as_str(), e);
                    continue;
                }
            };
            // The body is authoritative over the index snapshot.
            let existing: Vec<DocumentShare> = doc
                .get("sharedWith")
                .and_then(|v| serde_json::from_value(v.clone()).ok())
                .unwrap_or_default();
            let before = existing.len();
            let kept: Vec<DocumentShare> =
                existing.into_iter().filter(|e| members.contains(&e.user_id)).collect();
            let dropped = before - kept.len();
            let owner_id = doc.get("ownerId").and_then(|v| v.as_str()).map(String::from);
            let modified_by = doc.get("lastModifiedBy").and_then(|v| v.as_str()).map(String::from);
            let id_names: Vec<&str> = ["ownerName", "lastModifiedByName"]
                .into_iter()
                .filter(|field| {
                    doc.get(*field)
                        .and_then(|v| v.as_str())
                        .is_some_and(|name| holds_account_id(name, owner_id.as_deref(), modified_by.as_deref()))
                })
                .collect();
            if dropped == 0 && id_names.is_empty() {
                continue;
            }

            if !dry_run {
                let written = (|| {
                    if dropped > 0 {
                        doc["sharedWith"] = serde_json::to_value(&kept)
                            .map_err(|e| format!("Failed to serialize shares: {}", e))?;
                    }
                    if let Some(body) = doc.as_object_mut() {
                        for field in &id_names {
                            body.remove(*field);
                        }
                    }
                    // As a change of access, holding the document: a plain
                    // save would take its lock again, and keep the stored
                    // shares.
                    held.write(doc)
                })();
                if let Err(e) = written {
                    log::warn!("retain-members: couldn't write {}/{}: {}", ws.as_str(), doc_id.as_str(), e);
                    failed.get_or_insert(e);
                    continue;
                }
                log::info!(
                    "retain-members: {}/{} dropped {} grant(s), cleared {} name field(s)",
                    ws.as_str(),
                    doc_id.as_str(),
                    dropped,
                    id_names.len()
                );
            }
            report.grants_dropped += dropped;
            report.names_cleared += id_names.len();
            report.documents.push(doc_id);
        }
        PartlyDone::of(report, failed)
    }

    /// Set (or clear, with `None`) a document's collection membership. A document
    /// belongs to at most one collection; passing a new id reassigns it, `None`
    /// unassigns it. Writes `collectionId` onto the body and saves through the
    /// normal path, so `metadata_from_body` lifts it into the index and the save
    /// mirrors body + index to R2 — no separate membership store. Mirrors
    /// `update_document_shares` (metadata-shaped mutation of the body). Any
    /// editor may call it, and the save keeps the stored owner and shares.
    pub fn update_document_collection(
        &self,
        ws: &WorkspaceId,
        doc_id: &DocId,
        collection_id: Option<&str>,
    ) -> Result<(), String> {
        let mut doc = self.get_document(ws, doc_id)?;
        self.at_window("after-collection-read");
        match collection_id {
            Some(cid) => doc["collectionId"] = serde_json::json!(cid),
            None => {
                if let Some(obj) = doc.as_object_mut() {
                    obj.remove("collectionId");
                }
            }
        }
        self.save_document(ws, doc)
    }

    /// Transfer document ownership to another user, as `by`: its owner or a
    /// workspace owner, checked holding the document. Two transfers sent
    /// together: the second finds its caller no longer the owner.
    #[allow(clippy::too_many_arguments)]
    pub fn transfer_ownership_as(
        &self,
        ws: &WorkspaceId,
        doc_id: &DocId,
        new_owner_id: &str,
        new_owner_name: &str,
        previous_owner_id: &str,
        by: &super::permissions::Principal<'_>,
        enforce: bool,
    ) -> Result<(), AccessError> {
        self.write_transfer(ws, doc_id, new_owner_id, new_owner_name, previous_owner_id, Some((by, enforce)))
    }

    /// [`Self::transfer_ownership_as`] with nobody to check, for tests.
    #[cfg(test)]
    pub fn transfer_ownership(
        &self,
        ws: &WorkspaceId,
        doc_id: &DocId,
        new_owner_id: &str,
        new_owner_name: &str,
        previous_owner_id: &str,
    ) -> Result<(), String> {
        self.write_transfer(ws, doc_id, new_owner_id, new_owner_name, previous_owner_id, None)
            .map_err(|e| format!("{e:?}"))
    }

    fn write_transfer(
        &self,
        ws: &WorkspaceId,
        doc_id: &DocId,
        new_owner_id: &str,
        new_owner_name: &str,
        previous_owner_id: &str,
        by: Option<(&super::permissions::Principal<'_>, bool)>,
    ) -> Result<(), AccessError> {
        // Load document, held until it's written back.
        let held = self.hold_for_access(ws, doc_id);
        if let Some((by, enforce)) = by {
            held.allows(by, enforce)?;
        }
        let mut doc = held.read().map_err(AccessError::Failed)?;

        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);

        // Update owner fields
        doc["ownerId"] = serde_json::json!(new_owner_id);
        doc["ownerName"] = serde_json::json!(new_owner_name);

        // Add previous owner as an editor in the shares
        let mut shares: Vec<DocumentShare> = doc["sharedWith"]
            .as_array()
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| serde_json::from_value(v.clone()).ok())
                    .collect()
            })
            .unwrap_or_default();

        // Remove new owner from shares (they're owner now)
        shares.retain(|s| s.user_id != new_owner_id);

        // Add previous owner as editor if not already in shares
        if !shares.iter().any(|s| s.user_id == previous_owner_id) {
            shares.push(DocumentShare {
                user_id: previous_owner_id.to_string(),
                user_name: doc["lastModifiedByName"]
                    .as_str()
                    .unwrap_or("Previous Owner")
                    .to_string(),
                permission: "edit".to_string(),
                shared_at: now,
            });
        }

        doc["sharedWith"] = serde_json::to_value(&shares)
            .map_err(|e| AccessError::Failed(format!("Failed to serialize shares: {}", e)))?;

        // Save document
        held.write(doc).map_err(AccessError::Failed)?;

        log::info!(
            "Transferred ownership of document {} from {} to {}",
            doc_id.as_str(),
            previous_owner_id,
            new_owner_id
        );
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn collection_def_serializes_camelcase() {
        // Contract guard (JP-159): the wire shape docushark-web + the editor's
        // RelayCollectionDef mirror. camelCase keys, color omitted when None.
        let def = CollectionDef {
            id: "c1".into(),
            name: "Alpha".into(),
            color: Some("#fff".into()),
            order: 2,
        };
        let v = serde_json::to_value(&def).unwrap();
        let obj = v.as_object().unwrap();
        assert_eq!(
            obj.keys().cloned().collect::<std::collections::BTreeSet<_>>(),
            ["color", "id", "name", "order"].iter().map(|s| s.to_string()).collect(),
        );
        assert!(obj.keys().all(|k| !k.contains('_')), "no snake_case leakage");

        let no_color = CollectionDef { id: "c2".into(), name: "B".into(), color: None, order: 0 };
        let v2 = serde_json::to_value(&no_color).unwrap();
        assert!(v2.get("color").is_none(), "color omitted when None");
    }

    #[test]
    fn test_document_store_lifecycle() {
        let dir = tempdir().unwrap();
        let store = DocumentStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("test-doc-1".to_string()).unwrap();

        // Initially empty
        assert!(store.list_documents(&ws).is_empty());

        // Create a test document
        let doc = serde_json::json!({
            "id": "test-doc-1",
            "name": "Test Document",
            "pages": {},
            "pageOrder": ["page1"],
            "activePageId": "page1",
            "createdAt": 1000,
            "modifiedAt": 2000,
            "version": 1,
            "isRelayDocument": true
        });

        // Save document
        store.save_document(&ws, doc.clone()).unwrap();

        // List should now have one document
        let docs = store.list_documents(&ws);
        assert_eq!(docs.len(), 1);
        assert_eq!(docs[0].id.as_str(), "test-doc-1");
        assert_eq!(docs[0].name, "Test Document");
        assert_eq!(docs[0].is_relay_document, Some(true));

        // Get document
        let retrieved = store.get_document(&ws, &doc_id).unwrap();
        assert_eq!(retrieved["id"], "test-doc-1");

        // Delete document
        let deleted = store.delete_document(&ws, &doc_id).unwrap();
        assert!(deleted);

        // List should be empty again
        assert!(store.list_documents(&ws).is_empty());
    }

    #[test]
    fn collection_membership_set_and_clear() {
        let dir = tempdir().unwrap();
        let store = DocumentStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("c-doc".to_string()).unwrap();

        store
            .save_document(
                &ws,
                serde_json::json!({ "id": "c-doc", "name": "C", "pageOrder": ["p"] }),
            )
            .unwrap();

        // Unassigned by default.
        assert_eq!(store.get_metadata(&ws, &doc_id).unwrap().collection_id, None);

        // Assign → surfaces in metadata + on the body.
        store
            .update_document_collection(&ws, &doc_id, Some("coll-1"))
            .unwrap();
        assert_eq!(
            store.get_metadata(&ws, &doc_id).unwrap().collection_id.as_deref(),
            Some("coll-1")
        );
        assert_eq!(store.get_document(&ws, &doc_id).unwrap()["collectionId"], "coll-1");

        // Reassign to a different collection.
        store
            .update_document_collection(&ws, &doc_id, Some("coll-2"))
            .unwrap();
        assert_eq!(
            store.get_metadata(&ws, &doc_id).unwrap().collection_id.as_deref(),
            Some("coll-2")
        );

        // Clear → unassigned again, body key removed.
        store.update_document_collection(&ws, &doc_id, None).unwrap();
        assert_eq!(store.get_metadata(&ws, &doc_id).unwrap().collection_id, None);
        assert!(store.get_document(&ws, &doc_id).unwrap().get("collectionId").is_none());
    }

    #[test]
    fn tags_lift_into_metadata() {
        let dir = tempdir().unwrap();
        let store = DocumentStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();

        // Tagged body → lifted (non-string members dropped).
        let tagged = DocId::from_http_path("t-doc".to_string()).unwrap();
        store
            .save_document(
                &ws,
                serde_json::json!({
                    "id": "t-doc", "name": "T", "pageOrder": ["p"],
                    "tags": ["alpha", 7, "beta"]
                }),
            )
            .unwrap();
        assert_eq!(
            store.get_metadata(&ws, &tagged).unwrap().tags,
            Some(vec!["alpha".to_string(), "beta".to_string()])
        );

        // No tags key → None.
        let untagged = DocId::from_http_path("u-doc".to_string()).unwrap();
        store
            .save_document(
                &ws,
                serde_json::json!({ "id": "u-doc", "name": "U", "pageOrder": ["p"] }),
            )
            .unwrap();
        assert_eq!(store.get_metadata(&ws, &untagged).unwrap().tags, None);

        // Explicit empty list lifts as None (index stays lean).
        let cleared = DocId::from_http_path("e-doc".to_string()).unwrap();
        store
            .save_document(
                &ws,
                serde_json::json!({ "id": "e-doc", "name": "E", "pageOrder": ["p"], "tags": [] }),
            )
            .unwrap();
        assert_eq!(store.get_metadata(&ws, &cleared).unwrap().tags, None);
    }

    #[test]
    fn collections_registry_round_trips_and_sorts() {
        let dir = tempdir().unwrap();
        let ws = WorkspaceId::single_tenant();
        let defs = vec![
            CollectionDef { id: "b".into(), name: "Beta".into(), color: None, order: 1 },
            CollectionDef {
                id: "a".into(),
                name: "Alpha".into(),
                color: Some("#ef4444".into()),
                order: 0,
            },
        ];
        {
            let store = DocumentStore::new(dir.path().to_path_buf());
            assert!(store.list_collections(&ws).is_empty());
            let outcome = store.set_collections(&ws, defs.clone(), None).unwrap();
            assert!(matches!(outcome, SetCollectionsOutcome::Updated { version: 1 }));
            // Sorted by order.
            let listed = store.list_collections(&ws);
            assert_eq!(listed.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(), ["a", "b"]);
            assert_eq!(listed[0].color.as_deref(), Some("#ef4444"));
        }
        // A fresh store over the same dir preloads the persisted registry —
        // including the version (the wrapper file shape round-trips).
        let reloaded = DocumentStore::new(dir.path().to_path_buf());
        let (listed, version) = reloaded.collections_snapshot(&ws);
        assert_eq!(listed.len(), 2);
        assert_eq!(version, 1);

        // Wholesale replace bumps again.
        let outcome = reloaded
            .set_collections(
                &ws,
                vec![CollectionDef { id: "c".into(), name: "C".into(), color: None, order: 0 }],
                None,
            )
            .unwrap();
        assert!(matches!(outcome, SetCollectionsOutcome::Updated { version: 2 }));
        assert_eq!(
            reloaded.list_collections(&ws).iter().map(|c| c.id.clone()).collect::<Vec<_>>(),
            ["c"]
        );
    }

    #[test]
    fn collections_legacy_bare_array_loads_as_v0_and_upgrades_on_write() {
        let dir = tempdir().unwrap();
        let ws = WorkspaceId::single_tenant();
        // Pre-JP-424 file: a bare CollectionDef array.
        {
            let store = DocumentStore::new(dir.path().to_path_buf());
            let path = store.collections_path(&ws);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, br#"[{"id":"x","name":"X","order":0}]"#).unwrap();
        }
        let store = DocumentStore::new(dir.path().to_path_buf());
        let (defs, version) = store.collections_snapshot(&ws);
        assert_eq!(defs.len(), 1);
        assert_eq!(version, 0, "legacy bare array reads as version 0");

        // First accepted write (conditional on the legacy version) upgrades the
        // file to the wrapper shape.
        let outcome = store
            .set_collections(
                &ws,
                vec![CollectionDef { id: "x".into(), name: "X2".into(), color: None, order: 0 }],
                Some(0),
            )
            .unwrap();
        assert!(matches!(outcome, SetCollectionsOutcome::Updated { version: 1 }));
        let raw = std::fs::read_to_string(store.collections_path(&ws)).unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(parsed["version"], 1, "file rewritten in wrapper form");
        assert_eq!(parsed["collections"][0]["name"], "X2");
    }

    #[test]
    fn collections_expected_version_gates_the_write() {
        let dir = tempdir().unwrap();
        let store = DocumentStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        let def = |id: &str, order: i64| CollectionDef {
            id: id.into(),
            name: id.to_uppercase(),
            color: None,
            order,
        };
        store.set_collections(&ws, vec![def("a", 0)], None).unwrap(); // v1

        // Stale expectation ⇒ conflict, nothing written.
        let outcome = store.set_collections(&ws, vec![def("b", 0)], Some(0)).unwrap();
        match outcome {
            SetCollectionsOutcome::VersionConflict { current_version, current } => {
                assert_eq!(current_version, 1);
                assert_eq!(current.len(), 1);
                assert_eq!(current[0].id, "a");
            }
            other => panic!("expected conflict, got {:?}", other),
        }
        assert_eq!(store.list_collections(&ws)[0].id, "a", "conflicting write must not land");

        // Matching expectation ⇒ accepted.
        let outcome = store.set_collections(&ws, vec![def("b", 0)], Some(1)).unwrap();
        assert!(matches!(outcome, SetCollectionsOutcome::Updated { version: 2 }));

        // Blind write (legacy client) still lands and bumps.
        let outcome = store.set_collections(&ws, vec![def("c", 0)], None).unwrap();
        assert!(matches!(outcome, SetCollectionsOutcome::Updated { version: 3 }));
    }

    fn style_profile(id: &str, name: &str) -> StyleProfileDef {
        StyleProfileDef {
            id: id.into(),
            name: name.into(),
            properties: serde_json::json!({ "fill": "#4a90d9" }),
            created_at: 1,
            favorite: false,
            collection_ids: vec![],
        }
    }

    #[test]
    fn style_profiles_expected_version_gates_the_write() {
        let dir = tempdir().unwrap();
        let store = DocumentStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        store
            .set_style_profiles(&ws, vec![style_profile("a", "A")], None)
            .unwrap(); // v1

        // Stale expectation ⇒ conflict, nothing written.
        let outcome = store
            .set_style_profiles(&ws, vec![style_profile("b", "B")], Some(0))
            .unwrap();
        match outcome {
            SetStyleProfilesOutcome::VersionConflict { current_version, current } => {
                assert_eq!(current_version, 1);
                assert_eq!(current.len(), 1);
                assert_eq!(current[0].id, "a");
            }
            other => panic!("expected conflict, got {:?}", other),
        }
        assert_eq!(
            store.style_profiles_snapshot(&ws).0[0].id,
            "a",
            "conflicting write must not land"
        );

        // Matching expectation ⇒ accepted.
        let outcome = store
            .set_style_profiles(&ws, vec![style_profile("b", "B")], Some(1))
            .unwrap();
        assert!(matches!(outcome, SetStyleProfilesOutcome::Updated { version: 2 }));
    }

    #[test]
    fn style_profiles_survive_a_reload_and_track_config_bytes() {
        let dir = tempdir().unwrap();
        let ws = WorkspaceId::single_tenant();
        let recorded = {
            let store = DocumentStore::new(dir.path().to_path_buf());
            assert_eq!(store.workspace_config_bytes(&ws), 0, "nothing stored yet");
            store
                .set_style_profiles(&ws, vec![style_profile("a", "Dark Neon")], None)
                .unwrap();
            let bytes = store.workspace_config_bytes(&ws);
            assert!(bytes > 0, "a written registry contributes config bytes");
            bytes
        };

        // A fresh store over the same volume reloads the registry from disk and
        // recovers the same meter contribution — the number must survive a
        // restart or the meter would silently drop to zero on every deploy.
        let reloaded = DocumentStore::new(dir.path().to_path_buf());
        let (profiles, version) = reloaded.style_profiles_snapshot(&ws);
        assert_eq!(profiles.len(), 1);
        assert_eq!(profiles[0].name, "Dark Neon");
        assert_eq!(version, 1);
        assert_eq!(reloaded.workspace_config_bytes(&ws), recorded);
        assert_eq!(reloaded.total_config_bytes(), recorded);
    }

    #[test]
    fn projected_style_profiles_bytes_matches_what_gets_written() {
        // The quota gate rejects on the *projected* size, so a projection that
        // disagreed with the eventual file would gate on a fiction.
        let dir = tempdir().unwrap();
        let store = DocumentStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        let profiles = vec![style_profile("a", "A"), style_profile("b", "B")];

        let projected = store.projected_style_profiles_bytes(&ws, &profiles);
        store.set_style_profiles(&ws, profiles, None).unwrap();
        assert_eq!(projected, store.workspace_config_bytes(&ws));
    }

    #[tokio::test]
    async fn style_profiles_restore_from_object_store_on_cold_machine() {
        let dir = tempdir().unwrap();
        let store = DocumentStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        let mirrored = serde_json::to_string(&StyleProfilesFile {
            version: 7,
            profiles: vec![style_profile("a", "Restored")],
        })
        .unwrap();
        let fake = FakeObjectStore {
            style_profiles: Some(mirrored.into_bytes()),
            ..Default::default()
        };

        store.restore_workspace_style_profiles_from(&fake, &ws).await.unwrap();

        let (profiles, version) = store.style_profiles_snapshot(&ws);
        assert_eq!(profiles.len(), 1);
        assert_eq!(profiles[0].name, "Restored");
        assert_eq!(version, 7, "the mirrored version is preserved, not reset");
        assert!(store.workspace_config_bytes(&ws) > 0);
    }

    #[test]
    fn collections_presence_guard_and_probe_memoization() {
        let dir = tempdir().unwrap();
        let store = DocumentStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        // Never touched: not loaded (the ensure path would probe R2 once).
        assert!(!store.has_workspace_collections_loaded(&ws));
        store.memoize_collections_probe(&ws);
        assert!(store.has_workspace_collections_loaded(&ws));
        assert!(store.list_collections(&ws).is_empty());
        // A memoized empty entry is presence — an emptied registry must not be
        // treated as "cold" again (stale-mirror resurrection guard).
        assert_eq!(store.collections_snapshot(&ws).1, 0);
    }

    #[test]
    fn sanitize_collection_defs_dedupes_and_rejects() {
        let def = |id: &str, name: &str| CollectionDef {
            id: id.into(),
            name: name.into(),
            color: None,
            order: 0,
        };
        // Duplicate ids: keep-first heal, not an error.
        let out =
            sanitize_collection_defs(vec![def("a", "First"), def("a", "Second"), def("b", "B")])
                .unwrap();
        assert_eq!(out.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), ["First", "B"]);

        // Structural violations reject.
        assert!(sanitize_collection_defs(vec![def("", "X")]).is_err());
        assert!(sanitize_collection_defs(vec![def("a", "   ")]).is_err());
        assert!(sanitize_collection_defs(vec![def("a", &"n".repeat(121))]).is_err());
        assert!(sanitize_collection_defs(vec![def(&"i".repeat(65), "X")]).is_err());
        let mut oversized_color = def("a", "X");
        oversized_color.color = Some("c".repeat(33));
        assert!(sanitize_collection_defs(vec![oversized_color]).is_err());
        // What isn't a colour is left out, and the rest of the list is kept.
        let kept = |color: &str| {
            let mut c = def("a", "X");
            c.color = Some(color.into());
            sanitize_collection_defs(vec![c, def("b", "B")]).map(|out| (out.len(), out[0].color.clone())).unwrap()
        };
        for color in ["#3b8", "#3b8f", "#3b82f6", "#3B82F6cc", "teal"] {
            assert_eq!(kept(color), (2, Some(color.to_string())), "{color}");
        }
        for not_one in ["", "#", "#12", "#12345", "#3b82fg", "two words", "rgb(1,2,3)", "var(--x)", "red;"] {
            assert_eq!(kept(not_one), (2, None), "{not_one:?}");
        }
        let too_many: Vec<_> =
            (0..=MAX_COLLECTIONS_PER_WORKSPACE).map(|i| def(&format!("c{}", i), "N")).collect();
        assert!(sanitize_collection_defs(too_many).is_err());

        // At the cap is fine.
        let at_cap: Vec<_> =
            (0..MAX_COLLECTIONS_PER_WORKSPACE).map(|i| def(&format!("c{}", i), "N")).collect();
        assert_eq!(sanitize_collection_defs(at_cap).unwrap().len(), MAX_COLLECTIONS_PER_WORKSPACE);
    }

    #[test]
    fn write_atomic_lands_content_and_leaves_no_temp_residue() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("out.json");
        write_atomic(&path, b"first").unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"first");
        // Overwrite via rename-over-existing.
        write_atomic(&path, b"second").unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"second");
        // No stray temp files.
        let residue: Vec<_> = std::fs::read_dir(dir.path())
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().contains(".tmp-"))
            .collect();
        assert!(residue.is_empty(), "temp files must be renamed or removed");
    }

    #[test]
    fn prune_deleted_records_drops_only_aged() {
        let mut map = std::collections::BTreeMap::new();
        map.insert(
            "fresh".to_string(),
            DeletedRecord { deleted_at_ms: 9_000, last_server_version: 1, owner_id: None },
        );
        map.insert(
            "old".to_string(),
            DeletedRecord { deleted_at_ms: 1_000, last_server_version: 1, owner_id: None },
        );
        // now=10_000, ttl=5_000 ⇒ "old" (age 9_000) pruned, "fresh" (age 1_000) kept.
        let removed = prune_deleted_records(&mut map, 10_000, 5_000);
        assert!(removed);
        assert!(map.contains_key("fresh"));
        assert!(!map.contains_key("old"));
    }

    #[test]
    fn tombstone_blocks_resave_and_override_clears_it() {
        let dir = tempdir().unwrap();
        let store = DocumentStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("t-doc".to_string()).unwrap();

        store
            .save_document(&ws, serde_json::json!({ "id": "t-doc", "name": "T", "ownerId": "u1" }))
            .unwrap();
        assert!(!store.is_deleted(&ws, &doc_id));

        // Delete → tombstoned (owner recorded for the override gate).
        assert!(store.delete_document(&ws, &doc_id).unwrap());
        assert!(store.is_deleted(&ws, &doc_id));
        assert_eq!(store.tombstone_owner(&ws, &doc_id).as_deref(), Some("u1"));

        // A blind re-create is refused (resurrection guard).
        let outcome = store
            .save_document_with_expected_version(
                &ws,
                serde_json::json!({ "id": "t-doc", "name": "T again" }),
                None,
                None,
            )
            .unwrap();
        assert_eq!(outcome, SaveOutcome::Tombstoned);

        // Deliberate override: clear the tombstone, then the save creates it anew.
        assert!(store.clear_tombstone(&ws, &doc_id));
        assert!(!store.is_deleted(&ws, &doc_id));
        let outcome = store
            .save_document_with_expected_version(
                &ws,
                serde_json::json!({ "id": "t-doc", "name": "T restored" }),
                None,
                None,
            )
            .unwrap();
        assert!(matches!(outcome, SaveOutcome::Created { .. }));
    }

    #[test]
    fn a_new_document_is_refused_an_id_that_could_share_another_ones_objects() {
        // DSK-324: object storage normalizes keys to NFC, and a published
        // manifest is `{id}.manifest.json`.
        let dir = tempfile::tempdir().unwrap();
        let store = DocumentStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        for bad in ["doc-\u{212A}", "cafe\u{301}", "plan.manifest"] {
            let outcome = store
                .save_document_with_expected_version(
                    &ws,
                    serde_json::json!({ "id": bad, "name": "Twin" }),
                    None,
                    None,
                )
                .unwrap();
            assert_eq!(outcome, SaveOutcome::IdNotCreatable, "{bad:?}");
            assert!(store.get_metadata(&ws, &DocId::from_http_path(bad.to_string()).unwrap()).is_none());
        }
        let outcome = store
            .save_document_with_expected_version(
                &ws,
                serde_json::json!({ "id": "caf\u{e9}", "name": "NFC" }),
                None,
                None,
            )
            .unwrap();
        assert!(matches!(outcome, SaveOutcome::Created { .. }));
    }

    #[test]
    fn an_existing_document_keeps_an_id_no_new_one_may_have() {
        // A document stored before DSK-324 stays writable under its id.
        let dir = tempfile::tempdir().unwrap();
        let store = DocumentStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        let legacy = "doc-\u{212A}";
        let doc_id = DocId::from_http_path(legacy.to_string()).unwrap();
        let body = serde_json::json!({ "id": legacy, "name": "Legacy" });
        store
            .index
            .write()
            .unwrap()
            .entry(ws.clone())
            .or_default()
            .insert(legacy.to_string(), DocumentStore::metadata_from_body(&body, doc_id.clone(), 1));
        let outcome = store
            .save_document_with_expected_version(&ws, serde_json::json!({ "id": legacy, "name": "Edited" }), None, None)
            .unwrap();
        assert_eq!(outcome, SaveOutcome::Updated { version: 2 });
    }

    #[test]
    fn a_new_document_is_refused_the_twin_of_an_existing_one() {
        // DSK-324: stored before the rule, under ids no new document may have.
        let dir = tempfile::tempdir().unwrap();
        let store = DocumentStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        for legacy in ["doc-\u{212A}", "plan.manifest"] {
            let doc_id = DocId::from_http_path(legacy.to_string()).unwrap();
            let body = serde_json::json!({ "id": legacy, "name": "Legacy" });
            store
                .index
                .write()
                .unwrap()
                .entry(ws.clone())
                .or_default()
                .insert(legacy.to_string(), DocumentStore::metadata_from_body(&body, doc_id, 1));
        }
        for twin in ["doc-K", "plan"] {
            let outcome = store
                .save_document_with_expected_version(&ws, serde_json::json!({ "id": twin, "name": "Twin" }), None, None)
                .unwrap();
            assert_eq!(outcome, SaveOutcome::IdNotCreatable, "{twin:?}");
            assert!(!store.id_is_storable(&ws, &DocId::from_http_path(twin.to_string()).unwrap()));
        }
        let fine = store
            .save_document_with_expected_version(&ws, serde_json::json!({ "id": "doc-L", "name": "Fine" }), None, None)
            .unwrap();
        assert!(matches!(fine, SaveOutcome::Created { .. }));
        // An existing ordinary document isn't its own twin.
        assert!(store.id_is_storable(&ws, &DocId::from_http_path("doc-L".to_string()).unwrap()));
    }

    #[test]
    fn a_new_document_is_refused_the_twin_of_a_recently_deleted_one() {
        // DSK-324: a deleted document's objects may outlive it (storage deletes
        // are best-effort), and its published copy may still be served.
        let dir = tempfile::tempdir().unwrap();
        let store = DocumentStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        for legacy in ["doc-\u{212A}", "plan.manifest"] {
            let body = serde_json::to_vec(&serde_json::json!({ "id": legacy, "name": "Legacy" })).unwrap();
            store.install_restored_doc(&ws, &body, None).unwrap();
            assert!(store.delete_document(&ws, &DocId::from_http_path(legacy.to_string()).unwrap()).unwrap());
        }
        for twin in ["doc-K", "plan"] {
            let outcome = store
                .save_document_with_expected_version(&ws, serde_json::json!({ "id": twin, "name": "Twin" }), None, None)
                .unwrap();
            assert_eq!(outcome, SaveOutcome::IdNotCreatable, "{twin:?}");
            assert!(!store.id_is_storable(&ws, &DocId::from_http_path(twin.to_string()).unwrap()), "{twin:?}");
        }
        // Past the tombstone window the deleted document is forgotten, as for
        // re-creating its own id.
        for record in store.deleted_ids.write().unwrap().get_mut(&ws).unwrap().values_mut() {
            record.deleted_at_ms = 0;
        }
        let later = store
            .save_document_with_expected_version(&ws, serde_json::json!({ "id": "doc-K", "name": "Later" }), None, None)
            .unwrap();
        assert!(matches!(later, SaveOutcome::Created { .. }));
    }

    #[tokio::test]
    async fn a_restore_installs_no_sidecar_while_a_twin_in_another_form_is_listed() {
        // DSK-324: a twin in another Unicode form shares this id's `.ydoc` key,
        // and a sidecar carries no id, so with one listed only the checked body
        // is installed. A `.manifest` twin shares only the published copy: the
        // sidecar is this document's.
        for (twin, installed) in [(None, true), (Some("doc-\u{212A}"), false), (Some("doc-K.manifest"), true)] {
            let dir = tempdir().unwrap();
            let store = DocumentStore::new(dir.path().to_path_buf());
            let ws = WorkspaceId::single_tenant();
            if let Some(twin) = twin {
                let body = serde_json::to_vec(&serde_json::json!({ "id": twin, "name": "Twin" })).unwrap();
                store.install_restored_doc(&ws, &body, None).unwrap();
            }
            let fake = FakeObjectStore {
                json: Some(br#"{"id":"doc-K","name":"In storage","serverVersion":1}"#.to_vec()),
                ydoc: Some(b"a sidecar".to_vec()),
                ..Default::default()
            };
            let k = DocId::from_http_path("doc-K".to_string()).unwrap();
            assert_eq!(store.restore_doc_from(&fake, &ws, &k).await, Ok(true));
            assert_eq!(store.get_document(&ws, &k).unwrap()["name"], "In storage");
            assert_eq!(store.ydoc_path(&ws, &k).exists(), installed, "twin: {twin:?}");
        }
    }

    /// The document mirror ops sent since the last call, described.
    fn mirror_log(rx: &mut tokio::sync::mpsc::UnboundedReceiver<MirrorOp>) -> Vec<String> {
        let mut log = Vec::new();
        while let Ok(op) = rx.try_recv() {
            log.push(match op {
                MirrorOp::Put { doc_id, ext, .. } => format!("put {ext} {}", doc_id.as_str()),
                MirrorOp::Delete { doc_id, .. } => format!("delete {}", doc_id.as_str()),
                MirrorOp::SyncSidecar { doc_id, .. } => format!("sync ydoc {}", doc_id.as_str()),
                _ => continue,
            });
        }
        log
    }

    /// A store with a mirror sink, holding legacy documents under these ids,
    /// stored before DSK-324's rule.
    fn store_with_legacy(
        dir: &std::path::Path,
        ids: &[&str],
    ) -> (DocumentStore, WorkspaceId, tokio::sync::mpsc::UnboundedReceiver<MirrorOp>) {
        let mut store = DocumentStore::new(dir.to_path_buf());
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        store.set_mirror_sink(tx);
        let ws = WorkspaceId::single_tenant();
        for id in ids {
            let body = serde_json::to_vec(&serde_json::json!({ "id": id, "name": id })).unwrap();
            store.install_restored_doc(&ws, &body, None).unwrap();
        }
        (store, ws, rx)
    }

    #[test]
    fn a_delete_leaves_the_objects_a_twin_in_another_form_shares() {
        // DSK-324: object storage names objects in NFC, so a listed document
        // that is this one in another Unicode form shares its body and sidecar
        // there. Deleting them deleted the twin's durable copy. The twin's own
        // are written there instead (the worker uploads its sidecar, or
        // deletes the stored one when it has none), and its body counts as
        // unconfirmed until then, so eviction waits for that upload. Either of
        // the two may be the one deleted.
        for (gone, twin) in [("doc-K", "doc-\u{212A}"), ("doc-\u{212A}", "doc-K")] {
            for twin_has_sidecar in [true, false] {
                let dir = tempdir().unwrap();
                let (store, ws, mut rx) = store_with_legacy(dir.path(), &["doc-K", "doc-\u{212A}"]);
                let gone_id = DocId::from_http_path(gone.into()).unwrap();
                let twin_id = DocId::from_http_path(twin.into()).unwrap();
                store.persist_ydoc_binary(&ws, &gone_id, b"gone").unwrap();
                if twin_has_sidecar {
                    store.persist_ydoc_binary(&ws, &twin_id, b"twin").unwrap();
                }
                mirror_log(&mut rx);

                assert!(!store.upload_unconfirmed(&ws, &twin_id), "restored from storage: confirmed");
                assert!(store.delete_document(&ws, &gone_id).unwrap());
                assert_eq!(mirror_log(&mut rx), vec![format!("sync ydoc {twin}"), format!("put json {twin}")], "{gone:?}");
                assert!(store.upload_unconfirmed(&ws, &twin_id), "{gone:?}: evictable before its upload lands");
                // Here, the twin keeps its own files.
                assert!(store.doc_path(&ws, &twin_id).exists());
                assert_eq!(store.ydoc_path(&ws, &twin_id).exists(), twin_has_sidecar);
            }
        }
    }

    #[test]
    fn a_delete_leaves_storage_alone_for_a_twin_held_only_there() {
        // DSK-324: a twin whose body isn't on this machine (evicted, JP-231)
        // may have its only copy in object storage.
        let dir = tempdir().unwrap();
        let (store, ws, mut rx) = store_with_legacy(dir.path(), &["doc-K", "doc-\u{212A}"]);
        let twin = DocId::from_http_path("doc-\u{212A}".into()).unwrap();
        std::fs::remove_file(store.doc_path(&ws, &twin)).unwrap();
        mirror_log(&mut rx);

        assert!(store.delete_document(&ws, &DocId::from_http_path("doc-K".into()).unwrap()).unwrap());
        assert_eq!(mirror_log(&mut rx), Vec::<String>::new());
    }

    #[test]
    fn deleting_twins_at_once_still_deletes_their_objects() {
        // DSK-324: each reads its twins as it unlists itself, so the later of
        // two deletes at once finds none and deletes the shared objects. Read
        // earlier, each found the other and neither did: they stayed in
        // storage, to come back once the tombstones expire.
        for _ in 0..25 {
            let dir = tempdir().unwrap();
            let (store, ws, mut rx) = store_with_legacy(dir.path(), &["doc-K", "doc-\u{212A}"]);
            mirror_log(&mut rx);
            let store = std::sync::Arc::new(store);
            let barrier = std::sync::Arc::new(std::sync::Barrier::new(2));
            let deletes: Vec<_> = ["doc-K", "doc-\u{212A}"]
                .into_iter()
                .map(|which| {
                    let (store, barrier, ws) = (store.clone(), barrier.clone(), ws.clone());
                    std::thread::spawn(move || {
                        barrier.wait();
                        store.delete_document(&ws, &DocId::from_http_path(which.into()).unwrap()).unwrap()
                    })
                })
                .collect();
            for delete in deletes {
                assert!(delete.join().unwrap());
            }
            let log = mirror_log(&mut rx);
            assert_eq!(log.iter().filter(|op| op.starts_with("delete doc-")).count(), 1, "{log:?}");
        }
    }

    #[test]
    fn listed_forms_of_one_id_are_never_evicted() {
        // DSK-324: storage holds one body and one sidecar for ids in different
        // Unicode forms, whichever wrote last. Evicted, a form would come back
        // with the other's content, or none, so neither goes while both are
        // listed. A plain document, or a form whose twin is gone, may.
        let dir = tempdir().unwrap();
        let (store, ws, mut rx) = store_with_legacy(dir.path(), &["doc-K", "doc-\u{212A}", "plain"]);
        let evictable = |store: &DocumentStore| -> Vec<String> {
            let mut ids: Vec<String> = store
                .cache_snapshot()
                .into_iter()
                .filter(|e| e.evictable_by_gen)
                .map(|e| e.doc_id.as_str().to_string())
                .collect();
            ids.sort();
            ids
        };
        assert_eq!(evictable(&store), vec!["plain".to_string()]);

        assert!(store.delete_document(&ws, &DocId::from_http_path("doc-\u{212A}".into()).unwrap()).unwrap());
        mirror_log(&mut rx);
        // Its objects are being written again; once that's confirmed, it may go.
        let kept = DocId::from_http_path("doc-K".into()).unwrap();
        assert_eq!(evictable(&store), vec!["plain".to_string()]);
        store.set_mirrored_gen(&ws, &kept, u64::MAX);
        assert_eq!(evictable(&store), vec!["doc-K".to_string(), "plain".to_string()]);
    }

    #[test]
    fn with_three_forms_the_first_twin_in_byte_order_keeps_the_objects() {
        // Å precomposed, A with a combining ring, and the angstrom sign: all
        // one object in storage. Which twin's objects are written doesn't
        // depend on the index's order; a twin only in storage leaves storage
        // alone.
        let forms = ["doc-\u{C5}", "doc-A\u{30A}", "doc-\u{212B}"];
        let dir = tempdir().unwrap();
        let (store, ws, mut rx) = store_with_legacy(dir.path(), &forms);
        mirror_log(&mut rx);
        assert!(store.delete_document(&ws, &DocId::from_http_path(forms[0].into()).unwrap()).unwrap());
        assert_eq!(mirror_log(&mut rx), vec!["sync ydoc doc-A\u{30A}".to_string(), "put json doc-A\u{30A}".to_string()]);
        let owner = DocId::from_http_path(forms[1].into()).unwrap();
        let other = DocId::from_http_path(forms[2].into()).unwrap();
        assert!(store.upload_unconfirmed(&ws, &owner));
        assert!(!store.upload_unconfirmed(&ws, &other), "only the twin whose objects are written waits for them");

        let dir = tempdir().unwrap();
        let (store, ws, mut rx) = store_with_legacy(dir.path(), &forms);
        std::fs::remove_file(store.doc_path(&ws, &DocId::from_http_path(forms[2].into()).unwrap())).unwrap();
        mirror_log(&mut rx);
        assert!(store.delete_document(&ws, &DocId::from_http_path(forms[0].into()).unwrap()).unwrap());
        assert_eq!(mirror_log(&mut rx), Vec::<String>::new());
    }

    #[test]
    fn a_delete_still_deletes_its_objects_beside_a_manifest_twin_or_a_deleted_one() {
        // A `.manifest` twin shares only the published copy, not the body or
        // its sidecar; and a twin deleted earlier is no longer listed, so
        // nothing needs its objects.
        let k = DocId::from_http_path("doc-K".into()).unwrap();
        let dir = tempdir().unwrap();
        let (store, ws, mut rx) = store_with_legacy(dir.path(), &["doc-K", "doc-K.manifest"]);
        mirror_log(&mut rx);
        assert!(store.delete_document(&ws, &k).unwrap());
        assert_eq!(mirror_log(&mut rx), vec!["delete doc-K".to_string()]);

        let dir = tempdir().unwrap();
        let (store, ws, mut rx) = store_with_legacy(dir.path(), &["doc-K", "doc-\u{212A}"]);
        assert!(store.delete_document(&ws, &DocId::from_http_path("doc-\u{212A}".into()).unwrap()).unwrap());
        mirror_log(&mut rx);
        assert!(store.delete_document(&ws, &k).unwrap());
        assert_eq!(mirror_log(&mut rx), vec!["delete doc-K".to_string()]);
    }

    #[tokio::test]
    async fn a_restore_ignores_a_body_that_is_another_documents() {
        // DSK-324: object storage NFC-normalizes keys, so asked for a twin id
        // it answers with the original's body, which must not replace the
        // original's newer copy here.
        let dir = tempdir().unwrap();
        let store = DocumentStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        store
            .save_document(&ws, serde_json::json!({ "id": "doc-K", "name": "Newer here", "ownerId": "u1" }))
            .unwrap();
        let fake = FakeObjectStore {
            json: Some(br#"{"id":"doc-K","name":"Older in storage","serverVersion":1}"#.to_vec()),
            ..Default::default()
        };
        let twin = DocId::from_http_path("doc-\u{212A}".to_string()).unwrap();
        assert_eq!(store.restore_doc_from(&fake, &ws, &twin).await, Ok(false));
        let original = DocId::from_http_path("doc-K".to_string()).unwrap();
        assert_eq!(store.get_document(&ws, &original).unwrap()["name"], "Newer here");
        assert!(store.get_metadata(&ws, &twin).is_none());
    }

    #[tokio::test]
    async fn a_restore_keeps_a_copy_saved_here_whatever_storage_answered() {
        // DSK-314's rule stands with DSK-324's: a document saved here while
        // storage was being read is newer, so storage's body isn't judged.
        let dir = tempdir().unwrap();
        let store = DocumentStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        store
            .save_document(&ws, serde_json::json!({ "id": "doc-A", "name": "Here", "ownerId": "u1" }))
            .unwrap();
        let fake = FakeObjectStore {
            json: Some(br#"{"id":"doc-B","name":"Elsewhere"}"#.to_vec()),
            ..Default::default()
        };
        let id = DocId::from_http_path("doc-A".to_string()).unwrap();
        assert_eq!(store.restore_doc_from(&fake, &ws, &id).await, Ok(true));
        assert_eq!(store.get_document(&ws, &id).unwrap()["name"], "Here");
    }

    #[test]
    fn tombstone_persists_across_store_reload() {
        let dir = tempdir().unwrap();
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("p-doc".to_string()).unwrap();
        {
            let store = DocumentStore::new(dir.path().to_path_buf());
            store
                .save_document(&ws, serde_json::json!({ "id": "p-doc", "name": "P" }))
                .unwrap();
            store.delete_document(&ws, &doc_id).unwrap();
            assert!(store.is_deleted(&ws, &doc_id));
        }
        // A fresh store over the same dir preloads the persisted tombstones.
        let reloaded = DocumentStore::new(dir.path().to_path_buf());
        assert!(reloaded.is_deleted(&ws, &doc_id));
    }

    #[tokio::test]
    async fn restore_tombstones_from_object_store() {
        let dir = tempdir().unwrap();
        let store = DocumentStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("r-doc".to_string()).unwrap();
        assert!(!store.is_deleted(&ws, &doc_id));

        // A cold machine restores the tombstone registry from R2 and honours it.
        let fake = FakeObjectStore {
            deleted_ids: Some(
                br#"{"r-doc":{"deletedAtMs":9999999999999,"lastServerVersion":3}}"#.to_vec(),
            ),
            ..Default::default()
        };
        store.restore_workspace_deleted_ids_from(&fake, &ws).await.unwrap();
        assert!(store.is_deleted(&ws, &doc_id));
    }

    #[tokio::test]
    async fn restore_collections_from_object_store() {
        let dir = tempdir().unwrap();
        let store = DocumentStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        assert!(store.list_collections(&ws).is_empty());

        let fake = FakeObjectStore {
            collections: Some(
                br#"[{"id":"x","name":"X","order":0}]"#.to_vec(),
            ),
            ..Default::default()
        };
        store.restore_workspace_collections_from(&fake, &ws).await.unwrap();
        let (defs, version) = store.collections_snapshot(&ws);
        assert_eq!(defs.len(), 1);
        assert_eq!(defs[0].name, "X");
        // Legacy bare-array mirror object parses through the dual-format loader.
        assert_eq!(version, 0);
        assert!(store.has_workspace_collections_loaded(&ws));
    }

    #[test]
    fn mirror_enqueues_expected_ops_without_duplicate_index() {
        let dir = tempdir().unwrap();
        let mut store = DocumentStore::new(dir.path().to_path_buf());
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        store.set_mirror_sink(tx);
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("m-doc".into()).unwrap();

        // save → one Put json + one PutIndex
        store
            .save_document(&ws, serde_json::json!({"id": "m-doc", "name": "M"}))
            .unwrap();
        // binary sidecar → one Put ydoc (no index write)
        store.persist_ydoc_binary(&ws, &doc_id, b"bin").unwrap();
        // delete → one Delete + one PutIndex
        store.delete_document(&ws, &doc_id).unwrap();
        drop(store); // close the sender so the drain terminates

        let (mut put_json, mut put_ydoc, mut put_index, mut deletes) = (0, 0, 0, 0);
        while let Ok(op) = rx.try_recv() {
            match op {
                MirrorOp::Put { ext: "json", .. } => put_json += 1,
                MirrorOp::Put { ext: "ydoc", .. } => put_ydoc += 1,
                MirrorOp::Put { .. } => {}
                MirrorOp::PutIndex { .. } => put_index += 1,
                MirrorOp::PutCollections { .. } => {}
                MirrorOp::PutStyleProfiles { .. } => {}
                MirrorOp::PutDeleted { .. } => {}
                MirrorOp::Delete { .. } => deletes += 1,
                MirrorOp::SyncSidecar { .. } => {}
                MirrorOp::Flush(_) => {}
            }
        }
        assert_eq!(put_json, 1, "one json Put from the save");
        assert_eq!(put_ydoc, 1, "one ydoc Put from the binary sidecar");
        assert_eq!(deletes, 1, "one Delete");
        // save (1) + delete (1) each write the index exactly once — never more,
        // proving PutIndex isn't duplicated by the per-doc write paths.
        assert_eq!(put_index, 2, "exactly one PutIndex per index-writing op");
    }

    #[test]
    fn mirror_sink_absent_is_noop() {
        // Filesystem backend (no sink) must not panic and writes still succeed.
        let dir = tempdir().unwrap();
        let store = DocumentStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        store
            .save_document(&ws, serde_json::json!({"id": "n", "name": "N"}))
            .unwrap();
        store.backfill_mirror(); // no-op without a sink
    }

    /// In-memory `DocObjectStore` standing in for R2 — lets the restore path be
    /// unit-tested offline (the live SigV4 path is the env-gated s3 roundtrip).
    #[derive(Default)]
    struct FakeObjectStore {
        json: Option<Vec<u8>>,
        ydoc: Option<Vec<u8>>,
        index: Option<Vec<u8>>,
        collections: Option<Vec<u8>>,
        style_profiles: Option<Vec<u8>>,
        deleted_ids: Option<Vec<u8>>,
        published: Option<Vec<u8>>,
        since_index: Vec<DocId>,
        /// The document ids asked for, so a test can show storage wasn't.
        asked: std::sync::Mutex<Vec<String>>,
    }

    impl DocObjectStore for FakeObjectStore {
        async fn documents_since_index(&self, _ws: &WorkspaceId) -> Result<Vec<DocId>, String> {
            Ok(self.since_index.clone())
        }

        async fn get_doc_object(
            &self,
            _ws: &WorkspaceId,
            doc_id: &DocId,
            ext: &str,
        ) -> Result<Option<Vec<u8>>, String> {
            self.asked.lock().unwrap().push(doc_id.as_str().to_string());
            Ok(match ext {
                "json" => self.json.clone(),
                "ydoc" => self.ydoc.clone(),
                _ => None,
            })
        }

        async fn get_workspace_index(
            &self,
            _ws: &WorkspaceId,
        ) -> Result<Option<Vec<u8>>, String> {
            Ok(self.index.clone())
        }

        async fn get_workspace_collections(
            &self,
            _ws: &WorkspaceId,
        ) -> Result<Option<Vec<u8>>, String> {
            Ok(self.collections.clone())
        }

        async fn get_workspace_style_profiles(
            &self,
            _ws: &WorkspaceId,
        ) -> Result<Option<Vec<u8>>, String> {
            Ok(self.style_profiles.clone())
        }

        async fn get_workspace_deleted_ids(
            &self,
            _ws: &WorkspaceId,
        ) -> Result<Option<Vec<u8>>, String> {
            Ok(self.deleted_ids.clone())
        }

        async fn get_workspace_published(
            &self,
            _ws: &WorkspaceId,
        ) -> Result<Option<Vec<u8>>, String> {
            Ok(self.published.clone())
        }
    }

    #[tokio::test]
    async fn restore_doc_from_object_store_on_local_miss() {
        let dir = tempdir().unwrap();
        let store = DocumentStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("r-doc".into()).unwrap();

        // Cold: nothing on the local volume.
        assert!(store.get_document(&ws, &doc_id).is_err());

        let fake = FakeObjectStore {
            json: Some(br#"{"id":"r-doc","name":"Restored","serverVersion":3}"#.to_vec()),
            ydoc: Some(b"DSKY-bin".to_vec()),
            index: None,
            ..Default::default()
        };
        assert_eq!(store.restore_doc_from(&fake, &ws, &doc_id).await, Ok(true));

        // Now readable + indexed at the restored version, with the sidecar.
        let got = store.get_document(&ws, &doc_id).unwrap();
        assert_eq!(got["name"], "Restored");
        assert_eq!(
            store.get_metadata(&ws, &doc_id).unwrap().server_version,
            Some(3)
        );
        assert_eq!(store.load_ydoc_binary(&ws, &doc_id).as_deref(), Some(&b"DSKY-bin"[..]));
    }

    /// DSK-266: an id that was never valid can't be restored into a document,
    /// whatever the object store holds for it.
    #[tokio::test]
    async fn restore_refuses_an_invalid_doc_id() {
        let dir = tempdir().unwrap();
        let store = DocumentStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        // The store answers for any key, with a body whose own id is valid: only
        // the requested id can make this restore refuse.
        let fake = FakeObjectStore {
            json: Some(br#"{"id":"x","name":"Elsewhere","serverVersion":1}"#.to_vec()),
            ..Default::default()
        };
        let x = DocId::from_http_path("x".to_string()).unwrap();
        for raw in ["\".\"", "\"../x\""] {
            let id: DocId = serde_json::from_str(raw).unwrap();
            assert_eq!(store.restore_doc_from(&fake, &ws, &id).await, Ok(false), "{raw} must not restore");
            assert!(store.get_metadata(&ws, &x).is_none(), "{raw} must not install anything");
        }
        // Refused before storage is asked: the id never builds a key.
        assert!(fake.asked.lock().unwrap().is_empty());
    }

    /// DSK-314: the index of a workspace that wasn't restored is neither
    /// mirrored nor kept for the next start: it lists only what this machine
    /// has seen.
    #[tokio::test]
    async fn the_index_of_an_unrestored_workspace_goes_nowhere() {
        struct Nobody;
        impl Restorer for Nobody {
            fn restore<'a>(
                &'a self,
                _: &'a WorkspaceId,
                _: Option<&'a DocId>,
            ) -> futures_util::future::BoxFuture<'a, Result<(), WorkspaceUnavailable>> {
                Box::pin(async { Ok(()) })
            }

            fn closed<'a>(&'a self, _: &'a WorkspaceId) -> futures_util::future::BoxFuture<'a, bool> {
                Box::pin(async { false })
            }
        }
        let dir = tempdir().unwrap();
        let mut store = DocumentStore::new(dir.path().to_path_buf());
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        store.set_mirror_sink(tx);
        store.set_restorer(std::sync::Weak::<Nobody>::new());
        let ws = WorkspaceId::single_tenant();
        let mut saved = |id: &str| {
            store.save_document(&ws, serde_json::json!({ "id": id, "name": "D" })).unwrap();
            let ops: Vec<MirrorOp> = std::iter::from_fn(|| rx.try_recv().ok()).collect();
            let index = ops.iter().any(|op| matches!(op, MirrorOp::PutIndex { .. }));
            (ops.iter().any(|op| matches!(op, MirrorOp::Put { .. })), index)
        };
        assert_eq!(saved("before"), (true, false), "the document, not the index");
        assert!(!DocumentStore::new(dir.path().to_path_buf()).is_restored(&ws), "nor after a restart");

        let fake = FakeObjectStore {
            index: Some(br#"{"elsewhere":{"id":"elsewhere","name":"E","pageCount":1,"modifiedAt":1,"createdAt":1}}"#.to_vec()),
            ..Default::default()
        };
        let stored = store.read_index_from(&fake, &ws).await.unwrap();
        assert_eq!(store.install_restored_index(&ws, stored), Ok(()));
        let mut listed: Vec<String> = store.list_documents(&ws).into_iter().map(|m| m.id.as_str().to_string()).collect();
        listed.sort();
        assert_eq!(listed, ["before", "elsewhere"], "what's here joins the workspace's own");
        assert_eq!(saved("after"), (true, true), "and now the index goes up");
        assert!(DocumentStore::new(dir.path().to_path_buf()).is_restored(&ws), "and is there after a restart");
    }

    /// DSK-314: at start-up, an index that says nothing isn't uploaded over the
    /// stored one. Nor does the empty list of styles a restore leaves use storage.
    #[tokio::test]
    async fn an_index_that_says_nothing_is_not_mirrored_at_start_up() {
        let dir = tempdir().unwrap();
        let ws = WorkspaceId::single_tenant();
        let started = || {
            let mut store = DocumentStore::new(dir.path().to_path_buf());
            let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
            store.set_mirror_sink(tx);
            store.backfill_mirror();
            let index = std::iter::from_fn(|| rx.try_recv().ok()).any(|op| matches!(op, MirrorOp::PutIndex { .. }));
            (store, index)
        };
        let fake = FakeObjectStore::default();
        let (store, _) = started();
        store.restore_workspace_style_profiles_from(&fake, &ws).await.unwrap();
        store.restore_workspace_published_from(&fake, &ws).await.unwrap();
        store.install_restored_index(&ws, HashMap::new()).unwrap();

        let (store, index) = started();
        assert!(store.is_restored(&ws) && !index, "known here, and not uploaded");
        assert_eq!((store.workspace_config_bytes(&ws), store.total_config_bytes()), (0, 0));
        assert!(store.published_docs().is_empty(), "unknown, not none");

        store.save_document(&ws, serde_json::json!({ "id": "d", "name": "D" })).unwrap();
        assert!(started().1, "a document");
        store.delete_document(&ws, &DocId::from_http_path("d".into()).unwrap()).unwrap();
        assert!(started().1, "its tombstone");
    }

    #[tokio::test]
    async fn restore_doc_missing_ydoc_still_restores_json() {
        let dir = tempdir().unwrap();
        let store = DocumentStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("j-doc".into()).unwrap();

        let fake = FakeObjectStore {
            json: Some(br#"{"id":"j-doc","name":"JsonOnly"}"#.to_vec()),
            ydoc: None,
            index: None,
            ..Default::default()
        };
        assert_eq!(store.restore_doc_from(&fake, &ws, &doc_id).await, Ok(true));
        assert_eq!(store.get_document(&ws, &doc_id).unwrap()["name"], "JsonOnly");
        // No sidecar → hydrate falls back to JSON (sync-layer reconciliation).
        assert!(store.load_ydoc_binary(&ws, &doc_id).is_none());
    }

    #[tokio::test]
    async fn restore_absent_doc_returns_false() {
        let dir = tempdir().unwrap();
        let store = DocumentStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("ghost".into()).unwrap();

        let fake = FakeObjectStore::default();
        assert_eq!(store.restore_doc_from(&fake, &ws, &doc_id).await, Ok(false));
        assert!(store.get_document(&ws, &doc_id).is_err());
    }

    #[tokio::test]
    async fn restore_does_not_re_enqueue_a_mirror() {
        // Restore must never feed the mirror back (no re-upload / clobber).
        let dir = tempdir().unwrap();
        let mut store = DocumentStore::new(dir.path().to_path_buf());
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        store.set_mirror_sink(tx);
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("q-doc".into()).unwrap();

        let fake = FakeObjectStore {
            json: Some(br#"{"id":"q-doc","name":"Q"}"#.to_vec()),
            ydoc: Some(b"bin".to_vec()),
            index: None,
            ..Default::default()
        };
        assert_eq!(store.restore_doc_from(&fake, &ws, &doc_id).await, Ok(true));
        drop(store);
        assert!(rx.try_recv().is_err(), "restore enqueued a mirror op");
    }

    #[test]
    fn recovery_point_push_and_list() {
        let dir = tempdir().unwrap();
        let store = DocumentStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("rec-doc".to_string()).unwrap();

        // No sidecar yet → push is a no-op, list is empty.
        store.push_recovery_point(&ws, &doc_id);
        assert!(store.list_recovery_points(&ws, &doc_id).is_empty());

        // Save the doc (→ serverVersion 1) and lay down a sidecar to back up.
        store
            .save_document(
                &ws,
                serde_json::json!({"id": "rec-doc", "name": "R", "pages": {}}),
            )
            .unwrap();
        store
            .persist_ydoc_binary(&ws, &doc_id, b"DSKY-fake-sidecar")
            .unwrap();

        store.push_recovery_point(&ws, &doc_id);
        let points = store.list_recovery_points(&ws, &doc_id);
        assert_eq!(points.len(), 1, "one recovery point captured");
        assert_eq!(points[0].server_version, 1, "version parsed from filename");
        assert!(points[0].created_at > 0, "timestamp parsed");
        assert_eq!(points[0].size_bytes, b"DSKY-fake-sidecar".len() as u64);
    }

    /// DSK-266: an id made only of dots can't become a document, and no
    /// version operation on such an id (built unchecked, as a WebSocket or MCP
    /// payload builds one) touches another document's versions.
    #[test]
    fn a_dot_id_cannot_be_saved() {
        let dir = tempdir().unwrap();
        let store = DocumentStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        for id in [".", "..."] {
            let saved = store.save_document(&ws, serde_json::json!({"id": id, "name": "x", "pages": {}}));
            assert!(saved.is_err(), "id {id:?} must not be saved");
        }
    }

    #[test]
    fn version_files_are_refused_for_an_id_that_names_no_folder_of_its_own() {
        let dir = tempdir().unwrap();
        let store = DocumentStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        for name in ["kept-a", "kept-b"] {
            let id = DocId::from_http_path(name.to_string()).unwrap();
            store
                .save_document(&ws, serde_json::json!({"id": name, "name": name, "pages": {}}))
                .unwrap();
            store.persist_ydoc_binary(&ws, &id, b"DSKY-fake-sidecar").unwrap();
            store.push_recovery_point(&ws, &id);
        }

        let dot: DocId = serde_json::from_str("\".\"").unwrap();
        assert!(store.recovery_dir(&ws, &dot).is_none());
        store.evict_doc_files(&ws, &dot);
        store.push_recovery_point(&ws, &dot);
        assert!(!store.push_recovery_point_if_changed(&ws, &dot));
        assert!(store.list_recovery_points(&ws, &dot).is_empty());

        for name in ["kept-a", "kept-b"] {
            let id = DocId::from_http_path(name.to_string()).unwrap();
            assert_eq!(store.list_recovery_points(&ws, &id).len(), 1, "{name}'s version survives");
        }
    }

    /// DSK-270 (R10): a version is never stamped earlier than the newest one,
    /// so a server clock that steps back can't make new versions sort as the
    /// oldest and be pruned first.
    #[test]
    fn a_version_is_never_older_than_the_newest() {
        let dir = tempdir().unwrap();
        let store = DocumentStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("clock-doc".to_string()).unwrap();
        store
            .save_document(&ws, serde_json::json!({"id": "clock-doc", "name": "C", "pages": {}}))
            .unwrap();
        store.persist_ydoc_binary(&ws, &doc_id, b"DSKY-fake-sidecar").unwrap();

        // A version stamped an hour ahead of this clock, as one taken before
        // the clock stepped back would be.
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64;
        let ahead = now + 3_600_000;
        let recovery = store.recovery_dir(&ws, &doc_id).unwrap();
        std::fs::create_dir_all(&recovery).unwrap();
        std::fs::write(recovery.join(format!("{ahead}-v1.ydoc")), b"older").unwrap();

        store.push_recovery_point(&ws, &doc_id);
        let points = store.list_recovery_points(&ws, &doc_id);
        assert_eq!(points.len(), 2);
        assert_eq!(points[0].created_at, ahead + 1, "the new version sorts newest");
        assert_eq!(points[0].size_bytes, b"DSKY-fake-sidecar".len() as u64);
    }

    /// DSK-270 (R5, E3): a capture someone asks for (opening Version history)
    /// replaces the previous one and isn't counted in the ring, so asking
    /// again and again can't push older versions out.
    #[test]
    fn on_demand_versions_replace_each_other_and_push_nothing_out() {
        let dir = tempdir().unwrap();
        let mut store = DocumentStore::new(dir.path().to_path_buf());
        store.set_recovery_ring(3);
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("asked-doc".to_string()).unwrap();
        store
            .save_document(&ws, serde_json::json!({"id": "asked-doc", "name": "A", "pages": {}}))
            .unwrap();

        // A full ring of three ordinary versions.
        for i in 0..3u8 {
            store.persist_ydoc_binary(&ws, &doc_id, &[b'r', i]).unwrap();
            store.push_recovery_point(&ws, &doc_id);
        }
        let ring: Vec<String> = store.list_recovery_points(&ws, &doc_id).into_iter().map(|p| p.id).collect();
        assert_eq!(ring.len(), 3);

        // Asking with nothing changed captures nothing.
        assert!(!store.push_on_demand_point_if_changed(&ws, &doc_id));

        // Asking after a change adds one version and keeps all three.
        store.persist_ydoc_binary(&ws, &doc_id, b"asked-1").unwrap();
        assert!(store.push_on_demand_point_if_changed(&ws, &doc_id));
        let listed: Vec<String> = store.list_recovery_points(&ws, &doc_id).into_iter().map(|p| p.id).collect();
        assert_eq!(listed.len(), 4);
        assert!(ring.iter().all(|id| listed.contains(id)), "no older version was pushed out");

        // Asking again replaces the asked-for version rather than adding one.
        store.persist_ydoc_binary(&ws, &doc_id, b"asked-2").unwrap();
        assert!(store.push_on_demand_point_if_changed(&ws, &doc_id));
        let points = store.list_recovery_points(&ws, &doc_id);
        assert_eq!(points.len(), 4);
        assert_eq!(points[0].size_bytes, b"asked-2".len() as u64, "the newest is the latest asked-for one");
        assert!(ring.iter().all(|id| points.iter().any(|p| &p.id == id)));
    }

    /// DSK-309: an ordinary capture (a restore's "before-restore", a session's
    /// end) that finds its state already held by the on-demand version keeps
    /// that version for good instead of skipping. The next opening of Version
    /// history replaces an on-demand version, and the state would be lost.
    #[test]
    fn a_capture_equal_to_the_on_demand_version_keeps_it() {
        let dir = tempdir().unwrap();
        let mut store = DocumentStore::new(dir.path().to_path_buf());
        store.set_recovery_ring(3);
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("kept-doc".to_string()).unwrap();
        store
            .save_document(&ws, serde_json::json!({"id": "kept-doc", "name": "K", "pages": {}}))
            .unwrap();

        // A full ring of three ordinary versions.
        for i in 0..3u8 {
            store.persist_ydoc_binary(&ws, &doc_id, &[b'r', i]).unwrap();
            store.push_recovery_point(&ws, &doc_id);
        }
        let oldest = store.list_recovery_points(&ws, &doc_id).last().unwrap().id.clone();

        // Version history opens on state S: an on-demand version.
        store.persist_ydoc_binary(&ws, &doc_id, b"state-s").unwrap();
        assert!(store.push_on_demand_point_if_changed(&ws, &doc_id));
        let asked = store.list_recovery_points(&ws, &doc_id)[0].id.clone();

        // An ordinary capture of the same state keeps that version, without a
        // second copy, and it now counts in the ring: the oldest goes.
        assert!(store.push_recovery_point_if_changed(&ws, &doc_id), "the state is kept for good");
        let ids: Vec<String> = store.list_recovery_points(&ws, &doc_id).into_iter().map(|p| p.id).collect();
        assert_eq!(ids.len(), 3, "one copy of the state, and the ring at its depth: {ids:?}");
        assert!(ids.contains(&asked));
        assert!(!ids.contains(&oldest), "the oldest ordinary version made room");

        // The next opening, on a later state, no longer replaces it.
        store.persist_ydoc_binary(&ws, &doc_id, b"state-t").unwrap();
        assert!(store.push_on_demand_point_if_changed(&ws, &doc_id));
        let ids: Vec<String> = store.list_recovery_points(&ws, &doc_id).into_iter().map(|p| p.id).collect();
        assert!(ids.contains(&asked), "state S is still a version: {ids:?}");
        assert_eq!(ids.len(), 4, "the ring of three, plus the newest on-demand version");
    }

    /// DSK-309: what an ordinary capture reports. Keeping the on-demand version
    /// writes nothing new, so it's told apart from a written one (the metric
    /// counts only written versions), and it happens once.
    #[test]
    fn an_ordinary_capture_says_what_it_did() {
        let dir = tempdir().unwrap();
        let store = DocumentStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("said-doc".to_string()).unwrap();
        store
            .save_document(&ws, serde_json::json!({"id": "said-doc", "name": "S", "pages": {}}))
            .unwrap();

        store.persist_ydoc_binary(&ws, &doc_id, b"state-s").unwrap();
        assert_eq!(store.capture_if_changed(&ws, &doc_id), CaptureOutcome::Written);
        assert_eq!(store.capture_if_changed(&ws, &doc_id), CaptureOutcome::Unchanged, "an ordinary version holds it");

        store.persist_ydoc_binary(&ws, &doc_id, b"state-t").unwrap();
        assert!(store.push_on_demand_point_if_changed(&ws, &doc_id));
        assert_eq!(store.capture_if_changed(&ws, &doc_id), CaptureOutcome::Kept);
        assert_eq!(store.capture_if_changed(&ws, &doc_id), CaptureOutcome::Unchanged, "kept once");
        assert_eq!(store.list_recovery_points(&ws, &doc_id).len(), 2);
    }

    /// DSK-307: a version from given bytes, for a document with no sidecar,
    /// is kept and reported like any other, and pruned with the ring.
    #[test]
    fn a_version_from_bytes_is_kept_like_any_other() {
        let dir = tempdir().unwrap();
        let mut store = DocumentStore::new(dir.path().to_path_buf());
        store.set_recovery_ring(2);
        let events = Arc::new(RingEvents::default());
        store.set_version_observer(events.clone());
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("json-only-doc".to_string()).unwrap();
        store
            .save_document(&ws, serde_json::json!({"id": "json-only-doc", "name": "J", "pages": {}}))
            .unwrap();
        assert!(!store.has_ydoc_binary(&ws, &doc_id));
        assert!(!store.push_recovery_point(&ws, &doc_id), "no sidecar to copy");

        assert!(store.push_recovery_point_bytes(&ws, &doc_id, b"from-the-body"));
        let points = store.list_recovery_points(&ws, &doc_id);
        assert_eq!(points.len(), 1);
        assert_eq!(store.read_recovery_point(&ws, &doc_id, &points[0].id).as_deref(), Some(&b"from-the-body"[..]));
        assert!(!store.has_ydoc_binary(&ws, &doc_id), "the sidecar isn't written");
        assert_eq!(
            events.0.lock().unwrap().as_slice(),
            [format!("added json-only-doc {} from-the-body", points[0].id)]
        );

        assert!(store.push_recovery_point_bytes(&ws, &doc_id, b"two"));
        assert!(store.push_recovery_point_bytes(&ws, &doc_id, b"three"));
        assert_eq!(store.list_recovery_points(&ws, &doc_id).len(), 2, "pruned with the ring");
    }

    /// DSK-307: no version from bytes for a document being deleted. A delete
    /// removes the body first and the versions after, without the snapshot
    /// lock; a version written between would make the folder again, with
    /// nothing left to remove it.
    #[test]
    fn no_version_from_bytes_once_the_body_is_gone() {
        let dir = tempdir().unwrap();
        let store = DocumentStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("going-doc".to_string()).unwrap();
        store
            .save_document(&ws, serde_json::json!({"id": "going-doc", "name": "G", "pages": {}}))
            .unwrap();
        // Mid-delete: the body is gone, the rest not yet.
        std::fs::remove_file(store.doc_path(&ws, &doc_id)).unwrap();

        assert!(!store.push_recovery_point_bytes(&ws, &doc_id, b"late"));
        assert!(!store.recovery_dir(&ws, &doc_id).unwrap().exists(), "no folder made again");
    }

    /// DSK-311: a version a restore is reading stays in a full ring, and isn't
    /// reported removed, however many versions are taken meanwhile; it doesn't
    /// count, so it pushes no other version out early. Once released, it goes
    /// as the oldest.
    #[test]
    fn a_version_being_restored_stays_in_a_full_ring() {
        let dir = tempdir().unwrap();
        let mut store = DocumentStore::new(dir.path().to_path_buf());
        store.set_recovery_ring(3);
        let events = Arc::new(RingEvents::default());
        store.set_version_observer(events.clone());
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("restoring-doc".to_string()).unwrap();
        store
            .save_document(&ws, serde_json::json!({"id": "restoring-doc", "name": "R", "pages": {}}))
            .unwrap();
        let push = |state: &[u8]| {
            store.persist_ydoc_binary(&ws, &doc_id, state).unwrap();
            assert!(store.push_recovery_point(&ws, &doc_id));
            store.list_recovery_points(&ws, &doc_id)[0].id.clone()
        };
        let removed = || -> Vec<String> {
            events.0.lock().unwrap().iter().filter(|e| e.starts_with("removed")).cloned().collect()
        };
        let r0 = push(b"r0");
        let r1 = push(b"r1");
        let r2 = push(b"r2");

        let guard = store.protect_point(&ws, &doc_id, &r0);
        let r3 = push(b"r3"); // the restore's "before-restore" version
        let ids: Vec<String> = store.list_recovery_points(&ws, &doc_id).into_iter().map(|p| p.id).collect();
        assert_eq!(ids, vec![r3.clone(), r2.clone(), r1.clone(), r0.clone()], "nothing pushed out");
        let r4 = push(b"r4");
        let ids: Vec<String> = store.list_recovery_points(&ws, &doc_id).into_iter().map(|p| p.id).collect();
        assert_eq!(ids, vec![r4.clone(), r3.clone(), r2.clone(), r0.clone()], "the ring of three, and the protected one");
        assert_eq!(removed(), vec![format!("removed restoring-doc {r1}")]);

        drop(guard);
        let r5 = push(b"r5");
        let ids: Vec<String> = store.list_recovery_points(&ws, &doc_id).into_iter().map(|p| p.id).collect();
        assert_eq!(ids, vec![r5, r4, r3], "released, it goes as the oldest");
        assert_eq!(removed().last().unwrap(), &format!("removed restoring-doc {r0},{r2}"));
    }

    /// DSK-311: an on-demand version a restore is reading (the one opening
    /// Version history just took, a common choice) isn't replaced by the next
    /// opening until the restore ends.
    #[test]
    fn an_on_demand_version_being_restored_is_not_replaced() {
        let dir = tempdir().unwrap();
        let store = DocumentStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("asked-restore-doc".to_string()).unwrap();
        store
            .save_document(&ws, serde_json::json!({"id": "asked-restore-doc", "name": "A", "pages": {}}))
            .unwrap();
        store.persist_ydoc_binary(&ws, &doc_id, b"asked-1").unwrap();
        assert!(store.push_on_demand_point_if_changed(&ws, &doc_id));
        let asked = store.list_recovery_points(&ws, &doc_id)[0].id.clone();

        let guard = store.protect_point(&ws, &doc_id, &asked);
        store.persist_ydoc_binary(&ws, &doc_id, b"asked-2").unwrap();
        assert!(store.push_on_demand_point_if_changed(&ws, &doc_id));
        let ids: Vec<String> = store.list_recovery_points(&ws, &doc_id).into_iter().map(|p| p.id).collect();
        assert_eq!(ids.len(), 2, "both kept while it's being restored: {ids:?}");
        assert!(ids.contains(&asked));

        drop(guard);
        store.persist_ydoc_binary(&ws, &doc_id, b"asked-3").unwrap();
        assert!(store.push_on_demand_point_if_changed(&ws, &doc_id));
        let points = store.list_recovery_points(&ws, &doc_id);
        assert_eq!(points.len(), 1, "one on-demand version again");
        assert_eq!(points[0].size_bytes, b"asked-3".len() as u64);
    }

    /// DSK-309: with no sidecar there's no state to keep, so an on-demand
    /// version isn't made ordinary.
    #[test]
    fn without_a_sidecar_an_on_demand_version_stays_one() {
        let dir = tempdir().unwrap();
        let store = DocumentStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("bare-doc".to_string()).unwrap();
        store
            .save_document(&ws, serde_json::json!({"id": "bare-doc", "name": "B", "pages": {}}))
            .unwrap();
        store.persist_ydoc_binary(&ws, &doc_id, b"state-s").unwrap();
        assert!(store.push_on_demand_point_if_changed(&ws, &doc_id));
        std::fs::remove_file(store.ydoc_path(&ws, &doc_id)).unwrap();

        assert_eq!(store.capture_if_changed(&ws, &doc_id), CaptureOutcome::Unchanged);
        assert!(store.newest_regular_recovery_point(&ws, &doc_id).is_none(), "still an on-demand version");
    }

    /// DSK-309: when the on-demand version can't be made ordinary (here its
    /// marker won't go), the state is written as a new ordinary version, so
    /// it's kept either way.
    #[test]
    fn a_marker_that_wont_go_writes_the_state_anew() {
        let dir = tempdir().unwrap();
        let store = DocumentStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("stuck-doc".to_string()).unwrap();
        store
            .save_document(&ws, serde_json::json!({"id": "stuck-doc", "name": "St", "pages": {}}))
            .unwrap();
        store.persist_ydoc_binary(&ws, &doc_id, b"state-s").unwrap();
        assert!(store.push_on_demand_point_if_changed(&ws, &doc_id));
        let asked = store.list_recovery_points(&ws, &doc_id)[0].id.clone();
        let marker = store.recovery_dir(&ws, &doc_id).unwrap().join(format!("{asked}.{ON_DEMAND_MARKER}"));
        std::fs::remove_file(&marker).unwrap();
        std::fs::create_dir(&marker).unwrap(); // removing a directory as a file fails

        assert_eq!(store.capture_if_changed(&ws, &doc_id), CaptureOutcome::Written);
        let regular = store.newest_regular_recovery_point(&ws, &doc_id).expect("an ordinary version");
        assert_ne!(regular.id, asked);
        assert_eq!(store.read_recovery_point(&ws, &doc_id, &regular.id).as_deref(), Some(&b"state-s"[..]));
    }

    /// DSK-309: an on-demand marker left behind (a removal that failed)
    /// doesn't make a new ordinary version that lands on its name on-demand:
    /// the name counts as taken.
    #[test]
    fn a_leftover_marker_doesnt_make_a_new_version_on_demand() {
        let dir = tempdir().unwrap();
        let store = DocumentStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("leftover-doc".to_string()).unwrap();
        store
            .save_document(&ws, serde_json::json!({"id": "leftover-doc", "name": "L", "pages": {}}))
            .unwrap();
        store.persist_ydoc_binary(&ws, &doc_id, b"state-a").unwrap();
        assert!(store.push_recovery_point(&ws, &doc_id));
        // With the newest version ahead of the clock (here an hour), the next
        // one is stamped one past it (R10), so its name is known.
        let first = store.list_recovery_points(&ws, &doc_id)[0].clone();
        let rdir = store.recovery_dir(&ws, &doc_id).unwrap();
        let ahead = first.created_at + 3_600_000;
        std::fs::rename(
            rdir.join(format!("{}.ydoc", first.id)),
            rdir.join(format!("{ahead}-v{}.ydoc", first.server_version)),
        )
        .unwrap();
        let version = store.get_metadata(&ws, &doc_id).and_then(|m| m.server_version).unwrap_or(0);
        std::fs::write(rdir.join(format!("{}-v{version}.{ON_DEMAND_MARKER}", ahead + 1)), b"").unwrap();

        store.persist_ydoc_binary(&ws, &doc_id, b"state-b").unwrap();
        assert!(store.push_recovery_point(&ws, &doc_id));
        let newest = store.newest_regular_recovery_point(&ws, &doc_id).expect("an ordinary version");
        assert_eq!(
            store.read_recovery_point(&ws, &doc_id, &newest.id).as_deref(),
            Some(&b"state-b"[..]),
            "the new version is ordinary"
        );
    }

    /// Records the version-ring events a store reports (DSK-271).
    #[derive(Default)]
    struct RingEvents(std::sync::Mutex<Vec<String>>);

    impl VersionRingObserver for RingEvents {
        fn version_added(&self, _ws: &WorkspaceId, doc_id: &DocId, point_id: &str, bytes: &[u8]) {
            let shown = String::from_utf8_lossy(bytes);
            self.0.lock().unwrap().push(format!("added {} {point_id} {shown}", doc_id.as_str()));
        }
        fn versions_removed(&self, _ws: &WorkspaceId, doc_id: &DocId, point_ids: &[String]) {
            self.0.lock().unwrap().push(format!("removed {} {}", doc_id.as_str(), point_ids.join(",")));
        }
        fn all_versions_removed(&self, _ws: &WorkspaceId, doc_id: &DocId) {
            self.0.lock().unwrap().push(format!("all removed {}", doc_id.as_str()));
        }
        fn versions_copied(&self, _ws: &WorkspaceId, from: &DocId, to: &DocId) {
            self.0.lock().unwrap().push(format!("copied {} {}", from.as_str(), to.as_str()));
        }
    }

    #[test]
    fn version_ring_changes_are_reported_to_the_observer() {
        let dir = tempdir().unwrap();
        let events = Arc::new(RingEvents::default());
        let mut store = DocumentStore::new(dir.path().to_path_buf());
        store.set_recovery_ring(2);
        store.set_version_observer(events.clone());
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("observed".to_string()).unwrap();
        let taken = || std::mem::take(&mut *events.0.lock().unwrap());

        // Each new version is reported with its id and bytes; past the ring's
        // depth, the oldest is reported removed.
        for n in 1..=3u8 {
            store.persist_ydoc_binary(&ws, &doc_id, format!("state {n}").as_bytes()).unwrap();
            store.push_recovery_point(&ws, &doc_id);
        }
        let ids: Vec<String> = store.list_recovery_points(&ws, &doc_id).into_iter().map(|p| p.id).collect();
        let log = taken();
        assert_eq!(log.len(), 4, "{log:?}");
        assert!(log[0].starts_with("added observed ") && log[0].ends_with(" state 1"), "{log:?}");
        assert!(log[2].ends_with(" state 3"), "{log:?}");
        assert!(log[3].starts_with("removed observed "), "{log:?}");
        assert!(!ids.iter().any(|id| log[3].ends_with(id.as_str())), "a kept version was reported removed: {log:?}");

        // A restore copies the ring.
        let copy = DocId::from_http_path("restored".to_string()).unwrap();
        store.copy_recovery_ring(&ws, &doc_id, &copy);
        assert_eq!(taken(), vec!["copied observed restored".to_string()]);

        // Evicting the copy's local files drops its versions.
        store.evict_doc_files(&ws, &copy);
        assert_eq!(taken(), vec!["all removed restored".to_string()]);

        // Deleting the document drops its versions too.
        store
            .save_document(
                &ws,
                serde_json::json!({
                    "id": "observed", "name": "Observed", "pages": {},
                    "createdAt": 1000, "modifiedAt": 2000, "version": 1, "isRelayDocument": true
                }),
            )
            .unwrap();
        assert!(store.delete_document(&ws, &doc_id).unwrap());
        assert_eq!(taken(), vec!["all removed observed".to_string()]);
    }

    #[test]
    fn replacing_the_on_demand_version_reports_the_old_one_removed() {
        let dir = tempdir().unwrap();
        let events = Arc::new(RingEvents::default());
        let mut store = DocumentStore::new(dir.path().to_path_buf());
        store.set_version_observer(events.clone());
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("asked".to_string()).unwrap();

        store.persist_ydoc_binary(&ws, &doc_id, b"first").unwrap();
        assert!(store.push_on_demand_point_if_changed(&ws, &doc_id));
        store.persist_ydoc_binary(&ws, &doc_id, b"second").unwrap();
        assert!(store.push_on_demand_point_if_changed(&ws, &doc_id));

        let log = std::mem::take(&mut *events.0.lock().unwrap());
        assert_eq!(log.len(), 3, "{log:?}");
        let first_id = log[0].split(' ').nth(2).unwrap().to_string();
        assert_eq!(log[2], format!("removed asked {first_id}"));
    }

    #[test]
    fn recovery_ring_prunes_to_configured_depth() {
        let dir = tempdir().unwrap();
        let mut store = DocumentStore::new(dir.path().to_path_buf());
        store.set_recovery_ring(5);
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("ring-doc".to_string()).unwrap();
        let recovery = store.recovery_dir(&ws, &doc_id).expect("a plain id has a version folder");
        std::fs::create_dir_all(&recovery).unwrap();

        // Seven points with distinct, increasing timestamps.
        for ts in 1000u64..1007 {
            std::fs::write(recovery.join(format!("{ts}-v1.ydoc")), b"x").unwrap();
        }
        store.prune_recovery_points(&ws, &doc_id, &recovery);

        let points = store.list_recovery_points(&ws, &doc_id);
        assert_eq!(points.len(), 5, "ring bounded to configured depth");
        // Newest first, and the two oldest (1000, 1001) were pruned.
        assert_eq!(points[0].created_at, 1006);
        assert_eq!(points[4].created_at, 1002);

        // Re-pruning at a tighter depth drops down to it (clamped ≥ 1).
        store.set_recovery_ring(0);
        store.prune_recovery_points(&ws, &doc_id, &recovery);
        assert_eq!(
            store.list_recovery_points(&ws, &doc_id).len(),
            1,
            "depth clamps to at least one point"
        );
    }

    /// DSK-313: a body's upload is unconfirmed from its write until R2 has it.
    #[test]
    fn an_upload_is_unconfirmed_until_the_mirror_has_it() {
        let dir = tempdir().unwrap();
        let mut store = DocumentStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("up-doc".to_string()).unwrap();
        store.save_document(&ws, serde_json::json!({ "id": "up-doc", "name": "D" })).unwrap();
        assert!(!store.upload_unconfirmed(&ws, &doc_id), "no mirror, nothing to confirm");

        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        store.set_mirror_sink(tx);
        store.save_document(&ws, serde_json::json!({ "id": "up-doc", "name": "E" })).unwrap();
        assert!(store.upload_unconfirmed(&ws, &doc_id));
        store.set_mirrored_gen(&ws, &doc_id, store.current_local_gen(&ws, &doc_id));
        assert!(!store.upload_unconfirmed(&ws, &doc_id));
    }

    #[test]
    fn push_recovery_point_if_changed_dedupes_identical_sidecar() {
        let dir = tempdir().unwrap();
        let store = DocumentStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("dedupe-doc".to_string()).unwrap();

        // No sidecar yet → nothing to capture.
        assert!(!store.push_recovery_point_if_changed(&ws, &doc_id));

        store
            .save_document(&ws, serde_json::json!({"id": "dedupe-doc", "name": "D"}))
            .unwrap();
        store
            .persist_ydoc_binary(&ws, &doc_id, b"state-one")
            .unwrap();

        assert!(
            store.push_recovery_point_if_changed(&ws, &doc_id),
            "first capture always pushes"
        );
        assert_eq!(store.list_recovery_points(&ws, &doc_id).len(), 1);

        assert!(
            !store.push_recovery_point_if_changed(&ws, &doc_id),
            "identical sidecar is skipped"
        );
        assert_eq!(store.list_recovery_points(&ws, &doc_id).len(), 1);

        // Same length, different bytes → still captured (byte compare, not size).
        store
            .persist_ydoc_binary(&ws, &doc_id, b"state-two")
            .unwrap();
        assert!(
            store.push_recovery_point_if_changed(&ws, &doc_id),
            "changed sidecar pushes a new point"
        );
        assert_eq!(store.list_recovery_points(&ws, &doc_id).len(), 2);
    }

    #[test]
    fn delete_document_clears_recovery_points() {
        let dir = tempdir().unwrap();
        let store = DocumentStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("del-doc".to_string()).unwrap();

        store
            .save_document(&ws, serde_json::json!({"id": "del-doc", "name": "D"}))
            .unwrap();
        store
            .persist_ydoc_binary(&ws, &doc_id, b"sidecar")
            .unwrap();
        store.push_recovery_point(&ws, &doc_id);
        assert_eq!(store.list_recovery_points(&ws, &doc_id).len(), 1);

        store.delete_document(&ws, &doc_id).unwrap();
        assert!(
            store.list_recovery_points(&ws, &doc_id).is_empty(),
            "recovery points removed with the document"
        );
    }

    #[test]
    fn persist_snapshot_preserves_server_version() {
        let dir = tempdir().unwrap();
        let store = DocumentStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("snap-doc".to_string()).unwrap();

        // Two real saves → serverVersion is now 2.
        let doc = serde_json::json!({
            "id": "snap-doc", "name": "Snap", "pageOrder": ["p1"],
            "activePageId": "p1", "createdAt": 1, "modifiedAt": 2,
            "pages": {"p1": {"id": "p1", "shapes": {}, "shapeOrder": []}}
        });
        store.save_document(&ws, doc.clone()).unwrap();
        store.save_document(&ws, doc).unwrap();
        let before = store.get_document(&ws, &doc_id).unwrap();
        assert_eq!(before["serverVersion"], serde_json::json!(2));

        // A snapshot writes new content but must NOT bump the version.
        let mut snap = before.clone();
        snap["pages"]["p1"]["shapes"]["s1"] = serde_json::json!({ "id": "s1" });
        snap["modifiedAt"] = serde_json::json!(9999);
        store.persist_snapshot(&ws, snap, &|| true).unwrap();

        let after = store.get_document(&ws, &doc_id).unwrap();
        assert_eq!(after["serverVersion"], serde_json::json!(2), "version preserved");
        assert!(after["pages"]["p1"]["shapes"].get("s1").is_some(), "content written");
        assert_eq!(after["modifiedAt"], serde_json::json!(9999), "modifiedAt updated");

        // Snapshotting a non-existent doc errors (never a create path).
        let ghost = serde_json::json!({ "id": "ghost", "pageOrder": [] });
        assert!(store.persist_snapshot(&ws, ghost, &|| true).is_err());
    }

    #[test]
    fn cross_workspace_lookup_returns_not_found() {
        let dir = tempdir().unwrap();
        let store = DocumentStore::new(dir.path().to_path_buf());
        let alpha = WorkspaceId::from_configured("alpha").unwrap();
        let beta = WorkspaceId::from_configured("beta").unwrap();

        let doc = serde_json::json!({
            "id": "shared-id",
            "name": "alpha's doc",
            "pageOrder": ["p1"],
        });
        store.save_document(&alpha, doc).unwrap();

        let doc_id = DocId::from_http_path("shared-id".into()).unwrap();
        // Alpha sees it.
        assert!(store.get_document(&alpha, &doc_id).is_ok());
        assert_eq!(store.list_documents(&alpha).len(), 1);
        // Beta does not — same id, different workspace.
        assert!(store.get_document(&beta, &doc_id).is_err());
        assert!(store.list_documents(&beta).is_empty());
        assert!(store.get_metadata(&beta, &doc_id).is_none());
    }

    #[test]
    fn migration_moves_legacy_layout_into_default_workspace() {
        let dir = tempdir().unwrap();
        let root = dir.path().join("relay_documents");
        std::fs::create_dir_all(root.join("docs")).unwrap();
        // Seed a legacy index + doc.
        let meta = DocumentMetadata {
            id: DocId::from_http_path("legacy-doc".into()).unwrap(),
            name: "legacy".into(),
            page_count: 1,
            prose_page_count: None,
            size_bytes: None,
            modified_at: 1,
            created_at: 1,
            is_relay_document: Some(true),
            server_version: Some(1),
            locked_by: None,
            locked_by_name: None,
            locked_at: None,
            owner_id: None,
            owner_name: None,
            collection_id: None,
            tags: None,
            shared_with: None,
            last_modified_by: None,
            last_modified_by_name: None,
        };
        let mut legacy_index = HashMap::new();
        legacy_index.insert("legacy-doc".to_string(), meta);
        std::fs::write(
            root.join("index.json"),
            serde_json::to_string_pretty(&legacy_index).unwrap(),
        )
        .unwrap();
        std::fs::write(
            root.join("docs").join("legacy-doc.json"),
            "{\"id\":\"legacy-doc\"}",
        )
        .unwrap();

        // First boot — migration runs.
        let store = DocumentStore::new(dir.path().to_path_buf());
        let default = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("legacy-doc".into()).unwrap();
        assert!(store.get_metadata(&default, &doc_id).is_some());
        assert!(root.join("workspaces").join("default").join("index.json").exists());
        assert!(!root.join("index.json").exists());

        // Second boot — idempotent.
        drop(store);
        let _store2 = DocumentStore::new(dir.path().to_path_buf());
        assert!(root.join("workspaces").join("default").join("index.json").exists());
    }

    #[test]
    fn test_document_not_found() {
        let dir = tempdir().unwrap();
        let store = DocumentStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("nonexistent".to_string()).unwrap();

        let result = store.get_document(&ws, &doc_id);
        assert!(result.is_err());
    }

    // ---- JP-349: canvas + prose page counts ----

    #[test]
    fn page_counts_of_counts_both_collections() {
        let two_canvas_three_prose = serde_json::json!({
            "pageOrder": ["c1", "c2"],
            "richTextPages": { "pageOrder": ["r1", "r2", "r3"] },
        });
        assert_eq!(DocumentStore::page_counts_of(&two_canvas_three_prose), (2, 3));

        // Absent richTextPages → 0 prose (not a panic / default-1).
        let canvas_only = serde_json::json!({ "pageOrder": ["c1"] });
        assert_eq!(DocumentStore::page_counts_of(&canvas_only), (1, 0));

        // Absent everything → (0, 0); the floor lives in metadata_from_body.
        assert_eq!(DocumentStore::page_counts_of(&serde_json::json!({})), (0, 0));
    }

    #[test]
    fn metadata_page_count_is_canvas_plus_prose() {
        let dir = tempdir().unwrap();
        let store = DocumentStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        store
            .save_document(
                &ws,
                serde_json::json!({
                    "id": "d",
                    "name": "D",
                    "pageOrder": ["c1"],
                    "richTextPages": { "pageOrder": ["r1", "r2", "r3"] },
                }),
            )
            .unwrap();

        let doc_id = DocId::from_http_path("d".into()).unwrap();
        let meta = store.get_metadata(&ws, &doc_id).unwrap();
        assert_eq!(meta.page_count, 4, "1 canvas + 3 prose");
        assert_eq!(meta.prose_page_count, Some(3));
        // canvasPageCount is derived as page_count - prose at the MCP edge.
        assert_eq!(meta.page_count - meta.prose_page_count.unwrap(), 1);
    }

    #[test]
    fn load_workspace_index_backfills_legacy_entry_prose_count() {
        // A pre-JP-349 index.json: canvas-only `pageCount`, no `prosePageCount`.
        let dir = tempdir().unwrap();
        let ws_dir = dir
            .path()
            .join("relay_documents")
            .join("workspaces")
            .join("default");
        std::fs::create_dir_all(ws_dir.join("docs")).unwrap();
        std::fs::write(
            ws_dir.join("index.json"),
            r#"{"legacy-doc":{"id":"legacy-doc","name":"L","pageCount":1,"modifiedAt":1,"createdAt":1}}"#,
        )
        .unwrap();
        // The body it points at has 1 canvas + 3 prose pages.
        std::fs::write(
            ws_dir.join("docs").join("legacy-doc.json"),
            r#"{"id":"legacy-doc","name":"L","pageOrder":["c1"],"richTextPages":{"pages":{},"pageOrder":["r1","r2","r3"],"activePageId":"r1"}}"#,
        )
        .unwrap();

        // Boot re-derives from the body — the cold doc is fixed, not stuck at 1.
        let store = DocumentStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("legacy-doc".into()).unwrap();
        let meta = store.get_metadata(&ws, &doc_id).unwrap();
        assert_eq!(meta.page_count, 4, "backfilled to canvas + prose");
        assert_eq!(meta.prose_page_count, Some(3));
    }

    // ---- JP-443 doc-size accounting + storage gate ---------------------------

    #[test]
    fn save_records_size_bytes_and_snapshot_updates_it() {
        let dir = tempdir().unwrap();
        let store = DocumentStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("sz-doc".into()).unwrap();

        store.save_document(&ws, serde_json::json!({"id": "sz-doc", "name": "S"})).unwrap();
        let meta = store.get_metadata(&ws, &doc_id).unwrap();
        let recorded = meta.size_bytes.expect("save records size");
        let on_disk = std::fs::metadata(store.doc_path(&ws, &doc_id)).unwrap().len();
        assert_eq!(recorded, on_disk, "recorded size is the exact on-disk length");
        assert_eq!(store.workspace_doc_bytes(&ws), recorded);
        assert_eq!(store.total_doc_bytes(), recorded);

        // A snapshot (quiet CRDT flush — never gated by construction: it has
        // no gate parameter) updates the recorded size and reports it back.
        let snap =
            serde_json::json!({"id": "sz-doc", "name": "S", "filler": "x".repeat(512)});
        let written = store.persist_snapshot(&ws, snap, &|| true).unwrap().expect("written");
        let meta = store.get_metadata(&ws, &doc_id).unwrap();
        assert_eq!(meta.size_bytes, Some(written));
        assert!(written > recorded);
        assert_eq!(store.workspace_doc_bytes(&ws), written);
    }

    #[test]
    fn load_workspace_index_backfills_legacy_size_bytes() {
        // A pre-JP-443 index.json entry: no `sizeBytes`.
        let dir = tempdir().unwrap();
        let ws_dir = dir
            .path()
            .join("relay_documents")
            .join("workspaces")
            .join("default");
        std::fs::create_dir_all(ws_dir.join("docs")).unwrap();
        std::fs::write(
            ws_dir.join("index.json"),
            r#"{"legacy-doc":{"id":"legacy-doc","name":"L","pageCount":1,"prosePageCount":0,"modifiedAt":1,"createdAt":1}}"#,
        )
        .unwrap();
        let body = r#"{"id":"legacy-doc","name":"L"}"#;
        std::fs::write(ws_dir.join("docs").join("legacy-doc.json"), body).unwrap();

        let store = DocumentStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("legacy-doc".into()).unwrap();
        let meta = store.get_metadata(&ws, &doc_id).unwrap();
        assert_eq!(meta.size_bytes, Some(body.len() as u64), "stat-derived backfill");
        assert_eq!(store.workspace_doc_bytes(&ws), body.len() as u64);

        // The backfill persisted once, so the next boot skips the re-derive.
        let raw = std::fs::read_to_string(ws_dir.join("index.json")).unwrap();
        assert!(raw.contains("sizeBytes"), "backfill persisted to index.json");
    }

    #[test]
    fn doc_save_gate_refuses_growth_over_quota() {
        let dir = tempdir().unwrap();
        let store = DocumentStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();

        store.save_document(&ws, serde_json::json!({"id": "q-doc", "name": "Q"})).unwrap();
        let base = store.workspace_doc_bytes(&ws);
        let gate =
            DocSaveGate { quota_bytes: Some(base + 64), blob_bytes: 0, max_doc_bytes: None };

        // Growing well past the quota is refused with the gate's numbers…
        let big = serde_json::json!({"id": "q-doc", "name": "Q", "filler": "x".repeat(1024)});
        let outcome =
            store.save_document_with_expected_version(&ws, big, None, Some(&gate)).unwrap();
        assert!(matches!(
            outcome,
            SaveOutcome::QuotaExceeded { used, quota, .. } if used == base && quota == base + 64
        ));
        // …and nothing was persisted (recorded size unchanged).
        assert_eq!(store.workspace_doc_bytes(&ws), base);
    }

    #[test]
    fn doc_save_gate_allows_shrinking_save_while_over_quota() {
        let dir = tempdir().unwrap();
        let store = DocumentStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();

        store
            .save_document(
                &ws,
                serde_json::json!({"id": "s-doc", "name": "S", "filler": "x".repeat(2048)}),
            )
            .unwrap();
        let big = store.workspace_doc_bytes(&ws);
        // The workspace is now far over this quota…
        let gate =
            DocSaveGate { quota_bytes: Some(big / 4), blob_bytes: 0, max_doc_bytes: None };

        // …but a shrinking save still lands — deleting content is the dig-out
        // path, and refusing it would deadlock an over-quota workspace.
        let smaller = serde_json::json!({"id": "s-doc", "name": "S"});
        let outcome = store
            .save_document_with_expected_version(&ws, smaller, None, Some(&gate))
            .unwrap();
        assert!(matches!(outcome, SaveOutcome::Updated { .. }));
        assert!(store.workspace_doc_bytes(&ws) < big);

        // A growing save from the same over-quota state is refused.
        let bigger =
            serde_json::json!({"id": "s-doc", "name": "S", "filler": "y".repeat(4096)});
        let outcome = store
            .save_document_with_expected_version(&ws, bigger, None, Some(&gate))
            .unwrap();
        assert!(matches!(outcome, SaveOutcome::QuotaExceeded { .. }));
    }

    #[test]
    fn doc_save_gate_lenient_when_legacy_old_size_unknown() {
        // An index entry without a recorded size whose body isn't local (an
        // evicted legacy doc — the boot backfill had nothing to stat): the
        // quota check is skipped for that one save, which records the true
        // size, so the next growing save is gated normally.
        let dir = tempdir().unwrap();
        let ws_dir = dir
            .path()
            .join("relay_documents")
            .join("workspaces")
            .join("default");
        std::fs::create_dir_all(ws_dir.join("docs")).unwrap();
        std::fs::write(
            ws_dir.join("index.json"),
            r#"{"ghost-doc":{"id":"ghost-doc","name":"G","pageCount":1,"prosePageCount":0,"modifiedAt":1,"createdAt":1,"serverVersion":3}}"#,
        )
        .unwrap();

        let store = DocumentStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("ghost-doc".into()).unwrap();
        assert_eq!(store.get_metadata(&ws, &doc_id).unwrap().size_bytes, None);

        // Even a 1-byte quota doesn't refuse this save (old size unknown →
        // lenient: a false 507 lockout is worse than one lenient write).
        let gate = DocSaveGate { quota_bytes: Some(1), blob_bytes: 0, max_doc_bytes: None };
        let doc =
            serde_json::json!({"id": "ghost-doc", "name": "G", "filler": "x".repeat(256)});
        let outcome =
            store.save_document_with_expected_version(&ws, doc, None, Some(&gate)).unwrap();
        assert!(matches!(outcome, SaveOutcome::Updated { .. }));

        // Self-healed: the size is recorded, so growth is now gated.
        assert!(store.get_metadata(&ws, &doc_id).unwrap().size_bytes.unwrap() > 0);
        let bigger =
            serde_json::json!({"id": "ghost-doc", "name": "G", "filler": "x".repeat(4096)});
        let outcome = store
            .save_document_with_expected_version(&ws, bigger, None, Some(&gate))
            .unwrap();
        assert!(matches!(outcome, SaveOutcome::QuotaExceeded { .. }));
    }

    #[test]
    fn doc_save_gate_refuses_doc_over_max_doc_bytes() {
        let dir = tempdir().unwrap();
        let store = DocumentStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();

        let gate = DocSaveGate { quota_bytes: None, blob_bytes: 0, max_doc_bytes: Some(256) };
        let big = serde_json::json!({"id": "cap-doc", "name": "C", "filler": "x".repeat(512)});
        let outcome =
            store.save_document_with_expected_version(&ws, big, None, Some(&gate)).unwrap();
        assert!(matches!(
            outcome,
            SaveOutcome::DocTooLarge { size, max } if size > 256 && max == 256
        ));
        let doc_id = DocId::from_http_path("cap-doc".into()).unwrap();
        assert!(store.get_metadata(&ws, &doc_id).is_none(), "nothing persisted");

        // Under the ceiling → lands.
        let small = serde_json::json!({"id": "cap-doc", "name": "C"});
        let outcome =
            store.save_document_with_expected_version(&ws, small, None, Some(&gate)).unwrap();
        assert!(matches!(outcome, SaveOutcome::Created { .. }));
    }

    // ---- JP-231 working-set cache / eviction --------------------------------

    fn snap(
        ws: &WorkspaceId,
        id: &str,
        last: u64,
        evictable: bool,
        size: u64,
    ) -> CacheEntrySnapshot {
        CacheEntrySnapshot {
            ws: ws.clone(),
            doc_id: DocId::from_http_path(id.to_string()).unwrap(),
            last_access_ms: last,
            evictable_by_gen: evictable,
            size_bytes: size,
        }
    }

    #[test]
    fn select_victims_picks_coldest_mirrored_non_resident_until_low_water() {
        let ws = WorkspaceId::single_tenant();
        let entries = vec![
            snap(&ws, "warm", 100, true, 100),
            snap(&ws, "cold", 1, true, 100),
            snap(&ws, "dirty", 0, false, 100),   // unmirrored — never a victim
            snap(&ws, "resident", 0, true, 100), // actively synced — never a victim
        ];
        let resident: HashSet<(WorkspaceId, DocId)> =
            [(ws.clone(), DocId::from_http_path("resident".into()).unwrap())]
                .into_iter()
                .collect();
        // total = 400 > max 250; evict toward low-water 150.
        let victims = select_victims(&entries, &resident, 250, 150);
        let ids: Vec<&str> = victims.iter().map(|(_, d, _)| d.as_str()).collect();
        // Coldest first; dirty + resident excluded.
        assert_eq!(ids, vec!["cold", "warm"]);
    }

    #[test]
    fn select_victims_empty_when_under_budget_or_disabled() {
        let ws = WorkspaceId::single_tenant();
        let entries = vec![snap(&ws, "a", 1, true, 100), snap(&ws, "b", 2, true, 100)];
        let resident = HashSet::new();
        assert!(select_victims(&entries, &resident, 1000, 800).is_empty(), "under budget");
        assert!(select_victims(&entries, &resident, 0, 0).is_empty(), "disabled (max 0)");
    }

    #[test]
    fn saved_doc_is_dirty_until_mirror_confirmed() {
        let dir = tempdir().unwrap();
        let store = DocumentStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("g-doc".into()).unwrap();

        store
            .save_document(&ws, serde_json::json!({"id": "g-doc", "name": "G"}))
            .unwrap();
        // local_gen bumped to 1, mirrored_gen still 0 → not evictable yet.
        let before = store.cache_snapshot();
        let e = before.iter().find(|e| e.doc_id.as_str() == "g-doc").unwrap();
        assert!(!e.evictable_by_gen, "unmirrored save must not be evictable");

        // Mirror worker confirms the upload at the captured gen.
        let gen = store.current_local_gen(&ws, &doc_id);
        store.set_mirrored_gen(&ws, &doc_id, gen);
        let after = store.cache_snapshot();
        let e = after.iter().find(|e| e.doc_id.as_str() == "g-doc").unwrap();
        assert!(e.evictable_by_gen, "confirmed-mirrored doc is evictable");
    }

    #[test]
    fn evict_doc_files_drops_local_keeps_index_no_mirror() {
        let dir = tempdir().unwrap();
        let mut store = DocumentStore::new(dir.path().to_path_buf());
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        store.set_mirror_sink(tx);
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("e-doc".into()).unwrap();

        store
            .save_document(&ws, serde_json::json!({"id": "e-doc", "name": "E"}))
            .unwrap();
        store.persist_ydoc_binary(&ws, &doc_id, b"bin").unwrap();
        assert!(store.cache_bytes() > 0, "saved doc has a footprint");
        // Drain the save/sidecar ops so we can prove eviction adds none.
        while rx.try_recv().is_ok() {}

        let freed = store.evict_doc_files(&ws, &doc_id);
        assert!(freed > 0, "eviction freed the doc's bytes");
        // Files gone locally…
        assert!(store.get_document(&ws, &doc_id).is_err(), "local files removed");
        assert!(store.load_ydoc_binary(&ws, &doc_id).is_none(), "sidecar removed");
        // …but the doc stays listable (index entry kept) and the footprint drops.
        assert!(
            store.get_metadata(&ws, &doc_id).is_some(),
            "index entry kept for restore-on-miss"
        );
        assert_eq!(store.list_documents(&ws).len(), 1, "still listable");
        assert_eq!(store.cache_bytes(), 0, "evicted bytes reclaimed");
        // Eviction must not feed the mirror back.
        drop(store);
        assert!(rx.try_recv().is_err(), "eviction enqueued a mirror op");
    }

    // JP-279: the "is it local" signal must follow the **body file**, not the
    // index. A doc whose body was evicted (or whose index was restored from R2
    // ahead of its body) is still listed in the index — using metadata presence
    // as the gate short-circuits restore-on-miss and ENOENTs the read.
    #[test]
    fn has_local_body_tracks_the_body_not_the_index() {
        let dir = tempdir().unwrap();
        let store = DocumentStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("body-doc".into()).unwrap();

        store
            .save_document(
                &ws,
                serde_json::json!({"id": "body-doc", "name": "B", "serverVersion": 1}),
            )
            .unwrap();
        assert!(store.has_local_body(&ws, &doc_id), "body present after save");

        store.evict_doc_files(&ws, &doc_id);
        // Index entry kept (listable) but the body is gone — the exact state that
        // ENOENT'd: `get_metadata` is Some while `has_local_body` is false.
        assert!(store.get_metadata(&ws, &doc_id).is_some(), "still indexed");
        assert!(
            !store.has_local_body(&ws, &doc_id),
            "body gone — must trigger restore-on-miss, not report 'local'"
        );
    }

    #[tokio::test]
    async fn evict_then_restore_round_trip() {
        let dir = tempdir().unwrap();
        let store = DocumentStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("rt-doc".into()).unwrap();

        store
            .save_document(
                &ws,
                serde_json::json!({"id": "rt-doc", "name": "RoundTrip", "serverVersion": 1}),
            )
            .unwrap();
        // Simulate the volume being reclaimed for this cold doc.
        store.evict_doc_files(&ws, &doc_id);
        assert!(store.get_document(&ws, &doc_id).is_err(), "cold miss after eviction");

        // R2 still holds it (JP-200) — restore on next touch.
        let fake = FakeObjectStore {
            json: Some(br#"{"id":"rt-doc","name":"RoundTrip","serverVersion":1}"#.to_vec()),
            ydoc: None,
            index: None,
            ..Default::default()
        };
        assert_eq!(store.restore_doc_from(&fake, &ws, &doc_id).await, Ok(true));
        assert_eq!(store.get_document(&ws, &doc_id).unwrap()["name"], "RoundTrip");
        // Restored from R2 → immediately re-evictable once cold (mirrored == local).
        let snap = store.cache_snapshot();
        let e = snap.iter().find(|e| e.doc_id.as_str() == "rt-doc").unwrap();
        assert!(e.evictable_by_gen, "restored doc is confirmed-mirrored");
    }

    // ---- JP-230 index-write serialization -----------------------------------

    #[test]
    fn concurrent_saves_all_land_in_the_index() {
        // Many threads saving distinct docs into ONE shared store must not lose
        // an entry — neither in memory nor on disk. Without `index_write_lock`,
        // interleaved snapshot-then-write index flushes drop entries on disk.
        use std::sync::Arc;
        let dir = tempdir().unwrap();
        let store = Arc::new(DocumentStore::new(dir.path().to_path_buf()));
        let ws = WorkspaceId::single_tenant();
        let n = 32usize;

        let handles: Vec<_> = (0..n)
            .map(|i| {
                let store = store.clone();
                let ws = ws.clone();
                std::thread::spawn(move || {
                    store
                        .save_document(
                            &ws,
                            serde_json::json!({"id": format!("doc-{i}"), "name": format!("D{i}")}),
                        )
                        .unwrap();
                })
            })
            .collect();
        for h in handles {
            h.join().unwrap();
        }

        assert_eq!(store.list_documents(&ws).len(), n, "in-memory index complete");
        // A fresh store over the same dir reads the on-disk index — the real test
        // that no serialized file write clobbered a concurrent one.
        let reloaded = DocumentStore::new(dir.path().to_path_buf());
        assert_eq!(
            reloaded.list_documents(&ws).len(),
            n,
            "on-disk index.json retained every concurrent save"
        );
    }

    // DSK-17: a name field holds an account id when it repeats the document's
    // own owner or last-modifier id, or is shaped like one; a real name never
    // is, nor is an empty one.
    #[test]
    fn an_account_id_in_a_name_field_is_recognised_and_a_name_is_not() {
        let uuid = "3f35f5c8-1d2e-4b6a-9c0d-7e8f9a0b1c2d";
        assert!(holds_account_id(uuid, None, None));
        assert!(holds_account_id("owner-1", Some("owner-1"), None));
        assert!(holds_account_id("member-b", Some("owner-1"), Some("member-b")));
        assert!(!holds_account_id("Justin P.", Some("owner-1"), Some("member-b")));
        assert!(!holds_account_id("", Some(""), Some("")));
        // Shaped wrong: a hyphen moved, a non-hex digit, one short.
        assert!(!holds_account_id("3f35f5c81-d2e-4b6a-9c0d-7e8f9a0b1c2d", None, None));
        assert!(!holds_account_id("3f35f5c8-1d2e-4b6a-9c0d-7e8f9a0b1c2g", None, None));
        assert!(!holds_account_id(&uuid[..35], None, None));
    }

    // DSK-17: the index only narrows the candidates; the body decides. A stale
    // index naming a grant the body no longer has finds nothing to change, so
    // the document is neither counted nor rewritten.
    #[test]
    fn a_stale_index_entry_alone_never_rewrites_a_document() {
        let dir = tempfile::tempdir().unwrap();
        let store = DocumentStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("d".to_string()).unwrap();
        let grant = serde_json::json!({ "userId": "former", "userName": "Former", "permission": "edit", "sharedAt": 1 });
        store
            .save_document(&ws, serde_json::json!({ "id": "d", "name": "d", "ownerId": "o", "sharedWith": [grant] }))
            .unwrap();
        // The body loses the grant behind the index's back.
        let path = store.doc_path(&ws, &doc_id);
        let mut body: serde_json::Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        body["sharedWith"] = serde_json::json!([]);
        std::fs::write(&path, serde_json::to_vec(&body).unwrap()).unwrap();
        let written = std::fs::read(&path).unwrap();

        let members: HashSet<String> = ["o".to_string()].into_iter().collect();
        let report = store.retain_workspace_shares(&ws, &members, false).unwrap();
        assert!(report.documents.is_empty(), "nothing to change: {report:?}");
        assert_eq!(std::fs::read(&path).unwrap(), written, "not rewritten");
    }

    // Only the sharing routes change who can read a document: every other
    // write keeps the owner and shares stored when it writes.

    /// A document "o" owns, shared with `grantees` to edit.
    fn shared_doc(id: &str, grantees: &[&str]) -> serde_json::Value {
        let shares: Vec<serde_json::Value> = grantees
            .iter()
            .map(|g| serde_json::json!({ "userId": g, "userName": g, "permission": "edit", "sharedAt": 1 }))
            .collect();
        serde_json::json!({ "id": id, "name": id, "ownerId": "o", "ownerName": "Owner", "sharedWith": shares })
    }

    fn grantees(shares: &serde_json::Value) -> Vec<String> {
        shares.as_array().into_iter().flatten().filter_map(|s| s["userId"].as_str().map(String::from)).collect()
    }

    fn listed_grantees(store: &DocumentStore, ws: &WorkspaceId, doc_id: &DocId) -> Vec<String> {
        let listed = store.get_metadata(ws, doc_id).unwrap().shared_with.unwrap_or_default();
        listed.into_iter().map(|s| s.user_id).collect()
    }

    fn entry(user: &str, permission: &str) -> super::super::protocol::ShareEntry {
        super::super::protocol::ShareEntry {
            user_id: user.to_string(),
            user_name: user.to_string(),
            permission: permission.to_string(),
        }
    }

    /// Run `write` with `meanwhile` started on another thread once the write
    /// has read the stored owner and shares (its "access-read"). Holding the
    /// document from that read to its own write, the write lets `meanwhile`
    /// in after it. This waits a while for `meanwhile` to finish, which it
    /// can do first only if the write doesn't hold the document.
    fn while_it_writes(
        store: &Arc<DocumentStore>,
        meanwhile: impl FnOnce(&DocumentStore) + Send + 'static,
        write: impl FnOnce(&DocumentStore),
    ) {
        while_at(store, "access-read", meanwhile, write);
    }

    /// [`while_it_writes`], with `meanwhile` started at `point`.
    fn while_at(
        store: &Arc<DocumentStore>,
        at: &'static str,
        meanwhile: impl FnOnce(&DocumentStore) + Send + 'static,
        write: impl FnOnce(&DocumentStore),
    ) {
        let meanwhile = std::sync::Mutex::new(Some(meanwhile));
        let started = Arc::new(std::sync::Mutex::new(None));
        let slot = started.clone();
        let other = Arc::downgrade(store);
        *store.window_hook.lock().unwrap() = Some(Arc::new(move |_: &DocumentStore, point: &str| {
            if point != at {
                return;
            }
            let Some(meanwhile) = meanwhile.lock().unwrap().take() else {
                return;
            };
            let other = other.upgrade().expect("the store");
            let (done, finished) = std::sync::mpsc::channel();
            let thread = std::thread::spawn(move || {
                meanwhile(&other);
                let _ = done.send(());
            });
            let _ = finished.recv_timeout(std::time::Duration::from_millis(300));
            *slot.lock().unwrap() = Some(thread);
        }));
        write(store);
        *store.window_hook.lock().unwrap() = None;
        let thread = started.lock().unwrap().take().expect("the write reached the test point");
        thread.join().unwrap();
    }

    /// No write puts back a grant removed while it runs. Each case removes
    /// "reader" while the write is under way; the grant used to come back
    /// with the body the write had read.
    #[test]
    fn no_write_puts_back_a_grant_removed_while_it_runs() {
        type Write = Box<dyn FnOnce(&DocumentStore, &WorkspaceId, &DocId)>;
        let cases: Vec<(&str, Write)> = vec![
            ("a purge", Box::new(|store, ws, _| {
                store.purge_user_from_workspace_shares(ws, "former").unwrap();
            })),
            ("a retain", Box::new(|store, ws, _| {
                let members: HashSet<String> = ["o", "reader"].into_iter().map(String::from).collect();
                store.retain_workspace_shares(ws, &members, false).unwrap();
            })),
            ("a transfer", Box::new(|store, ws, doc_id| {
                store.transfer_ownership(ws, doc_id, "heir", "Heir", "o").unwrap();
            })),
            ("a save", Box::new(|store, ws, _| {
                let mut body = shared_doc("d", &["former", "reader"]);
                body["name"] = serde_json::json!("Renamed");
                store.save_document(ws, body).unwrap();
            })),
            ("a snapshot", Box::new(|store, ws, _| {
                store.persist_snapshot(ws, shared_doc("d", &["former", "reader"]), &|| true).unwrap();
            })),
        ];
        for (case, write) in cases {
            let dir = tempdir().unwrap();
            let store = Arc::new(DocumentStore::new(dir.path().to_path_buf()));
            let ws = WorkspaceId::single_tenant();
            let doc_id = DocId::from_http_path("d".to_string()).unwrap();
            store.save_document(&ws, shared_doc("d", &["former", "reader"])).unwrap();
            let removal_ws = ws.clone();
            while_it_writes(
                &store,
                move |store| {
                    store.purge_user_from_workspace_shares(&removal_ws, "reader").unwrap();
                },
                |store| write(store, &ws, &doc_id),
            );
            let listed = listed_grantees(&store, &ws, &doc_id);
            assert!(!listed.contains(&"reader".to_string()), "{case}: the reader came back: {listed:?}");
            let body = store.get_document(&ws, &doc_id).unwrap();
            assert_eq!(grantees(&body["sharedWith"]), listed, "{case}: the body and its index entry agree");
        }
    }

    /// A change of shares writes the body it read, so a save landing
    /// meanwhile follows it rather than being written over.
    #[test]
    fn a_change_of_shares_keeps_a_save_made_while_it_runs() {
        let dir = tempdir().unwrap();
        let store = Arc::new(DocumentStore::new(dir.path().to_path_buf()));
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("d".to_string()).unwrap();
        store.save_document(&ws, shared_doc("d", &["reader"])).unwrap();
        let save_ws = ws.clone();
        while_it_writes(
            &store,
            move |store| {
                let mut body = shared_doc("d", &[]);
                body["name"] = serde_json::json!("Renamed");
                store.save_document(&save_ws, body).unwrap();
            },
            |store| store.update_document_shares(&ws, &doc_id, &[entry("carol", "view")]).unwrap(),
        );
        let body = store.get_document(&ws, &doc_id).unwrap();
        assert_eq!(body["name"], "Renamed", "the save made meanwhile is kept");
        assert_eq!(grantees(&body["sharedWith"]), ["carol"], "and so is the change of shares");
    }

    /// A delete landing while a write is under way is ordered with it: the
    /// write ends, then the document is deleted. One landing between the
    /// write's reading of the index and its reading of the stored owner and
    /// shares had the write put the document back, with neither.
    #[test]
    fn a_delete_during_a_write_deletes_what_it_wrote() {
        type Write = Box<dyn FnOnce(&DocumentStore, &WorkspaceId)>;
        let cases: Vec<(&str, Write)> = vec![
            ("a save", Box::new(|store, ws| {
                let mut body = shared_doc("d", &["reader"]);
                body["name"] = serde_json::json!("Renamed");
                let _ = store.save_document(ws, body);
            })),
            ("a snapshot", Box::new(|store, ws| {
                let _ = store.persist_snapshot(ws, shared_doc("d", &["reader"]), &|| true);
            })),
        ];
        for (case, write) in cases {
            let dir = tempdir().unwrap();
            let store = Arc::new(DocumentStore::new(dir.path().to_path_buf()));
            let ws = WorkspaceId::single_tenant();
            let doc_id = DocId::from_http_path("d".to_string()).unwrap();
            store.save_document(&ws, shared_doc("d", &["reader"])).unwrap();
            let (delete_ws, delete_id) = (ws.clone(), doc_id.clone());
            while_at(
                &store,
                "after-existence-read",
                move |store| assert!(store.delete_document(&delete_ws, &delete_id).unwrap(), "deleted"),
                |store| write(store, &ws),
            );
            let listed = store.get_metadata(&ws, &doc_id);
            assert!(listed.is_none(), "{case}: the deleted document came back: {listed:?}");
            assert!(store.is_deleted(&ws, &doc_id), "{case}: its tombstone stays");
            assert!(!store.doc_path(&ws, &doc_id).exists(), "{case}: and its body is gone");
        }
    }

    /// A client's save by `caller`, a workspace member.
    fn member(caller: &str) -> ClientSave<'_> {
        ClientSave { caller, role: crate::auth::WorkspaceRole::Member, enforce: true, restore: false }
    }

    /// A deleted document is restored by its recorded owner or a workspace
    /// owner, and by no one else: the store checks, holding the document,
    /// before it clears the tombstone, which another's attempt leaves.
    #[test]
    fn a_restore_is_its_owners_or_a_workspace_owners() {
        let dir = tempdir().unwrap();
        let store = DocumentStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        for id in ["mine", "managed"] {
            let mut body = shared_doc(id, &[]);
            body["ownerId"] = serde_json::json!("alice");
            store.save_document(&ws, body).unwrap();
            assert!(store.delete_document(&ws, &DocId::from_http_path(id.to_string()).unwrap()).unwrap());
        }
        let restore = |caller, role, id: &str| {
            let client = ClientSave { caller, role, enforce: true, restore: true };
            store.save_client_document(&ws, shared_doc(id, &[]), None, None, client)
        };
        let deleted = |id: &str| store.is_deleted(&ws, &DocId::from_http_path(id.to_string()).unwrap());

        let refused = restore("mallory", crate::auth::WorkspaceRole::Member, "mine");
        assert!(matches!(refused, Err(ClientSaveError::RestoreRefused)), "{refused:?}");
        assert!(deleted("mine"), "the tombstone stays");
        let without = store.save_client_document(&ws, shared_doc("mine", &[]), None, None, member("alice"));
        assert!(matches!(without, Ok(SaveOutcome::Tombstoned)), "no override: {without:?}");

        let restored = restore("alice", crate::auth::WorkspaceRole::Member, "mine");
        assert!(matches!(restored, Ok(SaveOutcome::Created { .. })), "{restored:?}");
        assert!(!deleted("mine"));
        let managed = restore("admin", crate::auth::WorkspaceRole::Owner, "managed");
        assert!(matches!(managed, Ok(SaveOutcome::Created { .. })), "{managed:?}");
    }

    /// A restore of an id no new document may take is refused before the
    /// tombstone is cleared, so the tombstone stays (DSK-324). The legacy id
    /// here has a Kelvin sign where new ids have a K.
    #[test]
    fn a_refused_restore_keeps_the_tombstone() {
        let dir = tempdir().unwrap();
        let store = DocumentStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        let legacy = "doc-\u{212A}";
        let body = serde_json::to_vec(&serde_json::json!({ "id": legacy, "name": "Legacy", "ownerId": "alice" })).unwrap();
        store.install_restored_doc(&ws, &body, None).unwrap();
        let doc_id = DocId::from_http_path(legacy.to_string()).unwrap();
        assert!(store.delete_document(&ws, &doc_id).unwrap());
        let client = ClientSave { caller: "alice", role: crate::auth::WorkspaceRole::Member, enforce: true, restore: true };
        let outcome = store.save_client_document(&ws, serde_json::json!({ "id": legacy, "name": "Back" }), None, None, client);
        assert!(matches!(outcome, Ok(SaveOutcome::IdNotCreatable)), "{outcome:?}");
        assert!(store.is_deleted(&ws, &doc_id), "the tombstone stays");
    }

    /// A restore refused on the way leaves the document deleted, and its id
    /// with it: for its version, its size, the quota, or a write that fails.
    /// The tombstone is cleared only once the restore is stored, so a save
    /// without the override is still refused after each, and the restore goes
    /// through once nothing refuses it.
    #[test]
    fn a_refused_restore_leaves_the_document_deleted() {
        fn restore(
            store: &DocumentStore,
            ws: &WorkspaceId,
            expected: Option<u64>,
            gate: Option<&DocSaveGate>,
        ) -> Result<SaveOutcome, ClientSaveError> {
            let client = ClientSave { caller: "alice", role: crate::auth::WorkspaceRole::Member, enforce: true, restore: true };
            store.save_client_document(ws, shared_doc("doc-back", &[]), expected, gate, client)
        }
        let dir = tempdir().unwrap();
        let store = DocumentStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("doc-back".to_string()).unwrap();
        let mut body = shared_doc("doc-back", &[]);
        body["ownerId"] = serde_json::json!("alice");
        store.save_document(&ws, body).unwrap();
        assert!(store.delete_document(&ws, &doc_id).unwrap());
        let still_deleted = |after: &str| {
            assert!(store.is_deleted(&ws, &doc_id), "after {after}: the tombstone stays");
            assert_eq!(store.tombstone_owner(&ws, &doc_id).as_deref(), Some("alice"), "after {after}");
            let taken = store.save_client_document(&ws, shared_doc("doc-back", &[]), None, None, member("bob"));
            assert!(matches!(taken, Ok(SaveOutcome::Tombstoned)), "after {after}: {taken:?}");
        };

        let stale = restore(&store, &ws, Some(7), None);
        assert!(matches!(stale, Ok(SaveOutcome::VersionConflict { .. })), "{stale:?}");
        still_deleted("a version conflict");

        let small = DocSaveGate { quota_bytes: None, blob_bytes: 0, max_doc_bytes: Some(8) };
        let large = restore(&store, &ws, None, Some(&small));
        assert!(matches!(large, Ok(SaveOutcome::DocTooLarge { .. })), "{large:?}");
        still_deleted("a body too large");

        let full = DocSaveGate { quota_bytes: Some(8), blob_bytes: 0, max_doc_bytes: None };
        let over = restore(&store, &ws, None, Some(&full));
        assert!(matches!(over, Ok(SaveOutcome::QuotaExceeded { .. })), "{over:?}");
        still_deleted("the quota");

        // A directory where the body goes, so its write fails.
        let in_the_way = store.doc_path(&ws, &doc_id);
        std::fs::create_dir_all(in_the_way.join("blocker")).unwrap();
        let failed = restore(&store, &ws, None, None);
        assert!(matches!(failed, Err(ClientSaveError::Failed(_))), "{failed:?}");
        still_deleted("a failed write");
        std::fs::remove_dir_all(&in_the_way).unwrap();

        let restored = restore(&store, &ws, None, None);
        assert!(matches!(restored, Ok(SaveOutcome::Created { .. })), "{restored:?}");
        assert!(!store.is_deleted(&ws, &doc_id), "cleared once it's stored");
    }

    /// A directory where the workspace's index goes, so writing it fails;
    /// removed again by the returned closure.
    fn block_index(store: &DocumentStore, ws: &WorkspaceId) -> impl FnOnce() {
        let index = store.index_path(ws);
        let _ = std::fs::remove_file(&index);
        std::fs::create_dir_all(index.join("blocker")).unwrap();
        move || std::fs::remove_dir_all(&index).unwrap()
    }

    /// A delete that fails once it has removed the body (here the index
    /// can't be written) still deletes the document: its id is tombstoned,
    /// so no save but a restore takes it, and its stored objects go too.
    #[test]
    fn a_delete_that_fails_part_way_leaves_the_document_deleted() {
        let dir = tempdir().unwrap();
        let mut store = DocumentStore::new(dir.path().to_path_buf());
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        store.set_mirror_sink(tx);
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("doc-gone".to_string()).unwrap();
        let mut body = shared_doc("doc-gone", &[]);
        body["ownerId"] = serde_json::json!("alice");
        store.save_document(&ws, body).unwrap();
        mirror_log(&mut rx);

        let unblock = block_index(&store, &ws);
        let failed = store.delete_document(&ws, &doc_id);
        unblock();
        assert!(failed.is_err(), "the failure is reported: {failed:?}");

        assert!(store.is_deleted(&ws, &doc_id), "the id is tombstoned");
        assert_eq!(store.tombstone_owner(&ws, &doc_id).as_deref(), Some("alice"));
        assert!(store.get_metadata(&ws, &doc_id).is_none(), "and no longer listed");
        let taken = store.save_client_document(&ws, shared_doc("doc-gone", &[]), None, None, member("bob"));
        assert!(matches!(taken, Ok(SaveOutcome::Tombstoned)), "{taken:?}");
        assert!(
            mirror_log(&mut rx).contains(&"delete doc-gone".to_string()),
            "its stored objects are deleted too"
        );
    }

    /// A document created, or restored over a deleted one's id, starts from
    /// its body alone: a sidecar left under the id (a deleted document's) is
    /// removed, here and from object storage. An update keeps its own.
    #[test]
    fn a_new_document_starts_without_a_sidecar_left_under_its_id() {
        let dir = tempdir().unwrap();
        let mut store = DocumentStore::new(dir.path().to_path_buf());
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        store.set_mirror_sink(tx);
        let ws = WorkspaceId::single_tenant();

        let new_id = DocId::from_http_path("doc-new".to_string()).unwrap();
        store.persist_ydoc_binary(&ws, &new_id, b"left behind").unwrap();
        mirror_log(&mut rx);
        let created = store.save_client_document(&ws, shared_doc("doc-new", &[]), None, None, member("alice"));
        assert!(matches!(created, Ok(SaveOutcome::Created { .. })), "{created:?}");
        assert!(store.load_ydoc_binary(&ws, &new_id).is_none(), "a create removes the leftover");
        assert!(mirror_log(&mut rx).contains(&"sync ydoc doc-new".to_string()), "and storage's copy");

        let doc_id = DocId::from_http_path("doc-back".to_string()).unwrap();
        store.save_client_document(&ws, shared_doc("doc-back", &[]), None, None, member("alice")).unwrap();
        assert!(store.delete_document(&ws, &doc_id).unwrap());
        store.persist_ydoc_binary(&ws, &doc_id, b"the deleted one's").unwrap();
        mirror_log(&mut rx);
        let restore = ClientSave { restore: true, ..member("alice") };
        let restored = store.save_client_document(&ws, shared_doc("doc-back", &[]), None, None, restore);
        assert!(matches!(restored, Ok(SaveOutcome::Created { .. })), "{restored:?}");
        assert!(store.load_ydoc_binary(&ws, &doc_id).is_none(), "a restore removes the leftover");
        assert!(mirror_log(&mut rx).contains(&"sync ydoc doc-back".to_string()), "and storage's copy");

        store.persist_ydoc_binary(&ws, &doc_id, b"its own").unwrap();
        let updated = store.save_client_document(&ws, shared_doc("doc-back", &[]), None, None, member("alice"));
        assert!(matches!(updated, Ok(SaveOutcome::Updated { .. })), "{updated:?}");
        assert_eq!(store.load_ydoc_binary(&ws, &doc_id).as_deref(), Some(&b"its own"[..]), "an update keeps it");
    }

    /// A snapshot writes a document's sidecar and body, and keeps a version of
    /// it, only while the document is listed and not deleted, and the state is
    /// its live one: not for an id never stored, nor a document stored by a
    /// restore whose index write failed (listed and still deleted), nor from a
    /// state that isn't live. A sidecar refused leaves no file behind.
    #[test]
    fn a_snapshot_writes_only_a_listed_documents_live_state() {
        let dir = tempdir().unwrap();
        let store = DocumentStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        let (live, gone) = (|| true, || false);
        let named = |name: &str| {
            let mut body = shared_doc("doc-snap", &[]);
            body["name"] = serde_json::json!(name);
            body
        };

        let left_behind = || {
            let docs = store.ydoc_path(&ws, &DocId::from_http_path("doc-snap".to_string()).unwrap());
            let files = std::fs::read_dir(docs.parent().unwrap()).unwrap();
            files.filter_map(|f| f.ok()).filter(|f| f.file_name().to_string_lossy().contains(".tmp-")).count()
        };
        let never = DocId::from_http_path("doc-never".to_string()).unwrap();
        assert_eq!(store.persist_snapshot_sidecar(&ws, &never, b"state", &live), Ok(false), "an id never stored");
        assert!(!store.push_snapshot_recovery_point(&ws, &never, b"state", &live), "an id never stored");
        assert!(store.load_ydoc_binary(&ws, &never).is_none());

        let doc_id = DocId::from_http_path("doc-snap".to_string()).unwrap();
        store.save_client_document(&ws, named("stored"), None, None, member("alice")).unwrap();
        assert_eq!(store.persist_snapshot_sidecar(&ws, &doc_id, b"held", &gone), Ok(false), "a state not live");
        assert_eq!(store.persist_snapshot(&ws, named("held"), &gone), Ok(None), "a state not live");
        assert!(!store.push_snapshot_recovery_point(&ws, &doc_id, b"held", &gone), "a state not live");
        assert!(store.load_ydoc_binary(&ws, &doc_id).is_none());
        assert!(store.list_recovery_points(&ws, &doc_id).is_empty());
        assert_eq!(store.get_document(&ws, &doc_id).unwrap()["name"], "stored");
        assert_eq!(left_behind(), 0, "a refused sidecar leaves no file behind");

        assert_eq!(store.persist_snapshot_sidecar(&ws, &doc_id, b"live", &live), Ok(true));
        assert!(matches!(store.persist_snapshot(&ws, named("live"), &live), Ok(Some(_))));
        assert!(store.push_snapshot_recovery_point(&ws, &doc_id, b"live", &live));
        assert_eq!(store.load_ydoc_binary(&ws, &doc_id).as_deref(), Some(&b"live"[..]));
        assert_eq!(store.get_document(&ws, &doc_id).unwrap()["name"], "live");

        assert!(store.delete_document(&ws, &doc_id).unwrap());
        let unblock = block_index(&store, &ws);
        let restore = ClientSave { restore: true, ..member("alice") };
        assert!(store.save_client_document(&ws, named("restored"), None, None, restore).is_err());
        unblock();
        assert!(store.get_metadata(&ws, &doc_id).is_some() && store.is_deleted(&ws, &doc_id));
        assert_eq!(store.persist_snapshot_sidecar(&ws, &doc_id, b"deleted", &live), Ok(false), "a deleted document");
        assert_eq!(store.persist_snapshot(&ws, named("deleted"), &live), Ok(None), "a deleted document");
        assert!(!store.push_snapshot_recovery_point(&ws, &doc_id, b"deleted", &live), "a deleted document");
        assert!(store.load_ydoc_binary(&ws, &doc_id).is_none());
        assert!(store.list_recovery_points(&ws, &doc_id).is_empty());
        assert_eq!(store.get_document(&ws, &doc_id).unwrap()["name"], "restored");
        assert_eq!(left_behind(), 0, "a refused sidecar leaves no file behind");
    }

    /// A snapshot's sidecar is checked and written holding the document's save
    /// lock, which a delete takes: one landing once the checks have passed
    /// waits for the write, and removes what it wrote. The same for a version
    /// the empty-page guard keeps.
    #[test]
    fn a_delete_waits_for_a_checked_sidecar_write() {
        for point in ["sidecar-checked", "version-checked"] {
            delete_waits_for_a_checked_write(point);
        }
    }

    fn delete_waits_for_a_checked_write(at: &'static str) {
        let dir = tempdir().unwrap();
        let store = Arc::new(DocumentStore::new(dir.path().to_path_buf()));
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("doc-raced".to_string()).unwrap();
        store.save_client_document(&ws, shared_doc("doc-raced", &[]), None, None, member("alice")).unwrap();
        let deleting = Arc::new(std::sync::Mutex::new(None));
        let (meanwhile, ws2, id2, slot) = (store.clone(), ws.clone(), doc_id.clone(), deleting.clone());
        *store.window_hook.lock().unwrap() = Some(Arc::new(move |_: &DocumentStore, point: &str| {
            if point != at {
                return;
            }
            let (tx, rx) = std::sync::mpsc::channel();
            let (store, ws, doc_id) = (meanwhile.clone(), ws2.clone(), id2.clone());
            std::thread::spawn(move || {
                let _ = tx.send(store.delete_document(&ws, &doc_id));
            });
            // Long enough for a delete that doesn't wait for this write.
            let ended = rx.recv_timeout(std::time::Duration::from_millis(300)).ok();
            *slot.lock().unwrap() = Some((ended, rx));
        }));
        let written = match at {
            "sidecar-checked" => store.persist_snapshot_sidecar(&ws, &doc_id, b"state", &|| true) == Ok(true),
            _ => store.push_snapshot_recovery_point(&ws, &doc_id, b"state", &|| true),
        };
        *store.window_hook.lock().unwrap() = None;

        assert!(written, "{at}: written");
        let (ended, rx) = deleting.lock().unwrap().take().expect("the checks passed");
        assert!(ended.is_none(), "{at}: the delete waited for the write");
        assert_eq!(rx.recv().unwrap(), Ok(true));
        assert!(store.load_ydoc_binary(&ws, &doc_id).is_none(), "{at}: and removed what it wrote");
        assert!(store.list_recovery_points(&ws, &doc_id).is_empty(), "{at}: and removed what it wrote");
    }

    /// A restore whose index can't be written answers an error with the
    /// document stored and still deleted: no save but the restore takes it,
    /// and its owner's retry stores it. Storage's copy of a leftover sidecar
    /// was removed all the same, before the body's write, and the retry, a
    /// restore too, removes one left under the id meanwhile.
    #[test]
    fn a_restore_whose_index_write_fails_is_stored_by_a_retry() {
        let dir = tempdir().unwrap();
        let mut store = DocumentStore::new(dir.path().to_path_buf());
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        store.set_mirror_sink(tx);
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("doc-back".to_string()).unwrap();
        store.save_client_document(&ws, shared_doc("doc-back", &[]), None, None, member("alice")).unwrap();
        assert!(store.delete_document(&ws, &doc_id).unwrap());
        mirror_log(&mut rx);

        let restore = ClientSave { restore: true, ..member("alice") };
        let unblock = block_index(&store, &ws);
        let failed = store.save_client_document(&ws, shared_doc("doc-back", &[]), None, None, restore);
        unblock();
        assert!(matches!(failed, Err(ClientSaveError::Failed(_))), "{failed:?}");
        assert!(store.get_metadata(&ws, &doc_id).is_some(), "the body is listed");
        assert!(store.is_deleted(&ws, &doc_id), "and still deleted");
        assert!(mirror_log(&mut rx).contains(&"sync ydoc doc-back".to_string()), "storage's sidecar is removed");
        let taken = store.save_client_document(&ws, shared_doc("doc-back", &[]), None, None, member("bob"));
        assert!(matches!(taken, Ok(SaveOutcome::Tombstoned)), "{taken:?}");
        let theirs = store.save_client_document(&ws, shared_doc("doc-back", &[]), None, None, ClientSave { restore: true, ..member("bob") });
        assert!(matches!(theirs, Err(ClientSaveError::RestoreRefused)), "{theirs:?}");

        // An older build's snapshot, say.
        store.persist_ydoc_binary(&ws, &doc_id, b"not the restored one's").unwrap();
        let retried = store.save_client_document(&ws, shared_doc("doc-back", &[]), None, None, restore);
        assert!(matches!(retried, Ok(SaveOutcome::Updated { .. })), "{retried:?}");
        assert!(!store.is_deleted(&ws, &doc_id), "the retry clears the tombstone");
        assert!(store.load_ydoc_binary(&ws, &doc_id).is_none(), "and removes the sidecar left meanwhile");
        assert_eq!(store.get_metadata(&ws, &doc_id).and_then(|m| m.owner_id).as_deref(), Some("alice"));
    }

    /// A client's save that creates a document makes it the caller's, and
    /// unshared, whatever its body says. The route looks for the document
    /// before the store holds it, so a save it took for an update can create.
    #[test]
    fn a_client_create_is_the_callers_and_unshared() {
        let dir = tempdir().unwrap();
        let store = DocumentStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        let mut copy = shared_doc("d", &["mallory"]);
        copy["ownerId"] = serde_json::json!("mallory");
        copy["ownerName"] = serde_json::json!("Mallory");
        let outcome = store.save_client_document(&ws, copy, None, None, member("bob")).unwrap();
        assert!(matches!(outcome, SaveOutcome::Created { .. }), "{outcome:?}");
        let created = store.get_document(&ws, &DocId::from_http_path("d".to_string()).unwrap()).unwrap();
        assert_eq!(created["ownerId"], "bob");
        assert!(created.get("ownerName").is_none(), "not another's name: {}", created["ownerName"]);
        assert!(created.get("sharedWith").is_none(), "unshared: {}", created["sharedWith"]);

        // One naming its caller as owner keeps the caller's name, as moving a
        // local document into a workspace does.
        let mut own = shared_doc("e", &["mallory"]);
        own["ownerId"] = serde_json::json!("bob");
        own["ownerName"] = serde_json::json!("Bob");
        store.save_client_document(&ws, own, None, None, member("bob")).unwrap();
        let created = store.get_document(&ws, &DocId::from_http_path("e".to_string()).unwrap()).unwrap();
        assert_eq!(created["ownerName"], "Bob");
        assert!(created.get("sharedWith").is_none(), "unshared: {}", created["sharedWith"]);
    }

    /// The sharing routes' check is made holding the document. Of two changes
    /// sent together by the owner, a transfer first, the second waits for it
    /// and is refused: its caller is no longer the owner. Asked before the
    /// hold, both went through.
    #[test]
    fn a_change_of_access_is_checked_holding_the_document() {
        use super::super::permissions::Principal;
        const ALICE: Principal<'static> =
            Principal::User { user_id: "alice", workspace_role: crate::auth::WorkspaceRole::Member };
        type Second = Box<dyn FnOnce(&DocumentStore, &WorkspaceId, &DocId) -> Result<(), AccessError> + Send>;
        let cases: Vec<(&str, Second)> = vec![
            ("a second transfer", Box::new(|store, ws, doc_id| {
                store.transfer_ownership_as(ws, doc_id, "carol", "Carol", "alice", &ALICE, true)
            })),
            ("a change of shares", Box::new(|store, ws, doc_id| {
                store.update_document_shares_as(ws, doc_id, &[entry("mallory", "edit")], &ALICE, true)
            })),
        ];
        for (case, second) in cases {
            let dir = tempdir().unwrap();
            let store = Arc::new(DocumentStore::new(dir.path().to_path_buf()));
            let ws = WorkspaceId::single_tenant();
            let doc_id = DocId::from_http_path("d".to_string()).unwrap();
            let mut body = shared_doc("d", &[]);
            body["ownerId"] = serde_json::json!("alice");
            store.save_document(&ws, body).unwrap();
            let (second_ws, second_id) = (ws.clone(), doc_id.clone());
            while_it_writes(
                &store,
                move |store| {
                    let refused = second(store, &second_ws, &second_id);
                    assert!(matches!(refused, Err(AccessError::Refused(_))), "{case}: {refused:?}");
                },
                |store| store.transfer_ownership_as(&ws, &doc_id, "bob", "Bob", "alice", &ALICE, true).unwrap(),
            );
            let stored = store.get_document(&ws, &doc_id).unwrap();
            assert_eq!(stored["ownerId"], "bob", "{case}");
            assert!(!grantees(&stored["sharedWith"]).contains(&"mallory".to_string()), "{case}: {}", stored["sharedWith"]);
        }
    }

    /// The collection route writes the body it read, and any editor may use
    /// it: one read before a share was revoked put the reader back.
    #[test]
    fn a_collection_change_keeps_a_share_revoked_meanwhile() {
        let dir = tempdir().unwrap();
        let store = DocumentStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("d".to_string()).unwrap();
        store.save_document(&ws, shared_doc("d", &["reader"])).unwrap();
        let (revoke_ws, revoke_id) = (ws.clone(), doc_id.clone());
        *store.window_hook.lock().unwrap() = Some(Arc::new(move |store: &DocumentStore, point: &str| {
            if point == "after-collection-read" {
                store.update_document_shares(&revoke_ws, &revoke_id, &[]).unwrap();
            }
        }));
        store.update_document_collection(&ws, &doc_id, Some("c1")).unwrap();
        *store.window_hook.lock().unwrap() = None;
        let body = store.get_document(&ws, &doc_id).unwrap();
        assert_eq!(body["collectionId"], "c1");
        assert!(grantees(&body["sharedWith"]).is_empty(), "the reader stays revoked: {}", body["sharedWith"]);
        assert!(listed_grantees(&store, &ws, &doc_id).is_empty());
    }

    /// What a write keeps is the stored body's owner and shares. After a
    /// change of access cut short before its index entry (DSK-313), the index
    /// still names the reader: keeping its list would put the reader back.
    #[test]
    fn a_write_keeps_the_shares_the_stored_body_has() {
        let dir = tempdir().unwrap();
        let store = DocumentStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("d".to_string()).unwrap();
        store.save_document(&ws, shared_doc("d", &["reader"])).unwrap();
        // The revoke reached the body, and the relay stopped before the index.
        let path = store.doc_path(&ws, &doc_id);
        let mut body: serde_json::Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        body["sharedWith"] = serde_json::json!([]);
        std::fs::write(&path, serde_json::to_vec(&body).unwrap()).unwrap();
        assert_eq!(listed_grantees(&store, &ws, &doc_id), ["reader"], "the index is behind");

        // A client saves the copy it had.
        let mut copy = shared_doc("d", &["reader"]);
        copy["name"] = serde_json::json!("Renamed");
        store.save_document(&ws, copy).unwrap();
        let saved = store.get_document(&ws, &doc_id).unwrap();
        assert_eq!(saved["name"], "Renamed");
        assert!(grantees(&saved["sharedWith"]).is_empty(), "the revoke stays: {}", saved["sharedWith"]);
        assert!(listed_grantees(&store, &ws, &doc_id).is_empty(), "and the index catches up");
    }

    /// A stored body that can't be read leaves its index entry, which
    /// permission checks go by: a write keeps the owner and shares listed.
    #[test]
    fn a_write_over_an_unreadable_body_keeps_the_listed_owner_and_shares() {
        let dir = tempdir().unwrap();
        let store = DocumentStore::new(dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("d".to_string()).unwrap();
        store.save_document(&ws, shared_doc("d", &["reader"])).unwrap();
        std::fs::write(store.doc_path(&ws, &doc_id), b"{ not json").unwrap();

        let mut body = shared_doc("d", &["mallory"]);
        body["ownerId"] = serde_json::json!("mallory");
        body["ownerName"] = serde_json::json!("Mallory");
        store.save_document(&ws, body).unwrap();
        let saved = store.get_document(&ws, &doc_id).unwrap();
        assert_eq!(saved["ownerId"], "o");
        assert_eq!(saved["ownerName"], "Owner");
        assert_eq!(grantees(&saved["sharedWith"]), ["reader"]);
        assert_eq!(listed_grantees(&store, &ws, &doc_id), ["reader"]);
    }
}
