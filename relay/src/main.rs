//! DocuShark Relay binary entry point.
//!
//! Subcommands:
//!   `relay init`   — write a starter `relay.toml`. Operators must fill
//!                    in the `[auth]` block with their OIDC issuer
//!                    (Keycloak, dex, Authelia, ZITADEL, Supabase, or
//!                    DocuShark Cloud) before `relay serve` will run.
//!   `relay serve`  — load `relay.toml` (CLI overrides win), start the
//!                    HTTP + WebSocket sync server, and — when enabled
//!                    in config — the MCP HTTP endpoint alongside it.
//!                    Blocks until Ctrl-C, then shuts everything down
//!                    cleanly.

use std::path::PathBuf;
use std::sync::Arc;

use clap::{Parser, Subcommand};

use docushark_relay::auth::{
    JwksCache, OidcAuthState, OidcValidationConfig, RevocationSet,
};
use docushark_relay::config::{McpExpose, NetworkMode, RelayConfig};
use docushark_relay::mcp::{McpConfig as InternalMcpConfig, McpServer, PublicMount};
use docushark_relay::server::protocol::{DocEventType, DocId, WorkspaceId};
use docushark_relay::server::{NetworkMode as ServerNetworkMode, ServerConfig, WebSocketServer};

#[derive(Parser, Debug)]
#[command(name = "relay", version, about = "DocuShark Relay server")]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand, Debug)]
enum Command {
    /// Generate a starter `relay.toml`. Operators fill in the `[auth]`
    /// block with their OIDC issuer before `relay serve` will run.
    Init {
        #[arg(long, default_value = "relay.toml")]
        config: PathBuf,
        /// Overwrite an existing config file.
        #[arg(long)]
        force: bool,
    },
    /// Start the relay server.
    Serve {
        /// Path to the relay config file.
        #[arg(long, default_value = "relay.toml")]
        config: PathBuf,
        /// Override the TCP port from config.
        #[arg(long)]
        port: Option<u16>,
        /// Override the storage root from config.
        #[arg(long)]
        data_dir: Option<PathBuf>,
        /// DEBUG-ONLY: inject a panic in any WS handler invoked by a
        /// client whose workspace id matches this value. Hidden from
        /// `--help` and ignored in release builds. Phase 21.2 — used
        /// only by integration tests to exercise the panic-isolation
        /// boundary.
        #[arg(long, hide = true)]
        panic_tenant: Option<String>,
        /// Override `[tenancy].mode` from `relay.toml`. `shared`
        /// routes per request by the JWT `wsp` claim; `dedicated`
        /// pins the relay to one workspace and refuses mismatches.
        /// Phase 21.5.
        #[arg(long)]
        tenancy: Option<String>,
        /// Override `[tenancy].workspace_id`. Required for non-default
        /// `dedicated` deployments; ignored in `shared` mode.
        #[arg(long)]
        tenancy_workspace: Option<String>,
        /// Override the relay region (used to enforce `wsp[].region`).
        #[arg(long, default_value = "default")]
        region: String,
    },
}

