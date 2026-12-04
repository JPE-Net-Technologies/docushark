//! Which prose blocks an agent wrote, and when: the Y.Doc `agentProse` map
//! and the persisted JSON `agentProse` object, page id → { block id → ms }.
//!
//! The relay writes it after every MCP prose write, and an editor reads it to
//! highlight those blocks until they're seen, as it does a shape's
//! `provenance`. It's a map no older build knows, so older builds ignore it:
//! no reader release is needed. Only the relay writes it, a page at a time,
//! so a page's stamps are one JSON value.
//!
//! What a write changed is read from the page itself, before and after
//! ([`changes`]), so every prose tool stamps alike: a block whose content
//! changed, a new block, and a block moved out of order. A rewrite that gives
//! unchanged content a fresh id hasn't changed it, and an earlier stamp moves
//! with the content to the new id. A removed block loses its stamp, and stamps
//! older than [`STAMP_TTL_MS`] go whenever the page is stamped.

use std::collections::{HashMap, HashSet};

use serde_json::{json, Map as JsonMap, Value};
use yrs::types::ToJson;
use yrs::{Doc, Map, Transact};

use super::flatten::any_to_json;
use super::hydration::json_to_any;
use super::prose_block::TEXT_LEAVES;
use super::prose_parse::{self, PmChild, PmNode};

/// The map's name in the Y.Doc, and the field's in the stored JSON.
pub(crate) const AGENT_PROSE: &str = "agentProse";

/// How long a stamp is kept: past the editor's 10-minute fade, and as long as
/// its record of seen changes.
pub const STAMP_TTL_MS: u64 = 20 * 60 * 1000;

/// What one prose write did to a page's blocks.
#[derive(Debug, Default, PartialEq)]
pub struct ProseChanges {
    /// Blocks the write created, changed or moved: stamped now.
    pub stamped: Vec<String>,
    /// Blocks the write removed: their stamps go.
    pub removed: Vec<String>,
    /// `(old, new)`: content the write left unchanged under a fresh id. A
    /// stamp on the old id moves to the new one.
    pub rekeyed: Vec<(String, String)>,
}

impl ProseChanges {
    pub fn is_empty(&self) -> bool {
        self.stamped.is_empty() && self.removed.is_empty() && self.rekeyed.is_empty()
    }
}

/// The id-bearing leaves of `html` in document order, each as its id (if it
/// has one) and a fingerprint of everything else: its type, other attributes,
/// text and marks. Two leaves with equal fingerprints hold the same content.
fn leaves(html: &str) -> Vec<(Option<String>, String)> {
    fn walk(node: &PmNode, out: &mut Vec<(Option<String>, String)>) {
        if TEXT_LEAVES.contains(&node.node_type.as_str()) {
            let id = node
                .attrs
                .iter()
                .find(|(k, _)| k == "id")
                .map(|(_, v)| v.clone())
                .filter(|v| !v.is_empty());
            // The parser reads attributes in the schema's order, whatever the
            // HTML's, so equal content prints alike from either source.
            out.push((id, super::prose_ids::leaf_fingerprint(node)));
            return; // a leaf holds only inline content
        }
        for child in &node.children {
            if let PmChild::Node(n) = child {
                walk(n, out);
            }
        }
    }
    let mut out = Vec::new();
    for block in &prose_parse::html_to_blocks(html) {
        walk(block, &mut out);
    }
    out
}

/// Whether two pages hold the same blocks, in the same structure, once ids
/// are set aside (a write may name blocks that had none).
fn same_but_ids(a_html: &str, b_html: &str) -> bool {
    fn strip(node: &mut PmNode) {
        node.attrs.retain(|(k, _)| k != "id");
        for child in &mut node.children {
            if let PmChild::Node(n) = child {
                strip(n);
            }
        }
    }
    let mut a = prose_parse::html_to_blocks(a_html);
    let mut b = prose_parse::html_to_blocks(b_html);
    a.iter_mut().for_each(strip);
    b.iter_mut().for_each(strip);
    a == b
}

