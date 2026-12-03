//! Embedded MCP (Model Context Protocol) server.
//!
//! Lets external MCP clients (Claude Code, IDE plugins, etc.) inspect and
//! draft DocuShark documents. Bound to `127.0.0.1` and gated by a bearer
//! token persisted under the app data directory.
//!
//! See `plans/so-i-really-want-ancient-kay.md` for the foundation scope
//! and deferred follow-ups (batch writes, connectors, layout, comments,
//! live CRDT writes).

pub mod adapter;
pub mod citations;
pub mod config;
pub mod connector_geometry;
pub mod fields;
pub mod frames;
pub mod icons;
pub mod layout;
pub mod library;
pub mod local_mirror;
pub mod outline;
pub mod route;
pub mod skills;
pub mod token;
pub mod tools;
pub mod transport;

use std::path::PathBuf;
use std::sync::atomic::AtomicU64;
use std::sync::Arc;

use tokio::sync::oneshot;
use tokio::sync::RwLock;

use crate::auth::OidcAuthState;
use crate::server::blobs::BlobStore;
use crate::server::documents::DocumentStore;
use crate::server::protocol::{DocId, WorkspaceId};
use crate::server::{S3Backend, WorkspaceWriteLimiter};
use crate::sync::DocRegistry;
use tools::OnDocUpdate;

/// The post-write "doc list changed" sink. Invoked after a successful MCP write
/// with the **writing workspace** and the changed doc id, so the caller can
/// broadcast a coarse `DocEvent::Updated` to exactly the clients in that
/// workspace. Carrying the workspace (rather than assuming `single_tenant()`)
/// is what makes the nudge correct on a multi-tenant public pod — JP-235.
pub type DocChangedSink = dyn Fn(&WorkspaceId, DocId) + Send + Sync;

/// The post-delete sink (JP-350). Invoked by the `delete_document` tool after it
/// removes the doc from the store, with the writing workspace + deleted doc id,
/// so the caller can broadcast a `DocEvent::Deleted` (clients leave/Trash the
/// doc) and release its blob references — the same follow-up the REST delete
/// runs. Distinct from [`DocChangedSink`], whose `DocEvent::Updated` would tell
/// clients to *reload* a now-missing doc. The third argument is the document's
/// metadata from before the delete, which decides who hears of it (DSK-269).
pub type DocDeletedSink =
    dyn Fn(&WorkspaceId, &DocId, Option<crate::server::documents::DocumentMetadata>) + Send + Sync;
use config::McpFeatureConfigStore;
use local_mirror::LocalDocumentMirror;
use token::TokenStore;
use transport::McpAppState;

/// Status reported by `mcp_status` Tauri command.
#[derive(Clone, serde::Serialize)]
pub struct McpStatus {
    pub running: bool,
    pub port: u16,
    pub address: String,
}

/// Configuration for the MCP server. Kept tiny in the foundation.
#[derive(Clone, serde::Serialize, serde::Deserialize)]
pub struct McpConfig {
    /// Port to listen on. 0 = OS-assigned (read back via status).
    pub port: u16,
}

impl Default for McpConfig {
    fn default() -> Self {
        Self { port: 9877 }
    }
}

