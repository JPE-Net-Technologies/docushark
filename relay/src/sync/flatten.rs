//! Flatten an authoritative `Y.Doc` back to the persisted JSON snapshot (JP-36).
//!
//! Inverse of [`super::hydration::json_to_ydoc`]. The Y.Doc carries a per-page
//! shape surface (`shapes:<id>` map + `shapeOrder:<id>` array) for **every**
//! canvas page (JP-340), so we merge each page's pair back into its own
//! `pages[id]` object. A page that's live in the Y.Doc but absent from the JSON
//! (a freshly-added tab whose shapes aren't persisted yet) gets a skeleton
//! created for it.
//!
//! Document **`name`** is also written back from the Y.Doc `metadata.title`
//! (CRDT-native rename): renames now propagate through the CRDT like shapes, so
//! the relay must flatten them. To avoid clobbering an out-of-band REST rename
//! (which bumps `modifiedAt` without touching the Y.Doc) with a stale
//! `metadata.title`, we only adopt the title when its `metadata.updatedAt` is at
//! least as new as the stored `modifiedAt`. All other top-level fields are left
//! untouched.
//!
//! Durability is the relay's job here, but the JSON stays the source format:
//! this is what gets written to disk and served on the next load.

use std::collections::HashSet;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{json, Map as JsonMap, Value};
use yrs::types::ToJson;
use yrs::{Any, Doc, ReadTxn, Transact};

/// Merge every page's `shapes:<id>` + `shapeOrder:<id>` surface back into its
/// own `json["pages"][id]`, and bump `json["modifiedAt"]` (JP-340). Returns
/// `false` (writing nothing) when the hydrated active page (`page_id`) is absent
/// from the JSON body — the caller treats that as a divergence and skips.
///
/// `page_id` is no longer the single page we write (we write all of them); it's
/// retained as the divergence sentinel: `snapshot_doc` only calls us when the
/// stored `activePageId` still matches what this handle hydrated, so a missing
/// `pages[page_id]` here means the JSON body has drifted from what we hydrated.
pub fn flatten_into(doc: &Doc, page_id: &str, json: &mut Value) -> bool {
    // Divergence guard (JP-36): bail (write nothing) if the JSON body has no
    // `pages` object or the hydrated active page is gone from it.
    if json
        .get("pages")
        .and_then(Value::as_object)
        .is_none_or(|pages| !pages.contains_key(page_id))
    {
        return false;
    }

    // Grab the metadata handle *before* opening a read txn — calling
    // `get_or_insert_*` while a txn is live deadlocks.
    let metadata = doc.get_or_insert_map("metadata");
    let meta_any = metadata.to_json(&doc.transact());

    // The pages to flatten are exactly the ones this Y.Doc CARRIES — the
    // `shapes:<id>` roots (a freshly-added tab exists only in the Y.Doc until
    // this flatten persists it). A JSON page with no root is a surface this
    // doc's lineage never held — leave it untouched rather than zeroing it
    // (JP-428): a live handle has a root for every hydrated JSON page
    // (`json_to_ydoc` creates them), so this only bites where it should —
    // recovery-point reconstruction (a page created after capture keeps its
    // current content; "absence never erases") and a REST-added page on a
    // resident doc (previously clobbered to `{}` by the next flatten).
    // `shapeOrder:<id>` roots are skipped (distinct prefix).
    let mut page_ids: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    {
        let txn = doc.transact();
        for (name, _) in txn.root_refs() {
            if let Some(pid) = name.strip_prefix("shapes:") {
                if seen.insert(pid.to_string()) {
                    page_ids.push(pid.to_string());
                }
            }
        }
    }

    for pid in &page_ids {
        // Grab the page's handles before its read txn (no nested txns).
        let shapes = doc.get_or_insert_map(format!("shapes:{pid}").as_str());
        let shape_order = doc.get_or_insert_array(format!("shapeOrder:{pid}").as_str());
        let (shapes_any, order_any) = {
            let txn = doc.transact();
            (shapes.to_json(&txn), shape_order.to_json(&txn))
        };
        let shapes_json = any_to_json(&shapes_any);
        let surface_empty = shapes_json.as_object().map(JsonMap::is_empty).unwrap_or(true);

        let pages = json
            .get_mut("pages")
            .and_then(Value::as_object_mut)
            .expect("pages present (checked by the divergence guard)");
        // A live-only page with no shapes is left to `project_canvas_pages_into`
        // (it creates the tab from `canvasPages` meta); only synthesize a page
        // skeleton here when there are actual shapes to persist.
        if !pages.contains_key(pid) && surface_empty {
            continue;
        }
        let page = pages
            .entry(pid.clone())
            .or_insert_with(|| json!({"id": pid, "shapes": {}, "shapeOrder": []}));
        let Some(page) = page.as_object_mut() else {
            continue;
        };
        page.entry("id".to_string())
            .or_insert_with(|| Value::String(pid.clone()));
        // JP-330: dedupe-keep-first + drop orphans so a live array doubled by a
        // dual-origin merge persists clean — the stored doc self-heals here.
        let present = |id: &str| match &shapes_any {
            Any::Map(m) => m.contains_key(id),
            _ => false,
        };
        let deduped = super::dedupe_order(order_string_ids(&order_any), present);
        page.insert("shapes".to_string(), shapes_json);
        page.insert(
            "shapeOrder".to_string(),
            Value::Array(deduped.into_iter().map(Value::String).collect()),
        );
    }

    // CRDT-native rename: adopt `metadata.title` as the document `name`, but
    // only when its `updatedAt` is at least as fresh as the currently-stored
    // `modifiedAt`. A REST rename bumps `modifiedAt` (now) without touching the
    // Y.Doc, so a stale title (older `updatedAt`) is left alone; a CRDT rename
    // bumps `updatedAt` past the last persisted write and wins. Read the stored
    // `modifiedAt` BEFORE we overwrite it below.
    let stored_modified = json.get("modifiedAt").and_then(Value::as_u64).unwrap_or(0);
    let (meta_title, meta_updated) = metadata_title_and_updated(&meta_any);
    let meta_fresh = meta_updated.unwrap_or(0) >= stored_modified;
    if let Some(title) = meta_title {
        if !title.is_empty() && meta_fresh {
            if let Some(obj) = json.as_object_mut() {
                obj.insert("name".to_string(), Value::String(title));
            }
        }
    }

    // Tags (JP-388) live in the same metadata map and follow the same
    // freshness rule as the title: a REST tag save bumps `modifiedAt` without
    // touching the Y.Doc, so a stale CRDT copy must not clobber it. An absent
    // metadata key leaves the body untouched; an explicit empty array removes
    // the body key (the "cleared tags" write).
    if meta_fresh {
        if let Some(tags) = metadata_tags(&meta_any) {
            if let Some(obj) = json.as_object_mut() {
                if tags.is_empty() {
                    obj.remove("tags");
                } else {
                    obj.insert(
                        "tags".to_string(),
                        Value::Array(tags.into_iter().map(Value::String).collect()),
                    );
                }
            }
        }
    }

    if let Some(obj) = json.as_object_mut() {
        obj.insert("modifiedAt".to_string(), Value::from(now_ms()));
    }
    true
}