/// Positions in `seq` of one longest increasing subsequence (patience sort).
fn longest_increasing(seq: &[usize]) -> HashSet<usize> {
    // tails[k] = index into seq of the smallest tail of an increasing run of length k + 1.
    let mut tails: Vec<usize> = Vec::new();
    let mut prev: Vec<Option<usize>> = vec![None; seq.len()];
    for (i, &value) in seq.iter().enumerate() {
        let at = tails.partition_point(|&t| seq[t] < value);
        if at > 0 {
            prev[i] = Some(tails[at - 1]);
        }
        if at == tails.len() {
            tails.push(i);
        } else {
            tails[at] = i;
        }
    }
    let mut keep = HashSet::new();
    let mut cursor = tails.last().copied();
    while let Some(i) = cursor {
        keep.insert(i);
        cursor = prev[i];
    }
    keep
}

/// The ids of the id-bearing leaves in `html`: for a move, the ones it moved.
pub fn leaf_ids(html: &str) -> HashSet<String> {
    leaves(html).into_iter().filter_map(|(id, _)| id).collect()
}

/// What changed between a page's HTML before a write and after it. A block
/// that kept its id and content but changed places is taken as moved when it
/// falls outside the longest run still in order: a guess, for writes that
/// can't say what they moved.
pub fn changes(before_html: &str, after_html: &str) -> ProseChanges {
    changes_with(before_html, after_html, None)
}

/// [`changes`] for a write that knows which blocks it moved (`move_block`,
/// `restructure_outline`): exactly those count as moved. The guess can't tell
/// which of two swapped neighbours moved, nor a big section moved below a
/// small one from the small one moved above it.
pub fn changes_moving(before_html: &str, after_html: &str, moved: &HashSet<String>) -> ProseChanges {
    changes_with(before_html, after_html, Some(moved))
}

fn changes_with(before_html: &str, after_html: &str, moved: Option<&HashSet<String>>) -> ProseChanges {
    let before = leaves(before_html);
    let after = leaves(after_html);
    let after_ids: HashSet<&str> = after.iter().filter_map(|(id, _)| id.as_deref()).collect();

    // Where each id was, and what it held.
    let mut was: HashMap<&str, (usize, &str)> = HashMap::new();
    for (position, (id, print)) in before.iter().enumerate() {
        if let Some(id) = id {
            was.entry(id.as_str()).or_insert((position, print.as_str()));
        }
    }
    // Content that left with its id (or had none): met again under a fresh
    // id, it's the same content re-keyed, not a change.
    let mut gone: HashMap<&str, Vec<Option<&str>>> = HashMap::new();
    for (id, print) in &before {
        if id.as_deref().map_or(true, |id| !after_ids.contains(id)) {
            gone.entry(print.as_str()).or_default().push(id.as_deref());
        }
    }

    let mut out = ProseChanges::default();
    // Unchanged blocks that kept their id: (old position, id), in the new order.
    let mut kept: Vec<(usize, &str)> = Vec::new();
    let mut seen: HashSet<&str> = HashSet::new();
    for (id, print) in &after {
        let Some(id) = id.as_deref() else { continue };
        if !seen.insert(id) {
            continue; // a duplicated id counts once
        }
        match was.get(id) {
            Some(&(position, old)) if old == print.as_str() => kept.push((position, id)),
            Some(_) => out.stamped.push(id.to_string()),
            None => match gone.get_mut(print.as_str()).and_then(Vec::pop) {
                Some(Some(old)) => out.rekeyed.push((old.to_string(), id.to_string())),
                Some(None) => {} // the same content as an id-less block before
                None => out.stamped.push(id.to_string()),
            },
        }
    }
    // Moved: what the write says it moved, or else the kept blocks out of
    // their old order, taking the longest run still in order as staying put.
    match moved {
        Some(moved) => {
            // Every block the write moved is stamped, unless the page is the
            // same as before once ids are set aside: a move to where the block
            // already was. (Comparing only the order of blocks isn't enough:
            // indenting, outdenting or changing lists keeps it.)
            if !moved.is_empty() && !same_but_ids(before_html, after_html) {
                for &(_, id) in &kept {
                    if moved.contains(id) {
                        out.stamped.push(id.to_string());
                    }
                }
            }
        }
        None => {
            let order: Vec<usize> = kept.iter().map(|&(position, _)| position).collect();
            let stayed = longest_increasing(&order);
            for (i, &(_, id)) in kept.iter().enumerate() {
                if !stayed.contains(&i) {
                    out.stamped.push(id.to_string());
                }
            }
        }
    }
    let mut removed: HashSet<&str> = HashSet::new();
    for (id, _) in &before {
        if let Some(id) = id.as_deref() {
            if !after_ids.contains(id) && removed.insert(id) {
                out.removed.push(id.to_string());
            }
        }
    }
    out
}