fn main() -> anyhow::Result<()> {
    // Logger FIRST, then Sentry.
    //
    // Order matters and the obvious order is wrong: `observability::init()`
    // logs a line confirming it is enabled, and if Sentry is initialized before
    // `set_boxed_logger` that line is emitted with no logger installed and is
    // silently dropped. Shipped that way once (JP-507) — the relay was
    // reporting correctly and the deploy looked like a no-op because the one
    // line proving it was gone.
    //
    // Nothing is lost by this order: `sentry-log` captures into the current
    // hub, which simply has no client until `init()` returns a few
    // instructions later. Both still happen before the Tokio runtime is built,
    // which is the constraint that actually matters — the transport spawns its
    // own worker and the panic hook must be installed before any task can run.
    //
    // `info`+ become breadcrumbs (free until an event fires, and they are what
    // make one diagnosable), `error!` becomes an event. `warn!` deliberately
    // does NOT — see the observability module docs.
    let env_logger =
        env_logger::Builder::from_env(env_logger::Env::default().default_filter_or("info")).build();
    let max_level = env_logger.filter();
    let logger = sentry_log::SentryLogger::with_dest(env_logger).filter(|md| match md.level() {
        log::Level::Error => sentry_log::LogFilter::Event,
        log::Level::Trace => sentry_log::LogFilter::Ignore,
        _ => sentry_log::LogFilter::Breadcrumb,
    });
    log::set_boxed_logger(Box::new(logger)).expect("logger installed once");
    log::set_max_level(max_level);

    // `_sentry` is bound for the whole of `main` on purpose — dropping the
    // guard flushes and disables the client, so `let _ = init()` here would
    // turn reporting off on the very next line. Inert without SENTRY_DSN: a
    // self-hosted relay picks up no telemetry by upgrading.
    let _sentry = docushark_relay::observability::init();

    let cli = Cli::parse();
    match cli.command {
        Command::Init { config, force } => run_init(config, force),
        Command::Serve {
            config,
            port,
            data_dir,
            panic_tenant,
            tenancy,
            tenancy_workspace,
            region,
        } => {
            let runtime = tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .build()?;
            runtime.block_on(run_serve(
                config,
                port,
                data_dir,
                panic_tenant,
                tenancy,
                tenancy_workspace,
                region,
            ))
        }
    }
}

fn run_init(config: PathBuf, force: bool) -> anyhow::Result<()> {
    if config.exists() && !force {
        anyhow::bail!(
            "{} already exists. Pass --force to overwrite.",
            config.display()
        );
    }
    let fresh = RelayConfig::fresh();
    std::fs::write(&config, fresh.to_toml_string()?)?;
    log::info!("wrote {}", config.display());
    log::info!(
        "fill in [auth].issuer / [auth].jwks_url / [auth].audience, then run `relay serve --config {}`",
        config.display()
    );
    Ok(())
}

