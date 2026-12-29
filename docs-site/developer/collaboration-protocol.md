---
title: Wire Protocol & Building a Client
description: The wire contract for building your own DocuShark client — Yjs CRDT sync + awareness + auth over a WebSocket, and document CRUD over REST.
---

# Wire Protocol & Building a Client

Everything the editor does over the network is a public, documented contract, so
you can **build your own client** — an alternate editor, an offline companion, or
an integration. A client speaks two channels to the **standalone relay**
(`docushark-relay`): **Yjs CRDT sync + awareness + auth over a WebSocket**, and
**document CRUD over REST** (`/api/docs/*`, `/api/blobs/*`). The relay holds the
authoritative copy of each active document, merges every client's edits
conflict-free, and broadcasts the result.

You don't have to reimplement the merge: sync frames are standard `lib0`-v1 Yjs
sync bodies, so any Yjs client can speak them. The reference client is the editor's
own `UnifiedSyncProvider`.

## Architecture Overview

![Collaboration topology: two clients and the relay](/diagrams/collaboration-topology.svg)

### UnifiedSyncProvider

On the client, `UnifiedSyncProvider` (`/src/collaboration/`) drives the WebSocket
channel, which carries:

1. **CRDT sync** — Yjs document updates
2. **Awareness** — cursor positions, selections, presence
3. **Authentication** — a bearer token validated by the relay

Document CRUD (list / get / save / delete) is **not** on the WebSocket — it's
served by the relay's REST API (`/api/docs/*`, `/api/blobs/*`). The WebSocket is
dedicated to live editing.

## Wire Protocol

Messages are binary (`ArrayBuffer`). The first byte is the message-type tag.

::: warning
The TypeScript protocol (`/src/collaboration/protocol.ts`) and the Rust protocol
(`relay/src/server/protocol.rs`) must stay in sync. A mismatch causes silent data
corruption or dropped connections. Both pin `PROTOCOL_VERSION = 4`; wire-protocol
changes bump it on both sides with matching fixtures.
:::

### Message Types

| Tag | Name | Direction | Purpose |
|-----|------|-----------|---------|
| `0` | SYNC | Bidirectional | Yjs sync messages (step 1, step 2, update) |
| `1` | AWARENESS | Bidirectional | Cursor positions, selections, presence |
| `2` | AUTH | Client → Server | Bearer token (JWT) for validation |
| `7` | DOC_EVENT | Server → Client | Document created/updated/deleted notification |
| `8` | ERROR | Server → Client | Protocol or authorization error |
| `9` | AUTH_RESPONSE | Server → Client | Result of an AUTH request |
| `10` | JOIN_DOC | Client → Server | Join a document's CRDT room |
| `14` | SYNC_CHUNK | Client → Server | A fragment of a large SYNC frame |
| `15` | SYNC_CHUNK_ACK | Server → Client | Acknowledges a received chunk |
| `16` | HEARTBEAT | Bidirectional | Liveness heartbeat (additive, feature-detected — no `PROTOCOL_VERSION` bump) |

::: tip
Tags `3–6` (formerly `DOC_LIST` / `GET` / `SAVE` / `DELETE`) and `11–13` (formerly
`AUTH_LOGIN` / `DOC_SHARE` / `DOC_TRANSFER`) are **reserved** — those operations
moved to the REST API. The gaps are kept so old and new builds don't reuse a tag
with a new meaning.
:::

### Sync Flow

Connect to `/ws?protocolVersion=4`; a mismatch gets HTTP 426.

```mermaid
sequenceDiagram
  participant C as Client
  participant S as Relay

  C->>S: AUTH (JWT bearer token)
  S-->>C: AUTH_RESPONSE (ok / denied)
  C->>S: JOIN_DOC (document ID)
  C->>S: SYNC step 1 (client state vector)
  S-->>C: SYNC step 1 (authoritative state vector)
  C->>S: SYNC step 2 (missing updates)
  S-->>C: SYNC step 2 (missing updates, in reply to the client's step 1)
  Note over C,S: Fully synced — incremental updates from here
  C->>S: SYNC update (user edits)
  S-->>C: SYNC update (other users' edits)
  C->>S: AWARENESS (cursor moved)
  S-->>C: AWARENESS (other cursors)
```

A very large initial update (for example, replaying a long offline session) can
exceed the per-message size limit. The client splits such a frame into
`SYNC_CHUNK` messages that the relay reassembles into the original
`[SYNC | update]` frame.

## The relay is authoritative

The relay holds the authoritative document and merges every client's inbound
`SYNC` frames into it before rebroadcasting — so conflicts resolve by CRDT merge,
not last-write-wins, and a late-joining client gets correct state from its
`SyncStep1` reply. It also persists on its own (periodically and when the last
client leaves), so durability never depends on a particular client issuing a save.

From a client's side this is transparent: **send your updates, apply the ones you
receive, and let the relay be the source of truth.** The server-internal
persistence mechanics live in the OSS relay source, not this client contract.

## Yjs Integration

