# docushark-relay

Standalone collaboration server for DocuShark clients. Owns:

- **WebSocket sync** (`/ws`, Yjs CRDT + presence)
- **REST API** (`/api/docs/*`, `/api/blobs/*`)
- **MCP HTTP endpoint** (`http://localhost:9877/mcp`) for IDE / agent integrations
- **OIDC token validation** — RS256 JWTs verified against an external
  issuer's JWKS; the relay never mints tokens or stores passwords
- **Document + blob storage** (filesystem, content-addressed for blobs)

The Tauri desktop becomes a pure client in v2 — local documents stay
on the user's machine, anything collaborative goes through a relay.
Self-hosted is free and trivial to run; a managed tier is on the
roadmap.

## One-command run (Docker)

```bash
docker build -t docushark/relay -f relay/Dockerfile relay/
docker run --rm \
  -v "$PWD/data:/data" \
  -p 9876:9876 \
  -p 9877:9877 \
  docushark/relay
```

The container runs `relay serve` (see the `CMD` in the Dockerfile). Without
`/data/relay.toml` the relay logs a warning and uses built-in defaults plus
`RELAY_*` variables. It will not start until `issuer` and `jwks_url` are set,
in the file or via `RELAY_JWT_ISSUER` and `RELAY_JWT_JWKS_URL`: create the
file with `relay init` (below) and fill in the `[auth]` OIDC fields, or set
the variables. The relay validates external OIDC tokens against the issuer's
JWKS — it never mints or signs tokens, so there is no signing key.
**Do not commit `/data/relay.toml` to any repo: it may hold operational
secrets (`revocation_push_bearer` / `revocation_polling_bearer`).**

> Note: the bundled CMD reads `/data/relay.toml`. To create it, run
> `relay init` once on a fresh volume:
>
> ```bash
> docker run --rm -v "$PWD/data:/data" docushark/relay init --config /data/relay.toml
> ```

Ports:

| Port | What | Bind |
|------|------|------|
| 9876 | HTTP + WebSocket (sync, REST API) | configurable, default `0.0.0.0` |
| 9877 | MCP HTTP endpoint | loopback by design — proxy/SSH-forward if you need it remote |

### Stopping

On SIGTERM or SIGINT the relay stops taking connections and asks each client
to close (WebSocket close code 1012, "service restart"). It keeps merging what
a client sent until that client closes, for up to 1.5 s. It then saves every
open document and, with an R2 mirror, waits up to 3 s for the mirror to flush.
The whole stop stays within 4.5 s: a drain that ran long shortens the flush.
Clients reconnect on their own, with a randomized backoff, once a relay is
back.

So give the relay at least 5 s between the signal and a hard kill. Docker's
`docker stop` allows 10 s and systemd's default `TimeoutStopSec` is 90 s; a
platform with a shorter grace period needs it raised.

## Bare-metal install (systemd)

```bash
# 1. Build
cd relay && cargo build --release

# 2. Install binary + user
sudo install -m 0755 target/release/relay /usr/local/bin/relay
sudo useradd --system --home /var/lib/docushark-relay \
     --shell /usr/sbin/nologin docushark-relay
sudo install -d -m 0750 -o docushark-relay -g docushark-relay \
     /var/lib/docushark-relay

# 3. Roll a config
sudo -u docushark-relay /usr/local/bin/relay init \
     --config /var/lib/docushark-relay/relay.toml

# 4. Service
sudo install -m 0644 relay.service /etc/systemd/system/docushark-relay.service
sudo systemctl daemon-reload
sudo systemctl enable --now docushark-relay
sudo systemctl status docushark-relay
```

## Development

From the repo root, the easiest path is:

```bash
task dev:relay:init   # one-shot: writes ./relay/relay.toml
task d                # launches the relay and the Tauri client side-by-side
```

Or directly against the crate:

```bash
cd relay
cargo build
cargo test                                # unit + integration tests
cargo run -- init                         # writes a starter ./relay.toml
cargo run -- serve                        # listens on :9876 + :9877
```

`relay init` writes a starter `relay.toml`. Before `relay serve` will
start, fill in the `[auth]` block to point at your OIDC issuer (see
**Authentication** below) — there is no built-in user store to seed.

