# AGENTS.md

This file provides guidance to any AI coding agents such as OpenCode, GitHub Copilot, Claude Code, Cursor, etc. when working with code in this repository.

## Project Overview

**DocuShark** is a high-performance diagramming and whiteboard application built with TypeScript, React, and Canvas API, targeting 10,000+ shapes at 60fps. Prioritizes correctness, extensibility, and performance. Runs as both a web app (Vite) and a desktop app (Tauri with Rust backend), with a standalone Rust relay server (`docushark-relay`) for multi-user collaboration, JWT auth, and MCP.

> The project was previously named **Diagrammer**. The OSS engine and the user-facing product are now both **DocuShark**; the Diagrammer name is retired. Some inline comments still reference the old name — they're being cleaned up incrementally and are safe to update on sight.

### Cloud Provider Icon Licensing
This tool includes official service icons for AWS, Azure, and Google Cloud.
Icons are used **solely for architectural diagrams and technical documentation**, in accordance with each provider’s permitted‑use guidelines.  
All trademarks and rights remain with their respective owners.

## Backwards Compatibility & Document Safety

DocuShark is currently **pre-GA** on `master` — there are no shipped stable releases or users with v2-format documents in the wild. The v1 Diagrammer GitHub releases were retired with the brand collapse and are not part of the current compatibility surface.

The distributable artifacts carry **independent SemVer** — they ship and version on their own cadence, not in lockstep: the editor/desktop app (`package.json` / `tauri.conf.json`, currently `1.x-beta`) and the relay crate (`relay/Cargo.toml`, currently `1.x-beta`, whose major tracks the `/api/vN` REST major). Each build self-reports its identity (version + git SHA + build time); the relay exposes this at `/version` + the `relay_build_info` metric, the editor in Settings → About. "v2" elsewhere refers to the **document-format generation** (Diagrammer v1 → DocuShark v2), not an app version.

### What this means right now (pre-GA, `-beta` pre-releases)

- **Breaking changes are allowed** if a tested document migration in `/src/migrations/` lands in the same change. The bar is "no developer or future user is surprised by silent data loss," not "the wire/storage format is frozen."
- Migrations must be **idempotent**, **logged**, and **tested** against a fixture of the pre-change format. Format changes go through `src/migrations/documentMigrations.ts`: bump `DOCUMENT_VERSION` in `src/types/Document.ts`, write a pure `migrateVNToVN1`, append it to `MIGRATIONS`, and add an old-format fixture to `documentMigrations.test.ts`.
- Wire-protocol changes still bump `PROTOCOL_VERSION` in both `src/collaboration/protocol.ts` and `relay/src/server/protocol.rs`, with matching fixtures under `relay/tests/protocol-fixtures/`.

### What this means at GA (the first stable release and after)

Once a stable (non-`-beta`) release ships:

- **Document format**, **wire protocol**, and **storage keys** are frozen within a major version. Breaking changes require a major-version bump.
- Deprecated APIs stay functional for at least one major-version cycle, with `Deprecation` warnings in code and release notes.
- Shape types are never removed — only marked deprecated and kept rendering.

### Always-on document safety rules (pre-GA and post-GA)

- **Never lose data**: if a field is removed or renamed, migrate it to the new structure.
- **Version tracking**: documents have a `version` field — bump it and add a migration in `/src/migrations/`.
- **Test migrations**: every document format change needs tests with old-document fixtures.
- **Blob references**: never orphan blobs. There are exactly **two** reference shapes — a raw hash under a key literally named `blobRef`, or the `blob://<hash>` grammar **anywhere inside a string** (prose stores HTML, so its refs are substrings). Anything storing a blob must use one of them or the GC will sweep it. `deriveBlobReferences` / `collectBlobReferences` (`src/storage/AssetBundler.ts`) is the **only** client walker — don't write a second one; its relay twin is `collect_blob_references` (`relay/src/api.rs`), and both are pinned by `relay/tests/blob-ref-fixtures/`. Add a fixture case when reference patterns change (JP-494). On the relay a blob is kept while a document, a kept version (DSK-271) or a published copy (DSK-296) in its workspace refers to it: all three are checked in `is_referenced` (`relay/src/server/blobs.rs`), which both release and the startup scan for stranded files (DSK-64) ask. Anything new that reads a workspace's blobs must join that check, or the GC deletes what it shows.
- **Settings**: new settings have defaults that preserve existing behavior.
- **Store changes**: new fields are optional with sensible defaults so partial in-memory state can be hydrated from older snapshots without crashing.
- **Readers before writers** (DSK-235): older builds stay in use for a while: a cached PWA, a second tab, the production editor while staging moves ahead. So a new stored shape type, node attribute or field ships the code that *reads* it at least one production release before the code that *writes* it, and that older build must keep it intact.
  - **Shapes:** a type the build doesn't know gets the stand-in from `src/shapes/UnknownShape.ts`. It measures the shape from `x`, `y` (the centre), `width` and `height`, outlines it, and can't create one. So a new shape type must carry those four fields, and keep any other geometry relative to `x`/`y`: then an older build can place, move and cull it.
  - **Prose:** y-prosemirror builds a node from the attributes its schema declares. When a build rewrites that node (a label write-back, an edit to it, a new block type around it), the shared copy loses every attribute that build doesn't declare. Declare a new attribute (default `null`) in the reader release, in both the editor extension and the relay's `prose_html.rs` and `prose_parse.rs`, before anything writes it. Add a case to `relay/tests/prose-fixtures/cases.json`.
  - **Document settings** (DSK-246): a per-document setting goes in `settings`, the JSON object and the Y.Doc map of that name, one JSON value per key (`src/store/documentSettingsStore.ts`, `relay/src/sync/settings.rs`). Every build carries the whole object, keys it doesn't know included, so a new setting needs no reader release. Its value must still degrade on a build that doesn't know it: a font, for example, is a CSS font-family list ending in a generic family.