/// A page's stamps with `changes` applied at `now`: re-keyed stamps follow
/// their content, removed blocks lose theirs, created, changed and moved
/// blocks get `now`, and stamps older than [`STAMP_TTL_MS`] go.
pub fn apply(current: &JsonMap<String, Value>, changes: &ProseChanges, now: u64) -> JsonMap<String, Value> {
    let mut next = current.clone();
    for (old, new) in &changes.rekeyed {
        if let Some(at) = current.get(old) {
            next.insert(new.clone(), at.clone());
        }
    }
    for id in &changes.removed {
        next.remove(id);
    }
    for id in &changes.stamped {
        next.insert(id.clone(), json!(now));
    }
    next.retain(|_, at| at.as_u64().is_some_and(|at| now.saturating_sub(at) <= STAMP_TTL_MS));
    next
}

/// `page_id`'s stamps in a stored document's JSON.
fn json_page(doc: &Value, page_id: &str) -> JsonMap<String, Value> {
    doc.get(AGENT_PROSE)
        .and_then(|all| all.get(page_id))
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default()
}

/// Stamp `changes` on `page_id` in a stored document's JSON (a document no
/// editor has open). Returns whether anything changed.
pub fn stamp_json(doc: &mut Value, page_id: &str, changes: &ProseChanges, now: u64) -> bool {
    let current = json_page(doc, page_id);
    let next = apply(&current, changes, now);
    if next == current {
        return false;
    }
    let Some(root) = doc.as_object_mut() else { return false };
    let all = root.entry(AGENT_PROSE.to_string()).or_insert_with(|| json!({}));
    if !all.is_object() {
        *all = json!({});
    }
    let all = all.as_object_mut().expect("an object, just made one");
    if next.is_empty() {
        all.remove(page_id);
    } else {
        all.insert(page_id.to_string(), Value::Object(next));
    }
    true
}

/// `page_id`'s stamps in the live map.
pub fn page_stamps(doc: &Doc, page_id: &str) -> JsonMap<String, Value> {
    let map = doc.get_or_insert_map(AGENT_PROSE);
    let txn = doc.transact();
    map.get(&txn, page_id)
        .map(|value| any_to_json(&value.to_json(&txn)))
        .and_then(|value| value.as_object().cloned())
        .unwrap_or_default()
}

/// Seed the `agentProse` map from a persisted document's `agentProse` object.
/// **Idempotent — only seeds an EMPTY map**, as the settings are: a populated
/// map means the live document already carries the stamps.
pub fn json_agent_prose_to_ydoc(doc_json: &Value, doc: &Doc) {
    // Grab the handle before opening a txn (`get_or_insert_*` inside one deadlocks).
    let map = doc.get_or_insert_map(AGENT_PROSE);
    let mut txn = doc.transact_mut();
    if map.len(&txn) > 0 {
        return;
    }
    let Some(stored) = doc_json.get(AGENT_PROSE).and_then(Value::as_object) else {
        return;
    };
    for (page_id, stamps) in stored {
        if stamps.is_object() {
            map.insert(&mut txn, page_id.clone(), json_to_any(stamps));
        }
    }
}

