---
title: App Token Format
description: The JWT claim shape the relay expects — required claims, the workspace claim, validation order, and JWKS caching.
---

# App Token Format

The relay is an **OIDC resource server**. It does not mint tokens. It verifies tokens issued by whatever external issuer it has been pointed at.

Operators choose an OIDC issuer — Auth0, Cognito, Keycloak, dex, Authelia, ZITADEL, or a hosted Supabase-style backend — and point the relay at its JWKS URL. The relay does the rest.

## Configuration

`relay.toml` `[auth]` section. **Required** — `relay serve` refuses to
start until `issuer`, `jwks_url`, and `audience` are set. There is no
default signing secret; the relay never mints tokens.

```toml
[auth]
issuer = "https://auth.example.com"
jwks_url = "https://auth.example.com/.well-known/jwks.json"
audience = "docushark-relay"
# Optional, RFC 8707. This pod's resource URI — the value advertised by
# /.well-known/oauth-protected-resource (typically "{origin}/mcp").
resource = "https://relay.example.com/mcp"
```

- `issuer` is checked against the JWT `iss` claim.
- `jwks_url` is fetched on startup, cached in memory, refreshed in the background. See *JWKS caching + failure mode* below.
- `audience` is checked against the JWT `aud` claim.
- `resource` *(optional, RFC 8707)* — when set, a token is accepted if its
  `aud` matches **either** `audience` **or** `resource`. This lets an issuer
  resource-bind a token to a specific pod (minting `aud = [resource, audience]`)
  while remaining accepted by relays that only know the shared `audience`.
  Unset means only `audience` is accepted. Env override: `RELAY_JWT_RESOURCE`.

## Signing algorithm

`RS256`. The JWKS endpoint must publish RSA public keys.

Other algorithms are not accepted. In particular:
- `HS256` is rejected (no shared secret model in the modern surface).
- `none` is rejected (obviously).
- `ES256` / `EdDSA` are not currently accepted; if you need them, open an issue with the use case.

## Claim shape

```json
{
  "iss": "https://auth.example.com",
  "sub": "user-or-account-id",
  "aud": "docushark-relay",
  "wsp": [
    { "id": "ws_01H...", "role": "owner",  "region": "yyz" },
    { "id": "ws_02H...", "role": "member", "region": "yyz" }
  ],
  "iat": 1716240000,
  "exp": 1718832000,
  "jti": "tok_01H..."
}
```

### Required claims

| Claim | Meaning |
| -- | -- |
| `iss` | Must equal the configured issuer. |
| `sub` | Opaque user identifier from the issuer. The relay stores this on documents the user creates. |
| `aud` | Must match the configured `audience` (default `docushark-relay`) or, if set, the configured `resource` (RFC 8707). May be a single string or an array; an array is accepted if any element matches. |
| `iat`, `exp` | Standard issued-at + expiry. Tokens past `exp` are rejected. |
| `jti` | Unique token identifier. Used for revocation lookups (see [Token Revocation](./revocation)). |

### Workspace claim (`wsp`)

`wsp` is an array of workspace memberships. Each entry has:

- `id` — workspace identifier the user belongs to.
- `role` — one of `owner`, `member`, `viewer`. Relay enforces role on document operations.
- `region` — region code the workspace is bound to (e.g. `yyz`, `ord`, `nrt`, `fra`). It must equal the relay's region (`relay serve --region` or `RELAY_REGION`; default `default`). A mismatch is refused on REST (403), MCP (401) and the WebSocket (`AUTH_RESPONSE` error).