async fn run_serve(
    config_path: PathBuf,
    port_override: Option<u16>,
    data_dir_override: Option<PathBuf>,
    panic_tenant: Option<String>,
    tenancy_override: Option<String>,
    tenancy_workspace_override: Option<String>,
    region: String,
) -> anyhow::Result<()> {
    // The flag is parsed in all builds (so release builds don't reject
    // unknown args), but only honoured in debug. Release builds compile
    // out the trigger field on `ServerState`.
    #[cfg(not(debug_assertions))]
    if panic_tenant.is_some() {
        log::warn!("--panic-tenant is ignored in release builds");
    }
    #[cfg(not(debug_assertions))]
    let _ = panic_tenant;
    // `--region` defaults to "default"; when left at that default, let
    // RELAY_REGION supply it. Region is a CLI arg rather than a config
    // field, so it sits outside the RELAY_* overlay — this keeps env
    // parity for containerized deploys. An explicit --region always wins.
    let region = if region == "default" {
        std::env::var("RELAY_REGION").unwrap_or(region)
    } else {
        region
    };

    let mut config = match RelayConfig::load(&config_path)? {
        Some(c) => {
            log::info!("loaded config from {}", config_path.display());
            c
        }
        None => {
            log::warn!(
                "{} does not exist — running with built-in defaults. Use `relay init` to create one.",
                config_path.display()
            );
            RelayConfig::default()
        }
    };

    // Environment overlay (RELAY_*) sits between the file and the CLI
    // flags below: CLI > env > relay.toml > defaults. This lets a
    // containerized relay be configured entirely from the environment
    // without shipping a relay.toml.
    config.apply_env_overrides(|k| std::env::var(k).ok())?;

    // CLI overrides win over file values.
    if let Some(port) = port_override {
        config.server.port = port;
    }
    if let Some(dir) = data_dir_override {
        config.storage.path = dir;
    }
    if let Some(mode) = tenancy_override.as_deref() {
        config.tenancy.mode = match mode {
            "shared" => docushark_relay::config::TenancyMode::Shared,
            "dedicated" => docushark_relay::config::TenancyMode::Dedicated,
            other => anyhow::bail!("--tenancy must be 'shared' or 'dedicated' (got {})", other),
        };
    }
    if let Some(ws) = tenancy_workspace_override {
        config.tenancy.workspace_id = Some(ws);
    }

    config
        .auth
        .validate()
        .map_err(|e| anyhow::anyhow!("invalid [auth] in {}: {}", config_path.display(), e))?;

    // AU-5a (JP-300): with no revocation transport, revoked tokens stay valid
    // until expiry. Tolerable for a single-tenant self-host pod, unacceptable
    // for a multi-tenant shared Cloud pod — refuse to start there; warn loudly
    // otherwise (a silent fail-open is the dangerous case).
    if !config.auth.has_revocation_transport() {
        if config.tenancy.mode == docushark_relay::config::TenancyMode::Shared {
            anyhow::bail!(
                "refusing to start: tenancy.mode = \"shared\" but no revocation transport is \
                 configured (set [auth] revocation_push_bearer and/or revocation_polling_url) — \
                 revoked tokens would stay valid until expiry on a multi-tenant pod"
            );
        }
        log::warn!(
            "no revocation transport configured ([auth] revocation_push_bearer / \
             revocation_polling_url both unset): revoked tokens are accepted until they expire. \
             Acceptable only for single-tenant/self-host; configure one for production."
        );
    }

    // JP-130: on a shared pod an unlimited limit fallback means a token that
    // omits the wsp[] limit claim (a minting regression) silently resolves to
    // *unlimited* storage + editors — a fail-open cost/abuse exposure. Warn so
    // the misconfig is visible; a non-zero RELAY_STORAGE_QUOTA_BYTES /
    // RELAY_MAX_EDITORS_PER_WORKSPACE fallback makes an omitted claim fail safe.
    // (A dedicated pod keeps the unlimited fallback by design and is not flagged.)
    if config.tenancy.shared_fallback_unlimited() {
        log::warn!(
            "tenancy.mode = \"shared\" but the per-workspace limit fallback is unlimited \
             (storage_quota_bytes={}, max_editors_per_workspace={}; 0 = unlimited): a token that \
             omits the wsp[] limit claim would get unlimited storage/editors on this shared pod. \
             Set a non-zero RELAY_STORAGE_QUOTA_BYTES / RELAY_MAX_EDITORS_PER_WORKSPACE fallback \
             so an omitted claim fails safe (the JWT claim still overrides upward).",
            config.tenancy.limits.storage_quota_bytes,
            config.tenancy.limits.max_editors_per_workspace,
        );
    }

    std::fs::create_dir_all(&config.storage.path)?;

    // Build the OIDC validator + JWKS cache + revocation set. The
    // background refresh task and the polling task are spawned below.
    let jwks_cache = JwksCache::new(config.auth.jwks_url.clone());
    let revocations = RevocationSet::new();
    let auth = OidcAuthState::new(
        OidcValidationConfig {
            issuer: config.auth.issuer.clone(),
            audience: config.auth.audience.clone(),
            resource: config.auth.resource.clone(),
        },
        jwks_cache.clone(),
        revocations.clone(),
    );

    // JP-397: block (bounded) on the first JWKS fetch BEFORE we bind the
    // listener, so a freshly-booted / just-redeployed pod never rejects a valid
    // token with a cold-cache 401 (deferring the bind also means the platform's
    // health check holds traffic / holds the old machine in a rolling deploy
    // until this pod is truly ready). Skipped when no JWKS URL is configured
    // (static-token-only deployments). Fail-open: on timeout we log and proceed —
    // the background refresher keeps trying and `JwksUnavailable` surfaces as a
    // 503 on REST (not a 401) meanwhile.
    if !config.auth.jwks_url.trim().is_empty() {
        let warm_started = std::time::Instant::now();
        if jwks_cache
            .warm_up(docushark_relay::auth::jwks::BOOT_WARMUP_TIMEOUT)
            .await
        {
            log::info!("JWKS warm-up complete in {:?}", warm_started.elapsed());
        } else {
            log::warn!(
                "JWKS warm-up timed out after {:?}; serving may 503 until JWKS is reachable at {}",
                docushark_relay::auth::jwks::BOOT_WARMUP_TIMEOUT,
                config.auth.jwks_url,
            );
        }
    }

    // Spawn the periodic JWKS refresh (5-min steady cadence, short cold-retry
    // until the first success; an uncached `kid` gets `JwksUnavailable` an
    // hour after the last success; see `token-format.md`).
    let _jwks_refresh_handle = jwks_cache.start_background_refresh();

    // Optional polling fallback for revocations. Push transport lives
    // on `POST /api/v1/internal/revoke`.
    if let (Some(url), Some(bearer)) = (
        config.auth.revocation_polling_url.clone(),
        config.auth.revocation_polling_bearer.clone(),
    ) {
        let interval = config.auth.revocation_polling_interval();
        let revocations_for_poll = revocations.clone();
        tokio::spawn(async move {
            poll_revocations(url, bearer, interval, revocations_for_poll).await;
        });
    }

    let server = Arc::new(WebSocketServer::new());
    server.set_app_data_dir(config.storage.path.clone()).await;
    server.set_storage(config.storage.clone()).await;
    server.set_auth(auth.clone()).await;
    server
        .set_revocation_push_bearer(config.auth.revocation_push_bearer.clone())
        .await;
    server.set_relay_region(region.clone()).await;
    server.set_tenancy(config.tenancy.clone()).await;
    server.set_sync_config(config.sync.clone()).await;
    server.set_metering_debug_log(config.observability.metering_debug_log);
    server.set_enforce_private_docs(config.permissions.enforce_private_docs);
    log::info!(
        "tenancy: mode={:?} workspace_id={:?} region={}",
        config.tenancy.mode,
        config.tenancy.workspace_id.as_deref().unwrap_or(""),
        region,
    );
    // JP-457: make the access-control posture loud at boot. ON is now the
    // default; a deployment that has opted out lets every workspace member read
    // every document and every member but a workspace Viewer edit it, which is
    // a deliberate self-host choice and a serious mistake on a multi-tenant pod.
    if config.permissions.enforce_private_docs {
        log::info!("permissions: per-document access enforcement ENABLED (private-by-default)");
    } else {
        log::warn!(
            "permissions: per-document access enforcement is DISABLED — every workspace member \
             can read every document in their workspace, and every member but a workspace \
             Viewer can edit it (owner/editor/viewer shares are NOT enforced). Unset \
             [permissions] enforce_private_docs (or RELAY_ENFORCE_PRIVATE_DOCS=1) to restore \
             the default."
        );
    }
    #[cfg(debug_assertions)]
    if let Some(trigger) = panic_tenant {
        log::warn!(
            "DEBUG: --panic-tenant active — handlers will panic for workspace_id={}",
            trigger,
        );
        let trigger_ws = WorkspaceId::from_configured(&trigger)
            .unwrap_or_else(WorkspaceId::single_tenant);
        server.set_panic_tenant(Some(trigger_ws)).await;
    }

    let server_config = ServerConfig {
        port: config.server.port,
        network_mode: match config.server.network_mode {
            NetworkMode::Localhost => ServerNetworkMode::Localhost,
            NetworkMode::Lan => ServerNetworkMode::Lan,
        },
        max_connections: 0,
    };
    server
        .set_config(server_config)
        .await
        .map_err(|e| anyhow::anyhow!("apply server config: {}", e))?;

    // JP-210: when MCP is exposed publicly, hand the WS server the MCP-owned
    // state *before* start so it folds `/mcp` + the RFC 9728 discovery doc onto
    // the main public listener (one origin, one TLS story). The loopback
    // `McpServer` below is then skipped — a public pod runs no second listener.
    // JP-249: per-workspace MCP read limiter (None = unlimited when
    // reads_per_sec == 0). Separate from the WS/write bucket so a read-storm on a
    // public pod can't contend with live editing.
    let mcp_read_limiter = build_mcp_read_limiter(&config.tenancy.limits);

    if config.mcp.enabled && config.mcp.expose == McpExpose::Public {
        let mount = PublicMount::new(
            config.storage.path.clone(),
            make_doc_changed(&server),
            make_doc_deleted(&server),
            mcp_read_limiter.clone(),
            config.mcp.blob_url_ttl_secs,
        )
        .map_err(|e| anyhow::anyhow!("init public MCP mount: {}", e))?;
        // AU-7 (JP-300): never write the bearer to logs that ship to
        // aggregators. Redact unless the operator explicitly opts in. Public
        // pods reject the static token anyway and require a `wsp`-scoped JWT.
        log::info!(
            "MCP static token (diagnostics only — public pods require a JWT): {}",
            redact_token(&mount.token())
        );
        server.set_mcp_public_mount(mount).await;
    }

    let bound = server
        .start(config.server.port)
        .await
        .map_err(|e| anyhow::anyhow!("failed to start relay: {}", e))?;
    log::info!("docushark-relay sync listener on {}", bound);
    log::info!("storage root: {}", config.storage.path.display());
    log::info!(
        "oidc issuer: {} audience: {} jwks: {}",
        config.auth.issuer,
        config.auth.audience,
        config.auth.jwks_url,
    );

    // Loopback MCP listener — desktop / self-host (`expose = "local"`). The
    // public path was wired before `start()` above and rides the main listener.
    let mcp = if config.mcp.enabled && config.mcp.expose == McpExpose::Local {
        let on_doc_changed = make_doc_changed(&server);
        let on_doc_deleted = make_doc_deleted(&server);

        let panic_counter = server.panic_counter_handle();
        let rate_limit_rejections = server.rate_limit_rejections_handle();
        let write_limiter = server.build_write_limiter().await;
        // JP-35: share the live Y.Doc registry + a broadcast sink so MCP shape
        // writes hit the authoritative doc and reach connected clients. Both
        // live on `ServerState`, so this must run after `server.start()` above.
        let sync_registry = server.sync_registry_handle().await;
        let on_doc_update = server.doc_update_broadcaster().await;
        // JP-430: the MCP file tools share the WS/REST blob bookkeeping + byte
        // store, so list_files/get_file see the same ACL/ref gates — and the
        // E3 write path shares the ingest client, upload gate, and limits.
        let blob_store = server.blob_store_handle().await;
        let s3_backend = server.s3_backend_handle().await;
        let blob_write = server.blob_write_handles().await;
        // JP-230: the MCP server shares the WS server's single `DocumentStore`
        // (one in-memory index, one writer) so MCP- and editor-authored docs
        // never clobber each other's `index.json`. It's available after start, and
        // its JP-200 R2 mirror sink carries through, so MCP writes still mirror.
        match server.get_doc_store().await {
            None => {
                log::error!(
                    "MCP enabled but the shared document store is unavailable after \
                     start; disabling MCP this run (sync listener stays up)"
                );
                None
            }
            Some(shared_doc_store) => match McpServer::new(
                config.storage.path.clone(),
                on_doc_changed,
                on_doc_deleted,
                panic_counter,
                rate_limit_rejections,
                write_limiter,
                mcp_read_limiter.clone(),
                auth.clone(),
                region.clone(),
                sync_registry,
                on_doc_update,
                shared_doc_store,
                config.permissions.enforce_private_docs,
                blob_store,
                s3_backend,
                config.mcp.blob_url_ttl_secs,
                blob_write,
            ) {
                Ok(mcp) => {
                    let mcp = Arc::new(mcp);
                    mcp.set_config(InternalMcpConfig {
                        port: config.mcp.port,
                    })
                    .await
                    .map_err(|e| anyhow::anyhow!("apply mcp config: {}", e))?;
                    match mcp.start().await {
                        Ok(addr) => {
                            log::info!("MCP endpoint on {}", addr);
                            log::info!("MCP bearer token: {}", redact_token(&mcp.get_token().await));
                            Some(mcp)
                        }
                        Err(e) => {
                            log::error!("failed to start MCP endpoint: {}", e);
                            log::warn!("relay sync listener stays up; MCP is disabled this run");
                            None
                        }
                    }
                }
                Err(e) => {
                    log::error!("failed to initialize MCP server: {}", e);
                    None
                }
            },
        }
    } else if config.mcp.enabled {
        // expose = "public": the endpoint was folded onto the main listener
        // before start; there's no separate listener to own or shut down.
        log::info!("MCP endpoint on the public HTTP listener at {}/mcp", http_origin(&bound));
        None
    } else {
        log::info!("MCP endpoint disabled in config");
        None
    };

    log::info!("press Ctrl-C to shut down");
    wait_for_shutdown_signal().await?;
    log::info!("shutdown requested");

    if let Some(mcp) = mcp {
        if let Err(e) = mcp.stop().await {
            log::warn!("MCP shutdown error: {}", e);
        }
    }

    server
        .stop()
        .await
        .map_err(|e| anyhow::anyhow!("failed to stop relay cleanly: {}", e))?;
    Ok(())
}