/// Make the `agentProse` map equal a document body's `agentProse` object, as
/// ordinary edits: the stale-sidecar overlay (JP-468) and an in-place restore
/// (DSK-43). Without it, stamps an agent wrote to a closed document were lost
/// when it reopened, because the seed above never touches a populated map and
/// the first flush wrote the sidecar's older stamps back over the JSON.
/// Compare-first per page: a changed or new page is written, a page the body
/// lacks is removed. A body with no `agentProse` object carries no opinion.
pub fn overlay_agent_prose_from_json(doc_json: &Value, doc: &Doc) {
    let Some(stored) = doc_json.get(AGENT_PROSE).and_then(Value::as_object) else {
        return;
    };
    // Grab the handle before opening a txn (`get_or_insert_*` inside one deadlocks).
    let map = doc.get_or_insert_map(AGENT_PROSE);
    let live = {
        let txn = doc.transact();
        any_to_json(&map.to_json(&txn))
    };
    let live = live.as_object().cloned().unwrap_or_default();
    let changed: Vec<(&String, &Value)> = stored
        .iter()
        .filter(|(page_id, stamps)| stamps.is_object() && live.get(*page_id) != Some(*stamps))
        .collect();
    let removed: Vec<&String> = live.keys().filter(|page_id| !stored.contains_key(*page_id)).collect();
    if changed.is_empty() && removed.is_empty() {
        return;
    }
    let mut txn = doc.transact_mut();
    for (page_id, stamps) in changed {
        map.insert(&mut txn, page_id.as_str(), json_to_any(stamps));
    }
    for page_id in removed {
        map.remove(&mut txn, page_id.as_str());
    }
}

/// Remove every stamp, in one transaction (none when there are none).
pub fn clear_agent_prose(doc: &Doc) {
    let mut cleared = serde_json::Map::new();
    cleared.insert(AGENT_PROSE.to_string(), Value::Object(serde_json::Map::new()));
    overlay_agent_prose_from_json(&Value::Object(cleared), doc);
}