/// Owns the running MCP HTTP server. One instance lives in `AppState`.
pub struct McpServer {
    config: RwLock<McpConfig>,
    bound_port: RwLock<u16>,
    shutdown: RwLock<Option<oneshot::Sender<()>>>,
    token: Arc<TokenStore>,
    doc_store: Arc<DocumentStore>,
    local_mirror: Arc<LocalDocumentMirror>,
    feature_config: Arc<McpFeatureConfigStore>,
    on_doc_changed: Arc<DocChangedSink>,
    /// Post-delete sink: Deleted-event broadcast + blob release (JP-350).
    on_doc_deleted: Arc<DocDeletedSink>,
    /// Shared panic counter — same atomic as `ServerState.panic_count`
    /// so the WS `/metrics` endpoint reflects MCP-side panics too.
    /// Phase 21.2.
    panic_counter: Arc<AtomicU64>,
    /// Shared write-limiter rejection counter — same atomic as
    /// `ServerState.rate_limit_rejections` so MCP throttles surface at
    /// the WS `/metrics` endpoint.
    rate_limit_rejections: Arc<AtomicU64>,
    /// Per-workspace write limiter shared with the WS subsystem.
    /// Phase 21.3.
    write_limiter: Arc<WorkspaceWriteLimiter>,
    /// Separate per-workspace MCP **read** limiter (JP-249). `None` = unlimited.
    read_limiter: Option<Arc<WorkspaceWriteLimiter>>,
    /// OIDC validator + JWKS cache + revocation set, shared with the
    /// WS subsystem so MCP and WS accept the same relay-issued tokens.
    /// JP-77 + Phase 21.6.
    auth: OidcAuthState,
    /// Region this relay pod runs in.
    relay_region: String,
    /// Shared authoritative Y.Doc registry (JP-34) — the same `Arc` the WS
    /// server uses, so MCP writes hit the live doc connected clients are
    /// editing. JP-35.
    sync_registry: Arc<DocRegistry>,
    /// Broadcast sink for live-path CRDT deltas, wired to the WS server's
    /// `broadcast_to_doc`. JP-35.
    on_doc_update: Arc<OnDocUpdate>,
    /// JP-370: per-document access enforcement for JWT callers. Mirrors
    /// `config.permissions.enforce_private_docs`; the static loopback token
    /// always bypasses.
    enforce_private_docs: bool,
    /// Blob bookkeeping store (index/ACL/refs), shared with the WS/REST path —
    /// the MCP file tools (JP-430) read the same metadata + gates.
    blob_store: Arc<BlobStore>,
    /// S3/R2 byte store — `None` under the filesystem backend. `get_file`
    /// mints presigned GET URLs through it.
    s3: Option<Arc<S3Backend>>,
    /// Lifetime of MCP-minted presigned blob GET URLs (`[mcp]
    /// blob_url_ttl_secs`, JP-430).
    blob_url_ttl_secs: u64,
    /// Blob-write handles for the `add_file` upload preflight (JP-430 E3).
    blob_write: BlobWriteHandles,
}

/// The MCP-owned pieces needed to fold the endpoint onto the relay's public
/// HTTP listener (JP-210, `[mcp] expose = "public"`). Unlike [`McpServer`],
/// these depend only on the app-data dir, so they can be built **before**
/// `WebSocketServer::start()` and handed to it; the server then combines them
/// with its post-start shared handles ([`McpSharedHandles`]) to build the
/// merged router. A `public` mount runs no loopback listener of its own.
pub struct PublicMount {
    token: Arc<TokenStore>,
    local_mirror: Arc<LocalDocumentMirror>,
    feature_config: Arc<McpFeatureConfigStore>,
    on_doc_changed: Arc<DocChangedSink>,
    /// Post-delete sink: Deleted-event broadcast + blob release (JP-350).
    on_doc_deleted: Arc<DocDeletedSink>,
    /// Per-workspace MCP read limiter (JP-249). `None` = unlimited. MCP-local,
    /// so it's carried on the mount rather than `McpSharedHandles`.
    read_limiter: Option<Arc<WorkspaceWriteLimiter>>,
    /// Lifetime of MCP-minted presigned blob GET URLs (`[mcp]
    /// blob_url_ttl_secs`, JP-430). MCP-local config, carried on the mount.
    blob_url_ttl_secs: u64,
}