## Technology Stack

- **Runtime**: Bun (package manager and JS runtime — not Node.js)
- **Desktop**: Tauri v2 (Rust shell: windows, file system and bundled docs; a client of the relay)
- **Language**: TypeScript (strict mode), Rust (Tauri shell and relay)
- **UI Framework**: React 18+ (UI chrome only — canvas rendering is pure Canvas 2D API)
- **State Management**: Zustand with Immer middleware
- **Collaboration**: Yjs CRDTs over WebSocket
- **Rich Text**: Tiptap (ProseMirror wrapper)
- **Spatial Indexing**: RBush (R-tree)
- **Build**: Vite (frontend), Cargo (Rust)
- **Testing**: Vitest (jsdom environment, globals enabled)

## Development Commands

```bash
# Install dependencies
bun install

# The desktop crate bundles the offline docs. Build them once.
cd docs-site && bun install && bun run build:offline && cd ..

# Development server (web only)
bun run dev

# Type checking
bun run typecheck

# Run all tests (watch mode)
bun run test

# Run all tests once
bun run test --run

# Run a single test file
bun run test src/engine/Camera.test.ts

# Run tests with Vitest UI
bun run test:ui

# Build for production (web)
bun run build

# Tauri desktop development (requires Rust toolchain)
bun run tauri:dev

# Build desktop application
bun run tauri:build

# Check Rust backend compiles
cargo check --manifest-path src-tauri/Cargo.toml

# Run Rust tests (desktop)
cargo test --manifest-path src-tauri/Cargo.toml

# Run Rust tests (relay)
cargo test --manifest-path relay/Cargo.toml --locked
```