/// Project the live `agentProse` map into `json["agentProse"]`. Never adds
/// the field to a document that never had stamps.
pub fn project_agent_prose_into(doc: &Doc, json: &mut Value) {
    let map = doc.get_or_insert_map(AGENT_PROSE);
    let live = {
        let txn = doc.transact();
        any_to_json(&map.to_json(&txn))
    };
    let live = live.as_object().cloned().unwrap_or_default();
    if live.is_empty() && json.get(AGENT_PROSE).is_none() {
        return;
    }
    if let Some(obj) = json.as_object_mut() {
        obj.insert(AGENT_PROSE.to_string(), Value::Object(live));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stamped(c: &ProseChanges) -> Vec<&str> {
        let mut v: Vec<&str> = c.stamped.iter().map(String::as_str).collect();
        v.sort_unstable();
        v
    }

    #[test]
    fn an_edit_in_place_stamps_that_block_only() {
        let c = changes(
            r#"<p id="a">One</p><p id="b">Two</p><p id="c">Three</p>"#,
            r#"<p id="a">One</p><p id="b">Two, edited</p><p id="c">Three</p>"#,
        );
        assert_eq!(stamped(&c), ["b"]);
        assert!(c.removed.is_empty() && c.rekeyed.is_empty());
    }

    #[test]
    fn formatting_counts_as_a_change() {
        let c = changes(r#"<p id="a">One two</p>"#, r#"<p id="a">One <strong>two</strong></p>"#);
        assert_eq!(stamped(&c), ["a"]);
        let c = changes(r#"<h2 id="h">Title</h2>"#, r#"<h3 id="h">Title</h3>"#);
        assert_eq!(stamped(&c), ["h"]);
    }

    #[test]
    fn an_insert_stamps_the_new_blocks() {
        let c = changes(
            r#"<p id="a">One</p><p id="b">Two</p>"#,
            r#"<p id="a">One</p><p id="n1">New</p><ul><li><p id="n2">Item</p></li></ul><p id="b">Two</p>"#,
        );
        assert_eq!(stamped(&c), ["n1", "n2"]);
    }

    #[test]
    fn a_new_block_repeating_an_existing_one_is_still_new() {
        let c = changes(r#"<p id="a">Same</p>"#, r#"<p id="a">Same</p><p id="b">Same</p>"#);
        assert_eq!(stamped(&c), ["b"]);
    }

    #[test]
    fn a_delete_removes_the_block_and_any_nested_ones() {
        let c = changes(
            r#"<p id="a">One</p><ul><li><p id="b">Item</p><ul><li><p id="c">Sub</p></li></ul></li></ul>"#,
            r#"<p id="a">One</p>"#,
        );
        assert!(c.stamped.is_empty());
        assert_eq!(c.removed, ["b", "c"]);
    }

    #[test]
    fn a_move_stamps_only_the_block_moved() {
        let c = changes(
            r#"<p id="a">A</p><p id="b">B</p><p id="c">C</p><p id="d">D</p>"#,
            r#"<p id="a">A</p><p id="c">C</p><p id="d">D</p><p id="b">B</p>"#,
        );
        assert_eq!(stamped(&c), ["b"]);
    }

    #[test]
    fn a_rewrite_with_fresh_ids_stamps_only_what_changed_and_carries_the_rest() {
        let c = changes(
            r#"<p id="a">Kept</p><p id="b">Old text</p><p id="c">Also kept</p>"#,
            r#"<p id="x">Kept</p><p id="y">New text</p><p id="z">Also kept</p>"#,
        );
        assert_eq!(stamped(&c), ["y"]);
        assert_eq!(c.rekeyed, [("a".to_string(), "x".to_string()), ("c".to_string(), "z".to_string())]);
        assert_eq!(c.removed, ["a", "b", "c"]);
    }

    /// Guards the parser property the fingerprint relies on (schema order).
    #[test]
    fn attribute_order_is_not_a_change() {
        let c = changes(
            r#"<h2 id="h" data-x="1" data-y="2">Title</h2>"#,
            r#"<h2 data-y="2" data-x="1" id="h">Title</h2>"#,
        );
        assert!(c.is_empty(), "{c:?}");
    }

    #[test]
    fn no_change_is_empty() {
        let html = r#"<p id="a">One</p><p id="b">Two</p>"#;
        assert!(changes(html, html).is_empty());
    }

    #[test]
    fn blocks_without_ids_are_never_stamped() {
        let c = changes("<p>One</p>", "<p>One</p><p>Two</p>");
        assert!(c.is_empty());
    }

    #[test]
    fn apply_moves_stamps_with_their_content_and_prunes_old_ones() {
        let now = 10_000_000;
        let current = json!({ "a": now - 1_000, "old": now - STAMP_TTL_MS - 1, "gone": now - 5 })
            .as_object()
            .cloned()
            .unwrap();
        let c = ProseChanges {
            stamped: vec!["y".into()],
            removed: vec!["a".into(), "gone".into()],
            rekeyed: vec![("a".into(), "x".into())],
        };
        let next = apply(&current, &c, now);
        assert_eq!(Value::Object(next), json!({ "x": now - 1_000, "y": now }));
    }

    #[test]
    fn longest_increasing_keeps_one_longest_run() {
        assert_eq!(longest_increasing(&[0, 2, 3, 1]).len(), 3);
        assert_eq!(longest_increasing(&[]).len(), 0);
        assert_eq!(longest_increasing(&[3, 2, 1]).len(), 1);
    }

    #[test]
    fn stamp_json_writes_the_page_and_drops_an_emptied_one() {
        let mut doc = json!({ "name": "Doc" });
        let c = ProseChanges { stamped: vec!["a".into()], ..ProseChanges::default() };
        assert!(stamp_json(&mut doc, "p1", &c, 1_000));
        assert_eq!(doc["agentProse"], json!({ "p1": { "a": 1_000 } }));
        assert!(!stamp_json(&mut doc, "p1", &ProseChanges::default(), 1_000));
        let gone = ProseChanges { removed: vec!["a".into()], ..ProseChanges::default() };
        assert!(stamp_json(&mut doc, "p1", &gone, 1_001));
        assert_eq!(doc["agentProse"], json!({}));
    }

    #[test]
    fn round_trips_through_the_live_map() {
        let stored = json!({ "agentProse": { "p1": { "a": 5, "b": 6 }, "p2": { "c": 7 } } });
        let doc = Doc::new();
        json_agent_prose_to_ydoc(&stored, &doc);
        assert_eq!(Value::Object(page_stamps(&doc, "p1")), json!({ "a": 5, "b": 6 }));
        let mut out = json!({ "name": "Doc" });
        project_agent_prose_into(&doc, &mut out);
        assert_eq!(out["agentProse"], stored["agentProse"]);
    }

    #[test]
    fn never_adds_the_field_to_a_document_without_stamps() {
        let doc = Doc::new();
        json_agent_prose_to_ydoc(&json!({ "name": "Doc" }), &doc);
        let mut out = json!({ "name": "Doc" });
        project_agent_prose_into(&doc, &mut out);
        assert!(out.get("agentProse").is_none(), "no field invented: {out}");
    }

    #[test]
    fn seeds_only_an_empty_map() {
        let doc = Doc::new();
        json_agent_prose_to_ydoc(&json!({ "agentProse": { "p1": { "a": 1 } } }), &doc);
        json_agent_prose_to_ydoc(&json!({ "agentProse": { "p1": { "stale": 9 } } }), &doc);
        assert_eq!(Value::Object(page_stamps(&doc, "p1")), json!({ "a": 1 }));
    }

    #[test]
    fn the_overlay_takes_newer_stamps_and_drops_pages_the_body_lacks() {
        let doc = Doc::new();
        json_agent_prose_to_ydoc(&json!({ "agentProse": { "p1": { "a": 1 }, "p2": { "x": 1 } } }), &doc);
        overlay_agent_prose_from_json(&json!({ "agentProse": { "p1": { "a": 1, "b": 2 } } }), &doc);
        let mut out = json!({ "agentProse": {} });
        project_agent_prose_into(&doc, &mut out);
        assert_eq!(out["agentProse"], json!({ "p1": { "a": 1, "b": 2 } }));
    }

    #[test]
    fn the_overlay_takes_a_body_without_stamps_as_no_opinion_and_rewrites_nothing_equal() {
        use yrs::ReadTxn;
        let doc = Doc::new();
        let body = json!({ "agentProse": { "p1": { "a": 1 } } });
        json_agent_prose_to_ydoc(&body, &doc);
        let before = doc.transact().state_vector();
        overlay_agent_prose_from_json(&json!({ "name": "Doc" }), &doc);
        overlay_agent_prose_from_json(&body, &doc);
        assert_eq!(doc.transact().state_vector(), before, "no edit");
    }

    /// The review's probe (DSK-14): stamps written while the document was
    /// closed are in its JSON only. Reopening it (a hydrate from the older
    /// sidecar) keeps them, and the flush doesn't write the older ones back.
    #[test]
    fn stamps_written_while_closed_survive_the_reopen() {
        use crate::server::protocol::{DocId, WorkspaceId};
        let then = Doc::new();
        json_agent_prose_to_ydoc(&json!({ "agentProse": { "rt1": { "blk-a": 1 } } }), &then);
        let sidecar = super::super::DocHandle::from_decoded(then, Some("p1".to_string())).encode_binary(1);
        let body = json!({
            "id": "d", "serverVersion": 2, "name": "Doc", "activePageId": "p1", "pageOrder": ["p1"],
            "pages": { "p1": { "id": "p1", "shapes": {}, "shapeOrder": [] } },
            "agentProse": { "rt1": { "blk-a": 1, "blk-b": 2 } }
        });
        let ws = WorkspaceId::from_configured("ws").expect("workspace");
        let id = DocId::from_body_id("d".to_string()).expect("doc id");
        let handle = super::super::DocRegistry::new().ensure(&ws, &id, &body, Some(&sidecar), false);
        assert_eq!(
            Value::Object(page_stamps(&handle.doc, "rt1")),
            json!({ "blk-a": 1, "blk-b": 2 }),
            "the reopened document holds the stamps written while it was closed"
        );
        let mut flushed = body.clone();
        assert!(handle.flatten_into(&mut flushed));
        assert_eq!(flushed["agentProse"]["rt1"], json!({ "blk-a": 1, "blk-b": 2 }), "and the flush keeps them");
    }

    #[test]
    fn a_write_that_names_what_it_moved_stamps_exactly_that() {
        let before = r#"<p id="a">A</p><p id="b">B</p><p id="c">C</p>"#;
        let after = r#"<p id="b">B</p><p id="a">A</p><p id="c">C</p>"#;
        // Either neighbour could have moved: the write says A did.
        let moved: HashSet<String> = ["a".to_string()].into_iter().collect();
        assert_eq!(stamped(&changes_moving(before, after, &moved)), ["a"]);
        // A write that moved nothing stamps nothing for the order.
        assert!(changes_moving(before, after, &HashSet::new()).stamped.is_empty());
        // And `leaf_ids` reads what a moved fragment held.
        assert_eq!(leaf_ids(r#"<ul><li><p id="x">X</p></li><li><p id="y">Y</p></li></ul>"#),
            ["x".to_string(), "y".to_string()].into_iter().collect::<HashSet<_>>());
    }

    #[test]
    fn a_move_to_where_the_block_already_was_stamps_nothing() {
        let page = r#"<p id="a">A</p><p id="b">B</p><p id="c">C</p>"#;
        let moved: HashSet<String> = ["b".to_string()].into_iter().collect();
        assert!(changes_moving(page, page, &moved).is_empty());
        // A section moved as a whole: every block of it counts.
        let after = r#"<p id="c">C</p><p id="a">A</p><p id="b">B</p>"#;
        let section: HashSet<String> = ["a".to_string(), "b".to_string()].into_iter().collect();
        assert_eq!(stamped(&changes_moving(page, after, &section)), ["a", "b"]);
    }

    /// The third review's cases: moves that leave the order of the blocks as
    /// it was (indenting, outdenting, changing lists) or that pass blocks
    /// without ids are still moves.
    #[test]
    fn a_move_that_keeps_the_order_of_blocks_is_still_a_move() {
        let moved = |id: &str| -> HashSet<String> { [id.to_string()].into_iter().collect() };
        let nested = r#"<ul><li><p id="a">A</p><ul><li><p id="x">X</p></li></ul></li><li><p id="b">B</p></li></ul>"#;
        let indented = r#"<ul><li><p id="a">A</p><ul><li><p id="x">X</p></li><li><p id="b">B</p></li></ul></li></ul>"#;
        assert_eq!(stamped(&changes_moving(nested, indented, &moved("b"))), ["b"], "indent");
        let outdented = r#"<ul><li><p id="a">A</p></li><li><p id="x">X</p></li><li><p id="b">B</p></li></ul>"#;
        assert_eq!(stamped(&changes_moving(nested, outdented, &moved("x"))), ["x"], "outdent");
        let two_lists = r#"<ul><li><p id="a">A</p></li><li><p id="b">B</p></li></ul><ol><li><p id="c">C</p></li></ol>"#;
        let hopped = r#"<ul><li><p id="a">A</p></li></ul><ol><li><p id="b">B</p></li><li><p id="c">C</p></li></ol>"#;
        assert_eq!(stamped(&changes_moving(two_lists, hopped, &moved("b"))), ["b"], "list hop");
        let unnamed = r#"<p id="a">A</p><p>B</p><p>C</p>"#;
        let past = r#"<p>B</p><p>C</p><p id="a">A</p>"#;
        assert_eq!(stamped(&changes_moving(unnamed, past, &moved("a"))), ["a"], "past blocks without ids");
        // A write that only names blocks that had no id moved nothing.
        let named = r#"<p id="a">A</p><p id="n1">B</p><p id="n2">C</p>"#;
        assert!(changes_moving(unnamed, named, &moved("a")).stamped.is_empty(), "ids aside, the same page");
        let unnamed_list = r#"<ul><li><p>B</p></li></ul><p id="a">A</p>"#;
        let named_list = r#"<ul><li><p id="n1">B</p></li></ul><p id="a">A</p>"#;
        assert!(changes_moving(unnamed_list, named_list, &moved("a")).stamped.is_empty(), "inside lists too");
    }
}