/// The blob-write handle bundle the MCP `add_file` preflight needs (JP-430
/// E3): the process-wide ingest HTTP client (SSRF redirect policy baked in),
/// the shared upload-concurrency gate, and the tenancy blob limits — so an
/// MCP upload observes the same allowlist, size ceiling, concurrency bound,
/// and quota fallback as the REST blob surface. Cheap to clone (the client is
/// an `Arc`'d pool).
#[derive(Clone)]
pub struct BlobWriteHandles {
    /// RB-3: the startup-built ingest client whose redirect policy re-validates
    /// every hop against the allowlist.
    pub http: reqwest::Client,
    /// RB-1b: bounds concurrent in-memory uploads, shared with the REST
    /// proxy/ingest paths.
    pub gate: Arc<tokio::sync::Semaphore>,
    /// `[tenancy.limits] blob_ingest_allowed_hosts`; empty = URL source disabled.
    pub allowed_hosts: Vec<String>,
    /// `[tenancy.limits] max_blob_bytes` — the per-blob size ceiling.
    pub max_blob_bytes: usize,
    /// `[tenancy.limits] storage_quota_bytes` — the quota fallback when a JWT
    /// omits the claim (`0` = unlimited). Resolved per-request against the
    /// claim via `config::effective_limit_u64`.
    pub fallback_quota_bytes: u64,
    /// `[tenancy.limits] max_doc_bytes` — the per-document size-ceiling
    /// fallback when a JWT omits the claim (`0` = no ceiling). Resolved
    /// per-request like the quota (JP-443).
    pub fallback_max_doc_bytes: u64,
}

impl BlobWriteHandles {
    /// A standalone bundle for tests and fixtures that don't exercise the
    /// upload path: URL ingest disabled (empty allowlist), default size
    /// ceiling and upload concurrency, unlimited quota fallback.
    pub fn defaults_for_tests() -> Self {
        Self {
            http: reqwest::Client::new(),
            gate: Arc::new(tokio::sync::Semaphore::new(
                crate::config::DEFAULT_MAX_CONCURRENT_BLOB_UPLOADS,
            )),
            allowed_hosts: Vec::new(),
            max_blob_bytes: crate::config::DEFAULT_MAX_BLOB_BYTES,
            fallback_quota_bytes: 0,
            fallback_max_doc_bytes: 0,
        }
    }
}

/// The server-owned handles a [`PublicMount`] needs to build its router. The
/// WS server extracts these from its `ServerState` after `start()` (they share
/// the same `Arc`s the WS path and the loopback MCP server use, so a public MCP
/// request and a WS frame on the same workspace see one rate-limiter bucket,
/// one panic counter, one live Y.Doc registry).
pub struct McpSharedHandles {
    pub doc_store: Arc<DocumentStore>,
    /// Blob bookkeeping store — the MCP file tools (JP-430) share the REST
    /// surface's index/ACL/ref gates.
    pub blob_store: Arc<BlobStore>,
    /// S3/R2 byte store; `None` under the filesystem backend.
    pub s3: Option<Arc<S3Backend>>,
    pub panic_counter: Arc<AtomicU64>,
    pub rate_limit_rejections: Arc<AtomicU64>,
    pub write_limiter: Arc<WorkspaceWriteLimiter>,
    pub auth: OidcAuthState,
    pub relay_region: String,
    pub sync_registry: Arc<DocRegistry>,
    pub on_doc_update: Arc<OnDocUpdate>,
    /// JP-370: per-document access enforcement for JWT callers on the public
    /// pod. Mirrors `config.permissions.enforce_private_docs`.
    pub enforce_private_docs: bool,
    /// Blob-write handles for the `add_file` upload preflight (JP-430 E3).
    pub blob_write: BlobWriteHandles,
}

impl PublicMount {
    /// Load (or generate) the MCP-owned state from `app_data_dir`. Mirrors the
    /// MCP-owned half of [`McpServer::new`]; `on_doc_changed` is invoked after a
    /// successful write so the caller can broadcast a `DocEvent`.
    pub fn new(
        app_data_dir: PathBuf,
        on_doc_changed: Arc<DocChangedSink>,
        on_doc_deleted: Arc<DocDeletedSink>,
        read_limiter: Option<Arc<WorkspaceWriteLimiter>>,
        blob_url_ttl_secs: u64,
    ) -> Result<Self, String> {
        Ok(Self {
            token: Arc::new(TokenStore::load_or_create(&app_data_dir)?),
            local_mirror: Arc::new(LocalDocumentMirror::new(app_data_dir.clone())),
            feature_config: Arc::new(McpFeatureConfigStore::load_or_create(&app_data_dir)),
            on_doc_changed,
            on_doc_deleted,
            read_limiter,
            blob_url_ttl_secs,
        })
    }