[Yjs](https://yjs.dev) provides the CRDT data structures behind conflict-free
merging. DocuShark maps its document model onto Yjs types:

- **Y.Map** for shape properties and metadata
- **Y.Map `settings`** for per-document settings, such as the document font: one
  JSON value per key. Write one key at a time, and keep the keys you don't know.
  A newer client adds settings without a protocol change, and the relay persists
  every key.
- **Y.Array** for shape ordering and collections
- Updates are compact binary diffs, not full snapshots

When a user edits, the change is applied to the local Yjs document, the binary
update is sent to the relay, and the relay applies it to the authoritative Y.Doc
and broadcasts it. Each client applies inbound updates to its local Yjs document,
and the Zustand stores update from there.

## Authentication

The relay is an **OIDC resource server**. It does not sign tokens or store
passwords — it **validates** RS256 JWTs:

1. The client obtains a token out-of-band from a trusted OIDC issuer.
2. The client sends it over the WebSocket as an `AUTH` message.
3. The relay validates the token against the issuer's JWKS (cached, with periodic
   refresh) and reads the workspace from the token's `wsp[]` claim.
4. `AUTH_RESPONSE` reports success or failure; authorized sessions proceed to
   `JOIN_DOC`.

Rotating signing keys at the issuer is picked up automatically within the JWKS
cache window — no relay restart required.

### Connection limits

The relay keeps one connection from holding up the others:

- **Authenticate first.** Until `AUTH` succeeds, the relay answers only `AUTH`
  and `HEARTBEAT` and ignores everything else. A connection that hasn't
  authenticated within 30 seconds is closed. Sending `JOIN_DOC` and the rest
  straight after `AUTH` is fine: the relay handles a connection's messages in
  order, so they arrive after authentication.
- **Sign in once.** `AUTH` on a connection that has already signed in is
  answered with an `AUTH_RESPONSE` whose `error` is `ERR_ALREADY_AUTHENTICATED`,
  and changes nothing: the connection keeps the session its first `AUTH` made.
  To sign in as someone else, or to another workspace, open a new connection.
- **A workspace can be full.** `AUTH` is refused with
  `ERR_WORKSPACE_CONNECTION_LIMIT` when the workspace has as many connections as
  it may, and with `ERR_EDITOR_LIMIT` when as many people are editing (see
  [Per-workspace limits](./token-format#per-workspace-limits)). The token is
  good: keep it, close the connection and try again later. The editor tries
  about every 30 seconds.
- **Keep reading.** A connection that stops taking delivery is dropped. A frame
  gets at least 30 seconds to reach the client, and a large one gets the time it
  would take at 32 KiB/s.
- **State requests are limited.** A `SyncStep1` is answered with up to the whole
  document, so it draws from a per-workspace bucket of its own, sized by the read
  quota (`reads_per_sec`/`reads_burst`) and separate from the write bucket. A
  connection with eight frames already waiting for it gets no more state until
  it catches up. A refused request gets `ERR_RATE_LIMIT`: back off and request
  again.
- **A join can be put off.** A relay that has to bring the document back from
  object storage, and can't read it, answers `JOIN_DOC` with `ERR_RATE_LIMIT`
  too: back off and join again. Any other refusal is final for the connection.

### Access to a document

`JOIN_DOC` is refused with `ERR_VIEW_FORBIDDEN` when the connection may not read
the document. A connection already joined is held to the same rule: when its
read access is taken away (its share is revoked or set to none, a document that
had no owner is given one, or a deleted document it stayed joined to is
restored, which brings it back unshared), the relay sends it an `ERROR` frame
with `ERR_VIEW_FORBIDDEN` and takes it off the document. From then on it gets none of
the document's updates or presence, and its `SyncStep1` isn't answered. The
connection stays open and signed in. Treat the frame as a refused join: stop
syncing the document.

A connection that can still read the document keeps it. One lowered from edit to
view goes on receiving updates, and each write it sends is answered with
`ERR_EDIT_FORBIDDEN` and isn't applied.

Two limits apply. A connection keeps the workspace role its token gave it at
`AUTH`: a workspace owner made a member goes on reading what an owner may until
the token expires or is revoked. And frames queued for a connection before its
access went, up to 100, still reach it.

### Closed workspaces

The relay's operator can close a workspace for good. From then on the relay
refuses it:

- `AUTH` for it is answered with an `AUTH_RESPONSE` whose `error` is
  `ERR_WORKSPACE_CLOSED`, and the relay then closes the connection with code
  `4410`, reason `workspace closed`. A `JOIN_DOC` in it gets the same close.
- A connection open in the workspace when it closes is closed the same way, at
  once. What the relay hadn't saved of its edits by then is not saved.
- REST requests for it are answered with `410` and
  `errorCode: WORKSPACE_CLOSED`, and MCP tool calls fail with
  `ERR_WORKSPACE_CLOSED`.

Code `4410` is final: a client shouldn't reconnect to that workspace.

## Offline Support

DocuShark is offline-first. Collaboration features degrade gracefully when the
network is unavailable.

### OfflineQueue

When the WebSocket is disconnected, save and delete operations are queued rather
than dropped:

```
User edits document → OfflineQueue stores the operation →
  Network reconnects → Queue processes in order → Relay receives the updates
```

### SyncStateManager

Coordinates the offline queue, the storage layer, and the connection state, with
automatic retry and exponential backoff.

### SyncQueueStorage

Persists the offline queue to **IndexedDB** so queued operations survive app
restarts. On launch, pending operations are processed once a connection is
established.

## The relay source

The relay is an OSS Rust crate (`relay/`, Axum + Tokio) — its message-type
definitions in `relay/src/server/protocol.rs` are the authority the TypeScript
`protocol.ts` must match. If you want the *server* internals rather than this
client contract — the authoritative Y.Doc, persistence, storage, REST routes —
read the crate directly, or see [Self-Hosting](./self-hosting) to run one.
