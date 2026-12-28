# DocuShark Relay — MCP Tool Surface

The relay embeds a [Model Context Protocol](https://modelcontextprotocol.io)
server so external AI agents (Claude Code/Desktop, Cursor, Zed, ChatGPT,
Notion, and any other MCP-capable client) can **create and manipulate
DocuShark documents** — not just edit existing ones. This is the "publish
target" surface: an agent can author a real document, with prose *and*
diagrams, and a human drops into the editor when they want to touch it
visually.

This file is the authoritative reference for the MCP surface. The REST/WS wire
spec lives next door in [`../api/`](../api/README.md).

## Endpoint & transport

- **HTTP endpoint:** `POST /mcp`. JSON-RPC 2.0 over HTTP (streamable-HTTP MCP).
- **Responses** to `POST /mcp` are always JSON.

### Where it listens — `[mcp].expose`

| `expose` | Where `/mcp` lives | Use |
|---|---|---|
| `local` (default) | a loopback-only listener on `[mcp].port` (default **9877**) | desktop / self-host on one machine |
| `public` | folded onto the relay's **main** HTTP listener (the one already serving `/ws` + REST, `[server].port`) | a relay reachable over the network, so a remote MCP client can connect |

With `expose = "public"` there is no second port or TLS endpoint: `/mcp` and
its discovery doc ride the relay's real origin. `[mcp].port` is ignored. Set it
in `relay.toml` (`[mcp] expose = "public"`) or via `RELAY_MCP_EXPOSE=public`.

## Authentication

Every request carries `Authorization: Bearer <token>`. Two credential types
are accepted, tried in this order:

1. **Static MCP token** — a per-host bearer (generated on first run, persisted
   to `mcp_token` under the data dir, its last four characters logged at
   startup; set `RELAY_SHOW_MCP_TOKEN=1` to log it in full). Authenticates as the
   single-tenant (`default`) workspace. This is the desktop / local default.
   **Refused when `expose = "public"`** — it resolves to the catch-all
   `default` workspace, so a network-reachable (potentially multi-tenant) pod
   accepts only the JWT below.
2. **Relay app token (JWT)** — an RS256 token minted by the OIDC issuer;
   validated via JWKS. The workspace is taken from the token's `wsp` claim
   (see [`../api/token-format.md`](../api/token-format.md)). This is how a
   multi-workspace deployment scopes an agent to one workspace.

A missing or invalid credential returns `401` with no disambiguation.

### OAuth discovery (self-serve auth)

So an MCP client can authenticate without a hand-pasted token, `/mcp` advertises
its authorization server per the MCP auth profile (`2025-06-18`):

- An unauthenticated `/mcp` request returns `401` with
  `WWW-Authenticate: Bearer resource_metadata="<origin>/.well-known/oauth-protected-resource"`.
- `GET /.well-known/oauth-protected-resource` (RFC 9728) returns the resource
  identifier (`<origin>/mcp`) and the configured authorization server
  (`[auth].issuer`). The client runs the auth-code + PKCE dance there and comes
  back with a JWT. The discovery URLs echo the origin the request arrived on
  (honoring `X-Forwarded-Proto` behind a TLS-terminating proxy), so they're
  correct whether reached on loopback or a public host.

## Document model

A DocuShark document carries **two surfaces in one object**:

- **Canvas pages** (`pages`) — the diagram: shapes and connectors.
- **Prose pages** (`richTextPages`) — the written body, stored as **HTML**.

A document may also carry a **reference library** (`references`) — citations as
**CSL-JSON** keyed by id, with an explicit display order — manipulated by the
citation tools below.

The MCP tools operate on both. Prose is authored in **Markdown** by default
(agents produce it reliably) and rendered to the HTML the editor persists;
pass `format: "html"` to supply HTML directly.

## Tools

All tools are namespaced `docushark_*`.

### Read

| Tool | Purpose |
| -- | -- |
| `list_documents` | List documents in the workspace (`id`, `name`, `modifiedAt`, `source`, and page counts). `pageCount` is the **canvas + prose total**; `canvasPageCount` and `prosePageCount` give the breakdown (a document has a diagram canvas and a separate prose body). |
| `get_document` | Document metadata + canvas `pages` summary + `prosePages` summary + `fields` (the document's `{{name}}` values). The map of what exists. |
| `get_page` | The shapes on one canvas page, as DSL objects in z-order; coordinates are shape centres, rounded to 2 decimals. Optional filters combine: `ids`, `kinds`, `text` (case-insensitive substring) and `region` (`{minX, minY, maxX, maxY}`; connectors attached to a selected shape come along). `fields` projects each shape to the listed keys (`id` is always kept), and `summary: true` returns the matching count by kind and bounding box instead of the shapes. Read a large page summary-first. A shape lying entirely inside a frame (a titled region) carries `frame`, the innermost frame's id, and each frame carries `contains`, the shapes it holds; moving a frame's contents is up to you. |
| `get_shape` | One shape on a page, by id, as a DSL object (the read-one companion to `get_page`). A connector reads whole: its start `x`, `y`, its `waypoints` and its end `x2`, `y2`, placed on the shapes it joins as the editor draws it. If a joined shape has moved since an orthogonal route was stored, the read gives the route the editor draws now. |
| `get_prose` | All prose pages (or one, with `pageId`): `id`, `name`, `order`, HTML `content`, and `revision` (a hash of that content, for the whole-page writers' `expectedRevision`). Embedded images appear as `blob://<hash>` references — list them with `list_files`, fetch bytes with `get_file`. |
| `list_files` | Every file attached to the document: canvas file shapes (`fileName`, `mimeType`, `sizeBytes`, `fileCategory`) and prose-embedded images, each with its `blobRef` (content hash) and whether the bytes are `inStore` on this relay. |
| `get_file` | Fetch an attached file's bytes by `blobRef`. Object-storage backend → a short-lived presigned `url` to GET directly (`expiresAtMs`); filesystem backend → `base64` inline (small files only). The blob must be referenced by the given document, and readable to you: a document you can open records it, or you sent its bytes in the last 24 hours. Otherwise `ERR_FILE_NOT_FOUND`, as for a file that isn't stored. |
| `get_outline` | A prose page's heading outline: ordered `{ index, level, title, id }`, plus the page's `revision`. `id` is the heading's durable block id (`null` when absent): name headings by it in the structural tools (an `index` shifts when a heading is added above it), the block tools, and `docushark://heading/<pageId>/id:<blockId>` links. |
| `get_table` | A prose-page table as its resolved **span-aware grid** — `rows`/`cols` plus per-cell `{ row, col, tag, colspan, rowspan, text, colwidth, backgroundColor, align, scope, id }` (0-based slots; a merged cell is addressable through any slot it covers; `id` is the cell's first block's durable id, for `set_prose` text edits). Select with `tableIndex` or an `anchor`/`id` inside the table; omit both for a sole table. The coordinate model `edit_table` addresses — read this first. Also returns the page's `revision` for `edit_table`'s `expectedRevision`. |
| `list_references` | The document's reference library as CSL-JSON in display order, plus the active `style`. |
| `resolve_doi` | Resolve a `doi` to a CSL-JSON reference via doi.org content negotiation, **without** writing — preview before `add_reference`. |
| `list_fields` | The document's fields (reusable `{{name}}` values) in display order, each `{ name, value }`. |
| `get_storage` | Workspace storage stats: `usedBytes` (documents + files combined — the metered total), its halves `docBytes`/`blobBytes`, `quotaBytes` (`null` = unlimited), `maxBlobBytes` (per-file ceiling), `maxDocBytes` (per-document ceiling, `null` = none), `backend`. Check headroom before a large `add_file` upload or a big write. |
| `get_skills` | Agent onboarding: with no args, the **content contract** (rules for valid prose + shapes) plus a recipe catalogue; with `{ skill }`, that recipe's full steps. Call it first if unsure how a tool expects its input — authoring valid content avoids the relay having to heal it. |
| `list_icons` | Discover icon IDs to put on shapes: `{ id, name, category }` entries plus the match `total` and available `categories`. Filter with `query` (substring over id + name) and/or `category`; cap with `limit` (default 50, max 200). Apply an id via `add_shape`/`update_shape` (`iconId`). |
| `list_shapes` | Discover the library shapes you can add by type (flowchart, UML use case, class, sequence and activity, ERD, and the basic shapes and frames): `{ type, name, category, width, height, description, props }` entries and the `categories`; each prop is `{ key, type, min?, max?, options? }`. Filter with `query` (substring over type, name and description) and/or `category`. |

### Author

| Tool | Purpose |
| -- | -- |
| `create_document` | Create a new document (one blank canvas page + one blank prose page). Returns `{ id, name, canvasPageId, prosePageId }`, so the first write needs no `get_document`. The starting point for authoring from scratch. |
| `rename_document` | Rename a document (set its title). Updates the title live for anyone who has the document open. Returns `{ id, name }`. |

### Prose (write)

| Tool | Purpose |
| -- | -- |
| `add_prose_page` | Append a prose page. Markdown by default. A list item that doesn't start with a line of text gets an empty first line, as in a whole-page `set_prose`. |
| `set_prose` | Write a prose page. Replaces the whole body by default; pass `anchor` (the current text of a line) and/or `id` (the block's durable id) to replace **only that block** — a single bullet, table cell, heading, or paragraph anywhere on the page, with its container + siblings untouched. A rewrite keeps the block's id (continuity), so links/addresses pointing at it survive. Block formatting (cell colour/alignment, heading/paragraph alignment, ordered-list start/type), inline formatting (highlight + text colour, marks), task lists, and a code block's language all round-trip, so they're settable via `format:"html"`. Markdown by default. A whole-page write returns the page's new `revision` and accepts `expectedRevision` (refused with `ERR_STALE_WRITE` if the page changed after that read; not accepted with `anchor`/`id`, which already check their block). A list item must start with a line of text. In a whole-page write, an item that begins with another block (an image, code block, heading, table, quote or nested list) gets an empty first line, reported in `fixes` as `added_line`. An anchored write that would leave an item starting with one is refused (`ERR_INSERT_ITEM_HEAD`), naming the item, as `insert_block` refuses; an image, code block, table or quote after an item's line stays in that item. |
| `insert_block` | Insert a **new** block beside an existing one without rewriting the page — the additive companion to `set_prose`'s anchored edit (`set_prose`+`anchor`/`id` **changes** a block; `insert_block` **adds** one). Address the neighbor by `anchor` and/or `id`. Anchor a bullet → the content becomes a sibling bullet (a task item under a task list), and a list in the content joins the anchored list at that level; a list item must start with a line of text, so a block after a line (an image, code block, table or quote) joins that line's new bullet, and content that begins with one, or holds a list item that does, is refused (`ERR_INSERT_ITEM_HEAD`), naming the item. Anchor a top-level block, or a line inside a blockquote/cell → inserted at that level. `side` is `before`/`after` (default `after`). Markdown by default. |
| `delete_block` | Delete a whole block by `anchor` and/or `id` — a paragraph, heading, table-cell line, or a bullet's only line with the bullet — removing the block, not just its text. Inside a list item that holds more (other lines, nested items), only the anchored line goes; `wholeItem: true` removes the nearest item holding the block, with everything in it. Deleting an item's first line is refused (`ERR_DELETE_ITEM_HEAD`) when the block after it isn't a line of text. Deleting the last bullet removes the now-empty list; the page never goes truly empty. |
| `move_block` | Reorder a block — address the block to move (`anchor`/`id`) plus a target (`targetAnchor`/`targetId`), `side` before/after — to reposition a bullet within or across lists, or reorder top-level blocks (the whole unit moves, nested sub-items included). Same-kind only for now (bullet↔bullet, or top-level↔top-level); bullet↔top-level (lift/sink) is refused. |
| `rename_prose_page` | Rename a prose page. |

### Structure (write)

| Tool | Purpose |
| -- | -- |
| `insert_section` | Insert a heading (+ optional body) at `start`/`end`, or after a heading named by `afterId` (preferred) or `afterIndex`. Returns the new section, the outline and the page's new `revision`; accepts `expectedRevision`. The body is stored as complete HTML on its own, and a list item in it that doesn't start with a line of text gets an empty first line (`added_line` in `fixes`, its `path` counted from the body). |
| `restructure_outline` | `promote`/`demote` a heading's level, or `move` a section to the position another heading holds now. Name headings by `id`/`toId` (preferred) or `index`/`toIndex`; giving both requires them to agree (`ERR_ID_INDEX_MISMATCH`). Returns the affected section, the outline and the page's new `revision`; accepts `expectedRevision`. |
| `edit_table` | One structural table operation per call, addressed by `get_table`'s grid coordinates: `addRow`/`addColumn` (a merged cell spanning the boundary grows through it), `deleteRow`/`deleteColumn` (spans shrink; the last row/column is refused), `mergeCells`/`splitCell` (prosemirror parity — partial-span rectangles refused, content concatenates onto the top-left anchor), `setCellAttrs`, `moveRow`/`moveColumn` (refused on merged tables), `toggleHeaderRow`/`toggleHeaderColumn`, `setColumnWidth`. Returns the post-op grid; stale coordinates fail with `ERR_CELL_RANGE` (re-read, never guess). Cell **text** edits belong to `set_prose` by the cell's block id. Reads and rewrites the whole page (same read-modify-write granularity as `restructure_outline`); the live write is a surgical diff, so only the edited table's window is replaced. Returns the page's new `revision`; accepts `expectedRevision`. |

### Diagram (write)

| Tool | Purpose |
| -- | -- |
| `add_canvas_page` | Append a blank canvas page; returns `{ id }`. Target it with the returned id in `add_shape(s)`/`generate_diagram` to build a second diagram in the same document. |
| `rename_canvas_page` | Rename a canvas page. |
| `add_shape` | Add one shape (rectangle, ellipse, text, connector, or a library shape: `kind: "library"` with a `type` from `list_shapes` and its `props`; an unknown type is refused, and an unknown or unaccepted prop is dropped and reported in `fixes`). Rectangles/ellipses may carry an icon: `iconId` (from `list_icons`), `iconDisplayMode` (`inside`/`badge`/`icon-only`), `iconSize`. A connector's ends are stored on the shapes it joins; with `routingMode: "orthogonal"` the relay routes it around the shapes in between and stores the route. |
| `add_shapes` | Add many shapes in one all-or-nothing call. A connector may join, and route around, shapes added in the same call. |
| `connect` | Connect two existing shapes with a connector, its ends on their anchors. `routing: "orthogonal"` routes it around the shapes in between and stores the route; `"straight"`, the default, draws a line between the anchors. |
| `update_shape` | Patch an existing shape (`x`, `y`, `w`, `h`, `text`, `style`, and icon fields `iconId`/`iconDisplayMode`/`iconSize` — an empty `iconId` clears it). |
| `add_file` | Upload a file and attach it as a canvas file card. Exactly one source: `base64` (small files — the request body caps at 8 MiB), `url` (fetched server-side; https-only, host must be on the relay's ingest allowlist), or `blobRef` (attach a stored file you can already read, or one whose bytes you sent in the last 24 hours, without re-uploading; any other file needs its bytes). Enforces the workspace storage quota; returns `{ shapeId, blobRef, mimeType, sizeBytes, fileCategory }`. File shapes stay un-authorable via `add_shape`. |
| `generate_diagram` | Build a whole diagram from a `nodes` + `edges` graph; the relay auto-positions (`layered` with crossing minimization, or `grid`) and wires connectors to typed anchors with orthogonal obstacle-avoiding routing (`routing: "straight"` opts out). Writes the live Y.Doc on a resident doc (a connected editor sees the shapes immediately) — like the other shape tools. Pass `key` to make a retry safe: shape ids become `<key>:<node id>` (connectors `<key>:<from>-><to>`), so a repeated call is refused with `ERR_DIAGRAM_EXISTS` and nothing is written. Without a key, a repeat draws a second copy. |

**Icons on shapes.** Call `list_icons` (filter by `query`/`category`) to find an
`id` — e.g. `cloud-aws`/`cloud-azure`/`cloud-gcp` service icons for architecture
diagrams, or `devops`/`databases`/`languages`/`frameworks` — then set `iconId`
on a rectangle/ellipse via `add_shape`/`update_shape`. `iconDisplayMode:
"icon-only"` makes a pure icon node (no fill/stroke, icon fills the bounds);
`inside` (default) or `badge` keep the box. `generate_diagram` nodes don't take
icons directly — build those with `add_shape(s)`.

### Manage (write)

| Tool | Purpose |
| -- | -- |
| `delete_shape` | Delete a shape by id; a group goes with every shape in it. **Cascade-removes** any connectors attached to a deleted shape (start or end), so no dangling connectors are left; returns the ids actually deleted. |
| `delete_shapes` | Delete several shapes in one write, all or none: an id that isn't on the page refuses the call (`ERR_SHAPE_NOT_FOUND` lists them). A group's shapes and attached connectors go too, as with `delete_shape`. To undo a generated diagram, pass its ids. |
| `delete_prose_page` | Delete a prose page by id. Refuses to delete the **last** remaining prose page. In a connected editor the page's *tab* may persist until reload (the prose page list isn't yet live-synced); its content is cleared immediately. |
| `delete_canvas_page` | Delete a canvas page by id. Refuses to delete the **last** remaining canvas page. Repoints the active page if the deleted one was active; a connected app reloads. |
| `delete_document` | **Permanently** delete a whole document and all its pages, prose, and blobs — cannot be undone on the server. Anyone currently viewing it has it moved to their local Trash. Returns `{ deleted: id }`. |
| `reorder_shapes` | Set a page's z-order. `order` must be a permutation of the page's current shape ids (later ids render on top). |
| `restack_shapes` | Move shapes in the z-order without reading the page: `position` is `front`, `back`, or `above`/`below` a `relativeTo` shape, and the moved shapes keep their order among themselves. On a live document it edits the order in place, so a reorder made at the same time in an editor survives. |
| `reorder_prose_pages` | Set the order of a document's prose pages. `order` must be a permutation of the current prose page ids. Tab order may update on reload (page list not yet live-synced). |
| `reorder_canvas_page` | Set the order of a document's canvas pages. `order` must be a permutation of the current canvas page ids. Tab order updates on reload (page list not live-synced). |

### Citations (write)

| Tool | Purpose |
| -- | -- |
| `add_reference` | Add reference(s) to the document's library. Supply **either** `doi` (resolved via doi.org to CSL-JSON) **or** `items` (raw CSL-JSON object(s)). Dedups by DOI then id; returns the ids added + how many were skipped. |
| `update_reference` | Repair an existing entry. `id` + `item` (CSL-JSON); fields **merge** by default (an explicit `null` clears one), `replace: true` swaps the whole item. The `id` is the library key and cannot change — renaming it would orphan every citation pointing at it. Fails on an unknown id. |
| `delete_reference` | Remove an entry from the library and the bibliography. **Refuses while the reference is still cited inline**, naming the page/block sites and the count; `force: true` deletes anyway and leaves those citations unresolved. |

These tools manage the **library** only; they don't write into the prose. To cite
inline, write
`<span data-citation data-ref-id="<id>" data-label="(Author, Year)">(Author, Year)</span>`
with `set_prose` (`format: "html"`). To add the reference list, place an empty
`<div data-bibliography></div>` where it belongs, in Markdown or HTML. The library
is stored as the document's top-level `references` field and round-trips durably;
a *connected* editor sees new references on reload, as references aren't
live-synced yet. Formatting (CSL → APA/MLA/Chicago/Vancouver) is done in the
editor, not the relay — the MCP surface only reads and writes CSL-JSON — so the
editor renders a placed bibliography and caches the result in the node. Until an
editor has opened the document once, an export or `get_prose` shows the
bibliography node without a list.

### Fields (write)

| Tool | Purpose |
| -- | -- |
| `set_fields` | Set/update document **fields** — reusable named values (e.g. `Company` → `Acme Inc.`, `Version` → `2.0`). Upsert by name: a new name is created, an existing name's value is replaced. Returns the names written + which were newly added. |

A *field* is a `name → value` pair that propagates everywhere it's referenced. To
**reference** a field in prose, write `{{name}}` in Markdown via
`set_prose`/`add_prose_page`. The value is resolved at write time, so the stored
HTML carries it (`<span data-field data-name="name" data-label="value">value</span>`)
and an export, `get_prose`, or a non-collaborative open shows the value without the
document ever being opened in an editor; a connected editor still re-derives it
live when the value changes. A name with no matching field stays an unresolved
placeholder (`<span data-field data-name="name">`) for a live editor to fill.
`{{name}}` also works inside a link or image destination, where the value replaces
the token in the URL itself. (`{{name}}` inside inline code or a code block stays
literal.)

Fields are stored as the document's top-level `fields` object —
`{ fields: { "<name>": { name, value } }, order: [...] }` — and round-trip
durably. On a *connected* (resident) document, `set_fields` writes the live CRDT
library and broadcasts, so collaborators see new values immediately, per item (a
concurrent editor's field isn't clobbered).

(Renames: `rename_document`, `rename_prose_page`, `rename_canvas_page`.)

## Write feedback — the `fixes` array

Write tools succeed even when they have to adjust your input, and they **say so**
rather than failing silently. When an adjustment happened, the result carries a
`fixes` array; a clean write omits it entirely. Each entry has an `action` and a
human `reason`:

- `dropped_unknown` — an unrecognized key (e.g. `fillColor` for `style.fill`) was
  dropped. The `field` names it.
- `dropped_invalid` — a recognized field carried an unaccepted value (e.g.
  `routingMode:"zigzag"`), dropped to the field default.
- `clamped` — a value was coerced into range (e.g. heading `level` 9 → 6,
  `labelPosition` 1.5 → 1.0).
- prose heals (`unwrapped` / `rebuilt_table` / `stripped_children`) from the
  prose validator (set_prose / add_prose_page / edit_table — a legacy mangled
  table heals visibly on its first structural touch).
- prose losses: HTML the editor has no equivalent for, reported by
  `set_prose`, `insert_block` and `add_prose_page`. `unwrapped_element` (an
  element such as `<kbd>` was replaced by its text, losing its formatting or
  meaning), `removed_element` (an element that keeps no content, such as an
  empty unknown element, `<script>` or `<style>`, was removed), `refused_link`
  (a link with no address, or one the editor refuses, such as `javascript:` or
  `data:`; its text is kept) and `stripped_atom_text` (text written inside a
  field, citation, file or math atom, which keeps its value in an attribute).
  `nodeType` names the element or atom, `count` says how many times it
  happened, and `path` is the top-level block of the first one. `blockId` is
  that block's durable id, for addressing it next. A paragraph, heading or
  code block a write left on the page has one, whether `set_prose` wrote the
  whole page or one block (a replacement that names no id keeps the replaced
  block's), `insert_block` inserted it, or `add_prose_page` created it. A list
  or table has none, and neither does a block the write merged or split.
- `added_line` — a list item began with another block, so it got an empty first
  line (a list item must start with a line of text). Reported by the
  whole-content writes: `set_prose` without `anchor`/`id`, `add_prose_page`, and
  `insert_section`'s body. `nodeType` is the block that began the item and
  `path` the item, as index/type pairs: `0/bulletList/2/listItem` is the third
  item of the list at block 0 (from the body, prefixed `body/`, for
  `insert_section`).

`add_shapes` tags each fix with the offending `shape` index. Read the array,
correct the source, and re-send — nothing is silently lost. (Prefer authoring
valid input up front; see `get_skills`.)

## Concurrency

**Live docs (a client is connected/editing).** When a document is resident on
the relay, writes apply to the **authoritative Y.Doc** and broadcast a CRDT
delta, so connected editors see the change immediately (they merge it — no
reload):

- **Shape** tools (`add_shape`/`add_shapes`/`connect`/`update_shape`/
  `delete_shape`/`delete_shapes`/`reorder_shapes`/`restack_shapes`/`generate_diagram`) write the live shape map
  when the doc is resident, on any canvas page. (Canvas
  page-list tools — `add_canvas_page`/`rename_canvas_page` — are JSON-only,
  like the prose page list; a new page's *tab* may lag until reload.)
- **Prose** tools (`set_prose`/`add_prose_page`/`insert_section`/
  `restructure_outline`/`edit_table`) write the page's live `prose:<pageId>`
  fragment when the doc is resident — so an agent's prose appears in a
  connected editor live, and an MCP read reflects an editor's un-snapshotted
  prose. Whole-page writes are **surgical**: the relay diffs the incoming page
  against the live fragment and replaces only the changed block window, so a
  collaborating editor's cursor, scroll position, and concurrent edits outside
  that window survive the write (a write matching the current content is a
  no-op). The window itself is still replaced wholesale — for genuinely
  concurrent workflows prefer the anchored/id block tools below, whose
  compare-and-swap refuses stale targets outright. (A new `add_prose_page`
  page's *tab* may lag until the prose page list syncs; its content lands
  immediately.)
- **Revisions and stale writes.** Every prose read (`get_prose`, `get_outline`,
  `get_table`) returns the page's `revision`, a hash of its content. Pass it as
  `expectedRevision` to a whole-page writer (`set_prose` without `anchor`/`id`,
  `insert_section`, `restructure_outline`, `edit_table`) and the write lands
  only if the page is unchanged since that read: the check is atomic with the
  write, live or cold. Otherwise the write is refused with `ERR_STALE_WRITE`
  and nothing is written; re-read and apply the change to the current content.
  Even without `expectedRevision`, `insert_section`, `restructure_outline` and
  `edit_table` never overwrite a concurrent change: if the page changes between
  their own read and write, they re-read and recompute. Name headings by `id`
  rather than `index` in the outline tools, since an index shifts when a
  heading is added above it.
- **Anchored prose edits** (`set_prose` with `anchor`) are the *targeted* path:
  the anchor matches the smallest text-bearing line — a paragraph, heading, or a
  single bullet/table-cell line **anywhere** on the page (the walk descends through
  lists, tables, and blockquotes) — and only that line is rewritten, so the CRDT
  delta touches just it and a concurrent edit elsewhere is preserved. Because a
  line (never a container) is replaced, the surrounding list/table/quote and every
  sibling pass through verbatim. `anchorUntil` spans sibling lines under one parent.
  The anchor doubles as a **compare-and-swap** — it must match exactly one line
  (against the live fragment when resident, the JSON content when cold), so a stale
  anchor is refused (`ERR_ANCHOR_*`) rather than clobbering drifted content.
  Structural moves (indent/outdent/move a bullet) are a separate future path.
- **Durable block ids.** Paragraphs, headings, and code blocks carry a stable
  `id="blk-…"` attribute, visible in `get_prose` HTML and `get_outline`. Every
  block tool accepts `id` (and `move_block` a `targetId`, `set_prose` an
  `untilId`) as a drift-proof alternative to the text anchor: an id survives
  text edits, so multi-step agent workflows don't lose their target between
  calls. A stale/unknown id fails hard (`ERR_ID_NOT_FOUND` — never an anchor
  fallback), duplicate ids refuse resolution (`ERR_ID_AMBIGUOUS`), and giving
  both `id` and `anchor` requires them to agree (`ERR_ID_ANCHOR_MISMATCH`) —
  so the anchor stays a real content check when you want one. Writes fill
  missing ids automatically (a replacement inherits the replaced block's id),
  so pages converge to full id coverage as they're edited.

**Cold docs (no client connected).** Writes persist through an
**optimistic-concurrency check** on the document's `serverVersion`: read the
current version, apply, save only if it still matches, retrying on conflict — so
a concurrent editor's change is never silently clobbered. The relay's snapshot
flatten later projects live edits back into this JSON, so cold reads stay
current.

## Refusal codes

A refusal starts with an `ERR_` code, then a sentence meant for a person: branch on
the code, not the words, which may change.

| Code | Meaning |
|---|---|
| `ERR_INVALID_ARGS` | The arguments are malformed or incomplete: a missing or mistyped field, an empty name, or an unknown `op`, `side`, `layout`, `routing`, `format` or field name. |
| `ERR_DOC_NOT_FOUND` | No document with that id in this workspace. |
| `ERR_PAGE_NOT_FOUND` | No page with that id in the document. |
| `ERR_WRONG_PAGE_KIND` | The page exists but is the other kind: a prose page's id given to a canvas tool, or the reverse. The message names the tools that take it. |
| `ERR_SHAPE_NOT_FOUND` | No shape with that id on the page, including a `connect` endpoint. |
| `ERR_SHAPE_ID_TAKEN` | `add_shape` or `add_shapes` was given an id already on the page. `add_shapes` names the entry: `ERR_SHAPE_ID_TAKEN: shape[2]: …`. |
| `ERR_LAST_PAGE` | Deleting a document's last canvas page, or its last prose page. |
| `ERR_REFERENCE_NOT_FOUND` | No entry with that id in the document's reference library. |
| `ERR_LOCAL_DOCUMENT` | A local (renderer-owned) document, which MCP reads but doesn't write. |
| `ERR_DIAGRAM_TOO_LARGE` | `generate_diagram` was given more nodes or edges than one call takes. |
| `ERR_DIAGRAM_EXISTS` | `generate_diagram` was given a `key` whose diagram is already on the page; nothing was written. Delete it with `delete_shapes` to draw it again, or use a new key. |
| `ERR_SECTION_INDEX` | `restructure_outline` was given a heading index past the page's headings. |
| `ERR_CONTENTION` | The page kept changing while the edit was applied, so nothing was written. Re-read and try again. |
| `ERR_DELETED` | The document was deleted during the write. |
| `ERR_STORAGE_UNAVAILABLE` | The relay needs its object storage for this and can't read it right now. Nothing was read or written: try again shortly. |
| `ERR_CORRUPT_DOCUMENT` | The stored document isn't in the shape the tools expect. Retrying won't help: report it. |
| `ERR_UNKNOWN_TOOL`, `ERR_INTERNAL` | No tool by that name; a fault in the relay. |

The prose, table, file, size and skill codes come from the tools above
(`ERR_STALE_WRITE`, `ERR_ANCHOR_*`, `ERR_ID_*`, `ERR_TARGET_*`, `ERR_TABLE_*`,
`ERR_CELL_RANGE`, `ERR_CELL_ATTR`, `ERR_MERGE_*`, `ERR_SPLIT_NOT_MERGED`,
`ERR_MOVE_*`, `ERR_INSERT_EMPTY`, `ERR_FILE_*`, `ERR_BAD_*`,
`ERR_INGEST_NOT_CONFIGURED`, `ERR_URL_NOT_ALLOWED`, `ERR_FETCH_FAILED`,
`ERR_STORE_UNAVAILABLE`, `ERR_STORAGE_QUOTA`, `ERR_QUOTA_EXCEEDED`,
`ERR_DOC_TOO_LARGE`, `ERR_PROSE_TOO_LARGE`, `ERR_RATE_LIMIT`,
`ERR_SKILL_NOT_FOUND`). A document write that would exceed the workspace
storage quota gets `ERR_STORAGE_QUOTA`; an `add_file` upload over it gets
`ERR_QUOTA_EXCEEDED`. Permission refusals are `ERR_ACCESS_DENIED`,
`ERR_VIEW_FORBIDDEN`, `ERR_EDIT_FORBIDDEN` and `ERR_DELETE_FORBIDDEN`.

## Limits & current constraints

- **Documents kept only on a device are out of reach.** MCP works on documents
  stored on the relay. The relay can hold read-only copies of local documents
  and refuses to write to one (`ERR_LOCAL_DOCUMENT`), but DocuShark sends it none.
- **Prose is HTML.** Markdown in is rendered (GFM tables / strikethrough /
  task-lists on). HTML is parsed with the editor's own rules: its synonyms
  (`<b>`, `<i>`, `<del>`, `<strike>`), CSS styles on any element (as in a Google
  Docs paste) and GFM checkbox task lists are accepted; anything unmodelled
  degrades to its text and is reported in `fixes`. A shared fixture
  (`relay/tests/prose-fixtures/mark-synonyms.json`) is run through both the
  editor's schema and the relay's parser, so the two cannot drift.
- **Prose write limits.** A single prose write's content is capped at **~1 MiB**
  (`set_prose`/`add_prose_page`/`insert_section`; over it → `ERR_PROSE_TOO_LARGE`,
  advertised as `maxLength`). Nesting deeper than **64** levels is truncated
  (real prose nests <~10) — a safety bound so pathological input can't exhaust
  the server.
- **Outlines are flat.** A section is a heading plus the content up to the
  next heading; nesting is conveyed by `level`, not containment. `move` moves a
  single section, not its descendants.
- **`generate_diagram` layout is relay-side and self-contained.** Layered mode
  runs a full Sugiyama pipeline (cycle handling, crossing minimization,
  deterministic coordinates); connectors attach to typed anchors and are
  routed orthogonally around intervening shapes with explicit `waypoints`
  (`routing: "straight"` opts out), so the document looks right before any
  editor opens it. The same input always reproduces the same geometry. The
  editor re-routes connectors with the same algorithm when shapes move.
  `connect` with `routing: "orthogonal"`, and a connector added with
  `routingMode: "orthogonal"`, are routed the same way around every other shape
  on the page; `relay/tests/route-fixtures/orthogonal.json` holds the relay and
  the editor to the same routes. The relay measures a library shape by its box,
  and leaves an end at a shape's own anchor (a class attribute's, say) where it
  was stored; the editor places both exactly when it opens the page. Moving a
  shape through MCP doesn't re-store its connectors' routes, but reads give the
  route the editor draws for connectors between rectangles, ellipses and files
  (on other shapes, a read keeps the ends the editor stored). Such a connector
  is routed again on every read until the page is next saved from the editor.
  Connectors route around nodes, not around each other — heavily parallel
  edges can still overlap. Node caps: 500 nodes / 1000 edges per call.
- **Tool results.** Every result is returned twice: as `structuredContent` and as a
  text block holding the same JSON, compact. Some clients cap how much of a result
  they show the model inline, and a full `get_page` of a diagram with about 100
  shapes is near such limits: read large pages with `summary: true` first, then
  filter and project.
- **Rate limits (per workspace).** Every tool that can change a document (any
  tool whose `tools/list` annotations do not say `readOnlyHint: true`) draws from
  the shared write bucket (`[tenancy.limits] writes_per_sec`/`writes_burst`,
  shared with WS sync); read-only tools draw from a **separate** bucket
  (`reads_per_sec`/`reads_burst`, `0` = unlimited). Over the bucket → HTTP `429`
  with `ERR_RATE_LIMIT`. The read quota also sizes a separate bucket for sync
  state requests on the WebSocket, so the two never draw on each other. Both buckets are set under `[tenancy.limits]` in
  `relay.toml`; no `RELAY_*` environment variable overrides them.
- **Tool annotations and server instructions.** Every tool in `tools/list`
  carries MCP annotations: `readOnlyHint` and `openWorldHint` on all tools, plus
  `destructiveHint` and `idempotentHint` on tools that write. A client can use
  them to confirm destructive calls and to avoid blindly retrying
  non-idempotent ones such as `generate_diagram` without a `key`. `initialize` returns short
  `instructions`: call `get_skills` before the first write, shape coordinates
  are centres, caller-chosen shape ids (and `generate_diagram`'s `key`) make retries safe, and documents that
  may be open should be edited one block at a time.
- **Storage limits.** Document writes share the workspace storage meter with
  files (see `get_storage`). A write that would *grow* the workspace past its
  quota fails with `ERR_STORAGE_QUOTA` — shrinking edits and deletes always
  land, so content can be removed to free space. A write that would leave one
  document over the per-document size ceiling fails with `ERR_DOC_TOO_LARGE`
  (split content across documents, or attach big data as files via
  `add_file`).
- **A document refers only to files you can read.** A write may add a
  reference to a stored file (a file card's `blobRef`, or `blob://<hash>`
  anywhere in prose, a label, a field, a reference or a name) only when you can
  already read that file (a document you can open refers to it), or when you
  sent its bytes in the last 24 hours: with `add_file`, an upload through the
  relay, or a URL the relay fetched for you. Bytes put on an upload URL go
  straight to object storage and don't count. The relay keeps this in memory,
  so a restart forgets it. Otherwise nothing is written and the call is
  refused with `ERR_FILE_NOT_FOUND`, worded as for a file that isn't stored:
  send the bytes instead. Prose is checked as the document will hold it, with
  character references decoded. A file added to an open document in the
  editor counts once the relay's next snapshot of that document records it,
  within seconds; until then only a write to the shape, reference, field or
  page that holds it may name it again, unless you sent its bytes as above.
  With `[permissions].enforce_private_docs` off, every member reads every file
  in the workspace, and this check refuses nothing.
- **No open-in-editor link yet.** `create_document` returns the document `id`;
  a deep link back into the editor is not yet wired.

## Example: author a document from scratch

```jsonc
// 1. create
{"method":"tools/call","params":{"name":"docushark_create_document",
  "arguments":{"name":"Architecture RFC"}}}
// → { "id": "doc-…" }

// 2. discover the page ids
{"method":"tools/call","params":{"name":"docushark_get_document",
  "arguments":{"docId":"doc-…"}}}
// → pages:[{id:"page-…"}], prosePages:[{id:"page-…"}]

// 3. write prose (Markdown)
{"method":"tools/call","params":{"name":"docushark_set_prose",
  "arguments":{"docId":"doc-…","pageId":"<prose page>",
  "content":"# Overview\n\n## Goals\n\n## Approach"}}}

// 4. draw a diagram
{"method":"tools/call","params":{"name":"docushark_generate_diagram",
  "arguments":{"docId":"doc-…","pageId":"<canvas page>",
  "nodes":[{"id":"client","label":"Client"},{"id":"relay","label":"Relay"}],
  "edges":[{"from":"client","to":"relay","label":"WebSocket"}]}}}
```

A runnable end-to-end smoke test of every tool lives in
[`../../scripts/mcp-smoke.sh`](../../scripts/mcp-smoke.sh).

## Per-provider verification

The bar for this surface is "smooth on every MCP provider," not "works on
one." Each provider should be able to (a) create a document, (b) generate a
structured diagram, and (c) restructure an outline. Status:

| Provider | Status |
| -- | -- |
| Claude Code | ✅ verified (create → prose → outline → diagram round-trip) |
| Claude Desktop | ☐ to verify |
| Cursor | ☐ to verify |
| Zed | ☐ to verify |
| ChatGPT (custom GPT) | ☐ to verify |
| Notion custom agents | ☐ to verify |
| Atlassian Rovo | ☐ to verify |

To add a provider: point it at `/mcp` on the relay (loopback
`http://127.0.0.1:9877/mcp` with `expose = "local"`, or the relay's origin
`https://<host>/mcp` with `expose = "public"`) with the bearer token, run the
three acceptance steps, and tick the box.