    /// The static bearer token — public pods don't accept it for auth, but it's
    /// still logged at startup so an operator can use it for local diagnostics.
    pub fn token(&self) -> String {
        self.token.current()
    }

    /// Build the public MCP router (`/mcp` + RFC 9728 discovery) by combining
    /// this mount with the server's post-start shared handles. Static-token auth
    /// is **off** here — a public, potentially multi-tenant pod requires a
    /// `wsp`-scoped JWT (see [`McpAppState::allow_static_token`]).
    pub fn into_public_router(self, shared: McpSharedHandles) -> axum::Router {
        let state = McpAppState {
            doc_store: shared.doc_store,
            blob_store: shared.blob_store,
            s3: shared.s3,
            blob_url_ttl_secs: self.blob_url_ttl_secs,
            local_mirror: self.local_mirror,
            feature_config: self.feature_config,
            token: self.token,
            on_doc_changed: self.on_doc_changed,
            on_doc_deleted: self.on_doc_deleted,
            panic_counter: shared.panic_counter,
            rate_limit_rejections: shared.rate_limit_rejections,
            write_limiter: shared.write_limiter,
            auth: shared.auth,
            relay_region: shared.relay_region,
            sync_registry: shared.sync_registry,
            on_doc_update: shared.on_doc_update,
            read_limiter: self.read_limiter,
            allow_static_token: false,
            // A public pod never serves local (renderer-owned) documents: the
            // local mirror is only ever populated by a desktop renderer, never
            // on a headless relay, so this is belt-and-suspenders — but it keeps
            // the catch-all `single_tenant` local layout unreachable over the
            // network regardless of `feature_config`. JP-235.
            allow_local: false,
            enforce_private_docs: shared.enforce_private_docs,
            blob_write: shared.blob_write,
        };
        transport::public_router(state)
    }
}

impl McpServer {
    /// Build a new MCP server. The token is loaded (or generated) from
    /// `app_data_dir`. `on_doc_changed` is invoked after each successful
    /// write so the caller can broadcast a `DocEvent` to connected clients.
    /// `panic_counter` is the shared `Arc<AtomicU64>` from
    /// `WebSocketServer::panic_counter_handle()` so MCP tool panics
    /// surface at the same `/metrics` counter.
    #[allow(clippy::too_many_arguments)] // shared handles wired from main.rs
    pub fn new(
        app_data_dir: PathBuf,
        on_doc_changed: Arc<DocChangedSink>,
        on_doc_deleted: Arc<DocDeletedSink>,
        panic_counter: Arc<AtomicU64>,
        rate_limit_rejections: Arc<AtomicU64>,
        write_limiter: Arc<WorkspaceWriteLimiter>,
        read_limiter: Option<Arc<WorkspaceWriteLimiter>>,
        auth: OidcAuthState,
        relay_region: String,
        sync_registry: Arc<DocRegistry>,
        on_doc_update: Arc<OnDocUpdate>,
        doc_store: Arc<DocumentStore>,
        enforce_private_docs: bool,
        blob_store: Arc<BlobStore>,
        s3: Option<Arc<S3Backend>>,
        blob_url_ttl_secs: u64,
        blob_write: BlobWriteHandles,
    ) -> Result<Self, String> {
        let token = Arc::new(TokenStore::load_or_create(&app_data_dir)?);
        let feature_config = Arc::new(McpFeatureConfigStore::load_or_create(&app_data_dir));
        let local_mirror = Arc::new(LocalDocumentMirror::new(app_data_dir.clone()));
        // JP-230: the MCP server shares the WS server's single `DocumentStore`
        // (one in-memory index, one writer) instead of building its own over the
        // same files — so MCP- and editor-authored docs never clobber each other's
        // `index.json`. The shared store already carries the JP-200 R2 mirror sink,
        // so MCP-authored docs are still mirrored to R2.
        Ok(Self {
            config: RwLock::new(McpConfig::default()),
            bound_port: RwLock::new(0),
            shutdown: RwLock::new(None),
            token,
            doc_store,
            local_mirror,
            feature_config,
            on_doc_changed,
            on_doc_deleted,
            panic_counter,
            rate_limit_rejections,
            write_limiter,
            read_limiter,
            auth,
            relay_region,
            sync_registry,
            on_doc_update,
            enforce_private_docs,
            blob_store,
            s3,
            blob_url_ttl_secs,
            blob_write,
        })
    }

