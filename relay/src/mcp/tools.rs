//! MCP tool surface for DocuShark, all namespaced `docushark_*`.
//!
//! Reads:   list_documents, get_document, get_page, get_shape, get_prose,
//!          get_outline
//! Authoring (JP-93 "publish target"): create_document
//! Document manage (JP-350): rename_document, delete_document
//! Diagram writes: add_shape, add_shapes, connect, update_shape,
//!                 generate_diagram
//! Prose writes:   add_prose_page, set_prose, rename_prose_page,
//!                 insert_section, restructure_outline
//! Manage (JP-246/247): delete_shape (cascade connectors), delete_prose_page,
//!                 reorder_shapes, reorder_prose_pages
//!
//! A "document" carries both a diagram canvas (`pages` → shapes) and a
//! written body (`richTextPages`, multi-page TipTap prose stored as HTML).
//! All write tools target the relay store (`ctx.relay`), refuse local
//! renderer-owned docs, and persist through `mutate_with_retry` so a
//! concurrent collaborator edit is never clobbered (optimistic concurrency
//! on `serverVersion`).

use std::sync::Arc;

use serde::Deserialize;
use serde_json::{json, Value};

use crate::server::blobs::BlobStore;
use crate::server::documents::{DocumentStore, SaveOutcome};
use crate::server::protocol::{DocId, WorkspaceId};
use crate::server::S3Backend;
use crate::sync::{DocHandle, DocRegistry};

use super::DocDeletedSink;
use super::connector_geometry;
use super::adapter::{
    apply_dsl_patch, dsl_error, dsl_fixes, dsl_patch_fixes, dsl_to_shape_json, round2, shape_json_to_dsl,
    DslPatch, DslShape, FixAction, ShapeFix,
};
use super::local_mirror::LocalDocumentMirror;
use super::outline::{clamp_level, escape_html, Outline, Section};
use super::layout::{layout_and_route, layout_diagram, LayoutMode, NodeSpec, NODE_H, NODE_W};

/// Type base for canvas (diagram) pages — mirror of `CANVAS_PAGE_BASE` in
/// `src/store/pageNaming.ts`.
const CANVAS_PAGE_BASE: &str = "Canvas";
/// Type base for prose (rich-text) pages — mirror of `PROSE_PAGE_BASE` in
/// `src/store/pageNaming.ts`.
const PROSE_PAGE_BASE: &str = "Prose";

/// Next default page name for a type `base`: the bare `base` for the first page,
/// `${base} p.${n}` thereafter with **monotonic max+1** (the bare base counts as
/// `p.1`; deleted numbers are never reused). Twin of `nextDefaultPageName` in
/// `src/store/pageNaming.ts` — keep the two in sync.
fn next_default_page_name<'a>(base: &str, existing_names: impl Iterator<Item = &'a str>) -> String {
    let prefix = format!("{} p.", base);
    let mut max: u64 = 0;
    let mut saw_base = false;
    for name in existing_names {
        if name == base {
            saw_base = true;
            max = max.max(1);
            continue;
        }
        if let Some(rest) = name.strip_prefix(&prefix) {
            if let Ok(n) = rest.parse::<u64>() {
                if n > 0 {
                    max = max.max(n);
                }
            }
        }
    }
    if max == 0 && !saw_base {
        return base.to_string();
    }
    format!("{} p.{}", base, max + 1)
}

/// Collect the `name` of every page in a `pages` object (canvas `doc["pages"]`
/// or prose `richTextPages["pages"]`), for default-name numbering.
fn page_names(pages: Option<&Value>) -> Vec<String> {
    pages
        .and_then(|v| v.as_object())
        .map(|m| {
            m.values()
                .filter_map(|p| p.get("name").and_then(|n| n.as_str()).map(String::from))
                .collect()
        })
        .unwrap_or_default()
}

/// Where a document came from, surfaced in MCP tool results so clients
/// know whether they're looking at a relay-shared or a (read-only) local
/// mirror of a renderer-owned document.
///
/// The emitted wire string is single-sourced in [`DocSource::wire`] — never
/// hardcode `"relay"` / `"local"` at an emission site (JP-290: two sites had
/// drifted from the old consts before this enum existed).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DocSource {
    /// Relay-stored, workspace-scoped, writable via MCP.
    Relay,
    /// Renderer-owned local document, mirrored read-only.
    Local,
}

impl DocSource {
    /// The value emitted as the `source` field in MCP tool results.
    pub fn wire(self) -> &'static str {
        match self {
            DocSource::Relay => "relay",
            DocSource::Local => "local",
        }
    }
}

/// Bundle of stores + flags passed to tool handlers. The tools used to
/// receive only the relay `DocumentStore`; this grew when local-document
/// mirroring was added so the foundation could read renderer-owned docs
/// alongside relay-shared ones.
pub struct ToolContext<'a> {
    pub relay: &'a Arc<DocumentStore>,
    /// Blob bookkeeping store (index/ACL/refs), shared with the WS/REST path.
    /// The file tools (JP-430) read the same metadata + gates the REST blob
    /// surface enforces.
    pub blob_store: &'a Arc<BlobStore>,
    /// S3/R2 byte store; `None` under the filesystem backend. `get_file`
    /// mints presigned GET URLs through it.
    pub s3: Option<&'a Arc<S3Backend>>,
    /// Lifetime of MCP-minted presigned blob GET URLs (JP-430).
    pub blob_url_ttl_secs: u64,
    /// The effective storage quota for this request (JWT claim override else
    /// config fallback; `None` = unlimited) — enforced by the `add_file`
    /// upload and reported by `get_storage` (JP-430 E3).
    pub quota_bytes: Option<u64>,
    /// `[tenancy.limits] max_blob_bytes` — the per-blob size ceiling, enforced
    /// by the `add_file` upload and reported by `get_storage` (JP-430 E3).
    pub max_blob_bytes: usize,
    /// The effective per-document serialized-size ceiling for this request
    /// (JWT claim override else config fallback; `None` = no ceiling) —
    /// enforced by every document write via `mutate_with_retry` /
    /// `create_document` and reported by `get_storage` (JP-443).
    pub max_doc_bytes: Option<u64>,
    pub local: &'a Arc<LocalDocumentMirror>,
    pub local_enabled: bool,
    /// Workspace the MCP request authenticates against. Derived in
    /// `transport::authenticate` from either the static MCP token
    /// (→ `single_tenant()`) or a relay JWT's `wsp` claim. Threaded
    /// through every relay/local storage call.
    pub workspace_id: WorkspaceId,
    /// JP-370: the authenticated caller's user id, for the per-document access
    /// gate. `None` for the static loopback MCP token (no user identity →
    /// treated as workspace admin; the desktop / self-host flow is unaffected).
    pub user_id: Option<String>,
    /// JP-370: the caller's workspace role string (`"owner"` short-circuits to
    /// full access). Paired with `user_id`.
    pub user_role: Option<crate::auth::WorkspaceRole>,
    /// JP-370: whether to enforce per-document access for JWT callers. Mirrors
    /// `config.permissions.enforce_private_docs`. An input to the permission
    /// resolver, not a switch around it: `false` grants every member Editor,
    /// within the caps the resolver keeps either way.
    pub enforce_private_docs: bool,
    /// Authoritative Y.Doc registry (JP-34). When a shape write targets a
    /// doc that's resident here *and* the doc's hydrated active page, the
    /// write applies to the live Y.Doc (JP-35) and is broadcast to peers,
    /// instead of rewriting the lagging JSON snapshot.
    pub registry: &'a Arc<DocRegistry>,
    /// Sink for live-path CRDT deltas. See [`OnDocUpdate`].
    pub on_doc_update: &'a OnDocUpdate,
    /// Sink invoked by `delete_document` after the store delete to run the
    /// Deleted-event broadcast + blob release (JP-350). See [`DocDeletedSink`].
    pub on_doc_deleted: &'a Arc<DocDeletedSink>,
    /// The blob whose bytes this call sent: `add_file`'s `url` or `base64`
    /// source, stored by the transport before dispatch. Sending the bytes
    /// proves the caller has the file, so a write may refer to it without any
    /// other access ([`refuse_unreadable_blobs`]). `None` for every other call,
    /// and set only by the transport, never from the call's arguments.
    pub uploaded_blob: Option<String>,
}

/// Callback the MCP write path invokes to push a framed CRDT sync update to
/// the clients joined to `(workspace, doc)` — wired to the WS server's
/// `broadcast_to_doc` (JP-35). Synchronous (a `broadcast::Sender::send`), so
/// it's safe to call from the sync tool-dispatch path.
pub type OnDocUpdate = dyn Fn(&WorkspaceId, &DocId, Vec<u8>) + Send + Sync;

impl ToolContext<'_> {
    /// Push a framed CRDT update to the clients joined to this request's
    /// workspace + `doc_id`.
    fn broadcast_update(&self, doc_id: &DocId, framed: Vec<u8>) {
        (self.on_doc_update)(&self.workspace_id, doc_id, framed);
    }

    /// The authorization principal for this MCP caller.
    ///
    /// A JWT caller is a workspace user. The static loopback token has no user
    /// identity and is the trusted service principal — explicitly `Service`,
    /// not "anonymous", because those two must never collapse into one case
    /// once public documents introduce a genuinely untrusted caller.
    fn principal(&self) -> crate::server::permissions::Principal<'_> {
        match (self.user_id.as_deref(), self.user_role) {
            (Some(user_id), Some(workspace_role)) => {
                crate::server::permissions::Principal::User { user_id, workspace_role }
            }
            _ => crate::server::permissions::Principal::Service,
        }
    }

    /// JP-370: enforce per-document access for a JWT caller. Returns the
    /// permission error string when the caller lacks `required` on a *relay*
    /// document, else `Ok`. Bypassed for the static loopback token
    /// (`user_id == None`, treated as admin). A doc that isn't a relay document
    /// (unknown id, or a local-mirror doc) is left to the tool's own not-found /
    /// `reject_if_local` handling — we only gate documents the relay store
    /// actually owns.
    ///
    /// The resolver decides with enforcement off too, as on the REST and
    /// WebSocket surfaces: `enforce_private_docs` is one of its inputs. Off, it
    /// grants every member Editor, but the workspace Viewer role still caps that
    /// at read, and deleting still takes owner access. Deciding here whether to
    /// ask it would let MCP answer differently.
    fn ensure_doc_permission(
        &self,
        doc_id: &DocId,
        required: crate::server::permissions::Permission,
    ) -> Result<(), String> {
        if self.user_id.is_none() {
            return Ok(()); // static loopback token → workspace admin
        }
        // Only gate relay documents; absence here means "not a relay doc" and the
        // caller's normal path reports not-found / handles the local mirror.
        if self.relay.get_metadata(&self.workspace_id, doc_id).is_none() {
            return Ok(());
        }
        match crate::server::permissions::check_permission(
            self.relay,
            &self.workspace_id,
            doc_id,
            &self.principal(),
            self.enforce_private_docs,
            required,
        ) {
            Ok(_) => Ok(()),
            Err(e) => Err(crate::server::permissions::to_error_string(&e)),
        }
    }
}

/// JP-370: classify an MCP tool by the per-document access it requires.
/// `None` means the tool isn't gated by a single document (creation, the
/// catalogue/skills/icons tools, and `list_documents`, which filters its own
/// output). Reads require Viewer; writes require Editor; `delete_document`
/// requires Owner, matching the REST surface.
fn tool_required_permission(name: &str) -> Option<crate::server::permissions::Permission> {
    use crate::server::permissions::Permission;
    match name {
        // No specific target document. (`get_storage` reads workspace-level
        // totals — anyone in the workspace may see them, like `list_documents`.)
        "docushark_list_documents"
        | "docushark_create_document"
        | "docushark_get_skills"
        | "docushark_list_icons"
        | "docushark_list_shapes"
        | "docushark_get_storage"
        | "docushark_resolve_doi" => None,
        // Owner-only (matches REST DELETE /api/docs/:id).
        "docushark_delete_document" => Some(Permission::Owner),
        // Read-only tools.
        "docushark_get_document"
        | "docushark_get_page"
        | "docushark_get_shape"
        | "docushark_get_prose"
        | "docushark_get_outline"
        | "docushark_list_references"
        | "docushark_list_fields"
        | "docushark_list_files"
        | "docushark_get_file"
        | "docushark_get_table" => Some(Permission::Viewer),
        // Everything else mutates a specific existing document → Editor.
        _ => Some(Permission::Editor),
    }
}

/// A single MCP tool descriptor (name, hints, description, input schema).
pub struct ToolDescriptor {
    pub name: &'static str,
    /// What the tool does to relay state. Required, so a new tool cannot be
    /// added without deciding: the rate-limit bucket and the MCP annotations
    /// both derive from it (JP-511).
    pub hints: ToolHints,
    pub description: &'static str,
    pub input_schema: Value,
}

/// What a tool does to relay state. The single source for the MCP tool
/// annotations in `tools/list` and for the rate-limit bucket: any tool that is
/// not `read_only` draws from the per-workspace write bucket.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ToolHints {
    /// Never changes a document, a page, a file or the workspace.
    pub read_only: bool,
    /// May remove or overwrite existing content. Meaningful only for writes.
    pub destructive: bool,
    /// Repeating the call with the same arguments has no further effect.
    pub idempotent: bool,
    /// Reaches a service outside the relay (a DOI lookup).
    pub open_world: bool,
}

impl ToolHints {
    pub const READ: Self = Self {
        read_only: true,
        destructive: false,
        idempotent: true,
        open_world: false,
    };
    pub const READ_OPEN_WORLD: Self = Self {
        open_world: true,
        ..Self::READ
    };
    /// Adds content; repeating the call adds it again.
    pub const WRITE: Self = Self {
        read_only: false,
        destructive: false,
        idempotent: false,
        open_world: false,
    };
    pub const WRITE_OPEN_WORLD: Self = Self {
        open_world: true,
        ..Self::WRITE
    };
    /// Sets a value or position; repeating the call changes nothing further.
    pub const WRITE_IDEMPOTENT: Self = Self {
        idempotent: true,
        ..Self::WRITE
    };
    pub const DESTRUCTIVE: Self = Self {
        destructive: true,
        ..Self::WRITE
    };
    pub const DESTRUCTIVE_IDEMPOTENT: Self = Self {
        destructive: true,
        idempotent: true,
        ..Self::WRITE
    };

    /// MCP `ToolAnnotations` (protocol 2025-06-18). `destructiveHint` and
    /// `idempotentHint` carry meaning only when `readOnlyHint` is false.
    pub fn annotations(&self) -> Value {
        if self.read_only {
            json!({"readOnlyHint": true, "openWorldHint": self.open_world})
        } else {
            json!({
                "readOnlyHint": false,
                "destructiveHint": self.destructive,
                "idempotentHint": self.idempotent,
                "openWorldHint": self.open_world,
            })
        }
    }
}

/// The declared hints for a tool, by advertised name, or `None` for a name no
/// descriptor carries. Built once from `descriptors()` so the rate limiter and
/// `tools/list` can never disagree.
pub fn tool_hints(name: &str) -> Option<ToolHints> {
    static HINTS: std::sync::OnceLock<std::collections::HashMap<&'static str, ToolHints>> =
        std::sync::OnceLock::new();
    HINTS
        .get_or_init(|| descriptors().into_iter().map(|d| (d.name, d.hints)).collect())
        .get(name)
        .copied()
}

#[cfg(test)]
mod tool_hint_tests {
    use super::*;
    use crate::server::permissions::Permission;

    /// JP-511 guard. The hint decides the rate-limit bucket, so the dangerous
    /// mistake is a tool that changes state marked read-only: it would draw
    /// from the read bucket, which is unlimited on loopback and self-host.
    /// Read tools are named get_/list_/resolve_ and nothing else is, so the
    /// name and the hint must agree.
    #[test]
    fn read_only_hint_matches_the_read_naming_convention() {
        for d in descriptors() {
            let verb = d.name.trim_start_matches("docushark_");
            let reads_by_name = ["get_", "list_", "resolve_"]
                .iter()
                .any(|prefix| verb.starts_with(prefix));
            assert_eq!(
                d.hints.read_only, reads_by_name,
                "{}: the read_only hint disagrees with the tool's name",
                d.name
            );
        }
    }

    /// A tool that needs less than Editor access on a private document must not
    /// change it. `create_document` asks for no document's permission: there is
    /// none to hold access to yet, so it asks for the role instead.
    #[test]
    fn tools_callable_without_editor_access_are_read_only() {
        for d in descriptors() {
            let below_editor = matches!(
                tool_required_permission(d.name),
                None | Some(Permission::Viewer)
            );
            if below_editor && d.name != "docushark_create_document" {
                assert!(
                    d.hints.read_only,
                    "{} is callable without Editor access but is not read-only",
                    d.name
                );
            }
        }
    }

    #[test]
    fn deletes_are_destructive_writes() {
        for d in descriptors().into_iter().filter(|d| d.name.contains("_delete_")) {
            assert!(
                !d.hints.read_only && d.hints.destructive,
                "{} deletes content but is not marked destructive",
                d.name
            );
        }
    }

    #[test]
    fn every_descriptor_resolves_its_own_hints() {
        for d in &descriptors() {
            assert_eq!(tool_hints(d.name), Some(d.hints), "{}", d.name);
        }
        assert_eq!(tool_hints("docushark_not_a_tool"), None);
    }

    #[test]
    fn annotations_carry_write_hints_only_for_writes() {
        assert_eq!(
            ToolHints::READ.annotations(),
            json!({"readOnlyHint": true, "openWorldHint": false})
        );
        assert_eq!(
            ToolHints::DESTRUCTIVE_IDEMPOTENT.annotations(),
            json!({
                "readOnlyHint": false,
                "destructiveHint": true,
                "idempotentHint": true,
                "openWorldHint": false
            })
        );
    }
}

/// Return the list of foundation tools advertised via `tools/list`.
pub fn descriptors() -> Vec<ToolDescriptor> {
    vec![
        ToolDescriptor {
            name: "docushark_list_documents",
            hints: ToolHints::READ,
            description:
                "List DocuShark relay documents stored on this host. Returns id, name, modifiedAt, and page counts for each: pageCount (canvas + prose total), with canvasPageCount and prosePageCount giving the breakdown (a document has a diagram canvas and a separate prose body).",
            input_schema: json!({
                "type": "object",
                "properties": {},
                "additionalProperties": false
            }),
        },
        ToolDescriptor {
            name: "docushark_get_document",
            hints: ToolHints::READ,
            description:
                "Return a document by id: top-level metadata plus a list of pages with their ids and names.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "docId": {"type": "string"}
                },
                "required": ["docId"],
                "additionalProperties": false
            }),
        },
        ToolDescriptor {
            name: "docushark_get_page",
            hints: ToolHints::READ,
            description:
                "Return the shapes on a single page as DSL objects, in z-order. Coordinates are shape centres, rounded to 2 decimals. Shape kinds outside the foundation set (rectangle/ellipse/text) are returned in a generic form. A large page is expensive to read whole: call with summary:true first (counts by kind and the bounding box), then read only what you need with ids, kinds, text, region and fields. Filters combine.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "docId": {"type": "string"},
                    "pageId": {"type": "string"},
                    "ids": {"type": "array", "items": {"type": "string"}, "description": "Only these shape ids."},
                    "kinds": {"type": "array", "items": {"type": "string"}, "description": "Only shapes of these kinds (rectangle, ellipse, text, connector, file, or a library kind)."},
                    "text": {"type": "string", "description": "Only shapes whose text contains this, ignoring case."},
                    "region": {
                        "type": "object",
                        "description": "Only shapes whose bounds intersect this rectangle, plus connectors attached to them.",
                        "properties": {
                            "minX": {"type": "number"},
                            "minY": {"type": "number"},
                            "maxX": {"type": "number"},
                            "maxY": {"type": "number"}
                        },
                        "required": ["minX", "minY", "maxX", "maxY"],
                        "additionalProperties": false
                    },
                    "fields": {"type": "array", "items": {"type": "string"}, "description": "Return only these keys of each shape, e.g. [\"kind\", \"text\", \"x\", \"y\"]. id is always included."},
                    "summary": {"type": "boolean", "description": "Return the matching shapes' count by kind and bounding box instead of the shapes."}
                },
                "required": ["docId", "pageId"],
                "additionalProperties": false
            }),
        },
        ToolDescriptor {
            name: "docushark_get_shape",
            hints: ToolHints::READ,
            description:
                "Return a single shape (by id) on a page as a DSL object — the read-one companion to get_page. Useful to inspect a shape before update_shape/delete_shape.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "docId": {"type": "string"},
                    "pageId": {"type": "string"},
                    "id": {"type": "string", "description": "The shape id."}
                },
                "required": ["docId", "pageId", "id"],
                "additionalProperties": false
            }),
        },
        ToolDescriptor {
            name: "docushark_list_files",
            hints: ToolHints::READ,
            description:
                "List every file attached to a document: canvas file shapes (name, MIME type, size, category) and images embedded in prose pages. Each entry carries a blobRef — the content hash to pass to get_file for the bytes. inStore=false means the bytes are not on this relay (e.g. a local-only attachment that was never uploaded).",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "docId": {"type": "string"}
                },
                "required": ["docId"],
                "additionalProperties": false
            }),
        },
        ToolDescriptor {
            name: "docushark_get_file",
            hints: ToolHints::READ,
            description:
                "Fetch an attached file's bytes by blobRef (from list_files or a file shape). Returns either a short-lived download URL to GET directly (object-storage backend) or the base64 bytes inline (filesystem backend, small files only). The blob must be referenced by the given document.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "docId": {"type": "string"},
                    "blobRef": {"type": "string", "description": "SHA-256 content hash of the file (64 lowercase hex chars)."}
                },
                "required": ["docId", "blobRef"],
                "additionalProperties": false
            }),
        },
        ToolDescriptor {
            name: "docushark_get_storage",
            hints: ToolHints::READ,
            description:
                "Workspace storage stats: bytes used by stored files, the storage quota (null = unlimited), and the per-file size ceiling. Check before large add_file uploads.",
            input_schema: json!({
                "type": "object",
                "properties": {},
                "additionalProperties": false
            }),
        },
        ToolDescriptor {
            name: "docushark_add_file",
            hints: ToolHints::WRITE,
            description:
                "Upload a file and attach it to a document as a canvas file card. Provide exactly one source: url (fetched server-side; https-only and the host must be on the relay's ingest allowlist), base64 (small files — the request body caps around 8 MB), or blobRef (attach a file already in the workspace store that you can read, e.g. one list_files shows on a document you can open, or one whose bytes you sent in the last 24 hours; for any other file, send its bytes). The relay stores the bytes content-addressed, enforces the workspace storage quota, and returns the new shape id + blobRef.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "docId": {"type": "string"},
                    "pageId": {"type": "string", "description": "Canvas page to attach the file card to."},
                    "fileName": {"type": "string", "description": "Human file name shown on the card (e.g. \"report.pdf\"); also drives MIME/category inference."},
                    "url": {"type": "string", "description": "https source to fetch server-side. The relay operator must allowlist the host (RELAY_BLOB_INGEST_ALLOWED_HOSTS)."},
                    "authorization": {"type": "string", "description": "Optional Authorization header value sent verbatim to the url source."},
                    "base64": {"type": "string", "description": "File bytes as standard base64 (RFC 4648, padded). For larger files use url or blobRef."},
                    "blobRef": {"type": "string", "description": "SHA-256 hash of a file already in the workspace store that you can read, or whose bytes you sent in the last 24 hours — attaches without uploading. Any other file is refused as not found: send its bytes (base64 or url) instead. A file someone else only just added in the editor can take a few seconds to become attachable."},
                    "mimeType": {"type": "string", "description": "Overrides MIME detection (else: url Content-Type / fileName extension)."},
                    "x": {"type": "number", "description": "Card center X in world units (default 0)."},
                    "y": {"type": "number", "description": "Card center Y in world units (default 0)."},
                    "width": {"type": "number"},
                    "height": {"type": "number"},
                    "label": {"type": "string", "description": "Card label override; defaults to fileName."}
                },
                "required": ["docId", "pageId", "fileName"],
                "additionalProperties": false
            }),
        },
        ToolDescriptor {
            name: "docushark_create_document",
            hints: ToolHints::WRITE,
            description:
                "Create a new, empty DocuShark document in the current workspace. Returns its id and the ids of the one blank canvas page (canvasPageId, for diagrams) and the one blank prose page (prosePageId, for text) it starts with, so you can write straight away — use add_shapes/connect to draw and the prose tools to write. This is the entry point for an agent authoring a document from scratch.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "name": {
                        "type": "string",
                        "description": "Title for the new document. Defaults to \"Untitled Document\"."
                    }
                },
                "additionalProperties": false
            }),
        },
        ToolDescriptor {
            name: "docushark_rename_document",
            hints: ToolHints::WRITE_IDEMPOTENT,
            description:
                "Rename a document (set its title). Updates the document name live for anyone who has it open. Refuses local (renderer-owned) documents.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "docId": {"type": "string"},
                    "name": {"type": "string", "description": "New document title. Must not be empty."}
                },
                "required": ["docId", "name"],
                "additionalProperties": false
            }),
        },
        ToolDescriptor {
            name: "docushark_delete_document",
            hints: ToolHints::DESTRUCTIVE_IDEMPOTENT,
            description:
                "Permanently delete a document and all its pages, prose, and blobs. This cannot be undone on the server; anyone currently viewing it has it moved to their local Trash. Refuses local (renderer-owned) documents.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "docId": {"type": "string"}
                },
                "required": ["docId"],
                "additionalProperties": false
            }),
        },
        ToolDescriptor {
            name: "docushark_get_prose",
            hints: ToolHints::READ,
            description:
                "Read a document's prose (the written body, separate from the diagram canvas). With no pageId, returns every prose page (id, name, order, HTML content); with a pageId, returns just that page. Prose is stored as HTML. Each page carries a 'revision': pass it as expectedRevision to a whole-page write (set_prose without anchor or id, insert_section, restructure_outline, edit_table) so the write is refused if the page changed after this read.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "docId": {"type": "string"},
                    "pageId": {"type": "string", "description": "Optional prose page id; omit to get all prose pages."}
                },
                "required": ["docId"],
                "additionalProperties": false
            }),
        },
        ToolDescriptor {
            name: "docushark_add_prose_page",
            hints: ToolHints::WRITE,
            description:
                "Add a new prose page to a document and return its id. Content is Markdown by default (set format:\"html\" to pass HTML through). Use this to start a new section/chapter of the written document. A list item must start with a line of text: an item that begins with another block (an image, code block, heading, table, quote or nested list) gets an empty first line, reported in 'fixes' (added_line). Unsure what valid content looks like? Call get_skills first for the content contract.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "docId": {"type": "string"},
                    "name": {"type": "string", "description": "Page title. Defaults to \"Prose\" for the first page, then \"Prose p.2\", \"Prose p.3\", …"},
                    "content": {"type": "string", "maxLength": MAX_PROSE_CONTENT_BYTES, "description": "Initial body. Markdown unless format is \"html\". Optional (blank page if omitted). Capped at ~1 MiB."},
                    "format": {"type": "string", "enum": ["markdown", "html"], "description": "Interpretation of content. Default: \"markdown\"."}
                },
                "required": ["docId"],
                "additionalProperties": false
            }),
        },
        ToolDescriptor {
            name: "docushark_set_prose",
            hints: ToolHints::DESTRUCTIVE_IDEMPOTENT,
            description:
                "Write a prose page. By default replaces the entire page body with 'content'. For a TARGETED edit, pass 'anchor' — the current text of the line you want to change — and/or 'id' — the block's durable id (the id=\"blk-…\" attribute get_prose returns; survives text edits): 'content' then replaces only that block, leaving the rest of the page (and all its formatting) untouched. This reaches a single bullet, numbered item, table cell, heading, or paragraph anywhere on the page (the surrounding list/table/quote passes through) — strongly preferred over rewriting the whole page. The anchor must match exactly one line (it doubles as a confirmation lock; none or several → an ERR_ANCHOR_* error, so read the page first and copy the line's text; whitespace is normalized and styling/marks are ignored); with both 'id' and 'anchor', they must agree. A rewrite keeps the block's id (continuity), so links keep working. Content is Markdown by default (set format:\"html\"). Block formatting (cell colour/alignment, heading/paragraph alignment, ordered-list start/type) round-trips — as do table cell spans + column widths (colspan/rowspan/colwidth), inline highlight + text colour (<mark style=\"background-color:…\">, <span style=\"color:…\">), task lists (<ul data-type=\"taskList\">), and a code block's language — so you set them by writing the styled HTML with format:\"html\". The editor's other forms are accepted too (<b>, <i>, <del>, <strike>, styled spans as in a Google Docs paste, Markdown and GFM checkbox task lists); HTML the editor has no equivalent for degrades to its text and is reported in 'fixes'. A list item must start with a line of text. In a whole-page write, an item that begins with another block (an image, code block, heading, table, quote or nested list) gets an empty first line, reported in 'fixes' (added_line). A targeted edit that would leave an item starting with such a block (replacing its first line with one, or with nothing when one follows) is refused (ERR_INSERT_ITEM_HEAD), naming the item; an image, code block, table or quote after an item's line stays in that item. For STRUCTURAL table changes (rows/columns/merges/headers/widths) prefer get_table + edit_table over rewriting table HTML. A whole-page write returns the page's new 'revision'; pass expectedRevision from your last read whenever the document may be open in an editor. Refuses local (renderer-owned) documents. Unsure what valid content looks like? Call get_skills first for the content contract.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "docId": {"type": "string"},
                    "pageId": {"type": "string"},
                    "content": {"type": "string", "maxLength": MAX_PROSE_CONTENT_BYTES, "description": "New content. The whole page body, or — with 'anchor' — just the replacement for the matched line(s). Markdown unless format is \"html\". Capped at ~1 MiB."},
                    "format": {"type": "string", "enum": ["markdown", "html"], "description": "Interpretation of content. Default: \"markdown\"."},
                    "anchor": {"type": "string", "description": "Optional. The current text of the line to replace — a single bullet, table cell, heading, or paragraph, anywhere on the page (its container passes through). Must match exactly one line; whitespace is normalized and styling/marks are ignored. Omit (and omit 'id') to replace the whole page."},
                    "id": {"type": "string", "description": "Optional. The target block's durable id (the id=\"blk-…\" you saw in get_prose / get_outline) — drift-proof addressing that survives text edits. Alone, or WITH 'anchor' as a content check: both must then resolve to the same block (ERR_ID_ANCHOR_MISMATCH otherwise). A stale id fails hard (ERR_ID_NOT_FOUND) — re-read the page rather than guessing."},
                    "anchorUntil": {"type": "string", "description": "Optional. With 'anchor'/'id', replace the inclusive span of sibling lines (same parent block) from the target through the line matching this text."},
                    "untilId": {"type": "string", "description": "Optional. The span end's durable id — the id twin of 'anchorUntil'."},
                    "expectedRevision": {"type": "string", "description": "Optional, whole-page writes only. The page's 'revision' from your last read: if the page has changed since, the write is refused with ERR_STALE_WRITE and nothing is written. Not accepted with anchor or id, which already check the target block."}
                },
                "required": ["docId", "pageId", "content"],
                "additionalProperties": false
            }),
        },
        ToolDescriptor {
            name: "docushark_insert_block",
            hints: ToolHints::WRITE,
            description:
                "Insert a NEW block beside an existing one without rewriting the page — the additive companion to set_prose's anchored edit (use this to ADD a bullet/paragraph/heading; use set_prose+anchor to CHANGE one). Pass 'anchor' — the current text of a block you can see — and the new 'content'; it's placed as a structural sibling of that block. Anchoring a bullet makes the new content a sibling bullet (a task item under a task list); a list in the content gives up its items, which join the anchored list at the anchored item's level; a line of a list item's own (not one inside a quote or table within it) anchors the whole item, so the content lands beside the item. A list item must start with a line of text: beside a bullet, a block after a line (an image, code block, table or quote) joins that line's new bullet, and content that begins with such a block, or holds a list item that does, is refused (ERR_INSERT_ITEM_HEAD), naming the item. To place one outside the list, anchor a block outside it, or add a heading and its body with insert_section. Anchoring a top-level paragraph/heading inserts at the top level; anchoring a line inside a blockquote/table cell inserts within it. 'side' is \"before\" or \"after\" (default \"after\"). The anchor must match exactly one line (else an ERR_ANCHOR_* error). Content is Markdown by default (set format:\"html\"). Refuses local (renderer-owned) documents.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "docId": {"type": "string"},
                    "pageId": {"type": "string"},
                    "anchor": {"type": "string", "description": "The current text of the block to insert beside — a bullet, heading, or paragraph you can see. Must match exactly one line; whitespace is normalized and styling/marks are ignored. Give this and/or 'id'."},
                    "id": {"type": "string", "description": "The anchor block's durable id (from get_prose / get_outline) — drift-proof alternative to 'anchor'; with both, they must agree (ERR_ID_ANCHOR_MISMATCH)."},
                    "side": {"type": "string", "enum": ["before", "after"], "description": "Insert before or after the anchored block. Default: \"after\"."},
                    "content": {"type": "string", "maxLength": MAX_PROSE_CONTENT_BYTES, "description": "The new block(s) to insert. Markdown unless format is \"html\". Inserted beside a bullet, each line becomes a new bullet automatically, and any other block joins the bullet before it, so the content must begin with a line of text or a list. Capped at ~1 MiB."},
                    "format": {"type": "string", "enum": ["markdown", "html"], "description": "Interpretation of content. Default: \"markdown\"."}
                },
                "required": ["docId", "pageId", "content"],
                "additionalProperties": false
            }),
        },
        ToolDescriptor {
            name: "docushark_delete_block",
            hints: ToolHints::DESTRUCTIVE_IDEMPOTENT,
            description:
                "Delete a whole block by anchoring it — remove a paragraph, a heading, a bullet, or a table cell's line, without rewriting the page. Pass 'anchor' — the current text of the block. Removes the block, not just its text: deleting the last bullet removes the now-empty list, and the page never goes truly empty (a last-block delete leaves one empty paragraph). Inside a list item: anchoring the item's only line removes the bullet; anchoring one line of an item that holds more (other lines, nested items) removes just that line; pass wholeItem: true to remove the whole item with everything in it, nested items included. Deleting an item's first line is refused (ERR_DELETE_ITEM_HEAD) when the block after it isn't a line of text (a nested list, heading, code block, table, quote or callout would then head the item), since an item must start with a line of text; pass wholeItem: true, or delete or move those blocks first. The anchor must match exactly one line (else an ERR_ANCHOR_* error). Refuses local (renderer-owned) documents.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "docId": {"type": "string"},
                    "pageId": {"type": "string"},
                    "anchor": {"type": "string", "description": "The current text of the block to delete — a bullet, heading, or paragraph you can see. Must match exactly one line; whitespace is normalized and styling/marks are ignored. Give this and/or 'id'."},
                    "id": {"type": "string", "description": "The block's durable id (from get_prose / get_outline) — drift-proof alternative to 'anchor'; with both, they must agree (ERR_ID_ANCHOR_MISMATCH)."},
                    "wholeItem": {"type": "boolean", "description": "Optional. true: delete the nearest list item holding the block (also from a line inside a quote or table within the item), with all its lines and nested items. Default false: inside an item that holds more, only the anchored line goes. No effect outside a list."}
                },
                "required": ["docId", "pageId"],
                "additionalProperties": false
            }),
        },
        ToolDescriptor {
            name: "docushark_move_block",
            hints: ToolHints::WRITE_IDEMPOTENT,
            description:
                "Move a block to a new position by anchoring both it and a target — reorder bullets within or across lists, or reorder top-level blocks, without rewriting the page. Pass 'anchor' (the block to move) and 'targetAnchor' (the block to move it next to), with 'side' \"before\"/\"after\" (default \"after\"). Moves the whole structural unit — a bullet keeps its nested sub-items. Same-kind only for now: anchor and target must both be bullets, or both top-level blocks; moving a bullet to the top level (or vice versa — the lift/sink case) is refused with ERR_MOVE_CROSS_CONTEXT. Also refuses self-moves and moving a block into its own subtree. Refuses local (renderer-owned) documents.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "docId": {"type": "string"},
                    "pageId": {"type": "string"},
                    "anchor": {"type": "string", "description": "The current text of the block to move — a bullet, heading, or paragraph you can see. Must match exactly one line; whitespace is normalized and styling/marks are ignored. Give this and/or 'id'."},
                    "id": {"type": "string", "description": "The moved block's durable id (from get_prose / get_outline) — drift-proof alternative to 'anchor'; with both, they must agree (ERR_ID_ANCHOR_MISMATCH)."},
                    "targetAnchor": {"type": "string", "description": "The current text of the block to move next to. Must match exactly one line. Give this and/or 'targetId'."},
                    "targetId": {"type": "string", "description": "The destination block's durable id — the id twin of 'targetAnchor'."},
                    "side": {"type": "string", "enum": ["before", "after"], "description": "Place the moved block before or after the target. Default: \"after\"."}
                },
                "required": ["docId", "pageId"],
                "additionalProperties": false
            }),
        },
        ToolDescriptor {
            name: "docushark_rename_prose_page",
            hints: ToolHints::WRITE_IDEMPOTENT,
            description:
                "Rename a prose page. Refuses local documents.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "docId": {"type": "string"},
                    "pageId": {"type": "string"},
                    "name": {"type": "string"}
                },
                "required": ["docId", "pageId", "name"],
                "additionalProperties": false
            }),
        },
        ToolDescriptor {
            name: "docushark_add_canvas_page",
            hints: ToolHints::WRITE,
            description:
                "Add a new (blank) canvas page to a document and return its id. Use this to start a second diagram in the same document; target it with the returned id in add_shape(s)/generate_diagram. Refuses local documents.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "docId": {"type": "string"},
                    "name": {"type": "string", "description": "Page title. Defaults to \"Canvas\" for the first page, then \"Canvas p.2\", \"Canvas p.3\", …"}
                },
                "required": ["docId"],
                "additionalProperties": false
            }),
        },
        ToolDescriptor {
            name: "docushark_rename_canvas_page",
            hints: ToolHints::WRITE_IDEMPOTENT,
            description:
                "Rename a canvas page. Refuses local documents.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "docId": {"type": "string"},
                    "pageId": {"type": "string"},
                    "name": {"type": "string"}
                },
                "required": ["docId", "pageId", "name"],
                "additionalProperties": false
            }),
        },
        ToolDescriptor {
            name: "docushark_reorder_canvas_page",
            hints: ToolHints::WRITE_IDEMPOTENT,
            description:
                "Set the order of a document's canvas pages. 'order' must be a permutation of the current canvas page ids. Refuses local documents.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "docId": {"type": "string"},
                    "order": {"type": "array", "items": {"type": "string"}}
                },
                "required": ["docId", "order"],
                "additionalProperties": false
            }),
        },
        ToolDescriptor {
            name: "docushark_delete_canvas_page",
            hints: ToolHints::DESTRUCTIVE_IDEMPOTENT,
            description:
                "Delete a canvas page by id. Refuses to delete the last remaining canvas page. Repoints the active page if the deleted one was active. Refuses local documents.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "docId": {"type": "string"},
                    "pageId": {"type": "string"}
                },
                "required": ["docId", "pageId"],
                "additionalProperties": false
            }),
        },
        ToolDescriptor {
            name: "docushark_get_outline",
            hints: ToolHints::READ,
            description:
                "Return the heading outline of a prose page as an ordered list of { index, level, title, id }, plus the page's 'revision'. Address a heading by its 'id' (its durable block id) in insert_section and restructure_outline: an index shifts when a heading is added above it, an id does not. Sections are flat: nesting is conveyed by 'level' (1–6), not containment.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "docId": {"type": "string"},
                    "pageId": {"type": "string"}
                },
                "required": ["docId", "pageId"],
                "additionalProperties": false
            }),
        },
        ToolDescriptor {
            name: "docushark_insert_section",
            hints: ToolHints::WRITE,
            description:
                "Insert a new section (a heading plus optional body) into a prose page. Body is Markdown by default (set format:\"html\"). A list item in the body that begins with another block (an image, code block, heading, table, quote or nested list) gets an empty first line, reported in 'fixes' (added_line, with a path counted from the body). Place it right after an existing section with afterId (that heading's id from get_outline; preferred) or afterIndex, or at position:\"start\"|\"end\" (default \"end\"). Returns the new section, the updated outline and the page's new revision. Refuses local documents.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "docId": {"type": "string"},
                    "pageId": {"type": "string"},
                    "level": {"type": "integer", "minimum": 1, "maximum": 6, "description": "Heading level 1–6."},
                    "title": {"type": "string", "description": "Heading text (plain)."},
                    "body": {"type": "string", "description": "Optional section body below the heading."},
                    "format": {"type": "string", "enum": ["markdown", "html"], "description": "Interpretation of body. Default: \"markdown\"."},
                    "position": {"type": "string", "enum": ["start", "end"], "description": "Where to insert when neither afterId nor afterIndex is given. Default: \"end\"."},
                    "afterId": {"type": "string", "description": "Insert after the section whose heading has this durable id (from get_outline). Takes precedence over position."},
                    "afterIndex": {"type": "integer", "minimum": 0, "description": "Insert after the section at this 0-based heading index. Prefer afterId: an index shifts when a heading is added above it. With afterId, both must name the same heading."},
                    "expectedRevision": expected_revision_schema()
                },
                "required": ["docId", "pageId", "level", "title"],
                "additionalProperties": false
            }),
        },
        ToolDescriptor {
            name: "docushark_restructure_outline",
            hints: ToolHints::WRITE,
            description:
                "Restructure a prose page's outline. op=\"promote\" makes a heading more prominent (level −1), \"demote\" less (level +1), \"move\" relocates a section to the position another heading holds now. Name the heading by 'id' (its durable block id from get_outline; preferred) or 'index', and the move destination by 'toId' or 'toIndex'. Returns the affected section, the updated outline and the page's new revision. Refuses local documents.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "docId": {"type": "string"},
                    "pageId": {"type": "string"},
                    "op": {"type": "string", "enum": ["promote", "demote", "move"]},
                    "id": {"type": "string", "description": "The heading's durable block id from get_outline. Preferred over index: it still names the same heading after others are added above it."},
                    "index": {"type": "integer", "minimum": 0, "description": "0-based heading index from get_outline. With id, both must name the same heading."},
                    "toId": {"type": "string", "description": "For op=\"move\": the heading whose current position the section moves to."},
                    "toIndex": {"type": "integer", "minimum": 0, "description": "For op=\"move\": the 0-based position the section moves to. With toId, both must name the same heading."},
                    "expectedRevision": expected_revision_schema()
                },
                "required": ["docId", "pageId", "op"],
                "additionalProperties": false
            }),
        },
        ToolDescriptor {
            name: "docushark_get_table",
            hints: ToolHints::READ,
            description:
                "Read a prose-page table as a resolved, span-aware grid — the coordinate model edit_table addresses. Returns rows/cols and one entry per cell: its 0-based grid slot (row, col — a merged cell is addressable through ANY slot it covers), tag (th/td), colspan/rowspan, text, colwidth, styling, and the first in-cell block's durable id (edit that cell's text via set_prose with that id). Select the table with tableIndex (0-based, document order) or an anchor/id of content inside it; omit both when the page has one table. Always read this before edit_table — its coordinates are the ones ops take. Also returns the page's 'revision' for edit_table's expectedRevision.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "docId": {"type": "string"},
                    "pageId": {"type": "string"},
                    "tableIndex": {"type": "integer", "minimum": 0, "description": "Which table (0-based, document order). Omit when the page has one table or when selecting by anchor/id."},
                    "anchor": {"type": "string", "description": "Text of a line INSIDE the table (selects the table containing it)."},
                    "id": {"type": "string", "description": "Durable block id of a line inside the table — drift-proof alternative to 'anchor'."}
                },
                "required": ["docId", "pageId"],
                "additionalProperties": false
            }),
        },
        ToolDescriptor {
            name: "docushark_edit_table",
            hints: ToolHints::DESTRUCTIVE,
            description:
                "Structural table surgery — one operation per call, addressed by get_table's 0-based span-aware grid coordinates (read it first; stale coordinates fail with ERR_CELL_RANGE, never guess). Ops: addRow/addColumn (at 'row'/'col', side before/after — a merged cell spanning the boundary grows instead of splitting), deleteRow/deleteColumn (spans shrink; the last row/column is refused), mergeCells (fromRow/fromCol → toRow/toCol rectangle; contents concatenate onto the top-left cell; a rectangle cutting through a merged cell is refused), splitCell (row/col; content stays on the anchor), setCellAttrs (row/col + backgroundColor/align/scope, empty string clears; scope is header-only), moveRow/moveColumn (from/to; refused on tables with merged cells), toggleHeaderRow/toggleHeaderColumn (row 0 / column 0), setColumnWidth (col + width px; omit width to clear). Returns the post-op grid. Writes the whole page (same granularity as restructure_outline) and returns its new revision; pass expectedRevision from your last read so the write is refused if the page changed. Refuses local documents. Table cell TEXT edits don't need this — use set_prose with the cell's block id.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "docId": {"type": "string"},
                    "pageId": {"type": "string"},
                    "op": {"type": "string", "enum": ["addRow", "addColumn", "deleteRow", "deleteColumn", "mergeCells", "splitCell", "setCellAttrs", "moveRow", "moveColumn", "toggleHeaderRow", "toggleHeaderColumn", "setColumnWidth"]},
                    "tableIndex": {"type": "integer", "minimum": 0, "description": "Which table (0-based, document order). Omit when the page has one table or when selecting by anchor/id."},
                    "anchor": {"type": "string", "description": "Text of a line INSIDE the table (selects the table containing it)."},
                    "id": {"type": "string", "description": "Durable block id of a line inside the table — drift-proof alternative to 'anchor'."},
                    "row": {"type": "integer", "minimum": 0, "description": "Grid row for addRow/deleteRow/splitCell/setCellAttrs."},
                    "col": {"type": "integer", "minimum": 0, "description": "Grid column for addColumn/deleteColumn/splitCell/setCellAttrs/setColumnWidth."},
                    "side": {"type": "string", "enum": ["before", "after"], "description": "For addRow/addColumn. Default: \"after\"."},
                    "fromRow": {"type": "integer", "minimum": 0, "description": "mergeCells: one corner of the rectangle."},
                    "fromCol": {"type": "integer", "minimum": 0},
                    "toRow": {"type": "integer", "minimum": 0, "description": "mergeCells: the opposite corner."},
                    "toCol": {"type": "integer", "minimum": 0},
                    "from": {"type": "integer", "minimum": 0, "description": "moveRow/moveColumn: source index."},
                    "to": {"type": "integer", "minimum": 0, "description": "moveRow/moveColumn: destination index."},
                    "backgroundColor": {"type": "string", "description": "setCellAttrs: CSS colour; \"\" clears."},
                    "align": {"type": "string", "description": "setCellAttrs: text-align (left/center/right); \"\" clears."},
                    "scope": {"type": "string", "description": "setCellAttrs: header scope (col/row); \"\" clears; header cells only."},
                    "width": {"type": "integer", "minimum": 0, "description": "setColumnWidth: pixels; omit or 0 to clear."},
                    "expectedRevision": expected_revision_schema()
                },
                "required": ["docId", "pageId", "op"],
                "additionalProperties": false
            }),
        },
        ToolDescriptor {
            name: "docushark_generate_diagram",
            hints: ToolHints::WRITE,
            description:
                "Generate a whole diagram in one call from a graph of nodes and edges. Each node becomes a labelled shape (rectangle by default, or ellipse); each edge becomes a connector between two nodes. The relay auto-positions everything: \"layered\" (top-down by edge direction with crossing minimization, good for flow/architecture diagrams; the default when edges exist) or \"grid\". Connectors attach to typed anchors and by default are routed orthogonally around intervening shapes with explicit waypoints; pass routing \"straight\" for plain anchor-to-anchor lines. Reference nodes in edges by their caller-supplied 'id'. Returns the map of node id → created shape id, plus the connector ids. Pass a 'key' whenever the call might be retried: the shapes' ids derive from it (\"<key>:<node id>\"), so a repeat is refused with ERR_DIAGRAM_EXISTS instead of drawing a second copy. Without a key, running it again adds a second copy. Refuses local documents.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "docId": {"type": "string"},
                    "pageId": {"type": "string"},
                    "nodes": {
                        "type": "array",
                        "minItems": 1,
                        "items": {
                            "type": "object",
                            "properties": {
                                "id": {"type": "string", "description": "Caller-supplied logical id, referenced by edges. Must be unique within the call."},
                                "label": {"type": "string", "description": "Text shown in the shape. Defaults to the id."},
                                "kind": {"type": "string", "enum": ["rectangle", "ellipse"], "description": "Shape kind. Default: \"rectangle\"."}
                            },
                            "required": ["id"],
                            "additionalProperties": false
                        }
                    },
                    "edges": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "from": {"type": "string", "description": "Source node id."},
                                "to": {"type": "string", "description": "Target node id."},
                                "label": {"type": "string"}
                            },
                            "required": ["from", "to"],
                            "additionalProperties": false
                        }
                    },
                    "layout": {"type": "string", "enum": ["layered", "grid"], "description": "Placement strategy. Default: \"layered\" when edges are present, else \"grid\"."},
                    "routing": {"type": "string", "enum": ["orthogonal", "straight"], "description": "Connector routing. \"orthogonal\" (default) routes right-angle paths around intervening shapes and emits waypoints; \"straight\" draws plain anchor-to-anchor lines."},
                    "key": {"type": "string", "pattern": "^[A-Za-z0-9_.-]{1,64}$", "description": "Makes the call safe to retry: shape ids become \"<key>:<node id>\" and connector ids \"<key>:<from>-><to>\", so a repeat is refused (ERR_DIAGRAM_EXISTS) with nothing written. Use a new key for a new diagram on the same page."}
                },
                "required": ["docId", "pageId", "nodes"],
                "additionalProperties": false
            }),
        },
        ToolDescriptor {
            name: "docushark_add_shape",
            hints: ToolHints::WRITE,
            description:
                "Add a single shape (rectangle, ellipse, text, or connector) to a page. Returns the id assigned. Warns if the document is locked by another user. Refuses local (renderer-owned) documents — those are read-only via MCP.",
            input_schema: dsl_shape_input_schema(),
        },
        ToolDescriptor {
            name: "docushark_add_shapes",
            hints: ToolHints::WRITE,
            description:
                "Add multiple shapes to a page in a single call. All-or-nothing: if any shape is invalid the whole batch is rejected and nothing is written. Returns the assigned ids in order.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "docId": {"type": "string"},
                    "pageId": {"type": "string"},
                    "shapes": {
                        "type": "array",
                        "items": dsl_shape_schema_inline(),
                        "minItems": 1
                    }
                },
                "required": ["docId", "pageId", "shapes"],
                "additionalProperties": false
            }),
        },
        ToolDescriptor {
            name: "docushark_connect",
            hints: ToolHints::WRITE,
            description:
                "Convenience over add_shape for connectors: creates a connector between two existing shapes on the same page. Anchors default to 'center'. With routing \"orthogonal\" the relay routes it around the shapes in between and stores the route, so a read returns it. Returns the new connector id.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "docId": {"type": "string"},
                    "pageId": {"type": "string"},
                    "fromId": {"type": "string", "description": "Id of the shape the connector starts at."},
                    "toId": {"type": "string", "description": "Id of the shape the connector ends at."},
                    "fromAnchor": {"type": "string", "enum": ["center","top","right","bottom","left"], "description": "Side of the start shape to attach to. \"center\" (the default) aims at the shape's centre and stops at its edge."},
                    "toAnchor": {"type": "string", "enum": ["center","top","right","bottom","left"], "description": "Side of the end shape to attach to. \"center\" (the default) aims at the shape's centre and stops at its edge."},
                    "label": {"type": "string", "description": "Optional text shown on the connector. Keep it short: a label longer than the connector overlaps the shapes it joins."},
                    "routing": {"type": "string", "enum": ["straight", "orthogonal"], "description": "Connector routing. \"straight\" (the default) draws a line between the two anchors; \"orthogonal\" routes right-angle paths around intervening shapes and stores its waypoints."}
                },
                "required": ["docId", "pageId", "fromId", "toId"],
                "additionalProperties": false
            }),
        },
        ToolDescriptor {
            name: "docushark_update_shape",
            hints: ToolHints::WRITE_IDEMPOTENT,
            description:
                "Apply a partial DSL patch to an existing shape. Any subset of x, y, w, h, text, style, and icon fields (iconId/iconDisplayMode/iconSize) may be supplied; absent fields are left untouched. An empty iconId clears the icon. Refuses local documents.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "docId": {"type": "string"},
                    "pageId": {"type": "string"},
                    "id": {"type": "string"},
                    "patch": {
                        "type": "object",
                        "properties": {
                            "x": {"type": "number", "description": "New centre x in canvas units."},
                            "y": {"type": "number", "description": "New centre y in canvas units."},
                            "w": {"type": "number", "description": "New width. For an ellipse, the horizontal diameter."},
                            "h": {"type": "number", "description": "New height. For an ellipse, the vertical diameter."},
                            "text": {"type": "string", "description": "New label (rectangle, ellipse, connector) or content (text shape)."},
                            "iconId": {"type": "string", "description": "Icon-library id from docushark_list_icons. Empty string clears the icon."},
                            "iconDisplayMode": {"type": "string", "enum": ["inside","badge","icon-only"]},
                            "iconSize": {"type": "number"},
                            "style": dsl_style_schema_inline()
                        },
                        "additionalProperties": false
                    }
                },
                "required": ["docId", "pageId", "id", "patch"],
                "additionalProperties": false
            }),
        },
        ToolDescriptor {
            name: "docushark_delete_shape",
            hints: ToolHints::DESTRUCTIVE_IDEMPOTENT,
            description:
                "Delete a shape by id; a group goes with every shape in it. Connectors attached to a deleted shape (start or end) are removed too, so no dangling connectors are left. Returns the ids actually deleted. Refuses local documents.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "docId": {"type": "string"},
                    "pageId": {"type": "string"},
                    "id": {"type": "string", "description": "The shape id to delete."}
                },
                "required": ["docId", "pageId", "id"],
                "additionalProperties": false
            }),
        },
        ToolDescriptor {
            name: "docushark_delete_shapes",
            hints: ToolHints::DESTRUCTIVE_IDEMPOTENT,
            description:
                "Delete several shapes in one write: all of them or, if any id isn't on the page, none (ERR_SHAPE_NOT_FOUND lists the missing ids). A group's shapes, and connectors attached to a deleted shape, are removed too, as with delete_shape. Returns the ids actually deleted. Use it to undo a generated diagram (its ids are in generate_diagram's result). Refuses local documents.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "docId": {"type": "string"},
                    "pageId": {"type": "string"},
                    "ids": {"type": "array", "items": {"type": "string"}, "minItems": 1, "maxItems": 2000, "description": "The shape ids to delete."}
                },
                "required": ["docId", "pageId", "ids"],
                "additionalProperties": false
            }),
        },
        ToolDescriptor {
            name: "docushark_restack_shapes",
            hints: ToolHints::WRITE_IDEMPOTENT,
            description:
                "Move shapes in the z-order without reading the page: to the front, to the back, or just above or below another shape ('relativeTo'). The moved shapes keep their order among themselves. Use it instead of reorder_shapes, which needs every id on the page. Refuses local documents.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "docId": {"type": "string"},
                    "pageId": {"type": "string"},
                    "ids": {"type": "array", "items": {"type": "string"}, "minItems": 1, "maxItems": 2000, "description": "The shapes to move."},
                    "position": {"type": "string", "enum": ["front", "back", "above", "below"], "description": "\"front\" and \"back\" move them in front of or behind everything; \"above\" and \"below\" put them just in front of or behind 'relativeTo'."},
                    "relativeTo": {"type": "string", "description": "The shape to move them above or below; required for \"above\" and \"below\", and not one of 'ids'."}
                },
                "required": ["docId", "pageId", "ids", "position"],
                "additionalProperties": false
            }),
        },
        ToolDescriptor {
            name: "docushark_delete_prose_page",
            hints: ToolHints::DESTRUCTIVE_IDEMPOTENT,
            description:
                "Delete a prose page by id. Refuses to delete the last remaining prose page (a document always has at least one). Note: in a connected editor the page's tab may persist until reload (the prose page list isn't yet live-synced); its content is removed immediately. Refuses local documents.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "docId": {"type": "string"},
                    "pageId": {"type": "string", "description": "The prose page id to delete."}
                },
                "required": ["docId", "pageId"],
                "additionalProperties": false
            }),
        },
        ToolDescriptor {
            name: "docushark_reorder_shapes",
            hints: ToolHints::WRITE_IDEMPOTENT,
            description:
                "Set the z-order (front-to-back stacking) of a page's shapes. 'order' must be a permutation of the page's current shape ids — every id present, none added or duplicated (read get_page first). Later ids render on top. Refuses local documents.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "docId": {"type": "string"},
                    "pageId": {"type": "string"},
                    "order": {
                        "type": "array",
                        "items": {"type": "string"},
                        "description": "All of the page's shape ids in the new z-order (back to front)."
                    }
                },
                "required": ["docId", "pageId", "order"],
                "additionalProperties": false
            }),
        },
        ToolDescriptor {
            name: "docushark_reorder_prose_pages",
            hints: ToolHints::WRITE_IDEMPOTENT,
            description:
                "Set the order of a document's prose pages. 'order' must be a permutation of the current prose page ids (read get_prose first). Note: in a connected editor the tab order may update only on reload (the prose page list isn't yet live-synced). Refuses local documents.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "docId": {"type": "string"},
                    "order": {
                        "type": "array",
                        "items": {"type": "string"},
                        "description": "All of the document's prose page ids in the new order."
                    }
                },
                "required": ["docId", "order"],
                "additionalProperties": false
            }),
        },
        ToolDescriptor {
            name: "docushark_list_references",
            hints: ToolHints::READ,
            description:
                "Return a document's reference library (citations) as CSL-JSON items in display order, plus the active citation style. Read-only.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "docId": {"type": "string"}
                },
                "required": ["docId"],
                "additionalProperties": false
            }),
        },
        ToolDescriptor {
            name: "docushark_resolve_doi",
            hints: ToolHints::READ_OPEN_WORLD,
            description:
                "Resolve a DOI to a CSL-JSON reference via doi.org content negotiation, WITHOUT modifying any document. Use it to preview a reference before add_reference. Returns the CSL item.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "doi": {"type": "string", "description": "A DOI, bare (10.xxxx/…) or as a doi.org URL / doi: scheme."}
                },
                "required": ["doi"],
                "additionalProperties": false
            }),
        },
        ToolDescriptor {
            name: "docushark_add_reference",
            hints: ToolHints::WRITE_OPEN_WORLD,
            description:
                "Add one or more references (citations) to a document's reference library. Supply EITHER 'doi' (resolved via doi.org to CSL-JSON) OR 'items' (raw CSL-JSON object(s)). Deduplicates by DOI then id; returns the ids added and how many were skipped as duplicates. This populates the library. To CITE a reference inline, write <span data-citation data-ref-id=\"<id>\" data-label=\"(Author, Year)\">(Author, Year)</span> via set_prose (format:\"html\"), where <id> is an id returned here — for scholarly or researched content, prefer real citations over a hand-typed reference list. The data-label is a CACHE, not the source of truth: a connected editor recomputes it from the library entry in the active citation style and writes the result back, so a label that renders wrong means the LIBRARY ENTRY is wrong — most often a missing author, which makes the formatter fall back to a title-first form. Repair it with update_reference; rewriting the label alone will be overwritten. To add the reference list, place an empty <div data-bibliography></div> via set_prose (Markdown or HTML format); the editor renders the formatted list from the library and caches it in the node, so never type the entries. A connected editor sees new references on reload (references aren't live-synced yet). Refuses local (renderer-owned) documents.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "docId": {"type": "string"},
                    "doi": {"type": "string", "description": "A DOI to resolve and add. Mutually complementary with 'items'; supply at least one."},
                    "items": {
                        "type": "array",
                        "items": {"type": "object"},
                        "description": "CSL-JSON reference object(s) to add directly. Each should carry an 'id' (and ideally 'DOI'). Supply 'doi' instead to resolve one from a DOI."
                    }
                },
                "required": ["docId"],
                "additionalProperties": false
            }),
        },
        ToolDescriptor {
            name: "docushark_update_reference",
            hints: ToolHints::WRITE_IDEMPOTENT,
            description:
                "Repair an existing reference in a document's library. Supply 'id' (the library key) and 'item' (CSL-JSON). By default the fields you supply are MERGED into the existing entry, and an explicit null clears a field; pass replace:true to swap the whole item instead. The 'id' cannot be changed here — renaming it would orphan every inline citation pointing at it. Fails if 'id' is not already in the library; use add_reference to create one. This is the tool for an inline citation that renders with the wrong text: the inline data-label is a cache the editor recomputes from the library, so fixing the entry here is what changes what readers see. Refuses local (renderer-owned) documents.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "docId": {"type": "string"},
                    "id": {"type": "string", "description": "Id of the reference to repair, as returned by add_reference or list_references."},
                    "item": {"type": "object", "description": "CSL-JSON fields to merge into the entry (or the whole replacement item when replace:true). An explicit null clears a field."},
                    "replace": {"type": "boolean", "description": "Replace the whole item instead of merging the supplied fields. Default false."}
                },
                "required": ["docId", "id", "item"],
                "additionalProperties": false
            }),
        },
        ToolDescriptor {
            name: "docushark_delete_reference",
            hints: ToolHints::DESTRUCTIVE_IDEMPOTENT,
            description:
                "Remove a reference from a document's library, and from the bibliography generated off it. REFUSES by default when the reference is still cited inline, naming where (page id and block id) and how many, so the blast radius is visible before you act; pass force:true to delete anyway, which leaves those inline citations unresolved. To repair a wrong entry rather than remove it, use update_reference. Refuses local (renderer-owned) documents.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "docId": {"type": "string"},
                    "id": {"type": "string", "description": "Id of the reference to remove."},
                    "force": {"type": "boolean", "description": "Delete even though the reference is still cited inline, leaving those citations unresolved. Default false."}
                },
                "required": ["docId", "id"],
                "additionalProperties": false
            }),
        },
        ToolDescriptor {
            name: "docushark_list_fields",
            hints: ToolHints::READ,
            description:
                "Return a document's fields (reusable named values like \"Company\" or \"Version\") in display order, each as {name, value}. Read-only.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "docId": {"type": "string"}
                },
                "required": ["docId"],
                "additionalProperties": false
            }),
        },
        ToolDescriptor {
            name: "docushark_set_fields",
            hints: ToolHints::WRITE_IDEMPOTENT,
            description:
                "Set or update one or more document fields (reusable named values). Each field is upserted by name: a new name is created, an existing name has its value replaced. Returns the names written and which were newly added. To reference a field in prose, write {{name}} in Markdown via set_prose/add_prose_page (it becomes a live field placeholder). Refuses local (renderer-owned) documents.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "docId": {"type": "string"},
                    "fields": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "name": {"type": "string", "description": "Field name — the {{name}} token. Required, non-empty."},
                                "value": {"type": "string", "description": "Field value. Substituted wherever {{name}} appears. Defaults to empty."}
                            },
                            "required": ["name"],
                            "additionalProperties": false
                        },
                        "description": "The fields to set (upsert by name)."
                    }
                },
                "required": ["docId", "fields"],
                "additionalProperties": false
            }),
        },
        ToolDescriptor {
            name: "docushark_get_skills",
            hints: ToolHints::READ,
            description:
                "Learn how to drive DocuShark before writing. With no arguments, returns the content contract (the rules for valid prose + shapes, so your writes aren't malformed) and a catalogue of recipes. Pass {skill:\"<slug>\"} for a recipe's full steps. Call this first if you're unsure how a tool expects its input.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "skill": {"type": "string", "description": "A recipe slug from the catalogue. Omit to get the contract + catalogue."}
                },
                "additionalProperties": false
            }),
        },
        ToolDescriptor {
            name: "docushark_list_icons",
            hints: ToolHints::READ,
            description:
                "Discover icon IDs to put on shapes. Returns {id, name, category} entries plus the total match count and the available categories. Filter with `query` (substring over id + name) and/or `category` — the cloud sets are large, so always filter or page with `limit`. Apply an icon by setting `iconId` (with `iconDisplayMode`) on a shape via add_shape/add_shapes/update_shape. Read-only.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "query": {"type": "string", "description": "Case-insensitive substring matched against icon id + name (e.g. \"database\", \"lambda\")."},
                    "category": {"type": "string", "description": "Restrict to one category, e.g. cloud-aws, cloud-azure, cloud-gcp, devops, databases, languages, frameworks, arrows, shapes, symbols, tech, general."},
                    "limit": {"type": "integer", "minimum": 1, "maximum": 200, "description": "Max results to return (default 50, max 200). `total` reports the true match count."}
                },
                "additionalProperties": false
            }),
        },
        ToolDescriptor {
            name: "docushark_list_shapes",
            hints: ToolHints::READ,
            description:
                "Discover the library shapes you can add by type: flowchart, UML (use case, class, sequence, activity), ERD, and the basic shapes and frames (polygon, star, block arrow, callout, cylinder, cloud, sticky note, frame). Returns {type, name, category, width, height, description, props} entries and the categories; each prop is {key, type, min?, max?, options?}. Add one with add_shape/add_shapes: kind \"library\", type, and props for its settings. Filter with `query` (substring over type, name and description) and/or `category`. Read-only.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "query": {"type": "string", "description": "Case-insensitive substring matched against type, name and description (e.g. \"decision\", \"lifeline\")."},
                    "category": {"type": "string", "description": "Restrict to one category: flowchart, uml-usecase, erd, uml-class, uml-sequence, uml-activity, basic (which holds frames too)."}
                },
                "additionalProperties": false
            }),
        },
    ]
}

/// `docushark_list_shapes` — read-only discovery of the library shapes an agent
/// may add by type (DSK-237), from the embedded catalogue.
fn list_shapes(args: &Value) -> Result<ToolOutcome, String> {
    let query = args.get("query").and_then(Value::as_str).map(str::to_lowercase);
    let category = args.get("category").and_then(Value::as_str);
    let all = super::library::shapes();
    let mut categories: Vec<&str> = all.iter().map(|s| s.category.as_str()).collect();
    categories.dedup();
    let shapes: Vec<Value> = all
        .iter()
        .filter(|s| category.map_or(true, |c| s.category == c))
        .filter(|s| {
            query.as_deref().map_or(true, |q| {
                s.shape_type.to_lowercase().contains(q)
                    || s.name.to_lowercase().contains(q)
                    || s.description.as_deref().is_some_and(|d| d.to_lowercase().contains(q))
            })
        })
        .map(|s| {
            let props: Vec<Value> = s
                .props
                .iter()
                .map(|p| {
                    let mut v = json!({"key": p.key, "type": p.kind});
                    if let Some(min) = p.min {
                        v["min"] = json!(min);
                    }
                    if let Some(max) = p.max {
                        v["max"] = json!(max);
                    }
                    if let Some(options) = &p.options {
                        v["options"] = json!(options);
                    }
                    v
                })
                .collect();
            json!({
                "type": s.shape_type,
                "name": s.name,
                "category": s.category,
                "width": s.width,
                "height": s.height,
                "description": s.description,
                "props": props,
            })
        })
        .collect();
    Ok(ToolOutcome {
        result: json!({"total": shapes.len(), "shapes": shapes, "categories": categories}),
        changed_doc_id: None,
        change_detail: None,
    })
}

/// Schema for the optional revision precondition on the whole-page prose
/// writers (JP-513).
fn expected_revision_schema() -> Value {
    json!({
        "type": "string",
        "description": "Optional. The page's 'revision' from your last read (get_prose, get_outline or get_table). If the page has changed since, the write is refused with ERR_STALE_WRITE and nothing is written. Pass it whenever the document may be open in an editor."
    })
}

fn dsl_style_schema_inline() -> Value {
    json!({
        "type": "object",
        "description": "Colours and outline. Only these four keys take effect; any other key is dropped and reported in fixes.",
        "properties": {
            "fill": {"type": "string", "description": "Fill colour: a CSS colour such as \"#1e3a5f\", or \"auto\"."},
            "stroke": {"type": "string", "description": "Outline colour: a CSS colour, or \"auto\"."},
            "strokeWidth": {"type": "number", "description": "Outline width in canvas units."},
            "labelColor": {"type": "string", "description": "Text colour: a CSS colour, or \"auto\" to pick a colour that contrasts with the fill. Left unset on a new rectangle or ellipse, it is \"auto\"."}
        },
        "additionalProperties": false
    })
}

fn dsl_shape_schema_inline() -> Value {
    json!({
        "type": "object",
        "properties": {
            "kind": {"type": "string", "enum": ["rectangle", "ellipse", "text", "connector", "library"], "description": "What to draw. A connector joins two existing shapes named by startShapeId and endShapeId. \"library\" adds a flowchart, UML, ERD or basic shape, or a frame, named by `type` (docushark_list_shapes lists them)."},
            "type": {"type": "string", "description": "Library-only. The shape type, e.g. \"diamond\" or \"seq-lifeline\", from docushark_list_shapes. Width and height default to the type's own."},
            "props": {"type": "object", "description": "Library-only. The type's settings, keyed as docushark_list_shapes names them (e.g. {\"headType\": \"actor\"}). Unknown keys and unaccepted values are dropped and reported in fixes."},
            "x": {"type": "number", "description": "Centre x in canvas units. Shapes are positioned by their centre, not their top-left corner."},
            "y": {"type": "number", "description": "Centre y in canvas units; y grows downward."},
            "w": {"type": "number", "description": "Width in canvas units. For an ellipse, the horizontal diameter."},
            "h": {"type": "number", "description": "Height in canvas units. For an ellipse, the vertical diameter."},
            "text": {"type": "string", "description": "The label of a rectangle, ellipse or connector, or the content of a text shape."},
            "id": {"type": "string", "description": "Optional id of your choosing, unique within the page. An id that already exists is refused, so a retried call cannot duplicate the shape."},
            "startShapeId": {"type": "string", "description": "Connector-only. Id of the shape the connector starts at."},
            "endShapeId": {"type": "string", "description": "Connector-only. Id of the shape the connector ends at."},
            "startAnchor": {"type": "string", "enum": ["center","top","right","bottom","left"], "description": "Connector-only. Side of the start shape to attach to. \"center\" aims at the shape's centre and stops at its edge."},
            "endAnchor": {"type": "string", "enum": ["center","top","right","bottom","left"], "description": "Connector-only. Side of the end shape to attach to. \"center\" aims at the shape's centre and stops at its edge."},
            "routingMode": {"type": "string", "enum": ["straight","orthogonal"], "description": "Connector-only. \"straight\" (the default) draws a line between the two anchors; \"orthogonal\" routes right-angle paths around the shapes in between, and the relay stores the route."},
            "startArrowStyle": {
                "type": "string",
                "enum": ["none","triangle","open","diamond"],
                "description": "Connector-only. Arrowhead style at the start endpoint. Default: \"none\"."
            },
            "endArrowStyle": {
                "type": "string",
                "enum": ["none","triangle","open","diamond"],
                "description": "Connector-only. Arrowhead style at the end endpoint. Default: \"triangle\"."
            },
            "iconId": {"type": "string", "description": "Rectangle/ellipse only. Icon-library id from docushark_list_icons (e.g. \"builtin:aws-amazon-s3\")."},
            "iconDisplayMode": {"type": "string", "enum": ["inside","badge","icon-only"], "description": "How the icon renders. Default \"inside\". Use \"icon-only\" for a pure icon node (no fill/stroke)."},
            "iconSize": {"type": "number", "description": "Icon size in px. Default 24. Ignored for icon-only (fills the shape)."},
            "style": dsl_style_schema_inline()
        },
        "required": ["kind"],
        "additionalProperties": false
    })
}

fn dsl_shape_input_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "docId": {"type": "string"},
            "pageId": {"type": "string"},
            "shape": dsl_shape_schema_inline()
        },
        "required": ["docId", "pageId", "shape"],
        "additionalProperties": false
    })
}

/// Outcome of a tool call.
#[derive(Debug)]
pub struct ToolOutcome {
    /// JSON value returned to the caller (wrapped by transport into MCP
    /// content blocks).
    pub result: Value,
    /// If `Some`, the transport should also broadcast a doc-changed event
    /// for this document id so the running app reloads.
    pub changed_doc_id: Option<DocId>,
    /// Structured description of what changed, for the in-process Tauri
    /// event bridge that lets the running app apply the delta directly
    /// (avoiding a full reload). `None` when the tool didn't mutate.
    ///
    /// Payload schema (matches `McpDocChangedEvent.change` in TS):
    ///   { "kind": "shape-added",   "pageId": ..., "shape":   {...BaseShape...} }
    ///   { "kind": "shapes-added",  "pageId": ..., "shapes":  [ {...}, ... ] }
    ///   { "kind": "shape-updated", "pageId": ..., "shapeId": "...", "shape": {...} }
    pub change_detail: Option<Value>,
}

/// Dispatch a `tools/call` request. `name` is the tool name as advertised
/// in `descriptors()`; `args` is the `arguments` object from the call.
pub fn dispatch(ctx: &ToolContext, name: &str, args: &Value) -> Result<ToolOutcome, String> {
    // JP-370: per-document access gate. For tools that target a specific
    // document, enforce the caller's owner/share permission before dispatch —
    // the single chokepoint that also covers the resident-Y.Doc read paths that
    // bypass `fetch_doc`. No-op for the static loopback token; with enforcement
    // off it still applies the resolver's caps (see `ensure_doc_permission`).
    // `list_documents` filters its own output below; creation/catalogue tools
    // target no doc.
    //
    // A name no descriptor carries is an unknown tool, whoever asks. It's
    // answered before the gate, so the answer doesn't depend on the caller's
    // access to the document it names, and a handler without a descriptor
    // can't run at all.
    if tool_hints(name).is_none() {
        return Err(format!("ERR_UNKNOWN_TOOL: Unknown tool: {}", name));
    }
    if let Some(required) = tool_required_permission(name) {
        // Read the way every tool reads it (serde's `DocId`, the string as
        // given, as `transport` reads it too), so the gate checks the very id
        // the tool acts on, an indexed id the path check would refuse
        // included. An argument that doesn't parse names no document: the
        // tool refuses it as well.
        if let Some(doc_id) = args
            .get("docId")
            .cloned()
            .and_then(|id| serde_json::from_value::<DocId>(id).ok())
        {
            ctx.ensure_doc_permission(&doc_id, required)?;
        }
    }

    // JP-230: MCP and the WS/REST path now share one `DocumentStore`, so reads
    // already see every write through the shared in-memory index — no per-call
    // reload-from-disk needed (it was a band-aid for the old two-store split).
    let outcome = match name {
        "docushark_list_documents" => list_documents(ctx),
        "docushark_get_document" => get_document(ctx, args),
        "docushark_get_page" => get_page(ctx, args),
        "docushark_get_shape" => get_shape(ctx, args),
        "docushark_create_document" => create_document(ctx, args),
        "docushark_rename_document" => rename_document(ctx, args),
        "docushark_delete_document" => delete_document(ctx, args),
        "docushark_get_prose" => get_prose(ctx, args),
        "docushark_list_files" => list_files(ctx, args),
        "docushark_get_file" => get_file(ctx, args),
        "docushark_add_file" => add_file(ctx, args),
        "docushark_get_storage" => get_storage(ctx),
        "docushark_add_prose_page" => add_prose_page(ctx, args),
        "docushark_set_prose" => set_prose(ctx, args),
        "docushark_insert_block" => insert_block(ctx, args),
        "docushark_delete_block" => delete_block(ctx, args),
        "docushark_move_block" => move_block(ctx, args),
        "docushark_rename_prose_page" => rename_prose_page(ctx, args),
        "docushark_add_canvas_page" => add_canvas_page(ctx, args),
        "docushark_rename_canvas_page" => rename_canvas_page(ctx, args),
        "docushark_reorder_canvas_page" => reorder_canvas_page(ctx, args),
        "docushark_delete_canvas_page" => delete_canvas_page(ctx, args),
        "docushark_get_outline" => get_outline(ctx, args),
        "docushark_insert_section" => insert_section(ctx, args),
        "docushark_restructure_outline" => restructure_outline(ctx, args),
        "docushark_get_table" => get_table(ctx, args),
        "docushark_edit_table" => edit_table(ctx, args),
        "docushark_generate_diagram" => generate_diagram(ctx, args),
        "docushark_add_shape" => add_shape(ctx, args),
        "docushark_add_shapes" => add_shapes(ctx, args),
        "docushark_connect" => connect(ctx, args),
        "docushark_update_shape" => update_shape(ctx, args),
        "docushark_delete_shape" => delete_shape(ctx, args),
        "docushark_delete_shapes" => delete_shapes(ctx, args),
        "docushark_restack_shapes" => restack_shapes(ctx, args),
        "docushark_delete_prose_page" => delete_prose_page(ctx, args),
        "docushark_reorder_shapes" => reorder_shapes(ctx, args),
        "docushark_reorder_prose_pages" => reorder_prose_pages(ctx, args),
        "docushark_list_references" => list_references(ctx, args),
        "docushark_add_reference" => add_reference(ctx, args),
        "docushark_update_reference" => update_reference(ctx, args),
        "docushark_delete_reference" => delete_reference(ctx, args),
        "docushark_list_fields" => list_fields(ctx, args),
        "docushark_set_fields" => set_fields(ctx, args),
        "docushark_get_skills" => get_skills(args),
        "docushark_list_icons" => list_icons(args),
        "docushark_list_shapes" => list_shapes(args),
        // docushark_resolve_doi is resolved async in the transport layer before
        // dispatch (it needs a network call); it never reaches this match.
        _ => Err(format!("ERR_UNKNOWN_TOOL: Unknown tool: {}", name)),
    };
    outcome.map_err(|err| explain_wrong_page_kind(ctx, args, err))
}

/// DSK-68: a page id of the other kind used to read as "not found", which sent
/// agents looking for a page that was there. When a page lookup fails, say
/// which kind the page is and which tools take it. Reads the document only on
/// that error.
fn explain_wrong_page_kind(ctx: &ToolContext, args: &Value, err: String) -> String {
    // add_shapes puts the entry between the code and the page ("shape[0]: …").
    let page_missing = err.starts_with("ERR_PAGE_NOT_FOUND:");
    let wanted_canvas = page_missing && err.contains("Canvas page '");
    let wanted_prose = page_missing && err.contains("Prose page '");
    if !wanted_canvas && !wanted_prose {
        return err;
    }
    let (Some(doc_id), Some(page_id)) = (
        args.get("docId").and_then(Value::as_str),
        args.get("pageId").and_then(Value::as_str),
    ) else {
        return err;
    };
    let Ok(doc_id) = DocId::from_http_path(doc_id.to_string()) else {
        return err;
    };
    let Ok((doc, _)) = fetch_doc(ctx, &doc_id) else {
        return err;
    };
    let is_canvas = doc.get("pages").and_then(|p| p.get(page_id)).is_some();
    let is_prose = doc
        .get("richTextPages")
        .and_then(|r| r.get("pages"))
        .and_then(|p| p.get(page_id))
        .is_some();
    if wanted_canvas && is_prose {
        format!("ERR_WRONG_PAGE_KIND: page '{page_id}' is a prose page; use get_prose and the prose tools")
    } else if wanted_prose && is_canvas {
        format!("ERR_WRONG_PAGE_KIND: page '{page_id}' is a canvas page; use get_page and the shape tools")
    } else {
        err
    }
}

/// Arguments that don't parse into the tool's input (DSK-68).
fn invalid_args(e: impl std::fmt::Display) -> String {
    format!("ERR_INVALID_ARGS: Invalid arguments: {e}")
}

/// A per-shape refusal from add_shapes, with its code kept first (DSK-68):
/// `ERR_X: shape[2]: …` rather than `shape[2]: ERR_X: …`.
fn at_shape(idx: usize, err: String) -> String {
    match err.split_once(": ") {
        Some((code, rest)) if code.starts_with("ERR_") => format!("{code}: shape[{idx}]: {rest}"),
        _ => format!("ERR_INVALID_ARGS: shape[{idx}]: {err}"),
    }
}

#[derive(Deserialize, Default)]
struct GetSkillsArgs {
    skill: Option<String>,
}

/// `docushark_get_skills` — agent guidance (JP-328). No `skill`: the content
/// contract + recipe catalogue. With `skill`: that recipe's full body. Pure
/// static content (no document, no filesystem), so it takes no `ToolContext`
/// and the `skill` argument is matched against a fixed table — there is no path
/// to traverse.
fn get_skills(args: &Value) -> Result<ToolOutcome, String> {
    let parsed: GetSkillsArgs = if args.is_null() {
        GetSkillsArgs::default()
    } else {
        serde_json::from_value(args.clone()).map_err(invalid_args)?
    };

    let result = match parsed.skill.as_deref().filter(|s| !s.is_empty()) {
        None => super::skills::catalogue_json(),
        Some(slug) => match super::skills::skill_body(slug) {
            Some(body) => json!({ "skill": slug, "content": body }),
            None => {
                return Err(format!(
                    "ERR_SKILL_NOT_FOUND: no skill named {slug:?}. Valid skills: {}. \
                     Call get_skills with no arguments for the catalogue + content contract.",
                    super::skills::valid_slugs()
                ))
            }
        },
    };

    Ok(ToolOutcome {
        result,
        changed_doc_id: None,
        change_detail: None,
    })
}

#[derive(Deserialize, Default)]
struct ListIconsArgs {
    query: Option<String>,
    category: Option<String>,
    limit: Option<usize>,
}

/// `docushark_list_icons` — read-only icon discovery from the embedded catalog
/// (JP-342). No `ToolContext`: the catalog is static and request-independent.
fn list_icons(args: &Value) -> Result<ToolOutcome, String> {
    let parsed: ListIconsArgs = if args.is_null() {
        ListIconsArgs::default()
    } else {
        serde_json::from_value(args.clone()).map_err(invalid_args)?
    };

    let result = super::icons::list(
        parsed.query.as_deref(),
        parsed.category.as_deref(),
        parsed.limit.unwrap_or(super::icons::DEFAULT_LIMIT),
    );

    Ok(ToolOutcome {
        result,
        changed_doc_id: None,
        change_detail: None,
    })
}

/// Look up a document across relay + local sources. Returns the document
/// JSON and the source tag, or `Err` if it's nowhere (or in the local
/// mirror but local access is currently disabled).
fn fetch_doc(ctx: &ToolContext, doc_id: &DocId) -> Result<(Value, DocSource), String> {
    if let Ok(doc) = ctx.relay.get_document(&ctx.workspace_id, doc_id) {
        return Ok((doc, DocSource::Relay));
    }
    if ctx.local_enabled && ctx.local.contains(&ctx.workspace_id, doc_id.as_str()) {
        let doc = ctx.local.get(&ctx.workspace_id, doc_id.as_str())?;
        return Ok((doc, DocSource::Local));
    }
    Err(format!("ERR_DOC_NOT_FOUND: Document '{}' not found", doc_id.as_str()))
}

fn list_documents(ctx: &ToolContext) -> Result<ToolOutcome, String> {
    let mut relay_docs = ctx.relay.list_documents(&ctx.workspace_id);
    // JP-370: a JWT caller only lists relay docs they may read (owner / shared /
    // workspace owner-admin), mirroring the REST listing. The static loopback
    // token (user_id None) and enforcement-off keep the full listing.
    if ctx.user_id.is_some() {
        let caller = ctx.principal();
        let enforce = ctx.enforce_private_docs;
        relay_docs.retain(|m| {
            crate::server::permissions::get_user_permission(m, &caller, enforce)
                != crate::server::permissions::Permission::None
        });
    }
    let mut payload: Vec<Value> = relay_docs
        .into_iter()
        .map(|m| {
            // JP-349: pageCount is the canvas + prose total; the split lets an
            // agent see at a glance that prose pages exist (a canvas-only count
            // read as if they'd vanished). `prose_page_count` is `None` only on
            // an un-backfilled cold doc — fall back to 0 (canvas == total).
            let prose = m.prose_page_count.unwrap_or(0);
            json!({
                "id": m.id,
                "name": m.name,
                "pageCount": m.page_count,
                "canvasPageCount": m.page_count.saturating_sub(prose),
                "prosePageCount": prose,
                "modifiedAt": m.modified_at,
                "source": DocSource::Relay.wire(),
            })
        })
        .collect();
    if ctx.local_enabled {
        for m in ctx.local.list(&ctx.workspace_id) {
            payload.push(json!({
                "id": m.id,
                "name": m.name,
                "pageCount": m.page_count,
                "canvasPageCount": m.page_count.saturating_sub(m.prose_page_count),
                "prosePageCount": m.prose_page_count,
                "modifiedAt": m.modified_at,
                "source": DocSource::Local.wire(),
            }));
        }
    }
    payload.sort_by(|a, b| {
        b.get("modifiedAt")
            .and_then(|v| v.as_u64())
            .unwrap_or(0)
            .cmp(&a.get("modifiedAt").and_then(|v| v.as_u64()).unwrap_or(0))
    });
    Ok(ToolOutcome {
        result: json!({"documents": payload, "localAccessEnabled": ctx.local_enabled}),
        changed_doc_id: None,
        change_detail: None,
    })
}

#[derive(Deserialize)]
struct GetDocumentArgs {
    #[serde(rename = "docId")]
    doc_id: DocId,
}

fn get_document(ctx: &ToolContext, args: &Value) -> Result<ToolOutcome, String> {
    let parsed: GetDocumentArgs =
        serde_json::from_value(args.clone()).map_err(invalid_args)?;
    let (doc, source) = fetch_doc(ctx, &parsed.doc_id)?;

    // JP-251/JP-340: when resident, every page's live shape count can be ahead
    // of the JSON snapshot — shapes are per-page (`shapes:<id>`), so report each
    // page's live count from its own surface, not just the active page.
    let resident = resident_handle(ctx, &parsed.doc_id);

    let pages: Vec<Value> = doc
        .get("pageOrder")
        .and_then(|v| v.as_array())
        .map(|order| {
            order
                .iter()
                .filter_map(|id| id.as_str())
                .filter_map(|id| {
                    let page = doc.get("pages")?.get(id)?;
                    let shape_count = if let Some(h) = resident.as_ref() {
                        h.shapes_json(id).len()
                    } else {
                        page.get("shapeOrder")
                            .and_then(|v| v.as_array())
                            .map(|a| a.len())
                            .unwrap_or(0)
                    };
                    Some(json!({
                        "id": id,
                        "name": page.get("name").cloned().unwrap_or(json!("")),
                        "shapeCount": shape_count,
                    }))
                })
                .collect()
        })
        .unwrap_or_default();

    // Document fields (Phase 3c) — reusable {{name}} values, in display order.
    // Read the live Y.Doc library when resident (fresher than the snapshot).
    let fields = match resident.as_ref() {
        Some(h) => super::fields::list_payload(&h.fields_json(), &h.field_order()),
        None => super::fields::list_fields_json(&doc),
    };

    Ok(ToolOutcome {
        result: json!({
            "id": doc.get("id").cloned().unwrap_or(Value::Null),
            "name": doc.get("name").cloned().unwrap_or(Value::Null),
            "modifiedAt": doc.get("modifiedAt").cloned().unwrap_or(Value::Null),
            "lockedBy": doc.get("lockedBy").cloned().unwrap_or(Value::Null),
            // Canvas pages (diagrams).
            "pages": pages,
            // Prose pages (the written body) — id/name/order only; fetch
            // content with get_prose. Empty for diagram-only documents.
            "prosePages": prose_page_summaries(&doc),
            // Reusable document fields ({{name}} values), each {name, value}.
            "fields": fields.get("fields").cloned().unwrap_or_else(|| json!([])),
            "source": source.wire(),
        }),
        changed_doc_id: None,
        change_detail: None,
    })
}

/// Summarise a doc's prose pages (id, name, order) in `pageOrder` order,
/// without their (potentially large) HTML bodies. Empty list when the doc
/// has no `richTextPages` (diagram-only or pre-prose documents).
fn prose_page_summaries(doc: &Value) -> Vec<Value> {
    let rtp = match doc.get("richTextPages") {
        Some(v) => v,
        None => return Vec::new(),
    };
    let pages = rtp.get("pages");
    rtp.get("pageOrder")
        .and_then(|v| v.as_array())
        .map(|order| {
            order
                .iter()
                .filter_map(|id| id.as_str())
                .filter_map(|id| {
                    let page = pages?.get(id)?;
                    Some(json!({
                        "id": id,
                        "name": page.get("name").cloned().unwrap_or(json!("")),
                        "order": page.get("order").cloned().unwrap_or(json!(0)),
                    }))
                })
                .collect()
        })
        .unwrap_or_default()
}

#[derive(Deserialize)]
struct GetPageArgs {
    #[serde(rename = "docId")]
    doc_id: DocId,
    #[serde(rename = "pageId")]
    page_id: String,
    /// JP-512: read less of a large page. All optional and AND-combined.
    ids: Option<Vec<String>>,
    kinds: Option<Vec<String>>,
    text: Option<String>,
    region: Option<Region>,
    fields: Option<Vec<String>>,
    summary: Option<bool>,
}

/// An axis-aligned rectangle in canvas units (JP-512 `get_page` region).
#[derive(Deserialize)]
struct Region {
    #[serde(rename = "minX")]
    min_x: f64,
    #[serde(rename = "minY")]
    min_y: f64,
    #[serde(rename = "maxX")]
    max_x: f64,
    #[serde(rename = "maxY")]
    max_y: f64,
}

/// Every key a DSL shape read can carry, for validating a `fields` projection
/// (JP-512): an unknown name is refused rather than silently returning shapes
/// without it.
const DSL_FIELDS: &[&str] = &[
    "id", "kind", "x", "y", "w", "h", "text", "style", "iconId", "iconDisplayMode", "iconSize",
    "x2", "y2", "startShapeId", "endShapeId", "startAnchor", "endAnchor", "routingMode", "waypoints",
    "labelPosition", "fileName", "mimeType", "fileSize", "fileCategory", "blobRef", "label",
    "_unmapped",
];

fn is_connector_json(shape: &Value) -> bool {
    shape.get("type").and_then(Value::as_str) == Some("connector")
}

/// A stored shape's DSL read, with a connector's geometry as the editor draws
/// it on its page (`page`): its ends at the anchors of the shapes it joins, and
/// a fresh orthogonal route when an end has moved since its route was stored
/// (DSK-15). Other shapes read as stored.
fn shape_to_dsl_on_page(page: &serde_json::Map<String, Value>, shape: &Value) -> Value {
    let mut dsl = shape_to_dsl_or_generic(shape);
    if !is_connector_json(shape) {
        return dsl;
    }
    let id = shape.get("id").and_then(Value::as_str).unwrap_or_default();
    if let Some(seat) = connector_geometry::seat_for_read(page, id, shape) {
        dsl["x"] = json!(round2(seat.start.x));
        dsl["y"] = json!(round2(seat.start.y));
        // An end the read didn't place, and that has no stored point, stays out.
        if seat.end_placed || shape.get("x2").is_some() {
            dsl["x2"] = json!(round2(seat.end.x));
            dsl["y2"] = json!(round2(seat.end.y));
        }
        if let Some(points) = seat.waypoints {
            let points: Vec<Value> =
                points.iter().map(|p| json!({"x": round2(p.x), "y": round2(p.y)})).collect();
            dsl["waypoints"] = Value::Array(points);
        }
    }
    dsl
}

/// The shapes on a stored page, to seat connectors against (DSK-15).
fn json_page_shapes(doc: &Value, page_id: &str) -> serde_json::Map<String, Value> {
    doc.get("pages")
        .and_then(|p| p.get(page_id))
        .and_then(|pg| pg.get("shapes"))
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default()
}

/// Seat the connectors among `items` on their page before they are written
/// (DSK-15). `page` is read only when there is a connector to seat.
fn seat_connectors(items: &mut [(String, Value)], page: impl FnOnce() -> serde_json::Map<String, Value>) {
    if connector_geometry::has_connector(items) {
        connector_geometry::seat_batch(page(), items);
    }
}

/// A DSL shape's bounds as `(minX, minY, maxX, maxY)`: its centre plus or
/// minus half its size, or just the centre when it has no size.
fn dsl_bounds(shape: &Value) -> Option<(f64, f64, f64, f64)> {
    let x = shape["x"].as_f64()?;
    let y = shape["y"].as_f64()?;
    let half_w = shape["w"].as_f64().unwrap_or(0.0) / 2.0;
    let half_h = shape["h"].as_f64().unwrap_or(0.0) / 2.0;
    Some((x - half_w, y - half_h, x + half_w, y + half_h))
}

/// Apply `get_page`'s optional filters (JP-512), keeping z-order. Filters
/// combine. A region selects shapes by their bounds; a connector has no
/// reliable geometry of its own, so it joins a region selection when either
/// end is a shape the region selected.
fn filter_page_shapes(shapes: Vec<Value>, args: &GetPageArgs) -> Vec<Value> {
    let needle = args.text.as_ref().map(|t| t.to_lowercase());
    let basic = |shape: &Value| {
        let id = shape["id"].as_str().unwrap_or_default();
        let kind = shape["kind"].as_str().unwrap_or_default();
        args.ids.as_ref().map_or(true, |ids| ids.iter().any(|i| i == id))
            && args.kinds.as_ref().map_or(true, |kinds| kinds.iter().any(|k| k == kind))
            && needle.as_ref().map_or(true, |n| {
                shape["text"].as_str().is_some_and(|t| t.to_lowercase().contains(n.as_str()))
            })
    };
    let Some(region) = &args.region else {
        return shapes.into_iter().filter(|s| basic(s)).collect();
    };
    let selected: std::collections::HashSet<String> = shapes
        .iter()
        .filter(|s| s["kind"] != "connector")
        .filter(|s| {
            dsl_bounds(s).is_some_and(|(x0, y0, x1, y1)| {
                x0 <= region.max_x && x1 >= region.min_x && y0 <= region.max_y && y1 >= region.min_y
            })
        })
        .filter_map(|s| s["id"].as_str().map(String::from))
        .collect();
    shapes
        .into_iter()
        .filter(|s| {
            let in_region = if s["kind"] == "connector" {
                [&s["startShapeId"], &s["endShapeId"]]
                    .iter()
                    .any(|end| end.as_str().is_some_and(|id| selected.contains(id)))
            } else {
                s["id"].as_str().is_some_and(|id| selected.contains(id))
            };
            in_region && basic(s)
        })
        .collect()
}

/// `get_page` summary mode (JP-512): how many shapes match, by kind, and the
/// bounding box of the non-connector ones (`null` when there are none).
fn summarize_page_shapes(shapes: &[Value]) -> Value {
    let mut by_kind = serde_json::Map::new();
    let mut bounds: Option<(f64, f64, f64, f64)> = None;
    for shape in shapes {
        let kind = shape["kind"].as_str().unwrap_or("unknown").to_string();
        let n = by_kind.get(&kind).and_then(Value::as_u64).unwrap_or(0);
        by_kind.insert(kind, json!(n + 1));
        if shape["kind"] == "connector" {
            continue;
        }
        if let Some((x0, y0, x1, y1)) = dsl_bounds(shape) {
            bounds = Some(match bounds {
                None => (x0, y0, x1, y1),
                Some((a, b, c, d)) => (a.min(x0), b.min(y0), c.max(x1), d.max(y1)),
            });
        }
    }
    json!({
        "count": shapes.len(),
        "byKind": by_kind,
        "bounds": bounds.map(|(a, b, c, d)| json!({
            "minX": round2(a), "minY": round2(b), "maxX": round2(c), "maxY": round2(d),
        })),
    })
}

/// Keep only the requested keys of a DSL shape (JP-512); `id` always stays.
fn project_shape(shape: Value, fields: &[String]) -> Value {
    match shape {
        Value::Object(obj) => Value::Object(
            obj.into_iter()
                .filter(|(key, _)| key == "id" || fields.iter().any(|f| f == key))
                .collect(),
        ),
        other => other,
    }
}

fn get_page(ctx: &ToolContext, args: &Value) -> Result<ToolOutcome, String> {
    let parsed: GetPageArgs =
        serde_json::from_value(args.clone()).map_err(invalid_args)?;
    if let Some(bad) = parsed
        .fields
        .iter()
        .flatten()
        .find(|f| !DSL_FIELDS.contains(&f.as_str()))
    {
        return Err(format!(
            "ERR_INVALID_ARGS: Unknown field '{bad}' in fields; a shape read can carry: {}",
            DSL_FIELDS.join(", ")
        ));
    }
    let (shapes, source) = read_page_shapes(ctx, &parsed)?;
    let shapes = filter_page_shapes(shapes, &parsed);
    let result = if parsed.summary == Some(true) {
        json!({"summary": summarize_page_shapes(&shapes), "source": source.wire()})
    } else {
        let shapes: Vec<Value> = match &parsed.fields {
            Some(fields) => shapes.into_iter().map(|s| project_shape(s, fields)).collect(),
            None => shapes,
        };
        json!({"shapes": shapes, "source": source.wire()})
    };
    Ok(ToolOutcome {
        result,
        changed_doc_id: None,
        change_detail: None,
    })
}

/// Every shape on a page as DSL objects in z-order, and where they were read
/// from.
fn read_page_shapes(ctx: &ToolContext, parsed: &GetPageArgs) -> Result<(Vec<Value>, DocSource), String> {
    // JP-251/JP-340: resident-accurate when the doc is hot — reads the live
    // Y.Doc the write path mutates (JP-35) for THIS page's surface
    // (`shapes:<pageId>`), so a write-then-read round-trip is consistent on any
    // page. Else (non-resident) the JSON snapshot. Mirrors the prose
    // resident-read (JP-201) + `get_shape`.
    if let Some(handle) = resident_handle(ctx, &parsed.doc_id) {
        let shapes_map = handle.shapes_json(&parsed.page_id);
        // JP-330: dedupe the live shapeOrder so an agent never sees a shape
        // twice if the Y.Array doubled (dual-origin merge); orphans drop here too.
        let order = handle.shape_order(&parsed.page_id);
        let shapes: Vec<Value> = crate::sync::dedupe_order(
            order.iter().map(String::as_str),
            |id| shapes_map.contains_key(id),
        )
        .iter()
        .filter_map(|id| shapes_map.get(id))
        .map(|shape| shape_to_dsl_on_page(&shapes_map, shape))
        .collect();
        let mut shapes = shapes;
        super::frames::mark_frames(&mut shapes, &shapes_map);
        return Ok((shapes, DocSource::Relay));
    }

    let (doc, source) = fetch_doc(ctx, &parsed.doc_id)?;
    let page = doc
        .get("pages")
        .and_then(|p| p.get(&parsed.page_id))
        .ok_or_else(|| format!("ERR_PAGE_NOT_FOUND: Canvas page '{}' not found", parsed.page_id))?;

    let order: Vec<String> = page
        .get("shapeOrder")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect())
        .unwrap_or_default();

    let shapes_obj = page.get("shapes").and_then(Value::as_object).cloned().unwrap_or_default();

    let mut shapes: Vec<Value> = order
        .iter()
        .filter_map(|id| shapes_obj.get(id))
        .map(|shape| shape_to_dsl_on_page(&shapes_obj, shape))
        .collect();
    // Frames (DSK-238): each shape names the frame it lies in.
    super::frames::mark_frames(&mut shapes, &shapes_obj);
    Ok((shapes, source))
}

/// A shape's DSL form, or a generic descriptor for kinds the foundation adapter
/// doesn't model yet (mirrors `get_page`'s fallback).
fn shape_to_dsl_or_generic(shape: &Value) -> Value {
    shape_json_to_dsl(shape).unwrap_or_else(|| {
        // JP-430: a FileShape used to fall through as an `_unmapped` stub, so
        // an agent couldn't even discover that a file existed. Surface its
        // metadata read-only here (NOT in the bidirectional DSL adapter —
        // agents must not author file shapes via add_shape; bytes are fetched
        // with get_file).
        // JP-512: coordinates rounded like every other DSL read.
        let rounded = |key: &str| shape.get(key).and_then(Value::as_f64).map(round2);
        if shape.get("type").and_then(|v| v.as_str()) == Some("file") {
            return json!({
                "id": shape.get("id"),
                "kind": "file",
                "x": rounded("x"),
                "y": rounded("y"),
                "w": rounded("width"),
                "h": rounded("height"),
                "fileName": shape.get("fileName"),
                "mimeType": shape.get("mimeType"),
                "fileSize": shape.get("fileSize"),
                "fileCategory": shape.get("fileCategory"),
                "blobRef": shape.get("blobRef"),
                "label": shape.get("label"),
            });
        }
        json!({
            "id": shape.get("id"),
            "kind": shape.get("type"),
            "x": rounded("x"),
            "y": rounded("y"),
            "_unmapped": true,
        })
    })
}

// ---- JP-430: MCP-accessible files (read) ------------------------------------

/// Max byte size `get_file` inlines as base64 on the filesystem backend (no
/// presign there). Aligned with the ~1 MiB prose input cap: a tool result is
/// serialized into BOTH the text and structuredContent blocks, so an uncapped
/// inline would land megabytes in the agent's context twice.
const MAX_INLINE_FILE_BYTES: u64 = 1_048_576;

#[derive(Deserialize)]
struct ListFilesArgs {
    #[serde(rename = "docId")]
    doc_id: DocId,
}

/// Fetch the doc body, folding in the live Y.Doc surfaces when the doc is
/// resident — so a file attached seconds ago (not yet snapshot-flattened)
/// still lists. Mirrors the resident-accurate reads (JP-251).
fn fetch_doc_resident(ctx: &ToolContext, doc_id: &DocId) -> Result<(Value, DocSource), String> {
    let (mut doc, source) = fetch_doc(ctx, doc_id)?;
    if let Some(handle) = resident_handle(ctx, doc_id) {
        handle.flatten_into(&mut doc);
    }
    Ok((doc, source))
}

fn list_files(ctx: &ToolContext, args: &Value) -> Result<ToolOutcome, String> {
    let parsed: ListFilesArgs =
        serde_json::from_value(args.clone()).map_err(invalid_args)?;
    let (doc, source) = fetch_doc_resident(ctx, &parsed.doc_id)?;

    let mut files: Vec<Value> = Vec::new();

    // Canvas file shapes carry their own name/mime/size (the relay blob index
    // has no name field — the shape is the only place a human name lives).
    if let Some(pages) = doc.get("pages").and_then(|p| p.as_object()) {
        for (page_id, page) in pages {
            let Some(shapes) = page.get("shapes").and_then(|s| s.as_object()) else {
                continue;
            };
            for (shape_id, shape) in shapes {
                if shape.get("type").and_then(|v| v.as_str()) != Some("file") {
                    continue;
                }
                let blob_ref = shape.get("blobRef").and_then(|v| v.as_str()).unwrap_or("");
                let meta = ctx.blob_store.get_metadata(&ctx.workspace_id, blob_ref);
                files.push(json!({
                    "source": "canvas",
                    "pageId": page_id,
                    "shapeId": shape_id,
                    "blobRef": blob_ref,
                    "fileName": shape.get("fileName"),
                    "mimeType": shape
                        .get("mimeType")
                        .cloned()
                        .or_else(|| meta.as_ref().map(|m| json!(m.mime_type))),
                    "sizeBytes": shape
                        .get("fileSize")
                        .cloned()
                        .or_else(|| meta.as_ref().map(|m| json!(m.size))),
                    "fileCategory": shape.get("fileCategory"),
                    "inStore": meta.is_some(),
                }));
            }
        }
    }

    // Prose pages embed images as `blob://<hash>` in their HTML; metadata
    // (mime/size) comes from the blob index — prose refs carry no file name.
    if let Some(pages) = doc
        .get("richTextPages")
        .and_then(|p| p.get("pages"))
        .and_then(|p| p.as_object())
    {
        for (page_id, page) in pages {
            let Some(content) = page.get("content").and_then(|v| v.as_str()) else {
                continue;
            };
            let mut hashes = std::collections::BTreeSet::new();
            crate::api::collect_blob_uris_in_str(content, &mut hashes);
            for hash in hashes {
                let meta = ctx.blob_store.get_metadata(&ctx.workspace_id, &hash);
                files.push(json!({
                    "source": "prose",
                    "pageId": page_id,
                    "blobRef": hash,
                    "mimeType": meta.as_ref().map(|m| m.mime_type.clone()),
                    "sizeBytes": meta.as_ref().map(|m| m.size),
                    "inStore": meta.is_some(),
                }));
            }
        }
    }

    Ok(ToolOutcome {
        result: json!({"files": files, "source": source.wire()}),
        changed_doc_id: None,
        change_detail: None,
    })
}

#[derive(Deserialize)]
struct GetFileArgs {
    #[serde(rename = "docId")]
    doc_id: DocId,
    #[serde(rename = "blobRef")]
    blob_ref: String,
}

fn get_file(ctx: &ToolContext, args: &Value) -> Result<ToolOutcome, String> {
    let parsed: GetFileArgs =
        serde_json::from_value(args.clone()).map_err(invalid_args)?;
    if !crate::api::is_valid_blob_hash(&parsed.blob_ref) {
        return Err(
            "ERR_BAD_BLOB_REF: blobRef must be a 64-char lowercase SHA-256 hex digest \
             (take it from list_files or a file shape's blobRef)"
                .to_string(),
        );
    }

    // Scope: the request's document must actually reference the blob —
    // get_file is never a workspace-wide fetch-by-hash. This is what ties the
    // dispatch-level Viewer permission check on docId to the bytes.
    let (doc, _source) = fetch_doc_resident(ctx, &parsed.doc_id)?;
    let referenced = crate::api::collect_blob_references(&doc)
        .iter()
        .any(|h| h == &parsed.blob_ref);
    if !referenced {
        return Err(format!(
            "ERR_FILE_NOT_FOUND: document '{}' does not reference blob '{}'",
            parsed.doc_id.as_str(),
            parsed.blob_ref
        ));
    }

    // Workspace ACL gate (opaque not-found — same shape as the REST handlers,
    // never leaks that a hash exists in another tenant), then the JP-370
    // private-doc gate, mirroring `blob_download_url_handler`.
    if !ctx.blob_store.exists(&ctx.workspace_id, &parsed.blob_ref) {
        return Err(format!(
            "ERR_FILE_NOT_FOUND: blob '{}' is not in this workspace's store",
            parsed.blob_ref
        ));
    }
    if !crate::api::blob_read_allowed(
        ctx.blob_store,
        ctx.relay,
        ctx.enforce_private_docs,
        &ctx.workspace_id,
        &parsed.blob_ref,
        &ctx.principal(),
    ) {
        return Err(format!(
            "ERR_FILE_NOT_FOUND: blob '{}' is not in this workspace's store",
            parsed.blob_ref
        ));
    }

    let meta = ctx.blob_store.get_metadata(&ctx.workspace_id, &parsed.blob_ref);
    let (mut mime_type, size_bytes) = meta
        .map(|m| (m.mime_type, m.size))
        .unwrap_or_else(|| ("application/octet-stream".to_string(), 0));
    // JP-430 E3: the index only knows what the upload declared — historically
    // often `application/octet-stream` (the editor's presign finalize omitted
    // the mime). The referencing FileShape carries the real type, and `doc` is
    // already in hand from the reference gate above — prefer it.
    if mime_type == "application/octet-stream" {
        if let Some(shape_mime) = file_shape_mime_for(&doc, &parsed.blob_ref) {
            mime_type = shape_mime;
        }
    }

    // Object-storage backend: hand out a short-lived presigned GET — the
    // agent fetches the bytes straight from storage (they never transit the
    // relay or the tool result).
    if let Some(s3) = ctx.s3 {
        let url = s3.presign_get_with_ttl(&ctx.workspace_id, &parsed.blob_ref, ctx.blob_url_ttl_secs);
        let expires_at_ms = now_millis().saturating_add(ctx.blob_url_ttl_secs.saturating_mul(1000));
        return Ok(ToolOutcome {
            result: json!({
                "blobRef": parsed.blob_ref,
                "mimeType": mime_type,
                "sizeBytes": size_bytes,
                "transport": "url",
                "url": url,
                "expiresAtMs": expires_at_ms,
                "note": "GET this URL directly (no auth headers); it expires — re-call get_file for a fresh one.",
            }),
            changed_doc_id: None,
            change_detail: None,
        });
    }

    // Filesystem backend (no presign): inline small files as base64.
    let bytes = ctx
        .blob_store
        .load_blob(&ctx.workspace_id, &parsed.blob_ref)
        .map_err(|e| format!("ERR_FILE_NOT_FOUND: {}", e))?;
    if bytes.len() as u64 > MAX_INLINE_FILE_BYTES {
        return Err(format!(
            "ERR_FILE_TOO_LARGE_FOR_INLINE: {} bytes exceeds the {} byte inline cap on the \
             filesystem backend. Open the file in the DocuShark app instead, or run the relay \
             on an object-storage backend to get download URLs.",
            bytes.len(),
            MAX_INLINE_FILE_BYTES
        ));
    }
    Ok(ToolOutcome {
        result: json!({
            "blobRef": parsed.blob_ref,
            "mimeType": mime_type,
            "sizeBytes": bytes.len(),
            "transport": "inline",
            "base64": base64_encode(&bytes),
        }),
        changed_doc_id: None,
        change_detail: None,
    })
}

/// The `mimeType` of a canvas FileShape referencing `blob_ref`, if any page
/// carries one (JP-430 E3): the shape is where the editor records the real
/// type when the blob index only got `application/octet-stream`.
fn file_shape_mime_for(doc: &Value, blob_ref: &str) -> Option<String> {
    let pages = doc.get("pages")?.as_object()?;
    for page in pages.values() {
        let Some(shapes) = page.get("shapes").and_then(|s| s.as_object()) else {
            continue;
        };
        for shape in shapes.values() {
            if shape.get("type").and_then(|v| v.as_str()) == Some("file")
                && shape.get("blobRef").and_then(|v| v.as_str()) == Some(blob_ref)
            {
                if let Some(mime) = shape
                    .get("mimeType")
                    .and_then(|v| v.as_str())
                    .filter(|m| !m.trim().is_empty())
                {
                    return Some(mime.to_string());
                }
            }
        }
    }
    None
}

/// `docushark_get_storage` (JP-430 E3): workspace-level storage stats — used
/// bytes (blob full-size-per-grant + recorded document bytes, JP-443), the
/// halves of that sum, the effective quota for this request (`null` =
/// unlimited), and the per-file / per-document ceilings.
fn get_storage(ctx: &ToolContext) -> Result<ToolOutcome, String> {
    let blob_bytes = ctx.blob_store.get_workspace_size(&ctx.workspace_id);
    let doc_bytes = ctx.relay.workspace_doc_bytes(&ctx.workspace_id);
    Ok(ToolOutcome {
        result: json!({
            "usedBytes": blob_bytes.saturating_add(doc_bytes),
            "docBytes": doc_bytes,
            "blobBytes": blob_bytes,
            "quotaBytes": ctx.quota_bytes,
            "maxBlobBytes": ctx.max_blob_bytes,
            "maxDocBytes": ctx.max_doc_bytes,
            "backend": if ctx.s3.is_some() { "object-storage" } else { "filesystem" },
        }),
        changed_doc_id: None,
        change_detail: None,
    })
}

/// Build the JP-443 storage gate for an MCP document write, mirroring the
/// REST `save_doc_handler` gate: full quota + a blob-usage snapshot + the
/// per-document ceiling. The store applies the delta-aware refusal (growing
/// saves only) so shrinking edits still land for an over-quota workspace.
fn doc_save_gate(ctx: &ToolContext) -> crate::server::documents::DocSaveGate {
    crate::server::documents::DocSaveGate {
        quota_bytes: ctx.quota_bytes,
        // Non-live-doc bytes on the meter: blobs + published projection
        // artifacts, mirroring the REST save gate. The store adds live doc
        // bytes internally.
        blob_bytes: ctx
            .blob_store
            .get_workspace_size(&ctx.workspace_id)
            .saturating_add(ctx.relay.published_bytes_total(&ctx.workspace_id, None)),
        max_doc_bytes: ctx.max_doc_bytes,
    }
}

/// Stable error string for an MCP document write refused by the workspace
/// storage quota (the MCP counterpart of REST's 507).
fn err_storage_quota() -> String {
    "ERR_STORAGE_QUOTA: workspace storage quota exceeded — delete content, \
     files, or documents to free space (shrinking edits are always accepted)"
        .to_string()
}

/// Stable error string for a document over the per-document size ceiling
/// (the MCP counterpart of REST's 413 `DOC_TOO_LARGE`).
fn err_doc_too_large(size: u64, max: u64) -> String {
    format!(
        "ERR_DOC_TOO_LARGE: the write would make this document {size} bytes, \
         over the {max}-byte per-document limit — split content into another \
         document or attach large data as files"
    )
}

/// Unix-millis now — std-only (house style: no chrono here).
fn now_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// RFC 4648 §4 base64 (standard alphabet, padded). Hand-rolled like the
/// relay's other encoders (SigV4, the JWK base64url) — not worth a crate for
/// one encode direction.
fn base64_encode(bytes: &[u8]) -> String {
    const TBL: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b = [chunk[0], *chunk.get(1).unwrap_or(&0), *chunk.get(2).unwrap_or(&0)];
        let n = u32::from_be_bytes([0, b[0], b[1], b[2]]);
        out.push(TBL[(n >> 18) as usize & 63] as char);
        out.push(TBL[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 { TBL[(n >> 6) as usize & 63] as char } else { '=' });
        out.push(if chunk.len() > 2 { TBL[(n as usize) & 63] as char } else { '=' });
    }
    out
}

/// Strict RFC 4648 §4 base64 decode (standard alphabet, padding required) —
/// the inverse of [`base64_encode`], for the `add_file` base64 source (JP-430
/// E3). Rejects whitespace, the URL-safe alphabet (`-`/`_`), missing padding,
/// and trailing garbage: an agent-supplied payload that doesn't round-trip
/// exactly is more likely corrupt than creatively encoded.
pub(super) fn base64_decode(s: &str) -> Result<Vec<u8>, String> {
    fn val(c: u8) -> Result<u32, String> {
        match c {
            b'A'..=b'Z' => Ok((c - b'A') as u32),
            b'a'..=b'z' => Ok((c - b'a' + 26) as u32),
            b'0'..=b'9' => Ok((c - b'0' + 52) as u32),
            b'+' => Ok(62),
            b'/' => Ok(63),
            _ => Err(format!("invalid base64 character {:?}", c as char)),
        }
    }
    let bytes = s.as_bytes();
    if bytes.len() % 4 != 0 {
        return Err("base64 length must be a multiple of 4 (standard alphabet, padded)".into());
    }
    let mut out = Vec::with_capacity(bytes.len() / 4 * 3);
    for (i, chunk) in bytes.chunks(4).enumerate() {
        let is_last = (i + 1) * 4 == bytes.len();
        let pad = chunk.iter().rev().take_while(|&&c| c == b'=').count();
        if pad > 2 || (pad > 0 && !is_last) {
            return Err("misplaced base64 padding".into());
        }
        // '=' may only appear as the trailing pad just counted.
        if chunk[..4 - pad].contains(&b'=') {
            return Err("misplaced base64 padding".into());
        }
        let mut n: u32 = 0;
        for &c in &chunk[..4 - pad] {
            n = (n << 6) | val(c)?;
        }
        n <<= 6 * pad as u32;
        let b = n.to_be_bytes();
        out.push(b[1]);
        if pad < 2 {
            out.push(b[2]);
        }
        if pad < 1 {
            out.push(b[3]);
        }
    }
    Ok(out)
}

/// File category for viewer dispatch on a FileShape. Rust twin of the
/// editor's `detectFileCategory` (`src/utils/fileUtils.ts`) — keep the two in
/// sync, category order included (csv is a spreadsheet before `text/` gets a
/// look). JP-430 E3.
fn detect_file_category(mime_type: &str, file_name: &str) -> &'static str {
    let mime = mime_type.to_ascii_lowercase();
    let ext = file_name
        .rsplit('.')
        .next()
        .filter(|e| *e != file_name)
        .unwrap_or("")
        .to_ascii_lowercase();

    if mime == "application/pdf" || ext == "pdf" {
        return "pdf";
    }
    if mime == "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        || mime == "application/vnd.ms-excel"
        || mime == "application/vnd.oasis.opendocument.spreadsheet"
        || mime == "text/csv"
        || ["xlsx", "xls", "ods", "csv", "tsv"].contains(&ext.as_str())
    {
        return "spreadsheet";
    }
    if mime.starts_with("image/")
        || ["png", "jpg", "jpeg", "gif", "svg", "webp", "avif", "bmp", "ico", "tiff", "tif"]
            .contains(&ext.as_str())
    {
        return "image";
    }
    if mime.starts_with("text/")
        || [
            "application/json",
            "application/xml",
            "application/javascript",
            "application/typescript",
            "application/x-yaml",
            "application/toml",
        ]
        .contains(&mime.as_str())
        || [
            "txt", "md", "markdown", "json", "xml", "yaml", "yml", "toml", "js", "ts", "jsx",
            "tsx", "css", "scss", "less", "html", "htm", "py", "rb", "rs", "go", "java", "kt",
            "swift", "c", "cpp", "h", "hpp", "sh", "bash", "zsh", "fish", "ps1", "bat", "cmd",
            "sql", "graphql", "gql", "proto", "env", "ini", "cfg", "conf", "config", "log",
            "diff", "patch", "dockerfile", "makefile", "cmake",
        ]
        .contains(&ext.as_str())
    {
        return "text";
    }
    "generic"
}

/// Guess a MIME type from a file name's extension — Rust twin of the editor's
/// `getMimeType` (`src/utils/fileUtils.ts`); keep in sync. Falls back to
/// `application/octet-stream`. JP-430 E3: gives base64 uploads (no transport
/// header to inherit) a meaningful index + FileShape mime.
pub(super) fn mime_from_file_name(file_name: &str) -> &'static str {
    let ext = file_name
        .rsplit('.')
        .next()
        .filter(|e| *e != file_name)
        .unwrap_or("")
        .to_ascii_lowercase();
    match ext.as_str() {
        "pdf" => "application/pdf",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "xls" => "application/vnd.ms-excel",
        "ods" => "application/vnd.oasis.opendocument.spreadsheet",
        "csv" => "text/csv",
        "tsv" => "text/tab-separated-values",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "svg" => "image/svg+xml",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "tiff" | "tif" => "image/tiff",
        "txt" | "log" => "text/plain",
        "md" => "text/markdown",
        "json" => "application/json",
        "xml" => "application/xml",
        "yaml" | "yml" => "application/x-yaml",
        "toml" => "application/toml",
        "html" | "htm" => "text/html",
        "css" => "text/css",
        "js" | "jsx" => "application/javascript",
        "ts" | "tsx" => "application/typescript",
        "py" => "text/x-python",
        "rb" => "text/x-ruby",
        "rs" => "text/x-rust",
        "go" => "text/x-go",
        "java" => "text/x-java",
        "sh" => "text/x-shellscript",
        "sql" => "text/x-sql",
        "zip" => "application/zip",
        "gz" => "application/gzip",
        "tar" => "application/x-tar",
        "7z" => "application/x-7z-compressed",
        "rar" => "application/x-rar-compressed",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        _ => "application/octet-stream",
    }
}

#[derive(Deserialize)]
struct GetShapeArgs {
    #[serde(rename = "docId")]
    doc_id: DocId,
    #[serde(rename = "pageId")]
    page_id: String,
    id: String,
}

fn get_shape(ctx: &ToolContext, args: &Value) -> Result<ToolOutcome, String> {
    let parsed: GetShapeArgs =
        serde_json::from_value(args.clone()).map_err(invalid_args)?;
    // Resident-accurate when the doc is hot (consistent with the live write
    // path) on any page — reads `shapes:<pageId>` — else the JSON snapshot.
    if let Some(handle) = resident_handle(ctx, &parsed.doc_id) {
        if let Some(shape) = handle.get_shape_json(&parsed.page_id, &parsed.id) {
            let dsl = if is_connector_json(&shape) {
                shape_to_dsl_on_page(&handle.shapes_json(&parsed.page_id), &shape)
            } else {
                shape_to_dsl_or_generic(&shape)
            };
            return Ok(ToolOutcome {
                result: json!({"shape": dsl, "source": DocSource::Relay.wire()}),
                changed_doc_id: None,
                change_detail: None,
            });
        }
    }
    let (doc, source) = fetch_doc(ctx, &parsed.doc_id)?;
    let page_shapes = doc
        .get("pages")
        .and_then(|p| p.get(&parsed.page_id))
        .and_then(|pg| pg.get("shapes"))
        .and_then(Value::as_object);
    let shape = page_shapes.and_then(|s| s.get(&parsed.id)).ok_or_else(|| {
        format!("ERR_SHAPE_NOT_FOUND: Shape '{}' not found on page '{}'", parsed.id, parsed.page_id)
    })?;
    let dsl = match page_shapes {
        Some(page) if is_connector_json(shape) => shape_to_dsl_on_page(page, shape),
        _ => shape_to_dsl_or_generic(shape),
    };
    Ok(ToolOutcome {
        result: json!({"shape": dsl, "source": source.wire()}),
        changed_doc_id: None,
        change_detail: None,
    })
}

#[derive(Deserialize)]
struct CreateDocumentArgs {
    /// Optional title; defaults to "Untitled Document".
    name: Option<String>,
}

/// Build a fresh, minimal `DiagramDocument` body equivalent to what the
/// editor's `persistenceStore.newDocument` produces: one blank canvas page
/// and one blank prose page. Field names + defaults mirror the TS types
/// (`src/types/Document.ts`, `richTextPagesStore.ts`) — drift here shows up
/// as a document that won't open cleanly in the editor.
fn build_new_document(name: &str) -> Value {
    let now = now_ms();
    let doc_id = format!("doc-{}", nanoid::nanoid!(12));
    let canvas_page_id = format!("page-{}", nanoid::nanoid!(12));
    let prose_page_id = format!("page-{}", nanoid::nanoid!(12));

    json!({
        "id": doc_id,
        "name": name,
        "version": 1,
        "createdAt": now,
        "modifiedAt": now,
        // Created in the relay store, so it's a relay document from birth.
        "isRelayDocument": true,
        "activePageId": canvas_page_id,
        "pageOrder": [canvas_page_id],
        "pages": {
            canvas_page_id.clone(): {
                "id": canvas_page_id,
                "name": CANVAS_PAGE_BASE,
                "shapes": {},
                "shapeOrder": [],
                "createdAt": now,
                "modifiedAt": now,
            }
        },
        "richTextPages": {
            "pages": {
                prose_page_id.clone(): {
                    "id": prose_page_id,
                    "name": PROSE_PAGE_BASE,
                    "content": "",
                    "order": 0,
                    "createdAt": now,
                    "modifiedAt": now,
                }
            },
            "pageOrder": [prose_page_id],
            "activePageId": prose_page_id,
        }
    })
}

fn create_document(ctx: &ToolContext, args: &Value) -> Result<ToolOutcome, String> {
    let parsed: CreateDocumentArgs =
        serde_json::from_value(args.clone()).map_err(invalid_args)?;
    // The token without a person behind it has no role, and may.
    if let Some(role) = ctx.user_role {
        crate::server::permissions::check_workspace_write(role).map_err(|e| crate::server::permissions::to_error_string(&e))?;
    }
    let name = parsed
        .name
        .map(|n| n.trim().to_string())
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| "Untitled Document".to_string());

    let mut doc = build_new_document(&name);
    let id_str = doc["id"].as_str().expect("factory always sets id").to_string();
    // DSK-68: the new pages' ids, so the first write needs no get_document.
    let canvas_page_id = doc["pageOrder"][0].clone();
    let prose_page_id = doc["richTextPages"]["pageOrder"][0].clone();
    let doc_id = DocId::from_body_id(id_str.clone())
        .map_err(|e| format!("ERR_INTERNAL: Generated document id was invalid: {}", e))?;

    // JP-457: stamp ownership, exactly as the REST write path does. Without
    // this, every agent-created document lands unowned and leans on the legacy
    // access carve-out — which would then never drain, because MCP keeps
    // refilling it faster than edits stamp old documents.
    //
    // A JWT caller is acting as a person, so the document is that person's. The
    // static loopback token authenticates an integration with no human behind
    // it; it gets the service owner rather than being left unowned, because
    // unowned grants every workspace member Editor — which would make every
    // agent-created document readable from anyone else's MCP session.
    match ctx.user_id.as_deref() {
        Some(user_id) => {
            doc["ownerId"] = json!(user_id);
        }
        None => {
            doc["ownerId"] = json!(crate::server::permissions::SERVICE_OWNER_MCP);
            doc["ownerName"] = json!(crate::server::permissions::SERVICE_OWNER_MCP_NAME);
        }
    }

    // Saved without the write funnel, so held to the read rule here: the name
    // is content, and the next write would record what it refers to.
    refuse_unreadable_blobs(ctx, &doc_id, || blobs_in(&doc))?;

    // Brand-new id, so there's nothing to race — the unconditional save
    // creates it at version 1. Gated (JP-443): a fresh doc is pure growth.
    match ctx.relay.save_document_gated(&ctx.workspace_id, doc, &doc_save_gate(ctx))? {
        SaveOutcome::Created { .. } | SaveOutcome::Updated { .. } => {}
        SaveOutcome::QuotaExceeded { .. } => return Err(err_storage_quota()),
        SaveOutcome::DocTooLarge { size, max } => return Err(err_doc_too_large(size, max)),
        SaveOutcome::VersionConflict { .. } | SaveOutcome::Tombstoned | SaveOutcome::IdNotCreatable => {
            return Err("ERR_INTERNAL: create_document: unexpected save outcome for a fresh id".to_string());
        }
    }

    Ok(ToolOutcome {
        result: json!({
            "id": id_str,
            "name": name,
            "canvasPageId": canvas_page_id,
            "prosePageId": prose_page_id,
        }),
        changed_doc_id: Some(doc_id),
        change_detail: None,
    })
}

// ---------------------------------------------------------------------------
// Document-level manage tools (JP-350): rename + delete a whole document, the
// MCP companions to `create_document`. The document title is CRDT-native (it
// lives in the Y.Doc `metadata.title`), so rename writes the JSON `name` AND —
// for a resident doc — the live `metadata` map so an open editor retitles
// without a reload. Delete mirrors the REST `DELETE /api/docs/:id` path exactly
// (store delete → Deleted event → blob release) via the `on_doc_deleted` sink.
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
struct RenameDocumentArgs {
    #[serde(rename = "docId")]
    doc_id: DocId,
    name: String,
}

fn rename_document(ctx: &ToolContext, args: &Value) -> Result<ToolOutcome, String> {
    let parsed: RenameDocumentArgs =
        serde_json::from_value(args.clone()).map_err(invalid_args)?;
    reject_if_local(ctx, &parsed.doc_id)?;
    let name = parsed.name.trim().to_string();
    if name.is_empty() {
        return Err("ERR_INVALID_ARGS: Document name must not be empty".into());
    }

    // Persist the JSON `name` + bump `modifiedAt` under optimistic concurrency.
    // The same `now` is reused for the live Y.Doc `updatedAt` below so the flatten
    // title-adoption guard (adopt `metadata.title` only when `updatedAt >=
    // modifiedAt`) keeps this title rather than reverting it on the next snapshot.
    let now = now_ms();
    mutate_with_retry(ctx, &parsed.doc_id, |doc| {
        let obj = doc.as_object_mut().ok_or("ERR_CORRUPT_DOCUMENT: Document is not an object")?;
        obj.insert("name".into(), json!(name.clone()));
        stamp_doc_modified(doc, now);
        Ok(())
    })?;

    // Fully live (JP-350): when the doc is resident, push the title into the live
    // `metadata` map so open editors retitle immediately — no reload. Cold docs
    // rely on the `changed_doc_id` nudge below to refresh the doc list.
    if let Some(handle) = resident_handle(ctx, &parsed.doc_id) {
        let framed = handle.set_metadata_title(&name, now);
        ctx.broadcast_update(&parsed.doc_id, framed);
    }

    Ok(ToolOutcome {
        result: json!({"id": parsed.doc_id.as_str(), "name": name}),
        changed_doc_id: Some(parsed.doc_id),
        change_detail: None,
    })
}

#[derive(Deserialize)]
struct DeleteDocumentArgs {
    #[serde(rename = "docId")]
    doc_id: DocId,
}

fn delete_document(ctx: &ToolContext, args: &Value) -> Result<ToolOutcome, String> {
    let parsed: DeleteDocumentArgs =
        serde_json::from_value(args.clone()).map_err(invalid_args)?;
    reject_if_local(ctx, &parsed.doc_id)?;

    // The store closes the document's live state as it deletes it, holding the
    // document's save lock, and only once the body is gone: a delete that fails
    // before removing anything leaves it open, unsaved edits and all.

    // DSK-269: who may read the document decides who hears of its deletion,
    // and the delete removes that metadata, so it is read first.
    let former = ctx.relay.get_metadata(&ctx.workspace_id, &parsed.doc_id);
    let existed = match ctx.relay.delete_document(&ctx.workspace_id, &parsed.doc_id) {
        Ok(existed) => existed,
        Err(e) => {
            // One that fails once it has removed the body still deletes the
            // document, so its follow-up runs, and the failure is reported.
            let (ws, doc_id) = (&ctx.workspace_id, &parsed.doc_id);
            if ctx.relay.is_deleted(ws, doc_id) && ctx.relay.get_metadata(ws, doc_id).is_none() {
                (ctx.on_doc_deleted)(ws, doc_id, former);
            }
            return Err(e);
        }
    };
    if !existed {
        return Err(format!("ERR_DOC_NOT_FOUND: Document '{}' not found", parsed.doc_id.as_str()));
    }

    // Same follow-up as the REST delete (JP-350): broadcast a Deleted event so
    // connected clients leave/Trash the doc, and release its blob refs (JP-120).
    // Deliberately NOT `changed_doc_id`, whose `Updated` event would tell clients
    // to reload a now-missing doc.
    (ctx.on_doc_deleted)(&ctx.workspace_id, &parsed.doc_id, former);

    Ok(ToolOutcome {
        result: json!({"deleted": parsed.doc_id.as_str()}),
        changed_doc_id: None,
        change_detail: None,
    })
}

// ---------------------------------------------------------------------------
// Prose tools (JP-93 Slice B): read/write the document's written body, which
// lives in `richTextPages` (multi-page TipTap prose) alongside the diagram
// canvas. Prose is persisted as HTML; agents author in Markdown by default.
// ---------------------------------------------------------------------------

/// Render Markdown to the HTML TipTap persists. GFM tables / strikethrough /
/// task-lists are enabled to match the editor's extension set. `{{name}}` tokens
/// in prose text become live field placeholders (Phase 3c — see
/// [`expand_field_tokens`]). LaTeX math (`$…$` inline, `$$…$$` block) is lifted
/// out into `data-math-*` HTML **before** Markdown runs by [`protect_math`], so
/// the raw LaTeX survives: pulldown-cmark would otherwise unescape `\<punct>`
/// (turning `\,`→`,`, `\%`→`%`) and split tokens around `_`/`{`, corrupting the
/// formula. The injected HTML passes through pulldown verbatim.
///
/// Exposed to the sync-layer round-trip tests (JP-468): the parser fidelity
/// suite must drive the exact HTML this renderer emits — a markdown image's
/// `<p><img/></p>` shape is what the seed pipeline historically deleted.
#[cfg(test)]
pub(crate) fn markdown_to_html_for_tests(md: &str) -> String {
    markdown_to_html(md)
}

/// Render Markdown with no field library, so `{{name}}` tokens become
/// label-less placeholders the editor resolves live.
///
/// Test-only: every production write resolves fields first and calls
/// [`markdown_to_html_with_fields`] directly. This exists because the adapter
/// suite and the JP-468 round-trip hook assert Markdown-shape behaviour that has
/// nothing to do with fields, and threading an empty map through each of them
/// would add noise to ~15 call sites without adding coverage.
#[cfg(test)]
fn markdown_to_html(md: &str) -> String {
    markdown_to_html_with_fields(md, &FieldMap::new())
}

/// Render Markdown to the HTML TipTap persists, resolving `{{name}}` against
/// `fields`.
///
/// ## A field token appears in two contexts; only one of them used to work
///
/// **In text** it becomes a `fieldRef` span, and the value is baked in as
/// `data-label` plus the span's text child — matching what
/// `prose_html::field_html` promises static consumers and what the editor's
/// `renderHTML` emits.
///
/// **In a link or image destination** a span is impossible, because an `href`
/// holds a URL, so the resolved value is substituted into the destination
/// itself. Missing this second context produced silently dead links: `dest_url`
/// lives on `Tag::Link`, not an `Event::Text`, so `[click]({{unsubscribe_link}})`
/// fell through to `push_html`, which percent-encoded the braces into
/// `%7B%7B…%7D%7D`. That fails in the worst direction — a reader sees an
/// ordinary link and gets a 404 — which is how it survived in a real document.
///
/// An unresolvable name is left exactly as written in both contexts rather than
/// guessed at.
fn markdown_to_html_with_fields(md: &str, fields: &FieldMap) -> String {
    use pulldown_cmark::{html, CowStr, Event, Parser, Tag, TagEnd};
    let opts = markdown_options();

    // Math first (raw + code-aware), then the field-token pass over the parsed
    // event stream. `protect_math` already emitted math as raw HTML, so pulldown
    // passes it through; `{{name}}` is still expanded here, never inside a code
    // block (inline code is a separate `Event::Code`, so matching only
    // `Event::Text` leaves it alone).
    let protected = protect_math(md);
    let mut in_code_block = 0u32;
    let mut events: Vec<Event> = Vec::new();
    for ev in Parser::new_ext(&protected, opts) {
        match ev {
            Event::Start(Tag::CodeBlock(kind)) => {
                in_code_block += 1;
                events.push(Event::Start(Tag::CodeBlock(kind)));
            }
            Event::End(TagEnd::CodeBlock) => {
                in_code_block = in_code_block.saturating_sub(1);
                events.push(Event::End(TagEnd::CodeBlock));
            }
            Event::Text(t) if in_code_block == 0 && t.contains("{{") => {
                expand_field_tokens(&t, fields, &mut events);
            }
            // Destinations are carried on the tag, not as text, so the pass
            // above can never reach them. Code spans are unaffected: pulldown
            // does not parse a link inside one.
            Event::Start(Tag::Link { link_type, dest_url, title, id })
                if dest_url.contains("{{") =>
            {
                events.push(Event::Start(Tag::Link {
                    link_type,
                    dest_url: CowStr::from(substitute_field_tokens(&dest_url, fields)),
                    title,
                    id,
                }));
            }
            Event::Start(Tag::Image { link_type, dest_url, title, id })
                if dest_url.contains("{{") =>
            {
                events.push(Event::Start(Tag::Image {
                    link_type,
                    dest_url: CowStr::from(substitute_field_tokens(&dest_url, fields)),
                    title,
                    id,
                }));
            }
            other => events.push(other),
        }
    }

    let mut out = String::new();
    html::push_html(&mut out, events.into_iter());
    out
}

/// Lift LaTeX math out of raw Markdown into `data-math-*` HTML **before**
/// pulldown-cmark, so the raw LaTeX survives (Markdown would unescape `\<punct>`
/// and split on `_`/`{`). Code is skipped — fenced code blocks and inline
/// `` `code` `` keep `$` literal. A line that is solely `$$…$$` becomes a block
/// formula; `$…$` elsewhere (conservative delimiters) becomes inline. The emitted
/// HTML passes through pulldown verbatim (a leading `<div>` is an HTML block; an
/// inline `<span>` is raw inline HTML). Note: indented (4-space) code blocks are
/// not detected — agent prose uses fences, and a `$` there would still convert.
///
/// A block formula whose line CommonMark reads inside a list item is written at
/// that item's text column, so it stays in the item; at column 0, CommonMark
/// would end the list there. The result is parsed once more, and each indented
/// formula must be read as an HTML block of its own. One that landed in code
/// goes back to column 0, which ends its items before the code. If one landed
/// in a raw HTML block begun earlier (a `<pre>`, a comment), or a second pass
/// still fails, every formula goes to column 0, which is exactly what this
/// function wrote before it read list items: moving that one alone could end
/// its item inside the block and leave a comment open over the rest of the page.
fn protect_math(md: &str) -> String {
    let mut at_zero = std::collections::HashSet::new();
    if !md.contains("$$") {
        return write_math(md, &[], &at_zero).0;
    }
    let items = list_item_columns(md);
    for _ in 0..2 {
        let (out, indented) = write_math(md, &items, &at_zero);
        match check_formulas(&out, &indented) {
            FormulaCheck::Clean => return out,
            FormulaCheck::InCode(lines) => at_zero.extend(lines),
            FormulaCheck::InRawHtml => break,
        }
    }
    write_math(md, &[], &at_zero).0
}

/// A block formula `write_math` wrote indented: its line number in the source,
/// and where its line and its `<div` start in the output.
struct IndentedFormula {
    line: usize,
    line_start: usize,
    div: usize,
}

/// One pass of `protect_math`. A block formula is written at the text column of
/// the innermost item in `items` that holds its line, unless its line number is
/// in `at_zero`. Returns the text and the formulas written indented.
fn write_math(
    md: &str,
    items: &[(std::ops::Range<usize>, usize)],
    at_zero: &std::collections::HashSet<usize>,
) -> (String, Vec<IndentedFormula>) {
    let mut out = String::with_capacity(md.len());
    let mut indented = Vec::new();
    // Open fenced-code state: the fence marker byte (`` ` `` or `~`) + run length.
    let mut fence: Option<(u8, usize)> = None;
    // The items that may still hold the current line, outermost first, and the
    // first item not yet reached. Items come in document order, each nested one
    // inside its parent's range.
    let mut open: Vec<&(std::ops::Range<usize>, usize)> = Vec::new();
    let mut next = 0;
    let mut line_start = 0;
    for (number, line) in md.split('\n').enumerate() {
        if number > 0 {
            out.push('\n');
        }
        let offset = line_start;
        line_start += line.len() + 1;
        let trimmed = line.trim_start();

        if let Some((fc, flen)) = fence {
            out.push_str(line);
            if is_closing_fence(trimmed, fc, flen) {
                fence = None;
            }
            continue;
        }
        if let Some((fc, flen)) = opening_fence(trimmed) {
            fence = Some((fc, flen));
            out.push_str(line);
            continue;
        }

        // Standalone block formula: the whole (trimmed) line is `$$…$$`.
        let t = line.trim();
        if t.len() >= 5 && t.starts_with("$$") && t.ends_with("$$") {
            let inner = t[2..t.len() - 2].trim();
            if !inner.is_empty() && !inner.contains("$$") {
                while let Some(item) = items.get(next).filter(|item| item.0.start <= offset) {
                    while open.last().is_some_and(|o| o.0.end <= item.0.start) {
                        open.pop();
                    }
                    open.push(item);
                    next += 1;
                }
                while open.last().is_some_and(|o| o.0.end <= offset) {
                    open.pop();
                }
                let column = match open.last() {
                    Some(item) if !at_zero.contains(&number) => item.1,
                    _ => 0,
                };
                // Wrap the block in blank lines: a CommonMark HTML block runs
                // until a blank line, so without the trailing blank a following
                // non-blank line would be absorbed into the raw `<div>`.
                out.push('\n');
                let formula_line = out.len();
                out.push_str(&" ".repeat(column));
                if column > 0 {
                    indented.push(IndentedFormula { line: number, line_start: formula_line, div: out.len() });
                }
                out.push_str("<div data-math-block data-latex=\"");
                out.push_str(&escape_field_attr(inner));
                out.push_str("\"></div>");
                out.push('\n');
                continue;
            }
        }

        protect_inline_math_in_line(line, &mut out);
    }
    (out, indented)
}

/// The pulldown-cmark extensions the MCP Markdown path uses.
fn markdown_options() -> pulldown_cmark::Options {
    use pulldown_cmark::Options;
    let mut opts = Options::empty();
    opts.insert(Options::ENABLE_TABLES);
    opts.insert(Options::ENABLE_STRIKETHROUGH);
    opts.insert(Options::ENABLE_TASKLISTS);
    opts
}

/// Each list item of `md` that may hold a block formula, as CommonMark reads
/// it: its byte range and the column its text starts at. Items in a block
/// quote are left out: a formula's line carries no `>`, so a quote could not
/// hold it. So are items nested deeper than the relay stores prose
/// (`MAX_PROSE_DEPTH` counts a list and an item per level): a formula there
/// would be dropped with them, so it goes to the deepest item that is kept.
fn list_item_columns(md: &str) -> Vec<(std::ops::Range<usize>, usize)> {
    use pulldown_cmark::{Event, Parser, Tag, TagEnd};
    const MAX_LEVELS: usize = crate::sync::prose_schema::MAX_PROSE_DEPTH / 2 - 1;
    let mut items = Vec::new();
    let mut quotes = 0usize;
    // For each open item, whether it counts as a level (it is outside quotes).
    let mut open: Vec<bool> = Vec::new();
    let mut levels = 0usize;
    // An offset and the column there, carried from item to item, so a line
    // that holds many markers is read once.
    let mut cursor = (0usize, 0usize);
    for (event, range) in Parser::new_ext(md, markdown_options()).into_offset_iter() {
        match event {
            Event::Start(Tag::BlockQuote(_)) => quotes += 1,
            Event::End(TagEnd::BlockQuote(_)) => quotes = quotes.saturating_sub(1),
            Event::Start(Tag::Item) => {
                let counts = quotes == 0;
                open.push(counts);
                if !counts {
                    continue;
                }
                levels += 1;
                if levels > MAX_LEVELS {
                    continue;
                }
                let column = column_at(md, &mut cursor, range.start);
                if let Some(text) = item_text_column(&md[range.start..], column) {
                    items.push((range, text));
                }
            }
            Event::End(TagEnd::Item) => {
                if open.pop() == Some(true) {
                    levels -= 1;
                }
            }
            _ => {}
        }
    }
    items
}

/// The column at offset `to` of `md`, counted on from `cursor` (an earlier
/// offset and its column), which then moves to `to`.
fn column_at(md: &str, cursor: &mut (usize, usize), to: usize) -> usize {
    if to < cursor.0 {
        // Out of document order (not expected): count from the line's start.
        let line_start = md[..to].rfind(['\n', '\r']).map_or(0, |i| i + 1);
        *cursor = (line_start, 0);
    }
    let column = md[cursor.0..to].chars().fold(cursor.1, next_column);
    *cursor = (to, column);
    column
}

/// The column after `c` when it is read at `column`: a line ending (`\n`, or
/// a lone `\r`) starts column 0, and a tab advances to the next multiple of
/// four, as in CommonMark.
fn next_column(column: usize, c: char) -> usize {
    match c {
        '\n' | '\r' => 0,
        '\t' => column / 4 * 4 + 4,
        _ => column + 1,
    }
}

/// The column a list item's text starts at. `rest` is the source from where
/// pulldown starts the item (its marker, or the indentation before it), and
/// `column` the column there. Only the indentation, the marker and the space
/// after it are read.
fn item_text_column(rest: &str, column: usize) -> Option<usize> {
    let marker_at = rest.trim_start_matches([' ', '\t']);
    let mut column = rest[..rest.len() - marker_at.len()].chars().fold(column, next_column);
    // The marker: a bullet, or up to nine digits and `.` or `)`.
    let width = match marker_at.as_bytes().first()? {
        b'-' | b'*' | b'+' => 1,
        b'0'..=b'9' => {
            let digits = marker_at.bytes().take(10).take_while(u8::is_ascii_digit).count();
            if digits > 9 || !matches!(marker_at.as_bytes().get(digits), Some(b'.' | b')')) {
                return None;
            }
            digits + 1
        }
        _ => return None,
    };
    column += width;
    let after = &marker_at[width..];
    let text = after.trim_start_matches([' ', '\t']);
    let gap = after[..after.len() - text.len()].chars().fold(column, next_column) - column;
    // The text starts one to four columns after the marker. An item blank on its
    // first line, or whose text starts further in (as code), starts one column
    // after it.
    let blank = matches!(text.as_bytes().first(), None | Some(b'\n' | b'\r'));
    Some(if blank || gap > 4 { column + 1 } else { column + gap })
}

/// How the output reads the formulas `write_math` wrote indented.
enum FormulaCheck {
    /// Each is an HTML block that starts on the formula's own line.
    Clean,
    /// Some landed in code: their source line numbers.
    InCode(Vec<usize>),
    /// One landed in a raw HTML block begun on an earlier line, or elsewhere.
    InRawHtml,
}

/// Reads `out`, from `write_math`, for the formulas in `indented`. A formula
/// in code or in a raw HTML block begun earlier (a `<pre>`, a comment) would be
/// shown as text or dropped.
fn check_formulas(out: &str, indented: &[IndentedFormula]) -> FormulaCheck {
    use pulldown_cmark::{Event, Parser, Tag};
    if indented.is_empty() {
        return FormulaCheck::Clean;
    }
    let mut html_starts = Vec::new();
    let mut code = Vec::new();
    for (event, range) in Parser::new_ext(out, markdown_options()).into_offset_iter() {
        match event {
            Event::Start(Tag::HtmlBlock) => html_starts.push(range.start),
            Event::Start(Tag::CodeBlock(_)) => code.push(range),
            _ => {}
        }
    }
    // The formulas and both kinds of block are in document order, and blocks
    // of each kind don't nest, so one walk over each list is enough.
    let (mut html, mut next_code) = (0, 0);
    let mut in_code = Vec::new();
    for formula in indented {
        while html_starts.get(html).is_some_and(|&start| start < formula.line_start) {
            html += 1;
        }
        if html_starts.get(html).is_some_and(|&start| start <= formula.div) {
            continue;
        }
        while code.get(next_code).is_some_and(|range| range.end <= formula.div) {
            next_code += 1;
        }
        if code.get(next_code).is_some_and(|range| range.start <= formula.div) {
            in_code.push(formula.line);
        } else {
            return FormulaCheck::InRawHtml;
        }
    }
    if in_code.is_empty() {
        FormulaCheck::Clean
    } else {
        FormulaCheck::InCode(in_code)
    }
}

/// `(marker, len)` if `trimmed` opens a fenced code block (3+ `` ` `` or `~`).
fn opening_fence(trimmed: &str) -> Option<(u8, usize)> {
    let b = trimmed.as_bytes();
    let c = *b.first()?;
    if c != b'`' && c != b'~' {
        return None;
    }
    let n = run_len(b, 0);
    if n >= 3 {
        Some((c, n))
    } else {
        None
    }
}

/// Whether `trimmed` closes an open `(marker, len)` fence: a run of >= len of the
/// marker, then only trailing whitespace.
fn is_closing_fence(trimmed: &str, marker: u8, len: usize) -> bool {
    if trimmed.as_bytes().first() != Some(&marker) {
        return false;
    }
    let n = run_len(trimmed.as_bytes(), 0);
    n >= len && trimmed.as_bytes()[n..].iter().all(|&x| x == b' ' || x == b'\t')
}

/// Rewrite inline `$…$` math in one line, copying inline `` `code` `` spans
/// verbatim so a `$` inside them stays literal.
fn protect_inline_math_in_line(line: &str, out: &mut String) {
    let bytes = line.as_bytes();
    let mut i = 0;
    let mut start = 0;
    while i < bytes.len() {
        if bytes[i] == b'`' {
            // Skip a backtick code span (run of N closed by another run of N).
            // Left in the literal range so it's copied verbatim.
            let n = run_len(bytes, i);
            i = close_code_span(bytes, i + n, n).map(|c| c + n).unwrap_or(i + n);
            continue;
        }
        if bytes[i] == b'$' && !(i > 0 && bytes[i - 1] == b'\\') {
            if let Some((latex, consumed)) = try_parse_inline_math(&line[i..]) {
                out.push_str(&line[start..i]);
                out.push_str("<span data-math-inline data-latex=\"");
                out.push_str(&escape_field_attr(latex));
                out.push_str("\"></span>");
                i += consumed;
                start = i;
                continue;
            }
        }
        i += 1;
    }
    out.push_str(&line[start..]);
}

/// Length of the run of `` ` `` (backticks) starting at `i`.
fn run_len(bytes: &[u8], i: usize) -> usize {
    bytes[i..].iter().take_while(|&&x| x == b'`').count()
}

/// Index of the run of exactly `n` backticks that closes a span, or `None`.
fn close_code_span(bytes: &[u8], from: usize, n: usize) -> Option<usize> {
    let mut j = from;
    while j < bytes.len() {
        if bytes[j] == b'`' {
            let m = run_len(bytes, j);
            if m == n {
                return Some(j);
            }
            j += m;
        } else {
            j += 1;
        }
    }
    None
}

/// Escape a string for an HTML double-quoted attribute value.
fn escape_field_attr(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

/// Parse a field token at the start of `s` (the text right after an opening
/// `{{`): the name runs to the closing `}}` and may not contain `{` or `}`.
/// Returns the trimmed name + the byte count to skip past the closing `}}`, or
/// `None` if it isn't a well-formed token. `{`/`}` are ASCII, so byte scanning
/// is char-boundary safe.
fn try_parse_field_token(s: &str) -> Option<(&str, usize)> {
    let bytes = s.as_bytes();
    let mut j = 0;
    while j < bytes.len() {
        match bytes[j] {
            b'{' => return None, // a name can't contain '{'
            b'}' => {
                if j + 1 < bytes.len() && bytes[j + 1] == b'}' {
                    let name = s[..j].trim();
                    return if name.is_empty() { None } else { Some((name, j + 2)) };
                }
                return None; // a lone '}' is not a close
            }
            _ => j += 1,
        }
    }
    None
}

/// Split `text` on `{{name}}` tokens, pushing literal stretches as `Event::Text`
/// and each token as an `Event::InlineHtml` `fieldRef` span. A malformed `{{…`
/// with no valid close stays literal. (LaTeX math is handled earlier, on the raw
/// Markdown, by [`protect_math`].)
fn expand_field_tokens<'a>(
    text: &str,
    fields: &FieldMap,
    out: &mut Vec<pulldown_cmark::Event<'a>>,
) {
    use pulldown_cmark::{CowStr, Event};
    let bytes = text.as_bytes();
    let mut i = 0;
    let mut literal_start = 0;
    while i + 1 < bytes.len() {
        if bytes[i] == b'{' && bytes[i + 1] == b'{' {
            if let Some((name, consumed)) = try_parse_field_token(&text[i + 2..]) {
                flush_literal(text, literal_start, i, out);
                out.push(Event::InlineHtml(CowStr::from(field_span_html(name, fields))));
                i += 2 + consumed;
                literal_start = i;
                continue;
            }
        }
        i += 1;
    }
    flush_literal(text, literal_start, text.len(), out);
}

/// The `fieldRef` span for `name`, baked with its value when `fields` has one.
///
/// Baking is what makes the field visible to everything that is not a live
/// editor. The write path used to emit the label-less form unconditionally,
/// trusting the editor's nodeView to fill the value in — but that only happens
/// once a human opens the document, so PDF export, MCP `get_prose` and any
/// non-collaborative open rendered an agent-authored field as nothing at all.
/// An unknown (or empty) name still emits the label-less form: the editor can
/// resolve it live, and `field_html` omits an empty label anyway, so writing one
/// would add noise without adding meaning.
fn field_span_html(name: &str, fields: &FieldMap) -> String {
    let attr = escape_field_attr(name);
    match fields.get(name) {
        Some(value) if !value.is_empty() => format!(
            "<span data-field data-name=\"{}\" data-label=\"{}\">{}</span>",
            attr,
            escape_field_attr(value),
            escape_html(value)
        ),
        _ => format!("<span data-field data-name=\"{}\"></span>", attr),
    }
}

/// Push `text[start..end]` as an `Event::Text` if non-empty.
fn flush_literal<'a>(text: &str, start: usize, end: usize, out: &mut Vec<pulldown_cmark::Event<'a>>) {
    use pulldown_cmark::{CowStr, Event};
    if start < end {
        out.push(Event::Text(CowStr::from(text[start..end].to_string())));
    }
}

/// Parse an inline `$…$` math span at the start of `s` (`s[0] == '$'`). Returns
/// the LaTeX + total bytes consumed (both `$` included), or `None`. Conservative
/// delimiters (markdown-it-texmath style) so prose dollars don't become math:
/// the opening `$` must be followed by a non-space, non-digit; the closing `$`
/// must be preceded by a non-space and not be escaped; `$$` is not inline (it's
/// block); and inline math can't cross a newline. `$` is ASCII so byte scanning
/// is char-boundary safe.
fn try_parse_inline_math(s: &str) -> Option<(&str, usize)> {
    let bytes = s.as_bytes();
    // Need at least `$x$`, and `$$` is the block form (handled elsewhere).
    if bytes.len() < 3 || bytes[1] == b'$' {
        return None;
    }
    let first = bytes[1];
    if first == b' ' || first == b'\t' || first == b'\n' || first.is_ascii_digit() {
        return None;
    }
    let mut j = 2;
    while j < bytes.len() {
        match bytes[j] {
            b'\n' => return None, // inline math doesn't cross a line
            b'$' if bytes[j - 1] != b'\\' => {
                if bytes[j - 1] == b' ' || bytes[j - 1] == b'\t' {
                    return None; // closing `$` can't follow whitespace
                }
                if j + 1 < bytes.len() && bytes[j + 1] == b'$' {
                    return None; // `$$` — not an inline close
                }
                let latex = &s[1..j];
                return if latex.is_empty() { None } else { Some((latex, j + 1)) };
            }
            _ => j += 1,
        }
    }
    None
}

/// Hard cap on a single prose write's content size, in bytes (JP-248). A safety
/// bound on the public `/mcp` surface so one `set_prose`/`add_prose_page`/
/// `insert_section` can't build a huge fragment + broadcast delta. Advertised as
/// `maxLength` on the prose-write tools so agents self-limit. A const (not a
/// config knob) to stay lean — no `ToolContext` threading; promote to config if
/// per-deployment tuning is ever needed.
pub(crate) const MAX_PROSE_CONTENT_BYTES: usize = 1_048_576; // 1 MiB

/// Reject prose content over [`MAX_PROSE_CONTENT_BYTES`] with `ERR_PROSE_TOO_LARGE`.
fn check_prose_size(content: &str) -> Result<(), String> {
    if content.len() > MAX_PROSE_CONTENT_BYTES {
        return Err(format!(
            "ERR_PROSE_TOO_LARGE: content is {} bytes; the limit is {} bytes",
            content.len(),
            MAX_PROSE_CONTENT_BYTES
        ));
    }
    Ok(())
}

/// A document's field values by name, resolved once per write. Empty values are
/// dropped so "present but blank" and "absent" behave alike — `field_html` omits
/// an empty label too, and agreeing with it keeps one rule instead of two.
type FieldMap = std::collections::BTreeMap<String, String>;

/// Read the document's field library for a prose write.
///
/// Live-then-resident, the same order `list_fields` uses: the Y.Doc library is
/// fresher than the snapshot whenever the document is open. **Best-effort by
/// design** — a prose write must never fail because fields could not be read,
/// and an empty map reproduces exactly the previous label-less behaviour, so the
/// worst case is the bug this replaces rather than a lost write.
fn resolve_field_values(ctx: &ToolContext, doc_id: &DocId) -> FieldMap {
    let raw = if let Some(handle) = resident_handle(ctx, doc_id) {
        handle.fields_json()
    } else {
        match fetch_doc(ctx, doc_id) {
            Ok((doc, _)) => doc
                .get("fields")
                .and_then(|f| f.get("fields"))
                .and_then(|m| m.as_object())
                .cloned()
                .unwrap_or_default(),
            Err(_) => serde_json::Map::new(),
        }
    };
    raw.into_iter()
        .filter_map(|(name, field)| {
            let value = field.get("value")?.as_str()?;
            (!value.is_empty()).then(|| (name, value.to_string()))
        })
        .collect()
}

/// Replace every `{{name}}` in `s` that `fields` resolves, leaving anything it
/// does not resolve exactly as written. Used for link and image destinations,
/// where a `fieldRef` span cannot go and only the value itself will do.
fn substitute_field_tokens(s: &str, fields: &FieldMap) -> String {
    let mut out = String::with_capacity(s.len());
    let bytes = s.as_bytes();
    let mut i = 0;
    let mut literal_start = 0;
    while i + 1 < bytes.len() {
        if bytes[i] == b'{' && bytes[i + 1] == b'{' {
            if let Some((name, consumed)) = try_parse_field_token(&s[i + 2..]) {
                if let Some(value) = fields.get(name).filter(|v| !v.is_empty()) {
                    out.push_str(&s[literal_start..i]);
                    out.push_str(value);
                    i += 2 + consumed;
                    literal_start = i;
                    continue;
                }
            }
        }
        i += 1;
    }
    out.push_str(&s[literal_start..]);
    out
}

/// Turn agent-supplied content into the HTML stored on a prose page.
/// Markdown is the default (agents produce it reliably); `html` is a
/// pass-through escape hatch. The editor re-parses this HTML against the
/// ProseMirror schema on load, which silently drops anything the schema
/// doesn't model — a natural sanitizer for pass-through HTML.
///
/// `fields` resolves `{{name}}` at write time. Pass-through `html` is left
/// alone: an author writing raw HTML has already chosen their own markup, and
/// rewriting it would make the escape hatch less of one.
fn content_to_html(
    content: &str,
    format: Option<&str>,
    fields: &FieldMap,
) -> Result<String, String> {
    match format.unwrap_or("markdown") {
        "markdown" | "md" => Ok(markdown_to_html_with_fields(content, fields)),
        "html" => Ok(content.to_string()),
        other => Err(format!(
            "ERR_INVALID_ARGS: Unknown content format '{}'; expected 'markdown' or 'html'",
            other
        )),
    }
}

/// Mutable handle to the doc's `richTextPages` container, initialising an
/// empty one for documents that predate multi-page prose so writes always
/// have somewhere to land.
fn rich_text_pages_mut(doc: &mut Value) -> Result<&mut serde_json::Map<String, Value>, String> {
    let obj = doc.as_object_mut().ok_or("ERR_CORRUPT_DOCUMENT: Document is not an object")?;
    let rtp = obj.entry("richTextPages").or_insert_with(|| {
        json!({ "pages": {}, "pageOrder": [], "activePageId": Value::Null })
    });
    rtp.as_object_mut()
        .ok_or_else(|| "ERR_CORRUPT_DOCUMENT: 'richTextPages' is not an object".to_string())
}

#[derive(Deserialize)]
struct GetProseArgs {
    #[serde(rename = "docId")]
    doc_id: DocId,
    #[serde(rename = "pageId")]
    page_id: Option<String>,
}

fn get_prose(ctx: &ToolContext, args: &Value) -> Result<ToolOutcome, String> {
    let parsed: GetProseArgs =
        serde_json::from_value(args.clone()).map_err(invalid_args)?;
    let (doc, source) = fetch_doc(ctx, &parsed.doc_id)?;

    // Live Y.Doc content overlaid on the JSON page list when the doc is
    // resident (JP-201), so an agent sees prose a connected editor just typed.
    let resolved = resolve_prose_pages(ctx, &parsed.doc_id, &doc);
    // JP-513: each page's revision is the hash of exactly the content returned
    // here, so it can be passed back as a whole-page write's precondition.
    let render = |id: &str, name: &Value, order: &Value, content: &str| {
        json!({
            "id": id,
            "name": name,
            "order": order,
            "content": content,
            "revision": crate::sync::prose_revision(content),
        })
    };

    if let Some(page_id) = parsed.page_id {
        let page = resolved
            .iter()
            .find(|e| e.0 == page_id)
            .ok_or_else(|| format!("ERR_PAGE_NOT_FOUND: Prose page '{}' not found", page_id))?;
        return Ok(ToolOutcome {
            result: json!({"page": render(&page.0, &page.1, &page.2, &page.3), "source": source.wire()}),
            changed_doc_id: None,
            change_detail: None,
        });
    }

    let pages: Vec<Value> = resolved
        .iter()
        .map(|e| render(&e.0, &e.1, &e.2, &e.3))
        .collect();

    Ok(ToolOutcome {
        result: json!({"pages": pages, "source": source.wire()}),
        changed_doc_id: None,
        change_detail: None,
    })
}

#[derive(Deserialize)]
struct AddProsePageArgs {
    #[serde(rename = "docId")]
    doc_id: DocId,
    name: Option<String>,
    content: Option<String>,
    format: Option<String>,
}

fn add_prose_page(ctx: &ToolContext, args: &Value) -> Result<ToolOutcome, String> {
    let parsed: AddProsePageArgs =
        serde_json::from_value(args.clone()).map_err(invalid_args)?;
    reject_if_local(ctx, &parsed.doc_id)?;

    // Render once, outside the retry loop — deterministic and lets a bad
    // format fail fast before we touch the store.
    let fields = resolve_field_values(ctx, &parsed.doc_id);
    let given = match &parsed.content {
        Some(c) => {
            check_prose_size(c)?;
            content_to_html(c, parsed.format.as_deref(), &fields)?
        }
        None => String::new(),
    };
    // DSK-337: a list item that doesn't start with a line of text gets an empty
    // one, reported in `fixes`.
    let (content, item_fixes) = crate::sync::repair_list_item_heads(&given);
    // JP-432 Pillar C: fill ids unconditionally — the JSON write below persists
    // BEFORE the resident seed of the new fragment, so the deterministic seed's
    // input IS the stored HTML-with-ids (JP-338-safe by construction).
    let html = {
        let mut mint = mint_block_id;
        crate::sync::fill_block_ids(&content, &std::collections::HashSet::new(), &mut mint)
    };
    // Before the stored write and the live seed alike.
    refuse_unreadable_blobs(ctx, &parsed.doc_id, || blobs_in_prose(&html))?;

    let id = mutate_with_retry(ctx, &parsed.doc_id, |doc| {
        let now = now_ms();
        let rtp = rich_text_pages_mut(doc)?;
        let order = rtp
            .get("pageOrder")
            .and_then(|v| v.as_array())
            .map(|a| a.len())
            .unwrap_or(0);
        let page_id = format!("page-{}", nanoid::nanoid!(12));
        let existing = page_names(rtp.get("pages"));
        let name = parsed
            .name
            .clone()
            .map(|n| n.trim().to_string())
            .filter(|n| !n.is_empty())
            .unwrap_or_else(|| {
                next_default_page_name(PROSE_PAGE_BASE, existing.iter().map(String::as_str))
            });

        rtp.entry("pages")
            .or_insert_with(|| json!({}))
            .as_object_mut()
            .ok_or("ERR_CORRUPT_DOCUMENT: 'richTextPages.pages' is not an object")?
            .insert(
                page_id.clone(),
                json!({
                    "id": page_id,
                    "name": name,
                    "content": html,
                    "order": order,
                    "createdAt": now,
                    "modifiedAt": now,
                }),
            );
        rtp.entry("pageOrder")
            .or_insert_with(|| json!([]))
            .as_array_mut()
            .ok_or("ERR_CORRUPT_DOCUMENT: 'richTextPages.pageOrder' is not an array")?
            .push(json!(page_id.clone()));
        if rtp.get("activePageId").map(|v| v.is_null()).unwrap_or(true) {
            rtp.insert("activePageId".into(), json!(page_id.clone()));
        }

        stamp_doc_modified(doc, now);
        Ok(page_id)
    })?;

    // Seed the live `prose:<id>` fragment when resident, so the content is in the
    // Y.Doc for the new tab. JP-339: ALSO push the `prosePages` metadata delta so
    // the tab itself surfaces live — no reload (the JP-338 dup trigger).
    if let Some(handle) = resident_handle(ctx, &parsed.doc_id) {
        let framed = handle.replace_prose(&id, &html)?;
        ctx.broadcast_update(&parsed.doc_id, framed);
    }
    broadcast_prose_page_meta(ctx, &parsed.doc_id, &id);

    // JP-328: surface what the structural gate healed in the new page's content.
    // DSK-67: from the content as given (the fill re-serializes, so what the
    // parse dropped is gone from `html`), naming each block's id in `html`.
    let mut fixes = crate::sync::validate_prose_write(&given, &html);
    fixes.extend(item_fixes);
    let mut result = json!({"id": id});
    if !fixes.is_empty() {
        result["fixes"] = serde_json::to_value(&fixes).unwrap_or(Value::Null);
    }
    Ok(ToolOutcome {
        result,
        changed_doc_id: Some(parsed.doc_id),
        change_detail: None,
    })
}

#[derive(Deserialize)]
struct SetProseArgs {
    #[serde(rename = "docId")]
    doc_id: DocId,
    #[serde(rename = "pageId")]
    page_id: String,
    content: String,
    format: Option<String>,
    /// JP-239 / JP-429: when present, `content` replaces only the leaf line
    /// matching this text (a targeted edit) instead of the whole page — a single
    /// bullet, table cell, heading, or paragraph anywhere on the page, with its
    /// container and siblings untouched. Doubles as a write-confirmation lock
    /// (must match exactly one line).
    anchor: Option<String>,
    /// JP-432 Pillar C: the target block's durable id (from `get_prose` /
    /// `get_outline`) — drift-proof addressing. With `anchor`, both must
    /// resolve to the same block (`ERR_ID_ANCHOR_MISMATCH` otherwise).
    id: Option<String>,
    /// JP-239: with `anchor`/`id`, replace the inclusive span of sibling lines
    /// (same parent block) from the target through the line matching this text.
    #[serde(rename = "anchorUntil")]
    anchor_until: Option<String>,
    /// JP-432 Pillar C: the span end's durable id (the id twin of `anchorUntil`).
    #[serde(rename = "untilId")]
    until_id: Option<String>,
    /// JP-513: whole-page writes only — refuse unless the page is still at
    /// this revision (from `get_prose` / `get_outline` / `get_table`).
    #[serde(rename = "expectedRevision")]
    expected_revision: Option<String>,
}

fn set_prose(ctx: &ToolContext, args: &Value) -> Result<ToolOutcome, String> {
    let parsed: SetProseArgs =
        serde_json::from_value(args.clone()).map_err(invalid_args)?;
    reject_if_local(ctx, &parsed.doc_id)?;
    let targeted = parsed.anchor.is_some() || parsed.id.is_some();
    if targeted && parsed.expected_revision.is_some() {
        // Refused rather than ignored: silently dropping a precondition would
        // let the caller believe the write was guarded.
        return Err("expectedRevision applies to whole-page writes only: an anchored or id-addressed \
            write already checks the target block's current text and id. Drop expectedRevision, or \
            omit anchor and id to replace the whole page."
            .into());
    }
    check_prose_size(&parsed.content)?;
    let fields = resolve_field_values(ctx, &parsed.doc_id);
    let html = content_to_html(&parsed.content, parsed.format.as_deref(), &fields)?;
    // JP-328: report what the structural gate healed, so the author sees it.
    let mut fixes = crate::sync::validate_prose_html(&html);

    let before = current_prose_html(ctx, &parsed.doc_id, &parsed.page_id);
    let mut revision = None;
    if targeted {
        // JP-239: anchored, block-level replace — only the matched block(s)
        // change. Target = anchor and/or durable id (JP-432 Pillar C).
        let target =
            crate::sync::TargetSpec::new(parsed.id.as_deref(), parsed.anchor.as_deref());
        let until = (parsed.anchor_until.is_some() || parsed.until_id.is_some()).then(|| {
            crate::sync::TargetSpec::new(
                parsed.until_id.as_deref(),
                parsed.anchor_until.as_deref(),
            )
        });
        let ids = write_prose_block_live_or_json(ctx, &parsed.doc_id, &parsed.page_id, target, until, &html, &before)?;
        // DSK-67: name each fix's block by the id the write left on it.
        crate::sync::name_fix_blocks(&mut fixes, &html, &ids);
    } else {
        // JP-238: whole-page replace — live to the Y.Doc fragment when resident
        // (connected editors see it immediately), else JSON. Ids are filled
        // unless this write would become the deterministic first seed (JP-338;
        // see fill_ids_for_page_write).
        // DSK-337: a list item that doesn't start with a line of text gets an
        // empty one, reported in `fixes`. (An anchored write refuses instead,
        // in `replace_block_in_fragment_with_ids`.)
        let (content, item_fixes) = crate::sync::repair_list_item_heads(&html);
        let written =
            fill_ids_for_page_write(ctx, &parsed.doc_id, &parsed.page_id, &content, &before);
        // DSK-67: each fix names its block's id in the HTML written; fixes come
        // from the content as given, whose top-level blocks the repair keeps.
        fixes = crate::sync::validate_prose_write(&html, &written);
        fixes.extend(item_fixes);
        let html = written;
        // JP-513: with expectedRevision, the write lands only if the page is
        // still at that revision.
        let fallback;
        let check = match parsed.expected_revision.as_deref() {
            Some(expected) => {
                // An empty live fragment reads as the JSON projection.
                let (doc_json, _) = fetch_doc(ctx, &parsed.doc_id)?;
                fallback = read_prose_content(&doc_json, &parsed.page_id).unwrap_or_default();
                Some(crate::sync::RevisionCheck { expected, empty_fallback: &fallback })
            }
            None => None,
        };
        revision = Some(write_prose_page_checked(
            ctx,
            &parsed.doc_id,
            &parsed.page_id,
            &html,
            check,
            &before,
        )?);
    }

    stamp_agent_prose(ctx, &parsed.doc_id, &parsed.page_id, &before, None);

    let mut result = json!({"pageId": parsed.page_id, "ok": true});
    if let Some(revision) = revision {
        result["revision"] = json!(revision);
    }
    if !fixes.is_empty() {
        result["fixes"] = serde_json::to_value(&fixes).unwrap_or(Value::Null);
    }
    Ok(ToolOutcome {
        result,
        changed_doc_id: Some(parsed.doc_id),
        change_detail: None,
    })
}

/// Build the [`crate::sync::TargetSpec`] for optional `id` + `anchor` args,
/// rejecting the neither-given form up front (before any doc read).
fn target_spec<'a>(
    id: &'a Option<String>,
    anchor: &'a Option<String>,
    field: &str,
) -> Result<crate::sync::TargetSpec<'a>, String> {
    if id.is_none() && anchor.is_none() {
        return Err(format!("ERR_TARGET_MISSING: {field} requires an anchor text and/or an id"));
    }
    Ok(crate::sync::TargetSpec::new(id.as_deref(), anchor.as_deref()))
}

#[derive(Deserialize)]
struct InsertBlockArgs {
    #[serde(rename = "docId")]
    doc_id: DocId,
    #[serde(rename = "pageId")]
    page_id: String,
    /// The current text of the block to insert beside (matches exactly one leaf).
    anchor: Option<String>,
    /// JP-432 Pillar C: the block's durable id; with `anchor`, both must agree.
    id: Option<String>,
    /// "before" | "after" — which side of the anchored block. Default "after".
    side: Option<String>,
    content: String,
    format: Option<String>,
}

/// JP-435 (Pillar B): additive structural insert. Resolves `anchor` to a leaf,
/// walks up to its structural unit, and inserts `content` as a sibling — a new
/// bullet beside a bullet, a top-level block beside a top-level block — without
/// rewriting the page. Live to the Y.Doc when resident, else the JSON content.
fn insert_block(ctx: &ToolContext, args: &Value) -> Result<ToolOutcome, String> {
    let parsed: InsertBlockArgs =
        serde_json::from_value(args.clone()).map_err(invalid_args)?;
    reject_if_local(ctx, &parsed.doc_id)?;
    check_prose_size(&parsed.content)?;
    let fields = resolve_field_values(ctx, &parsed.doc_id);
    let html = content_to_html(&parsed.content, parsed.format.as_deref(), &fields)?;
    // JP-328: same structural gate as set_prose, so the author sees what healed.
    let mut fixes = crate::sync::validate_prose_html(&html);
    let side = match parsed.side.as_deref() {
        None | Some("after") => crate::sync::InsertSide::After,
        Some("before") => crate::sync::InsertSide::Before,
        Some(other) => return Err(format!("ERR_INVALID_ARGS: Invalid side {other:?}: expected \"before\" or \"after\"")),
    };
    let target = target_spec(&parsed.id, &parsed.anchor, "anchor")?;
    let before = current_prose_html(ctx, &parsed.doc_id, &parsed.page_id);
    let ids = write_insert_block_live_or_json(ctx, &parsed.doc_id, &parsed.page_id, target, side, &html, &before)?;
    stamp_agent_prose(ctx, &parsed.doc_id, &parsed.page_id, &before, None);
    // DSK-67: name each fix's block by the id the insert gave it.
    crate::sync::name_fix_blocks(&mut fixes, &html, &ids);

    let mut result = json!({"pageId": parsed.page_id, "ok": true});
    if !fixes.is_empty() {
        result["fixes"] = serde_json::to_value(&fixes).unwrap_or(Value::Null);
    }
    Ok(ToolOutcome {
        result,
        changed_doc_id: Some(parsed.doc_id),
        change_detail: None,
    })
}

#[derive(Deserialize)]
struct DeleteBlockArgs {
    #[serde(rename = "docId")]
    doc_id: DocId,
    #[serde(rename = "pageId")]
    page_id: String,
    /// The current text of the block to delete (matches exactly one leaf).
    anchor: Option<String>,
    /// JP-432 Pillar C: the block's durable id; with `anchor`, both must agree.
    id: Option<String>,
    /// DSK-335: delete the nearest list item holding the block, nested items
    /// included, even from a line inside a quote or table within it. No effect
    /// outside a list.
    #[serde(rename = "wholeItem", default)]
    whole_item: bool,
}

/// JP-435 (Pillar B): structural delete. Resolves `anchor` to a leaf, walks up to
/// its structural unit, and removes it — a paragraph, a heading, a bullet's only
/// line with the bullet — pruning an emptied list and keeping the page non-empty.
/// Inside an item that holds more, only the anchored line goes, unless
/// `wholeItem` asks for the item (DSK-335; `delete_block_in_fragment`).
fn delete_block(ctx: &ToolContext, args: &Value) -> Result<ToolOutcome, String> {
    let parsed: DeleteBlockArgs =
        serde_json::from_value(args.clone()).map_err(invalid_args)?;
    reject_if_local(ctx, &parsed.doc_id)?;
    let target = target_spec(&parsed.id, &parsed.anchor, "anchor")?;
    let before = current_prose_html(ctx, &parsed.doc_id, &parsed.page_id);
    write_delete_block_live_or_json(ctx, &parsed.doc_id, &parsed.page_id, target, parsed.whole_item)?;
    stamp_agent_prose(ctx, &parsed.doc_id, &parsed.page_id, &before, None);
    Ok(ToolOutcome {
        result: json!({"pageId": parsed.page_id, "ok": true}),
        changed_doc_id: Some(parsed.doc_id),
        change_detail: None,
    })
}

#[derive(Deserialize)]
struct MoveBlockArgs {
    #[serde(rename = "docId")]
    doc_id: DocId,
    #[serde(rename = "pageId")]
    page_id: String,
    /// The current text of the block to move (matches exactly one leaf).
    anchor: Option<String>,
    /// JP-432 Pillar C: the moved block's durable id; with `anchor`, both must agree.
    id: Option<String>,
    /// The current text of the block to move next to.
    #[serde(rename = "targetAnchor")]
    target_anchor: Option<String>,
    /// JP-432 Pillar C: the destination block's durable id.
    #[serde(rename = "targetId")]
    target_id: Option<String>,
    /// "before" | "after" — which side of the target. Default "after".
    side: Option<String>,
}

/// JP-435 (Pillar B): structural move. Relocates the anchored block to before /
/// after the target block (same-context reorder; cross-context lift/sink refused).
fn move_block(ctx: &ToolContext, args: &Value) -> Result<ToolOutcome, String> {
    let parsed: MoveBlockArgs =
        serde_json::from_value(args.clone()).map_err(invalid_args)?;
    reject_if_local(ctx, &parsed.doc_id)?;
    let side = match parsed.side.as_deref() {
        None | Some("after") => crate::sync::InsertSide::After,
        Some("before") => crate::sync::InsertSide::Before,
        Some(other) => return Err(format!("ERR_INVALID_ARGS: Invalid side {other:?}: expected \"before\" or \"after\"")),
    };
    let source = target_spec(&parsed.id, &parsed.anchor, "anchor")?;
    let dest = target_spec(&parsed.target_id, &parsed.target_anchor, "targetAnchor")?;
    let before = current_prose_html(ctx, &parsed.doc_id, &parsed.page_id);
    // What the move lifts, resolved as the move resolves it: the stamp marks
    // exactly that (DSK-14), where a guess could pick a swapped neighbour.
    let moved = crate::sync::moved_unit_html(&before, source)
        .map(|html| crate::sync::agent_prose::leaf_ids(&html))
        .ok();
    write_move_block_live_or_json(ctx, &parsed.doc_id, &parsed.page_id, source, dest, side)?;
    stamp_agent_prose(ctx, &parsed.doc_id, &parsed.page_id, &before, moved.as_ref());
    Ok(ToolOutcome {
        result: json!({"pageId": parsed.page_id, "ok": true}),
        changed_doc_id: Some(parsed.doc_id),
        change_detail: None,
    })
}

#[derive(Deserialize)]
struct RenameProsePageArgs {
    #[serde(rename = "docId")]
    doc_id: DocId,
    #[serde(rename = "pageId")]
    page_id: String,
    name: String,
}

fn rename_prose_page(ctx: &ToolContext, args: &Value) -> Result<ToolOutcome, String> {
    let parsed: RenameProsePageArgs =
        serde_json::from_value(args.clone()).map_err(invalid_args)?;
    reject_if_local(ctx, &parsed.doc_id)?;
    let name = parsed.name.trim().to_string();
    if name.is_empty() {
        return Err("ERR_INVALID_ARGS: Page name must not be empty".into());
    }

    mutate_with_retry(ctx, &parsed.doc_id, |doc| {
        let now = now_ms();
        let rtp = rich_text_pages_mut(doc)?;
        let page = rtp
            .get_mut("pages")
            .and_then(|v| v.as_object_mut())
            .and_then(|pages| pages.get_mut(&parsed.page_id))
            .and_then(|p| p.as_object_mut())
            .ok_or_else(|| format!("ERR_PAGE_NOT_FOUND: Prose page '{}' not found", parsed.page_id))?;
        page.insert("name".into(), json!(name.clone()));
        page.insert("modifiedAt".into(), json!(now));
        stamp_doc_modified(doc, now);
        Ok(())
    })?;

    // JP-339: push the rename to connected clients live (no reload).
    broadcast_prose_page_meta(ctx, &parsed.doc_id, &parsed.page_id);

    Ok(ToolOutcome {
        result: json!({"pageId": parsed.page_id, "name": name}),
        changed_doc_id: Some(parsed.doc_id),
        change_detail: None,
    })
}

// ---------------------------------------------------------------------------
// Canvas-page tools (JP-320). The canvas page LIST (`pages` map + `pageOrder`)
// is JSON-only — only the active page's shapes live in the authoritative Y.Doc
// — so these mirror the prose page-list ops (`add_prose_page` /
// `rename_prose_page`): write the JSON store under optimistic concurrency and
// nudge a reload via `changed_doc_id`.
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
struct AddCanvasPageArgs {
    #[serde(rename = "docId")]
    doc_id: DocId,
    name: Option<String>,
}

fn add_canvas_page(ctx: &ToolContext, args: &Value) -> Result<ToolOutcome, String> {
    let parsed: AddCanvasPageArgs =
        serde_json::from_value(args.clone()).map_err(invalid_args)?;
    reject_if_local(ctx, &parsed.doc_id)?;

    let id = mutate_with_retry(ctx, &parsed.doc_id, |doc| {
        let now = now_ms();
        let page_id = format!("page-{}", nanoid::nanoid!(12));
        let existing = page_names(doc.get("pages"));
        let name = parsed
            .name
            .clone()
            .map(|n| n.trim().to_string())
            .filter(|n| !n.is_empty())
            .unwrap_or_else(|| {
                next_default_page_name(CANVAS_PAGE_BASE, existing.iter().map(String::as_str))
            });

        let obj = doc.as_object_mut().ok_or("ERR_CORRUPT_DOCUMENT: Document is not an object")?;
        obj.entry("pages")
            .or_insert_with(|| json!({}))
            .as_object_mut()
            .ok_or("ERR_CORRUPT_DOCUMENT: Document 'pages' is not an object")?
            .insert(
                page_id.clone(),
                json!({
                    "id": page_id,
                    "name": name,
                    "shapes": {},
                    "shapeOrder": [],
                    "createdAt": now,
                    "modifiedAt": now,
                }),
            );
        obj.entry("pageOrder")
            .or_insert_with(|| json!([]))
            .as_array_mut()
            .ok_or("ERR_CORRUPT_DOCUMENT: Document 'pageOrder' is not an array")?
            .push(json!(page_id.clone()));

        stamp_doc_modified(doc, now);
        Ok(page_id)
    })?;

    // JP-339: push the new tab into the live `canvasPages` list so connected
    // clients see it without reload.
    broadcast_canvas_page_meta(ctx, &parsed.doc_id, &id);

    Ok(ToolOutcome {
        result: json!({"id": id}),
        changed_doc_id: Some(parsed.doc_id),
        change_detail: None,
    })
}

#[derive(Deserialize)]
struct RenameCanvasPageArgs {
    #[serde(rename = "docId")]
    doc_id: DocId,
    #[serde(rename = "pageId")]
    page_id: String,
    name: String,
}

fn rename_canvas_page(ctx: &ToolContext, args: &Value) -> Result<ToolOutcome, String> {
    let parsed: RenameCanvasPageArgs =
        serde_json::from_value(args.clone()).map_err(invalid_args)?;
    reject_if_local(ctx, &parsed.doc_id)?;
    let name = parsed.name.trim().to_string();
    if name.is_empty() {
        return Err("ERR_INVALID_ARGS: Page name must not be empty".into());
    }

    mutate_with_retry(ctx, &parsed.doc_id, |doc| {
        let now = now_ms();
        let page = doc
            .get_mut("pages")
            .and_then(|v| v.as_object_mut())
            .and_then(|pages| pages.get_mut(&parsed.page_id))
            .and_then(|p| p.as_object_mut())
            .ok_or_else(|| format!("ERR_PAGE_NOT_FOUND: Canvas page '{}' not found", parsed.page_id))?;
        page.insert("name".into(), json!(name.clone()));
        page.insert("modifiedAt".into(), json!(now));
        stamp_doc_modified(doc, now);
        Ok(())
    })?;

    // JP-339: push the rename to connected clients live (no reload).
    broadcast_canvas_page_meta(ctx, &parsed.doc_id, &parsed.page_id);

    Ok(ToolOutcome {
        result: json!({"pageId": parsed.page_id, "name": name}),
        changed_doc_id: Some(parsed.doc_id),
        change_detail: None,
    })
}

#[derive(Deserialize)]
struct ReorderCanvasPagesArgs {
    #[serde(rename = "docId")]
    doc_id: DocId,
    order: Vec<String>,
}

fn reorder_canvas_page(ctx: &ToolContext, args: &Value) -> Result<ToolOutcome, String> {
    let parsed: ReorderCanvasPagesArgs =
        serde_json::from_value(args.clone()).map_err(invalid_args)?;
    reject_if_local(ctx, &parsed.doc_id)?;

    // Persist the new order to JSON under optimistic concurrency. Canvas pages
    // carry no numeric `order` field — the `pageOrder` array IS the order, so
    // there's nothing to renumber (unlike prose pages).
    mutate_with_retry(ctx, &parsed.doc_id, |doc| {
        let current: Vec<String> = doc
            .get("pageOrder")
            .and_then(|v| v.as_array())
            .map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect())
            .unwrap_or_default();
        validate_order(&current, &parsed.order, "canvas page")?;
        doc.as_object_mut()
            .ok_or("ERR_CORRUPT_DOCUMENT: Document is not an object")?
            .insert("pageOrder".into(), json!(parsed.order));
        stamp_doc_modified(doc, now_ms());
        Ok(())
    })?;

    // JP-339: push the new tab order to connected clients live (no reload).
    if let Some(handle) = resident_handle(ctx, &parsed.doc_id) {
        let framed = handle.set_canvas_page_order(&parsed.order);
        ctx.broadcast_update(&parsed.doc_id, framed);
    }

    Ok(ToolOutcome {
        result: json!({"order": parsed.order, "ok": true}),
        changed_doc_id: Some(parsed.doc_id),
        change_detail: None,
    })
}

#[derive(Deserialize)]
struct DeleteCanvasPageArgs {
    #[serde(rename = "docId")]
    doc_id: DocId,
    #[serde(rename = "pageId")]
    page_id: String,
}

fn delete_canvas_page(ctx: &ToolContext, args: &Value) -> Result<ToolOutcome, String> {
    let parsed: DeleteCanvasPageArgs =
        serde_json::from_value(args.clone()).map_err(invalid_args)?;
    reject_if_local(ctx, &parsed.doc_id)?;

    mutate_with_retry(ctx, &parsed.doc_id, |doc| {
        let obj = doc.as_object_mut().ok_or("ERR_CORRUPT_DOCUMENT: Document is not an object")?;
        let exists = obj
            .get("pages")
            .and_then(|v| v.as_object())
            .is_some_and(|p| p.contains_key(&parsed.page_id));
        if !exists {
            return Err(format!("ERR_PAGE_NOT_FOUND: Canvas page '{}' not found", parsed.page_id));
        }
        let order_len = obj.get("pageOrder").and_then(|v| v.as_array()).map_or(0, Vec::len);
        if order_len <= 1 {
            return Err("ERR_LAST_PAGE: Cannot delete the last canvas page; a document keeps at least one".into());
        }
        if let Some(pages) = obj.get_mut("pages").and_then(|v| v.as_object_mut()) {
            pages.remove(&parsed.page_id);
        }
        if let Some(order) = obj.get_mut("pageOrder").and_then(|v| v.as_array_mut()) {
            order.retain(|v| v.as_str() != Some(parsed.page_id.as_str()));
        }
        // Repoint the top-level activePageId if it was the deleted page.
        if obj.get("activePageId").and_then(|v| v.as_str()) == Some(parsed.page_id.as_str()) {
            let next = obj
                .get("pageOrder")
                .and_then(|v| v.as_array())
                .and_then(|a| a.first())
                .and_then(|v| v.as_str())
                .map(String::from);
            if let Some(next) = next {
                obj.insert("activePageId".into(), json!(next));
            }
        }
        stamp_doc_modified(doc, now_ms());
        Ok(())
    })?;

    if let Some(handle) = resident_handle(ctx, &parsed.doc_id) {
        if handle.page_id() == Some(parsed.page_id.as_str()) {
            // Deleting the hydrated ACTIVE page: evict so a rejoining client
            // re-hydrates from the new `activePageId`. We must evict (not just
            // clear) because `snapshot_doc`'s divergence guard skips persistence
            // once the stored `activePageId` no longer matches this handle's
            // hydrated page — so the handle can no longer durably flatten. The
            // JSON delete above is persisted; the re-hydrate rebuilds every
            // page's surface + `canvasPages` without the deleted page (JP-340).
            ctx.registry.evict(&ctx.workspace_id, &parsed.doc_id);
        } else {
            // Resident on a DIFFERENT page (JP-340): clear the deleted page's own
            // shape surface AND remove its tab from the live `canvasPages` list,
            // broadcasting both so the tab and its shapes vanish without a reload.
            let framed = handle.clear_shapes(&parsed.page_id);
            ctx.broadcast_update(&parsed.doc_id, framed);
            let framed = handle.remove_canvas_page(&parsed.page_id);
            ctx.broadcast_update(&parsed.doc_id, framed);
        }
    }

    Ok(ToolOutcome {
        result: json!({"deleted": parsed.page_id}),
        changed_doc_id: Some(parsed.doc_id),
        change_detail: None,
    })
}

/// Stamp the document's top-level `modifiedAt` (prose edits don't belong to
/// a canvas page, so `stamp_modified`'s page arm doesn't apply).
fn stamp_doc_modified(doc: &mut Value, now: u64) {
    if let Some(o) = doc.as_object_mut() {
        o.insert("modifiedAt".into(), json!(now));
    }
}

/// Read a prose page's HTML content. Errors if the page doesn't exist;
/// returns "" for an existing page with no content yet.
fn read_prose_content(doc: &Value, page_id: &str) -> Result<String, String> {
    let page = doc
        .get("richTextPages")
        .and_then(|r| r.get("pages"))
        .and_then(|p| p.get(page_id))
        .ok_or_else(|| format!("ERR_PAGE_NOT_FOUND: Prose page '{}' not found", page_id))?;
    Ok(page.get("content").and_then(|c| c.as_str()).unwrap_or("").to_string())
}

/// Write a prose page's content + bump its `modifiedAt`. Mirrors the lookup
/// in `set_prose`; used by the structural tools.
fn write_prose_content(doc: &mut Value, page_id: &str, html: String, now: u64) -> Result<(), String> {
    let rtp = rich_text_pages_mut(doc)?;
    let page = rtp
        .get_mut("pages")
        .and_then(|v| v.as_object_mut())
        .and_then(|pages| pages.get_mut(page_id))
        .and_then(|p| p.as_object_mut())
        .ok_or_else(|| format!("ERR_PAGE_NOT_FOUND: Prose page '{}' not found", page_id))?;
    page.insert("content".into(), json!(html));
    page.insert("modifiedAt".into(), json!(now));
    stamp_doc_modified(doc, now);
    Ok(())
}

/// Effective prose for one page (JP-201): the live Y.Doc fragment when the doc
/// is resident and the page has live content, else the JSON projection. Errors
/// (page not found) only when neither source has it.
fn resolve_prose_content(
    ctx: &ToolContext,
    doc_id: &DocId,
    doc: &Value,
    page_id: &str,
) -> Result<String, String> {
    if let Some(handle) = resident_handle(ctx, doc_id) {
        if let Some(html) = handle.prose_html(page_id) {
            return Ok(html);
        }
    }
    read_prose_content(doc, page_id)
}

/// Effective prose pages (JP-201): the JSON `richTextPages` list with each
/// page's `content` overlaid from the live Y.Doc when the doc is resident.
/// Content is authoritative from the live fragment; `name`/`order` come from
/// JSON (that page metadata isn't CRDT-synced). A live-only page (fragment with
/// no JSON entry) is appended with a default name. `(id, name, order, content)`
/// in JSON `pageOrder` order, live-only pages after.
fn resolve_prose_pages(
    ctx: &ToolContext,
    doc_id: &DocId,
    doc: &Value,
) -> Vec<(String, Value, Value, String)> {
    let empty = json!({});
    let rtp = doc.get("richTextPages");
    let pages_obj = rtp.and_then(|r| r.get("pages")).unwrap_or(&empty);
    let order: Vec<String> = rtp
        .and_then(|r| r.get("pageOrder"))
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect())
        .unwrap_or_default();

    let mut pages: Vec<(String, Value, Value, String)> = order
        .iter()
        .filter_map(|id| {
            let page = pages_obj.get(id)?;
            Some((
                id.clone(),
                page.get("name").cloned().unwrap_or(json!("")),
                page.get("order").cloned().unwrap_or(json!(0)),
                page.get("content").and_then(|c| c.as_str()).unwrap_or("").to_string(),
            ))
        })
        .collect();

    if let Some(handle) = resident_handle(ctx, doc_id) {
        for (id, html) in handle.prose_pages() {
            match pages.iter_mut().find(|e| e.0 == id) {
                Some(entry) => entry.3 = html,
                None => {
                    let order_idx = pages.len() as i64;
                    pages.push((id, json!("Untitled"), json!(order_idx), html));
                }
            }
        }
    }
    pages
}

/// Summarise an outline's sections as `[{index, level, title, id}]` — `id` is
/// the heading's durable block id (JP-432 Pillar C), `null` when absent.
fn outline_summary(outline: &Outline) -> Vec<Value> {
    outline
        .sections
        .iter()
        .enumerate()
        .map(|(i, s)| json!({"index": i, "level": s.level, "title": s.title, "id": s.id}))
        .collect()
}

#[derive(Deserialize)]
struct GetOutlineArgs {
    #[serde(rename = "docId")]
    doc_id: DocId,
    #[serde(rename = "pageId")]
    page_id: String,
}

fn get_outline(ctx: &ToolContext, args: &Value) -> Result<ToolOutcome, String> {
    let parsed: GetOutlineArgs =
        serde_json::from_value(args.clone()).map_err(invalid_args)?;
    let (doc, source) = fetch_doc(ctx, &parsed.doc_id)?;
    let content = resolve_prose_content(ctx, &parsed.doc_id, &doc, &parsed.page_id)?;
    let outline = Outline::parse(&content);
    Ok(ToolOutcome {
        result: json!({
            "outline": outline_summary(&outline),
            "revision": crate::sync::prose_revision(&content),
            "source": source.wire(),
        }),
        changed_doc_id: None,
        change_detail: None,
    })
}

#[derive(Deserialize)]
struct InsertSectionArgs {
    #[serde(rename = "docId")]
    doc_id: DocId,
    #[serde(rename = "pageId")]
    page_id: String,
    level: i64,
    title: String,
    body: Option<String>,
    format: Option<String>,
    position: Option<String>,
    /// JP-513: insert after the section whose heading has this durable id.
    #[serde(rename = "afterId")]
    after_id: Option<String>,
    #[serde(rename = "afterIndex")]
    after_index: Option<usize>,
    /// JP-513: refuse the write unless the page is still at this revision.
    #[serde(rename = "expectedRevision")]
    expected_revision: Option<String>,
}

fn insert_section(ctx: &ToolContext, args: &Value) -> Result<ToolOutcome, String> {
    let parsed: InsertSectionArgs =
        serde_json::from_value(args.clone()).map_err(invalid_args)?;
    reject_if_local(ctx, &parsed.doc_id)?;

    let level = clamp_level(parsed.level);
    // JP-312 talk-back: report when the requested heading level was clamped.
    let mut fixes = Vec::new();
    if i64::from(level) != parsed.level {
        fixes.push(ShapeFix {
            field: "level".into(),
            action: FixAction::Clamped,
            reason: format!(
                "heading level {} clamped to {} (valid range 1–6)",
                parsed.level, level
            ),
        });
    }
    let title = parsed.title.trim().to_string();
    let inner_html = escape_html(&title);
    // Render the body once, up front, so a bad format fails before any write.
    let fields = resolve_field_values(ctx, &parsed.doc_id);
    // DSK-337: the body is spliced between headings as HTML, so it is
    // serialized again from its blocks (an unclosed `<ul><li>` would take in
    // the sections after it), and a list item in it that doesn't start with a
    // line of text gets an empty one. Repair paths count from the body.
    let (body_html, mut item_fixes) = match &parsed.body {
        Some(b) => {
            check_prose_size(b)?;
            crate::sync::normalize_section_body(&content_to_html(
                b,
                parsed.format.as_deref(),
                &fields,
            )?)
        }
        None => (String::new(), Vec::new()),
    };
    for fix in &mut item_fixes {
        fix.path = format!("body/{}", fix.path);
    }

    // Read the current page content (live if resident, else JSON), apply the
    // insert, then write the whole page back live-or-JSON (JP-238) — conditioned
    // on the revision read, so nothing written in between is lost (JP-513).
    // The page as the edit read it, for the stamp (DSK-14).
    let mut before = String::new();
    let (revision, (summary, pos)) = modify_prose_page(
        ctx,
        &parsed.doc_id,
        &parsed.page_id,
        parsed.expected_revision.as_deref(),
        |current| {
            before = current.to_string();
            let mut outline = Outline::parse(current);
            let len = outline.sections.len();
            let pos = if parsed.after_id.is_some() {
                let after = resolve_heading(
                    &outline,
                    parsed.after_id.as_deref(),
                    parsed.after_index,
                    "afterId",
                    "afterIndex",
                )?;
                after + 1
            } else {
                match parsed.after_index {
                    Some(ai) => (ai + 1).min(len),
                    None => match parsed.position.as_deref() {
                        Some("start") => 0,
                        _ => len,
                    },
                }
            };
            // The new heading's durable id arrives via the whole-page fill below
            // (it also back-fills any legacy id-less heading on the page).
            outline.sections.insert(
                pos,
                Section {
                    level,
                    attrs_html: String::new(),
                    id: None,
                    inner_html: inner_html.clone(),
                    title: title.clone(),
                    body_html: body_html.clone(),
                },
            );
            let new_html =
                fill_ids_for_page_write(ctx, &parsed.doc_id, &parsed.page_id, &outline.to_html(), current);
            // Summarise AFTER the fill, so the new heading's id reaches the caller.
            let summary = outline_summary(&Outline::parse(&new_html));
            Ok((new_html, (summary, pos)))
        },
    )?;
    stamp_agent_prose(ctx, &parsed.doc_id, &parsed.page_id, &before, None);

    let section = summary[pos].clone();
    let mut result = json!({
        "pageId": parsed.page_id,
        "ok": true,
        "section": section,
        "outline": summary,
        "revision": revision,
    });
    // The level clamp, then each list item the body's repair gave a line.
    let all_fixes: Vec<Value> = fixes
        .iter()
        .map(|fix| serde_json::to_value(fix).unwrap_or(Value::Null))
        .chain(
            item_fixes
                .iter()
                .map(|fix| serde_json::to_value(fix).unwrap_or(Value::Null)),
        )
        .collect();
    if !all_fixes.is_empty() {
        result["fixes"] = Value::Array(all_fixes);
    }
    Ok(ToolOutcome {
        result,
        changed_doc_id: Some(parsed.doc_id),
        change_detail: None,
    })
}

#[derive(Deserialize)]
struct RestructureOutlineArgs {
    #[serde(rename = "docId")]
    doc_id: DocId,
    #[serde(rename = "pageId")]
    page_id: String,
    op: String,
    /// JP-513: the heading's durable block id; with `index`, both must agree.
    id: Option<String>,
    index: Option<usize>,
    /// JP-513: for "move", the heading whose current position the section
    /// moves to; with `toIndex`, both must agree.
    #[serde(rename = "toId")]
    to_id: Option<String>,
    #[serde(rename = "toIndex")]
    to_index: Option<usize>,
    /// JP-513: refuse the write unless the page is still at this revision.
    #[serde(rename = "expectedRevision")]
    expected_revision: Option<String>,
}

fn restructure_outline(ctx: &ToolContext, args: &Value) -> Result<ToolOutcome, String> {
    let parsed: RestructureOutlineArgs =
        serde_json::from_value(args.clone()).map_err(invalid_args)?;
    reject_if_local(ctx, &parsed.doc_id)?;

    if !matches!(parsed.op.as_str(), "promote" | "demote" | "move") {
        return Err(format!(
            "ERR_INVALID_ARGS: Unknown op '{}'; expected 'promote', 'demote', or 'move'",
            parsed.op
        ));
    }

    // Read current content (live if resident, else JSON), apply the op, then
    // write the whole page back live-or-JSON (JP-238) — conditioned on the
    // revision read, so nothing written in between is lost (JP-513).
    let mut fixes = Vec::new();
    // The page as the edit read it, for the stamp (DSK-14).
    let mut before = String::new();
    // The section a move moved, for the stamp: a promote or demote moves nothing.
    let mut moved_html = String::new();
    let (revision, (summary, affected)) = modify_prose_page(
        ctx,
        &parsed.doc_id,
        &parsed.page_id,
        parsed.expected_revision.as_deref(),
        |current| {
            before = current.to_string();
            moved_html.clear();
            fixes.clear();
            let mut outline = Outline::parse(current);
            let index =
                resolve_heading(&outline, parsed.id.as_deref(), parsed.index, "id", "index")?;
            let affected = match parsed.op.as_str() {
                "promote" | "demote" => {
                    let lvl = outline.sections[index].level as i64;
                    let step = if parsed.op == "promote" { -1 } else { 1 };
                    let new = clamp_level(lvl + step);
                    if i64::from(new) == lvl {
                        fixes.push(boundary_noop_fix(parsed.op.as_str(), lvl));
                    }
                    outline.sections[index].level = new;
                    index
                }
                _ => {
                    // "move": the section ends up at the position the destination
                    // heading holds now (the toIndex meaning, addressed by id).
                    let to = if parsed.to_id.is_some() {
                        resolve_heading(
                            &outline,
                            parsed.to_id.as_deref(),
                            parsed.to_index,
                            "toId",
                            "toIndex",
                        )?
                    } else {
                        parsed
                            .to_index
                            .ok_or("ERR_INVALID_ARGS: op 'move' requires 'toId' or 'toIndex'")?
                            .min(outline.sections.len() - 1)
                    };
                    let section = outline.sections.remove(index);
                    moved_html = section.to_html();
                    outline.sections.insert(to, section);
                    to
                }
            };
            let new_html =
                fill_ids_for_page_write(ctx, &parsed.doc_id, &parsed.page_id, &outline.to_html(), current);
            // Summarise AFTER the fill, so back-filled heading ids reach the caller.
            let summary = outline_summary(&Outline::parse(&new_html));
            Ok((new_html, (summary, affected)))
        },
    )?;
    let moved = crate::sync::agent_prose::leaf_ids(&moved_html);
    stamp_agent_prose(ctx, &parsed.doc_id, &parsed.page_id, &before, Some(&moved));

    let section = summary[affected].clone();
    let mut result = json!({
        "pageId": parsed.page_id,
        "section": section,
        "outline": summary,
        "revision": revision,
    });
    attach_fixes(&mut result, &fixes);
    Ok(ToolOutcome {
        result,
        changed_doc_id: Some(parsed.doc_id),
        change_detail: None,
    })
}

// ---- JP-432 Pillar D: table verbs ---------------------------------------------

#[derive(Deserialize)]
struct GetTableArgs {
    #[serde(rename = "docId")]
    doc_id: DocId,
    #[serde(rename = "pageId")]
    page_id: String,
    /// Table selector (see [`table_sel`]): index, or a leaf inside the table.
    #[serde(rename = "tableIndex")]
    table_index: Option<usize>,
    anchor: Option<String>,
    id: Option<String>,
}

#[derive(Deserialize)]
struct EditTableArgs {
    #[serde(rename = "docId")]
    doc_id: DocId,
    #[serde(rename = "pageId")]
    page_id: String,
    #[serde(rename = "tableIndex")]
    table_index: Option<usize>,
    anchor: Option<String>,
    id: Option<String>,
    op: String,
    row: Option<usize>,
    col: Option<usize>,
    side: Option<String>,
    from: Option<usize>,
    to: Option<usize>,
    #[serde(rename = "fromRow")]
    from_row: Option<usize>,
    #[serde(rename = "fromCol")]
    from_col: Option<usize>,
    #[serde(rename = "toRow")]
    to_row: Option<usize>,
    #[serde(rename = "toCol")]
    to_col: Option<usize>,
    #[serde(rename = "backgroundColor")]
    background_color: Option<String>,
    align: Option<String>,
    scope: Option<String>,
    width: Option<u32>,
    /// JP-513: refuse the write unless the page is still at this revision.
    #[serde(rename = "expectedRevision")]
    expected_revision: Option<String>,
}

/// The table selector shared by `get_table`/`edit_table`: an explicit index,
/// or the table CONTAINING the anchored/id'd leaf (the same addressing every
/// other prose verb uses), or — with neither — the page's sole table.
fn table_sel<'a>(
    table_index: Option<usize>,
    id: &'a Option<String>,
    anchor: &'a Option<String>,
) -> Result<crate::sync::TableSel<'a>, String> {
    match (table_index, id.is_some() || anchor.is_some()) {
        (Some(_), true) => {
            Err("ERR_INVALID_ARGS: Pass either tableIndex or an anchor/id inside the table, not both".to_string())
        }
        (Some(i), false) => Ok(crate::sync::TableSel::Index(i)),
        (None, true) => Ok(crate::sync::TableSel::Target(crate::sync::TargetSpec::new(
            id.as_deref(),
            anchor.as_deref(),
        ))),
        (None, false) => Ok(crate::sync::TableSel::Sole),
    }
}

fn parse_table_side(side: &Option<String>) -> Result<crate::sync::TableSide, String> {
    match side.as_deref() {
        None | Some("after") => Ok(crate::sync::TableSide::After),
        Some("before") => Ok(crate::sync::TableSide::Before),
        Some(other) => Err(format!("ERR_INVALID_ARGS: Unknown side '{}'; expected 'before' or 'after'", other)),
    }
}

/// Translate the flat `edit_table` args into a [`crate::sync::TableOp`],
/// naming the missing parameter when an op's requirement isn't met.
fn parse_table_op(args: &EditTableArgs) -> Result<crate::sync::TableOp, String> {
    use crate::sync::TableOp;
    let need = |v: Option<usize>, name: &str| {
        v.ok_or_else(|| format!("ERR_INVALID_ARGS: op '{}' requires '{}'", args.op, name))
    };
    match args.op.as_str() {
        "addRow" => Ok(TableOp::AddRow {
            row: need(args.row, "row")?,
            side: parse_table_side(&args.side)?,
        }),
        "addColumn" => Ok(TableOp::AddColumn {
            col: need(args.col, "col")?,
            side: parse_table_side(&args.side)?,
        }),
        "deleteRow" => Ok(TableOp::DeleteRow { row: need(args.row, "row")? }),
        "deleteColumn" => Ok(TableOp::DeleteColumn { col: need(args.col, "col")? }),
        "mergeCells" => Ok(TableOp::MergeCells {
            from: (need(args.from_row, "fromRow")?, need(args.from_col, "fromCol")?),
            to: (need(args.to_row, "toRow")?, need(args.to_col, "toCol")?),
        }),
        "splitCell" => Ok(TableOp::SplitCell {
            at: (need(args.row, "row")?, need(args.col, "col")?),
        }),
        "setCellAttrs" => {
            if args.background_color.is_none() && args.align.is_none() && args.scope.is_none() {
                return Err(
                    "ERR_INVALID_ARGS: op 'setCellAttrs' requires at least one of 'backgroundColor', 'align', 'scope'"
                        .to_string(),
                );
            }
            Ok(TableOp::SetCellAttrs {
                at: (need(args.row, "row")?, need(args.col, "col")?),
                background_color: args.background_color.clone(),
                align: args.align.clone(),
                scope: args.scope.clone(),
            })
        }
        "moveRow" => Ok(TableOp::MoveRow {
            from: need(args.from, "from")?,
            to: need(args.to, "to")?,
        }),
        "moveColumn" => Ok(TableOp::MoveColumn {
            from: need(args.from, "from")?,
            to: need(args.to, "to")?,
        }),
        "toggleHeaderRow" => Ok(TableOp::ToggleHeaderRow),
        "toggleHeaderColumn" => Ok(TableOp::ToggleHeaderColumn),
        "setColumnWidth" => Ok(TableOp::SetColumnWidth {
            col: need(args.col, "col")?,
            width: args.width.filter(|w| *w > 0),
        }),
        other => Err(format!(
            "ERR_INVALID_ARGS: Unknown op '{}'; expected addRow, addColumn, deleteRow, deleteColumn, mergeCells, splitCell, setCellAttrs, moveRow, moveColumn, toggleHeaderRow, toggleHeaderColumn, or setColumnWidth",
            other
        )),
    }
}

/// Read a table as its resolved span-aware grid (JP-432 Pillar D) — the
/// coordinate model `edit_table` addresses.
fn get_table(ctx: &ToolContext, args: &Value) -> Result<ToolOutcome, String> {
    let parsed: GetTableArgs =
        serde_json::from_value(args.clone()).map_err(invalid_args)?;
    let (doc_json, _) = fetch_doc(ctx, &parsed.doc_id)?;
    let current = resolve_prose_content(ctx, &parsed.doc_id, &doc_json, &parsed.page_id)?;
    let sel = table_sel(parsed.table_index, &parsed.id, &parsed.anchor)?;
    let grid = crate::sync::table_grid_in_html(&current, &sel)?;
    Ok(ToolOutcome {
        result: json!({
            "pageId": parsed.page_id,
            "table": serde_json::to_value(&grid).map_err(|e| e.to_string())?,
            "revision": crate::sync::prose_revision(&current),
        }),
        changed_doc_id: None,
        change_detail: None,
    })
}

/// One structural table operation (JP-432 Pillar D), the
/// `restructure_outline` read-modify-write shape: resolve the page's current
/// HTML, transform the table at PmNode level, fill ids, write the whole page
/// back live-or-JSON. Sanitize fixes surface in the result (a pre-Pillar-D
/// mangled table heals visibly on first touch).
fn edit_table(ctx: &ToolContext, args: &Value) -> Result<ToolOutcome, String> {
    let parsed: EditTableArgs =
        serde_json::from_value(args.clone()).map_err(invalid_args)?;
    reject_if_local(ctx, &parsed.doc_id)?;
    let sel = table_sel(parsed.table_index, &parsed.id, &parsed.anchor)?;

    // Conditioned on the revision read, so nothing written in between is lost
    // (JP-513).
    // The page as the edit read it, for the stamp (DSK-14).
    let mut before = String::new();
    let (revision, (grid, fixes)) = modify_prose_page(
        ctx,
        &parsed.doc_id,
        &parsed.page_id,
        parsed.expected_revision.as_deref(),
        |current| {
            before = current.to_string();
            // The target first (DSK-68): content outside any table is refused
            // as that, not as a missing op parameter.
            let outcome =
                crate::sync::edit_table_in_html_lazy(current, &sel, || parse_table_op(&parsed))?;
            let new_html =
                fill_ids_for_page_write(ctx, &parsed.doc_id, &parsed.page_id, &outcome.html, current);
            // Re-grid AFTER the fill so back-filled cell ids reach the caller (the
            // restructure_outline convention); the index is stable across the fill.
            let grid = crate::sync::table_grid_in_html(
                &new_html,
                &crate::sync::TableSel::Index(outcome.grid.table_index),
            )?;
            Ok((new_html, (grid, outcome.fixes)))
        },
    )?;
    stamp_agent_prose(ctx, &parsed.doc_id, &parsed.page_id, &before, None);

    let mut result = json!({
        "pageId": parsed.page_id,
        "ok": true,
        "table": serde_json::to_value(&grid).map_err(|e| e.to_string())?,
        "revision": revision,
    });
    if !fixes.is_empty() {
        result["fixes"] = serde_json::to_value(&fixes).unwrap_or(Value::Null);
    }
    Ok(ToolOutcome {
        result,
        changed_doc_id: Some(parsed.doc_id),
        change_detail: None,
    })
}

/// JP-312 talk-back: a promote/demote that couldn't move because the heading is
/// already at the 1–6 boundary — surfaced so the agent doesn't assume it shifted.
fn boundary_noop_fix(op: &str, level: i64) -> ShapeFix {
    ShapeFix {
        field: "op".into(),
        action: FixAction::Clamped,
        reason: format!("'{op}' had no effect — heading already at level {level} (range 1–6)"),
    }
}

// ---------------------------------------------------------------------------
// Bulk diagram generation (JP-93 Slice D): turn a node/edge graph into shapes
// + connectors in one call, auto-positioned by the relay.
// ---------------------------------------------------------------------------

/// Caps to keep a single call bounded (rate limiting handles repeated abuse;
/// this guards one pathologically large request).
const MAX_DIAGRAM_NODES: usize = 500;
const MAX_DIAGRAM_EDGES: usize = 1000;

#[derive(Deserialize)]
struct GenNode {
    id: String,
    label: Option<String>,
    kind: Option<String>,
}

#[derive(Deserialize)]
struct GenEdge {
    from: String,
    to: String,
    label: Option<String>,
}

#[derive(Deserialize)]
struct GenerateDiagramArgs {
    #[serde(rename = "docId")]
    doc_id: DocId,
    #[serde(rename = "pageId")]
    page_id: String,
    nodes: Vec<GenNode>,
    #[serde(default)]
    edges: Vec<GenEdge>,
    layout: Option<String>,
    routing: Option<String>,
    /// Makes the call safe to retry (DSK-69): the shapes' ids derive from it,
    /// so a repeat is refused instead of drawing a second copy.
    key: Option<String>,
}

/// A `generate_diagram` key: 1 to 64 letters, digits, `_`, `-` or `.`.
fn valid_diagram_key(key: &str) -> bool {
    !key.is_empty() && key.len() <= 64 && key.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
}

fn generate_diagram(ctx: &ToolContext, args: &Value) -> Result<ToolOutcome, String> {
    let parsed: GenerateDiagramArgs =
        serde_json::from_value(args.clone()).map_err(invalid_args)?;
    reject_if_local(ctx, &parsed.doc_id)?;

    if parsed.nodes.is_empty() {
        return Err("ERR_INVALID_ARGS: 'nodes' must contain at least one node".into());
    }
    if let Some(key) = &parsed.key {
        if !valid_diagram_key(key) {
            return Err(format!(
                "ERR_INVALID_ARGS: 'key' must be 1 to 64 letters, digits, '_', '-' or '.'; got '{key}'"
            ));
        }
    }
    if parsed.nodes.len() > MAX_DIAGRAM_NODES {
        return Err(format!("ERR_DIAGRAM_TOO_LARGE: too many nodes ({}); max {}", parsed.nodes.len(), MAX_DIAGRAM_NODES));
    }
    if parsed.edges.len() > MAX_DIAGRAM_EDGES {
        return Err(format!("ERR_DIAGRAM_TOO_LARGE: too many edges ({}); max {}", parsed.edges.len(), MAX_DIAGRAM_EDGES));
    }

    // Validate node ids are unique + non-empty, and that every edge endpoint
    // names a known node — before we create anything.
    let mut node_ids: Vec<String> = Vec::with_capacity(parsed.nodes.len());
    let mut seen = std::collections::HashSet::new();
    for n in &parsed.nodes {
        let id = n.id.trim();
        if id.is_empty() {
            return Err("ERR_INVALID_ARGS: every node needs a non-empty 'id'".into());
        }
        if !seen.insert(id.to_string()) {
            return Err(format!("ERR_INVALID_ARGS: duplicate node id '{}'", id));
        }
        node_ids.push(id.to_string());
    }
    for (i, e) in parsed.edges.iter().enumerate() {
        if !seen.contains(e.from.trim()) {
            return Err(format!("ERR_INVALID_ARGS: edge[{}] 'from' references unknown node '{}'", i, e.from));
        }
        if !seen.contains(e.to.trim()) {
            return Err(format!("ERR_INVALID_ARGS: edge[{}] 'to' references unknown node '{}'", i, e.to));
        }
    }

    // Mode: explicit wins; otherwise layered when there are edges to lay out.
    let mode = match parsed.layout.as_deref() {
        Some("layered") => LayoutMode::Layered,
        Some("grid") => LayoutMode::Grid,
        Some(other) => return Err(format!("ERR_INVALID_ARGS: Unknown layout '{}'; expected 'layered' or 'grid'", other)),
        None if parsed.edges.is_empty() => LayoutMode::Grid,
        None => LayoutMode::Layered,
    };
    let edge_pairs: Vec<(String, String)> = parsed
        .edges
        .iter()
        .map(|e| (e.from.trim().to_string(), e.to.trim().to_string()))
        .collect();
    let node_specs: Vec<NodeSpec> = node_ids
        .iter()
        .map(|id| NodeSpec {
            id: id.clone(),
            w: NODE_W,
            h: NODE_H,
            // The nodes are written with no style, so they get the default outline.
            stroke_width: crate::mcp::adapter::DEFAULT_STROKE_WIDTH,
        })
        .collect();
    // Routing: orthogonal obstacle-avoiding waypoints by default; "straight"
    // keeps plain anchor-to-anchor connectors (no routed-path fields).
    let orthogonal = match parsed.routing.as_deref() {
        Some("orthogonal") | None => true,
        Some("straight") => false,
        Some(other) => {
            return Err(format!("ERR_INVALID_ARGS: Unknown routing '{}'; expected 'orthogonal' or 'straight'", other))
        }
    };
    let diagram = if orthogonal {
        layout_and_route(&node_specs, &edge_pairs, mode)
    } else {
        layout_diagram(&node_specs, &edge_pairs, mode)
    };

    // Build every shape up front with a pre-assigned id (nodes first, then
    // edges) so the live and cold write paths persist the identical set and the
    // returned id map is stable regardless of which path runs. Connectors carry
    // the node shape ids, which are assigned in this same pass before either
    // path runs. Mirrors `add_shapes` — `generate_diagram` previously wrote the
    // JSON store directly, so on a resident doc its shapes never reached the
    // authoritative Y.Doc and could be clobbered by the live doc on flatten.
    let mut node_map = serde_json::Map::new();
    let mut shapes: Vec<(String, DslShape)> =
        Vec::with_capacity(parsed.nodes.len() + parsed.edges.len());
    for (n, (_, pos)) in parsed.nodes.iter().zip(diagram.nodes.iter()) {
        let kind = match n.kind.as_deref() {
            Some("ellipse") => super::adapter::DslKind::Ellipse,
            _ => super::adapter::DslKind::Rectangle,
        };
        let mut dsl = DslShape {
            library_type: None,
            props: None,
            kind,
            x: pos.x,
            y: pos.y,
            w: Some(NODE_W),
            h: Some(NODE_H),
            text: Some(n.label.clone().unwrap_or_else(|| n.id.clone())),
            style: None,
            id: None,
            icon_id: None,
            icon_display_mode: None,
            icon_size: None,
            start_shape_id: None,
            end_shape_id: None,
            start_anchor: None,
            end_anchor: None,
            start_arrow_style: None,
            end_arrow_style: None,
            routing_mode: None,
            waypoints: None,
            label_position: None,
            x2: None,
            y2: None,
            unknown: serde_json::Map::new(),
        };
        // With a key, the id derives from it and the node's own id, so a repeat
        // call names the same shapes and is refused (DSK-69).
        if let Some(key) = &parsed.key {
            dsl.id = Some(format!("{key}:{}", n.id.trim()));
        }
        let id = shape_id_or_gen(&dsl);
        dsl.id = Some(id.clone());
        node_map.insert(n.id.trim().to_string(), json!(id));
        shapes.push((id, dsl));
    }

    let mut edge_ids = Vec::with_capacity(parsed.edges.len());
    let mut keyed_edges: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    for (e, routed) in parsed.edges.iter().zip(diagram.edges.iter()) {
        let from = node_map.get(e.from.trim()).and_then(|v| v.as_str()).unwrap().to_string();
        let to = node_map.get(e.to.trim()).and_then(|v| v.as_str()).unwrap().to_string();
        let mut dsl = DslShape {
            library_type: None,
            props: None,
            kind: super::adapter::DslKind::Connector,
            x: routed.start.x,
            y: routed.start.y,
            w: None,
            h: None,
            text: e.label.clone(),
            style: None,
            id: None,
            icon_id: None,
            icon_display_mode: None,
            icon_size: None,
            start_shape_id: Some(from),
            end_shape_id: Some(to),
            start_anchor: Some(routed.start_anchor.as_str().to_string()),
            end_anchor: Some(routed.end_anchor.as_str().to_string()),
            start_arrow_style: None,
            end_arrow_style: None,
            routing_mode: orthogonal.then(|| "orthogonal".to_string()),
            waypoints: orthogonal.then(|| {
                routed
                    .waypoints
                    .iter()
                    .map(|p| super::adapter::DslPoint { x: p.x, y: p.y })
                    .collect()
            }),
            label_position: routed.label_position,
            x2: Some(routed.end.x),
            y2: Some(routed.end.y),
            unknown: serde_json::Map::new(),
        };
        if let Some(key) = &parsed.key {
            // `<key>:<from>-><to>`, numbered from the second edge between the same pair.
            let base = format!("{key}:{}->{}", e.from.trim(), e.to.trim());
            let seen = keyed_edges.entry(base.clone()).or_insert(0);
            *seen += 1;
            dsl.id = Some(if *seen == 1 { base } else { format!("{base}#{seen}") });
        }
        let id = shape_id_or_gen(&dsl);
        dsl.id = Some(id.clone());
        edge_ids.push(json!(id));
        shapes.push((id, dsl));
    }

    let result = json!({
        "nodes": node_map,
        "edges": edge_ids,
        "layout": match mode { LayoutMode::Layered => "layered", LayoutMode::Grid => "grid" },
        "routing": if orthogonal { "orthogonal" } else { "straight" },
    });

    write_shape_live_or_json(
        ctx,
        &parsed.doc_id,
        &parsed.page_id,
        |handle, page_id| {
            if parsed.key.is_some() {
                let taken: Vec<&str> =
                    shapes.iter().map(|(id, _)| id.as_str()).filter(|id| handle.has_shape(page_id, id)).collect();
                if !taken.is_empty() {
                    return Err(diagram_exists(&taken));
                }
            }
            // One transaction, single broadcast (atomic) — same as `add_shapes`.
            let items: Vec<(String, Value)> =
                shapes.iter().map(|(id, dsl)| (id.clone(), build_shape_json(dsl, id))).collect();
            refuse_unreadable_blobs(ctx, &parsed.doc_id, || blobs_in_items(&items))?;
            let framed = handle.insert_shapes(page_id, &items)?;
            Ok((framed, result.clone()))
        },
        |doc| {
            if parsed.key.is_some() {
                let existing = doc
                    .get("pages")
                    .and_then(|v| v.get(&parsed.page_id))
                    .and_then(|p| p.get("shapes"))
                    .and_then(|v| v.as_object());
                let taken: Vec<&str> = shapes
                    .iter()
                    .map(|(id, _)| id.as_str())
                    .filter(|id| existing.is_some_and(|m| m.contains_key(*id)))
                    .collect();
                if !taken.is_empty() {
                    return Err(diagram_exists(&taken));
                }
            }
            for (idx, (_, dsl)) in shapes.iter().enumerate() {
                if let Err(e) = append_shape_in_place(doc, &parsed.page_id, dsl) {
                    return Err(at_shape(idx, e));
                }
            }
            stamp_modified(doc, &parsed.page_id);
            Ok(result.clone())
        },
    )
}

#[derive(Deserialize)]
struct AddShapeArgs {
    #[serde(rename = "docId")]
    doc_id: DocId,
    #[serde(rename = "pageId")]
    page_id: String,
    shape: DslShape,
}

/// Reject writes targeting a local-mirror document. Centralised here so
/// every mutating tool enforces the same contract — see AGENTS.md "MCP
/// Integration" for the rationale.
fn reject_if_local(ctx: &ToolContext, doc_id: &DocId) -> Result<(), String> {
    // The `local_enabled` short-circuit looks like it *weakens* the guard when
    // local access is off (e.g. a public mount, JP-235) — it doesn't. The guard
    // exists to stop a write from clobbering a renderer-owned doc that's mirrored
    // read-only. That mirror is only ever populated by a desktop renderer, so on
    // a headless/public pod `ctx.local.contains(...)` is always false and this
    // was already a no-op. With the mirror unreadable, a "local" id simply isn't
    // found in the relay store and the write fails not-found — no local doc is
    // ever read or mutated. Do not "simplify" by dropping the `local_enabled`
    // term: on the loopback listener it's what makes the mirror reachable.
    if ctx.local_enabled
        && ctx.local.contains(&ctx.workspace_id, doc_id.as_str())
        && ctx.relay.get_document(&ctx.workspace_id, doc_id).is_err()
    {
        return Err(
            "ERR_LOCAL_DOCUMENT: This is a local (renderer-owned) document and is read-only via MCP. \
             Promote it to a relay document to enable writes."
                .into(),
        );
    }
    Ok(())
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn lock_warning(doc: &Value) -> Option<String> {
    doc.get("lockedBy")
        .and_then(|v| v.as_str())
        .map(|uid| format!("Document is locked by user '{}' — write may be overwritten.", uid))
}

/// The shape id a DSL shape will use: its caller-supplied id, or a fresh one.
/// The refusal for a keyed `generate_diagram` whose shapes already exist: the
/// call ran before, and nothing is written (DSK-69).
fn diagram_exists(taken: &[&str]) -> String {
    let shown: Vec<&str> = taken.iter().take(5).copied().collect();
    format!(
        "ERR_DIAGRAM_EXISTS: this key's diagram is already on the page ({} of its shapes, e.g. {}); \
         nothing was written. Delete it with docushark_delete_shapes to draw it again, or use a new key.",
        taken.len(),
        shown.join(", ")
    )
}

fn shape_id_or_gen(shape: &DslShape) -> String {
    shape
        .id
        .clone()
        .unwrap_or_else(|| format!("shape-{}", nanoid::nanoid!(10)))
}

/// Stamp a shape with MCP write provenance (JP-35). Durable, additive, and
/// namespaced so it survives flatten → JSON → reload without colliding with
/// shape geometry. Groundwork for agent-change highlighting (JP-202); the
/// ephemeral "recent change" view is *derived* from `at`. Applied identically
/// on the live-Y.Doc and JSON write paths so attribution doesn't depend on
/// which backend served the write.
fn stamp_provenance(shape: &mut Value) {
    if let Some(obj) = shape.as_object_mut() {
        obj.insert("provenance".into(), json!({"source": "mcp", "at": now_ms()}));
    }
}

/// Build the on-disk shape JSON for a DSL shape, provenance-stamped. The one
/// chokepoint both write paths route through.
fn build_shape_json(shape: &DslShape, id: &str) -> Value {
    let mut json = dsl_to_shape_json(shape, id);
    stamp_provenance(&mut json);
    json
}

/// Resolve the live authoritative Y.Doc handle for a write, but only when the
/// JP-35 two-condition gate holds: the doc is **resident** in the registry
/// (clients are connected → it's hydrated) *and* the target `page_id` is the
/// page the handle was hydrated from (`activePageId`). Anything else — closed
/// doc, or a non-active page the live Y.Doc doesn't physically hold — returns
/// `None`, and the caller falls back to the durable JSON path.
/// Shared shape-write dispatch (JP-250 / JP-340). Applies to the live Y.Doc when
/// the doc is resident — on ANY page, since shapes are now per-page
/// (`shapes:<pageId>`, JP-340) — broadcasting the CRDT delta, no `DocEvent`
/// (clients merge — JP-35) — else to the JSON store under optimistic concurrency,
/// with a `DocEvent` (`changed_doc_id`) so a running app reloads. Each shape tool
/// supplies just its two effects (each returning the result JSON): the `live`
/// op (given the handle + target `page_id` → framed delta + result) and the
/// `cold` op. Centralizing the gate, the broadcast, and the `changed_doc_id`
/// convention here keeps the cold path from silently drifting from the live one.
fn write_shape_live_or_json(
    ctx: &ToolContext,
    doc_id: &DocId,
    page_id: &str,
    live: impl FnOnce(&DocHandle, &str) -> Result<(Vec<u8>, Value), String>,
    cold: impl FnMut(&mut Value) -> Result<Value, String>,
) -> Result<ToolOutcome, String> {
    if let Some(handle) = resident_handle(ctx, doc_id) {
        let (framed, result) = live(handle.as_ref(), page_id)?;
        ctx.broadcast_update(doc_id, framed);
        Ok(ToolOutcome { result, changed_doc_id: None, change_detail: None })
    } else {
        let result = mutate_with_retry(ctx, doc_id, cold)?;
        Ok(ToolOutcome {
            result,
            changed_doc_id: Some(doc_id.clone()),
            change_detail: None,
        })
    }
}

/// The live Y.Doc handle for a doc that's **resident** in the registry (clients
/// connected → it's hydrated). Since JP-340 every page is live (shapes are
/// per-page, like prose's `prose:<pageId>` fragments), so there's no active-page
/// gate: any resident doc serves reads/writes for any of its pages. Shared by the
/// shape read/write paths, the JP-201 prose read resolvers, and the JP-238 prose
/// write path.
fn resident_handle(ctx: &ToolContext, doc_id: &DocId) -> Option<Arc<DocHandle>> {
    ctx.registry.get(&ctx.workspace_id, doc_id)
}

/// The full stored metadata object for a prose page (incl. content), read from
/// the just-persisted JSON — the source the live page-list write strips content
/// from. `None` if the doc or page is absent. (JP-339)
fn read_prose_page_json(ctx: &ToolContext, doc_id: &DocId, page_id: &str) -> Option<Value> {
    let doc = ctx.relay.get_document(&ctx.workspace_id, doc_id).ok()?;
    doc.get("richTextPages")
        .and_then(|r| r.get("pages"))
        .and_then(|p| p.get(page_id))
        .cloned()
}

/// Push a prose page-list metadata upsert to connected clients (JP-339): when the
/// doc is resident, broadcast the `prosePages` delta for `page_id` (read from the
/// just-persisted JSON) so the tab appears/renames LIVE — removing the reload that
/// triggered the JP-338 prose dup. No-op when the doc isn't resident (a cold
/// `changed_doc_id` nudge still reloads it).
fn broadcast_prose_page_meta(ctx: &ToolContext, doc_id: &DocId, page_id: &str) {
    if let Some(handle) = resident_handle(ctx, doc_id) {
        if let Some(page) = read_prose_page_json(ctx, doc_id, page_id) {
            let framed = handle.set_prose_page_meta(page_id, &page);
            ctx.broadcast_update(doc_id, framed);
        }
    }
}

/// The full stored metadata object for a canvas page (incl. shapes), read from
/// the just-persisted JSON — the source the live page-list write strips
/// shapes/shapeOrder from. `None` if the doc or page is absent. (JP-339)
fn read_canvas_page_json(ctx: &ToolContext, doc_id: &DocId, page_id: &str) -> Option<Value> {
    let doc = ctx.relay.get_document(&ctx.workspace_id, doc_id).ok()?;
    doc.get("pages").and_then(|p| p.get(page_id)).cloned()
}

/// Push a canvas page-list metadata upsert to connected clients (JP-339): when the
/// doc is resident, broadcast the `canvasPages` delta for `page_id` (read from the
/// just-persisted JSON) so the tab appears/renames LIVE — no reload. No-op when the
/// doc isn't resident (a cold `changed_doc_id` nudge still reloads it).
fn broadcast_canvas_page_meta(ctx: &ToolContext, doc_id: &DocId, page_id: &str) {
    if let Some(handle) = resident_handle(ctx, doc_id) {
        if let Some(page) = read_canvas_page_json(ctx, doc_id, page_id) {
            let framed = handle.set_canvas_page_meta(page_id, &page);
            ctx.broadcast_update(doc_id, framed);
        }
    }
}

/// Write a whole prose page (JP-238) and return its revision afterwards
/// (JP-513). A resident document is written to its **live** Y.Doc fragment and
/// the CRDT delta broadcast, so connected editors update live; durability is
/// left to the JP-36/JP-201 snapshot flatten, as on the JP-35 shape write path.
/// A closed document's JSON content is rewritten under optimistic concurrency.
///
/// With a `check`, the write lands only if the page is still at
/// `check.expected`: for a resident document the comparison runs inside the
/// write transaction, for a closed one inside the optimistic-concurrency
/// retry, so a concurrent edit can never land between the check and the write.
///
/// `previous` is the page as the caller read it. The blobs the whole new page
/// refers to, less those it held, are held to the read rule: the page, not
/// only the part the caller changed, since a closed document's page is
/// rebuilt from its stored HTML as written, and new neighbours can join
/// text across markup the parse drops.
fn write_prose_page_checked(
    ctx: &ToolContext,
    doc_id: &DocId,
    page_id: &str,
    html: &str,
    check: Option<crate::sync::RevisionCheck<'_>>,
    previous: &str,
) -> Result<String, String> {
    refuse_unreadable_blobs(ctx, doc_id, || blobs_added_in_prose(html, previous))?;
    if let Some(handle) = resident_handle(ctx, doc_id) {
        let (framed, revision) = handle.replace_prose_checked(page_id, html, check.as_ref())?;
        ctx.broadcast_update(doc_id, framed);
        return Ok(revision);
    }
    mutate_with_retry(ctx, doc_id, |doc| {
        if let Some(check) = &check {
            let current = read_prose_content(doc, page_id)?;
            if crate::sync::prose_revision(&current) != check.expected {
                return Err(crate::sync::stale_write_error(check.expected));
            }
        }
        write_prose_content(doc, page_id, html.to_string(), now_ms())
    })?;
    Ok(crate::sync::prose_revision(html))
}

/// A prose page's HTML as it stands: the live fragment when the document is
/// open, else its stored JSON; empty when it can't be read. For stamping
/// (DSK-14), where a failed read must never fail the write.
fn current_prose_html(ctx: &ToolContext, doc_id: &DocId, page_id: &str) -> String {
    if let Some(handle) = resident_handle(ctx, doc_id) {
        if let Some(html) = handle.prose_html(page_id) {
            return html;
        }
    }
    fetch_doc(ctx, doc_id)
        .ok()
        .and_then(|(doc, _)| read_prose_content(&doc, page_id).ok())
        .unwrap_or_default()
}

/// A stamp write that changed nothing: no save, and no error.
const STAMP_UNCHANGED: &str = "agent prose stamps unchanged";

/// Stamp what an MCP prose write changed on `page_id` (DSK-14): the blocks it
/// created, changed or moved, read from the page as it was (`before`) and as
/// it is now, for the editor to highlight until they're seen. Best effort:
/// the write has landed, so a failed stamp is logged, never returned. An
/// edit someone makes between the write and this read is stamped with it.
fn stamp_agent_prose(
    ctx: &ToolContext,
    doc_id: &DocId,
    page_id: &str,
    before: &str,
    moved: Option<&std::collections::HashSet<String>>,
) {
    let after = current_prose_html(ctx, doc_id, page_id);
    // A write that knows what it moved says so; the others leave it to a guess.
    let changes = match moved {
        Some(moved) => crate::sync::agent_prose::changes_moving(before, &after, moved),
        None => crate::sync::agent_prose::changes(before, &after),
    };
    if changes.is_empty() {
        return;
    }
    let now = now_ms();
    if let Some(handle) = resident_handle(ctx, doc_id) {
        if let Some(framed) = handle.stamp_agent_prose(page_id, &changes, now) {
            ctx.broadcast_update(doc_id, framed);
        }
        return;
    }
    let stamped = mutate_with_retry(ctx, doc_id, |doc| {
        if crate::sync::agent_prose::stamp_json(doc, page_id, &changes, now) {
            Ok(())
        } else {
            Err(STAMP_UNCHANGED.to_string())
        }
    });
    match stamped {
        Ok(()) => {}
        Err(e) if e == STAMP_UNCHANGED => {}
        Err(e) => log::warn!("agent prose stamp failed ({} page {page_id}): {e}", doc_id.as_str()),
    }
}

/// Attempts for a structural whole-page edit whose page changed between its
/// own read and its write (JP-513); each attempt re-reads and recomputes.
const MODIFY_PAGE_ATTEMPTS: usize = 3;

/// Read a prose page, transform it and write the result back without losing
/// anything written to the page in between (JP-513). The write is conditioned
/// on the revision this call read; if the page changed meanwhile, the read and
/// the transform run again. With a caller `expected` revision, a page that no
/// longer matches it is refused instead: the caller's own view is stale.
/// Returns the page's new revision and the transform's extra output.
fn modify_prose_page<T>(
    ctx: &ToolContext,
    doc_id: &DocId,
    page_id: &str,
    expected: Option<&str>,
    mut transform: impl FnMut(&str) -> Result<(String, T), String>,
) -> Result<(String, T), String> {
    for _ in 0..MODIFY_PAGE_ATTEMPTS {
        let (doc_json, _) = fetch_doc(ctx, doc_id)?;
        let current = resolve_prose_content(ctx, doc_id, &doc_json, page_id)?;
        let read_revision = crate::sync::prose_revision(&current);
        if let Some(expected) = expected {
            if expected != read_revision {
                return Err(crate::sync::stale_write_error(expected));
            }
        }
        let (new_html, extra) = transform(&current)?;
        // An empty live fragment reads as the JSON projection.
        let fallback = read_prose_content(&doc_json, page_id).unwrap_or_default();
        let check = crate::sync::RevisionCheck { expected: &read_revision, empty_fallback: &fallback };
        match write_prose_page_checked(ctx, doc_id, page_id, &new_html, Some(check), &current) {
            Ok(revision) => return Ok((revision, extra)),
            Err(e) if expected.is_none() && crate::sync::is_stale_write(&e) => continue,
            Err(e) => return Err(e),
        }
    }
    Err(format!(
        "ERR_CONTENTION: {}: the page kept changing while this edit was applied, so nothing was written. Try again.",
        crate::sync::ERR_STALE_WRITE
    ))
}

/// Resolve a heading named by its durable `id` and/or 0-based `index`
/// (JP-513). An id is looked up in the current outline, so it still names the
/// same heading after others are added above it; with both, they must agree.
fn resolve_heading(
    outline: &Outline,
    id: Option<&str>,
    index: Option<usize>,
    id_field: &str,
    index_field: &str,
) -> Result<usize, String> {
    let n = outline.sections.len();
    match (id, index) {
        (None, None) => Err(format!(
            "ERR_TARGET_MISSING: pass {id_field} (the heading's id from get_outline) or {index_field}"
        )),
        (Some(id), index) => {
            let found = outline
                .sections
                .iter()
                .position(|s| s.id.as_deref() == Some(id))
                .ok_or_else(|| {
                    format!(
                        "ERR_ID_NOT_FOUND: no heading carries id \"{id}\" — it may have been \
                         deleted, or the heading has no id yet; re-read the page with get_outline"
                    )
                })?;
            match index {
                Some(i) if i != found => Err(format!(
                    "ERR_ID_INDEX_MISMATCH: heading id \"{id}\" is at index {found}, not {i} — \
                     re-read the page with get_outline"
                )),
                _ => Ok(found),
            }
        }
        (None, Some(i)) if i >= n => {
            Err(format!("ERR_SECTION_INDEX: No section at index {i} — the page has {n} heading(s)"))
        }
        (None, Some(i)) => Ok(i),
    }
}

/// Mint one durable block id (JP-432 Pillar C). Tool layer ONLY — nothing in
/// `relay/src/sync/` ever mints (JP-338 determinism); the sync crate receives
/// this as an injected generator where a write is allowed to fill.
fn mint_block_id() -> String {
    format!("blk-{}", nanoid::nanoid!(10))
}

/// Fill ids into a WHOLE-PAGE write, unless the write would become the page's
/// deterministic first seed. A live `replace_prose` into an EMPTY fragment
/// routes through `deterministic_seed_update` (JP-338): its CRDT bytes must
/// stay a pure function of the stored HTML, or two seeders of the same page
/// collide on the FNV client-id and peers permanently diverge — so that one
/// path never mints (ids arrive on the next write instead). Cold JSON writes
/// are always safe: the stored HTML then carries the ids BEFORE any hydration
/// seeds from it, so every seeder sees identical input. The probe-vs-write
/// emptiness race (fragment cleared between the probe and `replace_prose`'s
/// own check) degrades to the pre-existing crash-window class — a seed of
/// different *content* — never to same-content divergence.
fn fill_ids_for_page_write(ctx: &ToolContext, doc_id: &DocId, page_id: &str, html: &str, previous: &str) -> String {
    if let Some(handle) = resident_handle(ctx, doc_id) {
        if handle.prose_html(page_id).is_none() {
            return html.to_string();
        }
    }
    // A block the rewrite leaves unchanged keeps its id (DSK-14): its links
    // and its "seen" record stay good, and only what changed is stamped.
    // `previous` is the page as the caller read it: no second read.
    let mut mint = mint_block_id;
    crate::sync::fill_block_ids_reusing(html, previous, &std::collections::HashSet::new(), &mut mint)
}

/// Anchored, block-level prose write (JP-239): replace only the block(s) matching
/// `target` (text anchor and/or durable id, JP-432 Pillar C) with `html`.
/// Mirrors [`write_prose_page_live_or_json`] — live to the resident Y.Doc
/// fragment (minimal delta, broadcast so connected editors merge it), else apply
/// the same block surgery on the page's JSON `content` under optimistic
/// concurrency. The target is matched against authoritative state (the live
/// fragment when resident; the JSON content when cold), so a stale anchor/id is
/// refused with `ERR_ANCHOR_*`/`ERR_ID_*` in both modes. Both modes fill ids
/// into the replacement (an anchored write always lands in an existing lineage —
/// never the deterministic first seed — so minting here is JP-338-safe).
/// `previous` is the page as the caller read it: a blob it holds may be
/// written again.
fn write_prose_block_live_or_json(
    ctx: &ToolContext,
    doc_id: &DocId,
    page_id: &str,
    target: crate::sync::TargetSpec<'_>,
    until: Option<crate::sync::TargetSpec<'_>>,
    html: &str,
    previous: &str,
) -> Result<Vec<Option<String>>, String> {
    refuse_unreadable_blobs(ctx, doc_id, || blobs_added_in_prose(html, previous))?;
    if let Some(handle) = resident_handle(ctx, doc_id) {
        let mut mint = mint_block_id;
        let (framed, ids) = handle.replace_prose_block_with_ids(page_id, target, until, html, Some(&mut mint))?;
        ctx.broadcast_update(doc_id, framed);
        Ok(ids)
    } else {
        // DSK-67: the ids of the attempt that landed (a retry re-runs the write).
        let mut written = Vec::new();
        mutate_with_retry(ctx, doc_id, |doc| {
            let now = now_ms();
            let current = read_prose_content(doc, page_id)?;
            let mut mint = mint_block_id;
            let (new_html, ids) = crate::sync::replace_block_in_html_with_ids(
                &current,
                target,
                until,
                html,
                Some(&mut mint),
            )?;
            written = ids;
            let rtp = rich_text_pages_mut(doc)?;
            let page = rtp
                .get_mut("pages")
                .and_then(|v| v.as_object_mut())
                .and_then(|pages| pages.get_mut(page_id))
                .and_then(|p| p.as_object_mut())
                .ok_or_else(|| format!("ERR_PAGE_NOT_FOUND: Prose page '{}' not found", page_id))?;
            page.insert("content".into(), json!(new_html));
            page.insert("modifiedAt".into(), json!(now));
            stamp_doc_modified(doc, now);
            Ok(())
        })
        .map(|_| written)
    }
}

/// JP-435 additive insert, live-or-cold — the structural-insert analog of
/// [`write_prose_block_live_or_json`]. The anchor is matched against
/// authoritative state (the live fragment when resident; the JSON content when
/// cold), so a stale anchor is refused with `ERR_ANCHOR_*` in both modes.
/// `previous` is the page as the caller read it, as for
/// [`write_prose_block_live_or_json`].
fn write_insert_block_live_or_json(
    ctx: &ToolContext,
    doc_id: &DocId,
    page_id: &str,
    target: crate::sync::TargetSpec<'_>,
    side: crate::sync::InsertSide,
    html: &str,
    previous: &str,
) -> Result<Vec<Option<String>>, String> {
    refuse_unreadable_blobs(ctx, doc_id, || blobs_added_in_prose(html, previous))?;
    if let Some(handle) = resident_handle(ctx, doc_id) {
        let mut mint = mint_block_id;
        let (framed, ids) = handle.insert_prose_block_with_ids(page_id, target, side, html, Some(&mut mint))?;
        ctx.broadcast_update(doc_id, framed);
        Ok(ids)
    } else {
        // DSK-67: the ids of the attempt that landed (a retry re-runs the write).
        let mut written = Vec::new();
        mutate_with_retry(ctx, doc_id, |doc| {
            let now = now_ms();
            let current = read_prose_content(doc, page_id)?;
            let mut mint = mint_block_id;
            let (new_html, ids) =
                crate::sync::insert_block_in_html_with_ids(&current, target, side, html, Some(&mut mint))?;
            written = ids;
            let rtp = rich_text_pages_mut(doc)?;
            let page = rtp
                .get_mut("pages")
                .and_then(|v| v.as_object_mut())
                .and_then(|pages| pages.get_mut(page_id))
                .and_then(|p| p.as_object_mut())
                .ok_or_else(|| format!("ERR_PAGE_NOT_FOUND: Prose page '{}' not found", page_id))?;
            page.insert("content".into(), json!(new_html));
            page.insert("modifiedAt".into(), json!(now));
            stamp_doc_modified(doc, now);
            Ok(())
        })
        .map(|_| written)
    }
}

/// JP-435 structural delete, live-or-cold — the delete analog of
/// [`write_insert_block_live_or_json`]. Anchor matched against authoritative state.
fn write_delete_block_live_or_json(
    ctx: &ToolContext,
    doc_id: &DocId,
    page_id: &str,
    target: crate::sync::TargetSpec<'_>,
    whole_item: bool,
) -> Result<(), String> {
    if let Some(handle) = resident_handle(ctx, doc_id) {
        let framed = handle.delete_prose_block(page_id, target, whole_item)?;
        ctx.broadcast_update(doc_id, framed);
        Ok(())
    } else {
        mutate_with_retry(ctx, doc_id, |doc| {
            let now = now_ms();
            let current = read_prose_content(doc, page_id)?;
            let new_html = crate::sync::delete_block_in_html(&current, target, whole_item)?;
            let rtp = rich_text_pages_mut(doc)?;
            let page = rtp
                .get_mut("pages")
                .and_then(|v| v.as_object_mut())
                .and_then(|pages| pages.get_mut(page_id))
                .and_then(|p| p.as_object_mut())
                .ok_or_else(|| format!("ERR_PAGE_NOT_FOUND: Prose page '{}' not found", page_id))?;
            page.insert("content".into(), json!(new_html));
            page.insert("modifiedAt".into(), json!(now));
            stamp_doc_modified(doc, now);
            Ok(())
        })
        .map(|_| ())
    }
}

/// JP-435 structural move, live-or-cold — the move analog of
/// [`write_insert_block_live_or_json`]. Both anchors matched against authoritative state.
fn write_move_block_live_or_json(
    ctx: &ToolContext,
    doc_id: &DocId,
    page_id: &str,
    source: crate::sync::TargetSpec<'_>,
    dest: crate::sync::TargetSpec<'_>,
    side: crate::sync::InsertSide,
) -> Result<(), String> {
    if let Some(handle) = resident_handle(ctx, doc_id) {
        let framed = handle.move_prose_block(page_id, source, dest, side)?;
        ctx.broadcast_update(doc_id, framed);
        Ok(())
    } else {
        mutate_with_retry(ctx, doc_id, |doc| {
            let now = now_ms();
            let current = read_prose_content(doc, page_id)?;
            let new_html = crate::sync::move_block_in_html(&current, source, dest, side)?;
            let rtp = rich_text_pages_mut(doc)?;
            let page = rtp
                .get_mut("pages")
                .and_then(|v| v.as_object_mut())
                .and_then(|pages| pages.get_mut(page_id))
                .and_then(|p| p.as_object_mut())
                .ok_or_else(|| format!("ERR_PAGE_NOT_FOUND: Prose page '{}' not found", page_id))?;
            page.insert("content".into(), json!(new_html));
            page.insert("modifiedAt".into(), json!(now));
            stamp_doc_modified(doc, now);
            Ok(())
        })
        .map(|_| ())
    }
}

/// Insert one DSL shape into a doc that's already in memory. Returns the
/// id used. Does **not** save — callers batch a sequence of these and
/// then call `save_document` once, so a partial failure rolls back by
/// virtue of discarding the in-memory doc.
fn append_shape_in_place(doc: &mut Value, page_id: &str, shape: &DslShape) -> Result<String, String> {
    let id = shape_id_or_gen(shape);
    let shape_json = build_shape_json(shape, &id);
    append_shape_json_in_place(doc, page_id, &id, shape_json)?;
    Ok(id)
}

/// [`append_shape_in_place`] for a pre-built shape JSON `Value` — the path
/// for shapes the DSL adapter deliberately doesn't author (`add_file`'s
/// FileShape, JP-430 E3). Inserts into `pages[page_id].shapes` + pushes
/// `shapeOrder` exactly once (JP-330: an id must never be double-pushed).
fn append_shape_json_in_place(
    doc: &mut Value,
    page_id: &str,
    id: &str,
    shape_json: Value,
) -> Result<(), String> {
    let pages = doc
        .get_mut("pages")
        .and_then(|v| v.as_object_mut())
        .ok_or("ERR_CORRUPT_DOCUMENT: Document missing 'pages'")?;
    let page = pages
        .get_mut(page_id)
        .and_then(|v| v.as_object_mut())
        .ok_or_else(|| format!("ERR_PAGE_NOT_FOUND: Canvas page '{}' not found", page_id))?;

    let shapes = page
        .entry("shapes")
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .ok_or("ERR_CORRUPT_DOCUMENT: Page 'shapes' is not an object")?;
    if shapes.contains_key(id) {
        return Err(format!("ERR_SHAPE_ID_TAKEN: Shape id '{}' already exists on page", id));
    }
    shapes.insert(id.to_string(), shape_json);

    let order = page
        .entry("shapeOrder")
        .or_insert_with(|| json!([]))
        .as_array_mut()
        .ok_or("ERR_CORRUPT_DOCUMENT: Page 'shapeOrder' is not an array")?;
    order.push(json!(id));

    Ok(())
}

// ============ Blobs a write may refer to ============
//
// A file's bytes are read by naming it in a document the caller can read
// (`get_file`, and the REST download gate, `crate::api::blob_read_allowed`).
// A write that makes a document refer to a blob therefore hands that file to
// the document's readers. So every MCP write is held to the read rule for the
// blobs it adds: its caller must be able to read each one already, or have
// sent its bytes, in this call or within the last day.

/// Whether this call's writes are held to the read rule. With private
/// documents not enforced, and for the trusted service caller, every file in
/// the workspace is readable already (`blob_read_allowed`), so a write can't
/// widen anyone's reach and nothing needs scanning.
fn holds_writes_to_blob_reads(ctx: &ToolContext) -> bool {
    ctx.enforce_private_docs
        && !matches!(ctx.principal(), crate::server::permissions::Principal::Service)
}

/// The blobs a JSON value refers to, by the reference walk's rules: a raw
/// hash under a `blobRef` key, or `blob://<hash>` inside any string.
fn blobs_in(value: &Value) -> std::collections::BTreeSet<String> {
    crate::api::collect_blob_references(value).into_iter().collect()
}

/// [`blobs_in`] over the values of `(id, value)` pairs (shapes, fields,
/// references), without copying them into one value first.
fn blobs_in_items(items: &[(String, Value)]) -> std::collections::BTreeSet<String> {
    items.iter().flat_map(|(_, value)| blobs_in(value)).collect()
}

/// The blobs prose HTML refers to, as written and as the document will hold
/// it: a live write, or the next hydration of a stored page, parses the HTML,
/// and the parse can make a reference the string didn't show (it decodes
/// `blob&#58;//…`, and joins text around an element it drops). The parse runs
/// only when the string could hide one ([`crate::sync::may_hide_blob_uri`]):
/// most prose can't, and a whole page is then read in one pass, not parsed.
fn blobs_in_prose(html: &str) -> std::collections::BTreeSet<String> {
    let mut found = std::collections::BTreeSet::new();
    crate::api::collect_blob_uris_in_str(html, &mut found);
    if crate::sync::may_hide_blob_uri(html) {
        crate::api::collect_blob_uris_in_str(&crate::sync::stored_html(html), &mut found);
    }
    found
}

/// The blobs in `written` that `held` doesn't have: what a write adds to the
/// shape, item or page it replaces. Naming again what the target already
/// holds reveals nothing, even before a snapshot records it.
fn blobs_added(
    written: std::collections::BTreeSet<String>,
    held: &std::collections::BTreeSet<String>,
) -> std::collections::BTreeSet<String> {
    written.into_iter().filter(|hash| !held.contains(hash)).collect()
}

/// [`blobs_added`] for prose: the blobs `html` refers to that the page as it
/// was (`previous`) doesn't. `previous` is read only when `html` names one.
fn blobs_added_in_prose(html: &str, previous: &str) -> std::collections::BTreeSet<String> {
    let written = blobs_in_prose(html);
    if written.is_empty() {
        return written;
    }
    blobs_added(written, &blobs_in_prose(previous))
}

/// The answer for a blob a write may not refer to. Worded as the answer for a
/// blob that isn't stored at all, so a refusal never tells a caller that a file
/// they can't read exists; it asks for the bytes, which prove they have it.
fn err_file_not_found(hash: &str) -> String {
    format!(
        "ERR_FILE_NOT_FOUND: blob '{hash}' is not in this workspace's store, or you can't read it. \
         A document can refer only to files you can read: to attach this one, send its bytes \
         (add_file with base64 or url)."
    )
}

/// Refuse a write that would make `doc_id` refer to a blob its caller can't
/// read. `named` yields the blobs the write adds: what it writes, less what the
/// shape, item or page it replaces held ([`blobs_added`]). It runs only when
/// the read rule holds ([`holds_writes_to_blob_reads`]); each blob it yields
/// must pass [`may_name_blob`].
fn refuse_unreadable_blobs(
    ctx: &ToolContext,
    doc_id: &DocId,
    named: impl FnOnce() -> std::collections::BTreeSet<String>,
) -> Result<(), String> {
    if !holds_writes_to_blob_reads(ctx) {
        return Ok(());
    }
    match named().into_iter().find(|hash| !may_name_blob(ctx, doc_id, hash)) {
        Some(hash) => Err(err_file_not_found(&hash)),
        None => Ok(()),
    }
}

/// Whether this call may make `doc_id` refer to `hash`, with the read rule
/// holding. It may when:
/// - this call sent the blob's bytes ([`ToolContext::uploaded_blob`]);
/// - the document's recorded references include it: the dispatch gate has
///   already required Editor on `doc_id`, so its readers include the caller,
///   and this one lookup spares the read rule's; or
/// - the caller can read it ([`crate::api::blob_read_allowed`], the rule the
///   reads apply): they sent its bytes within the last day, in an earlier call
///   or another way ([`crate::server::blobs::BlobStore::holds_possession`]),
///   as an import uploads its files first and writes the documents after; or
///   a document they can read refers to it.
///
/// The same lookups for any hash, stored or not, with no parse and no read of
/// the document: a refusal costs about as much as the answer for a blob that
/// isn't stored. A blob a document holds only through a live edit is recorded
/// at the next snapshot; until then it passes only where the write replaces
/// what holds it ([`blobs_added`]), or for whoever sent its bytes.
fn may_name_blob(ctx: &ToolContext, doc_id: &DocId, hash: &str) -> bool {
    ctx.uploaded_blob.as_deref() == Some(hash)
        || ctx.blob_store.doc_refers_to(&ctx.workspace_id, doc_id.as_str(), hash)
        || crate::api::blob_read_allowed(
            ctx.blob_store,
            ctx.relay,
            ctx.enforce_private_docs,
            &ctx.workspace_id,
            hash,
            &ctx.principal(),
        )
}

/// Whether `hash` may be attached to `doc_id` by its hash alone: the caller
/// may name it ([`may_name_blob`], where the read rule holds) and it is
/// stored. One answer, reached the same way, for a blob that isn't stored and
/// for one the caller can't read: the read rule first, then the store.
fn may_attach_by_hash(ctx: &ToolContext, doc_id: &DocId, hash: &str) -> bool {
    (!holds_writes_to_blob_reads(ctx) || may_name_blob(ctx, doc_id, hash))
        && ctx.blob_store.exists(&ctx.workspace_id, hash)
}

/// Maximum optimistic-concurrency retries before a write gives up. A
/// conflict means a concurrent writer (a live collaborator's WS save, or
/// another MCP call) bumped the doc's `serverVersion` between our read and
/// save; we re-read and replay the mutation. Five attempts comfortably
/// absorbs realistic contention without spinning.
const MAX_WRITE_ATTEMPTS: usize = 5;

/// Read a relay doc, apply `mutate`, then persist under optimistic
/// concurrency, retrying on `VersionConflict`. This is the write path for
/// every mutating MCP tool: the previous code called the unconditional
/// `save_document` (last-writer-wins), which silently clobbered concurrent
/// edits from a live collaborator. We instead echo the doc's `serverVersion`
/// back as the expected version (see `documents.rs`) so a stale write is
/// rejected and replayed on a fresh read.
///
/// `mutate` may run more than once (once per attempt), so it must be a pure
/// function of the doc it's handed — don't capture side effects. It returns
/// whatever per-call value the tool reports (an id, a list of ids, …); the
/// value from the attempt that actually persisted is returned.
///
/// A doc that predates server versioning has no `serverVersion` field; in
/// that case `expected` is `None` and the save proceeds unconditionally
/// (matching the prior behavior for legacy docs — they can't conflict).
fn mutate_with_retry<R>(
    ctx: &ToolContext,
    doc_id: &DocId,
    mut mutate: impl FnMut(&mut Value) -> Result<R, String>,
) -> Result<R, String> {
    let mut last_seen = 0u64;
    for _ in 0..MAX_WRITE_ATTEMPTS {
        let mut doc = ctx.relay.get_document(&ctx.workspace_id, doc_id)?;
        let expected = doc.get("serverVersion").and_then(|v| v.as_u64());
        // What the document refers to before this write, so only the blobs the
        // write adds are held to the read rule below.
        let before = holds_writes_to_blob_reads(ctx).then(|| blobs_in(&doc));
        let value = mutate(&mut doc)?;
        // JP-430 E3: REST-save blob-ref parity. Every cold MCP write now
        // registers the doc's blob references exactly like `save_doc_handler`:
        // the *sync* set is the conservative union (the pre-overwrite
        // `blobReferences` array ∪ post-mutation content — a save never
        // releases an in-use blob, RB-2), while the persisted array is
        // rewritten **content-derived only** (the flatten's semantics; a
        // union here would re-add dropped refs forever and leak quota).
        // The array is what the startup seed reads, so this also makes an
        // MCP-attached file crash-restart-safe. Computed per attempt — each
        // retry re-reads the doc, so both sets stay pure.
        let sync_refs = crate::api::save_blob_refs(&doc);
        let mut content_refs: Vec<String> =
            crate::api::collect_blob_references(&doc).into_iter().collect();
        content_refs.sort();
        refuse_unreadable_blobs(ctx, doc_id, || {
            let before = before.unwrap_or_default();
            content_refs.iter().filter(|hash| !before.contains(*hash)).cloned().collect()
        })?;
        if let Some(obj) = doc.as_object_mut() {
            obj.insert("blobReferences".into(), json!(content_refs));
        }
        // JP-443: document writes share the REST save's storage gate — quota
        // parity so the MCP surface can't grow a workspace past its meter.
        // Rebuilt per attempt (cheap reads) so a retry sees fresh numbers.
        let gate = doc_save_gate(ctx);
        match ctx
            .relay
            .save_document_with_expected_version(&ctx.workspace_id, doc, expected, Some(&gate))?
        {
            SaveOutcome::Created { .. } | SaveOutcome::Updated { .. } => {
                // Best-effort, after the save landed (same ordering as REST):
                // a bookkeeping failure must not fail a persisted write.
                if let Err(e) =
                    ctx.blob_store
                        .sync_doc_refs(&ctx.workspace_id, doc_id.as_str(), sync_refs)
                {
                    log::warn!(
                        "mcp write: blob ref sync failed for {}/{}: {}",
                        ctx.workspace_id.as_str(),
                        doc_id.as_str(),
                        e
                    );
                }
                return Ok(value);
            }
            SaveOutcome::VersionConflict { current } => {
                last_seen = current;
                continue;
            }
            // JP-375: the doc was deleted out from under this write. MCP edits an
            // existing doc (read-then-save), so a tombstone mid-write means it's
            // gone — surface it rather than resurrecting it.
            SaveOutcome::Tombstoned => {
                return Err(format!(
                    "ERR_DELETED: document '{}' was deleted during the write — re-read and try again",
                    doc_id.as_str()
                ));
            }
            SaveOutcome::QuotaExceeded { .. } => return Err(err_storage_quota()),
            SaveOutcome::DocTooLarge { size, max } => {
                return Err(err_doc_too_large(size, max));
            }
            // MCP writes edit an existing document; one that vanished mid-write
            // is reported as deleted (DSK-324 refuses only new documents).
            SaveOutcome::IdNotCreatable => {
                return Err(format!(
                    "ERR_DELETED: document '{}' no longer exists — re-read and try again",
                    doc_id.as_str()
                ));
            }
        }
    }
    Err(format!(
        "document '{}' was modified concurrently during the write (current version {}); \
         retried {} times without success — re-read and try again",
        doc_id.as_str(),
        last_seen,
        MAX_WRITE_ATTEMPTS
    ))
}

// ============ Citations / references (JP-89 slice 6) ============

#[derive(Deserialize)]
struct ListReferencesArgs {
    #[serde(rename = "docId")]
    doc_id: DocId,
}

/// Read a document's reference library as CSL-JSON in display order. Read-only.
/// Reads the live Y.Doc library when the doc is resident (so an agent sees refs a
/// peer/agent just added before the next flatten), else the JSON snapshot.
fn list_references(ctx: &ToolContext, args: &Value) -> Result<ToolOutcome, String> {
    let parsed: ListReferencesArgs =
        serde_json::from_value(args.clone()).map_err(invalid_args)?;

    let result = if let Some(handle) = resident_handle(ctx, &parsed.doc_id) {
        let items = handle.references_json();
        let order = handle.reference_order();
        let mut payload =
            super::citations::list_payload(&items, &order, handle.citation_style().as_deref());
        if let Some(obj) = payload.as_object_mut() {
            obj.insert("source".into(), json!(DocSource::Relay.wire()));
        }
        payload
    } else {
        let (doc, source) = fetch_doc(ctx, &parsed.doc_id)?;
        let mut payload = super::citations::list_references_json(&doc);
        if let Some(obj) = payload.as_object_mut() {
            obj.insert("source".into(), json!(source.wire()));
        }
        payload
    };
    Ok(ToolOutcome { result, changed_doc_id: None, change_detail: None })
}

#[derive(Deserialize)]
struct AddReferenceArgs {
    #[serde(rename = "docId")]
    doc_id: DocId,
    // `doi` is resolved upstream in the transport layer and injected as
    // `items`, so it isn't read here — serde ignores it (no deny_unknown_fields).
    #[serde(default)]
    items: Option<Vec<Value>>,
}

/// Add reference(s) to a document's CSL-JSON library. The DOI form is resolved
/// to a CSL item upstream (transport) and arrives as `items`. When the doc is
/// **resident**, writes the live Y.Doc `references` map per item + broadcasts the
/// CRDT delta (so MCP and editor adds converge — JP-89), mirroring the shape
/// live-write path; else writes the JSON snapshot under optimistic concurrency.
fn add_reference(ctx: &ToolContext, args: &Value) -> Result<ToolOutcome, String> {
    let parsed: AddReferenceArgs =
        serde_json::from_value(args.clone()).map_err(invalid_args)?;

    reject_if_local(ctx, &parsed.doc_id)?;

    let items = parsed.items.unwrap_or_default();
    if items.is_empty() {
        return Err("ERR_INVALID_ARGS: add_reference requires 'doi' or non-empty 'items'".into());
    }

    // Resident → live Y.Doc per-item write (INVARIANT A) + broadcast; the client's
    // references observer merges it, so no reload nudge (changed_doc_id None).
    if let Some(handle) = resident_handle(ctx, &parsed.doc_id) {
        let existing = handle.references_json();
        let plan = super::citations::plan_additions(&existing, &items)?;
        if !plan.added.is_empty() {
            refuse_unreadable_blobs(ctx, &parsed.doc_id, || blobs_in_items(&plan.added))?;
            let framed = handle.insert_references(&plan.added);
            ctx.broadcast_update(&parsed.doc_id, framed);
        }
        let added: Vec<String> = plan.added.iter().map(|(id, _)| id.clone()).collect();
        return Ok(ToolOutcome {
            result: json!({
                "added": added,
                "addedCount": added.len(),
                "duplicates": plan.duplicates,
            }),
            changed_doc_id: None,
            change_detail: None,
        });
    }

    // Cold path: JSON snapshot under optimistic concurrency.
    let lock = {
        let (doc, _) = fetch_doc(ctx, &parsed.doc_id)?;
        lock_warning(&doc)
    };
    let outcome = mutate_with_retry(ctx, &parsed.doc_id, |doc| {
        let out = super::citations::add_references_in_place(doc, &items)?;
        stamp_doc_modified(doc, now_ms());
        Ok(out)
    })?;

    let mut result = json!({
        "added": outcome.added,
        "addedCount": outcome.added.len(),
        "duplicates": outcome.duplicates,
    });
    if let Some(w) = lock {
        result.as_object_mut().unwrap().insert("warning".into(), json!(w));
    }

    Ok(ToolOutcome {
        result,
        changed_doc_id: Some(parsed.doc_id.clone()),
        change_detail: None,
    })
}

#[derive(Deserialize)]
struct UpdateReferenceArgs {
    #[serde(rename = "docId")]
    doc_id: DocId,
    id: String,
    item: Value,
    #[serde(default)]
    replace: bool,
}

/// Repair one existing library entry. Mirrors `add_reference`'s resident /
/// cold split, and reuses `insert_references` on the live path — it is a
/// per-item LWW `set` that leaves `referenceOrder` alone for an id already
/// present, which is exactly an update.
///
/// Both paths run the same `update_reference_in_place` merge, the resident one
/// against a shim document built from the live library, so "merge" can only
/// ever mean one thing. Two implementations of a merge rule is how the field
/// set and the order list drift apart (JP-337).
fn update_reference(ctx: &ToolContext, args: &Value) -> Result<ToolOutcome, String> {
    let parsed: UpdateReferenceArgs =
        serde_json::from_value(args.clone()).map_err(invalid_args)?;

    reject_if_local(ctx, &parsed.doc_id)?;

    if let Some(handle) = resident_handle(ctx, &parsed.doc_id) {
        let live = handle.references_json();
        let held = live.get(&parsed.id).map(blobs_in).unwrap_or_default();
        let mut shim = json!({ "references": { "items": live, "itemOrder": [] } });
        let updated = super::citations::update_reference_in_place(
            &mut shim,
            &parsed.id,
            &parsed.item,
            !parsed.replace,
        )?;
        refuse_unreadable_blobs(ctx, &parsed.doc_id, || blobs_added(blobs_in(&updated), &held))?;
        let framed = handle.insert_references(&[(parsed.id.clone(), updated.clone())]);
        ctx.broadcast_update(&parsed.doc_id, framed);
        return Ok(ToolOutcome {
            result: json!({ "id": parsed.id, "item": updated }),
            changed_doc_id: None,
            change_detail: None,
        });
    }

    let lock = {
        let (doc, _) = fetch_doc(ctx, &parsed.doc_id)?;
        lock_warning(&doc)
    };
    let updated = mutate_with_retry(ctx, &parsed.doc_id, |doc| {
        let item = super::citations::update_reference_in_place(
            doc,
            &parsed.id,
            &parsed.item,
            !parsed.replace,
        )?;
        stamp_doc_modified(doc, now_ms());
        Ok(item)
    })?;

    let mut result = json!({ "id": parsed.id, "item": updated });
    if let Some(w) = lock {
        result.as_object_mut().unwrap().insert("warning".into(), json!(w));
    }
    Ok(ToolOutcome {
        result,
        changed_doc_id: Some(parsed.doc_id.clone()),
        change_detail: None,
    })
}

#[derive(Deserialize)]
struct DeleteReferenceArgs {
    #[serde(rename = "docId")]
    doc_id: DocId,
    id: String,
    #[serde(default)]
    force: bool,
}

/// How many inline citations point at `ref_id`, and where.
///
/// Reads through `resolve_prose_pages`, so a resident document is censused
/// against the live Y.Doc content a connected editor is actually looking at,
/// not a stale snapshot — otherwise the refusal would clear a delete on the
/// strength of prose that has since gained a citation.
fn citation_sites(ctx: &ToolContext, doc_id: &DocId, doc: &Value, ref_id: &str) -> Vec<String> {
    resolve_prose_pages(ctx, doc_id, doc)
        .iter()
        .flat_map(|(page_id, _name, _order, content)| {
            crate::sync::collect_citations(content)
                .into_iter()
                .filter(|(rid, _)| rid == ref_id)
                .map(|(_, block_id)| {
                    if block_id.is_empty() {
                        format!("page {}", page_id)
                    } else {
                        format!("page {} block {}", page_id, block_id)
                    }
                })
                .collect::<Vec<_>>()
        })
        .collect()
}

/// Remove a library entry, refusing by default while it is still cited.
///
/// The refusal is the point of the tool. Deleting a cited reference is not
/// wrong — sometimes it is exactly what a caller means — but doing it blind
/// leaves inline citations pointing at nothing, and an agent has no way to see
/// that from `list_references`. So the default answer names the sites and the
/// count, and `force` is the caller saying they read it.
fn delete_reference(ctx: &ToolContext, args: &Value) -> Result<ToolOutcome, String> {
    let parsed: DeleteReferenceArgs =
        serde_json::from_value(args.clone()).map_err(invalid_args)?;

    reject_if_local(ctx, &parsed.doc_id)?;

    let (doc, _) = fetch_doc(ctx, &parsed.doc_id)?;

    // Existence BEFORE the citation census, and the order is load-bearing.
    // `force` leaves the inline citations in place by design, so after one the
    // prose still cites an id the library no longer holds. Censusing first made
    // a second delete answer "still cited — pass force:true" about a reference
    // that was already gone: true about the prose, actively misleading about the
    // library, and it points the caller at a flag that only reveals the real
    // answer after the fact. Found by E2E, not by the unit tests, because those
    // deleted an UNCITED reference twice.
    let resident = resident_handle(ctx, &parsed.doc_id);
    let exists = match &resident {
        Some(handle) => handle.references_json().contains_key(&parsed.id),
        None => doc
            .get("references")
            .and_then(|r| r.get("items"))
            .and_then(|items| items.get(&parsed.id))
            .is_some(),
    };
    if !exists {
        return Err(format!("ERR_REFERENCE_NOT_FOUND: No reference '{}' in this document's library", parsed.id));
    }

    let sites = citation_sites(ctx, &parsed.doc_id, &doc, &parsed.id);
    if !sites.is_empty() && !parsed.force {
        // Cap the enumeration: a reference cited fifty times makes the point in
        // the first few, and the count carries the rest.
        let shown: Vec<&str> = sites.iter().take(5).map(String::as_str).collect();
        let more = sites.len().saturating_sub(shown.len());
        return Err(format!(
            "Reference '{}' is still cited in {} place(s): {}{}. Deleting it would leave those \
             citations unresolved. Remove the citations first, or pass force:true to delete anyway.",
            parsed.id,
            sites.len(),
            shown.join(", "),
            if more > 0 { format!(", and {} more", more) } else { String::new() },
        ));
    }

    if let Some(handle) = resident {
        let framed = handle.delete_references(std::slice::from_ref(&parsed.id));
        ctx.broadcast_update(&parsed.doc_id, framed);
        return Ok(ToolOutcome {
            result: json!({ "id": parsed.id, "deleted": true, "orphanedCitations": sites.len() }),
            changed_doc_id: None,
            change_detail: None,
        });
    }

    let lock = {
        let (doc, _) = fetch_doc(ctx, &parsed.doc_id)?;
        lock_warning(&doc)
    };
    // Re-checked inside the retry: the existence probe above raced a concurrent
    // delete if anything did, and `mutate_with_retry` may replay this closure.
    let existed = mutate_with_retry(ctx, &parsed.doc_id, |doc| {
        let existed = super::citations::delete_reference_in_place(doc, &parsed.id)?;
        if existed {
            stamp_doc_modified(doc, now_ms());
        }
        Ok(existed)
    })?;
    if !existed {
        return Err(format!("ERR_REFERENCE_NOT_FOUND: No reference '{}' in this document's library", parsed.id));
    }

    let mut result =
        json!({ "id": parsed.id, "deleted": true, "orphanedCitations": sites.len() });
    if let Some(w) = lock {
        result.as_object_mut().unwrap().insert("warning".into(), json!(w));
    }
    Ok(ToolOutcome {
        result,
        changed_doc_id: Some(parsed.doc_id.clone()),
        change_detail: None,
    })
}

// ---------------------------------------------------------------------------
// Fields tools (Phase 3c): read/write the document's reusable named values,
// which live in `doc["fields"] = { fields: {name→{name,value}}, order: [...] }`.
// Mirror the citations tools' resident-live / cold-JSON split.
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
struct ListFieldsArgs {
    #[serde(rename = "docId")]
    doc_id: DocId,
}

/// Read a document's field library in display order. Read-only. Reads the live
/// Y.Doc library when the doc is resident (so an agent sees fields a peer/agent
/// just set before the next flatten), else the JSON snapshot.
fn list_fields(ctx: &ToolContext, args: &Value) -> Result<ToolOutcome, String> {
    let parsed: ListFieldsArgs =
        serde_json::from_value(args.clone()).map_err(invalid_args)?;

    let result = if let Some(handle) = resident_handle(ctx, &parsed.doc_id) {
        let items = handle.fields_json();
        let order = handle.field_order();
        let mut payload = super::fields::list_payload(&items, &order);
        if let Some(obj) = payload.as_object_mut() {
            obj.insert("source".into(), json!(DocSource::Relay.wire()));
        }
        payload
    } else {
        let (doc, source) = fetch_doc(ctx, &parsed.doc_id)?;
        let mut payload = super::fields::list_fields_json(&doc);
        if let Some(obj) = payload.as_object_mut() {
            obj.insert("source".into(), json!(source.wire()));
        }
        payload
    };
    Ok(ToolOutcome { result, changed_doc_id: None, change_detail: None })
}

#[derive(Deserialize)]
struct SetFieldsArgs {
    #[serde(rename = "docId")]
    doc_id: DocId,
    fields: Vec<FieldInput>,
}

#[derive(Deserialize)]
struct FieldInput {
    name: String,
    #[serde(default)]
    value: String,
}

/// Set/update document fields by name. When the doc is **resident**, writes the
/// live Y.Doc `fields` map per item + broadcasts the CRDT delta (so MCP and editor
/// field edits converge — Phase 3b); else writes the JSON snapshot under optimistic
/// concurrency. Mirrors `add_reference`.
fn set_fields(ctx: &ToolContext, args: &Value) -> Result<ToolOutcome, String> {
    let parsed: SetFieldsArgs =
        serde_json::from_value(args.clone()).map_err(invalid_args)?;

    reject_if_local(ctx, &parsed.doc_id)?;

    // Normalize + validate: every field needs a non-empty (trimmed) name.
    let mut sets: Vec<super::fields::FieldSet> = Vec::with_capacity(parsed.fields.len());
    for f in &parsed.fields {
        let name = f.name.trim().to_string();
        if name.is_empty() {
            return Err("ERR_INVALID_ARGS: set_fields: every field requires a non-empty 'name'".into());
        }
        sets.push(super::fields::FieldSet { name, value: f.value.clone() });
    }
    if sets.is_empty() {
        return Err("ERR_INVALID_ARGS: set_fields requires a non-empty 'fields' array".into());
    }

    // Resident → live Y.Doc per-item write (INVARIANT A) + broadcast; the client's
    // fields observer merges it, so no reload nudge (changed_doc_id None).
    if let Some(handle) = resident_handle(ctx, &parsed.doc_id) {
        let items: Vec<(String, Value)> = sets
            .iter()
            .map(|s| (s.name.clone(), json!({"name": s.name, "value": s.value})))
            .collect();
        let existing = handle.fields_json();
        let added_before: std::collections::HashSet<String> = existing.keys().cloned().collect();
        refuse_unreadable_blobs(ctx, &parsed.doc_id, || {
            let held = items.iter().filter_map(|(name, _)| existing.get(name)).flat_map(blobs_in).collect();
            blobs_added(blobs_in_items(&items), &held)
        })?;
        let framed = handle.insert_fields(&items);
        ctx.broadcast_update(&parsed.doc_id, framed);
        let set: Vec<String> = sets.iter().map(|s| s.name.clone()).collect();
        let added: Vec<String> =
            set.iter().filter(|n| !added_before.contains(*n)).cloned().collect();
        // JP-312 talk-back: names that overwrote an existing field (vs created a
        // new one), so a fat-fingered name reads as a clobber not a create.
        let updated: Vec<String> =
            set.iter().filter(|n| added_before.contains(*n)).cloned().collect();
        return Ok(ToolOutcome {
            result: json!({"set": set, "setCount": set.len(), "added": added, "updated": updated}),
            changed_doc_id: None,
            change_detail: None,
        });
    }

    // Cold path: JSON snapshot under optimistic concurrency.
    let outcome = mutate_with_retry(ctx, &parsed.doc_id, |doc| {
        let out = super::fields::set_fields_in_place(doc, &sets)?;
        stamp_doc_modified(doc, now_ms());
        Ok(out)
    })?;

    let updated: Vec<String> = outcome
        .set
        .iter()
        .filter(|n| !outcome.added.contains(n))
        .cloned()
        .collect();
    Ok(ToolOutcome {
        result: json!({
            "set": outcome.set,
            "setCount": outcome.set.len(),
            "added": outcome.added,
            "updated": updated,
        }),
        changed_doc_id: Some(parsed.doc_id.clone()),
        change_detail: None,
    })
}

/// Attach a non-empty `fixes` array to a tool result so the agent learns what
/// was healed / dropped / clamped (JP-312 talk-back). No-op when nothing was
/// adjusted, so a clean write stays a bare success (no empty `fixes` noise).
fn attach_fixes(result: &mut Value, fixes: &[ShapeFix]) {
    if fixes.is_empty() {
        return;
    }
    if let Some(obj) = result.as_object_mut() {
        obj.insert("fixes".into(), serde_json::to_value(fixes).unwrap_or(Value::Null));
    }
}

fn add_shape(ctx: &ToolContext, args: &Value) -> Result<ToolOutcome, String> {
    let parsed: AddShapeArgs =
        serde_json::from_value(args.clone()).map_err(invalid_args)?;

    reject_if_local(ctx, &parsed.doc_id)?;

    if let Some(err) = dsl_error(&parsed.shape) {
        return Err(err);
    }
    // Fixes derive from the input DSL, not the persistence path, so compute once
    // and attach to whichever path (live Y.Doc / JSON) ran.
    let fixes = dsl_fixes(&parsed.shape);
    let mut outcome = write_shape_live_or_json(
        ctx,
        &parsed.doc_id,
        &parsed.page_id,
        |handle, page_id| {
            let id = shape_id_or_gen(&parsed.shape);
            let mut items = [(id.clone(), build_shape_json(&parsed.shape, &id))];
            seat_connectors(&mut items, || handle.shapes_json(page_id));
            refuse_unreadable_blobs(ctx, &parsed.doc_id, || blobs_in_items(&items))?;
            let framed = handle.insert_shapes(page_id, &items)?;
            Ok((framed, json!({"id": id, "warning": Value::Null})))
        },
        |doc| {
            let warning = lock_warning(doc);
            let id = shape_id_or_gen(&parsed.shape);
            let mut items = [(id.clone(), build_shape_json(&parsed.shape, &id))];
            seat_connectors(&mut items, || json_page_shapes(doc, &parsed.page_id));
            let [(_, shape)] = items;
            append_shape_json_in_place(doc, &parsed.page_id, &id, shape)?;
            stamp_modified(doc, &parsed.page_id);
            Ok(json!({"id": id, "warning": warning}))
        },
    )?;
    attach_fixes(&mut outcome.result, &fixes);
    Ok(outcome)
}

fn stamp_modified(doc: &mut Value, page_id: &str) {
    let now = now_ms();
    if let Some(pages) = doc.get_mut("pages").and_then(|v| v.as_object_mut()) {
        if let Some(page) = pages.get_mut(page_id).and_then(|v| v.as_object_mut()) {
            page.insert("modifiedAt".into(), json!(now));
        }
    }
    if let Some(o) = doc.as_object_mut() {
        o.insert("modifiedAt".into(), json!(now));
    }
}

/// `docushark_add_file` (JP-430 E3). By dispatch time the transport preflight
/// has stored any `url`/`base64` source and injected its `blobRef`/
/// `mimeType`/`fileSize` — so this sync handler only validates the blob and
/// attaches a FileShape. It's also directly reachable with a caller-supplied
/// `blobRef` (attach-only: re-attach an already-stored blob, or the retry
/// path after an attach failure).
#[derive(Deserialize)]
struct AddFileArgs {
    #[serde(rename = "docId")]
    doc_id: DocId,
    #[serde(rename = "pageId")]
    page_id: String,
    #[serde(rename = "fileName")]
    file_name: String,
    #[serde(rename = "blobRef")]
    blob_ref: Option<String>,
    #[serde(rename = "mimeType")]
    mime_type: Option<String>,
    #[serde(rename = "fileSize")]
    file_size: Option<u64>,
    x: Option<f64>,
    y: Option<f64>,
    width: Option<f64>,
    height: Option<f64>,
    label: Option<String>,
}

/// Everything the async upload preflight must check BEFORE storing bytes
/// (JP-430 E3): the doc exists as a writable relay doc (not a local-mirror
/// doc), the caller may edit it (JP-370), and the target canvas page exists.
/// Failing here keeps an unauthorized or misaddressed call from leaving
/// orphan bytes in the store (they'd sit ACL'd-but-unreferenced until the
/// grace-gated sweep reclaims them).
pub(super) fn validate_add_file_target(
    ctx: &ToolContext,
    doc_id: &DocId,
    page_id: &str,
) -> Result<(), String> {
    reject_if_local(ctx, doc_id)?;
    ctx.ensure_doc_permission(doc_id, crate::server::permissions::Permission::Editor)?;
    let doc = ctx
        .relay
        .get_document(&ctx.workspace_id, doc_id)
        .map_err(|e| format!("ERR_DOC_NOT_FOUND: Document not found: {}", e))?;
    if doc
        .get("pages")
        .and_then(|p| p.get(page_id))
        .is_none()
    {
        return Err(format!("ERR_PAGE_NOT_FOUND: Canvas page '{}' not found", page_id));
    }
    Ok(())
}

fn add_file(ctx: &ToolContext, args: &Value) -> Result<ToolOutcome, String> {
    let parsed: AddFileArgs =
        serde_json::from_value(args.clone()).map_err(invalid_args)?;

    reject_if_local(ctx, &parsed.doc_id)?;
    let file_name = parsed.file_name.trim();
    if file_name.is_empty() || file_name.chars().any(char::is_control) {
        return Err("ERR_BAD_FILE_NAME: fileName must be non-empty printable text".into());
    }

    // The preflight injects `blobRef` for url/base64 sources; a bare dispatch
    // call reaches here only in attach-only form.
    let Some(blob_ref) = parsed.blob_ref.clone() else {
        return Err(
            "ERR_BAD_SOURCE: provide exactly one of url, base64, or blobRef".to_string(),
        );
    };
    if !crate::api::is_valid_blob_hash(&blob_ref) {
        return Err(
            "ERR_BAD_BLOB_REF: blobRef must be a 64-char lowercase SHA-256 hex digest \
             (take it from list_files or a file shape's blobRef)"
                .to_string(),
        );
    }
    // Attach-only gate: the blob must be in this workspace's store, and the
    // caller must be able to read it, or have sent its bytes in this call.
    // Decided here, before the document or page is looked up, in one check
    // with one answer for both (`may_attach_by_hash`): the opaque wording
    // never tells a caller whether a file they can't read is stored, and
    // neither do the code paths or what an invalid page does to them.
    if !may_attach_by_hash(ctx, &parsed.doc_id, &blob_ref) {
        return Err(err_file_not_found(&blob_ref));
    }
    let meta = ctx.blob_store.get_metadata(&ctx.workspace_id, &blob_ref);

    // Mime precedence: caller/preflight-resolved value, else the blob index
    // (when it recorded something real), else the extension guess — matching
    // the editor's extension-first fallback for octet-stream uploads
    // (FileImportService.ts).
    let mime = parsed
        .mime_type
        .clone()
        .filter(|m| !m.trim().is_empty())
        .or_else(|| {
            meta.as_ref()
                .map(|m| m.mime_type.clone())
                .filter(|m| m != "application/octet-stream")
        })
        .unwrap_or_else(|| mime_from_file_name(file_name).to_string());
    let size = parsed
        .file_size
        .or_else(|| meta.as_ref().map(|m| m.size))
        .unwrap_or(0);
    let category = detect_file_category(&mime, file_name);

    // Hand-built FileShape JSON — field-for-field what the editor's import
    // flow creates (FileImportService.ts / DEFAULT_FILE_SHAPE, Shape.ts).
    // Deliberately NOT routed through the DSL adapter: `file` stays
    // unauthorable via add_shape (blob integrity owns the write door).
    let id = format!("shape-{}", nanoid::nanoid!(10));
    let mut shape = json!({
        "id": id,
        "type": "file",
        "x": parsed.x.unwrap_or(0.0),
        "y": parsed.y.unwrap_or(0.0),
        "rotation": 0.0,
        "opacity": 1.0,
        "locked": false,
        "visible": true,
        "fill": "#f8fafc",
        "stroke": "#cbd5e1",
        "strokeWidth": 1.0,
        "width": parsed.width.unwrap_or(200.0),
        "height": parsed.height.unwrap_or(160.0),
        "blobRef": blob_ref,
        "fileName": file_name,
        "mimeType": mime,
        "fileSize": size,
        "fileCategory": category,
        "labelFontSize": 12.0,
        "labelColor": "#475569",
    });
    if let Some(label) = parsed.label.as_deref().map(str::trim).filter(|l| !l.is_empty()) {
        // The editor leaves `label` unset (render falls back to fileName);
        // only persist an explicit caller override.
        shape["label"] = json!(label);
    }
    stamp_provenance(&mut shape);

    let result = json!({
        "shapeId": id,
        "pageId": parsed.page_id,
        "blobRef": blob_ref,
        "fileName": file_name,
        "mimeType": mime,
        "sizeBytes": size,
        "fileCategory": category,
    });

    let outcome = write_shape_live_or_json(
        ctx,
        &parsed.doc_id,
        &parsed.page_id,
        |handle, page_id| {
            refuse_unreadable_blobs(ctx, &parsed.doc_id, || blobs_in(&shape))?;
            let framed = handle.insert_shapes(page_id, &[(id.clone(), shape.clone())])?;
            Ok((framed, result.clone()))
        },
        |doc| {
            append_shape_json_in_place(doc, &parsed.page_id, &id, shape.clone())?;
            stamp_modified(doc, &parsed.page_id);
            Ok(result.clone())
        },
    )
    .map_err(|e| {
        // Only an upload leaves bytes behind that the agent may not know of,
        // and a write the read rule refused fails the same way when sent again.
        if ctx.uploaded_blob.as_deref() != Some(blob_ref.as_str()) || e.starts_with("ERR_FILE_NOT_FOUND") {
            return e;
        }
        if holds_writes_to_blob_reads(ctx) {
            // The upload stands in for read access in its own call only, so a
            // bare blobRef could be refused: point at the call itself.
            format!("{e} (the file's bytes are stored; sending the same call again attaches it without storing a second copy)")
        } else {
            // The bytes are already stored; hand the agent the attach-only
            // retry handle so a transient failure doesn't force a re-upload.
            format!("{e} (the file's bytes are stored — retry with blobRef=\"{blob_ref}\" to attach without re-uploading)")
        }
    })?;

    // Register the blob reference NOW, additively. On the live path the JSON
    // body (and its save-path ref sync) lags until the next snapshot flatten;
    // on the cold path `mutate_with_retry` already synced the full set and
    // this union is a no-op. Best-effort: the write itself succeeded, and the
    // JP-127 grace shields the blob until the next full sync.
    if let Err(e) = ctx
        .blob_store
        .add_doc_ref(&ctx.workspace_id, parsed.doc_id.as_str(), &blob_ref)
    {
        log::warn!(
            "add_file: doc-ref registration failed for {}/{}: {}",
            parsed.doc_id.as_str(),
            blob_ref,
            e
        );
    }

    Ok(outcome)
}

#[derive(Deserialize)]
struct AddShapesArgs {
    #[serde(rename = "docId")]
    doc_id: DocId,
    #[serde(rename = "pageId")]
    page_id: String,
    shapes: Vec<DslShape>,
}

fn add_shapes(ctx: &ToolContext, args: &Value) -> Result<ToolOutcome, String> {
    let parsed: AddShapesArgs =
        serde_json::from_value(args.clone()).map_err(invalid_args)?;
    if parsed.shapes.is_empty() {
        return Err("ERR_INVALID_ARGS: 'shapes' must contain at least one entry".into());
    }

    reject_if_local(ctx, &parsed.doc_id)?;

    // Per-shape fixes, each tagged with its `shape` index so the agent can map a
    // fix back to the offending entry (ids in the result are in shape order).
    for (idx, s) in parsed.shapes.iter().enumerate() {
        if let Some(err) = dsl_error(s) {
            return Err(format!("{err} (shape {idx})"));
        }
    }
    let mut tagged_fixes: Vec<Value> = Vec::new();
    for (idx, s) in parsed.shapes.iter().enumerate() {
        for fix in dsl_fixes(s) {
            let mut v = serde_json::to_value(&fix).unwrap_or(Value::Null);
            if let Some(o) = v.as_object_mut() {
                o.insert("shape".into(), json!(idx));
            }
            tagged_fixes.push(v);
        }
    }
    let mut outcome = write_shape_live_or_json(
        ctx,
        &parsed.doc_id,
        &parsed.page_id,
        |handle, page_id| {
            // One transaction, single broadcast (atomic, unlike the JSON loop).
            let mut items = build_shape_batch(&parsed.shapes);
            seat_connectors(&mut items, || handle.shapes_json(page_id));
            let ids: Vec<String> = items.iter().map(|(id, _)| id.clone()).collect();
            refuse_unreadable_blobs(ctx, &parsed.doc_id, || blobs_in_items(&items))?;
            let framed = handle.insert_shapes(page_id, &items)?;
            Ok((framed, json!({"ids": ids, "warning": Value::Null})))
        },
        |doc| {
            let warning = lock_warning(doc);
            let mut items = build_shape_batch(&parsed.shapes);
            seat_connectors(&mut items, || json_page_shapes(doc, &parsed.page_id));
            let mut ids = Vec::with_capacity(items.len());
            for (idx, (id, shape)) in items.into_iter().enumerate() {
                match append_shape_json_in_place(doc, &parsed.page_id, &id, shape) {
                    Ok(()) => ids.push(id),
                    Err(e) => return Err(at_shape(idx, e)),
                }
            }
            stamp_modified(doc, &parsed.page_id);
            Ok(json!({"ids": ids, "warning": warning}))
        },
    )?;
    if !tagged_fixes.is_empty() {
        if let Some(o) = outcome.result.as_object_mut() {
            o.insert("fixes".into(), Value::Array(tagged_fixes));
        }
    }
    Ok(outcome)
}

/// Build every shape of a batch with its id, ready to seat and write.
fn build_shape_batch(shapes: &[DslShape]) -> Vec<(String, Value)> {
    shapes
        .iter()
        .map(|s| {
            let id = shape_id_or_gen(s);
            let shape = build_shape_json(s, &id);
            (id, shape)
        })
        .collect()
}

#[derive(Deserialize)]
struct ConnectArgs {
    #[serde(rename = "docId")]
    doc_id: DocId,
    #[serde(rename = "pageId")]
    page_id: String,
    #[serde(rename = "fromId")]
    from_id: String,
    #[serde(rename = "toId")]
    to_id: String,
    #[serde(rename = "fromAnchor")]
    from_anchor: Option<String>,
    #[serde(rename = "toAnchor")]
    to_anchor: Option<String>,
    label: Option<String>,
    /// "straight" (the default) or "orthogonal" (DSK-15).
    routing: Option<String>,
}

fn connect(ctx: &ToolContext, args: &Value) -> Result<ToolOutcome, String> {
    let parsed: ConnectArgs =
        serde_json::from_value(args.clone()).map_err(invalid_args)?;

    reject_if_local(ctx, &parsed.doc_id)?;
    let orthogonal = match parsed.routing.as_deref() {
        Some("straight") | None => false,
        Some("orthogonal") => true,
        Some(other) => {
            return Err(format!("ERR_INVALID_ARGS: Unknown routing '{}'; expected 'straight' or 'orthogonal'", other))
        }
    };
    let routing = if orthogonal { "orthogonal" } else { "straight" };

    let dsl = DslShape {
        library_type: None,
        props: None,
        kind: super::adapter::DslKind::Connector,
        x: 0.0,
        y: 0.0,
        w: None,
        h: None,
        text: parsed.label.clone(),
        style: None,
        id: None,
        icon_id: None,
        icon_display_mode: None,
        icon_size: None,
        start_shape_id: Some(parsed.from_id.clone()),
        end_shape_id: Some(parsed.to_id.clone()),
        start_anchor: parsed.from_anchor.clone(),
        end_anchor: parsed.to_anchor.clone(),
        start_arrow_style: None,
        end_arrow_style: None,
        // Straight stays unset, as connectors were stored before routing (JP-245).
        routing_mode: orthogonal.then(|| "orthogonal".to_string()),
        waypoints: None,
        label_position: None,
        x2: None,
        y2: None,
        unknown: serde_json::Map::new(),
    };

    write_shape_live_or_json(
        ctx,
        &parsed.doc_id,
        &parsed.page_id,
        |handle, page_id| {
            // Validate both endpoints exist on the live page before inserting.
            if !handle.has_shape(page_id, &parsed.from_id) {
                return Err(format!(
                    "ERR_SHAPE_NOT_FOUND: fromId '{}' does not exist on page '{}'",
                    parsed.from_id, parsed.page_id
                ));
            }
            if !handle.has_shape(page_id, &parsed.to_id) {
                return Err(format!(
                    "ERR_SHAPE_NOT_FOUND: toId '{}' does not exist on page '{}'",
                    parsed.to_id, parsed.page_id
                ));
            }
            let id = shape_id_or_gen(&dsl);
            let mut items = [(id.clone(), build_shape_json(&dsl, &id))];
            seat_connectors(&mut items, || handle.shapes_json(page_id));
            refuse_unreadable_blobs(ctx, &parsed.doc_id, || blobs_in_items(&items))?;
            let framed = handle.insert_shapes(page_id, &items)?;
            Ok((framed, json!({"id": id, "routing": routing, "warning": Value::Null})))
        },
        |doc| {
            // Validate the endpoints actually exist on the page before we mutate.
            let page = doc
                .get("pages")
                .and_then(|p| p.get(&parsed.page_id))
                .ok_or_else(|| format!("ERR_PAGE_NOT_FOUND: Canvas page '{}' not found", parsed.page_id))?;
            let shapes = page.get("shapes").ok_or("ERR_CORRUPT_DOCUMENT: Page has no shapes")?;
            if shapes.get(&parsed.from_id).is_none() {
                return Err(format!(
                    "ERR_SHAPE_NOT_FOUND: fromId '{}' does not exist on page '{}'",
                    parsed.from_id, parsed.page_id
                ));
            }
            if shapes.get(&parsed.to_id).is_none() {
                return Err(format!(
                    "ERR_SHAPE_NOT_FOUND: toId '{}' does not exist on page '{}'",
                    parsed.to_id, parsed.page_id
                ));
            }

            let warning = lock_warning(doc);
            let id = shape_id_or_gen(&dsl);
            let mut items = [(id.clone(), build_shape_json(&dsl, &id))];
            seat_connectors(&mut items, || json_page_shapes(doc, &parsed.page_id));
            let [(_, shape)] = items;
            append_shape_json_in_place(doc, &parsed.page_id, &id, shape)?;
            stamp_modified(doc, &parsed.page_id);
            Ok(json!({"id": id, "routing": routing, "warning": warning}))
        },
    )
}

#[derive(Deserialize)]
struct UpdateShapeArgs {
    #[serde(rename = "docId")]
    doc_id: DocId,
    #[serde(rename = "pageId")]
    page_id: String,
    id: String,
    patch: DslPatch,
}

fn update_shape(ctx: &ToolContext, args: &Value) -> Result<ToolOutcome, String> {
    let parsed: UpdateShapeArgs =
        serde_json::from_value(args.clone()).map_err(invalid_args)?;

    reject_if_local(ctx, &parsed.doc_id)?;

    // Unknown/invalid patch keys the agent supplied (dropped by apply_dsl_patch).
    // Reported on a successful patch; a patch of ONLY unknown keys still errors
    // "did not specify any updatable fields" below — already non-silent.
    let fixes = dsl_patch_fixes(&parsed.patch);
    let mut outcome = write_shape_live_or_json(
        ctx,
        &parsed.doc_id,
        &parsed.page_id,
        |handle, page_id| {
            // Read the live shape, merge the patch, overwrite + broadcast.
            // Read-then-write across two short txns; field-level last-write-wins,
            // inherent to a concurrent edit on the same shape.
            let mut shape = handle.get_shape_json(page_id, &parsed.id).ok_or_else(|| {
                format!("ERR_SHAPE_NOT_FOUND: Shape '{}' not found on page '{}'", parsed.id, parsed.page_id)
            })?;
            let held = blobs_in(&shape);
            let changed = apply_dsl_patch(&mut shape, &parsed.patch);
            if changed.is_empty() {
                return Err("ERR_INVALID_ARGS: Patch did not specify any updatable fields".into());
            }
            stamp_provenance(&mut shape);
            refuse_unreadable_blobs(ctx, &parsed.doc_id, || blobs_added(blobs_in(&shape), &held))?;
            let framed = handle.overwrite_shape(page_id, &parsed.id, shape)?;
            Ok((framed, json!({"id": parsed.id, "changed": changed, "warning": Value::Null})))
        },
        |doc| {
            let warning = lock_warning(doc);
            let pages = doc
                .get_mut("pages")
                .and_then(|v| v.as_object_mut())
                .ok_or("ERR_CORRUPT_DOCUMENT: Document missing 'pages'")?;
            let page = pages
                .get_mut(&parsed.page_id)
                .and_then(|v| v.as_object_mut())
                .ok_or_else(|| format!("ERR_PAGE_NOT_FOUND: Canvas page '{}' not found", parsed.page_id))?;
            let shapes = page
                .get_mut("shapes")
                .and_then(|v| v.as_object_mut())
                .ok_or("ERR_CORRUPT_DOCUMENT: Page 'shapes' is not an object")?;
            let shape = shapes.get_mut(&parsed.id).ok_or_else(|| {
                format!("ERR_SHAPE_NOT_FOUND: Shape '{}' not found on page '{}'", parsed.id, parsed.page_id)
            })?;

            let changed = apply_dsl_patch(shape, &parsed.patch);
            if changed.is_empty() {
                return Err("ERR_INVALID_ARGS: Patch did not specify any updatable fields".into());
            }
            stamp_provenance(shape);

            stamp_modified(doc, &parsed.page_id);
            Ok(json!({"id": parsed.id, "changed": changed, "warning": warning}))
        },
    )?;
    attach_fixes(&mut outcome.result, &fixes);
    Ok(outcome)
}

/// All that goes when `targets` do, each id once: the targets, what's in the
/// groups among them (however deep), then every connector attached to any of
/// those. So a delete leaves no connector pointing at a shape that's gone, and
/// none of a group's shapes, which the editor would draw on their own.
///
/// A shape can be in two groups: pasting a group once made a second one around
/// the same shapes. It goes with the last of them.
fn cascade_delete_ids(shapes: &serde_json::Map<String, Value>, targets: &[String]) -> Vec<String> {
    let field = |id: &str, name: &str| shapes.get(id).and_then(|shape| shape.get(name));
    let is = |id: &str, kind: &str| field(id, "type").and_then(Value::as_str) == Some(kind);
    let children = |id: &str| -> Vec<String> {
        let held = field(id, "childIds").and_then(Value::as_array).filter(|_| is(id, "group"));
        held.into_iter().flatten().filter_map(Value::as_str).map(String::from).collect()
    };
    let mut going = std::collections::HashSet::new();
    let mut ids: Vec<String> = targets.iter().filter(|id| going.insert(id.to_string())).cloned().collect();
    let asked = going.clone();
    // Walked as it grows, so this reaches groups within groups, and ends for a
    // damaged one that holds itself. The same goes for the groups that stay.
    let mut at = 0;
    while at < ids.len() {
        let found = children(&ids[at]);
        ids.extend(found.into_iter().filter(|child| shapes.contains_key(child) && going.insert(child.clone())));
        at += 1;
    }
    let mut staying: Vec<String> = shapes.keys().filter(|id| !going.contains(*id)).cloned().collect();
    let mut at = 0;
    while at < staying.len() {
        let kept = children(&staying[at]);
        staying.extend(kept.into_iter().filter(|child| !asked.contains(child) && going.remove(child)));
        at += 1;
    }
    ids.retain(|id| going.contains(id));
    let attached: Vec<String> = shapes
        .keys()
        .filter(|id| !going.contains(*id) && is(id, "connector"))
        .filter(|id| {
            ["startShapeId", "endShapeId"]
                .iter()
                .any(|end| field(id, end).and_then(Value::as_str).is_some_and(|shape| going.contains(shape)))
        })
        .cloned()
        .collect();
    ids.extend(attached);
    ids
}

#[derive(Deserialize)]
struct DeleteShapeArgs {
    #[serde(rename = "docId")]
    doc_id: DocId,
    #[serde(rename = "pageId")]
    page_id: String,
    id: String,
}

fn delete_shape(ctx: &ToolContext, args: &Value) -> Result<ToolOutcome, String> {
    let parsed: DeleteShapeArgs =
        serde_json::from_value(args.clone()).map_err(invalid_args)?;
    reject_if_local(ctx, &parsed.doc_id)?;

    write_shape_live_or_json(
        ctx,
        &parsed.doc_id,
        &parsed.page_id,
        |handle, page_id| {
            // Cascade against the live shapes, delete + broadcast.
            if !handle.has_shape(page_id, &parsed.id) {
                return Err(format!(
                    "ERR_SHAPE_NOT_FOUND: Shape '{}' not found on page '{}'",
                    parsed.id, parsed.page_id
                ));
            }
            let ids = cascade_delete_ids(&handle.shapes_json(page_id), std::slice::from_ref(&parsed.id));
            let framed = handle.delete_shapes(page_id, &ids)?;
            Ok((framed, json!({"deleted": ids})))
        },
        |doc| {
            let page = doc
                .get_mut("pages")
                .and_then(|v| v.as_object_mut())
                .and_then(|pages| pages.get_mut(&parsed.page_id))
                .and_then(|p| p.as_object_mut())
                .ok_or_else(|| format!("ERR_PAGE_NOT_FOUND: Canvas page '{}' not found", parsed.page_id))?;
            let shapes = page
                .get("shapes")
                .and_then(|v| v.as_object())
                .ok_or("ERR_CORRUPT_DOCUMENT: Page 'shapes' is not an object")?;
            if !shapes.contains_key(&parsed.id) {
                return Err(format!(
                    "ERR_SHAPE_NOT_FOUND: Shape '{}' not found on page '{}'",
                    parsed.id, parsed.page_id
                ));
            }
            let ids = cascade_delete_ids(shapes, std::slice::from_ref(&parsed.id));
            if let Some(shapes_mut) = page.get_mut("shapes").and_then(|v| v.as_object_mut()) {
                for did in &ids {
                    shapes_mut.remove(did);
                }
            }
            if let Some(order) = page.get_mut("shapeOrder").and_then(|v| v.as_array_mut()) {
                order.retain(|v| v.as_str().is_none_or(|s| !ids.iter().any(|d| d == s)));
            }
            stamp_modified(doc, &parsed.page_id);
            Ok(json!({"deleted": ids}))
        },
    )
}

#[derive(Deserialize)]
struct DeleteShapesArgs {
    #[serde(rename = "docId")]
    doc_id: DocId,
    #[serde(rename = "pageId")]
    page_id: String,
    ids: Vec<String>,
}

/// Bounds on a bulk call's ids (DSK-69): at least one, at most this many.
const MAX_BULK_IDS: usize = 2000;

/// The ids once each, in the order given; an error for none or too many.
fn bulk_ids(ids: &[String]) -> Result<Vec<String>, String> {
    if ids.is_empty() {
        return Err("ERR_INVALID_ARGS: 'ids' must name at least one shape".into());
    }
    if ids.len() > MAX_BULK_IDS {
        return Err(format!("ERR_INVALID_ARGS: too many ids ({}); max {MAX_BULK_IDS}", ids.len()));
    }
    let mut seen = std::collections::HashSet::new();
    Ok(ids.iter().filter(|id| seen.insert(id.as_str())).cloned().collect())
}

fn shapes_not_found(missing: &[&str], page_id: &str) -> String {
    format!(
        "ERR_SHAPE_NOT_FOUND: {} shape(s) not on page '{}': {}; nothing was changed",
        missing.len(),
        page_id,
        missing.join(", ")
    )
}

fn delete_shapes(ctx: &ToolContext, args: &Value) -> Result<ToolOutcome, String> {
    let parsed: DeleteShapesArgs =
        serde_json::from_value(args.clone()).map_err(invalid_args)?;
    reject_if_local(ctx, &parsed.doc_id)?;
    let targets = bulk_ids(&parsed.ids)?;

    write_shape_live_or_json(
        ctx,
        &parsed.doc_id,
        &parsed.page_id,
        |handle, page_id| {
            let missing: Vec<&str> =
                targets.iter().map(String::as_str).filter(|id| !handle.has_shape(page_id, id)).collect();
            if !missing.is_empty() {
                return Err(shapes_not_found(&missing, &parsed.page_id));
            }
            // One transaction and one broadcast for the lot.
            let ids = cascade_delete_ids(&handle.shapes_json(page_id), &targets);
            let framed = handle.delete_shapes(page_id, &ids)?;
            Ok((framed, json!({"deleted": ids})))
        },
        |doc| {
            let page = doc
                .get_mut("pages")
                .and_then(|v| v.as_object_mut())
                .and_then(|pages| pages.get_mut(&parsed.page_id))
                .and_then(|p| p.as_object_mut())
                .ok_or_else(|| format!("ERR_PAGE_NOT_FOUND: Canvas page '{}' not found", parsed.page_id))?;
            let shapes = page
                .get("shapes")
                .and_then(|v| v.as_object())
                .ok_or("ERR_CORRUPT_DOCUMENT: Page 'shapes' is not an object")?;
            let missing: Vec<&str> =
                targets.iter().map(String::as_str).filter(|id| !shapes.contains_key(*id)).collect();
            if !missing.is_empty() {
                return Err(shapes_not_found(&missing, &parsed.page_id));
            }
            let ids = cascade_delete_ids(shapes, &targets);
            if let Some(shapes_mut) = page.get_mut("shapes").and_then(|v| v.as_object_mut()) {
                for did in &ids {
                    shapes_mut.remove(did);
                }
            }
            if let Some(order) = page.get_mut("shapeOrder").and_then(|v| v.as_array_mut()) {
                order.retain(|v| v.as_str().is_none_or(|s| !ids.iter().any(|d| d == s)));
            }
            stamp_modified(doc, &parsed.page_id);
            Ok(json!({"deleted": ids}))
        },
    )
}

#[derive(Deserialize)]
struct RestackShapesArgs {
    #[serde(rename = "docId")]
    doc_id: DocId,
    #[serde(rename = "pageId")]
    page_id: String,
    ids: Vec<String>,
    position: String,
    #[serde(rename = "relativeTo")]
    relative_to: Option<String>,
}

/// The block's place from the call's 'position' and 'relativeTo'.
fn order_place(position: &str, relative_to: Option<&String>, ids: &[String]) -> Result<crate::sync::OrderPlace, String> {
    use crate::sync::OrderPlace;
    let anchor = || -> Result<String, String> {
        let a = relative_to.ok_or_else(|| format!("ERR_INVALID_ARGS: position '{position}' needs 'relativeTo'"))?;
        if ids.iter().any(|id| id == a) {
            return Err(format!("ERR_INVALID_ARGS: 'relativeTo' ('{a}') can't be one of the shapes being moved"));
        }
        Ok(a.clone())
    };
    match position {
        "front" => Ok(OrderPlace::Front),
        "back" => Ok(OrderPlace::Back),
        "above" => Ok(OrderPlace::Above(anchor()?)),
        "below" => Ok(OrderPlace::Below(anchor()?)),
        other => Err(format!("ERR_INVALID_ARGS: 'position' must be front, back, above or below; got '{other}'")),
    }
}

fn restack_shapes(ctx: &ToolContext, args: &Value) -> Result<ToolOutcome, String> {
    let parsed: RestackShapesArgs =
        serde_json::from_value(args.clone()).map_err(invalid_args)?;
    reject_if_local(ctx, &parsed.doc_id)?;
    let ids = bulk_ids(&parsed.ids)?;
    let place = order_place(&parsed.position, parsed.relative_to.as_ref(), &ids)?;
    let needed: Vec<&str> = ids.iter().map(String::as_str).chain(parsed.relative_to.as_deref()).collect();
    let result = json!({"pageId": parsed.page_id, "moved": ids, "position": parsed.position});

    // Live path: an in-place move in the live order, then one broadcast.
    if let Some(handle) = resident_handle(ctx, &parsed.doc_id) {
        let order = handle.shape_order(&parsed.page_id);
        let missing: Vec<&str> = needed.iter().copied().filter(|id| !order.iter().any(|o| o == id)).collect();
        if !missing.is_empty() {
            return Err(shapes_not_found(&missing, &parsed.page_id));
        }
        let framed = handle.move_in_shape_order(&parsed.page_id, &ids, &place);
        ctx.broadcast_update(&parsed.doc_id, framed);
        return Ok(ToolOutcome { result, changed_doc_id: None, change_detail: None });
    }

    // Cold path.
    mutate_with_retry(ctx, &parsed.doc_id, |doc| {
        let page = doc
            .get_mut("pages")
            .and_then(|v| v.as_object_mut())
            .and_then(|pages| pages.get_mut(&parsed.page_id))
            .and_then(|p| p.as_object_mut())
            .ok_or_else(|| format!("ERR_PAGE_NOT_FOUND: Canvas page '{}' not found", parsed.page_id))?;
        let current: Vec<String> = page
            .get("shapeOrder")
            .and_then(|v| v.as_array())
            .map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect())
            .unwrap_or_default();
        let missing: Vec<&str> = needed.iter().copied().filter(|id| !current.iter().any(|o| o == id)).collect();
        if !missing.is_empty() {
            return Err(shapes_not_found(&missing, &parsed.page_id));
        }
        page.insert("shapeOrder".into(), json!(crate::sync::restacked(&current, &ids, &place)));
        stamp_modified(doc, &parsed.page_id);
        Ok(())
    })?;
    Ok(ToolOutcome { result, changed_doc_id: Some(parsed.doc_id), change_detail: None })
}

#[derive(Deserialize)]
struct DeleteProsePageArgs {
    #[serde(rename = "docId")]
    doc_id: DocId,
    #[serde(rename = "pageId")]
    page_id: String,
}

fn delete_prose_page(ctx: &ToolContext, args: &Value) -> Result<ToolOutcome, String> {
    let parsed: DeleteProsePageArgs =
        serde_json::from_value(args.clone()).map_err(invalid_args)?;
    reject_if_local(ctx, &parsed.doc_id)?;

    // The prose page list is the source of truth (JSON; not CRDT-synced), so the
    // removal is always a JSON write under optimistic concurrency.
    mutate_with_retry(ctx, &parsed.doc_id, |doc| {
        let rtp = rich_text_pages_mut(doc)?;
        let exists = rtp
            .get("pages")
            .and_then(|v| v.as_object())
            .is_some_and(|p| p.contains_key(&parsed.page_id));
        if !exists {
            return Err(format!("ERR_PAGE_NOT_FOUND: Prose page '{}' not found", parsed.page_id));
        }
        let order_len = rtp
            .get("pageOrder")
            .and_then(|v| v.as_array())
            .map_or(0, Vec::len);
        if order_len <= 1 {
            return Err(
                "ERR_LAST_PAGE: Cannot delete the last prose page; a document keeps at least one".into(),
            );
        }
        if let Some(pages) = rtp.get_mut("pages").and_then(|v| v.as_object_mut()) {
            pages.remove(&parsed.page_id);
        }
        if let Some(order) = rtp.get_mut("pageOrder").and_then(|v| v.as_array_mut()) {
            order.retain(|v| v.as_str() != Some(parsed.page_id.as_str()));
        }
        // Repoint activePageId if it was the deleted page.
        if rtp.get("activePageId").and_then(|v| v.as_str()) == Some(parsed.page_id.as_str()) {
            let next = rtp
                .get("pageOrder")
                .and_then(|v| v.as_array())
                .and_then(|a| a.first())
                .and_then(|v| v.as_str())
                .map(String::from);
            if let Some(next) = next {
                rtp.insert("activePageId".into(), json!(next));
            }
        }
        stamp_doc_modified(doc, now_ms());
        Ok(())
    })?;

    // If resident, blank the live fragment AND remove the tab from the live
    // `prosePages` list (JP-339), so a connected client's view of the page clears
    // and the tab disappears immediately — no reload.
    if let Some(handle) = resident_handle(ctx, &parsed.doc_id) {
        let framed = handle.clear_prose(&parsed.page_id);
        ctx.broadcast_update(&parsed.doc_id, framed);
        let framed = handle.remove_prose_page(&parsed.page_id);
        ctx.broadcast_update(&parsed.doc_id, framed);
    }

    Ok(ToolOutcome {
        result: json!({"deleted": parsed.page_id}),
        changed_doc_id: Some(parsed.doc_id),
        change_detail: None,
    })
}

/// Validate that `requested` is a permutation of `current` — same ids, none
/// missing, added, or duplicated. Shared by `reorder_shapes`/`reorder_prose_pages`.
fn validate_order(current: &[String], requested: &[String], what: &str) -> Result<(), String> {
    let mut a = current.to_vec();
    a.sort();
    let mut b = requested.to_vec();
    b.sort();
    if a == b {
        Ok(())
    } else {
        Err(format!(
            "order must be a permutation of the current {what} ids ({} ids); got {} — check for \
             missing, extra, or duplicate ids",
            current.len(),
            requested.len()
        ))
    }
}

#[derive(Deserialize)]
struct ReorderShapesArgs {
    #[serde(rename = "docId")]
    doc_id: DocId,
    #[serde(rename = "pageId")]
    page_id: String,
    order: Vec<String>,
}

fn reorder_shapes(ctx: &ToolContext, args: &Value) -> Result<ToolOutcome, String> {
    let parsed: ReorderShapesArgs =
        serde_json::from_value(args.clone()).map_err(invalid_args)?;
    reject_if_local(ctx, &parsed.doc_id)?;

    // Live path: validate against the live z-order for this page, then apply +
    // broadcast (any page is live, JP-340).
    if let Some(handle) = resident_handle(ctx, &parsed.doc_id) {
        validate_order(&handle.shape_order(&parsed.page_id), &parsed.order, "shape")?;
        let framed = handle.set_shape_order(&parsed.page_id, &parsed.order);
        ctx.broadcast_update(&parsed.doc_id, framed);
        return Ok(ToolOutcome {
            result: json!({"pageId": parsed.page_id, "ok": true}),
            changed_doc_id: None,
            change_detail: None,
        });
    }

    // Cold path.
    mutate_with_retry(ctx, &parsed.doc_id, |doc| {
        let page = doc
            .get_mut("pages")
            .and_then(|v| v.as_object_mut())
            .and_then(|pages| pages.get_mut(&parsed.page_id))
            .and_then(|p| p.as_object_mut())
            .ok_or_else(|| format!("ERR_PAGE_NOT_FOUND: Canvas page '{}' not found", parsed.page_id))?;
        let current: Vec<String> = page
            .get("shapeOrder")
            .and_then(|v| v.as_array())
            .map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect())
            .unwrap_or_default();
        validate_order(&current, &parsed.order, "shape")?;
        page.insert("shapeOrder".into(), json!(parsed.order));
        stamp_modified(doc, &parsed.page_id);
        Ok(())
    })?;

    Ok(ToolOutcome {
        result: json!({"pageId": parsed.page_id, "ok": true}),
        changed_doc_id: Some(parsed.doc_id),
        change_detail: None,
    })
}

#[derive(Deserialize)]
struct ReorderProsePagesArgs {
    #[serde(rename = "docId")]
    doc_id: DocId,
    order: Vec<String>,
}

fn reorder_prose_pages(ctx: &ToolContext, args: &Value) -> Result<ToolOutcome, String> {
    let parsed: ReorderProsePagesArgs =
        serde_json::from_value(args.clone()).map_err(invalid_args)?;
    reject_if_local(ctx, &parsed.doc_id)?;

    // The prose page list is JSON-only (not CRDT-synced, JP-171), so this is
    // always a JSON write; a connected editor's tab order updates on reload.
    mutate_with_retry(ctx, &parsed.doc_id, |doc| {
        let rtp = rich_text_pages_mut(doc)?;
        let current: Vec<String> = rtp
            .get("pageOrder")
            .and_then(|v| v.as_array())
            .map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect())
            .unwrap_or_default();
        validate_order(&current, &parsed.order, "prose page")?;
        rtp.insert("pageOrder".into(), json!(parsed.order));
        // Keep each page's numeric `order` field consistent with the new index.
        if let Some(pages) = rtp.get_mut("pages").and_then(|v| v.as_object_mut()) {
            for (i, id) in parsed.order.iter().enumerate() {
                if let Some(page) = pages.get_mut(id).and_then(|v| v.as_object_mut()) {
                    page.insert("order".into(), json!(i));
                }
            }
        }
        stamp_doc_modified(doc, now_ms());
        Ok(())
    })?;

    // JP-339: push the new tab order to connected clients live (no reload).
    if let Some(handle) = resident_handle(ctx, &parsed.doc_id) {
        let framed = handle.set_prose_page_order(&parsed.order);
        ctx.broadcast_update(&parsed.doc_id, framed);
    }

    Ok(ToolOutcome {
        result: json!({"order": parsed.order, "ok": true}),
        changed_doc_id: Some(parsed.doc_id),
        change_detail: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use tempfile::TempDir;

    /// JP-355: Claude.ai's hosted connector validates every advertised tool name
    /// against `^[a-zA-Z0-9_-]{1,64}$`. The relay originally namespaced tools
    /// with a dot (`docushark.add_shape`), which that regex rejects — breaking
    /// the whole connector. This test is the contract: no tool name may contain
    /// a character outside the allowed set, exceed 64 bytes, or drop the
    /// `docushark_` prefix.
    #[test]
    fn tool_names_match_connector_pattern() {
        for d in descriptors() {
            let ok = !d.name.is_empty()
                && d.name.len() <= 64
                && d.name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
            assert!(ok, "tool name violates connector pattern: {}", d.name);
            // Lock the convention so no future tool reintroduces a dotted separator.
            assert!(
                d.name.starts_with("docushark_"),
                "tool must use the docushark_ prefix: {}",
                d.name
            );
        }
    }

    #[test]
    fn next_default_page_name_matches_ts_twin() {
        let n = |base, names: &[&str]| next_default_page_name(base, names.iter().copied());

        // First page → bare base.
        assert_eq!(n(CANVAS_PAGE_BASE, &[]), "Canvas");
        assert_eq!(n(PROSE_PAGE_BASE, &[]), "Prose");
        // Bare base present → p.2.
        assert_eq!(n("Canvas", &["Canvas"]), "Canvas p.2");
        // Continue a sequence.
        assert_eq!(n("Prose", &["Prose", "Prose p.2", "Prose p.3"]), "Prose p.4");
        // Monotonic max+1 — a deleted number is never reused.
        assert_eq!(n("Prose", &["Prose", "Prose p.3"]), "Prose p.4");
        // Non-matching names ignored.
        assert_eq!(n("Prose", &["Intro", "Appendix"]), "Prose");
        assert_eq!(n("Prose", &["Intro", "Prose p.2"]), "Prose p.3");
        // Canvas and prose counters are independent.
        let mixed = &["Canvas", "Prose", "Prose p.2"];
        assert_eq!(n("Canvas", mixed), "Canvas p.2");
        assert_eq!(n("Prose", mixed), "Prose p.3");
        // Non-integer / zero suffixes don't match.
        assert_eq!(n("Prose", &["Prose p.x", "Prose p.0", "Prose p.2.5"]), "Prose");
    }

    struct Fixture {
        relay: Arc<DocumentStore>,
        blob_store: Arc<BlobStore>,
        local: Arc<LocalDocumentMirror>,
        registry: Arc<DocRegistry>,
        broadcasts: Arc<std::sync::Mutex<Vec<(WorkspaceId, DocId, Vec<u8>)>>>,
        on_doc_update: Arc<OnDocUpdate>,
        deletions: Arc<std::sync::Mutex<Vec<(WorkspaceId, DocId, Option<crate::server::documents::DocumentMetadata>)>>>,
        on_doc_deleted: Arc<DocDeletedSink>,
    }

    impl Fixture {
        fn ctx(&self, local_enabled: bool) -> ToolContext<'_> {
            ToolContext {
                relay: &self.relay,
                blob_store: &self.blob_store,
                s3: None,
                blob_url_ttl_secs: 300,
                quota_bytes: None,
                max_blob_bytes: crate::config::DEFAULT_MAX_BLOB_BYTES,
                max_doc_bytes: None,
                local: &self.local,
                local_enabled,
                workspace_id: WorkspaceId::single_tenant(),
                // JP-370: tool tests run as the static/local context (no user
                // identity, enforcement off) → the gate is a no-op, matching
                // the loopback-token semantics.
                user_id: None,
                user_role: None,
                enforce_private_docs: false,
                registry: &self.registry,
                on_doc_update: &*self.on_doc_update,
                on_doc_deleted: &self.on_doc_deleted,
                uploaded_blob: None,
            }
        }

        /// JP-370: a ToolContext as a specific JWT-authed user with the
        /// per-document gate enabled (vs `ctx`'s static-token, gate-off shape).
        fn ctx_as(
            &self,
            user_id: &str,
            role: crate::auth::WorkspaceRole,
            enforce: bool,
        ) -> ToolContext<'_> {
            ToolContext {
                relay: &self.relay,
                blob_store: &self.blob_store,
                s3: None,
                blob_url_ttl_secs: 300,
                quota_bytes: None,
                max_blob_bytes: crate::config::DEFAULT_MAX_BLOB_BYTES,
                max_doc_bytes: None,
                local: &self.local,
                local_enabled: false,
                workspace_id: WorkspaceId::single_tenant(),
                user_id: Some(user_id.to_string()),
                user_role: Some(role),
                enforce_private_docs: enforce,
                registry: &self.registry,
                on_doc_update: &*self.on_doc_update,
                on_doc_deleted: &self.on_doc_deleted,
                uploaded_blob: None,
            }
        }

        /// Hydrate a relay doc into the registry so it counts as "live"
        /// (resident on its active page) — exercises the JP-35 Y.Doc path.
        fn make_resident(&self, doc_id: &str) -> Arc<DocHandle> {
            let ws = WorkspaceId::single_tenant();
            let doc_id = DocId::from_http_path(doc_id.to_string()).unwrap();
            let json = self.relay.get_document(&ws, &doc_id).unwrap();
            self.registry.ensure(&ws, &doc_id, &json, None, false)
        }

        /// (ws, doc, framed) updates pushed on the live broadcast path.
        fn broadcasts(&self) -> Vec<(WorkspaceId, DocId, Vec<u8>)> {
            self.broadcasts.lock().unwrap().clone()
        }

        /// (ws, doc) ids the `delete_document` post-delete sink fired for.
        fn deletions(&self) -> Vec<(WorkspaceId, DocId, Option<crate::server::documents::DocumentMetadata>)> {
            self.deletions.lock().unwrap().clone()
        }
    }

    fn make_doc(doc_id: &str, page_id: &str, name: &str) -> Value {
        json!({
            "id": doc_id,
            "name": name,
            "version": 1,
            "createdAt": 1u64,
            "modifiedAt": 1u64,
            "activePageId": page_id,
            "pageOrder": [page_id],
            "pages": {
                page_id: {
                    "id": page_id,
                    "name": "Page 1",
                    "shapes": {},
                    "shapeOrder": [],
                    "createdAt": 1u64,
                    "modifiedAt": 1u64,
                }
            }
        })
    }

    fn seed(dir: &PathBuf) -> Fixture {
        let registry = Arc::new(DocRegistry::new());
        // As the server wires them: a delete closes the document's live state.
        let mut store = DocumentStore::new(dir.clone());
        store.set_live_documents(registry.clone());
        let relay = Arc::new(store);
        let blob_store = Arc::new(BlobStore::new(dir.clone()));
        let local = Arc::new(LocalDocumentMirror::new(dir.clone()));
        relay.save_document(&WorkspaceId::single_tenant(), make_doc("doc1", "p1", "Relay Doc")).unwrap();
        let broadcasts = Arc::new(std::sync::Mutex::new(Vec::new()));
        let sink = broadcasts.clone();
        let on_doc_update: Arc<OnDocUpdate> =
            Arc::new(move |ws: &WorkspaceId, doc: &DocId, framed: Vec<u8>| {
                sink.lock().unwrap().push((ws.clone(), doc.clone(), framed));
            });
        let deletions = Arc::new(std::sync::Mutex::new(Vec::new()));
        let del_sink = deletions.clone();
        let on_doc_deleted: Arc<DocDeletedSink> =
            Arc::new(move |ws: &WorkspaceId, doc: &DocId, former| {
                del_sink.lock().unwrap().push((ws.clone(), doc.clone(), former));
            });
        Fixture { relay, blob_store, local, registry, broadcasts, on_doc_update, deletions, on_doc_deleted }
    }

    // ---- JP-35: live Y.Doc write path ----

    #[test]
    fn add_shape_live_mutates_ydoc_broadcasts_and_skips_json() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let handle = f.make_resident("doc1");

        let out = dispatch(
            &f.ctx(true),
            "docushark_add_shape",
            &json!({"docId": "doc1", "pageId": "p1",
                    "shape": {"kind": "rectangle", "x": 5.0, "y": 6.0}}),
        )
        .unwrap();
        let id = out.result["id"].as_str().unwrap().to_string();

        // Applied to the live Y.Doc, provenance-stamped.
        assert!(handle.has_shape("p1", &id), "shape applied to the live Y.Doc");
        let shape = handle.get_shape_json("p1", &id).unwrap();
        assert_eq!(shape["provenance"]["source"], "mcp");
        assert!(shape["provenance"]["at"].as_u64().unwrap() > 0);

        // One CRDT delta broadcast to (single_tenant, doc1), MESSAGE_SYNC-framed.
        let bc = f.broadcasts();
        assert_eq!(bc.len(), 1, "exactly one broadcast");
        assert_eq!(bc[0].1.as_str(), "doc1");
        assert!(!bc[0].2.is_empty());

        // JSON snapshot is NOT rewritten on the live path (sweeper persists it),
        // and changed_doc_id is None so transport won't also fire DocEvent.
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("doc1".to_string()).unwrap();
        let json = f.relay.get_document(&ws, &doc_id).unwrap();
        assert_eq!(
            json["pages"]["p1"]["shapes"].as_object().unwrap().len(),
            0,
            "live write must not touch the JSON store"
        );
        assert!(out.changed_doc_id.is_none());
    }

    #[test]
    fn update_shape_live_patches_ydoc_and_broadcasts() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let handle = f.make_resident("doc1");

        dispatch(
            &f.ctx(true),
            "docushark_add_shape",
            &json!({"docId": "doc1", "pageId": "p1",
                    "shape": {"kind": "rectangle", "x": 1.0, "y": 2.0, "id": "s1"}}),
        )
        .unwrap();

        let out = dispatch(
            &f.ctx(true),
            "docushark_update_shape",
            &json!({"docId": "doc1", "pageId": "p1", "id": "s1", "patch": {"x": 99.0}}),
        )
        .unwrap();
        assert!(out.result["changed"]
            .as_array()
            .unwrap()
            .iter()
            .any(|c| c == "x"));

        let shape = handle.get_shape_json("p1", "s1").unwrap();
        assert_eq!(shape["x"].as_f64(), Some(99.0));
        assert_eq!(shape["provenance"]["source"], "mcp");
        assert_eq!(f.broadcasts().len(), 2, "add + update each broadcast once");
        assert!(out.changed_doc_id.is_none());
    }

    // ---- JP-246: lifecycle/utility tools ----

    #[test]
    fn cascade_delete_ids_includes_referencing_connectors() {
        let shapes: serde_json::Map<String, Value> = serde_json::from_value(json!({
            "s1": {"id": "s1", "type": "rectangle"},
            "s2": {"id": "s2", "type": "rectangle"},
            "c1": {"id": "c1", "type": "connector", "startShapeId": "s1", "endShapeId": "s2"},
            "c2": {"id": "c2", "type": "connector", "startShapeId": "s2", "endShapeId": "s3"}
        }))
        .unwrap();

        let mut ids = cascade_delete_ids(&shapes, &["s1".into()]);
        ids.sort();
        assert_eq!(ids, vec!["c1".to_string(), "s1".to_string()]);

        // s2 is referenced by both connectors.
        let mut ids2 = cascade_delete_ids(&shapes, &["s2".into()]);
        ids2.sort();
        assert_eq!(ids2, vec!["c1".to_string(), "c2".to_string(), "s2".to_string()]);

        // A shape no connector touches deletes alone.
        assert_eq!(cascade_delete_ids(&shapes, &["s9".into()]), vec!["s9".to_string()]);
    }

    #[test]
    fn a_shape_in_two_groups_goes_with_the_last_of_them() {
        // Pasting `g` once made `copy`, around the same shapes and the same inner group.
        let shapes: serde_json::Map<String, Value> = serde_json::from_value(json!({
            "a": {"id": "a", "type": "rectangle"},
            "b": {"id": "b", "type": "rectangle"},
            "c": {"id": "c", "type": "connector", "startShapeId": "a", "endShapeId": "b"},
            "inner": {"id": "inner", "type": "group", "childIds": ["b"]},
            "g": {"id": "g", "type": "group", "childIds": ["a", "inner"]},
            "copy": {"id": "copy", "type": "group", "childIds": ["a", "inner"]}
        }))
        .unwrap();
        let going = |targets: &[&str]| {
            let targets: Vec<String> = targets.iter().map(|id| id.to_string()).collect();
            let mut ids = cascade_delete_ids(&shapes, &targets);
            ids.sort();
            ids
        };
        assert_eq!(going(&["copy"]), ["copy"]);
        assert_eq!(going(&["copy", "g"]), ["a", "b", "c", "copy", "g", "inner"]);
        // Asked for by name, a shape goes whoever holds it, and its connectors with it.
        assert_eq!(going(&["copy", "a"]), ["a", "c", "copy"]);
    }

    #[test]
    fn delete_shape_live_cascades_connectors_and_broadcasts() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let handle = f.make_resident("doc1");

        dispatch(
            &f.ctx(true),
            "docushark_add_shapes",
            &json!({"docId": "doc1", "pageId": "p1", "shapes": [
                {"kind": "rectangle", "id": "s1", "x": 0.0, "y": 0.0},
                {"kind": "rectangle", "id": "s2", "x": 100.0, "y": 0.0}
            ]}),
        )
        .unwrap();
        dispatch(
            &f.ctx(true),
            "docushark_connect",
            &json!({"docId": "doc1", "pageId": "p1", "fromId": "s1", "toId": "s2"}),
        )
        .unwrap();

        let out = dispatch(
            &f.ctx(true),
            "docushark_delete_shape",
            &json!({"docId": "doc1", "pageId": "p1", "id": "s1"}),
        )
        .unwrap();

        let deleted: Vec<&str> = out.result["deleted"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|v| v.as_str())
            .collect();
        assert!(deleted.contains(&"s1"), "target deleted");
        assert_eq!(deleted.len(), 2, "target + its dangling connector");
        assert!(!handle.has_shape("p1", "s1"), "shape gone from live Y.Doc");
        assert!(handle.has_shape("p1", "s2"), "untouched shape kept");
        let connectors = handle
            .shapes_json("p1")
            .values()
            .filter(|s| s["type"] == "connector")
            .count();
        assert_eq!(connectors, 0, "no dangling connector left");
        assert!(out.changed_doc_id.is_none(), "live path skips DocEvent");
        assert_eq!(f.broadcasts().len(), 3, "add_shapes + connect + delete");
    }

    // ---- DSK-69: recovering canvas work ----

    /// Ids on the page, from the stored document (cold path).
    fn stored_ids(f: &Fixture, page: &str) -> (Vec<String>, Vec<String>) {
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("doc1".to_string()).unwrap();
        let doc = f.relay.get_document(&ws, &doc_id).unwrap();
        let page = &doc["pages"][page];
        let mut shapes: Vec<String> = page["shapes"].as_object().unwrap().keys().cloned().collect();
        shapes.sort();
        let order: Vec<String> =
            page["shapeOrder"].as_array().unwrap().iter().filter_map(|v| v.as_str().map(String::from)).collect();
        (shapes, order)
    }

    fn three_linked(f: &Fixture) {
        dispatch(
            &f.ctx(true),
            "docushark_add_shapes",
            &json!({"docId": "doc1", "pageId": "p1", "shapes": [
                {"kind": "rectangle", "id": "s1", "x": 0.0, "y": 0.0},
                {"kind": "rectangle", "id": "s2", "x": 200.0, "y": 0.0},
                {"kind": "rectangle", "id": "s3", "x": 400.0, "y": 0.0},
                {"kind": "connector", "id": "c12", "startShapeId": "s1", "endShapeId": "s2"},
                {"kind": "connector", "id": "c23", "startShapeId": "s2", "endShapeId": "s3"}
            ]}),
        )
        .unwrap();
    }

    #[test]
    fn delete_shapes_live_removes_them_and_their_connectors_in_one_write() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let handle = f.make_resident("doc1");
        three_linked(&f);
        let before = f.broadcasts().len();

        let out = dispatch(
            &f.ctx(true),
            "docushark_delete_shapes",
            &json!({"docId": "doc1", "pageId": "p1", "ids": ["s1", "s3"]}),
        )
        .unwrap();
        let mut deleted: Vec<&str> = out.result["deleted"].as_array().unwrap().iter().filter_map(|v| v.as_str()).collect();
        deleted.sort();
        assert_eq!(deleted, vec!["c12", "c23", "s1", "s3"], "both shapes and every connector attached to them");
        assert!(handle.has_shape("p1", "s2"), "the shape in between stays");
        assert!(!handle.has_shape("p1", "s1") && !handle.has_shape("p1", "s3"));
        assert_eq!(handle.shape_order("p1"), vec!["s2"]);
        assert_eq!(f.broadcasts().len(), before + 1, "one write for the lot");
        assert!(out.changed_doc_id.is_none(), "live path");
    }

    /// `g` holds `s1` and the group `inner`, which holds `s2` and, damaged, `g`
    /// itself. `s3` is on its own, with a connector from `s2`.
    fn with_groups(f: &Fixture) {
        three_linked(f);
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("doc1".to_string()).unwrap();
        let mut doc = f.relay.get_document(&ws, &doc_id).unwrap();
        let page = &mut doc["pages"]["p1"];
        for (id, children) in [("inner", json!(["s2", "g", "gone"])), ("g", json!(["s1", "inner"]))] {
            page["shapes"][id] = json!({"id": id, "type": "group", "x": 0, "y": 0, "childIds": children});
        }
        page["shapeOrder"] = json!(["g", "s3", "c12", "c23"]);
        f.relay.save_document(&ws, doc).unwrap();
    }

    #[test]
    fn deleting_a_group_deletes_all_thats_in_it() {
        for (tool, target) in
            [("docushark_delete_shape", json!({"id": "g"})), ("docushark_delete_shapes", json!({"ids": ["g"]}))]
        {
            for live in [false, true] {
                let dir = TempDir::new().unwrap();
                let f = seed(&dir.path().to_path_buf());
                with_groups(&f);
                let handle = live.then(|| f.make_resident("doc1"));
                let mut args = json!({"docId": "doc1", "pageId": "p1"});
                args.as_object_mut().unwrap().extend(target.as_object().unwrap().clone());

                let out = dispatch(&f.ctx(true), tool, &args).unwrap();
                assert_eq!(
                    out.result["deleted"],
                    json!(["g", "s1", "inner", "s2", "c12", "c23"]),
                    "{tool}, live {live}: the group, what's in it, and the connectors attached to that",
                );
                let (shapes, order) = match &handle {
                    Some(h) => (h.shapes_json("p1").keys().cloned().collect(), h.shape_order("p1")),
                    None => stored_ids(&f, "p1"),
                };
                assert_eq!((shapes, order), (vec!["s3".to_string()], vec!["s3".to_string()]), "{tool}, live {live}");
            }
        }
    }

    #[test]
    fn deleting_a_shape_in_a_group_leaves_the_rest_of_it() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        with_groups(&f);
        let out = dispatch(
            &f.ctx(true),
            "docushark_delete_shape",
            &json!({"docId": "doc1", "pageId": "p1", "id": "s1"}),
        )
        .unwrap();
        assert_eq!(out.result["deleted"], json!(["s1", "c12"]));
        assert_eq!(stored_ids(&f, "p1").0, vec!["c23", "g", "inner", "s2", "s3"]);
    }

    #[test]
    fn delete_shapes_is_all_or_nothing() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let handle = f.make_resident("doc1");
        three_linked(&f);
        let before = f.broadcasts().len();

        let err = dispatch(
            &f.ctx(true),
            "docushark_delete_shapes",
            &json!({"docId": "doc1", "pageId": "p1", "ids": ["s1", "nope", "gone"]}),
        )
        .unwrap_err();
        assert!(err.starts_with("ERR_SHAPE_NOT_FOUND"), "{err}");
        assert!(err.contains("nope") && err.contains("gone"), "names every missing id: {err}");
        assert!(handle.has_shape("p1", "s1"), "nothing deleted");
        assert_eq!(f.broadcasts().len(), before, "nothing written");

        let err = dispatch(&f.ctx(true), "docushark_delete_shapes", &json!({"docId": "doc1", "pageId": "p1", "ids": []}))
            .unwrap_err();
        assert!(err.starts_with("ERR_INVALID_ARGS"), "{err}");
    }

    #[test]
    fn delete_shapes_cold_path_removes_them_from_the_stored_document() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        three_linked(&f);

        let out = dispatch(
            &f.ctx(true),
            "docushark_delete_shapes",
            &json!({"docId": "doc1", "pageId": "p1", "ids": ["s2", "s2"]}),
        )
        .unwrap();
        assert_eq!(out.result["deleted"].as_array().unwrap().len(), 3, "s2 once, and both its connectors");
        assert!(out.changed_doc_id.is_some(), "cold path");
        let (shapes, order) = stored_ids(&f, "p1");
        assert_eq!(shapes, vec!["s1", "s3"]);
        assert_eq!(order, vec!["s1", "s3"]);
    }

    #[test]
    fn restack_shapes_live_moves_them_without_the_whole_order() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let handle = f.make_resident("doc1");
        dispatch(
            &f.ctx(true),
            "docushark_add_shapes",
            &json!({"docId": "doc1", "pageId": "p1", "shapes": [
                {"kind": "rectangle", "id": "s1", "x": 0.0, "y": 0.0},
                {"kind": "rectangle", "id": "s2", "x": 10.0, "y": 0.0},
                {"kind": "rectangle", "id": "s3", "x": 20.0, "y": 0.0},
                {"kind": "rectangle", "id": "s4", "x": 30.0, "y": 0.0}
            ]}),
        )
        .unwrap();
        let restack = |ids: Value, position: &str, relative: Option<&str>| {
            let mut args = json!({"docId": "doc1", "pageId": "p1", "ids": ids, "position": position});
            if let Some(r) = relative {
                args["relativeTo"] = json!(r);
            }
            dispatch(&f.ctx(true), "docushark_restack_shapes", &args)
        };

        let out = restack(json!(["s1"]), "front", None).unwrap();
        assert_eq!(out.result["moved"], json!(["s1"]));
        assert!(out.result.get("order").is_none(), "the result doesn't carry the page's order");
        assert_eq!(handle.shape_order("p1"), vec!["s2", "s3", "s4", "s1"]);
        restack(json!(["s4", "s3"]), "back", None).unwrap();
        assert_eq!(handle.shape_order("p1"), vec!["s3", "s4", "s2", "s1"], "the block keeps its order");
        restack(json!(["s1"]), "below", Some("s4")).unwrap();
        assert_eq!(handle.shape_order("p1"), vec!["s3", "s1", "s4", "s2"]);
        restack(json!(["s3"]), "above", Some("s2")).unwrap();
        assert_eq!(handle.shape_order("p1"), vec!["s1", "s4", "s2", "s3"]);

        for (ids, position, relative, code) in [
            (json!(["s1"]), "above", None, "ERR_INVALID_ARGS"),
            (json!(["s1", "s2"]), "below", Some("s2"), "ERR_INVALID_ARGS"),
            (json!(["s1"]), "sideways", None, "ERR_INVALID_ARGS"),
            (json!(["nope"]), "front", None, "ERR_SHAPE_NOT_FOUND"),
            (json!(["s1"]), "above", Some("nope"), "ERR_SHAPE_NOT_FOUND"),
        ] {
            let err = restack(ids, position, relative).unwrap_err();
            assert!(err.starts_with(code), "{position}: {err}");
        }
        assert_eq!(handle.shape_order("p1"), vec!["s1", "s4", "s2", "s3"], "unchanged on errors");
    }

    #[test]
    fn restack_shapes_cold_path_matches() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        three_linked(&f);
        let (_, order) = stored_ids(&f, "p1");
        assert_eq!(order, vec!["s1", "s2", "s3", "c12", "c23"]);
        let out = dispatch(
            &f.ctx(true),
            "docushark_restack_shapes",
            &json!({"docId": "doc1", "pageId": "p1", "ids": ["c23", "c12"], "position": "back"}),
        )
        .unwrap();
        assert!(out.changed_doc_id.is_some(), "cold path");
        let (_, order) = stored_ids(&f, "p1");
        assert_eq!(order, vec!["c12", "c23", "s1", "s2", "s3"], "the connectors behind, in their order");
    }

    fn keyed_diagram(key: &str) -> Value {
        json!({"docId": "doc1", "pageId": "p1", "key": key,
            "nodes": [{"id": "a", "label": "A"}, {"id": "b", "label": "B"}],
            "edges": [{"from": "a", "to": "b"}, {"from": "a", "to": "b", "label": "again"}]})
    }

    #[test]
    fn generate_diagram_with_a_key_refuses_a_repeat() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());

        let out = dispatch(&f.ctx(true), "docushark_generate_diagram", &keyed_diagram("k1")).unwrap();
        assert_eq!(out.result["nodes"], json!({"a": "k1:a", "b": "k1:b"}));
        assert_eq!(out.result["edges"], json!(["k1:a->b", "k1:a->b#2"]), "a second edge between the pair is numbered");
        let (shapes, _) = stored_ids(&f, "p1");
        assert_eq!(shapes.len(), 4);

        let err = dispatch(&f.ctx(true), "docushark_generate_diagram", &keyed_diagram("k1")).unwrap_err();
        assert!(err.starts_with("ERR_DIAGRAM_EXISTS"), "{err}");
        assert_eq!(stored_ids(&f, "p1").0, shapes, "nothing written: one copy");

        // Another key is another diagram.
        dispatch(&f.ctx(true), "docushark_generate_diagram", &keyed_diagram("k2")).unwrap();
        assert_eq!(stored_ids(&f, "p1").0.len(), 8);

        let err = dispatch(&f.ctx(true), "docushark_generate_diagram", &keyed_diagram("not ok!")).unwrap_err();
        assert!(err.starts_with("ERR_INVALID_ARGS"), "{err}");
    }

    #[test]
    fn generate_diagram_with_a_key_refuses_a_repeat_on_a_live_document() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let handle = f.make_resident("doc1");

        dispatch(&f.ctx(true), "docushark_generate_diagram", &keyed_diagram("k1")).unwrap();
        assert!(handle.has_shape("p1", "k1:a") && handle.has_shape("p1", "k1:a->b"));
        let shapes = handle.shapes_json("p1").len();
        let broadcasts = f.broadcasts().len();

        let err = dispatch(&f.ctx(true), "docushark_generate_diagram", &keyed_diagram("k1")).unwrap_err();
        assert!(err.starts_with("ERR_DIAGRAM_EXISTS"), "{err}");
        assert_eq!(handle.shapes_json("p1").len(), shapes, "one copy");
        assert_eq!(f.broadcasts().len(), broadcasts, "nothing written");

        // Deleting it lets the same call draw it again.
        let ids: Vec<Value> = handle.shapes_json("p1").keys().map(|k| json!(k)).collect();
        dispatch(&f.ctx(true), "docushark_delete_shapes", &json!({"docId": "doc1", "pageId": "p1", "ids": ids})).unwrap();
        dispatch(&f.ctx(true), "docushark_generate_diagram", &keyed_diagram("k1")).unwrap();
        assert_eq!(handle.shapes_json("p1").len(), shapes);
    }

    #[test]
    fn generate_diagram_without_a_key_keeps_generated_ids() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let mut args = keyed_diagram("unused");
        args.as_object_mut().unwrap().remove("key");
        let first = dispatch(&f.ctx(true), "docushark_generate_diagram", &args).unwrap();
        let second = dispatch(&f.ctx(true), "docushark_generate_diagram", &args).unwrap();
        assert!(first.result["nodes"]["a"].as_str().unwrap().starts_with("shape-"));
        assert_ne!(first.result["nodes"]["a"], second.result["nodes"]["a"], "two copies, as before");
    }

    #[test]
    fn get_shape_returns_one_shape_or_not_found() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let _handle = f.make_resident("doc1");
        dispatch(
            &f.ctx(true),
            "docushark_add_shape",
            &json!({"docId": "doc1", "pageId": "p1",
                    "shape": {"kind": "rectangle", "id": "s1", "x": 3.0, "y": 4.0}}),
        )
        .unwrap();

        let out = dispatch(
            &f.ctx(true),
            "docushark_get_shape",
            &json!({"docId": "doc1", "pageId": "p1", "id": "s1"}),
        )
        .unwrap();
        assert_eq!(out.result["shape"]["id"], "s1");
        assert_eq!(out.result["shape"]["kind"], "rectangle");
        assert!(out.changed_doc_id.is_none());

        let err = dispatch(
            &f.ctx(true),
            "docushark_get_shape",
            &json!({"docId": "doc1", "pageId": "p1", "id": "nope"}),
        )
        .unwrap_err();
        assert!(err.contains("not found"), "{err}");
    }

    #[test]
    fn get_page_and_get_document_read_live_shapes_when_resident() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let _handle = f.make_resident("doc1");
        // Live add — goes to the Y.Doc, not the JSON store (JP-35).
        dispatch(
            &f.ctx(true),
            "docushark_add_shape",
            &json!({"docId": "doc1", "pageId": "p1",
                    "shape": {"kind": "rectangle", "id": "s1", "x": 1.0, "y": 2.0}}),
        )
        .unwrap();

        // get_page reflects the live shape (JP-251)...
        let page = dispatch(
            &f.ctx(true),
            "docushark_get_page",
            &json!({"docId": "doc1", "pageId": "p1"}),
        )
        .unwrap();
        let shapes = page.result["shapes"].as_array().unwrap();
        assert_eq!(shapes.len(), 1);
        assert_eq!(shapes[0]["id"], "s1");

        // ...while the JSON store is genuinely empty — proving the live read.
        let ws = WorkspaceId::single_tenant();
        let json = f
            .relay
            .get_document(&ws, &DocId::from_http_path("doc1".to_string()).unwrap())
            .unwrap();
        assert_eq!(json["pages"]["p1"]["shapes"].as_object().unwrap().len(), 0);

        // get_document's active-page shapeCount is the live count too.
        let docout = dispatch(&f.ctx(true), "docushark_get_document", &json!({"docId": "doc1"}))
            .unwrap();
        let p1 = docout.result["pages"]
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["id"] == "p1")
            .unwrap();
        assert_eq!(p1["shapeCount"], 1);
    }

    #[test]
    fn delete_prose_page_deletes_then_refuses_the_last() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        f.relay
            .save_document(
                &ws,
                json!({
                    "id": "docp", "name": "P", "version": 1, "createdAt": 1u64, "modifiedAt": 1u64,
                    "activePageId": "c1", "pageOrder": ["c1"],
                    "pages": {"c1": {"id": "c1", "shapes": {}, "shapeOrder": []}},
                    "richTextPages": {"activePageId": "rt1", "pageOrder": ["rt1", "rt2"], "pages": {
                        "rt1": {"id": "rt1", "name": "One", "content": "<p>a</p>", "order": 0},
                        "rt2": {"id": "rt2", "name": "Two", "content": "<p>b</p>", "order": 1}
                    }}
                }),
            )
            .unwrap();

        // Delete the (active) first page → repoints activePageId to the survivor.
        dispatch(
            &f.ctx(true),
            "docushark_delete_prose_page",
            &json!({"docId": "docp", "pageId": "rt1"}),
        )
        .unwrap();
        let doc = f
            .relay
            .get_document(&ws, &DocId::from_http_path("docp".to_string()).unwrap())
            .unwrap();
        assert!(doc["richTextPages"]["pages"].get("rt1").is_none(), "rt1 removed");
        assert_eq!(doc["richTextPages"]["pageOrder"], json!(["rt2"]));
        assert_eq!(doc["richTextPages"]["activePageId"], "rt2", "active repointed");

        // The now-last page can't be deleted.
        let err = dispatch(
            &f.ctx(true),
            "docushark_delete_prose_page",
            &json!({"docId": "docp", "pageId": "rt2"}),
        )
        .unwrap_err();
        assert!(err.contains("last prose page"), "{err}");
    }

    // ---- JP-247: reorder ----

    #[test]
    fn validate_order_accepts_permutation_rejects_otherwise() {
        let cur = vec!["a".to_string(), "b".to_string(), "c".to_string()];
        assert!(validate_order(&cur, &["c".into(), "a".into(), "b".into()], "shape").is_ok());
        // missing one
        assert!(validate_order(&cur, &["a".into(), "b".into()], "shape").is_err());
        // extra id
        assert!(validate_order(&cur, &["a".into(), "b".into(), "c".into(), "d".into()], "shape").is_err());
        // duplicate (same length, wrong multiset)
        assert!(validate_order(&cur, &["a".into(), "a".into(), "b".into()], "shape").is_err());
    }

    #[test]
    fn reorder_shapes_live_sets_zorder_and_broadcasts() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let handle = f.make_resident("doc1");
        dispatch(
            &f.ctx(true),
            "docushark_add_shapes",
            &json!({"docId": "doc1", "pageId": "p1", "shapes": [
                {"kind": "rectangle", "id": "s1", "x": 0.0, "y": 0.0},
                {"kind": "rectangle", "id": "s2", "x": 10.0, "y": 0.0},
                {"kind": "rectangle", "id": "s3", "x": 20.0, "y": 0.0}
            ]}),
        )
        .unwrap();
        assert_eq!(handle.shape_order("p1"), vec!["s1", "s2", "s3"]);

        let out = dispatch(
            &f.ctx(true),
            "docushark_reorder_shapes",
            &json!({"docId": "doc1", "pageId": "p1", "order": ["s3", "s1", "s2"]}),
        )
        .unwrap();
        assert_eq!(out.result["ok"], true);
        assert_eq!(handle.shape_order("p1"), vec!["s3", "s1", "s2"]);
        assert!(out.changed_doc_id.is_none(), "live path");
        assert_eq!(f.broadcasts().len(), 2, "add_shapes + reorder");

        // A non-permutation is refused (and applies nothing).
        let err = dispatch(
            &f.ctx(true),
            "docushark_reorder_shapes",
            &json!({"docId": "doc1", "pageId": "p1", "order": ["s3", "s1"]}),
        )
        .unwrap_err();
        assert!(err.contains("permutation"), "{err}");
        assert_eq!(handle.shape_order("p1"), vec!["s3", "s1", "s2"], "unchanged on error");
    }

    #[test]
    fn reorder_prose_pages_reorders_and_renumbers() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        f.relay
            .save_document(
                &ws,
                json!({
                    "id": "docp", "name": "P", "version": 1, "createdAt": 1u64, "modifiedAt": 1u64,
                    "activePageId": "c1", "pageOrder": ["c1"],
                    "pages": {"c1": {"id": "c1", "shapes": {}, "shapeOrder": []}},
                    "richTextPages": {"activePageId": "rt1", "pageOrder": ["rt1", "rt2", "rt3"], "pages": {
                        "rt1": {"id": "rt1", "name": "One", "content": "<p>a</p>", "order": 0},
                        "rt2": {"id": "rt2", "name": "Two", "content": "<p>b</p>", "order": 1},
                        "rt3": {"id": "rt3", "name": "Three", "content": "<p>c</p>", "order": 2}
                    }}
                }),
            )
            .unwrap();

        let out = dispatch(
            &f.ctx(true),
            "docushark_reorder_prose_pages",
            &json!({"docId": "docp", "order": ["rt3", "rt1", "rt2"]}),
        )
        .unwrap();
        assert_eq!(out.result["ok"], true);

        let doc = f
            .relay
            .get_document(&ws, &DocId::from_http_path("docp".to_string()).unwrap())
            .unwrap();
        assert_eq!(doc["richTextPages"]["pageOrder"], json!(["rt3", "rt1", "rt2"]));
        // Numeric order fields renumbered to match.
        assert_eq!(doc["richTextPages"]["pages"]["rt3"]["order"], 0);
        assert_eq!(doc["richTextPages"]["pages"]["rt1"]["order"], 1);
        assert_eq!(doc["richTextPages"]["pages"]["rt2"]["order"], 2);

        // Non-permutation refused.
        let err = dispatch(
            &f.ctx(true),
            "docushark_reorder_prose_pages",
            &json!({"docId": "docp", "order": ["rt3", "rt1"]}),
        )
        .unwrap_err();
        assert!(err.contains("permutation"), "{err}");
    }

    // ---- JP-336: canvas-page reorder / delete ----

    fn save_canvas_pages_doc(f: &Fixture, ids: &[&str]) {
        let pages: serde_json::Map<String, Value> = ids
            .iter()
            .map(|id| {
                ((*id).to_string(), json!({"id": id, "name": id, "shapes": {}, "shapeOrder": []}))
            })
            .collect();
        f.relay
            .save_document(
                &WorkspaceId::single_tenant(),
                json!({
                    "id": "docc", "name": "C", "version": 1, "createdAt": 1u64, "modifiedAt": 1u64,
                    "activePageId": ids[0], "pageOrder": ids, "pages": pages
                }),
            )
            .unwrap();
    }

    #[test]
    fn add_canvas_page_surfaces_in_live_canvas_page_list_when_resident() {
        // JP-339: on a resident doc, add_canvas_page must write the new tab into
        // the live `canvasPages`/`canvasPageOrder` shared types (so connected
        // clients see it without reload). We prove it by flattening the live
        // handle — flatten reads the page list FROM the Y.Doc.
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        save_canvas_pages_doc(&f, &["c1"]);
        let doc_id = DocId::from_http_path("docc".into()).unwrap();
        let handle = f.make_resident("docc");

        let out = dispatch(
            &f.ctx(true),
            "docushark_add_canvas_page",
            &json!({"docId": "docc", "name": "Live Tab"}),
        )
        .unwrap();
        let page_id = out.result["id"].as_str().unwrap().to_string();

        let mut json = f.relay.get_document(&ws, &doc_id).unwrap();
        assert!(handle.flatten_into(&mut json));
        assert_eq!(json["pages"][&page_id]["name"], "Live Tab", "tab in live page list");
        assert!(
            json["pageOrder"].as_array().unwrap().iter().any(|v| v.as_str() == Some(&page_id)),
            "new tab id present in flattened pageOrder"
        );
    }

    #[test]
    fn reorder_canvas_page_reorders_and_validates() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        save_canvas_pages_doc(&f, &["c1", "c2", "c3"]);

        let out = dispatch(
            &f.ctx(true),
            "docushark_reorder_canvas_page",
            &json!({"docId": "docc", "order": ["c3", "c1", "c2"]}),
        )
        .unwrap();
        assert_eq!(out.result["ok"], true);
        let doc = f.relay.get_document(&ws, &DocId::from_http_path("docc".into()).unwrap()).unwrap();
        assert_eq!(doc["pageOrder"], json!(["c3", "c1", "c2"]));

        // Non-permutation refused.
        let err = dispatch(
            &f.ctx(true),
            "docushark_reorder_canvas_page",
            &json!({"docId": "docc", "order": ["c1", "c2"]}),
        )
        .unwrap_err();
        assert!(err.contains("permutation"), "{err}");
    }

    #[test]
    fn delete_canvas_page_deletes_then_refuses_the_last() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        save_canvas_pages_doc(&f, &["c1", "c2"]);

        // Delete the (active) first page → repoints activePageId to the survivor.
        dispatch(
            &f.ctx(true),
            "docushark_delete_canvas_page",
            &json!({"docId": "docc", "pageId": "c1"}),
        )
        .unwrap();
        let doc = f.relay.get_document(&ws, &DocId::from_http_path("docc".into()).unwrap()).unwrap();
        assert!(doc["pages"].get("c1").is_none(), "c1 removed");
        assert_eq!(doc["pageOrder"], json!(["c2"]));
        assert_eq!(doc["activePageId"], "c2", "active repointed");

        // The now-last page can't be deleted.
        let err = dispatch(
            &f.ctx(true),
            "docushark_delete_canvas_page",
            &json!({"docId": "docc", "pageId": "c2"}),
        )
        .unwrap_err();
        assert!(err.contains("last canvas page"), "{err}");
    }

    #[test]
    fn delete_canvas_page_evicts_resident_active_page() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("docc".into()).unwrap();
        save_canvas_pages_doc(&f, &["c1", "c2"]);
        let handle = f.make_resident("docc");
        assert_eq!(handle.page_id(), Some("c1"), "resident on the active page");

        dispatch(
            &f.ctx(true),
            "docushark_delete_canvas_page",
            &json!({"docId": "docc", "pageId": "c1"}),
        )
        .unwrap();

        // The resident handle was on the deleted active page → evicted, so a
        // rejoin re-hydrates from the repointed activePageId (c2).
        assert!(f.registry.get(&ws, &doc_id).is_none(), "resident handle evicted");
        let doc = f.relay.get_document(&ws, &doc_id).unwrap();
        assert_eq!(doc["activePageId"], "c2");
        assert!(doc["pages"].get("c1").is_none());
    }

    #[test]
    fn connect_live_validates_endpoints_against_ydoc() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let handle = f.make_resident("doc1");

        // Missing endpoints → error, nothing applied, nothing broadcast.
        let err = dispatch(
            &f.ctx(true),
            "docushark_connect",
            &json!({"docId": "doc1", "pageId": "p1", "fromId": "a", "toId": "b"}),
        )
        .unwrap_err();
        assert!(err.contains("fromId 'a' does not exist"));
        assert!(f.broadcasts().is_empty());

        // Seed two shapes, then connect succeeds against the live Y.Doc.
        dispatch(
            &f.ctx(true),
            "docushark_add_shapes",
            &json!({"docId": "doc1", "pageId": "p1", "shapes": [
                {"kind": "rectangle", "id": "a"}, {"kind": "rectangle", "id": "b"}]}),
        )
        .unwrap();
        let out = dispatch(
            &f.ctx(true),
            "docushark_connect",
            &json!({"docId": "doc1", "pageId": "p1", "fromId": "a", "toId": "b"}),
        )
        .unwrap();
        let cid = out.result["id"].as_str().unwrap();
        assert!(handle.has_shape("p1", cid), "connector inserted into the live Y.Doc");
    }

    #[test]
    fn add_shape_non_resident_uses_json_and_no_broadcast() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        // Doc is not made resident → not live → JSON path.

        let out = dispatch(
            &f.ctx(true),
            "docushark_add_shape",
            &json!({"docId": "doc1", "pageId": "p1",
                    "shape": {"kind": "rectangle", "x": 1.0, "y": 2.0}}),
        )
        .unwrap();
        let id = out.result["id"].as_str().unwrap().to_string();

        // JSON store updated, provenance stamped on the JSON path too.
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("doc1".to_string()).unwrap();
        let json = f.relay.get_document(&ws, &doc_id).unwrap();
        let shape = json["pages"]["p1"]["shapes"]
            .get(id.as_str())
            .expect("shape persisted to JSON");
        assert_eq!(shape["provenance"]["source"], "mcp");

        // No live broadcast; changed_doc_id set so transport fires DocEvent.
        assert!(f.broadcasts().is_empty());
        assert_eq!(out.changed_doc_id.unwrap().as_str(), "doc1");
    }

    #[test]
    fn list_returns_seeded_doc() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let out = dispatch(&f.ctx(true), "docushark_list_documents", &json!({})).unwrap();
        let docs = out.result["documents"].as_array().unwrap();
        assert_eq!(docs.len(), 1);
        assert_eq!(docs[0]["id"], "doc1");
        assert_eq!(docs[0]["source"], "relay");
    }

    #[test]
    fn list_unions_relay_and_local_when_enabled() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        f.local.mirror(&WorkspaceId::single_tenant(), make_doc("local1", "p1", "Local Doc")).unwrap();

        let out = dispatch(&f.ctx(true), "docushark_list_documents", &json!({})).unwrap();
        let docs = out.result["documents"].as_array().unwrap();
        let sources: Vec<&str> = docs.iter().map(|d| d["source"].as_str().unwrap()).collect();
        assert!(sources.contains(&"relay"));
        assert!(sources.contains(&"local"));
        assert_eq!(out.result["localAccessEnabled"], true);
    }

    #[test]
    fn list_hides_local_when_disabled() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        f.local.mirror(&WorkspaceId::single_tenant(), make_doc("local1", "p1", "Local Doc")).unwrap();

        let out = dispatch(&f.ctx(false), "docushark_list_documents", &json!({})).unwrap();
        let docs = out.result["documents"].as_array().unwrap();
        assert_eq!(docs.len(), 1);
        assert_eq!(docs[0]["id"], "doc1");
        assert_eq!(out.result["localAccessEnabled"], false);
    }

    #[test]
    fn get_document_lists_pages() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let out = dispatch(
            &f.ctx(true),
            "docushark_get_document",
            &json!({"docId": "doc1"}),
        )
        .unwrap();
        assert_eq!(out.result["pages"][0]["id"], "p1");
        assert_eq!(out.result["pages"][0]["shapeCount"], 0);
        assert_eq!(out.result["source"], "relay");
    }

    #[test]
    fn get_document_falls_back_to_local() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        f.local.mirror(&WorkspaceId::single_tenant(), make_doc("local1", "p1", "Local Doc")).unwrap();

        let out = dispatch(
            &f.ctx(true),
            "docushark_get_document",
            &json!({"docId": "local1"}),
        )
        .unwrap();
        assert_eq!(out.result["source"], "local");
        assert_eq!(out.result["name"], "Local Doc");
    }

    #[test]
    fn get_document_local_blocked_when_disabled() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        f.local.mirror(&WorkspaceId::single_tenant(), make_doc("local1", "p1", "Local Doc")).unwrap();
        let err = dispatch(
            &f.ctx(false),
            "docushark_get_document",
            &json!({"docId": "local1"}),
        )
        .unwrap_err();
        assert!(err.contains("not found"));
    }

    #[test]
    fn add_shape_persists_and_appears_in_get_page() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());

        let out = dispatch(
            &f.ctx(true),
            "docushark_add_shape",
            &json!({
                "docId": "doc1",
                "pageId": "p1",
                "shape": {"kind": "rectangle", "x": 50, "y": 50, "text": "Hi"}
            }),
        )
        .unwrap();
        let id = out.result["id"].as_str().unwrap().to_string();
        assert_eq!(out.changed_doc_id.as_ref().map(|d| d.as_str()), Some("doc1"));

        let page = dispatch(
            &f.ctx(true),
            "docushark_get_page",
            &json!({"docId": "doc1", "pageId": "p1"}),
        )
        .unwrap();
        let shapes = page.result["shapes"].as_array().unwrap();
        assert_eq!(shapes.len(), 1);
        assert_eq!(shapes[0]["id"], id);
        assert_eq!(shapes[0]["kind"], "rectangle");
        assert_eq!(shapes[0]["text"], "Hi");
    }

    #[test]
    fn add_shape_rejects_duplicate_id() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let args = json!({
            "docId": "doc1",
            "pageId": "p1",
            "shape": {"kind": "rectangle", "x": 0, "y": 0, "id": "fixed"}
        });
        dispatch(&f.ctx(true), "docushark_add_shape", &args).unwrap();
        let err = dispatch(&f.ctx(true), "docushark_add_shape", &args).unwrap_err();
        assert!(err.contains("already exists"));
    }

    #[test]
    fn add_shape_warns_when_doc_is_locked() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        f.relay
            .set_lock(
                &WorkspaceId::single_tenant(),
                &DocId::from_http_path("doc1".to_string()).unwrap(),
                Some("other-user"),
                Some("Other"),
            )
            .unwrap();
        let out = dispatch(
            &f.ctx(true),
            "docushark_add_shape",
            &json!({
                "docId": "doc1",
                "pageId": "p1",
                "shape": {"kind": "rectangle", "x": 0, "y": 0}
            }),
        )
        .unwrap();
        assert!(out.result["warning"].as_str().unwrap().contains("locked"));
    }

    #[test]
    fn add_shape_refuses_local_docs_with_clear_message() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        f.local.mirror(&WorkspaceId::single_tenant(), make_doc("local1", "p1", "Local Doc")).unwrap();
        let err = dispatch(
            &f.ctx(true),
            "docushark_add_shape",
            &json!({
                "docId": "local1",
                "pageId": "p1",
                "shape": {"kind": "rectangle", "x": 0, "y": 0}
            }),
        )
        .unwrap_err();
        assert!(err.contains("read-only"));
    }

    #[test]
    fn add_shapes_batch_persists_all() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let out = dispatch(
            &f.ctx(true),
            "docushark_add_shapes",
            &json!({
                "docId": "doc1",
                "pageId": "p1",
                "shapes": [
                    {"kind": "rectangle", "x": 0, "y": 0, "text": "A"},
                    {"kind": "ellipse",   "x": 100, "y": 0, "text": "B"},
                    {"kind": "text",      "x": 200, "y": 0, "text": "C"}
                ]
            }),
        )
        .unwrap();
        let ids = out.result["ids"].as_array().unwrap();
        assert_eq!(ids.len(), 3);

        let page = dispatch(
            &f.ctx(true),
            "docushark_get_page",
            &json!({"docId": "doc1", "pageId": "p1"}),
        )
        .unwrap();
        assert_eq!(page.result["shapes"].as_array().unwrap().len(), 3);
    }

    #[test]
    fn add_shapes_is_all_or_nothing() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        // Force the second shape to collide on id.
        dispatch(
            &f.ctx(true),
            "docushark_add_shape",
            &json!({"docId":"doc1","pageId":"p1","shape":{"kind":"rectangle","x":0,"y":0,"id":"dup"}}),
        )
        .unwrap();

        let err = dispatch(
            &f.ctx(true),
            "docushark_add_shapes",
            &json!({
                "docId": "doc1",
                "pageId": "p1",
                "shapes": [
                    {"kind": "rectangle", "x": 0, "y": 0},
                    {"kind": "rectangle", "x": 0, "y": 0, "id": "dup"}
                ]
            }),
        )
        .unwrap_err();
        assert!(err.contains("already exists"));

        // Only the pre-existing "dup" shape should be present — neither
        // shape from the failed batch was written.
        let page = dispatch(
            &f.ctx(true),
            "docushark_get_page",
            &json!({"docId": "doc1", "pageId": "p1"}),
        )
        .unwrap();
        let shapes = page.result["shapes"].as_array().unwrap();
        assert_eq!(shapes.len(), 1);
        assert_eq!(shapes[0]["id"], "dup");
    }

    #[test]
    fn connect_requires_existing_endpoints() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        dispatch(
            &f.ctx(true),
            "docushark_add_shapes",
            &json!({
                "docId":"doc1","pageId":"p1",
                "shapes":[
                    {"kind":"rectangle","x":0,"y":0,"id":"src"},
                    {"kind":"rectangle","x":200,"y":0,"id":"dst"}
                ]
            }),
        )
        .unwrap();

        let out = dispatch(
            &f.ctx(true),
            "docushark_connect",
            &json!({
                "docId":"doc1","pageId":"p1",
                "fromId":"src","toId":"dst",
                "fromAnchor":"right","toAnchor":"left",
                "label":"calls"
            }),
        )
        .unwrap();
        let id = out.result["id"].as_str().unwrap().to_string();

        let page = dispatch(
            &f.ctx(true),
            "docushark_get_page",
            &json!({"docId":"doc1","pageId":"p1"}),
        )
        .unwrap();
        let connector = page
            .result["shapes"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["id"].as_str() == Some(&id))
            .expect("connector present");
        assert_eq!(connector["kind"], "connector");
        assert_eq!(connector["startShapeId"], "src");
        assert_eq!(connector["endShapeId"], "dst");
        assert_eq!(connector["startAnchor"], "right");
    }

    #[test]
    fn connect_rejects_missing_endpoint() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let err = dispatch(
            &f.ctx(true),
            "docushark_connect",
            &json!({"docId":"doc1","pageId":"p1","fromId":"nope","toId":"also-nope"}),
        )
        .unwrap_err();
        assert!(err.contains("does not exist"));
    }

    #[test]
    fn update_shape_patches_known_fields() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let added = dispatch(
            &f.ctx(true),
            "docushark_add_shape",
            &json!({"docId":"doc1","pageId":"p1","shape":{"kind":"rectangle","x":0,"y":0,"text":"hi"}}),
        )
        .unwrap();
        let id = added.result["id"].as_str().unwrap().to_string();

        let out = dispatch(
            &f.ctx(true),
            "docushark_update_shape",
            &json!({
                "docId":"doc1","pageId":"p1","id":id,
                "patch":{"x":42,"text":"new","style":{"fill":"AUTO"}}
            }),
        )
        .unwrap();
        let changed = out.result["changed"].as_array().unwrap();
        let names: Vec<&str> = changed.iter().filter_map(|v| v.as_str()).collect();
        assert!(names.contains(&"x"));
        assert!(names.contains(&"text"));
        assert!(names.contains(&"style.fill"));
    }

    #[test]
    fn update_shape_errors_on_empty_patch() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let added = dispatch(
            &f.ctx(true),
            "docushark_add_shape",
            &json!({"docId":"doc1","pageId":"p1","shape":{"kind":"rectangle","x":0,"y":0}}),
        )
        .unwrap();
        let id = added.result["id"].as_str().unwrap().to_string();

        let err = dispatch(
            &f.ctx(true),
            "docushark_update_shape",
            &json!({"docId":"doc1","pageId":"p1","id":id,"patch":{}}),
        )
        .unwrap_err();
        assert!(err.contains("updatable fields"));
    }

    #[test]
    fn write_tools_all_refuse_local_docs() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        f.local.mirror(&WorkspaceId::single_tenant(), make_doc("local1", "p1", "Local Doc")).unwrap();

        for (tool, args) in [
            (
                "docushark_add_shapes",
                json!({"docId":"local1","pageId":"p1","shapes":[{"kind":"rectangle","x":0,"y":0}]}),
            ),
            (
                "docushark_connect",
                json!({"docId":"local1","pageId":"p1","fromId":"a","toId":"b"}),
            ),
            (
                "docushark_update_shape",
                json!({"docId":"local1","pageId":"p1","id":"x","patch":{"x":1}}),
            ),
            (
                "docushark_delete_shape",
                json!({"docId":"local1","pageId":"p1","id":"x"}),
            ),
            (
                "docushark_delete_prose_page",
                json!({"docId":"local1","pageId":"rt1"}),
            ),
            (
                "docushark_reorder_shapes",
                json!({"docId":"local1","pageId":"p1","order":["a","b"]}),
            ),
            (
                "docushark_reorder_prose_pages",
                json!({"docId":"local1","order":["rt1","rt2"]}),
            ),
        ] {
            let err = dispatch(&f.ctx(true), tool, &args).unwrap_err();
            assert!(
                err.contains("read-only"),
                "{} should reject local docs, got: {}",
                tool,
                err
            );
        }
    }

    #[test]
    fn unknown_tool_errors() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let err = dispatch(&f.ctx(true), "docushark_nope", &json!({})).unwrap_err();
        assert!(err.contains("Unknown tool"));
    }

    /// JP-457: every creation path must leave a document owned. A JWT caller is
    /// acting as a person, so the document is theirs — the same answer the REST
    /// write path gives.
    #[test]
    fn create_document_stamps_the_authenticated_user_as_owner() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());

        let ctx = f.ctx_as("member-2", crate::auth::WorkspaceRole::Member, true);
        let out = dispatch(&ctx, "docushark_create_document", &json!({"name": "Agent Doc"})).unwrap();
        let new_id = out.result["id"].as_str().unwrap().to_string();

        let doc_id = DocId::from_body_id(new_id.clone()).unwrap();
        let meta = f
            .relay
            .get_metadata(&WorkspaceId::single_tenant(), &doc_id)
            .expect("created doc is in the index");
        assert_eq!(meta.owner_id.as_deref(), Some("member-2"));

        // And the creator can read it back — the point of stamping at all.
        assert_eq!(
            crate::server::permissions::resolve(
                &crate::server::permissions::Principal::User {
                    user_id: "member-2",
                    workspace_role: crate::auth::WorkspaceRole::Member,
                },
                &crate::server::permissions::ResourceContext::new(&meta),
                true,
            ),
            crate::server::permissions::Permission::Owner
        );
    }

    /// The static loopback token authenticates an integration, not a person. Its
    /// documents get the service owner rather than being left unowned — unowned
    /// grants every workspace member Editor, which would make every
    /// agent-created document readable from anyone else's MCP session.
    #[test]
    fn create_document_via_static_token_is_service_owned_not_world_readable() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());

        // `ctx` is the static-token shape (no user identity).
        let out = dispatch(&f.ctx(true), "docushark_create_document", &json!({})).unwrap();
        let new_id = out.result["id"].as_str().unwrap().to_string();
        let doc_id = DocId::from_body_id(new_id).unwrap();
        let meta = f
            .relay
            .get_metadata(&WorkspaceId::single_tenant(), &doc_id)
            .expect("created doc is in the index");

        assert_eq!(
            meta.owner_id.as_deref(),
            Some(crate::server::permissions::SERVICE_OWNER_MCP),
            "a static-token document must be service-owned, not unowned"
        );

        // The load-bearing assertion: another member gets nothing. If this ever
        // returns Editor, the document fell into the legacy unowned carve-out.
        assert_eq!(
            crate::server::permissions::resolve(
                &crate::server::permissions::Principal::User {
                    user_id: "someone-else",
                    workspace_role: crate::auth::WorkspaceRole::Member,
                },
                &crate::server::permissions::ResourceContext::new(&meta),
                true,
            ),
            crate::server::permissions::Permission::None
        );

        // A workspace owner still manages it, so it is never orphaned.
        assert_eq!(
            crate::server::permissions::resolve(
                &crate::server::permissions::Principal::User {
                    user_id: "boss",
                    workspace_role: crate::auth::WorkspaceRole::Owner,
                },
                &crate::server::permissions::ResourceContext::new(&meta),
                true,
            ),
            crate::server::permissions::Permission::Owner
        );
    }

    #[test]
    fn create_document_persists_and_is_listable() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());

        let out = dispatch(
            &f.ctx(true),
            "docushark_create_document",
            &json!({"name": "Architecture RFC"}),
        )
        .unwrap();
        let new_id = out.result["id"].as_str().unwrap().to_string();
        assert_eq!(out.result["name"], "Architecture RFC");
        assert!(new_id.starts_with("doc-"));
        // Should broadcast a change for the running app.
        assert_eq!(out.changed_doc_id.as_ref().map(|d| d.as_str()), Some(new_id.as_str()));

        // It shows up in list_documents as a relay doc.
        let list = dispatch(&f.ctx(true), "docushark_list_documents", &json!({})).unwrap();
        let ids: Vec<&str> = list.result["documents"]
            .as_array()
            .unwrap()
            .iter()
            .map(|d| d["id"].as_str().unwrap())
            .collect();
        assert!(ids.contains(&new_id.as_str()));

        // get_document returns the blank canvas page.
        let got = dispatch(
            &f.ctx(true),
            "docushark_get_document",
            &json!({"docId": new_id}),
        )
        .unwrap();
        assert_eq!(got.result["source"], "relay");
        let pages = got.result["pages"].as_array().unwrap();
        assert_eq!(pages.len(), 1);
        assert_eq!(pages[0]["shapeCount"], 0);
    }

    #[test]
    fn create_document_defaults_name_and_starts_with_a_prose_page() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());

        let out = dispatch(&f.ctx(true), "docushark_create_document", &json!({})).unwrap();
        assert_eq!(out.result["name"], "Untitled Document");
        let new_id = out.result["id"].as_str().unwrap().to_string();

        // The raw stored body carries a blank prose page so the editor's
        // Relaxed (prose) layout has something to open.
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_body_id(new_id).unwrap();
        let raw = f.relay.get_document(&ws, &doc_id).unwrap();
        let prose = &raw["richTextPages"];
        assert_eq!(prose["pageOrder"].as_array().unwrap().len(), 1);
        let active = prose["activePageId"].as_str().unwrap();
        assert_eq!(prose["pages"][active]["content"], "");
    }

    #[test]
    fn add_prose_page_renders_markdown_to_html() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());

        let out = dispatch(
            &f.ctx(true),
            "docushark_add_prose_page",
            &json!({
                "docId": "doc1",
                "name": "Overview",
                "content": "# Title\n\nA **bold** idea.\n\n- one\n- two"
            }),
        )
        .unwrap();
        let page_id = out.result["id"].as_str().unwrap().to_string();

        let got = dispatch(
            &f.ctx(true),
            "docushark_get_prose",
            &json!({"docId": "doc1", "pageId": page_id}),
        )
        .unwrap();
        let html = got.result["page"]["content"].as_str().unwrap();
        // JP-432 Pillar C: the cold write fills durable ids (and therefore
        // normalizes through parse/serialize — list items gain their canonical
        // inner paragraph).
        assert!(html.contains("<h1 id=\"blk-"), "h1 missing minted id: {}", html);
        assert!(html.contains("Title</h1>"), "got: {}", html);
        assert!(html.contains("<strong>bold</strong>"));
        assert!(html.contains(">one</p></li>"), "got: {}", html);
        assert_eq!(got.result["page"]["name"], "Overview");
    }

    #[test]
    fn add_prose_page_surfaces_in_live_prose_page_list_when_resident() {
        // JP-339: on a resident doc, add_prose_page must write the new tab into
        // the live `prosePages`/`prosePageOrder` shared types (so connected
        // clients see it without reload). We prove it by flattening the live
        // handle — flatten reads the page list FROM the Y.Doc.
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("doc1".into()).unwrap();
        let handle = f.make_resident("doc1");

        let out = dispatch(
            &f.ctx(true),
            "docushark_add_prose_page",
            &json!({"docId": "doc1", "name": "Live Tab", "content": "body"}),
        )
        .unwrap();
        let page_id = out.result["id"].as_str().unwrap().to_string();

        let mut json = f.relay.get_document(&ws, &doc_id).unwrap();
        assert!(handle.flatten_into(&mut json));
        let rtp = &json["richTextPages"];
        assert_eq!(rtp["pages"][&page_id]["name"], "Live Tab", "tab in live page list");
        assert!(
            rtp["pageOrder"].as_array().unwrap().iter().any(|v| v.as_str() == Some(&page_id)),
            "new tab id present in flattened pageOrder"
        );
    }

    #[test]
    fn set_prose_replaces_content_and_html_passthrough_works() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let added = dispatch(
            &f.ctx(true),
            "docushark_add_prose_page",
            &json!({"docId": "doc1", "content": "old"}),
        )
        .unwrap();
        let page_id = added.result["id"].as_str().unwrap().to_string();

        dispatch(
            &f.ctx(true),
            "docushark_set_prose",
            &json!({"docId": "doc1", "pageId": page_id, "content": "<p>verbatim</p>", "format": "html"}),
        )
        .unwrap();

        let got = dispatch(
            &f.ctx(true),
            "docushark_get_prose",
            &json!({"docId": "doc1", "pageId": page_id}),
        )
        .unwrap();
        // HTML passes through un-rendered; the cold write mints a durable id
        // (JP-432 Pillar C) into the otherwise verbatim block.
        let content = got.result["page"]["content"].as_str().unwrap();
        assert!(
            content.starts_with("<p id=\"blk-") && content.ends_with("\">verbatim</p>"),
            "expected id-filled verbatim paragraph, got: {content}"
        );
    }

    // ---- JP-432 Pillar C: the id fill gate + id addressing over dispatch ----

    #[test]
    fn live_first_seed_skips_id_minting_then_next_write_fills() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        // A prose page with EMPTY content: hydration skips empty pages, so the
        // resident fragment stays empty and the first live set_prose becomes
        // the page's deterministic seed — the one path that must NOT mint
        // (JP-338: seed bytes are a pure function of the stored HTML).
        let added = dispatch(
            &f.ctx(true),
            "docushark_add_prose_page",
            &json!({"docId": "doc1", "name": "Gate"}),
        )
        .unwrap();
        let page_id = added.result["id"].as_str().unwrap().to_string();
        let _handle = f.make_resident("doc1");

        dispatch(
            &f.ctx(true),
            "docushark_set_prose",
            &json!({"docId": "doc1", "pageId": page_id, "content": "<p>seeded</p>", "format": "html"}),
        )
        .unwrap();
        let got = dispatch(
            &f.ctx(true),
            "docushark_get_prose",
            &json!({"docId": "doc1", "pageId": page_id}),
        )
        .unwrap();
        assert_eq!(
            got.result["page"]["content"], "<p>seeded</p>",
            "deterministic first seed must not mint ids"
        );

        // The fragment is now non-empty, so the next whole-page write is a live
        // rewrite (its own lineage) — ids fill.
        dispatch(
            &f.ctx(true),
            "docushark_set_prose",
            &json!({"docId": "doc1", "pageId": page_id, "content": "<p>second</p>", "format": "html"}),
        )
        .unwrap();
        let got = dispatch(
            &f.ctx(true),
            "docushark_get_prose",
            &json!({"docId": "doc1", "pageId": page_id}),
        )
        .unwrap();
        let content = got.result["page"]["content"].as_str().unwrap();
        assert!(
            content.starts_with("<p id=\"blk-") && content.ends_with("\">second</p>"),
            "post-seed write must fill ids: {content}"
        );
    }

    #[test]
    fn set_prose_by_id_edits_the_right_block() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let added = dispatch(
            &f.ctx(true),
            "docushark_add_prose_page",
            &json!({
                "docId": "doc1",
                "content": "<p id=\"blk-first0001\">alpha</p><p id=\"blk-second001\">beta</p>",
                "format": "html"
            }),
        )
        .unwrap();
        let page_id = added.result["id"].as_str().unwrap().to_string();

        dispatch(
            &f.ctx(true),
            "docushark_set_prose",
            &json!({"docId": "doc1", "pageId": page_id, "id": "blk-second001",
                    "content": "<p>gamma</p>", "format": "html"}),
        )
        .unwrap();

        let got = dispatch(
            &f.ctx(true),
            "docushark_get_prose",
            &json!({"docId": "doc1", "pageId": page_id}),
        )
        .unwrap();
        let content = got.result["page"]["content"].as_str().unwrap();
        assert!(content.contains("<p id=\"blk-first0001\">alpha</p>"), "sibling touched: {content}");
        assert!(
            content.contains("<p id=\"blk-second001\">gamma</p>"),
            "id-addressed block not replaced (or id continuity lost): {content}"
        );
    }

    #[test]
    fn block_verbs_require_anchor_or_id() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let err = dispatch(
            &f.ctx(true),
            "docushark_delete_block",
            &json!({"docId": "doc1", "pageId": "p1"}),
        )
        .unwrap_err();
        assert!(err.starts_with("ERR_TARGET_MISSING"), "{err}");
    }

    #[test]
    fn set_prose_rejects_unknown_format_and_missing_page() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let bad_fmt = dispatch(
            &f.ctx(true),
            "docushark_set_prose",
            &json!({"docId": "doc1", "pageId": "nope", "content": "x", "format": "rtf"}),
        )
        .unwrap_err();
        assert!(bad_fmt.contains("Unknown content format"));

        let missing = dispatch(
            &f.ctx(true),
            "docushark_set_prose",
            &json!({"docId": "doc1", "pageId": "nope", "content": "x"}),
        )
        .unwrap_err();
        assert!(missing.contains("not found"));
    }

    #[test]
    fn prose_writes_reject_oversized_content() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let big = "a".repeat(MAX_PROSE_CONTENT_BYTES + 1);

        // The size check fires before page lookup, so the page need not exist.
        for (tool, args) in [
            ("docushark_set_prose", json!({"docId": "doc1", "pageId": "p", "content": big.clone()})),
            ("docushark_add_prose_page", json!({"docId": "doc1", "content": big.clone()})),
        ] {
            let err = dispatch(&f.ctx(true), tool, &args).unwrap_err();
            assert!(err.contains("ERR_PROSE_TOO_LARGE"), "{tool}: {err}");
        }

        // Just under the cap passes the size gate (fails later for a real reason).
        let ok_size = "a".repeat(MAX_PROSE_CONTENT_BYTES);
        let err = dispatch(
            &f.ctx(true),
            "docushark_set_prose",
            &json!({"docId": "doc1", "pageId": "nope", "content": ok_size}),
        )
        .unwrap_err();
        assert!(!err.contains("ERR_PROSE_TOO_LARGE"), "under-cap must pass the size gate: {err}");
    }

    #[test]
    fn rename_prose_page_updates_name_and_get_document_lists_prose() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let added = dispatch(
            &f.ctx(true),
            "docushark_add_prose_page",
            &json!({"docId": "doc1", "name": "Draft"}),
        )
        .unwrap();
        let page_id = added.result["id"].as_str().unwrap().to_string();

        dispatch(
            &f.ctx(true),
            "docushark_rename_prose_page",
            &json!({"docId": "doc1", "pageId": page_id, "name": "Final"}),
        )
        .unwrap();

        let doc = dispatch(&f.ctx(true), "docushark_get_document", &json!({"docId": "doc1"})).unwrap();
        let prose = doc.result["prosePages"].as_array().unwrap();
        assert_eq!(prose.len(), 1);
        assert_eq!(prose[0]["id"], page_id.as_str());
        assert_eq!(prose[0]["name"], "Final");
    }

    #[test]
    fn prose_writes_refuse_local_docs() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        f.local.mirror(&WorkspaceId::single_tenant(), make_doc("local1", "p1", "Local")).unwrap();
        for (tool, args) in [
            ("docushark_add_prose_page", json!({"docId":"local1","content":"x"})),
            ("docushark_set_prose", json!({"docId":"local1","pageId":"p","content":"x"})),
            ("docushark_rename_prose_page", json!({"docId":"local1","pageId":"p","name":"y"})),
        ] {
            let err = dispatch(&f.ctx(true), tool, &args).unwrap_err();
            assert!(err.contains("read-only"), "{} -> {}", tool, err);
        }
    }

    // ---- JP-350: document-level rename / delete ----

    #[test]
    fn rename_document_updates_name_in_get_and_list_and_bumps_modified() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());

        let out = dispatch(
            &f.ctx(true),
            "docushark_rename_document",
            &json!({"docId": "doc1", "name": "Renamed Doc"}),
        )
        .unwrap();
        assert_eq!(out.result["id"], "doc1");
        assert_eq!(out.result["name"], "Renamed Doc");

        let got = dispatch(&f.ctx(true), "docushark_get_document", &json!({"docId": "doc1"})).unwrap();
        assert_eq!(got.result["name"], "Renamed Doc");
        // The seed doc starts at modifiedAt = 1; a rename stamps wall-clock now.
        assert!(
            got.result["modifiedAt"].as_u64().unwrap() > 1,
            "modifiedAt bumped: {:?}",
            got.result["modifiedAt"]
        );

        let list = dispatch(&f.ctx(true), "docushark_list_documents", &json!({})).unwrap();
        let doc = list.result["documents"]
            .as_array()
            .unwrap()
            .iter()
            .find(|d| d["id"] == "doc1")
            .expect("doc1 listed");
        assert_eq!(doc["name"], "Renamed Doc");
    }

    #[test]
    fn rename_document_validates_name_and_target() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());

        // Empty / whitespace-only names are rejected (no write).
        for bad in ["", "   "] {
            let err = dispatch(
                &f.ctx(true),
                "docushark_rename_document",
                &json!({"docId": "doc1", "name": bad}),
            )
            .unwrap_err();
            assert!(err.contains("must not be empty"), "name {bad:?}: {err}");
        }
        // The original name is untouched after the rejected writes.
        let got = dispatch(&f.ctx(true), "docushark_get_document", &json!({"docId": "doc1"})).unwrap();
        assert_eq!(got.result["name"], "Relay Doc");

        // Unknown document id → not-found error (via the read in mutate_with_retry).
        let err = dispatch(
            &f.ctx(true),
            "docushark_rename_document",
            &json!({"docId": "nope", "name": "X"}),
        )
        .unwrap_err();
        assert!(err.contains("not found"), "{err}");

        // Surrounding whitespace is trimmed.
        let out = dispatch(
            &f.ctx(true),
            "docushark_rename_document",
            &json!({"docId": "doc1", "name": "  Trimmed  "}),
        )
        .unwrap();
        assert_eq!(out.result["name"], "Trimmed");
    }

    #[test]
    fn rename_document_is_idempotent_for_same_name() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        for _ in 0..2 {
            dispatch(
                &f.ctx(true),
                "docushark_rename_document",
                &json!({"docId": "doc1", "name": "Same"}),
            )
            .unwrap();
        }
        let got = dispatch(&f.ctx(true), "docushark_get_document", &json!({"docId": "doc1"})).unwrap();
        assert_eq!(got.result["name"], "Same");
    }

    #[test]
    fn rename_document_resident_broadcasts_title_nonresident_does_not() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("doc1".into()).unwrap();
        let handle = f.make_resident("doc1");
        assert!(f.broadcasts().is_empty(), "no broadcast before rename");

        dispatch(
            &f.ctx(true),
            "docushark_rename_document",
            &json!({"docId": "doc1", "name": "Renamed"}),
        )
        .unwrap();

        // Resident → a live metadata-title frame was broadcast (no reload needed).
        assert!(!f.broadcasts().is_empty(), "resident rename broadcasts a frame");

        // The live Y.Doc's metadata.title is now "Renamed": flatten adopts it over
        // a deliberately-wrong probe name (its updatedAt == the stamped modifiedAt,
        // so the flatten title-adoption guard fires). This would NOT happen if
        // set_metadata_title hadn't updated the resident Y.Doc.
        let mut probe = f.relay.get_document(&ws, &doc_id).unwrap();
        probe["name"] = json!("PROBE-WRONG");
        assert!(handle.flatten_into(&mut probe), "flatten wrote");
        assert_eq!(probe["name"], "Renamed", "resident Y.Doc title updated live");

        // A non-resident rename persists but broadcasts nothing.
        let f2 = seed(&dir.path().join("nr").to_path_buf());
        dispatch(
            &f2.ctx(true),
            "docushark_rename_document",
            &json!({"docId": "doc1", "name": "Standalone"}),
        )
        .unwrap();
        assert!(f2.broadcasts().is_empty(), "non-resident rename does not broadcast");
        let got = dispatch(&f2.ctx(true), "docushark_get_document", &json!({"docId": "doc1"})).unwrap();
        assert_eq!(got.result["name"], "Standalone");
    }

    #[test]
    fn rename_document_title_survives_save_evict_rejoin() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("doc1".into()).unwrap();
        let _ = f.make_resident("doc1");

        dispatch(
            &f.ctx(true),
            "docushark_rename_document",
            &json!({"docId": "doc1", "name": "RoundTrip"}),
        )
        .unwrap();

        // Evict (drop the live Y.Doc) and re-hydrate from the persisted JSON —
        // the save→evict→rejoin cycle a real client triggers. The rehydrated
        // Y.Doc must carry the new title (JP-326 round-trip guard).
        f.registry.evict(&ws, &doc_id);
        let handle2 = f.make_resident("doc1");
        let mut probe = f.relay.get_document(&ws, &doc_id).unwrap();
        probe["name"] = json!("PROBE");
        assert!(handle2.flatten_into(&mut probe), "flatten wrote");
        assert_eq!(probe["name"], "RoundTrip", "title survived save→evict→rejoin");
    }

    #[test]
    fn document_manage_tools_refuse_local_docs() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        f.local.mirror(&WorkspaceId::single_tenant(), make_doc("local1", "p1", "Local")).unwrap();
        for (tool, args) in [
            ("docushark_rename_document", json!({"docId": "local1", "name": "y"})),
            ("docushark_delete_document", json!({"docId": "local1"})),
        ] {
            let err = dispatch(&f.ctx(true), tool, &args).unwrap_err();
            assert!(err.contains("read-only"), "{tool} -> {err}");
        }
    }

    #[test]
    fn delete_document_removes_doc_and_fires_sink() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("doc1".into()).unwrap();

        let out = dispatch(&f.ctx(true), "docushark_delete_document", &json!({"docId": "doc1"})).unwrap();
        assert_eq!(out.result["deleted"], "doc1");
        // A delete must NOT set changed_doc_id (that broadcasts Updated → reload).
        assert!(out.changed_doc_id.is_none(), "delete sets no changed_doc_id");

        // Gone from the store + list.
        assert!(f.relay.get_document(&ws, &doc_id).is_err(), "doc deleted from store");
        let list = dispatch(&f.ctx(true), "docushark_list_documents", &json!({})).unwrap();
        assert!(
            !list.result["documents"].as_array().unwrap().iter().any(|d| d["id"] == "doc1"),
            "doc1 no longer listed"
        );

        // The post-delete sink fired (Deleted event + blob release in production).
        let dels = f.deletions();
        assert!(dels.iter().any(|(w, d, _)| *w == ws && *d == doc_id), "delete sink fired: {dels:?}");
        // DSK-269: with the metadata from before the delete, which decides who
        // hears of it; the store no longer has it.
        let former = dels.iter().find(|(_, d, _)| *d == doc_id).and_then(|(_, _, m)| m.clone());
        assert_eq!(former.map(|m| m.name), Some("Relay Doc".to_string()), "the sink gets the pre-delete metadata");
    }

    #[test]
    fn delete_document_missing_errors_and_skips_sink() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let err = dispatch(&f.ctx(true), "docushark_delete_document", &json!({"docId": "nope"}))
            .unwrap_err();
        assert!(err.contains("not found"), "{err}");
        assert!(f.deletions().is_empty(), "no delete sink for a missing doc");
    }

    #[test]
    fn delete_document_evicts_resident_without_resurrecting() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("doc1".into()).unwrap();
        let _ = f.make_resident("doc1");
        assert!(f.registry.get(&ws, &doc_id).is_some(), "resident before delete");

        dispatch(&f.ctx(true), "docushark_delete_document", &json!({"docId": "doc1"})).unwrap();

        // Evicted (no live handle can re-snapshot) and the file stays gone.
        assert!(f.registry.get(&ws, &doc_id).is_none(), "resident handle evicted");
        assert!(f.relay.get_document(&ws, &doc_id).is_err(), "doc stays deleted");
        assert!(f.deletions().iter().any(|(_, d, _)| *d == doc_id), "delete sink fired");
    }

    /// A delete that fails before it removes anything leaves the document open
    /// as it was: its live state is kept, an unsaved edit and all.
    #[test]
    fn a_delete_that_fails_before_removing_anything_keeps_the_live_document() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("doc1".into()).unwrap();
        let live = f.make_resident("doc1");
        let shape = json!({"id": "unsaved", "type": "rectangle", "x": 0, "y": 0, "width": 10, "height": 10});
        live.insert_shapes("p1", &[("unsaved".to_string(), shape)]).unwrap();
        live.mark_dirty();
        f.relay.fail_next_delete(&ws, &doc_id);
        assert!(dispatch(&f.ctx(true), "docushark_delete_document", &json!({"docId": "doc1"})).is_err());

        let kept = f.registry.get(&ws, &doc_id).expect("the live document is kept");
        assert!(Arc::ptr_eq(&kept, &live), "the same live state");
        assert!(kept.take_dirty(), "with its unsaved edit");
    }

    /// A delete that fails once it has removed the document's body (here the
    /// index can't be written) is reported as failed, and the document is
    /// deleted all the same: its deletion is announced, as a delete's is.
    /// One that fails before it removes anything leaves the document as it
    /// was, and announces nothing.
    #[test]
    fn a_delete_that_fails_part_way_still_announces_the_deletion() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("doc1".into()).unwrap();
        f.relay.fail_next_delete(&ws, &doc_id);
        assert!(dispatch(&f.ctx(true), "docushark_delete_document", &json!({"docId": "doc1"})).is_err());
        assert!(f.relay.get_document(&ws, &doc_id).is_ok(), "nothing was removed");
        assert!(!f.relay.is_deleted(&ws, &doc_id));
        assert!(f.deletions().is_empty(), "nor a deletion announced");

        let index = f.relay.documents_dir().join("workspaces").join(ws.as_str()).join("index.json");
        std::fs::remove_file(&index).unwrap();
        std::fs::create_dir_all(index.join("blocker")).unwrap();
        let failed = dispatch(&f.ctx(true), "docushark_delete_document", &json!({"docId": "doc1"}));
        std::fs::remove_dir_all(&index).unwrap();

        assert!(failed.is_err(), "the failure is reported");
        assert!(f.relay.is_deleted(&ws, &doc_id), "the document is deleted");
        assert!(f.deletions().iter().any(|(_, d, _)| *d == doc_id), "and its deletion announced");
    }

    // ---- JP-349: canvas + prose page-count split in list_documents ----

    #[test]
    fn list_documents_reports_canvas_and_prose_split() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        // seed's doc1 is canvas-only (no richTextPages). Add one with prose.
        f.relay
            .save_document(
                &WorkspaceId::single_tenant(),
                json!({
                    "id": "d2",
                    "name": "D2",
                    "pageOrder": ["c1", "c2"],
                    "richTextPages": {"pages": {}, "pageOrder": ["r1", "r2", "r3"], "activePageId": "r1"},
                }),
            )
            .unwrap();

        let out = dispatch(&f.ctx(true), "docushark_list_documents", &json!({})).unwrap();
        let docs = out.result["documents"].as_array().unwrap();

        let d1 = docs.iter().find(|d| d["id"] == "doc1").unwrap();
        assert_eq!(d1["pageCount"], 1);
        assert_eq!(d1["canvasPageCount"], 1);
        assert_eq!(d1["prosePageCount"], 0);

        let d2 = docs.iter().find(|d| d["id"] == "d2").unwrap();
        assert_eq!(d2["pageCount"], 5, "2 canvas + 3 prose");
        assert_eq!(d2["canvasPageCount"], 2);
        assert_eq!(d2["prosePageCount"], 3);
    }

    // ---- JP-312 "talk back": write tools report heal / drop / clamp ----

    #[test]
    fn add_shape_reports_unknown_key_and_clean_write_is_quiet() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());

        // Unknown top-level key ("fillColor" — the agent's fill typo) → reported.
        let out = dispatch(
            &f.ctx(true),
            "docushark_add_shape",
            &json!({"docId":"doc1","pageId":"p1","shape":{"kind":"rectangle","x":0,"y":0,"fillColor":"#f00"}}),
        )
        .unwrap();
        let fixes = out.result["fixes"].as_array().expect("fixes present");
        assert_eq!(fixes.len(), 1);
        assert_eq!(fixes[0]["field"], "fillColor");
        assert_eq!(fixes[0]["action"], "dropped_unknown");

        // A clean write has NO `fixes` key at all (quiet success, not []).
        let clean = dispatch(
            &f.ctx(true),
            "docushark_add_shape",
            &json!({"docId":"doc1","pageId":"p1","shape":{"kind":"rectangle","x":0,"y":0}}),
        )
        .unwrap();
        assert!(clean.result.get("fixes").is_none(), "clean write stays quiet");
    }

    #[test]
    fn add_shape_reports_fixes_on_both_resident_and_json_paths() {
        // The multi-area seam: fixes derive from the input DSL, so they must
        // surface whether the write took the live Y.Doc path or the JSON path.
        let bad = json!({"docId":"doc1","pageId":"p1","shape":{"kind":"rectangle","x":0,"y":0,"fillColor":"#f00"}});

        // JSON path (non-resident).
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let json_path = dispatch(&f.ctx(true), "docushark_add_shape", &bad).unwrap();
        assert!(json_path.result.get("fixes").is_some(), "JSON path reports fixes");

        // Live path (resident).
        let dir2 = TempDir::new().unwrap();
        let f2 = seed(&dir2.path().to_path_buf());
        let _ = f2.make_resident("doc1");
        let live_path = dispatch(&f2.ctx(true), "docushark_add_shape", &bad).unwrap();
        assert!(live_path.result.get("fixes").is_some(), "live path reports fixes");
    }

    #[test]
    fn add_shape_fix_is_observational_not_behavioral() {
        // Reporting a dropped unknown key must NOT change what's persisted: the
        // shape built with the junk key is byte-identical to one without it.
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());

        let with_junk = dispatch(
            &f.ctx(true),
            "docushark_add_shape",
            &json!({"docId":"doc1","pageId":"p1","shape":{"kind":"rectangle","x":7,"y":8,"w":33,"fillColor":"#f00"}}),
        )
        .unwrap();
        let id_junk = with_junk.result["id"].as_str().unwrap().to_string();

        let clean = dispatch(
            &f.ctx(true),
            "docushark_add_shape",
            &json!({"docId":"doc1","pageId":"p1","shape":{"kind":"rectangle","x":7,"y":8,"w":33}}),
        )
        .unwrap();
        let id_clean = clean.result["id"].as_str().unwrap().to_string();

        let read = |id: &str| {
            let s = dispatch(
                &f.ctx(true),
                "docushark_get_shape",
                &json!({"docId":"doc1","pageId":"p1","id":id}),
            )
            .unwrap()
            .result;
            // get_shape returns { shape: {…dsl incl id}, source }. Drop the
            // differing id so we compare the shape bodies.
            let mut shape = s["shape"].clone();
            shape.as_object_mut().unwrap().remove("id");
            shape
        };
        assert_eq!(read(&id_junk), read(&id_clean), "junk key changed nothing persisted");
    }

    #[test]
    fn add_shapes_tags_fixes_with_shape_index() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let out = dispatch(
            &f.ctx(true),
            "docushark_add_shapes",
            &json!({"docId":"doc1","pageId":"p1","shapes":[
                {"kind":"rectangle","x":0,"y":0},
                {"kind":"rectangle","x":10,"y":10,"bogus":1}
            ]}),
        )
        .unwrap();
        let fixes = out.result["fixes"].as_array().expect("fixes present");
        assert_eq!(fixes.len(), 1);
        assert_eq!(fixes[0]["field"], "bogus");
        assert_eq!(fixes[0]["shape"], 1, "tagged with the offending shape index");
    }

    #[test]
    fn update_shape_reports_unknown_patch_key_and_keeps_changes() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let id = dispatch(
            &f.ctx(true),
            "docushark_add_shape",
            &json!({"docId":"doc1","pageId":"p1","shape":{"kind":"rectangle","x":0,"y":0}}),
        )
        .unwrap()
        .result["id"]
            .as_str()
            .unwrap()
            .to_string();

        let out = dispatch(
            &f.ctx(true),
            "docushark_update_shape",
            &json!({"docId":"doc1","pageId":"p1","id":id,"patch":{"x":99,"nope":1}}),
        )
        .unwrap();
        // The valid field still applied…
        assert!(out.result["changed"].as_array().unwrap().iter().any(|c| c == "x"));
        // …and the junk key was reported.
        let fixes = out.result["fixes"].as_array().expect("fixes present");
        assert_eq!(fixes[0]["field"], "nope");
        assert_eq!(fixes[0]["action"], "dropped_unknown");
    }

    #[test]
    fn insert_section_reports_level_clamp_and_persists_h6() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let page_id = seed_prose(&f, "# Top");

        let out = dispatch(
            &f.ctx(true),
            "docushark_insert_section",
            &json!({"docId":"doc1","pageId":page_id,"level":9,"title":"Deep"}),
        )
        .unwrap();
        let fixes = out.result["fixes"].as_array().expect("clamp reported");
        assert_eq!(fixes[0]["field"], "level");
        assert_eq!(fixes[0]["action"], "clamped");

        // Heal + report agree: the persisted heading is h6.
        let outline = dispatch(
            &f.ctx(true),
            "docushark_get_outline",
            &json!({"docId":"doc1","pageId":page_id}),
        )
        .unwrap();
        let deep = outline.result["outline"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["title"] == "Deep")
            .unwrap();
        assert_eq!(deep["level"], 6);

        // An in-range level reports nothing.
        let clean = dispatch(
            &f.ctx(true),
            "docushark_insert_section",
            &json!({"docId":"doc1","pageId":page_id,"level":3,"title":"Fine"}),
        )
        .unwrap();
        assert!(clean.result.get("fixes").is_none());
    }

    // ---- JP-432 Pillar D: get_table / edit_table glue --------------------------
    // Op semantics are pinned exhaustively in sync::prose_table; these cover the
    // tool layer: arg translation, selector, live/cold write paths, id fill.

    /// Seed "doc1" with a prose page holding a merged 2-col table; returns pageId.
    fn seed_table_page(f: &Fixture) -> String {
        let added = dispatch(
            &f.ctx(true),
            "docushark_add_prose_page",
            &json!({"docId": "doc1", "name": "Tables"}),
        )
        .unwrap();
        let page_id = added.result["id"].as_str().unwrap().to_string();
        dispatch(
            &f.ctx(true),
            "docushark_set_prose",
            &json!({"docId": "doc1", "pageId": page_id, "format": "html", "content":
                "<table><tr><th colspan=\"2\"><p>Wide</p></th></tr>\
                 <tr><td><p>a</p></td><td><p>b</p></td></tr></table>"}),
        )
        .unwrap();
        page_id
    }

    #[test]
    fn get_table_returns_span_aware_grid_with_cell_ids() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let page_id = seed_table_page(&f);

        let out = dispatch(
            &f.ctx(true),
            "docushark_get_table",
            &json!({"docId": "doc1", "pageId": page_id}),
        )
        .unwrap();
        let table = &out.result["table"];
        assert_eq!((table["rows"].as_u64(), table["cols"].as_u64()), (Some(2), Some(2)));
        let cells = table["cells"].as_array().unwrap();
        assert_eq!(cells.len(), 3);
        assert_eq!(cells[0]["colspan"], json!(2));
        assert_eq!(cells[0]["tag"], json!("th"));
        assert_eq!(cells[0]["text"], json!("Wide"));
        // set_prose filled ids (cold write) — the grid must surface them so an
        // agent can edit cell TEXT via set_prose by id.
        assert!(
            cells[1]["id"].as_str().unwrap_or("").starts_with("blk-"),
            "cell id missing: {cells:?}"
        );
    }

    #[test]
    fn edit_table_add_row_persists_and_fills_ids_cold() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let page_id = seed_table_page(&f);

        let out = dispatch(
            &f.ctx(true),
            "docushark_edit_table",
            &json!({"docId": "doc1", "pageId": page_id, "op": "addRow", "row": 1, "side": "after"}),
        )
        .unwrap();
        assert_eq!(out.result["ok"], json!(true));
        assert_eq!(out.result["table"]["rows"], json!(3));
        // The new row's fresh cells carry filled paragraph ids (post-fill grid).
        let cells = out.result["table"]["cells"].as_array().unwrap();
        let new_row_cell = cells.iter().find(|c| c["row"] == json!(2)).unwrap();
        assert!(
            new_row_cell["id"].as_str().unwrap_or("").starts_with("blk-"),
            "new cell must gain a filled id: {cells:?}"
        );
        // Persisted (cold JSON path).
        let got = dispatch(
            &f.ctx(true),
            "docushark_get_prose",
            &json!({"docId": "doc1", "pageId": page_id}),
        )
        .unwrap();
        let content = got.result["page"]["content"].as_str().unwrap();
        assert!(content.contains("colspan=\"2\""), "merge must survive: {content}");
        assert_eq!(content.matches("<tr>").count(), 3, "{content}");
    }

    #[test]
    fn edit_table_merge_then_split_round_trips() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let page_id = seed_table_page(&f);

        let merged = dispatch(
            &f.ctx(true),
            "docushark_edit_table",
            &json!({"docId": "doc1", "pageId": page_id, "op": "mergeCells",
                    "fromRow": 1, "fromCol": 0, "toRow": 1, "toCol": 1}),
        )
        .unwrap();
        let cells = merged.result["table"]["cells"].as_array().unwrap();
        let anchor = cells.iter().find(|c| c["row"] == json!(1)).unwrap();
        assert_eq!(anchor["colspan"], json!(2));
        assert_eq!(anchor["text"], json!("a b"));

        let split = dispatch(
            &f.ctx(true),
            "docushark_edit_table",
            &json!({"docId": "doc1", "pageId": page_id, "op": "splitCell", "row": 1, "col": 0}),
        )
        .unwrap();
        assert_eq!(split.result["table"]["cells"].as_array().unwrap().len(), 3);
    }

    #[test]
    fn edit_table_live_path_updates_the_resident_fragment() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let page_id = seed_table_page(&f);
        let _handle = f.make_resident("doc1");

        // Boundary INSIDE the merged header (after col 0) — the span grows.
        let out = dispatch(
            &f.ctx(true),
            "docushark_edit_table",
            &json!({"docId": "doc1", "pageId": page_id, "op": "addColumn", "col": 0, "side": "after"}),
        )
        .unwrap();
        assert_eq!(out.result["table"]["cols"], json!(3));
        // get_prose reads the LIVE fragment when resident — the column is there.
        let got = dispatch(
            &f.ctx(true),
            "docushark_get_prose",
            &json!({"docId": "doc1", "pageId": page_id}),
        )
        .unwrap();
        let content = got.result["page"]["content"].as_str().unwrap();
        assert!(content.contains("colspan=\"3\""), "crossing span must grow live: {content}");
    }

    #[test]
    fn edit_table_selector_and_arg_errors() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let page_id = seed_table_page(&f);
        // A second table makes the bare selector ambiguous.
        dispatch(
            &f.ctx(true),
            "docushark_insert_block",
            &json!({"docId": "doc1", "pageId": page_id, "anchor": "a", "format": "html",
                    "content": "<table><tr><td><p>other</p></td></tr></table>"}),
        )
        .unwrap();

        let ambiguous = dispatch(
            &f.ctx(true),
            "docushark_get_table",
            &json!({"docId": "doc1", "pageId": page_id}),
        )
        .unwrap_err();
        assert!(ambiguous.starts_with("ERR_TABLE_AMBIGUOUS"), "{ambiguous}");

        let by_anchor = dispatch(
            &f.ctx(true),
            "docushark_get_table",
            &json!({"docId": "doc1", "pageId": page_id, "anchor": "other"}),
        )
        .unwrap();
        assert_eq!(by_anchor.result["table"]["tableIndex"], json!(1));

        let missing = dispatch(
            &f.ctx(true),
            "docushark_edit_table",
            &json!({"docId": "doc1", "pageId": page_id, "tableIndex": 0, "op": "addRow"}),
        )
        .unwrap_err();
        assert!(missing.contains("requires 'row'"), "{missing}");

        let range = dispatch(
            &f.ctx(true),
            "docushark_edit_table",
            &json!({"docId": "doc1", "pageId": page_id, "tableIndex": 0, "op": "deleteRow", "row": 9}),
        )
        .unwrap_err();
        assert!(range.starts_with("ERR_CELL_RANGE"), "{range}");

        let both = dispatch(
            &f.ctx(true),
            "docushark_get_table",
            &json!({"docId": "doc1", "pageId": page_id, "tableIndex": 0, "anchor": "a"}),
        )
        .unwrap_err();
        assert!(both.contains("not both"), "{both}");
    }

    /// Prose HTML without its block ids, for comparing structure.
    fn strip_ids(html: &str) -> String {
        let mut out = String::new();
        let mut rest = html;
        while let Some(i) = rest.find(" id=\"") {
            out.push_str(&rest[..i]);
            let after = &rest[i + 5..];
            let end = after.find('"').expect("an id attribute is quoted");
            rest = &after[end + 1..];
        }
        out.push_str(rest);
        out
    }

    /// DSK-335, through the tools, on a closed document (the stored page).
    #[test]
    fn list_edits_land_at_the_anchored_level() {
        list_edits(false);
    }

    /// DSK-335, through the tools, on a document open in the relay (the live
    /// Y.Doc fragment).
    #[test]
    fn list_edits_land_at_the_anchored_level_live() {
        list_edits(true);
    }

    /// A Markdown list inserted beside a bullet joins its list at the bullet's
    /// level, and delete_block removes one line of a list item unless told to
    /// take the whole item.
    fn list_edits(resident: bool) {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let added = dispatch(&f.ctx(true), "docushark_add_prose_page", &json!({"docId": "doc1", "name": "Lists"}))
            .unwrap();
        let page = added.result["id"].as_str().unwrap().to_string();
        dispatch(
            &f.ctx(true),
            "docushark_set_prose",
            &json!({"docId": "doc1", "pageId": page, "format": "html", "content":
                "<ul><li><p>alpha</p><p>alpha note</p><ul><li><p>alpha child</p></li></ul></li>\
                 <li><p>omega</p></li></ul>"}),
        )
        .unwrap();
        if resident {
            f.make_resident("doc1");
        }
        let read = |f: &Fixture| -> String {
            let got = dispatch(&f.ctx(true), "docushark_get_prose", &json!({"docId": "doc1", "pageId": page})).unwrap();
            strip_ids(got.result["page"]["content"].as_str().unwrap())
        };

        // A Markdown list beside a bullet: two sibling bullets, after the whole item.
        dispatch(
            &f.ctx(true),
            "docushark_insert_block",
            &json!({"docId": "doc1", "pageId": page, "anchor": "alpha", "content": "- beta\n- gamma"}),
        )
        .unwrap();
        assert_eq!(
            read(&f),
            "<ul><li><p>alpha</p><p>alpha note</p><ul><li><p>alpha child</p></li></ul></li>\
             <li><p>beta</p></li><li><p>gamma</p></li><li><p>omega</p></li></ul>"
        );

        // One line of an item that holds more: only that line goes.
        dispatch(&f.ctx(true), "docushark_delete_block", &json!({"docId": "doc1", "pageId": page, "anchor": "alpha note"}))
            .unwrap();
        assert_eq!(
            read(&f),
            "<ul><li><p>alpha</p><ul><li><p>alpha child</p></li></ul></li>\
             <li><p>beta</p></li><li><p>gamma</p></li><li><p>omega</p></li></ul>"
        );

        // The line heading nested items is refused, and nothing changes.
        let refused = dispatch(
            &f.ctx(true),
            "docushark_delete_block",
            &json!({"docId": "doc1", "pageId": page, "anchor": "alpha"}),
        )
        .unwrap_err();
        assert!(refused.starts_with("ERR_DELETE_ITEM_HEAD"), "{refused}");
        assert!(read(&f).contains("<p>alpha child</p>"));

        // wholeItem takes the item with its nested items.
        dispatch(
            &f.ctx(true),
            "docushark_delete_block",
            &json!({"docId": "doc1", "pageId": page, "anchor": "alpha", "wholeItem": true}),
        )
        .unwrap();
        assert_eq!(read(&f), "<ul><li><p>beta</p></li><li><p>gamma</p></li><li><p>omega</p></li></ul>");

        // The only line of an item still removes the bullet.
        dispatch(&f.ctx(true), "docushark_delete_block", &json!({"docId": "doc1", "pageId": page, "anchor": "gamma"}))
            .unwrap();
        assert_eq!(read(&f), "<ul><li><p>beta</p></li><li><p>omega</p></li></ul>");

        // A heading can't start a list item: refused, and nothing changes.
        let refused = dispatch(
            &f.ctx(true),
            "docushark_insert_block",
            &json!({"docId": "doc1", "pageId": page, "anchor": "omega", "content": "## Next"}),
        )
        .unwrap_err();
        assert!(refused.starts_with("ERR_INSERT_ITEM_HEAD"), "{refused}");
        assert_eq!(read(&f), "<ul><li><p>beta</p></li><li><p>omega</p></li></ul>");

        // A line with an image: the image stays under its line, in the new bullet.
        dispatch(
            &f.ctx(true),
            "docushark_insert_block",
            &json!({"docId": "doc1", "pageId": page, "anchor": "omega", "content": "see ![x](https://example.invalid/x.png)"}),
        )
        .unwrap();
        let after = read(&f);
        assert!(after.starts_with("<ul><li><p>beta</p></li><li><p>omega</p></li><li><p>see</p><img "), "{after}");
        assert!(after.ends_with("</li></ul>") && after.matches("<li>").count() == 3, "{after}");
    }

    /// DSK-337: a list item that starts with each block that can't start one, in
    /// Markdown as an agent writes it: the block's type, and the block as a
    /// refusal names it.
    const HEADLESS_MARKDOWN_LISTS: &[(&str, &str, &str)] = &[
        ("- ![x](https://example.invalid/x.png)", "image", "an image"),
        ("- ```\n  code\n  ```", "codeBlock", "a code block"),
        ("- ## Title", "heading", "a heading"),
        ("- | a | b |\n  | - | - |\n  | 1 | 2 |", "table", "a table"),
        ("- > quoted", "blockquote", "a quote"),
        ("- - deep", "bulletList", "a nested list"),
    ];

    /// A well-formed list with blocks after an item's line, every line named by
    /// its id, so a write fills nothing and stores it as given.
    const WELL_FORMED_LIST: &str = "<ul><li><p id=\"blk-dsk337line\">line</p>\
        <img src=\"https://example.invalid/x.png\"><pre id=\"blk-dsk337code\"><code>code</code></pre>\
        <p id=\"blk-dsk337more\">more</p><table><tr><td><p id=\"blk-dsk337cell\">cell</p></td></tr></table>\
        <blockquote><p id=\"blk-dsk337quot\">quoted</p></blockquote></li>\
        <li><p id=\"blk-dsk337next\">next</p><ul><li><p id=\"blk-dsk337nest\">nested</p></li></ul></li></ul>";

    /// A page as a document importer writes it: an item holding only a nested
    /// list, an item that starts with a code block, and an image bullet.
    const IMPORTED_LIST: &str = "<ul><li><ul><li><p>child</p></li></ul></li>\
        <li><pre><code>npm i</code></pre><p>then run it</p></li>\
        <li><p><img src=\"https://example.invalid/i.png\"></p></li></ul>";

    /// IMPORTED_LIST as stored: each item starts with a line.
    const IMPORTED_LIST_STORED: &str = "<ul><li><p></p><ul><li><p>child</p></li></ul></li>\
        <li><p></p><pre><code>npm i</code></pre><p>then run it</p></li>\
        <li><p></p><img src=\"https://example.invalid/i.png\"></li></ul>";

    /// The `added_line` fixes in a prose write's result, as (path, nodeType).
    fn added_lines(result: &Value) -> Vec<(String, String)> {
        let Some(fixes) = result["fixes"].as_array() else {
            return Vec::new();
        };
        fixes
            .iter()
            .filter(|fix| fix["action"] == "added_line")
            .map(|fix| {
                (
                    fix["path"].as_str().unwrap().to_string(),
                    fix["nodeType"].as_str().unwrap().to_string(),
                )
            })
            .collect()
    }

    fn line_fix(path: &str, node_type: &str) -> (String, String) {
        (path.to_string(), node_type.to_string())
    }

    /// A prose page's stored content.
    fn page_content(f: &Fixture, page: &str) -> String {
        let got = dispatch(
            &f.ctx(true),
            "docushark_get_prose",
            &json!({"docId": "doc1", "pageId": page}),
        )
        .unwrap();
        got.result["page"]["content"].as_str().unwrap().to_string()
    }

    /// DSK-337, set_prose replacing the whole page of a closed document (the
    /// stored page).
    #[test]
    fn a_whole_page_write_gives_each_list_item_a_first_line() {
        whole_page_list_repair(false);
    }

    /// DSK-337, set_prose replacing the whole page of a document open in the
    /// relay (the live Y.Doc fragment).
    #[test]
    fn a_whole_page_write_gives_each_list_item_a_first_line_live() {
        whole_page_list_repair(true);
    }

    /// set_prose without an anchor gives a list item that starts with another
    /// block an empty first line, and reports it in `fixes`; a well-formed list
    /// is stored exactly as given.
    fn whole_page_list_repair(resident: bool) {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let page = seed_prose(&f, "- kept");
        if resident {
            f.make_resident("doc1");
        }
        let write = |content: &str, format: &str| -> Value {
            dispatch(
                &f.ctx(true),
                "docushark_set_prose",
                &json!({"docId": "doc1", "pageId": page, "format": format, "content": content}),
            )
            .unwrap()
            .result
        };

        for (content, node_type, _) in HEADLESS_MARKDOWN_LISTS {
            let result = write(content, "markdown");
            assert_eq!(
                added_lines(&result),
                [line_fix("0/bulletList/0/listItem", node_type)],
                "{content}"
            );
            let stored = page_content(&f, &page);
            assert!(
                strip_ids(&stored).starts_with("<ul><li><p></p>"),
                "{content}: {stored}"
            );
            // What is stored needs no repair.
            assert!(
                crate::sync::repair_list_item_heads(&stored).1.is_empty(),
                "{stored}"
            );
        }

        let result = write(IMPORTED_LIST, "html");
        assert_eq!(strip_ids(&page_content(&f, &page)), IMPORTED_LIST_STORED);
        assert_eq!(
            added_lines(&result),
            [
                line_fix("0/bulletList/0/listItem", "bulletList"),
                line_fix("0/bulletList/1/listItem", "codeBlock")
            ]
        );

        let result = write(WELL_FORMED_LIST, "html");
        assert_eq!(page_content(&f, &page), WELL_FORMED_LIST);
        assert!(added_lines(&result).is_empty(), "{result}");
    }

    /// DSK-337: add_prose_page gives a list item that starts with another block
    /// an empty first line, and reports it; a well-formed list is stored as
    /// given.
    #[test]
    fn a_new_page_gives_each_list_item_a_first_line() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        for (content, node_type, _) in HEADLESS_MARKDOWN_LISTS {
            let added = dispatch(
                &f.ctx(true),
                "docushark_add_prose_page",
                &json!({"docId": "doc1", "content": content}),
            )
            .unwrap();
            assert_eq!(
                added_lines(&added.result),
                [line_fix("0/bulletList/0/listItem", node_type)],
                "{content}"
            );
            let stored = page_content(&f, added.result["id"].as_str().unwrap());
            assert!(
                strip_ids(&stored).starts_with("<ul><li><p></p>"),
                "{content}: {stored}"
            );
        }
        let added = dispatch(
            &f.ctx(true),
            "docushark_add_prose_page",
            &json!({"docId": "doc1", "format": "html", "content": IMPORTED_LIST}),
        )
        .unwrap();
        assert_eq!(
            strip_ids(&page_content(&f, added.result["id"].as_str().unwrap())),
            IMPORTED_LIST_STORED
        );
        assert_eq!(added_lines(&added.result).len(), 2, "{}", added.result);

        let added = dispatch(
            &f.ctx(true),
            "docushark_add_prose_page",
            &json!({"docId": "doc1", "format": "html", "content": WELL_FORMED_LIST}),
        )
        .unwrap();
        assert_eq!(
            page_content(&f, added.result["id"].as_str().unwrap()),
            WELL_FORMED_LIST
        );
        assert!(added.result.get("fixes").is_none(), "{}", added.result);
    }

    /// DSK-337: insert_section gives a list item in its body that starts with
    /// another block an empty first line, reported beside the level clamp with
    /// a path that counts from the body; a well-formed body is stored as given.
    #[test]
    fn a_section_body_gives_each_list_item_a_first_line() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let page = seed_prose(&f, "# Top");
        for (body, node_type, _) in HEADLESS_MARKDOWN_LISTS {
            let out = dispatch(
                &f.ctx(true),
                "docushark_insert_section",
                &json!({"docId": "doc1", "pageId": page, "level": 2, "title": "Section", "body": body}),
            )
            .unwrap();
            assert_eq!(
                added_lines(&out.result),
                [line_fix("body/0/bulletList/0/listItem", node_type)],
                "{body}"
            );
            // The section just added is the page's last.
            let stored = strip_ids(&page_content(&f, &page));
            let added = stored.rsplit(">Section</h2>").next().unwrap();
            assert!(
                added.starts_with("<ul><li><p></p>") && added.ends_with("</li></ul>"),
                "{body}: {stored}"
            );
        }
        // With the level clamped too, both are reported.
        let out = dispatch(
            &f.ctx(true),
            "docushark_insert_section",
            &json!({"docId": "doc1", "pageId": page, "level": 9, "title": "Deep", "format": "html",
                    "body": IMPORTED_LIST}),
        )
        .unwrap();
        let fixes = out.result["fixes"].as_array().unwrap();
        assert_eq!(fixes[0]["field"], "level", "{fixes:?}");
        assert_eq!(
            added_lines(&out.result),
            [
                line_fix("body/0/bulletList/0/listItem", "bulletList"),
                line_fix("body/0/bulletList/1/listItem", "codeBlock"),
            ]
        );
        assert!(strip_ids(&page_content(&f, &page))
            .ends_with(&format!(">Deep</h6>{IMPORTED_LIST_STORED}")));

        let out = dispatch(
            &f.ctx(true),
            "docushark_insert_section",
            &json!({"docId": "doc1", "pageId": page, "level": 2, "title": "Lists", "format": "html",
                    "body": WELL_FORMED_LIST}),
        )
        .unwrap();
        assert!(out.result.get("fixes").is_none(), "{}", out.result);
        assert!(page_content(&f, &page).ends_with(&format!(">Lists</h2>{WELL_FORMED_LIST}")));
    }

    /// DSK-337: a section body that leaves a list open is stored complete, so
    /// it takes in none of the sections after it. Closed document.
    #[test]
    fn an_unclosed_section_body_keeps_the_sections_after_it() {
        unclosed_section_body(false);
    }

    /// The same on a document open in the relay.
    #[test]
    fn an_unclosed_section_body_keeps_the_sections_after_it_live() {
        unclosed_section_body(true);
    }

    fn unclosed_section_body(resident: bool) {
        for format in ["html", "markdown"] {
            let dir = TempDir::new().unwrap();
            let f = seed(&dir.path().to_path_buf());
            let page = seed_prose(&f, "## A\n\nalpha\n\n## B\n\nbeta");
            if resident {
                f.make_resident("doc1");
            }
            dispatch(
                &f.ctx(true),
                "docushark_insert_section",
                &json!({"docId": "doc1", "pageId": page, "level": 2, "title": "New", "format": format,
                        "body": "<ul><li>", "position": "start"}),
            )
            .unwrap();
            let outline = dispatch(
                &f.ctx(true),
                "docushark_get_outline",
                &json!({"docId": "doc1", "pageId": page}),
            )
            .unwrap();
            let titles: Vec<&str> = outline.result["outline"]
                .as_array()
                .unwrap()
                .iter()
                .map(|section| section["title"].as_str().unwrap())
                .collect();
            assert_eq!(titles, ["New", "A", "B"], "{format}");
            let stored = strip_ids(&page_content(&f, &page));
            assert!(
                stored.starts_with("<h2>New</h2><ul><li>"),
                "{format}: {stored}"
            );
            assert!(
                stored.ends_with("</li></ul><h2>A</h2><p>alpha</p><h2>B</h2><p>beta</p>"),
                "{format}: {stored}"
            );
        }
    }

    /// DSK-337, set_prose with an anchor on a closed document.
    #[test]
    fn an_anchored_write_keeps_a_list_item_headed_by_a_line() {
        anchored_list_rule(false);
    }

    /// DSK-337, set_prose with an anchor on a document open in the relay.
    #[test]
    fn an_anchored_write_keeps_a_list_item_headed_by_a_line_live() {
        anchored_list_rule(true);
    }

    /// An anchored set_prose that would leave a list item starting with another
    /// block is refused, naming the block and the item, and writes nothing,
    /// for each block that can't start an item; a line followed by a block
    /// lands in the item.
    fn anchored_list_rule(resident: bool) {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let added = dispatch(
            &f.ctx(true),
            "docushark_add_prose_page",
            &json!({"docId": "doc1", "name": "Lists"}),
        )
        .unwrap();
        let page = added.result["id"].as_str().unwrap().to_string();
        dispatch(
            &f.ctx(true),
            "docushark_set_prose",
            &json!({"docId": "doc1", "pageId": page, "format": "html", "content":
                "<ul><li><p>alpha</p><ul><li><p>alpha child</p></li></ul></li><li><p>omega</p></li></ul>"}),
        )
        .unwrap();
        if resident {
            f.make_resident("doc1");
        }
        let read = |f: &Fixture| strip_ids(&page_content(f, &page));
        let before = read(&f);
        let sent = f.broadcasts().len();
        let refused = |args: Value| -> String {
            let err = dispatch(&f.ctx(true), "docushark_set_prose", &args).unwrap_err();
            assert!(err.starts_with("ERR_INSERT_ITEM_HEAD"), "{err}");
            err
        };

        // The item's only line replaced by each block that can't start an item.
        for (content, _, head) in HEADLESS_MARKDOWN_LISTS {
            // The item's Markdown without its own bullet: the block alone.
            let block = content.strip_prefix("- ").unwrap().replace("\n  ", "\n");
            let err = refused(
                json!({"docId": "doc1", "pageId": page, "anchor": "omega", "content": block}),
            );
            let named = format!("starts with {head} (the item whose first line is \"omega\")");
            assert!(err.contains(&named), "{content}: {err}");
        }
        // The line that heads nested items, emptied: the nested list would head the item.
        let err =
            refused(json!({"docId": "doc1", "pageId": page, "anchor": "alpha", "content": ""}));
        assert!(
            err.contains("starts with a nested list (the item whose first line is \"alpha\")"),
            "{err}"
        );
        // Content holding a list item that starts with a code block.
        let err = refused(
            json!({"docId": "doc1", "pageId": page, "anchor": "alpha child", "format": "html",
                                 "content": "<p>child</p><ul><li><pre><code>c</code></pre></li></ul>"}),
        );
        assert!(
            err.contains("starts with a code block (item 1 of the list at block 2 of the content)"),
            "{err}"
        );
        assert_eq!(read(&f), before);
        assert_eq!(f.broadcasts().len(), sent);

        // A line with a block after it: both land in the item.
        dispatch(
            &f.ctx(true),
            "docushark_set_prose",
            &json!({"docId": "doc1", "pageId": page, "anchor": "omega", "format": "html",
                    "content": "<p>omega</p><pre><code>notes</code></pre>"}),
        )
        .unwrap();
        assert_eq!(
            read(&f),
            "<ul><li><p>alpha</p><ul><li><p>alpha child</p></li></ul></li>\
             <li><p>omega</p><pre><code>notes</code></pre></li></ul>"
        );
    }

    /// DSK-337: Markdown's loose image bullet (`<li><p><img></p></li>`) keeps
    /// its empty first line, so insert_block accepts it and a whole-page write
    /// stores it needing no repair. Closed document.
    #[test]
    fn a_loose_image_bullet_keeps_its_first_line() {
        loose_image_bullet(false);
    }

    /// The same on a document open in the relay.
    #[test]
    fn a_loose_image_bullet_keeps_its_first_line_live() {
        loose_image_bullet(true);
    }

    fn loose_image_bullet(resident: bool) {
        let markdown = "- ![d](https://example.invalid/d.png)\n\n- second";
        let html = "<ul><li><p><img src=\"https://example.invalid/d.png\"></p></li></ul>";
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let page = seed_prose(&f, "anchor");
        if resident {
            f.make_resident("doc1");
        }

        // insert_block, beside a top-level paragraph: the list lands as written.
        for (content, format, list) in [
            (markdown, "markdown", "<ul><li><p></p><img src=\"https://example.invalid/d.png\" alt=\"d\"></li><li><p>second</p></li></ul>"),
            (html, "html", "<ul><li><p></p><img src=\"https://example.invalid/d.png\"></li></ul>"),
        ] {
            dispatch(
                &f.ctx(true),
                "docushark_set_prose",
                &json!({"docId": "doc1", "pageId": page, "content": "anchor"}),
            )
            .unwrap();
            dispatch(
                &f.ctx(true),
                "docushark_insert_block",
                &json!({"docId": "doc1", "pageId": page, "anchor": "anchor", "format": format, "content": content}),
            )
            .unwrap();
            assert_eq!(strip_ids(&page_content(&f, &page)), format!("<p>anchor</p>{list}"), "{format}");

            // A whole-page write of the same content: stored with no repair.
            let written = dispatch(
                &f.ctx(true),
                "docushark_set_prose",
                &json!({"docId": "doc1", "pageId": page, "format": format, "content": content}),
            )
            .unwrap();
            assert!(added_lines(&written.result).is_empty(), "{}", written.result);
            assert_eq!(strip_ids(&page_content(&f, &page)), list, "{format}");
        }
    }

    #[test]
    fn edit_table_rejects_local_document() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        f.local
            .mirror(&WorkspaceId::single_tenant(), make_doc("local1", "p1", "Local Doc"))
            .unwrap();
        let err = dispatch(
            &f.ctx(true),
            "docushark_edit_table",
            &json!({"docId": "local1", "pageId": "p1", "op": "toggleHeaderRow"}),
        )
        .unwrap_err();
        assert!(err.contains("read-only"), "got: {}", err);
    }

    #[test]
    fn set_fields_distinguishes_added_from_updated() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());

        let first = dispatch(
            &f.ctx(true),
            "docushark_set_fields",
            &json!({"docId":"doc1","fields":[{"name":"Framework","value":"Next"}]}),
        )
        .unwrap();
        assert_eq!(first.result["added"], json!(["Framework"]));
        assert_eq!(first.result["updated"], json!([]));

        // Re-setting the same name overwrites → reported as updated, not added.
        let second = dispatch(
            &f.ctx(true),
            "docushark_set_fields",
            &json!({"docId":"doc1","fields":[{"name":"Framework","value":"Remix"}]}),
        )
        .unwrap();
        assert_eq!(second.result["added"], json!([]));
        assert_eq!(second.result["updated"], json!(["Framework"]));
    }

    /// Seed a prose page with Markdown and return (docId, pageId).
    fn seed_prose(f: &Fixture, md: &str) -> String {
        let out = dispatch(
            &f.ctx(true),
            "docushark_add_prose_page",
            &json!({"docId": "doc1", "content": md}),
        )
        .unwrap();
        out.result["id"].as_str().unwrap().to_string()
    }

    #[test]
    fn dsk67_a_whole_page_write_names_each_fix_by_its_block_id() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let page_id = seed_prose(&f, "first");
        let html = r#"<p>ok</p><p>Press <kbd>K</kbd></p><ul><li><p><a href="javascript:x">l</a></p></li></ul>"#;
        let out = dispatch(
            &f.ctx(true),
            "docushark_set_prose",
            &json!({"docId": "doc1", "pageId": page_id, "content": html, "format": "html"}),
        )
        .unwrap();
        let fixes = out.result["fixes"].as_array().expect("fixes present");
        let kbd = fixes.iter().find(|x| x["nodeType"] == "<kbd>").expect("the <kbd> fix");
        assert_eq!(kbd["path"], "1/paragraph");
        let id = kbd["blockId"].as_str().expect("the paragraph's id").to_string();
        // It is the id the stored paragraph carries.
        let read = dispatch(&f.ctx(true), "docushark_get_prose", &json!({"docId": "doc1", "pageId": page_id}))
            .unwrap()
            .result;
        let stored = read["page"]["content"].as_str().unwrap();
        assert!(stored.contains(&format!(r#"id="{id}""#)), "{stored}");
        // A list carries no id of its own, so its fix names none.
        let link = fixes.iter().find(|x| x["action"] == "refused_link").expect("the refused link");
        assert_eq!(link["path"], "2/bulletList");
        assert!(link.get("blockId").is_none(), "{link}");
    }

    /// The first block id in a stored page, and the page's content.
    fn first_block_id(f: &Fixture, page_id: &str) -> (String, String) {
        let read = dispatch(&f.ctx(true), "docushark_get_prose", &json!({"docId": "doc1", "pageId": page_id}))
            .unwrap()
            .result;
        let stored = read["page"]["content"].as_str().unwrap().to_string();
        let id = stored.split(r#"id=""#).nth(1).and_then(|rest| rest.split('"').next()).expect("a block id").to_string();
        (id, stored)
    }

    #[test]
    fn dsk67_an_anchored_write_names_each_fix_by_the_block_it_wrote() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let page_id = seed_prose(&f, "first\n\nsecond");
        let (id, _) = first_block_id(&f, &page_id);
        // A replacement with no id of its own inherits the replaced block's.
        let out = dispatch(
            &f.ctx(true),
            "docushark_set_prose",
            &json!({"docId": "doc1", "pageId": page_id, "id": id, "content": "<p>Press <kbd>K</kbd></p>", "format": "html"}),
        )
        .unwrap();
        let fixes = out.result["fixes"].as_array().expect("fixes present");
        assert_eq!(fixes[0]["nodeType"], "<kbd>");
        assert_eq!(fixes[0]["blockId"], json!(id), "{fixes:?}");
    }

    #[test]
    fn dsk67_an_anchored_write_to_an_open_document_names_each_fix_too() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let page_id = seed_prose(&f, "first\n\nsecond");
        let (id, _) = first_block_id(&f, &page_id);
        // Resident: the write goes to the live fragment.
        let handle = f.make_resident("doc1");
        assert!(handle.prose_html(&page_id).is_some_and(|h| h.contains(&id)), "the live fragment holds the page");
        let out = dispatch(
            &f.ctx(true),
            "docushark_set_prose",
            &json!({"docId": "doc1", "pageId": page_id, "id": id, "content": "<p>Press <kbd>K</kbd></p>", "format": "html"}),
        )
        .unwrap();
        let fixes = out.result["fixes"].as_array().expect("fixes present");
        assert_eq!(fixes[0]["blockId"], json!(id), "{fixes:?}");
        assert!(handle.prose_html(&page_id).unwrap().contains("Press K"));
    }

    #[test]
    fn dsk67_an_insert_names_each_fix_by_the_id_it_minted() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let page_id = seed_prose(&f, "first");
        let (first, _) = first_block_id(&f, &page_id);
        let out = dispatch(
            &f.ctx(true),
            "docushark_insert_block",
            &json!({"docId": "doc1", "pageId": page_id, "anchor": "first", "content": "<p>Press <kbd>K</kbd></p>", "format": "html"}),
        )
        .unwrap();
        let fixes = out.result["fixes"].as_array().expect("fixes present");
        let minted = fixes[0]["blockId"].as_str().expect("the new block's id").to_string();
        assert_ne!(minted, first);
        let (_, stored) = first_block_id(&f, &page_id);
        assert!(stored.contains(&format!(r#"id="{minted}""#)), "{stored}");
    }

    #[test]
    fn dsk67_a_new_page_reports_what_its_content_lost_by_block_id() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        // Before, the fill re-serialized the content first, so the loss was
        // gone by the time it was checked and no fix came back.
        let out = dispatch(
            &f.ctx(true),
            "docushark_add_prose_page",
            &json!({"docId": "doc1", "content": "<p>Press <kbd>K</kbd></p>", "format": "html"}),
        )
        .unwrap();
        let fixes = out.result["fixes"].as_array().expect("fixes present");
        assert_eq!(fixes[0]["nodeType"], "<kbd>");
        assert!(fixes[0]["blockId"].as_str().is_some_and(|id| !id.is_empty()), "{fixes:?}");
    }

    #[test]
    fn get_outline_lists_headings_in_order() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let page_id = seed_prose(&f, "# Alpha\n\ntext\n\n## Beta\n\n# Gamma");

        let out = dispatch(
            &f.ctx(true),
            "docushark_get_outline",
            &json!({"docId": "doc1", "pageId": page_id}),
        )
        .unwrap();
        let o = out.result["outline"].as_array().unwrap();
        assert_eq!(o.len(), 3);
        assert_eq!(o[0]["title"], "Alpha");
        assert_eq!(o[0]["level"], 1);
        assert_eq!(o[1]["title"], "Beta");
        assert_eq!(o[1]["level"], 2);
        assert_eq!(o[2]["title"], "Gamma");
    }

    #[test]
    fn insert_section_places_at_position_and_after_index() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let page_id = seed_prose(&f, "# A\n\n# B");

        // Insert at start.
        dispatch(
            &f.ctx(true),
            "docushark_insert_section",
            &json!({"docId":"doc1","pageId":page_id,"level":1,"title":"Intro","position":"start"}),
        )
        .unwrap();
        // Insert after the second heading (index 1, which is now "A").
        dispatch(
            &f.ctx(true),
            "docushark_insert_section",
            &json!({"docId":"doc1","pageId":page_id,"level":2,"title":"A.1","body":"detail","afterIndex":1}),
        )
        .unwrap();

        let out = dispatch(
            &f.ctx(true),
            "docushark_get_outline",
            &json!({"docId":"doc1","pageId":page_id}),
        )
        .unwrap();
        let titles: Vec<&str> = out.result["outline"]
            .as_array()
            .unwrap()
            .iter()
            .map(|s| s["title"].as_str().unwrap())
            .collect();
        assert_eq!(titles, vec!["Intro", "A", "A.1", "B"]);

        // Body Markdown was rendered into the page HTML.
        let prose = dispatch(
            &f.ctx(true),
            "docushark_get_prose",
            &json!({"docId":"doc1","pageId":page_id}),
        )
        .unwrap();
        // JP-432 Pillar C: the whole-page fill mints an id into the new body.
        let content = prose.result["page"]["content"].as_str().unwrap();
        assert!(content.contains(">detail</p>"), "got: {content}");
        assert!(content.contains("<p id=\"blk-"), "body missing minted id: {content}");
    }

    #[test]
    fn outline_verbs_mint_and_preserve_heading_ids() {
        // JP-432 Pillar C: insert_section back-fills ids (new heading included),
        // get_outline returns them, and restructure_outline carries them through
        // a move instead of stripping heading attributes.
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let page_id = seed_prose(&f, "# First\n\n## Second");

        dispatch(
            &f.ctx(true),
            "docushark_insert_section",
            &json!({"docId":"doc1","pageId":page_id,"level":1,"title":"Intro","position":"start"}),
        )
        .unwrap();

        let out = dispatch(
            &f.ctx(true),
            "docushark_get_outline",
            &json!({"docId":"doc1","pageId":page_id}),
        )
        .unwrap();
        let sections = out.result["outline"].as_array().unwrap().clone();
        assert_eq!(sections.len(), 3);
        let ids: Vec<String> = sections
            .iter()
            .map(|s| s["id"].as_str().expect("every heading id-filled").to_string())
            .collect();
        assert!(ids.iter().all(|id| id.starts_with("blk-")), "{ids:?}");

        // Move the last section to the front — every id survives the rebuild.
        let moved = dispatch(
            &f.ctx(true),
            "docushark_restructure_outline",
            &json!({"docId":"doc1","pageId":page_id,"op":"move","index":2,"toIndex":0}),
        )
        .unwrap();
        let after: Vec<String> = moved.result["outline"]
            .as_array()
            .unwrap()
            .iter()
            .map(|s| s["id"].as_str().unwrap().to_string())
            .collect();
        assert_eq!(after.len(), 3);
        for id in &ids {
            assert!(after.contains(id), "heading id {id} lost in restructure: {after:?}");
        }
    }

    #[test]
    fn restructure_outline_promotes_demotes_and_moves() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let page_id = seed_prose(&f, "# First\n\n## Second\n\n## Third");

        // Promote "Second" (index 1, h2 -> h1).
        dispatch(
            &f.ctx(true),
            "docushark_restructure_outline",
            &json!({"docId":"doc1","pageId":page_id,"op":"promote","index":1}),
        )
        .unwrap();
        // Move "Third" (index 2) to the front.
        let moved = dispatch(
            &f.ctx(true),
            "docushark_restructure_outline",
            &json!({"docId":"doc1","pageId":page_id,"op":"move","index":2,"toIndex":0}),
        )
        .unwrap();
        let outline = moved.result["outline"].as_array().unwrap();
        assert_eq!(outline[0]["title"], "Third");
        assert_eq!(outline[1]["title"], "First");
        // Second was promoted to level 1.
        let second = outline.iter().find(|s| s["title"] == "Second").unwrap();
        assert_eq!(second["level"], 1);
    }

    #[test]
    fn restructure_outline_errors_on_bad_index_and_missing_to_index() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let page_id = seed_prose(&f, "# Only");

        let oob = dispatch(
            &f.ctx(true),
            "docushark_restructure_outline",
            &json!({"docId":"doc1","pageId":page_id,"op":"promote","index":5}),
        )
        .unwrap_err();
        assert!(oob.contains("No section at index"));

        let no_to = dispatch(
            &f.ctx(true),
            "docushark_restructure_outline",
            &json!({"docId":"doc1","pageId":page_id,"op":"move","index":0}),
        )
        .unwrap_err();
        assert!(no_to.contains("requires 'toId' or 'toIndex'"));
    }

    #[test]
    fn generate_diagram_creates_shapes_and_connectors() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());

        let out = dispatch(
            &f.ctx(true),
            "docushark_generate_diagram",
            &json!({
                "docId": "doc1",
                "pageId": "p1",
                "nodes": [
                    {"id": "client", "label": "Client"},
                    {"id": "relay", "label": "Relay"},
                    {"id": "store", "label": "R2", "kind": "ellipse"}
                ],
                "edges": [
                    {"from": "client", "to": "relay", "label": "WS"},
                    {"from": "relay", "to": "store"}
                ]
            }),
        )
        .unwrap();
        assert_eq!(out.result["layout"], "layered");
        // 3 nodes mapped, 2 connectors.
        assert_eq!(out.result["nodes"].as_object().unwrap().len(), 3);
        assert_eq!(out.result["edges"].as_array().unwrap().len(), 2);

        // Page now holds 5 shapes: 3 nodes + 2 connectors.
        let page = dispatch(
            &f.ctx(true),
            "docushark_get_page",
            &json!({"docId": "doc1", "pageId": "p1"}),
        )
        .unwrap();
        let kinds: Vec<&str> = page.result["shapes"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|s| s["kind"].as_str())
            .collect();
        assert_eq!(kinds.iter().filter(|k| **k == "connector").count(), 2);
        assert_eq!(kinds.iter().filter(|k| **k == "ellipse").count(), 1);
        assert_eq!(kinds.iter().filter(|k| **k == "rectangle").count(), 2);
        // DSK-30: the generated nodes' labels contrast with their fills.
        for s in page.result["shapes"].as_array().unwrap() {
            if s["kind"] != "connector" {
                assert_eq!(s["style"]["labelColor"], "auto", "{s}");
            }
        }

        // Layered layout assigns flow anchors (JP-245): forward edges leave
        // the bottom of their source and enter the top of their target —
        // not the old center-to-center attachment. Routing defaults to
        // orthogonal with explicit waypoints.
        for s in page.result["shapes"].as_array().unwrap() {
            if s["kind"] == "connector" {
                assert_eq!(s["startAnchor"], "bottom");
                assert_eq!(s["endAnchor"], "top");
                assert_eq!(s["routingMode"], "orthogonal");
                assert!(s["waypoints"].is_array());
            }
        }
        assert_eq!(out.result["routing"], "orthogonal");
    }

    /// The headline JP-245 acceptance: a connector forced past an
    /// intervening node detours around it — no path segment crosses any
    /// non-endpoint node's interior.
    #[test]
    fn generate_diagram_routes_around_intervening_nodes() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());

        // 3x3 grid; an edge across the top row must clear the middle node.
        let nodes: Vec<Value> = (0..9).map(|i| json!({"id": format!("n{}", i)})).collect();
        let out = dispatch(
            &f.ctx(true),
            "docushark_generate_diagram",
            &json!({
                "docId": "doc1",
                "pageId": "p1",
                "nodes": nodes,
                "edges": [{"from": "n0", "to": "n2"}],
                "layout": "grid"
            }),
        )
        .unwrap();

        let ws = WorkspaceId::single_tenant();
        let raw = f.relay.get_document(&ws, &DocId::from_body_id("doc1".into()).unwrap()).unwrap();
        let shapes = raw["pages"]["p1"]["shapes"].as_object().unwrap();

        let connector_id = out.result["edges"][0].as_str().unwrap();
        let conn = &shapes[connector_id];
        let waypoints = conn["waypoints"].as_array().unwrap();
        assert!(!waypoints.is_empty(), "expected a detour, got a straight shot");

        // Full path: start, waypoints, end.
        let mut path: Vec<(f64, f64)> =
            vec![(conn["x"].as_f64().unwrap(), conn["y"].as_f64().unwrap())];
        for p in waypoints {
            path.push((p["x"].as_f64().unwrap(), p["y"].as_f64().unwrap()));
        }
        path.push((conn["x2"].as_f64().unwrap(), conn["y2"].as_f64().unwrap()));

        let endpoint_ids = [
            out.result["nodes"]["n0"].as_str().unwrap(),
            out.result["nodes"]["n2"].as_str().unwrap(),
        ];
        for (logical, shape_id) in out.result["nodes"].as_object().unwrap() {
            if endpoint_ids.contains(&shape_id.as_str().unwrap()) {
                continue;
            }
            let s = &shapes[shape_id.as_str().unwrap()];
            let (cx, cy) = (s["x"].as_f64().unwrap(), s["y"].as_f64().unwrap());
            let (w, h) = (s["width"].as_f64().unwrap(), s["height"].as_f64().unwrap());
            let stroke = s["strokeWidth"].as_f64().unwrap();
            let rect = crate::mcp::route::routing_box(crate::mcp::layout::Pos { x: cx, y: cy }, w, h, stroke);
            for i in 1..path.len() {
                assert!(
                    !crate::mcp::route::segment_crosses_box(
                        path[i - 1].0,
                        path[i - 1].1,
                        path[i].0,
                        path[i].1,
                        &rect
                    ),
                    "segment {:?} -> {:?} crosses node '{}'",
                    path[i - 1],
                    path[i],
                    logical
                );
            }
        }
    }

    #[test]
    fn generate_diagram_straight_routing_omits_routed_fields() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());

        let out = dispatch(
            &f.ctx(true),
            "docushark_generate_diagram",
            &json!({
                "docId": "doc1",
                "pageId": "p1",
                "nodes": [{"id": "a"}, {"id": "b"}],
                "edges": [{"from": "a", "to": "b"}],
                "routing": "straight"
            }),
        )
        .unwrap();
        assert_eq!(out.result["routing"], "straight");

        let ws = WorkspaceId::single_tenant();
        let raw = f.relay.get_document(&ws, &DocId::from_body_id("doc1".into()).unwrap()).unwrap();
        let conn = &raw["pages"]["p1"]["shapes"][out.result["edges"][0].as_str().unwrap()];
        let obj = conn.as_object().unwrap();
        // Plain anchor-to-anchor connector: typed anchors but no routed-path
        // fields at all.
        assert_eq!(conn["startAnchor"], "bottom");
        assert_eq!(conn["endAnchor"], "top");
        assert!(!obj.contains_key("routingMode"));
        assert!(!obj.contains_key("waypoints"));
        assert!(!obj.contains_key("labelPosition"));
    }

    #[test]
    fn generate_diagram_is_deterministic_across_documents() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());

        let created = dispatch(&f.ctx(true), "docushark_create_document", &json!({"name": "Two"}))
            .unwrap();
        let doc2 = created.result["id"].as_str().unwrap().to_string();
        let got = dispatch(&f.ctx(true), "docushark_get_document", &json!({"docId": doc2})).unwrap();
        let page2 = got.result["pages"][0]["id"].as_str().unwrap().to_string();

        let graph = |doc: &str, page: &str| {
            json!({
                "docId": doc,
                "pageId": page,
                "nodes": [{"id": "a"}, {"id": "b"}, {"id": "c"}, {"id": "d"}],
                "edges": [
                    {"from": "a", "to": "b"}, {"from": "a", "to": "c"},
                    {"from": "b", "to": "d"}, {"from": "c", "to": "d"},
                    {"from": "d", "to": "a"}
                ]
            })
        };
        let out1 =
            dispatch(&f.ctx(true), "docushark_generate_diagram", &graph("doc1", "p1")).unwrap();
        let out2 =
            dispatch(&f.ctx(true), "docushark_generate_diagram", &graph(&doc2, &page2)).unwrap();

        let ws = WorkspaceId::single_tenant();
        let raw1 = f.relay.get_document(&ws, &DocId::from_body_id("doc1".into()).unwrap()).unwrap();
        let raw2 = f.relay.get_document(&ws, &DocId::from_body_id(doc2).unwrap()).unwrap();
        let shapes1 = &raw1["pages"]["p1"]["shapes"];
        let shapes2 = &raw2["pages"][&page2]["shapes"];

        // Same geometry in both documents (ids differ, fields don't).
        for key in ["a", "b", "c", "d"] {
            let s1 = &shapes1[out1.result["nodes"][key].as_str().unwrap()];
            let s2 = &shapes2[out2.result["nodes"][key].as_str().unwrap()];
            assert_eq!(s1["x"], s2["x"], "node '{}' x diverged", key);
            assert_eq!(s1["y"], s2["y"], "node '{}' y diverged", key);
        }
        for (e1, e2) in out1.result["edges"]
            .as_array()
            .unwrap()
            .iter()
            .zip(out2.result["edges"].as_array().unwrap())
        {
            let c1 = &shapes1[e1.as_str().unwrap()];
            let c2 = &shapes2[e2.as_str().unwrap()];
            for field in ["x", "y", "x2", "y2", "startAnchor", "endAnchor", "waypoints"] {
                assert_eq!(c1[field], c2[field], "connector field '{}' diverged", field);
            }
        }
    }

    #[test]
    fn generate_diagram_rejects_bad_graph() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());

        let dup = dispatch(
            &f.ctx(true),
            "docushark_generate_diagram",
            &json!({"docId":"doc1","pageId":"p1","nodes":[{"id":"a"},{"id":"a"}]}),
        )
        .unwrap_err();
        assert!(dup.contains("duplicate node id"));

        let dangling = dispatch(
            &f.ctx(true),
            "docushark_generate_diagram",
            &json!({"docId":"doc1","pageId":"p1","nodes":[{"id":"a"}],"edges":[{"from":"a","to":"ghost"}]}),
        )
        .unwrap_err();
        assert!(dangling.contains("unknown node 'ghost'"));

        let bad_routing = dispatch(
            &f.ctx(true),
            "docushark_generate_diagram",
            &json!({"docId":"doc1","pageId":"p1","nodes":[{"id":"a"}],"routing":"diagonal"}),
        )
        .unwrap_err();
        assert!(bad_routing.contains("Unknown routing"));

        let local_refused = {
            f.local.mirror(&WorkspaceId::single_tenant(), make_doc("local1", "p1", "Local")).unwrap();
            dispatch(
                &f.ctx(true),
                "docushark_generate_diagram",
                &json!({"docId":"local1","pageId":"p1","nodes":[{"id":"a"}]}),
            )
            .unwrap_err()
        };
        assert!(local_refused.contains("read-only"));
    }

    #[test]
    fn create_document_then_add_shape_round_trips() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());

        let created = dispatch(&f.ctx(true), "docushark_create_document", &json!({"name": "Flow"})).unwrap();
        let doc_id = created.result["id"].as_str().unwrap().to_string();

        // Discover the canvas page id via get_document.
        let got = dispatch(&f.ctx(true), "docushark_get_document", &json!({"docId": doc_id})).unwrap();
        let page_id = got.result["pages"][0]["id"].as_str().unwrap().to_string();

        // An agent can immediately draw on the fresh doc.
        dispatch(
            &f.ctx(true),
            "docushark_add_shape",
            &json!({"docId": doc_id, "pageId": page_id, "shape": {"kind": "rectangle", "x": 10, "y": 10}}),
        )
        .unwrap();

        let page = dispatch(
            &f.ctx(true),
            "docushark_get_page",
            &json!({"docId": doc_id, "pageId": page_id}),
        )
        .unwrap();
        assert_eq!(page.result["shapes"].as_array().unwrap().len(), 1);
    }

    /// DSK-68: create_document returns its pages' ids, so the first write
    /// needs no get_document. They are the ids get_document reports.
    #[test]
    fn create_document_returns_its_page_ids() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());

        let created = dispatch(&f.ctx(true), "docushark_create_document", &json!({"name": "Ids"})).unwrap();
        let doc_id = created.result["id"].as_str().unwrap().to_string();
        let canvas = created.result["canvasPageId"].as_str().expect("canvasPageId").to_string();
        let prose = created.result["prosePageId"].as_str().expect("prosePageId").to_string();

        let got = dispatch(&f.ctx(true), "docushark_get_document", &json!({"docId": doc_id})).unwrap();
        assert_eq!(got.result["pages"][0]["id"], json!(canvas));
        assert_eq!(got.result["prosePages"][0]["id"], json!(prose));

        dispatch(
            &f.ctx(true),
            "docushark_add_shape",
            &json!({"docId": doc_id, "pageId": canvas, "shape": {"kind": "rectangle", "x": 10, "y": 10}}),
        )
        .unwrap();
    }

    /// DSK-68: every canvas and document refusal starts with an ERR_ code, as
    /// the prose tools' do, so an agent can branch on the code, not the words.
    #[test]
    fn canvas_and_document_refusals_are_coded() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let rect = json!({"id": "s1", "kind": "rectangle", "x": 0, "y": 0});
        dispatch(&f.ctx(true), "docushark_add_shape", &json!({"docId": "doc1", "pageId": "p1", "shape": rect}))
            .unwrap();

        let cases: Vec<(&str, Value, &str)> = vec![
            ("docushark_get_document", json!({"docId": "doc-missing"}), "ERR_DOC_NOT_FOUND"),
            ("docushark_get_page", json!({"docId": "doc1", "pageId": "nope"}), "ERR_PAGE_NOT_FOUND"),
            ("docushark_get_shape", json!({"docId": "doc1", "pageId": "p1", "id": "nope"}), "ERR_SHAPE_NOT_FOUND"),
            ("docushark_add_shape", json!({"docId": "doc1", "pageId": "p1", "shape": rect}), "ERR_SHAPE_ID_TAKEN"),
            ("docushark_add_shapes", json!({"docId": "doc1", "pageId": "p1", "shapes": [rect]}), "ERR_SHAPE_ID_TAKEN"),
            (
                "docushark_update_shape",
                json!({"docId": "doc1", "pageId": "p1", "id": "nope", "patch": {"x": 1}}),
                "ERR_SHAPE_NOT_FOUND",
            ),
            ("docushark_delete_shape", json!({"docId": "doc1", "pageId": "p1", "id": "nope"}), "ERR_SHAPE_NOT_FOUND"),
            (
                "docushark_connect",
                json!({"docId": "doc1", "pageId": "p1", "fromId": "nope", "toId": "s1"}),
                "ERR_SHAPE_NOT_FOUND",
            ),
            ("docushark_delete_canvas_page", json!({"docId": "doc1", "pageId": "p1"}), "ERR_LAST_PAGE"),
            ("docushark_rename_document", json!({"docId": "doc1", "name": "  "}), "ERR_INVALID_ARGS"),
            (
                "docushark_generate_diagram",
                json!({"docId": "doc1", "pageId": "p1", "nodes": [], "edges": []}),
                "ERR_INVALID_ARGS",
            ),
            ("docushark_get_page", json!({"pageId": "p1"}), "ERR_INVALID_ARGS"),
            ("docushark_no_such_tool", json!({}), "ERR_UNKNOWN_TOOL"),
        ];
        for (tool, args, code) in cases {
            let err = dispatch(&f.ctx(true), tool, &args).unwrap_err();
            assert!(err.starts_with(code), "{tool}: expected {code}, got {err}");
        }
    }

    /// DSK-68: a page id of the other kind is named as such, with the tools that
    /// take it, instead of reading as "not found".
    #[test]
    fn a_page_id_of_the_other_kind_is_named() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let added = dispatch(&f.ctx(true), "docushark_add_prose_page", &json!({"docId": "doc1", "name": "Notes"}))
            .unwrap();
        let prose = added.result["id"].as_str().unwrap().to_string();

        let err = dispatch(&f.ctx(true), "docushark_get_page", &json!({"docId": "doc1", "pageId": prose}))
            .unwrap_err();
        assert!(err.starts_with("ERR_WRONG_PAGE_KIND"), "{err}");
        assert!(err.contains("get_prose"), "{err}");

        // add_shapes reports the page through its first shape: still named.
        let shapes = json!([{"kind": "rectangle", "x": 0, "y": 0}]);
        let err = dispatch(
            &f.ctx(true),
            "docushark_add_shapes",
            &json!({"docId": "doc1", "pageId": prose, "shapes": shapes}),
        )
        .unwrap_err();
        assert!(err.starts_with("ERR_WRONG_PAGE_KIND"), "{err}");

        let err = dispatch(&f.ctx(true), "docushark_get_prose", &json!({"docId": "doc1", "pageId": "p1"}))
            .unwrap_err();
        assert!(err.starts_with("ERR_WRONG_PAGE_KIND"), "{err}");
        assert!(err.contains("get_page"), "{err}");

        let err = dispatch(&f.ctx(true), "docushark_get_page", &json!({"docId": "doc1", "pageId": "nope"}))
            .unwrap_err();
        assert!(err.starts_with("ERR_PAGE_NOT_FOUND"), "{err}");
    }

    /// DSK-68: edit_table finds its target before checking the op's parameters,
    /// so content outside any table is refused as that.
    #[test]
    fn edit_table_refuses_a_target_outside_a_table_before_the_op() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let page_id = seed_table_page(&f);
        dispatch(
            &f.ctx(true),
            "docushark_set_prose",
            &json!({"docId": "doc1", "pageId": page_id, "format": "html",
                    "content": "<p>outside</p><table><tr><td><p>a</p></td></tr></table>"}),
        )
        .unwrap();

        let err = dispatch(
            &f.ctx(true),
            "docushark_edit_table",
            &json!({"docId": "doc1", "pageId": page_id, "anchor": "outside", "op": "addRow"}),
        )
        .unwrap_err();
        assert!(err.starts_with("ERR_TARGET_NOT_IN_TABLE"), "{err}");
    }

    /// A write that loses the optimistic-concurrency race re-reads and
    /// replays its mutation rather than clobbering the concurrent edit.
    /// Simulates a live collaborator's save landing between our read and
    /// our save; the final doc must carry *both* changes.
    #[test]
    fn write_retries_and_preserves_concurrent_edit() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        let ctx = f.ctx(true);
        let doc_id = DocId::from_body_id("doc1".to_string()).unwrap();

        let mut attempts = 0usize;
        mutate_with_retry(&ctx, &doc_id, |doc| {
            attempts += 1;
            if attempts == 1 {
                // A collaborator renames the doc after we read but before
                // we save, bumping serverVersion and forcing a conflict.
                let mut other = f.relay.get_document(&ws, &doc_id).unwrap();
                other
                    .as_object_mut()
                    .unwrap()
                    .insert("name".into(), json!("Renamed by collaborator"));
                f.relay.save_document(&ws, other).unwrap();
            }
            // Our mutation: stamp a marker field.
            doc.as_object_mut()
                .unwrap()
                .insert("mcpNote".into(), json!("mcp-was-here"));
            Ok::<(), String>(())
        })
        .unwrap();

        assert_eq!(attempts, 2, "should re-read and replay exactly once after the conflict");

        let final_doc = f.relay.get_document(&ws, &doc_id).unwrap();
        assert_eq!(
            final_doc["mcpNote"], "mcp-was-here",
            "our mutation must persist"
        );
        assert_eq!(
            final_doc["name"], "Renamed by collaborator",
            "the concurrent edit must NOT be clobbered"
        );
    }

    /// Retries are bounded: a writer that never wins the race fails with a
    /// clear conflict message rather than spinning forever.
    #[test]
    fn write_gives_up_after_max_attempts() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        let ctx = f.ctx(true);
        let doc_id = DocId::from_body_id("doc1".to_string()).unwrap();

        let err = mutate_with_retry(&ctx, &doc_id, |doc| {
            // Always bump the version out from under ourselves before saving.
            let mut other = f.relay.get_document(&ws, &doc_id).unwrap();
            let bump = other["modifiedAt"].as_u64().unwrap_or(0) + 1;
            other
                .as_object_mut()
                .unwrap()
                .insert("modifiedAt".into(), json!(bump));
            f.relay.save_document(&ws, other).unwrap();
            doc.as_object_mut()
                .unwrap()
                .insert("mcpNote".into(), json!("never lands"));
            Ok::<(), String>(())
        })
        .unwrap_err();

        assert!(
            err.contains("modified concurrently"),
            "expected a concurrency error, got: {}",
            err
        );
    }

    // ---- JP-89: citation / reference tools ----

    #[test]
    fn add_reference_items_persist_and_list() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());

        let out = dispatch(
            &f.ctx(true),
            "docushark_add_reference",
            &json!({"docId": "doc1", "items": [
                {"id": "smith2020", "type": "article-journal", "DOI": "10.1000/AAA"},
                {"id": "jones2021", "DOI": "10.1000/bbb"},
            ]}),
        )
        .unwrap();
        assert_eq!(out.result["addedCount"], json!(2));
        assert_eq!(out.result["duplicates"], json!(0));
        // A write must nudge the app to reload (references aren't live-synced).
        assert_eq!(out.changed_doc_id.as_ref().unwrap().as_str(), "doc1");

        // Durable in the JSON store (top-level `references`).
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("doc1".to_string()).unwrap();
        let json = f.relay.get_document(&ws, &doc_id).unwrap();
        assert_eq!(json["references"]["itemOrder"], json!(["smith2020", "jones2021"]));

        // list_references reflects them, in order, with the count.
        let listed = dispatch(&f.ctx(true), "docushark_list_references", &json!({"docId": "doc1"}))
            .unwrap();
        assert_eq!(listed.result["count"], json!(2));
        assert_eq!(listed.result["references"][0]["id"], json!("smith2020"));
        assert_eq!(listed.result["source"], json!("relay"));
        assert!(listed.changed_doc_id.is_none(), "a read must not nudge a reload");
    }

    #[test]
    fn update_reference_merges_fields_by_default() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        dispatch(
            &f.ctx(true),
            "docushark_add_reference",
            &json!({"docId": "doc1", "items": [
                {"id": "reamer2024", "type": "book", "title": "A Title"},
            ]}),
        )
        .unwrap();

        // The reported case: an entry with no author, so the formatter falls
        // back to a title-first label. Adding the author is the durable fix.
        let out = dispatch(
            &f.ctx(true),
            "docushark_update_reference",
            &json!({"docId": "doc1", "id": "reamer2024",
                    "item": {"author": [{"family": "Reamer"}]}}),
        )
        .unwrap();
        assert_eq!(out.result["item"]["author"][0]["family"], json!("Reamer"));
        // Merge, so untouched fields survive.
        assert_eq!(out.result["item"]["title"], json!("A Title"));
        assert_eq!(out.result["item"]["type"], json!("book"));

        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("doc1".to_string()).unwrap();
        let stored = f.relay.get_document(&ws, &doc_id).unwrap();
        assert_eq!(stored["references"]["items"]["reamer2024"]["title"], json!("A Title"));
        // An update is not an add: the order must not grow a second entry.
        assert_eq!(stored["references"]["itemOrder"], json!(["reamer2024"]));
    }

    #[test]
    fn update_reference_replaces_whole_item_when_asked() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        dispatch(
            &f.ctx(true),
            "docushark_add_reference",
            &json!({"docId": "doc1", "items": [
                {"id": "x", "type": "book", "title": "Wrong", "publisher": "Nobody"},
            ]}),
        )
        .unwrap();

        let out = dispatch(
            &f.ctx(true),
            "docushark_update_reference",
            &json!({"docId": "doc1", "id": "x", "replace": true,
                    "item": {"type": "article-journal", "title": "Right"}}),
        )
        .unwrap();
        assert_eq!(out.result["item"]["title"], json!("Right"));
        assert!(
            out.result["item"].get("publisher").is_none(),
            "replace drops fields the new item omits: {:?}",
            out.result["item"]
        );
        // The id is the library key, so it survives a replace that omits it.
        assert_eq!(out.result["item"]["id"], json!("x"));
    }

    #[test]
    fn update_reference_null_clears_a_field_and_unknown_id_is_refused() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        dispatch(
            &f.ctx(true),
            "docushark_add_reference",
            &json!({"docId": "doc1", "items": [{"id": "x", "title": "T", "publisher": "P"}]}),
        )
        .unwrap();

        let out = dispatch(
            &f.ctx(true),
            "docushark_update_reference",
            &json!({"docId": "doc1", "id": "x", "item": {"publisher": null}}),
        )
        .unwrap();
        assert!(out.result["item"].get("publisher").is_none(), "explicit null clears");
        assert_eq!(out.result["item"]["title"], json!("T"));

        // Creating by typo is exactly the stranding this tool exists to end.
        let err = dispatch(
            &f.ctx(true),
            "docushark_update_reference",
            &json!({"docId": "doc1", "id": "nope", "item": {"title": "T"}}),
        )
        .unwrap_err();
        assert!(err.contains("No reference 'nope'"), "{err}");
    }

    #[test]
    fn delete_reference_refuses_while_cited_then_force_deletes() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        dispatch(
            &f.ctx(true),
            "docushark_add_reference",
            &json!({"docId": "doc1", "items": [{"id": "knuth1997", "title": "TAOCP"}]}),
        )
        .unwrap();
        let page = dispatch(
            &f.ctx(true),
            "docushark_add_prose_page",
            &json!({"docId": "doc1", "content": "seed"}),
        )
        .unwrap();
        let page_id = page.result["id"].as_str().unwrap().to_string();
        dispatch(
            &f.ctx(true),
            "docushark_set_prose",
            &json!({"docId": "doc1", "pageId": page_id, "format": "html", "content":
                r#"<p>see <span data-citation data-ref-id="knuth1997" data-label="(Knuth, 1997)">(Knuth, 1997)</span></p>"#}),
        )
        .unwrap();

        let err = dispatch(
            &f.ctx(true),
            "docushark_delete_reference",
            &json!({"docId": "doc1", "id": "knuth1997"}),
        )
        .unwrap_err();
        assert!(err.contains("still cited in 1 place"), "{err}");
        assert!(err.contains("force"), "the refusal must say how to override: {err}");

        // Still there — a refusal must not half-delete.
        let listed =
            dispatch(&f.ctx(true), "docushark_list_references", &json!({"docId": "doc1"})).unwrap();
        assert_eq!(listed.result["count"], json!(1));

        let out = dispatch(
            &f.ctx(true),
            "docushark_delete_reference",
            &json!({"docId": "doc1", "id": "knuth1997", "force": true}),
        )
        .unwrap();
        assert_eq!(out.result["deleted"], json!(true));
        assert_eq!(out.result["orphanedCitations"], json!(1));

        let listed =
            dispatch(&f.ctx(true), "docushark_list_references", &json!({"docId": "doc1"})).unwrap();
        assert_eq!(listed.result["count"], json!(0));
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("doc1".to_string()).unwrap();
        let stored = f.relay.get_document(&ws, &doc_id).unwrap();
        assert_eq!(stored["references"]["itemOrder"], json!([]), "order must drop the id too");
    }

    #[test]
    fn delete_reference_uncited_succeeds_without_force() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        dispatch(
            &f.ctx(true),
            "docushark_add_reference",
            &json!({"docId": "doc1", "items": [{"id": "unused", "title": "T"}]}),
        )
        .unwrap();

        let out = dispatch(
            &f.ctx(true),
            "docushark_delete_reference",
            &json!({"docId": "doc1", "id": "unused"}),
        )
        .unwrap();
        assert_eq!(out.result["orphanedCitations"], json!(0));

        let err = dispatch(
            &f.ctx(true),
            "docushark_delete_reference",
            &json!({"docId": "doc1", "id": "unused"}),
        )
        .unwrap_err();
        assert!(err.contains("No reference 'unused'"), "{err}");
    }

    #[test]
    fn a_forced_delete_does_not_make_the_next_one_lie() {
        // Regression, found by E2E rather than by the tests above: `force`
        // leaves the inline citation in place, so the prose still cites an id
        // the library no longer holds. When the census ran before the existence
        // check, a second delete answered "still cited — pass force:true" about
        // a reference that was already gone. The unit tests missed it because
        // they deleted an UNCITED reference twice.
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        dispatch(
            &f.ctx(true),
            "docushark_add_reference",
            &json!({"docId": "doc1", "items": [{"id": "r1", "title": "T"}]}),
        )
        .unwrap();
        let page = dispatch(
            &f.ctx(true),
            "docushark_add_prose_page",
            &json!({"docId": "doc1", "content": "seed"}),
        )
        .unwrap();
        let page_id = page.result["id"].as_str().unwrap().to_string();
        dispatch(
            &f.ctx(true),
            "docushark_set_prose",
            &json!({"docId": "doc1", "pageId": page_id, "format": "html", "content":
                r#"<p>see <span data-citation data-ref-id="r1" data-label="(X)">(X)</span></p>"#}),
        )
        .unwrap();

        dispatch(
            &f.ctx(true),
            "docushark_delete_reference",
            &json!({"docId": "doc1", "id": "r1", "force": true}),
        )
        .unwrap();

        // The citation is still in the prose — that is what `force` means — but
        // the reference is gone, and THAT is what the caller asked about.
        let err = dispatch(
            &f.ctx(true),
            "docushark_delete_reference",
            &json!({"docId": "doc1", "id": "r1"}),
        )
        .unwrap_err();
        assert!(err.contains("No reference 'r1'"), "{err}");
        assert!(!err.contains("still cited"), "must not claim a deleted ref is cited: {err}");
    }

    #[test]
    fn a_bibliographys_escaped_markup_is_not_a_citation() {
        // `data-bib-html` carries ESCAPED markup that can itself contain
        // citation spans. A text scan for `data-ref-id` would count those and
        // refuse a delete that is actually safe, which is why the census reads
        // the document model instead.
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        dispatch(
            &f.ctx(true),
            "docushark_add_reference",
            &json!({"docId": "doc1", "items": [{"id": "ghost", "title": "T"}]}),
        )
        .unwrap();
        let page = dispatch(
            &f.ctx(true),
            "docushark_add_prose_page",
            &json!({"docId": "doc1", "content": "seed"}),
        )
        .unwrap();
        let page_id = page.result["id"].as_str().unwrap().to_string();
        dispatch(
            &f.ctx(true),
            "docushark_set_prose",
            &json!({"docId": "doc1", "pageId": page_id, "format": "html", "content":
                r#"<p>body</p><div data-bibliography data-bib-html="&lt;span data-citation data-ref-id=&quot;ghost&quot;&gt;x&lt;/span&gt;"></div>"#}),
        )
        .unwrap();

        let out = dispatch(
            &f.ctx(true),
            "docushark_delete_reference",
            &json!({"docId": "doc1", "id": "ghost"}),
        )
        .unwrap();
        assert_eq!(out.result["orphanedCitations"], json!(0), "escaped markup is not a citation");
    }

    #[test]
    fn an_agent_can_place_an_empty_bibliography_in_html() {
        // JP-448 #3a. The formatted reference list is rendered by the editor
        // from the library and written back into `bibHtml`, so an agent only has
        // to place the node. This pins that an EMPTY node, with no cached
        // `data-bib-html`, survives the whole write path, including the JP-328
        // structural gate, instead of being dropped as contentless. The agent
        // guidance that tells them to do this is only true while this passes.
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let page = dispatch(
            &f.ctx(true),
            "docushark_add_prose_page",
            &json!({"docId": "doc1", "content": "seed"}),
        )
        .unwrap();
        let page_id = page.result["id"].as_str().unwrap().to_string();
        let pid = page_id.as_str();
        dispatch(
            &f.ctx(true),
            "docushark_set_prose",
            &json!({"docId": "doc1", "pageId": pid, "format": "html",
                "content": "<h2>References</h2><div data-bibliography></div>"}),
        )
        .unwrap();
        let out = dispatch(
            &f.ctx(true),
            "docushark_get_prose",
            &json!({"docId": "doc1", "pageId": pid}),
        )
        .unwrap();
        let body = serde_json::to_string(&out.result).unwrap();
        assert!(body.contains("<div data-bibliography"), "bibliography node dropped: {body}");
        assert!(!body.contains("&lt;div data-bibliography"), "stored as text, not a node: {body}");
    }

    #[test]
    fn an_agent_can_place_an_empty_bibliography_in_markdown() {
        // The same guarantee from the default Markdown format. CommonMark reads a
        // line opening with `<div` as a raw HTML block and passes it through, so
        // an agent can place the node inside ordinary Markdown output without
        // switching the whole page to HTML.
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let page = dispatch(
            &f.ctx(true),
            "docushark_add_prose_page",
            &json!({"docId": "doc1", "content": "seed"}),
        )
        .unwrap();
        let page_id = page.result["id"].as_str().unwrap().to_string();
        let pid = page_id.as_str();
        dispatch(
            &f.ctx(true),
            "docushark_set_prose",
            &json!({"docId": "doc1", "pageId": pid,
                "content": "## References\n\n<div data-bibliography></div>\n"}),
        )
        .unwrap();
        let out = dispatch(
            &f.ctx(true),
            "docushark_get_prose",
            &json!({"docId": "doc1", "pageId": pid}),
        )
        .unwrap();
        let body = serde_json::to_string(&out.result).unwrap();
        assert!(body.contains("<div data-bibliography"), "bibliography node dropped: {body}");
        assert!(!body.contains("&lt;div data-bibliography"), "stored as text, not a node: {body}");
    }

    #[test]
    fn add_reference_dedups_against_existing_library() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());

        dispatch(
            &f.ctx(true),
            "docushark_add_reference",
            &json!({"docId": "doc1", "items": [{"id": "a", "DOI": "10.1000/aaa"}]}),
        )
        .unwrap();
        // Same DOI (different case) + a genuinely new one.
        let out = dispatch(
            &f.ctx(true),
            "docushark_add_reference",
            &json!({"docId": "doc1", "items": [
                {"id": "a-again", "DOI": "10.1000/AAA"},
                {"id": "b", "DOI": "10.1000/bbb"},
            ]}),
        )
        .unwrap();
        assert_eq!(out.result["added"], json!(["b"]));
        assert_eq!(out.result["duplicates"], json!(1));
    }

    #[test]
    fn add_reference_requires_items_or_doi() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let err = dispatch(&f.ctx(true), "docushark_add_reference", &json!({"docId": "doc1"}))
            .unwrap_err();
        assert!(err.contains("'doi' or non-empty 'items'"), "got: {}", err);
    }

    #[test]
    fn list_references_empty_for_fresh_doc() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let out = dispatch(&f.ctx(true), "docushark_list_references", &json!({"docId": "doc1"}))
            .unwrap();
        assert_eq!(out.result["count"], json!(0));
        assert_eq!(out.result["references"], json!([]));
    }

    // ---- Phase 3c: fields tools ----

    #[test]
    fn set_fields_cold_persists_and_lists() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());

        let out = dispatch(
            &f.ctx(true),
            "docushark_set_fields",
            &json!({"docId": "doc1", "fields": [
                {"name": "Company", "value": "Acme"},
                {"name": "Version", "value": "2.0"},
            ]}),
        )
        .unwrap();
        assert_eq!(out.result["setCount"], json!(2));
        assert_eq!(out.result["added"], json!(["Company", "Version"]));
        // Cold write nudges the app to reload.
        assert_eq!(out.changed_doc_id.as_ref().unwrap().as_str(), "doc1");

        // Durable in the JSON store (top-level `fields`).
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("doc1".to_string()).unwrap();
        let json = f.relay.get_document(&ws, &doc_id).unwrap();
        assert_eq!(json["fields"]["order"], json!(["Company", "Version"]));
        assert_eq!(json["fields"]["fields"]["Company"]["value"], json!("Acme"));

        // list_fields reflects them in order; get_document exposes them too.
        let listed = dispatch(&f.ctx(true), "docushark_list_fields", &json!({"docId": "doc1"})).unwrap();
        assert_eq!(listed.result["count"], json!(2));
        assert_eq!(listed.result["fields"][0]["name"], json!("Company"));
        assert!(listed.changed_doc_id.is_none(), "a read must not nudge a reload");

        let got = dispatch(&f.ctx(true), "docushark_get_document", &json!({"docId": "doc1"})).unwrap();
        assert_eq!(got.result["fields"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn set_fields_upserts_value_in_place() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        dispatch(&f.ctx(true), "docushark_set_fields", &json!({"docId": "doc1", "fields": [{"name": "Company", "value": "Acme"}]})).unwrap();
        let out = dispatch(&f.ctx(true), "docushark_set_fields", &json!({"docId": "doc1", "fields": [{"name": "Company", "value": "Globex"}]})).unwrap();
        // An existing name → updated, not newly added.
        assert_eq!(out.result["added"], json!([]));
        let listed = dispatch(&f.ctx(true), "docushark_list_fields", &json!({"docId": "doc1"})).unwrap();
        assert_eq!(listed.result["count"], json!(1));
        assert_eq!(listed.result["fields"][0]["value"], json!("Globex"));
    }

    #[test]
    fn set_fields_resident_writes_ydoc_and_broadcasts() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let handle = f.make_resident("doc1");

        let out = dispatch(
            &f.ctx(true),
            "docushark_set_fields",
            &json!({"docId": "doc1", "fields": [{"name": "Company", "value": "Acme"}]}),
        )
        .unwrap();

        // Applied to the live Y.Doc.
        assert_eq!(handle.fields_json().get("Company").unwrap()["value"], json!("Acme"));
        assert_eq!(handle.field_order(), vec!["Company".to_string()]);
        // One CRDT delta broadcast; no reload nudge (the client's observer merges).
        let bc = f.broadcasts();
        assert_eq!(bc.len(), 1, "exactly one broadcast");
        assert_eq!(bc[0].1.as_str(), "doc1");
        assert!(!bc[0].2.is_empty());
        assert!(out.changed_doc_id.is_none());
        assert_eq!(out.result["added"], json!(["Company"]));
    }

    #[test]
    fn set_fields_requires_non_empty_name() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let err = dispatch(&f.ctx(true), "docushark_set_fields", &json!({"docId": "doc1", "fields": [{"name": "  ", "value": "x"}]}))
            .unwrap_err();
        assert!(err.contains("non-empty 'name'"), "got: {}", err);
    }

    #[test]
    fn set_fields_rejects_local_document() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        f.local.mirror(&WorkspaceId::single_tenant(), make_doc("local1", "p1", "Local Doc")).unwrap();
        let err = dispatch(&f.ctx(true), "docushark_set_fields", &json!({"docId": "local1", "fields": [{"name": "A", "value": "1"}]}))
            .unwrap_err();
        assert!(err.contains("read-only"), "got: {}", err);
    }

    #[test]
    fn list_fields_empty_for_fresh_doc() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let out = dispatch(&f.ctx(true), "docushark_list_fields", &json!({"docId": "doc1"})).unwrap();
        assert_eq!(out.result["count"], json!(0));
        assert_eq!(out.result["fields"], json!([]));
    }

    // ---- Phase 3c: {{name}} markdown adapter ----

    #[test]
    fn markdown_field_token_becomes_span() {
        let html = markdown_to_html("The {{Company}} agrees to pay {{Amount}}.");
        assert!(html.contains(r#"<span data-field data-name="Company"></span>"#), "got: {html}");
        assert!(html.contains(r#"<span data-field data-name="Amount"></span>"#), "got: {html}");
        assert!(html.contains("The "), "literal text preserved");
    }

    #[test]
    fn markdown_field_token_left_literal_in_code() {
        // Inline code and fenced code blocks must keep `{{…}}` verbatim.
        let inline = markdown_to_html("use `{{notAField}}` here");
        assert!(inline.contains("{{notAField}}"), "inline code untouched: {inline}");
        assert!(!inline.contains("data-field"));

        let fenced = markdown_to_html("```\n{{alsoNotAField}}\n```");
        assert!(fenced.contains("{{alsoNotAField}}"), "code block untouched: {fenced}");
        assert!(!fenced.contains("data-field"));
    }

    #[test]
    fn markdown_malformed_field_token_stays_literal() {
        // No closing braces / an inner brace → not a token.
        let html = markdown_to_html("a {{unclosed and {{x}} b");
        assert!(html.contains("{{unclosed and "), "got: {html}");
        // The well-formed `{{x}}` after the junk still converts.
        assert!(html.contains(r#"<span data-field data-name="x"></span>"#), "got: {html}");
    }

    // ---- JP-448: resolving {{name}} at write time ----
    // The label-less shape above is what a *live editor* can resolve. These
    // cover what everything else receives: PDF export, `get_prose`, and any
    // non-collaborative open, none of which run a nodeView.

    #[test]
    fn markdown_field_token_bakes_a_known_value() {
        let fields = FieldMap::from([("Company".to_string(), "Acme Inc.".to_string())]);
        let html = markdown_to_html_with_fields("The {{Company}} agrees.", &fields);
        assert!(
            html.contains(
                r#"<span data-field data-name="Company" data-label="Acme Inc.">Acme Inc.</span>"#
            ),
            "got: {html}"
        );
    }

    #[test]
    fn markdown_field_token_without_a_value_stays_label_less() {
        // An unknown name must not invent a label — a live editor resolves it,
        // and `field_html` drops an empty one anyway.
        let fields = FieldMap::from([("Other".to_string(), "x".to_string())]);
        let html = markdown_to_html_with_fields("pay {{Amount}} now", &fields);
        assert!(html.contains(r#"<span data-field data-name="Amount"></span>"#), "got: {html}");
        assert!(!html.contains("data-label"), "got: {html}");
    }

    #[test]
    fn markdown_field_value_is_escaped() {
        let fields = FieldMap::from([("Co".to_string(), "A & B".to_string())]);
        let html = markdown_to_html_with_fields("{{Co}}", &fields);
        assert!(!html.contains("A & B"), "value went in raw: {html}");
        assert!(html.contains("&amp;"), "got: {html}");
    }

    #[test]
    fn markdown_field_token_in_a_link_destination_resolves() {
        // JP-448 #5: `dest_url` rides on `Tag::Link`, not an `Event::Text`, so
        // the text pass never reached it and `push_html` percent-encoded the
        // braces into a dead `%7B%7B…%7D%7D` href. Found in a real document, on
        // a CASL-mandated unsubscribe link.
        let fields = FieldMap::from([(
            "unsubscribe_link".to_string(),
            "https://example.com/u?id=1".to_string(),
        )]);
        let html = markdown_to_html_with_fields("[click here]({{unsubscribe_link}})", &fields);
        assert!(html.contains(r#"href="https://example.com/u?id=1""#), "got: {html}");
        assert!(!html.contains("%7B%7B"), "token was percent-encoded: {html}");
    }

    #[test]
    fn markdown_field_token_in_an_image_destination_resolves() {
        let fields =
            FieldMap::from([("logo".to_string(), "https://cdn.example/l.png".to_string())]);
        let html = markdown_to_html_with_fields("![alt]({{logo}})", &fields);
        assert!(html.contains(r#"src="https://cdn.example/l.png""#), "got: {html}");
    }

    #[test]
    fn markdown_unresolvable_link_token_is_left_alone() {
        // Nothing to substitute → leave the destination as authored rather than
        // inventing one. A destination is never a span.
        let html = markdown_to_html_with_fields("[x]({{nope}})", &FieldMap::new());
        assert!(!html.contains("data-field"), "a destination is not a span: {html}");
        assert!(html.contains("%7B%7B") || html.contains("{{nope}}"), "got: {html}");
    }

    #[test]
    fn markdown_field_token_in_code_is_untouched_even_with_a_value() {
        // The code guard must win over baking, or a fenced example of the
        // syntax would silently become the value.
        let fields = FieldMap::from([("x".to_string(), "SECRET".to_string())]);
        let fenced = markdown_to_html_with_fields("```\n{{x}}\n```", &fields);
        assert!(fenced.contains("{{x}}"), "got: {fenced}");
        assert!(!fenced.contains("SECRET"), "value leaked into code: {fenced}");
    }

    // ---- LaTeX math markdown adapter ----

    #[test]
    fn markdown_block_math_becomes_div() {
        // A paragraph that is solely `$$…$$` lifts to a block math node (not a <p>).
        let html = markdown_to_html("$$E = mc^2$$");
        assert!(html.contains(r#"<div data-math-block data-latex="E = mc^2"></div>"#), "got: {html}");
        assert!(!html.contains("<p>"), "block math is not wrapped in a paragraph: {html}");
    }

    #[test]
    fn markdown_inline_math_becomes_span() {
        let html = markdown_to_html(r"cost is $O(n \log n)$ here");
        assert!(html.contains(r#"<span data-math-inline data-latex="O(n \log n)"></span>"#), "got: {html}");
        assert!(html.contains("cost is "), "literal text preserved");
    }

    #[test]
    fn markdown_math_left_literal_in_code() {
        let inline = markdown_to_html("use `$x$` here");
        assert!(inline.contains("$x$"), "inline code untouched: {inline}");
        assert!(!inline.contains("data-math"));

        let fenced = markdown_to_html("```\n$$y$$\n```");
        assert!(fenced.contains("$$y$$"), "code block untouched: {fenced}");
        assert!(!fenced.contains("data-math"));
    }

    #[test]
    fn markdown_prose_dollars_stay_literal() {
        // Conservative delimiters: a `$` before a digit / a space isn't math.
        let html = markdown_to_html("pay $5 and $10 to me");
        assert!(!html.contains("data-math"), "prose dollars are not math: {html}");
        assert!(html.contains("$5 and $10"), "got: {html}");
    }

    #[test]
    fn markdown_inline_dollar_dollar_is_not_inline_math() {
        // `$$…$$` mid-paragraph (not a sole block) stays literal — block math goes
        // on its own line.
        let html = markdown_to_html("see $$x$$ here");
        assert!(!html.contains("data-math"), "got: {html}");
    }

    #[test]
    fn markdown_block_math_does_not_absorb_following_text() {
        // A block formula directly followed (no blank line) by prose must isolate
        // as its own HTML block — the next line stays a normal paragraph, not
        // swallowed into the raw `<div>` (CommonMark HTML blocks run to a blank).
        let html = markdown_to_html("$$E = mc^2$$\nThe rest of the story.");
        assert!(html.contains(r#"<div data-math-block data-latex="E = mc^2"></div>"#), "got: {html}");
        assert!(html.contains("<p>The rest of the story.</p>"), "following text stays a paragraph: {html}");
    }

    /// The first list item's HTML: from its `<li>` to the first `</li>`.
    fn first_item(html: &str) -> &str {
        let start = html.find("<li>").expect("a list item");
        let end = html.find("</li>").expect("a closed list item");
        &html[start..end]
    }

    #[test]
    fn markdown_block_math_in_a_list_item_stays_in_the_item() {
        // A formula on its own line inside a list item used to end the list:
        // its `<div>` was written at column 0, and CommonMark ends a list item
        // at an unindented block after a blank line. The page then read list,
        // formula, loose paragraph, second list.
        let html = markdown_to_html(
            "- First bullet ends with a colon:\n\n  $$x^2 + y^2 = r^2$$\n\n  Continuation paragraph.\n- Second bullet\n",
        );
        assert_eq!(html.matches("<ul>").count(), 1, "one list, not two: {html}");
        let item = first_item(&html);
        assert!(
            item.contains(r#"<div data-math-block data-latex="x^2 + y^2 = r^2"></div>"#),
            "the formula stays in the first item: {html}"
        );
        assert!(item.contains("Continuation paragraph."), "so does the text after it: {html}");
        assert!(html.contains("Second bullet"), "{html}");
    }

    #[test]
    fn markdown_block_math_right_under_a_bullet_stays_in_it() {
        // No blank line between the bullet and the formula, nor after it.
        let html = markdown_to_html("- Area:\n  $$A = \\pi r^2$$\n- Next\n");
        assert_eq!(html.matches("<ul>").count(), 1, "one list: {html}");
        assert!(first_item(&html).contains(r#"data-latex="A = \pi r^2""#), "{html}");
    }

    #[test]
    fn markdown_block_math_indented_with_a_tab_stays_in_the_item() {
        // A tab counts to the next multiple of four columns, as in CommonMark.
        let html = markdown_to_html("- Tabbed:\n\n\t$$t = 0$$\n- Next\n");
        assert_eq!(html.matches("<ul>").count(), 1, "one list: {html}");
        assert!(first_item(&html).contains(r#"data-latex="t = 0""#), "{html}");
        assert!(!html.contains("<pre>"), "not code: {html}");
    }

    #[test]
    fn markdown_block_math_in_an_ordered_item_stays_in_it() {
        let html = markdown_to_html("1. Step one:\n\n   $$x = 1$$\n\n   After.\n2. Step two\n");
        assert_eq!(html.matches("<ol>").count(), 1, "one list: {html}");
        let item = first_item(&html);
        assert!(item.contains(r#"data-latex="x = 1""#) && item.contains("After."), "{html}");
    }

    #[test]
    fn markdown_block_math_in_a_nested_item_stays_in_it() {
        let html = markdown_to_html("- Outer\n  - Inner:\n\n    $$y = 2$$\n- Next\n");
        assert_eq!(html.matches("<ul>").count(), 2, "the outer list and one inner list: {html}");
        let inner_start = html.match_indices("<li>").nth(1).expect("the inner item").0;
        let inner_end = html.find("</li>").expect("the inner item closes first");
        assert!(html[inner_start..inner_end].contains(r#"data-latex="y = 2""#), "{html}");
    }

    #[test]
    fn markdown_block_math_after_a_nested_list_stays_in_the_outer_item() {
        let html = markdown_to_html("- Outer:\n  - Inner\n\n  $$z = 3$$\n- Next\n");
        assert_eq!(html.matches("<ul>").count(), 2, "{html}");
        let inner_list_end = html.find("</ul>").expect("the inner list");
        let outer_item_end =
            inner_list_end + html[inner_list_end..].find("</li>").expect("the outer item");
        assert!(
            html[inner_list_end..outer_item_end].contains(r#"data-latex="z = 3""#),
            "the formula follows the inner list, inside the outer item: {html}"
        );
    }

    #[test]
    fn markdown_block_math_indented_deep_in_an_item_is_not_code() {
        // Four columns past the item's text would make CommonMark read code;
        // the formula is written at most three columns in.
        let html = markdown_to_html("- Deep:\n\n          $$w$$\n- Next\n");
        assert!(!html.contains("<pre>") && !html.contains("<code>"), "not a code block: {html}");
        assert_eq!(html.matches("<ul>").count(), 1, "{html}");
        assert!(first_item(&html).contains(r#"data-latex="w""#), "{html}");
    }

    #[test]
    fn markdown_block_math_is_never_code_where_it_was_not() {
        // A formula outside every list item stays at column 0, so an indented
        // one never becomes an indented code block that shows raw HTML. Each
        // input has text CommonMark does not read as a list item, or an item
        // that a later line closes.
        for md in [
            // An ordered item can interrupt a paragraph only if it starts at 1.
            "The remaining steps:\n10. Compute the mean:\n\n    $$x$$\n",
            "Continuing:\n2. Integrate:\n\n    $$x$$",
            // An empty item cannot interrupt a paragraph.
            "Text\n*\n\n    $$x$$",
            // A setext underline, not an item.
            "Title\n-\n\n    $$x$$",
            // Markers indented too far to start an item.
            "- a\n      - b\n\n        $$x$$",
            "- Note:\n  2. more\n\n      $$x$$",
            "Text\n\t- a\n\n\t  $$x$$",
            // A less-indented block start closes the item.
            "- a\n # Heading\n\n     $$x$$",
            "1. a\n  > quote\n\n    $$x$$",
            // An HTML block and a table hold their lines.
            "<div>\n- a\n\n    $$x$$",
            "a | b\n- | -\n\n    $$x$$",
            // The blank lines written around a formula end lazy text, which
            // closes the item that text kept open; the formula after it goes
            // back to column 0.
            "- a\n  - b:\n    $$x$$\ntext\n\n    $$x$$",
            "- Outer:\n  - Inner\n   $$x$$\n\n        $$x$$\n- Next\n",
            "- Item:\n  $$x$$\n Text.\n\n    $$x$$\n",
        ] {
            let html = markdown_to_html(md);
            assert!(!html.contains("<pre>"), "no formula became code: {md:?} gave {html}");
            assert!(
                html.contains(r#"<div data-math-block data-latex="x"></div>"#),
                "{md:?} gave {html}"
            );
        }
    }

    #[test]
    fn markdown_block_math_goes_in_the_innermost_item() {
        // Several markers on one line open nested items; the formula and the
        // text after it belong to the innermost.
        for (md, inner) in [
            ("- - - a\n\n      $$x$$\n\n      more\n", 2),
            ("- 10. a\n\n      $$x$$\n\n      more\n", 1),
        ] {
            let html = markdown_to_html(md);
            let start = html.match_indices("<li>").nth(inner).expect("the innermost item").0;
            let end = html.find("</li>").expect("the innermost item closes first");
            let item = &html[start..end];
            assert!(item.contains(r#"data-latex="x""#) && item.contains("more"), "{md:?} gave {html}");
        }
    }

    #[test]
    fn markdown_block_math_follows_the_items_own_text_column() {
        // The column comes from the item's marker and the space after it: two
        // spaces after `1.` put the text at column 4, and so does a tab after `-`,
        // or a list indented two columns.
        for md in [
            "1.  Wide gap:\n\n    $$x$$\n2.  Next\n",
            "-\tTabbed marker:\n\n    $$x$$\n-\tNext\n",
            "  - Indented list:\n\n    $$x$$\n  - Next\n",
            // An item blank on its marker line takes its text one column after
            // the marker.
            "-\n  Blank marker line:\n\n  $$x$$\n- Next\n",
        ] {
            let html = markdown_to_html(md);
            let lists = html.matches("</ol>").count() + html.matches("</ul>").count();
            assert_eq!(lists, 1, "one list: {md:?} gave {html}");
            assert!(first_item(&html).contains(r#"data-latex="x""#), "{md:?} gave {html}");
        }
    }

    #[test]
    fn markdown_block_math_in_code_moves_alone() {
        // The blank lines around `x` end the lazy `text`, which closes both
        // items, so `y` lands in code at its item's column. It goes back to
        // column 0 on its own; `x` stays in its item.
        let html = markdown_to_html("- a\n  - b:\n    $$x$$\ntext\n\n    $$y$$");
        assert!(!html.contains("<pre>"), "{html}");
        let x = html.find(r#"data-latex="x""#).expect("x");
        let y = html.find(r#"data-latex="y""#).expect("y");
        assert!(x < html.find("</ul>").expect("a list"), "x stays in its item: {html}");
        assert!(y > html.rfind("</ul>").expect("a list"), "y follows the list: {html}");
    }

    #[test]
    fn markdown_block_math_reads_a_lone_cr_as_a_line_ending() {
        // CommonMark ends a line at a `\r` with no `\n` after it, so the item's
        // text column counts from there.
        for md in ["para\r- a\r\n\r\n  $$x$$\r\n", "-\r  foo\n\n  $$x$$\n"] {
            let html = markdown_to_html(md);
            assert_eq!(html.matches("<ul>").count(), 1, "one list: {md:?} gave {html}");
            assert!(first_item(&html).contains(r#"data-latex="x""#), "{md:?} gave {html}");
        }
    }

    #[test]
    fn protect_math_stays_linear_on_a_page_of_list_formulas() {
        // A write may carry 1 MiB. The page opens with one line of 50,000
        // nested markers (reading each item's whole line once cost minutes),
        // then items that each hold a formula and a code block. These passes
        // take well under a second in a debug build; the bound only catches a
        // blowup.
        let mut md = "- ".repeat(50_000);
        md.push_str("a\n\n  $$x$$\n\n");
        md.push_str(&"- a\n\n  $$x$$\n\n      code\n\n".repeat(35_000));
        let started = std::time::Instant::now();
        let out = protect_math(&md);
        let took = started.elapsed();
        assert!(took < std::time::Duration::from_secs(5), "took {took:?}");
        assert_eq!(out.matches("\n  <div data-math-block").count(), 35_001);
    }

    #[test]
    fn markdown_block_math_on_a_lazy_line_stays_in_its_item() {
        // A line indented less than its item's text still continues the item's
        // paragraph (a lazy continuation line), so the formula stays there.
        let html = markdown_to_html("1. a\n  $$x$$\n2. b\n");
        assert_eq!(html.matches("<ol").count(), 1, "one list: {html}");
        assert!(!html.contains("start="), "the list doesn't restart: {html}");
        assert!(first_item(&html).contains(r#"data-latex="x""#), "{html}");

        let html = markdown_to_html("- a\n  - b\n   $$x$$\n  - c\n");
        assert_eq!(html.matches("<ul>").count(), 2, "the inner list isn't split: {html}");
        let b = html.match_indices("<li>").nth(1).expect("item b").0;
        let b_end = html.find("</li>").expect("item b closes first");
        assert!(html[b..b_end].contains(r#"data-latex="x""#), "the formula is in b: {html}");
    }

    #[test]
    fn markdown_block_math_outside_a_list_starts_at_column_zero() {
        // Outside a list an indented formula stays a formula, as before, rather
        // than becoming code. A paragraph or a thematic break is not a list item.
        for md in [
            "    $$v = 4$$",
            "Text\n  $$v = 4$$",
            "- a\n\nTop level.\n\n    $$v = 4$$",
            // Text indented less than the item's text, after a blank line,
            // closes the item.
            "- a\n\n b\n\n    $$v = 4$$",
            "* * *\n\n    $$v = 4$$",
        ] {
            let html = markdown_to_html(md);
            assert!(
                html.contains(r#"<div data-math-block data-latex="v = 4"></div>"#),
                "{md:?} gave {html}"
            );
            assert!(!html.contains("<pre>"), "not code: {md:?} gave {html}");
        }
        // A list that a top-level paragraph closed doesn't take the formula back.
        let html = markdown_to_html("- a\n\nTop level.\n\n  $$v = 4$$");
        assert!(
            html.find("</ul>").unwrap() < html.find("data-math-block").unwrap(),
            "the formula follows the closed list: {html}"
        );
    }

    #[test]
    fn markdown_block_math_preserves_backslash_escapes() {
        // The raw pre-pass keeps `\,` / `\%` / `\frac` verbatim — Markdown would
        // otherwise unescape `\<punct>` (the bug these docs hit).
        let html = markdown_to_html(r"$$\frac{a}{b} \, 100\%$$");
        assert!(
            html.contains(r#"data-latex="\frac{a}{b} \, 100\%""#),
            "backslash escapes survive: {html}"
        );
    }

    #[test]
    fn markdown_inline_math_keeps_subscript_braces() {
        // `$IC_{50}$` — the `_{…}` previously split the text and didn't convert.
        let html = markdown_to_html("read $IC_{50}$ off the curve");
        assert!(
            html.contains(r#"<span data-math-inline data-latex="IC_{50}"></span>"#),
            "subscript inline math converts + survives: {html}"
        );
    }

    #[test]
    fn markdown_math_in_fenced_and_inline_code_stays_literal_after_prepass() {
        // The raw pre-pass must still skip code (fenced + inline backtick spans).
        let fenced = markdown_to_html("```\n$$x$$\n$y$\n```");
        assert!(fenced.contains("$$x$$") && fenced.contains("$y$"), "fence kept: {fenced}");
        assert!(!fenced.contains("data-math"), "no math in code: {fenced}");
        let inline = markdown_to_html("use `$z$` literally");
        assert!(inline.contains("$z$") && !inline.contains("data-math"), "inline code kept: {inline}");
    }

    /// JP-356: the markdown a `set_prose` author writes for a soft-wrapped /
    /// loose list renders (pulldown-cmark) with a newline *inside* the item. The
    /// corroborating parser-side assertion that this collapses cleanly lives in
    /// `sync::prose_parse` (where `html_to_blocks` is reachable); this test pins
    /// the exact HTML pulldown emits, so the two can't silently drift.
    #[test]
    fn loose_list_markdown_bakes_interior_newline() {
        // Tight list, soft-wrapped continuation → newline inside the <li> text.
        assert!(markdown_to_html("- a\n  b\n").contains("a\nb"));
        // Loose list (blank line between items) → newline inside an explicit <p>.
        assert!(markdown_to_html("- a\n  b\n\n- c\n").contains("<p>a\nb</p>"));
    }

    // ───────────────────── JP-370: MCP per-document gate ─────────────────────

    /// Every advertised tool must have an explicit permission classification —
    /// and no doc-mutating tool may fall into the read/none buckets. This is the
    /// guard against a future tool silently shipping with no write-gate: add a
    /// tool to `descriptors()` without classifying it and (because the catch-all
    /// is Editor) it's gated as a write — this test pins the intended mapping so
    /// a *read* tool added to the write bucket (or vice-versa) is caught.
    #[test]
    fn every_tool_has_an_intended_permission_classification() {
        use crate::server::permissions::Permission;
        let reads = [
            "docushark_get_document",
            "docushark_get_page",
            "docushark_get_shape",
            "docushark_get_prose",
            "docushark_get_outline",
            "docushark_get_table",
            "docushark_list_references",
            "docushark_list_fields",
            "docushark_list_files",
            "docushark_get_file",
        ];
        let no_doc = [
            "docushark_list_documents",
            "docushark_create_document",
            "docushark_get_skills",
            "docushark_list_icons",
            "docushark_list_shapes",
            "docushark_get_storage",
            "docushark_resolve_doi",
        ];
        for d in descriptors() {
            let got = tool_required_permission(d.name);
            if reads.contains(&d.name) {
                assert_eq!(got, Some(Permission::Viewer), "{} should be a read", d.name);
            } else if no_doc.contains(&d.name) {
                assert_eq!(got, None, "{} targets no single doc", d.name);
            } else if d.name == "docushark_delete_document" {
                assert_eq!(got, Some(Permission::Owner), "delete is owner-only");
            } else {
                // Every other advertised tool mutates a document → Editor.
                assert_eq!(got, Some(Permission::Editor), "{} should require Editor", d.name);
            }
        }
    }

    /// Seed a doc owned by someone else (no shares) and confirm the gate denies a
    /// plain workspace member's read AND write via `dispatch`, then a `view`
    /// share lets the read through.
    #[tokio::test]
    async fn jwt_caller_is_gated_on_a_private_doc() {
        let dir = tempfile::tempdir().unwrap().keep();
        let f = seed(&dir);
        let ws = WorkspaceId::single_tenant();
        // An owned, unshared doc (distinct from the fixture's owner-less doc1).
        f.relay
            .save_document(
                &ws,
                json!({
                    "id": "owned1", "name": "Owner's doc", "ownerId": "owner-1",
                    "version": 1, "createdAt": 1u64, "modifiedAt": 1u64,
                    "activePageId": "p1", "pageOrder": ["p1"],
                    "pages": { "p1": { "id": "p1", "name": "P", "shapes": {}, "shapeOrder": [] } },
                }),
            )
            .unwrap();

        let member = f.ctx_as("member-2", crate::auth::WorkspaceRole::Member, true);
        let args = json!({ "docId": "owned1" });

        assert!(
            dispatch(&member, "docushark_get_document", &args).is_err(),
            "unshared member must be denied read"
        );
        assert!(
            dispatch(&member, "docushark_rename_document", &json!({ "docId": "owned1", "name": "x" }))
                .is_err(),
            "unshared member must be denied write"
        );

        // Owner-role caller (workspace owner/admin) is allowed by the role short-circuit.
        let owner = f.ctx_as("someone", crate::auth::WorkspaceRole::Owner, true);
        assert!(dispatch(&owner, "docushark_get_document", &args).is_ok());

        // Grant member-2 a view share → read now allowed, write still denied.
        f.relay
            .update_document_shares(
                &ws,
                &DocId::from_http_path("owned1".into()).unwrap(),
                &[crate::server::protocol::ShareEntry {
                    user_id: "member-2".into(),
                    user_name: "Member".into(),
                    permission: "view".into(),
                }],
            )
            .unwrap();
        assert!(dispatch(&member, "docushark_get_document", &args).is_ok(), "view share allows read");
        assert!(
            dispatch(&member, "docushark_rename_document", &json!({ "docId": "owned1", "name": "x" }))
                .is_err(),
            "a viewer still can't write"
        );
    }

    /// The static loopback token (no user identity) bypasses the gate even with
    /// enforcement on — preserving the desktop / self-host flow.
    #[tokio::test]
    async fn static_token_bypasses_the_gate() {
        let dir = tempfile::tempdir().unwrap().keep();
        let f = seed(&dir);
        f.relay
            .save_document(
                &WorkspaceId::single_tenant(),
                json!({
                    "id": "owned1", "name": "Owner's doc", "ownerId": "owner-1",
                    "version": 1, "createdAt": 1u64, "modifiedAt": 1u64,
                    "activePageId": "p1", "pageOrder": ["p1"],
                    "pages": { "p1": { "id": "p1", "name": "P", "shapes": {}, "shapeOrder": [] } },
                }),
            )
            .unwrap();
        // ctx() has user_id = None (static token) — enforcement is irrelevant.
        let mut ctx = f.ctx(false);
        ctx.enforce_private_docs = true;
        assert!(
            dispatch(&ctx, "docushark_get_document", &json!({ "docId": "owned1" })).is_ok(),
            "static loopback token must bypass the per-doc gate"
        );
    }

    /// With enforcement off the gate still asks the resolver, as REST and the
    /// WebSocket do. The off switch grants every member Editor; the workspace
    /// Viewer role still caps that at read, and deleting still takes an owner.
    /// Every gated tool is checked, so no single tool can skip the resolver.
    #[tokio::test]
    async fn enforcement_off_still_caps_viewers_and_keeps_delete_with_owners() {
        use crate::auth::WorkspaceRole;
        use crate::server::permissions::Permission;

        let dir = tempfile::tempdir().unwrap().keep();
        let f = seed(&dir);
        let ws = WorkspaceId::single_tenant();
        f.relay
            .save_document(
                &ws,
                json!({
                    "id": "owned1", "name": "Owner's doc", "ownerId": "owner-1",
                    "version": 1, "createdAt": 1u64, "modifiedAt": 1u64,
                    "activePageId": "p1", "pageOrder": ["p1"],
                    "pages": { "p1": { "id": "p1", "name": "P", "shapes": {}, "shapeOrder": [] } },
                }),
            )
            .unwrap();
        let owned = DocId::from_http_path("owned1".into()).unwrap();
        let target = json!({ "docId": "owned1" });
        let viewer = f.ctx_as("viewer-1", WorkspaceRole::Viewer, false);
        let member = f.ctx_as("member-2", WorkspaceRole::Member, false);
        let owner = f.ctx_as("owner-1", WorkspaceRole::Member, false);

        // The gate runs before a tool reads its other arguments, so the bare
        // `docId` reaches it for every tool.
        for d in descriptors() {
            let Some(required) = tool_required_permission(d.name) else { continue };
            let outcome = dispatch(&viewer, d.name, &target);
            let refused_with = |code: &str| outcome.as_ref().is_err_and(|e| e.starts_with(code));
            match required {
                Permission::Viewer => assert!(
                    !refused_with("ERR_VIEW_FORBIDDEN"),
                    "{}: a Viewer may read with enforcement off: {:?}",
                    d.name,
                    outcome.err()
                ),
                Permission::Editor => assert!(
                    refused_with("ERR_EDIT_FORBIDDEN"),
                    "{}: a Viewer must not write with enforcement off, got {:?}",
                    d.name,
                    outcome.map(|o| o.result)
                ),
                Permission::Owner => assert!(
                    refused_with("ERR_DELETE_FORBIDDEN"),
                    "{}: a Viewer must not delete, got {:?}",
                    d.name,
                    outcome.map(|o| o.result)
                ),
                Permission::None => unreachable!("no tool requires None"),
            }
        }
        // `add_file`'s upload preflight checks before it stores a byte.
        let preflight = validate_add_file_target(&viewer, &owned, "p1");
        assert!(
            preflight.as_ref().is_err_and(|e| e.starts_with("ERR_EDIT_FORBIDDEN")),
            "the add_file preflight must refuse a Viewer, got {preflight:?}"
        );
        assert!(validate_add_file_target(&member, &owned, "p1").is_ok());

        // A member who doesn't own the document may write it, not delete it.
        assert!(
            dispatch(&member, "docushark_rename_document", &json!({ "docId": "owned1", "name": "x" }))
                .is_ok(),
            "enforcement off lets any member write"
        );
        let refused = dispatch(&member, "docushark_delete_document", &target);
        assert!(
            refused.as_ref().is_err_and(|e| e.starts_with("ERR_DELETE_FORBIDDEN")),
            "a member must not delete another member's document, got {:?}",
            refused.map(|o| o.result)
        );
        assert!(f.relay.get_metadata(&ws, &owned).is_some(), "the refused delete left it");
        assert!(dispatch(&owner, "docushark_delete_document", &target).is_ok(), "its owner may");
        assert!(f.relay.get_metadata(&ws, &owned).is_none());
    }

    /// A name no descriptor carries is an unknown tool, whoever calls it: the
    /// answer doesn't depend on the caller's access to the document it names.
    #[tokio::test]
    async fn an_unknown_tool_is_unknown_to_every_caller() {
        use crate::auth::WorkspaceRole;

        let dir = tempfile::tempdir().unwrap().keep();
        let f = seed(&dir);
        f.relay
            .save_document(
                &WorkspaceId::single_tenant(),
                json!({
                    "id": "owned1", "name": "Owner's doc", "ownerId": "owner-1",
                    "version": 1, "createdAt": 1u64, "modifiedAt": 1u64,
                    "activePageId": "p1", "pageOrder": ["p1"],
                    "pages": { "p1": { "id": "p1", "name": "P", "shapes": {}, "shapeOrder": [] } },
                }),
            )
            .unwrap();
        assert!(tool_hints("docushark_not_a_tool").is_none());
        for (caller, role, enforce) in [
            ("viewer-1", WorkspaceRole::Viewer, false),
            ("member-2", WorkspaceRole::Member, false),
            ("viewer-1", WorkspaceRole::Viewer, true),
            ("member-2", WorkspaceRole::Member, true),
            ("owner-1", WorkspaceRole::Member, true),
        ] {
            let ctx = f.ctx_as(caller, role, enforce);
            let err = dispatch(&ctx, "docushark_not_a_tool", &json!({ "docId": "owned1" })).err();
            assert!(
                err.as_deref().is_some_and(|e| e.starts_with("ERR_UNKNOWN_TOOL")),
                "{caller} ({role:?}, enforce={enforce}) got {err:?}"
            );
        }
    }

    // ---- JP-430: MCP-accessible files (read) ----

    fn sha256_hex(data: &[u8]) -> String {
        use sha2::{Digest, Sha256};
        hex::encode(Sha256::digest(data))
    }

    /// A doc carrying one canvas FileShape (`canvas_hash`) and one prose page
    /// embedding `prose_hash` as an image — the two reference grammars.
    fn make_file_doc(doc_id: &str, canvas_hash: &str, prose_hash: &str) -> Value {
        let mut doc = make_doc(doc_id, "p1", "File Doc");
        doc["pages"]["p1"]["shapes"]["f1"] = json!({
            "id": "f1",
            "type": "file",
            "x": 10.0, "y": 20.0, "width": 200.0, "height": 160.0,
            "rotation": 0.0, "opacity": 1.0, "locked": false, "visible": true,
            "fill": "#f8fafc", "stroke": "#cbd5e1", "strokeWidth": 1,
            "blobRef": canvas_hash,
            "fileName": "spec.pdf",
            "mimeType": "application/pdf",
            "fileSize": 12,
            "fileCategory": "pdf",
        });
        doc["pages"]["p1"]["shapeOrder"] = json!(["f1"]);
        doc["richTextPages"] = json!({
            "pages": {
                "rp1": {
                    "id": "rp1",
                    "name": "Prose 1",
                    "content": format!("<p>see <img src=\"blob://{prose_hash}\"></p>"),
                }
            },
            "pageOrder": ["rp1"],
            "activePageId": "rp1",
        });
        doc
    }

    #[test]
    fn file_shape_serializes_with_metadata_not_unmapped() {
        let dsl = shape_to_dsl_or_generic(&json!({
            "id": "f1", "type": "file", "x": 1.0, "y": 2.0,
            "width": 200.0, "height": 160.0,
            "blobRef": "ab".repeat(32), "fileName": "notes.txt",
            "mimeType": "text/plain", "fileSize": 42, "fileCategory": "text",
        }));
        assert_eq!(dsl["kind"], "file");
        assert_eq!(dsl["fileName"], "notes.txt");
        assert_eq!(dsl["mimeType"], "text/plain");
        assert_eq!(dsl["fileSize"], 42);
        assert_eq!(dsl["blobRef"], "ab".repeat(32));
        assert!(dsl.get("_unmapped").is_none(), "file shapes are mapped now");
    }

    #[test]
    fn list_files_reports_canvas_and_prose_files() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();

        let bytes = b"hello file!!";
        let canvas_hash = sha256_hex(bytes);
        f.blob_store
            .save_blob(&ws, &canvas_hash, bytes, "application/pdf", "tester")
            .unwrap();
        // The prose image's bytes are deliberately NOT in the store.
        let prose_hash = sha256_hex(b"missing image bytes");
        f.relay
            .save_document(&ws, make_file_doc("fdoc", &canvas_hash, &prose_hash))
            .unwrap();

        let out = dispatch(&f.ctx(false), "docushark_list_files", &json!({"docId": "fdoc"})).unwrap();
        let files = out.result["files"].as_array().unwrap();
        assert_eq!(files.len(), 2);

        let canvas = files.iter().find(|e| e["source"] == "canvas").unwrap();
        assert_eq!(canvas["blobRef"], json!(canvas_hash));
        assert_eq!(canvas["fileName"], "spec.pdf");
        assert_eq!(canvas["shapeId"], "f1");
        assert_eq!(canvas["inStore"], true);

        let prose = files.iter().find(|e| e["source"] == "prose").unwrap();
        assert_eq!(prose["blobRef"], json!(prose_hash));
        assert_eq!(prose["pageId"], "rp1");
        assert_eq!(prose["inStore"], false, "bytes never uploaded to this relay");
    }

    #[test]
    fn get_file_inlines_small_files_on_filesystem_backend() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();

        let bytes = b"hello file!!";
        let hash = sha256_hex(bytes);
        f.blob_store.save_blob(&ws, &hash, bytes, "application/pdf", "tester").unwrap();
        f.relay
            .save_document(&ws, make_file_doc("fdoc", &hash, &sha256_hex(b"other")))
            .unwrap();

        let out = dispatch(
            &f.ctx(false),
            "docushark_get_file",
            &json!({"docId": "fdoc", "blobRef": hash}),
        )
        .unwrap();
        assert_eq!(out.result["transport"], "inline");
        assert_eq!(out.result["mimeType"], "application/pdf");
        assert_eq!(out.result["sizeBytes"], bytes.len());
        // RFC 4648 of b"hello file!!"
        assert_eq!(out.result["base64"], "aGVsbG8gZmlsZSEh");
    }

    #[test]
    fn get_file_refuses_unreferenced_blob_and_bad_hash() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();

        // A real stored blob that "doc1" (the plain seed doc) never references:
        // fetch-by-hash must stay scoped to the named document.
        let bytes = b"unreferenced";
        let hash = sha256_hex(bytes);
        f.blob_store.save_blob(&ws, &hash, bytes, "text/plain", "tester").unwrap();

        let err = dispatch(
            &f.ctx(false),
            "docushark_get_file",
            &json!({"docId": "doc1", "blobRef": hash}),
        )
        .unwrap_err();
        assert!(err.starts_with("ERR_FILE_NOT_FOUND"), "got: {err}");

        let err = dispatch(
            &f.ctx(false),
            "docushark_get_file",
            &json!({"docId": "doc1", "blobRef": "not-a-hash"}),
        )
        .unwrap_err();
        assert!(err.starts_with("ERR_BAD_BLOB_REF"), "got: {err}");
    }

    #[test]
    fn get_file_caps_inline_size() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();

        let big = vec![0x5au8; (MAX_INLINE_FILE_BYTES + 1) as usize];
        let hash = sha256_hex(&big);
        f.blob_store
            .save_blob(&ws, &hash, &big, "application/octet-stream", "tester")
            .unwrap();
        f.relay
            .save_document(&ws, make_file_doc("fdoc", &hash, &sha256_hex(b"other")))
            .unwrap();

        let err = dispatch(
            &f.ctx(false),
            "docushark_get_file",
            &json!({"docId": "fdoc", "blobRef": hash}),
        )
        .unwrap_err();
        assert!(err.starts_with("ERR_FILE_TOO_LARGE_FOR_INLINE"), "got: {err}");
    }

    #[test]
    fn base64_encode_matches_rfc4648_vectors() {
        assert_eq!(base64_encode(b""), "");
        assert_eq!(base64_encode(b"f"), "Zg==");
        assert_eq!(base64_encode(b"fo"), "Zm8=");
        assert_eq!(base64_encode(b"foo"), "Zm9v");
        assert_eq!(base64_encode(b"foob"), "Zm9vYg==");
        assert_eq!(base64_encode(b"fooba"), "Zm9vYmE=");
        assert_eq!(base64_encode(b"foobar"), "Zm9vYmFy");
    }

    // ---- JP-430 E3: add_file / get_storage ----

    #[test]
    fn base64_decode_matches_rfc4648_vectors_and_rejects_garbage() {
        assert_eq!(base64_decode("").unwrap(), b"");
        assert_eq!(base64_decode("Zg==").unwrap(), b"f");
        assert_eq!(base64_decode("Zm8=").unwrap(), b"fo");
        assert_eq!(base64_decode("Zm9v").unwrap(), b"foo");
        assert_eq!(base64_decode("Zm9vYg==").unwrap(), b"foob");
        assert_eq!(base64_decode("Zm9vYmE=").unwrap(), b"fooba");
        assert_eq!(base64_decode("Zm9vYmFy").unwrap(), b"foobar");
        // Round-trip against the encoder over binary data.
        let all: Vec<u8> = (0u8..=255).collect();
        assert_eq!(base64_decode(&base64_encode(&all)).unwrap(), all);

        // Strictness: padding-less, whitespace, the URL-safe alphabet, and
        // misplaced padding are all refused.
        assert!(base64_decode("Zg").is_err(), "missing padding");
        assert!(base64_decode("Zm9v\n").is_err(), "trailing newline");
        assert!(base64_decode("Zm 9v").is_err(), "inner whitespace");
        assert!(base64_decode("-_9v").is_err(), "url-safe alphabet");
        assert!(base64_decode("Z===").is_err(), "over-padded");
        assert!(base64_decode("=Zg=").is_err(), "leading pad");
        assert!(base64_decode("Zg==Zg==").is_err(), "pad mid-stream");
    }

    #[test]
    fn detect_file_category_matches_ts_twin() {
        // Keep in sync with src/utils/fileUtils.ts `detectFileCategory`.
        assert_eq!(detect_file_category("application/pdf", "x"), "pdf");
        assert_eq!(detect_file_category("", "report.PDF"), "pdf");
        // Ordering pin: csv is a spreadsheet even though text/* would match.
        assert_eq!(detect_file_category("text/csv", "data.csv"), "spreadsheet");
        assert_eq!(detect_file_category("", "sheet.xlsx"), "spreadsheet");
        assert_eq!(detect_file_category("image/png", ""), "image");
        assert_eq!(detect_file_category("", "photo.jpeg"), "image");
        assert_eq!(detect_file_category("text/plain", ""), "text");
        assert_eq!(detect_file_category("application/json", ""), "text");
        assert_eq!(detect_file_category("", "main.rs"), "text");
        assert_eq!(detect_file_category("application/zip", "a.zip"), "generic");
        assert_eq!(detect_file_category("", "no-extension"), "generic");
    }

    #[test]
    fn mime_from_file_name_matches_ts_twin() {
        // Keep in sync with src/utils/fileUtils.ts `getMimeType`.
        assert_eq!(mime_from_file_name("report.pdf"), "application/pdf");
        assert_eq!(mime_from_file_name("DATA.CSV"), "text/csv");
        assert_eq!(mime_from_file_name("logo.svg"), "image/svg+xml");
        assert_eq!(mime_from_file_name("notes.md"), "text/markdown");
        assert_eq!(mime_from_file_name("no-extension"), "application/octet-stream");
        assert_eq!(mime_from_file_name("weird.xyz"), "application/octet-stream");
    }

    /// Attach-only `add_file` (cold path): the shape lands field-for-field like
    /// an editor upload, the doc's `blobReferences` array is rewritten
    /// content-derived (mutate_with_retry parity), the runtime refcount is
    /// registered — and with grace forced to 0, the blob still survives a
    /// destructive sweep because it is *referenced*, not because of grace.
    #[test]
    fn add_file_attach_only_builds_editor_parity_shape_and_registers_ref() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        f.blob_store.set_gc_grace_secs(0);

        let bytes = b"attached bytes";
        let hash = sha256_hex(bytes);
        f.blob_store.save_blob(&ws, &hash, bytes, "text/plain", "tester").unwrap();

        let out = dispatch(
            &f.ctx(false),
            "docushark_add_file",
            &json!({
                "docId": "doc1", "pageId": "p1",
                "fileName": "notes.txt", "blobRef": hash,
                "x": 40.0, "y": -10.0,
            }),
        )
        .unwrap();
        assert_eq!(out.result["blobRef"], json!(hash));
        assert_eq!(out.result["mimeType"], "text/plain");
        assert_eq!(out.result["fileCategory"], "text");
        assert_eq!(out.result["sizeBytes"], bytes.len());
        let shape_id = out.result["shapeId"].as_str().unwrap().to_string();
        assert!(out.changed_doc_id.is_some(), "cold write nudges a reload");

        let doc = f
            .relay
            .get_document(&ws, &DocId::from_http_path("doc1".into()).unwrap())
            .unwrap();
        let shape = &doc["pages"]["p1"]["shapes"][&shape_id];
        // Editor parity (FileImportService.ts + DEFAULT_FILE_SHAPE).
        assert_eq!(shape["type"], "file");
        assert_eq!(shape["x"], 40.0);
        assert_eq!(shape["y"], -10.0);
        assert_eq!(shape["width"], 200.0);
        assert_eq!(shape["height"], 160.0);
        assert_eq!(shape["fill"], "#f8fafc");
        assert_eq!(shape["stroke"], "#cbd5e1");
        assert_eq!(shape["labelColor"], "#475569");
        assert_eq!(shape["fileName"], "notes.txt");
        assert_eq!(shape["provenance"]["source"], "mcp");
        assert!(shape.get("label").is_none(), "no label unless the caller set one");
        assert_eq!(
            doc["pages"]["p1"]["shapeOrder"].as_array().unwrap().iter().filter(|v| *v == &json!(shape_id)).count(),
            1,
            "shapeOrder carries the id exactly once (JP-330)"
        );

        // The GC-trap fix, both layers: the persisted array (what a restart
        // seeds from) and the live refcount.
        let refs: Vec<&str> = doc["blobReferences"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|v| v.as_str())
            .collect();
        assert_eq!(refs, vec![hash.as_str()], "content-derived blobReferences array");
        assert_eq!(f.blob_store.docs_referencing(&ws, &hash), vec!["doc1"]);

        // Grace is 0 — survival below is purely the reference registration.
        assert_eq!(f.blob_store.sweep_unreferenced(), 0);
        assert!(f.blob_store.exists(&ws, &hash), "referenced blob survives the sweep");
    }

    #[test]
    fn add_file_refuses_missing_source_bad_hash_and_unstored_blob() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());

        // No source at all (a bare dispatch call — the transport preflight
        // enforces exactly-one; dispatch still refuses zero).
        let err = dispatch(
            &f.ctx(false),
            "docushark_add_file",
            &json!({"docId": "doc1", "pageId": "p1", "fileName": "a.txt"}),
        )
        .unwrap_err();
        assert!(err.starts_with("ERR_BAD_SOURCE"), "got: {err}");

        let err = dispatch(
            &f.ctx(false),
            "docushark_add_file",
            &json!({"docId": "doc1", "pageId": "p1", "fileName": "a.txt", "blobRef": "nope"}),
        )
        .unwrap_err();
        assert!(err.starts_with("ERR_BAD_BLOB_REF"), "got: {err}");

        // Valid hash format, but nothing stored under it in this workspace —
        // opaque wording, no cross-tenant hash oracle.
        let err = dispatch(
            &f.ctx(false),
            "docushark_add_file",
            &json!({
                "docId": "doc1", "pageId": "p1", "fileName": "a.txt",
                "blobRef": sha256_hex(b"never stored"),
            }),
        )
        .unwrap_err();
        assert!(err.starts_with("ERR_FILE_NOT_FOUND"), "got: {err}");
    }

    /// Live path: a resident doc takes the FileShape into the Y.Doc (broadcast,
    /// no JSON rewrite) — and the additive `add_doc_ref` covers the blob until
    /// the next flatten recomputes the full set.
    #[test]
    fn add_file_live_path_broadcasts_and_registers_ref() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        f.blob_store.set_gc_grace_secs(0);

        let bytes = b"live attach";
        let hash = sha256_hex(bytes);
        f.blob_store.save_blob(&ws, &hash, bytes, "image/png", "tester").unwrap();

        let handle = f.make_resident("doc1");
        let out = dispatch(
            &f.ctx(true),
            "docushark_add_file",
            &json!({"docId": "doc1", "pageId": "p1", "fileName": "shot.png", "blobRef": hash}),
        )
        .unwrap();
        assert!(out.changed_doc_id.is_none(), "live path broadcasts instead of reloading");
        assert_eq!(f.broadcasts().len(), 1, "one framed CRDT delta");

        let shape_id = out.result["shapeId"].as_str().unwrap();
        assert!(handle.get_shape_json("p1", shape_id).is_some(), "shape is in the live Y.Doc");
        // The JSON body lags (flatten owns it) …
        let doc = f
            .relay
            .get_document(&ws, &DocId::from_http_path("doc1".into()).unwrap())
            .unwrap();
        assert!(doc["pages"]["p1"]["shapes"].get(shape_id).is_none());
        // … so the additive registration is what shields the blob.
        assert_eq!(f.blob_store.docs_referencing(&ws, &hash), vec!["doc1"]);
        assert_eq!(f.blob_store.sweep_unreferenced(), 0);
        assert!(f.blob_store.exists(&ws, &hash));
    }

    /// Deleting a FileShape via a cold MCP write drops the hash from BOTH the
    /// persisted `blobReferences` array (content-derived, not a union — the
    /// leak the review caught) and the runtime refcount.
    #[test]
    fn delete_file_shape_releases_its_ref_via_write_parity() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        f.blob_store.set_gc_grace_secs(0);

        let bytes = b"doomed attachment";
        let canvas_hash = sha256_hex(bytes);
        let prose_hash = sha256_hex(b"prose image stays");
        f.blob_store.save_blob(&ws, &canvas_hash, bytes, "application/pdf", "t").unwrap();
        f.relay.save_document(&ws, make_file_doc("fdoc", &canvas_hash, &prose_hash)).unwrap();

        dispatch(
            &f.ctx(false),
            "docushark_delete_shape",
            &json!({"docId": "fdoc", "pageId": "p1", "id": "f1"}),
        )
        .unwrap();

        let doc = f
            .relay
            .get_document(&ws, &DocId::from_http_path("fdoc".into()).unwrap())
            .unwrap();
        let refs: Vec<&str> = doc["blobReferences"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|v| v.as_str())
            .collect();
        assert!(!refs.contains(&canvas_hash.as_str()), "deleted shape's ref must LEAVE the array");
        assert!(refs.contains(&prose_hash.as_str()), "the prose image ref stays");
        assert!(
            f.blob_store.docs_referencing(&ws, &canvas_hash).is_empty(),
            "runtime refcount dropped with the shape"
        );
    }

    /// The blob index only knows the (often generic) upload-time mime; when it
    /// says octet-stream, `get_file` reports the referencing FileShape's type.
    #[test]
    fn get_file_prefers_file_shape_mime_when_index_is_generic() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();

        let bytes = b"hello file!!";
        let hash = sha256_hex(bytes);
        f.blob_store
            .save_blob(&ws, &hash, bytes, "application/octet-stream", "tester")
            .unwrap();
        // make_file_doc's f1 carries mimeType application/pdf for this hash.
        f.relay
            .save_document(&ws, make_file_doc("fdoc", &hash, &sha256_hex(b"other")))
            .unwrap();

        let out = dispatch(
            &f.ctx(false),
            "docushark_get_file",
            &json!({"docId": "fdoc", "blobRef": hash}),
        )
        .unwrap();
        assert_eq!(out.result["mimeType"], "application/pdf");
    }

    #[test]
    fn get_storage_reports_usage_quota_and_backend() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();

        let bytes = b"metered bytes";
        f.blob_store
            .save_blob(&ws, &sha256_hex(bytes), bytes, "text/plain", "t")
            .unwrap();

        let out = dispatch(&f.ctx(false), "docushark_get_storage", &json!({})).unwrap();
        // JP-443: usedBytes is the doc+blob sum; the halves ride alongside.
        let doc_bytes = f.relay.workspace_doc_bytes(&ws);
        assert!(doc_bytes > 0, "the seeded doc must have a recorded size");
        assert_eq!(out.result["blobBytes"], bytes.len());
        assert_eq!(out.result["docBytes"], doc_bytes);
        assert_eq!(out.result["usedBytes"], doc_bytes + bytes.len() as u64);
        assert_eq!(out.result["quotaBytes"], Value::Null, "fixture ctx = unlimited");
        assert_eq!(out.result["maxBlobBytes"], crate::config::DEFAULT_MAX_BLOB_BYTES);
        assert_eq!(out.result["maxDocBytes"], Value::Null, "fixture ctx = no ceiling");
        assert_eq!(out.result["backend"], "filesystem");
    }

    // ---- JP-443: MCP document writes share the storage gate ----

    #[test]
    fn mcp_doc_writes_refuse_over_quota_and_over_doc_cap() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());

        // The seeded doc1 already exceeds a 1-byte quota → any growing write
        // and any create is refused with the stable ERR_STORAGE_QUOTA string.
        let mut ctx = f.ctx(false);
        ctx.quota_bytes = Some(1);
        let err = dispatch(
            &ctx,
            "docushark_add_prose_page",
            &json!({"docId": "doc1", "content": "# Growth\n\nmore text"}),
        )
        .unwrap_err();
        assert!(err.starts_with("ERR_STORAGE_QUOTA"), "{err}");
        let err =
            dispatch(&ctx, "docushark_create_document", &json!({"name": "Over"})).unwrap_err();
        assert!(err.starts_with("ERR_STORAGE_QUOTA"), "{err}");

        // Per-document ceiling: a write that would leave the doc bigger than
        // max_doc_bytes is refused with ERR_DOC_TOO_LARGE.
        let mut ctx = f.ctx(false);
        ctx.max_doc_bytes = Some(64);
        let err = dispatch(
            &ctx,
            "docushark_add_prose_page",
            &json!({"docId": "doc1", "content": "big"}),
        )
        .unwrap_err();
        assert!(err.starts_with("ERR_DOC_TOO_LARGE"), "{err}");

        // With sane limits the same write lands.
        let mut ctx = f.ctx(false);
        ctx.quota_bytes = Some(10 * 1024 * 1024);
        ctx.max_doc_bytes = Some(1024 * 1024);
        dispatch(
            &ctx,
            "docushark_add_prose_page",
            &json!({"docId": "doc1", "content": "fits"}),
        )
        .unwrap();
    }

    /// JP-513: page revisions, the whole-page write precondition, and
    /// id-addressed outline verbs.
    mod stale_writes {
        use super::*;

        fn call(f: &Fixture, tool: &str, args: Value) -> Value {
            dispatch(&f.ctx(true), tool, &args)
                .unwrap_or_else(|e| panic!("{tool} failed: {e}"))
                .result
        }

        fn call_err(f: &Fixture, tool: &str, args: Value) -> String {
            dispatch(&f.ctx(true), tool, &args).expect_err(tool)
        }

        /// A prose page seeded from HTML; returns its id.
        fn page_with(f: &Fixture, html: &str) -> String {
            let out = call(
                f,
                "docushark_add_prose_page",
                json!({"docId": "doc1", "content": html, "format": "html"}),
            );
            out["id"].as_str().unwrap().to_string()
        }

        /// `(content, revision)` as get_prose reports them.
        fn read(f: &Fixture, page: &str) -> (String, String) {
            let out = call(f, "docushark_get_prose", json!({"docId": "doc1", "pageId": page}));
            (
                out["page"]["content"].as_str().unwrap().to_string(),
                out["page"]["revision"].as_str().unwrap().to_string(),
            )
        }

        fn outline_ids(f: &Fixture, page: &str) -> Vec<(String, String)> {
            let out = call(f, "docushark_get_outline", json!({"docId": "doc1", "pageId": page}));
            out["outline"]
                .as_array()
                .unwrap()
                .iter()
                .map(|s| {
                    (
                        s["title"].as_str().unwrap().to_string(),
                        s["id"].as_str().unwrap_or_default().to_string(),
                    )
                })
                .collect()
        }

        fn id_of(outline: &[(String, String)], title: &str) -> String {
            outline.iter().find(|(t, _)| t == title).unwrap().1.clone()
        }

        /// A collaborator's edit to one block, as a connected editor's CRDT
        /// update would land it: straight into the live fragment.
        fn live_edit(handle: &DocHandle, page: &str, anchor: &str, html: &str) {
            handle
                .replace_prose_block(
                    page,
                    crate::sync::TargetSpec::new(None, Some(anchor)),
                    None,
                    html,
                    None,
                )
                .unwrap();
        }

        const PAGE: &str = "<h1>Doc</h1><p>One.</p><p>Two.</p><p>Three: HUMAN</p>";

        #[test]
        fn revision_is_stable_and_changes_with_any_content_change() {
            let a = crate::sync::prose_revision("<p>a</p>");
            assert_eq!(a, crate::sync::prose_revision("<p>a</p>"));
            assert_ne!(a, crate::sync::prose_revision("<p>b</p>"));
            assert_ne!(a, crate::sync::prose_revision("<p>a</p><p></p>"));
            assert!(a.starts_with("rev-") && a.len() == 20, "{a}");
        }

        #[test]
        fn every_read_reports_the_same_revision_for_one_page_state() {
            let dir = TempDir::new().unwrap();
            let f = seed(&dir.path().to_path_buf());
            let page = page_with(
                &f,
                "<h1>T</h1><table><tr><th><p>H</p></th></tr><tr><td><p>x</p></td></tr></table>",
            );
            let (_, rev) = read(&f, &page);
            let outline = call(&f, "docushark_get_outline", json!({"docId": "doc1", "pageId": page}));
            let table = call(&f, "docushark_get_table", json!({"docId": "doc1", "pageId": page}));
            assert_eq!(outline["revision"], json!(rev));
            assert_eq!(table["revision"], json!(rev));

            // A whole-page write reports the revision the next read sees.
            let wrote = call(
                &f,
                "docushark_set_prose",
                json!({"docId": "doc1", "pageId": page, "content": "<p>new</p>", "format": "html"}),
            );
            assert_eq!(wrote["revision"], json!(read(&f, &page).1));
            assert_ne!(wrote["revision"], json!(rev));
        }

        #[test]
        fn a_no_op_round_trip_keeps_the_revision_cold_and_resident() {
            let dir = TempDir::new().unwrap();
            let f = seed(&dir.path().to_path_buf());
            let page = page_with(&f, PAGE);
            for resident in [false, true] {
                if resident {
                    f.make_resident("doc1");
                }
                let (content, rev) = read(&f, &page);
                let wrote = call(
                    &f,
                    "docushark_set_prose",
                    json!({
                        "docId": "doc1", "pageId": page, "content": content,
                        "format": "html", "expectedRevision": rev,
                    }),
                );
                assert_eq!(wrote["revision"], json!(rev), "resident={resident}");
                assert_eq!(read(&f, &page).1, rev, "resident={resident}");
            }
        }

        /// The defect JP-513 fixes, as found on 2026-09-16: an agent rewrote the
        /// whole page from a read taken before a person typed, and the typing
        /// was silently reverted.
        #[test]
        fn a_stale_whole_page_write_is_refused_and_the_concurrent_edit_survives_resident() {
            let dir = TempDir::new().unwrap();
            let f = seed(&dir.path().to_path_buf());
            let page = page_with(&f, PAGE);
            let handle = f.make_resident("doc1");

            let (stale, stale_rev) = read(&f, &page);
            live_edit(&handle, &page, "Three: HUMAN", "<p>Three: HUMAN typed</p>");

            let err = call_err(
                &f,
                "docushark_set_prose",
                json!({
                    "docId": "doc1", "pageId": page, "format": "html",
                    "content": stale.replace("One.", "One EDITED."),
                    "expectedRevision": stale_rev,
                }),
            );
            assert!(err.starts_with("ERR_STALE_WRITE"), "{err}");
            let (now, now_rev) = read(&f, &page);
            assert!(now.contains("HUMAN typed") && !now.contains("EDITED"), "{now}");
            assert!(!err.contains(&now_rev), "the refusal must not hand out the current revision");

            // Re-read, re-apply: both edits survive.
            let wrote = call(
                &f,
                "docushark_set_prose",
                json!({
                    "docId": "doc1", "pageId": page, "format": "html",
                    "content": now.replace("One.", "One EDITED."),
                    "expectedRevision": now_rev,
                }),
            );
            let (fin, fin_rev) = read(&f, &page);
            assert!(fin.contains("HUMAN typed") && fin.contains("One EDITED."), "{fin}");
            assert_eq!(wrote["revision"], json!(fin_rev));
        }

        #[test]
        fn a_stale_whole_page_write_is_refused_cold() {
            let dir = TempDir::new().unwrap();
            let f = seed(&dir.path().to_path_buf());
            let page = page_with(&f, PAGE);
            let (stale, stale_rev) = read(&f, &page);
            call(
                &f,
                "docushark_set_prose",
                json!({
                    "docId": "doc1", "pageId": page, "anchor": "Three: HUMAN",
                    "content": "<p>Three: other writer</p>", "format": "html",
                }),
            );
            let err = call_err(
                &f,
                "docushark_set_prose",
                json!({
                    "docId": "doc1", "pageId": page, "format": "html",
                    "content": stale.replace("One.", "One EDITED."),
                    "expectedRevision": stale_rev,
                }),
            );
            assert!(err.starts_with("ERR_STALE_WRITE"), "{err}");
            let (now, _) = read(&f, &page);
            assert!(now.contains("other writer") && !now.contains("EDITED"), "{now}");
        }

        #[test]
        fn without_expected_revision_a_whole_page_write_stays_unconditional() {
            let dir = TempDir::new().unwrap();
            let f = seed(&dir.path().to_path_buf());
            let page = page_with(&f, PAGE);
            let handle = f.make_resident("doc1");
            let (stale, _) = read(&f, &page);
            live_edit(&handle, &page, "Three: HUMAN", "<p>Three: HUMAN typed</p>");
            call(
                &f,
                "docushark_set_prose",
                json!({"docId": "doc1", "pageId": page, "format": "html", "content": stale}),
            );
            assert!(!read(&f, &page).0.contains("HUMAN typed"), "today's behaviour is kept");
        }

        #[test]
        fn expected_revision_is_refused_on_targeted_writes() {
            let dir = TempDir::new().unwrap();
            let f = seed(&dir.path().to_path_buf());
            let page = page_with(&f, PAGE);
            let (_, rev) = read(&f, &page);
            let err = call_err(
                &f,
                "docushark_set_prose",
                json!({
                    "docId": "doc1", "pageId": page, "anchor": "One.",
                    "content": "<p>1</p>", "format": "html", "expectedRevision": rev,
                }),
            );
            assert!(err.contains("whole-page writes only"), "{err}");
            assert!(read(&f, &page).0.contains("One."), "nothing written");
        }

        #[test]
        fn structural_writes_refuse_a_stale_expected_revision() {
            let dir = TempDir::new().unwrap();
            let f = seed(&dir.path().to_path_buf());
            let page = page_with(
                &f,
                "<h1>A</h1><p>a</p><h1>B</h1><table><tr><th><p>H</p></th></tr><tr><td><p>x</p></td></tr></table>",
            );
            let (_, stale_rev) = read(&f, &page);
            let a_id = id_of(&outline_ids(&f, &page), "A");
            call(
                &f,
                "docushark_set_prose",
                json!({"docId": "doc1", "pageId": page, "anchor": "a", "content": "<p>a changed</p>", "format": "html"}),
            );
            let before = read(&f, &page).0;
            for (tool, args) in [
                ("docushark_insert_section", json!({"level": 2, "title": "New"})),
                ("docushark_restructure_outline", json!({"op": "demote", "id": a_id})),
                ("docushark_edit_table", json!({"op": "addRow", "row": 0})),
            ] {
                let mut args = args;
                args["docId"] = json!("doc1");
                args["pageId"] = json!(page);
                args["expectedRevision"] = json!(stale_rev);
                let err = call_err(&f, tool, args);
                assert!(err.starts_with("ERR_STALE_WRITE"), "{tool}: {err}");
                assert_eq!(read(&f, &page).0, before, "{tool} must not write");
            }
        }

        /// Without a caller revision, a structural edit whose page changes
        /// between its own read and write re-reads and recomputes instead of
        /// overwriting the change (it used to write its stale result).
        #[test]
        fn a_structural_edit_reapplies_itself_when_the_page_changes_mid_edit() {
            for resident in [false, true] {
                let dir = TempDir::new().unwrap();
                let f = seed(&dir.path().to_path_buf());
                let page = page_with(&f, PAGE);
                let handle = resident.then(|| f.make_resident("doc1"));
                let doc_id = DocId::from_http_path("doc1".to_string()).unwrap();
                let ctx = f.ctx(true);
                let mut calls = 0;
                let (revision, ()) = modify_prose_page(&ctx, &doc_id, &page, None, |current| {
                    calls += 1;
                    if calls == 1 {
                        // A collaborator types after this call read the page.
                        match &handle {
                            Some(h) => live_edit(h, &page, "Three: HUMAN", "<p>Three: HUMAN typed</p>"),
                            None => {
                                dispatch(
                                    &ctx,
                                    "docushark_set_prose",
                                    &json!({
                                        "docId": "doc1", "pageId": page, "anchor": "Three: HUMAN",
                                        "content": "<p>Three: HUMAN typed</p>", "format": "html",
                                    }),
                                )
                                .unwrap();
                            }
                        }
                    }
                    Ok((current.replace("Two.", "Two EDITED."), ()))
                })
                .unwrap();
                assert_eq!(calls, 2, "resident={resident}: the edit must be recomputed once");
                let (content, rev) = read(&f, &page);
                assert!(
                    content.contains("HUMAN typed") && content.contains("Two EDITED."),
                    "resident={resident}: {content}"
                );
                assert_eq!(revision, rev, "resident={resident}");
            }
        }

        /// The defect behind F3 (found 2026-09-16): a heading inserted above the
        /// target shifted every index, and the index-addressed verbs acted on
        /// the wrong sections. By id they act on the intended ones.
        #[test]
        fn outline_verbs_by_id_hit_the_intended_heading_after_a_concurrent_insert() {
            let dir = TempDir::new().unwrap();
            let f = seed(&dir.path().to_path_buf());
            let page = page_with(
                &f,
                "<h1>Alpha</h1><p>a</p><h2>Alpha child</h2><p>ac</p><h1>Bravo</h1><p>b</p><h1>Charlie</h1><p>c</p>",
            );
            let ids = outline_ids(&f, &page);
            let (bravo, charlie, child, alpha) = (
                id_of(&ids, "Bravo"),
                id_of(&ids, "Charlie"),
                id_of(&ids, "Alpha child"),
                id_of(&ids, "Alpha"),
            );
            // Someone adds a heading at the top: every index shifts by one.
            call(
                &f,
                "docushark_insert_block",
                json!({"docId": "doc1", "pageId": page, "anchor": "Alpha", "side": "before",
                       "content": "<h1>Zero</h1>", "format": "html"}),
            );

            let demoted = call(
                &f,
                "docushark_restructure_outline",
                json!({"docId": "doc1", "pageId": page, "op": "demote", "id": bravo}),
            );
            assert_eq!(demoted["section"]["title"], json!("Bravo"));
            assert_eq!(demoted["section"]["level"], json!(2));

            let moved = call(
                &f,
                "docushark_restructure_outline",
                json!({"docId": "doc1", "pageId": page, "op": "move", "id": charlie, "toId": bravo}),
            );
            assert_eq!(moved["section"]["title"], json!("Charlie"));
            let titles: Vec<&str> = moved["outline"]
                .as_array()
                .unwrap()
                .iter()
                .map(|s| s["title"].as_str().unwrap())
                .collect();
            assert_eq!(titles, ["Zero", "Alpha", "Alpha child", "Charlie", "Bravo"]);

            let inserted = call(
                &f,
                "docushark_insert_section",
                json!({"docId": "doc1", "pageId": page, "level": 2, "title": "Notes", "afterId": child}),
            );
            assert_eq!(inserted["section"]["title"], json!("Notes"));
            assert_eq!(inserted["section"]["index"], json!(3));
            assert!(inserted["section"]["id"].as_str().unwrap().starts_with("blk-"));
            assert_eq!(inserted["revision"], json!(read(&f, &page).1));

            let mismatch = call_err(
                &f,
                "docushark_restructure_outline",
                json!({"docId": "doc1", "pageId": page, "op": "promote", "id": alpha, "index": 3}),
            );
            assert!(mismatch.starts_with("ERR_ID_INDEX_MISMATCH"), "{mismatch}");
            let missing = call_err(
                &f,
                "docushark_restructure_outline",
                json!({"docId": "doc1", "pageId": page, "op": "promote"}),
            );
            assert!(missing.starts_with("ERR_TARGET_MISSING"), "{missing}");

            call(&f, "docushark_delete_block", json!({"docId": "doc1", "pageId": page, "id": charlie}));
            let gone = call_err(
                &f,
                "docushark_restructure_outline",
                json!({"docId": "doc1", "pageId": page, "op": "promote", "id": charlie}),
            );
            assert!(gone.starts_with("ERR_ID_NOT_FOUND"), "{gone}");
        }

        /// The first live write into an empty page takes the deterministic-seed
        /// path; its reported revision must still be what the next read sees,
        /// and a precondition read from the empty page must hold.
        #[test]
        fn the_first_live_write_into_an_empty_page_reports_the_live_revision() {
            let dir = TempDir::new().unwrap();
            let f = seed(&dir.path().to_path_buf());
            // Added while closed, then opened: hydration leaves an empty page's
            // live fragment empty (adding it to an open document seeds it).
            let page = call(&f, "docushark_add_prose_page", json!({"docId": "doc1"}))["id"]
                .as_str()
                .unwrap()
                .to_string();
            let handle = f.make_resident("doc1");
            assert!(handle.prose_html(&page).is_none(), "fixture: the live fragment starts empty");
            let (_, empty_rev) = read(&f, &page);
            let wrote = call(
                &f,
                "docushark_set_prose",
                json!({
                    "docId": "doc1", "pageId": page, "content": "<p>first</p>",
                    "format": "html", "expectedRevision": empty_rev,
                }),
            );
            assert!(handle.prose_html(&page).is_some());
            assert_eq!(wrote["revision"], json!(read(&f, &page).1));
        }
    }

    /// JP-512: `get_page` filters, projection and summary.
    mod page_reads {
        use super::*;

        fn page(f: &Fixture, query: Value) -> Result<Value, String> {
            let mut args = json!({"docId": "doc1", "pageId": "p1"});
            for (k, v) in query.as_object().unwrap() {
                args[k] = v.clone();
            }
            dispatch(&f.ctx(true), "docushark_get_page", &args).map(|o| o.result)
        }

        fn ids(result: &Value) -> Vec<String> {
            result["shapes"]
                .as_array()
                .unwrap()
                .iter()
                .map(|s| s["id"].as_str().unwrap().to_string())
                .collect()
        }

        /// a (50..150, 75..125), b (550..650, 75..125), c (60..140, 360..440),
        /// t (240..360, 585..615); connectors ab ("writes") and bc.
        fn fixture(dir: &TempDir) -> Fixture {
            let f = seed(&dir.path().to_path_buf());
            dispatch(
                &f.ctx(true),
                "docushark_add_shapes",
                &json!({"docId": "doc1", "pageId": "p1", "shapes": [
                    {"id": "a", "kind": "rectangle", "text": "Alpha service", "x": 100, "y": 100, "w": 100, "h": 50},
                    {"id": "b", "kind": "rectangle", "text": "Bravo store", "x": 600, "y": 100, "w": 100, "h": 50},
                    {"id": "c", "kind": "ellipse", "text": "Charlie queue", "x": 100, "y": 400, "w": 80, "h": 80},
                    {"id": "t", "kind": "text", "text": "alpha note", "x": 300, "y": 600, "w": 120, "h": 30},
                    {"id": "ab", "kind": "connector", "startShapeId": "a", "endShapeId": "b", "text": "writes"},
                    {"id": "bc", "kind": "connector", "startShapeId": "b", "endShapeId": "c"}
                ]}),
            )
            .unwrap();
            f
        }

        #[test]
        fn each_filter_selects_exactly_the_matching_shapes() {
            let dir = TempDir::new().unwrap();
            let f = fixture(&dir);
            assert_eq!(ids(&page(&f, json!({})).unwrap()), ["a", "b", "c", "t", "ab", "bc"]);
            assert_eq!(ids(&page(&f, json!({"ids": ["bc", "b"]})).unwrap()), ["b", "bc"]);
            assert_eq!(ids(&page(&f, json!({"kinds": ["connector"]})).unwrap()), ["ab", "bc"]);
            assert_eq!(ids(&page(&f, json!({"text": "ALPHA"})).unwrap()), ["a", "t"]);
            let region = json!({"minX": 0, "minY": 0, "maxX": 200, "maxY": 200});
            assert_eq!(
                ids(&page(&f, json!({"region": region})).unwrap()),
                ["a", "ab"],
                "a connector joins the region through either end"
            );
            assert_eq!(
                ids(&page(&f, json!({"region": region, "kinds": ["rectangle"]})).unwrap()),
                ["a"],
                "filters combine"
            );
            // The same filtered read from the live document.
            f.make_resident("doc1");
            assert_eq!(ids(&page(&f, json!({"text": "alpha"})).unwrap()), ["a", "t"]);
        }

        #[test]
        fn fields_project_each_shape_and_unknown_fields_are_refused() {
            let dir = TempDir::new().unwrap();
            let f = fixture(&dir);
            let out = page(&f, json!({"fields": ["text"]})).unwrap();
            for shape in out["shapes"].as_array().unwrap() {
                let keys: Vec<&String> = shape.as_object().unwrap().keys().collect();
                let expected: &[&str] = if shape["id"] == "bc" { &["id"] } else { &["id", "text"] };
                assert_eq!(keys, expected, "{shape}");
            }
            let err = page(&f, json!({"fields": ["colour"]})).unwrap_err();
            assert!(err.starts_with("ERR_INVALID_ARGS: Unknown field 'colour'"), "{err}");
        }

        #[test]
        fn summary_counts_by_kind_and_bounds_the_matching_shapes() {
            let dir = TempDir::new().unwrap();
            let f = fixture(&dir);
            let all = page(&f, json!({"summary": true})).unwrap();
            assert!(all.get("shapes").is_none());
            assert_eq!(all["summary"]["count"], json!(6));
            assert_eq!(
                all["summary"]["byKind"],
                json!({"rectangle": 2, "ellipse": 1, "text": 1, "connector": 2})
            );
            assert_eq!(
                all["summary"]["bounds"],
                json!({"minX": 50.0, "minY": 75.0, "maxX": 650.0, "maxY": 615.0})
            );
            let alpha = page(&f, json!({"summary": true, "text": "alpha"})).unwrap();
            assert_eq!(alpha["summary"]["byKind"], json!({"rectangle": 1, "text": 1}));
            let none = page(&f, json!({"summary": true, "ids": ["nope"]})).unwrap();
            assert_eq!(none["summary"]["count"], json!(0));
            assert_eq!(none["summary"]["bounds"], Value::Null);
        }

        /// The finding behind JP-512: a 100-node generated diagram could not be
        /// read inline by an agent. Claude Code measures the structured result
        /// (the September probe failed at 61,569 characters, ~25k tokens), so a
        /// full read of a page this size sits at that limit whatever the text
        /// format; what must fit comfortably is the projected read. Pins the
        /// text compaction and the projection budget.
        #[test]
        fn a_large_generated_page_fits_the_read_budget() {
            let dir = TempDir::new().unwrap();
            let f = seed(&dir.path().to_path_buf());
            let nodes: Vec<Value> = (0..100)
                .map(|i| json!({"id": format!("n{i}"), "label": format!("svc-{}-{}", i / 10, i % 10)}))
                .collect();
            let mut edges = Vec::new();
            for i in 0..90 {
                edges.push(json!({"from": format!("n{i}"), "to": format!("n{}", i + 10)}));
                if i % 2 == 0 {
                    let to = if i % 10 < 9 { i + 11 } else { i + 9 };
                    edges.push(json!({"from": format!("n{i}"), "to": format!("n{to}")}));
                }
            }
            for k in 0..10 {
                let from = (k * 7) % 70;
                edges.push(json!({"from": format!("n{from}"), "to": format!("n{}", from + 30), "label": "async"}));
            }
            dispatch(
                &f.ctx(true),
                "docushark_generate_diagram",
                &json!({"docId": "doc1", "pageId": "p1", "nodes": nodes, "edges": edges, "layout": "layered"}),
            )
            .unwrap();

            let full = page(&f, json!({})).unwrap();
            let pretty = serde_json::to_string_pretty(&full).unwrap().len();
            let compact = serde_json::to_string(&full).unwrap().len();
            let projected = serde_json::to_string(
                &page(&f, json!({"fields": ["kind", "text", "x", "y"]})).unwrap(),
            )
            .unwrap()
            .len();
            let summary = serde_json::to_string(&page(&f, json!({"summary": true})).unwrap()).unwrap().len();
            eprintln!(
                "100 nodes, {} edges: pretty {pretty} B, compact {compact} B, projected {projected} B, summary {summary} B",
                edges.len()
            );
            assert!(compact * 10 <= pretty * 6, "compact {compact} B is not well under pretty {pretty} B");
            assert!(projected * 2 < compact, "projection {projected} B is not under half of {compact} B");
            assert!(projected <= 25_000, "projected read {projected} B over the 25 KB inline budget");
            assert!(summary < 300, "summary {summary} B");
        }
    }

    /// JP-514 acceptance: every construct the 2026-09-16 audit lost now
    /// survives a `set_prose` → `get_prose` round trip, on the cold (JSON) and
    /// the live (Y.Doc) write path, in both formats; what the editor has no
    /// equivalent for is reported in `fixes`.
    mod audited_constructs {
        use super::*;

        fn call(f: &Fixture, tool: &str, args: Value) -> Value {
            dispatch(&f.ctx(true), tool, &args)
                .unwrap_or_else(|e| panic!("{tool} failed: {e}"))
                .result
        }

        /// Write `content` as the whole page, then read it back.
        fn round_trip(f: &Fixture, page: &str, content: &str, format: &str) -> (String, Value) {
            let wrote = call(
                f,
                "docushark_set_prose",
                json!({"docId": "doc1", "pageId": page, "content": content, "format": format}),
            );
            let read = call(f, "docushark_get_prose", json!({"docId": "doc1", "pageId": page}));
            (read["page"]["content"].as_str().unwrap().to_string(), wrote["fixes"].clone())
        }

        #[test]
        fn every_audited_construct_round_trips_on_both_write_paths() {
            let html_cases: &[(&str, &[&str])] = &[
                ("<p><b>X</b></p>", &["<strong>X</strong>"]),
                ("<p><i>X</i></p>", &["<em>X</em>"]),
                ("<p><del>X</del></p>", &["<s>X</s>"]),
                ("<p><strike>X</strike></p>", &["<s>X</s>"]),
                (r#"<p><span style="font-weight: bold">X</span></p>"#, &["<strong>X</strong>"]),
                (r#"<p><span style="font-style: italic">X</span></p>"#, &["<em>X</em>"]),
                (r#"<p><span style="text-decoration: underline">X</span></p>"#, &["<u>X</u>"]),
                (r#"<p><span style="text-decoration: line-through">X</span></p>"#, &["<s>X</s>"]),
                (
                    r#"<ul><li><input type="checkbox" checked> done</li></ul>"#,
                    &[r#"data-type="taskItem" data-checked="true""#, "done"],
                ),
                ("<p><i>a <b>X</b></i></p>", &["<em>a </em>", "<strong>", "<em>X</em>"]),
            ];
            let markdown_cases: &[(&str, &[&str])] = &[
                ("~~X~~", &["<s>X</s>"]),
                ("- [x] done\n- [ ] next", &[r#"data-checked="true""#, r#"data-checked="false""#]),
                ("- [x] loose\n\n- [ ] list", &[r#"data-checked="true""#, r#"data-checked="false""#]),
            ];
            for resident in [false, true] {
                let dir = TempDir::new().unwrap();
                let f = seed(&dir.path().to_path_buf());
                let added = call(
                    &f,
                    "docushark_add_prose_page",
                    json!({"docId": "doc1", "content": "<p>seed</p>", "format": "html"}),
                );
                let page = added["id"].as_str().unwrap().to_string();
                if resident {
                    f.make_resident("doc1");
                }
                for (format, cases) in [("html", html_cases), ("markdown", markdown_cases)] {
                    for (content, wants) in cases {
                        let (stored, fixes) = round_trip(&f, &page, content, format);
                        for want in *wants {
                            assert!(
                                stored.contains(want),
                                "{format} {content:?} (resident {resident}): want {want:?} in {stored}"
                            );
                        }
                        assert!(fixes.is_null(), "{content:?} lost nothing, yet fixes = {fixes}");
                    }
                }

                // No editor equivalent: degrades safely, and is reported.
                let (stored, fixes) =
                    round_trip(&f, &page, "<p>a<kbd>Ctrl</kbd>b<x-empty></x-empty></p>", "html");
                assert!(stored.contains("aCtrlb"), "{stored}");
                let reported: Vec<(&str, &str)> = fixes
                    .as_array()
                    .unwrap_or_else(|| panic!("no fixes reported: {fixes}"))
                    .iter()
                    .map(|f| (f["action"].as_str().unwrap(), f["nodeType"].as_str().unwrap()))
                    .collect();
                assert_eq!(
                    reported,
                    vec![("unwrapped_element", "<kbd>"), ("removed_element", "<x-empty>")],
                    "resident {resident}"
                );
            }
        }
    }

    // ---- DSK-15: connectors seated and routed as the editor draws them ----

    fn stored_page_shapes(f: &Fixture) -> serde_json::Map<String, Value> {
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("doc1".to_string()).unwrap();
        let doc = f.relay.get_document(&ws, &doc_id).unwrap();
        doc["pages"]["p1"]["shapes"].as_object().unwrap().clone()
    }

    fn route_fixture() -> Value {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/route-fixtures/orthogonal.json");
        serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
    }

    fn fixture_shapes(case: &Value) -> Vec<Value> {
        case["rects"]
            .as_array()
            .unwrap()
            .iter()
            .enumerate()
            .map(|(i, r)| json!({"kind": "rectangle", "id": format!("r{i}"), "x": r["x"], "y": r["y"], "w": r["w"], "h": r["h"]}))
            .collect()
    }

    fn fixture_connect_args(case: &Value) -> Value {
        json!({
            "docId": "doc1", "pageId": "p1",
            "fromId": format!("r{}", case["from"]), "toId": format!("r{}", case["to"]),
            "fromAnchor": case["fromAnchor"], "toAnchor": case["toAnchor"], "routing": "orthogonal"
        })
    }

    fn points(v: &Value) -> Vec<(f64, f64)> {
        v.as_array()
            .unwrap()
            .iter()
            .map(|p| match p {
                Value::Array(xy) => (xy[0].as_f64().unwrap(), xy[1].as_f64().unwrap()),
                _ => (p["x"].as_f64().unwrap(), p["y"].as_f64().unwrap()),
            })
            .collect()
    }

    #[test]
    fn connect_orthogonal_stores_the_editors_route_for_every_fixture_case() {
        let fixture = route_fixture();
        assert_eq!(
            fixture["strokeWidth"].as_f64(),
            Some(crate::mcp::adapter::DEFAULT_STROKE_WIDTH),
            "the fixture's shapes carry the outline a new rectangle gets"
        );
        let cases = fixture["cases"].as_array().unwrap();
        assert!(cases.len() >= 30);
        for case in cases {
            let dir = TempDir::new().unwrap();
            let f = seed(&dir.path().to_path_buf());
            dispatch(&f.ctx(true), "docushark_add_shapes", &json!({"docId": "doc1", "pageId": "p1", "shapes": fixture_shapes(case)}))
                .unwrap();
            let out = dispatch(&f.ctx(true), "docushark_connect", &fixture_connect_args(case)).unwrap();
            assert_eq!(out.result["routing"], "orthogonal");
            let stored = &stored_page_shapes(&f)[out.result["id"].as_str().unwrap()];
            assert_eq!(stored["routingMode"], "orthogonal", "{}", case["name"]);
            assert_eq!(points(&stored["waypoints"]), points(&case["waypoints"]), "{}", case["name"]);
        }
    }

    #[test]
    fn connect_on_a_live_doc_routes_as_the_editor_does_and_reads_back_whole() {
        let fixture = route_fixture();
        let case = &fixture["cases"][0];
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let handle = f.make_resident("doc1");
        dispatch(&f.ctx(true), "docushark_add_shapes", &json!({"docId": "doc1", "pageId": "p1", "shapes": fixture_shapes(case)}))
            .unwrap();
        let out = dispatch(&f.ctx(true), "docushark_connect", &fixture_connect_args(case)).unwrap();
        let id = out.result["id"].as_str().unwrap();
        let stored = handle.get_shape_json("p1", id).unwrap();
        assert_eq!(points(&stored["waypoints"]), points(&case["waypoints"]), "stored in the live doc: {}", case["name"]);
        let read = dispatch(&f.ctx(true), "docushark_get_shape", &json!({"docId": "doc1", "pageId": "p1", "id": id})).unwrap();
        let shape = &read.result["shape"];
        assert_eq!(read.result["source"], "relay");
        let rounded: Vec<(f64, f64)> = points(&case["waypoints"]).into_iter().map(|(x, y)| (round2(x), round2(y))).collect();
        assert_eq!(points(&shape["waypoints"]), rounded, "{}", case["name"]);
        assert!(shape["x2"].is_number() && shape["y2"].is_number(), "a read gives the end point: {shape}");
    }

    #[test]
    fn connect_straight_stores_the_ends_on_the_shapes_it_joins() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        dispatch(&f.ctx(true), "docushark_add_shapes", &json!({"docId": "doc1", "pageId": "p1", "shapes": [
            {"kind": "rectangle", "id": "a", "x": 100, "y": 40, "w": 100, "h": 60},
            {"kind": "rectangle", "id": "b", "x": 400, "y": 40, "w": 100, "h": 60}]}))
        .unwrap();
        let centre = dispatch(&f.ctx(true), "docushark_connect", &json!({"docId": "doc1", "pageId": "p1", "fromId": "a", "toId": "b"}))
            .unwrap();
        assert_eq!(centre.result["routing"], "straight");
        let sides = dispatch(&f.ctx(true), "docushark_connect", &json!({"docId": "doc1", "pageId": "p1",
            "fromId": "a", "toId": "b", "fromAnchor": "right", "toAnchor": "left"}))
        .unwrap();
        let shapes = stored_page_shapes(&f);
        let ends = |id: &Value| {
            let s = &shapes[id.as_str().unwrap()];
            (s["x"].as_f64().unwrap(), s["y"].as_f64().unwrap(), s["x2"].as_f64().unwrap(), s["y2"].as_f64().unwrap())
        };
        assert_eq!(ends(&centre.result["id"]), (100.0, 40.0, 400.0, 40.0), "centre anchors sit at the centres");
        assert_eq!(ends(&sides.result["id"]), (150.0, 40.0, 350.0, 40.0));
        let straight = &shapes[sides.result["id"].as_str().unwrap()];
        assert!(straight.get("routingMode").is_none() && straight.get("waypoints").is_none(), "{straight}");

        let bad = dispatch(&f.ctx(true), "docushark_connect", &json!({"docId": "doc1", "pageId": "p1",
            "fromId": "a", "toId": "b", "routing": "curvy"}))
        .unwrap_err();
        assert!(bad.contains("Unknown routing 'curvy'"), "{bad}");
    }

    #[test]
    fn add_shapes_routes_a_connector_around_shapes_written_with_it() {
        for resident in [false, true] {
            let dir = TempDir::new().unwrap();
            let f = seed(&dir.path().to_path_buf());
            let handle = resident.then(|| f.make_resident("doc1"));
            let stored = |id: &str| -> Value {
                match &handle {
                    Some(h) => h.get_shape_json("p1", id).unwrap(),
                    None => stored_page_shapes(&f)[id].clone(),
                }
            };
            dispatch(&f.ctx(true), "docushark_add_shapes", &json!({"docId": "doc1", "pageId": "p1", "shapes": [
                {"kind": "rectangle", "id": "a", "x": 0, "y": 0, "w": 100, "h": 60},
                {"kind": "rectangle", "id": "m", "x": 200, "y": 0, "w": 100, "h": 60},
                {"kind": "rectangle", "id": "b", "x": 400, "y": 0, "w": 100, "h": 60},
                {"kind": "connector", "id": "c", "startShapeId": "a", "endShapeId": "b",
                 "startAnchor": "right", "endAnchor": "left", "routingMode": "orthogonal"}]}))
            .unwrap();
            let read = dispatch(&f.ctx(true), "docushark_get_page", &json!({"docId": "doc1", "pageId": "p1", "ids": ["c"]})).unwrap();
            let c = &read.result["shapes"][0];
            assert_eq!((c["x"].as_f64(), c["y"].as_f64(), c["x2"].as_f64(), c["y2"].as_f64()),
                (Some(50.0), Some(0.0), Some(350.0), Some(0.0)), "resident {resident}: {c}");
            let mut path = vec![(50.0, 0.0)];
            path.extend(points(&c["waypoints"]));
            path.push((350.0, 0.0));
            assert!(path.len() > 2, "resident {resident}: the straight line runs through m, so the route bends");
            let m = crate::mcp::route::routing_box(crate::mcp::layout::Pos { x: 200.0, y: 0.0 }, 100.0, 60.0, 2.0);
            for w in path.windows(2) {
                assert!(
                    !crate::mcp::route::segment_crosses_box(w[0].0, w[0].1, w[1].0, w[1].1, &m),
                    "resident {resident}: {w:?} crosses m"
                );
            }

            // One connector through add_shape gets the same route.
            dispatch(&f.ctx(true), "docushark_add_shape", &json!({"docId": "doc1", "pageId": "p1", "shape":
                {"kind": "connector", "id": "c2", "startShapeId": "a", "endShapeId": "b",
                 "startAnchor": "right", "endAnchor": "left", "routingMode": "orthogonal"}}))
            .unwrap();
            let both = dispatch(&f.ctx(true), "docushark_get_page", &json!({"docId": "doc1", "pageId": "p1", "ids": ["c", "c2"]})).unwrap();
            assert_eq!(both.result["shapes"][0]["waypoints"], both.result["shapes"][1]["waypoints"], "resident {resident}");
            // Stored, not only read: a read would re-seat a connector whose ends are off.
            for id in ["c", "c2"] {
                let s = stored(id);
                assert_eq!((s["x"].as_f64(), s["x2"].as_f64()), (Some(50.0), Some(350.0)), "resident {resident}: {id} {s}");
                assert_eq!(points(&s["waypoints"]), points(&c["waypoints"]), "resident {resident}: {id}");
            }
        }
    }

    #[test]
    fn a_read_places_an_older_connectors_ends_on_its_shapes() {
        for resident in [false, true] {
            an_older_connector_reads_on_its_shapes(resident);
        }
    }

    fn an_older_connector_reads_on_its_shapes(resident: bool) {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let ws = WorkspaceId::single_tenant();
        let doc_id = DocId::from_http_path("doc1".to_string()).unwrap();
        let mut doc = f.relay.get_document(&ws, &doc_id).unwrap();
        // As `connect` stored connectors before DSK-15: at 0,0, with no end point.
        doc["pages"]["p1"]["shapes"] = json!({
            "a": {"id": "a", "type": "rectangle", "x": 100, "y": 40, "width": 100, "height": 60, "rotation": 0, "strokeWidth": 2},
            "b": {"id": "b", "type": "rectangle", "x": 400, "y": 40, "width": 100, "height": 60, "rotation": 0, "strokeWidth": 2},
            "old": {"id": "old", "type": "connector", "x": 0, "y": 0, "startShapeId": "a", "endShapeId": "b",
                    "startAnchor": "right", "endAnchor": "left"}
        });
        doc["pages"]["p1"]["shapeOrder"] = json!(["a", "b", "old"]);
        f.relay.save_document(&ws, doc).unwrap();
        if resident {
            f.make_resident("doc1");
        }

        let page = dispatch(&f.ctx(true), "docushark_get_page", &json!({"docId": "doc1", "pageId": "p1", "kinds": ["connector"]})).unwrap();
        let shape = dispatch(&f.ctx(true), "docushark_get_shape", &json!({"docId": "doc1", "pageId": "p1", "id": "old"})).unwrap();
        assert_eq!(shape.result["source"], if resident { "relay" } else { page.result["source"].as_str().unwrap() });
        for c in [&page.result["shapes"][0], &shape.result["shape"]] {
            assert_eq!((c["x"].as_f64(), c["y"].as_f64(), c["x2"].as_f64(), c["y2"].as_f64()),
                (Some(150.0), Some(40.0), Some(350.0), Some(40.0)), "resident {resident}: {c}");
        }
        assert_eq!(stored_page_shapes(&f)["old"]["x"], 0, "a read changes nothing stored");
    }

    #[test]
    fn a_read_reroutes_an_orthogonal_connector_whose_shape_moved() {
        let dir = TempDir::new().unwrap();
        let f = seed(&dir.path().to_path_buf());
        let row = json!([
            {"kind": "rectangle", "id": "a", "x": 0, "y": 0, "w": 100, "h": 60},
            {"kind": "rectangle", "id": "m", "x": 200, "y": 0, "w": 100, "h": 60},
            {"kind": "rectangle", "id": "b", "x": 400, "y": 0, "w": 100, "h": 60}]);
        dispatch(&f.ctx(true), "docushark_add_shapes", &json!({"docId": "doc1", "pageId": "p1", "shapes": row})).unwrap();
        let out = dispatch(&f.ctx(true), "docushark_connect", &json!({"docId": "doc1", "pageId": "p1",
            "fromId": "a", "toId": "b", "fromAnchor": "right", "toAnchor": "left", "routing": "orthogonal"}))
        .unwrap();
        let id = out.result["id"].as_str().unwrap().to_string();
        let before = stored_page_shapes(&f)[&id]["waypoints"].clone();
        dispatch(&f.ctx(true), "docushark_update_shape", &json!({"docId": "doc1", "pageId": "p1", "id": "b", "patch": {"y": 300}}))
            .unwrap();

        let read = dispatch(&f.ctx(true), "docushark_get_shape", &json!({"docId": "doc1", "pageId": "p1", "id": id})).unwrap();
        let c = &read.result["shape"];
        assert_eq!((c["x2"].as_f64(), c["y2"].as_f64()), (Some(350.0), Some(300.0)), "{c}");

        // The route a fresh connect draws with b already moved.
        let dir2 = TempDir::new().unwrap();
        let g = seed(&dir2.path().to_path_buf());
        let mut moved = row.clone();
        moved[2]["y"] = json!(300);
        dispatch(&g.ctx(true), "docushark_add_shapes", &json!({"docId": "doc1", "pageId": "p1", "shapes": moved})).unwrap();
        let fresh = dispatch(&g.ctx(true), "docushark_connect", &json!({"docId": "doc1", "pageId": "p1",
            "fromId": "a", "toId": "b", "fromAnchor": "right", "toAnchor": "left", "routing": "orthogonal"}))
        .unwrap();
        let expected = &stored_page_shapes(&g)[fresh.result["id"].as_str().unwrap()]["waypoints"];
        assert_ne!(points(expected), points(&before), "the move changes the route");
        assert_eq!(points(&c["waypoints"]), points(expected));
    }

    #[test]
    fn list_shapes_finds_library_shapes_by_query_and_category() {
        let all = list_shapes(&json!({})).unwrap().result;
        assert!(all["total"].as_u64().unwrap() > 40);
        assert!(all["categories"].as_array().unwrap().contains(&json!("uml-sequence")));
        let lifelines = list_shapes(&json!({"query": "lifeline"})).unwrap().result;
        let types: Vec<&str> = lifelines["shapes"].as_array().unwrap().iter().map(|s| s["type"].as_str().unwrap()).collect();
        assert!(types.contains(&"seq-lifeline"));
        let erd = list_shapes(&json!({"category": "erd"})).unwrap().result;
        assert!(erd["shapes"].as_array().unwrap().iter().all(|s| s["category"] == json!("erd")));
        let head = &lifelines["shapes"].as_array().unwrap().iter().find(|s| s["type"] == json!("seq-lifeline")).unwrap()["props"];
        assert!(head.as_array().unwrap().iter().any(|p| p["key"] == json!("headType") && p["options"].is_array()));
    }

    // DSK-14: every MCP prose write stamps the blocks it changed, on a
    // document an editor has open (live) and on one nobody has (cold).
    mod agent_prose_stamps {
        use super::*;

        const PAGE: &str = "<p id=\"blk-aaaaaaaaaa\">alpha</p>\
            <p id=\"blk-bbbbbbbbbb\">beta</p>\
            <p id=\"blk-cccccccccc\">gamma</p>";

        /// The stamps on `page`, as stored, or as the live document holds them.
        fn stamps(f: &Fixture, page: &str, live: Option<&DocHandle>) -> Vec<String> {
            let ws = WorkspaceId::single_tenant();
            let id = DocId::from_http_path("doc1".to_string()).unwrap();
            let mut doc = f.relay.get_document(&ws, &id).unwrap();
            if let Some(handle) = live {
                handle.flatten_into(&mut doc);
            }
            let mut ids: Vec<String> = doc["agentProse"][page]
                .as_object()
                .map(|m| m.keys().cloned().collect())
                .unwrap_or_default();
            ids.sort();
            ids
        }

        /// Run `check` on a page holding PAGE, cold, then live.
        fn each_mode(check: impl Fn(&Fixture, &str, Option<&DocHandle>)) {
            each_mode_with(PAGE, check)
        }

        /// Run `check` on a page holding `content`, cold, then live.
        fn each_mode_with(content: &str, check: impl Fn(&Fixture, &str, Option<&DocHandle>)) {
            for live in [false, true] {
                let dir = TempDir::new().unwrap();
                let f = seed(&dir.path().to_path_buf());
                let added = dispatch(
                    &f.ctx(true),
                    "docushark_add_prose_page",
                    &json!({"docId": "doc1", "content": content, "format": "html"}),
                )
                .unwrap();
                let page = added.result["id"].as_str().unwrap().to_string();
                let handle = live.then(|| f.make_resident("doc1"));
                assert!(stamps(&f, &page, handle.as_deref()).is_empty(), "a new page starts unstamped");
                check(&f, &page, handle.as_deref());
            }
        }

        fn run(f: &Fixture, tool: &str, args: Value) {
            dispatch(&f.ctx(true), tool, &args).unwrap_or_else(|e| panic!("{tool}: {e}"));
        }

        #[test]
        fn set_prose_by_id_stamps_that_block() {
            each_mode(|f, page, live| {
                let before = f.broadcasts().len();
                run(f, "docushark_set_prose", json!({"docId": "doc1", "pageId": page,
                    "id": "blk-bbbbbbbbbb", "content": "<p>beta, rewritten</p>", "format": "html"}));
                assert_eq!(stamps(f, page, live), ["blk-bbbbbbbbbb"]);
                if live.is_some() {
                    // The write's delta, then the stamp's: open editors get both.
                    assert_eq!(f.broadcasts().len() - before, 2);
                }
            });
        }

        /// The review's case: a block someone has seen must not light up again
        /// because a rewrite left it unchanged. It keeps its id, so its stamp
        /// and this device's seen record still match.
        #[test]
        fn an_id_less_rewrite_keeps_unchanged_blocks_ids_and_their_stamps() {
            each_mode(|f, page, live| {
                run(f, "docushark_set_prose", json!({"docId": "doc1", "pageId": page,
                    "id": "blk-bbbbbbbbbb", "content": "<p>beta, rewritten</p>", "format": "html"}));
                run(f, "docushark_set_prose", json!({"docId": "doc1", "pageId": page,
                    "content": "<p>alpha</p><p>beta, rewritten</p><p>gamma, changed</p>", "format": "html"}));
                let content = current_prose_html(&f.ctx(true), &DocId::from_http_path("doc1".into()).unwrap(), page);
                assert!(content.contains("id=\"blk-aaaaaaaaaa\">alpha"), "{content}");
                assert!(content.contains("id=\"blk-bbbbbbbbbb\">beta, rewritten"), "{content}");
                let got = stamps(f, page, live);
                assert!(got.contains(&"blk-bbbbbbbbbb".to_string()), "B keeps its stamp under its own id: {got:?}");
                assert!(!got.contains(&"blk-aaaaaaaaaa".to_string()), "A wasn't touched: {got:?}");
                assert_eq!(got.len(), 2, "B, and the changed gamma: {got:?}");
            });
        }

        /// The review's case at the tool level: an id-less rewrite without the
        /// first of two same-named sections stamps nothing, and the surviving
        /// heading keeps its own id (links to it still work).
        #[test]
        fn an_id_less_rewrite_keeps_repeated_headings_on_their_own_ids() {
            const REPEATED: &str = "<h2 id=\"blk-nnnnnnnnn1\">Notes</h2><p id=\"blk-aaaaaaaaa1\">a</p>\
                <h2 id=\"blk-pppppppppp\">Plan</h2><p id=\"blk-bbbbbbbbb1\">b</p>\
                <h2 id=\"blk-nnnnnnnnn2\">Notes</h2><p id=\"blk-ccccccccc1\">c</p>";
            each_mode_with(REPEATED, |f, page, live| {
                run(f, "docushark_set_prose", json!({"docId": "doc1", "pageId": page,
                    "content": "<h2>Plan</h2><p>b</p><h2>Notes</h2><p>c</p>", "format": "html"}));
                let content = current_prose_html(&f.ctx(true), &DocId::from_http_path("doc1".into()).unwrap(), page);
                assert!(content.contains("id=\"blk-nnnnnnnnn2\">Notes"), "{content}");
                assert!(!content.contains("blk-nnnnnnnnn1"), "{content}");
                assert!(stamps(f, page, live).is_empty(), "nothing changed: {:?}", stamps(f, page, live));
            });
        }

        #[test]
        fn a_whole_page_write_stamps_only_what_changed() {
            each_mode(|f, page, live| {
                // No ids sent: unchanged blocks get their ids back, so only the new text counts.
                run(f, "docushark_set_prose", json!({"docId": "doc1", "pageId": page,
                    "content": "<p>alpha</p><p>beta, rewritten</p><p>gamma</p>", "format": "html"}));
                let got = stamps(f, page, live);
                assert_eq!(got.len(), 1, "only the changed block: {got:?}");
                let content = current_prose_html(&f.ctx(true), &DocId::from_http_path("doc1".into()).unwrap(), page);
                assert!(content.contains(&format!("id=\"{}\">beta, rewritten", got[0])), "{content}");
            });
        }

        #[test]
        fn insert_block_stamps_the_new_block() {
            each_mode(|f, page, live| {
                run(f, "docushark_insert_block", json!({"docId": "doc1", "pageId": page,
                    "id": "blk-aaaaaaaaaa", "content": "<p>inserted</p>", "format": "html"}));
                let got = stamps(f, page, live);
                assert_eq!(got.len(), 1, "{got:?}");
                assert!(!["blk-aaaaaaaaaa", "blk-bbbbbbbbbb", "blk-cccccccccc"].contains(&got[0].as_str()));
            });
        }

        #[test]
        fn move_block_stamps_the_moved_block() {
            each_mode(|f, page, live| {
                run(f, "docushark_move_block", json!({"docId": "doc1", "pageId": page,
                    "id": "blk-aaaaaaaaaa", "targetId": "blk-cccccccccc", "side": "after"}));
                assert_eq!(stamps(f, page, live), ["blk-aaaaaaaaaa"]);
            });
        }

        /// [A, B, C] to [B, A, C]: either neighbour could have moved, and the
        /// longest-run guess picked B. The move says A did.
        #[test]
        fn moving_a_block_past_its_neighbour_stamps_the_block_that_moved() {
            each_mode(|f, page, live| {
                run(f, "docushark_move_block", json!({"docId": "doc1", "pageId": page,
                    "id": "blk-aaaaaaaaaa", "targetId": "blk-bbbbbbbbbb", "side": "after"}));
                assert_eq!(stamps(f, page, live), ["blk-aaaaaaaaaa"]);
            });
        }

        /// The third review's case: an id-less rewrite that reorders blocks.
        /// The moved block keeps its id (links to it keep working) and is
        /// stamped as moved.
        #[test]
        fn an_id_less_reorder_keeps_the_moved_blocks_id_and_stamps_it() {
            each_mode(|f, page, live| {
                run(f, "docushark_set_prose", json!({"docId": "doc1", "pageId": page,
                    "content": "<p>gamma</p><p>alpha</p><p>beta</p>", "format": "html"}));
                let content = current_prose_html(&f.ctx(true), &DocId::from_http_path("doc1".into()).unwrap(), page);
                assert!(content.contains("id=\"blk-cccccccccc\">gamma"), "{content}");
                assert_eq!(stamps(f, page, live), ["blk-cccccccccc"]);
            });
        }

        /// Indenting a list item leaves the order of blocks as it was, but it
        /// moves the item: it's stamped.
        #[test]
        fn indenting_a_list_item_stamps_it() {
            let content = "<ul><li><p id=\"blk-aaaaaaaaaa\">A</p>\
                <ul><li><p id=\"blk-xxxxxxxxxx\">X</p></li></ul></li>\
                <li><p id=\"blk-bbbbbbbbbb\">B</p></li></ul>";
            each_mode_with(content, |f, page, live| {
                run(f, "docushark_move_block", json!({"docId": "doc1", "pageId": page,
                    "id": "blk-bbbbbbbbbb", "targetId": "blk-xxxxxxxxxx", "side": "after"}));
                let html = current_prose_html(&f.ctx(true), &DocId::from_http_path("doc1".into()).unwrap(), page);
                assert_eq!(html.matches("<ul").count(), 2, "B now sits in the inner list: {html}");
                assert!(!html.contains("</ul></li><li><p id=\"blk-bbbbbbbbbb\""), "not where it was: {html}");
                assert_eq!(stamps(f, page, live), ["blk-bbbbbbbbbb"]);
            });
        }

        /// Moving B "after A" when it already follows A changes nothing.
        #[test]
        fn a_move_to_where_the_block_already_was_stamps_nothing() {
            each_mode(|f, page, live| {
                run(f, "docushark_move_block", json!({"docId": "doc1", "pageId": page,
                    "id": "blk-bbbbbbbbbb", "targetId": "blk-aaaaaaaaaa", "side": "after"}));
                assert!(stamps(f, page, live).is_empty(), "{:?}", stamps(f, page, live));
            });
        }

        /// A big section moved below a small one: the guess took the small one,
        /// the shorter run, as having moved.
        #[test]
        fn moving_a_big_section_below_a_small_one_stamps_the_big_one() {
            const SECTIONS: &str = "<h2 id=\"blk-hhhhhhhhhh\">Big</h2>\
                <p id=\"blk-oooooooooo\">one</p><p id=\"blk-tttttttttt\">two</p><p id=\"blk-rrrrrrrrrr\">three</p>\
                <h2 id=\"blk-ssssssssss\">Small</h2><p id=\"blk-ffffffffff\">four</p>";
            each_mode_with(SECTIONS, |f, page, live| {
                run(f, "docushark_restructure_outline", json!({"docId": "doc1", "pageId": page,
                    "op": "move", "id": "blk-hhhhhhhhhh", "toId": "blk-ssssssssss"}));
                assert_eq!(
                    stamps(f, page, live),
                    ["blk-hhhhhhhhhh", "blk-oooooooooo", "blk-rrrrrrrrrr", "blk-tttttttttt"]
                );
            });
        }

        #[test]
        fn delete_block_removes_its_stamp() {
            each_mode(|f, page, live| {
                run(f, "docushark_set_prose", json!({"docId": "doc1", "pageId": page,
                    "id": "blk-bbbbbbbbbb", "content": "<p>beta, rewritten</p>", "format": "html"}));
                run(f, "docushark_set_prose", json!({"docId": "doc1", "pageId": page,
                    "id": "blk-cccccccccc", "content": "<p>gamma, rewritten</p>", "format": "html"}));
                run(f, "docushark_delete_block", json!({"docId": "doc1", "pageId": page, "id": "blk-bbbbbbbbbb"}));
                assert_eq!(stamps(f, page, live), ["blk-cccccccccc"]);
            });
        }

        #[test]
        fn insert_section_stamps_the_heading_and_its_body() {
            each_mode(|f, page, live| {
                run(f, "docushark_insert_section", json!({"docId": "doc1", "pageId": page,
                    "level": 2, "title": "Added", "body": "Body text."}));
                let got = stamps(f, page, live);
                assert_eq!(got.len(), 2, "heading and body: {got:?}");
            });
        }

        #[test]
        fn a_write_that_changes_nothing_stamps_nothing() {
            each_mode(|f, page, live| {
                let before = f.broadcasts().len();
                run(f, "docushark_set_prose", json!({"docId": "doc1", "pageId": page,
                    "id": "blk-bbbbbbbbbb", "content": "<p>beta</p>", "format": "html"}));
                assert!(stamps(f, page, live).is_empty());
                if live.is_some() {
                    // The write's own delta, if any, but no stamp delta.
                    assert!(f.broadcasts().len() - before <= 1);
                }
            });
        }

        #[test]
        fn deleting_a_block_nobody_stamped_writes_no_stamp() {
            each_mode(|f, page, live| {
                let before = f.broadcasts().len();
                run(f, "docushark_delete_block", json!({"docId": "doc1", "pageId": page, "id": "blk-bbbbbbbbbb"}));
                assert!(stamps(f, page, live).is_empty());
                if live.is_some() {
                    // The delete's own delta only: no empty stamp write.
                    assert_eq!(f.broadcasts().len() - before, 1);
                }
            });
        }

        #[test]
        fn edit_table_stamps_the_cells_it_adds() {
            for live in [false, true] {
                let dir = TempDir::new().unwrap();
                let f = seed(&dir.path().to_path_buf());
                let page = seed_table_page(&f);
                let handle = live.then(|| f.make_resident("doc1"));
                let earlier = stamps(&f, &page, handle.as_deref());
                run(&f, "docushark_edit_table", json!({"docId": "doc1", "pageId": page,
                    "op": "addRow", "row": 1, "side": "after"}));
                let now = stamps(&f, &page, handle.as_deref());
                let added: Vec<&String> = now.iter().filter(|id| !earlier.contains(id)).collect();
                assert_eq!(added.len(), 2, "the new row's two cells (live: {live}): {now:?} vs {earlier:?}");
            }
        }

        #[test]
        fn restructure_outline_stamps_the_section_it_moves() {
            for live in [false, true] {
                let dir = TempDir::new().unwrap();
                let f = seed(&dir.path().to_path_buf());
                let added = dispatch(&f.ctx(true), "docushark_add_prose_page", &json!({"docId": "doc1",
                    "format": "html",
                    "content": "<h2 id=\"blk-h1aaaaaaaa\">One</h2><p id=\"blk-p1aaaaaaaa\">first</p>\
                                <h2 id=\"blk-h2aaaaaaaa\">Two</h2><p id=\"blk-p2aaaaaaaa\">second</p>"}))
                .unwrap();
                let page = added.result["id"].as_str().unwrap().to_string();
                let handle = live.then(|| f.make_resident("doc1"));
                run(&f, "docushark_restructure_outline", json!({"docId": "doc1", "pageId": page,
                    "op": "move", "index": 1, "toIndex": 0}));
                assert_eq!(
                    stamps(&f, &page, handle.as_deref()),
                    ["blk-h2aaaaaaaa", "blk-p2aaaaaaaa"],
                    "the section moved, heading and body (live: {live})"
                );
            }
        }
    }

    // BEGIN blob-reference write tests (kept contiguous: they run unchanged
    // against the code before the read rule, where every one of them fails).
    /// A write may refer only to files its caller can read: naming a stored
    /// blob in a document hands the file to the document's readers.
    mod writes_name_only_readable_files {
        use super::*;
        use crate::auth::WorkspaceRole;
        use std::collections::HashSet;

        const SECRET: &[u8] = b"a file only alice may read";
        const MINE: &[u8] = b"a file bob may read";

        /// A one-page document owned by `owner` whose page holds a file card
        /// for `hash`.
        fn file_doc(id: &str, owner: &str, hash: &str) -> Value {
            let mut doc = make_doc(id, "p1", id);
            doc["ownerId"] = json!(owner);
            doc["pages"]["p1"]["shapes"] = json!({"f1": {
                "id": "f1", "type": "file", "x": 0.0, "y": 0.0, "width": 200.0, "height": 160.0,
                "blobRef": hash, "fileName": "f.txt"
            }});
            doc["pages"]["p1"]["shapeOrder"] = json!(["f1"]);
            doc
        }

        /// Alice's document `adoc` refers to `secret`; Bob's `bown` refers to
        /// `mine`; Bob's `bdoc` refers to nothing yet, and has a canvas page
        /// `p1` with shapes `s1` and `s2`, a prose page reading "hello" (its
        /// id returned) and a reference `r0`. Both files are stored, and
        /// private documents are enforced for Bob's context.
        struct Files {
            f: Fixture,
            secret: String,
            mine: String,
            prose: String,
        }

        fn seed_files(dir: &PathBuf) -> Files {
            let f = seed(dir);
            let ws = WorkspaceId::single_tenant();
            let secret = sha256_hex(SECRET);
            let mine = sha256_hex(MINE);
            f.blob_store.save_blob(&ws, &secret, SECRET, "text/plain", "alice").unwrap();
            f.blob_store.save_blob(&ws, &mine, MINE, "text/plain", "bob").unwrap();
            f.relay.save_document(&ws, file_doc("adoc", "alice", &secret)).unwrap();
            f.blob_store.sync_doc_refs(&ws, "adoc", HashSet::from([secret.clone()])).unwrap();
            f.relay.save_document(&ws, file_doc("bown", "bob", &mine)).unwrap();
            f.blob_store.sync_doc_refs(&ws, "bown", HashSet::from([mine.clone()])).unwrap();
            let mut bdoc = make_doc("bdoc", "p1", "Bob's");
            bdoc["ownerId"] = json!("bob");
            f.relay.save_document(&ws, bdoc).unwrap();
            let bob = f.ctx_as("bob", WorkspaceRole::Member, true);
            for id in ["s1", "s2"] {
                dispatch(&bob, "docushark_add_shape", &json!({"docId": "bdoc", "pageId": "p1",
                    "shape": {"kind": "rectangle", "id": id, "x": 0.0, "y": 0.0}}))
                .unwrap();
            }
            let prose = dispatch(&bob, "docushark_add_prose_page", &json!({"docId": "bdoc", "content": "hello"}))
                .unwrap()
                .result["id"]
                .as_str()
                .unwrap()
                .to_string();
            dispatch(&bob, "docushark_add_reference", &json!({"docId": "bdoc", "items": [{"id": "r0", "title": "T"}]}))
                .unwrap();
            Files { f, secret, mine, prose }
        }

        fn bob(f: &Fixture) -> ToolContext<'_> {
            f.ctx_as("bob", WorkspaceRole::Member, true)
        }

        /// Every MCP write that puts content into an existing document, each
        /// naming `hash` in what it writes.
        fn writes_naming(hash: &str, prose: &str) -> Vec<(&'static str, Value)> {
            let uri = format!("blob://{hash}");
            vec![
                ("docushark_add_file", json!({"docId": "bdoc", "pageId": "p1", "fileName": "x.txt", "blobRef": hash})),
                ("docushark_add_shape", json!({"docId": "bdoc", "pageId": "p1", "shape": {"kind": "rectangle", "text": uri}})),
                ("docushark_add_shapes", json!({"docId": "bdoc", "pageId": "p1", "shapes": [{"kind": "rectangle", "text": uri}]})),
                ("docushark_connect", json!({"docId": "bdoc", "pageId": "p1", "fromId": "s1", "toId": "s2", "label": uri})),
                ("docushark_update_shape", json!({"docId": "bdoc", "pageId": "p1", "id": "s1", "patch": {"text": uri}})),
                ("docushark_generate_diagram", json!({"docId": "bdoc", "pageId": "p1", "nodes": [{"id": "n1", "label": uri}], "edges": []})),
                ("docushark_set_prose", json!({"docId": "bdoc", "pageId": prose, "content": format!("![image]({uri})")})),
                // The parse decodes the reference the string spells out.
                ("docushark_set_prose", json!({"docId": "bdoc", "pageId": prose, "format": "html", "content": format!("<p>blob&#58;//{hash}</p>")})),
                // With every block's id given, the HTML is stored as written,
                // and the parse that reads it later decodes the reference.
                ("docushark_set_prose", json!({"docId": "bdoc", "pageId": prose, "format": "html", "content": format!("<p id=\"blk-cccccccccc\">blob&#58;//{hash}</p>")})),
                ("docushark_add_prose_page", json!({"docId": "bdoc", "format": "html", "content": format!("<p id=\"blk-dddddddddd\">blob&#58;//{hash}</p>")})),
                ("docushark_set_prose", json!({"docId": "bdoc", "pageId": prose, "anchor": "hello", "content": uri})),
                ("docushark_insert_block", json!({"docId": "bdoc", "pageId": prose, "anchor": "hello", "content": uri})),
                ("docushark_insert_section", json!({"docId": "bdoc", "pageId": prose, "level": 2, "title": "Files", "body": uri})),
                ("docushark_add_prose_page", json!({"docId": "bdoc", "content": uri})),
                ("docushark_rename_prose_page", json!({"docId": "bdoc", "pageId": prose, "name": uri})),
                ("docushark_add_canvas_page", json!({"docId": "bdoc", "name": uri})),
                ("docushark_rename_canvas_page", json!({"docId": "bdoc", "pageId": "p1", "name": uri})),
                ("docushark_rename_document", json!({"docId": "bdoc", "name": uri})),
                ("docushark_set_fields", json!({"docId": "bdoc", "fields": [{"name": "f", "value": uri}]})),
                ("docushark_add_reference", json!({"docId": "bdoc", "items": [{"id": "r1", "title": uri}]})),
                ("docushark_update_reference", json!({"docId": "bdoc", "id": "r0", "item": {"title": uri}})),
            ]
        }

        /// Whether `bdoc` refers to `hash` in any way: its recorded
        /// references, or its content as it stands, live edits included, each
        /// prose page parsed as the document will hold it. Always parsed, so a
        /// reference a write hid from the guard can't hide from this.
        fn bdoc_refers_to(f: &Fixture, hash: &str) -> bool {
            let ws = WorkspaceId::single_tenant();
            let doc_id = DocId::from_http_path("bdoc".to_string()).unwrap();
            if f.blob_store.doc_refers_to(&ws, "bdoc", hash) {
                return true;
            }
            let (doc, _) = fetch_doc_resident(&bob(f), &doc_id).unwrap();
            let mut found: std::collections::BTreeSet<String> =
                crate::api::collect_blob_references(&doc).into_iter().collect();
            let pages = doc["richTextPages"]["pages"].as_object().cloned().unwrap_or_default();
            for page in pages.values() {
                if let Some(html) = page["content"].as_str() {
                    crate::api::collect_blob_uris_in_str(&crate::sync::stored_html(html), &mut found);
                }
            }
            found.contains(hash)
        }

        /// Record what a resident document refers to, as its next snapshot does.
        fn snapshot_refs(f: &Fixture, doc: &str, handle: &DocHandle) {
            let ws = WorkspaceId::single_tenant();
            let doc_id = DocId::from_http_path(doc.to_string()).unwrap();
            let mut json = f.relay.get_document(&ws, &doc_id).unwrap();
            assert!(handle.flatten_into(&mut json));
            let refs = crate::api::collect_blob_references(&json).into_iter().collect();
            f.blob_store.sync_doc_refs(&ws, doc, refs).unwrap();
        }

        fn bob_reads_through_bdoc(f: &Fixture, hash: &str) -> Result<ToolOutcome, String> {
            dispatch(&bob(f), "docushark_get_file", &json!({"docId": "bdoc", "blobRef": hash}))
        }

        #[test]
        fn attaching_a_file_by_hash_needs_read_access_to_it() {
            for live in [false, true] {
                let dir = TempDir::new().unwrap();
                let files = seed_files(&dir.path().to_path_buf());
                let f = &files.f;
                let _handle = live.then(|| f.make_resident("bdoc"));
                assert!(
                    dispatch(&bob(f), "docushark_get_file", &json!({"docId": "adoc", "blobRef": files.secret})).is_err(),
                    "Bob can't read Alice's file to begin with"
                );

                let err = dispatch(&bob(f), "docushark_add_file", &json!({
                    "docId": "bdoc", "pageId": "p1", "fileName": "x.txt", "blobRef": files.secret,
                }))
                .expect_err("attaching a file Bob can't read, by its hash alone");
                // The answer a hash that isn't stored gets, and it asks for the bytes.
                assert_eq!(
                    err,
                    format!(
                        "ERR_FILE_NOT_FOUND: blob '{}' is not in this workspace's store, or you can't read it. \
                         A document can refer only to files you can read: to attach this one, send its bytes \
                         (add_file with base64 or url).",
                        files.secret
                    ),
                    "live: {live}"
                );
                // Word for word, so the answer doesn't tell whether the file exists.
                let unstored = sha256_hex(b"stored nowhere");
                let not_stored = dispatch(&bob(f), "docushark_add_file", &json!({
                    "docId": "bdoc", "pageId": "p1", "fileName": "x.txt", "blobRef": unstored,
                }))
                .unwrap_err();
                assert_eq!(not_stored.replace(&unstored, &files.secret), err, "live: {live}");
                // And on a page that doesn't exist: the file is decided before
                // the page is looked up, so the page doesn't tell them apart.
                let on_no_page = |hash: &str| {
                    dispatch(&bob(f), "docushark_add_file", &json!({
                        "docId": "bdoc", "pageId": "nope", "fileName": "x.txt", "blobRef": hash,
                    }))
                    .unwrap_err()
                };
                assert_eq!(on_no_page(&files.secret), err, "live: {live}");
                assert_eq!(on_no_page(&unstored).replace(&unstored, &files.secret), err, "live: {live}");
                if !live {
                    // There, a file Bob can read gets the page's answer: only
                    // the file decided the two above.
                    assert!(on_no_page(&files.mine).starts_with("ERR_PAGE_NOT_FOUND"));
                }
                assert!(!bdoc_refers_to(f, &files.secret), "live: {live}");
                assert!(bob_reads_through_bdoc(f, &files.secret).is_err(), "live: {live}");

                // A file he can read attaches as before.
                dispatch(&bob(f), "docushark_add_file", &json!({
                    "docId": "bdoc", "pageId": "p1", "fileName": "mine.txt", "blobRef": files.mine,
                }))
                .unwrap();
                assert!(bdoc_refers_to(f, &files.mine), "live: {live}");
                assert!(bob_reads_through_bdoc(f, &files.mine).is_ok(), "live: {live}");
            }
        }

        #[test]
        fn no_write_refers_to_a_file_its_caller_cannot_read() {
            let cases = writes_naming("0".repeat(64).as_str(), "page").len();
            for live in [false, true] {
                for case in 0..cases {
                    let dir = TempDir::new().unwrap();
                    let files = seed_files(&dir.path().to_path_buf());
                    let f = &files.f;
                    let _handle = live.then(|| f.make_resident("bdoc"));
                    let (tool, args) = writes_naming(&files.secret, &files.prose).swap_remove(case);
                    let err = dispatch(&bob(f), tool, &args)
                        .expect_err(&format!("{tool} {args} (live: {live}) named a file Bob can't read"));
                    assert!(
                        err.starts_with("ERR_FILE_NOT_FOUND") && err.contains("send its bytes"),
                        "{tool} (live: {live}): {err}"
                    );
                    assert!(!bdoc_refers_to(f, &files.secret), "{tool} (live: {live}) wrote the reference");
                    assert!(bob_reads_through_bdoc(f, &files.secret).is_err(), "{tool} (live: {live})");
                }
            }
        }

        #[test]
        fn writes_still_refer_to_files_their_caller_can_read() {
            let cases = writes_naming("0".repeat(64).as_str(), "page").len();
            for live in [false, true] {
                for case in 0..cases {
                    let dir = TempDir::new().unwrap();
                    let files = seed_files(&dir.path().to_path_buf());
                    let f = &files.f;
                    let _handle = live.then(|| f.make_resident("bdoc"));
                    let (tool, args) = writes_naming(&files.mine, &files.prose).swap_remove(case);
                    if let Err(e) = dispatch(&bob(f), tool, &args) {
                        panic!("{tool} {args} (live: {live}): {e}");
                    }
                    assert!(bdoc_refers_to(f, &files.mine), "{tool} (live: {live})");
                }
            }
        }

        #[test]
        fn a_new_document_cannot_name_a_file_its_caller_cannot_read() {
            let dir = TempDir::new().unwrap();
            let files = seed_files(&dir.path().to_path_buf());
            let f = &files.f;
            let ws = WorkspaceId::single_tenant();
            let before = f.relay.list_documents(&ws).len();
            let err = dispatch(&bob(f), "docushark_create_document", &json!({"name": format!("blob://{}", files.secret)}))
                .expect_err("a new document named after a file Bob can't read");
            assert!(err.starts_with("ERR_FILE_NOT_FOUND"), "{err}");
            assert_eq!(f.relay.list_documents(&ws).len(), before, "nothing was created");
            dispatch(&bob(f), "docushark_create_document", &json!({"name": format!("blob://{}", files.mine)}))
                .unwrap();
            assert_eq!(f.relay.list_documents(&ws).len(), before + 1);
        }

        /// The read rule follows the reads: with private documents not
        /// enforced every member reads every file, and the service caller
        /// manages the workspace, so neither is held back.
        #[test]
        fn without_private_documents_any_stored_file_attaches() {
            for live in [false, true] {
                let dir = TempDir::new().unwrap();
                let files = seed_files(&dir.path().to_path_buf());
                let f = &files.f;
                let _handle = live.then(|| f.make_resident("bdoc"));
                let open = f.ctx_as("bob", WorkspaceRole::Member, false);
                dispatch(&open, "docushark_add_file", &json!({
                    "docId": "bdoc", "pageId": "p1", "fileName": "x.txt", "blobRef": files.secret,
                }))
                .unwrap();
                // A hash that isn't stored still isn't.
                let unstored = sha256_hex(b"stored nowhere");
                let err = dispatch(&open, "docushark_add_file", &json!({
                    "docId": "bdoc", "pageId": "p1", "fileName": "x.txt", "blobRef": unstored,
                }))
                .unwrap_err();
                assert!(err.starts_with("ERR_FILE_NOT_FOUND"), "live: {live}: {err}");
                dispatch(&f.ctx(false), "docushark_add_shape", &json!({"docId": "bdoc", "pageId": "p1",
                    "shape": {"kind": "rectangle", "text": format!("blob://{}", files.secret)}}))
                .unwrap();
                // With private documents enforced too, the service caller reads a
                // stored file that no document records: a live edit not yet
                // recorded names it in Bob's open document.
                let orphan = sha256_hex(b"a file no document records");
                f.blob_store
                    .save_blob(&WorkspaceId::single_tenant(), &orphan, b"a file no document records", "text/plain", "alice")
                    .unwrap();
                f.make_resident("bown")
                    .insert_shapes("p1", &[("o1".to_string(), json!({
                        "id": "o1", "type": "file", "x": 0.0, "y": 0.0, "width": 200.0, "height": 160.0,
                        "blobRef": orphan, "fileName": "o.txt"
                    }))])
                    .unwrap();
                let mut service = f.ctx(false);
                service.enforce_private_docs = true;
                dispatch(&service, "docushark_get_file", &json!({"docId": "bown", "blobRef": orphan})).unwrap();
            }
        }

        /// A reference the document holds already, put there by a live edit
        /// that no snapshot has recorded yet, may be written again where it
        /// is held: the shape, reference, field or page the write replaces.
        /// It names nothing the document's readers don't have.
        #[test]
        fn a_reference_the_document_already_holds_may_be_written_again() {
            let dir = TempDir::new().unwrap();
            let files = seed_files(&dir.path().to_path_buf());
            let f = &files.f;
            let handle = f.make_resident("bdoc");
            let uri = format!("blob://{}", files.secret);
            handle
                .insert_shapes("p1", &[("fw".to_string(), json!({
                    "id": "fw", "type": "file", "x": 0.0, "y": 0.0, "width": 200.0, "height": 160.0,
                    "blobRef": files.secret, "fileName": "f.txt"
                }))])
                .unwrap();
            handle.insert_references(&[("rw".to_string(), json!({"id": "rw", "title": "W", "URL": uri}))]);
            handle.insert_fields(&[("fw".to_string(), json!({"name": "fw", "value": uri}))]);
            handle
                .replace_prose_checked(&files.prose, &format!("<p>see</p><img src=\"{uri}\">"), None)
                .unwrap();
            assert!(!f.blob_store.doc_refers_to(&WorkspaceId::single_tenant(), "bdoc", &files.secret));
            let writes = [
                ("docushark_update_shape", json!({"docId": "bdoc", "pageId": "p1", "id": "fw", "patch": {"x": 40.0}})),
                ("docushark_update_reference", json!({"docId": "bdoc", "id": "rw", "item": {"title": "W2"}})),
                ("docushark_set_fields", json!({"docId": "bdoc", "fields": [{"name": "fw", "value": format!("see {uri}")}]})),
                ("docushark_set_prose", json!({"docId": "bdoc", "pageId": files.prose, "format": "html",
                    "content": format!("<p>see</p><img src=\"{uri}\"><p>more</p>")})),
                ("docushark_set_prose", json!({"docId": "bdoc", "pageId": files.prose, "anchor": "more", "format": "html",
                    "content": format!("<p>more</p><img src=\"{uri}\">")})),
                ("docushark_insert_block", json!({"docId": "bdoc", "pageId": files.prose, "anchor": "see",
                    "content": format!("![again]({uri})")})),
                ("docushark_insert_section", json!({"docId": "bdoc", "pageId": files.prose, "level": 2, "title": "S", "body": "x"})),
            ];
            for (tool, args) in &writes {
                if let Err(e) = dispatch(&bob(f), tool, args) {
                    panic!("{tool} {args}: {e}");
                }
            }

            // Elsewhere, it waits for the snapshot that records it, and reads
            // as not stored until then.
            let elsewhere = [
                ("docushark_add_file", json!({"docId": "bdoc", "pageId": "p1", "fileName": "x.txt", "blobRef": files.secret})),
                ("docushark_add_prose_page", json!({"docId": "bdoc", "content": format!("![image]({uri})")})),
                ("docushark_update_shape", json!({"docId": "bdoc", "pageId": "p1", "id": "s1", "patch": {"text": uri}})),
            ];
            for (tool, args) in &elsewhere {
                let err = dispatch(&bob(f), tool, args).expect_err(&format!("{tool} {args}"));
                assert!(err.starts_with("ERR_FILE_NOT_FOUND"), "{tool}: {err}");
            }
            snapshot_refs(f, "bdoc", &handle);
            for (tool, args) in &elsewhere {
                if let Err(e) = dispatch(&bob(f), tool, args) {
                    panic!("after the snapshot, {tool} {args}: {e}");
                }
            }
        }

        /// A file is readable through any one document the caller can read,
        /// whichever others record it too; a document the relay no longer
        /// holds, whose references are still recorded, makes nothing readable.
        #[test]
        fn a_file_is_readable_through_any_document_that_records_it() {
            let dir = TempDir::new().unwrap();
            let files = seed_files(&dir.path().to_path_buf());
            let f = &files.f;
            let ws = WorkspaceId::single_tenant();
            f.relay.save_document(&ws, file_doc("adoc2", "alice", &files.mine)).unwrap();
            f.blob_store.sync_doc_refs(&ws, "adoc2", HashSet::from([files.mine.clone()])).unwrap();
            dispatch(&bob(f), "docushark_add_file", &json!({
                "docId": "bdoc", "pageId": "p1", "fileName": "mine.txt", "blobRef": files.mine,
            }))
            .unwrap();

            let gone = sha256_hex(b"recorded only by a document that is gone");
            f.blob_store.save_blob(&ws, &gone, b"recorded only by a document that is gone", "text/plain", "alice").unwrap();
            f.blob_store.sync_doc_refs(&ws, "gone", HashSet::from([gone.clone()])).unwrap();
            let err = dispatch(&bob(f), "docushark_add_file", &json!({
                "docId": "bdoc", "pageId": "p1", "fileName": "gone.txt", "blobRef": gone,
            }))
            .unwrap_err();
            assert!(err.starts_with("ERR_FILE_NOT_FOUND"), "{err}");
        }

        /// What a target holds passes only for itself: a write to a shape,
        /// reference, field or page that holds one file Bob can't read may
        /// not add another.
        #[test]
        fn what_a_target_holds_does_not_pass_another_file() {
            const OTHER: &[u8] = b"another file only alice may read";
            let dir = TempDir::new().unwrap();
            let files = seed_files(&dir.path().to_path_buf());
            let f = &files.f;
            let ws = WorkspaceId::single_tenant();
            let other = sha256_hex(OTHER);
            f.blob_store.save_blob(&ws, &other, OTHER, "text/plain", "alice").unwrap();
            f.relay.save_document(&ws, file_doc("adoc2", "alice", &other)).unwrap();
            f.blob_store.sync_doc_refs(&ws, "adoc2", HashSet::from([other.clone()])).unwrap();
            let handle = f.make_resident("bdoc");
            let (held, added) = (format!("blob://{}", files.secret), format!("blob://{other}"));
            handle
                .insert_shapes("p1", &[("tw".to_string(), json!({
                    "id": "tw", "type": "rectangle", "x": 0.0, "y": 0.0, "width": 100.0, "height": 60.0,
                    "text": held
                }))])
                .unwrap();
            handle.insert_references(&[("rw".to_string(), json!({"id": "rw", "title": "W", "URL": held}))]);
            handle.insert_fields(&[("fw".to_string(), json!({"name": "fw", "value": held}))]);
            handle
                .replace_prose_checked(&files.prose, &format!("<p>see</p><img src=\"{held}\">"), None)
                .unwrap();
            let writes = [
                ("docushark_update_shape", json!({"docId": "bdoc", "pageId": "p1", "id": "tw", "patch": {"text": format!("{held} {added}")}})),
                ("docushark_update_reference", json!({"docId": "bdoc", "id": "rw", "item": {"title": added}})),
                ("docushark_set_fields", json!({"docId": "bdoc", "fields": [{"name": "fw", "value": format!("{held} {added}")}]})),
                ("docushark_set_prose", json!({"docId": "bdoc", "pageId": files.prose, "format": "html",
                    "content": format!("<p>see</p><img src=\"{held}\"><img src=\"{added}\">")})),
                ("docushark_set_prose", json!({"docId": "bdoc", "pageId": files.prose, "anchor": "see", "format": "html",
                    "content": format!("<p>see</p><img src=\"{added}\">")})),
                ("docushark_insert_block", json!({"docId": "bdoc", "pageId": files.prose, "anchor": "see",
                    "content": format!("![other]({added})")})),
                ("docushark_insert_section", json!({"docId": "bdoc", "pageId": files.prose, "level": 2, "title": "S",
                    "body": format!("![other]({added})")})),
            ];
            for (tool, args) in &writes {
                let err = dispatch(&bob(f), tool, args).expect_err(&format!("{tool} {args}"));
                assert!(err.starts_with("ERR_FILE_NOT_FOUND"), "{tool}: {err}");
            }
            assert!(!bdoc_refers_to(f, &other));
        }

        /// A caller who sent a file's bytes may name it for a day, in a later
        /// call and in a new document: an import sends its files first and
        /// writes the documents that show them after. Not once the day is
        /// over, nor another member, who didn't send them.
        #[test]
        fn a_file_its_caller_sent_may_be_named_for_a_day() {
            const SENT: &[u8] = b"a picture an import sent";
            let now = now_ms();
            let day = 24 * 60 * 60 * 1000;
            for (caller, bob_sent_at, allowed) in [
                ("bob", Some(now), true),
                ("bob", Some(now - day + 60_000), true),
                ("bob", Some(now - day - 1), false),
                ("bob", None, false),
                ("carol", Some(now), false),
            ] {
                let dir = TempDir::new().unwrap();
                let files = seed_files(&dir.path().to_path_buf());
                let f = &files.f;
                let ws = WorkspaceId::single_tenant();
                let hash = sha256_hex(SENT);
                f.blob_store.save_blob(&ws, &hash, SENT, "image/png", "bob").unwrap();
                if let Some(at) = bob_sent_at {
                    f.blob_store.record_possession_at(&ws, "bob", &hash, at);
                }
                let ctx = f.ctx_as(caller, WorkspaceRole::Member, true);
                let created = dispatch(&ctx, "docushark_create_document", &json!({"name": "Imported"})).unwrap();
                let doc = created.result["id"].as_str().unwrap().to_string();
                let page = dispatch(&ctx, "docushark_add_prose_page", &json!({"docId": doc, "content": "hello"}))
                    .unwrap()
                    .result["id"]
                    .as_str()
                    .unwrap()
                    .to_string();
                let named = dispatch(&ctx, "docushark_set_prose", &json!({"docId": doc, "pageId": page,
                    "content": format!("![picture](blob://{hash})")}));
                let case = format!("{caller}, Bob sent it at {bob_sent_at:?} (now {now})");
                if allowed {
                    named.unwrap_or_else(|e| panic!("{case}: {e}"));
                } else {
                    let err = named.expect_err(&case);
                    assert!(err.starts_with("ERR_FILE_NOT_FOUND"), "{case}: {err}");
                }
            }
        }

        /// A file just dropped into one open document attaches to another by
        /// its hash once a snapshot of the first records it; until then the
        /// answer is the one for a file that isn't stored.
        #[test]
        fn a_file_dropped_into_an_open_document_attaches_elsewhere_once_recorded() {
            let dir = TempDir::new().unwrap();
            let files = seed_files(&dir.path().to_path_buf());
            let f = &files.f;
            let ws = WorkspaceId::single_tenant();
            let fresh = sha256_hex(b"a file Bob just dropped into his document");
            f.blob_store.save_blob(&ws, &fresh, b"a file Bob just dropped into his document", "text/plain", "bob").unwrap();
            let bown = f.make_resident("bown");
            bown.insert_shapes("p1", &[("dropped".to_string(), json!({
                "id": "dropped", "type": "file", "x": 0.0, "y": 0.0, "width": 200.0, "height": 160.0,
                "blobRef": fresh, "fileName": "new.txt"
            }))])
            .unwrap();
            let attach = json!({"docId": "bdoc", "pageId": "p1", "fileName": "new.txt", "blobRef": fresh});
            let err = dispatch(&bob(f), "docushark_add_file", &attach).expect_err("not recorded yet");
            let unstored = sha256_hex(b"stored nowhere");
            let not_stored = dispatch(&bob(f), "docushark_add_file", &json!({
                "docId": "bdoc", "pageId": "p1", "fileName": "new.txt", "blobRef": unstored,
            }))
            .unwrap_err();
            assert_eq!(err, not_stored.replace(&unstored, &fresh));
            snapshot_refs(f, "bown", &bown);
            dispatch(&bob(f), "docushark_add_file", &attach).unwrap();
            assert!(bdoc_refers_to(f, &fresh));
        }

        /// `get_file` reads a file named in a document the caller can read only
        /// if they may read the file. A reference a live edit put in Bob's open
        /// document, not yet recorded, doesn't pass for a file only Alice's
        /// document records; once Bob has sent its bytes, he may read it.
        #[test]
        fn get_file_reads_a_file_only_for_whoever_may_read_it() {
            let dir = TempDir::new().unwrap();
            let files = seed_files(&dir.path().to_path_buf());
            let f = &files.f;
            let ws = WorkspaceId::single_tenant();
            let bown = f.make_resident("bown");
            bown.insert_shapes("p1", &[("copied".to_string(), json!({
                "id": "copied", "type": "file", "x": 0.0, "y": 0.0, "width": 200.0, "height": 160.0,
                "blobRef": files.secret, "fileName": "secret.txt"
            }))])
            .unwrap();
            let read = json!({"docId": "bown", "blobRef": files.secret});
            let err = dispatch(&bob(f), "docushark_get_file", &read).expect_err("only Alice's document records it");
            assert!(err.starts_with("ERR_FILE_NOT_FOUND"), "{err}");
            f.blob_store.record_possession(&ws, "bob", &files.secret);
            dispatch(&bob(f), "docushark_get_file", &read).expect("he sent its bytes");
        }

        /// A closed document's page is stored as written when every block has
        /// its id, and a structural edit rebuilds it from those strings. Moved
        /// next to each other, two that hid nothing on their own can make a
        /// reference: here a comment left open in one section closes in the
        /// next, and the text around it joins. The page is read whole, so the
        /// reference is held to the read rule like any other.
        #[test]
        fn a_rebuilt_page_is_held_to_the_read_rule_as_a_whole() {
            for (hash_of, readable) in [(SECRET, false), (MINE, true)] {
                let dir = TempDir::new().unwrap();
                let files = seed_files(&dir.path().to_path_buf());
                let f = &files.f;
                let hash = sha256_hex(hash_of);
                let page = format!(
                    "<h2 id=\"blk-hhhhhhhhh1\">B</h2><p id=\"blk-pppppppp01\">-->/{hash}</p>\
                     <h2 id=\"blk-hhhhhhhhh2\">A</h2><p id=\"blk-pppppppp02\">blob:/<!--</p>"
                );
                dispatch(&bob(f), "docushark_set_prose", &json!({"docId": "bdoc", "pageId": files.prose,
                    "format": "html", "content": page}))
                .unwrap();
                assert!(!bdoc_refers_to(f, &hash), "the page as written refers to nothing");
                let moved = dispatch(&bob(f), "docushark_restructure_outline", &json!({"docId": "bdoc",
                    "pageId": files.prose, "op": "move", "id": "blk-hhhhhhhhh2", "toId": "blk-hhhhhhhhh1"}));
                if readable {
                    moved.unwrap();
                    assert!(bdoc_refers_to(f, &hash), "the move made the reference");
                } else {
                    let err = moved.expect_err("the move would make a reference to Alice's file");
                    assert!(err.starts_with("ERR_FILE_NOT_FOUND"), "{err}");
                    assert!(!bdoc_refers_to(f, &hash));
                }
            }
        }

        // BEGIN needs the upload field (not in the code before the read rule)
        /// Bytes sent in the call prove the caller has the file: the transport
        /// stores them and dispatch attaches the result, which no document
        /// refers to yet. By its hash alone, in a later call, it's refused.
        #[test]
        fn bytes_sent_in_the_call_stand_in_for_read_access() {
            for live in [false, true] {
                let dir = TempDir::new().unwrap();
                let files = seed_files(&dir.path().to_path_buf());
                let f = &files.f;
                let _handle = live.then(|| f.make_resident("bdoc"));
                let ws = WorkspaceId::single_tenant();
                let fresh = sha256_hex(b"bytes bob just sent");
                f.blob_store.save_blob(&ws, &fresh, b"bytes bob just sent", "text/plain", "bob").unwrap();
                let args = json!({"docId": "bdoc", "pageId": "p1", "fileName": "new.txt", "blobRef": fresh});

                let mut uploading = bob(f);
                uploading.uploaded_blob = Some(fresh.clone());
                dispatch(&uploading, "docushark_add_file", &args).unwrap();
                assert!(bob_reads_through_bdoc(f, &fresh).is_ok(), "live: {live}");

                // The proof lasts its own call: by hash alone, a file nobody's
                // document refers to is nobody's to read.
                let lone = sha256_hex(b"bytes no document refers to");
                f.blob_store.save_blob(&ws, &lone, b"bytes no document refers to", "text/plain", "bob").unwrap();
                let err = dispatch(&uploading, "docushark_add_file", &json!({
                    "docId": "bdoc", "pageId": "p1", "fileName": "lone.txt", "blobRef": lone,
                }))
                .expect_err("only the blob this call uploaded stands in for read access");
                assert!(err.starts_with("ERR_FILE_NOT_FOUND"), "live: {live}: {err}");
            }
        }

        /// The note an upload's failed attach carries points at a retry that
        /// works: with the read rule holding, sending the same call again.
        #[test]
        fn a_failed_attach_after_an_upload_says_how_to_retry() {
            let dir = TempDir::new().unwrap();
            let files = seed_files(&dir.path().to_path_buf());
            let f = &files.f;
            let ws = WorkspaceId::single_tenant();
            let fresh = sha256_hex(b"bytes bob just sent");
            f.blob_store.save_blob(&ws, &fresh, b"bytes bob just sent", "text/plain", "bob").unwrap();
            let mut uploading = bob(f);
            uploading.uploaded_blob = Some(fresh.clone());
            // The page is gone by the time the write lands.
            let err = dispatch(&uploading, "docushark_add_file", &json!({
                "docId": "bdoc", "pageId": "no-such-page", "fileName": "new.txt", "blobRef": fresh,
            }))
            .unwrap_err();
            assert!(err.contains("sending the same call again attaches it"), "{err}");
            assert!(!err.contains("retry with blobRef"), "{err}");

            // A write the read rule refused gets no note: sent again, it fails
            // again (here the card's label names a file Bob can't read).
            let err = dispatch(&uploading, "docushark_add_file", &json!({
                "docId": "bdoc", "pageId": "p1", "fileName": "new.txt", "blobRef": fresh,
                "label": format!("blob://{}", files.secret),
            }))
            .unwrap_err();
            assert!(err.starts_with("ERR_FILE_NOT_FOUND"), "{err}");
            assert!(!err.contains("the file's bytes are stored"), "{err}");

            // Where a bare blobRef would attach, the note says so.
            let mut service = f.ctx(false);
            service.uploaded_blob = Some(fresh.clone());
            let err = dispatch(&service, "docushark_add_file", &json!({
                "docId": "bdoc", "pageId": "no-such-page", "fileName": "new.txt", "blobRef": fresh,
            }))
            .unwrap_err();
            assert!(err.contains(&format!("retry with blobRef=\"{fresh}\"")), "{err}");

            // An attach-only call has no bytes behind it to point at.
            let err = dispatch(&bob(f), "docushark_add_file", &json!({
                "docId": "bdoc", "pageId": "no-such-page", "fileName": "mine.txt", "blobRef": files.mine,
            }))
            .unwrap_err();
            assert!(!err.contains("the file's bytes are stored"), "{err}");
        }
        // END needs the upload field
    }
    // END blob-reference write tests
}