A `Taskfile.yml` is also available for use with [Task](https://taskfile.dev/) — `task check` runs the typecheck and the frontend and desktop tests; it skips the docs build and the relay tests, which CI also runs.

### Tauri Requirements

Desktop development requires Rust toolchain (via [rustup](https://rustup.rs/)) and platform-specific dependencies (see [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/)).

## TypeScript Configuration

- **Path alias**: `@/*` maps to `./src/*` (configured in both `tsconfig.json` and `vite.config.ts`)
- **Strict flags beyond standard `strict: true`**: `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noPropertyAccessFromIndexSignature`, `noUnusedLocals`, `noUnusedParameters`, `noImplicitReturns`
- These flags mean: index access returns `T | undefined`, optional properties must use `undefined` explicitly, and all variables/params must be used

## Testing

Tests use Vitest with jsdom environment. Config is inline in `vite.config.ts` (no separate vitest config file). Test globals (`describe`, `it`, `expect`) are available without imports.

Test files live alongside source code with `.test.ts` suffix:
- `/src/math/` — Vec2, Mat3, Box, geometry (204 tests)
- `/src/engine/` — Camera, InputHandler, Renderer, SpatialIndex, HitTester
- `/src/store/` — DocumentStore, SessionStore, PageStore, HistoryStore, connectionStore
- `/src/shapes/` — Shape handlers and utilities (bounds, transforms)
- `/src/collaboration/` — Protocol, UnifiedSyncProvider, OfflineQueue, SyncStateManager
- `/src/storage/` — RelayDocumentCache, TrashStorage
- `/src/types/` — Document model types (Document, DocumentRegistry, DocumentSettings, RichText, Field) and validation

## Architecture Layers

```
React UI Layer (Toolbar, PropertyPanel, LayerPanel, SettingsModal)
    ↓
Bridge Layer (CanvasContainer.tsx - mounts canvas, forwards events)
    ↓
Engine Core (Camera, Renderer, InputHandler, ToolManager, SpatialIndex, ShapeRegistry, HitTester)
    ↓
Store Layer (Zustand stores — see below)
    ↓
Storage Layer (localStorage for state, IndexedDB for blobs via BlobStorage)
    ↓
Tauri Backend (src-tauri/ — native file system, windowing; a client of the relay)
```

### Store Separation

Zustand stores are split by responsibility:

**Core stores** (`/src/store/`):
- **DocumentStore**: Shape data, connections, groups — the single source of truth for document content
- **SessionStore**: Selection, camera state, active tool, cursor — ephemeral UI state. The engine moves its own camera (wheel, Pan tool, keys) and tells the store once per drawn frame (`Engine.syncCameraToStore` via the Renderer's frame-start hook), so UI that reads the camera keeps up; don't sync it anywhere else
- **HistoryStore**: Undo/redo: per-page snapshots for local documents; the Yjs `UndoManager` in a collaboration session
- **PageStore**: Diagram pages and their order; writing pages are in `richTextPagesStore`
- **PersistenceStore**: Document save/load, auto-save, localStorage management

**Collaboration stores** (`/src/store/` and `/src/collaboration/`):
- **connectionStore**: WebSocket connection state, auth status, reconnection
- **collaborationStore**: Session management, remote users
- **presenceStore**: Real-time cursor and selection state from other users
- **relayDocumentStore / userStore**: Relay-stored (workspace) documents and authentication (relayDocumentStore was renamed from teamStore/teamDocumentStore)
- **documentRegistry**: Unified document index for local/remote/cached documents

**Feature stores**: Theme, style profiles, color palettes, icon library, shape libraries, settings, notifications, UI preferences — each in its own file under `/src/store/`.

### Storage Layer

Hybrid storage: localStorage for document metadata and preferences, IndexedDB for binary blobs.

`/src/storage/BlobStorage.ts` provides content-addressed storage using SHA-256 hashing with automatic deduplication and reference counting. `BlobGarbageCollector` cleans up orphaned blobs.

Additional storage utilities:
- **RelayDocumentCache**: IndexedDB cache for offline access to relay-stored documents with LRU eviction
- **TrashStorage**: Soft-delete with configurable retention for document recovery
- **AtomicFileWriter**: Write-to-temp-then-rename pattern for crash-safe file operations
- **StorageQuotaMonitor**: Proactive storage usage monitoring with warnings
- **AssetBundler**: Embeds blob:// references as base64 for document transfer over network

### Collaboration Architecture

Real-time multi-user editing runs through the **standalone relay** (`relay/`, Axum + Tokio) — the Tauri host no longer runs a collaboration server; the desktop app is a pure client. Clients connect via `UnifiedSyncProvider`, which carries CRDT sync (Yjs) + awareness + JWT auth over the WebSocket; document CRUD is REST, not the WebSocket.

**Critical**: The TypeScript protocol (`/src/collaboration/protocol.ts`) must stay in sync with the Rust protocol (`relay/src/server/protocol.rs`) — both pin `PROTOCOL_VERSION = 4`. Live tags: SYNC (0), AWARENESS (1), AUTH (2), DOC_EVENT (7), ERROR (8), AUTH_RESPONSE (9), JOIN_DOC (10), SYNC_CHUNK (14), SYNC_CHUNK_ACK (15), HEARTBEAT (16). Tags 3–6 (old DOC_LIST/GET/SAVE/DELETE) and 11–13 are **reserved** — those operations moved to REST.

**Authoritative relay Y.Doc (JP-34):** the standalone relay (`relay/src/sync/`)
now holds an authoritative server-side `Y.Doc` (the `yrs` crate) per active
document. On `JOIN_DOC` it hydrates every page from the JSON snapshot
and answers the joining client's `SyncStep1` with authoritative state; inbound
SYNC frames are applied to the Y.Doc and rebroadcast to peers. This makes the
relay the source of truth (removing whole-document last-write-wins) — it is a
**behavior** change only: the wire frames are unchanged lib0-v1 sync bodies and
`PROTOCOL_VERSION` does **not** move. The relay Y.Doc's shared types
must keep mirroring `src/collaboration/YjsDocument.ts`: per page, the
`shapes:<pageId>` map, the `shapeOrder:<pageId>` array and the `prose:<pageId>`
fragment; per document, the `metadata` and `settings` maps, and the
`references`, `fields`, `prosePages` and `canvasPages` maps, each with its order
array (`referenceOrder`, `fieldOrder`, `prosePageOrder`, `canvasPageOrder`). One
root only the relay writes: the
`agentProse` map (`relay/src/sync/agent_prose.rs`, DSK-14), page id → { block id
→ ms }, the prose blocks an MCP write created, changed or moved, for the editor
to highlight until they're seen. It's flattened to the JSON's `agentProse`, read
from the page before and after each write, and older builds ignore it. **Persistence (JP-36):** the relay flattens
each dirty Y.Doc back to its JSON snapshot on a configurable interval
(`[sync] snapshot_interval_secs`, default 10), on last-client eviction, and on
graceful shutdown (SIGINT/SIGTERM) — keeping `serverVersion` and emitting no
`DocEvent`, so durability no longer depends on a client REST save. Since JP-340
the flatten writes **every** page's shape surface back to its `pages[id]` object
(not just the active page's), so a live page-switch mid-session no
longer risks dropping the other pages' edits.

**Blocking work and the async workers:** on a one-CPU machine tokio has one
async worker, which serves every socket and request, so blocking work on it
holds everyone up. On that one worker, a sequence with no await inside also
runs with nothing else of the relay landing in it, and several rely on that:
a join's read of the stored body and its hydration, a leave's snapshot and
eviction, the sweeper's volume-cache pass (victims picked, then their files
deleted) and its orphan reclaim (grants checked, then the blob deleted). Don't
move MCP tool calls or the sweeper to tokio's blocking pool before each
document's (and blob's) changes are serialized: landing inside those
sequences, they lost acknowledged writes. The proxy upload's content hash,
work on bytes the request owns, does run there (`spawn_blocking`). A document
hydrates outside the registry's lock (`DocRegistry`): callers of one document
take turns (the first reads its stored body and hydrates, the rest share its
handle, and a read or an eviction of it waits for that hydration), and other
documents aren't held up; a pass that must reach or spare the documents being
opened lists them with `open_or_opening`. A delete closes the document's live
handle holding the document's save lock once the store has removed its body
(`LiveDocuments`), also when a later step of it fails, so a document later
restored over its id opens from its own body. A snapshot writes its sidecar
and body holding that lock too, and only while its handle is still the
registry's current one (`DocRegistry::is_current`): a handle a sweep listed
before the delete writes nothing. A document created or restored over an id
starts without a sidecar left under it, here and in object storage. A document
closes once no client is joined to it and nothing is left unsaved, decided
holding its turn with the client map read (`DocRegistry::close_if_unchanged`),
so a join waits for the close and opens it afresh: the last leave flushes and
closes it, and the sweep closes one a leave left open. A sweep that panics
leaves its document dirty and doesn't end the sweeper.

**Only the sharing routes change who can read a document:** a document's owner,
its name and its shares change through `POST /api/docs/:id/share`,
`POST /api/docs/:id/transfer` and the control plane's `purge-member` and
`retain-members` alone. Each reads the stored body and writes it back holding
the document's save lock (`DocumentStore::hold_for_access`), and the two routes
check the caller's right holding it. Every other write keeps the ones stored
when it writes, under the same lock: a save, a snapshot, a restore, the
collection route, an MCP edit. A delete takes the lock too, so no write under
way puts a deleted document back. A client's save is settled by the store
holding the lock (`DocumentStore::save_client_document`): a new document is its
creator's and starts unshared, one that exists needs the caller's write access,
and a restore clears the tombstone only once the document is stored, in the
same hold: one refused on the way leaves the document deleted, and no other
save lands before it.

**One connection can't hold up the others (DSK-232):** the relay never waits on
a client while holding the shared client map, and drops a connection that stops
reading. Until it authenticates, a connection may send only `AUTH` and
`HEARTBEAT`, for at most 30 seconds. State requests (`SyncStep1`) draw from a
per-workspace bucket of their own, sized by the read quota, and stop while a
connection has a backlog. A connection signs in once: `AUTH` on a signed-in
connection is answered `ERR_ALREADY_AUTHENTICATED` and changes nothing.

**Read access holds on an open connection:** `JOIN_DOC` checks read access, and
every path that changes who may read a document calls
`ServerState::recheck_readers` once the change is stored: the share and
transfer routes, a save that creates the document (a deleted one restored
comes back its restorer's and unshared, and its delete left its connections
joined), and the control plane's `purge-member` and `retain-members`, for every
document they rewrote, even when another's write failed. The
connections that may no longer read it leave it and are told
`ERR_VIEW_FORBIDDEN`, as a refused join is; a state request (`SyncStep1`) checks
read access too. Anything new that changes a document's owner or shares must
call it, or a connection joined before the change keeps receiving the document.
Two limits: a connection keeps the workspace role it signed in with, so one
whose role is lowered keeps what the old role let it read until its token
expires or is revoked; and frames already queued for it (up to 100) still
reach it.

**Offline-first architecture**:
- **OfflineQueue**: Queues save/delete operations when disconnected, processes on reconnect
- **SyncStateManager**: Coordinates queue, storage, and connection state with auto-retry
- **SyncQueueStorage**: IndexedDB persistence for durability across app restarts

### Coordinate System

All coordinate transforms flow through the Camera class. Never manually apply pan/zoom.

```
Screen Space (canvas pixels)
  → camera.screenToWorld(point) → World Space (infinite 2D plane)
  → worldToLocal(point, shape)  → Local Space (for rotated shapes)
```

### Shape System

Shapes are plain data objects. Behavior is implemented via the **ShapeRegistry pattern**:
- Each shape type registers handlers for: `render`, `hitTest`, `getBounds`, `getHandles`, `create`
- `getHandler` never throws: a type the build doesn't know (written by a newer version) gets the stand-in from `UnknownShape.ts`. Ask `hasHandler` whether a type is known.
- Shape data extends `BaseShape` interface with type-specific properties
- No methods on shape objects — all behavior is external
- Shape metadata (`/shapes/ShapeMetadata.ts`) provides property definitions for dynamic PropertyPanel rendering

Shape library tiers: basic shapes (Rectangle, Ellipse, Line, Text, Connector, Group), flowchart shapes (`/shapes/library/`), UML shapes, and user-created custom libraries (stored in IndexedDB).

### Tool Architecture

- Tools are state machines responding to normalized input events (`NormalizedPointerEvent` with both screenPoint and worldPoint)
- One tool active at a time via ToolManager
- Tools receive `ToolContext` with the camera, hitTester, requestRender and accessor functions, not the stores
- Tools can render overlays (selection boxes, guides) in screen space

## Critical Implementation Rules

- **Coordinate transforms**: Always use `camera.screenToWorld()` / `camera.worldToScreen()`. Never manually apply pan/zoom.
- **State mutations**: All document mutations through Immer. Never mutate state directly. DocumentStore is the single source of truth.
- **Canvas rendering**: React handles UI chrome only. Canvas rendering uses requestAnimationFrame in Engine core. Apply camera transform once per frame. Implement viewport culling.
- **Hit testing**: Use SpatialIndex (RBush) for candidates, then precise hit test. Respects z-order (`shapeOrder` array). Rebuild spatial index when shapes change.
- **Top-level order**: `shapeOrder` holds only what's drawn at the top level; a group's children are drawn through its `childIds`. An order from outside the store (a shared document, a snapshot) goes through `resolveDrawOrder`, which draws every shape exactly once. Don't compare an incoming order with the current one: undoing a group legitimately adds to it.
- **Incoming shapes**: a shape from the Y.Doc replaces the store's copy (`replaceShape`), never merges. It is one whole value there, so a field it has lost is simply absent, and a merge would keep that field and write it back with the next edit.
- **Input handling**: InputHandler normalizes mouse/touch/pen. Handle pointer capture on down, release on up. Prevent default on wheel events.
- **Prose attribute renderers**: an extension attribute's `renderHTML` returns a fresh object with fixed keys, such as `{ 'data-x': String(value) }`, never a value taken from the document. Tiptap 2's `mergeAttributes` turns an own `__proto__` key into inherited DOM attributes, `onerror` included (GHSA-cp6q-959q-f8rh, fixed only in Tiptap 3). `src/tiptap/attributeRenderers.test.ts` checks every renderer.
- **Platform boundary**: only `src/platform/` imports `@tauri-apps/*`; `src/platform/importBoundary.test.ts` enforces this.

## MCP (Model Context Protocol) Integration

The MCP server lives in the standalone relay at `relay/src/mcp/` (it was
extracted from `src-tauri/` along with the rest of the sync server). It lets
external MCP clients (Claude Code/Desktop, Cursor, Zed, etc.) create and
manipulate documents over an HTTP endpoint (default `127.0.0.1:9877/mcp`,
gated by a bearer token — the static MCP token or a relay JWT). The full tool
reference is **`relay/docs/mcp/README.md`** — keep it in sync when changing the
surface.

The surface is no longer shape-only: an agent can `create_document`, write
prose (`set_prose`/`add_prose_page`, Markdown → HTML), restructure an outline
(`get_outline`/`insert_section`/`restructure_outline`), and build diagrams
(`add_shape`/`add_shapes`/`connect`/`update_shape`, plus `generate_diagram` for
a whole node/edge graph). A document carries both a canvas (`pages` → shapes)
and prose (`richTextPages`, HTML).

**Two-tier document model — enforced, not advisory:**

- **Relay documents** (relay-stored under `relay_documents/workspaces/<ws>/docs/`).
  Writable via MCP and scoped to the request's workspace (static token →
  `single_tenant`; JWT → its `wsp` claim). Writes broadcast `DocEvent::Updated`
  so a running app reloads.
- **Local documents** (renderer-owned, mirrored read-only into the
  per-workspace layout). Read-only via MCP under all conditions — enforced
  server-side by `reject_if_local` in `relay/src/mcp/tools.rs`, not a UI
  toggle. The mirror lets clients *review* personal documents without mutating
  them.

**When adding MCP tools that write,** call `ctx.relay` (never `ctx.local`),
guard with `reject_if_local`, and persist through `mutate_with_retry` so the
optimistic-concurrency (`serverVersion`) check protects live collaborators.
A write that puts content into a live document passes the blobs it adds (what
it writes, less what the shape, item or page it replaces held) to
`refuse_unreadable_blobs` first (`mutate_with_retry` does it for cold writes),
so a document never comes to refer to a file its caller can't read, unless
the caller sent its bytes within the last day (`BlobStore::record_possession`,
recorded wherever the relay takes a file's bytes from a caller). Prose is read
with `blobs_in_prose`, which parses only when `may_hide_blob_uri` says the
string could hide a reference.
The existing write tools are the reference pattern.

**When adding a path that reads a file by its hash** (REST or MCP), ask
`api::caller_can_read_blob` (`api::blob_read_allowed` from the MCP tools)
before giving the bytes or a URL, and refuse with the answer for a hash that
isn't stored. The rule passes a caller who sent the bytes within the last day,
or who can read a document that refers to the file
(`BlobStore::docs_referencing`, a reverse index of the recorded references).
`GET /api/blobs/:hash`, `download-url`, the `upload-url` shortcut and
`get_file` are the reference pattern. `HEAD /api/blobs/:hash` still tells any
member whether the workspace stores a file: editors send a file again when it
says no. With bound uploads (`[storage.s3] bind_uploads`), a finished upload
counts as sending the file, so HEAD asks the rule too, and so does `finalize`
for a file the caller's own link didn't store.

**When extending the DSL adapter** (`relay/src/mcp/adapter.rs`), keep field
names and defaults in sync with the TS handlers in `src/shapes/*.ts`
(DEFAULT_SHAPE_STYLE / DEFAULT_RECTANGLE / etc.). Drift will show up as a
diff between MCP-created shapes and toolbar-created shapes.

## Code Style

1. **No `any` types** — Use `unknown` and type guards
2. **Immutable updates** — Enforced by Immer
3. **Pure functions** — Shape handlers should be pure where possible
4. **Small, focused files** — One clear responsibility per file
5. **Explicit over implicit** — Verbose, clear code over clever shortcuts
6. **Test the math** — Vec2, Mat3, Box, geometry functions require unit tests

## Implementation Status

Active and future work is tracked in the project's internal board, not in this repo. Completed phases live in `docs-site/developer/roadmap.md`.

## Keeping docs-site Current

`docs-site/` (VitePress) is published, public documentation — treat it as part of the feature, not an afterthought. When a change adds, renames, moves, or removes user-facing behavior (a Settings tab, a shortcut, a guide-level workflow), update the relevant `docs-site/guide/` page in the **same PR**. The guide is one page per job (Start here, Start with what you do, Write, Draw, Organize, Share and collaborate, Make it yours, Export and import, Keyboard shortcuts) and each reads top to bottom, so add a section to the page a feature belongs to rather than a new page. If a page or section moves, keep its old URL working in `docs-site/.vitepress/redirects.ts`; `scripts/docs-guides.test.ts` checks every link, anchor and redirect. UI copy and settings structure drift fast — grep `docs-site/` for the old name before renaming or relocating anything customer-visible, and don't assume an existing doc page is still accurate just because it exists.

The **Build** section (`docs-site/developer/`, customer-facing label "Build") is the same deal for **developers**: when a change adds, renames, or removes an **extension surface** (a shape/tool/UI-panel API — `ShapeRegistry`, `ToolManager`, `PanelExtensions`) or a **public API** surface (a REST route, an MCP tool, a token/wire-protocol field), update the matching `docs-site/developer/` page in the **same PR**, and grep `docs-site/developer/` for a renamed symbol before you rename it. The Build section is scoped to **extend + integrate**; engine-core and relay CRDT/sync *internals* are deliberately **not** a documented extension surface, so a change there updates AGENTS.md + the OSS Spec, **not** Build. Where a Build reference page is a hand-maintained duplicate of a `relay/docs/*` source (the MCP tool list, token format), a drift-guard test pins it — keep both in sync or the guard fails CI.

Where content can be derived from source instead of hand-maintained (shape/icon catalogs, tool lists, anything enumerable in code), prefer a VitePress build-time data loader (see `docs-site/guide/shape-libraries.data.ts`) over a hand-written page — hand-maintained reference content goes stale silently and nobody notices until a reader does.

Customer-facing docs (`guide/`, `tutorials/`) use product terminology only — e.g. "workspace," never "relay" (the internal sync-server component name; that belongs in `developer/` only, where it's the correct technical term). Self-hosting/deployment content lives under `docs-site/developer/self-hosting.md`, explicitly labeled **Future** (not officially supported) — don't reintroduce it as an aside in `guide/` or `tutorials/` pages.

## UI Layout

The editor shell is driven by the **layout manager** in `src/ui/layout/`. The
top-level structure is a flex row of dockable panels around the canvas, with
an optional in-app titlebar above the toolbar when the user opts into custom
window chrome.

```
┌─────────────────────────────────────────────────────┐
│  TitleBar (28px, OPTIONAL — opt-in custom chrome)   │
├─────────────────────────────────────────────────────┤
│  Unified Toolbar (~44px)                            │
│  [Documents][Name] … [View][Layout][Share][Tools]   │
├─────────────────────────────────────────────────────┤
│  Page strip (~36px): writing tabs │ diagram tabs    │
│                  [+ Page][All pages][Pages sidebar] │
├───────┬─────────────┬──────────┬────────────────────┤
│ Pages │  Document   │  Canvas  │  Properties|Layers │
│ (side-│  (Docked-   │          │  (one panel, two   │
│  bar, │   Panel,    │          │   tabs; docked OR  │
│  opt- │   left|     │  Layers  │   fly-out; left|   │
│  in)  │   right|    │ (floats, │   right|hidden per │
│       │   hidden)   │ Relaxed) │   layout)          │
├───────┴─────────────┴──────────┴────────────────────┤
│  Status Bar (coords, zoom, shape count, tool)       │
└─────────────────────────────────────────────────────┘
```

### Properties and Layers: one panel, two tabs (DSK-26)

Where Layers docks on Properties' side, it's a tab of Properties' panel;
`layersPlacement` (`src/ui/layout/layersPlacement.ts`) is the one rule, read by
App, Settings → Layout, the layout previews and **Show layers**:

- `tab`: Properties shows as a side panel on Layers' side. `PropertyPanel`'s
  frame (width, resize handle) hosts the tab row (`SidePanelTabs`) and, on the
  Layers tab, `<LayerPanel embedded />`. In a flyout, the tab row is the
  flyout's header (`headerTitle`) and each tab has a rail button
  (`railButtons`).
- `panel`: Properties is hidden or on the other side, so Layers gets its own
  `DockedPanel`/`FlyoutPanel`, as the Pages sidebar does.
- `overlay`: Relaxed and the phone shell keep the floating panel in the canvas.

The tab is remembered per device (`uiPreferencesStore.sidePanelTab`); in a
flyout, a selection or More opens Properties. A new tab joins `SidePanelTabId`
and `useSharedPanelTabs`. The Layers list keeps its open groups and scroll in
`sessionStore`, because a flyout unmounts its body on every close.

Two rules keep a visible list cheap during a drag, both measured: the list
subscribes to `layerListKey` (what its rows draw), never to the whole shape
map; and `useAutoSave` notifies its callers (App among them) only when the save
status changes, or every edit re-renders the whole app.

### Pages: the strip and the sidebar (DSK-263)

Every page has a tab in **one page strip** under the toolbar, in all four
layouts (`src/ui/pages/PageStrip.tsx`): writing pages, a divider, then
diagrams, the PDF's order. The layout decides what's on screen; the strip only
chooses the page, and `openPage(kind, id)` opens it in the view it needs
(Relaxed switches Write/Canvas; the docked layouts show the document panel for
a writing page; a diagram leaves the writing view's full screen). Use
`openPage` for every page switch a person makes, never a store's
`setActivePage` alone.

- **Lit tabs** (`pagesOnScreen.ts`): a tab is lit while its page is on screen,
  so two light up where the text and the canvas both show. The *current* page
  (the one on the view last worked in) is what the page keys and F2 act on.
- **Tab keys** are `kind:id` (`tabKey.ts`): a writing page and a diagram can
  share a page id, so the strip never finds a tab by page id alone.
- **Each kind's tabs** live in `useWritingTabs` (groups, rename, drag, menus)
  and `useDiagramTabs`; `PageTabStrip` is the scroll shell (one tab stop,
  arrow keys, keeps the current tab in view).
- **The Pages sidebar** is the `navigator` panel, shown as "Pages" (the id
  keys stored layout overrides, so it stays). `pagesPlacement.ts` is the one
  rule: wide windows dock it in the strip's place when it's turned on for the
  layout; narrower ones keep the strip and lay the sidebar over the page on
  request (`sessionStore.pagesOverlayOpen`, closed by `openPage`); a phone in
  Relaxed has the page bar instead (DSK-261); full screen hides both.
- **Full screen** is `sessionStore.editorFullscreen`: its button ends the
  strip in Relaxed (the top bar has no room for it), and sits in the document
  panel's slim header in the docked layouts (beside Hide editor).
- **Keys and palette:** `page.next` / `page.prev` walk the whole print order
  (`Alt+PgDn` / `Alt+PgUp`, plus `Ctrl+PgDn` / `Ctrl+Tab` in the desktop app),
  `page.rename` is F2, and the palette lists pages through
  `registerResultSource` (`src/ui/palette/`), as it does documents.
- **The mirror dialogs** (Notion picker, Add subpages) open by event in
  `MirrorDialogsHost`, mounted once in App.

### Four named layouts

The four layouts in `src/ui/layout/modes.ts` run from writing-first to
everything docked. They are levels of tooling, not audiences: one person may
switch between them as the work changes.

| Mode | Document | Canvas | Properties | Tagline (`modes.ts`) |
|------|----------|--------|------------|----------------------|
| `relaxed` (default) | primary (reading column) | secondary, focus switch | hidden (on request) | Writing-first. Canvas one tap away. |
| `designer` | hidden, toggle | dominant | fly-out (auto-collapse) | Canvas-first. Document one tap away. |
| `technician` | left, split | split | fly-out (auto-collapse) | Balanced split. Panels fly out on demand. |
| `power` | left, split | split | docked, pinned | Everything visible. Tightest density. |

Switch via the **layout selector** chip in the toolbar, `Cmd+Shift+1..4`, or
the command palette ("Switch to … layout"). Zen is a backlog item (Linear).

A selection shows the **selection bar** on the canvas (`src/ui/selectionBar/`);
its More opens Properties in the fly-out layouts, which then follows the
selection until closed (`sessionStore.propertiesRequested`). With the bar off in
Settings, every selection opens the fly-out instead.

In **Relaxed** the document editor is the *primary* region (a centered reading
column), not a sidebar. A `Write · Split · Canvas` segmented control
(`RelaxedFocusControl`, toolbar-only in Relaxed; also `Cmd+Shift+\` and a
command-palette entry) switches focus between prose-only, prose + secondary
canvas, and canvas-primary. The focus is ephemeral app-level state
(`sessionStore.relaxedFocus`); `resolveRegions(mode, focus, band)` in
`modes.ts` maps it (plus the viewport band from `useBreakpoint`) to which region
is primary — a `compact` viewport forbids split, the single-pane shape a future
mobile (PWA) layout reuses.

**Paper Mode** (DSK-48, `src/paper/`): the **Paper** toggle beside the focus
control shows the prose as the PDF's pages. It lays the document out with the
export's own paginator (`src/utils/pdfExport/paginate.ts`), so the breaks are
the PDF's; `PaperModeExtension` turns them into decorations and `fitPages`
sizes each page and draws the gaps and footers. The page setup is the
document's `page` setting, shared with the PDF export. A change to the PDF's
layout or text metrics changes Paper Mode too: keep `paper-mode.css` in step
with `PDF_STYLE`.

Text the document's font can't draw (Chinese, Japanese, Korean) falls back to
Noto Sans SC or KR (`src/utils/pdfExport/fallbackFonts.ts`; `FallbackDoc`
splits a string into runs by font). The layout measures those fonts from
`fallbackMetrics.json`, never from the files, so Paper Mode never downloads
them and only an export that needs one fetches it. After changing a fallback
font, run `bun run scripts/gen-pdf-fallback-metrics.ts`; its test fails
until the table matches. jsPDF can't draw anything outside the BMP, so emoji
become small pictures the browser draws (`emoji.ts`); scripts that need
shaping (Arabic, Hebrew, the Indic scripts) are left out, and the export
reports what it left out.

Diagrams go into the PDF as vectors (`src/utils/pdfExport/diagramVectors.ts`):
the shapes' own handlers draw through `pdfCanvasContext` (`pdfCanvas.ts`), an
adapter over jsPDF's `context2d` that fills its gaps (paths, arcs,
transparency, dashes, text metrics and alignment, images). Shapes build their
paths with `new RecordedPath()` (`src/shapes/path/RecordedPath.ts`), never
`new Path2D()`: a native path can't be replayed onto jsPDF, and
`noNativePath2D.test.ts` fails on one. A label with characters no PDF font has
is drawn as a picture of that label. If a diagram fails part-way,
`drawShapesAsVectors` takes back what it drew and the diagram is placed as a
picture instead.

Every export draws through the shapes' handlers, so a shape looks the same on
screen, in a PNG, a PDF and an SVG: `drawExport` (`src/utils/exportUtils.ts`)
is the one drawing; PNG runs it on a canvas, the PDF on `pdfCanvasContext`, and
SVG on `svgCanvasContext` (`src/utils/svgExport/svgCanvas.ts`), a canvas
context that writes SVG. There is no per-shape export code: a new shape needs
only its handler.

### Persistence model

Layout is an **app-level** concern — a single active mode for the whole editor,
not keyed per document. All layout state lives in the `layout` slice on
`uiPreferencesStore` (`docushark-ui-preferences` localStorage key, version 14):

- `defaultMode` — the single active layout for the app.
- `modeOverrides[mode][panelId]` — user customization deltas scoped per
  layout. Moving Properties to the left in Technician does not move it in
  Power.
- `customChrome` — opt-in for the in-app TitleBar; reload required to apply.

(An earlier design kept a per-document `perDoc` map here; it coupled UI prefs to
document identity and was removed in the v3 migration. A document that needs to
*suggest* a layout should carry that in its own isolated metadata, not this UI
slice.)

### Key components

- `src/ui/layout/types.ts` — `LayoutMode`, `PanelId`, `DockSide`, `PanelState`,
  `LayoutState`. Source of truth for the contract.
- `src/ui/layout/modes.ts` — `LAYOUT_PRESETS` table + `resolvePanelState`
  merger + labels / descriptions. Pure data, no React.
- `src/ui/layout/useLayout.ts` — hooks: `useActiveLayoutMode`,
  `useActivePanelState`, `useLayoutActions` (infers current doc + mode at
  call time). Most UI consumes these.
- `src/ui/layout/FlyoutPanel.tsx` — rail + slide-out overlay; respects
  `prefers-reduced-motion`, traps focus when expanded. Used by Properties
  in Designer + Technician unless pinned.
- `src/ui/layout/DockedPanel.tsx` — resizable wrapper for the Document
  panel; writes drag-induced width back to `modeOverrides`.
- `src/ui/layout/LayoutSelector.tsx` — toolbar chip with thumbnail-preview
  dropdown. Footer hosts the custom-chrome toggle and "Customize layout…"
  link to Settings.
- `src/ui/layout/PanelChromeWrapper.tsx` + `PanelChromeMenu.tsx` —
  right-click on a panel header for Move to left / right / Hide / Pin.
- `src/ui/settings/LayoutSettings.tsx` — Settings → Layout tab; per-panel
  dock dropdowns per layout, reset button.
- `src/ui/chrome/TitleBar.tsx` + `WindowControls.tsx` — rendered only when
  `customChrome === true`. Tauri integration via `setDecorations(false)`
  synced from the store.

### Conventions when adding panels

Phase A treats `'document' | 'properties' | 'layers' | 'navigator'` as the addressable
panel ids. Adding a new panel (e.g. an MCP tools panel) means:

1. Extend `PanelId` in `types.ts` and add the panel to `LAYOUT_PRESETS`
   for every layout (default to `dock: 'hidden'` for layouts where the
   panel is opt-in).
2. Render the panel in `App.tsx` conditional on its
   `useActivePanelState(...)`. Wrap in `<PanelChromeWrapper>` for
   right-click customization.
3. If the panel should fly out in Designer/Technician, wrap in
   `<FlyoutPanel>` when not pinned.

A plugin-aware `registerPanel` contract is on the backlog and will land
when the first non-core panel needs it (YAGNI today).

Plugin extensibility for shape libraries etc. still lives at
`/src/plugins/PanelExtensions.ts`.

### The prose ribbon: where a new tool goes

The writing ribbon (`src/ui/DocumentEditorToolbar.tsx`) is one row at icon-button height. Every tool that formats the selection is declared once, in `FORMAT_CATALOGUE` (`src/ui/formatCatalogue.ts`), and four surfaces render from it: the ribbon's Home tab, the selection bubble, the phone's writing bar and the command palette. An entry names its section on each surface it appears on (its Home group, a bubble or phone section, `palette: true`); a control that isn't a button, such as a menu or a colour picker, is a `custom` entry each surface draws itself. Insert and the `/` menu render from `src/tiptap/slashCommands.ts` the same way.

In a narrow panel, Home's groups fold, whole, into **More tools** (`…`, opened by a click; `src/ui/useRibbonOverflow.ts`) by priority, not position: `HOME_FOLD_PRIORITY` gives each group one, and the lowest folds first wherever it sits (CSS `order`, so nothing remounts). A person can reorder Home (Settings → Appearance → Layout → **Writing ribbon**, `uiPreferencesStore.ribbonHomeOrder`); the default order is `HOME_GROUP_ORDER`, and the priorities fall along it, so the default folds from the end. Below 420 px the ribbon's fixed parts collapse: the tab switch becomes a menu, and Undo/Redo join the strip as the first group to fold.

| A tool that… | Goes in |
|---|---|
| formats the selection or its block | one entry in `FORMAT_CATALOGUE`: its Home group, plus the selection bubble if it's used constantly, the phone's bar if a phone needs it, and the palette. A new Home group also needs a `HOME_FOLD_PRIORITY` and a `HOME_GROUP_LABELS` name |
| adds something to the document | Insert and the `/` menu, both built from the catalogue in `src/tiptap/slashCommands.ts` |
| works on a table, an image or another selected object | that object's contextual tab |
| changes the whole document (its font, page size, margins) | the Document menu, **Aa**, last on Home (`src/ui/DocumentMenu.tsx`), as a headed section |
| changes the view (Paper Mode on or off, focus) | the top bar, beside Write · Split · Canvas, not the ribbon |
| reviews (comments, suggestions, an assistant) | a Review tab, once there are three such tools |

Keep every control at button height: a dropdown shows a short token (**Text**, **H2**, **Aa**) and opens a menu that names its choices in full. Toolbar buttons mark their state with the `active` class, which is what lets `…` show a dot when a folded control applies to the selection.