    pub fn local_mirror(&self) -> Arc<LocalDocumentMirror> {
        self.local_mirror.clone()
    }

    pub fn feature_config(&self) -> Arc<McpFeatureConfigStore> {
        self.feature_config.clone()
    }

    pub async fn is_running(&self) -> bool {
        self.shutdown.read().await.is_some()
    }

    pub async fn status(&self) -> McpStatus {
        let running = self.is_running().await;
        let port = *self.bound_port.read().await;
        McpStatus {
            running,
            port,
            address: format!("127.0.0.1:{}", port),
        }
    }

    pub async fn get_token(&self) -> String {
        self.token.current()
    }

    pub async fn regenerate_token(&self) -> Result<String, String> {
        self.token.regenerate()
    }

    /// Replace the token with a user-supplied value. Validated against
    /// [`token::validate`] before persisting; returns the trimmed token
    /// that was stored.
    pub async fn set_token(&self, candidate: &str) -> Result<String, String> {
        self.token.set(candidate)
    }

    pub async fn set_config(&self, config: McpConfig) -> Result<(), String> {
        if self.is_running().await {
            return Err("Cannot change MCP config while server is running".into());
        }
        *self.config.write().await = config;
        Ok(())
    }

    /// Start the HTTP listener. Returns the bound address.
    pub async fn start(&self) -> Result<String, String> {
        if self.is_running().await {
            return Err("MCP server already running".into());
        }

        let port = self.config.read().await.port;
        let bind_addr = format!("127.0.0.1:{}", port);
        let listener = tokio::net::TcpListener::bind(&bind_addr)
            .await
            .map_err(|e| format!("Failed to bind MCP server on {}: {}", bind_addr, e))?;
        let local_addr = listener
            .local_addr()
            .map_err(|e| format!("Failed to read MCP local addr: {}", e))?;

        let state = McpAppState {
            doc_store: self.doc_store.clone(),
            blob_store: self.blob_store.clone(),
            s3: self.s3.clone(),
            blob_url_ttl_secs: self.blob_url_ttl_secs,
            local_mirror: self.local_mirror.clone(),
            feature_config: self.feature_config.clone(),
            token: self.token.clone(),
            on_doc_changed: self.on_doc_changed.clone(),
            on_doc_deleted: self.on_doc_deleted.clone(),
            panic_counter: self.panic_counter.clone(),
            rate_limit_rejections: self.rate_limit_rejections.clone(),
            write_limiter: self.write_limiter.clone(),
            auth: self.auth.clone(),
            relay_region: self.relay_region.clone(),
            sync_registry: self.sync_registry.clone(),
            on_doc_update: self.on_doc_update.clone(),
            read_limiter: self.read_limiter.clone(),
            // Loopback listener: the static token gates a single-tenant store.
            allow_static_token: true,
            // Desktop / self-host: the local mirror is the whole point — it lets
            // the renderer expose personal documents read-only to MCP. JP-235.
            allow_local: true,
            enforce_private_docs: self.enforce_private_docs,
            blob_write: self.blob_write.clone(),
        };
        let app = transport::router(state);

        let (tx, rx) = oneshot::channel::<()>();
        *self.shutdown.write().await = Some(tx);
        *self.bound_port.write().await = local_addr.port();

        tokio::spawn(async move {
            let server = axum::serve(listener, app).with_graceful_shutdown(async {
                let _ = rx.await;
            });
            if let Err(e) = server.await {
                log::error!("MCP server error: {}", e);
            }
        });

        log::info!("MCP server listening on http://{}", local_addr);
        Ok(format!("http://{}", local_addr))
    }

    pub async fn stop(&self) -> Result<(), String> {
        if let Some(tx) = self.shutdown.write().await.take() {
            let _ = tx.send(());
            *self.bound_port.write().await = 0;
            log::info!("MCP server stopped");
            Ok(())
        } else {
            Err("MCP server not running".into())
        }
    }
}