`relay serve` accepts `--port`, `--data-dir`, and `--region` flags that
override the corresponding values in `relay.toml`. CLI overrides win.
Settings can also come from `RELAY_*` environment variables (see
[Configuration → Environment variables](#environment-variables)) — handy
for containerized deploys that ship no `relay.toml`.

For **fully-local development** against a control plane running on
loopback, point `[auth]` at it and use the on-disk store — no S3/R2 needed:

```toml
[auth]
issuer = "http://localhost:3000"
jwks_url = "http://localhost:3000/.well-known/jwks.json"
audience = "docushark-relay"

[storage]
backend = "filesystem"   # blobs + docs under ./data

[server]
network_mode = "localhost"
```

`http` JWKS is accepted only for **loopback** JWKS URLs; any remote JWKS URL
must be `https`. Keep `relay.toml` out of version control — it is
git-ignored and created per-machine by `relay init`.

## Authentication

The relay is a pure **OIDC resource server**. It validates RS256 JWTs
against a JWKS URL you point it at; it does not mint tokens, register
users, or store passwords. Bring any OIDC issuer:

- **Self-host:** Keycloak, dex, Authelia, ZITADEL, or Supabase Auth.
- **DocuShark Cloud:** the hosted control plane is the issuer.

Point `[auth]` at the issuer's discovery values:

```toml
[auth]
issuer = "https://auth.example.com"
jwks_url = "https://auth.example.com/.well-known/jwks.json"
audience = "docushark-relay"
```

Tokens must carry a `wsp[]` workspace claim (`{ id, role, region }`).
Claim shape, validation order, and JWKS caching behaviour are specified
in [`docs/api/token-format.md`](docs/api/token-format.md). Revocation
(push + polling transports) is in [`docs/api/revocation.md`](docs/api/revocation.md).

## Configuration

A `relay.toml`. The `[auth]` block is **required** (see
**Authentication**); everything else has defaults.

```toml
[server]
port = 9876
# "lan" binds 0.0.0.0; "localhost" binds 127.0.0.1.
network_mode = "lan"

[storage]
backend = "filesystem"   # or "s3": see [storage.s3] and RELAY_R2_*
path = "data"            # relative to working directory.

[auth]
issuer = "https://auth.example.com"
jwks_url = "https://auth.example.com/.well-known/jwks.json"
audience = "docushark-relay"
# Optional revocation transports (see docs/api/revocation.md):
# revocation_push_bearer = "<shared secret for POST /api/v1/internal/revoke>"
# revocation_polling_url = "https://control-plane.example.com/api/v1/revocations"
# revocation_polling_bearer = "<shared secret>"
# revocation_polling_interval_seconds = 60

[mcp]
enabled = true
port = 9877
```

Unknown keys are rejected at parse time so typos surface loudly
instead of being silently dropped.

### Environment variables

Every load-bearing setting can also be supplied via a `RELAY_*`
environment variable. This is aimed at containerized deploys: set the
env and the relay runs with **no `relay.toml` at all**. Precedence is
**CLI flag > env var > `relay.toml` > built-in default**, so env values
override the file but an explicit CLI flag still wins. Malformed values
(a non-numeric port, an unknown mode) fail fast at startup.

This table is the canonical inventory — a drift test
(`tests/env_reference.rs`) fails the build when the code reads a
`RELAY_*` name that has no row here.

| Variable | Overrides |
|---|---|
| `RELAY_PORT` | `[server].port` |
| `RELAY_NETWORK_MODE` | `[server].network_mode` (`localhost`/`lan`) |
| `RELAY_DATA_DIR` | `[storage].path` |
| `RELAY_STORAGE_BACKEND` | `[storage].backend` (`filesystem`/`s3`; a complete `RELAY_R2_*` credential set auto-selects `s3`) |
| `RELAY_R2_ENDPOINT` | `[storage.s3].endpoint` |
| `RELAY_R2_BUCKET` | `[storage.s3].bucket` |
| `RELAY_R2_REGION` | `[storage.s3].region` (default `auto`) |
| `RELAY_R2_ACCESS_KEY_ID` | `[storage.s3].access_key_id` (a key that may read, write, delete and list the bucket's objects: on AWS, without `s3:ListBucket`, an object that isn't there reads as one that can't be read, and a new workspace never opens) |
| `RELAY_R2_SECRET_ACCESS_KEY` | `[storage.s3].secret_access_key` |
| `RELAY_R2_KEY_PREFIX` | `[storage.s3].key_prefix` |
| `RELAY_R2_PUT_TTL_SECS` | `[storage.s3].put_ttl_secs` (presigned upload URL lifetime) |
| `RELAY_R2_GET_TTL_SECS` | `[storage.s3].get_ttl_secs` (presigned download URL lifetime) |
| `RELAY_R2_BIND_UPLOADS` | `[storage.s3].bind_uploads` (default `false`): bind each upload link to the file it is made for. The link signs the file's SHA-256 (`x-amz-checksum-sha256`) and a nonce (`x-amz-meta-upload-nonce`), so storage takes only the file's own bytes; finalize checks the checksum storage kept, and takes the caller as the sender when the nonce is theirs; for anyone else, finalize and `HEAD /api/blobs/:hash` ask the read rule. The nonce is signed with a key derived from `secret_access_key`, so changing that key while uploads are under way makes editors send those files again. Needs storage that checks the checksum on a presigned PUT and returns it on a HEAD with checksum mode on, as R2 and S3 do. **Leave it off with storage that doesn't:** a member's upload link could then overwrite a file someone else stored, although finalize refuses (409 `upload_unverified`) to record bytes storage didn't check. `cargo test bound_upload_link_against_live_endpoint -- --ignored`, with `RELAY_TEST_S3_*` set, checks yours. Browser uploads also need the bucket's CORS policy to allow both headers on a PUT |
| `RELAY_JWT_ISSUER` | `[auth].issuer` |
| `RELAY_JWT_JWKS_URL` | `[auth].jwks_url` |
| `RELAY_JWT_AUDIENCE` | `[auth].audience` |
| `RELAY_JWT_RESOURCE` | `[auth].resource` (RFC 8707 resource indicator advertised by MCP OAuth discovery) |
| `RELAY_REVOCATION_BEARER` | `[auth].revocation_push_bearer` (the control plane's shared bearer: the revocation push, the internal workspace hooks, and `/metrics`, which then answers only a request carrying it; unset or empty, the hooks are off and `/metrics` stays open) |
| `RELAY_REVOCATION_POLLING_URL` | `[auth].revocation_polling_url` |
| `RELAY_REVOCATION_POLLING_BEARER` | `[auth].revocation_polling_bearer` |
| `RELAY_MCP_ENABLED` | `[mcp].enabled` |
| `RELAY_MCP_PORT` | `[mcp].port` |
| `RELAY_MCP_EXPOSE` | `[mcp].expose` (`local` = loopback-only, `public` = folded onto the main listener) |
| `RELAY_MCP_BLOB_URL_TTL_SECS` | `[mcp].blob_url_ttl_secs` (lifetime of presigned blob GET URLs minted by the MCP `get_file` tool; s3 backend only) |
| `RELAY_TENANCY_MODE` | `[tenancy].mode` (`shared`/`dedicated`) |
| `RELAY_TENANCY_WORKSPACE` | `[tenancy].workspace_id` |
| `RELAY_STORAGE_QUOTA_BYTES` | `[tenancy.limits].storage_quota_bytes` (fallback cap when a token omits the limit claim; `0` = unlimited) |
| `RELAY_MAX_EDITORS_PER_WORKSPACE` | `[tenancy.limits].max_editors_per_workspace` (fallback cap on the people editing at once; `0` = unlimited; a workspace's connection limit is never below it) |
| `RELAY_MAX_BLOB_BYTES` | `[tenancy.limits].max_blob_bytes` (per-blob size ceiling) |
| `RELAY_MAX_DOC_BYTES` | `[tenancy.limits].max_doc_bytes` (fallback per-document serialized-JSON size ceiling when a token omits the `max_doc_bytes` claim; enforced on REST/MCP document writes — 413 with `DOC_TOO_LARGE` on REST, `ERR_DOC_TOO_LARGE` on MCP; collab flushes are never refused, only counted; `0` = no ceiling; also raises the doc-route HTTP body limit above its 128 MiB floor) |
| `RELAY_PUBLISH_MAX_BYTES` | `[tenancy.limits].publish_max_bytes` (ceiling on a document's public projection artifact, `POST /api/docs/:id/publish` — 413 / `PUBLISH_TOO_LARGE` with the cap echoed in the body; a refused republish never invalidates the previously published snapshot; `0` = no ceiling; default 10 MiB) |
| `RELAY_MAX_CONFIG_BYTES` | `[tenancy.limits].max_config_bytes` (ceiling on a workspace's style-profile registry, `PUT /api/v1/style-profiles` — 507; the registry also counts toward `storage_quota_bytes`, so this is only the structural guard against the sidecar being used as unaccounted storage; `0` = no ceiling; default 2 MiB) |
| `RELAY_MAX_CONCURRENT_BLOB_UPLOADS` | `[tenancy.limits].max_concurrent_blob_uploads` (bounds worst-case upload RAM: permits × max blob bytes) |
| `RELAY_BLOB_GC_GRACE_SECS` | `[tenancy.limits].blob_gc_grace_secs` (orphaned-blob reclaim delay; default 300, also shields the upload→save window; `0` = reclaim immediately) |
| `RELAY_BLOB_ORPHAN_SCAN` | `[tenancy.limits].blob_orphan_scan` (startup scan for stranded blob files: none readable, nothing refers to them, no reclaim pending, older than an hour. `log` (default) reports them in the log and on `/metrics`; `reclaim` also releases them through the grace; `off` skips the scan. With object storage it lists only the workspaces whose bookkeeping is on this machine) |
| `RELAY_BLOB_INGEST_ALLOWED_HOSTS` | `[tenancy.limits].blob_ingest_allowed_hosts` (comma-separated URL-ingest allowlist) |
| `RELAY_SNAPSHOT_INTERVAL_SECS` | `[sync].snapshot_interval_secs` (Y.Doc → JSON flush cadence; `0` disables the timer) |
| `RELAY_BINARY_PERSISTENCE` | `[sync].binary_persistence` (binary Y.Doc sidecar on snapshot; default on) |
| `RELAY_POISON_GUARD` | `[sync].poison_guard` (hydrate sanity + N→0 backup; default on) |
| `RELAY_DOC_CACHE_MAX_BYTES` | `[sync].doc_cache_max_bytes` (working-set cache cap driving LRU eviction; `0` disables). An evicted document comes back from object storage on its next use, but its recovery points don't: they live only on the volume, so its version history starts again empty |
| `RELAY_VERSION_INTERVAL_SECS` | `[sync].version_interval_secs` (minimum spacing between automatic recovery-point captures while a doc is edited; `0` disables periodic capture) |
| `RELAY_VERSION_RING` | `[sync].version_ring` (recovery points retained per document; the images and files a retained point refers to are kept until it goes, so a restore brings them back) |
| `RELAY_ENFORCE_PRIVATE_DOCS` | `[permissions].enforce_private_docs` (gate document access on the owner/share set; **default on** — set `0` for workspace-wide access) |
| `RELAY_REGION` | the `--region` value (used to enforce `wsp[].region`) |
| `RELAY_TOMBSTONE_TTL_DAYS` | deleted-id tombstone retention window (no toml key; default 30) |
| `RELAY_SHOW_MCP_TOKEN` | diagnostic only: print the static MCP token unredacted in CLI output (truthy values) |
| `SENTRY_DSN` | **optional**, and off unless set — send errors and panics to a Sentry-compatible endpoint. No DSN, no client, no network; there is no default endpoint compiled in. See `src/observability.rs` |
| `SENTRY_ENVIRONMENT` | label for events from this deployment (defaults to `RELAY_REGION`, else `unknown` — never guesses `production`). Ignored without `SENTRY_DSN` |

## What's *not* here

Phase 20 keeps the self-hosted relay deliberately small. Out of
scope:

- Postgres or other database storage
- TLS termination (run behind nginx / Caddy / Traefik)
- SSO / SAML / SCIM
- Horizontal scaling, sharding, replication
- Audit log dispatcher / webhooks

A managed tier handles these. The self-hosted shape stays "single
binary, single config file, one volume."

## Trust model

- Access is gated by RS256 JWTs from your configured OIDC issuer. The
  relay trusts the issuer's JWKS; rotate signing keys at the issuer and
  the relay picks them up within the JWKS cache TTL (5 min) without a
  restart. Revoke a leaked token by `jti` via the revocation transports;
  the relay keeps revocations on its volume, so they hold across restarts.
- The MCP endpoint binds to 127.0.0.1 by default — it carries write
  capability against relay-stored documents and has its own bearer
  token. If you need it remotely, SSH-forward port 9877, or set
  `[mcp] expose = "public"` to serve `/mcp` on the main listener, which
  refuses the static token and accepts only JWTs.
- The relay holds no password material. User lifecycle, MFA, and session
  management are the issuer's responsibility.
