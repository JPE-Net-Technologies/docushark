//! WebSocket server module for Protected Local mode
//!
//! This module provides the WebSocket server that enables real-time collaboration
//! between clients in Protected Local mode. The host runs this server, and clients
//! connect to it to synchronize document changes via CRDT.
//!
//! ## Network Access Modes
//! - `localhost`: Only accepts connections from the same machine (127.0.0.1)
//! - `lan`: Accepts connections from the local network (0.0.0.0)
//!
//! ## Security Considerations
//! - LAN mode exposes the server to all devices on the local network
//! - Authentication is required for all connections
//! - Consider firewall rules for additional protection

mod blob_backend;
pub mod blobs;
pub(crate) mod chunk;
pub mod closure;
mod cold_start;
pub mod documents;
pub mod permissions;
pub mod protocol;
pub mod publish;
pub mod style_profiles;

use axum::{
    body::Body,
    extract::{
        ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade},
        Path, Query, State,
    },
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, head, post},
    Router,
};
use futures_util::{SinkExt, StreamExt};
use std::collections::{HashMap, HashSet};
use std::net::IpAddr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU16, AtomicU64, Ordering};
use std::sync::Arc;
use tokio::sync::{broadcast, mpsc, RwLock};
use tower_http::cors::{Any, CorsLayer};

use blobs::{BlobStore, SaveBlobError};
use documents::{CaptureOutcome, DocumentMetadata, DocumentStore, MirrorOp, Restorer, StorageUnreadable, WorkspaceUnavailable};
use governor::{
    clock::MonotonicClock, middleware::NoOpMiddleware, state::keyed::DefaultKeyedStateStore,
    Quota, RateLimiter,
};
use std::num::NonZeroU32;
use protocol::*;
use crate::auth::{AuthError, OidcAuthState, OidcClaims, WorkspaceRole};
use crate::server::permissions::Principal;
use crate::config::{BlobOrphanScan, StorageConfig, SyncConfig, TenancyConfig, TenancyMode};
use crate::sync::{
    prose_count_in_binary, shape_ids_in_json, suspicious_prose_zeroing, suspicious_zeroing, total_shape_count,
    FRESH_SHAPE_WINDOW,
    version_point_due,
    DocHandle, DocRegistry, SweepBackoff,
};
pub(crate) use blob_backend::S3Backend;

/// Per-workspace token-bucket limiter shared between WS sync handlers
/// and MCP write tools. Phase 21.3.
///
/// DSK-210: it runs on `MonotonicClock` (`std::time::Instant`), not governor's
/// default `QuantaClock`. Quanta reads the raw TSC, which some hosts reset to
/// zero on resume from suspend; the limiter's clock then falls back, and every
/// workspace written before the suspend is refused all writes until the new
/// uptime catches up. The OS monotonic clock never goes backwards.
pub type WorkspaceWriteLimiter = RateLimiter<
    WorkspaceId,
    DefaultKeyedStateStore<WorkspaceId>,
    MonotonicClock,
    NoOpMiddleware<std::time::Instant>,
>;

/// Build the S3/R2 byte store from `[storage]` config. Returns `None` for the
/// filesystem backend; logs and returns `None` if `backend = "s3"` but the
/// `[storage.s3]` block is missing or incomplete (the relay then runs without
/// a usable blob byte store rather than refusing to boot).
fn build_s3_backend(storage: &StorageConfig) -> Option<Arc<S3Backend>> {
    if storage.backend != "s3" {
        return None;
    }
    match &storage.s3 {
        Some(cfg) if cfg.is_complete() => {
            Some(Arc::new(S3Backend::new(blob_backend::S3Config {
                endpoint: cfg.endpoint.clone(),
                bucket: cfg.bucket.clone(),
                region: cfg.region.clone(),
                access_key_id: cfg.access_key_id.clone(),
                secret_access_key: cfg.secret_access_key.clone(),
                key_prefix: cfg.key_prefix.clone(),
                put_ttl_secs: cfg.put_ttl_secs,
                get_ttl_secs: cfg.get_ttl_secs,
            })
            .binding_uploads(cfg.bind_uploads)))
        }
        _ => {
            log::error!(
                "storage.backend = \"s3\" but [storage.s3] is missing or incomplete \
                 (need endpoint, bucket, access_key_id, secret_access_key); \
                 blob byte store unavailable"
            );
            None
        }
    }
}

/// What the startup scan for stranded blob files found (DSK-64): logged, and
/// read by `/metrics`.
#[derive(Debug, Clone, Default)]
struct OrphanScanReport {
    /// Workspaces whose objects were listed (object-storage mode).
    workspaces: usize,
    /// Workspaces whose listing failed; their objects weren't judged.
    failed_workspaces: usize,
    stranded_files: usize,
    stranded_bytes: u64,
    /// Stranded files released through the grace (`reclaim` mode only).
    released_files: usize,
}

/// The youngest a file can be for the stranded-file scan to count it (DSK-64):
/// an hour, or the grace when that's longer. A presigned upload's bytes land
/// before its finalize grants them, so a younger file may still be on its way
/// in.
const STRANDED_MIN_AGE_SECS: u64 = 3600;

/// The stranded-file scan's cutoff (Unix ms): it counts only files older.
fn stranded_cutoff_ms(grace_secs: u64) -> u64 {
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    now_ms.saturating_sub(grace_secs.max(STRANDED_MIN_AGE_SECS).saturating_mul(1000))
}

/// A few hashes from `files` for a log line, so an operator can look one up.
fn sample_hashes(files: &[(String, u64)]) -> String {
    let shown: Vec<&str> = files.iter().take(3).map(|(h, _)| h.as_str()).collect();
    let more = files.len().saturating_sub(shown.len());
    if more > 0 {
        format!("{} and {} more", shown.join(", "), more)
    } else {
        shown.join(", ")
    }
}

/// Background worker that DELETEs reclaimed per-workspace objects from R2.
/// `BlobStore`'s GC runs synchronously and enqueues `(workspace, hash)` pairs;
/// this drains them and issues the async `delete_object`. Best-effort: a failed
/// delete is logged and dropped (the bucket lifecycle rule is the backstop), so
/// one bad object can't wedge the queue. Exits when the sink is dropped (server
/// shutdown).
async fn run_blob_delete_worker(
    mut rx: mpsc::UnboundedReceiver<(WorkspaceId, String)>,
    s3: Arc<S3Backend>,
) {
    while let Some((ws, hash)) = rx.recv().await {
        // Nothing is written to storage before the closed workspaces there are
        // read (see `closure`): queued work waits for that.
        s3.writes_may_begin().await;
        if let Err(e) = s3.delete_object(&ws, &hash).await {
            log::warn!("R2 blob delete failed for {}/{}: {}", ws.as_str(), hash, e);
        }
    }
}

/// Background worker that mirrors per-workspace **blob ledgers** to R2 (JP-232).
/// Each bookkeeping change sends the workspace id here; the worker coalesces a
/// burst (drains the backlog into a dedup set — e.g. a startup sweep releasing
/// many ACLs) and PUTs each workspace's current `blob_ledger.json` once,
/// re-reading live state via [`BlobStore::ledger_for_workspace`] at processing
/// time. Best-effort: a failed PUT is logged and dropped — the next change
/// re-enqueues and reconstruct-from-docs is the disaster backstop. Exits when
/// the sink is dropped (server shutdown).
async fn run_blob_ledger_worker(
    mut rx: mpsc::UnboundedReceiver<WorkspaceId>,
    blob_store: Arc<BlobStore>,
    s3: Arc<S3Backend>,
) {
    while let Some(ws) = rx.recv().await {
        // Nothing is written to storage before the closed workspaces there are
        // read (see `closure`): queued work waits for that.
        s3.writes_may_begin().await;
        let mut dirty: HashSet<WorkspaceId> = HashSet::new();
        dirty.insert(ws);
        while let Ok(more) = rx.try_recv() {
            dirty.insert(more);
        }
        for ws in dirty {
            let ledger = blob_store.ledger_for_workspace(&ws);
            let bytes = match serde_json::to_vec(&ledger) {
                Ok(b) => b,
                Err(e) => {
                    log::warn!("blob ledger serialize failed for {}: {}", ws.as_str(), e);
                    continue;
                }
            };
            let key = s3.blob_ledger_key(&ws);
            if let Err(e) = s3.put_object_at(&key, bytes, "application/json").await {
                log::warn!("R2 blob ledger PUT failed for {}: {}", key, e);
            }
        }
    }
}

/// Background worker that mirrors workspace **documents** to R2 (JP-200). The
/// synchronous write paths enqueue a [`MirrorOp`] after each local write; this
/// drains them in FIFO order and performs the async R2 PUT/DELETE, re-reading the
/// local file at processing time (coalesces rapid re-snapshots; bounds memory vs
/// carrying bytes through the channel). Best-effort: a failed transfer is logged
/// and dropped — the next write re-enqueues, and the startup backfill + bucket
/// lifecycle are backstops, so one bad object can't wedge the queue. Exits when
/// the sink is dropped (server shutdown). Work for a workspace closed since it
/// was queued is dropped, not uploaded.
async fn run_doc_mirror_worker(
    mut rx: mpsc::UnboundedReceiver<MirrorOp>,
    doc_store: Arc<DocumentStore>,
    s3: Arc<S3Backend>,
) {
    while let Some(op) = rx.recv().await {
        // Nothing is written to storage before the closed workspaces there are
        // read (see `closure`): queued work waits for that. A flush isn't
        // held itself.
        if !matches!(op, MirrorOp::Flush(_)) {
            s3.writes_may_begin().await;
        }
        if let Some(ws) = op.workspace().filter(|ws| !doc_store.closures().writable(ws)) {
            log::debug!("mirror op dropped: workspace {} isn't open", ws.as_str());
            continue;
        }
        match op {
            MirrorOp::Put { ws, doc_id, ext } => {
                // JP-231: capture the local generation **before** reading the file
                // so the gen we later confirm can only lag the uploaded content,
                // never lead it (a racing save bumps the gen after this read).
                let gen = if ext == "json" {
                    Some(doc_store.current_local_gen(&ws, &doc_id))
                } else {
                    None
                };
                let Some(bytes) = doc_store.read_doc_object(&ws, &doc_id, ext) else {
                    // File gone before we got here (a Put-then-Delete race) — skip;
                    // the trailing Delete reconciles R2.
                    continue;
                };
                let content_type = if ext == "json" {
                    "application/json"
                } else {
                    "application/octet-stream"
                };
                let key = s3.doc_object_key(&ws, &doc_id, ext);
                match s3.put_object_at(&key, bytes, content_type).await {
                    Ok(()) => {
                        // JP-231: json content now confirmed durable in R2 — record
                        // the generation so eviction may reclaim it once it's cold.
                        if let Some(g) = gen {
                            doc_store.set_mirrored_gen(&ws, &doc_id, g);
                        }
                    }
                    Err(e) => log::warn!("R2 doc mirror PUT failed for {}: {}", key, e),
                }
            }
            MirrorOp::PutIndex { ws } => {
                let Some(bytes) = doc_store.read_workspace_index_bytes(&ws) else {
                    continue;
                };
                let key = s3.workspace_index_key(&ws);
                if let Err(e) = s3.put_object_at(&key, bytes, "application/json").await {
                    log::warn!("R2 index mirror PUT failed for {}: {}", key, e);
                }
            }
            MirrorOp::PutCollections { ws } => {
                let Some(bytes) = doc_store.read_workspace_collections_bytes(&ws) else {
                    continue;
                };
                let key = s3.workspace_collections_key(&ws);
                if let Err(e) = s3.put_object_at(&key, bytes, "application/json").await {
                    log::warn!("R2 collections mirror PUT failed for {}: {}", key, e);
                }
            }
            MirrorOp::PutStyleProfiles { ws } => {
                let Some(bytes) = doc_store.read_workspace_style_profiles_bytes(&ws) else {
                    continue;
                };
                let key = s3.workspace_style_profiles_key(&ws);
                if let Err(e) = s3.put_object_at(&key, bytes, "application/json").await {
                    log::warn!("R2 style-profiles mirror PUT failed for {}: {}", key, e);
                }
            }
            MirrorOp::PutDeleted { ws } => {
                let Some(bytes) = doc_store.read_workspace_deleted_ids_bytes(&ws) else {
                    continue;
                };
                let key = s3.workspace_deleted_ids_key(&ws);
                if let Err(e) = s3.put_object_at(&key, bytes, "application/json").await {
                    log::warn!("R2 deleted-ids mirror PUT failed for {}: {}", key, e);
                }
            }
            MirrorOp::Delete { ws, doc_id } => {
                for ext in ["json", "ydoc"] {
                    let key = s3.doc_object_key(&ws, &doc_id, ext);
                    if let Err(e) = s3.delete_object_at(&key).await {
                        log::warn!("R2 doc mirror DELETE failed for {}: {}", key, e);
                    }
                }
            }
            MirrorOp::SyncSidecar { ws, doc_id } => {
                // DSK-324: whatever is here when it runs, not when it was
                // queued, so a sidecar written meanwhile isn't deleted.
                let key = s3.doc_object_key(&ws, &doc_id, "ydoc");
                match doc_store.read_doc_object(&ws, &doc_id, "ydoc") {
                    Some(bytes) => {
                        if let Err(e) = s3.put_object_at(&key, bytes, "application/octet-stream").await {
                            log::warn!("R2 doc mirror PUT failed for {}: {}", key, e);
                        }
                    }
                    None => {
                        if let Err(e) = s3.delete_object_at(&key).await {
                            log::warn!("R2 doc mirror DELETE failed for {}: {}", key, e);
                        }
                    }
                }
            }
            MirrorOp::Flush(ack) => {
                // FIFO ⇒ every prior op has been processed; release the drainer.
                let _ = ack.send(());
            }
        }
    }
}

/// Build a fresh per-workspace write limiter from numeric limits. A
/// zero burst falls back to 1 (governor requires `NonZeroU32`).
pub fn build_workspace_limiter(
    per_sec: u32,
    burst: u32,
) -> WorkspaceWriteLimiter {
    let per_sec = NonZeroU32::new(per_sec).unwrap_or_else(|| NonZeroU32::new(1).unwrap());
    let burst = NonZeroU32::new(burst).unwrap_or(per_sec);
    let quota = Quota::per_second(per_sec).allow_burst(burst);
    RateLimiter::dashmap_with_clock(quota, MonotonicClock::default())
}

/// Network access mode for the server
#[derive(Clone, Copy, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
pub enum NetworkMode {
    /// Only accept connections from localhost (127.0.0.1)
    #[serde(rename = "localhost")]
    Localhost,
    /// Accept connections from any interface (0.0.0.0) - enables LAN access
    #[serde(rename = "lan")]
    Lan,
}

impl Default for NetworkMode {
    fn default() -> Self {
        NetworkMode::Lan // Default to LAN for collaboration
    }
}

/// Server status information
#[derive(Clone, serde::Serialize)]
pub struct ServerStatus {
    pub running: bool,
    pub port: u16,
    pub connected_clients: usize,
    /// Primary address (localhost or first LAN IP)
    pub address: String,
    /// All available addresses to connect to
    pub addresses: Vec<String>,
    /// Current network mode
    pub network_mode: NetworkMode,
    /// Maximum allowed connections (0 = unlimited)
    pub max_connections: u16,
}

/// Server configuration
#[derive(Clone, serde::Serialize, serde::Deserialize)]
pub struct ServerConfig {
    /// Network access mode
    pub network_mode: NetworkMode,
    /// Maximum connections allowed (0 = unlimited)
    pub max_connections: u16,
    /// Port to listen on
    pub port: u16,
}

impl Default for ServerConfig {
    fn default() -> Self {
        Self {
            network_mode: NetworkMode::Lan,
            max_connections: 10,
            port: 9876,
        }
    }
}

/// Get local IP addresses for LAN access
pub fn get_local_ips() -> Vec<IpAddr> {
    let mut ips = Vec::new();

    if let Ok(interfaces) = local_ip_address::list_afinet_netifas() {
        for (_, ip) in interfaces {
            if let IpAddr::V4(ipv4) = ip {
                if ipv4.is_private() && !ipv4.is_loopback() {
                    ips.push(ip);
                }
            }
        }
    }

    ips
}

/// Per-client connection state
#[derive(Debug)]
struct ClientState {
    /// Server-assigned client ID. Retained for diagnostics + Debug
    /// printing; not read directly post-Slice E.3 (the dead handlers
    /// that used it moved to REST).
    #[allow(dead_code)]
    id: u64,
    user_id: Option<String>,
    username: Option<String>,
    /// JP-457: the typed workspace role, not a stringified one. Three
    /// different spellings used to reach the permissions layer; carrying the
    /// enum makes that class of drift unrepresentable.
    role: Option<WorkspaceRole>,
    current_doc_id: Option<DocId>,
    /// Workspace the client is authenticated against. Phase 21.1
    /// plumbs this through every storage / sync call; Phase 21.5 will
    /// derive it from the JWT `wsp[].id` claim instead of the
    /// single-tenant constant. Not read by storage today (single-tenant
    /// layout), but the field is in place so 21.5 / 21.4 fuzz can
    /// observe it.
    #[allow(dead_code)]
    current_workspace_id: WorkspaceId,
    authenticated: bool,
    /// AU-3 (JP-300): the authenticating token's `jti` + `exp`, captured so a
    /// live session can be periodically rechecked against the revocation set and
    /// expiry — token validation otherwise runs only at connect, leaving a
    /// revoked/expired holder editing on an open socket. `None` until AUTH.
    jti: Option<String>,
    token_exp: Option<u64>,
    tx: mpsc::Sender<Vec<u8>>,
    /// JP-309: per-connection reassembly buffer for chunked SYNC frames.
    reassembly: chunk::ChunkReassembler,
}

/// Where a broadcast should land. Replaces the pre-21.4-B
/// `Option<DocId>` routing key, which silently merged tenants in
/// shared mode (two workspaces with the same doc id received each
/// other's sync/awareness frames).
#[derive(Clone, Debug)]
enum BroadcastTarget {
    /// Per-doc broadcast (sync / awareness). Delivered to clients whose
    /// `current_workspace_id` AND `current_doc_id` both match.
    Doc(WorkspaceId, DocId),
    /// All authenticated clients in one workspace. Not for DOC_EVENT, which
    /// goes to `WorkspaceDocReaders`. (Pre-21.4-B, DOC_EVENT used
    /// `broadcast_to_all`, which leaked DocumentMetadata across tenants.)
    #[allow(dead_code)]
    Workspace(WorkspaceId),
    /// Clients in one workspace who may READ a specific document (JP-457).
    ///
    /// `DocEvent` carries the document's name, owner and full share list, so a
    /// plain workspace broadcast hands every member the title of a document
    /// they have no access to — the listing filters it out, and then the event
    /// puts it straight back. Titles alone are exposure. This target applies
    /// the same read rule the listing and the REST read path apply.
    WorkspaceDocReaders(WorkspaceId, DocId),
    /// Clients in one workspace who could read a document that no longer
    /// exists (DSK-269): its Deleted event. The store has dropped the
    /// document's metadata by then, so `WorkspaceDocReaders` would find no
    /// reader at all; this carries the metadata from before the delete and
    /// applies the same read rule to it.
    FormerDocReaders(WorkspaceId, Arc<DocumentMetadata>),
    /// Every authenticated client regardless of workspace. No live
    /// caller today; reserved for future admin / system events.
    #[allow(dead_code)]
    Global,
}

/// Broadcast message with routing info
#[derive(Clone)]
struct BroadcastMessage {
    /// Routing target. See `BroadcastTarget`.
    target: BroadcastTarget,
    /// Exclude this client from receiving
    exclude_client: Option<u64>,
    /// Message data
    data: Vec<u8>,
}

/// Tenancy-check failure. Surfaced opaquely on the wire (no
/// disambiguation between mode + workspace).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TenancyError {
    Mismatch,
}

/// Per-workspace connection-cap failure.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum WorkspaceLimitError {
    /// The workspace's connection limit (editors + viewers) is reached. Guards
    /// pure-viewer flooding.
    CapExceeded,
    /// As many people are editing as the workspace's editor limit (JP-81)
    /// allows, and this would be another. Viewers are never rejected on this
    /// axis.
    EditorCapExceeded,
}

/// One workspace's live connections, split by whether the connection can
/// write. **Editor** connections (workspace role owner/member) drive CRDT
/// merge + broadcast-fanout cost; **viewer** connections (read-only, e.g.
/// share-token) only receive the broadcast stream. Editors are kept by person,
/// because the editor limit counts people: another tab or device of somebody
/// who is editing already takes no place.
#[derive(Debug, Default)]
struct WorkspaceConnections {
    /// Editor connections by user (the token's `sub`), at least one each.
    editors: HashMap<String, u32>,
    viewers: u32,
}

impl WorkspaceConnections {
    fn counts(&self) -> WorkspaceConnCounts {
        WorkspaceConnCounts {
            people_editing: self.editors.len() as u32,
            editors: self.editors.values().sum(),
            viewers: self.viewers,
        }
    }
}

/// How many are connected to a workspace. A raw observability signal: the
/// relay exposes the counts, and any quota interpretation is the control
/// plane's concern.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct WorkspaceConnCounts {
    /// People with an editor connection, each once: what the editor limit counts.
    pub people_editing: u32,
    /// Editor connections, which one person can have several of.
    pub editors: u32,
    pub viewers: u32,
}

impl WorkspaceConnCounts {
    /// What the connection limit counts.
    pub fn total(&self) -> u32 {
        self.editors.saturating_add(self.viewers)
    }
}

/// Effective per-workspace limits after applying the claim-else-config
/// fallback (JP-81). `None` means **unlimited** — either nothing was
/// minted on the claim and the config fallback is `0`, or the resolved
/// value is `0`. Built by [`ServerState::resolve_limits`].
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct EffectiveLimits {
    pub quota_bytes: Option<u64>,
    /// Cap on the people editing at once.
    pub editor_limit: Option<u32>,
    /// Cap on live connections, editors and viewers together. Never below
    /// `editor_limit`.
    pub connection_limit: Option<u32>,
    /// Per-document serialized-JSON size ceiling (JP-443).
    pub max_doc_bytes: Option<u64>,
}

/// The shares of one workspace's single storage meter. Built by
/// [`ServerState::workspace_storage_split`] and consumed by both the usage
/// endpoint and the blob-grant gate, so the number a user is shown and the
/// number they are gated on come from the same place.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct StorageSplit {
    /// Blob bytes, full-size-per-grant.
    pub blob_bytes: u64,
    /// Document JSON bytes, including published projection artifacts.
    pub doc_bytes: u64,
    /// Labeled configuration — the workspace's style-profile registry.
    pub config_bytes: u64,
}

impl StorageSplit {
    /// Everything the workspace is using.
    pub fn total(&self) -> u64 {
        self.blob_bytes
            .saturating_add(self.doc_bytes)
            .saturating_add(self.config_bytes)
    }

    /// Everything except blobs — the amount pre-charged against a new blob
    /// grant so the grant path can keep its blob-only ledger.
    pub fn non_blob_bytes(&self) -> u64 {
        self.doc_bytes.saturating_add(self.config_bytes)
    }
}

/// Shared state for the WebSocket server
pub struct ServerState {
    /// Broadcast channel for sending messages
    broadcast_tx: broadcast::Sender<BroadcastMessage>,
    /// Count of connected clients
    client_count: AtomicU16,
    /// Next client ID
    next_client_id: AtomicU64,
    /// Connected clients
    clients: RwLock<HashMap<u64, ClientState>>,
    /// Document store
    doc_store: Arc<DocumentStore>,
    /// Blob store for embedded files
    blob_store: Arc<BlobStore>,
    /// S3/R2 byte store, present only when `[storage] backend = "s3"`. Holds
    /// the presign / HEAD / DELETE surface the blob handlers use for direct
    /// client transfer; `None` for the filesystem backend.
    s3: Option<Arc<S3Backend>>,
    /// JP-200 document-mirror sink — the sender end of the channel drained by
    /// `run_doc_mirror_worker`. `Some` when the s3 backend is active. Shared
    /// (cloned) into the MCP server's separate `DocumentStore` and used by the
    /// graceful-shutdown drain.
    doc_mirror_tx: Option<mpsc::UnboundedSender<MirrorOp>>,
    /// OIDC validator + JWKS cache + revocation set. JP-77 — the relay
    /// no longer issues tokens, only validates them against an external
    /// issuer's JWKS.
    auth: OidcAuthState,
    /// Shared bearer secret authenticating
    /// `POST /api/v1/internal/revoke` from the control plane. `None`
    /// disables push (polling fallback still works).
    revocation_push_bearer: Option<String>,
    /// Region this relay pod runs in. Used to enforce `wsp[].region`
    /// matching on inbound tokens. Defaults to the legacy
    /// single-tenant region when unconfigured.
    relay_region: String,
    /// Tenancy mode + per-workspace limits. Phase 21.3 + 21.5.
    tenancy: TenancyConfig,
    /// Each workspace's authenticated WS connections. Enforces its editor and
    /// connection limits and exposes the editor/viewer breakdown as a metering
    /// signal.
    workspace_connections: RwLock<HashMap<WorkspaceId, WorkspaceConnections>>,
    /// Per-workspace token-bucket limiter for writes. Shared with the
    /// MCP server so a tenant's CRDT frames and MCP write tools draw
    /// from the same bucket. Phase 21.3.
    write_limiter: Arc<WorkspaceWriteLimiter>,
    /// Authoritative server-side Y.Doc per active document (JP-34). Hydrated
    /// on `JOIN_DOC`, fed by inbound SYNC frames, evicted when the last client
    /// on a doc disconnects.
    sync_registry: Arc<DocRegistry>,
    /// Process-wide counter of caught handler panics. Shared with the
    /// MCP server so both subsystems' panics surface at the same
    /// `/metrics` counter. Phase 21.2.
    panic_count: Arc<AtomicU64>,
    /// Pod-wide count of write-limiter rejections (CRDT + MCP). Shared
    /// `Arc` with the MCP server and `WebSocketServer`. Read by
    /// `/metrics`; the metering observability signal for the internal
    /// save/write fair-use throttle.
    rate_limit_rejections: Arc<AtomicU64>,
    /// DSK-232: per-workspace bucket for state requests (SyncStep1), which the
    /// authoritative Y.Doc answers with up to the whole document. Sized by the
    /// read quota (`reads_per_sec` / `reads_burst`, `0` = unlimited), but apart
    /// from MCP's read bucket, so neither surface can starve the other.
    state_request_limiter: Option<WorkspaceWriteLimiter>,
    /// DSK-232: state requests refused by that bucket or by a connection's
    /// backlog. Read by `/metrics`.
    state_request_rejections: AtomicU64,
    /// Sync messages refused because they don't fit the document, and those
    /// that built on changes the relay didn't have. An editor sends none of the
    /// first, and few of the second. Read by `/metrics`.
    sync_refused: AtomicU64,
    sync_incomplete: AtomicU64,
    /// DSK-232: how long a connection may stay unauthenticated, and how long a
    /// frame may take to reach a client.
    client_deadlines: ClientDeadlines,
    /// DSK-73: how long a stopping relay gives its connections and its flush.
    shutdown_timing: ShutdownTiming,
    /// How long a close waits for the writes to the workspace's objects that
    /// were already under way before it answers "try again" (see `closure`).
    close_wait: std::time::Duration,
    /// DSK-73: set once the relay starts stopping. Every connection watches it,
    /// asks its client to close, and new ones are turned away.
    draining: tokio::sync::watch::Sender<bool>,
    /// Snapshot of `config.observability.metering_debug_log`. When true,
    /// `/metrics` also logs the per-workspace metering breakdown.
    metering_debug_log: bool,
    /// Snapshot of `config.sync.binary_persistence` (JP-108). When true, the
    /// relay writes a binary `Y.Doc` sidecar on snapshot and hydrates from it
    /// (preserving CRDT identity + prose); when false it uses pure-JSON.
    binary_persistence: bool,
    /// Snapshot of `config.sync.poison_guard` (JP-180). Gates the
    /// binary-vs-JSON hydrate sanity check + self-heal and the N→0 persist
    /// backup so a single bad client can't permanently zero a document.
    poison_guard: bool,
    /// Snapshot of `config.sync.version_interval_secs` (JP-185). Minimum
    /// spacing between automatic recovery-point captures while a document
    /// keeps receiving edits. `0` disables periodic capture (session-end and
    /// poison-guard captures still run).
    version_interval_secs: u64,
    /// Total recovery points captured this process (periodic + session-end +
    /// poison guard). Read by `/metrics` as `relay_version_points_total`.
    version_points: AtomicU64,
    /// Snapshots the poison guard reported as emptying a document of shapes
    /// older than [`FRESH_SHAPE_WINDOW`], or of prose (DSK-306). Read by
    /// `/metrics` as `relay_snapshot_zeroing_reports_total`.
    snapshot_zeroing_reports: AtomicU64,
    /// Snapshots that emptied a document of shapes all first seen in the last
    /// few minutes (a drawing undone): backed up, not reported (DSK-306). A
    /// client fault that empties young documents shows here. Read by
    /// `/metrics` as `relay_snapshot_quiet_wipes_total`.
    snapshot_quiet_wipes: AtomicU64,
    /// Restores running now, by workspace and document id (DSK-270): a second
    /// restore of a document while one runs is refused.
    restores_in_flight: std::sync::Mutex<HashSet<(String, String)>>,
    /// Recent restore results by workspace, document id and version id
    /// (DSK-270), so a retried restore returns the first result rather than
    /// making a second copy.
    recent_restores: std::sync::Mutex<HashMap<(String, String, String), RecentRestore>>,
    /// Collaborative snapshots persisted past the configured per-document
    /// size ceiling (JP-443) — flushes are never refused, so this counter is
    /// the observability for docs that grew over the cap mid-session. Read by
    /// `/metrics` as `relay_doc_over_cap_snapshots_total`.
    doc_over_cap_snapshots: AtomicU64,
    /// What this process's startup scan for stranded blob files found
    /// (DSK-64); `None` until it finishes. Read by `/metrics`.
    orphan_scan: std::sync::Mutex<Option<OrphanScanReport>>,
    /// Snapshot of `config.permissions.enforce_private_docs` (JP-370). When
    /// true, the document listing and the WS join are gated by the document's
    /// owner/share set; when false (default) access is workspace-scoped only.
    enforce_private_docs: bool,
    /// DEBUG-only trigger: when set, any WS handler that observes a
    /// client with this workspace id will panic on entry. Compiled out
    /// of release builds. Phase 21.2.
    #[cfg(debug_assertions)]
    panic_tenant_trigger: Option<WorkspaceId>,
    /// Tests only (DSK-311): called at named points inside a snapshot and a
    /// restore ([`Self::at_window`]), so a test can land a client's edit in
    /// the window a point names.
    #[cfg(test)]
    window_hook: std::sync::Mutex<Option<WindowHook>>,
    /// Tests only: told when a join is about to take the client map to join,
    /// where it checks read access, so a test can change access while the
    /// join waits for the map.
    #[cfg(test)]
    join_takes_clients: tokio::sync::Notify,
    /// Brings workspaces back from object storage (DSK-314). `None` on the
    /// filesystem backend, where the volume is all there is.
    cold_start: Option<cold_start::ColdStart>,
    /// RB-1b (JP-299): bounds concurrent in-memory blob uploads across the proxy
    /// (`POST /api/blobs/:hash`) and URL-ingest paths. Both buffer up to
    /// `max_blob_bytes`, so the permit count (`max_concurrent_blob_uploads`)
    /// caps worst-case upload RAM — a burst of large uploads can't OOM a shared
    /// pod (cross-tenant availability).
    blob_upload_gate: Arc<tokio::sync::Semaphore>,
    /// RB-3 (JP-298): shared HTTP client for the URL blob-ingest endpoint, built
    /// once at startup instead of per request so the connection pool / keep-alive
    /// is reused. Carries the same SSRF redirect policy as before — the host
    /// allowlist (`tenancy.limits.blob_ingest_allowed_hosts`) is process-global
    /// config, so a startup-built policy is equivalent to the old per-request one.
    /// A `reqwest::Client` clone is a cheap `Arc` bump sharing the pool.
    ingest_http_client: reqwest::Client,
}

/// How long a restore's result answers a retry of it (DSK-270): a retry is a
/// dropped connection or a double click, seconds later (DSK-311 shortened it
/// from ten minutes).
const RECENT_RESTORE_TTL: std::time::Duration = std::time::Duration::from_secs(60);

/// A finished restore, kept so a retry returns the same result (DSK-270).
struct RecentRestore {
    at: std::time::Instant,
    user: String,
    body: serde_json::Value,
    /// The live document's state vector after the restore, when it was open
    /// (DSK-311): once it moves on, the remembered result no longer describes
    /// the document, and restoring the version again restores it.
    state_vector: Option<yrs::StateVector>,
    /// The stored body's version after the restore (DSK-311): a write made
    /// while the document is closed (an agent, a REST save) moves it on, and
    /// the state vector can't see that.
    server_version: Option<u64>,
}

/// A test's hook at the named points of [`ServerState::at_window`] (DSK-311).
/// Shared, as threads at two points can be in it at once.
#[cfg(test)]
type WindowHook = Arc<dyn Fn(&str, &DocHandle) + Send + Sync>;

/// How many times closing a document flushes it while edits keep landing on it
/// between the flush and the close, before it is left open for the sweeper to
/// save ([`ServerState::close_if_unused`]).
const CLOSE_FLUSHES: usize = 3;

/// A snapshot's hold on its document: one snapshot of a document at a time,
/// from taking its dirty flag to the last write (DSK-311). A snapshot that
/// panics having taken the flag puts it back as it unwinds, before the hold
/// lets go, so a flush waiting for the hold (a leave's, a restore's, the
/// shutdown's) finds the document dirty and saves it. Put back once the hold
/// had let go, the flag could be found taken by such a flush, which then
/// saved nothing, and a leave evicted the document with its edits.
struct SnapshotHold<'a> {
    handle: &'a DocHandle,
    /// Whether this snapshot took the dirty flag: only then does its panic
    /// put the flag back. Put back on any panic, it marked a clean document
    /// dirty.
    took_flag: bool,
    _lock: std::sync::MutexGuard<'a, ()>,
}

impl<'a> SnapshotHold<'a> {
    /// Hold the document for a snapshot, waiting for one under way.
    fn take(state: &ServerState, handle: &'a DocHandle) -> Self {
        let lock = handle.try_snapshot_guard().unwrap_or_else(|| {
            state.at_window("snapshot-wait", handle);
            handle.snapshot_guard()
        });
        Self { handle, took_flag: false, _lock: lock }
    }

    /// Take the document's dirty flag ([`DocHandle::take_dirty`]): whether
    /// it was set. A panic from then on puts it back.
    fn take_dirty(&mut self) -> bool {
        self.took_flag = self.handle.take_dirty();
        self.took_flag
    }
}

impl Drop for SnapshotHold<'_> {
    /// Runs before the fields drop, so with the lock still held. Nothing here
    /// may panic: a panic while unwinding aborts the process.
    fn drop(&mut self) {
        if self.took_flag && std::thread::panicking() {
            self.handle.mark_dirty();
        }
    }
}

/// The test point "snapshot-let-go", which a snapshot passes once it has let
/// go of its document, panicking or not: a test holds the thread there, with
/// the document free for another flush.
#[cfg(test)]
struct LetGo<'a> {
    state: &'a ServerState,
    handle: &'a DocHandle,
}

#[cfg(test)]
impl Drop for LetGo<'_> {
    /// Passed while unwinding too, so a hook must not panic here.
    fn drop(&mut self) {
        self.state.at_window("snapshot-let-go", self.handle);
    }
}

/// What the empty-page guard measures writing pages against (DSK-311).
#[derive(Clone, Copy)]
enum ProseBaseline {
    /// The sidecar on disk: the state last saved.
    Sidecar,
    /// The writing pages holding text right after a restore's overlay.
    Restored(usize),
}

/// A running restore of one document (DSK-270). While it lives, another
/// restore of that document is refused; dropping it frees the document.
pub(crate) struct RestoreSlot {
    state: Arc<ServerState>,
    key: (String, String),
}

impl Drop for RestoreSlot {
    fn drop(&mut self) {
        if let Ok(mut running) = self.state.restores_in_flight.lock() {
            running.remove(&self.key);
        }
    }
}

impl Restorer for ServerState {
    fn restore<'a>(
        &'a self,
        ws: &'a WorkspaceId,
        doc_id: Option<&'a DocId>,
    ) -> futures_util::future::BoxFuture<'a, Result<(), WorkspaceUnavailable>> {
        Box::pin(async move {
            match doc_id {
                Some(doc_id) => self.ensure_doc_local(ws, doc_id).await.map(|_| ()),
                None => self.ensure_workspace_restored(ws).await,
            }
        })
    }

    fn closed<'a>(&'a self, ws: &'a WorkspaceId) -> futures_util::future::BoxFuture<'a, bool> {
        Box::pin(self.known_closed(ws))
    }
}

impl ServerState {
    #[allow(clippy::too_many_arguments)]
    fn new(
        app_data_dir: PathBuf,
        storage: StorageConfig,
        auth: OidcAuthState,
        revocation_push_bearer: Option<String>,
        relay_region: String,
        tenancy: TenancyConfig,
        write_limiter: Arc<WorkspaceWriteLimiter>,
        panic_count: Arc<AtomicU64>,
        rate_limit_rejections: Arc<AtomicU64>,
        metering_debug_log: bool,
        binary_persistence: bool,
        poison_guard: bool,
        version_interval_secs: u64,
        version_ring: usize,
        enforce_private_docs: bool,
        #[cfg(debug_assertions)] panic_tenant_trigger: Option<WorkspaceId>,
    ) -> Self {
        let (broadcast_tx, _) = broadcast::channel(100);
        let state_request_limiter = (tenancy.limits.reads_per_sec > 0).then(|| {
            build_workspace_limiter(tenancy.limits.reads_per_sec, tenancy.limits.reads_burst)
        });
        let s3 = build_s3_backend(&storage);
        let blob_store = {
            // JP-127: defer orphaned-blob reclaim by the configured grace so a
            // transient reference-drop can be corrected without losing bytes.
            let mut bs = BlobStore::new(app_data_dir.clone());
            bs.set_gc_grace_secs(tenancy.limits.blob_gc_grace_secs);
            // s3 mode: install the per-workspace object-delete (JP-127) and
            // ledger-mirror (JP-232) sinks *before* sharing the store, then spawn
            // their workers against the shared Arc — the ledger worker re-reads
            // live state through a store handle, so the Arc must exist first.
            let channels = if s3.is_some() {
                let (del_tx, del_rx) = mpsc::unbounded_channel();
                let (led_tx, led_rx) = mpsc::unbounded_channel();
                bs.set_object_delete_sink(del_tx);
                bs.set_ledger_mirror_sink(led_tx);
                Some((del_rx, led_rx))
            } else {
                None
            };
            let bs = Arc::new(bs);
            if let (Some(s3), Some((del_rx, led_rx))) = (s3.as_ref(), channels) {
                let s3d = s3.clone();
                tokio::spawn(async move { run_blob_delete_worker(del_rx, s3d).await });
                let s3l = s3.clone();
                let bsl = bs.clone();
                tokio::spawn(async move { run_blob_ledger_worker(led_rx, bsl, s3l).await });
            }
            bs
        };
        // JP-200: build the document store, wiring the R2 mirror sink + a
        // background worker when the s3 backend is active. The sender is also
        // stored on `ServerState` so it can be shared into the MCP store and used
        // by the shutdown drain. Filesystem backend → no sink (volume-only).
        let sync_registry = Arc::new(DocRegistry::new());
        let (doc_store, doc_mirror_tx) = {
            let mut ds = DocumentStore::new(app_data_dir);
            // JP-185: recovery-ring depth, set pre-`Arc` like the mirror sink.
            // The MCP server shares this store, so one call covers both.
            ds.set_recovery_ring(version_ring);
            // DSK-271: the blob store hears every change to a version ring, so
            // it keeps the images and files a kept version refers to.
            ds.set_version_observer(blob_store.clone());
            // A delete closes the deleted document's live state, holding its
            // save lock, whichever surface deletes it.
            ds.set_live_documents(sync_registry.clone());
            match &s3 {
                Some(s3) => {
                    // Nothing more of a closed workspace is written to storage,
                    // whichever path asks (see `closure`).
                    s3.gate_writes(ds.closures().clone());
                    let (tx, rx) = mpsc::unbounded_channel::<MirrorOp>();
                    ds.set_mirror_sink(tx.clone());
                    let ds = Arc::new(ds);
                    let worker_store = ds.clone();
                    let worker_s3 = s3.clone();
                    tokio::spawn(async move {
                        run_doc_mirror_worker(rx, worker_store, worker_s3).await
                    });
                    // The pre-existing on-volume corpus is pushed to R2 once the
                    // closures in storage have been read (`read_closures`).
                    (ds, Some(tx))
                }
                None => (Arc::new(ds), None),
            }
        };
        // RB-1b: at least one permit so uploads never deadlock on a 0 config.
        let blob_upload_permits = tenancy.limits.max_concurrent_blob_uploads.max(1);
        // RB-3: build the URL-ingest HTTP client once. The redirect policy
        // re-validates every hop against the ingest allowlist (the classic
        // open-redirect SSRF escape); the allowlist is process-global config, so
        // snapshotting it here is equivalent to the old per-request build. A
        // build failure is a catastrophic startup condition (TLS backend init) —
        // fail loudly rather than degrade to a per-request 500.
        let ingest_allow = tenancy.limits.blob_ingest_allowed_hosts.clone();
        let ingest_http_client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::custom(move |attempt| {
                if attempt.previous().len() > 5 {
                    return attempt.error("too many redirects");
                }
                if crate::api::ingest_url_ok(attempt.url(), &ingest_allow) {
                    attempt.follow()
                } else {
                    attempt.stop()
                }
            }))
            .timeout(std::time::Duration::from_secs(30))
            .build()
            .expect("failed to build blob-ingest HTTP client");
        let cold_start = s3
            .as_ref()
            .map(|s3| cold_start::ColdStart::new(doc_store.clone(), blob_store.clone(), s3.clone()));
        Self {
            broadcast_tx,
            client_count: AtomicU16::new(0),
            next_client_id: AtomicU64::new(1),
            clients: RwLock::new(HashMap::new()),
            doc_store,
            blob_store,
            s3,
            doc_mirror_tx,
            auth,
            revocation_push_bearer,
            relay_region,
            tenancy,
            workspace_connections: RwLock::new(HashMap::new()),
            write_limiter,
            sync_registry,
            panic_count,
            rate_limit_rejections,
            state_request_limiter,
            state_request_rejections: AtomicU64::new(0),
            sync_refused: AtomicU64::new(0),
            sync_incomplete: AtomicU64::new(0),
            client_deadlines: ClientDeadlines::default(),
            shutdown_timing: ShutdownTiming::default(),
            close_wait: CLOSE_WAIT,
            draining: tokio::sync::watch::channel(false).0,
            metering_debug_log,
            binary_persistence,
            poison_guard,
            version_interval_secs,
            version_points: AtomicU64::new(0),
            snapshot_zeroing_reports: AtomicU64::new(0),
            snapshot_quiet_wipes: AtomicU64::new(0),
            restores_in_flight: std::sync::Mutex::new(HashSet::new()),
            recent_restores: std::sync::Mutex::new(HashMap::new()),
            doc_over_cap_snapshots: AtomicU64::new(0),
            orphan_scan: std::sync::Mutex::new(None),
            enforce_private_docs,
            #[cfg(debug_assertions)]
            panic_tenant_trigger,
            #[cfg(test)]
            window_hook: std::sync::Mutex::new(None),
            #[cfg(test)]
            join_takes_clients: tokio::sync::Notify::new(),
            cold_start,
            blob_upload_gate: Arc::new(tokio::sync::Semaphore::new(blob_upload_permits)),
            ingest_http_client,
        }
    }

    pub(crate) fn auth(&self) -> &OidcAuthState {
        &self.auth
    }

    pub(crate) fn revocation_push_bearer(&self) -> Option<&str> {
        self.revocation_push_bearer.as_deref()
    }

    pub(crate) fn relay_region(&self) -> &str {
        &self.relay_region
    }

    /// Accessor for the shared write limiter — used by handlers to
    /// meter CRDT/MCP writes against per-workspace token buckets.
    pub(crate) fn write_limiter(&self) -> &Arc<WorkspaceWriteLimiter> {
        &self.write_limiter
    }

    /// Phase 21.5: tenancy check. `dedicated` mode pins to the
    /// configured workspace (or single-tenant default when blank);
    /// `shared` accepts whatever the JWT carries. Returns
    /// `Err(TenancyError::Mismatch)` on rejection. Callers translate
    /// to HTTP 403 / WS close 4003 with an opaque message — no
    /// disambiguation leak per the Phase 21 doc.
    pub(crate) fn check_tenancy(&self, claim: &WorkspaceId) -> Result<(), TenancyError> {
        match self.tenancy.mode {
            TenancyMode::Shared => Ok(()),
            TenancyMode::Dedicated => {
                let pinned = self
                    .tenancy
                    .workspace_id
                    .as_deref()
                    .filter(|s| !s.is_empty())
                    .and_then(WorkspaceId::from_configured)
                    .unwrap_or_else(WorkspaceId::single_tenant);
                if &pinned == claim {
                    Ok(())
                } else {
                    Err(TenancyError::Mismatch)
                }
            }
        }
    }

    pub(crate) fn tenancy(&self) -> &TenancyConfig {
        &self.tenancy
    }

    /// JP-200: a clone of the document-mirror sender, shared into the MCP store
    /// and used by the shutdown drain. `None` on the filesystem backend.
    pub(crate) fn doc_mirror_sender(&self) -> Option<mpsc::UnboundedSender<MirrorOp>> {
        self.doc_mirror_tx.clone()
    }

    /// JP-200: ensure a document's body is present locally, restoring it from R2
    /// **by id** on a miss (recycled machine / cold volume). Returns whether the
    /// doc is now available locally, or an error when R2 couldn't say, or the
    /// workspace is closed. Fast-returns when already indexed; a no-op returning
    /// `false` on the filesystem backend (caller falls through to its normal
    /// not-found handling).
    pub(crate) async fn ensure_doc_local(
        &self,
        ws: &WorkspaceId,
        doc_id: &DocId,
    ) -> Result<bool, WorkspaceUnavailable> {
        // The whole workspace first (DSK-314): a document restored by id is
        // listed here, and a list with one document in it would be taken for
        // the workspace's own. Also restores the JP-375 tombstones, so the gate
        // below is real.
        self.ensure_workspace_restored(ws).await?;
        // JP-375: never resurrect a tombstoned id from R2 by-id restore. A
        // deleted doc's bytes are already gone from R2 (delete mirrors a Delete),
        // but this is the explicit fence for the race where they linger. And an
        // id off the wire may never have been valid (DSK-266).
        if doc_id.validate().is_err() || self.doc_store.is_deleted(ws, doc_id) {
            return Ok(false);
        }
        // JP-279: gate on **body presence**, not index/metadata presence. After a
        // JP-200 index restore (index eager, bodies lazy-by-id) or a JP-231
        // eviction, a doc is listed in the index but its body isn't on the volume
        // — using `get_metadata().is_some()` here short-circuited the restore and
        // ENOENT'd the subsequent read.
        if self.doc_store.has_local_body(ws, doc_id) {
            return Ok(true);
        }
        let s3 = match &self.s3 {
            Some(s3) => s3,
            None => return Ok(false),
        };
        let restored = self.doc_store.restore_doc_from(s3.as_ref(), ws, doc_id).await?;
        if restored {
            // JP-232: `install_restored_doc` bypasses the blob store, so re-seed
            // this doc's blob references from the restored body. This keeps the
            // refcount/quota correct and self-heals any ledger lag for this doc
            // (the durable body is authoritative over a stale ledger).
            if let Ok(doc) = self.doc_store.get_document(ws, doc_id) {
                let hashes = crate::api::blob_refs_from_doc(&doc);
                if !hashes.is_empty() {
                    if let Err(e) = self.blob_store.seed_doc_refs(ws, doc_id.as_str(), hashes) {
                        log::warn!(
                            "JP-232 post-restore ref seed failed for {}/{}: {}",
                            ws.as_str(),
                            doc_id.as_str(),
                            e
                        );
                    }
                }
            }
        }
        Ok(restored)
    }

    /// Bring `ws` back from R2 if this machine doesn't have it (DSK-314).
    /// Nothing may act on a workspace before this has succeeded; see
    /// [`cold_start`]. `Unreadable` means R2 couldn't say what the workspace
    /// holds, and the caller must answer "try again". `Closed` means the
    /// workspace was closed, for good (see [`closure`]): it is refused here
    /// whichever way it's asked for, and never restored ([`cold_start`]
    /// refuses to).
    pub(crate) async fn ensure_workspace_restored(&self, ws: &WorkspaceId) -> Result<(), WorkspaceUnavailable> {
        if let Some(cold_start) = &self.cold_start {
            cold_start.ensure(ws).await?;
        }
        self.doc_store.closures().check(ws)
    }

    /// Read which workspaces are closed from object storage, then push the
    /// volume's documents to storage (the JP-200 start-up backfill). Until the
    /// closures are read, nothing is written to storage and nothing is
    /// restored from it, while a workspace the volume holds is served from it
    /// (see `closure`). On a relay whose storage can't be listed now, they're
    /// read in the background, trying again until they can be, and at once
    /// when a restore asks.
    async fn read_closures(self: &Arc<Self>) {
        let Some(s3) = self.s3.clone() else { return };
        let closures = self.doc_store.closures().clone();
        closures.await_listing();
        if self.list_closures(&s3).await {
            return;
        }
        let state = Arc::downgrade(self);
        tokio::spawn(async move {
            let mut wait = CLOSURES_RETRY_FIRST;
            loop {
                tokio::select! {
                    () = tokio::time::sleep(wait) => {}
                    () = closures.read_requested() => {}
                }
                let Some(state) = state.upgrade() else { return };
                if *state.draining.borrow() || state.list_closures(&s3).await {
                    return;
                }
                wait = (wait * 2).min(CLOSURES_RETRY_MOST);
            }
        });
    }

    /// One reading of the closed workspaces in object storage. Whether they
    /// could be read: if so, they're applied ([`Self::apply_listed`]), and the
    /// start-up backfill follows.
    async fn list_closures(&self, s3: &S3Backend) -> bool {
        let read = match tokio::time::timeout(closure::LIST_WAIT, closure::listed_in_storage(s3)).await {
            Ok(Ok(closed)) => {
                log::info!("{} closed workspace(s) recorded in storage", closed.len());
                self.apply_listed(s3, closed).await;
                // Now that a closed workspace can be told apart, the volume's
                // documents go to storage; a closed workspace's don't.
                self.doc_store.backfill_mirror();
                true
            }
            Ok(Err(e)) => {
                log::warn!("the closed workspaces in storage can't be listed ({e}); nothing is written to storage until they are");
                false
            }
            Err(_) => {
                log::warn!(
                    "listing the closed workspaces in storage took over {:?}; nothing is written to storage until they are listed",
                    closure::LIST_WAIT
                );
                false
            }
        };
        self.doc_store.closures().reading_ended();
        read
    }

    /// Apply the closures listed in object storage as a close does. Each is
    /// closed here from now on. One the volume holds without its record has
    /// the record kept there again, so it stays closed after a restart while
    /// storage is down. The open documents of each are dropped unsaved, and
    /// their connections are told. What was written of them to the volume
    /// meanwhile never reaches storage: storage writes haven't begun.
    async fn apply_listed(&self, s3: &S3Backend, listed: Vec<String>) {
        let closures = self.doc_store.closures();
        let newly: HashSet<String> = closures.listed(listed).into_iter().collect();
        if newly.is_empty() {
            return;
        }
        for ws in self.doc_store.restored_workspaces() {
            if !newly.contains(&closure::key(&ws)) || !matches!(closures.on_volume(&ws), Ok(None)) {
                continue;
            }
            log::info!("workspace {} was closed: its record is in storage, and kept on the volume again", ws.as_str());
            match closure::in_storage(s3, &ws).await {
                Ok(closure::InStorage::Record(record)) => {
                    if let Err(e) = closures.keep_on_volume(&ws, &record) {
                        log::warn!("keeping the closure of {} on the volume failed: {}", ws.as_str(), e);
                    }
                }
                _ => log::warn!("the closure record of {} can't be read, so it isn't kept on the volume", ws.as_str()),
            }
        }
        self.drop_documents_of(|open_ws| closures.status(open_ws) == closure::Closure::Closed);
        closures.announce();
    }

    /// Close `ws`, for good (see [`closure`]); returns when it was first
    /// closed, in Unix milliseconds. Closes of one workspace take turns. In
    /// order:
    ///
    /// 1. the closure, in memory: from here on nothing of the workspace is
    ///    served, and no write to its objects in storage begins, queued work
    ///    included;
    /// 2. its record, on the volume and in object storage, keeping an earlier
    ///    closure's time;
    /// 3. its open documents are dropped unsaved, and its connections are
    ///    told and let go;
    /// 4. a wait, bounded by `close_wait`, for the writes to its objects that
    ///    were already under way: once the close is answered, the relay writes
    ///    nothing more of the workspace to storage.
    ///
    /// It doesn't need the workspace restored: it reads and changes nothing of
    /// it, and a workspace this machine never had is closed all the same, so
    /// that it can't be made or served later. An `Err` says why the close
    /// can't be answered yet (a record unwritten, an earlier closure's time
    /// unreadable, a write still under way): the workspace is closed here all
    /// the same, and closing it again finishes the job.
    pub(crate) async fn close_workspace(&self, ws: &WorkspaceId) -> Result<u64, String> {
        let closures = self.doc_store.closures();
        let _turn = closures.one_close_at_a_time(ws).await;
        closures.mark_closed(ws);
        let recorded = self.record_closure(ws).await;

        self.drop_documents_of(|open_ws| open_ws == ws);
        closures.announce();
        let closed_at = recorded.inspect_err(|e| {
            log::warn!("workspace {} closed, but its record isn't all written: {}", ws.as_str(), e);
        })?;
        if !closures.writes_done(ws, self.close_wait).await {
            log::warn!("workspace {} closed, but writes to its objects are still under way", ws.as_str());
            return Err(format!("writes to its objects are still under way after {:?}", self.close_wait));
        }
        log::info!("workspace {} closed", ws.as_str());
        Ok(closed_at)
    }

    /// Drop, unsaved, the documents of the workspaces `closed` picks: those
    /// open, and those being opened, whose hydration is waited for (see
    /// [`crate::sync::DocRegistry::evict`]), so that none is left open behind
    /// a close.
    fn drop_documents_of(&self, closed: impl Fn(&WorkspaceId) -> bool) {
        for (ws, doc_id) in self.sync_registry.open_or_opening() {
            if closed(&ws) {
                self.sync_registry.evict(&ws, &doc_id);
            }
        }
    }

    /// Write the record of `ws`'s closure to the volume and to object storage:
    /// the volume's own record if it has one, else an earlier closure's from
    /// storage, else a new one. Returns when the workspace was first closed.
    async fn record_closure(&self, ws: &WorkspaceId) -> Result<u64, String> {
        let closures = self.doc_store.closures();
        let record = match closures.on_volume(ws) {
            Ok(Some(record)) => record,
            // None here, or one that can't be read: the one in storage, else a
            // new one. Storage that can't say keeps the first time unknown, so
            // nothing is written over it.
            _ => {
                let earlier = match &self.s3 {
                    Some(s3) => closure::in_storage(s3, ws)
                        .await
                        .map_err(|_| "storage can't be read for an earlier closure's record".to_string())?,
                    None => closure::InStorage::Nothing,
                };
                let record = match earlier {
                    closure::InStorage::Record(record) => record,
                    closure::InStorage::Nothing | closure::InStorage::Unparsed => closure::ClosureRecord::now(ws),
                };
                closures.keep_on_volume(ws, &record)?;
                record
            }
        };
        if let Some(s3) = &self.s3 {
            s3.put_object_at(&s3.closure_key(ws), record.to_bytes(), "application/json").await?;
        }
        Ok(record.closed_at)
    }

    /// Whether `ws` is known to be closed, for a caller that reads nothing of
    /// it: a sign-in, or an agent's tool that needs no workspace. A machine
    /// that doesn't hold the workspace asks storage, in one attempt of a
    /// couple of seconds at most, so the client isn't kept waiting. A closure
    /// that can't be read doesn't count: such a caller is given nothing of the
    /// workspace, and everything that would read it is refused until the
    /// closure can be read.
    async fn known_closed(&self, ws: &WorkspaceId) -> bool {
        match self.doc_store.closures().status(ws) {
            closure::Closure::Closed => true,
            closure::Closure::Unknown => false,
            closure::Closure::Open => match &self.cold_start {
                Some(cold_start) if !self.doc_store.is_restored(ws) => {
                    cold_start.closed_in_storage_quickly(ws).await.unwrap_or(false)
                }
                _ => false,
            },
        }
    }

    /// Restore a workspace's collection definitions from R2 if this machine
    /// has none, before they're read or replaced. A restored workspace has
    /// them; this is for a volume that came back without, which an earlier
    /// version could leave.
    pub(crate) async fn ensure_workspace_collections_local(&self, ws: &WorkspaceId) -> Result<(), StorageUnreadable> {
        match &self.s3 {
            Some(s3) => self.doc_store.restore_workspace_collections_from(s3.as_ref(), ws).await,
            None => Ok(()),
        }
    }

    /// The same for a workspace's style profiles.
    pub(crate) async fn ensure_workspace_style_profiles_local(&self, ws: &WorkspaceId) -> Result<(), StorageUnreadable> {
        match &self.s3 {
            Some(s3) => self.doc_store.restore_workspace_style_profiles_from(s3.as_ref(), ws).await,
            None => Ok(()),
        }
    }

    /// Try to register a new authenticated WS connection for the
    /// given workspace, within `limits` ([`Self::resolve_limits`]). `editor`
    /// is the user it lets write, or `None` for a viewer. Returns:
    /// - `Err(CapExceeded)` if the workspace already has `connection_limit`
    ///   connections, editors + viewers;
    /// - `Err(EditorCapExceeded)` if it would be one more **person** editing
    ///   than `editor_limit` (JP-81). Somebody editing already can open
    ///   another tab or device, and viewers are never rejected on this axis;
    /// both checks and the increment are atomic under the write lock.
    pub(crate) async fn try_register_workspace_connection(
        &self,
        ws: &WorkspaceId,
        editor: Option<&str>,
        limits: EffectiveLimits,
    ) -> Result<(), WorkspaceLimitError> {
        let mut workspaces = self.workspace_connections.write().await;
        let connections = workspaces.entry(ws.clone()).or_default();
        let now = connections.counts();
        if limits.connection_limit.is_some_and(|limit| now.total() >= limit) {
            return Err(WorkspaceLimitError::CapExceeded);
        }
        let Some(user) = editor else {
            connections.viewers += 1;
            return Ok(());
        };
        if !connections.editors.contains_key(user)
            && limits.editor_limit.is_some_and(|limit| now.people_editing >= limit)
        {
            return Err(WorkspaceLimitError::EditorCapExceeded);
        }
        *connections.editors.entry(user.to_owned()).or_default() += 1;
        Ok(())
    }

    /// Resolve the *effective* per-workspace limits for a request: the
    /// value minted on the JWT `wsp[]` claim if present, else the
    /// `[tenancy.limits]` config fallback. A resolved `0` (from either
    /// source) normalises to `None` = **unlimited** — the safe-by-default
    /// self-host story. The relay enforces raw numbers; tier resolution
    /// lives in the control plane (JP-81).
    pub(crate) fn resolve_limits(&self, claim: ClaimLimits) -> EffectiveLimits {
        let cfg = &self.tenancy.limits;
        let editors = claim.editor_limit.unwrap_or(cfg.max_editors_per_workspace);
        let connections = claim.connection_limit.unwrap_or(cfg.max_ws_connections_per_workspace);
        EffectiveLimits {
            quota_bytes: crate::config::effective_limit_u64(
                claim.quota_bytes,
                cfg.storage_quota_bytes,
            ),
            editor_limit: (editors != 0).then_some(editors),
            // Raised to the editor limit, or editors could never reach theirs.
            connection_limit: (connections != 0).then(|| connections.max(editors)),
            max_doc_bytes: crate::config::effective_limit_u64(
                claim.max_doc_bytes,
                cfg.max_doc_bytes,
            ),
        }
    }

    /// Ceiling on a public projection artifact (`[tenancy.limits]
    /// publish_max_bytes`), `None` = no ceiling. Config-only by design — no
    /// JWT claim — so the number has exactly one home and the status endpoint
    /// can report it to clients verbatim.
    pub(crate) fn publish_max_bytes(&self) -> Option<u64> {
        let v = self.tenancy.limits.publish_max_bytes;
        (v != 0).then_some(v)
    }

    /// Ceiling on a workspace's style-profile registry (`[tenancy.limits]
    /// max_config_bytes`), `None` = no ceiling. Config-only for the same reason
    /// as `publish_max_bytes` — no JWT claim, so the number has one home and
    /// the token surface doesn't grow for an abuse guard.
    pub(crate) fn max_config_bytes(&self) -> Option<u64> {
        let v = self.tenancy.limits.max_config_bytes;
        (v != 0).then_some(v)
    }

    /// The same for a workspace's published-projection registry.
    pub(crate) async fn ensure_workspace_published_local(&self, ws: &WorkspaceId) -> Result<(), StorageUnreadable> {
        match &self.s3 {
            Some(s3) => self.doc_store.restore_workspace_published_from(s3.as_ref(), ws).await,
            None => Ok(()),
        }
    }

    /// The shares of the single storage meter for a workspace (JP-443): blob
    /// bytes (ACL-grant attributed), document-derived JSON bytes, and labeled
    /// configuration. The doc share includes **published projection
    /// artifacts** — a published snapshot is a second stored copy of the
    /// document, and metering it here puts it in every consumer (usage
    /// reporting, blob-grant headroom) at once.
    ///
    /// The `config` share is the workspace's style-profile registry. It is
    /// deliberately reported as its own line rather than folded into documents:
    /// it is durable stored state a user accrues (and can lose), so it is
    /// metered honestly — but it is also two orders of magnitude smaller than
    /// either other share, and presenting it separately is what keeps that
    /// legible instead of looking like unexplained document growth.
    pub(crate) fn workspace_storage_split(&self, ws: &WorkspaceId) -> StorageSplit {
        StorageSplit {
            blob_bytes: self.blob_store.get_workspace_size(ws),
            doc_bytes: self
                .doc_store
                .workspace_doc_bytes(ws)
                .saturating_add(self.doc_store.published_bytes_total(ws, None)),
            config_bytes: self.doc_store.workspace_config_bytes(ws),
        }
    }

    /// Storage quota available to NEW BLOB grants (JP-443): the effective
    /// workspace quota minus every non-blob share of the meter. The blob store
    /// keeps its blob-only ledger and unchanged signatures — the other shares
    /// are pre-charged here, so gating blobs on this *remaining* quota is
    /// arithmetically identical to gating on `blob + doc + config ≤ quota`.
    /// When the non-blob shares alone exceed the quota this saturates to 0 —
    /// every new grant refused. `None` = unlimited.
    ///
    /// This deliberately reads the **same** [`Self::workspace_storage_split`]
    /// the usage endpoint reports, so the gate and the meter can never disagree
    /// about what a workspace is using. Previously it subtracted only
    /// `workspace_doc_bytes`, which silently omitted published-projection
    /// artifacts even though the meter counted them — the two drifted apart for
    /// any workspace with a published document. Sourcing both from one function
    /// is what keeps the doc-comment's arithmetic claim true as shares are
    /// added.
    pub(crate) fn blob_quota_remaining(&self, ws: &WorkspaceId, claim: ClaimLimits) -> Option<u64> {
        let split = self.workspace_storage_split(ws);
        self.resolve_limits(claim)
            .quota_bytes
            .map(|q| q.saturating_sub(split.non_blob_bytes()))
    }

    /// Mirror of `try_register_workspace_connection`, when the connection
    /// ends. `editor` must be what it was registered with, so the counts stay
    /// balanced. A person stops counting as editing with their last one.
    pub(crate) async fn release_workspace_connection(&self, ws: &WorkspaceId, editor: Option<&str>) {
        let mut workspaces = self.workspace_connections.write().await;
        let Some(connections) = workspaces.get_mut(ws) else { return };
        let Some(user) = editor else {
            connections.viewers = connections.viewers.saturating_sub(1);
            return;
        };
        match connections.editors.get_mut(user) {
            Some(held) if *held > 1 => *held -= 1,
            _ => {
                connections.editors.remove(user);
            }
        }
    }

    /// Pod-wide count of live **editor** connections across all
    /// workspaces: a cost signal, so tabs and devices rather than people.
    pub(crate) async fn active_editor_count(&self) -> u64 {
        let workspaces = self.workspace_connections.read().await;
        workspaces.values().map(|c| u64::from(c.counts().editors)).sum()
    }

    /// Pod-wide count of live **viewer** connections across all
    /// workspaces. Viewers are free + uncapped; tracked for observability.
    pub(crate) async fn active_viewer_count(&self) -> u64 {
        let workspaces = self.workspace_connections.read().await;
        workspaces.values().map(|c| u64::from(c.viewers)).sum()
    }

    /// Increment the pod-wide handler-panic counter.
    pub(crate) fn record_panic(&self) {
        self.panic_count.fetch_add(1, Ordering::Relaxed);
    }

    /// Read the pod-wide handler-panic counter.
    pub(crate) fn panic_count(&self) -> u64 {
        self.panic_count.load(Ordering::Relaxed)
    }

    /// DSK-232: replace the connection deadlines (tests shorten them).
    fn with_client_deadlines(mut self, deadlines: ClientDeadlines) -> Self {
        self.client_deadlines = deadlines;
        self
    }

    /// DSK-73: replace the shutdown timing (tests shorten it).
    fn with_shutdown_timing(mut self, timing: ShutdownTiming) -> Self {
        self.shutdown_timing = timing;
        self
    }

    /// Replace how long a close waits for writes under way (tests shorten it).
    fn with_close_wait(mut self, wait: std::time::Duration) -> Self {
        self.close_wait = wait;
        self
    }

    /// DSK-73: start stopping. Every connection asks its client to close, and
    /// one that arrives from now on is turned away.
    fn begin_drain(&self) {
        self.draining.send_replace(true);
    }

    /// Increment the pod-wide write-limiter rejection counter.
    pub(crate) fn record_rate_limit_rejection(&self) {
        self.rate_limit_rejections.fetch_add(1, Ordering::Relaxed);
    }

    /// Read the pod-wide write-limiter rejection counter.
    pub(crate) fn rate_limit_rejections(&self) -> u64 {
        self.rate_limit_rejections.load(Ordering::Relaxed)
    }

    /// Whether `/metrics` should also emit a per-workspace metering
    /// snapshot at debug level.
    pub(crate) fn metering_debug_log(&self) -> bool {
        self.metering_debug_log
    }

    pub(crate) fn binary_persistence(&self) -> bool {
        self.binary_persistence
    }

    /// JP-370: whether per-document access is enforced on the read paths
    /// (document listing + WS join). When false, access is workspace-scoped.
    pub(crate) fn enforce_private_docs(&self) -> bool {
        self.enforce_private_docs
    }

    /// Accessor for the blob store — used by `/metrics` to read storage
    /// totals and the per-workspace breakdown.
    pub(crate) fn blob_store(&self) -> &Arc<BlobStore> {
        &self.blob_store
    }

    /// The S3/R2 byte store, present only under `backend = "s3"`. Blob
    /// handlers use it to mint presigned URLs and to HEAD/DELETE objects.
    pub(crate) fn s3_backend(&self) -> Option<&Arc<S3Backend>> {
        self.s3.as_ref()
    }

    /// Configured per-request blob size ceiling (`[tenancy.limits]
    /// max_blob_bytes`). The proxy + ingest paths enforce this inline while
    /// buffering (RB-1); the presign path checks the client-asserted size
    /// against it at mint.
    pub(crate) fn max_blob_bytes(&self) -> usize {
        self.tenancy.limits.max_blob_bytes
    }

    /// RB-1b: permit gate bounding concurrent in-memory blob uploads (proxy +
    /// URL-ingest). Handlers acquire one owned permit before buffering.
    pub(crate) fn blob_upload_gate(&self) -> &Arc<tokio::sync::Semaphore> {
        &self.blob_upload_gate
    }

    /// Host allowlist for the generic blob ingest-from-URL endpoint
    /// (`[tenancy.limits] blob_ingest_allowed_hosts`). Empty = endpoint disabled.
    pub(crate) fn blob_ingest_allowed_hosts(&self) -> &[String] {
        &self.tenancy.limits.blob_ingest_allowed_hosts
    }

    /// RB-3: the shared URL-ingest HTTP client (built once at startup with the
    /// SSRF redirect policy). Clone is a cheap `Arc` bump sharing the pool.
    pub(crate) fn ingest_http_client(&self) -> &reqwest::Client {
        &self.ingest_http_client
    }

    /// Snapshot of per-workspace live connection counts (editor/viewer
    /// split), for the metering debug log.
    pub(crate) async fn workspace_conn_snapshot(&self) -> HashMap<WorkspaceId, WorkspaceConnCounts> {
        let workspaces = self.workspace_connections.read().await;
        workspaces.iter().map(|(ws, connections)| (ws.clone(), connections.counts())).collect()
    }

    /// JP-120 startup step: seed the blob refcount from the documents
    /// already on disk (so the per-workspace meter is accurate and the
    /// sweep is safe), then reclaim blobs no document references. Keeps
    /// `BlobStore` decoupled from `DocumentStore` — the cross-store wiring
    /// lives here. Best-effort; logs but never fails startup.
    pub(crate) fn backfill_and_sweep_blob_refs(&self) {
        // DSK-271: the kept versions on disk, so recorded ones that are gone
        // are forgotten before the sweep.
        let mut versions_on_disk: HashSet<(WorkspaceId, String, String)> = HashSet::new();
        for ws in self.doc_store.known_workspaces() {
            for meta in self.doc_store.list_documents(&ws) {
                // DSK-271: record what each kept version refers to, so the
                // sweep below keeps it. Read once: a version already recorded
                // (every one after the first boot with this) is skipped.
                for point in self.doc_store.list_recovery_points(&ws, &meta.id) {
                    if !self.blob_store.has_version_refs(&ws, meta.id.as_str(), &point.id) {
                        if let Some(bytes) = self.doc_store.read_recovery_point(&ws, &meta.id, &point.id) {
                            self.blob_store.backfill_version_refs(&ws, meta.id.as_str(), &point.id, &bytes);
                        }
                    }
                    versions_on_disk.insert((ws.clone(), meta.id.as_str().to_string(), point.id));
                }
                if let Ok(doc) = self.doc_store.get_document(&ws, &meta.id) {
                    // JP-430 E3: seed from the same array ∪ content union the
                    // save path records — array-only seeding under-counted any
                    // doc whose body carried refs (FileShape / prose blob://)
                    // its `blobReferences` array lagged, and the sweep below
                    // is destructive.
                    let hashes = crate::api::save_blob_refs(&doc);
                    if let Err(e) = self.blob_store.seed_doc_refs(&ws, meta.id.as_str(), hashes) {
                        log::warn!(
                            "blob doc-ref seed failed for {}/{}: {}",
                            ws.as_str(),
                            meta.id.as_str(),
                            e
                        );
                    }
                }
            }
        }
        self.blob_store.retain_version_refs(|ws, doc_id, point_id| {
            versions_on_disk.contains(&(ws.clone(), doc_id.to_string(), point_id.to_string()))
        });
        if let Err(e) = self.blob_store.save_version_refs() {
            log::warn!("blob version-refs save failed: {}", e);
        }
        self.backfill_published_refs();
        let reclaimed = self.blob_store.sweep_unreferenced();
        if reclaimed > 0 {
            log::info!(
                "JP-120 startup sweep reclaimed {} unreferenced blob ACL(s)",
                reclaimed
            );
        }
        // DSK-64: the stored blobs a lost reclaim left behind. In object
        // storage the scan lists R2, so `start` runs it in the background.
        if self.s3.is_none() {
            self.scan_stranded_blobs();
        }
    }

    /// DSK-64 startup step, filesystem mode, after the sweep: find the stored
    /// blobs a lost reclaim left behind, report them and, in `reclaim` mode,
    /// release them through the grace. It reads memory only, so it runs before
    /// the relay serves.
    fn scan_stranded_blobs(&self) {
        let mode = self.tenancy.limits.blob_orphan_scan;
        if mode == BlobOrphanScan::Off {
            return;
        }
        let stranded = self
            .blob_store
            .stranded_blobs(stranded_cutoff_ms(self.blob_store.gc_grace_secs()));
        let mut report = OrphanScanReport {
            stranded_files: stranded.len(),
            stranded_bytes: stranded.iter().map(|(_, size)| size).sum(),
            ..Default::default()
        };
        if !stranded.is_empty() {
            log::info!(
                "DSK-64 stranded-file scan: {} blob(s), {} byte(s) nothing holds: {}",
                report.stranded_files,
                report.stranded_bytes,
                sample_hashes(&stranded)
            );
        }
        if mode == BlobOrphanScan::Reclaim {
            for (hash, _) in &stranded {
                match self.blob_store.release_stranded_blob(hash) {
                    Ok(true) => report.released_files += 1,
                    Ok(false) => {}
                    Err(e) => log::warn!("DSK-64 stranded-file scan: releasing {} failed: {}", hash, e),
                }
            }
        }
        self.finish_orphan_scan(mode, report);
    }

    /// DSK-64 startup step, object-storage mode: list the blob objects of each
    /// workspace whose bookkeeping this machine holds, find the ones a lost
    /// delete left behind, report them and, in `reclaim` mode, release them
    /// through the grace. A workspace with no bookkeeping here is never judged
    /// (see [`BlobStore::bookkept_workspaces`]). It lists R2, so `start` runs
    /// it in the background; a workspace whose listing fails is skipped.
    async fn scan_stranded_objects(&self, s3: Arc<S3Backend>) {
        let mode = self.tenancy.limits.blob_orphan_scan;
        if mode == BlobOrphanScan::Off {
            return;
        }
        let cutoff = stranded_cutoff_ms(self.blob_store.gc_grace_secs());
        let mut report = OrphanScanReport::default();
        for ws in self.blob_store.bookkept_workspaces() {
            let listed = match s3.list_objects(&s3.workspace_blob_prefix(&ws)).await {
                Ok(listed) => listed,
                Err(e) => {
                    log::warn!("DSK-64 stranded-file scan: listing {} failed: {}", ws.as_str(), e);
                    report.failed_workspaces += 1;
                    continue;
                }
            };
            report.workspaces += 1;
            let listed: Vec<(String, u64, Option<u64>)> = listed
                .into_iter()
                .filter_map(|o| {
                    s3.hash_of_object_key(&ws, &o.key)
                        .map(|hash| (hash, o.size, o.last_modified_ms))
                })
                .collect();
            let stranded = self.blob_store.stranded_objects(&ws, &listed, cutoff);
            if stranded.is_empty() {
                continue;
            }
            let bytes: u64 = stranded.iter().map(|(_, size)| size).sum();
            log::info!(
                "DSK-64 stranded-file scan: {} object(s), {} byte(s) nothing holds in {}: {}",
                stranded.len(),
                bytes,
                ws.as_str(),
                sample_hashes(&stranded)
            );
            report.stranded_files += stranded.len();
            report.stranded_bytes += bytes;
            if mode == BlobOrphanScan::Reclaim {
                for (hash, _) in &stranded {
                    match self.blob_store.release_stranded_object(&ws, hash) {
                        Ok(true) => report.released_files += 1,
                        Ok(false) => {}
                        Err(e) => log::warn!(
                            "DSK-64 stranded-file scan: releasing {}/{} failed: {}",
                            ws.as_str(),
                            hash,
                            e
                        ),
                    }
                }
            }
        }
        self.finish_orphan_scan(mode, report);
    }

    /// Log the stranded-file scan's totals and keep them for `/metrics`.
    fn finish_orphan_scan(&self, mode: BlobOrphanScan, report: OrphanScanReport) {
        let mut failed = String::new();
        if report.workspaces > 0 {
            failed.push_str(&format!("; {} workspace(s) listed", report.workspaces));
        }
        if report.failed_workspaces > 0 {
            failed.push_str(&format!("; {} workspace listing(s) failed", report.failed_workspaces));
        }
        if report.stranded_files == 0 {
            log::info!("DSK-64 stranded-file scan ({}): nothing stranded{}", mode.as_str(), failed);
        } else if mode == BlobOrphanScan::Reclaim {
            log::info!(
                "DSK-64 stranded-file scan (reclaim): {} file(s), {} byte(s) nothing holds; {} released through the grace{}",
                report.stranded_files,
                report.stranded_bytes,
                report.released_files,
                failed
            );
        } else {
            log::info!(
                "DSK-64 stranded-file scan (log): {} file(s), {} byte(s) nothing holds; none released (RELAY_BLOB_ORPHAN_SCAN=reclaim releases them through the grace){}",
                report.stranded_files,
                report.stranded_bytes,
                failed
            );
        }
        if let Ok(mut slot) = self.orphan_scan.lock() {
            *slot = Some(report);
        }
    }

    /// DSK-296 startup step, before the sweep: record what each published copy
    /// lists, from its manifest on the volume, so the sweep keeps those files.
    /// Copies published before DSK-296 have no record until this reads them.
    /// A manifest that isn't on the volume (a registry restored from the object
    /// store brings none back) keeps what was recorded. A recorded copy whose
    /// publication ended while the relay was down is forgotten, but only in a
    /// workspace whose registry is loaded: an unloaded one is unknown, not
    /// empty. Changed workspaces get their ledger rewritten, so a recycled
    /// machine keeps holding the files too.
    fn backfill_published_refs(&self) {
        let mut loaded: HashSet<WorkspaceId> = HashSet::new();
        let mut published: HashSet<(WorkspaceId, String)> = HashSet::new();
        let mut changed: HashSet<WorkspaceId> = HashSet::new();
        for (ws, docs) in self.doc_store.published_docs() {
            for doc_id in docs {
                published.insert((ws.clone(), doc_id.as_str().to_string()));
                if let Some(hashes) = self.doc_store.published_manifest_hashes(&ws, &doc_id) {
                    if self.blob_store.seed_published_refs(&ws, doc_id.as_str(), hashes) {
                        changed.insert(ws.clone());
                    }
                }
            }
            loaded.insert(ws);
        }
        changed.extend(self.blob_store.retain_published_refs(|ws, doc_id| {
            !loaded.contains(ws) || published.contains(&(ws.clone(), doc_id.to_string()))
        }));
        if let Err(e) = self.blob_store.save_published_refs() {
            log::warn!("blob published-refs save failed: {}", e);
        }
        for ws in &changed {
            self.blob_store.mark_ledger_dirty(ws);
        }
        if !changed.is_empty() {
            log::info!(
                "DSK-296 startup: published-copy holds updated in {} workspace(s)",
                changed.len()
            );
        }
    }

    /// Live editor/viewer counts for a single workspace (zero if the
    /// workspace has no connections). Backs the `GET /api/v1/usage`
    /// `active_editors` field (JP-81).
    pub(crate) async fn workspace_conn_for(&self, ws: &WorkspaceId) -> WorkspaceConnCounts {
        self.workspace_connections
            .read()
            .await
            .get(ws)
            .map(WorkspaceConnections::counts)
            .unwrap_or_default()
    }

    fn next_client_id(&self) -> u64 {
        self.next_client_id.fetch_add(1, Ordering::Relaxed)
    }

    fn increment_clients(&self) {
        self.client_count.fetch_add(1, Ordering::Relaxed);
    }

    fn decrement_clients(&self) {
        self.client_count.fetch_sub(1, Ordering::Relaxed);
    }

    fn client_count(&self) -> u16 {
        self.client_count.load(Ordering::Relaxed)
    }

    /// Broadcast a message to all clients on a document
    /// Broadcast a doc-scoped frame. Delivered only to clients whose
    /// current workspace AND current doc both match — same-id docs in
    /// different workspaces no longer cross-talk.
    fn broadcast_to_doc(
        &self,
        ws: &WorkspaceId,
        doc_id: &DocId,
        data: Vec<u8>,
        exclude_client: Option<u64>,
    ) {
        let _ = self.broadcast_tx.send(BroadcastMessage {
            target: BroadcastTarget::Doc(ws.clone(), doc_id.clone()),
            exclude_client,
            data,
        });
    }

    /// Broadcast to every authenticated client in one workspace. Not for
    /// DOC_EVENT: a document event carries the document's name, owner and
    /// share list, so it goes through [`ServerState::emit_doc_event`] to the
    /// members who may read it (JP-457). No live caller today; reserved for
    /// workspace-wide notices that name no document.
    #[allow(dead_code)]
    pub(crate) fn broadcast_to_workspace(
        &self,
        ws: &WorkspaceId,
        data: Vec<u8>,
        exclude_client: Option<u64>,
    ) {
        let _ = self.broadcast_tx.send(BroadcastMessage {
            target: BroadcastTarget::Workspace(ws.clone()),
            exclude_client,
            data,
        });
    }

    /// Broadcast to every authenticated client regardless of workspace.
    /// Reserved for future admin / system events; no live caller today.
    #[allow(dead_code)]
    pub(crate) fn broadcast_to_all(&self, data: Vec<u8>, exclude_client: Option<u64>) {
        let _ = self.broadcast_tx.send(BroadcastMessage {
            target: BroadcastTarget::Global,
            exclude_client,
            data,
        });
    }

    // ---- pub(crate) accessors used by the sibling `api` module ----

    pub(crate) fn doc_store(&self) -> &Arc<DocumentStore> {
        &self.doc_store
    }

    /// Authoritative Y.Doc registry (JP-34).
    pub(crate) fn sync_registry(&self) -> &Arc<DocRegistry> {
        &self.sync_registry
    }

    /// Whether a connected client is joined to `(ws, doc_id)`. A join is in
    /// the client map, joined to the document, before it opens it.
    async fn doc_in_use(&self, ws: &WorkspaceId, doc_id: &DocId) -> bool {
        let clients = self.clients.read().await;
        clients
            .values()
            .any(|c| &c.current_workspace_id == ws && c.current_doc_id.as_ref() == Some(doc_id))
    }

    /// The client map, read, when no client is joined to `(ws, doc_id)`: what
    /// a close holds as it closes the document
    /// ([`DocRegistry::close_if_unchanged`]). A join is in the map, joined to
    /// the document, before it opens it, so one that comes in meanwhile waits
    /// for the close, and then opens the document afresh. None while the map
    /// is being changed, and, when `after_restores` says so, while a restore
    /// of the document runs: the close leaves the document open, for the
    /// sweeper.
    fn unused_now(
        &self,
        ws: &WorkspaceId,
        doc_id: &DocId,
        after_restores: bool,
    ) -> Option<tokio::sync::RwLockReadGuard<'_, HashMap<u64, ClientState>>> {
        if after_restores && self.restore_in_flight(ws, doc_id) {
            return None;
        }
        let clients = self.clients.try_read().ok()?;
        let joined = clients
            .values()
            .any(|c| &c.current_workspace_id == ws && c.current_doc_id.as_ref() == Some(doc_id));
        (!joined).then_some(clients)
    }

    /// The documents connected clients are joined to, read without waiting
    /// for the client map: `None` while it is being changed.
    fn docs_in_use_now(&self) -> Option<HashSet<(WorkspaceId, DocId)>> {
        let clients = self.clients.try_read().ok()?;
        Some(
            clients
                .values()
                .filter_map(|c| c.current_doc_id.clone().map(|doc_id| (c.current_workspace_id.clone(), doc_id)))
                .collect(),
        )
    }

    /// Send a framed sync update to the clients joined to `(ws, doc_id)`:
    /// restoring a version in place (DSK-43) reaches open editors as one edit.
    pub(crate) fn broadcast_doc_update(&self, ws: &WorkspaceId, doc_id: &DocId, framed: Vec<u8>) {
        self.broadcast_to_doc(ws, doc_id, framed, None);
    }

    /// Give a document another name, other tags or both, and leave the rest of
    /// it alone (DSK-316).
    ///
    /// A closed document is opened for it, so that someone who opens it
    /// meanwhile gets that same live document, not one read before the change.
    /// It's saved first: the stored name and tags are then the newest ones.
    pub(crate) async fn change_details(
        &self,
        ws: &WorkspaceId,
        doc_id: &DocId,
        name: Option<&str>,
        tags: Option<&[String]>,
    ) -> Result<(), String> {
        self.wait_for_restore(ws, doc_id).await;
        let (handle, was_open, _) = self.flush_for_version(ws, doc_id).ok_or("Document not found")?;
        let changed = self.write_details(ws, doc_id, &handle, name, tags);
        if !was_open {
            self.evict_captured_if_unused(ws, doc_id).await;
        }
        changed
    }

    /// The change itself, in the stored body and then in the live document,
    /// which open editors get as an edit.
    fn write_details(
        &self,
        ws: &WorkspaceId,
        doc_id: &DocId,
        handle: &DocHandle,
        name: Option<&str>,
        tags: Option<&[String]>,
    ) -> Result<(), String> {
        // A snapshot doesn't change the version checked below. One that landed
        // between reading the body and saving it would be written over, and
        // the last one, as everyone leaves, isn't made again.
        let _no_snapshot = handle.snapshot_guard();
        for _ in 0..8 {
            // Read before the body, so that a save between the two is noticed.
            let version = self.stored_version(ws, doc_id);
            let mut doc = self.doc_store.get_document(ws, doc_id)?;
            self.at_window("after-details-read", handle);
            if let Some(name) = name {
                doc["name"] = serde_json::json!(name);
            }
            // An empty list when they're cleared: without one, older sync data
            // keeps the tags it has and puts them back.
            if let Some(tags) = tags {
                doc["tags"] = serde_json::json!(tags);
            }
            let stored_at = doc["modifiedAt"].as_u64().unwrap_or(0);
            let modified_at = documents::now_ms();
            doc["modifiedAt"] = serde_json::json!(modified_at);
            let stored_name = doc["name"].as_str().map(str::to_string);
            let stored_tags: Vec<String> = doc["tags"].as_array().into_iter().flatten().filter_map(|tag| tag.as_str().map(str::to_string)).collect();
            match self.doc_store.save_document_with_expected_version(ws, doc, version, None)? {
                documents::SaveOutcome::Updated { .. } => {
                    // Both go to a live document whose own are older than the
                    // stored ones: with a new time, they'd pass for newer.
                    let (name, tags) = match handle.details_updated_at() < stored_at {
                        true => (stored_name.as_deref(), Some(&stored_tags[..])),
                        false => (name, tags),
                    };
                    self.broadcast_doc_update(ws, doc_id, handle.set_details(name, tags, modified_at));
                    return Ok(());
                }
                documents::SaveOutcome::VersionConflict { .. } => continue,
                refused => return Err(format!("'{}' wasn't changed: {refused:?}", doc_id.as_str())),
            }
        }
        Err(format!("'{}' kept changing", doc_id.as_str()))
    }

    /// Drop the handle an in-place restore (DSK-43) hydrated for a document
    /// nobody had open, as the last participant leaving does, but without the
    /// session-end version: the restore took its own version, and a second
    /// point would only spend a slot of the history. A client that joined
    /// meanwhile keeps the handle. The restore calls this while it still holds
    /// the document's restore slot.
    pub(crate) async fn evict_restored_if_unused(&self, ws: &WorkspaceId, doc_id: &DocId) {
        self.close_if_unused(ws, doc_id, false, false).await;
    }

    /// Flush the open document and close it if no client is joined to it:
    /// closed only once it is unchanged since its last written snapshot,
    /// decided holding its turn in the registry with the client map read
    /// ([`DocRegistry::close_if_unchanged`], [`Self::unused_now`]). An edit
    /// landing between a flush and the close (an agent's tool writing to it)
    /// is flushed with another round. One still changing after
    /// [`CLOSE_FLUSHES`] rounds is left open, and the sweeper saves and
    /// closes it ([`Self::sweep_snapshots`]). `session_end` keeps the state
    /// flushed last as a version, once, whether the document was closed or
    /// left open, and `after_restores` first waits for a restore of the
    /// document to end.
    async fn close_if_unused(&self, ws: &WorkspaceId, doc_id: &DocId, session_end: bool, after_restores: bool) {
        let mut flushed = false;
        let mut closing = None;
        for _ in 0..CLOSE_FLUSHES {
            if after_restores {
                self.wait_for_restore(ws, doc_id).await;
            }
            if self.doc_in_use(ws, doc_id).await {
                break;
            }
            let Some(handle) = self.sync_registry.get(ws, doc_id) else {
                break;
            };
            // JP-36: flush any unsaved edits to JSON before the handle drops.
            self.snapshot_doc(ws, doc_id, &handle);
            flushed = true;
            let closed =
                self.sync_registry.close_if_unchanged(ws, doc_id, &handle, || self.unused_now(ws, doc_id, after_restores));
            closing = Some(closed);
            if closed != crate::sync::Closing::Changed {
                break;
            }
        }
        if session_end && flushed {
            // JP-185: session boundary — the last participant left, so the
            // just-flushed sidecar is a natural version. Dedupe makes this
            // a no-op when the session changed nothing.
            self.capture_version_point(ws, doc_id, "session-end");
        }
        if closing == Some(crate::sync::Closing::Changed) {
            log::warn!(
                "{}/{} kept changing as it was being closed; left open for the sweeper to save and close",
                ws.as_str(),
                doc_id.as_str()
            );
        }
    }

    /// [`Self::evict_restored_if_unused`] for the handle opening Version
    /// history hydrated (DSK-311), once any restore of the document is done: a
    /// restore that started meanwhile may be using that handle.
    async fn evict_captured_if_unused(&self, ws: &WorkspaceId, doc_id: &DocId) {
        self.wait_for_restore(ws, doc_id).await;
        self.evict_restored_if_unused(ws, doc_id).await;
    }

    /// A named point inside a snapshot or a restore, where a test can land a
    /// client's edit (DSK-311). Does nothing outside tests.
    #[cfg(test)]
    pub(crate) fn at_window(&self, point: &str, handle: &DocHandle) {
        // Called with the hook's lock let go: at one point, a hook can wait
        // for another thread to reach another.
        let hook = self.window_hook.lock().unwrap_or_else(std::sync::PoisonError::into_inner).clone();
        if let Some(hook) = hook {
            hook(point, handle);
        }
    }

    /// See the test build's [`Self::at_window`].
    #[cfg(not(test))]
    #[inline(always)]
    pub(crate) fn at_window(&self, _point: &str, _handle: &DocHandle) {}

    /// Wait until no restore of the document is running (DSK-311). A restore
    /// always ends, freeing its slot, whatever its outcome.
    async fn wait_for_restore(&self, ws: &WorkspaceId, doc_id: &DocId) {
        while self.restore_in_flight(ws, doc_id) {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    }

    /// How many restores are running (DSK-311).
    fn restores_running(&self) -> usize {
        self.restores_in_flight.lock().map(|running| running.len()).unwrap_or(0)
    }

    /// Wait, until `deadline` at the latest, for every restore running to
    /// finish (DSK-311): the shutdown flush runs after them. Inside one, it
    /// could save a half-restored document, or report the restore as a wipe.
    /// Returns how many are still running.
    pub(crate) async fn wait_for_restores(&self, deadline: tokio::time::Instant) -> usize {
        while self.restores_running() > 0 && tokio::time::Instant::now() < deadline {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        self.restores_running()
    }

    /// Keep what `handle` holds now as a version when it has moved on from
    /// `kept`, the state the restore's "before-restore" version holds
    /// (DSK-311): a client's edit landed in between, and the restore is about
    /// to replace it. Called after the restore has saved its body, so only the
    /// sidecar is written, from the handle and under `version`, the stored
    /// version that state belongs to. The stored body isn't touched.
    pub(crate) fn keep_edits_since(
        &self,
        ws: &WorkspaceId,
        doc_id: &DocId,
        handle: &Arc<DocHandle>,
        kept: &yrs::StateVector,
        version: u64,
    ) {
        if !self.binary_persistence || handle.state_vector() == *kept {
            return;
        }
        // Like any write of the sidecar, not alongside a snapshot, and only of
        // the document's live state (see [`Self::write_snapshot`]).
        let _snapshotting = handle.snapshot_guard();
        let live = || self.sync_registry.is_current(ws, doc_id, handle);
        match self.doc_store.persist_snapshot_sidecar(ws, doc_id, &handle.encode_binary(version), &live) {
            Ok(true) => {}
            Ok(false) => return,
            Err(e) => {
                log::warn!(
                    "restore: keeping edits made during it failed for {}/{}: {}",
                    ws.as_str(),
                    doc_id.as_str(),
                    e
                );
                return;
            }
        }
        self.capture_version_point(ws, doc_id, "before-restore");
    }

    /// What opening Version history does (JP-428, DSK-270): the document's
    /// state now, kept as its on-demand version. Returns whether a new version
    /// appeared, or None when the document isn't there. A document being
    /// restored is left alone (DSK-311): the restore keeps its own
    /// "before-restore" version, and a flush inside it could save a
    /// half-restored document or report the restore as a wipe.
    pub(crate) async fn capture_on_open(&self, ws: &WorkspaceId, doc_id: &DocId) -> Option<bool> {
        if self.restore_in_flight(ws, doc_id) {
            return Some(false);
        }
        // The flush itself may capture (the periodic gate fires inside
        // snapshot_doc), so `captured` is measured as "did a new point
        // appear", not which mechanism wrote it.
        let before = self.doc_store.newest_recovery_point(ws, doc_id).map(|p| p.id);
        // A closed document is opened from its stored body for this, which can
        // hold writes made while it was closed that its sidecar doesn't
        // (DSK-311), and closed again after.
        let (_, was_resident, _) = self.flush_for_version(ws, doc_id)?;
        self.capture_on_demand_point(ws, doc_id);
        if !was_resident {
            self.evict_captured_if_unused(ws, doc_id).await;
        }
        Some(self.doc_store.newest_recovery_point(ws, doc_id).map(|p| p.id) != before)
    }

    /// The document's live handle: the one resident, or one hydrated from its
    /// stored body and sidecar, read holding the document's turn in the
    /// registry ([`DocRegistry::ensure_loaded`]). A delete removes them, then
    /// closes the live state holding the document's save lock
    /// ([`DocumentStore::delete_document`]), which waits for an opening under
    /// way: no handle of a deleted document is left for a later one with its
    /// id.
    pub(crate) fn open_doc(&self, ws: &WorkspaceId, doc_id: &DocId) -> Result<Arc<DocHandle>, String> {
        self.sync_registry.ensure_loaded(ws, doc_id, self.poison_guard, || {
            let body = self.doc_store.get_document(ws, doc_id)?;
            // Where a test lands a delete between the read and the opening.
            self.doc_store.at_window("body-read-to-open");
            let sidecar = if self.binary_persistence { self.doc_store.load_ydoc_binary(ws, doc_id) } else { None };
            Ok((body, sidecar))
        })
    }

    /// Evict the authoritative Y.Doc for `(ws, doc_id)` if no currently
    /// connected client is still joined to it, once it is unchanged since its
    /// flush ([`Self::close_if_unused`]). Called from the disconnect
    /// path and on a doc switch, so a doc's handle is dropped as soon as its
    /// last participant leaves. A restore of the document finishes first
    /// (DSK-311): evicted in the middle, the restore would carry on with a
    /// handle nobody else has. A client joining at once would load the state
    /// from before the restore, never get its overlay, and put that state
    /// back over the restore on its next flush.
    async fn evict_doc_if_unused(&self, ws: &WorkspaceId, doc_id: &DocId) {
        self.close_if_unused(ws, doc_id, true, true).await;
    }

    /// The connections joined to `(ws, doc_id)` that may no longer read it
    /// leave it. Read access is checked when a connection joins, so one joined
    /// before its access was removed would otherwise go on receiving the
    /// document's updates and presence, and could ask for its whole state.
    ///
    /// Every path that changes who may read a document calls this once the
    /// change is stored: a share revoked or set to none, a member's grants
    /// dropped by the control plane, ownership moved, a document a save
    /// creates (a deleted one restored comes back unshared, to the connections
    /// its delete left joined). A connection that
    /// leaves is told as a refused join is (`ERR_VIEW_FORBIDDEN`), and the
    /// Y.Doc goes once nobody is left on it. One that may still read the
    /// document stays as it is: an editor lowered to viewer still reads, and
    /// the write gate in `handle_sync` refuses its writes.
    ///
    /// Two limits. A connection's role is the one it signed in with: one whose
    /// role is lowered keeps what the old one let it read until its token
    /// expires or is revoked (the session recheck). And frames already queued
    /// for a connection, up to its queue's 100, still reach it.
    pub(crate) async fn recheck_readers(&self, ws: &WorkspaceId, doc_id: &DocId) {
        // Why a joined connection may no longer read the document, if so. Only
        // a refusal counts: a document that isn't listed (one being deleted,
        // which tells its connections itself) leaves them where they are.
        let lost = |client: &ClientState| -> Option<permissions::PermissionError> {
            if &client.current_workspace_id != ws || client.current_doc_id.as_ref() != Some(doc_id) {
                return None;
            }
            match permissions::check_read_permission(
                &self.doc_store,
                ws,
                doc_id,
                &ws_principal(client.user_id.as_deref(), client.role),
                self.enforce_private_docs,
            ) {
                Err(e @ permissions::PermissionError::AccessDenied { .. }) => Some(e),
                _ => None,
            }
        };
        // Most changes leave every joined connection its access, and finding
        // that out doesn't hold up the others' deliveries.
        if !self.clients.read().await.values().any(|client| lost(client).is_some()) {
            return;
        }
        let told: Vec<(mpsc::Sender<Vec<u8>>, Vec<u8>)> = {
            let mut clients = self.clients.write().await;
            clients
                .iter_mut()
                .filter_map(|(id, client)| {
                    let e = lost(client)?;
                    client.current_doc_id = None;
                    log::info!("Client {} left document {}: its read access was removed", id, doc_id.as_str());
                    let err = ErrorResponse { request_id: None, error: permissions::to_error_string(&e) };
                    let frame = encode_message(MESSAGE_ERROR, &err).ok()?;
                    Some((client.tx.clone(), frame))
                })
                .collect()
        };
        for (tx, frame) in told {
            // Not waited for (DSK-232): a connection that stopped reading would
            // hold up the change that refused it. A full queue gets the frame
            // once it has room.
            if let Err(mpsc::error::TrySendError::Full(frame)) = tx.try_send(frame) {
                tokio::spawn(async move {
                    let _ = tx.send(frame).await;
                });
            }
        }
        self.evict_doc_if_unused(ws, doc_id).await;
    }

    /// Capture a recovery point from the persisted sidecar unless the newest
    /// existing point holds the same document (JP-185 periodic and
    /// session-end, and what a restore replaces). Gated on binary persistence —
    /// without a sidecar there is nothing current to copy. Returns whether a
    /// point now holds it as an ordinary version; `trigger` labels the log
    /// line.
    pub(crate) fn capture_version_point(
        &self,
        ws: &WorkspaceId,
        doc_id: &DocId,
        trigger: &str,
    ) -> bool {
        if !self.binary_persistence {
            return false;
        }
        match self.doc_store.capture_if_changed(ws, doc_id) {
            CaptureOutcome::Written => {
                self.version_points.fetch_add(1, Ordering::Relaxed);
                log::info!(
                    "{trigger} recovery point captured for {}/{}",
                    ws.as_str(),
                    doc_id.as_str()
                );
                true
            }
            // DSK-309: no new point, so not counted as one.
            CaptureOutcome::Kept => {
                log::info!(
                    "{trigger}: kept the on-demand recovery point of {}/{} as an ordinary one",
                    ws.as_str(),
                    doc_id.as_str()
                );
                true
            }
            CaptureOutcome::Unchanged => false,
        }
    }

    /// Capture an on-demand recovery point (DSK-270): one someone asked for,
    /// as opening Version history does. It replaces the previous on-demand
    /// point and isn't counted in the ring, so asking repeatedly can't push
    /// older versions out. Returns whether a point was written.
    pub(crate) fn capture_on_demand_point(&self, ws: &WorkspaceId, doc_id: &DocId) -> bool {
        if !self.binary_persistence {
            return false;
        }
        if self.doc_store.push_on_demand_point_if_changed(ws, doc_id) {
            self.version_points.fetch_add(1, Ordering::Relaxed);
            log::info!("on-demand recovery point captured for {}/{}", ws.as_str(), doc_id.as_str());
            return true;
        }
        false
    }

    /// Start a restore of `doc_id` (DSK-270), or None while one is already
    /// running. The slot is released when the returned value is dropped.
    pub(crate) fn begin_restore(self: &Arc<Self>, ws: &WorkspaceId, doc_id: &DocId) -> Option<RestoreSlot> {
        let key = (ws.as_str().to_string(), doc_id.as_str().to_string());
        let mut running = self.restores_in_flight.lock().ok()?;
        if !running.insert(key.clone()) {
            return None;
        }
        Some(RestoreSlot { state: Arc::clone(self), key })
    }

    /// Whether a restore of `doc_id` is running (DSK-270, DSK-311).
    pub(crate) fn restore_in_flight(&self, ws: &WorkspaceId, doc_id: &DocId) -> bool {
        self.restores_in_flight
            .lock()
            .map(|running| running.contains(&(ws.as_str().to_string(), doc_id.as_str().to_string())))
            .unwrap_or(false)
    }

    /// The live document's state vector, when it's open. Compared as a value:
    /// its encoding follows a hash map's order.
    fn live_state_vector(&self, ws: &WorkspaceId, doc_id: &DocId) -> Option<yrs::StateVector> {
        self.sync_registry.get(ws, doc_id).map(|h| h.state_vector())
    }

    /// The stored body's version, if the document is there.
    fn stored_version(&self, ws: &WorkspaceId, doc_id: &DocId) -> Option<u64> {
        self.doc_store.get_metadata(ws, doc_id).and_then(|m| m.server_version)
    }

    /// The result of a restore of this version that `user` finished recently,
    /// if any (DSK-270): only while the document hasn't changed since
    /// (DSK-311), so a retry gets the first result and a deliberate second
    /// restore, after edits, restores. Changed means a live edit (the state
    /// vector) or a write to the stored body (its version), which is how a
    /// closed document changes.
    pub(crate) fn recent_restore(
        &self,
        ws: &WorkspaceId,
        doc_id: &DocId,
        point_id: &str,
        user: &str,
    ) -> Option<serde_json::Value> {
        let live = self.live_state_vector(ws, doc_id);
        let stored = self.stored_version(ws, doc_id);
        let mut recent = self.recent_restores.lock().ok()?;
        recent.retain(|_, r| r.at.elapsed() < RECENT_RESTORE_TTL);
        let key = (ws.as_str().to_string(), doc_id.as_str().to_string(), point_id.to_string());
        recent
            .get(&key)
            .filter(|r| r.user == user && r.server_version == stored && (live.is_none() || r.state_vector == live))
            .map(|r| r.body.clone())
    }

    /// Remember a finished restore's result for retries (DSK-270), with the
    /// state the document was left in.
    pub(crate) fn remember_restore(
        &self,
        ws: &WorkspaceId,
        doc_id: &DocId,
        point_id: &str,
        user: &str,
        body: serde_json::Value,
    ) {
        let state_vector = self.live_state_vector(ws, doc_id);
        let server_version = self.stored_version(ws, doc_id);
        if let Ok(mut recent) = self.recent_restores.lock() {
            recent.retain(|_, r| r.at.elapsed() < RECENT_RESTORE_TTL);
            recent.insert(
                (ws.as_str().to_string(), doc_id.as_str().to_string(), point_id.to_string()),
                RecentRestore { at: std::time::Instant::now(), user: user.to_string(), body, state_vector, server_version },
            );
        }
    }

    /// Flatten one dirty Y.Doc back to its JSON snapshot (JP-36). The flatten
    /// writes every page's shapes (JP-340), but we still gate on the hydrated
    /// active page: no-op if the doc isn't dirty, has no active page, was
    /// deleted, or the stored `activePageId` has diverged from what this handle
    /// hydrated (a divergence sentinel — the body we'd flatten into is no longer
    /// the one we hydrated, so we skip rather than risk clobbering it).
    pub(crate) fn snapshot_doc(&self, ws: &WorkspaceId, doc_id: &DocId, handle: &Arc<DocHandle>) {
        self.snapshot_doc_inner(ws, doc_id, handle, ProseBaseline::Sidecar, false);
    }

    /// [`Self::snapshot_doc`] for the snapshot a restore makes of the state it
    /// just put in place (DSK-311), with `restored_prose`, the writing pages
    /// holding text right after its overlay, as the guard's baseline for
    /// writing pages. Measured against the sidecar from before the restore, a
    /// version without some of today's writing pages was reported as a wipe
    /// and backed up twice. The canvas check is unchanged: its baseline is the
    /// stored body, which the restore saved before its overlay, so a restore
    /// emptying a canvas isn't reported, while a client wiping the restored
    /// canvas before this snapshot still is.
    pub(crate) fn snapshot_restored_doc(
        &self,
        ws: &WorkspaceId,
        doc_id: &DocId,
        handle: &Arc<DocHandle>,
        restored_prose: usize,
    ) {
        self.snapshot_doc_inner(ws, doc_id, handle, ProseBaseline::Restored(restored_prose), false);
    }

    /// `leave_restores`: the interval sweeper's snapshot, which leaves a
    /// document being restored to the restore (DSK-311), checked under the
    /// document's snapshot lock. Checked only before it, a sweep that reached
    /// the document just before a restore took it waited on the restore's
    /// flush, then snapshotted inside the restore.
    fn snapshot_doc_inner(
        &self,
        ws: &WorkspaceId,
        doc_id: &DocId,
        handle: &Arc<DocHandle>,
        prose_baseline: ProseBaseline,
        leave_restores: bool,
    ) {
        // One snapshot of a document at a time, from the dirty flag to the
        // last write (DSK-311): a restore's flush waits for a sweep already
        // under way, rather than finding the flag taken and its sidecar not
        // yet written. A panic once the flag is taken leaves the document
        // dirty.
        #[cfg(test)]
        let _let_go = LetGo { state: self, handle }; // Declared first: dropped after the hold.
        let mut snapshotting = SnapshotHold::take(self, handle);
        if leave_restores && self.restore_in_flight(ws, doc_id) {
            return;
        }
        if !snapshotting.take_dirty() {
            return;
        }
        self.at_window("after-take-dirty", handle);
        // A snapshot that stored the document clears the sweeper's backoff,
        // whichever flush ran it: an edit after it is saved at the next
        // sweep. One that couldn't (the document deleted, its workspace
        // closed) leaves the backoff as it was.
        if self.write_snapshot(ws, doc_id, handle, prose_baseline) {
            let failed = handle.snapshot_backoff().succeeded();
            if failed > 0 {
                log::info!(
                    "snapshot of {}/{} went through after {failed} that panicked",
                    ws.as_str(),
                    doc_id.as_str()
                );
            }
        }
    }

    /// A snapshot's writes, once it has taken its document's dirty flag
    /// ([`Self::snapshot_doc_inner`]): the sidecar, then the stored body.
    /// Whether the document is stored as it is now: either written, or the
    /// stored body found the same.
    fn write_snapshot(
        &self,
        ws: &WorkspaceId,
        doc_id: &DocId,
        handle: &Arc<DocHandle>,
        prose_baseline: ProseBaseline,
    ) -> bool {
        // A deleted document writes nothing (DSK-270): a session still open on
        // it would otherwise put a sidecar, and a version, back on disk for an
        // id that no longer exists, where nothing would ever remove them.
        if self.doc_store.is_deleted(ws, doc_id) {
            return false;
        }
        // Nor does a closed workspace's: what wasn't saved when it closed stays
        // unsaved.
        if self.doc_store.closures().check(ws).is_err() {
            return false;
        }
        // Nor a handle that is no longer the document's live state: one a
        // sweep listed before the document was deleted, and maybe restored
        // over its id since. Its state is the deleted document's. Each write
        // below checks again, holding the document's save lock, which the
        // delete holds as it closes the live state, and a restore as it stores
        // the document.
        let live = || self.sync_registry.is_current(ws, doc_id, handle);
        if !live() {
            return false;
        }

        // What is stored now: what the guard measures from, and what the writes
        // below are compared with. The index's version first: a save landing
        // between the two reads then looks out of step, and is written again.
        let listed_version = self.stored_version(ws, doc_id);
        let prior_json = self.doc_store.get_document(ws, doc_id).ok();
        let prior_sidecar = self.doc_store.load_ydoc_binary(ws, doc_id);

        // Poison guard (JP-180 shapes / JP-189 prose): if this snapshot would
        // zero a resident doc's content, copy the prior-good sidecar into the
        // recovery store *before* the binary write below overwrites it. Runs
        // ahead of every persist path so a tombstone-zeroing can't be permanent.
        // We back up + still persist (the relay can't always distinguish poison
        // from a genuine delete), so a real edit still goes through.
        let loaded_without_some = handle.take_loaded_without_some();
        let mut back_up = loaded_without_some;
        if self.poison_guard {
            let mut reason: Option<String> = None;

            // Shapes (JP-180): prior on-disk N>0 → live 0. The JSON snapshot is
            // the baseline. A legitimate select-all+delete is indistinguishable
            // here and is backed up too. DSK-306: when every shape was first
            // seen in the last few minutes, it's a drawing being undone: still
            // backed up, but not reported.
            let mut fresh_wipe: Option<usize> = None;
            // What tripped the guard, for the Sentry fingerprint.
            let mut kinds: Vec<&str> = Vec::new();
            // First sightings come from the live document, never the stored
            // body: a shape only ever saved as JSON (a REST save onto an open
            // document) was never live here, so wiping it is reported.
            let now = std::time::Instant::now();
            handle.note_live_shapes(now);
            if let Some(prior_json) = prior_json.as_ref() {
                let prior = total_shape_count(prior_json);
                let prior_ids = shape_ids_in_json(prior_json);
                if suspicious_zeroing(prior, handle.shape_count()) {
                    if handle.all_shapes_fresh(&prior_ids, now, FRESH_SHAPE_WINDOW) {
                        fresh_wipe = Some(prior);
                    } else {
                        reason = Some(format!("prior {prior} shapes → 0"));
                        kinds.push("shapes");
                    }
                }
            }

            // Prose (JP-189): ≥2 prose pages emptied at once — structurally
            // impossible from a real edit (you can only clear one focused
            // editor). The baseline is the prior *binary* sidecar. The stored
            // body stands in for one that can't serve (DSK-307): none, for a
            // document only ever saved as JSON, whose prose was never checked;
            // or one behind a JSON write it never saw (an agent writing pages
            // while the document was closed), which doesn't have them. For a
            // restore's own snapshot, it's what the restore put in place
            // (DSK-311).
            let prior_prose = match prose_baseline {
                ProseBaseline::Sidecar => prior_sidecar
                    .as_deref()
                    .filter(|bytes| {
                        !prior_json
                            .as_ref()
                            .is_some_and(|body| crate::sync::sidecar_behind_body(bytes, body))
                    })
                    .and_then(prose_count_in_binary)
                    .or_else(|| {
                        // Without binary persistence no document has a
                        // sidecar, and prose was never checked: left so.
                        self.binary_persistence
                            .then(|| prior_json.as_ref().map(crate::sync::prose_count_in_body))
                            .flatten()
                    }),
                ProseBaseline::Restored(count) => Some(count),
            };
            if let Some(prior_prose) = prior_prose {
                let current_prose = handle.prose_count();
                if suspicious_prose_zeroing(prior_prose, current_prose) {
                    let msg = format!(
                        "{prior_prose} prose pages → {current_prose} (≥2 emptied at once)"
                    );
                    reason = Some(match reason {
                        Some(shapes) => format!("{shapes}; {msg}"),
                        None => msg,
                    });
                    kinds.push("prose");
                }
            }

            // Where a test lands a write before the backup below.
            self.at_window("before-backup", handle);
            back_up |= reason.is_some() || fresh_wipe.is_some();
            if let Some(reason) = reason {
                self.snapshot_zeroing_reports.fetch_add(1, Ordering::Relaxed);
                // One Sentry issue per kind of wipe, whichever document (DSK-306).
                let kind = kinds.join("+");
                sentry::with_scope(
                    |scope| {
                        scope.set_fingerprint(Some(&["relay-snapshot-would-zero", kind.as_str()]));
                        scope.set_tag("workspace", ws.as_str());
                        scope.set_tag("doc", doc_id.as_str());
                    },
                    || {
                        log::error!(
                            "snapshot would zero {}/{} ({reason}); \
                             backing up the prior state to the recovery store first",
                            ws.as_str(),
                            doc_id.as_str(),
                        )
                    },
                );
            } else if let Some(prior) = fresh_wipe {
                self.snapshot_quiet_wipes.fetch_add(1, Ordering::Relaxed);
                log::info!(
                    "snapshot empties {}/{} of {prior} shapes, all first seen in the last {} \
                     minutes (a drawing undone); backing up the prior state to the recovery store first",
                    ws.as_str(),
                    doc_id.as_str(),
                    FRESH_SHAPE_WINDOW.as_secs() / 60,
                );
            }
        }
        if loaded_without_some {
            // An editor that has what's missing sends it again. If none comes,
            // this version is all there is of it.
            log::info!(
                "{}/{} was loaded without some of what's stored; keeping that as a version first",
                ws.as_str(),
                doc_id.as_str(),
            );
        }
        if back_up {
            let kept = self.back_up_before_wipe(ws, doc_id, prior_json.as_ref(), &live);
            self.version_points.fetch_add(kept, Ordering::Relaxed);
        }

        // JP-108: persist the whole Y.Doc as a binary sidecar *first*, before
        // the JSON path's active-page guards (which can early-return). This
        // captures every shared type — incl. prose — and preserves CRDT
        // identity across evict/rehydrate, independent of the active-page-only
        // JSON flatten below. Tagged with the doc's current serverVersion so a
        // later out-of-band JSON write can be detected on hydrate. Best-effort:
        // a write failure is logged; `dirty` is re-marked at the JSON step's
        // retry, and the next sweep rewrites both.
        let mut sidecar = None;
        let mut wrote_sidecar = false;
        if self.binary_persistence {
            let version = self
                .doc_store
                .get_metadata(ws, doc_id)
                .and_then(|m| m.server_version)
                .unwrap_or(0);
            let bytes = handle.encode_binary(version);
            self.at_window("before-sidecar-write", handle);
            let written = self.doc_store.persist_snapshot_sidecar(ws, doc_id, &bytes, &live);
            if let Err(e) = &written {
                handle.mark_dirty();
                log::warn!(
                    "binary Y.Doc snapshot failed for {}/{}: {} — will retry",
                    ws.as_str(),
                    doc_id.as_str(),
                    e
                );
            } else if written == Ok(false) {
                // Deleted, or no longer the document's live state, since the
                // checks above: nothing of this handle is written.
                return false;
            } else if self.version_interval_secs > 0 {
                // JP-185: periodic version capture. The doc was dirty (we're
                // past `take_dirty`) and the sidecar just persisted, so copy it
                // into the recovery ring when the newest point is old enough.
                let now_ms = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_millis() as u64)
                    .unwrap_or(0);
                // From the newest ordinary version: an on-demand one (opening
                // Version history) is replaced by the next opening, so it
                // mustn't hold periodic versions off (DSK-309).
                let newest = self
                    .doc_store
                    .newest_regular_recovery_point(ws, doc_id)
                    .map(|p| p.created_at);
                // Only when it changed (DSK-313): a client connecting marks
                // the document dirty with nothing to add.
                if version_point_due(newest, now_ms, self.version_interval_secs) {
                    self.capture_version_point(ws, doc_id, "periodic");
                }
            }
            wrote_sidecar = written.is_ok();
            sidecar = Some(bytes);
            // The stored body's write follows: an edit landing now is in
            // neither the sidecar just written nor, maybe, the body.
            self.at_window("after-sidecar-write", handle);
        }

        let Some(page) = handle.page_id() else { return wrote_sidecar };
        let mut json = match self.doc_store.get_document(ws, doc_id) {
            Ok(json) => json,
            // Doc deleted out from under us → nothing to persist.
            Err(_) => return wrote_sidecar,
        };
        // The body is written back below: a change landing now is in it as
        // it was read.
        self.at_window("after-body-read", handle);
        // Divergence guard (JP-340): the flatten writes all pages, but we only
        // persist when the stored active page still matches what we hydrated —
        // a mismatch means the JSON body drifted from what's resident (e.g. the
        // active page was deleted, which evicts). Leaves `dirty` cleared so we
        // don't spin; a later edit re-marks it.
        let stored_page = json.get("activePageId").and_then(|v| v.as_str());
        if stored_page != Some(page) {
            log::debug!(
                "snapshot skipped (active page diverged: stored={:?} hydrated={}) {}/{}",
                stored_page,
                page,
                ws.as_str(),
                doc_id.as_str()
            );
            return wrote_sidecar;
        }
        if !handle.flatten_into(&mut json) {
            // Page object missing in the body — treat like divergence.
            return wrote_sidecar;
        }
        // JP-278: the flatten above writes shapes + prose but never the
        // top-level `blobReferences` array the relay refcounts against — so a
        // collab-edited doc's file/image blobs would look unreferenced and get
        // GC-reclaimed (and be invisible to JP-232 recovery). Derive the refs
        // from the flattened content, persist them in the body (so a cold
        // reader / reconstruct-from-docs sees them), and update the live
        // refcount (which also fires the JP-232 ledger write).
        let blob_refs = crate::api::collect_blob_references(&json);
        json["blobReferences"] =
            serde_json::Value::Array(blob_refs.iter().cloned().map(serde_json::Value::String).collect());
        if let Err(e) = self
            .blob_store
            .sync_doc_refs(ws, doc_id.as_str(), blob_refs.into_iter().collect())
        {
            log::warn!(
                "JP-278 snapshot blob-ref sync failed for {}/{}: {}",
                ws.as_str(),
                doc_id.as_str(),
                e
            );
        }
        // Nothing changed but the times a flatten stamps: someone read the
        // document (DSK-313). Writing those would list it as edited just now,
        // call its published copy out of date, and have every offline copy
        // downloaded again. Three cases write the body all the same:
        // - its version isn't the index's, after a save cut short between the
        //   two: writing it brings them back in step;
        // - its sidecar did change (a document's first, say): eviction waits
        //   for a body's upload, which follows its sidecar's (JP-231);
        // - its last upload isn't confirmed, and only a write tries again.
        // In the last two the document's time stays as it was.
        let in_step = |stored: &serde_json::Value| stored.get("serverVersion").and_then(|v| v.as_u64()) == listed_version;
        if let Some(stored) = prior_json.filter(|stored| in_step(stored) && crate::sync::says_the_same(stored, &json)) {
            let same_sidecar = sidecar.is_none_or(|now| {
                prior_sidecar.is_some_and(|before| crate::sync::same_document(&before, &now))
            });
            if same_sidecar && !self.doc_store.upload_unconfirmed(ws, doc_id) {
                return true;
            }
            json["modifiedAt"] = stored["modifiedAt"].clone();
        }
        match self.doc_store.persist_snapshot(ws, json, &live) {
            // Deleted, or no longer the document's live state, since the
            // checks above: nothing more is written, and a delete removed a
            // sidecar written before it.
            Ok(None) => false,
            Ok(Some(written_size)) => {
                // JP-443: a collaborative flush is NEVER refused (the edits are
                // already CRDT-merged) — but a doc growing past the configured
                // per-document ceiling is worth observing. Config-only check:
                // no claims exist mid-session on this path.
                let cap = self.tenancy.limits.max_doc_bytes;
                if cap > 0 && written_size > cap {
                    self.doc_over_cap_snapshots.fetch_add(1, Ordering::Relaxed);
                    log::warn!(
                        "snapshot for {}/{} is {} bytes (over the {}-byte document ceiling) — persisted anyway",
                        ws.as_str(),
                        doc_id.as_str(),
                        written_size,
                        cap
                    );
                }
                true
            }
            Err(e) => {
                // Retry on the next tick rather than dropping the edit.
                handle.mark_dirty();
                log::warn!(
                    "snapshot persist failed for {}/{}: {} — will retry",
                    ws.as_str(),
                    doc_id.as_str(),
                    e
                );
                wrote_sidecar
            }
        }
    }

    /// Keep the state a snapshot is about to empty as versions (JP-180): the
    /// sidecar as it is, and the stored body as well whenever the sidecar
    /// doesn't hold it (DSK-307). A document only ever saved as JSON has no
    /// sidecar; one can also be corrupt, poisoned (the hydrate rejected it),
    /// behind a JSON write it never saw, or fail to be kept. Each time, before,
    /// nothing restorable of the body was kept, and the flatten then overwrote
    /// it. Returns how many versions were kept. Each is kept holding the
    /// document's save lock, only while `live` says the snapshot's handle is
    /// still the document's live state, as the snapshot's writes are.
    fn back_up_before_wipe(
        &self,
        ws: &WorkspaceId,
        doc_id: &DocId,
        prior_json: Option<&serde_json::Value>,
        live: &dyn Fn() -> bool,
    ) -> u64 {
        let sidecar = self.doc_store.load_ydoc_binary(ws, doc_id);
        let holds_body = sidecar
            .as_deref()
            .and_then(|bytes| crate::sync::sidecar_holds_body(bytes, prior_json.unwrap_or(&serde_json::Value::Null)));
        let mut kept = 0;
        // The sidecar, from the bytes just judged, unless it doesn't read back
        // as a document: a version of that would only fail to restore.
        if let (Some(bytes), Some(_)) = (sidecar.as_deref(), holds_body) {
            if self.doc_store.push_snapshot_recovery_point(ws, doc_id, bytes, live) {
                kept += 1;
            }
        }
        if kept > 0 && holds_body == Some(true) {
            return kept;
        }
        // Without binary persistence, versions are sidecar copies alone, and
        // no document has a sidecar: left so.
        let (true, Some(body)) = (self.binary_persistence, prior_json) else {
            return kept;
        };
        let version = self
            .doc_store
            .get_metadata(ws, doc_id)
            .and_then(|m| m.server_version)
            .unwrap_or(0);
        if self
            .doc_store
            .push_snapshot_recovery_point(ws, doc_id, &crate::sync::sidecar_from_body(body, version), live)
        {
            kept += 1;
        }
        kept
    }

    /// Snapshot every resident dirty doc (JP-36). Driven by the graceful
    /// shutdown flush, which first waits a while for restores running to end
    /// ([`Self::wait_for_restores`]); the interval sweeper uses
    /// [`Self::sweep_snapshots`]. A snapshot that panics is logged, and the
    /// flush carries on with the others. Stopped there, it left the documents
    /// after it unsaved, and the shutdown skipped draining the upload queue;
    /// and a document whose snapshot keeps panicking stays dirty
    /// ([`SnapshotHold`]), so every shutdown reached it.
    pub(crate) fn snapshot_all(&self) {
        for ((ws, doc_id), handle) in self.sync_registry.entries() {
            let snapshot = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                self.snapshot_doc(&ws, &doc_id, &handle)
            }));
            if let Err(panic) = snapshot {
                log::error!(
                    "shutdown snapshot of {}/{} panicked; its edits since the last save aren't saved: {}",
                    ws.as_str(),
                    doc_id.as_str(),
                    panic_message(&panic)
                );
            }
        }
    }

    /// The interval sweeper's pass (JP-36): every resident dirty doc but one
    /// being restored, which stays dirty and is the restore's to snapshot
    /// (DSK-311). A sweep inside a restore's window took the dirty flag, so
    /// the restore's own snapshot did nothing: the sidecar kept the old version
    /// tag while the stored body moved on, and the next hydrate could drop a
    /// peer's edit made after the restore. It could also compare the
    /// half-restored document with the stored body and report a wipe.
    pub(crate) fn sweep_snapshots(&self, tick: std::time::Duration) {
        let cap = backoff_cap(tick);
        // The documents clients are joined to, read once for the pass. An open
        // one no client is joined to, with nothing left unsaved once it's
        // flushed, is closed (one a leave left open while it kept changing, or
        // after a flush that failed), decided as a leave's close is. While the
        // map is being changed, each is left to that decision.
        let in_use = self.docs_in_use_now();
        for ((ws, doc_id), handle) in self.sync_registry.entries() {
            if self.restore_in_flight(&ws, &doc_id) {
                continue;
            }
            // A document whose snapshot keeps panicking is left alone for a
            // while: every try was reported, and could rewrite and upload its
            // sidecar.
            let backoff = handle.snapshot_backoff();
            if backoff.skip() {
                continue;
            }
            // Checked again under the document's snapshot lock, which a
            // restore that took the document meanwhile may hold. A snapshot
            // that panics leaves its document dirty ([`SnapshotHold`]), and
            // this sweep carries on with the others.
            let snapshot = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                self.snapshot_doc_inner(&ws, &doc_id, &handle, ProseBaseline::Sidecar, true)
            }));
            // One that writes the document clears the backoff, whichever
            // flush it is ([`Self::snapshot_doc_inner`]).
            if let Err(panic) = snapshot {
                let (ws, doc) = (ws.as_str(), doc_id.as_str());
                let (failures, left_for) = backoff.failed(cap);
                let panic = panic_message(&panic);
                if failures == 1 {
                    log::error!("snapshot of {ws}/{doc} panicked; it stays dirty, left for {left_for} sweep(s): {panic}");
                } else {
                    log::warn!("snapshot of {ws}/{doc} panicked again, {failures} in a row; left for {left_for} sweeps: {panic}");
                }
            } else if in_use.as_ref().is_none_or(|used| !used.contains(&(ws.clone(), doc_id.clone()))) {
                self.sync_registry.close_if_unchanged(&ws, &doc_id, &handle, || self.unused_now(&ws, &doc_id, true));
            }
        }
    }

    /// One pass of the sweeper: flatten dirty Y.Docs first (JP-36), when
    /// snapshots are on (`snapshots`, the sweeper's tick), then reclaim cold,
    /// R2-confirmed docs from the volume cache (JP-231), then reclaim deferred
    /// orphans whose grace has elapsed (JP-127 follow-up; no-op when grace is
    /// 0 or nothing is pending). Each runs on its own, and one that keeps
    /// panicking is left for a while by its own backoff, from the sweeper's
    /// `backoffs` ([`sweep_passes`]).
    pub(crate) fn sweep(&self, snapshots: Option<std::time::Duration>, doc_cache_max_bytes: u64, backoffs: &PassBackoffs) {
        let passes: [(&str, &SweepBackoff, &dyn Fn()); 3] = [
            ("snapshot", &backoffs.snapshot, &|| {
                if let Some(tick) = snapshots {
                    self.sweep_snapshots(tick);
                }
            }),
            ("volume-cache", &backoffs.volume_cache, &|| self.evict_cold_docs_if_over_budget(doc_cache_max_bytes)),
            ("orphan-reclaim", &backoffs.orphan_reclaim, &|| {
                let reclaimed = self.blob_store.reclaim_expired_orphans();
                if reclaimed > 0 {
                    log::info!("sweeper reclaimed {} expired orphan blob(s)", reclaimed);
                }
            }),
        ];
        sweep_passes(&passes, backoffs.cap);
    }

    /// Make a document's binary state current before a version is taken
    /// (DSK-311), and return its handle, whether it was open, and its state
    /// vector as the flush began. An open document's session is flushed. A
    /// closed one is opened from its stored body and flushed: writes made
    /// while it was closed (an agent writing to it, a REST save) reach only the
    /// stored body, and a version copies the sidecar, so without this a
    /// restore could replace them with no version holding them. None when the
    /// document isn't there.
    ///
    /// The state vector is read before the sidecar is encoded, so a version
    /// taken from that sidecar holds at least that state. A client's edit
    /// landing later, during the fsynced write of the stored body that follows
    /// the sidecar, moves the handle past it, which is how a restore knows to
    /// keep that edit too ([`Self::keep_edits_since`]). Read after the flush,
    /// the edit would count as kept, and no version would hold it.
    pub(crate) fn flush_for_version(
        &self,
        ws: &WorkspaceId,
        doc_id: &DocId,
    ) -> Option<(Arc<DocHandle>, bool, yrs::StateVector)> {
        if let Some(handle) = self.sync_registry.get(ws, doc_id) {
            let flushed = handle.state_vector();
            self.snapshot_doc(ws, doc_id, &handle);
            return Some((handle, true, flushed));
        }
        let handle = self.open_doc(ws, doc_id).ok()?;
        let flushed = handle.state_vector();
        handle.mark_dirty();
        self.snapshot_doc(ws, doc_id, &handle);
        Some((handle, false, flushed))
    }

    /// JP-231: bound the doc volume to a working-set LRU cache. When the local
    /// document footprint exceeds `max_bytes`, evict the coldest docs that are
    /// **confirmed mirrored to R2** (`mirrored_gen >= local_gen`) and **not
    /// resident** in the sync registry, down to an 85% low-water mark. Evicted
    /// docs keep their index entry and restore from R2 on next touch (JP-200).
    /// `max_bytes == 0` disables eviction. Driven by the snapshot sweeper.
    pub(crate) fn evict_cold_docs_if_over_budget(&self, max_bytes: u64) {
        if max_bytes == 0 {
            return;
        }
        let used = self.doc_store.cache_bytes();
        // Sanity line so the cache footprint is visible in the logs every sweep.
        log::info!(
            "JP-231 doc cache: {} / {} bytes ({} docs resident)",
            used,
            max_bytes,
            self.doc_store.cache_present_count()
        );
        if used <= max_bytes {
            return;
        }
        let low_water = max_bytes / 100 * 85;
        let snapshot = self.doc_store.cache_snapshot();
        // A document being opened counts too: it's about to be resident, and
        // its snapshots will read and write its body on the volume.
        let resident: HashSet<(WorkspaceId, DocId)> = self.sync_registry.open_or_opening().into_iter().collect();
        let victims = documents::select_victims(&snapshot, &resident, max_bytes, low_water);
        if victims.is_empty() {
            log::info!(
                "JP-231 doc cache over budget ({} > {} bytes) but no evictable docs \
                 (all resident or pending mirror); auto-extend is the safety net",
                used,
                max_bytes
            );
            return;
        }
        let mut freed = 0u64;
        for (ws, doc_id, _) in &victims {
            freed += self.doc_store.evict_doc_files(ws, doc_id);
        }
        log::info!(
            "JP-231 eviction: dropped {} cold doc(s), freed {} bytes; cache now {} / {} bytes",
            victims.len(),
            freed,
            self.doc_store.cache_bytes(),
            max_bytes
        );
    }

    /// Broadcast a synthetic `DocEvent` to every authenticated client.
    /// Used by REST `/api/docs` write paths so connected sync clients
    /// reload the affected doc — mirrors `handle_doc_save` in the WS path.
    /// Announce a delete to the members who could read the document (DSK-269).
    ///
    /// `former` is the document's metadata from before the delete: the store
    /// no longer has it, so the readers are worked out from this copy. Without
    /// it (the caller couldn't read it first), the event goes to the clients
    /// joined to the document, who were let in by a read check. The event
    /// itself names only the document's id.
    pub(crate) fn emit_doc_deleted(
        &self,
        ws: &WorkspaceId,
        doc_id: &DocId,
        user_id: Option<String>,
        former: Option<DocumentMetadata>,
    ) {
        let event = DocEvent {
            event_type: DocEventType::Deleted,
            doc_id: doc_id.clone(),
            metadata: None,
            user_id: user_id.unwrap_or_else(|| "system".to_string()),
        };
        let target = match former {
            Some(meta) => BroadcastTarget::FormerDocReaders(ws.clone(), Arc::new(meta)),
            None => BroadcastTarget::Doc(ws.clone(), doc_id.clone()),
        };
        if let Ok(data) = encode_message(MESSAGE_DOC_EVENT, &event) {
            let _ = self.broadcast_tx.send(BroadcastMessage {
                target,
                exclude_client: None,
                data,
            });
        }
    }

    pub(crate) fn emit_doc_event(
        &self,
        ws: &WorkspaceId,
        doc_id: &DocId,
        event_type: DocEventType,
        user_id: Option<String>,
    ) {
        let metadata = self.doc_store.get_metadata(ws, doc_id);
        let event = DocEvent {
            event_type,
            doc_id: doc_id.clone(),
            metadata,
            user_id: user_id.unwrap_or_else(|| "system".to_string()),
        };
        if let Ok(data) = encode_message(MESSAGE_DOC_EVENT, &event) {
            // DOC_EVENT carries DocumentMetadata (name, shares, owner), so it
            // is scoped twice: to the originating workspace (so beta's clients
            // don't see alpha's saves) and, within it, to the members who may
            // actually read the document (JP-457 — otherwise a private
            // document's title is broadcast to the whole workspace).
            let _ = self.broadcast_tx.send(BroadcastMessage {
                target: BroadcastTarget::WorkspaceDocReaders(ws.clone(), doc_id.clone()),
                exclude_client: None,
                data,
            });
        }
    }

    /// Tear down a document's public projection (JP-470): remove the registry
    /// entry + local artifact files, best-effort delete the public objects,
    /// and re-mirror the registry so the meter stays correct on cold machines.
    ///
    /// Hydrates the registry FIRST — on a cold machine (empty local volume,
    /// state only in the object-store mirror) an unhydrated registry would
    /// make the removal a silent no-op: the artifact keeps serving, and
    /// `remove_published`'s empty-registry default would be persisted over the
    /// real mirror by the closing PUT, resurrecting nothing and erasing the
    /// meter for every OTHER published doc in the workspace.
    ///
    /// The single removal seam for every path that ends a publication —
    /// document delete, restore retirement, and explicit unpublish. Only the
    /// registry write can fail (`Err`); object-store cleanup is best-effort
    /// (a failed object delete leaves an orphan nothing can reach — the
    /// registry entry is gone — overwritten by any future publish under the
    /// same id). Lifecycle callers log and continue; unpublish surfaces the
    /// `Err` as its 500.
    pub(crate) async fn teardown_publish(
        &self,
        ws: &WorkspaceId,
        doc_id: &DocId,
    ) -> Result<Option<crate::server::publish::PublishedEntry>, String> {
        // DSK-296: a cold workspace first, so restoring its ledger later can't
        // bring back the hold of the copy this ends.
        let mut registry = self.ensure_workspace_restored(ws).await;
        if registry.is_ok() {
            registry = self.ensure_workspace_published_local(ws).await.map_err(WorkspaceUnavailable::from);
        }
        let removed = match registry {
            Ok(()) => self.doc_store.remove_published(ws, doc_id),
            // Whether there's a copy isn't known, so it's ended as if there
            // were (DSK-314). The REST handlers refuse before it comes to this.
            Err(_) => Err("the published registry can't be read right now".to_string()),
        };
        // Registry-write failure can land AFTER the in-memory removal, so on
        // `Err` the object-store state is unknown — and every teardown caller
        // means this publication is ending, so deleting the (idempotent)
        // objects is always right. Skipping them here would let a cold boot
        // from the un-rewritten mirror serve a deleted doc's artifact forever.
        let cleanup_objects = !matches!(&removed, Ok(None));
        if cleanup_objects {
            if let Some(s3) = &self.s3 {
                for suffix in ["json", "manifest.json"] {
                    let key = s3.doc_public_key(ws, doc_id, suffix);
                    if let Err(e) = s3.delete_object_at(&key).await {
                        log::warn!("publish teardown DELETE failed for {}: {}", key, e);
                    }
                }
            }
        }
        // DSK-296: the copy is ending (an `Err` above still ends it), so it no
        // longer holds the files it listed; what only it listed is released.
        if let Err(e) = self.blob_store.release_published_refs(ws, doc_id.as_str()) {
            log::warn!(
                "publish teardown: releasing {}/{}'s published files failed: {}",
                ws.as_str(),
                doc_id.as_str(),
                e
            );
        }
        let removed = removed?;
        if removed.is_none() {
            return Ok(None);
        }
        if let Some(s3) = &self.s3 {
            if let Some(bytes) = self.doc_store.read_workspace_published_bytes(ws) {
                let key = s3.workspace_published_key(ws);
                if let Err(e) = s3.put_object_at(&key, bytes, "application/json").await {
                    log::warn!("published registry mirror PUT failed for {}: {}", key, e);
                }
            }
        }
        log::info!(
            "publish teardown: removed public projection for {}/{}",
            ws.as_str(),
            doc_id.as_str()
        );
        Ok(removed)
    }

    /// Shared post-delete side effects (JP-350): tear down the doc's public
    /// projection (JP-470 — a deleted document's published artifact must stop
    /// serving no matter which surface deleted it), broadcast a `Deleted` doc
    /// event (so connected clients leave/Trash the doc), and release the doc's
    /// blob references for GC (JP-120). The store delete itself is the
    /// caller's responsibility, and closes the live handle as it deletes
    /// ([`DocumentStore::delete_document`]) — this runs the identical
    /// follow-up for the REST `delete_doc_handler`, the MCP `delete_document`
    /// tool, and the recovery-restore retirement so the paths can't drift.
    pub(crate) async fn after_doc_deleted(
        &self,
        ws: &WorkspaceId,
        doc_id: &DocId,
        user_id: Option<String>,
        former: Option<DocumentMetadata>,
    ) {
        if let Err(e) = self.teardown_publish(ws, doc_id).await {
            // Deliberately non-fatal: the document is already gone from the
            // store, so a dangling registry entry only overstates the meter
            // until the next successful teardown/publish rewrites it.
            log::warn!(
                "publish teardown failed for {}/{}: {}",
                ws.as_str(),
                doc_id.as_str(),
                e
            );
        }
        self.emit_doc_deleted(ws, doc_id, user_id, former);
        if let Err(e) = self.blob_store.release_doc_refs(ws, doc_id.as_str()) {
            log::warn!(
                "blob doc-ref release failed for {}/{}: {}",
                ws.as_str(),
                doc_id.as_str(),
                e
            );
        }
    }
}

/// The snapshot sweeper's loop (JP-36): one `sweep` per tick, until the ticks
/// end. A sweep that panics is logged, and the next tick sweeps again: the
/// panic used to end the sweeper for the life of the process, and dirty
/// documents were then saved only as their last client left. The sweep runs
/// on the async worker, as one sequence: its passes check, then act, and on a
/// one-worker runtime nothing else of the relay lands in between.
async fn run_sweeper<T>(mut ticks: impl futures_util::Stream<Item = T> + Unpin, sweep: impl Fn()) {
    while ticks.next().await.is_some() {
        if let Err(panic) = std::panic::catch_unwind(std::panic::AssertUnwindSafe(&sweep)) {
            log::error!("snapshot sweep panicked: {}", panic_message(&panic));
        }
    }
}

/// Run the sweeper's passes in turn, each on its own: a pass that panics is
/// logged, and the passes after it run all the same. Caught for the whole
/// sweep, a volume-cache pass that panicked at every tick also kept the
/// orphan reclaim from ever running. A pass that keeps panicking is left for
/// twice as many sweeps after each failure, up to `cap`, by its own backoff,
/// which holds up no other pass: tried at every tick, it was reported twice
/// at every tick, some 17,000 times a day at the default ten seconds.
fn sweep_passes(passes: &[(&str, &SweepBackoff, &dyn Fn())], cap: u32) {
    for (name, backoff, pass) in passes {
        if backoff.skip() {
            continue;
        }
        match std::panic::catch_unwind(std::panic::AssertUnwindSafe(pass)) {
            Ok(()) => {
                let failed = backoff.succeeded();
                if failed > 0 {
                    log::info!("the sweeper's {name} pass went through after {failed} that panicked");
                }
            }
            Err(panic) => {
                let (failures, left_for) = backoff.failed(cap);
                let panic = panic_message(&panic);
                if failures == 1 {
                    log::error!("the sweeper's {name} pass panicked; left for {left_for} sweep(s): {panic}");
                } else {
                    log::warn!("the sweeper's {name} pass panicked again, {failures} in a row; left for {left_for} sweeps: {panic}");
                }
            }
        }
    }
}

/// The sweeper's passes' backoffs, one each ([`sweep_passes`]), kept by the
/// sweeper from one sweep to the next.
pub(crate) struct PassBackoffs {
    /// The most sweeps a pass is left for: about an hour of them.
    cap: u32,
    snapshot: SweepBackoff,
    volume_cache: SweepBackoff,
    orphan_reclaim: SweepBackoff,
}

impl PassBackoffs {
    /// For a sweep every `tick`.
    pub(crate) fn new(tick: std::time::Duration) -> Self {
        Self {
            cap: backoff_cap(tick),
            snapshot: SweepBackoff::default(),
            volume_cache: SweepBackoff::default(),
            orphan_reclaim: SweepBackoff::default(),
        }
    }
}

/// The most sweeps the sweeper leaves work that keeps panicking (a
/// document's snapshot, or one of its passes), at a sweep every `tick`:
/// about an hour of them.
fn backoff_cap(tick: std::time::Duration) -> u32 {
    u32::try_from(3600 / tick.as_secs().max(1)).unwrap_or(u32::MAX).max(1)
}

/// WebSocket server manager
pub struct WebSocketServer {
    /// Whether the server is currently running
    running: Arc<AtomicBool>,
    /// The port the server is running on (0 if not running)
    port: Arc<AtomicU16>,
    /// Shutdown signal sender
    shutdown_tx: RwLock<Option<tokio::sync::oneshot::Sender<()>>>,
    /// Server state for connected clients
    state: Arc<RwLock<Option<Arc<ServerState>>>>,
    /// Server configuration
    config: RwLock<ServerConfig>,
    /// App data directory for document storage
    app_data_dir: RwLock<Option<PathBuf>>,
    /// Blob byte-storage config (`[storage]`): backend selector + S3/R2
    /// connection details. Set via [`set_storage`] before [`start`].
    storage: RwLock<StorageConfig>,
    /// OIDC auth bundle (JWKS cache + revocation set + validator
    /// config). Set via [`set_auth`] before [`start`]; the cache's
    /// background refresh task is owned by `main.rs`.
    auth: RwLock<Option<OidcAuthState>>,
    /// Optional shared secret for the revocation push endpoint.
    revocation_push_bearer: RwLock<Option<String>>,
    /// Region this relay runs in (e.g. `yyz`). Used to enforce
    /// `wsp[].region` matching on inbound tokens.
    relay_region: RwLock<String>,
    /// Tenancy + per-workspace limits (Phase 21.3 + 21.5).
    tenancy: RwLock<TenancyConfig>,
    /// Persistence (JP-36): snapshot-sweeper cadence. Read in `start()`.
    sync_config: RwLock<SyncConfig>,
    /// Handle to the JP-36 snapshot sweeper task, aborted on `stop()` after the
    /// final flush.
    snapshot_task: RwLock<Option<tokio::task::JoinHandle<()>>>,
    /// Shared per-workspace write limiter; lazily constructed by
    /// `build_write_limiter`. Both `ServerState` (WS path) and
    /// `McpServer` (MCP path) hold an `Arc` to the same instance so
    /// per-tenant accounting is consistent across subsystems.
    /// Phase 21.3.
    write_limiter: RwLock<Option<Arc<WorkspaceWriteLimiter>>>,
    /// DSK-232: connection deadlines handed to `ServerState` in `start()`.
    client_deadlines: RwLock<ClientDeadlines>,
    /// DSK-73: shutdown timing handed to `ServerState` in `start()`.
    shutdown_timing: RwLock<ShutdownTiming>,
    /// How long a close waits for writes under way, handed to `ServerState`
    /// in `start()`.
    close_wait: RwLock<std::time::Duration>,
    /// Shared panic counter handed out to subsystems (MCP) and read
    /// by `/metrics`. Constructed once per `WebSocketServer` instance
    /// so the relay binary's `WebSocketServer` and `McpServer` see
    /// the same atomic. Phase 21.2.
    panic_count: Arc<AtomicU64>,
    /// Shared per-workspace write-limiter rejection counter. Incremented
    /// whenever a CRDT/MCP write is throttled by the token bucket, and
    /// read by `/metrics`. Same shared-`Arc` pattern as `panic_count` so
    /// WS and MCP rejections aggregate into one pod-level counter. This
    /// is the observability signal for the internal save/write fair-use
    /// rate limit (not a billed axis).
    rate_limit_rejections: Arc<AtomicU64>,
    /// When true, each `/metrics` scrape also logs a per-workspace
    /// metering snapshot at debug level. Mirrors
    /// `config.observability.metering_debug_log`; set before `start()`.
    metering_debug_log: AtomicBool,
    /// When true, the document listing + WS join enforce per-document access
    /// (JP-370). Mirrors `config.permissions.enforce_private_docs`; set before
    /// `start()`. Default off (workspace-scoped access).
    enforce_private_docs: AtomicBool,
    /// MCP-owned state for folding `/mcp` onto this public listener
    /// (JP-210, `[mcp] expose = "public"`). Set via
    /// [`set_mcp_public_mount`] before `start()`; `start()` takes it and
    /// merges the MCP router into the main router before binding. `None`
    /// (the default, and in every test) leaves the public surface
    /// MCP-free — the loopback `McpServer` is the only path.
    mcp_public_mount: RwLock<Option<crate::mcp::PublicMount>>,
    /// DEBUG-only panic-injection trigger; see ServerState.
    #[cfg(debug_assertions)]
    panic_tenant_trigger: RwLock<Option<WorkspaceId>>,
}

impl Default for WebSocketServer {
    fn default() -> Self {
        Self::new()
    }
}

impl WebSocketServer {
    pub fn new() -> Self {
        Self {
            running: Arc::new(AtomicBool::new(false)),
            port: Arc::new(AtomicU16::new(0)),
            shutdown_tx: RwLock::new(None),
            state: Arc::new(RwLock::new(None)),
            config: RwLock::new(ServerConfig::default()),
            app_data_dir: RwLock::new(None),
            storage: RwLock::new(StorageConfig::default()),
            auth: RwLock::new(None),
            revocation_push_bearer: RwLock::new(None),
            relay_region: RwLock::new("default".to_string()),
            tenancy: RwLock::new(TenancyConfig::default()),
            sync_config: RwLock::new(SyncConfig::default()),
            snapshot_task: RwLock::new(None),
            write_limiter: RwLock::new(None),
            client_deadlines: RwLock::new(ClientDeadlines::default()),
            shutdown_timing: RwLock::new(ShutdownTiming::default()),
            close_wait: RwLock::new(CLOSE_WAIT),
            panic_count: Arc::new(AtomicU64::new(0)),
            rate_limit_rejections: Arc::new(AtomicU64::new(0)),
            metering_debug_log: AtomicBool::new(false),
            enforce_private_docs: AtomicBool::new(false),
            mcp_public_mount: RwLock::new(None),
            #[cfg(debug_assertions)]
            panic_tenant_trigger: RwLock::new(None),
        }
    }

    /// Provide the MCP-owned state so `start()` folds `/mcp` + the RFC 9728
    /// discovery doc onto this public listener (JP-210). Must precede
    /// `start()`. Only the relay binary, when `[mcp] expose = "public"`, calls
    /// this; leaving it unset (the default) keeps MCP off the public surface.
    pub async fn set_mcp_public_mount(&self, mount: crate::mcp::PublicMount) {
        *self.mcp_public_mount.write().await = Some(mount);
    }

    /// Enable/disable the per-workspace metering debug-log on each
    /// `/metrics` scrape. Called during startup from
    /// `config.observability.metering_debug_log`. Must precede `start()`.
    pub fn set_metering_debug_log(&self, enabled: bool) {
        self.metering_debug_log.store(enabled, Ordering::Relaxed);
    }

    /// JP-370: enable per-document access enforcement on the read paths.
    /// Mirrors `config.permissions.enforce_private_docs`; call before `start()`.
    pub fn set_enforce_private_docs(&self, enabled: bool) {
        self.enforce_private_docs.store(enabled, Ordering::Relaxed);
    }

    /// Replace the tenancy config (called during startup from
    /// `relay.toml` + CLI overrides). Must be called before `start()`.
    pub async fn set_tenancy(&self, tenancy: TenancyConfig) {
        *self.tenancy.write().await = tenancy;
    }

    /// DSK-232: replace the connection deadlines. Must precede `start()`. The
    /// defaults suit production; tests shorten them.
    #[doc(hidden)]
    pub async fn set_client_deadlines(&self, deadlines: ClientDeadlines) {
        *self.client_deadlines.write().await = deadlines;
    }

    /// DSK-73: replace the shutdown timing. Must precede `start()`. The
    /// defaults suit production; tests shorten them.
    #[doc(hidden)]
    pub async fn set_shutdown_timing(&self, timing: ShutdownTiming) {
        *self.shutdown_timing.write().await = timing;
    }

    /// Replace how long closing a workspace waits for the writes to its
    /// objects already under way before it answers "try again". Must precede
    /// `start()`. The default suits production; tests shorten it.
    #[doc(hidden)]
    pub async fn set_close_wait(&self, wait: std::time::Duration) {
        *self.close_wait.write().await = wait;
    }

    /// Replace the persistence config (JP-36). Must precede `start()`.
    pub async fn set_sync_config(&self, sync: SyncConfig) {
        *self.sync_config.write().await = sync;
    }

    /// Get-or-build the shared per-workspace write limiter from the
    /// current tenancy limits. `main.rs` calls this *before* `start()`
    /// to hand the same `Arc` to `McpServer::new`; `start()` then
    /// reuses the cached value so both subsystems meter against one
    /// bucket. Phase 21.3.
    pub async fn build_write_limiter(&self) -> Arc<WorkspaceWriteLimiter> {
        {
            let cached = self.write_limiter.read().await;
            if let Some(l) = cached.as_ref() {
                return l.clone();
            }
        }
        let limits = self.tenancy.read().await.limits.clone();
        let fresh = Arc::new(build_workspace_limiter(
            limits.writes_per_sec,
            limits.writes_burst,
        ));
        *self.write_limiter.write().await = Some(fresh.clone());
        fresh
    }

    /// Handle to the shared panic counter. Used by `main.rs` to wire
    /// the same atomic into the MCP server so both subsystems' panics
    /// surface at the WS `/metrics` endpoint. Phase 21.2.
    pub fn panic_counter_handle(&self) -> Arc<AtomicU64> {
        self.panic_count.clone()
    }

    /// Handle to the shared write-limiter rejection counter. Wired into
    /// the MCP server (same as `panic_counter_handle`) so MCP write
    /// throttles and WS write throttles increment one atomic.
    pub fn rate_limit_rejections_handle(&self) -> Arc<AtomicU64> {
        self.rate_limit_rejections.clone()
    }

    /// Handle to the authoritative Y.Doc registry (JP-34). Lives on
    /// `ServerState`, so this is valid only **after** `start()`. `main.rs`
    /// hands it to `McpServer::new` so MCP shape writes hit the same live
    /// docs the WS path serves (JP-35).
    pub async fn sync_registry_handle(&self) -> Arc<DocRegistry> {
        self.state
            .read()
            .await
            .as_ref()
            .expect("sync_registry_handle() requires start() first")
            .sync_registry
            .clone()
    }

    /// Handle to the blob bookkeeping store (index/ACL/refs). Valid only after
    /// `start()`. `main.rs` hands it to `McpServer::new` so the MCP file tools
    /// (JP-430) read the same metadata + gates the REST blob surface uses.
    pub async fn blob_store_handle(&self) -> Arc<BlobStore> {
        self.state
            .read()
            .await
            .as_ref()
            .expect("blob_store_handle() requires start() first")
            .blob_store()
            .clone()
    }

    /// Handle to the S3/R2 byte store — `None` under the filesystem backend.
    /// Valid only after `start()`. The MCP `get_file` tool mints presigned GET
    /// URLs through it (JP-430), same as the REST `download-url` handler.
    pub async fn s3_backend_handle(&self) -> Option<Arc<S3Backend>> {
        self.state
            .read()
            .await
            .as_ref()
            .expect("s3_backend_handle() requires start() first")
            .s3_backend()
            .cloned()
    }

    /// The blob-write handle bundle the MCP `add_file` preflight needs (JP-430
    /// E3): the shared ingest client + upload gate plus the tenancy blob
    /// limits, so an MCP upload observes the same SSRF allowlist, size
    /// ceiling, concurrency bound, and quota fallback as the REST blob
    /// surface. Valid only after `start()`.
    pub async fn blob_write_handles(&self) -> crate::mcp::BlobWriteHandles {
        let guard = self.state.read().await;
        let state = guard
            .as_ref()
            .expect("blob_write_handles() requires start() first");
        crate::mcp::BlobWriteHandles {
            http: state.ingest_http_client().clone(),
            gate: state.blob_upload_gate().clone(),
            allowed_hosts: state.blob_ingest_allowed_hosts().to_vec(),
            max_blob_bytes: state.max_blob_bytes(),
            fallback_quota_bytes: state.tenancy.limits.storage_quota_bytes,
            fallback_max_doc_bytes: state.tenancy.limits.max_doc_bytes,
        }
    }

    /// A synchronous sink that broadcasts a framed CRDT update to the clients
    /// joined to `(workspace, doc)` — the relay-originated counterpart of an
    /// inbound SYNC frame's rebroadcast. Wired into the MCP write path so an
    /// MCP-authored change reaches connected editors as a normal sync frame
    /// they merge (no reload). Valid only after `start()`. JP-35.
    pub async fn doc_update_broadcaster(
        &self,
    ) -> Arc<dyn Fn(&WorkspaceId, &DocId, Vec<u8>) + Send + Sync> {
        let tx = self
            .state
            .read()
            .await
            .as_ref()
            .expect("doc_update_broadcaster() requires start() first")
            .broadcast_tx
            .clone();
        Arc::new(move |ws: &WorkspaceId, doc_id: &DocId, framed: Vec<u8>| {
            let _ = tx.send(BroadcastMessage {
                target: BroadcastTarget::Doc(ws.clone(), doc_id.clone()),
                exclude_client: None,
                data: framed,
            });
        })
    }

    /// DEBUG-only: set the workspace-id whose handlers should panic on
    /// entry. Called by the relay binary's `--panic-tenant` flag.
    /// No-op (and the trigger field doesn't exist) in release builds.
    #[cfg(debug_assertions)]
    pub async fn set_panic_tenant(&self, trigger: Option<WorkspaceId>) {
        *self.panic_tenant_trigger.write().await = trigger;
    }

    /// Set the app data directory (called during Tauri setup)
    pub async fn set_app_data_dir(&self, dir: PathBuf) {
        *self.app_data_dir.write().await = Some(dir);
    }

    /// Set the blob storage config (backend selector + S3/R2 details). Called
    /// during startup from `relay.toml` + `RELAY_*` overrides; must precede
    /// `start()` so the byte store is built when `ServerState` is created.
    pub async fn set_storage(&self, storage: StorageConfig) {
        *self.storage.write().await = storage;
    }

    /// Install the OIDC auth bundle. Must be called before `start()`.
    /// JP-77.
    pub async fn set_auth(&self, auth: OidcAuthState) {
        *self.auth.write().await = Some(auth);
    }

    /// Configure the shared secret authenticating the revocation push
    /// endpoint. Pass `None` to disable the push transport.
    /// A bearer set but empty (`RELAY_REVOCATION_BEARER=`) counts as none: it
    /// would otherwise match a request carrying no bearer at all.
    pub async fn set_revocation_push_bearer(&self, bearer: Option<String>) {
        *self.revocation_push_bearer.write().await = bearer.filter(|b| !b.trim().is_empty());
    }

    /// Set the region this relay pod runs in (e.g. `yyz`). Defaults to
    /// `"default"` for self-hosters who don't care about multi-region.
    pub async fn set_relay_region(&self, region: String) {
        *self.relay_region.write().await = region;
    }

    /// Snapshot the auth bundle. `main.rs` uses this to hand the same
    /// validator to `McpServer::new` so MCP and WS verify the same
    /// tokens against the same JWKS + revocation set.
    pub async fn current_auth(&self) -> Option<OidcAuthState> {
        self.auth.read().await.clone()
    }

    /// Check if the server is currently running
    pub fn is_running(&self) -> bool {
        self.running.load(Ordering::Relaxed)
    }

    /// Get the current server configuration
    pub async fn get_config(&self) -> ServerConfig {
        self.config.read().await.clone()
    }

    /// Update server configuration (only when not running)
    pub async fn set_config(&self, config: ServerConfig) -> Result<(), String> {
        if self.is_running() {
            return Err("Cannot change configuration while server is running".to_string());
        }
        *self.config.write().await = config;
        Ok(())
    }

    /// Get the current server status
    pub async fn status(&self) -> ServerStatus {
        let port = self.port.load(Ordering::Relaxed);
        let running = self.running.load(Ordering::Relaxed);
        let config = self.config.read().await;

        let state_guard = self.state.read().await;
        let connected_clients = state_guard
            .as_ref()
            .map(|s| s.client_count() as usize)
            .unwrap_or(0);

        // Build list of available addresses
        let mut addresses = Vec::new();

        if running {
            match config.network_mode {
                NetworkMode::Localhost => {
                    addresses.push(format!("ws://localhost:{}", port));
                    addresses.push(format!("ws://127.0.0.1:{}", port));
                }
                NetworkMode::Lan => {
                    addresses.push(format!("ws://localhost:{}", port));
                    for ip in get_local_ips() {
                        addresses.push(format!("ws://{}:{}", ip, port));
                    }
                }
            }
        }

        let primary_address = if running {
            match config.network_mode {
                NetworkMode::Localhost => format!("ws://localhost:{}", port),
                NetworkMode::Lan => {
                    get_local_ips()
                        .first()
                        .map(|ip| format!("ws://{}:{}", ip, port))
                        .unwrap_or_else(|| format!("ws://localhost:{}", port))
                }
            }
        } else {
            String::new()
        };

        ServerStatus {
            running,
            port,
            connected_clients,
            address: primary_address,
            addresses,
            network_mode: config.network_mode,
            max_connections: config.max_connections,
        }
    }

    /// Start the WebSocket server on the specified port
    pub async fn start(&self, port: u16) -> Result<String, String> {
        if self.is_running() {
            return Err("Server is already running".to_string());
        }

        // Update config with the requested port
        {
            let mut config = self.config.write().await;
            config.port = port;
        }

        let config = self.config.read().await.clone();

        // Get app data directory
        let app_data_dir = self.app_data_dir.read().await
            .clone()
            .ok_or("App data directory not set")?;

        let auth = self
            .auth
            .read()
            .await
            .clone()
            .ok_or("OIDC auth not configured — call set_auth() before start()")?;
        let revocation_push_bearer = self.revocation_push_bearer.read().await.clone();
        let relay_region = self.relay_region.read().await.clone();

        let panic_count = self.panic_count.clone();
        let rate_limit_rejections = self.rate_limit_rejections.clone();
        let metering_debug_log = self.metering_debug_log.load(Ordering::Relaxed);
        let binary_persistence = self.sync_config.read().await.binary_persistence;
        let poison_guard = self.sync_config.read().await.poison_guard;
        let version_interval_secs = self.sync_config.read().await.version_interval_secs;
        let version_ring = self.sync_config.read().await.version_ring;
        let enforce_private_docs = self.enforce_private_docs.load(Ordering::Relaxed);
        let tenancy = self.tenancy.read().await.clone();
        let storage = self.storage.read().await.clone();
        // Reuse the cached limiter so MCP and WS share one bucket.
        let write_limiter = self.build_write_limiter().await;
        #[cfg(debug_assertions)]
        let panic_tenant_trigger = self.panic_tenant_trigger.read().await.clone();

        let client_deadlines = *self.client_deadlines.read().await;
        let shutdown_timing = *self.shutdown_timing.read().await;
        let close_wait = *self.close_wait.read().await;

        // Create server state with document store
        let server_state = Arc::new(ServerState::new(
            app_data_dir,
            storage,
            auth,
            revocation_push_bearer,
            relay_region,
            tenancy,
            write_limiter,
            panic_count,
            rate_limit_rejections,
            metering_debug_log,
            binary_persistence,
            poison_guard,
            version_interval_secs,
            version_ring,
            enforce_private_docs,
            #[cfg(debug_assertions)]
            panic_tenant_trigger,
        ).with_client_deadlines(client_deadlines).with_shutdown_timing(shutdown_timing).with_close_wait(close_wait));

        // DSK-314: MCP restores workspaces through the document store it shares.
        if server_state.s3.is_some() {
            let restorer: Arc<dyn Restorer> = server_state.clone();
            server_state.doc_store.set_restorer(Arc::downgrade(&restorer));
        }

        // Which workspaces are closed, before anything is swept, restored,
        // served or uploaded (see `closure`).
        server_state.read_closures().await;

        // JP-120: seed the blob refcount from the documents already on disk,
        // then sweep orphaned blobs. Done once at startup before serving.
        server_state.backfill_and_sweep_blob_refs();

        *self.state.write().await = Some(server_state.clone());

        // DSK-64: in object storage the stranded-file scan lists R2, so it runs
        // in the background rather than holding up start-up.
        if let Some(s3) = server_state.s3.clone() {
            if server_state.tenancy.limits.blob_orphan_scan != BlobOrphanScan::Off {
                let scan_state = server_state.clone();
                tokio::spawn(async move { scan_state.scan_stranded_objects(s3).await });
            }
        }

        // JP-36: spawn the snapshot sweeper that periodically flattens dirty
        // Y.Docs back to their JSON snapshots. `0` disables the timer (eviction
        // + shutdown flushes still run). Aborted on `stop()` after a final flush.
        let snapshot_interval_secs = self.sync_config.read().await.snapshot_interval_secs;
        let doc_cache_max_bytes = self.sync_config.read().await.doc_cache_max_bytes;
        // Whether deferred blob-GC (JP-127) is on. If so the sweeper must run so
        // grace-elapsed orphans get reclaimed on a cadence — otherwise
        // `reclaim_expired_orphans` only fires on the next incidental blob op or a
        // restart, so orphans from the *last* op (a doc delete / move-to-personal,
        // or an abandoned to-Cloud transfer that uploaded blobs but never
        // committed a doc-ref) linger indefinitely.
        let gc_grace_secs = server_state.blob_store.gc_grace_secs();
        // Run the sweeper if snapshots OR JP-231 eviction OR deferred GC is on.
        // When snapshots are off (interval 0) tick on a default cadence so the
        // cache stays bounded and orphans still get reclaimed.
        const DEFAULT_SWEEP_INTERVAL_SECS: u64 = 30;
        if snapshot_interval_secs > 0 || doc_cache_max_bytes > 0 || gc_grace_secs > 0 {
            let tick_secs = if snapshot_interval_secs > 0 {
                snapshot_interval_secs
            } else {
                DEFAULT_SWEEP_INTERVAL_SECS
            };
            let sweeper_state = server_state.clone();
            let handle = tokio::spawn(async move {
                let mut ticker =
                    tokio::time::interval(std::time::Duration::from_secs(tick_secs));
                // Skip the immediate first tick; nothing is dirty at startup.
                ticker.tick().await;
                let snapshots = (snapshot_interval_secs > 0).then(|| std::time::Duration::from_secs(tick_secs));
                let backoffs = PassBackoffs::new(std::time::Duration::from_secs(tick_secs));
                run_sweeper(tokio_stream::wrappers::IntervalStream::new(ticker), move || {
                    sweeper_state.sweep(snapshots, doc_cache_max_bytes, &backoffs)
                })
                .await;
            });
            *self.snapshot_task.write().await = Some(handle);
        }

        let (shutdown_tx, shutdown_rx) = tokio::sync::oneshot::channel();

        {
            let mut tx = self.shutdown_tx.write().await;
            *tx = Some(shutdown_tx);
        }

        // Create CORS layer
        let cors = CorsLayer::new()
            .allow_origin(Any)
            .allow_methods(Any)
            .allow_headers(Any);

        // JP-210: when a public MCP mount was provided (`[mcp] expose =
        // "public"`), build the MCP router from the mount + this server's
        // post-start shared handles, so `/mcp` rides this listener's origin
        // and TLS. Built before `server_state` is moved into the WS router's
        // state; the MCP path reuses the same `Arc`s (one write-limiter bucket,
        // one panic counter, one live Y.Doc registry) the WS path holds.
        let mcp_public_router = match self.mcp_public_mount.write().await.take() {
            Some(mount) => {
                let tx = server_state.broadcast_tx.clone();
                let on_doc_update: Arc<crate::mcp::tools::OnDocUpdate> =
                    Arc::new(move |ws: &WorkspaceId, doc_id: &DocId, framed: Vec<u8>| {
                        let _ = tx.send(BroadcastMessage {
                            target: BroadcastTarget::Doc(ws.clone(), doc_id.clone()),
                            exclude_client: None,
                            data: framed,
                        });
                    });
                let shared = crate::mcp::McpSharedHandles {
                    doc_store: server_state.doc_store.clone(),
                    blob_store: server_state.blob_store().clone(),
                    s3: server_state.s3_backend().cloned(),
                    panic_counter: server_state.panic_count.clone(),
                    rate_limit_rejections: server_state.rate_limit_rejections.clone(),
                    write_limiter: server_state.write_limiter.clone(),
                    auth: server_state.auth.clone(),
                    relay_region: server_state.relay_region.clone(),
                    sync_registry: server_state.sync_registry.clone(),
                    on_doc_update,
                    enforce_private_docs: server_state.enforce_private_docs(),
                    blob_write: crate::mcp::BlobWriteHandles {
                        http: server_state.ingest_http_client().clone(),
                        gate: server_state.blob_upload_gate().clone(),
                        allowed_hosts: server_state.blob_ingest_allowed_hosts().to_vec(),
                        max_blob_bytes: server_state.max_blob_bytes(),
                        fallback_quota_bytes: server_state.tenancy.limits.storage_quota_bytes,
                        fallback_max_doc_bytes: server_state.tenancy.limits.max_doc_bytes,
                    },
                };
                log::info!("MCP endpoint folded onto the public HTTP listener at /mcp (expose=public)");
                Some(mount.into_public_router(shared))
            }
            None => None,
        };

        // Create router with WebSocket + blob endpoints, merged with
        // the REST surface defined in `crate::api`.
        let mut app = Router::new()
            .route("/ws", get(ws_handler))
            .route("/health", get(health_handler))
            .route("/version", get(version_handler))
            .route("/metrics", get(metrics_handler))
            // RB-1: the proxy upload buffers the body inline with an explicit
            // `max_blob_bytes` cap + the RB-1b concurrency gate (see
            // `blob_upload_handler`), so no `DefaultBodyLimit` layer is needed.
            .route("/api/blobs/:hash", post(blob_upload_handler))
            .route("/api/blobs/:hash", get(blob_download_handler))
            .route("/api/blobs/:hash", head(blob_exists_handler))
            .merge(crate::api::routes(server_state.tenancy.limits.max_doc_bytes))
            .with_state(server_state);
        if let Some(mcp_router) = mcp_public_router {
            app = app.merge(mcp_router);
        }
        let app = app.layer(cors);

        // Bind address based on network mode
        let bind_addr = match config.network_mode {
            NetworkMode::Localhost => format!("127.0.0.1:{}", port),
            NetworkMode::Lan => format!("0.0.0.0:{}", port),
        };

        let listener = tokio::net::TcpListener::bind(&bind_addr)
            .await
            .map_err(|e| format!("Failed to bind to {}: {}", bind_addr, e))?;

        let actual_port = listener
            .local_addr()
            .map_err(|e| format!("Failed to get local address: {}", e))?
            .port();

        // Update state
        self.running.store(true, Ordering::Relaxed);
        self.port.store(actual_port, Ordering::Relaxed);

        let mode_str = match config.network_mode {
            NetworkMode::Localhost => "localhost only",
            NetworkMode::Lan => "LAN access enabled",
        };
        log::info!("WebSocket server starting on port {} ({})", actual_port, mode_str);

        // Spawn the server task
        let running = self.running.clone();
        let port_atomic = self.port.clone();

        tokio::spawn(async move {
            let server = axum::serve(listener, app);

            tokio::select! {
                result = server => {
                    if let Err(e) = result {
                        log::error!("Server error: {}", e);
                    }
                }
                _ = shutdown_rx => {
                    log::info!("Server shutdown signal received");
                }
            }

            running.store(false, Ordering::Relaxed);
            port_atomic.store(0, Ordering::Relaxed);
            log::info!("WebSocket server stopped");
        });

        // Return the primary address
        let primary_address = match config.network_mode {
            NetworkMode::Localhost => format!("ws://localhost:{}", actual_port),
            NetworkMode::Lan => {
                get_local_ips()
                    .first()
                    .map(|ip| format!("ws://{}:{}", ip, actual_port))
                    .unwrap_or_else(|| format!("ws://localhost:{}", actual_port))
            }
        };

        Ok(primary_address)
    }

    /// Stop the WebSocket server
    pub async fn stop(&self) -> Result<(), String> {
        if !self.is_running() {
            return Ok(());
        }

        let mut tx = self.shutdown_tx.write().await;
        if let Some(shutdown_tx) = tx.take() {
            let _ = shutdown_tx.send(());
        }

        // JP-36: final durability flush before tearing state down, then stop
        // the sweeper. Runs on graceful shutdown (SIGINT/SIGTERM via main.rs)
        // so a redeploy doesn't lose edits between snapshot ticks.
        if let Some(state) = self.state.read().await.as_ref() {
            // DSK-73: first let the connections go. Each asks its client to
            // close (1012) and keeps merging what the client sent until it does;
            // a document is saved as its last client leaves. Only then is the
            // final snapshot taken, so no edit can land after it.
            let stopping_since = tokio::time::Instant::now();
            state.begin_drain();
            let until = stopping_since + state.shutdown_timing.drain + DRAIN_GRACE;
            while state.client_count() > 0 && tokio::time::Instant::now() < until {
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
            if state.client_count() > 0 {
                log::warn!("{} connection(s) still open after the shutdown drain", state.client_count());
            }
            // DSK-311: then the restores running, within the same deadline.
            let restoring = state.wait_for_restores(until).await;
            if restoring > 0 {
                log::warn!("{restoring} restore(s) still running at the shutdown flush");
            }
            state.snapshot_all();
            // JP-200: drain the R2 doc-mirror queue so a graceful shutdown flushes
            // pending uploads. The Flush sentinel acks only after every prior op
            // (incl. the snapshots just enqueued) is processed; bounded by a
            // timeout so a slow R2 can't blow the SIGTERM grace.
            if let Some(tx) = state.doc_mirror_sender() {
                let (ack_tx, ack_rx) = tokio::sync::oneshot::channel();
                if tx.send(MirrorOp::Flush(ack_tx)).is_ok() {
                    let window = state.shutdown_timing.flush_window(stopping_since.elapsed());
                    let _ = tokio::time::timeout(window, ack_rx).await;
                }
            }
        }
        if let Some(handle) = self.snapshot_task.write().await.take() {
            handle.abort();
        }

        tokio::time::sleep(tokio::time::Duration::from_millis(100)).await;

        self.running.store(false, Ordering::Relaxed);
        self.port.store(0, Ordering::Relaxed);
        *self.state.write().await = None;

        log::info!("WebSocket server stop requested");
        Ok(())
    }

    /// Get the document store (for direct access)
    pub async fn get_doc_store(&self) -> Option<Arc<DocumentStore>> {
        self.state.read().await.as_ref().map(|s| s.doc_store.clone())
    }

    /// JP-200: the document-mirror sender from the running `ServerState`, shared
    /// into the MCP server's separate `DocumentStore` so MCP-authored docs are
    /// mirrored to R2 too. `None` before `start()` or on the filesystem backend.
    pub async fn doc_mirror_sender(&self) -> Option<mpsc::UnboundedSender<MirrorOp>> {
        self.state
            .read()
            .await
            .as_ref()
            .and_then(|s| s.doc_mirror_sender())
    }

    /// Announce a document event raised outside the WebSocket and REST paths:
    /// the MCP write sink (`make_doc_changed` in `main.rs`). It goes through
    /// [`ServerState::emit_doc_event`], so it reaches the members who may read
    /// the document and no one else, as every other write's event does.
    pub async fn broadcast_doc_event(
        &self,
        ws: &WorkspaceId,
        doc_id: &DocId,
        event_type: DocEventType,
        user_id: Option<String>,
    ) {
        let state_guard = self.state.read().await;
        if let Some(state) = state_guard.as_ref() {
            state.emit_doc_event(ws, doc_id, event_type, user_id);
            log::info!(
                "Doc event: {:?} for {}/{}",
                event_type,
                ws.as_str(),
                doc_id.as_str()
            );
        }
    }

    /// MCP-side wrapper for [`ServerState::after_doc_deleted`] (JP-350): locks the
    /// running server state and runs the same Deleted-event broadcast + blob
    /// release the REST delete does. The MCP `on_doc_deleted` sink (wired in
    /// `main.rs`) spawns this after the tool deletes the doc from the store.
    pub async fn after_mcp_doc_deleted(
        &self,
        ws: &WorkspaceId,
        doc_id: &DocId,
        former: Option<DocumentMetadata>,
    ) {
        let state_guard = self.state.read().await;
        if let Some(state) = state_guard.as_ref() {
            state.after_doc_deleted(ws, doc_id, None, former).await;
        }
    }
}

/// Health check endpoint. Intentionally a bare `OK` (not JSON) — Fly/LB
/// liveness checks match on it; build identity lives at `/version`.
async fn health_handler() -> impl IntoResponse {
    "OK"
}

/// Build-identity endpoint. Unauthenticated (like `/health`) so an operator can
/// curl which build a pod is running. Reports the crate SemVer + the git SHA /
/// build time stamped in by `build.rs`. Under promote-don't-rebuild the binary
/// keeps its build-time identity (a `-beta.N` pre-release); the clean `X.Y.Z` is
/// the registry promotion tag, not something the binary re-stamps.
async fn version_handler() -> impl IntoResponse {
    axum::Json(serde_json::json!({
        "server": "docushark-relay",
        "version": crate::build_info::VERSION,
        "commit": crate::build_info::GIT_SHA,
        "built": crate::build_info::BUILD_TIME,
        "protocolVersion": PROTOCOL_VERSION,
    }))
}

/// Prometheus metrics endpoint. Hand-rolled exposition format — no
/// `prometheus` crate dep until we have more than a handful of
/// metrics. Phase 21.2.
async fn metrics_handler(State(state): State<Arc<ServerState>>, headers: HeaderMap) -> axum::response::Response {
    // Only the control plane reads the pod's series.
    if let Err(refused) = crate::api::control_plane_read_gate(&state, &headers) {
        return refused;
    }
    let jwks = state.auth().jwks.metrics().await;
    let revocation_set_size = state.auth().revocations.len();
    let cache_age = jwks
        .cache_age_seconds
        .map(|s| s.to_string())
        // -1 sentinel = no successful fetch yet (Prometheus has no NaN
        // for gauges in the text format we emit by hand).
        .unwrap_or_else(|| "-1".to_string());

    // Metering observability signals (storage axis + concurrency cap +
    // write fair-use throttle). Pod-level aggregates only — per-workspace
    // detail goes out the usage webhook, never as Prometheus labels, to
    // keep cardinality bounded at the multi-tenant pod target.
    let storage_bytes = state.blob_store.get_total_size();
    let active_editors = state.active_editor_count().await;
    let active_viewers = state.active_viewer_count().await;
    let rate_limit_rejections = state.rate_limit_rejections();
    let state_request_rejections = state.state_request_rejections.load(Ordering::Relaxed);
    let sync_refused = state.sync_refused.load(Ordering::Relaxed);
    let sync_incomplete = state.sync_incomplete.load(Ordering::Relaxed);
    let version_points = state.version_points.load(Ordering::Relaxed);
    let snapshot_zeroing_reports = state.snapshot_zeroing_reports.load(Ordering::Relaxed);
    let snapshot_quiet_wipes = state.snapshot_quiet_wipes.load(Ordering::Relaxed);
    // JP-443: the document half of the storage meter (recorded serialized-JSON
    // bytes, from the durable index — survives eviction) + the on-volume cache
    // footprint (json + ydoc sidecar + recovery points for locally-present
    // docs). The gap between the two is the operational sidecar/recovery
    // overhead, which is observed but never metered.
    let doc_bytes = state.doc_store.total_doc_bytes();
    let doc_cache_bytes = state.doc_store.cache_bytes();
    let doc_over_cap_snapshots = state.doc_over_cap_snapshots.load(Ordering::Relaxed);

    // Opt-in per-workspace breakdown at debug level. Pod-level series go
    // on the wire below regardless; the per-workspace detail stays in
    // logs (never as Prometheus labels) to keep scrape cardinality
    // bounded. Raw counts only — quota/billing interpretation lives in
    // the control plane, not the relay.
    if state.metering_debug_log() {
        let sizes = state.blob_store().iter_workspace_sizes();
        let conns = state.workspace_conn_snapshot().await;
        let mut workspaces: std::collections::HashSet<&WorkspaceId> = sizes.keys().collect();
        workspaces.extend(conns.keys());
        for ws in workspaces {
            let bytes = sizes.get(ws).copied().unwrap_or(0);
            let c = conns.get(ws).copied().unwrap_or_default();
            log::debug!(
                "metering workspace_id={} storage_bytes={} doc_bytes={} editors={} viewers={}",
                ws.as_str(),
                bytes,
                state.doc_store.workspace_doc_bytes(ws),
                c.editors,
                c.viewers,
            );
        }
    }

    let mut body = format!(
        "# HELP relay_build_info Relay build identity (always 1; read the labels).\n\
         # TYPE relay_build_info gauge\n\
         relay_build_info{{version=\"{version}\",commit=\"{commit}\"}} 1\n\
         # HELP relay_handler_panics_total Total handler panics caught at the per-message boundary.\n\
         # TYPE relay_handler_panics_total counter\n\
         relay_handler_panics_total {panics}\n\
         # HELP relay_jwks_cache_age_seconds Seconds since the last successful JWKS fetch (-1 = never).\n\
         # TYPE relay_jwks_cache_age_seconds gauge\n\
         relay_jwks_cache_age_seconds {cache_age}\n\
         # HELP relay_jwks_refresh_failures_total JWKS refresh attempts that failed.\n\
         # TYPE relay_jwks_refresh_failures_total counter\n\
         relay_jwks_refresh_failures_total {jwks_failures}\n\
         # HELP relay_jwks_keys Number of signing keys currently cached.\n\
         # TYPE relay_jwks_keys gauge\n\
         relay_jwks_keys {jwks_keys}\n\
         # HELP relay_revocation_set_size Number of revoked JTIs held in memory.\n\
         # TYPE relay_revocation_set_size gauge\n\
         relay_revocation_set_size {revocation_set_size}\n\
         # HELP relay_storage_bytes_total Pod-wide blob bytes stored (blob half of the storage meter; deduped on disk).\n\
         # TYPE relay_storage_bytes_total gauge\n\
         relay_storage_bytes_total {storage_bytes}\n\
         # HELP relay_doc_bytes_total Pod-wide recorded document JSON bytes (document half of the storage meter; survives eviction).\n\
         # TYPE relay_doc_bytes_total gauge\n\
         relay_doc_bytes_total {doc_bytes}\n\
         # HELP relay_doc_cache_bytes On-volume footprint of locally-present docs (json + ydoc sidecar + recovery points; operational, unmetered).\n\
         # TYPE relay_doc_cache_bytes gauge\n\
         relay_doc_cache_bytes {doc_cache_bytes}\n\
         # HELP relay_doc_over_cap_snapshots_total Collaborative snapshots persisted past the configured per-document size ceiling (never refused).\n\
         # TYPE relay_doc_over_cap_snapshots_total counter\n\
         relay_doc_over_cap_snapshots_total {doc_over_cap_snapshots}\n\
         # HELP relay_active_editors_total Live editor (read-write) connections across all workspaces.\n\
         # TYPE relay_active_editors_total gauge\n\
         relay_active_editors_total {active_editors}\n\
         # HELP relay_active_viewers_total Live viewer (read-only) connections across all workspaces; free + uncapped.\n\
         # TYPE relay_active_viewers_total gauge\n\
         relay_active_viewers_total {active_viewers}\n\
         # HELP relay_rate_limit_rejections_total Write frames (CRDT + MCP) throttled by the per-workspace fair-use limiter.\n\
         # TYPE relay_rate_limit_rejections_total counter\n\
         relay_rate_limit_rejections_total {rate_limit_rejections}\n\
         # HELP relay_state_request_rejections_total Sync state requests refused by the per-workspace state-request bucket or a connection's backlog.\n\
         # TYPE relay_state_request_rejections_total counter\n\
         relay_state_request_rejections_total {state_request_rejections}\n\
         # HELP relay_sync_refused_total Sync messages refused because they don't fit the document they're for.\n\
         # TYPE relay_sync_refused_total counter\n\
         relay_sync_refused_total {sync_refused}\n\
         # HELP relay_sync_incomplete_total Sync messages that built on changes the relay didn't have.\n\
         # TYPE relay_sync_incomplete_total counter\n\
         relay_sync_incomplete_total {sync_incomplete}\n\
         # HELP relay_version_points_total Recovery points captured this process (periodic + session-end + poison guard).\n\
         # TYPE relay_version_points_total counter\n\
         relay_version_points_total {version_points}\n\
         # HELP relay_snapshot_zeroing_reports_total Snapshots reported for emptying a document of shapes older than a few minutes, or of prose (a backup of the prior sidecar is attempted first).\n\
         # TYPE relay_snapshot_zeroing_reports_total counter\n\
         relay_snapshot_zeroing_reports_total {snapshot_zeroing_reports}\n\
         # HELP relay_snapshot_quiet_wipes_total Snapshots that emptied a document of shapes all first seen in the last few minutes (a drawing undone): backed up, not reported.\n\
         # TYPE relay_snapshot_quiet_wipes_total counter\n\
         relay_snapshot_quiet_wipes_total {snapshot_quiet_wipes}\n",
        version = crate::build_info::VERSION,
        commit = crate::build_info::GIT_SHA,
        panics = state.panic_count(),
        jwks_failures = jwks.refresh_failures_total,
        jwks_keys = jwks.key_count,
    );

    // JP-457: how many documents still rely on the unowned legacy carve-out in
    // `permissions::resolve`. Should trend to zero as documents are written —
    // a flat non-zero line means documents nobody edits are only reachable
    // because of the carve-out.
    let unowned_docs = state.doc_store.unowned_doc_count();
    body.push_str(&format!(
        "# HELP relay_unowned_documents Documents with no recorded owner, reachable via the legacy access carve-out.\n\
         # TYPE relay_unowned_documents gauge\n\
         relay_unowned_documents {unowned_docs}\n"
    ));

    // DSK-64: the reclaims the orphan grace is holding back, and what the
    // startup scan for stranded blob files found (zeros until it finishes).
    let pending_reclaims = state.blob_store.pending_reclaim_count();
    let scan_mode = state.tenancy.limits.blob_orphan_scan.as_str();
    let scan = state.orphan_scan.lock().ok().and_then(|s| s.clone());
    let scan_completed = u8::from(scan.is_some());
    let scan = scan.unwrap_or_default();
    body.push_str(&format!(
        "# HELP relay_blob_pending_reclaims Blob reclaims the orphan grace is holding back.\n\
         # TYPE relay_blob_pending_reclaims gauge\n\
         relay_blob_pending_reclaims {pending_reclaims}\n\
         # HELP relay_blob_orphan_scan_completed Whether this process's startup scan for stranded blob files has finished, by mode.\n\
         # TYPE relay_blob_orphan_scan_completed gauge\n\
         relay_blob_orphan_scan_completed{{mode=\"{scan_mode}\"}} {scan_completed}\n\
         # HELP relay_blob_orphan_scan_stranded_files Blob files the startup scan found that no workspace can read and nothing refers to.\n\
         # TYPE relay_blob_orphan_scan_stranded_files gauge\n\
         relay_blob_orphan_scan_stranded_files {stranded_files}\n\
         # HELP relay_blob_orphan_scan_stranded_bytes Bytes in the stranded blob files the startup scan found.\n\
         # TYPE relay_blob_orphan_scan_stranded_bytes gauge\n\
         relay_blob_orphan_scan_stranded_bytes {stranded_bytes}\n\
         # HELP relay_blob_orphan_scan_released_files Stranded blob files the startup scan released through the grace (reclaim mode).\n\
         # TYPE relay_blob_orphan_scan_released_files gauge\n\
         relay_blob_orphan_scan_released_files {released_files}\n\
         # HELP relay_blob_orphan_scan_failed_workspaces Workspaces whose object listing failed during the startup scan.\n\
         # TYPE relay_blob_orphan_scan_failed_workspaces gauge\n\
         relay_blob_orphan_scan_failed_workspaces {failed_workspaces}\n",
        stranded_files = scan.stranded_files,
        stranded_bytes = scan.stranded_bytes,
        released_files = scan.released_files,
        failed_workspaces = scan.failed_workspaces,
    ));

    // Durable-write health, where there is an object store to write to: the
    // same state that sends the outage events (`observability::DurabilityMonitor`).
    if state.s3_backend().is_some() {
        body.push_str(&crate::observability::durability_metrics(
            &crate::observability::durability().snapshot(),
        ));
    }

    // Surge-visibility signals (JP-404). Resident hydrated Y.Docs are the
    // pod's dominant memory driver, so scrapers need the count alongside the
    // process RSS to see memory pressure building before the kernel does.
    let active_docs = state.sync_registry().len();
    body.push_str(&format!(
        "# HELP relay_active_docs_total Documents currently resident in memory (hydrated Y.Docs).\n\
         # TYPE relay_active_docs_total gauge\n\
         relay_active_docs_total {active_docs}\n"
    ));
    // RSS comes from procfs, so the series only exists on Linux; consumers
    // must tolerate its absence rather than read it as 0.
    #[cfg(target_os = "linux")]
    if let Some(rss_bytes) = process_rss_bytes() {
        body.push_str(&format!(
            "# HELP relay_process_rss_bytes Resident set size of the relay process.\n\
             # TYPE relay_process_rss_bytes gauge\n\
             relay_process_rss_bytes {rss_bytes}\n"
        ));
    }
    // Volume capacity of the filesystem holding the data dir (JP-443). statvfs
    // is unix-only, so like RSS the series may be absent — never read as 0.
    // On Fly this is the mounted volume; the doc LRU cache + blob bytes +
    // recovery rings all live inside it, so this is the disk-pressure signal.
    #[cfg(unix)]
    if let Some(v) = volume_stats(state.doc_store.documents_dir()) {
        body.push_str(&format!(
            "# HELP relay_volume_total_bytes Total capacity of the filesystem holding the relay data dir.\n\
             # TYPE relay_volume_total_bytes gauge\n\
             relay_volume_total_bytes {total}\n\
             # HELP relay_volume_used_bytes Used bytes on the filesystem holding the relay data dir.\n\
             # TYPE relay_volume_used_bytes gauge\n\
             relay_volume_used_bytes {used}\n\
             # HELP relay_volume_available_bytes Bytes available to the relay on its data-dir filesystem.\n\
             # TYPE relay_volume_available_bytes gauge\n\
             relay_volume_available_bytes {available}\n",
            total = v.total,
            used = v.used,
            available = v.available,
        ));
    }

    (
        [(header::CONTENT_TYPE, "text/plain; version=0.0.4")],
        body,
    )
        .into_response()
}

/// Resident-set size of this process in bytes, parsed from the `VmRSS:` line
/// of `/proc/self/status` (reported by the kernel in kB).
#[cfg(target_os = "linux")]
fn process_rss_bytes() -> Option<u64> {
    let status = std::fs::read_to_string("/proc/self/status").ok()?;
    let line = status.lines().find(|l| l.starts_with("VmRSS:"))?;
    let kb: u64 = line.split_whitespace().nth(1)?.parse().ok()?;
    Some(kb * 1024)
}

/// Capacity/usage of the filesystem holding `path` (JP-443), via statvfs.
#[cfg(unix)]
struct VolumeStats {
    total: u64,
    used: u64,
    available: u64,
}

/// statvfs on `path`. `used` counts root-reserved blocks as used (f_bfree),
/// while `available` is what this process can actually still write (f_bavail).
#[cfg(unix)]
fn volume_stats(path: &std::path::Path) -> Option<VolumeStats> {
    use std::os::unix::ffi::OsStrExt;
    let c_path = std::ffi::CString::new(path.as_os_str().as_bytes()).ok()?;
    let mut stat: libc::statvfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statvfs(c_path.as_ptr(), &mut stat) } != 0 {
        return None;
    }
    let frsize = stat.f_frsize as u64;
    let total = (stat.f_blocks as u64).saturating_mul(frsize);
    let free = (stat.f_bfree as u64).saturating_mul(frsize);
    let available = (stat.f_bavail as u64).saturating_mul(frsize);
    Some(VolumeStats {
        total,
        used: total.saturating_sub(free),
        available,
    })
}

// ============ Blob HTTP Endpoints ============

/// Extract + validate the bearer JWT from a request. Returns the
/// validated claims, or a ready-to-build 401 response.
async fn extract_jwt_from_headers(
    headers: &HeaderMap,
    state: &Arc<ServerState>,
) -> Result<OidcClaims, (StatusCode, String)> {
    let auth_header = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .ok_or((StatusCode::UNAUTHORIZED, "Missing Authorization header".to_string()))?;

    if !auth_header.starts_with("Bearer ") {
        return Err((StatusCode::UNAUTHORIZED, "Invalid Authorization header format".to_string()));
    }

    let token = auth_header[7..].trim();
    state
        .auth()
        .validate(token)
        .await
        .map_err(|e| auth_error_to_http(&e))
}

/// Map an `AuthError` to the same opacity contract the WS path uses:
/// 401 for anything signature/claim-related, 403 for region/workspace, and
/// **503 for `JwksUnavailable`** — the relay couldn't *validate* the token right
/// now (its JWKS isn't loaded yet on a cold/just-redeployed pod), which is a
/// relay-availability condition, not a token rejection. Surfacing it as 503
/// (rather than 401) stops a client from mistaking a transient blip for a bad
/// token and signing the user out (JP-396/JP-397); the token is unchanged and
/// succeeds once the relay warms.
pub(crate) fn auth_error_to_http(e: &AuthError) -> (StatusCode, String) {
    let status = match e {
        AuthError::JwksUnavailable => StatusCode::SERVICE_UNAVAILABLE,
        AuthError::WorkspaceMismatch | AuthError::RegionMismatch => StatusCode::FORBIDDEN,
        _ => StatusCode::UNAUTHORIZED,
    };
    (status, format!("invalid token: {}", e))
}

/// Resolve the workspace this blob request is authenticated to and
/// apply the configured `[tenancy]` mode. Returns either the workspace
/// to scope the blob op to, or a pre-built 403 response with an opaque
/// "forbidden" body — same opacity contract as `api.rs::resolve_workspace`.
///
/// The workspace is restored first if this machine doesn't have it (DSK-314):
/// a file recorded in empty bookkeeping would pass for all of it, here and in
/// storage. A 503 while storage can't be read, a 410 once it is closed. The
/// caller's role in the workspace comes back too, for the read rule.
async fn resolve_blob_workspace(
    state: &Arc<ServerState>,
    claims: &OidcClaims,
    requested: Option<&str>,
) -> Result<(WorkspaceId, WorkspaceRole, ClaimLimits), axum::response::Response> {
    let (ws, role, limits) =
        match WorkspaceId::from_oidc_array(claims, requested, state.relay_region()) {
            Ok(v) => v,
            Err(_) => {
                return Err((StatusCode::FORBIDDEN, "forbidden".to_string()).into_response());
            }
        };
    if state.check_tenancy(&ws).is_err() {
        return Err((StatusCode::FORBIDDEN, "forbidden".to_string()).into_response());
    }
    state.ensure_workspace_restored(&ws).await.map_err(crate::api::unavailable)?;
    Ok((ws, role, limits))
}

/// Upload a blob (POST /api/blobs/:hash)
/// Run `work` on the blocking pool, holding `permit` until it's done. An
/// upload's permit counts the memory its body takes, and work on the pool
/// carries on with its copy of the body even once the request has gone (a
/// client that hung up): let go with the request, the permit let another
/// upload read its body in alongside.
fn on_blocking_pool_holding<T: Send + 'static>(
    permit: Arc<tokio::sync::OwnedSemaphorePermit>,
    work: impl FnOnce() -> T + Send + 'static,
) -> tokio::task::JoinHandle<T> {
    tokio::task::spawn_blocking(move || {
        // `work`, and what it holds, go first.
        let done = work();
        drop(permit);
        done
    })
}

async fn blob_upload_handler(
    Path(hash): Path<String>,
    State(state): State<Arc<ServerState>>,
    headers: HeaderMap,
    body: Body,
) -> impl IntoResponse {
    // Validate JWT
    let claims = match extract_jwt_from_headers(&headers, &state).await {
        Ok(c) => c,
        Err((status, msg)) => return (status, msg).into_response(),
    };
    let (ws, role, claim_limits) = match resolve_blob_workspace(&state, &claims, None).await {
        Ok(w) => w,
        Err(resp) => return resp,
    };
    if let Err(e) = permissions::check_workspace_write(role) {
        return (StatusCode::FORBIDDEN, permissions::to_error_string(&e)).into_response();
    }

    // RB-1b (JP-299): acquire a permit *before* buffering the body so a burst of
    // concurrent uploads can't OOM the pod — worst-case upload RAM is bounded to
    // `max_concurrent_blob_uploads × max_blob_bytes`. The permit is held until
    // this handler returns (covers the buffer + the store write), and until
    // the hash below is done, should the client hang up first.
    let permit = match state.blob_upload_gate().clone().acquire_owned().await {
        Ok(p) => Arc::new(p),
        Err(_) => {
            return (StatusCode::SERVICE_UNAVAILABLE, "upload gate unavailable".to_string())
                .into_response()
        }
    };

    // RB-1: buffer the request body with an explicit `max_blob_bytes` cap.
    // `to_bytes` stops reading once the cap is exceeded, so memory is bounded to
    // ~max even if the client lies about Content-Length (replaces the former
    // `DefaultBodyLimit` layer on this route).
    let body = match axum::body::to_bytes(body, state.max_blob_bytes()).await {
        Ok(b) => b,
        Err(_) => {
            return (StatusCode::PAYLOAD_TOO_LARGE, "blob exceeds max size".to_string())
                .into_response()
        }
    };

    // Extract MIME type from Content-Type header (default to application/octet-stream)
    let mime_type = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("application/octet-stream")
        .to_string();

    // JP-443: the quota handed to the blob paths is the storage REMAINING
    // after the workspace's recorded document bytes — so blob + doc bytes
    // gate against the single quota without a blob-store signature change.
    let quota = state.blob_quota_remaining(&ws, claim_limits);

    // s3 backend: proxy the bytes straight to object storage, then record the
    // blob (the back half of finalize). Keeps the proxy upload coherent with the
    // 302 download — a local filesystem write would 404 on the R2 redirect — so
    // a client that can't do the presigned direct PUT still works end-to-end.
    if let Some(s3) = state.s3_backend() {
        // We hold the bytes here, so verify the content hash — the integrity
        // check the presigned path can't perform. On the blocking pool, as it
        // reads up to `max_blob_bytes`. Once checked, the hash is the one the
        // PUT below signs: the bytes are hashed once, and sent uncopied.
        let actual = match on_blocking_pool_holding(Arc::clone(&permit), {
            let body = body.clone();
            move || BlobStore::compute_hash(&body)
        })
        .await
        {
            Ok(actual) => actual,
            Err(e) => {
                log::error!("hashing a proxy upload for {} failed: {}", ws.as_str(), e);
                return (StatusCode::INTERNAL_SERVER_ERROR, "blob hash failed".to_string()).into_response();
            }
        };
        if actual != hash {
            return (
                StatusCode::BAD_REQUEST,
                format!("Hash mismatch: expected {hash}, got {actual}"),
            )
                .into_response();
        }
        if state.blob_store.exists(&ws, &hash) {
            // The bytes hash to `hash`, so the caller has the file the store
            // holds: for a day they may name it in a document they write.
            state.blob_store.record_possession(&ws, &claims.sub, &hash);
            let size = state
                .blob_store
                .get_metadata(&ws, &hash)
                .map(|m| m.size)
                .unwrap_or(body.len() as u64);
            return (
                StatusCode::OK,
                axum::Json(serde_json::json!({
                    "success": true, "hash": hash, "size": size, "mimeType": mime_type,
                })),
            )
                .into_response();
        }
        if let Some(q) = quota {
            if state
                .blob_store
                .get_workspace_size(&ws)
                .saturating_add(body.len() as u64)
                > q
            {
                return (StatusCode::INSUFFICIENT_STORAGE, "storage quota exceeded".to_string())
                    .into_response();
            }
        }
        if let Err(e) = s3.put_object(&ws, &hash, body.clone(), &mime_type).await {
            log::warn!("proxy upload to object storage failed for {}/{}: {}", ws.as_str(), hash, e);
            return (StatusCode::BAD_GATEWAY, "blob store unavailable".to_string()).into_response();
        }
        return match state
            .blob_store
            .record_finalized_blob(&ws, &hash, body.len() as u64, &mime_type, &claims.sub)
        {
            Ok(meta) => {
                // Stored, from bytes that hash to `hash`: for a day the caller
                // may name the file in a document they write.
                state.blob_store.record_possession(&ws, &claims.sub, &hash);
                (
                    StatusCode::OK,
                    axum::Json(serde_json::json!({
                        "success": true, "hash": meta.hash, "size": meta.size, "mimeType": meta.mime_type,
                    })),
                )
                    .into_response()
            }
            Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e).into_response(),
        };
    }

    // Filesystem backend: save bytes locally with hash verification + per-workspace
    // storage quota (JP-81) — grants ACL to the uploading workspace. Quota = claim
    // value else config fallback; `None` = unlimited.
    match state
        .blob_store
        .save_blob_with_quota(&ws, &hash, &body, &mime_type, &claims.sub, quota)
    {
        Ok(metadata) => {
            // The store checked that the bytes hash to `hash`: for a day the
            // caller may name the file in a document they write.
            state.blob_store.record_possession(&ws, &claims.sub, &metadata.hash);
            let json = serde_json::json!({
                "success": true,
                "hash": metadata.hash,
                "size": metadata.size,
                "mimeType": metadata.mime_type,
            });
            (StatusCode::OK, axum::Json(json)).into_response()
        }
        Err(e @ SaveBlobError::HashMismatch { .. }) => {
            (StatusCode::BAD_REQUEST, e.to_string()).into_response()
        }
        Err(e @ SaveBlobError::QuotaExceeded { .. }) => {
            // 507 Insufficient Storage: existing data stays readable; only
            // this new write is refused.
            log::info!("blob upload refused for {}: {}", ws.as_str(), e);
            (StatusCode::INSUFFICIENT_STORAGE, e.to_string()).into_response()
        }
        Err(e @ SaveBlobError::Io(_)) => {
            (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response()
        }
    }
}

/// Download a blob (GET /api/blobs/:hash)
async fn blob_download_handler(
    Path(hash): Path<String>,
    State(state): State<Arc<ServerState>>,
    headers: HeaderMap,
) -> impl IntoResponse {
    // Validate JWT
    let claims = match extract_jwt_from_headers(&headers, &state).await {
        Ok(c) => c,
        Err((status, msg)) => return (status, msg).into_response(),
    };
    let (ws, role, _claim_limits) = match resolve_blob_workspace(&state, &claims, None).await {
        Ok(w) => w,
        Err(resp) => return resp,
    };

    // Reading a file by its hash requires access to it: anyone else gets the
    // answer for a hash that isn't stored, on either backend, and no redirect.
    if !crate::api::caller_can_read_blob(&state, &ws, &hash, &claims.sub, role) {
        return (StatusCode::NOT_FOUND, format!("Blob not found: {}", hash)).into_response();
    }

    // S3/R2 backend: gate on the workspace ACL (an unknown/cross-tenant hash
    // has no ACL → opaque 404), then 302-redirect to a short-TTL presigned GET
    // so the bytes stream straight from object storage, never through the
    // relay. The presigned URL self-authenticates via its query string; the
    // client must NOT forward the `Authorization` bearer to R2 (it would be
    // rejected / leak the JWT) — browser fetch + the desktop reqwest transport
    // both strip it on the cross-origin redirect.
    if let Some(s3) = state.s3_backend() {
        if !state.blob_store.exists(&ws, &hash) {
            return (StatusCode::NOT_FOUND, format!("Blob not found: {}", hash)).into_response();
        }
        let url = s3.presign_get(&ws, &hash);
        return Response::builder()
            .status(StatusCode::FOUND)
            .header(header::LOCATION, url)
            .body(Body::empty())
            .unwrap_or_else(|_| {
                Response::builder()
                    .status(StatusCode::INTERNAL_SERVER_ERROR)
                    .body(Body::from("Failed to build redirect"))
                    .unwrap()
            });
    }

    // Filesystem backend: stream the bytes through the relay (unchanged).
    // Get metadata for MIME type — workspace-scoped, so MIME type lookup
    // can't leak existence either.
    let mime_type = state.blob_store
        .get_metadata(&ws, &hash)
        .map(|m| m.mime_type)
        .unwrap_or_else(|| "application/octet-stream".to_string());

    // Load blob (404 for both missing-bytes and missing-ACL).
    match state.blob_store.load_blob(&ws, &hash) {
        Ok(data) => {
            Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, mime_type)
                .header(header::CONTENT_LENGTH, data.len())
                .body(Body::from(data))
                .unwrap_or_else(|_| {
                    Response::builder()
                        .status(StatusCode::INTERNAL_SERVER_ERROR)
                        .body(Body::from("Failed to build response"))
                        .unwrap()
                })
        }
        Err(e) => {
            if e.contains("not found") {
                (StatusCode::NOT_FOUND, e).into_response()
            } else {
                (StatusCode::INTERNAL_SERVER_ERROR, e).into_response()
            }
        }
    }
}

/// Check if a blob exists (HEAD /api/blobs/:hash)
async fn blob_exists_handler(
    Path(hash): Path<String>,
    State(state): State<Arc<ServerState>>,
    headers: HeaderMap,
) -> impl IntoResponse {
    // Validate JWT
    let claims = match extract_jwt_from_headers(&headers, &state).await {
        Ok(c) => c,
        Err((status, msg)) => return (status, msg).into_response(),
    };
    let (ws, role, _claim_limits) = match resolve_blob_workspace(&state, &claims, None).await {
        Ok(w) => w,
        Err(resp) => return resp,
    };

    // Whether the workspace stores the file, to any member: editors send a
    // file again when this says it isn't there. Reading it needs access (GET).
    // With upload links bound, a finished upload counts as sending the file,
    // so HEAD asks the read rule too: a file the caller can't read isn't found.
    let bound = state.s3_backend().is_some_and(|s3| s3.binds_uploads());
    if state.blob_store.exists(&ws, &hash)
        && (!bound || crate::api::caller_can_read_blob(&state, &ws, &hash, &claims.sub, role))
    {
        // Return metadata in headers if available
        if let Some(metadata) = state.blob_store.get_metadata(&ws, &hash) {
            Response::builder()
                .status(StatusCode::NO_CONTENT)
                .header(header::CONTENT_TYPE, metadata.mime_type)
                .header(header::CONTENT_LENGTH, metadata.size)
                .header("X-Blob-Created-At", metadata.created_at.to_string())
                .body(Body::empty())
                .unwrap_or_else(|_| {
                    Response::builder()
                        .status(StatusCode::NO_CONTENT)
                        .body(Body::empty())
                        .unwrap()
                })
        } else {
            StatusCode::NO_CONTENT.into_response()
        }
    } else {
        StatusCode::NOT_FOUND.into_response()
    }
}

/// Query parameters accepted on the WebSocket upgrade URL.
#[derive(Debug, Clone, serde::Deserialize, Default)]
struct WsUpgradeParams {
    /// Client's wire-protocol version. Optional for the v1 transition so
    /// older clients aren't hard-blocked; once /relay/ ships in v2 this
    /// becomes required and the `None` branch is removed.
    #[serde(rename = "protocolVersion")]
    protocol_version: Option<u32>,
}

/// WebSocket upgrade handler
async fn ws_handler(
    ws: WebSocketUpgrade,
    Query(params): Query<WsUpgradeParams>,
    State(state): State<Arc<ServerState>>,
) -> impl IntoResponse {
    if let Some(client_version) = params.protocol_version {
        if client_version != PROTOCOL_VERSION {
            let body = format!(
                "{}: client protocol v{} does not match server v{}",
                ERR_PROTOCOL_VERSION_MISMATCH, client_version, PROTOCOL_VERSION
            );
            log::warn!("Rejecting WS upgrade: {}", body);
            return (StatusCode::UPGRADE_REQUIRED, body).into_response();
        }
    }
    // Bound a single frame at the WS layer. Must stay >= MAX_DOCUMENT_SIZE so the
    // relay's *outbound* initial-sync of a large doc to a joining client is never
    // truncated; the inbound per-message cap (gracefully rejected) is much lower.
    ws.max_message_size(16 * 1024 * 1024)
        .on_upgrade(move |socket| handle_socket(socket, state))
}

/// How long closing a workspace waits for the writes to its objects already
/// under way before it answers "try again" (see `closure`).
const CLOSE_WAIT: std::time::Duration = std::time::Duration::from_secs(10);

/// While storage can't be listed at start-up, the first wait before reading
/// the closed workspaces again, doubled each time up to the second.
const CLOSURES_RETRY_FIRST: std::time::Duration = std::time::Duration::from_millis(250);
const CLOSURES_RETRY_MOST: std::time::Duration = std::time::Duration::from_secs(5);

/// Handle an individual WebSocket connection
/// AU-3 (JP-300): cadence of the live-session token recheck. Matches the
/// revocation polling cadence so a revoked token is torn off an open socket
/// within roughly the same window the relay learns of the revocation.
const SESSION_RECHECK_INTERVAL_SECS: u64 = 60;

/// JP-309: how many over-cap inbound frames a single connection may send before
/// it's dropped as abuse. The first few are gracefully rejected (the client is
/// told to chunk) so a transitional/legacy client isn't punished for one frame.
const MAX_OVER_CAP_FRAMES: u32 = 3;

/// DSK-232: a connection with this many frames already waiting for it is sent
/// no more state, since each answer can be the whole document. A join queues at
/// most three frames for its own client, which leaves room for peers' traffic.
const STATE_REQUEST_MAX_BACKLOG: usize = 8;

/// DSK-73: how a stopping relay lets its connections go. The defaults fit in
/// the 5 s some hosts give a stopping machine before killing it: about 1.5 s
/// for clients to close, then up to 3 s for the cloud-mirror flush.
#[derive(Debug, Clone, Copy)]
pub struct ShutdownTiming {
    /// How long connected clients get to close once asked. What a client sent
    /// before it closed is merged and saved; one that never answers is dropped
    /// when this runs out.
    pub drain: std::time::Duration,
    /// The most the final cloud-mirror flush may take.
    pub flush: std::time::Duration,
    /// The whole stop, drain and flush together, stays within this: a drain
    /// that ran long shortens the flush rather than pushing it past a kill.
    pub budget: std::time::Duration,
}

impl Default for ShutdownTiming {
    fn default() -> Self {
        Self {
            drain: std::time::Duration::from_millis(1500),
            flush: std::time::Duration::from_secs(3),
            budget: std::time::Duration::from_millis(4500),
        }
    }
}

impl ShutdownTiming {
    /// How long the flush may take, `spent` into the stop.
    fn flush_window(&self, spent: std::time::Duration) -> std::time::Duration {
        self.flush.min(self.budget.saturating_sub(spent))
    }
}

/// DSK-73: `stop()` waits this much past the drain, so the connections' own
/// drain deadlines expire, and they clean up, before the final snapshot.
const DRAIN_GRACE: std::time::Duration = std::time::Duration::from_millis(200);

/// DSK-73: the close a stopping relay sends: 1012, "service restart" in the
/// WebSocket close-code registry. A client reconnects as after any drop.
fn restart_close_frame() -> CloseFrame<'static> {
    CloseFrame { code: 1012, reason: "relay restarting".into() }
}

/// The close a connection to a closed workspace gets (see [`closure`]): at
/// sign-in, or once the workspace closes while it's connected. Final: a
/// client stops reconnecting to that workspace.
fn workspace_closed_frame() -> CloseFrame<'static> {
    CloseFrame { code: CLOSE_WORKSPACE_CLOSED, reason: CLOSE_REASON_WORKSPACE_CLOSED.into() }
}

/// What a connection does once a message has been handled.
enum Flow {
    /// Carry on.
    Continue,
    /// Drop the connection: a handler panicked.
    Drop,
    /// Send the client this close frame, read nothing more from it, and end
    /// the connection.
    Close(CloseFrame<'static>),
}

/// DSK-232: the timers that stop one connection holding resources for good.
#[doc(hidden)]
#[derive(Debug, Clone, Copy)]
pub struct ClientDeadlines {
    /// How long a connection may go without authenticating.
    pub auth: std::time::Duration,
    /// The least time a frame gets to reach a client.
    pub write_floor: std::time::Duration,
    /// The slowest delivery still treated as a live client, in bytes per
    /// second: a large frame gets proportionally longer than the floor.
    pub write_min_bytes_per_sec: u64,
}

impl Default for ClientDeadlines {
    fn default() -> Self {
        Self {
            auth: std::time::Duration::from_secs(30),
            write_floor: std::time::Duration::from_secs(30),
            write_min_bytes_per_sec: 32 * 1024,
        }
    }
}

impl ClientDeadlines {
    /// How long a frame of `len` bytes may take to reach a client before the
    /// connection is dropped as no longer reading.
    pub(crate) fn write_deadline(&self, len: usize) -> std::time::Duration {
        let rate = self.write_min_bytes_per_sec.max(1);
        let proportional =
            std::time::Duration::from_millis((len as u64).saturating_mul(1000) / rate);
        self.write_floor.max(proportional)
    }
}

/// DSK-232: what a connection may send before it authenticates: AUTH itself,
/// and heartbeats, so a client can tell its socket is alive while it waits.
fn allowed_before_auth(msg_type: u8) -> bool {
    matches!(msg_type, MESSAGE_AUTH | MESSAGE_HEARTBEAT)
}

/// Whether `client_id` has authenticated.
async fn is_authenticated(client_id: u64, state: &Arc<ServerState>) -> bool {
    state
        .clients
        .read()
        .await
        .get(&client_id)
        .is_some_and(|client| client.authenticated)
}

/// AU-3: whether `client_id`'s authenticating token is now revoked or past its
/// expiry. Unauthenticated connections have nothing to recheck yet (`false`).
async fn session_revoked_or_expired(client_id: u64, state: &Arc<ServerState>) -> bool {
    let (jti, exp) = {
        let clients = state.clients.read().await;
        match clients.get(&client_id) {
            Some(c) if c.authenticated => (c.jti.clone(), c.token_exp),
            _ => return false,
        }
    };
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    if matches!(exp, Some(e) if now >= e) {
        return true;
    }
    matches!(jti, Some(ref j) if state.auth().revocations.is_revoked(j))
}

/// The session recheck's other question: whether `client_id` is signed in to
/// a workspace that has been closed. One whose closure can't be read isn't
/// ended, as it isn't refused at sign-in: it's let into nothing meanwhile.
/// Unauthenticated connections have no workspace yet (`false`).
async fn session_workspace_closed(client_id: u64, state: &Arc<ServerState>) -> bool {
    let ws = {
        let clients = state.clients.read().await;
        match clients.get(&client_id) {
            Some(c) if c.authenticated => c.current_workspace_id.clone(),
            _ => return false,
        }
    };
    state.doc_store().closures().status(&ws) == closure::Closure::Closed
}

async fn handle_socket(socket: WebSocket, state: Arc<ServerState>) {
    let (mut ws_sender, mut ws_receiver) = socket.split();

    // DSK-73: a connection that slipped in as the relay began stopping is
    // turned away at once, before it counts as a client.
    let mut draining = state.draining.subscribe();
    if *draining.borrow() {
        let _ = ws_sender.send(Message::Close(Some(restart_close_frame()))).await;
        return;
    }
    // Before sign-in, so no closure from here on goes unnoticed: one before it
    // is refused at sign-in.
    let mut closures = state.doc_store().closures().subscribe();

    // Create channel for sending messages to this client
    let (tx, mut rx) = mpsc::channel::<Vec<u8>>(100);

    // Generate client ID
    let client_id = state.next_client_id();

    // Subscribe to broadcast channel
    let mut broadcast_rx = state.broadcast_tx.subscribe();

    // Add client to state
    {
        let mut clients = state.clients.write().await;
        clients.insert(client_id, ClientState {
            id: client_id,
            user_id: None,
            username: None,
            role: None,
            current_doc_id: None,
            current_workspace_id: WorkspaceId::single_tenant(),
            authenticated: false,
            jti: None,
            token_exp: None,
            tx: tx.clone(),
            reassembly: chunk::ChunkReassembler::default(),
        });
    }

    state.increment_clients();
    log::info!("Client {} connected. Total clients: {}", client_id, state.client_count());

    // Clone state for broadcast task
    let state_for_broadcast = state.clone();

    // Task to forward broadcast messages to this client
    let broadcast_task = tokio::spawn(async move {
        while let Ok(msg) = broadcast_rx.recv().await {
            // Check if message should go to this client. Filter applies
            // the workspace boundary to every routing target — see
            // BroadcastTarget for rationale.
            let should_send = {
                let clients = state_for_broadcast.clients.read().await;
                if let Some(client) = clients.get(&client_id) {
                    if msg.exclude_client == Some(client_id) {
                        false
                    } else {
                        match &msg.target {
                            BroadcastTarget::Doc(ws, doc_id) => {
                                client.authenticated
                                    && &client.current_workspace_id == ws
                                    && client.current_doc_id.as_ref() == Some(doc_id)
                            }
                            BroadcastTarget::Workspace(ws) => {
                                client.authenticated && &client.current_workspace_id == ws
                            }
                            BroadcastTarget::WorkspaceDocReaders(ws, doc_id) => {
                                client.authenticated
                                    && &client.current_workspace_id == ws
                                    && crate::server::permissions::check_read_permission(
                                        state_for_broadcast.doc_store(),
                                        ws,
                                        doc_id,
                                        &ws_principal(client.user_id.as_deref(), client.role),
                                        state_for_broadcast.enforce_private_docs(),
                                    )
                                    .is_ok()
                            }
                            BroadcastTarget::FormerDocReaders(ws, former) => {
                                client.authenticated
                                    && &client.current_workspace_id == ws
                                    && crate::server::permissions::check_permission_on(
                                        former,
                                        &ws_principal(client.user_id.as_deref(), client.role),
                                        state_for_broadcast.enforce_private_docs(),
                                        crate::server::permissions::Permission::Viewer,
                                    )
                                    .is_ok()
                            }
                            BroadcastTarget::Global => client.authenticated,
                        }
                    }
                } else {
                    false
                }
            };

            if should_send {
                let _ = tx.send(msg.data).await;
            }
        }
    });

    // Task to send messages from rx channel to WebSocket. DSK-232: a frame that
    // can't be written in time means the client stopped reading, so the task
    // ends and the loop below drops the connection.
    let deadlines = state.client_deadlines;
    // DSK-73: told to close, the task sends the close frame it's given (the
    // restart's, or a closed workspace's) and ends. With `queued_first`, the
    // frames already queued go out before it: a refused sign-in's answer.
    let (close_tx, mut close_rx) = tokio::sync::oneshot::channel::<(CloseFrame<'static>, bool)>();
    let mut close_tx = Some(close_tx);
    let mut send_task = tokio::spawn(async move {
        loop {
            tokio::select! {
                biased;
                asked = &mut close_rx => {
                    if let Ok((frame, queued_first)) = asked {
                        while let Some(data) = queued_first.then(|| rx.try_recv().ok()).flatten() {
                            let deadline = deadlines.write_deadline(data.len());
                            if !matches!(tokio::time::timeout(deadline, ws_sender.send(Message::Binary(data))).await, Ok(Ok(()))) {
                                break;
                            }
                        }
                        let _ = tokio::time::timeout(
                            deadlines.write_floor,
                            ws_sender.send(Message::Close(Some(frame))),
                        )
                        .await;
                    }
                    break;
                }
                data = rx.recv() => {
                    let Some(data) = data else { break };
                    let deadline = deadlines.write_deadline(data.len());
                    match tokio::time::timeout(deadline, ws_sender.send(Message::Binary(data))).await {
                        Ok(Ok(())) => {}
                        Ok(Err(_)) => break,
                        Err(_) => {
                            log::warn!(
                                "Client {} stopped reading: a frame went unwritten for {:?}",
                                client_id,
                                deadline
                            );
                            break;
                        }
                    }
                }
            }
        }
    });

    // AU-3: recheck the live session's token on a fixed cadence alongside the
    // normal receive loop. `interval`'s immediate first tick is consumed so the
    // first real recheck is one full period after connect (the connect-time
    // validation already covered t=0).
    let mut recheck =
        tokio::time::interval(std::time::Duration::from_secs(SESSION_RECHECK_INTERVAL_SECS));
    recheck.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    recheck.tick().await;

    // JP-309: per-connection count of over-cap frames; sustained abuse drops.
    let mut over_cap_count: u32 = 0;

    // DSK-232: until it authenticates, a connection may send only AUTH and
    // heartbeats, and only until the deadline.
    let mut authenticated = false;
    let auth_deadline = tokio::time::sleep(deadlines.auth);
    tokio::pin!(auth_deadline);

    // DSK-73: once the relay starts stopping, the client is asked to close and
    // gets the drain window to do it. Until then it is read as usual, so what it
    // sent before it saw the request is merged.
    let mut closing = false;
    // Or told its workspace is closed, it's asked to close the same way. What
    // it sends meanwhile is read as usual: nothing of a closed workspace is
    // taken in or answered.
    let mut told_closed = false;
    let mut send_done = false;
    let drain_deadline = tokio::time::sleep(state.shutdown_timing.drain);
    tokio::pin!(drain_deadline);

    // Handle incoming messages from this client
    loop {
        // A close for the client, a handler's or the session recheck's, and
        // whether what's queued for it goes first (a refused sign-in's answer).
        let mut tell: Option<(CloseFrame<'static>, bool)> = None;
        tokio::select! {
            incoming = ws_receiver.next() => {
                let Some(Ok(msg)) = incoming else { break };
                match msg {
                    Message::Binary(data) => {
                        // JP-309: enforce the inbound per-message cap here so an
                        // over-cap frame is gracefully rejected (tell the client,
                        // keep the connection) instead of dropping the session into
                        // a reconnect-loop that silently loses offline edits. Large
                        // logical updates arrive chunked (MESSAGE_SYNC_CHUNK), each
                        // under the cap. Sustained abuse still drops.
                        let cap = state.tenancy().limits.max_ws_payload_bytes;
                        if data.len() > cap {
                            log::warn!(
                                "ws frame too large client_id={} bytes={} cap={}",
                                client_id, data.len(), cap
                            );
                            let err = ErrorResponse {
                                request_id: None,
                                error: ERR_MESSAGE_TOO_LARGE.to_string(),
                            };
                            if let Ok(frame) = encode_message(MESSAGE_ERROR, &err) {
                                send_to_client(client_id, frame, &state).await;
                            }
                            over_cap_count += 1;
                            if over_cap_count > MAX_OVER_CAP_FRAMES {
                                log::warn!(
                                    "client {} dropped after {} over-cap frames",
                                    client_id, over_cap_count
                                );
                                break;
                            }
                            continue;
                        }
                        if let Some(msg_type) = decode_message_type(&data) {
                            if !authenticated && !allowed_before_auth(msg_type) {
                                log::debug!(
                                    "Client {} sent message type {} before authenticating; ignored",
                                    client_id, msg_type
                                );
                                continue;
                            }
                            match handle_message(client_id, msg_type, &data, &state).await {
                                Flow::Continue => {}
                                // A handler panicked. Drop just this
                                // connection; the cleanup block below removes
                                // the client and aborts its tasks. Other
                                // tenants are unaffected.
                                Flow::Drop => break,
                                Flow::Close(frame) => tell = Some((frame, msg_type == MESSAGE_AUTH)),
                            }
                            if msg_type == MESSAGE_AUTH {
                                authenticated = is_authenticated(client_id, &state).await;
                            }
                        }
                    }
                    Message::Text(text) => {
                        // Legacy text message support - broadcast as-is
                        log::debug!("Received text message from client {}: {}", client_id, text);
                    }
                    Message::Ping(_) => {
                        log::trace!("Received ping from client {}", client_id);
                    }
                    Message::Pong(_) => {
                        log::trace!("Received pong from client {}", client_id);
                    }
                    Message::Close(_) => {
                        log::debug!("Client {} requested close", client_id);
                        break;
                    }
                }
            }
            _ = &mut auth_deadline, if !authenticated => {
                log::info!(
                    "Client {} disconnected: not authenticated within {:?}",
                    client_id, deadlines.auth
                );
                break;
            }
            // DSK-232: the send task ends when the client stops taking delivery
            // (or has gone), and nothing more can reach it. While closing it ends
            // by design, after the close frame; the client's reply ends the loop.
            _ = &mut send_task, if !send_done => {
                send_done = true;
                if !closing {
                    log::debug!("Client {} disconnected: its frames can no longer be delivered", client_id);
                    break;
                }
            }
            _ = draining.changed(), if !closing => {
                closing = true;
                if let Some(tx) = close_tx.take() {
                    let _ = tx.send((restart_close_frame(), false));
                }
                drain_deadline
                    .as_mut()
                    .reset(tokio::time::Instant::now() + state.shutdown_timing.drain);
            }
            _ = &mut drain_deadline, if closing => {
                if told_closed {
                    log::info!("Client {} dropped: it did not close once told its workspace is closed", client_id);
                } else {
                    log::info!("Client {} dropped: it did not close within the shutdown drain", client_id);
                }
                break;
            }
            // A workspace was closed: every connection rechecks its session
            // now, not at its next tick.
            Ok(()) = closures.changed(), if !closing => {
                recheck.reset_immediately();
            }
            _ = recheck.tick() => {
                if session_revoked_or_expired(client_id, &state).await {
                    // AU-3: token revoked or expired since connect — tear down the
                    // session. The cleanup block below releases the connection; a
                    // reconnect attempt re-runs AUTH and is rejected at validation.
                    log::info!(
                        "Client {} disconnected: token revoked or expired (live recheck)",
                        client_id
                    );
                    break;
                }
                // Its workspace was closed: told, and let go.
                if session_workspace_closed(client_id, &state).await {
                    log::info!("Client {} let go: its workspace was closed (live recheck)", client_id);
                    tell = Some((workspace_closed_frame(), false));
                }
            }
        }
        if let Some(close) = tell.filter(|_| !closing) {
            closing = true;
            told_closed = true;
            if let Some(tx) = close_tx.take() {
                let _ = tx.send(close);
            }
            drain_deadline
                .as_mut()
                .reset(tokio::time::Instant::now() + state.shutdown_timing.drain);
        }
    }

    // Cleanup
    broadcast_task.abort();
    send_task.abort();

    let removed = {
        let mut clients = state.clients.write().await;
        clients.remove(&client_id)
    };
    if let Some(client) = removed {
        if client.authenticated {
            // From the stored role and user, which signing in set together, so
            // this balances what registration counted.
            let editor = client.user_id.as_deref().filter(|_| client.role != Some(WorkspaceRole::Viewer));
            state
                .release_workspace_connection(&client.current_workspace_id, editor)
                .await;
        }
        // JP-34: drop the authoritative Y.Doc once its last participant has
        // left. The client is already out of the table above, so the scan
        // inside `evict_doc_if_unused` reflects post-removal membership.
        if let Some(doc_id) = &client.current_doc_id {
            state
                .evict_doc_if_unused(&client.current_workspace_id, doc_id)
                .await;
        }
    }

    state.decrement_clients();
    log::info!("Client {} disconnected. Total clients: {}", client_id, state.client_count());
}

/// Handle a protocol message from a client.
///
/// Slice E.3: only CRDT sync, awareness, bearer-token auth, and
/// JOIN_DOC routing remain. Document CRUD and credential login moved
/// to REST handlers in `relay/src/api.rs`. Any client still sending
/// the deleted message bytes (3-6, 11-13) gets a warn-and-ignore.
///
/// Phase 21.2: every handler dispatch is wrapped in a `catch_unwind`
/// future-combinator so a panic in tenant A's request path drops only
/// that connection — the pod stays up. Returns `Flow::Drop` if a panic was
/// caught (caller should break the receive loop and clean up the
/// connection); `Flow::Close` for a sign-in to a closed workspace, which the
/// client is told of and let go; `Flow::Continue` for normal completion or
/// warn-and-ignore.
async fn handle_message(
    client_id: u64,
    msg_type: u8,
    data: &[u8],
    state: &Arc<ServerState>,
) -> Flow {
    use futures_util::FutureExt;
    use std::panic::AssertUnwindSafe;

    // Phase 21.3 per-message payload-size cap is enforced in the receive loop
    // (`handle_socket`) so an over-cap frame can be gracefully rejected
    // (MESSAGE_ERROR, connection kept) rather than dropping the session — see
    // JP-309. By the time a frame reaches here it is already within the cap.

    let correlation_id = nanoid::nanoid!(10);
    let fut = async {
        // DEBUG-only panic injection. Compiled out of release builds —
        // the trigger field is gated by `cfg(debug_assertions)`. Placed
        // inside the wrapped future so the surrounding `catch_unwind`
        // intercepts the panic and exercises the isolation path.
        #[cfg(debug_assertions)]
        {
            if let Some(trigger) = &state.panic_tenant_trigger {
                let matches = {
                    let clients = state.clients.read().await;
                    clients
                        .get(&client_id)
                        .map(|c| &c.current_workspace_id == trigger)
                        .unwrap_or(false)
                };
                if matches {
                    panic!("debug panic-tenant trigger fired (msg_type={})", msg_type);
                }
            }
        }

        match msg_type {
            MESSAGE_AUTH => {
                if let Some(frame) = handle_auth(client_id, data, state).await {
                    return Flow::Close(frame);
                }
            }
            MESSAGE_SYNC => handle_sync(client_id, data, state).await,
            MESSAGE_SYNC_CHUNK => handle_sync_chunk(client_id, data, state).await,
            MESSAGE_AWARENESS => handle_awareness(client_id, data, state).await,
            MESSAGE_JOIN_DOC => handle_join_doc(client_id, data, state).await,
            // JP-237 liveness heartbeat: echo the bare frame straight back so the
            // client can detect a silently-dropped socket. Cheap and stateless.
            MESSAGE_HEARTBEAT => send_to_client(client_id, vec![MESSAGE_HEARTBEAT], state).await,
            _ => {
                log::warn!("Unknown message type {} from client {}", msg_type, client_id);
            }
        }
        Flow::Continue
    };

    match AssertUnwindSafe(fut).catch_unwind().await {
        Ok(flow) => flow,
        Err(panic) => {
            let (ws_id, user_id) = {
                let clients = state.clients.read().await;
                clients
                    .get(&client_id)
                    .map(|c| (
                        c.current_workspace_id.as_str().to_string(),
                        c.user_id.clone().unwrap_or_default(),
                    ))
                    .unwrap_or_default()
            };
            state.record_panic();
            log::error!(
                "handler panic msg_type={} client_id={} workspace_id={} user_id={} correlation_id={} panic={}",
                msg_type,
                client_id,
                ws_id,
                user_id,
                correlation_id,
                panic_message(&panic),
            );
            Flow::Drop
        }
    }
}

/// Extract a best-effort string from a `catch_unwind` panic payload.
/// Handles the two common cases (`&'static str` and `String`) and
/// falls back to a descriptor for boxed-`Any` types we don't model.
pub(crate) fn panic_message(payload: &Box<dyn std::any::Any + Send>) -> String {
    if let Some(s) = payload.downcast_ref::<&'static str>() {
        return (*s).to_string();
    }
    if let Some(s) = payload.downcast_ref::<String>() {
        return s.clone();
    }
    "<non-string panic payload>".to_string()
}

/// Handle authentication message (JWT token auth)
async fn handle_auth(client_id: u64, data: &[u8], state: &Arc<ServerState>) -> Option<CloseFrame<'static>> {
    // A connection signs in once. Its session came from that first AUTH: the
    // workspace and role, the connection counted against the workspace (and
    // released once, when it closes), the document it joined and was let read.
    // Another AUTH would replace some of that and not the rest, so it is
    // refused and changes nothing; signing in again takes a new connection.
    if is_authenticated(client_id, state).await {
        log::warn!("Client {} sent AUTH after signing in; refused", client_id);
        send_auth_response(
            client_id,
            false,
            None,
            None,
            None,
            None,
            None,
            Some(ERR_ALREADY_AUTHENTICATED),
            state,
        )
        .await;
        return None;
    }

    let token: String = match decode_payload(data) {
        Ok(t) => t,
        Err(e) => {
            log::warn!("Failed to decode auth token from client {}: {}", client_id, e);
            send_auth_response(client_id, false, None, None, None, None, None, Some("Invalid token format"), state).await;
            return None;
        }
    };

    let claims = match state.auth().validate(&token).await {
        Ok(c) => c,
        Err(e) => {
            log::warn!("Auth failed for client {}: {}", client_id, e);
            send_auth_response(
                client_id,
                false,
                None,
                None,
                None,
                None,
                None,
                Some(&e.to_string()),
                state,
            )
            .await;
            return None;
        }
    };

    let (claim_ws, role, claim_limits) =
        match WorkspaceId::from_oidc_array(&claims, None, state.relay_region()) {
            Ok(v) => v,
            Err(e) => {
                log::warn!("ws auth rejected: {} client_id={}", e, client_id);
                send_auth_response(client_id, false, None, None, None, None, None, Some("forbidden"), state).await;
                return None;
            }
        };

    if state.check_tenancy(&claim_ws).is_err() {
        log::warn!(
            "ws auth rejected: tenancy mismatch client_id={} workspace_id={}",
            client_id,
            claim_ws.as_str()
        );
        send_auth_response(client_id, false, None, None, None, None, None, Some("forbidden"), state).await;
        return None;
    }

    // A closed workspace is refused, for good: the client is told, by its
    // answer and the close that follows, and let go (see `closure`).
    if state.known_closed(&claim_ws).await {
        log::info!(
            "ws auth refused: workspace closed client_id={} workspace_id={}",
            client_id,
            claim_ws.as_str()
        );
        send_auth_response(client_id, false, None, None, None, None, None, Some(ERR_WORKSPACE_CLOSED), state).await;
        return Some(workspace_closed_frame());
    }

    // Editors (owner/member) can write and drive CRDT cost; viewers are
    // read-only. The connection limit counts both; the editor limit (JP-81)
    // counts the people who can write, and viewers stay free of it.
    let editor = (!matches!(role, WorkspaceRole::Viewer)).then_some(claims.sub.as_str());
    let limits = state.resolve_limits(claim_limits);
    match state
        .try_register_workspace_connection(&claim_ws, editor, limits)
        .await
    {
        Ok(()) => {}
        Err(e) => {
            let code = match e {
                WorkspaceLimitError::CapExceeded => "ERR_WORKSPACE_CONNECTION_LIMIT",
                WorkspaceLimitError::EditorCapExceeded => "ERR_EDITOR_LIMIT",
            };
            log::warn!(
                "ws auth rejected: {} client_id={} workspace_id={}",
                code,
                client_id,
                claim_ws.as_str()
            );
            send_auth_response(client_id, false, None, None, None, None, None, Some(code), state)
                .await;
            return None;
        }
    }

    let role_str = role.as_str().to_string();
    {
        let mut clients = state.clients.write().await;
        if let Some(client) = clients.get_mut(&client_id) {
            client.user_id = Some(claims.sub.clone());
            // OIDC tokens don't carry `username`; surface `sub` for logs.
            client.username = Some(claims.sub.clone());
            client.role = Some(role);
            client.current_workspace_id = claim_ws.clone();
            client.authenticated = true;
            // AU-3: remember the token identity for the live recheck.
            client.jti = Some(claims.jti.clone());
            client.token_exp = Some(claims.exp);
        }
    }

    log::info!(
        "Client {} authenticated sub={} workspace_id={}",
        client_id,
        claims.sub,
        claim_ws.as_str()
    );
    send_auth_response(
        client_id,
        true,
        Some(claims.sub.clone()),
        Some(claims.sub),
        Some(role_str),
        None,
        None,
        None,
        state,
    )
    .await;
    None
}

/// Send authentication response
#[allow(clippy::too_many_arguments)]
/// Authorization principal for a WebSocket client.
///
/// A client that hasn't completed AUTH has no identity and no role; it resolves
/// to `Anonymous`, which grants nothing. Note this is deliberately *not* the
/// same as the loopback MCP token's `Principal::Service` — that one is trusted.
fn ws_principal(user_id: Option<&str>, role: Option<WorkspaceRole>) -> Principal<'_> {
    match (user_id, role) {
        (Some(user_id), Some(workspace_role)) => Principal::User { user_id, workspace_role },
        _ => Principal::Anonymous,
    }
}

async fn send_auth_response(
    client_id: u64,
    success: bool,
    user_id: Option<String>,
    username: Option<String>,
    role: Option<String>,
    token: Option<String>,
    token_expires_at: Option<u64>,
    error: Option<&str>,
    state: &Arc<ServerState>,
) {
    let response = AuthResponse {
        success,
        user_id,
        username,
        role,
        token,
        token_expires_at,
        error: error.map(String::from),
        // JP-309: advertise the inbound cap (only meaningful on success) so the
        // client knows the threshold above which it must chunk SYNC frames.
        max_message_size: success.then(|| state.tenancy().limits.max_ws_payload_bytes as u64),
    };

    if let Ok(data) = encode_message(MESSAGE_AUTH_RESPONSE, &response) {
        send_to_client(client_id, data, state).await;
    }
}

/// JP-309: buffer a chunked SYNC fragment. Once the logical message is complete,
/// apply the reassembled `[MESSAGE_SYNC | update]` via the normal sync path (one
/// rate-limit check, full CRDT merge + broadcast — byte-identical to having
/// received it in one frame) and ack the msgId so the client can mark itself
/// synced. Malformed/abusive fragments are logged + ignored (connection kept).
async fn handle_sync_chunk(client_id: u64, data: &[u8], state: &Arc<ServerState>) {
    // [type][msgId: 16][seq: u32 BE][total: u32 BE][payload]
    let body = &data[1..];
    if body.len() < 24 {
        log::warn!(
            "malformed sync-chunk from client {} (body len {})",
            client_id,
            body.len()
        );
        return;
    }
    let mut msg_id = [0u8; 16];
    msg_id.copy_from_slice(&body[0..16]);
    let seq = u32::from_be_bytes([body[16], body[17], body[18], body[19]]);
    let total = u32::from_be_bytes([body[20], body[21], body[22], body[23]]);
    let payload = &body[24..];

    let reassembled = {
        let mut clients = state.clients.write().await;
        let Some(client) = clients.get_mut(&client_id) else { return };
        // Only an authenticated client may buffer — bounds pre-auth memory use.
        if !client.authenticated {
            log::warn!("sync-chunk from unauthenticated client {}", client_id);
            return;
        }
        match client
            .reassembly
            .push(msg_id, seq, total, payload, std::time::Instant::now())
        {
            Ok(r) => r,
            Err(e) => {
                log::warn!("sync-chunk rejected from client {}: {:?}", client_id, e);
                return;
            }
        }
    };

    if let Some(frame) = reassembled {
        // `frame` is the original [MESSAGE_SYNC | update]; apply as if it had
        // arrived whole, then ack the completed msgId.
        handle_sync(client_id, &frame, state).await;
        let mut ack = Vec::with_capacity(1 + 16);
        ack.push(MESSAGE_SYNC_CHUNK_ACK);
        ack.extend_from_slice(&msg_id);
        send_to_client(client_id, ack, state).await;
    }
}

/// Handle CRDT sync message - forward to clients on same document.
/// Phase 21.3: applies the per-workspace write rate limit before
/// broadcast. Over-quota frames are silently dropped (the sender gets
/// an ERROR frame); the connection isn't closed.
async fn handle_sync(client_id: u64, data: &[u8], state: &Arc<ServerState>) {
    #[allow(clippy::type_complexity)]
    let (doc_id, workspace_id, user_id, role, backlog): (
        Option<DocId>,
        WorkspaceId,
        Option<String>,
        Option<WorkspaceRole>,
        usize,
    ) = {
        let clients = state.clients.read().await;
        clients
            .get(&client_id)
            .map(|c| {
                (
                    c.current_doc_id.clone(),
                    c.current_workspace_id.clone(),
                    c.user_id.clone(),
                    c.role.clone(),
                    // Frames already waiting for this client (DSK-232).
                    c.tx.max_capacity() - c.tx.capacity(),
                )
            })
            .unwrap_or_else(|| (None, WorkspaceId::single_tenant(), None, None, 0))
    };

    // DSK-210: a state request (SyncStep1, sub-type 0) is a read that the
    // authoritative Y.Doc answers, so it doesn't draw from the write bucket: a
    // write burst in the workspace can't stop an editor syncing. Every other
    // frame does, and so does a state request that ends up forwarded opaquely
    // to peers below. DSK-232: state requests have limits of their own instead,
    // since each answer can be the whole document.
    let state_request = data.len() > 1 && data[1] == 0;
    let admitted = if state_request {
        admit_state_request(client_id, &workspace_id, backlog, state).await
    } else {
        admit_write(client_id, &workspace_id, state).await
    };
    if !admitted {
        return;
    }

    let Some(doc_id) = doc_id else { return };

    // Nothing more is taken into a closed workspace's documents, even from a
    // client not yet let go.
    if state.doc_store().closures().check(&workspace_id).is_err() {
        return;
    }

    // JP-375: drop SYNC frames for a tombstoned id — this is the anti-corruption
    // gate. A returning offline editor still holding a session for a since-deleted
    // (or restored-under-new-id) doc must not have its stale Y.Doc updates merged
    // back into the authoritative state. The client gets ERR_DELETED on its
    // (re)JOIN and strands its copy; any in-flight SYNC frames are simply dropped.
    if state.doc_store().is_deleted(&workspace_id, &doc_id) {
        // DSK-269: a write to it is answered, not just dropped. A client still
        // joined to a document deleted from elsewhere would otherwise keep
        // editing a copy that goes nowhere; ERR_DELETED makes it move its copy
        // to Trash and leave, as on a (re)join.
        if data.len() > 1 && data[1] != 0 {
            let err = ErrorResponse {
                request_id: None,
                error: "ERR_DELETED".to_string(),
            };
            if let Ok(data) = encode_message(MESSAGE_ERROR, &err) {
                send_to_client(client_id, data, state).await;
            }
        }
        return;
    }

    // JP-370: write gate on the LIVE edit path. The JOIN_DOC read gate lets a
    // viewer in (they may read), but live edits flow here as Yjs SYNC frames —
    // and a viewer must not mutate the doc. Gate only WRITE-bearing frames: the
    // Yjs sync sub-type is `data[1]` (0 = SyncStep1, a read/state-vector request
    // we must always allow so a viewer can receive state; 1 = SyncStep2, 2 =
    // Update — both carry the client's updates). A non-editor's write frame is
    // dropped before it touches the authoritative Y.Doc, and the client is told
    // it's view-only (ERR_EDIT_FORBIDDEN). JP-457: the gate is unconditional —
    // `enforce_private_docs` is an input to the resolver, which grants every
    // member Editor when enforcement is off. Deciding *here* whether to check
    // is what let an unshared member write over the sync path while REST 403'd.
    if data.len() > 1 && data[1] != 0 {
        if let Err(e) = crate::server::permissions::check_write_permission(
            state.doc_store(),
            &workspace_id,
            &doc_id,
            &ws_principal(user_id.as_deref(), role),
            state.enforce_private_docs(),
        ) {
            log::info!(
                "dropping SYNC write (edit forbidden) client_id={} workspace_id={} doc_id={}",
                client_id,
                workspace_id.as_str(),
                doc_id.as_str(),
            );
            let err = ErrorResponse {
                request_id: None,
                error: crate::server::permissions::to_error_string(&e),
            };
            if let Ok(data) = encode_message(MESSAGE_ERROR, &err) {
                send_to_client(client_id, data, state).await;
            }
            return;
        }
    }

    // The read gate on state requests, which are answered with up to the whole
    // document. JOIN_DOC checked read access, and a change that removes it
    // re-checks the document's readers (`recheck_readers`); this catches a
    // change of access that reached the store some other way. A refused
    // connection leaves the document then, as it would have on the change.
    // One index lookup, on a frame a client sends when it (re)syncs.
    if state_request {
        let read = crate::server::permissions::check_read_permission(
            state.doc_store(),
            &workspace_id,
            &doc_id,
            &ws_principal(user_id.as_deref(), role),
            state.enforce_private_docs(),
        );
        if let Err(crate::server::permissions::PermissionError::AccessDenied { .. }) = read {
            log::info!(
                "refusing a state request (read access removed) client_id={} workspace_id={} doc_id={}",
                client_id,
                workspace_id.as_str(),
                doc_id.as_str(),
            );
            state.recheck_readers(&workspace_id, &doc_id).await;
            return;
        }
    }

    // JP-34: apply the frame to the authoritative Y.Doc, then answer/broadcast.
    // The handle should already exist (created on JOIN_DOC); hydrate on demand
    // to cover the JOIN→SYNC race or a join-time body-load failure.
    let handle = match state.sync_registry().get(&workspace_id, &doc_id) {
        Some(handle) => Some(handle),
        None => {
            // JP-200: cover the JOIN→SYNC race on a cold machine — restore from R2
            // by id before the body load so hydrate-on-demand still works.
            let _ = state.ensure_doc_local(&workspace_id, &doc_id).await;
            state.open_doc(&workspace_id, &doc_id).ok()
        }
    };

    match handle {
        Some(handle) => match handle.handle_sync_message(&data[1..]) {
            Ok(outcome) => {
                if outcome.missing {
                    state.sync_incomplete.fetch_add(1, Ordering::Relaxed);
                    log::info!(
                        "sync message builds on changes the relay doesn't have (doc {} ws {})",
                        doc_id.as_str(),
                        workspace_id.as_str()
                    );
                }
                if let Some(reply) = outcome.reply {
                    send_to_client(client_id, reply, state).await;
                }
                if let Some(update) = outcome.broadcast {
                    // Both keys required so same-id docs in two workspaces
                    // don't cross-talk.
                    state.broadcast_to_doc(&workspace_id, &doc_id, update, Some(client_id));
                }
            }
            // What isn't fit for the relay isn't fit for the other clients
            // either.
            Err(crate::sync::SyncError::Refused(why)) => {
                // No editor sends one, so the first is an error, to be looked at.
                // Whoever sends one can send many, which `/metrics` counts.
                let first = state.sync_refused.fetch_add(1, Ordering::Relaxed) == 0;
                let level = if first { log::Level::Error } else { log::Level::Warn };
                log::log!(level, "sync message refused (doc {} ws {}): {why}", doc_id.as_str(), workspace_id.as_str());
            }
            Err(e) => {
                // The frame didn't decode as a Yjs sync message. Valid clients
                // never hit this; to stay backwards-compatible (and preserve
                // the workspace-scoped routing for any non-standard frame) we
                // fall back to opaque forwarding rather than dropping it. A
                // forwarded frame is a write to peers, even one shaped like a
                // state request (DSK-210).
                if state_request && !admit_write(client_id, &workspace_id, state).await {
                    return;
                }
                log::warn!(
                    "sync decode/apply failed (doc {} ws {}): {:?} — forwarding opaque",
                    doc_id.as_str(),
                    workspace_id.as_str(),
                    e
                );
                state.broadcast_to_doc(&workspace_id, &doc_id, data.to_vec(), Some(client_id));
            }
        },
        // No authoritative Y.Doc available — fall back to opaque forwarding so
        // the frame isn't silently dropped.
        None => {
            if state_request && !admit_write(client_id, &workspace_id, state).await {
                return;
            }
            state.broadcast_to_doc(&workspace_id, &doc_id, data.to_vec(), Some(client_id));
        }
    }
}

/// Draw one write from the workspace's bucket. When it's empty the frame is
/// dropped: count the rejection and tell the sender (ERR_RATE_LIMIT).
async fn admit_write(client_id: u64, workspace_id: &WorkspaceId, state: &Arc<ServerState>) -> bool {
    if state.write_limiter().check_key(workspace_id).is_ok() {
        return true;
    }
    state.record_rate_limit_rejection();
    log::debug!(
        "ws sync frame rate-limited client_id={} workspace_id={}",
        client_id,
        workspace_id.as_str()
    );
    send_rate_limit_error(client_id, state).await;
    false
}

/// DSK-232: whether to answer a state request. Each answer can be the whole
/// document, so a connection with `STATE_REQUEST_MAX_BACKLOG` frames already
/// waiting for it gets none until it catches up, and the rest draw from the
/// workspace's state-request bucket. A refusal tells the sender
/// (ERR_RATE_LIMIT), which re-syncs after a backoff.
async fn admit_state_request(
    client_id: u64,
    workspace_id: &WorkspaceId,
    backlog: usize,
    state: &Arc<ServerState>,
) -> bool {
    let admitted = backlog < STATE_REQUEST_MAX_BACKLOG
        && match &state.state_request_limiter {
            Some(limiter) => limiter.check_key(workspace_id).is_ok(),
            None => true,
        };
    if admitted {
        return true;
    }
    state.state_request_rejections.fetch_add(1, Ordering::Relaxed);
    log::debug!(
        "state request refused client_id={} workspace_id={} backlog={}",
        client_id,
        workspace_id.as_str(),
        backlog
    );
    send_rate_limit_error(client_id, state).await;
    false
}

/// Send an `ERROR` frame to a single client indicating their last
/// write was dropped by the rate limiter. Connection stays open;
/// clients are expected to back off and retry.
async fn send_rate_limit_error(client_id: u64, state: &Arc<ServerState>) {
    let err = ErrorResponse {
        request_id: None,
        error: "ERR_RATE_LIMIT".to_string(),
    };
    if let Ok(data) = encode_message(MESSAGE_ERROR, &err) {
        send_to_client(client_id, data, state).await;
    }
}

/// Handle awareness message - forward to clients on the same
/// (workspace, doc). The workspace is snapshotted alongside the doc
/// so the broadcast filter can keep tenants apart.
async fn handle_awareness(client_id: u64, data: &[u8], state: &Arc<ServerState>) {
    let snapshot: Option<(WorkspaceId, DocId)> = {
        let clients = state.clients.read().await;
        clients
            .get(&client_id)
            .and_then(|c| c.current_doc_id.clone().map(|d| (c.current_workspace_id.clone(), d)))
    };

    if let Some((workspace_id, doc_id)) = snapshot {
        state.broadcast_to_doc(&workspace_id, &doc_id, data.to_vec(), Some(client_id));
    }
}


/// Handle join document request (for CRDT routing).
///
/// JP-64 defensive: only relay documents (those present in the doc
/// store's index) are valid join targets. JOIN_DOC for an unknown
/// id is logged at warn level and the client's `current_doc_id`
/// stays unset, so any follow-on SYNC/AWARENESS frames are silently
/// dropped by `handle_sync` / `handle_awareness` instead of being
/// broadcast to other clients that may have erroneously joined the
/// same phantom id.
async fn handle_join_doc(client_id: u64, data: &[u8], state: &Arc<ServerState>) {
    let request: JoinDocRequest = match decode_payload(data) {
        Ok(r) => r,
        Err(e) => {
            log::warn!("Failed to decode join doc request: {}", e);
            return;
        }
    };

    // A decoded id hasn't been checked (DSK-266). Refuse a malformed one before
    // anything below builds a path or a storage key from it, the way an
    // unknown document is refused.
    if let Err(e) = request.doc_id.validate() {
        log::warn!("rejecting JOIN_DOC with an invalid doc id client_id={}: {}", client_id, e);
        let err = ErrorResponse {
            request_id: None,
            error: "ERR_UNKNOWN_DOC".to_string(),
        };
        if let Ok(data) = encode_message(MESSAGE_ERROR, &err) {
            send_to_client(client_id, data, state).await;
        }
        return;
    }

    // Snapshot the client's workspace for the doc-store lookups. The join is
    // rejected (without setting current_doc_id) if the client record
    // disappeared (race) or the doc isn't a relay document.
    let workspace_id = {
        let clients = state.clients.read().await;
        match clients.get(&client_id) {
            Some(c) => c.current_workspace_id.clone(),
            None => return,
        }
    };

    // JP-200: on a local miss (recycled machine / cold volume) try to restore the
    // doc from R2 by id before the existence gate, so durability survives volume
    // loss. No-op when already local or on the filesystem backend.
    let here = match state.ensure_doc_local(&workspace_id, &request.doc_id).await {
        Ok(here) => here,
        Err(WorkspaceUnavailable::Unreadable) => {
            // R2 couldn't say whether the doc exists (DSK-314). ERR_RATE_LIMIT has
            // the client join again after a backoff, keeping its edits; any other
            // refusal is final for this connection.
            log::warn!(
                "JOIN_DOC put off, storage can't be read client_id={} workspace_id={} doc_id={}",
                client_id,
                workspace_id.as_str(),
                request.doc_id.as_str(),
            );
            send_rate_limit_error(client_id, state).await;
            return;
        }
        // Closed: nothing is joined. The closure was announced, so the session
        // recheck tells the client and lets it go next.
        Err(WorkspaceUnavailable::Closed) => {
            log::info!(
                "JOIN_DOC refused, workspace closed client_id={} workspace_id={} doc_id={}",
                client_id,
                workspace_id.as_str(),
                request.doc_id.as_str(),
            );
            return;
        }
    };

    // JP-375: a tombstoned id is dead. Tell the client explicitly (ERR_DELETED)
    // so it strands its stale local copy to Trash and stops, rather than letting
    // a returning offline editor's Y.Doc merge back into a re-created/restored
    // doc. Checked before the unknown-doc gate (ensure_doc_local restored the
    // tombstones on a cold machine).
    if state.doc_store().is_deleted(&workspace_id, &request.doc_id) {
        log::info!(
            "rejecting JOIN_DOC for deleted doc client_id={} workspace_id={} doc_id={}",
            client_id,
            workspace_id.as_str(),
            request.doc_id.as_str(),
        );
        let err = ErrorResponse {
            request_id: None,
            error: "ERR_DELETED".to_string(),
        };
        if let Ok(data) = encode_message(MESSAGE_ERROR, &err) {
            send_to_client(client_id, data, state).await;
        }
        return;
    }

    // JP-397: `ensure_doc_local` above also restored the workspace's index, so
    // this isn't emitted for a doc that's merely not loaded yet. It is for a
    // listed doc whose body is nowhere (DSK-314), lost with a volume before it
    // was uploaded: the client then offers to put its copy back (over REST),
    // which brings the doc back.
    if !here || state.doc_store().get_metadata(&workspace_id, &request.doc_id).is_none() {
        log::warn!(
            "rejecting JOIN_DOC for unknown doc client_id={} workspace_id={} doc_id={}",
            client_id,
            workspace_id.as_str(),
            request.doc_id.as_str(),
        );
        // Tell the client its join was rejected so it can stop pretending to
        // sync (and warn the user that edits are local-only) rather than
        // silently dropping its follow-on SYNC/AWARENESS frames. Connection
        // stays open; mirrors `send_rate_limit_error`.
        let err = ErrorResponse {
            request_id: None,
            error: "ERR_UNKNOWN_DOC".to_string(),
        };
        if let Ok(data) = encode_message(MESSAGE_ERROR, &err) {
            send_to_client(client_id, data, state).await;
        }
        return;
    }

    // JP-370: per-document read gate. When enforcement is on, a workspace
    // member who is neither the owner, an explicit share, nor a workspace
    // owner/admin is refused the join — the same owner/share rules the REST
    // read path applies, closing the WS-sync path that previously trusted any
    // authenticated member of the workspace. JP-457: unconditional for the same
    // reason as the write gate below — the resolver owns the flag. The error
    // frame mirrors the ERR_UNKNOWN_DOC branch so the client strands its local
    // copy rather than syncing blind.
    //
    // Checked with the join itself, under the client map's lock: a change of
    // access stored meanwhile is seen here, or its re-check of the document's
    // readers (`recheck_readers`) finds this connection joined. Checked before
    // the lock, a join waiting for it went ahead on the access it had.
    #[cfg(test)]
    state.join_takes_clients.notify_one();
    let joined = {
        let mut clients = state.clients.write().await;
        // Client record vanished mid-join (disconnect race) — nothing to do.
        let Some(client) = clients.get_mut(&client_id) else {
            return;
        };
        let checked = crate::server::permissions::check_read_permission(
            state.doc_store(),
            &workspace_id,
            &request.doc_id,
            &ws_principal(client.user_id.as_deref(), client.role),
            state.enforce_private_docs(),
        );
        match checked {
            Ok(_) => Ok(client.current_doc_id.replace(request.doc_id.clone())),
            Err(e) => Err(e),
        }
    };
    let previous_doc_id = match joined {
        Ok(previous) => {
            log::info!("Client {} joined document {}", client_id, request.doc_id.as_str());
            previous
        }
        Err(e) => {
            log::info!(
                "rejecting JOIN_DOC (access denied) client_id={} workspace_id={} doc_id={}",
                client_id,
                workspace_id.as_str(),
                request.doc_id.as_str(),
            );
            let err = ErrorResponse {
                request_id: None,
                error: crate::server::permissions::to_error_string(&e),
            };
            if let Ok(data) = encode_message(MESSAGE_ERROR, &err) {
                send_to_client(client_id, data, state).await;
            }
            return;
        }
    };

    // If the client switched away from another doc, evict that doc's
    // authoritative handle when it has no remaining participants.
    if let Some(prev) = previous_doc_id {
        if prev != request.doc_id {
            state.evict_doc_if_unused(&workspace_id, &prev).await;
        }
    }

    // JP-34: hydrate (or reuse) the authoritative Y.Doc and push the client a
    // relay-initiated SyncStep1 so it converges onto authoritative state. The
    // metadata-exists check above guarantees the doc is known; a body-load
    // failure is logged but non-fatal — `handle_sync` hydrates on demand.
    match state.open_doc(&workspace_id, &request.doc_id) {
        Ok(handle) => {
            send_to_client(client_id, handle.sync_step1_frame(), state).await;
        }
        Err(e) => {
            log::warn!(
                "join_doc: could not load body for {} to hydrate Y.Doc: {}",
                request.doc_id.as_str(),
                e
            );
        }
    }
}


/// Send data to a specific client
async fn send_to_client(client_id: u64, data: Vec<u8>, state: &Arc<ServerState>) {
    // DSK-232: wait on the client's queue without holding the client map. A
    // client that stops reading fills its queue, and every connect, disconnect
    // and join on the pod would otherwise wait behind it.
    let tx = state.clients.read().await.get(&client_id).map(|client| client.tx.clone());
    if let Some(tx) = tx {
        let _ = tx.send(data).await;
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_long_drain_shortens_the_flush_to_keep_the_stop_in_budget() {
        let t = ShutdownTiming::default();
        let ms = std::time::Duration::from_millis;
        assert_eq!(t.flush_window(ms(10)), ms(3000), "a quick drain leaves the whole flush");
        assert_eq!(t.flush_window(ms(1700)), ms(2800), "a full drain trims it to the budget");
        assert_eq!(t.flush_window(ms(6000)), ms(0), "a spent budget leaves none");
    }

    use super::*;
    use crate::config::{LimitsConfig, TenancyConfig, TenancyMode};

    #[test]
    fn jwks_unavailable_maps_to_503_not_401() {
        // JP-397: a relay-availability failure must be a 503 so a client doesn't
        // mistake it for a token rejection and sign the user out.
        assert_eq!(
            auth_error_to_http(&AuthError::JwksUnavailable).0,
            StatusCode::SERVICE_UNAVAILABLE,
        );
        // Genuine token rejections stay 401.
        for e in [
            AuthError::MissingKid,
            AuthError::UnknownKid("k".into()),
            AuthError::Expired,
        ] {
            assert_eq!(auth_error_to_http(&e).0, StatusCode::UNAUTHORIZED, "{e:?}");
        }
        // Scope mismatches stay 403.
        for e in [AuthError::WorkspaceMismatch, AuthError::RegionMismatch] {
            assert_eq!(auth_error_to_http(&e).0, StatusCode::FORBIDDEN, "{e:?}");
        }
    }

    #[tokio::test]
    async fn test_server_lifecycle() {
        let server = WebSocketServer::new();

        // Set app data dir for test
        let temp_dir = tempfile::tempdir().unwrap();
        server.set_app_data_dir(temp_dir.path().to_path_buf()).await;
        server.set_auth(test_auth_state()).await;

        assert!(!server.is_running());

        // Start server on random port
        let result = server.start(0).await;
        assert!(result.is_ok(), "start error: {:?}", result.err());
        assert!(server.is_running());

        let status = server.status().await;
        assert!(status.running);
        assert!(status.port > 0);

        // Stop server
        let result = server.stop().await;
        assert!(result.is_ok());

        tokio::time::sleep(tokio::time::Duration::from_millis(200)).await;
        assert!(!server.is_running());
    }

    #[tokio::test]
    async fn test_server_status() {
        let server = WebSocketServer::new();

        let status = server.status().await;
        assert!(!status.running);
        assert_eq!(status.port, 0);
        assert_eq!(status.connected_clients, 0);
        assert!(status.address.is_empty());
    }

    /// Phase 21.2: panic-payload string extraction covers the two
    /// shapes `std::panic` produces from `panic!(...)` invocations —
    /// `&'static str` for the no-args form, `String` for `format!`-style.
    /// Anything else falls back to a descriptor so the log line is never
    /// empty.
    #[test]
    fn panic_message_extracts_str_string_and_falls_back() {
        let payload_static: Box<dyn std::any::Any + Send> = Box::new("static-msg");
        assert_eq!(panic_message(&payload_static), "static-msg");

        let payload_string: Box<dyn std::any::Any + Send> = Box::new(String::from("owned-msg"));
        assert_eq!(panic_message(&payload_string), "owned-msg");

        let payload_other: Box<dyn std::any::Any + Send> = Box::new(42u64);
        assert_eq!(panic_message(&payload_other), "<non-string panic payload>");
    }

    /// Phase 21.2: a panic in a handler dispatched via `handle_message`
    /// must be caught, increment the counter, return `false` so the WS
    /// loop drops only this client. Drives the panic via the debug
    /// `panic_tenant_trigger` so the test doesn't depend on a real
    /// panicking handler.
    #[cfg(debug_assertions)]
    #[tokio::test]
    async fn handle_message_catches_panic_and_increments_counter() {
        use crate::server::protocol::WorkspaceId;

        let server = WebSocketServer::new();
        let temp_dir = tempfile::tempdir().unwrap();
        server.set_app_data_dir(temp_dir.path().to_path_buf()).await;
        server.set_panic_tenant(Some(WorkspaceId::single_tenant())).await;

        // Manually construct a ServerState mirroring `start()`'s wiring.
        let panic_count = server.panic_counter_handle();
        let trigger = server.panic_tenant_trigger.read().await.clone();
        let tenancy = TenancyConfig::default();
        let write_limiter = Arc::new(build_workspace_limiter(
            tenancy.limits.writes_per_sec,
            tenancy.limits.writes_burst,
        ));
        let state = Arc::new(ServerState::new(
            temp_dir.path().to_path_buf(),
            StorageConfig::default(),
            test_auth_state(),
            None,
            "default".to_string(),
            tenancy,
            write_limiter,
            panic_count.clone(),
            Arc::new(AtomicU64::new(0)),
            false,
            true,
            true,
            0,
            20,
            false,
            trigger,
        ));

        // Register a fake client carrying the single-tenant workspace id,
        // so the trigger matches.
        let (tx, _rx) = mpsc::channel(4);
        let client_id = state.next_client_id();
        {
            let mut clients = state.clients.write().await;
            clients.insert(
                client_id,
                ClientState {
                    id: client_id,
                    user_id: Some("user-1".to_string()),
                    username: None,
                    // An authenticated client always carries a role (handle_auth
                    // sets both in one block); a role-less one resolves to
                    // `Principal::Anonymous` and is refused, by design.
                    role: Some(WorkspaceRole::Member),
                    current_doc_id: None,
                    current_workspace_id: WorkspaceId::single_tenant(),
                    authenticated: true,
                    jti: None,
                    token_exp: None,
                    tx,
                    reassembly: chunk::ChunkReassembler::default(),
                },
            );
        }

        assert_eq!(state.panic_count(), 0);

        // The trigger fires inside handle_message before the dispatch,
        // and the surrounding catch_unwind converts it into `false`.
        let flow = handle_message(client_id, MESSAGE_SYNC, b"\x00ignored", &state).await;
        assert!(matches!(flow, Flow::Drop), "panic must drop the connection");
        assert_eq!(state.panic_count(), 1, "panic must increment the counter");
    }

    /// JP-237: a liveness heartbeat is echoed straight back to the sender so the
    /// client can detect a silently-dropped socket. Stateless and auth-agnostic.
    #[tokio::test]
    async fn handle_message_echoes_heartbeat() {
        use crate::server::protocol::WorkspaceId;

        let state = test_server_state(TenancyConfig::default()).await;

        let (tx, mut rx) = mpsc::channel(4);
        let client_id = state.next_client_id();
        {
            let mut clients = state.clients.write().await;
            clients.insert(
                client_id,
                ClientState {
                    id: client_id,
                    user_id: Some("user-1".to_string()),
                    username: None,
                    // An authenticated client always carries a role (handle_auth
                    // sets both in one block); a role-less one resolves to
                    // `Principal::Anonymous` and is refused, by design.
                    role: Some(WorkspaceRole::Member),
                    current_doc_id: None,
                    current_workspace_id: WorkspaceId::single_tenant(),
                    authenticated: true,
                    jti: None,
                    token_exp: None,
                    tx,
                    reassembly: chunk::ChunkReassembler::default(),
                },
            );
        }

        let flow =
            handle_message(client_id, MESSAGE_HEARTBEAT, &[MESSAGE_HEARTBEAT], &state).await;
        assert!(matches!(flow, Flow::Continue), "heartbeat must keep the connection alive");

        let echoed = rx.recv().await.expect("heartbeat echo");
        assert_eq!(echoed, vec![MESSAGE_HEARTBEAT]);
    }

    /// Build a `ServerState` for inline tenancy/limit tests. Mirrors
    /// `WebSocketServer::start`'s wiring at the minimum needed to call
    /// `check_tenancy` and the workspace-cap methods.
    async fn test_server_state(tenancy: TenancyConfig) -> Arc<ServerState> {
        test_server_state_with(tenancy, false).await
    }

    /// As [`test_server_state`] but lets a test enable the JP-370 private-doc
    /// enforcement gate (off in the default helper to keep existing tests on
    /// the legacy workspace-scoped behaviour).
    async fn test_server_state_with(
        tenancy: TenancyConfig,
        enforce_private_docs: bool,
    ) -> Arc<ServerState> {
        let temp_dir = tempfile::tempdir().unwrap().keep();
        let write_limiter = Arc::new(build_workspace_limiter(
            tenancy.limits.writes_per_sec,
            tenancy.limits.writes_burst,
        ));
        Arc::new(ServerState::new(
            temp_dir,
            StorageConfig::default(),
            test_auth_state(),
            None,
            "default".to_string(),
            tenancy,
            write_limiter,
            Arc::new(AtomicU64::new(0)),
            Arc::new(AtomicU64::new(0)),
            false,
            true,
            true,
            0,
            20,
            enforce_private_docs,
            #[cfg(debug_assertions)]
            None,
        ))
    }

    /// `test_server_state`, with the binary sidecars on or off.
    fn test_server_state_sidecars(sidecars: bool) -> Arc<ServerState> {
        let tenancy = TenancyConfig::default();
        let write_limiter = Arc::new(build_workspace_limiter(tenancy.limits.writes_per_sec, tenancy.limits.writes_burst));
        Arc::new(ServerState::new(
            tempfile::tempdir().unwrap().keep(),
            StorageConfig::default(),
            test_auth_state(),
            None,
            "default".to_string(),
            tenancy,
            write_limiter,
            Arc::new(AtomicU64::new(0)),
            Arc::new(AtomicU64::new(0)),
            false,
            sidecars,
            true,
            0,
            20,
            false,
            #[cfg(debug_assertions)]
            None,
        ))
    }

    /// `test_server_state_with`, on other storage.
    fn test_server_state_storing(storage: StorageConfig) -> Arc<ServerState> {
        let tenancy = TenancyConfig::default();
        let write_limiter = Arc::new(build_workspace_limiter(tenancy.limits.writes_per_sec, tenancy.limits.writes_burst));
        Arc::new(ServerState::new(
            tempfile::tempdir().unwrap().keep(),
            storage,
            test_auth_state(),
            None,
            "default".to_string(),
            tenancy,
            write_limiter,
            Arc::new(AtomicU64::new(0)),
            Arc::new(AtomicU64::new(0)),
            false,
            true,
            true,
            0,
            20,
            false,
            #[cfg(debug_assertions)]
            None,
        ))
    }

    /// Build a no-op `OidcAuthState` for tests that don't exercise auth
    /// (tenancy / connection cap / panic isolation). The JwksCache and
    /// RevocationSet stay empty; `validate()` will fail on any token —
    /// these tests don't call it.
    fn test_auth_state() -> OidcAuthState {
        use crate::auth::{JwksCache, OidcValidationConfig, RevocationSet};
        OidcAuthState::new(
            OidcValidationConfig {
                issuer: "https://test.example.com".to_string(),
                audience: "docushark-relay".to_string(),
                resource: None,
            },
            JwksCache::new("https://test.example.com/.well-known/jwks.json".to_string()),
            RevocationSet::new(),
        )
    }

    /// DSK-270: a session still open on a deleted document writes nothing for
    /// it. Without the check, the next snapshot put a sidecar (and possibly a
    /// version) back on disk for an id that no longer exists, where nothing
    /// would ever remove it.
    #[tokio::test]
    async fn a_deleted_documents_session_writes_nothing() {
        let state = test_server_state_with(TenancyConfig::default(), false).await;
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("gone-doc".to_string()).unwrap();
        state
            .doc_store()
            .save_document(
                &ws,
                serde_json::json!({
                    "id": "gone-doc", "name": "Gone", "pageOrder": ["p1"], "activePageId": "p1",
                    "pages": { "p1": { "id": "p1", "shapes": {}, "shapeOrder": [] } }
                }),
            )
            .unwrap();
        assert!(state.doc_store().delete_document(&ws, &doc_id).unwrap());

        let handle = Arc::new(crate::sync::DocHandle::from_decoded(yrs::Doc::new(), Some("p1".to_string())));
        handle.mark_dirty();
        state.snapshot_doc(&ws, &doc_id, &handle);

        assert!(state.doc_store().load_ydoc_binary(&ws, &doc_id).is_none(), "no sidecar for a deleted id");
        assert!(state.doc_store().list_recovery_points(&ws, &doc_id).is_empty(), "no version for a deleted id");
    }

    /// A document with one page, `shapes` already on it, saved and resident.
    async fn resident_doc_with(state: &Arc<ServerState>, id: &str, shapes: &[&str]) -> (WorkspaceId, DocId, Arc<DocHandle>) {
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path(id.to_string()).unwrap();
        let map: serde_json::Map<String, serde_json::Value> = shapes.iter().map(|s| (s.to_string(), shape_json(s))).collect();
        let body = serde_json::json!({
            "id": id, "name": "Draft", "pageOrder": ["p1"], "activePageId": "p1",
            "pages": { "p1": { "id": "p1", "shapes": map, "shapeOrder": shapes } }
        });
        state.doc_store().save_document(&ws, body.clone()).unwrap();
        let handle = state.sync_registry().ensure(&ws, &doc_id, &body, None, false);
        (ws, doc_id, handle)
    }

    fn shape_json(id: &str) -> serde_json::Value {
        serde_json::json!({ "id": id, "type": "rectangle", "x": 0, "y": 0, "width": 10, "height": 10 })
    }

    /// What a relay from before stored past a change that was lost isn't in the open
    /// document. The first save keeps it as a version, and an editor that has it all
    /// puts it back.
    #[tokio::test]
    async fn what_a_document_is_loaded_without_is_kept_as_a_version() {
        // The guard against wipes has no say in it.
        for guard in [true, false] {
            let mut state = test_server_state_with(TenancyConfig::default(), false).await;
            Arc::get_mut(&mut state).expect("nobody else has it yet").poison_guard = guard;
            kept_as_a_version(state).await;
        }
    }

    async fn kept_as_a_version(state: Arc<ServerState>) {
        use yrs::updates::{decoder::Decode, encoder::Encode};
        use yrs::{sync::SyncMessage, Transact, Update};
        let (ws, doc_id, _) = resident_doc_with(&state, "gap-doc", &["s1", "s3"]).await;
        state.sync_registry().evict(&ws, &doc_id);
        let on_p1 = |doc: yrs::Doc| DocHandle::from_decoded(doc, Some("p1".to_string()));
        let (editor, older) = (on_p1(yrs::Doc::new()), yrs::Doc::new());
        for id in ["s1", "s2", "s3"] {
            let frame = editor.insert_shapes("p1", &[(id.to_string(), shape_json(id))]).unwrap();
            let Ok(SyncMessage::Update(update)) = SyncMessage::decode_v1(&frame[1..]) else { panic!("an update") };
            if id != "s2" {
                older.transact_mut().apply_update(Update::decode_v1(&update).unwrap()).unwrap();
            }
        }
        let store = state.doc_store();
        let body = store.get_document(&ws, &doc_id).unwrap();
        let sidecar = on_p1(older).encode_binary(body["serverVersion"].as_u64().unwrap());
        store.persist_ydoc_binary(&ws, &doc_id, &sidecar).unwrap();

        let has = |handle: &DocHandle| ["s1", "s2", "s3"].map(|id| handle.has_shape("p1", id));
        let handle = state.sync_registry().ensure(&ws, &doc_id, &body, Some(&sidecar), state.poison_guard);
        assert_eq!(has(&handle), [true, false, false]);
        let versions = |edit: &str| {
            handle.insert_shapes("p1", &[(edit.to_string(), shape_json(edit))]).unwrap();
            handle.mark_dirty();
            state.snapshot_doc(&ws, &doc_id, &handle);
            store.list_recovery_points(&ws, &doc_id)
        };
        let kept = versions("s4");
        let version = store.read_recovery_point(&ws, &doc_id, &kept.last().expect("a version").id).unwrap();
        assert_eq!(version, sidecar);
        assert_eq!(has(&DocHandle::from_sidecar_bytes(&version, None).unwrap()), [true, false, true]);
        assert_eq!(versions("s5").len(), kept.len(), "once");

        let everything = editor.encode_binary(0)[16..].to_vec();
        handle.handle_sync_message(&SyncMessage::SyncStep2(everything).encode_v1()).unwrap();
        assert_eq!(has(&handle), [true; 3]);
    }

    /// DSK-306: emptying a page of shapes drawn moments ago (a drawing undone)
    /// is backed up, but not reported.
    #[tokio::test]
    async fn a_page_emptied_of_freshly_drawn_shapes_is_backed_up_quietly() {
        let state = test_server_state_with(TenancyConfig::default(), false).await;
        let (ws, doc_id, handle) = resident_doc_with(&state, "fresh-doc", &[]).await;
        handle.insert_shapes("p1", &[("s1".to_string(), shape_json("s1")), ("s2".to_string(), shape_json("s2"))]).unwrap();
        handle.mark_dirty();
        state.snapshot_doc(&ws, &doc_id, &handle); // the strokes are saved
        handle.delete_shapes("p1", &["s1".to_string(), "s2".to_string()]).unwrap();
        handle.mark_dirty();
        let versions = state.doc_store().list_recovery_points(&ws, &doc_id).len();
        state.snapshot_doc(&ws, &doc_id, &handle); // and undone
        assert_eq!(state.doc_store().list_recovery_points(&ws, &doc_id).len(), versions + 1, "backed up");
        assert_eq!(state.snapshot_zeroing_reports.load(Ordering::Relaxed), 0, "not reported");
        assert_eq!(state.snapshot_quiet_wipes.load(Ordering::Relaxed), 1, "counted as a quiet wipe");
    }

    /// DSK-306: emptying a page of shapes that were there when the document
    /// opened is backed up and reported. (Snapshotted once first, as any
    /// document opened before is, so a sidecar exists for the backup to keep:
    /// the guard copies the sidecar, and a document only ever written as JSON
    /// has none.)
    #[tokio::test]
    async fn a_page_emptied_of_older_shapes_is_reported() {
        let state = test_server_state_with(TenancyConfig::default(), false).await;
        let (ws, doc_id, handle) = resident_doc_with(&state, "old-doc", &["s1", "s2"]).await;
        handle.mark_dirty();
        state.snapshot_doc(&ws, &doc_id, &handle);
        handle.delete_shapes("p1", &["s1".to_string(), "s2".to_string()]).unwrap();
        handle.mark_dirty();
        let versions = state.doc_store().list_recovery_points(&ws, &doc_id).len();
        state.snapshot_doc(&ws, &doc_id, &handle);
        assert_eq!(state.doc_store().list_recovery_points(&ws, &doc_id).len(), versions + 1, "backed up");
        assert_eq!(state.snapshot_zeroing_reports.load(Ordering::Relaxed), 1, "reported");
    }

    /// `test_server_state_with` with periodic versions on, every
    /// `interval_secs`.
    async fn test_server_state_with_versions(interval_secs: u64) -> Arc<ServerState> {
        let temp_dir = tempfile::tempdir().unwrap().keep();
        let tenancy = TenancyConfig::default();
        let write_limiter = Arc::new(build_workspace_limiter(tenancy.limits.writes_per_sec, tenancy.limits.writes_burst));
        Arc::new(ServerState::new(
            temp_dir,
            StorageConfig::default(),
            test_auth_state(),
            None,
            "default".to_string(),
            tenancy,
            write_limiter,
            Arc::new(AtomicU64::new(0)),
            Arc::new(AtomicU64::new(0)),
            false,
            true,
            true,
            interval_secs,
            20,
            false,
            #[cfg(debug_assertions)]
            None,
        ))
    }

    /// DSK-309: the periodic version counts its interval from the newest
    /// ordinary version. An on-demand one is replaced by the next opening of
    /// Version history, so opening it more often than the interval mustn't
    /// hold periodic versions off.
    #[tokio::test]
    async fn an_on_demand_version_does_not_hold_off_the_periodic_one() {
        let state = test_server_state_with_versions(600).await;
        let (ws, doc_id, handle) = resident_doc_with(&state, "periodic-doc", &["s1"]).await;
        handle.mark_dirty();
        state.snapshot_doc(&ws, &doc_id, &handle); // the first edit: a version at once
        let store = state.doc_store();
        let first = store.list_recovery_points(&ws, &doc_id);
        assert_eq!(first.len(), 1, "the first edit's version");

        // Age it past the interval: a version's name carries its time.
        let dir = store.recovery_dir(&ws, &doc_id).unwrap();
        let aged = first[0].created_at - 700_000;
        std::fs::rename(
            dir.join(format!("{}.ydoc", first[0].id)),
            dir.join(format!("{aged}-v{}.ydoc", first[0].server_version)),
        )
        .unwrap();

        // Version history opens on a changed state: an on-demand version, now.
        store.persist_ydoc_binary(&ws, &doc_id, b"the state the panel saw").unwrap();
        assert!(store.push_on_demand_point_if_changed(&ws, &doc_id));

        // An edit: a periodic version is due, counted from the aged one.
        handle.insert_shapes("p1", &[("s2".to_string(), shape_json("s2"))]).unwrap();
        handle.mark_dirty();
        state.snapshot_doc(&ws, &doc_id, &handle);
        let newest = store.newest_regular_recovery_point(&ws, &doc_id).expect("an ordinary version");
        assert!(newest.created_at > aged, "a periodic version was taken");
    }

    /// DSK-309: keeping the on-demand version writes no new version, so the
    /// version metric doesn't count it.
    #[tokio::test]
    async fn keeping_the_on_demand_version_is_not_counted_as_a_new_one() {
        let state = test_server_state_with(TenancyConfig::default(), false).await;
        let (ws, doc_id, handle) = resident_doc_with(&state, "counted-doc", &["s1"]).await;
        handle.mark_dirty();
        state.snapshot_doc(&ws, &doc_id, &handle);
        assert!(state.doc_store().push_on_demand_point_if_changed(&ws, &doc_id));
        let before = state.version_points.load(Ordering::Relaxed);

        assert!(state.capture_version_point(&ws, &doc_id, "test"), "the state is kept");
        assert_eq!(state.version_points.load(Ordering::Relaxed), before, "not counted as a new version");
    }

    /// Sync as a client that has just loaded the document does, with nothing
    /// to add: take the relay's state, then answer its SyncStep1.
    fn sync_with_nothing_new(handle: &DocHandle) {
        use yrs::sync::SyncMessage;
        use yrs::updates::{decoder::Decode, encoder::Encode};
        use yrs::{ReadTxn, Transact, Update};
        let client = yrs::Doc::new();
        let ask = SyncMessage::SyncStep1(client.transact().state_vector()).encode_v1();
        let reply = handle.handle_sync_message(&ask).unwrap().reply.expect("the relay's state");
        let SyncMessage::SyncStep2(state) = SyncMessage::decode_v1(&reply[1..]).unwrap() else {
            panic!("expected the relay's state")
        };
        client.transact_mut().apply_update(Update::decode_v1(&state).unwrap()).unwrap();
        let answer = client.transact().encode_state_as_update_v1(&handle.state_vector());
        handle.handle_sync_message(&SyncMessage::SyncStep2(answer).encode_v1()).unwrap();
    }

    /// Open the closed document as the first participant does, from what is
    /// stored.
    fn open_stored(state: &Arc<ServerState>, ws: &WorkspaceId, doc_id: &DocId) -> Arc<DocHandle> {
        let body = state.doc_store().get_document(ws, doc_id).unwrap();
        let sidecar = state.doc_store().load_ydoc_binary(ws, doc_id);
        let handle = state.sync_registry().ensure(ws, doc_id, &body, sidecar.as_deref(), true);
        sync_with_nothing_new(&handle);
        handle
    }

    /// Someone opens the document, reads it and leaves.
    async fn read_and_leave(state: &Arc<ServerState>, ws: &WorkspaceId, doc_id: &DocId) {
        open_stored(state, ws, doc_id);
        state.evict_doc_if_unused(ws, doc_id).await;
        assert!(state.sync_registry().get(ws, doc_id).is_none(), "closed again");
    }

    /// A document with shapes and writing, last changed at a known time.
    fn diagram_and_text(id: &str) -> serde_json::Value {
        let mut body = body_with_shapes(id, &["s1", "s2", "s3"]);
        body["createdAt"] = serde_json::json!(1_000);
        body["modifiedAt"] = serde_json::json!(2_000);
        // Fractions as dragging leaves them; the first is a leftover of
        // ordinary subtraction.
        body["pages"]["p1"]["shapes"]["s1"]["x"] = serde_json::json!(2.1316282072803006e-13);
        body["pages"]["p1"]["shapes"]["s1"]["y"] = serde_json::json!(1234.5678);
        body["richTextPages"] = serde_json::json!({
            "pages": { "r1": { "id": "r1", "name": "Notes", "order": 0, "content": "<p>Some text.</p>",
                               "createdAt": 1_000, "modifiedAt": 2_000 } },
            "pageOrder": ["r1"], "activePageId": "r1"
        });
        body
    }

    /// DSK-313: reading a document adds no version to its history. Each
    /// reading used to add one, so a diagram read as often as the ring is
    /// deep lost every real version it had.
    #[tokio::test]
    async fn reading_a_document_adds_no_version() {
        let state = test_server_state_with(TenancyConfig::default(), false).await;
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("read-doc".to_string()).unwrap();
        state.doc_store().save_document(&ws, diagram_and_text("read-doc")).unwrap();
        read_and_leave(&state, &ws, &doc_id).await;
        let history = |state: &Arc<ServerState>| -> Vec<String> {
            state.doc_store().list_recovery_points(&ws, &doc_id).into_iter().map(|p| p.id).collect()
        };
        let before = history(&state);
        assert_eq!(before.len(), 1, "the first session's version");
        for _ in 0..5 {
            read_and_leave(&state, &ws, &doc_id).await;
        }
        assert_eq!(history(&state), before, "nothing added by reading");

        let handle = open_stored(&state, &ws, &doc_id);
        handle.insert_shapes("p1", &[("s4".to_string(), shape_json("s4"))]).unwrap();
        state.evict_doc_if_unused(&ws, &doc_id).await;
        assert_eq!(history(&state).len(), 2, "an edit adds one");
    }

    /// DSK-313: an open document nobody edits takes no periodic version,
    /// though its clients reconnect now and then; an edit takes one.
    #[tokio::test]
    async fn an_idle_open_document_takes_no_periodic_version() {
        let state = test_server_state_with_versions(600).await;
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("idle-doc".to_string()).unwrap();
        state.doc_store().save_document(&ws, diagram_and_text("idle-doc")).unwrap();
        let handle = open_stored(&state, &ws, &doc_id);
        state.snapshot_doc(&ws, &doc_id, &handle);
        let store = state.doc_store();
        let first = store.list_recovery_points(&ws, &doc_id);
        assert_eq!(first.len(), 1, "the first version");
        let counted = state.version_points.load(Ordering::Relaxed);

        // Past the interval: a version's name carries its time.
        let dir = store.recovery_dir(&ws, &doc_id).unwrap();
        let aged = format!("{}-v{}", first[0].created_at - 700_000, first[0].server_version);
        std::fs::rename(dir.join(format!("{}.ydoc", first[0].id)), dir.join(format!("{aged}.ydoc"))).unwrap();

        // A client reconnects while the document stays open, and again after
        // the relay let go of it and loaded it anew.
        sync_with_nothing_new(&handle);
        state.snapshot_doc(&ws, &doc_id, &handle);
        state.sync_registry().evict(&ws, &doc_id);
        let handle = open_stored(&state, &ws, &doc_id);
        state.snapshot_doc(&ws, &doc_id, &handle);
        let ids = |points: Vec<documents::RecoveryPoint>| points.into_iter().map(|p| p.id).collect::<Vec<_>>();
        assert_eq!(ids(store.list_recovery_points(&ws, &doc_id)), vec![aged.clone()], "nothing changed: no version");
        assert_eq!(state.version_points.load(Ordering::Relaxed), counted, "and none counted");

        handle.insert_shapes("p1", &[("s4".to_string(), shape_json("s4"))]).unwrap();
        state.snapshot_doc(&ws, &doc_id, &handle);
        assert_eq!(store.list_recovery_points(&ws, &doc_id).len(), 2, "an edit takes the version that was due");
        assert_eq!(state.version_points.load(Ordering::Relaxed), counted + 1);
    }

    /// DSK-313: reading a document doesn't mark it modified; an edit does.
    #[tokio::test]
    async fn reading_a_document_does_not_mark_it_modified() {
        let state = test_server_state_with(TenancyConfig::default(), false).await;
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("seen-doc".to_string()).unwrap();
        state.doc_store().save_document(&ws, diagram_and_text("seen-doc")).unwrap();
        read_and_leave(&state, &ws, &doc_id).await;
        let stored = |state: &Arc<ServerState>| state.doc_store().get_document(&ws, &doc_id).unwrap();
        let listed = |state: &Arc<ServerState>| state.doc_store().get_metadata(&ws, &doc_id).unwrap().modified_at;
        let (before, listed_before) = (stored(&state), listed(&state));
        std::thread::sleep(std::time::Duration::from_millis(5));
        read_and_leave(&state, &ws, &doc_id).await;
        assert_eq!(stored(&state), before, "the stored body is untouched, times included");
        assert_eq!(listed(&state), listed_before, "and so is the time the list shows");

        let handle = open_stored(&state, &ws, &doc_id);
        handle.insert_shapes("p1", &[("s4".to_string(), shape_json("s4"))]).unwrap();
        state.evict_doc_if_unused(&ws, &doc_id).await;
        assert!(listed(&state) > listed_before, "an edit marks it modified");
    }

    /// DSK-313: a document read for the first time gets a sidecar, and its
    /// body is written after it, its time unchanged: eviction waits for the
    /// body's upload (JP-231), so it can't drop a sidecar not yet uploaded.
    /// Reading it again writes no body.
    #[tokio::test]
    async fn a_first_sidecar_is_followed_by_the_body_eviction_waits_for() {
        let state = test_server_state_with(TenancyConfig::default(), false).await;
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("first-doc".to_string()).unwrap();
        // A body as the relay writes it, so that reading it changes nothing.
        let mut body = diagram_and_text("first-doc");
        assert!(crate::sync::DocRegistry::new().ensure(&ws, &doc_id, &body.clone(), None, false).flatten_into(&mut body));
        body["blobReferences"] = serde_json::json!([]);
        state.doc_store().save_document(&ws, body).unwrap();
        let (stored, writes) = (state.doc_store().get_document(&ws, &doc_id).unwrap(), state.doc_store().current_local_gen(&ws, &doc_id));

        read_and_leave(&state, &ws, &doc_id).await;
        assert!(state.doc_store().load_ydoc_binary(&ws, &doc_id).is_some(), "its first sidecar");
        assert_eq!(state.doc_store().current_local_gen(&ws, &doc_id), writes + 1, "and the body after it");
        assert_eq!(state.doc_store().get_document(&ws, &doc_id).unwrap()["modifiedAt"], stored["modifiedAt"], "its time as it was");

        read_and_leave(&state, &ws, &doc_id).await;
        assert_eq!(state.doc_store().current_local_gen(&ws, &doc_id), writes + 1, "no body written by reading it again");
    }

    /// DSK-313: a body whose time is ahead of the relay's clock, saved by a
    /// device whose clock is fast, gets the relay's time at the next reading.
    /// Kept, it would outrank a rename made in the editor.
    #[tokio::test]
    async fn reading_a_document_puts_a_time_ahead_of_the_clock_right() {
        let state = test_server_state_with(TenancyConfig::default(), false).await;
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("fast-clock".to_string()).unwrap();
        state.doc_store().save_document(&ws, diagram_and_text("fast-clock")).unwrap();
        read_and_leave(&state, &ws, &doc_id).await;
        let mut body = state.doc_store().get_document(&ws, &doc_id).unwrap();
        let ahead = body["modifiedAt"].as_u64().unwrap() + 300_000;
        body["modifiedAt"] = serde_json::json!(ahead);
        state.doc_store().save_document(&ws, body).unwrap();
        read_and_leave(&state, &ws, &doc_id).await;
        assert!(state.doc_store().get_metadata(&ws, &doc_id).unwrap().modified_at < ahead);
    }

    /// DSK-313: so is reading what an agent drew in a closed document. Its
    /// tools store whole numbers as `80.0`, where the relay writes `80`.
    #[tokio::test]
    async fn reading_a_document_an_agent_drew_in_does_not_mark_it_modified() {
        let state = test_server_state_with(TenancyConfig::default(), false).await;
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("agent-doc".to_string()).unwrap();
        state.doc_store().save_document(&ws, diagram_and_text("agent-doc")).unwrap();
        read_and_leave(&state, &ws, &doc_id).await;
        let mut body = state.doc_store().get_document(&ws, &doc_id).unwrap();
        body["pages"]["p1"]["shapes"]["a1"] = serde_json::json!({ "id": "a1", "type": "rectangle", "x": 80.0, "y": 40.0, "width": 160.0, "height": 80.0 });
        body["pages"]["p1"]["shapeOrder"].as_array_mut().unwrap().push(serde_json::json!("a1"));
        state.doc_store().save_document(&ws, body).unwrap();
        let drawn = state.doc_store().get_metadata(&ws, &doc_id).unwrap().modified_at;
        std::thread::sleep(std::time::Duration::from_millis(5));
        read_and_leave(&state, &ws, &doc_id).await;
        assert_eq!(state.doc_store().get_metadata(&ws, &doc_id).unwrap().modified_at, drawn);
    }

    /// DSK-313: reading a document tries its body's upload again if the last
    /// one failed: nothing else would until an edit or a restart. Once it's
    /// up, readings write nothing.
    #[tokio::test]
    async fn reading_a_document_tries_a_failed_upload_again() {
        // A stand-in for R2 that takes everything, or nothing.
        let failing = Arc::new(AtomicBool::new(false));
        let answer = failing.clone();
        let app = axum::Router::new().fallback(move |method: axum::http::Method| {
            let failing = answer.load(Ordering::SeqCst);
            async move {
                match method {
                    _ if failing => StatusCode::INTERNAL_SERVER_ERROR,
                    axum::http::Method::GET => StatusCode::NOT_FOUND,
                    _ => StatusCode::OK,
                }
            }
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await });
        let state = test_server_state_storing(StorageConfig {
            backend: "s3".into(),
            s3: Some(crate::config::S3StorageConfig {
                endpoint,
                bucket: "b".into(),
                access_key_id: "k".into(),
                secret_access_key: "s".into(),
                ..Default::default()
            }),
            ..Default::default()
        });
        let uploaded = |state: &Arc<ServerState>| {
            let (ack, done) = tokio::sync::oneshot::channel();
            assert!(state.doc_mirror_sender().unwrap().send(MirrorOp::Flush(ack)).is_ok());
            done
        };
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("up-doc".to_string()).unwrap();
        state.doc_store().save_document(&ws, diagram_and_text("up-doc")).unwrap();
        read_and_leave(&state, &ws, &doc_id).await;
        uploaded(&state).await.unwrap();

        failing.store(true, Ordering::SeqCst);
        let handle = open_stored(&state, &ws, &doc_id);
        handle.insert_shapes("p1", &[("s4".to_string(), shape_json("s4"))]).unwrap();
        state.evict_doc_if_unused(&ws, &doc_id).await;
        uploaded(&state).await.unwrap();
        assert!(state.doc_store().upload_unconfirmed(&ws, &doc_id), "the edit's upload failed");

        failing.store(false, Ordering::SeqCst);
        read_and_leave(&state, &ws, &doc_id).await;
        uploaded(&state).await.unwrap();
        assert!(!state.doc_store().upload_unconfirmed(&ws, &doc_id), "a reading tried again");
        let writes = state.doc_store().current_local_gen(&ws, &doc_id);
        read_and_leave(&state, &ws, &doc_id).await;
        assert_eq!(state.doc_store().current_local_gen(&ws, &doc_id), writes, "and the next writes nothing");
    }

    /// DSK-313: a save cut short leaves the body a version ahead of the index,
    /// which permission checks read. Reading the document brings them back in
    /// step, though nothing in it changed.
    #[tokio::test]
    async fn reading_a_document_brings_its_index_entry_back_in_step() {
        let state = test_server_state_with(TenancyConfig::default(), false).await;
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("cut-short".to_string()).unwrap();
        state.doc_store().save_document(&ws, diagram_and_text("cut-short")).unwrap();
        read_and_leave(&state, &ws, &doc_id).await;
        // A share reached the body, and the relay stopped before the index.
        let mut body = state.doc_store().get_document(&ws, &doc_id).unwrap();
        body["serverVersion"] = serde_json::json!(body["serverVersion"].as_u64().unwrap() + 1);
        body["sharedWith"] = serde_json::json!([{ "userId": "carol", "userName": "Carol", "permission": "view", "sharedAt": 1 }]);
        let versions = state.doc_store().recovery_dir(&ws, &doc_id).unwrap(); // docs/recovery/<id>
        std::fs::write(versions.ancestors().nth(2).unwrap().join("cut-short.json"), body.to_string()).unwrap();
        let shared = |state: &Arc<ServerState>| state.doc_store().get_metadata(&ws, &doc_id).unwrap().shared_with.is_some_and(|s| !s.is_empty());
        assert!(!shared(&state), "the index is behind");
        read_and_leave(&state, &ws, &doc_id).await;
        assert!(shared(&state), "back in step");
    }

    /// A change of access stored while a snapshot is under way stays. The
    /// snapshot writes back the body it read, and used to put back a share
    /// revoked meanwhile and the owner a transfer had replaced.
    #[tokio::test]
    async fn a_snapshot_under_way_keeps_a_change_of_access_made_meanwhile() {
        let state = test_server_state_with(TenancyConfig::default(), true).await;
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("shared-doc".to_string()).unwrap();
        let mut body = body_with_shapes("shared-doc", &["s1"]);
        body["ownerId"] = serde_json::json!("owner-1");
        body["ownerName"] = serde_json::json!("Owner One");
        body["sharedWith"] = serde_json::json!([{ "userId": "reader-2", "userName": "Reader Two", "permission": "view", "sharedAt": 1 }]);
        state.doc_store().save_document(&ws, body).unwrap();
        let handle = open_stored(&state, &ws, &doc_id);
        handle.insert_shapes("p1", &[("s-new".to_string(), shape_json("s-new"))]).unwrap();

        // While the snapshot holds the body it read, the owner revokes the
        // reader and hands the document to someone else.
        let store = state.doc_store().clone();
        let changed = Arc::new(std::sync::Mutex::new(None));
        let seen = changed.clone();
        let (hook_ws, hook_id) = (ws.clone(), doc_id.clone());
        *state.window_hook.lock().unwrap() = Some(Arc::new(move |at: &str, _: &DocHandle| {
            if at == "after-body-read" && seen.lock().unwrap().is_none() {
                store.update_document_shares(&hook_ws, &hook_id, &[]).unwrap();
                store.transfer_ownership(&hook_ws, &hook_id, "owner-2", "Owner Two", "owner-1").unwrap();
                *seen.lock().unwrap() = Some(store.get_document(&hook_ws, &hook_id).unwrap());
            }
        }));
        state.snapshot_doc(&ws, &doc_id, &handle);
        *state.window_hook.lock().unwrap() = None;

        let changed = changed.lock().unwrap().take().expect("the change landed while the snapshot was under way");
        let stored = state.doc_store().get_document(&ws, &doc_id).unwrap();
        assert!(stored["pages"]["p1"]["shapes"].get("s-new").is_some(), "the snapshot wrote");
        for field in ["ownerId", "ownerName", "sharedWith"] {
            assert_eq!(stored[field], changed[field], "{field}");
        }
        let listed = state.doc_store().get_metadata(&ws, &doc_id).unwrap();
        assert_eq!(listed.owner_id.as_deref(), Some("owner-2"));
        let principal = ws_principal(Some("reader-2"), Some(WorkspaceRole::Member));
        assert!(
            permissions::check_read_permission(state.doc_store(), &ws, &doc_id, &principal, true).is_err(),
            "the reader stays revoked"
        );
    }

    /// Reading a document only ever saved as JSON gives it a sidecar, edit or
    /// no edit. Loading the JSON makes new CRDT identities each time, so
    /// without one the next load would give a client still holding the first
    /// identities everything twice (DSK-313 kept this).
    #[tokio::test]
    async fn reading_a_json_only_document_keeps_the_identities_it_loaded_with() {
        let state = test_server_state_with(TenancyConfig::default(), false).await;
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("json-doc".to_string()).unwrap();
        state.doc_store().save_document(&ws, diagram_and_text("json-doc")).unwrap();
        let handle = open_stored(&state, &ws, &doc_id);
        let loaded_as = handle.state_vector();
        state.evict_doc_if_unused(&ws, &doc_id).await;
        assert_eq!(open_stored(&state, &ws, &doc_id).state_vector(), loaded_as);
    }

    /// A relay stopped between writing a document's sidecar and its stored
    /// body leaves the body behind. Reading the document brings it up to
    /// date, edit or no edit (DSK-313 kept this): what reads the body (an
    /// agent, the document list) would otherwise work from the older one.
    #[tokio::test]
    async fn reading_a_document_brings_a_body_left_behind_up_to_date() {
        let state = test_server_state_with(TenancyConfig::default(), false).await;
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("behind-doc".to_string()).unwrap();
        state.doc_store().save_document(&ws, diagram_and_text("behind-doc")).unwrap();
        let handle = open_stored(&state, &ws, &doc_id);
        state.snapshot_doc(&ws, &doc_id, &handle);
        // The edit reaches the sidecar, and the relay stops there.
        handle.insert_shapes("p1", &[("s4".to_string(), shape_json("s4"))]).unwrap();
        let version = state.doc_store().get_metadata(&ws, &doc_id).and_then(|m| m.server_version).unwrap();
        state.doc_store().persist_ydoc_binary(&ws, &doc_id, &handle.encode_binary(version)).unwrap();
        state.sync_registry().evict(&ws, &doc_id);
        let shape_stored = |state: &Arc<ServerState>| {
            state.doc_store().get_document(&ws, &doc_id).unwrap()["pages"]["p1"]["shapes"].get("s4").is_some()
        };
        assert!(!shape_stored(&state), "the body is behind");
        let listed_before = state.doc_store().get_metadata(&ws, &doc_id).unwrap().modified_at;
        std::thread::sleep(std::time::Duration::from_millis(5));
        read_and_leave(&state, &ws, &doc_id).await;
        assert!(shape_stored(&state), "brought up to date");
        assert!(
            state.doc_store().get_metadata(&ws, &doc_id).unwrap().modified_at > listed_before,
            "and listed as changed, since it did"
        );
    }

    /// A one-page body for `id` holding `shapes`.
    fn body_with_shapes(id: &str, shapes: &[&str]) -> serde_json::Value {
        let map: serde_json::Map<String, serde_json::Value> = shapes.iter().map(|s| (s.to_string(), shape_json(s))).collect();
        serde_json::json!({
            "id": id, "name": "Draft", "pageOrder": ["p1"], "activePageId": "p1",
            "pages": { "p1": { "id": "p1", "shapes": map, "shapeOrder": shapes } }
        })
    }

    /// DSK-306: shapes only ever saved as JSON (another device's REST save
    /// onto an open document) were never live here: wiping them is reported,
    /// the only trace of the loss.
    #[tokio::test]
    async fn shapes_only_ever_saved_as_json_are_reported_when_wiped() {
        let state = test_server_state_with(TenancyConfig::default(), false).await;
        let (ws, doc_id, handle) = resident_doc_with(&state, "rest-doc", &[]).await;
        handle.mark_dirty();
        state.snapshot_doc(&ws, &doc_id, &handle);
        state.doc_store().save_document(&ws, body_with_shapes("rest-doc", &["s1", "s2"])).unwrap();
        handle.mark_dirty();
        state.snapshot_doc(&ws, &doc_id, &handle);
        assert_eq!(state.snapshot_zeroing_reports.load(Ordering::Relaxed), 1, "reported");
    }

    /// DSK-306: shapes a restore puts back count as older (the restore notes
    /// them so after its overlay), so emptying the page soon after is still
    /// reported.
    #[tokio::test]
    async fn shapes_put_back_by_a_restore_count_as_older() {
        let state = test_server_state_with(TenancyConfig::default(), false).await;
        let (ws, doc_id, handle) = resident_doc_with(&state, "restored-doc", &[]).await;
        handle.mark_dirty();
        state.snapshot_doc(&ws, &doc_id, &handle);
        handle.overlay_json(&body_with_shapes("restored-doc", &["s1"]));
        handle.note_live_shapes_older();
        handle.mark_dirty();
        state.snapshot_doc(&ws, &doc_id, &handle); // the restored shape is saved
        handle.delete_shapes("p1", &["s1".to_string()]).unwrap();
        handle.mark_dirty();
        state.snapshot_doc(&ws, &doc_id, &handle);
        assert_eq!(state.snapshot_zeroing_reports.load(Ordering::Relaxed), 1, "reported");
    }

    /// DSK-306: shapes the sidecar held when the document was loaded, though
    /// its JSON didn't yet (a crash between the two writes), count as older.
    #[tokio::test]
    async fn shapes_loaded_from_the_sidecar_count_as_older() {
        let state = test_server_state_with(TenancyConfig::default(), false).await;
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("crash-doc".to_string()).unwrap();
        let empty = body_with_shapes("crash-doc", &[]);
        state.doc_store().save_document(&ws, empty.clone()).unwrap();
        let version = state.doc_store().get_metadata(&ws, &doc_id).and_then(|m| m.server_version).unwrap_or(0);
        let sidecar = crate::sync::DocRegistry::new()
            .ensure(&ws, &doc_id, &body_with_shapes("crash-doc", &["s1", "s2"]), None, false)
            .encode_binary(version);
        state.doc_store().persist_ydoc_binary(&ws, &doc_id, &sidecar).unwrap();
        let handle = state.sync_registry().ensure(&ws, &doc_id, &empty, Some(&sidecar), true);
        assert_eq!(handle.shape_count(), 2, "the sidecar's shapes are live");
        handle.mark_dirty();
        state.snapshot_doc(&ws, &doc_id, &handle); // the JSON catches up
        handle.delete_shapes("p1", &["s1".to_string(), "s2".to_string()]).unwrap();
        handle.mark_dirty();
        state.snapshot_doc(&ws, &doc_id, &handle);
        assert_eq!(state.snapshot_zeroing_reports.load(Ordering::Relaxed), 1, "reported");
    }

    /// DSK-306, through the real restore: what an in-place restore puts back
    /// counts as older, so emptying it soon after is reported.
    #[tokio::test]
    async fn a_page_emptied_after_a_real_restore_is_reported() {
        let state = test_server_state_with(TenancyConfig::default(), false).await;
        let (ws, doc_id, handle) = resident_doc_with(&state, "restore-doc", &[]).await;
        handle.mark_dirty();
        state.snapshot_doc(&ws, &doc_id, &handle);
        let target = crate::api::RestoreTarget { handle: handle.clone(), was_resident: true, kept: handle.state_vector() };
        let response = crate::api::commit_restore_in_place(
            &state,
            &ws,
            &doc_id,
            body_with_shapes("restore-doc", &["s1"]),
            None,
            "tester",
            "point-1",
            &target,
        )
        .await;
        assert!(response.status().is_success(), "restored: {}", response.status());
        let live = state.sync_registry().get(&ws, &doc_id).expect("still resident");
        live.delete_shapes("p1", &["s1".to_string()]).unwrap();
        live.mark_dirty();
        state.snapshot_doc(&ws, &doc_id, &live);
        assert_eq!(state.snapshot_zeroing_reports.load(Ordering::Relaxed), 1, "reported");
    }

    // DSK-311: restore in place, through `api::restore_in_place`: everything
    // the restore handler does once it has checked the caller and taken the
    // document's restore slot.

    async fn restore_point(state: &Arc<ServerState>, ws: &WorkspaceId, doc_id: &DocId, point: &str) -> axum::http::StatusCode {
        crate::api::restore_in_place(state, ws, doc_id, point, None, "alice").await.status()
    }

    /// Hydrate a closed document, as opening it does.
    fn open(state: &Arc<ServerState>, ws: &WorkspaceId, doc_id: &DocId) -> Arc<DocHandle> {
        let body = state.doc_store().get_document(ws, doc_id).unwrap();
        let sidecar = state.doc_store().load_ydoc_binary(ws, doc_id);
        state.sync_registry().ensure(ws, doc_id, &body, sidecar.as_deref(), true)
    }

    /// DSK-317: a writing page without text in it is still there after the
    /// closed document is filed, shared, renamed or restored, and after it was
    /// only ever saved as JSON.
    #[tokio::test]
    async fn a_page_without_text_is_not_an_empty_page() {
        let file = format!("<p><span data-file-ref data-blob-ref=\"blob://{}\" data-file-name=\"report.pdf\">report.pdf</span></p>", "a".repeat(64));
        let cell = "<td><p></p></td>";
        let pages: Vec<(&str, String)> = vec![
            ("a file", file),
            ("an embedded diagram", "<div data-type=\"embedded-group\" data-group-id=\"g1\" data-group-name=\"Flow\"></div>".into()),
            ("a blank table", format!("<table><tbody><tr>{cell}{cell}</tr><tr>{cell}{cell}</tr></tbody></table>")),
            ("a blank checklist", "<ul data-type=\"taskList\"><li data-type=\"taskItem\" data-checked=\"false\"><p></p></li></ul>".into()),
            ("a blank list", "<ul><li><p></p></li><li><p></p></li></ul>".into()),
            ("a blank heading", "<h1></h1>".into()),
            ("an image", "<img src=\"blob://b\">".into()),
            ("a rule", "<hr>".into()),
            ("a formula", "<div data-math-block data-latex=\"x^2\"></div>".into()),
            ("a citation", "<p><span data-citation data-ref-id=\"k\" data-label=\"(K)\">(K)</span></p>".into()),
            ("a field", "<p><span data-field data-name=\"v\" data-label=\"\"></span></p>".into()),
        ];
        for (what, html) in pages {
            let state = test_server_state_with(TenancyConfig::default(), true).await;
            let ws = WorkspaceId::single_tenant();
            let doc_id = DocId::from_http_path("no-text".to_string()).unwrap();
            let mut body = body_with_shapes("no-text", &["s1"]);
            let page = serde_json::json!({ "id": "r1", "name": "Notes", "order": 0, "content": html });
            body["richTextPages"] = serde_json::json!({ "pages": { "r1": page }, "pageOrder": ["r1"], "activePageId": "r1" });
            state.doc_store().save_document(&ws, body).unwrap();
            let first = open(&state, &ws, &doc_id).prose_pages();
            assert_eq!(first.len(), 1, "{what}: opened after a JSON save");
            assert_ne!(first[0].1, "<p></p>", "{what}");

            let store = state.doc_store();
            let file_it = || store.update_document_collection(&ws, &doc_id, Some("c1"));
            let share_it = || {
                let ann = crate::server::protocol::ShareEntry { user_id: "ann".into(), user_name: "Ann".into(), permission: "view".into() };
                store.update_document_shares(&ws, &doc_id, &[ann])
            };
            let rename_it = || {
                let mut doc = store.get_document(&ws, &doc_id)?;
                doc["name"] = serde_json::json!("Renamed");
                store.save_document(&ws, doc).map(|_| ())
            };
            for (change, make) in [("filed", &file_it as &dyn Fn() -> Result<(), String>), ("shared", &share_it), ("renamed", &rename_it)] {
                state.evict_doc_if_unused(&ws, &doc_id).await;
                make().unwrap();
                assert_eq!(open(&state, &ws, &doc_id).prose_pages(), first, "{what}, {change}");
            }

            let handle = open(&state, &ws, &doc_id);
            handle.mark_dirty();
            state.snapshot_doc(&ws, &doc_id, &handle);
            assert!(store.push_recovery_point(&ws, &doc_id));
            let point = store.newest_recovery_point(&ws, &doc_id).expect("a version").id;
            handle.insert_shapes("p1", &[("s2".to_string(), shape_json("s2"))]).unwrap();
            assert_eq!(restore_point(&state, &ws, &doc_id, &point).await, axum::http::StatusCode::OK, "{what}");
            assert_eq!(handle.prose_pages(), first, "{what}, restored");
        }
    }

    /// DSK-317: filing a closed document leaves its pages exactly as they were,
    /// also one that doesn't come out the same when it's read back from HTML. A
    /// page built again loses what a colleague typed in it offline.
    #[tokio::test]
    async fn a_page_nobody_wrote_is_left_alone() {
        use yrs::types::text::Text;
        use yrs::updates::encoder::Encode;
        use yrs::{ReadTxn, Transact, XmlElementPrelim, XmlFragment, XmlTextPrelim};
        for (kind, text) in [("paragraph", "Notes "), ("paragraph", "two  spaces"), ("heading", "\tTitle"), ("paragraph", " "), ("madeLater", "")] {
            let state = test_server_state_with(TenancyConfig::default(), true).await;
            let ws = WorkspaceId::single_tenant();
            let doc_id = DocId::from_http_path("unchanged".to_string()).unwrap();
            let mut body = body_with_shapes("unchanged", &["s1"]);
            let page = serde_json::json!({ "id": "r1", "name": "Notes", "order": 0, "content": "" });
            body["richTextPages"] = serde_json::json!({ "pages": { "r1": page }, "pageOrder": ["r1"], "activePageId": "r1" });
            state.doc_store().save_document(&ws, body).unwrap();

            let colleague = yrs::Doc::new();
            let page = colleague.get_or_insert_xml_fragment("prose:r1");
            let written = {
                let mut txn = colleague.transact_mut();
                page.push_back(&mut txn, XmlElementPrelim::empty(kind)).push_back(&mut txn, XmlTextPrelim::new(text))
            };
            let sent = |since: &yrs::StateVector| yrs::sync::SyncMessage::Update(colleague.transact().encode_state_as_update_v1(since)).encode_v1();
            let handle = open(&state, &ws, &doc_id);
            handle.handle_sync_message(&sent(&yrs::StateVector::default())).unwrap();
            handle.mark_dirty();
            state.snapshot_doc(&ws, &doc_id, &handle);
            drop(handle);
            state.evict_doc_if_unused(&ws, &doc_id).await;

            state.doc_store().update_document_collection(&ws, &doc_id, Some("c1")).unwrap();
            let known = colleague.transact().state_vector();
            written.push(&mut colleague.transact_mut(), "typed offline");
            let handle = open(&state, &ws, &doc_id);
            handle.handle_sync_message(&sent(&known)).unwrap();
            let pages = handle.prose_pages();
            assert!(pages.len() == 1 && pages[0].1.contains("typed offline"), "{kind} {text:?}: {pages:?}");
        }
    }

    /// And one that was really emptied stays empty.
    #[tokio::test]
    async fn an_emptied_page_stays_empty() {
        for html in ["", "<p></p>", "<p> </p><p></p>", "<p><br></p>", "<p>&nbsp;</p>"] {
            let state = test_server_state_with(TenancyConfig::default(), true).await;
            let ws = WorkspaceId::single_tenant();
            let doc_id = DocId::from_http_path("emptied".to_string()).unwrap();
            let mut body = body_with_shapes("emptied", &["s1"]);
            let page = serde_json::json!({ "id": "r1", "name": "Notes", "order": 0, "content": "<p>Words</p>" });
            body["richTextPages"] = serde_json::json!({ "pages": { "r1": page }, "pageOrder": ["r1"], "activePageId": "r1" });
            state.doc_store().save_document(&ws, body).unwrap();
            assert_eq!(open(&state, &ws, &doc_id).prose_pages().len(), 1);
            state.evict_doc_if_unused(&ws, &doc_id).await;
            let mut doc = state.doc_store().get_document(&ws, &doc_id).unwrap();
            doc["richTextPages"]["pages"]["r1"]["content"] = serde_json::json!(html);
            state.doc_store().save_document(&ws, doc).unwrap();
            assert!(open(&state, &ws, &doc_id).prose_pages().is_empty(), "{html:?}");
        }
    }

    /// How many of the document's versions hold shape `shape` on page `p1`.
    fn versions_with_shape(state: &Arc<ServerState>, ws: &WorkspaceId, doc_id: &DocId, shape: &str) -> usize {
        let store = state.doc_store();
        store
            .list_recovery_points(ws, doc_id)
            .into_iter()
            .filter(|p| {
                let bytes = store.read_recovery_point(ws, doc_id, &p.id).expect("a version");
                crate::sync::DocHandle::from_sidecar_bytes(&bytes, Some("p1".to_string()))
                    .expect("the version decodes")
                    .shapes_json("p1")
                    .contains_key(shape)
            })
            .count()
    }

    /// A document holding `shapes`, with a version of that state, and closed.
    async fn closed_doc_with_a_version(state: &Arc<ServerState>, id: &str, shapes: &[&str]) -> (WorkspaceId, DocId, String) {
        let (ws, doc_id, handle) = resident_doc_with(state, id, shapes).await;
        handle.mark_dirty();
        state.snapshot_doc(&ws, &doc_id, &handle);
        assert!(state.doc_store().push_recovery_point(&ws, &doc_id));
        let point = state.doc_store().newest_recovery_point(&ws, &doc_id).unwrap().id;
        state.evict_doc_if_unused(&ws, &doc_id).await;
        assert!(state.sync_registry().get(&ws, &doc_id).is_none(), "closed");
        (ws, doc_id, point)
    }

    /// Add `shape` to the stored body only: a write made while the document
    /// is closed (an agent writing to it, a REST save).
    fn write_while_closed(state: &Arc<ServerState>, ws: &WorkspaceId, doc_id: &DocId, shape: &str) {
        let mut body = state.doc_store().get_document(ws, doc_id).unwrap();
        body["pages"]["p1"]["shapes"][shape] = shape_json(shape);
        body["pages"]["p1"]["shapeOrder"].as_array_mut().unwrap().push(serde_json::json!(shape));
        state.doc_store().save_document_with_expected_version(ws, body, None, None).unwrap();
    }

    /// 1. A write that reached only the stored body while nobody had the
    /// document open is kept as a version before the restore replaces it, and
    /// the document is closed again after.
    #[tokio::test]
    async fn a_restore_keeps_a_write_made_while_the_document_was_closed() {
        let state = test_server_state_with(TenancyConfig::default(), false).await;
        let (ws, doc_id, point) = closed_doc_with_a_version(&state, "closed-doc", &["s-old"]).await;
        write_while_closed(&state, &ws, &doc_id, "s-closed");

        assert_eq!(restore_point(&state, &ws, &doc_id, &point).await, axum::http::StatusCode::OK);
        assert!(versions_with_shape(&state, &ws, &doc_id, "s-closed") > 0, "a version holds the write");
        assert!(state.sync_registry().get(&ws, &doc_id).is_none(), "closed again");
    }

    /// A restore closes the document it opened before it lets go of its slot,
    /// as the route holds it: a restore in flight keeps a document open only
    /// from other closes.
    #[tokio::test]
    async fn a_restore_holding_its_slot_closes_the_document_it_opened() {
        let state = test_server_state_with(TenancyConfig::default(), false).await;
        let (ws, doc_id, point) = closed_doc_with_a_version(&state, "closed-doc", &["s-old"]).await;
        let slot = state.begin_restore(&ws, &doc_id).expect("the restore slot");

        assert_eq!(restore_point(&state, &ws, &doc_id, &point).await, axum::http::StatusCode::OK);
        assert!(state.sync_registry().get(&ws, &doc_id).is_none(), "closed again, its slot still held");
        drop(slot);
    }

    /// 2. The interval sweeper leaves a document being restored to the
    /// restore: it stays dirty, and is swept again once the restore is done.
    #[tokio::test]
    async fn the_sweeper_leaves_a_restore_in_flight_to_the_restore() {
        let state = test_server_state_with(TenancyConfig::default(), false).await;
        let (ws, doc_id, handle) = resident_doc_with(&state, "sweep-doc", &["s1"]).await;
        handle.mark_dirty();
        let slot = state.begin_restore(&ws, &doc_id).expect("the restore slot");
        state.sweep_snapshots(SWEEP_TICK);
        assert!(handle.take_dirty(), "still dirty: the restore snapshots it");

        handle.mark_dirty();
        drop(slot);
        state.sweep_snapshots(SWEEP_TICK);
        assert!(!handle.take_dirty(), "swept once the restore is done");
    }

    /// A body for `id` with one empty canvas page and the writing pages
    /// `pages`, each holding one paragraph.
    fn prose_body(id: &str, pages: &[(&str, &str)]) -> serde_json::Value {
        let mut map = serde_json::Map::new();
        for (i, (pid, text)) in pages.iter().enumerate() {
            map.insert(
                pid.to_string(),
                serde_json::json!({ "id": pid, "name": pid, "order": i, "content": format!("<p>{text}</p>") }),
            );
        }
        serde_json::json!({
            "id": id, "name": "Draft", "pageOrder": ["p1"], "activePageId": "p1",
            "pages": { "p1": { "id": "p1", "shapes": {}, "shapeOrder": [] } },
            "richTextPages": { "pages": map, "pageOrder": pages.iter().map(|(p, _)| p.to_string()).collect::<Vec<_>>() }
        })
    }

    /// 3. A restore to a version from before two writing pages were added is
    /// a restore, not a wipe: no report, and no backup beyond the version the
    /// restore keeps of what it replaced.
    #[tokio::test]
    async fn a_restore_that_drops_writing_pages_is_not_reported() {
        let state = test_server_state_with(TenancyConfig::default(), false).await;
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("prose-doc".to_string()).unwrap();
        let then = prose_body("prose-doc", &[("pa", "Alpha")]);
        let now = prose_body("prose-doc", &[("pa", "Alpha"), ("pb", "Beta"), ("pc", "Gamma")]);
        state.doc_store().save_document(&ws, now.clone()).unwrap();
        let then_bin = crate::sync::DocRegistry::new().ensure(&ws, &doc_id, &then, None, false).encode_binary(1);
        state.doc_store().persist_ydoc_binary(&ws, &doc_id, &then_bin).unwrap();
        assert!(state.doc_store().push_recovery_point(&ws, &doc_id));
        let point = state.doc_store().newest_recovery_point(&ws, &doc_id).unwrap().id;
        let handle = state.sync_registry().ensure(&ws, &doc_id, &now, None, false);
        handle.mark_dirty();
        state.snapshot_doc(&ws, &doc_id, &handle);
        let versions = state.doc_store().list_recovery_points(&ws, &doc_id).len();

        assert_eq!(restore_point(&state, &ws, &doc_id, &point).await, axum::http::StatusCode::OK);
        let stored = state.doc_store().get_document(&ws, &doc_id).unwrap();
        let pages: Vec<&String> = stored["richTextPages"]["pages"].as_object().unwrap().keys().collect();
        assert_eq!(pages, vec!["pa"], "the restore removed the later pages");
        assert_eq!(state.snapshot_zeroing_reports.load(Ordering::Relaxed), 0, "not reported as a wipe");
        assert_eq!(
            state.doc_store().list_recovery_points(&ws, &doc_id).len(),
            versions + 1,
            "one version: what the restore replaced"
        );
    }

    /// 4. A restore whose save fails (a read-only or full volume) answers an
    /// error and leaves the open document as it was: nothing reaches it, or
    /// anyone's editor, before the restore is stored.
    #[tokio::test]
    async fn a_restore_whose_save_fails_leaves_the_document_alone() {
        use std::os::unix::fs::PermissionsExt;
        let state = test_server_state_with(TenancyConfig::default(), false).await;
        let (ws, doc_id, handle) = resident_doc_with(&state, "failing-doc", &["s-old"]).await;
        handle.mark_dirty();
        state.snapshot_doc(&ws, &doc_id, &handle);
        assert!(state.doc_store().push_recovery_point(&ws, &doc_id));
        let point = state.doc_store().newest_recovery_point(&ws, &doc_id).unwrap().id;
        handle.insert_shapes("p1", &[("s-now".to_string(), shape_json("s-now"))]).unwrap();
        handle.mark_dirty();
        state.snapshot_doc(&ws, &doc_id, &handle);

        let docs = state.doc_store().documents_dir().join("workspaces").join(ws.as_str()).join("docs");
        std::fs::set_permissions(&docs, std::fs::Permissions::from_mode(0o555)).unwrap();
        let status = restore_point(&state, &ws, &doc_id, &point).await;
        std::fs::set_permissions(&docs, std::fs::Permissions::from_mode(0o755)).unwrap();

        assert_ne!(status, axum::http::StatusCode::OK, "the save failed");
        assert!(handle.shapes_json("p1").contains_key("s-now"), "the open document is as it was");
    }

    /// 5a. "Its name … stay as they are now": a rename the sweep hasn't
    /// flushed yet is today's name, and the restore keeps it.
    #[tokio::test]
    async fn a_rename_not_yet_flushed_survives_a_restore() {
        let state = test_server_state_with(TenancyConfig::default(), false).await;
        let (ws, doc_id, handle) = resident_doc_with(&state, "renamed-doc", &["s1"]).await;
        handle.mark_dirty();
        state.snapshot_doc(&ws, &doc_id, &handle);
        assert!(state.doc_store().push_recovery_point(&ws, &doc_id));
        let point = state.doc_store().newest_recovery_point(&ws, &doc_id).unwrap().id;
        // A collaborator renames it (a CRDT rename) seconds before.
        let now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let _ = handle.set_metadata_title("Renamed", now_ms);

        assert_eq!(restore_point(&state, &ws, &doc_id, &point).await, axum::http::StatusCode::OK);
        assert_eq!(state.doc_store().get_document(&ws, &doc_id).unwrap()["name"], "Renamed");
    }

    /// 5b. A restore's result answers a retry while the document is as the
    /// restore left it; after edits, restoring the version again restores it.
    #[tokio::test]
    async fn a_restores_result_answers_only_an_unchanged_document() {
        let state = test_server_state_with(TenancyConfig::default(), false).await;
        let (ws, doc_id, handle) = resident_doc_with(&state, "again-doc", &["s-old"]).await;
        handle.mark_dirty();
        state.snapshot_doc(&ws, &doc_id, &handle);
        assert!(state.doc_store().push_recovery_point(&ws, &doc_id));
        let point = state.doc_store().newest_recovery_point(&ws, &doc_id).unwrap().id;
        assert_eq!(restore_point(&state, &ws, &doc_id, &point).await, axum::http::StatusCode::OK);
        assert!(state.recent_restore(&ws, &doc_id, &point, "alice").is_some(), "a retry gets the first result");

        handle.insert_shapes("p1", &[("s-after".to_string(), shape_json("s-after"))]).unwrap();
        assert!(state.recent_restore(&ws, &doc_id, &point, "alice").is_none(), "after edits, it restores again");
    }

    // DSK-311, second review.

    /// `test_server_state_with` keeping `ring` versions per document, with no
    /// periodic ones.
    async fn test_server_state_with_ring(ring: usize) -> Arc<ServerState> {
        let temp_dir = tempfile::tempdir().unwrap().keep();
        let tenancy = TenancyConfig::default();
        let write_limiter = Arc::new(build_workspace_limiter(tenancy.limits.writes_per_sec, tenancy.limits.writes_burst));
        Arc::new(ServerState::new(
            temp_dir,
            StorageConfig::default(),
            test_auth_state(),
            None,
            "default".to_string(),
            tenancy,
            write_limiter,
            Arc::new(AtomicU64::new(0)),
            Arc::new(AtomicU64::new(0)),
            false,
            true,
            true,
            0,
            ring,
            false,
            #[cfg(debug_assertions)]
            None,
        ))
    }

    fn version_ids(state: &Arc<ServerState>, ws: &WorkspaceId, doc_id: &DocId) -> Vec<String> {
        state.doc_store().list_recovery_points(ws, doc_id).into_iter().map(|p| p.id).collect()
    }

    /// 6. Restoring the oldest version of a full history. The restore's
    /// "before-restore" version pushed it out first: the restore failed, and
    /// the version was gone. It's restored now, and stays a version until a
    /// later one is taken.
    #[tokio::test]
    async fn restoring_the_oldest_version_of_a_full_history() {
        let state = test_server_state_with_ring(2).await;
        let (ws, doc_id, handle) = resident_doc_with(&state, "ring-doc", &["s-a"]).await;
        handle.mark_dirty();
        state.snapshot_doc(&ws, &doc_id, &handle);
        assert!(state.doc_store().push_recovery_point(&ws, &doc_id));
        let oldest = state.doc_store().newest_recovery_point(&ws, &doc_id).unwrap().id;
        handle.insert_shapes("p1", &[("s-b".to_string(), shape_json("s-b"))]).unwrap();
        state.snapshot_doc(&ws, &doc_id, &handle);
        assert!(state.doc_store().push_recovery_point(&ws, &doc_id), "the history is full");
        handle.insert_shapes("p1", &[("s-c".to_string(), shape_json("s-c"))]).unwrap();

        assert_eq!(restore_point(&state, &ws, &doc_id, &oldest).await, axum::http::StatusCode::OK);
        let live: Vec<String> = handle.shapes_json("p1").keys().cloned().collect();
        assert_eq!(live, vec!["s-a".to_string()], "the oldest version is in place");
        assert!(version_ids(&state, &ws, &doc_id).contains(&oldest), "and still a version");
        assert!(versions_with_shape(&state, &ws, &doc_id, "s-c") > 0, "what it replaced is a version");
    }

    /// 7. A version that isn't there changes nothing: no version is taken and
    /// a closed document isn't opened, as the restore checks it first.
    #[tokio::test]
    async fn restoring_a_version_that_isnt_there_changes_nothing() {
        let state = test_server_state_with(TenancyConfig::default(), false).await;
        let (ws, doc_id, point) = closed_doc_with_a_version(&state, "missing-doc", &["s-old"]).await;
        write_while_closed(&state, &ws, &doc_id, "s-closed");
        let missing = format!("{}9", point.split_once("-v").unwrap().0) + "-v1";

        assert_eq!(restore_point(&state, &ws, &doc_id, &missing).await, axum::http::StatusCode::NOT_FOUND);
        assert_eq!(version_ids(&state, &ws, &doc_id), vec![point], "no version taken");
        assert!(state.sync_registry().get(&ws, &doc_id).is_none(), "not opened");
    }

    /// 8. A restore that empties a canvas isn't reported as a wipe: the
    /// canvas check measures against the stored body, which the restore saved
    /// before putting the version in place.
    #[tokio::test]
    async fn a_restore_that_empties_a_canvas_is_not_reported() {
        let state = test_server_state_with(TenancyConfig::default(), false).await;
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("emptied-doc".to_string()).unwrap();
        let now = body_with_shapes("emptied-doc", &["s1", "s2"]);
        state.doc_store().save_document(&ws, now.clone()).unwrap();
        let then = crate::sync::DocRegistry::new().ensure(&ws, &doc_id, &body_with_shapes("emptied-doc", &["gone"]), None, false);
        then.delete_shapes("p1", &["gone".to_string()]).unwrap();
        state.doc_store().persist_ydoc_binary(&ws, &doc_id, &then.encode_binary(1)).unwrap();
        assert!(state.doc_store().push_recovery_point(&ws, &doc_id));
        let point = state.doc_store().newest_recovery_point(&ws, &doc_id).unwrap().id;
        let handle = state.sync_registry().ensure(&ws, &doc_id, &now, None, false);
        handle.mark_dirty();
        state.snapshot_doc(&ws, &doc_id, &handle);

        assert_eq!(restore_point(&state, &ws, &doc_id, &point).await, axum::http::StatusCode::OK);
        assert!(handle.shapes_json("p1").is_empty(), "the canvas is empty, as the version was");
        assert_eq!(state.snapshot_zeroing_reports.load(Ordering::Relaxed), 0, "not reported");
    }

    /// 9. A client wiping the restored canvas before the restore's own
    /// snapshot is reported: only the writing-page check measures against
    /// what the restore put in place.
    #[tokio::test]
    async fn a_wipe_inside_a_restore_is_still_reported() {
        let state = test_server_state_with(TenancyConfig::default(), false).await;
        let (ws, doc_id, handle) = resident_doc_with(&state, "wiped-doc", &["s-now"]).await;
        handle.mark_dirty();
        state.snapshot_doc(&ws, &doc_id, &handle);
        // The restore saves the version's body, then puts it in place.
        let restored = body_with_shapes("wiped-doc", &["r1", "r2"]);
        state.doc_store().save_document_with_expected_version(&ws, restored.clone(), None, None).unwrap();
        handle.overlay_json(&restored);
        handle.note_live_shapes_older();
        let restored_prose = handle.prose_count();
        // A client wipes the restored canvas before the restore's snapshot.
        handle.delete_shapes("p1", &["r1".to_string(), "r2".to_string()]).unwrap();
        handle.mark_dirty();
        state.snapshot_restored_doc(&ws, &doc_id, &handle, restored_prose);
        assert_eq!(state.snapshot_zeroing_reports.load(Ordering::Relaxed), 1, "reported");
    }

    /// 10. Closing a document, as its last client leaves or after opening
    /// Version history on it, waits for a restore of it to finish. Evicted in
    /// the middle, the restore would carry on with a handle nobody else has,
    /// and a client joining at once would put the old state back over it.
    #[tokio::test]
    async fn closing_a_document_waits_for_its_restore() {
        for after_capture in [false, true] {
            let state = test_server_state_with(TenancyConfig::default(), false).await;
            let (ws, doc_id, _handle) = resident_doc_with(&state, "closing-doc", &["s1"]).await;
            let slot = state.begin_restore(&ws, &doc_id).unwrap();
            let closing = {
                let (state, ws, doc_id) = (Arc::clone(&state), ws.clone(), doc_id.clone());
                tokio::spawn(async move {
                    if after_capture {
                        state.evict_captured_if_unused(&ws, &doc_id).await;
                    } else {
                        state.evict_doc_if_unused(&ws, &doc_id).await;
                    }
                })
            };
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            assert!(state.sync_registry().get(&ws, &doc_id).is_some(), "open while the restore runs");
            drop(slot);
            tokio::time::timeout(std::time::Duration::from_secs(5), closing).await.unwrap().unwrap();
            assert!(state.sync_registry().get(&ws, &doc_id).is_none(), "closed once it's done");
        }
    }

    /// 11. Opening Version history while a restore runs saves nothing: the
    /// restore keeps its own version, and a flush inside it could save a
    /// half-restored document or report the restore as a wipe.
    #[tokio::test]
    async fn opening_version_history_during_a_restore_saves_nothing() {
        let state = test_server_state_with(TenancyConfig::default(), false).await;
        let (ws, doc_id, handle) = resident_doc_with(&state, "busy-doc", &["s1"]).await;
        handle.mark_dirty();
        let slot = state.begin_restore(&ws, &doc_id).unwrap();
        assert_eq!(state.capture_on_open(&ws, &doc_id).await, Some(false));
        assert!(handle.take_dirty(), "not flushed: that's the restore's");
        assert!(version_ids(&state, &ws, &doc_id).is_empty(), "no version");

        drop(slot);
        handle.mark_dirty();
        assert_eq!(state.capture_on_open(&ws, &doc_id).await, Some(true), "once it's done, it saves");
    }

    /// 12. The shutdown flush waits for the restores running: until they end,
    /// or its deadline.
    #[tokio::test]
    async fn the_shutdown_flush_waits_for_restores() {
        let state = test_server_state_with(TenancyConfig::default(), false).await;
        let (ws, doc_id, _handle) = resident_doc_with(&state, "stopping-doc", &["s1"]).await;
        let slot = state.begin_restore(&ws, &doc_id).unwrap();
        let soon = tokio::time::Instant::now() + std::time::Duration::from_millis(50);
        assert_eq!(state.wait_for_restores(soon).await, 1, "still running at the deadline");

        let waiting = {
            let state = Arc::clone(&state);
            tokio::spawn(async move {
                state.wait_for_restores(tokio::time::Instant::now() + std::time::Duration::from_secs(30)).await
            })
        };
        tokio::time::sleep(std::time::Duration::from_millis(30)).await;
        drop(slot);
        let left = tokio::time::timeout(std::time::Duration::from_secs(5), waiting).await.unwrap().unwrap();
        assert_eq!(left, 0, "it returns as the restore ends");
    }

    /// 13. A restore's result isn't served for a document written to while
    /// closed since (an agent, a REST save): the state vector can't see that
    /// write, the stored version can. Restoring the version again restores it.
    #[tokio::test]
    async fn a_restores_result_isnt_served_after_a_write_made_while_closed() {
        let state = test_server_state_with(TenancyConfig::default(), false).await;
        let (ws, doc_id, point) = closed_doc_with_a_version(&state, "cached-doc", &["s-old"]).await;
        assert_eq!(restore_point(&state, &ws, &doc_id, &point).await, axum::http::StatusCode::OK);
        assert!(state.sync_registry().get(&ws, &doc_id).is_none(), "closed again");
        assert!(state.recent_restore(&ws, &doc_id, &point, "alice").is_some(), "a retry gets the first result");

        write_while_closed(&state, &ws, &doc_id, "s-agent");
        assert!(state.recent_restore(&ws, &doc_id, &point, "alice").is_none(), "after a write, it restores again");
    }

    /// 14. A client's edit landing after the restore's "before-restore"
    /// version was taken, and before the restore replaces the document, is
    /// kept in a version too.
    #[tokio::test]
    async fn an_edit_made_during_a_restore_is_kept_in_a_version() {
        let state = test_server_state_with(TenancyConfig::default(), false).await;
        let (ws, doc_id, handle) = resident_doc_with(&state, "racing-doc", &["s-old"]).await;
        handle.mark_dirty();
        state.snapshot_doc(&ws, &doc_id, &handle);
        // The restore's "before-restore" version, then a client's edit.
        let kept = handle.state_vector();
        assert!(state.capture_version_point(&ws, &doc_id, "before-restore"));
        handle.insert_shapes("p1", &[("s-peer".to_string(), shape_json("s-peer"))]).unwrap();

        let target = crate::api::RestoreTarget { handle: handle.clone(), was_resident: true, kept };
        let response = crate::api::commit_restore_in_place(
            &state,
            &ws,
            &doc_id,
            body_with_shapes("racing-doc", &["s-version"]),
            None,
            "alice",
            "point-1",
            &target,
        )
        .await;
        assert!(response.status().is_success(), "restored: {}", response.status());
        assert!(!handle.shapes_json("p1").contains_key("s-peer"), "the restore replaced the edit");
        assert!(versions_with_shape(&state, &ws, &doc_id, "s-peer") > 0, "and a version holds it");
    }

    /// 15. Keeping such an edit writes only the sidecar, under the stored
    /// version the state belongs to: the restore has already saved its body,
    /// which must not go back to the state it replaces. Nothing is kept when
    /// nothing moved.
    #[tokio::test]
    async fn keeping_an_edit_made_during_a_restore_writes_only_the_sidecar() {
        let state = test_server_state_with(TenancyConfig::default(), false).await;
        let (ws, doc_id, handle) = resident_doc_with(&state, "sidecar-doc", &["s-old"]).await;
        handle.mark_dirty();
        state.snapshot_doc(&ws, &doc_id, &handle);
        let kept = handle.state_vector();
        assert!(state.capture_version_point(&ws, &doc_id, "before-restore"));
        let versions = version_ids(&state, &ws, &doc_id).len();

        state.keep_edits_since(&ws, &doc_id, &handle, &kept, 7);
        assert_eq!(version_ids(&state, &ws, &doc_id).len(), versions, "nothing moved: nothing kept");

        handle.insert_shapes("p1", &[("s-peer".to_string(), shape_json("s-peer"))]).unwrap();
        state.keep_edits_since(&ws, &doc_id, &handle, &kept, 7);
        let sidecar = state.doc_store().load_ydoc_binary(&ws, &doc_id).unwrap();
        assert_eq!(u64::from_le_bytes(sidecar[8..16].try_into().unwrap()), 7, "under the version given");
        let stored = state.doc_store().get_document(&ws, &doc_id).unwrap();
        assert!(stored["pages"]["p1"]["shapes"].get("s-peer").is_none(), "the stored body is untouched");
        assert!(versions_with_shape(&state, &ws, &doc_id, "s-peer") > 0, "a version holds the edit");
    }

    // DSK-311, third review: windows a test reaches through `at_window`.

    /// 16. A client's edit landing while the restore's flush writes the
    /// stored body, after the sidecar, is kept in a version: the restore
    /// compares with the state as the flush began, which that sidecar holds.
    #[tokio::test]
    async fn an_edit_during_the_restores_flush_is_kept_in_a_version() {
        for closed in [false, true] {
            let state = test_server_state_with(TenancyConfig::default(), false).await;
            let (ws, doc_id, handle) = resident_doc_with(&state, "flushing-doc", &["s-old"]).await;
            handle.mark_dirty();
            state.snapshot_doc(&ws, &doc_id, &handle);
            assert!(state.doc_store().push_recovery_point(&ws, &doc_id));
            let point = state.doc_store().newest_recovery_point(&ws, &doc_id).unwrap().id;
            if closed {
                state.evict_doc_if_unused(&ws, &doc_id).await;
                write_while_closed(&state, &ws, &doc_id, "s-now");
            } else {
                handle.insert_shapes("p1", &[("s-now".to_string(), shape_json("s-now"))]).unwrap();
            }
            // The edit lands once, as the restore's flush has written its
            // sidecar (a client joining the document opened for it, if closed).
            let landed = AtomicBool::new(false);
            *state.window_hook.lock().unwrap() = Some(Arc::new(move |at: &str, h: &DocHandle| {
                if at == "after-sidecar-write" && !landed.swap(true, Ordering::SeqCst) {
                    h.insert_shapes("p1", &[("s-late".to_string(), shape_json("s-late"))]).unwrap();
                }
            }));

            assert_eq!(restore_point(&state, &ws, &doc_id, &point).await, axum::http::StatusCode::OK);
            let stored = state.doc_store().get_document(&ws, &doc_id).unwrap();
            assert!(stored["pages"]["p1"]["shapes"].get("s-late").is_none(), "closed {closed}: the restore replaced the edit");
            assert!(versions_with_shape(&state, &ws, &doc_id, "s-late") > 0, "closed {closed}: and a version holds it");
        }
    }

    /// 17. A client emptying two writing pages right after the restore's
    /// overlay is reported: the guard's baseline is counted from the restored
    /// body, which no client can change.
    #[tokio::test]
    async fn a_writing_page_wipe_right_after_a_restore_is_reported() {
        let state = test_server_state_with(TenancyConfig::default(), false).await;
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("pages-doc".to_string()).unwrap();
        let then = prose_body("pages-doc", &[("pa", "Alpha"), ("pb", "Beta"), ("pc", "Gamma")]);
        let now = prose_body("pages-doc", &[("pa", "Alpha 2"), ("pb", "Beta 2"), ("pc", "Gamma 2")]);
        state.doc_store().save_document(&ws, now.clone()).unwrap();
        let then_bin = crate::sync::DocRegistry::new().ensure(&ws, &doc_id, &then, None, false).encode_binary(1);
        state.doc_store().persist_ydoc_binary(&ws, &doc_id, &then_bin).unwrap();
        assert!(state.doc_store().push_recovery_point(&ws, &doc_id));
        let point = state.doc_store().newest_recovery_point(&ws, &doc_id).unwrap().id;
        let handle = state.sync_registry().ensure(&ws, &doc_id, &now, None, false);
        handle.mark_dirty();
        state.snapshot_doc(&ws, &doc_id, &handle);
        *state.window_hook.lock().unwrap() = Some(Arc::new(|at: &str, h: &DocHandle| {
            if at == "after-overlay" {
                let _ = h.clear_prose("pb");
                let _ = h.clear_prose("pc");
            }
        }));

        assert_eq!(restore_point(&state, &ws, &doc_id, &point).await, axum::http::StatusCode::OK);
        assert_eq!(state.snapshot_zeroing_reports.load(Ordering::Relaxed), 1, "reported");
    }

    async fn change_details(state: &Arc<ServerState>, ws: &WorkspaceId, doc_id: &DocId, name: Option<&str>, tags: Option<&[&str]>) {
        let tags = tags.map(|tags| tags.iter().map(|tag| tag.to_string()).collect::<Vec<_>>());
        state.change_details(ws, doc_id, name, tags.as_deref()).await.unwrap();
    }

    /// The title and tags an editor joining now would show.
    fn shown_details(handle: &DocHandle) -> (String, serde_json::Value) {
        use yrs::types::ToJson;
        use yrs::updates::{decoder::Decode, encoder::Encode};
        use yrs::{sync::SyncMessage, Map, ReadTxn, Transact};
        let editor = yrs::Doc::new();
        let ask = SyncMessage::SyncStep1(editor.transact().state_vector()).encode_v1();
        let reply = handle.handle_sync_message(&ask).unwrap().reply.unwrap();
        let SyncMessage::SyncStep2(now) = SyncMessage::decode_v1(&reply[1..]).unwrap() else { panic!("no answer") };
        editor.transact_mut().apply_update(yrs::Update::decode_v1(&now).unwrap()).unwrap();
        let metadata = editor.get_or_insert_map("metadata");
        let txn = editor.transact();
        let tags = metadata.get(&txn, "tags").map(|tags| serde_json::to_value(tags.to_json(&txn)).unwrap());
        (metadata.get(&txn, "title").unwrap().to_string(&txn), tags.unwrap_or_default())
    }

    fn open_stored_doc(state: &Arc<ServerState>, ws: &WorkspaceId, doc_id: &DocId) -> Arc<DocHandle> {
        let body = state.doc_store().get_document(ws, doc_id).unwrap();
        let sidecar = state.doc_store().load_ydoc_binary(ws, doc_id);
        state.sync_registry().ensure(ws, doc_id, &body, sidecar.as_deref(), true)
    }

    /// DSK-316: a new name or new tags change nothing else in a document, open
    /// or closed, and it opens with them. An open editor gets them as an edit.
    #[tokio::test]
    async fn a_new_name_or_tags_leave_the_rest_of_a_document_alone() {
        let state = test_server_state_with(TenancyConfig::default(), true).await;
        let (ws, doc_id, handle) = resident_doc_with(&state, "plan", &["s1"]).await;
        let store = state.doc_store();
        let check = |handle: &Arc<DocHandle>, name: &str, tags: &[&str], what: &str| {
            assert_eq!(shown_details(handle), (name.to_string(), serde_json::json!(tags)), "{what}");
            let saved = store.get_document(&ws, &doc_id).unwrap();
            state.snapshot_doc(&ws, &doc_id, handle);
            for doc in [saved, store.get_document(&ws, &doc_id).unwrap()] {
                assert_eq!(doc["name"], name, "{what}");
                assert_eq!(doc.get("tags").cloned().unwrap_or(serde_json::json!([])), serde_json::json!(tags), "{what}");
                assert_eq!(doc["pages"]["p1"]["shapeOrder"], serde_json::json!(["s1", "s2"]), "{what}");
            }
        };
        let mut sent = state.broadcast_tx.subscribe();
        handle.insert_shapes("p1", &[("s2".to_string(), shape_json("s2"))]).unwrap(); // not saved yet
        change_details(&state, &ws, &doc_id, Some("Plan"), Some(&["a", "b"])).await;
        assert!(matches!(sent.try_recv().unwrap().target, BroadcastTarget::Doc(_, id) if id == doc_id));
        check(&handle, "Plan", &["a", "b"], "open");
        change_details(&state, &ws, &doc_id, None, Some(&["c"])).await;
        check(&handle, "Plan", &["c"], "open, tags only");
        drop(handle);
        state.evict_doc_if_unused(&ws, &doc_id).await;

        for (name, tags, shown_name, shown_tags) in
            [(Some("Plan 2"), None, "Plan 2", &["c"][..]), (None, Some(&["d"][..]), "Plan 2", &["d"][..]), (Some("Plan 3"), Some(&[][..]), "Plan 3", &[][..])]
        {
            let was = store.get_metadata(&ws, &doc_id).unwrap().modified_at;
            std::thread::sleep(std::time::Duration::from_millis(3));
            change_details(&state, &ws, &doc_id, name, tags).await;
            assert!(state.sync_registry().get(&ws, &doc_id).is_none(), "closed again");
            let listed = store.get_metadata(&ws, &doc_id).unwrap();
            assert_eq!((listed.name.as_str(), listed.tags.unwrap_or_default().len()), (shown_name, shown_tags.len()));
            assert!(listed.modified_at > was);
            let handle = open_stored_doc(&state, &ws, &doc_id);
            check(&handle, shown_name, shown_tags, "closed");
            drop(handle);
            state.evict_doc_if_unused(&ws, &doc_id).await;
        }
    }

    /// DSK-316: new tags leave a newer name alone, whether it's the stored one
    /// (an older editor's rename from the list) or an open editor's, not yet
    /// saved or made meanwhile. And a new name the tags.
    #[tokio::test]
    async fn one_detail_changed_leaves_the_newer_other_one() {
        for (renamed, name, tags, expected) in [
            ("in the list", None, Some(&["t2"][..]), ("New", "t2")),
            ("in an editor", None, Some(&["t2"][..]), ("New", "t2")),
            ("meanwhile", None, Some(&["t2"][..]), ("New", "t2")),
            ("in the list", Some("Newer"), None, ("Newer", "new-tag")),
        ] {
            let state = test_server_state_with(TenancyConfig::default(), true).await;
            let (ws, doc_id, handle) = resident_doc_with(&state, "differs", &["s1"]).await;
            change_details(&state, &ws, &doc_id, Some("Old"), Some(&["old-tag"])).await;
            std::thread::sleep(std::time::Duration::from_millis(3));
            if renamed == "in an editor" {
                let _ = handle.set_metadata_title("New", documents::now_ms());
            } else if renamed == "meanwhile" {
                *state.window_hook.lock().unwrap() = Some(Arc::new(|at: &str, h: &DocHandle| {
                    if at == "after-details-read" {
                        let _ = h.set_metadata_title("New", documents::now_ms());
                    }
                }));
            } else {
                let mut body = state.doc_store().get_document(&ws, &doc_id).unwrap();
                body["name"] = serde_json::json!("New");
                body["tags"] = serde_json::json!(["new-tag"]);
                body["modifiedAt"] = serde_json::json!(documents::now_ms());
                state.doc_store().save_document(&ws, body).unwrap();
            }
            change_details(&state, &ws, &doc_id, name, tags).await;
            state.snapshot_doc(&ws, &doc_id, &handle);
            let listed = state.doc_store().get_metadata(&ws, &doc_id).unwrap();
            assert_eq!((listed.name.as_str(), listed.tags.unwrap_or_default()), (expected.0, vec![expected.1.to_string()]), "{renamed}");
            assert_eq!(shown_details(&handle), (expected.0.to_string(), serde_json::json!([expected.1])), "{renamed}");
        }
    }

    /// DSK-316: two changes to a document at the same moment are both made. Each
    /// save checked the version and then wrote, and two could pass the check.
    #[tokio::test]
    async fn two_saves_at_once_are_both_kept() {
        let state = test_server_state_with(TenancyConfig::default(), false).await;
        let (ws, doc_id, _) = resident_doc_with(&state, "twice", &[]).await;
        let add = |tag: String| loop {
            let mut doc = state.doc_store().get_document(&ws, &doc_id).unwrap();
            let version = doc["serverVersion"].as_u64();
            let mut tags = doc["tags"].as_array().cloned().unwrap_or_default();
            tags.push(serde_json::json!(tag));
            doc["tags"] = serde_json::json!(tags);
            if let documents::SaveOutcome::Updated { .. } = state.doc_store().save_document_with_expected_version(&ws, doc, version, None).unwrap() {
                break;
            }
        };
        std::thread::scope(|scope| {
            for writer in 0..4 {
                let add = &add;
                scope.spawn(move || (0..15).for_each(|n| add(format!("{writer}-{n}"))));
            }
        });
        let doc = state.doc_store().get_document(&ws, &doc_id).unwrap();
        assert_eq!(doc["tags"].as_array().unwrap().len(), 60);
    }

    /// DSK-316: no snapshot is made between reading the body and saving it with
    /// its new name. Made as the last person leaves, it would be written over.
    #[tokio::test]
    async fn a_rename_and_a_snapshot_take_turns() {
        let state = test_server_state_with(TenancyConfig::default(), false).await;
        let (ws, doc_id, handle) = resident_doc_with(&state, "turns", &["s1"]).await;
        let reached = Arc::new(AtomicBool::new(false));
        let seen = reached.clone();
        *state.window_hook.lock().unwrap() = Some(Arc::new(move |at: &str, _: &DocHandle| {
            if at == "after-details-read" {
                let (handle, got_a_turn) = (handle.clone(), Arc::new(AtomicBool::new(false)));
                let snapshot = got_a_turn.clone();
                std::thread::spawn(move || {
                    let _turn = handle.snapshot_guard();
                    snapshot.store(true, Ordering::SeqCst);
                });
                std::thread::sleep(std::time::Duration::from_millis(100));
                assert!(!got_a_turn.load(Ordering::SeqCst));
                seen.store(true, Ordering::SeqCst);
            }
        }));
        state.change_details(&ws, &doc_id, Some("Renamed"), None).await.unwrap();
        assert!(reached.load(Ordering::SeqCst));
    }

    /// 18. A restore that starts while a sweep is part-way through a snapshot
    /// of the document (it has taken the dirty flag, and not yet written its
    /// sidecar) waits for that snapshot: its "before-restore" version holds
    /// the edit the sweep is writing, rather than an older sidecar.
    #[tokio::test]
    async fn a_restore_waits_for_a_snapshot_under_way() {
        let state = test_server_state_with(TenancyConfig::default(), false).await;
        let (ws, doc_id, handle) = resident_doc_with(&state, "swept-doc", &["s-old"]).await;
        handle.mark_dirty();
        state.snapshot_doc(&ws, &doc_id, &handle);
        assert!(state.doc_store().push_recovery_point(&ws, &doc_id));
        let point = state.doc_store().newest_recovery_point(&ws, &doc_id).unwrap().id;
        handle.insert_shapes("p1", &[("s-edit".to_string(), shape_json("s-edit"))]).unwrap();
        // The sweep stops for a while once it has taken the dirty flag.
        let (paused, sweep_paused) = std::sync::mpsc::channel();
        let once = AtomicBool::new(false);
        *state.window_hook.lock().unwrap() = Some(Arc::new(move |at: &str, _: &DocHandle| {
            if at == "after-take-dirty" && !once.swap(true, Ordering::SeqCst) {
                paused.send(()).unwrap();
                std::thread::sleep(std::time::Duration::from_millis(200));
            }
        }));
        let sweeper = {
            let state = Arc::clone(&state);
            std::thread::spawn(move || state.sweep_snapshots(SWEEP_TICK))
        };
        sweep_paused.recv().unwrap();

        assert_eq!(restore_point(&state, &ws, &doc_id, &point).await, axum::http::StatusCode::OK);
        sweeper.join().unwrap();
        assert!(versions_with_shape(&state, &ws, &doc_id, "s-edit") > 0, "a version holds the edit");
    }

    /// 19. A sweep that reached a document just before a restore took it,
    /// and then waited for the document's snapshot lock, leaves it to the
    /// restore: whether a restore runs is checked again under the lock.
    #[tokio::test]
    async fn a_sweep_waiting_on_the_lock_leaves_the_document_to_a_restore() {
        let state = test_server_state_with(TenancyConfig::default(), false).await;
        let (ws, doc_id, handle) = resident_doc_with(&state, "late-sweep-doc", &["s1"]).await;
        handle.mark_dirty();
        // A snapshot of the document under way: the restore's flush, say.
        let under_way = handle.snapshot_guard();
        let sweeper = {
            let state = Arc::clone(&state);
            std::thread::spawn(move || state.sweep_snapshots(SWEEP_TICK))
        };
        // The sweep passes its first check and waits on the lock; meanwhile
        // the restore takes the document.
        std::thread::sleep(std::time::Duration::from_millis(100));
        let slot = state.begin_restore(&ws, &doc_id).unwrap();
        drop(under_way);
        sweeper.join().unwrap();
        assert!(handle.take_dirty(), "still dirty: the restore snapshots it");
        drop(slot);
    }

    /// A snapshot that panics in a sweep, after taking the dirty flag, leaves
    /// its document dirty for the next sweep, and the sweep carries on: the
    /// other documents are saved, and the volume-cache pass runs.
    #[tokio::test]
    async fn a_snapshot_that_panics_keeps_its_document_dirty_and_the_sweep_carries_on() {
        let state = test_server_state_with(TenancyConfig::default(), false).await;
        let (ws, first_id, first) = resident_doc_with(&state, "first-doc", &["s1"]).await;
        let (_, second_id, second) = resident_doc_with(&state, "second-doc", &["s1"]).await;
        for handle in [&first, &second] {
            handle.insert_shapes("p1", &[("s2".to_string(), shape_json("s2"))]).unwrap();
            handle.mark_dirty();
        }
        // Uploaded and cold: the volume-cache pass deletes its files, if it runs.
        let cold_id = DocId::from_http_path("cold-doc".to_string()).unwrap();
        state.doc_store().save_document(&ws, body_with_shapes("cold-doc", &["s1"])).unwrap();
        let uploaded = state.doc_store().current_local_gen(&ws, &cold_id);
        state.doc_store().set_mirrored_gen(&ws, &cold_id, uploaded);
        // The sweep's first snapshot fails, whichever document it takes first.
        let failed = Arc::new(std::sync::Mutex::new(None::<usize>));
        let f = Arc::clone(&failed);
        *state.window_hook.lock().unwrap() = Some(Arc::new(move |at: &str, handle: &DocHandle| {
            let mut first_failure = f.lock().unwrap();
            if at == "after-take-dirty" && first_failure.is_none() {
                *first_failure = Some(handle as *const DocHandle as usize);
                drop(first_failure);
                panic!("a snapshot fails after taking the dirty flag");
            }
        }));
        state.sweep(Some(SWEEP_TICK), 1, &PassBackoffs::new(SWEEP_TICK));
        *state.window_hook.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = None;
        let failed = failed.lock().unwrap().expect("a snapshot failed");
        let (failing, other_id) = match failed == Arc::as_ptr(&first) as usize {
            true => (&first, &second_id),
            false => (&second, &first_id),
        };
        assert!(failing.take_dirty(), "the failing document stays dirty");
        let stored = state.doc_store().get_document(&ws, other_id).unwrap();
        assert!(stored["pages"]["p1"]["shapes"].get("s2").is_some(), "the other document was saved");
        assert!(state.doc_store().get_document(&ws, &cold_id).is_err(), "the volume-cache pass ran");
    }

    /// The shutdown flush carries on past a snapshot that panics: the other
    /// documents are saved. Before, the panic ended the flush there: the
    /// documents after it kept their edits unsaved, and the shutdown skipped
    /// draining the upload queue. A document whose snapshot keeps panicking
    /// stays dirty ([`SnapshotHold`]), so every shutdown reached it.
    #[tokio::test]
    async fn the_shutdown_flush_carries_on_past_a_snapshot_that_panics() {
        let state = test_server_state_with(TenancyConfig::default(), false).await;
        let mut docs = Vec::new();
        for n in 0..8 {
            let (ws, doc_id, handle) = resident_doc_with(&state, &format!("stopping-doc-{n}"), &["s1"]).await;
            handle.insert_shapes("p1", &[("s2".to_string(), shape_json("s2"))]).unwrap();
            handle.mark_dirty();
            docs.push((ws, doc_id, handle));
        }
        // The flush's first snapshot fails, whichever document it takes first.
        let failed = Arc::new(std::sync::Mutex::new(None::<usize>));
        let f = Arc::clone(&failed);
        *state.window_hook.lock().unwrap() = Some(Arc::new(move |at: &str, handle: &DocHandle| {
            let mut first_failure = f.lock().unwrap();
            if at == "after-take-dirty" && first_failure.is_none() {
                *first_failure = Some(handle as *const DocHandle as usize);
                drop(first_failure);
                panic!("a snapshot fails after taking the dirty flag");
            }
        }));
        state.snapshot_all();
        *state.window_hook.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = None;
        let failed = failed.lock().unwrap().expect("a snapshot failed");
        for (ws, doc_id, handle) in &docs {
            if Arc::as_ptr(handle) as usize == failed {
                assert!(handle.take_dirty(), "the failing document stays dirty");
            } else {
                let stored = state.doc_store().get_document(ws, doc_id).unwrap();
                assert!(stored["pages"]["p1"]["shapes"].get("s2").is_some(), "{} was saved", doc_id.as_str());
            }
        }
    }

    /// Stopping carries on past a snapshot that panics: the stop returns, its
    /// flush having saved the other document. Before, the panic went up
    /// through the stop to its caller, past the upload queue's drain and the
    /// rest of the shutdown.
    #[tokio::test]
    async fn stopping_carries_on_past_a_snapshot_that_panics() {
        let server = WebSocketServer::new();
        let temp_dir = tempfile::tempdir().unwrap();
        server.set_app_data_dir(temp_dir.path().to_path_buf()).await;
        server.set_auth(test_auth_state()).await;
        server.start(0).await.unwrap();
        let state = server.state.read().await.clone().expect("running");
        let (ws, _, failing) = resident_doc_with(&state, "failing-doc", &["s1"]).await;
        let (_, saved_id, saved) = resident_doc_with(&state, "saved-doc", &["s1"]).await;
        for handle in [&failing, &saved] {
            handle.insert_shapes("p1", &[("s2".to_string(), shape_json("s2"))]).unwrap();
            handle.mark_dirty();
        }
        let bad = Arc::as_ptr(&failing) as usize;
        *state.window_hook.lock().unwrap() = Some(Arc::new(move |at: &str, handle: &DocHandle| {
            if at == "after-take-dirty" && handle as *const DocHandle as usize == bad {
                panic!("this document's snapshot fails");
            }
        }));
        assert!(server.stop().await.is_ok(), "stopped");
        *state.window_hook.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = None;
        assert!(!server.is_running());
        let stored = state.doc_store().get_document(&ws, &saved_id).unwrap();
        assert!(stored["pages"]["p1"]["shapes"].get("s2").is_some(), "the other document was saved");
        assert!(failing.take_dirty(), "the failing document stays dirty");
    }

    /// A flush waiting behind a snapshot that panics saves the edit: the
    /// snapshot puts its document's dirty flag back before it lets go of the
    /// document ([`SnapshotHold`]). Here the flush is a leave's, which then
    /// evicts the document. The sweep's snapshot fails once the leave waits
    /// for it, and once it has let go, waits for the leave's flush: a flag put
    /// back later than that is put back too late. When the sweep put the flag
    /// back only after the snapshot had let go, the leave could find it taken,
    /// save nothing and evict the document, and the edit was lost.
    #[test]
    fn a_flush_behind_a_snapshot_that_panics_saves_the_edit() {
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        let state = rt.block_on(test_server_state_with(TenancyConfig::default(), false));
        let (ws, doc_id, handle) = rt.block_on(resident_doc_with(&state, "flushed-doc", &["s1"]));
        handle.insert_shapes("p1", &[("s2".to_string(), shape_json("s2"))]).unwrap();
        handle.mark_dirty();
        let (has_flag, leave_waits, flushed) = (Arc::new(Latch::default()), Arc::new(Latch::default()), Arc::new(Latch::default()));
        let waited = Arc::new(AtomicBool::new(false));
        let (h, l, f, w) = (Arc::clone(&has_flag), Arc::clone(&leave_waits), Arc::clone(&flushed), Arc::clone(&waited));
        let (first, sweeping) = (AtomicBool::new(true), std::sync::Mutex::new(None));
        *state.window_hook.lock().unwrap() = Some(Arc::new(move |at: &str, _: &DocHandle| {
            let on_sweep = *sweeping.lock().unwrap() == Some(std::thread::current().id());
            match at {
                // The sweep's snapshot, holding the flag: it fails once the
                // leave waits for it.
                "after-take-dirty" if first.swap(false, Ordering::SeqCst) => {
                    *sweeping.lock().unwrap() = Some(std::thread::current().id());
                    h.set();
                    w.store(l.wait(), Ordering::SeqCst);
                    panic!("the sweep's snapshot fails after taking the dirty flag");
                }
                // The leave's, finding the sweep's under way.
                "snapshot-wait" => l.set(),
                // The sweep's, as it has let go: on once the leave has flushed.
                "snapshot-let-go" if on_sweep => {
                    f.wait();
                }
                _ => {}
            }
        }));
        let sweeper = {
            let state = Arc::clone(&state);
            std::thread::spawn(move || state.sweep_snapshots(SWEEP_TICK))
        };
        assert!(has_flag.wait(), "the sweep holds the flag");
        // The last client leaving: a snapshot, waiting for the sweep's, then
        // the eviction.
        let leaver = {
            let (state, ws, doc_id, handle) = (Arc::clone(&state), ws.clone(), doc_id.clone(), Arc::clone(&handle));
            std::thread::spawn(move || {
                state.snapshot_doc(&ws, &doc_id, &handle);
                flushed.set();
                state.sync_registry().evict(&ws, &doc_id);
            })
        };
        leaver.join().unwrap();
        sweeper.join().unwrap();
        *state.window_hook.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = None;
        assert!(waited.load(Ordering::SeqCst), "the leave was waiting as the sweep's snapshot failed");
        assert!(state.sync_registry().get(&ws, &doc_id).is_none(), "the leave evicted it");
        let stored = state.doc_store().get_document(&ws, &doc_id).unwrap();
        assert!(stored["pages"]["p1"]["shapes"].get("s2").is_some(), "the leave saved the edit");
    }

    /// A snapshot that panics puts its document's dirty flag back only if it
    /// had taken it: one that panics before leaves a clean document clean.
    /// Before, any panic under the hold marked the document dirty.
    #[tokio::test]
    async fn a_snapshot_that_panics_puts_back_only_a_flag_it_took() {
        let state = test_server_state_with(TenancyConfig::default(), false).await;
        let (_, _, handle) = resident_doc_with(&state, "held-doc", &["s1"]).await;
        handle.take_dirty();
        let panics_holding = |take_flag: bool| {
            let (state, handle) = (Arc::clone(&state), Arc::clone(&handle));
            std::thread::spawn(move || {
                let mut hold = SnapshotHold::take(&state, &handle);
                if take_flag {
                    assert!(hold.take_dirty(), "the flag was set");
                }
                panic!("the snapshot fails");
            })
            .join()
            .is_err()
        };
        assert!(panics_holding(false), "it panicked before taking the flag");
        assert!(!handle.take_dirty(), "the document is still clean");
        handle.mark_dirty();
        assert!(panics_holding(true), "it panicked having taken the flag");
        assert!(handle.take_dirty(), "the flag is back");
    }

    /// The sweeper's tick in tests: the default snapshot interval.
    const SWEEP_TICK: std::time::Duration = std::time::Duration::from_secs(10);

    /// A document whose snapshot keeps panicking is left for twice as many
    /// sweeps after each failure, up to about an hour of them, and a snapshot
    /// that goes through clears that: its next failure is left for one sweep
    /// again. Before, it was tried at every sweep: each panic reported twice
    /// and, once past its sidecar's write, the sidecar rewritten and uploaded.
    /// A client keeps the document open, as one in use: a sweep closes one
    /// nobody uses once it's saved.
    #[tokio::test]
    async fn a_snapshot_that_keeps_panicking_is_tried_less_and_less_often() {
        let state = test_server_state_with(TenancyConfig::default(), false).await;
        let (ws, doc_id, handle) = resident_doc_with(&state, "failing-doc", &["s1"]).await;
        let _user = client_joined_to(&state, &ws, Some(&doc_id)).await;
        handle.mark_dirty();
        let (failing, sweep) = (Arc::new(AtomicBool::new(true)), Arc::new(AtomicU64::new(0)));
        let tried = Arc::new(std::sync::Mutex::new(Vec::new()));
        let (f, s, t) = (Arc::clone(&failing), Arc::clone(&sweep), Arc::clone(&tried));
        *state.window_hook.lock().unwrap() = Some(Arc::new(move |at: &str, _: &DocHandle| {
            if at == "after-take-dirty" {
                t.lock().unwrap().push(s.load(Ordering::SeqCst));
                if f.load(Ordering::SeqCst) {
                    panic!("this document's snapshot fails");
                }
            }
        }));
        // At 15 minutes a sweep, an hour is four sweeps: the most it's left for.
        let tick = std::time::Duration::from_secs(900);
        for n in 1..=24 {
            sweep.store(n, Ordering::SeqCst);
            // The 21st sweep's try goes through; the tries after it fail again.
            failing.store(n != 21, Ordering::SeqCst);
            if n == 22 {
                assert!(!handle.take_dirty(), "saved, so clean");
                handle.mark_dirty();
            }
            state.sweep_snapshots(tick);
        }
        *state.window_hook.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = None;
        assert_eq!(*tried.lock().unwrap(), [1, 3, 6, 11, 16, 21, 22, 24]);
    }

    /// A flush that saves a document whose snapshot had been panicking clears
    /// the sweeper's backoff, whichever flush it was: the next edit is saved
    /// at the next sweep, with sidecars or without. Before, only a sweep's
    /// own snapshot cleared it, and an edit after a leave's save, or Version
    /// history's, could wait out the rest of the backoff, up to about an
    /// hour, in memory only.
    #[tokio::test]
    async fn a_flush_that_saves_clears_the_snapshot_backoff() {
        for sidecars in [true, false] {
            let state = test_server_state_sidecars(sidecars);
            let (ws, doc_id, handle) = resident_doc_with(&state, "mended-doc", &["s1"]).await;
            let edit = |shape: &str| {
                handle.insert_shapes("p1", &[(shape.to_string(), shape_json(shape))]).unwrap();
                handle.mark_dirty();
            };
            let saved = |shape: &str| {
                let stored = state.doc_store().get_document(&ws, &doc_id).unwrap();
                stored["pages"]["p1"]["shapes"].get(shape).is_some()
            };
            edit("s2");
            let failing = Arc::new(AtomicBool::new(true));
            let f = Arc::clone(&failing);
            *state.window_hook.lock().unwrap() = Some(Arc::new(move |at: &str, _: &DocHandle| {
                if at == "after-take-dirty" && f.load(Ordering::SeqCst) {
                    panic!("this document's snapshot fails");
                }
            }));
            // Three failures in a row, at sweeps 1, 3 and 6: left for the next four.
            for _ in 0..6 {
                state.sweep_snapshots(SWEEP_TICK);
            }
            // Mended, and saved by a flush outside the sweep: a leave's, say.
            failing.store(false, Ordering::SeqCst);
            state.snapshot_doc(&ws, &doc_id, &handle);
            assert!(saved("s2"), "sidecars {sidecars}: the flush saved the edit");
            edit("s3");
            state.sweep_snapshots(SWEEP_TICK);
            assert!(saved("s3"), "sidecars {sidecars}: the next edit is saved at the next sweep");
        }
    }

    /// A snapshot that can write only the sidecar, the stored body's active
    /// page having moved on, clears the sweeper's backoff too: the sidecar
    /// holds the whole document.
    #[tokio::test]
    async fn a_snapshot_that_writes_only_its_sidecar_clears_the_backoff() {
        let state = test_server_state_with(TenancyConfig::default(), false).await;
        let (ws, doc_id, handle) = resident_doc_with(&state, "moved-on-doc", &["s1"]).await;
        handle.mark_dirty();
        let (failing, tries) = (Arc::new(AtomicBool::new(true)), Arc::new(AtomicU64::new(0)));
        let (f, t) = (Arc::clone(&failing), Arc::clone(&tries));
        *state.window_hook.lock().unwrap() = Some(Arc::new(move |at: &str, _: &DocHandle| {
            if at == "after-take-dirty" {
                t.fetch_add(1, Ordering::SeqCst);
                if f.load(Ordering::SeqCst) {
                    panic!("this document's snapshot fails");
                }
            }
        }));
        // Three failures in a row, at sweeps 1, 3 and 6: left for the next four.
        for _ in 0..6 {
            state.sweep_snapshots(SWEEP_TICK);
        }
        let mut body = state.doc_store().get_document(&ws, &doc_id).unwrap();
        body["activePageId"] = serde_json::json!("p2");
        body["pageOrder"] = serde_json::json!(["p1", "p2"]);
        body["pages"]["p2"] = serde_json::json!({ "id": "p2", "shapes": {}, "shapeOrder": [] });
        state.doc_store().save_document(&ws, body).unwrap();
        failing.store(false, Ordering::SeqCst);
        state.snapshot_doc(&ws, &doc_id, &handle);
        let stored = state.doc_store().get_document(&ws, &doc_id).unwrap();
        assert_eq!(stored["activePageId"], "p2", "the body was left as it was");
        handle.mark_dirty();
        let before = tries.load(Ordering::SeqCst);
        state.sweep_snapshots(SWEEP_TICK);
        *state.window_hook.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = None;
        assert_eq!(tries.load(Ordering::SeqCst), before + 1, "the next sweep tries the document");
    }

    /// A snapshot that finds its document stored as it is (nothing to add
    /// since its last save, as when a client connects) clears the sweeper's
    /// backoff too, with sidecars or without: nothing needed writing, and the
    /// next edit is saved at the next sweep.
    #[tokio::test]
    async fn a_snapshot_that_finds_its_document_stored_clears_the_backoff() {
        for sidecars in [true, false] {
            let state = test_server_state_sidecars(sidecars);
            let (ws, doc_id, handle) = resident_doc_with(&state, "unchanged-doc", &["s1"]).await;
            // Saved once, so its body and any sidecar hold it as it is.
            handle.mark_dirty();
            state.snapshot_doc(&ws, &doc_id, &handle);
            let failing = Arc::new(AtomicBool::new(true));
            let f = Arc::clone(&failing);
            *state.window_hook.lock().unwrap() = Some(Arc::new(move |at: &str, _: &DocHandle| {
                if at == "after-take-dirty" && f.load(Ordering::SeqCst) {
                    panic!("this document's snapshot fails");
                }
            }));
            // Marked dirty with nothing to add, and three failures in a row,
            // at sweeps 1, 3 and 6: left for the next four.
            handle.mark_dirty();
            for _ in 0..6 {
                state.sweep_snapshots(SWEEP_TICK);
            }
            // Mended: a flush finds the document stored as it is.
            failing.store(false, Ordering::SeqCst);
            state.snapshot_doc(&ws, &doc_id, &handle);
            handle.insert_shapes("p1", &[("s2".to_string(), shape_json("s2"))]).unwrap();
            handle.mark_dirty();
            state.sweep_snapshots(SWEEP_TICK);
            let stored = state.doc_store().get_document(&ws, &doc_id).unwrap();
            assert!(stored["pages"]["p1"]["shapes"].get("s2").is_some(), "sidecars {sidecars}: the next edit is saved at the next sweep");
        }
    }

    /// A snapshot that writes nothing (here, its workspace closed meanwhile)
    /// leaves the sweeper's backoff as it was: a document whose snapshot
    /// panicked is left for twice as long after its next failure. Before, any
    /// try of the sweep's that didn't panic cleared the backoff, whether it
    /// wrote the document or not. (A delete would close the document's live
    /// state, and the sweep wouldn't reach it again.) A client keeps the
    /// document open, as one in use: a sweep closes one nobody uses once
    /// nothing is left to save.
    #[tokio::test]
    async fn a_snapshot_that_writes_nothing_leaves_the_backoff() {
        let state = test_server_state_with(TenancyConfig::default(), false).await;
        let (ws, doc_id, handle) = resident_doc_with(&state, "closed-doc", &["s1"]).await;
        let _user = client_joined_to(&state, &ws, Some(&doc_id)).await;
        handle.mark_dirty();
        let (failing, sweep) = (Arc::new(AtomicBool::new(true)), Arc::new(AtomicU64::new(0)));
        let tried = Arc::new(std::sync::Mutex::new(Vec::new()));
        let (f, s, t) = (Arc::clone(&failing), Arc::clone(&sweep), Arc::clone(&tried));
        *state.window_hook.lock().unwrap() = Some(Arc::new(move |at: &str, _: &DocHandle| {
            if at == "after-take-dirty" {
                t.lock().unwrap().push(s.load(Ordering::SeqCst));
                if f.load(Ordering::SeqCst) {
                    panic!("this document's snapshot fails");
                }
            }
        }));
        for n in 1..=7 {
            sweep.store(n, Ordering::SeqCst);
            match n {
                // The third sweep's try goes through, and finds the workspace
                // closed: it writes nothing.
                3 => {
                    failing.store(false, Ordering::SeqCst);
                    state.doc_store().closures().mark_closed(&ws);
                }
                // Edited since, and its snapshot fails again.
                4 => {
                    failing.store(true, Ordering::SeqCst);
                    handle.mark_dirty();
                }
                _ => {}
            }
            state.sweep_snapshots(SWEEP_TICK);
        }
        *state.window_hook.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = None;
        // The failures at sweeps 1 and 4 are two in a row: after the second,
        // it's left for two sweeps.
        assert_eq!(*tried.lock().unwrap(), [1, 3, 4, 7]);
    }

    /// The sweeper's passes run each on its own: one that panics is logged,
    /// and the passes after it still run. Before, a volume-cache pass that
    /// panicked at every tick also kept the orphan reclaim from ever running.
    #[test]
    fn a_sweep_pass_that_panics_leaves_the_next_ones_to_run() {
        let (ran, backoffs) = (std::sync::Mutex::new(Vec::new()), PassBackoffs::new(SWEEP_TICK));
        let passes: [(&str, &SweepBackoff, &dyn Fn()); 3] = [
            ("first", &backoffs.snapshot, &|| ran.lock().unwrap().push("first")),
            ("failing", &backoffs.volume_cache, &|| panic!("a pass fails")),
            ("last", &backoffs.orphan_reclaim, &|| ran.lock().unwrap().push("last")),
        ];
        sweep_passes(&passes, backoffs.cap);
        assert_eq!(*ran.lock().unwrap(), ["first", "last"]);
    }

    /// A sweep pass that keeps panicking is tried less and less often, on its
    /// own: left for twice as many sweeps after each failure, up to about an
    /// hour of them, and back at every sweep once a try goes through. The
    /// other passes run at every sweep all along. Before, it was tried and
    /// reported at every sweep.
    #[test]
    fn a_sweep_pass_that_keeps_panicking_is_tried_less_and_less_often() {
        // At 15 minutes a sweep, an hour is four sweeps: the most it's left for.
        let backoffs = PassBackoffs::new(std::time::Duration::from_secs(900));
        let (sweep, failing, others) = (AtomicU64::new(0), AtomicBool::new(true), AtomicU64::new(0));
        let tried = std::sync::Mutex::new(Vec::new());
        let passes: [(&str, &SweepBackoff, &dyn Fn()); 3] = [
            ("first", &backoffs.snapshot, &|| {
                others.fetch_add(1, Ordering::SeqCst);
            }),
            ("failing", &backoffs.volume_cache, &|| {
                tried.lock().unwrap().push(sweep.load(Ordering::SeqCst));
                if failing.load(Ordering::SeqCst) {
                    panic!("a pass fails");
                }
            }),
            ("last", &backoffs.orphan_reclaim, &|| {
                others.fetch_add(1, Ordering::SeqCst);
            }),
        ];
        for n in 1..=24 {
            sweep.store(n, Ordering::SeqCst);
            // The 21st sweep's try goes through; the tries after it fail again.
            failing.store(n != 21, Ordering::SeqCst);
            sweep_passes(&passes, backoffs.cap);
        }
        assert_eq!(*tried.lock().unwrap(), [1, 3, 6, 11, 16, 21, 22, 24]);
        assert_eq!(others.load(Ordering::SeqCst), 48, "the other passes ran at every sweep");
    }

    /// Each of the sweeper's passes is left alone by its own backoff: with the
    /// volume-cache pass left for a sweep, as after a panic, the snapshots are
    /// made all the same, and the other way round.
    #[tokio::test]
    async fn each_sweep_pass_is_left_alone_on_its_own() {
        let state = test_server_state_with(TenancyConfig::default(), false).await;
        let (ws, doc_id, handle) = resident_doc_with(&state, "edited-doc", &["s1"]).await;
        // Uploaded and cold: the volume-cache pass deletes its files, if it runs.
        let cold_id = DocId::from_http_path("cold-doc".to_string()).unwrap();
        state.doc_store().save_document(&ws, body_with_shapes("cold-doc", &["s1"])).unwrap();
        let uploaded = state.doc_store().current_local_gen(&ws, &cold_id);
        state.doc_store().set_mirrored_gen(&ws, &cold_id, uploaded);
        let edit = |shape: &str| {
            handle.insert_shapes("p1", &[(shape.to_string(), shape_json(shape))]).unwrap();
            handle.mark_dirty();
        };
        let saved = |shape: &str| {
            let stored = state.doc_store().get_document(&ws, &doc_id).unwrap();
            stored["pages"]["p1"]["shapes"].get(shape).is_some()
        };
        let backoffs = PassBackoffs::new(SWEEP_TICK);
        edit("s2");
        backoffs.volume_cache.failed(backoffs.cap);
        state.sweep(Some(SWEEP_TICK), 1, &backoffs);
        assert!(saved("s2"), "the snapshot pass ran");
        assert!(state.doc_store().get_document(&ws, &cold_id).is_ok(), "the volume-cache pass was left alone");
        edit("s3");
        backoffs.snapshot.failed(backoffs.cap);
        state.sweep(Some(SWEEP_TICK), 1, &backoffs);
        assert!(!saved("s3"), "the snapshot pass was left alone");
        assert!(state.doc_store().get_document(&ws, &cold_id).is_err(), "the volume-cache pass ran");
    }

    /// Work for a request on the blocking pool holds the request's permit
    /// until the work is done, even once the request has gone: a cancelled
    /// upload's hash keeps its copy of the body, which the permit counts.
    /// Before, the permit was let go with the request, and another upload
    /// could read its body in alongside.
    #[tokio::test]
    async fn work_on_the_blocking_pool_holds_its_permit_until_done() {
        let gate = Arc::new(tokio::sync::Semaphore::new(1));
        let permit = Arc::new(Arc::clone(&gate).acquire_owned().await.unwrap());
        let (started, finish) = (Arc::new(Latch::default()), Arc::new(Latch::default()));
        let (s, f) = (Arc::clone(&started), Arc::clone(&finish));
        let work = on_blocking_pool_holding(Arc::clone(&permit), move || {
            s.set();
            f.wait()
        });
        assert!(started.wait(), "the work started");
        // The request is gone: its handler was dropped.
        drop(permit);
        assert_eq!(gate.available_permits(), 0, "the work holds the permit");
        finish.set();
        assert!(work.await.unwrap(), "the work finished");
        assert_eq!(gate.available_permits(), 1, "and let it go");
    }

    /// A sweeper fed by the ticks sent on the returned sender.
    fn sweeper_on_ticks(sweep: impl Fn() + Send + 'static) -> (mpsc::Sender<()>, tokio::task::JoinHandle<()>) {
        let (ticks, received) = mpsc::channel(1);
        let sweeper = tokio::spawn(run_sweeper(tokio_stream::wrappers::ReceiverStream::new(received), sweep));
        (ticks, sweeper)
    }

    /// A sweep that panics doesn't end the sweeper: the next tick sweeps
    /// again. Before, the panic ended it for the life of the process, and
    /// dirty documents were saved only as their last client left.
    #[tokio::test]
    async fn a_sweep_that_panics_does_not_end_the_sweeper() {
        let sweeps = Arc::new(AtomicU64::new(0));
        let s = Arc::clone(&sweeps);
        let (ticks, sweeper) = sweeper_on_ticks(move || {
            if s.fetch_add(1, Ordering::SeqCst) == 0 {
                panic!("a sweep failed");
            }
        });
        ticks.send(()).await.unwrap();
        ticks.send(()).await.expect("the sweeper still takes ticks");
        drop(ticks);
        sweeper.await.expect("the sweeper ended with its ticks, not with the panic");
        assert_eq!(sweeps.load(Ordering::SeqCst), 2);
    }

    /// DSK-307: a document only ever saved as JSON has no sidecar for the
    /// guard to copy. Its wipe is reported, and its stored body is kept as the
    /// version instead, and counted. Before, nothing was kept, and the flatten
    /// then overwrote the only copy.
    #[tokio::test]
    async fn a_wipe_with_no_sidecar_keeps_the_stored_body_as_a_version() {
        let state = test_server_state_with(TenancyConfig::default(), false).await;
        let (ws, doc_id, handle) = resident_doc_with(&state, "json-doc", &["s1"]).await;
        assert!(!state.doc_store().has_ydoc_binary(&ws, &doc_id), "only ever saved as JSON");
        handle.delete_shapes("p1", &["s1".to_string()]).unwrap();
        handle.mark_dirty();
        let points = state.version_points.load(Ordering::Relaxed);
        state.snapshot_doc(&ws, &doc_id, &handle);
        assert_eq!(state.snapshot_zeroing_reports.load(Ordering::Relaxed), 1, "reported");
        assert_eq!(state.version_points.load(Ordering::Relaxed), points + 1, "kept, and counted");
        assert_eq!(versions_with_shape(&state, &ws, &doc_id, "s1"), 1, "the version holds the shape");
        assert!(state.doc_store().get_document(&ws, &doc_id).unwrap()["pages"]["p1"]["shapes"].get("s1").is_none(), "the wipe still went through");
    }

    /// DSK-307: a document with a sidecar keeps the sidecar's copy, as
    /// before, not a version built from its body.
    #[tokio::test]
    async fn a_wipe_with_a_sidecar_keeps_the_sidecar() {
        let state = test_server_state_with(TenancyConfig::default(), false).await;
        let (ws, doc_id, handle) = resident_doc_with(&state, "sidecar-doc", &["s1"]).await;
        handle.mark_dirty();
        state.snapshot_doc(&ws, &doc_id, &handle);
        let sidecar = state.doc_store().load_ydoc_binary(&ws, &doc_id).expect("a sidecar");
        handle.delete_shapes("p1", &["s1".to_string()]).unwrap();
        handle.mark_dirty();
        state.snapshot_doc(&ws, &doc_id, &handle);
        let points = state.doc_store().list_recovery_points(&ws, &doc_id);
        assert_eq!(points.len(), 1);
        assert_eq!(
            state.doc_store().read_recovery_point(&ws, &doc_id, &points[0].id).unwrap(),
            sidecar,
            "a copy of the sidecar"
        );
    }

    /// How many of the document's versions hold `text` on writing page `page`.
    fn versions_with_prose(state: &Arc<ServerState>, ws: &WorkspaceId, doc_id: &DocId, page: &str, text: &str) -> usize {
        let store = state.doc_store();
        store
            .list_recovery_points(ws, doc_id)
            .into_iter()
            .filter(|p| {
                let bytes = store.read_recovery_point(ws, doc_id, &p.id).expect("a version");
                crate::sync::DocHandle::from_sidecar_bytes(&bytes, Some("p1".to_string()))
                    .expect("the version decodes")
                    .prose_html(page)
                    .is_some_and(|html| html.contains(text))
            })
            .count()
    }

    /// The `x` of shape `shape` on page `p1` in each of the document's
    /// versions that holds it.
    fn shape_x_in_versions(state: &Arc<ServerState>, ws: &WorkspaceId, doc_id: &DocId, shape: &str) -> Vec<i64> {
        let store = state.doc_store();
        store
            .list_recovery_points(ws, doc_id)
            .into_iter()
            .filter_map(|p| {
                let bytes = store.read_recovery_point(ws, doc_id, &p.id).expect("a version");
                crate::sync::DocHandle::from_sidecar_bytes(&bytes, Some("p1".to_string()))
                    .expect("the version decodes")
                    .shapes_json("p1")
                    .get(shape)
                    .and_then(|s| s["x"].as_i64())
            })
            .collect()
    }

    /// DSK-307: two writing pages emptied at once in a document only ever
    /// saved as JSON are caught against its stored body, and the body is kept.
    /// Before, with no sidecar to measure against, the wipe went unseen, and
    /// the flatten overwrote the only copy of the writing.
    #[tokio::test]
    async fn a_prose_wipe_with_no_sidecar_is_caught_and_kept() {
        let state = test_server_state_with(TenancyConfig::default(), false).await;
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("json-prose-doc".to_string()).unwrap();
        let body = prose_body("json-prose-doc", &[("pa", "Alpha"), ("pb", "Beta")]);
        state.doc_store().save_document(&ws, body.clone()).unwrap();
        let handle = state.sync_registry().ensure(&ws, &doc_id, &body, None, false);
        assert!(!state.doc_store().has_ydoc_binary(&ws, &doc_id), "only ever saved as JSON");
        let _ = handle.clear_prose("pa");
        let _ = handle.clear_prose("pb");
        handle.mark_dirty();
        state.snapshot_doc(&ws, &doc_id, &handle);
        assert_eq!(state.snapshot_zeroing_reports.load(Ordering::Relaxed), 1, "reported");
        assert_eq!(versions_with_prose(&state, &ws, &doc_id, "pa", "Alpha"), 1, "a version holds the writing");
        assert_eq!(versions_with_prose(&state, &ws, &doc_id, "pb", "Beta"), 1);
    }

    /// Write, as the document's sidecar, one holding `shapes` on page `p1`,
    /// tagged with the version the store has for the document.
    fn put_sidecar_with(state: &Arc<ServerState>, ws: &WorkspaceId, doc_id: &DocId, shapes: &[&str]) {
        let map: serde_json::Map<String, serde_json::Value> = shapes.iter().map(|s| (s.to_string(), shape_json(s))).collect();
        let body = serde_json::json!({
            "id": doc_id.as_str(), "name": "Draft", "pageOrder": ["p1"], "activePageId": "p1",
            "pages": { "p1": { "id": "p1", "shapes": map, "shapeOrder": shapes } }
        });
        let version = state.doc_store().get_metadata(ws, doc_id).and_then(|m| m.server_version).unwrap_or(0);
        let bytes = crate::sync::DocRegistry::new().ensure(ws, doc_id, &body, None, false).encode_binary(version);
        state.doc_store().persist_ydoc_binary(ws, doc_id, &bytes).unwrap();
    }

    /// DSK-307: two writing pages an agent wrote while the document was
    /// closed, emptied once it's open and before the next sweep. The sidecar is
    /// readable but behind that write, so it doesn't have them: the check
    /// measures against the body, reports the wipe, and the body is kept.
    /// Before, the stale sidecar was the baseline, and nothing was kept.
    #[tokio::test]
    async fn a_prose_wipe_over_a_sidecar_behind_the_body_is_caught_and_kept() {
        let state = test_server_state_with(TenancyConfig::default(), false).await;
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("behind-prose-doc".to_string()).unwrap();
        // Opened once with no writing, so its sidecar has none.
        let body = prose_body("behind-prose-doc", &[]);
        state.doc_store().save_document(&ws, body.clone()).unwrap();
        let handle = state.sync_registry().ensure(&ws, &doc_id, &body, None, true);
        handle.mark_dirty();
        state.snapshot_doc(&ws, &doc_id, &handle);
        state.sync_registry().evict(&ws, &doc_id);
        drop(handle);
        // An agent writes two pages while it's closed.
        let mut cold = state.doc_store().get_document(&ws, &doc_id).unwrap();
        cold["richTextPages"] = prose_body("behind-prose-doc", &[("pa", "Alpha"), ("pb", "Beta")])["richTextPages"].clone();
        state.doc_store().save_document_with_expected_version(&ws, cold, None, None).unwrap();
        let stored = state.doc_store().get_document(&ws, &doc_id).unwrap();
        let sidecar = state.doc_store().load_ydoc_binary(&ws, &doc_id).expect("a sidecar");
        let handle = state.sync_registry().ensure(&ws, &doc_id, &stored, Some(&sidecar), true);
        assert_eq!(handle.prose_count(), 2, "opened with the agent's pages");

        let _ = handle.clear_prose("pa");
        let _ = handle.clear_prose("pb");
        handle.mark_dirty();
        state.snapshot_doc(&ws, &doc_id, &handle);
        assert_eq!(state.snapshot_zeroing_reports.load(Ordering::Relaxed), 1, "reported");
        assert_eq!(versions_with_prose(&state, &ws, &doc_id, "pa", "Alpha"), 1, "a version holds the writing");
    }

    /// DSK-307: a poisoned sidecar, empty where the body has shapes (the
    /// hydrate rejects it and builds from the body), is no version of the
    /// body. A wipe keeps it as it is, and the body as well, which restores.
    /// Before, only the copy was kept: restoring it left the page empty.
    #[tokio::test]
    async fn a_wipe_over_a_poisoned_sidecar_keeps_the_body_too() {
        let state = test_server_state_with(TenancyConfig::default(), false).await;
        let (ws, doc_id, handle) = resident_doc_with(&state, "poisoned-doc", &["s1"]).await;
        put_sidecar_with(&state, &ws, &doc_id, &[]);
        handle.delete_shapes("p1", &["s1".to_string()]).unwrap();
        handle.mark_dirty();
        let points = state.version_points.load(Ordering::Relaxed);
        state.snapshot_doc(&ws, &doc_id, &handle);
        assert_eq!(state.doc_store().list_recovery_points(&ws, &doc_id).len(), 2, "the sidecar and the body");
        assert_eq!(state.version_points.load(Ordering::Relaxed), points + 2, "both counted");
        assert_eq!(versions_with_shape(&state, &ws, &doc_id, "s1"), 1, "the body's version holds the shape");

        let newest = state.doc_store().newest_recovery_point(&ws, &doc_id).unwrap().id;
        assert_eq!(restore_point(&state, &ws, &doc_id, &newest).await, axum::http::StatusCode::OK);
        let restored = state.doc_store().get_document(&ws, &doc_id).unwrap();
        assert!(restored["pages"]["p1"]["shapes"].get("s1").is_some(), "the restore brings the shape back");
    }

    /// DSK-307: a sidecar that doesn't read back as a document isn't kept, as
    /// a version of it would only fail to restore; the body is.
    #[tokio::test]
    async fn a_wipe_over_a_corrupt_sidecar_keeps_the_body_alone() {
        let state = test_server_state_with(TenancyConfig::default(), false).await;
        let (ws, doc_id, handle) = resident_doc_with(&state, "corrupt-doc", &["s1"]).await;
        state.doc_store().persist_ydoc_binary(&ws, &doc_id, b"not a sidecar").unwrap();
        handle.delete_shapes("p1", &["s1".to_string()]).unwrap();
        handle.mark_dirty();
        state.snapshot_doc(&ws, &doc_id, &handle);
        assert_eq!(state.doc_store().list_recovery_points(&ws, &doc_id).len(), 1, "the body alone");
        assert_eq!(versions_with_shape(&state, &ws, &doc_id, "s1"), 1);
    }

    /// DSK-307: a sidecar behind a write it never saw (an agent's, or a REST
    /// save, while the document was closed; opening it overlays the write) is
    /// no version of the body either, even with every shape the body has. A
    /// wipe before the next sweep keeps the body as well, with the write.
    #[tokio::test]
    async fn a_wipe_over_a_sidecar_behind_the_body_keeps_the_body_too() {
        let state = test_server_state_with(TenancyConfig::default(), false).await;
        let (ws, doc_id, _point) = closed_doc_with_a_version(&state, "behind-doc", &["s1"]).await;
        // The write moves s1: the sidecar still has every shape the body has.
        let mut body = state.doc_store().get_document(&ws, &doc_id).unwrap();
        body["pages"]["p1"]["shapes"]["s1"]["x"] = serde_json::json!(77);
        state.doc_store().save_document_with_expected_version(&ws, body, None, None).unwrap();
        let body = state.doc_store().get_document(&ws, &doc_id).unwrap();
        let sidecar = state.doc_store().load_ydoc_binary(&ws, &doc_id).expect("a sidecar");
        let handle = state.sync_registry().ensure(&ws, &doc_id, &body, Some(&sidecar), true);
        assert_eq!(handle.shapes_json("p1")["s1"]["x"], 77, "opened with the write");

        handle.delete_shapes("p1", &["s1".to_string()]).unwrap();
        handle.mark_dirty();
        state.snapshot_doc(&ws, &doc_id, &handle);
        assert!(shape_x_in_versions(&state, &ws, &doc_id, "s1").contains(&77), "a version holds the write");
    }

    /// DSK-307: a closed write that adds a shape the sidecar lacks, then a wipe
    /// before the next sweep: the body is kept as well, with the new shape.
    #[tokio::test]
    async fn a_wipe_over_a_sidecar_missing_a_shape_keeps_the_body_too() {
        let state = test_server_state_with(TenancyConfig::default(), false).await;
        let (ws, doc_id, _point) = closed_doc_with_a_version(&state, "missing-doc", &["s1"]).await;
        write_while_closed(&state, &ws, &doc_id, "s9");
        let body = state.doc_store().get_document(&ws, &doc_id).unwrap();
        let sidecar = state.doc_store().load_ydoc_binary(&ws, &doc_id).expect("a sidecar");
        let handle = state.sync_registry().ensure(&ws, &doc_id, &body, Some(&sidecar), true);
        assert_eq!(handle.shape_count(), 2, "opened with the write");

        handle.delete_shapes("p1", &["s1".to_string(), "s9".to_string()]).unwrap();
        handle.mark_dirty();
        state.snapshot_doc(&ws, &doc_id, &handle);
        assert_eq!(versions_with_shape(&state, &ws, &doc_id, "s9"), 1, "a version holds the write");
    }

    // AU-3 (JP-300): the live-session recheck flags a revoked or expired token.
    #[tokio::test]
    async fn session_recheck_flags_revoked_and_expired_tokens() {
        use crate::auth::Revocation;

        let temp_dir = tempfile::tempdir().unwrap();
        let tenancy = TenancyConfig::default();
        let write_limiter = Arc::new(build_workspace_limiter(
            tenancy.limits.writes_per_sec,
            tenancy.limits.writes_burst,
        ));
        let state = Arc::new(ServerState::new(
            temp_dir.path().to_path_buf(),
            StorageConfig::default(),
            test_auth_state(),
            None,
            "default".to_string(),
            tenancy,
            write_limiter,
            Arc::new(AtomicU64::new(0)),
            Arc::new(AtomicU64::new(0)),
            false,
            true,
            true,
            0,
            20,
            false,
            #[cfg(debug_assertions)]
            None,
        ));

        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs();

        // Insert four clients with distinct token states.
        let insert = |id: u64, jti: Option<&str>, exp: Option<u64>, authed: bool| {
            let (tx, _rx) = mpsc::channel(4);
            ClientState {
                id,
                user_id: Some("u".to_string()),
                username: None,
                role: Some(WorkspaceRole::Member),
                current_doc_id: None,
                current_workspace_id: WorkspaceId::single_tenant(),
                authenticated: authed,
                jti: jti.map(|s| s.to_string()),
                token_exp: exp,
                tx,
                reassembly: chunk::ChunkReassembler::default(),
            }
        };
        {
            let mut clients = state.clients.write().await;
            clients.insert(1, insert(1, Some("live"), Some(now + 3600), true));
            clients.insert(2, insert(2, Some("revoked"), Some(now + 3600), true));
            clients.insert(3, insert(3, Some("expired"), Some(now - 10), true));
            clients.insert(4, insert(4, None, None, false));
        }

        state.auth().revocations.revoke_many(&[Revocation {
            jti: "revoked".to_string(),
            revoked_at: chrono::Utc::now(),
        }]);

        assert!(!session_revoked_or_expired(1, &state).await, "live token stays connected");
        assert!(session_revoked_or_expired(2, &state).await, "revoked token is torn down");
        assert!(session_revoked_or_expired(3, &state).await, "expired token is torn down");
        assert!(!session_revoked_or_expired(4, &state).await, "unauthed has nothing to recheck");
    }

    /// The live-session recheck lets go of a session whose workspace was
    /// closed, and only of those: not another workspace's, not one whose
    /// closure can't be read (refused nothing at sign-in either), and not a
    /// connection that hasn't signed in.
    #[tokio::test]
    async fn session_recheck_lets_go_of_a_closed_workspace() {
        let state = test_server_state(TenancyConfig::default()).await;
        let ws = |id: &str| WorkspaceId::from_configured(id).unwrap();
        let client = |id: u64, workspace: WorkspaceId, authenticated: bool| ClientState {
            id,
            user_id: Some("u".to_string()),
            username: None,
            role: Some(WorkspaceRole::Member),
            current_doc_id: None,
            current_workspace_id: workspace,
            authenticated,
            jti: None,
            token_exp: None,
            tx: mpsc::channel(4).0,
            reassembly: chunk::ChunkReassembler::default(),
        };
        {
            let mut clients = state.clients.write().await;
            clients.insert(1, client(1, ws("closed"), true));
            clients.insert(2, client(2, ws("open"), true));
            clients.insert(3, client(3, ws("closed"), false));
            clients.insert(4, client(4, ws("unreadable"), true));
        }
        let closures = state.doc_store().closures();
        closures.mark_closed(&ws("closed"));
        std::fs::write(state.doc_store().documents_dir().join("closed/unreadable.json"), b"not a closure").unwrap();

        assert!(session_workspace_closed(1, &state).await, "its workspace closed: let go");
        assert!(!session_workspace_closed(2, &state).await, "another workspace's stays");
        assert!(!session_workspace_closed(3, &state).await, "not signed in: nothing to recheck");
        assert!(!session_workspace_closed(4, &state).await, "a closure that can't be read lets nothing go");
    }

    /// A document of a closed workspace is never snapshotted: what wasn't
    /// saved when it closed stays unsaved, neither its body nor its sidecar
    /// written.
    #[tokio::test]
    async fn a_closed_workspaces_document_is_not_snapshotted() {
        let state = test_server_state_with(TenancyConfig::default(), false).await;
        let (ws, doc_id, handle) = resident_doc_with(&state, "closing-doc", &["s1"]).await;
        let saved = state.doc_store().get_document(&ws, &doc_id).unwrap();
        handle.insert_shapes("p1", &[("s2".to_string(), shape_json("s2"))]).unwrap();
        handle.mark_dirty();
        state.doc_store().closures().mark_closed(&ws);
        state.snapshot_doc(&ws, &doc_id, &handle);
        assert_eq!(state.doc_store().get_document(&ws, &doc_id).unwrap(), saved, "the body as it was");
        assert!(state.doc_store().load_ydoc_binary(&ws, &doc_id).is_none(), "no sidecar written");
    }

    /// A closure the list of closed workspaces finds, of a workspace with a
    /// resident document, is applied as a close is: the document is dropped
    /// unsaved, and connections are told.
    #[tokio::test]
    async fn a_closure_listed_late_drops_resident_documents_unsaved() {
        let state = test_server_state_with(TenancyConfig::default(), false).await;
        let (ws, doc_id, handle) = resident_doc_with(&state, "listed-doc", &["s1"]).await;
        let saved = state.doc_store().get_document(&ws, &doc_id).unwrap();
        handle.insert_shapes("p1", &[("s2".to_string(), shape_json("s2"))]).unwrap();
        handle.mark_dirty();
        let announced = state.doc_store().closures().subscribe();
        let s3 = S3Backend::new(crate::server::blob_backend::S3Config {
            endpoint: "http://127.0.0.1:9".to_string(),
            bucket: "b".to_string(),
            region: "auto".to_string(),
            access_key_id: "k".to_string(),
            secret_access_key: "s".to_string(),
            key_prefix: String::new(),
            put_ttl_secs: 60,
            get_ttl_secs: 60,
        });
        state.apply_listed(&s3, vec![ws.as_str().to_string()]).await;
        assert!(state.sync_registry().get(&ws, &doc_id).is_none(), "dropped");
        assert!(announced.has_changed().unwrap(), "connections told");
        assert_eq!(state.doc_store().get_document(&ws, &doc_id).unwrap(), saved, "unsaved");
        assert_eq!(state.doc_store().closures().status(&ws), closure::Closure::Closed);
    }

    /// Long enough for anything that isn't stuck: only a failing test waits
    /// it out.
    const HOLD_BOUND: std::time::Duration = std::time::Duration::from_secs(10);

    /// Set once, and waited on for up to [`HOLD_BOUND`].
    #[derive(Default)]
    struct Latch {
        set: std::sync::Mutex<bool>,
        changed: std::sync::Condvar,
    }

    impl Latch {
        fn set(&self) {
            *self.set.lock().unwrap() = true;
            self.changed.notify_all();
        }

        /// Whether it was set within [`HOLD_BOUND`].
        fn wait(&self) -> bool {
            let set = self.set.lock().unwrap();
            *self.changed.wait_timeout_while(set, HOLD_BOUND, |set| !*set).unwrap().0
        }
    }

    /// `doc_id`, saved in `ws`, being opened on another thread: its hydration
    /// is held until something waits for its turn (an eviction does), or the
    /// returned latch is set. The opener's thread returns the handle.
    fn opening_held(state: &Arc<ServerState>, ws: &WorkspaceId, doc_id: &DocId) -> (std::thread::JoinHandle<Arc<DocHandle>>, Arc<Latch>) {
        state.doc_store().save_document(ws, body_with_shapes(doc_id.as_str(), &["s1"])).unwrap();
        let (hydrating, release) = (Arc::new(Latch::default()), Arc::new(Latch::default()));
        let (h, r) = (Arc::clone(&hydrating), Arc::clone(&release));
        state.sync_registry().set_hook(move |point, _| match point {
            "hydrate" => {
                h.set();
                r.wait();
            }
            "wait" => r.set(),
            _ => {}
        });
        let opener = {
            let (state, ws, doc_id) = (Arc::clone(state), ws.clone(), doc_id.clone());
            let body = state.doc_store().get_document(&ws, &doc_id).unwrap();
            std::thread::spawn(move || state.sync_registry().ensure(&ws, &doc_id, &body, None, false))
        };
        assert!(hydrating.wait(), "the hydration began");
        (opener, release)
    }

    /// A workspace closed while one of its documents is being opened: the
    /// close waits for that hydration and drops the document, rather than
    /// leaving it open behind the close.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn closing_a_workspace_drops_a_document_being_opened() {
        let state = test_server_state_with(TenancyConfig::default(), false).await;
        let ws = WorkspaceId::from_configured("closing-ws").unwrap();
        let doc_id = DocId::from_http_path("opening-doc".to_string()).unwrap();
        let (opener, release) = opening_held(&state, &ws, &doc_id);
        let closed = state.close_workspace(&ws).await;
        // Nothing to let go if the close waited for it.
        release.set();
        opener.join().unwrap();
        assert!(closed.is_ok(), "closed: {closed:?}");
        assert!(state.sync_registry().get(&ws, &doc_id).is_none(), "the document being opened was dropped");
    }

    /// The same, for a closure the list of closed workspaces finds.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_closure_listed_late_drops_a_document_being_opened() {
        let state = test_server_state_with(TenancyConfig::default(), false).await;
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("opening-doc".to_string()).unwrap();
        let (opener, release) = opening_held(&state, &ws, &doc_id);
        let s3 = S3Backend::new(crate::server::blob_backend::S3Config {
            endpoint: "http://127.0.0.1:9".to_string(),
            bucket: "b".to_string(),
            region: "auto".to_string(),
            access_key_id: "k".to_string(),
            secret_access_key: "s".to_string(),
            key_prefix: String::new(),
            put_ttl_secs: 60,
            get_ttl_secs: 60,
        });
        state.apply_listed(&s3, vec![ws.as_str().to_string()]).await;
        release.set();
        opener.join().unwrap();
        assert_eq!(state.doc_store().closures().status(&ws), closure::Closure::Closed);
        assert!(state.sync_registry().get(&ws, &doc_id).is_none(), "the document being opened was dropped");
    }

    /// The volume-cache pass leaves alone a document being opened: it isn't
    /// listed as open until its hydration is done, but it's about to be
    /// resident, and its snapshots need its body on the volume.
    #[tokio::test]
    async fn the_cache_pass_leaves_a_document_being_opened_alone() {
        let state = test_server_state_with(TenancyConfig::default(), false).await;
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("opening-doc".to_string()).unwrap();
        let (opener, release) = opening_held(&state, &ws, &doc_id);
        // Uploaded and cold: a victim, unless it's in use.
        let uploaded = state.doc_store().current_local_gen(&ws, &doc_id);
        state.doc_store().set_mirrored_gen(&ws, &doc_id, uploaded);
        state.evict_cold_docs_if_over_budget(1);
        let kept = state.doc_store().get_document(&ws, &doc_id).is_ok();
        release.set();
        opener.join().unwrap();
        assert!(kept, "the files of a document being opened were deleted");
    }

    /// A SYNC frame adding shape `id` to page `p1`, as an editor sends one.
    fn a_shape_edit(id: &str) -> Vec<u8> {
        use yrs::updates::encoder::Encode;
        use yrs::{Any, Map, ReadTxn, Transact};
        let doc = yrs::Doc::new();
        let shapes = doc.get_or_insert_map("shapes:p1");
        let shape = Any::Map(Arc::new(HashMap::from([
            ("id".to_string(), Any::String(id.into())),
            ("type".to_string(), Any::String("rectangle".into())),
        ])));
        shapes.insert(&mut doc.transact_mut(), id, shape);
        let update = doc.transact().encode_state_as_update_v1(&yrs::StateVector::default());
        let mut frame = vec![MESSAGE_SYNC];
        frame.extend(yrs::sync::SyncMessage::Update(update).encode_v1());
        frame
    }

    /// What a tab of a closed workspace sends before it's let go isn't taken
    /// into the document. The same kind of edit is, while it's open.
    #[tokio::test]
    async fn a_closed_workspaces_edits_are_not_taken_in() {
        let state = test_server_state(TenancyConfig::default()).await;
        let (ws, doc_id, handle) = resident_doc_with(&state, "closing-doc", &["s1"]).await;
        let (tx, _rx) = mpsc::channel(16);
        let client_id = state.next_client_id();
        state.clients.write().await.insert(
            client_id,
            ClientState {
                id: client_id,
                user_id: Some("user-1".to_string()),
                username: None,
                role: Some(WorkspaceRole::Member),
                current_doc_id: Some(doc_id.clone()),
                current_workspace_id: ws.clone(),
                authenticated: true,
                jti: None,
                token_exp: None,
                tx,
                reassembly: chunk::ChunkReassembler::default(),
            },
        );
        handle_message(client_id, MESSAGE_SYNC, &a_shape_edit("s2"), &state).await;
        assert!(handle.has_shape("p1", "s2"), "taken in while open");
        state.doc_store().closures().mark_closed(&ws);
        handle_message(client_id, MESSAGE_SYNC, &a_shape_edit("s3"), &state).await;
        assert!(!handle.has_shape("p1", "s3"), "not taken in once closed");
    }

    /// Phase 21.5: a dedicated-mode relay with a blank `workspace_id`
    /// must pin to the single-tenant default — preserves pre-21.5
    /// behavior for self-hosters who upgrade without touching their
    /// `relay.toml`.
    #[tokio::test]
    async fn check_tenancy_dedicated_pinned_to_default_when_blank() {
        let state = test_server_state(TenancyConfig {
            mode: TenancyMode::Dedicated,
            workspace_id: None,
            ..TenancyConfig::default()
        })
        .await;
        assert!(state.check_tenancy(&WorkspaceId::single_tenant()).is_ok());
        assert!(state
            .check_tenancy(&WorkspaceId::from_configured("other").unwrap())
            .is_err());
    }

    /// Phase 21.5: dedicated mode with a configured workspace refuses
    /// any other workspace id with an opaque error (no leak of the
    /// configured value).
    #[tokio::test]
    async fn check_tenancy_dedicated_rejects_mismatch() {
        let state = test_server_state(TenancyConfig {
            mode: TenancyMode::Dedicated,
            workspace_id: Some("alpha".into()),
            ..TenancyConfig::default()
        })
        .await;
        let alpha = WorkspaceId::from_configured("alpha").unwrap();
        let beta = WorkspaceId::from_configured("beta").unwrap();
        assert!(state.check_tenancy(&alpha).is_ok());
        assert_eq!(state.check_tenancy(&beta), Err(TenancyError::Mismatch));
    }

    /// Phase 21.5: shared mode accepts whatever the JWT claim says.
    #[tokio::test]
    async fn check_tenancy_shared_accepts_any_workspace() {
        let state = test_server_state(TenancyConfig {
            mode: TenancyMode::Shared,
            ..TenancyConfig::default()
        })
        .await;
        for ws in ["alpha", "beta", "default", "x"] {
            assert!(state
                .check_tenancy(&WorkspaceId::from_configured(ws).unwrap())
                .is_ok());
        }
    }

    /// JP-64: a JOIN_DOC payload addressing a document the relay
    /// doesn't know about must be rejected — `current_doc_id` stays
    /// `None` so subsequent SYNC frames from that client are dropped
    /// in `handle_sync` instead of being broadcast. JP-106: the client
    /// is also sent an `ERR_UNKNOWN_DOC` error frame so it can stop
    /// pretending to sync rather than silently failing.
    #[tokio::test]
    async fn handle_join_doc_rejects_unknown_doc_id() {
        let state = test_server_state(TenancyConfig::default()).await;

        // Register a fake authenticated client. No documents in the
        // doc store, so any JOIN_DOC is "unknown" by definition.
        let (tx, mut rx) = mpsc::channel(4);
        let client_id = state.next_client_id();
        {
            let mut clients = state.clients.write().await;
            clients.insert(
                client_id,
                ClientState {
                    id: client_id,
                    user_id: Some("user-1".to_string()),
                    username: None,
                    // An authenticated client always carries a role (handle_auth
                    // sets both in one block); a role-less one resolves to
                    // `Principal::Anonymous` and is refused, by design.
                    role: Some(WorkspaceRole::Member),
                    current_doc_id: None,
                    current_workspace_id: WorkspaceId::single_tenant(),
                    authenticated: true,
                    jti: None,
                    token_exp: None,
                    tx,
                    reassembly: chunk::ChunkReassembler::default(),
                },
            );
        }

        // Construct a JOIN_DOC frame for a doc id that doesn't exist.
        let req = JoinDocRequest {
            doc_id: DocId::from_http_path("phantom-local-doc".to_string()).unwrap(),
        };
        let frame = encode_message(MESSAGE_JOIN_DOC, &req).expect("encode");

        handle_join_doc(client_id, &frame, &state).await;

        let cur = {
            let clients = state.clients.read().await;
            clients.get(&client_id).and_then(|c| c.current_doc_id.clone())
        };
        assert!(
            cur.is_none(),
            "unknown doc id must not set current_doc_id; got {cur:?}"
        );

        // The client should have received an ERR_UNKNOWN_DOC error frame.
        let frame = rx.try_recv().expect("expected an error frame to be sent");
        assert_eq!(
            decode_message_type(&frame),
            Some(MESSAGE_ERROR),
            "rejection frame must be MESSAGE_ERROR"
        );
        let err: ErrorResponse = decode_payload(&frame).expect("decode error frame");
        assert_eq!(err.error, "ERR_UNKNOWN_DOC");
    }

    /// JP-64: a JOIN_DOC for a real relay document still works.
    #[tokio::test]
    async fn handle_join_doc_accepts_known_doc_id() {
        let state = test_server_state(TenancyConfig::default()).await;

        // Seed a relay document so the JOIN_DOC target resolves.
        let ws = WorkspaceId::single_tenant();
        let doc = serde_json::json!({
            "id": "real-doc",
            "name": "Real",
            "pageOrder": ["p1"],
            "pages": {},
            "createdAt": 1u64,
            "modifiedAt": 1u64,
        });
        state.doc_store.save_document(&ws, doc).expect("save");

        let (tx, _rx) = mpsc::channel(4);
        let client_id = state.next_client_id();
        {
            let mut clients = state.clients.write().await;
            clients.insert(
                client_id,
                ClientState {
                    id: client_id,
                    user_id: Some("user-1".to_string()),
                    username: None,
                    // An authenticated client always carries a role (handle_auth
                    // sets both in one block); a role-less one resolves to
                    // `Principal::Anonymous` and is refused, by design.
                    role: Some(WorkspaceRole::Member),
                    current_doc_id: None,
                    current_workspace_id: ws.clone(),
                    authenticated: true,
                    jti: None,
                    token_exp: None,
                    tx,
                    reassembly: chunk::ChunkReassembler::default(),
                },
            );
        }

        let req = JoinDocRequest {
            doc_id: DocId::from_http_path("real-doc".to_string()).unwrap(),
        };
        let frame = encode_message(MESSAGE_JOIN_DOC, &req).expect("encode");

        handle_join_doc(client_id, &frame, &state).await;

        let cur = {
            let clients = state.clients.read().await;
            clients
                .get(&client_id)
                .and_then(|c| c.current_doc_id.clone())
                .map(|d| d.as_str().to_string())
        };
        assert_eq!(cur.as_deref(), Some("real-doc"));
    }

    /// DSK-210: a client joined to a relay doc in a workspace whose bucket holds
    /// one write, with the join's own frames already drained from `rx`.
    async fn joined_with_one_write() -> (Arc<ServerState>, u64, mpsc::Receiver<Vec<u8>>) {
        let mut tenancy = TenancyConfig::default();
        tenancy.limits.writes_per_sec = 1;
        tenancy.limits.writes_burst = 1;
        joined(tenancy).await
    }

    /// A client joined to a relay doc, with the join's own frames already
    /// drained from `rx`.
    async fn joined(tenancy: TenancyConfig) -> (Arc<ServerState>, u64, mpsc::Receiver<Vec<u8>>) {
        let state = test_server_state(tenancy).await;
        let ws = WorkspaceId::single_tenant();
        let doc = serde_json::json!({
            "id": "busy-doc",
            "name": "Busy",
            "pageOrder": ["p1"],
            "pages": {},
            "createdAt": 1u64,
            "modifiedAt": 1u64,
        });
        state.doc_store.save_document(&ws, doc).expect("save");

        let (tx, mut rx) = mpsc::channel(16);
        let client_id = state.next_client_id();
        state.clients.write().await.insert(
            client_id,
            ClientState {
                id: client_id,
                user_id: Some("user-1".to_string()),
                username: None,
                role: Some(WorkspaceRole::Member),
                current_doc_id: None,
                current_workspace_id: ws,
                authenticated: true,
                jti: None,
                token_exp: None,
                tx,
                reassembly: chunk::ChunkReassembler::default(),
            },
        );
        let req = JoinDocRequest {
            doc_id: DocId::from_http_path("busy-doc".to_string()).unwrap(),
        };
        handle_join_doc(client_id, &encode_message(MESSAGE_JOIN_DOC, &req).unwrap(), &state).await;
        while rx.try_recv().is_ok() {}
        (state, client_id, rx)
    }

    /// What isn't fit for the relay isn't passed on. What it takes is, and so is
    /// what it can't read.
    #[tokio::test]
    async fn a_refused_message_is_not_passed_on() {
        let (state, sender, _rx) = joined(TenancyConfig::default()).await;
        let mut passed_on = state.broadcast_tx.subscribe();

        // An update that names client 1 twice.
        handle_sync(sender, &[MESSAGE_SYNC, 2, 8, 2, 0, 1, 0, 0, 1, 0, 0], &state).await;
        assert!(passed_on.try_recv().is_err(), "a refused message was passed on");

        // One that changes nothing, and one that ends too soon.
        for frame in [&[MESSAGE_SYNC, 2, 2, 0, 0][..], &[MESSAGE_SYNC, 2, 1, 1]] {
            handle_sync(sender, frame, &state).await;
            let message = passed_on.try_recv().expect("passed on");
            assert_eq!((message.data.as_slice(), message.exclude_client), (frame, Some(sender)));
        }
    }

    fn is_rate_limit_error(frame: &[u8]) -> bool {
        frame[0] == MESSAGE_ERROR && String::from_utf8_lossy(&frame[1..]).contains("ERR_RATE_LIMIT")
    }

    /// DSK-210: a state request (SyncStep1) is answered even when the workspace's
    /// write bucket is empty; a write is still refused.
    #[tokio::test]
    async fn state_request_is_answered_when_the_write_bucket_is_empty() {
        let (state, client_id, mut rx) = joined_with_one_write().await;
        assert!(state.write_limiter().check_key(&WorkspaceId::single_tenant()).is_ok());
        let rejections = state.rate_limit_rejections();

        // SyncStep1 with an empty state vector.
        handle_sync(client_id, &[MESSAGE_SYNC, 0, 1, 0], &state).await;
        let reply = rx.try_recv().expect("a reply");
        assert_eq!((reply[0], reply[1]), (MESSAGE_SYNC, 1), "SyncStep2, not an error");
        assert_eq!(state.rate_limit_rejections(), rejections);

        // An update (empty, v1) still draws from the bucket.
        handle_sync(client_id, &[MESSAGE_SYNC, 2, 2, 0, 0], &state).await;
        assert!(is_rate_limit_error(&rx.try_recv().expect("an error frame")));
        assert_eq!(state.rate_limit_rejections(), rejections + 1);
    }

    /// DSK-210: a frame shaped like a state request that doesn't decode is
    /// forwarded opaquely to peers, so it is metered like any other write.
    #[tokio::test]
    async fn malformed_state_request_still_draws_from_the_bucket() {
        let (state, client_id, mut rx) = joined_with_one_write().await;
        assert!(state.write_limiter().check_key(&WorkspaceId::single_tenant()).is_ok());

        handle_sync(client_id, &[MESSAGE_SYNC, 0, 0xff, 0xff, 0xff], &state).await;
        assert!(is_rate_limit_error(&rx.try_recv().expect("an error frame")));
    }

    /// DSK-210: with no authoritative Y.Doc to answer it, a state request is
    /// forwarded opaquely to peers, so it is metered too.
    #[tokio::test]
    async fn state_request_without_an_authoritative_doc_is_metered() {
        let (state, client_id, mut rx) = joined_with_one_write().await;
        if let Some(client) = state.clients.write().await.get_mut(&client_id) {
            client.current_doc_id = Some(DocId::from_http_path("missing-doc".to_string()).unwrap());
        }
        assert!(state.write_limiter().check_key(&WorkspaceId::single_tenant()).is_ok());

        handle_sync(client_id, &[MESSAGE_SYNC, 0, 1, 0], &state).await;
        assert!(is_rate_limit_error(&rx.try_recv().expect("an error frame")));
    }

    /// DSK-232: an authenticated client with a queue of `capacity` frames.
    async fn connect_test_client(
        state: &Arc<ServerState>,
        capacity: usize,
    ) -> (u64, mpsc::Receiver<Vec<u8>>) {
        let (tx, rx) = mpsc::channel(capacity);
        let client_id = state.next_client_id();
        state.clients.write().await.insert(
            client_id,
            ClientState {
                id: client_id,
                user_id: Some(format!("user-{client_id}")),
                username: None,
                role: Some(WorkspaceRole::Member),
                current_doc_id: None,
                current_workspace_id: WorkspaceId::single_tenant(),
                authenticated: true,
                jti: None,
                token_exp: None,
                tx,
                reassembly: chunk::ChunkReassembler::default(),
            },
        );
        (client_id, rx)
    }

    /// DSK-232: a client that stops reading fills its queue. Waiting on it must
    /// not hold up anyone else, even while a new connection needs the client map.
    #[tokio::test]
    async fn a_client_that_stops_reading_does_not_hold_up_the_others() {
        let state = test_server_state(TenancyConfig::default()).await;
        let (stalled, _stalled_rx) = connect_test_client(&state, 1).await;
        let (healthy, mut healthy_rx) = connect_test_client(&state, 4).await;

        // The stalled client's queue is full, so its next reply waits.
        send_to_client(stalled, vec![MESSAGE_HEARTBEAT], &state).await;
        let waiting = tokio::spawn({
            let state = state.clone();
            async move { handle_message(stalled, MESSAGE_HEARTBEAT, &[MESSAGE_HEARTBEAT], &state).await }
        });
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        assert!(!waiting.is_finished(), "the stalled client's reply should be waiting");

        // A new connection needs the client map...
        let connecting = tokio::spawn({
            let state = state.clone();
            async move { connect_test_client(&state, 4).await.0 }
        });
        tokio::time::timeout(std::time::Duration::from_secs(1), connecting)
            .await
            .expect("a new connection waited on the stalled client")
            .expect("connected");

        // ...and the healthy client is still answered.
        tokio::time::timeout(
            std::time::Duration::from_secs(1),
            handle_message(healthy, MESSAGE_HEARTBEAT, &[MESSAGE_HEARTBEAT], &state),
        )
        .await
        .expect("the healthy client waited on the stalled client");
        assert_eq!(healthy_rx.try_recv().expect("an echo"), vec![MESSAGE_HEARTBEAT]);
        waiting.abort();
    }

    /// DSK-232: a frame gets at least the floor, and a large one gets the time a
    /// slow but live link needs.
    #[test]
    fn a_large_frame_gets_longer_to_reach_a_client() {
        let deadlines = ClientDeadlines::default();
        assert_eq!(deadlines.write_deadline(3), deadlines.write_floor);
        // 2.5 MiB at 32 KiB/s takes 80 s, past the 30 s floor.
        assert_eq!(deadlines.write_deadline(2_621_440), std::time::Duration::from_secs(80));
    }

    /// DSK-232: before it authenticates, a connection may only authenticate and
    /// check that its socket is alive.
    #[test]
    fn only_auth_and_heartbeats_are_handled_before_authentication() {
        assert!(allowed_before_auth(MESSAGE_AUTH));
        assert!(allowed_before_auth(MESSAGE_HEARTBEAT));
        for msg_type in [MESSAGE_SYNC, MESSAGE_AWARENESS, MESSAGE_JOIN_DOC, MESSAGE_SYNC_CHUNK] {
            assert!(!allowed_before_auth(msg_type), "message type {msg_type}");
        }
    }

    /// DSK-232: state requests draw from a bucket of their own, sized by the read
    /// quota, and a refusal is reported like any other.
    #[tokio::test]
    async fn state_requests_draw_from_their_own_bucket() {
        let mut tenancy = TenancyConfig::default();
        tenancy.limits.reads_per_sec = 1;
        tenancy.limits.reads_burst = 1;
        tenancy.limits.writes_per_sec = 1;
        tenancy.limits.writes_burst = 1;
        let (state, client_id, mut rx) = joined(tenancy).await;

        handle_sync(client_id, &[MESSAGE_SYNC, 0, 1, 0], &state).await;
        let reply = rx.try_recv().expect("a reply");
        assert_eq!((reply[0], reply[1]), (MESSAGE_SYNC, 1), "SyncStep2");

        handle_sync(client_id, &[MESSAGE_SYNC, 0, 1, 0], &state).await;
        assert!(is_rate_limit_error(&rx.try_recv().expect("an error frame")));
        assert_eq!(state.state_request_rejections.load(Ordering::Relaxed), 1);
        assert_eq!(state.rate_limit_rejections(), 0, "not counted as a write");
        let metrics = metrics_handler(State(state.clone()), HeaderMap::new()).await.into_response();
        let body = axum::body::to_bytes(metrics.into_body(), usize::MAX).await.expect("body");
        let body = String::from_utf8(body.to_vec()).expect("utf-8");
        assert!(body.contains("\nrelay_state_request_rejections_total 1\n"), "{body}");
        // The write bucket is untouched: it still holds its one write.
        assert!(state.write_limiter().check_key(&WorkspaceId::single_tenant()).is_ok());
    }

    /// DSK-232: a read quota of 0 means unlimited, as it does for MCP reads.
    #[tokio::test]
    async fn state_requests_are_unlimited_without_a_read_quota() {
        let mut tenancy = TenancyConfig::default();
        tenancy.limits.reads_per_sec = 0;
        tenancy.limits.reads_burst = 1;
        let (state, client_id, mut rx) = joined(tenancy).await;
        for _ in 0..5 {
            handle_sync(client_id, &[MESSAGE_SYNC, 0, 1, 0], &state).await;
            let reply = rx.try_recv().expect("a reply");
            assert_eq!((reply[0], reply[1]), (MESSAGE_SYNC, 1), "SyncStep2");
        }
    }

    /// DSK-232: a connection that isn't taking delivery is sent no more state
    /// until it catches up.
    #[tokio::test]
    async fn a_connection_with_a_backlog_is_sent_no_more_state() {
        let (state, client_id, mut rx) = joined(TenancyConfig::default()).await;
        for _ in 0..STATE_REQUEST_MAX_BACKLOG {
            send_to_client(client_id, vec![MESSAGE_HEARTBEAT], &state).await;
        }
        handle_sync(client_id, &[MESSAGE_SYNC, 0, 1, 0], &state).await;
        let frames: Vec<Vec<u8>> = std::iter::from_fn(|| rx.try_recv().ok()).collect();
        assert_eq!(frames.len(), STATE_REQUEST_MAX_BACKLOG + 1);
        assert!(is_rate_limit_error(frames.last().expect("a frame")), "refused, not answered");

        // Caught up, it is answered again.
        handle_sync(client_id, &[MESSAGE_SYNC, 0, 1, 0], &state).await;
        let reply = rx.try_recv().expect("a reply");
        assert_eq!((reply[0], reply[1]), (MESSAGE_SYNC, 1), "SyncStep2");
    }

    /// DSK-210: pin the limiter's clock. A TSC-backed clock (governor's default
    /// `QuantaClock`) falls back on hosts that reset the TSC on resume, stalling
    /// every workspace written before a suspend. This fails to compile if the
    /// limiter moves off `MonotonicClock`.
    #[test]
    fn workspace_limiter_runs_on_the_monotonic_clock() {
        fn pin(
            limiter: WorkspaceWriteLimiter,
        ) -> RateLimiter<
            WorkspaceId,
            DefaultKeyedStateStore<WorkspaceId>,
            MonotonicClock,
            NoOpMiddleware<std::time::Instant>,
        > {
            limiter
        }
        let _ = pin(build_workspace_limiter(40, 80));
    }

    /// JP-370: with private-doc enforcement on, a workspace member who is
    /// neither the owner nor an explicit share is refused the JOIN_DOC
    /// (`current_doc_id` stays `None`, an ERR_VIEW_FORBIDDEN frame is sent) —
    /// closing the WS-sync path. Adding a `view` share then lets them join.
    #[tokio::test]
    async fn handle_join_doc_enforces_per_document_read_access() {
        let state = test_server_state_with(TenancyConfig::default(), true).await;
        let ws = WorkspaceId::single_tenant();

        // Seed a relay document owned by `owner-1` with no shares.
        let doc = serde_json::json!({
            "id": "private-doc",
            "name": "Private",
            "ownerId": "owner-1",
            "ownerName": "Owner",
            "pageOrder": ["p1"],
            "pages": {},
            "createdAt": 1u64,
            "modifiedAt": 1u64,
        });
        state.doc_store.save_document(&ws, doc).expect("save");

        // A different member of the same workspace (role "user", not owner/admin).
        let (tx, mut rx) = mpsc::channel(4);
        let client_id = state.next_client_id();
        {
            let mut clients = state.clients.write().await;
            clients.insert(
                client_id,
                ClientState {
                    id: client_id,
                    user_id: Some("member-2".to_string()),
                    username: None,
                    role: Some(WorkspaceRole::Member),
                    current_doc_id: None,
                    current_workspace_id: ws.clone(),
                    authenticated: true,
                    jti: None,
                    token_exp: None,
                    tx,
                    reassembly: chunk::ChunkReassembler::default(),
                },
            );
        }

        let req = JoinDocRequest {
            doc_id: DocId::from_http_path("private-doc".to_string()).unwrap(),
        };
        let frame = encode_message(MESSAGE_JOIN_DOC, &req).expect("encode");
        handle_join_doc(client_id, &frame, &state).await;

        // Denied: no current_doc_id, and a permission error frame was sent.
        let cur = {
            let clients = state.clients.read().await;
            clients.get(&client_id).and_then(|c| c.current_doc_id.clone())
        };
        assert!(cur.is_none(), "unshared member must not join; got {cur:?}");
        let err_frame = rx.try_recv().expect("expected an error frame");
        assert_eq!(decode_message_type(&err_frame), Some(MESSAGE_ERROR));
        let err: ErrorResponse = decode_payload(&err_frame).expect("decode error frame");
        assert!(
            err.error.starts_with("ERR_VIEW_FORBIDDEN"),
            "expected a view-forbidden denial, got {:?}",
            err.error
        );

        // Grant `member-2` a `view` share, then the join succeeds.
        let doc_id = DocId::from_http_path("private-doc".to_string()).unwrap();
        state
            .doc_store
            .update_document_shares(
                &ws,
                &doc_id,
                &[crate::server::protocol::ShareEntry {
                    user_id: "member-2".to_string(),
                    user_name: "Member".to_string(),
                    permission: "view".to_string(),
                }],
            )
            .expect("share");

        let frame = encode_message(MESSAGE_JOIN_DOC, &req).expect("encode");
        handle_join_doc(client_id, &frame, &state).await;
        let cur = {
            let clients = state.clients.read().await;
            clients
                .get(&client_id)
                .and_then(|c| c.current_doc_id.clone())
                .map(|d| d.as_str().to_string())
        };
        assert_eq!(cur.as_deref(), Some("private-doc"), "shared member must join");
    }

    /// JP-370: the LIVE edit path (WS SYNC) gates writes too — a viewer who can
    /// read (and join) must not be able to mutate via SYNC frames. A
    /// write-bearing frame (Yjs sub-type ≠ 0) from a non-editor is dropped with
    /// ERR_EDIT_FORBIDDEN; a SyncStep1 (sub-type 0, a read) is always allowed;
    /// an editor's write passes.
    #[tokio::test]
    async fn handle_sync_gates_writes_by_permission() {
        let state = test_server_state_with(TenancyConfig::default(), true).await;
        let ws = WorkspaceId::single_tenant();
        // Doc owned by owner-1, shared with viewer-2 (view) and editor-3 (edit).
        // Shares go through update_document_shares (the share API) — that's what
        // populates metadata.shared_with that the permission check reads.
        state
            .doc_store
            .save_document(
                &ws,
                serde_json::json!({
                    "id": "doc1", "name": "Doc", "ownerId": "owner-1",
                    "pageOrder": ["p1"], "pages": {}, "createdAt": 1u64, "modifiedAt": 1u64,
                }),
            )
            .expect("save");
        state
            .doc_store
            .update_document_shares(
                &ws,
                &DocId::from_http_path("doc1".to_string()).unwrap(),
                &[
                    crate::server::protocol::ShareEntry {
                        user_id: "viewer-2".into(),
                        user_name: "V".into(),
                        permission: "view".into(),
                    },
                    crate::server::protocol::ShareEntry {
                        user_id: "editor-3".into(),
                        user_name: "E".into(),
                        permission: "edit".into(),
                    },
                ],
            )
            .expect("share");

        // Helper: register a joined client and return its id + receiver.
        async fn join(state: &Arc<ServerState>, uid: &str) -> (u64, mpsc::Receiver<Vec<u8>>) {
            let (tx, rx) = mpsc::channel(8);
            let client_id = state.next_client_id();
            let mut clients = state.clients.write().await;
            clients.insert(
                client_id,
                ClientState {
                    id: client_id,
                    user_id: Some(uid.to_string()),
                    username: None,
                    role: Some(WorkspaceRole::Member),
                    current_doc_id: Some(DocId::from_http_path("doc1".to_string()).unwrap()),
                    current_workspace_id: WorkspaceId::single_tenant(),
                    authenticated: true,
                    jti: None,
                    token_exp: None,
                    tx,
                    reassembly: chunk::ChunkReassembler::default(),
                },
            );
            (client_id, rx)
        }

        // A write-bearing Yjs frame (sub-type 2 = Update) — dummy bytes; the gate
        // runs on data[1] BEFORE any decode, so validity doesn't matter here.
        let write_frame = vec![MESSAGE_SYNC, 2u8, 0u8, 0u8];
        // A SyncStep1 read frame (sub-type 0).
        let read_frame = vec![MESSAGE_SYNC, 0u8, 0u8];

        let is_edit_forbidden = |frame: &[u8]| -> bool {
            decode_message_type(frame) == Some(MESSAGE_ERROR)
                && decode_payload::<ErrorResponse>(frame)
                    .map(|e| e.error.starts_with("ERR_EDIT_FORBIDDEN"))
                    .unwrap_or(false)
        };

        // Viewer write → dropped with ERR_EDIT_FORBIDDEN.
        let (viewer, mut vrx) = join(&state, "viewer-2").await;
        handle_sync(viewer, &write_frame, &state).await;
        let got = vrx.try_recv().expect("viewer write should get an error frame");
        assert!(is_edit_forbidden(&got), "expected ERR_EDIT_FORBIDDEN, got {got:?}");

        // Viewer SyncStep1 (read) → allowed (no error frame).
        handle_sync(viewer, &read_frame, &state).await;
        assert!(
            vrx.try_recv().map(|f| !is_edit_forbidden(&f)).unwrap_or(true),
            "a viewer's SyncStep1 must not be edit-forbidden",
        );

        // Editor write → passes the gate (no ERR_EDIT_FORBIDDEN).
        let (editor, mut erx) = join(&state, "editor-3").await;
        handle_sync(editor, &write_frame, &state).await;
        assert!(
            erx.try_recv().map(|f| !is_edit_forbidden(&f)).unwrap_or(true),
            "an editor's write must not be edit-forbidden",
        );
    }

    /// A document owned by `owner-1` with private-document enforcement on,
    /// shared with `reader-2` to view, and `reader-2` signed in to its
    /// workspace, joined to nothing yet.
    async fn shared_with_a_reader() -> (Arc<ServerState>, DocId, u64, mpsc::Receiver<Vec<u8>>) {
        let state = test_server_state_with(TenancyConfig::default(), true).await;
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("shared-doc".to_string()).unwrap();
        state
            .doc_store
            .save_document(
                &ws,
                serde_json::json!({
                    "id": "shared-doc", "name": "Shared", "ownerId": "owner-1",
                    "pageOrder": ["p1"], "pages": {}, "createdAt": 1u64, "modifiedAt": 1u64,
                }),
            )
            .expect("save");
        let view = crate::server::protocol::ShareEntry {
            user_id: "reader-2".into(),
            user_name: "Reader".into(),
            permission: "view".into(),
        };
        state.doc_store.update_document_shares(&ws, &doc_id, &[view]).expect("share");
        let (tx, rx) = mpsc::channel(16);
        let client_id = state.next_client_id();
        state.clients.write().await.insert(
            client_id,
            ClientState {
                id: client_id,
                user_id: Some("reader-2".to_string()),
                username: None,
                role: Some(WorkspaceRole::Member),
                current_doc_id: None,
                current_workspace_id: ws,
                authenticated: true,
                jti: None,
                token_exp: None,
                tx,
                reassembly: chunk::ChunkReassembler::default(),
            },
        );
        (state, doc_id, client_id, rx)
    }

    fn is_view_forbidden(frame: &[u8]) -> bool {
        decode_message_type(frame) == Some(MESSAGE_ERROR)
            && decode_payload::<ErrorResponse>(frame).is_ok_and(|e| e.error.starts_with("ERR_VIEW_FORBIDDEN"))
    }

    /// A state request is answered with up to the whole document, so it is
    /// refused to a connection that may no longer read it, however its access
    /// went: here by a change no re-check of the document's readers followed.
    /// The connection is told, as a refused join is, and leaves the document,
    /// whose Y.Doc goes once nobody is left on it.
    #[tokio::test]
    async fn a_state_request_is_refused_once_read_access_is_gone() {
        let (state, doc_id, client_id, mut rx) = shared_with_a_reader().await;
        let ws = WorkspaceId::single_tenant();
        let join = encode_message(MESSAGE_JOIN_DOC, &JoinDocRequest { doc_id: doc_id.clone() }).unwrap();
        handle_join_doc(client_id, &join, &state).await;
        let asked = rx.try_recv().expect("the relay's state request");
        assert_eq!((asked[0], asked[1]), (MESSAGE_SYNC, 0), "joined");
        assert!(state.sync_registry().get(&ws, &doc_id).is_some());

        state.doc_store.update_document_shares(&ws, &doc_id, &[]).expect("unshare");

        handle_sync(client_id, &[MESSAGE_SYNC, 0, 1, 0], &state).await;
        let answer = rx.try_recv().expect("an answer");
        assert!(is_view_forbidden(&answer), "refused, not answered: {answer:?}");
        assert!(rx.try_recv().is_err(), "and nothing else");
        let joined_to = state.clients.read().await.get(&client_id).and_then(|c| c.current_doc_id.clone());
        assert_eq!(joined_to, None, "it left the document");
        assert!(state.sync_registry().get(&ws, &doc_id).is_none(), "nobody is left on the document");
    }

    /// The re-check takes a connection off a document only when the document's
    /// permissions refuse it. A document deleted meanwhile (one being purged
    /// or shared as it goes) is the delete path's to answer: its connections
    /// stay joined, and a write is told ERR_DELETED, on which the editor puts
    /// its copy away. Taken off, the connection would hear nothing more.
    #[tokio::test]
    async fn a_recheck_leaves_a_deleted_documents_connections_to_the_delete_path() {
        let (state, doc_id, client_id, mut rx) = shared_with_a_reader().await;
        let ws = WorkspaceId::single_tenant();
        let join = encode_message(MESSAGE_JOIN_DOC, &JoinDocRequest { doc_id: doc_id.clone() }).unwrap();
        handle_join_doc(client_id, &join, &state).await;
        rx.try_recv().expect("the relay's state request");

        assert_eq!(state.doc_store.delete_document(&ws, &doc_id), Ok(true));
        state.recheck_readers(&ws, &doc_id).await;
        assert!(rx.try_recv().is_err(), "the re-check tells it nothing");

        handle_sync(client_id, &[MESSAGE_SYNC, 2, 2, 0, 0], &state).await;
        let answer = rx.try_recv().expect("an answer to the write");
        let err: ErrorResponse = decode_payload(&answer).expect("an error frame");
        assert_eq!(err.error, "ERR_DELETED");
    }

    /// A join's read check is made with the join, under the client map's lock,
    /// so a change of access stored while the join waits for that lock is
    /// seen. Made before it, the join went ahead on the access it had, after
    /// the change's own re-check of the document's readers had found nobody.
    #[tokio::test]
    async fn a_join_sees_a_change_of_access_made_while_it_waits() {
        let (state, doc_id, client_id, mut rx) = shared_with_a_reader().await;
        let ws = WorkspaceId::single_tenant();

        // Held, the client map keeps the join waiting where it joins. The
        // test runs on one thread, so the join goes from the point it tells
        // of to waiting for the map before this test goes on.
        let held = state.clients.read().await;
        let join = tokio::spawn({
            let state = state.clone();
            let frame = encode_message(MESSAGE_JOIN_DOC, &JoinDocRequest { doc_id: doc_id.clone() }).unwrap();
            async move { handle_join_doc(client_id, &frame, &state).await }
        });
        state.join_takes_clients.notified().await;
        state.doc_store.update_document_shares(&ws, &doc_id, &[]).expect("unshare");
        drop(held);
        join.await.expect("join");

        let joined_to = state.clients.read().await.get(&client_id).and_then(|c| c.current_doc_id.clone());
        assert_eq!(joined_to, None, "the join must see the share go");
        assert!(is_view_forbidden(&rx.try_recv().expect("an answer")), "and say so");
    }

    /// Phase 21.3: per-workspace connection cap is enforced atomically
    /// — the Nth + 1 register call fails. Release decrements so a
    /// closed connection makes room for a new one.
    #[tokio::test]
    async fn workspace_connections_respect_the_connection_limit() {
        let state = test_server_state(TenancyConfig::default()).await;
        let ws = WorkspaceId::single_tenant();
        let limits = EffectiveLimits { connection_limit: Some(2), ..EffectiveLimits::default() };
        // Cap applies to the total regardless of editor/viewer mix.
        assert!(state.try_register_workspace_connection(&ws, Some("ana"), limits).await.is_ok());
        assert!(state.try_register_workspace_connection(&ws, None, limits).await.is_ok());
        assert_eq!(
            state.try_register_workspace_connection(&ws, Some("ana"), limits).await,
            Err(WorkspaceLimitError::CapExceeded)
        );
        state.release_workspace_connection(&ws, None).await;
        assert!(state.try_register_workspace_connection(&ws, Some("ana"), limits).await.is_ok());
    }

    /// Checking a limit and taking a place are one step: of two connections
    /// after the last place, one gets it, on either limit.
    #[tokio::test]
    async fn two_connections_never_share_the_last_place() {
        let one_place = [
            EffectiveLimits { connection_limit: Some(1), ..EffectiveLimits::default() },
            EffectiveLimits { editor_limit: Some(1), ..EffectiveLimits::default() },
        ];
        for limits in one_place {
            let state = test_server_state(TenancyConfig::default()).await;
            let ws = WorkspaceId::single_tenant();

            // Held, the counts keep both waiting until both have asked. A check
            // under a lock of its own would then pass for both.
            let held = state.workspace_connections.write().await;
            let both: Vec<_> = ["ana", "ben"]
                .into_iter()
                .map(|user| {
                    let (state, ws) = (state.clone(), ws.clone());
                    tokio::spawn(async move { state.try_register_workspace_connection(&ws, Some(user), limits).await })
                })
                .collect();
            for _ in 0..10 {
                tokio::task::yield_now().await;
            }
            drop(held);

            let mut let_in = 0;
            for registered in both {
                let_in += u32::from(registered.await.expect("registers").is_ok());
            }
            assert_eq!(let_in, 1, "{limits:?}");
        }
    }

    /// The editor/viewer split is tracked independently and balances on
    /// release; viewers don't count toward the editor metering signal.
    #[tokio::test]
    async fn editor_viewer_counts_split_and_balance() {
        let state = test_server_state(TenancyConfig::default()).await;
        let limits = EffectiveLimits { connection_limit: Some(10), ..EffectiveLimits::default() };
        let alpha = WorkspaceId::from_configured("alpha").unwrap();
        let beta = WorkspaceId::from_configured("beta").unwrap();

        state.try_register_workspace_connection(&alpha, Some("ana"), limits).await.unwrap();
        state.try_register_workspace_connection(&alpha, Some("ben"), limits).await.unwrap();
        state.try_register_workspace_connection(&alpha, None, limits).await.unwrap();
        state.try_register_workspace_connection(&beta, None, limits).await.unwrap();

        assert_eq!(state.active_editor_count().await, 2);
        assert_eq!(state.active_viewer_count().await, 2);

        // Releasing a viewer leaves the editor count untouched.
        state.release_workspace_connection(&alpha, None).await;
        assert_eq!(state.active_editor_count().await, 2);
        assert_eq!(state.active_viewer_count().await, 1);

        state.release_workspace_connection(&alpha, Some("ana")).await;
        assert_eq!(state.active_editor_count().await, 1);
    }

    /// JP-81: the concurrent-editor cap refuses the Nth + 1 *editor* while
    /// viewers stay uncapped; releasing an editor frees a slot.
    #[tokio::test]
    async fn editor_cap_rejects_extra_editors_but_not_viewers() {
        let state = test_server_state(TenancyConfig::default()).await;
        let ws = WorkspaceId::single_tenant();
        let limits = EffectiveLimits {
            editor_limit: Some(2),
            connection_limit: Some(100),
            ..EffectiveLimits::default()
        };

        assert!(state.try_register_workspace_connection(&ws, Some("ana"), limits).await.is_ok());
        assert!(state.try_register_workspace_connection(&ws, Some("ben"), limits).await.is_ok());
        assert_eq!(
            state.try_register_workspace_connection(&ws, Some("cy"), limits).await,
            Err(WorkspaceLimitError::EditorCapExceeded)
        );
        // Viewers are never refused on the editor axis.
        assert!(state.try_register_workspace_connection(&ws, None, limits).await.is_ok());
        assert!(state.try_register_workspace_connection(&ws, None, limits).await.is_ok());
        // Releasing an editor makes room for one more.
        state.release_workspace_connection(&ws, Some("ana")).await;
        assert!(state.try_register_workspace_connection(&ws, Some("cy"), limits).await.is_ok());
    }

    /// The editor limit counts people. Whoever is editing can open more tabs
    /// and devices when it's reached, up to the connection limit, and leaves
    /// their place with the last of them.
    #[tokio::test]
    async fn editor_limit_counts_people_and_not_their_tabs() {
        let state = test_server_state(TenancyConfig::default()).await;
        let ws = WorkspaceId::single_tenant();
        let limits = EffectiveLimits {
            editor_limit: Some(2),
            connection_limit: Some(6),
            ..EffectiveLimits::default()
        };
        let full = Err(WorkspaceLimitError::EditorCapExceeded);
        for user in ["ana", "ben", "ana", "ben", "ana"] {
            state.try_register_workspace_connection(&ws, Some(user), limits).await.unwrap();
        }
        assert_eq!(state.try_register_workspace_connection(&ws, Some("cy"), limits).await, full);
        assert_eq!(
            state.workspace_conn_for(&ws).await,
            WorkspaceConnCounts { people_editing: 2, editors: 5, viewers: 0 }
        );

        // Ben closes one of his two, and is still editing.
        state.release_workspace_connection(&ws, Some("ben")).await;
        assert_eq!(state.try_register_workspace_connection(&ws, Some("cy"), limits).await, full);
        // With the other gone, there's room.
        state.release_workspace_connection(&ws, Some("ben")).await;
        state.try_register_workspace_connection(&ws, Some("cy"), limits).await.unwrap();

        // Every tab counts towards the connection limit, whoever's it is.
        for _ in 0..2 {
            state.try_register_workspace_connection(&ws, Some("ana"), limits).await.unwrap();
        }
        assert_eq!(
            state.try_register_workspace_connection(&ws, Some("ana"), limits).await,
            Err(WorkspaceLimitError::CapExceeded)
        );
    }

    /// `None` is no limit, for editors and for the total alike.
    #[tokio::test]
    async fn no_limit_lets_everyone_in() {
        let state = test_server_state(TenancyConfig::default()).await;
        let ws = WorkspaceId::single_tenant();
        for user in 0..30 {
            state.try_register_workspace_connection(&ws, Some(&format!("user-{user}")), EffectiveLimits::default()).await.unwrap();
        }
        assert_eq!(state.active_editor_count().await, 30);
    }

    /// JP-81: effective limits prefer the JWT claim, fall back to config, and
    /// normalise `0` → `None` (unlimited) from either source.
    #[tokio::test]
    async fn resolve_limits_claim_overrides_config_and_zero_is_unlimited() {
        let limits = LimitsConfig {
            storage_quota_bytes: 1000,
            max_editors_per_workspace: 5,
            max_ws_connections_per_workspace: 30,
            ..LimitsConfig::default()
        };
        let state = test_server_state(TenancyConfig {
            limits,
            ..TenancyConfig::default()
        })
        .await;

        // Claim absent → config fallback.
        let eff = state.resolve_limits(ClaimLimits::default());
        assert_eq!(eff.quota_bytes, Some(1000));
        assert_eq!(eff.editor_limit, Some(5));
        assert_eq!(eff.connection_limit, Some(30));

        // Claim present → overrides config.
        let eff = state.resolve_limits(ClaimLimits {
            quota_bytes: Some(2048),
            editor_limit: Some(3),
            connection_limit: Some(80),
            max_doc_bytes: Some(4096),
        });
        assert_eq!(eff.quota_bytes, Some(2048));
        assert_eq!(eff.editor_limit, Some(3));
        assert_eq!(eff.connection_limit, Some(80));
        // Downwards too.
        let lower = ClaimLimits { connection_limit: Some(10), ..ClaimLimits::default() };
        assert_eq!(state.resolve_limits(lower).connection_limit, Some(10));

        // Claim 0 → unlimited (overrides a non-zero config).
        let eff = state.resolve_limits(ClaimLimits {
            quota_bytes: Some(0),
            editor_limit: Some(0),
            connection_limit: Some(0),
            max_doc_bytes: Some(0),
        });
        assert_eq!(eff.quota_bytes, None);
        assert_eq!(eff.editor_limit, None);
        assert_eq!(eff.connection_limit, None);

        // Config 0 + claim absent → unlimited. Storage and editors are 0 by default.
        let state2 = test_server_state(TenancyConfig {
            limits: LimitsConfig { max_ws_connections_per_workspace: 0, ..LimitsConfig::default() },
            ..TenancyConfig::default()
        })
        .await;
        let eff = state2.resolve_limits(ClaimLimits::default());
        assert_eq!(eff.quota_bytes, None);
        assert_eq!(eff.editor_limit, None);
        assert_eq!(eff.connection_limit, None);
    }

    /// Editors can always reach the editor limit: wherever the two limits come
    /// from, the connection limit is at least that.
    #[tokio::test]
    async fn the_connection_limit_is_never_below_the_editor_limit() {
        for (what, claim, config, expected) in [
            // (editors, connections), `0` in the configuration being no limit.
            ("both claimed", (Some(40), Some(10)), (0, 25), Some(40)),
            ("editors claimed, connections configured", (Some(40), None), (0, 25), Some(40)),
            ("editors configured, connections claimed", (None, Some(10)), (20, 25), Some(20)),
            ("both configured", (None, None), (40, 25), Some(40)),
            ("connections already higher", (Some(40), Some(50)), (0, 25), Some(50)),
            ("no editor limit to raise it to", (Some(0), Some(10)), (20, 25), Some(10)),
            ("no connection limit to raise", (Some(40), Some(0)), (0, 25), None),
        ] {
            let state = test_server_state(TenancyConfig {
                limits: LimitsConfig {
                    max_editors_per_workspace: config.0,
                    max_ws_connections_per_workspace: config.1,
                    ..LimitsConfig::default()
                },
                ..TenancyConfig::default()
            })
            .await;
            let claim = ClaimLimits { editor_limit: claim.0, connection_limit: claim.1, ..ClaimLimits::default() };
            assert_eq!(state.resolve_limits(claim).connection_limit, expected, "{what}");
        }
    }

    /// One canvas page holding one shape, `s{gen}`, with `gen` in the
    /// settings: what tells one document under an id from another.
    fn generation_body(id: &str, gen: u64) -> serde_json::Value {
        let shape = format!("s{gen}");
        serde_json::json!({
            "id": id, "name": "D", "pageOrder": ["p1"], "activePageId": "p1", "settings": { "gen": gen },
            "pages": { "p1": { "id": "p1", "shapes": { shape.clone(): shape_json(&shape) }, "shapeOrder": [shape] } }
        })
    }

    /// Alice's save; a restore when `restore` is set.
    fn alices(restore: bool) -> crate::server::documents::ClientSave<'static> {
        crate::server::documents::ClientSave { caller: "alice", role: crate::auth::WorkspaceRole::Member, enforce: true, restore }
    }

    /// The shapes on page p1 of `body`.
    fn page_shapes(body: &serde_json::Value) -> Vec<String> {
        body["pages"]["p1"]["shapes"].as_object().map(|m| m.keys().cloned().collect()).unwrap_or_default()
    }

    /// The shapes a client opening the document now gets on page p1: the
    /// stored body with the live state flattened into it.
    fn opened_shapes(state: &ServerState, ws: &WorkspaceId, doc_id: &DocId) -> Vec<String> {
        let handle = state.open_doc(ws, doc_id).unwrap();
        let mut body = state.doc_store().get_document(ws, doc_id).unwrap();
        assert!(handle.flatten_into(&mut body));
        page_shapes(&body)
    }

    /// A directory where the workspace's index goes, so writing it fails;
    /// removed by the returned closure.
    fn block_index(state: &ServerState, ws: &WorkspaceId) -> impl FnOnce() {
        let index = state.doc_store().documents_dir().join("workspaces").join(ws.as_str()).join("index.json");
        std::fs::remove_file(&index).unwrap();
        std::fs::create_dir_all(index.join("blocker")).unwrap();
        move || std::fs::remove_dir_all(&index).unwrap()
    }

    /// A delete closes the document's live state as it deletes it, whoever
    /// deletes it, and also when it fails once the body is removed (here the
    /// index can't be written).
    #[test]
    fn a_delete_closes_the_live_document_even_when_it_fails_part_way() {
        let state = test_server_state_sidecars(true);
        let ws = WorkspaceId::single_tenant();
        let store = state.doc_store();
        for (id, fails) in [("doc-deleted", false), ("doc-failed", true)] {
            let doc_id = DocId::from_http_path(id.to_string()).unwrap();
            store.save_client_document(&ws, generation_body(id, 1), None, None, alices(false)).unwrap();
            state.open_doc(&ws, &doc_id).unwrap();
            let unblock = fails.then(|| block_index(&state, &ws));
            let deleted = store.delete_document(&ws, &doc_id);
            if let Some(unblock) = unblock {
                unblock();
            }
            assert_eq!(deleted.is_err(), fails, "{id}: {deleted:?}");
            assert!(store.is_deleted(&ws, &doc_id), "{id}: deleted");
            assert!(state.sync_registry().get(&ws, &doc_id).is_none(), "{id}: its live state is closed");
        }
    }

    /// A sweep lists the open documents' handles, then snapshots each. One it
    /// holds across its document's delete and a restore over the id is no
    /// longer the document's live state, and writes nothing: not the stored
    /// body, nor a sidecar a later opening would read, nor a version. Its
    /// page was emptied, so its snapshot would also have kept the restored
    /// body as a version (the empty-page guard's).
    #[test]
    fn a_handle_held_across_a_delete_and_a_restore_writes_nothing() {
        let state = test_server_state_sidecars(true);
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("doc-held".to_string()).unwrap();
        let store = state.doc_store();
        store.save_client_document(&ws, generation_body("doc-held", 1), None, None, alices(false)).unwrap();
        let deleted_ones = state.open_doc(&ws, &doc_id).unwrap();
        deleted_ones.clear_shapes("p1");
        deleted_ones.mark_dirty();
        let held = state.sync_registry().entries();

        assert!(store.delete_document(&ws, &doc_id).unwrap());
        let restored = store.save_client_document(&ws, generation_body("doc-held", 2), None, None, alices(true));
        assert!(matches!(restored, Ok(crate::server::documents::SaveOutcome::Created { .. })), "{restored:?}");
        for ((ws, doc_id), handle) in &held {
            state.snapshot_doc_inner(ws, doc_id, handle, ProseBaseline::Sidecar, true);
        }

        assert_eq!(page_shapes(&store.get_document(&ws, &doc_id).unwrap()), ["s2"], "the restored body stays");
        assert!(store.list_recovery_points(&ws, &doc_id).is_empty(), "no version is kept");
        assert_eq!(opened_shapes(&state, &ws, &doc_id), ["s2"], "it opens from its own body");
    }

    /// A sidecar left under a deleted document's id (a snapshot's write that
    /// raced the delete, in an older build) isn't a document restored over
    /// the id: the restore removes it, and the document opens from its body.
    #[test]
    fn a_document_restored_over_a_leftover_sidecar_opens_from_its_own_body() {
        let state = test_server_state_sidecars(true);
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("doc-left".to_string()).unwrap();
        let store = state.doc_store();
        store.save_client_document(&ws, generation_body("doc-left", 1), None, None, alices(false)).unwrap();
        let deleted_ones = state.open_doc(&ws, &doc_id).unwrap();
        deleted_ones.mark_dirty();
        state.snapshot_doc(&ws, &doc_id, &deleted_ones);
        let sidecar = store.load_ydoc_binary(&ws, &doc_id).expect("a sidecar");
        // Its session ends, and it's deleted; the racing write puts its
        // sidecar back.
        state.sync_registry().evict(&ws, &doc_id);
        assert!(store.delete_document(&ws, &doc_id).unwrap());
        store.persist_ydoc_binary(&ws, &doc_id, &sidecar).unwrap();

        let restored = store.save_client_document(&ws, generation_body("doc-left", 2), None, None, alices(true));
        assert!(matches!(restored, Ok(crate::server::documents::SaveOutcome::Created { .. })), "{restored:?}");
        assert_eq!(opened_shapes(&state, &ws, &doc_id), ["s2"]);
    }

    /// A delete and a restore over the id landing inside a snapshot, once it
    /// has checked its handle: after the sidecar's write, the snapshot
    /// doesn't write the body; before it, it writes neither. Each write
    /// checks, holding the document's save lock, that its handle is still
    /// the document's live state.
    #[test]
    fn a_delete_and_a_restore_inside_a_snapshot_keep_its_writes_out() {
        for at in ["after-sidecar-write", "before-sidecar-write"] {
            let state = test_server_state_sidecars(true);
            let ws = WorkspaceId::single_tenant();
            let doc_id = DocId::from_http_path("doc-raced".to_string()).unwrap();
            let store = state.doc_store();
            store.save_client_document(&ws, generation_body("doc-raced", 1), None, None, alices(false)).unwrap();
            let deleted_ones = state.open_doc(&ws, &doc_id).unwrap();
            deleted_ones.mark_dirty();
            let (meanwhile, ws2, id2, point) = (state.clone(), ws.clone(), doc_id.clone(), at);
            *state.window_hook.lock().unwrap() = Some(Arc::new(move |now: &str, _: &DocHandle| {
                if now == point {
                    let store = meanwhile.doc_store();
                    assert!(store.delete_document(&ws2, &id2).unwrap());
                    store.save_client_document(&ws2, generation_body("doc-raced", 2), None, None, alices(true)).unwrap();
                }
            }));
            state.snapshot_doc(&ws, &doc_id, &deleted_ones);
            *state.window_hook.lock().unwrap() = None;

            assert_eq!(page_shapes(&store.get_document(&ws, &doc_id).unwrap()), ["s2"], "{at}: the restored body stays");
            assert_eq!(opened_shapes(&state, &ws, &doc_id), ["s2"], "{at}: it opens from its own body");
        }
    }

    /// A restore keeps a client's edits made since its version by writing the
    /// live state's sidecar. From a handle that is no longer the document's
    /// live state (its document deleted, and restored over the id, since),
    /// nothing is written.
    #[test]
    fn keeping_edits_from_a_handle_no_longer_live_writes_nothing() {
        let state = test_server_state_sidecars(true);
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("doc-kept".to_string()).unwrap();
        let store = state.doc_store();
        store.save_client_document(&ws, generation_body("doc-kept", 1), None, None, alices(false)).unwrap();
        let deleted_ones = state.open_doc(&ws, &doc_id).unwrap();
        assert!(store.delete_document(&ws, &doc_id).unwrap());
        store.save_client_document(&ws, generation_body("doc-kept", 2), None, None, alices(true)).unwrap();

        state.keep_edits_since(&ws, &doc_id, &deleted_ones, &yrs::StateVector::default(), 1);
        assert!(store.load_ydoc_binary(&ws, &doc_id).is_none(), "no sidecar is written");
        assert!(store.list_recovery_points(&ws, &doc_id).is_empty(), "nor a version");
        assert_eq!(opened_shapes(&state, &ws, &doc_id), ["s2"]);
    }

    /// The shapes stored on page p1 once `close` has flushed and closed a
    /// document that an edit lands on just after the flush (a client joining
    /// meanwhile, an agent's tool writing to it), and whether it is closed.
    async fn stored_after_a_late_edit(close: impl AsyncFnOnce(&ServerState, &WorkspaceId, &DocId)) -> (Vec<String>, bool) {
        let state = test_server_state_sidecars(true);
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("doc-closing".to_string()).unwrap();
        state.doc_store().save_client_document(&ws, generation_body("doc-closing", 1), None, None, alices(false)).unwrap();
        let handle = state.open_doc(&ws, &doc_id).unwrap();
        handle.insert_shapes("p1", &[("early".to_string(), shape_json("early"))]).unwrap();
        handle.mark_dirty();
        let edited = Arc::new(AtomicBool::new(false));
        let once = edited.clone();
        *state.window_hook.lock().unwrap() = Some(Arc::new(move |at: &str, h: &DocHandle| {
            if at == "snapshot-let-go" && !once.swap(true, Ordering::SeqCst) {
                h.insert_shapes("p1", &[("late".to_string(), shape_json("late"))]).unwrap();
                h.mark_dirty();
            }
        }));
        close(&state, &ws, &doc_id).await;
        *state.window_hook.lock().unwrap() = None;
        assert!(edited.load(Ordering::SeqCst), "the edit landed after the flush");
        let mut stored = page_shapes(&state.doc_store().get_document(&ws, &doc_id).unwrap());
        stored.sort();
        (stored, state.sync_registry().get(&ws, &doc_id).is_none())
    }

    /// A document is closed once its last client leaves only when it is
    /// unchanged since its last written snapshot: an edit landing between the
    /// flush and the close is flushed with another round, then it closes.
    /// The same for the close a restore makes of a document nobody had open.
    #[tokio::test]
    async fn an_edit_between_a_flush_and_the_close_is_saved() {
        let left = stored_after_a_late_edit(async |state: &ServerState, ws: &WorkspaceId, doc_id: &DocId| {
            state.evict_doc_if_unused(ws, doc_id).await
        })
        .await;
        assert_eq!(left, (vec!["early".to_string(), "late".to_string(), "s1".to_string()], true), "a leave");
        let restored = stored_after_a_late_edit(async |state: &ServerState, ws: &WorkspaceId, doc_id: &DocId| {
            state.evict_restored_if_unused(ws, doc_id).await
        })
        .await;
        assert_eq!(restored, (vec!["early".to_string(), "late".to_string(), "s1".to_string()], true), "a restore's");
    }

    /// A sweep's snapshot under way when a leave decides to close the
    /// document (one that took the dirty flag of an edit landing just after
    /// the leave's flush) is waited for: the close is decided holding the
    /// handle's snapshot lock, so the edit is written before it closes.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_close_waits_for_a_sweeps_snapshot_under_way() {
        let state = test_server_state_sidecars(true);
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("doc-swept".to_string()).unwrap();
        state.doc_store().save_client_document(&ws, generation_body("doc-swept", 1), None, None, alices(false)).unwrap();
        let handle = state.open_doc(&ws, &doc_id).unwrap();
        handle.mark_dirty();
        let (taken_tx, taken_rx) = std::sync::mpsc::channel::<()>();
        let taken_rx = std::sync::Mutex::new(taken_rx);
        let sweep = Arc::new(std::sync::Mutex::new(None));
        let (sweeper, swept, once) = (state.clone(), sweep.clone(), Arc::new(AtomicBool::new(false)));
        let live = handle.clone();
        *state.window_hook.lock().unwrap() = Some(Arc::new(move |at: &str, _: &DocHandle| {
            let sweeping = std::thread::current().name() == Some("sweep");
            if sweeping && at == "after-take-dirty" {
                let _ = taken_tx.send(());
                // A long write: the close comes meanwhile.
                std::thread::sleep(std::time::Duration::from_millis(300));
            } else if !sweeping && at == "snapshot-let-go" && !once.swap(true, Ordering::SeqCst) {
                // The leave's flush is done. An edit lands, and a sweep takes it.
                live.insert_shapes("p1", &[("late".to_string(), shape_json("late"))]).unwrap();
                live.mark_dirty();
                let sweeper = sweeper.clone();
                let thread = std::thread::Builder::new()
                    .name("sweep".to_string())
                    .spawn(move || sweeper.sweep_snapshots(SWEEP_TICK))
                    .unwrap();
                *swept.lock().unwrap() = Some(thread);
                taken_rx.lock().unwrap().recv_timeout(std::time::Duration::from_secs(5)).expect("the sweep took the edit");
            }
        }));
        state.evict_doc_if_unused(&ws, &doc_id).await;
        sweep.lock().unwrap().take().expect("a sweep ran").join().unwrap();
        *state.window_hook.lock().unwrap() = None;

        assert!(state.sync_registry().get(&ws, &doc_id).is_none(), "the document is closed");
        let mut stored = page_shapes(&state.doc_store().get_document(&ws, &doc_id).unwrap());
        stored.sort();
        assert_eq!(stored, ["late", "s1"], "with the edit the sweep took");
    }

    /// A client's record, joined to `doc_id` (or to none) as a join leaves
    /// it; with the receiving end of its queue.
    fn client_record(state: &ServerState, ws: &WorkspaceId, doc_id: Option<&DocId>) -> (u64, ClientState, mpsc::Receiver<Vec<u8>>) {
        let (tx, rx) = mpsc::channel(16);
        let id = state.next_client_id();
        let client = ClientState {
            id,
            user_id: Some("user-1".to_string()),
            username: None,
            role: Some(WorkspaceRole::Member),
            current_doc_id: doc_id.cloned(),
            current_workspace_id: ws.clone(),
            authenticated: true,
            jti: None,
            token_exp: None,
            tx,
            reassembly: chunk::ChunkReassembler::default(),
        };
        (id, client, rx)
    }

    /// [`client_record`], in the client map.
    async fn client_joined_to(state: &ServerState, ws: &WorkspaceId, doc_id: Option<&DocId>) -> (u64, mpsc::Receiver<Vec<u8>>) {
        let (id, client, rx) = client_record(state, ws, doc_id);
        state.clients.write().await.insert(id, client);
        (id, rx)
    }

    /// An open document that an edit lands on after each of its first `edits`
    /// flushes, and the hook making them; the edits stop once `edits` is 0.
    fn edited_after_each_flush(state: &Arc<ServerState>, id: &str, edits: usize) -> (WorkspaceId, DocId, Arc<AtomicU64>) {
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path(id.to_string()).unwrap();
        state.doc_store().save_client_document(&ws, generation_body(id, 1), None, None, alices(false)).unwrap();
        let handle = state.open_doc(&ws, &doc_id).unwrap();
        handle.insert_shapes("p1", &[("e0".to_string(), shape_json("e0"))]).unwrap();
        handle.mark_dirty();
        let left = Arc::new(AtomicU64::new(edits as u64));
        let (to_make, made) = (left.clone(), Arc::new(AtomicU64::new(0)));
        *state.window_hook.lock().unwrap() = Some(Arc::new(move |at: &str, h: &DocHandle| {
            if at == "snapshot-let-go" && to_make.load(Ordering::SeqCst) > 0 {
                to_make.fetch_sub(1, Ordering::SeqCst);
                let shape = format!("e{}", made.fetch_add(1, Ordering::SeqCst) + 1);
                h.insert_shapes("p1", &[(shape.clone(), shape_json(&shape))]).unwrap();
                h.mark_dirty();
            }
        }));
        (ws, doc_id, left)
    }

    /// A leave that flushes its document more than once (edits landing after
    /// its first two flushes) keeps one version, of the state it closes.
    #[tokio::test]
    async fn a_leave_keeps_one_version_of_the_state_it_closes() {
        let state = test_server_state_sidecars(true);
        let (ws, doc_id, _) = edited_after_each_flush(&state, "doc-left", 2);
        state.evict_doc_if_unused(&ws, &doc_id).await;
        *state.window_hook.lock().unwrap() = None;

        assert!(state.sync_registry().get(&ws, &doc_id).is_none(), "closed");
        let versions = state.doc_store().list_recovery_points(&ws, &doc_id);
        assert_eq!(versions.len(), 1, "one version: {versions:?}");
        let mut stored = page_shapes(&state.doc_store().get_document(&ws, &doc_id).unwrap());
        stored.sort();
        assert_eq!(stored, ["e0", "e1", "e2", "s1"]);
    }

    /// A document a close left open, still changing after its flushes, is
    /// closed by the next sweep once nothing is left unsaved and no client
    /// uses it. The leave kept one version of it as it left it open.
    #[tokio::test]
    async fn a_document_a_close_left_open_is_closed_by_the_next_sweep() {
        let state = test_server_state_sidecars(true);
        let (ws, doc_id, left) = edited_after_each_flush(&state, "doc-busy", usize::MAX);
        state.evict_doc_if_unused(&ws, &doc_id).await;
        assert!(state.sync_registry().get(&ws, &doc_id).is_some(), "left open while it kept changing");

        left.store(0, Ordering::SeqCst);
        state.sweep_snapshots(SWEEP_TICK);
        *state.window_hook.lock().unwrap() = None;
        assert!(state.sync_registry().get(&ws, &doc_id).is_none(), "the sweep closed it");
        let stored = page_shapes(&state.doc_store().get_document(&ws, &doc_id).unwrap());
        assert_eq!(stored.len(), 2 + CLOSE_FLUSHES, "with every edit saved: {stored:?}");
        assert_eq!(state.doc_store().list_recovery_points(&ws, &doc_id).len(), 1, "and one version, the leave's");
    }

    /// A leave keeps its version when another close closes the document
    /// after the leave's flush (a sweep's, which keeps none).
    #[tokio::test]
    async fn a_leave_keeps_its_version_when_another_close_closes_the_document_first() {
        let state = test_server_state_sidecars(true);
        let (ws, doc_id, _) = edited_after_each_flush(&state, "doc-shut", 0);
        let (closing, shut_ws, shut_doc) = (Arc::downgrade(&state), ws.clone(), doc_id.clone());
        *state.window_hook.lock().unwrap() = Some(Arc::new(move |at: &str, _: &DocHandle| {
            if let (true, Some(state)) = (at == "snapshot-let-go", closing.upgrade()) {
                state.sync_registry().evict(&shut_ws, &shut_doc);
            }
        }));
        state.evict_doc_if_unused(&ws, &doc_id).await;
        *state.window_hook.lock().unwrap() = None;

        assert!(state.sync_registry().get(&ws, &doc_id).is_none(), "closed");
        assert_eq!(state.doc_store().list_recovery_points(&ws, &doc_id).len(), 1, "with the leave's version");
    }

    /// How a document is put to use as a close flushes it.
    #[derive(Clone, Copy, Debug)]
    enum PutToUse {
        /// A client joins it.
        Join,
        /// A restore of it starts.
        Restore,
    }

    /// An open document with an edit to save, put to use (`how`) as the next
    /// snapshot of it has taken the edit: after a close looked for its users,
    /// and before it decides. Returns the slot of the restore started.
    fn put_to_use_as_it_flushes(
        state: &Arc<ServerState>,
        id: &str,
        how: PutToUse,
    ) -> (WorkspaceId, DocId, Arc<std::sync::Mutex<Option<RestoreSlot>>>) {
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path(id.to_string()).unwrap();
        state.doc_store().save_client_document(&ws, generation_body(id, 1), None, None, alices(false)).unwrap();
        let handle = state.open_doc(&ws, &doc_id).unwrap();
        handle.insert_shapes("p1", &[("e0".to_string(), shape_json("e0"))]).unwrap();
        handle.mark_dirty();
        let (client_id, client, _queue) = client_record(state, &ws, Some(&doc_id));
        let client = std::sync::Mutex::new(Some(client));
        let slot = Arc::new(std::sync::Mutex::new(None));
        let (using, keeping, using_ws, using_doc) = (Arc::downgrade(state), slot.clone(), ws.clone(), doc_id.clone());
        *state.window_hook.lock().unwrap() = Some(Arc::new(move |at: &str, _: &DocHandle| {
            let (true, Some(state)) = (at == "after-take-dirty", using.upgrade()) else {
                return;
            };
            match how {
                PutToUse::Join => {
                    if let Some(client) = client.lock().unwrap().take() {
                        state.clients.try_write().expect("the client map is free").insert(client_id, client);
                    }
                }
                PutToUse::Restore => {
                    let mut kept = keeping.lock().unwrap();
                    if kept.is_none() {
                        *kept = state.begin_restore(&using_ws, &using_doc);
                    }
                }
            }
        }));
        (ws, doc_id, slot)
    }

    /// A close leaves open a document put to use as it flushes it, after it
    /// looked for users: one a client joins, as the last leave or a sweep
    /// flushes it, or one a restore of starts as a sweep does. The close
    /// decides again holding the document's turn. The leave keeps its
    /// version all the same.
    #[tokio::test]
    async fn a_close_leaves_open_a_document_put_to_use_as_it_closes() {
        for (how, leave) in [(PutToUse::Join, true), (PutToUse::Join, false), (PutToUse::Restore, false)] {
            let case = format!("{how:?} as {}", if leave { "a leave closes" } else { "a sweep closes" });
            let state = test_server_state_sidecars(true);
            let (ws, doc_id, slot) = put_to_use_as_it_flushes(&state, "doc-taken", how);
            if leave {
                state.evict_doc_if_unused(&ws, &doc_id).await;
            } else {
                state.sweep_snapshots(SWEEP_TICK);
            }
            *state.window_hook.lock().unwrap() = None;

            assert!(state.sync_registry().get(&ws, &doc_id).is_some(), "{case}: left open");
            let stored = page_shapes(&state.doc_store().get_document(&ws, &doc_id).unwrap());
            assert!(stored.iter().any(|shape| shape == "e0"), "{case}: with its edit saved: {stored:?}");
            if leave {
                assert_eq!(state.doc_store().list_recovery_points(&ws, &doc_id).len(), 1, "{case}: and its version");
            }
            drop(slot.lock().unwrap().take());
        }
    }

    /// A join waits while a close decides: the close holds the client map,
    /// read, from finding no client joined until the handle is gone, so no
    /// client joins in between and is handed the closing handle.
    #[tokio::test]
    async fn a_join_waits_while_a_close_decides() {
        let state = test_server_state_sidecars(true);
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("doc-closing".to_string()).unwrap();
        state.doc_store().save_client_document(&ws, generation_body("doc-closing", 1), None, None, alices(false)).unwrap();
        state.open_doc(&ws, &doc_id).unwrap();
        let joinable = Arc::new(std::sync::Mutex::new(Vec::new()));
        let (watching, seen) = (Arc::downgrade(&state), joinable.clone());
        state.sync_registry().set_hook(move |at, _| {
            if let (true, Some(state)) = (at == "closing", watching.upgrade()) {
                seen.lock().unwrap().push(state.clients.try_write().is_ok());
            }
        });
        state.evict_doc_if_unused(&ws, &doc_id).await;
        state.sync_registry().set_hook(|_, _| {});

        assert_eq!(*joinable.lock().unwrap(), [false], "no join while the close decided");
        assert!(state.sync_registry().get(&ws, &doc_id).is_none(), "and it closed");
    }

    /// A sweep closes only a document no client uses: one a client is joined
    /// to stays open, however long it has nothing unsaved.
    #[tokio::test]
    async fn a_sweep_leaves_open_a_document_a_client_is_joined_to() {
        let state = test_server_state_sidecars(true);
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("doc-joined".to_string()).unwrap();
        state.doc_store().save_client_document(&ws, generation_body("doc-joined", 1), None, None, alices(false)).unwrap();
        let (_client, _rx) = client_joined_to(&state, &ws, Some(&doc_id)).await;
        state.open_doc(&ws, &doc_id).unwrap();
        for _ in 0..2 {
            state.sweep_snapshots(SWEEP_TICK);
        }
        assert!(state.sync_registry().get(&ws, &doc_id).is_some(), "the joined client's document stays open");
    }

    /// A join counts as using its document from before it opens it: it is in
    /// the client map, joined to the document, when the document's body is
    /// read to open it. So a close (a leave's or a sweep's) deciding as the
    /// join opens the document finds it in use.
    #[tokio::test]
    async fn a_join_counts_as_using_its_document_before_it_opens_it() {
        let state = test_server_state_sidecars(true);
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("doc-joining".to_string()).unwrap();
        state.doc_store().save_client_document(&ws, generation_body("doc-joining", 1), None, None, alices(false)).unwrap();
        let (client, _rx) = client_joined_to(&state, &ws, None).await;
        let seen = Arc::new(std::sync::Mutex::new(None));
        let (watching, slot, wanted) = (state.clone(), seen.clone(), doc_id.clone());
        state.doc_store().set_window_hook(Some(Arc::new(move |_: &DocumentStore, at: &str| {
            if at == "body-read-to-open" {
                let in_use = watching.clients.try_read().ok().map(|clients| {
                    clients.values().any(|c| c.current_doc_id.as_ref() == Some(&wanted))
                });
                *slot.lock().unwrap() = Some(in_use);
            }
        })));
        let frame = encode_message(MESSAGE_JOIN_DOC, &JoinDocRequest { doc_id: doc_id.clone() }).unwrap();
        handle_join_doc(client, &frame, &state).await;
        state.doc_store().set_window_hook(None);

        assert_eq!(*seen.lock().unwrap(), Some(Some(true)), "joined when its body was read");
        assert!(state.sync_registry().get(&ws, &doc_id).is_some(), "and opened");
    }

    /// The empty-page guard keeps the state a snapshot is about to empty as a
    /// version holding the save lock, and only from the document's live
    /// state: a delete and a restore over the id landing just before leave
    /// the restored document with no version of the deleted one's.
    #[test]
    fn the_empty_page_guard_keeps_no_version_from_a_handle_no_longer_live() {
        let state = test_server_state_sidecars(true);
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("doc-emptied".to_string()).unwrap();
        let store = state.doc_store();
        store.save_client_document(&ws, generation_body("doc-emptied", 1), None, None, alices(false)).unwrap();
        let deleted_ones = state.open_doc(&ws, &doc_id).unwrap();
        deleted_ones.clear_shapes("p1");
        deleted_ones.mark_dirty();
        let (meanwhile, ws2, id2) = (state.clone(), ws.clone(), doc_id.clone());
        *state.window_hook.lock().unwrap() = Some(Arc::new(move |at: &str, _: &DocHandle| {
            if at == "before-backup" {
                let store = meanwhile.doc_store();
                assert!(store.delete_document(&ws2, &id2).unwrap());
                store.save_client_document(&ws2, generation_body("doc-emptied", 2), None, None, alices(true)).unwrap();
            }
        }));
        state.snapshot_doc(&ws, &doc_id, &deleted_ones);
        *state.window_hook.lock().unwrap() = None;

        assert!(store.list_recovery_points(&ws, &doc_id).is_empty(), "no version of the deleted document's");
        assert_eq!(opened_shapes(&state, &ws, &doc_id), ["s2"]);
    }

    /// Snapshots, openings and flushes racing a document's delete and its
    /// restore, round after round: no sidecar of a deleted document is left
    /// after its delete, and each restored document opens from its own body.
    #[test]
    fn snapshots_racing_deletes_and_restores_leave_nothing_of_a_deleted_document() {
        use std::sync::atomic::AtomicBool;
        let state = test_server_state_sidecars(true);
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("doc-raced".to_string()).unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let racers: Vec<_> = (0..4)
            .map(|n| {
                let (state, ws, doc_id, stop) = (state.clone(), ws.clone(), doc_id.clone(), stop.clone());
                std::thread::spawn(move || {
                    while !stop.load(Ordering::Relaxed) {
                        if n == 3 {
                            let _ = state.flush_for_version(&ws, &doc_id);
                        } else if let Ok(handle) = state.open_doc(&ws, &doc_id) {
                            handle.mark_dirty();
                            state.snapshot_doc(&ws, &doc_id, &handle);
                        }
                    }
                })
            })
            .collect();
        let store = state.doc_store();
        let (mut left, mut stale) = (Vec::new(), Vec::new());
        for gen in 1..=30u64 {
            let restored = store.save_client_document(&ws, generation_body("doc-raced", gen), None, None, alices(true));
            assert!(matches!(restored, Ok(crate::server::documents::SaveOutcome::Created { .. })), "{restored:?}");
            std::thread::sleep(std::time::Duration::from_micros(gen * 37 % 300));
            if opened_shapes(&state, &ws, &doc_id) != [format!("s{gen}")] {
                stale.push(gen);
            }
            assert!(store.delete_document(&ws, &doc_id).unwrap());
            if store.load_ydoc_binary(&ws, &doc_id).is_some() {
                left.push(gen);
            }
        }
        stop.store(true, Ordering::Relaxed);
        for racer in racers {
            racer.join().unwrap();
        }
        assert!(left.is_empty(), "a sidecar was left after the delete of generations {left:?}");
        assert!(stale.is_empty(), "generations {stale:?} opened with another's state");
    }

    /// A document opened while it's deleted isn't left open: its body is read
    /// holding its turn in the registry, which the delete's close of the live
    /// state waits for, and what the opening put in is then dropped. Read
    /// before the turn, the body would go in after the close, the deleted
    /// document's state open for a document restored over its id.
    #[test]
    fn a_document_opened_while_it_is_deleted_is_not_left_open() {
        let state = test_server_state_sidecars(true);
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("doc-opening".to_string()).unwrap();
        state.doc_store().save_client_document(&ws, generation_body("doc-opening", 1), None, None, alices(false)).unwrap();
        let deleted = Arc::new(std::sync::Mutex::new(None));
        let (meanwhile, ws2, id2, slot) = (state.clone(), ws.clone(), doc_id.clone(), deleted.clone());
        state.doc_store().set_window_hook(Some(Arc::new(move |_: &DocumentStore, at: &str| {
            if at != "body-read-to-open" {
                return;
            }
            let (tx, rx) = std::sync::mpsc::channel();
            let (state, ws, doc_id) = (meanwhile.clone(), ws2.clone(), id2.clone());
            std::thread::spawn(move || {
                let _ = tx.send(state.doc_store().delete_document(&ws, &doc_id));
            });
            // Long enough for a delete that doesn't wait for this opening.
            let ended = rx.recv_timeout(std::time::Duration::from_millis(300)).ok();
            *slot.lock().unwrap() = Some((ended, rx));
        })));
        let opened = state.open_doc(&ws, &doc_id);
        state.doc_store().set_window_hook(None);

        let (ended, rx) = deleted.lock().unwrap().take().expect("the body was read to open it");
        assert!(ended.is_none(), "the delete waited for the opening");
        assert_eq!(rx.recv().unwrap(), Ok(true));
        assert!(opened.is_ok(), "it was opened from the body read before the delete");
        assert!(state.sync_registry().get(&ws, &doc_id).is_none(), "and isn't left open");
    }

}