/// The post-write reload signal handed to both MCP paths: broadcast a
/// `DocEvent::Updated` so a running editor refreshes after an MCP write.
/// (The real-time CRDT merge rides the separate `on_doc_update` sink; this is
/// the coarse "something changed" nudge.)
/// Build the per-workspace MCP read limiter from config (JP-249). `None` when
/// `reads_per_sec == 0` (unlimited — loopback/self-host default escape hatch).
fn build_mcp_read_limiter(
    limits: &docushark_relay::config::LimitsConfig,
) -> Option<Arc<docushark_relay::server::WorkspaceWriteLimiter>> {
    if limits.reads_per_sec == 0 {
        None
    } else {
        Some(Arc::new(docushark_relay::server::build_workspace_limiter(
            limits.reads_per_sec,
            limits.reads_burst,
        )))
    }
}

fn make_doc_changed(server: &Arc<WebSocketServer>) -> Arc<docushark_relay::mcp::DocChangedSink> {
    let server_for_mcp = server.clone();
    Arc::new(move |workspace: &WorkspaceId, doc_id: DocId| {
        let server = server_for_mcp.clone();
        // JP-235: broadcast to the workspace that actually wrote (the request's
        // authenticated workspace), not a hard-coded `single_tenant()` — so the
        // reload nudge reaches the right editors on a multi-tenant public pod.
        let ws = workspace.clone();
        tokio::spawn(async move {
            server
                .broadcast_doc_event(&ws, &doc_id, DocEventType::Updated, None)
                .await;
        });
    })
}