/// Whether `flattened`, what a flatten made of the body `stored`, says the
/// same (DSK-313): all that differs is the times a flatten stamps, the
/// document's ([`flatten_into`]) and each writing page's
/// ([`project_prose_into`]).
///
/// A document's time ahead of the clock, saved by a device whose clock is
/// fast, is one to put right: kept, it would outrank every rename until the
/// clock caught up.
pub fn says_the_same(stored: &Value, flattened: &Value) -> bool {
    let page = |_: &str, a: &Value, b: &Value| same_entries(a, b, |key, a, b| key == "modifiedAt" || same(a, b));
    let writing = |key: &str, a: &Value, b: &Value| if key == "pages" { same_entries(a, b, page) } else { same(a, b) };
    same_entries(stored, flattened, |key, a, b| match key {
        "modifiedAt" => a.as_u64() <= b.as_u64(),
        "richTextPages" => same_entries(a, b, writing),
        _ => same(a, b),
    })
}

/// Equal values, whichever way a whole number is written: an agent's tools
/// store `80.0`, a flatten writes `80`.
fn same(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => x == y || (x.is_f64() != y.is_f64() && x.as_f64() == y.as_f64()),
        (Value::Array(x), Value::Array(y)) => x.len() == y.len() && x.iter().zip(y).all(|(x, y)| same(x, y)),
        (Value::Object(_), Value::Object(_)) => same_entries(a, b, |_, x, y| same(x, y)),
        _ => a == b,
    }
}

/// Two objects with the same keys, their values compared by `alike`. Anything
/// else is compared as it is.
fn same_entries(a: &Value, b: &Value, alike: impl Fn(&str, &Value, &Value) -> bool) -> bool {
    match (a, b) {
        (Value::Object(a), Value::Object(b)) => {
            a.len() == b.len() && a.iter().all(|(key, value)| b.get(key).is_some_and(|other| alike(key, value, other)))
        }
        _ => a == b,
    }
}

/// Extract `(title, updatedAt)` from the Y.Doc `metadata` map's JSON form.
/// `updatedAt` is a Yjs number (`f64` ms) coerced to `u64` for comparison with
/// the JSON `modifiedAt`.
fn metadata_title_and_updated(meta_any: &Any) -> (Option<String>, Option<u64>) {
    let Any::Map(map) = meta_any else {
        return (None, None);
    };
    let title = match map.get("title") {
        Some(Any::String(s)) => Some(s.to_string()),
        _ => None,
    };
    let updated = match map.get("updatedAt") {
        Some(Any::Number(n)) if n.is_finite() && *n >= 0.0 => Some(*n as u64),
        _ => None,
    };
    (title, updated)
}

/// Extract `tags` from the Y.Doc `metadata` map's JSON form (JP-388).
/// `None` = the key was never written (leave the body alone); `Some(vec![])` =
/// an explicit cleared list. Non-string members are dropped.
fn metadata_tags(meta_any: &Any) -> Option<Vec<String>> {
    let Any::Map(map) = meta_any else {
        return None;
    };
    match map.get("tags") {
        Some(Any::Array(items)) => Some(
            items
                .iter()
                .filter_map(|t| match t {
                    Any::String(s) => Some(s.to_string()),
                    _ => None,
                })
                .collect(),
        ),
        _ => None,
    }
}

/// Project live prose pages (`(page_id, html)`, from the Y.Doc `prose:*`
/// fragments) into `json["richTextPages"]` (JP-201 Slice 3). A **read
/// projection only**: it overlays each live page's `content` (creating the
/// `richTextPages` structure + a default entry for a live-only page) and
/// preserves any existing `name`/`order` (that metadata isn't CRDT-synced).
/// This write projection pairs with [`super::hydration::json_prose_to_ydoc`],
/// which seeds the Y.Doc *from* `richTextPages` on a JSON rebuild — so prose
/// survives a full evict/rehydrate cycle even without a binary sidecar (the
/// sidecar is still preferred when present, preserving CRDT identity).
///
/// No-op when there's no live prose, so a shape-only flatten leaves any
/// existing (e.g. MCP-authored) `richTextPages` untouched.
pub fn project_prose_into(pages: &[(String, String)], json: &mut Value) {
    if pages.is_empty() {
        return;
    }
    let now = now_ms();
    let Some(obj) = json.as_object_mut() else {
        return;
    };
    let rtp = obj
        .entry("richTextPages")
        .or_insert_with(|| json!({"pages": {}, "pageOrder": []}));
    let Some(rtp) = rtp.as_object_mut() else {
        return;
    };

    // Content overlay (create a default entry for a live-only page).
    let pages_map = rtp.entry("pages").or_insert_with(|| json!({}));
    if let Some(pages_map) = pages_map.as_object_mut() {
        for (i, (id, html)) in pages.iter().enumerate() {
            let page = pages_map
                .entry(id.clone())
                .or_insert_with(|| json!({"id": id, "name": "Untitled", "order": i, "createdAt": now}));
            if let Some(page) = page.as_object_mut() {
                page.entry("id").or_insert_with(|| Value::String(id.clone()));
                page.insert("content".to_string(), Value::String(html.clone()));
                page.insert("modifiedAt".to_string(), Value::from(now));
            }
        }
    }

    // Ensure each live page id appears in `pageOrder` (append unknowns; keep the
    // existing order — names/order are owned by the client, best-effort here).
    let order = rtp.entry("pageOrder").or_insert_with(|| json!([]));
    if let Some(order) = order.as_array_mut() {
        for (id, _) in pages {
            if !order.iter().any(|v| v.as_str() == Some(id.as_str())) {
                order.push(Value::String(id.clone()));
            }
        }
    }
}

/// Clear `richTextPages` content for pages whose `prose:<id>` root EXISTS in
/// the Y.Doc but is empty (JP-428). Pairs with [`project_prose_into`], which
/// only overlays non-empty fragments: an existing-but-empty root means the
/// content was deleted in this doc's CRDT lineage (a live page is never truly
/// empty — the editor keeps a placeholder paragraph), so the JSON must not
/// keep resurrecting the old text. Pages with NO root are untouched —
/// absence never erases (a recovery point predating the page, or MCP-authored
/// prose the Y.Doc never held).
pub fn clear_prose_content_for(empty_ids: &[String], json: &mut Value) {
    if empty_ids.is_empty() {
        return;
    }
    let Some(pages_map) = json
        .get_mut("richTextPages")
        .and_then(|r| r.get_mut("pages"))
        .and_then(Value::as_object_mut)
    else {
        return;
    };
    let now = now_ms();
    for id in empty_ids {
        if let Some(page) = pages_map.get_mut(id.as_str()).and_then(Value::as_object_mut) {
            let had_content = page
                .get("content")
                .and_then(Value::as_str)
                .is_some_and(|c| !c.trim().is_empty());
            if had_content {
                page.insert("content".to_string(), Value::String(String::new()));
                page.insert("modifiedAt".to_string(), Value::from(now));
            }
        }
    }
}