Each entry may also carry **optional** per-workspace limit fields. When
present they are authoritative; when absent the relay falls back to its
`[tenancy.limits]` config (see [Per-workspace limits](#per-workspace-limits)).
The relay enforces the raw numbers in the claim and does not interpret them.

- `quota_bytes` — integer storage-byte quota for the workspace. New blob
  uploads / growing document saves past this return **HTTP 507**.
- `editor_limit` — integer cap on the people editing at once: those with an
  **editor** (role `owner`/`member`) connection, each counted once by `sub`,
  however many tabs and devices they use. Viewers are never counted against it.
- `connection_limit` — integer cap on all live connections, editors and viewers
  together. One below the editor limit is raised to it.
- `max_doc_bytes` — integer ceiling on a single document's serialized JSON
  size. A REST document write over it returns **HTTP 413** with a typed
  `DOC_TOO_LARGE` body; an MCP write returns `ERR_DOC_TOO_LARGE`. Bounds one
  document's memory/transfer/snapshot footprint, independent of the quota.

```json
{ "id": "ws_01H...", "role": "owner", "region": "yyz", "quota_bytes": 262144000, "editor_limit": 2, "connection_limit": 40, "max_doc_bytes": 10485760 }
```

Single-workspace deployments may still ship a one-entry `wsp` array — the shape is fixed.

### Optional claims

- `org_id` — string identifier for an organization (parent of multiple workspaces). Optional; useful for organizations migrating from the legacy auth surface.
- Issuer-specific claims (e.g. `email`, `name`) are tolerated but ignored.

## Validation order

For each incoming request bearing a token, the relay:

1. Parses the JWT (rejects malformed tokens with `401`).
2. Looks up the signing key in the JWKS cache by `kid`. Refuses unknown `kid` (`401`).
3. Verifies the RS256 signature.
4. Checks `iss` and `aud` against configured values.
5. Checks `exp` is in the future and `iat` is not absurdly in the future (60s skew tolerance).
6. Checks `jti` is not in the revocation set (see [Token Revocation](./revocation)).
7. For workspace-scoped operations: matches the requested workspace against `wsp[].id` and applies role.
8. For region-scoped connections (WebSocket): matches the relay's configured region against `wsp[].region` for the requested workspace.

A failure at any step results in a `401` (or `403` if the workspace/region check fails; `503` while the JWKS cannot be used).

## JWKS caching + failure mode

- **In-memory cache, refreshed every 5 minutes** in the background. The periodic refresh never blocks a request. Cached keys stay until a successful refresh replaces the key set.
- **An unknown `kid`** triggers one debounced refresh, so a newly rotated key is picked up without waiting for the next tick. The request waits for that refresh, up to the 10-second fetch timeout.
- **If the JWKS endpoint is unreachable,** the relay keeps validating with the keys it last fetched, so an issuer outage doesn't knock a running relay offline.

During an outage:

- A token signed with a cached key is accepted for as long as the relay keeps running.
- A token whose `kid` isn't cached is refused. Within one hour of the last successful fetch, REST and MCP answer `401` and the WebSocket an `AUTH_RESPONSE` error. After that hour REST answers `503`; MCP still answers `401`, and the WebSocket an `AUTH_RESPONSE` error.
- The cache lives in memory. A restart, including a stop when an idle machine scales to zero, starts with an empty cache. The relay waits up to 10 seconds for a first fetch before it listens, then refuses every token until a fetch succeeds: a well-formed one with `503` on REST, `401` on MCP and an `AUTH_RESPONSE` error on the WebSocket.

To stop accepting a key, remove it from the issuer's key set: the next successful refresh drops it. The new set must still hold at least one usable key, because a fetch with none keeps the previous cache; to withdraw the only key, publish its replacement in the same set. While the endpoint is unreachable, only a restart drops a cached key, and the relay then refuses every token until the endpoint is back. Revoking tokens doesn't help against a leaked key: revocation goes by token id, and whoever holds the key can sign new tokens.

## Tenancy modes

The relay has two operating modes selected in `relay.toml` `[tenancy]`:

```toml
[tenancy]
# "shared" | "dedicated" — default "dedicated".
mode = "dedicated"
# Required when mode = "dedicated" and you need to pin to a
# specific workspace id. Blank in the default `relay init` template
# (which pins to the legacy "default" workspace).
workspace_id = ""

[tenancy.limits]
writes_per_sec = 40
writes_burst = 80
max_ws_connections_per_workspace = 25
max_ws_payload_bytes = 1048576
```

- `mode = "shared"` — multi-tenant. Routes by the JWT workspace claim. Used by hosted deployments serving many workspaces from one process.
- `mode = "dedicated"` — single-tenant. The relay refuses any token whose workspace claim does not match the configured `workspace_id` (or the legacy `"default"` value when `workspace_id` is blank). Mismatches return HTTP `403` with body `"forbidden"` — no leak of the expected workspace.

`relay init` defaults to `dedicated` with the workspace id blank — safe-by-default for self-hosters.

`--tenancy=shared|dedicated` and `--tenancy-workspace=<id>` on `relay serve` override the `[tenancy]` block.

## Per-workspace limits

The `[tenancy.limits]` block configures per-workspace traffic limits, enforced for every authenticated connection:

| Field | Meaning |
| -- | -- |
| `writes_per_sec` | Token-bucket refill rate. Applies to WS CRDT sync frames that carry writes and to MCP write tools; a state request (SyncStep1) that the relay answers doesn't draw from it. Over-quota WS frames are dropped with an `ERR_RATE_LIMIT` reply, and the client should back off and re-sync (the editor re-joins the document); over-quota MCP calls return HTTP `429` with `Retry-After`. |
| `writes_burst` | Token-bucket capacity. Short spikes up to this size pass through without throttling. |
| `max_ws_connections_per_workspace` | Per-workspace cap on authenticated WS connections, editors and viewers together. `0` = unlimited; relays without the `connection_limit` claim refuse every connection at `0`. Fallback for the JWT `connection_limit` claim. |
| `max_ws_payload_bytes` | Per-frame payload size cap. An over-cap frame gets `ERR_MESSAGE_TOO_LARGE` and the connection stays open; more than three drop it. Send large updates as `SYNC_CHUNK` frames. |
| `storage_quota_bytes` | Per-workspace storage-byte quota. `0` = unlimited. Fallback for the JWT `quota_bytes` claim. |
| `max_editors_per_workspace` | Per-workspace cap on the people editing at once. `0` = unlimited. Fallback for the JWT `editor_limit` claim. |
| `max_doc_bytes` | Per-document serialized-JSON size ceiling. `0` = no ceiling. Fallback for the JWT `max_doc_bytes` claim. Also raises the doc-route HTTP body limit (128 MiB floor + 25% slack over the configured cap) — a claim minted far above the pod's configured cap may hit the transport limit before the typed 413, so keep pod config ≥ the largest claim you mint. |

The values shown are the defaults; self-hosters can override any field. `storage_quota_bytes` and `max_editors_per_workspace` default to `0` (unlimited) so a self-host deploy is unconstrained out of the box.

### Effective limit resolution

For `quota_bytes` / `editor_limit` / `connection_limit` / `max_doc_bytes`, the **effective limit is the JWT claim value if present, else the config fallback**. A resolved `0` (from either source) means unlimited. An effective `connection_limit` below the effective `editor_limit` is then raised to it. This lets a control plane mint absolute per-workspace numbers in the token while self-hosters rely on `[tenancy.limits]`.

### Storage enforcement (`507`)

Storage is a *level* read live from server state — no persisted counter. The metered total is **blob bytes (full-size-per-grant attribution) + document JSON bytes** (each document's serialized size, recorded at write time; binary sidecars and recovery points are operational copies and are never metered). A blob upload (`POST /api/blobs/:hash`) or document save (`PUT /api/docs/:id`) returns **HTTP 507 Insufficient Storage** when the projected workspace total would exceed the effective `quota_bytes`.

The document gate is **delta-aware**: only a save that *grows* the document and lands over quota is refused — shrinking or equal-size saves and deletes always succeed, so a caller can always dig out of an over-quota state by removing content. A re-upload of an already-stored blob hash adds 0 (dedup) and is never refused. Collaborative (CRDT) flushes are never refused — the edits are already merged; an over-ceiling flush is only logged and counted (`relay_doc_over_cap_snapshots_total`). Existing data stays **readable** when over quota (`GET` is unaffected) — only new writes are refused. Note the metered document size is the *stored* (pretty-printed) serialization, which is slightly larger than a compact wire body.

### Editor cap (`ERR_EDITOR_LIMIT`)

When a workspace has an effective `editor_limit`, the Nth + 1 **person** to connect as an editor (role `owner`/`member`) is refused at auth with `ERR_EDITOR_LIMIT` on the `AUTH_RESPONSE`. People are told apart by the token's `sub`: somebody who is editing already can open more tabs and devices, and gives up their place when the last of them closes. **Viewers (role `viewer`) are never refused on this axis.** The connection limit below still applies to everyone.

Tokens that share a `sub` count as one person, so a relay that gives everyone the same one has only the connection limit.

### Connection limit (`ERR_WORKSPACE_CONNECTION_LIMIT`)

Each open connection costs the relay a task, a send queue and a share of every broadcast, whoever holds it, so the effective `connection_limit` bounds how many a workspace has at once. It counts every authenticated WS connection, editors and viewers together: a tab or a device, not a person. The Nth + 1 is refused at auth with `ERR_WORKSPACE_CONNECTION_LIMIT` on the `AUTH_RESPONSE`.

It is never below the editor limit, or editors could not reach theirs: with an `editor_limit` of 40 and a connection limit of 25, the relay lets 40 connect. Viewers count towards it too, so set it above `editor_limit` to leave room for them.

A refusal on either limit says nothing against the token. Keep it, close the connection, and try again later at an easy pace. A place comes free when a connection closes, or when the token of one that went silent expires. Limits are checked at sign-in only, so a token minted with a lower one closes nothing that is already open.

## Usage endpoint

`GET /api/v1/usage` returns the **calling token's own** workspace usage and effective limits (JSON, camelCase). The workspace is resolved from the validated JWT exactly like `/api/docs`, so a caller can never read another workspace's numbers. `null` quota/limit means unlimited.

```json
{ "storageBytes": 12345678, "docBytes": 345678, "blobBytes": 12000000, "storageQuota": 262144000, "maxDocBytes": 10485760, "activeEditors": 1, "editorLimit": 2, "activeConnections": 3, "connectionLimit": 40 }
```

The response carries counts only — no document ids and no content.
`storageBytes` is the combined meter (`docBytes + blobBytes`); the halves ride
alongside so clients can render a split. `maxDocBytes` is the effective
per-document ceiling (`null` = none), letting a client warn before a write is
refused with 413. `activeConnections` counts editors and viewers, and
`connectionLimit` is the limit it is held to.

## Token lifetime guidance

- App tokens issued by an external control plane should have a TTL of 30 days or less. The relay refuses a token whose lifetime (`exp` − `iat`) exceeds 90 days. Below that, a shorter lifetime narrows the revocation window.
- Refresh-token flow is the issuer's responsibility — the relay never sees refresh tokens.

## No legacy / password auth

The relay does not mint tokens, store passwords, or expose `/api/auth/login`-style endpoints. The pre-v1 HS256 + bcrypt surface was removed when the relay became a pure OIDC resource server. Self-hosters point `[auth].issuer` / `[auth].jwks_url` at any OIDC provider (Keycloak, dex, Authelia, ZITADEL, Supabase, or a hosted control plane) — see the relay README for a setup recipe.