/// JP-350: the MCP `delete_document` post-delete sink. Runs the same Deleted-event
/// broadcast + blob release the REST delete does (via the shared
/// `ServerState::after_doc_deleted`), so the tool and the HTTP handler behave
/// identically. Mirrors [`make_doc_changed`].
fn make_doc_deleted(server: &Arc<WebSocketServer>) -> Arc<docushark_relay::mcp::DocDeletedSink> {
    let server_for_mcp = server.clone();
    Arc::new(move |workspace: &WorkspaceId, doc_id: &DocId, former| {
        let server = server_for_mcp.clone();
        let ws = workspace.clone();
        let doc_id = doc_id.clone();
        tokio::spawn(async move {
            server.after_mcp_doc_deleted(&ws, &doc_id, former).await;
        });
    })
}

/// Map the `ws://` / `wss://` address `server.start()` returns to its HTTP
/// origin, for logging the public `/mcp` URL.
fn http_origin(bound: &str) -> String {
    if let Some(rest) = bound.strip_prefix("wss://") {
        format!("https://{rest}")
    } else if let Some(rest) = bound.strip_prefix("ws://") {
        format!("http://{rest}")
    } else {
        bound.to_string()
    }
}

/// AU-7 (JP-300): render an MCP bearer token for a log line without leaking it.
/// Startup logs ship to aggregators, so by default emit only a short suffix
/// fingerprint; the full token is shown only when the operator opts in with
/// `RELAY_SHOW_MCP_TOKEN` set truthy (the `--show-token` equivalent).
fn redact_token(token: &str) -> String {
    let reveal = std::env::var("RELAY_SHOW_MCP_TOKEN")
        .map(|v| matches!(v.trim(), "1" | "true" | "yes" | "on"))
        .unwrap_or(false);
    if reveal {
        return token.to_string();
    }
    let n = token.chars().count();
    let suffix: String = token.chars().skip(n.saturating_sub(4)).collect();
    format!("***{suffix} ({n} chars; set RELAY_SHOW_MCP_TOKEN=1 to reveal)")
}