/// Project the live reference library — `references` `Y.Map` (id → CSLItem) +
/// `referenceOrder` `Y.Array` + `metadata.citationStyle` — into
/// `json["references"] = {items, itemOrder, style}` (JP-89). The write
/// projection paired with [`super::hydration::json_references_to_ydoc`]: the
/// relay owns the library in the authoritative `Y.Doc`, so every flatten
/// re-asserts the merged set. An empty map writes an empty library (a real
/// "all deleted"), **except** we never synthesize a `references` field for a doc
/// that never had one (pre-JP-89 back-compat).
pub fn project_references_into(doc: &Doc, json: &mut Value) {
    let references = doc.get_or_insert_map("references");
    let reference_order = doc.get_or_insert_array("referenceOrder");
    let metadata = doc.get_or_insert_map("metadata");

    let (refs_any, order_any, meta_any) = {
        let txn = doc.transact();
        (references.to_json(&txn), reference_order.to_json(&txn), metadata.to_json(&txn))
    };

    let items = any_to_json(&refs_any);
    let is_empty = items.as_object().map(JsonMap::is_empty).unwrap_or(true);
    // Back-compat: leave a doc that never had a library without one.
    if is_empty && json.get("references").is_none() {
        return;
    }

    let style = match &meta_any {
        Any::Map(m) => match m.get("citationStyle") {
            Some(Any::String(s)) => Some(s.to_string()),
            _ => None,
        },
        _ => None,
    };

    if let Some(obj) = json.as_object_mut() {
        let mut lib = JsonMap::new();
        // JP-337: dedupe-keep-first + drop orphans so a live `referenceOrder`
        // doubled by a dual-origin merge persists clean (mirrors shapeOrder).
        let order_ids = order_string_ids(&order_any);
        let present = |id: &str| match &refs_any {
            Any::Map(m) => m.contains_key(id),
            _ => false,
        };
        let deduped = super::dedupe_order(order_ids, present);
        lib.insert("items".to_string(), items);
        lib.insert(
            "itemOrder".to_string(),
            Value::Array(deduped.into_iter().map(Value::String).collect()),
        );
        if let Some(style) = style {
            lib.insert("style".to_string(), Value::String(style));
        }
        obj.insert("references".to_string(), Value::Object(lib));
    }
}

/// Project the live field library — `fields` `Y.Map` (name → Field) +
/// `fieldOrder` `Y.Array` — into `json["fields"] = {fields, order}` (Phase 3c).
/// The write projection paired with [`super::hydration::json_fields_to_ydoc`]:
/// the relay owns the library in the authoritative `Y.Doc`, so every flatten
/// re-asserts the merged set. An empty map writes an empty library (a real "all
/// deleted"), **except** we never synthesize a `fields` field for a doc that
/// never had one (back-compat for pre-Phase-3 documents).
pub fn project_fields_into(doc: &Doc, json: &mut Value) {
    let fields = doc.get_or_insert_map("fields");
    let field_order = doc.get_or_insert_array("fieldOrder");

    let (fields_any, order_any) = {
        let txn = doc.transact();
        (fields.to_json(&txn), field_order.to_json(&txn))
    };

    let items = any_to_json(&fields_any);
    let is_empty = items.as_object().map(JsonMap::is_empty).unwrap_or(true);
    // Back-compat: leave a doc that never had a library without one.
    if is_empty && json.get("fields").is_none() {
        return;
    }

    if let Some(obj) = json.as_object_mut() {
        let mut lib = JsonMap::new();
        // JP-337: dedupe-keep-first + drop orphans so a live `fieldOrder` doubled
        // by a dual-origin merge persists clean (mirrors shapeOrder).
        let order_ids = order_string_ids(&order_any);
        let present = |name: &str| match &fields_any {
            Any::Map(m) => m.contains_key(name),
            _ => false,
        };
        let deduped = super::dedupe_order(order_ids, present);
        lib.insert("fields".to_string(), items);
        lib.insert(
            "order".to_string(),
            Value::Array(deduped.into_iter().map(Value::String).collect()),
        );
        obj.insert("fields".to_string(), Value::Object(lib));
    }
}

/// Project the live prose page LIST — `prosePages` `Y.Map` (id → metadata) +
/// `prosePageOrder` `Y.Array` — into `json["richTextPages"].{pages,pageOrder}`
/// (JP-339). The write projection paired with
/// [`super::hydration::json_prose_pages_to_ydoc`]: the relay owns the page list
/// in the authoritative `Y.Doc`, so every flatten re-asserts the merged set
/// (live MCP/peer add/rename/reorder/delete).
///
/// Runs AFTER [`project_prose_into`] (the content overlay) so each page's
/// `content` is already in place; this merges only the tab METADATA
/// (name/color/order/timestamps) and **never touches `content`**. Pages present
/// in JSON but absent from the map are pruned (a propagated delete);
/// `activePageId` is repointed if it was the pruned page.
///
/// **Empty map ⇒ no-op.** Unlike references/fields, a prose doc always keeps ≥1
/// page (the "never delete the last page" invariant), so an empty `prosePages`
/// is never a legitimate "all deleted" — it means the relay carries no
/// authoritative list (e.g. a pre-feature sidecar that somehow skipped
/// hydration). Leaving the JSON (incl. the content overlay) intact is the safe
/// choice; we never wipe the page list off an empty map.
pub fn project_prose_pages_into(doc: &Doc, json: &mut Value) {
    let prose_pages = doc.get_or_insert_map("prosePages");
    let prose_page_order = doc.get_or_insert_array("prosePageOrder");

    let (pages_any, order_any) = {
        let txn = doc.transact();
        (prose_pages.to_json(&txn), prose_page_order.to_json(&txn))
    };

    let Any::Map(meta_map) = &pages_any else {
        return;
    };
    if meta_map.is_empty() {
        return;
    }

    let Some(obj) = json.as_object_mut() else {
        return;
    };
    let rtp = obj
        .entry("richTextPages")
        .or_insert_with(|| json!({"pages": {}, "pageOrder": []}));
    let Some(rtp) = rtp.as_object_mut() else {
        return;
    };

    // Merge each page's metadata, preserving its `content` (set by
    // `project_prose_into`); create the entry if it's live-only.
    let pages_map = rtp.entry("pages").or_insert_with(|| json!({}));
    if let Some(pages_map) = pages_map.as_object_mut() {
        for (id, meta) in meta_map.iter() {
            let Any::Map(fields) = meta else { continue };
            let page = pages_map
                .entry(id.clone())
                .or_insert_with(|| json!({"id": id, "content": ""}));
            if let Some(page) = page.as_object_mut() {
                for (k, v) in fields.iter() {
                    if k == "content" {
                        continue; // never overwrite content with metadata
                    }
                    page.insert(k.clone(), any_to_json(v));
                }
            }
        }
        // Prune pages the authoritative map no longer contains (a delete).
        pages_map.retain(|id, _| meta_map.contains_key(id.as_str()));
    }

    // Rewrite `pageOrder` from the deduped order array, dropping orphans.
    let order_ids = order_string_ids(&order_any);
    let present = |id: &str| meta_map.contains_key(id);
    let deduped = super::dedupe_order(order_ids, present);
    // Repoint a now-orphaned activePageId to the first surviving page.
    if let Some(active) = rtp.get("activePageId").and_then(Value::as_str) {
        if !deduped.iter().any(|id| id == active) {
            if let Some(first) = deduped.first() {
                rtp.insert("activePageId".to_string(), Value::String(first.clone()));
            }
        }
    }
    rtp.insert(
        "pageOrder".to_string(),
        Value::Array(deduped.into_iter().map(Value::String).collect()),
    );
}