/// Block until the process is asked to shut down. We wait on **both** SIGINT
/// (Ctrl-C, local dev) and SIGTERM (container orchestrators — Fly/Docker send
/// it on redeploy/scale-down) so the graceful path in `server.stop()` — which
/// runs the JP-36 final snapshot flush — actually fires in production. A
/// SIGINT-only wait would miss SIGTERM and lose edits accumulated since the
/// last snapshot tick.
async fn wait_for_shutdown_signal() -> anyhow::Result<()> {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        let mut sigterm = signal(SignalKind::terminate())?;
        tokio::select! {
            r = tokio::signal::ctrl_c() => r?,
            _ = sigterm.recv() => log::info!("received SIGTERM"),
        }
        Ok(())
    }
    #[cfg(not(unix))]
    {
        tokio::signal::ctrl_c().await?;
        Ok(())
    }
}

/// Polling fallback for the revocation transport (see
/// `relay/docs/api/revocation.md`). Loops at the configured cadence,
/// fetches new revocations since the last successful poll, and applies
/// them to the in-memory set. On any error, `since` is *not* advanced;
/// the next loop iteration retries.
async fn poll_revocations(
    url: String,
    bearer: String,
    interval: std::time::Duration,
    revocations: RevocationSet,
) {
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(10))
        .build()
        .expect("reqwest client");
    let mut since = chrono::Utc::now() - chrono::Duration::days(1);
    let mut ticker = tokio::time::interval(interval);
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        ticker.tick().await;
        let response = client
            .get(&url)
            .bearer_auth(&bearer)
            // Emit the JS-interoperable RFC3339 subset: `Z` suffix + millisecond
            // precision. Plain `to_rfc3339()` uses a numeric `+00:00` offset,
            // which some runtimes' `Date.parse` (e.g. workerd) reject, 400ing
            // the poll. `next_since` echoed back from the control plane is
            // re-normalised here too, so a populated batch can't re-break it.
            .query(&[("since", since.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))])
            .send()
            .await;
        let body = match response {
            Ok(r) if r.status().is_success() => r.json::<docushark_relay::auth::RevocationBatch>().await,
            Ok(r) => {
                log::warn!("revocation poll: HTTP {}", r.status());
                continue;
            }
            Err(e) => {
                log::warn!("revocation poll: {}", e);
                continue;
            }
        };
        match body {
            Ok(batch) => {
                if !batch.revocations.is_empty() {
                    log::info!("revocation poll: applied {} entries", batch.revocations.len());
                    revocations.revoke_many(&batch.revocations);
                }
                if let Some(next) = batch.next_since {
                    since = next;
                }
            }
            Err(e) => log::warn!("revocation poll: decode {}", e),
        }
    }
}