/// Project the live canvas page LIST — `canvasPages` `Y.Map` (id → metadata) +
/// `canvasPageOrder` `Y.Array` — into `json`'s top-level `pages` + `pageOrder`
/// (JP-339). The write projection paired with
/// [`super::hydration::json_canvas_pages_to_ydoc`]: the relay owns the page list
/// in the authoritative `Y.Doc`, so every flatten re-asserts the merged set (live
/// MCP/peer add/rename/reorder/delete).
///
/// Merges only the tab METADATA (name/timestamps) into each `pages[id]`,
/// **never** touching `shapes`/`shapeOrder` — the active page's shapes are
/// already written by [`flatten_into`] (which runs first), and a non-active
/// page's shapes stay as the JSON snapshot has them. Pages present in JSON but
/// absent from the map are pruned (a delete); a pruned `activePageId` is
/// repointed to the first survivor.
///
/// **Empty map ⇒ no-op** (mirrors the prose page-list projection): a canvas doc
/// always keeps ≥1 page, so an empty `canvasPages` is never a legitimate "all
/// deleted" — it means the relay carries no authoritative list. We never wipe the
/// page list off an empty map.
pub fn project_canvas_pages_into(doc: &Doc, json: &mut Value) {
    let canvas_pages = doc.get_or_insert_map("canvasPages");
    let canvas_page_order = doc.get_or_insert_array("canvasPageOrder");

    let (pages_any, order_any) = {
        let txn = doc.transact();
        (canvas_pages.to_json(&txn), canvas_page_order.to_json(&txn))
    };

    let Any::Map(meta_map) = &pages_any else {
        return;
    };
    if meta_map.is_empty() {
        return;
    }

    let Some(obj) = json.as_object_mut() else {
        return;
    };

    // Merge each page's metadata, preserving its shapes; create an empty skeleton
    // if it's live-only (a new tab whose shapes aren't in the active surface yet).
    let pages_map = obj.entry("pages").or_insert_with(|| json!({}));
    if let Some(pages_map) = pages_map.as_object_mut() {
        for (id, meta) in meta_map.iter() {
            let Any::Map(fields) = meta else { continue };
            let page = pages_map
                .entry(id.clone())
                .or_insert_with(|| json!({"id": id, "shapes": {}, "shapeOrder": []}));
            if let Some(page) = page.as_object_mut() {
                for (k, v) in fields.iter() {
                    if k == "shapes" || k == "shapeOrder" {
                        continue; // never overwrite a page's diagram with metadata
                    }
                    page.insert(k.clone(), any_to_json(v));
                }
            }
        }
        pages_map.retain(|id, _| meta_map.contains_key(id.as_str()));
    }

    // Rewrite top-level `pageOrder` from the deduped order array.
    let order_ids = order_string_ids(&order_any);
    let present = |id: &str| meta_map.contains_key(id);
    let deduped = super::dedupe_order(order_ids, present);
    // Repoint a now-orphaned activePageId to the first surviving page.
    if let Some(active) = obj.get("activePageId").and_then(Value::as_str) {
        if !deduped.iter().any(|id| id == active) {
            if let Some(first) = deduped.first() {
                obj.insert("activePageId".to_string(), Value::String(first.clone()));
            }
        }
    }
    obj.insert(
        "pageOrder".to_string(),
        Value::Array(deduped.into_iter().map(Value::String).collect()),
    );
}

/// Borrow the string ids out of an order `Any::Array` (e.g. `shapeOrder` /
/// `fieldOrder` / `referenceOrder`), skipping any non-string entries. Pairs with
/// [`super::dedupe_order`] for the flatten-side dedupe.
fn order_string_ids(order_any: &Any) -> Vec<&str> {
    match order_any {
        Any::Array(arr) => arr
            .iter()
            .filter_map(|a| match a {
                Any::String(s) => Some(s.as_ref()),
                _ => None,
            })
            .collect(),
        _ => Vec::new(),
    }
}

/// Convert a yrs `Any` into a `serde_json::Value` — the inverse of
/// `hydration::json_to_any`. Integral numbers are emitted as JSON integers so
/// a shape's `x: 10` round-trips as `10` rather than `10.0`.
pub(crate) fn any_to_json(any: &Any) -> Value {
    match any {
        Any::Null | Any::Undefined => Value::Null,
        Any::Bool(b) => Value::Bool(*b),
        Any::Number(n) => number_to_json(*n),
        Any::BigInt(i) => Value::from(*i),
        Any::String(s) => Value::String(s.to_string()),
        Any::Buffer(bytes) => Value::Array(bytes.iter().map(|b| Value::from(*b)).collect()),
        Any::Array(items) => Value::Array(items.iter().map(any_to_json).collect()),
        Any::Map(map) => {
            let obj: JsonMap<String, Value> = map
                .iter()
                .map(|(k, v)| (k.clone(), any_to_json(v)))
                .collect();
            Value::Object(obj)
        }
    }
}

/// Yjs numbers are all `f64`; emit whole values as JSON integers so they match
/// how the client/JSON stored them, falling back to a float otherwise.
fn number_to_json(n: f64) -> Value {
    if n.is_finite() && n.fract() == 0.0 && n >= i64::MIN as f64 && n <= i64::MAX as f64 {
        Value::from(n as i64)
    } else {
        serde_json::Number::from_f64(n)
            .map(Value::Number)
            .unwrap_or(Value::Null)
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::hydration::json_to_ydoc;
    use serde_json::json;
    use yrs::{Any, Array, Doc, Map, Transact};

    fn multi_page() -> Value {
        json!({
            "id": "doc-1", "name": "Doc", "activePageId": "p1",
            "createdAt": 1, "modifiedAt": 2, "pageOrder": ["p1", "p2"],
            "pages": {
                "p1": {"id": "p1", "name": "One", "shapes": {"s1": {"id": "s1"}}, "shapeOrder": ["s1"]},
                "p2": {"id": "p2", "name": "Two", "shapes": {"s9": {"id": "s9"}}, "shapeOrder": ["s9"]}
            }
        })
    }

    /// JP-340 (A1, repro-first): an edit made on a page OTHER than the hydrated
    /// active page must land on THAT page — never contaminate the hydrated page.
    /// A client viewing p2 writes a shape into the `shapes:p2` surface; flatten
    /// (hydrated on p1) must persist it to `pages.p2`, not `pages.p1`.
    ///
    /// RED today: `flatten_into` only reads the single `shapes` root and writes it
    /// to the active page, ignoring `shapes:p2` entirely — so `s2` lands nowhere.
    /// GREEN after the per-page fix: flatten loops every page's `shapes:<id>`.
    #[test]
    fn jp340_offpage_edit_does_not_contaminate_active_page() {
        let snapshot = json!({
            "id": "d", "activePageId": "p1", "pageOrder": ["p1", "p2"],
            "pages": {
                "p1": {"id": "p1", "shapes": {}, "shapeOrder": []},
                "p2": {"id": "p2", "shapes": {}, "shapeOrder": []}
            }
        });
        let doc = Doc::new();
        json_to_ydoc(&snapshot, &doc);

        // A client viewing p2 adds shape `s2` → its edit lands in the p2 surface.
        let shapes_p2 = doc.get_or_insert_map("shapes:p2");
        let order_p2 = doc.get_or_insert_array("shapeOrder:p2");
        {
            let mut txn = doc.transact_mut();
            shapes_p2.insert(
                &mut txn,
                "s2",
                super::super::hydration::json_to_any(&json!({"id": "s2"})),
            );
            order_p2.push_back(&mut txn, Any::String("s2".into()));
        }

        let mut json = snapshot.clone();
        assert!(flatten_into(&doc, "p1", &mut json)); // hydrated on p1

        assert!(
            json["pages"]["p2"]["shapes"].get("s2").is_some(),
            "the off-page edit must land on p2"
        );
        assert!(
            json["pages"]["p1"]["shapes"].get("s2").is_none(),
            "the off-page edit must NOT contaminate the hydrated page p1"
        );
    }

    /// JP-340: flatten writes EVERY page's surface back to its own page — an edit
    /// on p1 AND an edit on p2 both persist, each to the right page, with the
    /// pages' own fields preserved.
    #[test]
    fn flattens_all_pages() {
        let doc = Doc::new();
        json_to_ydoc(&multi_page(), &doc);

        // Mutate p1's surface (add a shape with an integer coordinate)…
        let shapes_p1 = doc.get_or_insert_map("shapes:p1");
        let order_p1 = doc.get_or_insert_array("shapeOrder:p1");
        // …and p2's surface independently.
        let shapes_p2 = doc.get_or_insert_map("shapes:p2");
        let order_p2 = doc.get_or_insert_array("shapeOrder:p2");
        {
            let mut txn = doc.transact_mut();
            let shape = Any::Map(std::sync::Arc::new(std::collections::HashMap::from([
                ("id".to_string(), Any::String("s2".into())),
                ("x".to_string(), Any::Number(10.0)),
            ])));
            shapes_p1.insert(&mut txn, "s2", shape);
            order_p1.push_back(&mut txn, Any::String("s2".into()));
            shapes_p2.insert(&mut txn, "s10", Any::Map(std::sync::Arc::new(
                std::collections::HashMap::from([("id".to_string(), Any::String("s10".into()))]),
            )));
            order_p2.push_back(&mut txn, Any::String("s10".into()));
        }

        let mut json = multi_page();
        assert!(flatten_into(&doc, "p1", &mut json));

        let p1 = &json["pages"]["p1"];
        assert!(p1["shapes"].get("s1").is_some(), "kept original shape");
        assert!(p1["shapes"].get("s2").is_some(), "added shape persisted");
        // Integer coordinate round-trips as an integer, not 10.0.
        assert_eq!(p1["shapes"]["s2"]["x"], json!(10));
        assert_eq!(p1["shapeOrder"], json!(["s1", "s2"]));
        assert_eq!(p1["name"], json!("One"), "page's own fields survive");

        // p2's independent edit landed on p2, never on p1; its original survives.
        let p2 = &json["pages"]["p2"];
        assert!(p2["shapes"].get("s9").is_some(), "p2 original kept");
        assert!(p2["shapes"].get("s10").is_some(), "p2 edit persisted to p2");
        assert!(p1["shapes"].get("s10").is_none(), "p2 edit did NOT contaminate p1");
        assert_eq!(p2["shapeOrder"], json!(["s9", "s10"]));
        assert_eq!(p2["name"], json!("Two"), "p2's own fields survive");
        assert!(json["modifiedAt"].as_u64().unwrap() > 2);
    }

    /// JP-340: a page that's live in the Y.Doc but absent from the JSON body
    /// (a freshly-added tab) is created as a skeleton carrying its shapes, so a
    /// just-added page's first edit isn't dropped on flatten.
    #[test]
    fn flattens_live_only_page_into_a_skeleton() {
        let doc = Doc::new();
        json_to_ydoc(&multi_page(), &doc);

        // A new page "p3" exists only as a live surface (no JSON page yet).
        let shapes_p3 = doc.get_or_insert_map("shapes:p3");
        let order_p3 = doc.get_or_insert_array("shapeOrder:p3");
        {
            let mut txn = doc.transact_mut();
            shapes_p3.insert(&mut txn, "s3", Any::Map(std::sync::Arc::new(
                std::collections::HashMap::from([("id".to_string(), Any::String("s3".into()))]),
            )));
            order_p3.push_back(&mut txn, Any::String("s3".into()));
        }

        let mut json = multi_page(); // has p1, p2 only
        assert!(flatten_into(&doc, "p1", &mut json));
        assert_eq!(json["pages"]["p3"]["id"], json!("p3"), "live-only page skeletoned");
        assert!(json["pages"]["p3"]["shapes"].get("s3").is_some(), "its shape persisted");
        assert_eq!(json["pages"]["p3"]["shapeOrder"], json!(["s3"]));
    }

    /// JP-330 self-heal: a live `shapeOrder` doubled by a dual-origin merge
    /// flattens to a deduped (keep-first) order with orphans dropped, so the
    /// persisted JSON — the canonical stored copy — is always clean.
    #[test]
    fn jp330_flatten_dedupes_doubled_order() {
        let doc = Doc::new();
        let shapes = doc.get_or_insert_map("shapes:p1");
        let order = doc.get_or_insert_array("shapeOrder:p1");
        {
            let mut txn = doc.transact_mut();
            for id in ["s1", "s2"] {
                shapes.insert(
                    &mut txn,
                    id,
                    Any::Map(std::sync::Arc::new(std::collections::HashMap::from([(
                        "id".to_string(),
                        Any::String(id.into()),
                    )]))),
                );
            }
            // Doubled order + an orphan id with no backing shape.
            for id in ["s1", "s2", "s1", "s2", "ghost"] {
                order.push_back(&mut txn, Any::String(id.into()));
            }
        }

        let mut json = json!({"pages": {"p1": {"id": "p1", "name": "One"}}, "modifiedAt": 0});
        assert!(flatten_into(&doc, "p1", &mut json));
        assert_eq!(
            json["pages"]["p1"]["shapeOrder"],
            json!(["s1", "s2"]),
            "deduped keep-first; 'ghost' orphan dropped"
        );
    }

    #[test]
    fn crdt_rename_flattens_to_name() {
        let doc = Doc::new();
        json_to_ydoc(&multi_page(), &doc); // metadata.title="Doc", updatedAt=2

        // Simulate a CRDT rename: a fresher metadata.title + updatedAt.
        let metadata = doc.get_or_insert_map("metadata");
        {
            let mut txn = doc.transact_mut();
            metadata.insert(&mut txn, "title", Any::String("Renamed".into()));
            metadata.insert(&mut txn, "updatedAt", Any::Number(100.0));
        }

        let mut json = multi_page(); // name="Doc", modifiedAt=2
        assert!(flatten_into(&doc, "p1", &mut json));
        assert_eq!(json["name"], json!("Renamed"), "CRDT rename is flattened into name");
    }

    #[test]
    fn stale_title_does_not_clobber_rest_rename() {
        let doc = Doc::new();
        json_to_ydoc(&multi_page(), &doc); // metadata.title="Doc", updatedAt=2

        // The stored doc was renamed out-of-band (REST): a fresher modifiedAt
        // than the Y.Doc title's updatedAt. The stale CRDT title must not win.
        let mut json = multi_page();
        json["name"] = json!("RestName");
        json["modifiedAt"] = json!(1000);
        assert!(flatten_into(&doc, "p1", &mut json));
        assert_eq!(json["name"], json!("RestName"), "stale title did not clobber the REST rename");
    }

    #[test]
    fn crdt_tags_flatten_to_body() {
        let doc = Doc::new();
        json_to_ydoc(&multi_page(), &doc);

        // Simulate a CRDT tag edit: fresh metadata.tags + updatedAt.
        let metadata = doc.get_or_insert_map("metadata");
        {
            let mut txn = doc.transact_mut();
            metadata.insert(
                &mut txn,
                "tags",
                Any::Array(vec![Any::String("alpha".into()), Any::String("beta".into())].into()),
            );
            metadata.insert(&mut txn, "updatedAt", Any::Number(100.0));
        }

        let mut json = multi_page(); // modifiedAt=2
        assert!(flatten_into(&doc, "p1", &mut json));
        assert_eq!(json["tags"], json!(["alpha", "beta"]), "CRDT tags flattened into body");
    }

    #[test]
    fn crdt_cleared_tags_remove_body_key() {
        let doc = Doc::new();
        let mut seeded = multi_page();
        seeded["tags"] = json!(["old"]);
        json_to_ydoc(&seeded, &doc);

        // A fresh explicit empty list is the "cleared tags" write.
        let metadata = doc.get_or_insert_map("metadata");
        {
            let mut txn = doc.transact_mut();
            metadata.insert(&mut txn, "tags", Any::Array(Vec::<Any>::new().into()));
            metadata.insert(&mut txn, "updatedAt", Any::Number(100.0));
        }

        let mut json = seeded.clone();
        assert!(flatten_into(&doc, "p1", &mut json));
        assert!(json.get("tags").is_none(), "cleared tags remove the body key");
    }

    #[test]
    fn stale_tags_do_not_clobber_rest_tag_save() {
        let doc = Doc::new();
        let mut hydrated = multi_page();
        hydrated["tags"] = json!(["old"]);
        json_to_ydoc(&hydrated, &doc); // metadata.tags=["old"], updatedAt=2

        // The stored doc's tags were changed out-of-band (REST): fresher
        // modifiedAt than the Y.Doc metadata. The stale CRDT tags must not win.
        let mut json = multi_page();
        json["tags"] = json!(["rest-fresh"]);
        json["modifiedAt"] = json!(1000);
        assert!(flatten_into(&doc, "p1", &mut json));
        assert_eq!(
            json["tags"],
            json!(["rest-fresh"]),
            "stale CRDT tags did not clobber the REST tag save"
        );
    }

    #[test]
    fn absent_metadata_tags_leave_body_untouched() {
        let doc = Doc::new();
        json_to_ydoc(&multi_page(), &doc); // no tags anywhere

        // Body carries tags the Y.Doc never saw (metadata key absent): a fresh
        // rename must not strip them (absent ≠ cleared).
        let metadata = doc.get_or_insert_map("metadata");
        {
            let mut txn = doc.transact_mut();
            metadata.insert(&mut txn, "title", Any::String("Renamed".into()));
            metadata.insert(&mut txn, "updatedAt", Any::Number(100.0));
        }
        let mut json = multi_page();
        json["tags"] = json!(["body-only"]);
        assert!(flatten_into(&doc, "p1", &mut json));
        assert_eq!(json["name"], json!("Renamed"));
        assert_eq!(json["tags"], json!(["body-only"]), "absent metadata tags left body alone");
    }

    #[test]
    fn missing_page_skips() {
        let doc = Doc::new();
        json_to_ydoc(&multi_page(), &doc);
        let mut json = multi_page();
        assert!(!flatten_into(&doc, "does-not-exist", &mut json));
        // Nothing written.
        assert_eq!(json["pages"]["p1"]["shapeOrder"], json!(["s1"]));
    }

    #[test]
    fn projects_prose_content_preserving_metadata() {
        let mut json = json!({
            "id": "d",
            "richTextPages": {
                "pageOrder": ["rt1"],
                "pages": {"rt1": {"id": "rt1", "name": "Page 1", "order": 0, "content": "<p></p>"}}
            }
        });
        project_prose_into(&[("rt1".to_string(), "<p>typed</p>".to_string())], &mut json);
        assert_eq!(json["richTextPages"]["pages"]["rt1"]["content"], "<p>typed</p>");
        assert_eq!(json["richTextPages"]["pages"]["rt1"]["name"], "Page 1", "name preserved");
        assert_eq!(json["richTextPages"]["pageOrder"], json!(["rt1"]));
    }

    #[test]
    fn projects_live_only_page_with_defaults() {
        let mut json = json!({"id": "d"}); // no richTextPages at all
        project_prose_into(&[("rtX".to_string(), "<p>new</p>".to_string())], &mut json);
        assert_eq!(json["richTextPages"]["pages"]["rtX"]["content"], "<p>new</p>");
        assert_eq!(json["richTextPages"]["pages"]["rtX"]["name"], "Untitled");
        assert_eq!(json["richTextPages"]["pageOrder"], json!(["rtX"]));
    }

    #[test]
    fn empty_prose_is_a_noop() {
        let mut json = json!({
            "id": "d",
            "richTextPages": {"pageOrder": ["rt1"], "pages": {"rt1": {"content": "<p>keep</p>"}}}
        });
        project_prose_into(&[], &mut json);
        assert_eq!(json["richTextPages"]["pages"]["rt1"]["content"], "<p>keep</p>");
    }

    // ---- JP-89: reference library projection ----

    fn doc_with_refs() -> Doc {
        use yrs::{Array, Map};
        let doc = Doc::new();
        let refs = doc.get_or_insert_map("references");
        let order = doc.get_or_insert_array("referenceOrder");
        let meta = doc.get_or_insert_map("metadata");
        let mut txn = doc.transact_mut();
        refs.insert(&mut txn, "knuth1997", super::super::hydration::json_to_any(&json!({"id": "knuth1997", "type": "book"})));
        order.push_back(&mut txn, Any::String("knuth1997".into()));
        meta.insert(&mut txn, "citationStyle", Any::String("chicago".into()));
        drop(txn);
        doc
    }

    #[test]
    fn project_references_round_trips_items_order_style() {
        let doc = doc_with_refs();
        let mut json = json!({"id": "d"});
        project_references_into(&doc, &mut json);
        assert_eq!(json["references"]["itemOrder"], json!(["knuth1997"]));
        assert_eq!(json["references"]["items"]["knuth1997"]["type"], json!("book"));
        assert_eq!(json["references"]["style"], json!("chicago"));
    }

    /// JP-337: a live `referenceOrder` doubled by a dual-origin merge (plus an
    /// orphan id) flattens to a deduped keep-first order, so the stored snapshot
    /// self-heals — mirrors `jp330_flatten_dedupes_doubled_order` for shapes.
    #[test]
    fn jp337_flatten_dedupes_doubled_reference_order() {
        let doc = Doc::new();
        let refs = doc.get_or_insert_map("references");
        let order = doc.get_or_insert_array("referenceOrder");
        {
            let mut txn = doc.transact_mut();
            for id in ["a", "b"] {
                refs.insert(&mut txn, id, super::super::hydration::json_to_any(&json!({"id": id})));
            }
            for id in ["a", "b", "a", "b", "ghost"] {
                order.push_back(&mut txn, Any::String(id.into()));
            }
        }
        let mut json = json!({"id": "d"});
        project_references_into(&doc, &mut json);
        assert_eq!(
            json["references"]["itemOrder"],
            json!(["a", "b"]),
            "deduped keep-first; 'ghost' orphan dropped"
        );
    }

    #[test]
    fn project_references_skips_synthesizing_for_pre_jp89_docs() {
        // Empty Y.Doc library + a doc that never had a `references` field → leave
        // it absent (back-compat), never write an empty library.
        let doc = Doc::new();
        let mut json = json!({"id": "d"});
        project_references_into(&doc, &mut json);
        assert!(json.get("references").is_none());
    }

    #[test]
    fn project_references_writes_empty_on_full_deletion() {
        // A doc that HAD a library, now emptied in the Y.Doc → write the empty set
        // (a real "all deleted"), not the stale JSON.
        let doc = Doc::new();
        let mut json = json!({"id": "d", "references": {"items": {"x": {"id": "x"}}, "itemOrder": ["x"]}});
        project_references_into(&doc, &mut json);
        assert_eq!(json["references"]["items"], json!({}));
        assert_eq!(json["references"]["itemOrder"], json!([]));
    }

    // ---- Phase 3c: field library projection ----

    fn doc_with_fields() -> Doc {
        use yrs::{Array, Map};
        let doc = Doc::new();
        let fields = doc.get_or_insert_map("fields");
        let order = doc.get_or_insert_array("fieldOrder");
        let mut txn = doc.transact_mut();
        fields.insert(&mut txn, "Company", super::super::hydration::json_to_any(&json!({"name": "Company", "value": "Acme"})));
        order.push_back(&mut txn, Any::String("Company".into()));
        drop(txn);
        doc
    }

    #[test]
    fn project_fields_round_trips_fields_and_order() {
        let doc = doc_with_fields();
        let mut json = json!({"id": "d"});
        project_fields_into(&doc, &mut json);
        assert_eq!(json["fields"]["order"], json!(["Company"]));
        assert_eq!(json["fields"]["fields"]["Company"]["value"], json!("Acme"));
    }

    /// JP-337: a live `fieldOrder` doubled by a dual-origin merge (the set_fields
    /// 9 → 18 bug) flattens to a deduped keep-first order with orphans dropped.
    #[test]
    fn jp337_flatten_dedupes_doubled_field_order() {
        let doc = Doc::new();
        let fields = doc.get_or_insert_map("fields");
        let order = doc.get_or_insert_array("fieldOrder");
        {
            let mut txn = doc.transact_mut();
            for name in ["Project", "Owner"] {
                fields.insert(
                    &mut txn,
                    name,
                    super::super::hydration::json_to_any(&json!({"name": name, "value": "x"})),
                );
            }
            for name in ["Project", "Owner", "Project", "Owner", "ghost"] {
                order.push_back(&mut txn, Any::String(name.into()));
            }
        }
        let mut json = json!({"id": "d"});
        project_fields_into(&doc, &mut json);
        assert_eq!(
            json["fields"]["order"],
            json!(["Project", "Owner"]),
            "deduped keep-first; 'ghost' orphan dropped"
        );
    }

    #[test]
    fn project_fields_skips_synthesizing_for_pre_phase3_docs() {
        let doc = Doc::new();
        let mut json = json!({"id": "d"});
        project_fields_into(&doc, &mut json);
        assert!(json.get("fields").is_none());
    }

    #[test]
    fn project_fields_writes_empty_on_full_deletion() {
        let doc = Doc::new();
        let mut json = json!({"id": "d", "fields": {"fields": {"X": {"name": "X", "value": "1"}}, "order": ["X"]}});
        project_fields_into(&doc, &mut json);
        assert_eq!(json["fields"]["fields"], json!({}));
        assert_eq!(json["fields"]["order"], json!([]));
    }

    // ---- JP-339: prose page-list projection ----

    /// A Y.Doc carrying a `prosePages` map (`id` → meta, no content) +
    /// `prosePageOrder`, mirroring what the relay holds for a live doc.
    fn doc_with_prose_pages(entries: &[(&str, &str, u32)]) -> Doc {
        use yrs::{Array, Map};
        let doc = Doc::new();
        let pages = doc.get_or_insert_map("prosePages");
        let order = doc.get_or_insert_array("prosePageOrder");
        let mut txn = doc.transact_mut();
        for (id, name, ord) in entries {
            pages.insert(
                &mut txn,
                (*id).to_string(),
                super::super::hydration::json_to_any(&json!({"id": id, "name": name, "order": ord})),
            );
            order.push_back(&mut txn, Any::String((*id).into()));
        }
        drop(txn);
        doc
    }

    #[test]
    fn project_prose_pages_merges_metadata_preserving_content() {
        let doc = doc_with_prose_pages(&[("rt-page-1", "Renamed", 0), ("rt-2", "Notes", 1)]);
        // Content already overlaid by project_prose_into; the page-list projection
        // must merge name/order WITHOUT touching content.
        let mut json = json!({
            "id": "d",
            "richTextPages": {
                "pageOrder": ["rt-page-1"],
                "pages": {
                    "rt-page-1": {"id": "rt-page-1", "name": "Page 1", "order": 0, "content": "<p>body</p>"}
                }
            }
        });
        project_prose_pages_into(&doc, &mut json);
        let rtp = &json["richTextPages"];
        assert_eq!(rtp["pages"]["rt-page-1"]["name"], json!("Renamed"), "rename merged");
        assert_eq!(rtp["pages"]["rt-page-1"]["content"], json!("<p>body</p>"), "content preserved");
        assert_eq!(rtp["pages"]["rt-2"]["name"], json!("Notes"), "live-only page created");
        assert_eq!(rtp["pageOrder"], json!(["rt-page-1", "rt-2"]));
    }

    #[test]
    fn project_prose_pages_prunes_a_deleted_page_and_repoints_active() {
        let doc = doc_with_prose_pages(&[("rt-2", "Notes", 0)]); // rt-page-1 deleted
        let mut json = json!({
            "id": "d",
            "richTextPages": {
                "activePageId": "rt-page-1",
                "pageOrder": ["rt-page-1", "rt-2"],
                "pages": {
                    "rt-page-1": {"id": "rt-page-1", "name": "Page 1", "content": "<p>a</p>"},
                    "rt-2": {"id": "rt-2", "name": "Notes", "content": "<p>b</p>"}
                }
            }
        });
        project_prose_pages_into(&doc, &mut json);
        let rtp = &json["richTextPages"];
        assert!(rtp["pages"].get("rt-page-1").is_none(), "deleted page pruned");
        assert_eq!(rtp["pageOrder"], json!(["rt-2"]));
        assert_eq!(rtp["activePageId"], json!("rt-2"), "orphaned active repointed");
    }

    #[test]
    fn project_prose_pages_empty_map_is_noop_never_wipes() {
        // An empty prosePages map must NOT wipe the JSON page list (a prose doc
        // always keeps ≥1 page; empty means "no authoritative list").
        let doc = Doc::new();
        let mut json = json!({
            "id": "d",
            "richTextPages": {"pageOrder": ["rt-page-1"], "pages": {"rt-page-1": {"id": "rt-page-1", "name": "Page 1", "content": "<p>keep</p>"}}}
        });
        project_prose_pages_into(&doc, &mut json);
        assert_eq!(json["richTextPages"]["pages"]["rt-page-1"]["content"], json!("<p>keep</p>"));
        assert_eq!(json["richTextPages"]["pageOrder"], json!(["rt-page-1"]));
    }

    #[test]
    fn project_prose_pages_empty_map_does_not_synthesize_richtextpages() {
        let doc = Doc::new();
        let mut json = json!({"id": "d"});
        project_prose_pages_into(&doc, &mut json);
        assert!(json.get("richTextPages").is_none(), "no synth for a doc that never had prose");
    }

    // ---- JP-339: canvas page-list projection ----

    /// A Y.Doc carrying a `canvasPages` map (id → meta, no shapes) +
    /// `canvasPageOrder`, mirroring what the relay holds for a live doc.
    fn doc_with_canvas_pages(ids: &[(&str, &str)]) -> Doc {
        use yrs::{Array, Map};
        let doc = Doc::new();
        let pages = doc.get_or_insert_map("canvasPages");
        let order = doc.get_or_insert_array("canvasPageOrder");
        let mut txn = doc.transact_mut();
        for (id, name) in ids {
            pages.insert(
                &mut txn,
                (*id).to_string(),
                super::super::hydration::json_to_any(&json!({"id": id, "name": name})),
            );
            order.push_back(&mut txn, Any::String((*id).into()));
        }
        drop(txn);
        doc
    }

    /// A body as stored, with times wherever a document has them.
    fn stored_body() -> Value {
        json!({
            "id": "d", "name": "Plan", "createdAt": 1, "modifiedAt": 2, "pageOrder": ["p1"],
            "pages": { "p1": { "id": "p1", "modifiedAt": 3, "shapeOrder": ["s1"],
                               "shapes": { "s1": { "id": "s1", "x": 1234.5678, "y": 7, "modifiedAt": 4 } } } },
            "richTextPages": { "pageOrder": ["r1"],
                               "pages": { "r1": { "id": "r1", "content": "<p>Hi</p>", "order": 0, "modifiedAt": 5 } } }
        })
    }

    /// DSK-313: the times a flatten stamps, the document's and each writing
    /// page's, don't make a body say something else. Every other change does,
    /// a time kept anywhere else included.
    #[test]
    fn a_body_says_the_same_whatever_the_stamped_times() {
        let stored = stored_body();
        let after = |pointer: &str, value: Value| {
            let mut body = stored_body();
            *body.pointer_mut(pointer).expect(pointer) = value;
            says_the_same(&stored, &body)
        };
        assert!(after("/modifiedAt", json!(99)), "the document's time");
        assert!(!after("/modifiedAt", json!(1)), "but not a stored one ahead of the clock");
        assert!(after("/richTextPages/pages/r1/modifiedAt", json!(99)), "a writing page's time");

        assert!(after("/pages/p1/shapes/s1/y", json!(7.0)), "a whole number, however it's written");

        assert!(!after("/pages/p1/shapes/s1/y", json!(7.5)), "but not another number");
        assert!(!after("/createdAt", json!(99)), "another time of the document");
        assert!(!after("/pages/p1/modifiedAt", json!(99)), "a canvas page's, which a flatten doesn't stamp");
        assert!(!after("/pages/p1/shapes/s1/modifiedAt", json!(99)), "a shape's");
        assert!(!after("/name", json!("Plans")));
        assert!(!after("/richTextPages/pages/r1/content", json!("<p>Hi.</p>")));
        assert!(!after("/richTextPages/pageOrder", json!(["r1", "r2"])));
        assert!(!after("/pages/p1/shapeOrder", json!([])));
        assert!(!after("/pages/p1/shapes/s1", json!({ "id": "s1", "x": 1234.5678, "y": 7 })), "a property removed");

        let without_time = |mut body: Value| {
            body.as_object_mut().unwrap().remove("modifiedAt");
            body
        };
        assert!(!says_the_same(&without_time(stored_body()), &stored), "a body with no time yet gets one");
    }

    /// DSK-313: a fraction comes back from its text as it went in, so an
    /// unchanged shape compares equal to its stored one. This is serde_json's
    /// `float_roundtrip` feature; the first value is a leftover of ordinary
    /// subtraction that its default parser reads back two bits off.
    #[test]
    fn a_fraction_reads_back_as_it_was_written() {
        let mut bits: u64 = 88172645463325252;
        let mut next = || {
            bits ^= bits << 13;
            bits ^= bits >> 7;
            bits ^= bits << 17;
            bits as f64 / u64::MAX as f64 * 10_000.0 - 5_000.0
        };
        for x in [2.1316282072803006e-13, 1234.5678, -0.1].into_iter().chain((0..5_000).map(|_| next())) {
            let written = json!({ "x": x });
            assert_eq!(serde_json::from_str::<Value>(&written.to_string()).unwrap(), written, "{x:e}");
        }
    }

    #[test]
    fn project_canvas_pages_merges_metadata_preserving_shapes() {
        let doc = doc_with_canvas_pages(&[("p1", "Renamed"), ("p2", "Diagram")]);
        let mut json = json!({
            "id": "d", "activePageId": "p1", "pageOrder": ["p1"],
            "pages": {"p1": {"id": "p1", "name": "Page 1", "shapes": {"s1": {"id": "s1"}}, "shapeOrder": ["s1"]}}
        });
        project_canvas_pages_into(&doc, &mut json);
        assert_eq!(json["pages"]["p1"]["name"], json!("Renamed"), "rename merged");
        assert_eq!(json["pages"]["p1"]["shapeOrder"], json!(["s1"]), "shapes preserved");
        assert_eq!(json["pages"]["p2"]["name"], json!("Diagram"), "live-only page created");
        assert_eq!(json["pages"]["p2"]["shapeOrder"], json!([]), "new page is an empty skeleton");
        assert_eq!(json["pageOrder"], json!(["p1", "p2"]));
    }

    #[test]
    fn project_canvas_pages_prunes_a_deleted_page_and_repoints_active() {
        let doc = doc_with_canvas_pages(&[("p2", "Diagram")]); // p1 deleted
        let mut json = json!({
            "id": "d", "activePageId": "p1", "pageOrder": ["p1", "p2"],
            "pages": {
                "p1": {"id": "p1", "name": "Page 1", "shapes": {}, "shapeOrder": []},
                "p2": {"id": "p2", "name": "Diagram", "shapes": {}, "shapeOrder": []}
            }
        });
        project_canvas_pages_into(&doc, &mut json);
        assert!(json["pages"].get("p1").is_none(), "deleted page pruned");
        assert_eq!(json["pageOrder"], json!(["p2"]));
        assert_eq!(json["activePageId"], json!("p2"), "orphaned active repointed");
    }

    #[test]
    fn project_canvas_pages_empty_map_is_noop_never_wipes() {
        let doc = Doc::new();
        let mut json = json!({
            "id": "d", "pageOrder": ["p1"],
            "pages": {"p1": {"id": "p1", "name": "Page 1", "shapes": {"s1": {"id": "s1"}}, "shapeOrder": ["s1"]}}
        });
        project_canvas_pages_into(&doc, &mut json);
        assert_eq!(json["pages"]["p1"]["shapeOrder"], json!(["s1"]), "untouched");
        assert_eq!(json["pageOrder"], json!(["p1"]));
    }
}
