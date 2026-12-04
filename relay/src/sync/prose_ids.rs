//! Durable block-id census + fill (JP-432 Pillar C).
//!
//! The fill is the sync crate's ONLY entry point for assigning missing block
//! ids, and it cannot mint by itself: the generator is **injected** by the
//! caller (the MCP tool layer), so this crate stays RNG-free. That enforces
//! the JP-338 invariant by construction — content reaching
//! `deterministic_seed_update` is a pure function of the stored HTML, because
//! nothing on the parse/serialize/seed paths can reach a generator. Where the
//! fill is *allowed* to run (and where it must not — a live whole-page write
//! into an empty fragment) is the tool layer's gate, documented at its
//! `fill_ids_for_page_write`.

use std::collections::{HashMap, HashSet, VecDeque};

use yrs::{Doc, Transact};

use super::prose_block::TEXT_LEAVES;
use super::prose_parse::{self, PmChild, PmNode};
use super::{build_prose_node, prose_html};

/// Ids present on id-bearing blocks ([`TEXT_LEAVES`]) in `html`, in document
/// order, duplicates kept — the census the tool layer feeds back into
/// [`fill_block_ids`] as `taken` when writing a fragment of a page.
pub fn collect_block_ids(html: &str) -> Vec<String> {
    fn walk(node: &PmNode, out: &mut Vec<String>) {
        if TEXT_LEAVES.contains(&node.node_type.as_str()) {
            if let Some((_, v)) = node.attrs.iter().find(|(k, _)| k == "id") {
                if !v.is_empty() {
                    out.push(v.clone());
                }
            }
            return; // a leaf holds only inline content
        }
        for c in &node.children {
            if let PmChild::Node(n) = c {
                walk(n, out);
            }
        }
    }
    let mut out = Vec::new();
    for b in &prose_parse::html_to_blocks(html) {
        walk(b, &mut out);
    }
    out
}

/// Every inline citation in `html`, as `(refId, blockId)` pairs in document
/// order — the census `delete_reference` uses to decide whether removing a
/// library entry would strand citations, and to say *where* if it would.
///
/// The `blockId` is the id of the nearest enclosing id-bearing block, or empty
/// when that block carries none (ids are fill-on-write, so older content has
/// gaps). Duplicates are kept: a reference cited three times reports three
/// times, which is the number a caller wants when weighing a `force` delete.
///
/// Reads the document model rather than scanning the HTML for `data-ref-id`.
/// That is not fastidiousness — a bibliography's `data-bib-html` attribute
/// carries *escaped* markup that can itself contain citation spans, and a text
/// scan would count those as live citations and refuse a delete that is
/// actually safe.
pub fn collect_citations(html: &str) -> Vec<(String, String)> {
    fn walk(node: &PmNode, block_id: &str, out: &mut Vec<(String, String)>) {
        // An id-bearing block relabels its subtree; anything else inherits.
        let here = if TEXT_LEAVES.contains(&node.node_type.as_str()) {
            node.attrs
                .iter()
                .find(|(k, _)| k == "id")
                .map(|(_, v)| v.as_str())
                .unwrap_or("")
        } else {
            block_id
        };
        for c in &node.children {
            if let PmChild::Node(n) = c {
                if n.node_type == "citationInline" {
                    for ref_id in cited_ref_ids(&n.attrs) {
                        out.push((ref_id, here.to_string()));
                    }
                }
                walk(n, here, out);
            }
        }
    }
    let mut out = Vec::new();
    for b in &prose_parse::html_to_blocks(html) {
        walk(b, "", &mut out);
    }
    out
}

/// Every reference one inline citation cites, in order and once each: its
/// `refId`, then each item of a cluster written by a newer editor (`items`, a
/// JSON array of `{ "refId": … }`, DSK-239). Malformed `items` is ignored rather
/// than trusted. Mirrors `citedRefIdsOf` in `src/tiptap/CitationExtension.ts`;
/// counting cluster items here is what stops a delete of a reference that is
/// cited only inside a cluster (DSK-235).
fn cited_ref_ids(attrs: &[(String, String)]) -> Vec<String> {
    let mut ids: Vec<String> = Vec::new();
    let mut add = |id: &str| {
        if !id.is_empty() && !ids.iter().any(|seen| seen == id) {
            ids.push(id.to_string());
        }
    };
    if let Some((_, ref_id)) = attrs.iter().find(|(k, _)| k == "refId") {
        add(ref_id);
    }
    if let Some((_, items)) = attrs.iter().find(|(k, _)| k == "items") {
        if let Ok(serde_json::Value::Array(list)) = serde_json::from_str::<serde_json::Value>(items) {
            for item in &list {
                if let Some(id) = item.get("refId").and_then(|v| v.as_str()) {
                    add(id);
                }
            }
        }
    }
    ids
}

/// Fill-only-if-absent: assign `mint()` to every id-bearing block whose id is
/// missing, empty, collides with `taken` (ids already on the page outside this
/// content), or duplicates an earlier block in this content — the first
/// occurrence keeps its id. Returns the input string unchanged (byte-for-byte)
/// when nothing needed filling, so an already-complete page never churns
/// through a parse/serialize normalization.
pub fn fill_block_ids(
    html: &str,
    taken: &HashSet<String>,
    mint: &mut dyn FnMut() -> String,
) -> String {
    let mut blocks = prose_parse::html_to_blocks(html);
    if !fill_blocks(&mut blocks, taken, mint) {
        return html.to_string();
    }
    blocks_to_html(&blocks)
}

/// A leaf's content without its id: its type, other attributes, text and
/// marks. Two leaves with equal fingerprints hold the same content. The
/// agent-prose stamp (DSK-14) compares leaves by it too, so a block that
/// gets its id back here reads as unchanged there.
pub(crate) fn leaf_fingerprint(node: &PmNode) -> String {
    let mut bare = node.clone();
    bare.attrs.retain(|(k, _)| k != "id");
    format!("{bare:?}")
}

/// [`fill_block_ids`] for a whole-page rewrite: an id-less block whose content
/// is unchanged from a block of `previous_html` gets that block's id back, in
/// order, instead of a fresh one. Its links and its "seen" record keep working
/// (DSK-14). Only ids the new content doesn't use itself, and that aren't
/// `taken`, come back; everything else is minted as before.
pub fn fill_block_ids_reusing(
    html: &str,
    previous_html: &str,
    taken: &HashSet<String>,
    mint: &mut dyn FnMut() -> String,
) -> String {
    let mut blocks = prose_parse::html_to_blocks(html);
    let mut used: HashSet<String> = HashSet::new();
    for b in &blocks {
        collect_leaf_ids(b, &mut used);
    }
    let mut reusable: HashMap<String, VecDeque<String>> = HashMap::new();
    for b in &prose_parse::html_to_blocks(previous_html) {
        collect_reusable(b, &used, taken, &mut reusable);
    }
    let mut reuse = |node: &PmNode| reusable.get_mut(&leaf_fingerprint(node)).and_then(VecDeque::pop_front);
    let mut seen: HashSet<String> = HashSet::new();
    let mut changed = false;
    for b in blocks.iter_mut() {
        fill_node(b, taken, &mut seen, &mut reuse, mint, &mut changed);
    }
    if !changed {
        return html.to_string();
    }
    blocks_to_html(&blocks)
}

/// The non-empty ids of the leaves under `node`.
fn collect_leaf_ids(node: &PmNode, out: &mut HashSet<String>) {
    if TEXT_LEAVES.contains(&node.node_type.as_str()) {
        if let Some((_, id)) = node.attrs.iter().find(|(k, v)| k == "id" && !v.is_empty()) {
            out.insert(id.clone());
        }
        return;
    }
    for c in &node.children {
        if let PmChild::Node(n) = c {
            collect_leaf_ids(n, out);
        }
    }
}

/// The ids under `node` a rewrite may hand back: keyed by content, in order,
/// and only those the new content doesn't use and that aren't `taken`.
fn collect_reusable(
    node: &PmNode,
    used: &HashSet<String>,
    taken: &HashSet<String>,
    out: &mut HashMap<String, VecDeque<String>>,
) {
    if TEXT_LEAVES.contains(&node.node_type.as_str()) {
        if let Some((_, id)) = node.attrs.iter().find(|(k, v)| k == "id" && !v.is_empty()) {
            if !used.contains(id) && !taken.contains(id) {
                out.entry(leaf_fingerprint(node)).or_default().push_back(id.clone());
            }
        }
        return;
    }
    for c in &node.children {
        if let PmChild::Node(n) = c {
            collect_reusable(n, used, taken, out);
        }
    }
}

/// The parsed-tree form of [`fill_block_ids`] — used inside the anchored write
/// ops (`prose_block`), where the replaced span's ids are known and excluded
/// from `taken` so pasted-back content keeps its own block's id. Returns
/// whether anything was filled.
pub(super) fn fill_blocks(
    blocks: &mut [PmNode],
    taken: &HashSet<String>,
    mint: &mut dyn FnMut() -> String,
) -> bool {
    let mut seen: HashSet<String> = HashSet::new();
    let mut changed = false;
    let mut no_reuse = |_: &PmNode| None;
    for b in blocks.iter_mut() {
        fill_node(b, taken, &mut seen, &mut no_reuse, mint, &mut changed);
    }
    changed
}

fn fill_node(
    node: &mut PmNode,
    taken: &HashSet<String>,
    seen: &mut HashSet<String>,
    reuse: &mut dyn FnMut(&PmNode) -> Option<String>,
    mint: &mut dyn FnMut() -> String,
    changed: &mut bool,
) {
    if TEXT_LEAVES.contains(&node.node_type.as_str()) {
        let idx = node.attrs.iter().position(|(k, _)| k == "id");
        let current = idx.map(|i| node.attrs[i].1.as_str()).unwrap_or_default();
        if !current.is_empty() && !taken.contains(current) && !seen.contains(current) {
            seen.insert(current.to_string());
        } else {
            // An id this content already used, or one taken elsewhere, never
            // comes back.
            let id = reuse(node)
                .filter(|id| !seen.contains(id) && !taken.contains(id))
                .unwrap_or_else(|| mint());
            seen.insert(id.clone());
            match idx {
                Some(i) => node.attrs[i].1 = id,
                None => node.attrs.push(("id".to_string(), id)),
            }
            *changed = true;
        }
        return; // a leaf holds only inline content
    }
    for c in &mut node.children {
        if let PmChild::Node(n) = c {
            fill_node(n, taken, seen, reuse, mint, changed);
        }
    }
}

/// Re-serialize mutated blocks through a scratch fragment — the same
/// build/serialize pair every cold-path surgery uses, so the fill can't
/// normalize differently from the write path that follows it.
pub(super) fn blocks_to_html(blocks: &[PmNode]) -> String {
    let doc = Doc::new();
    let frag = doc.get_or_insert_xml_fragment("prose:scratch");
    {
        let mut txn = doc.transact_mut();
        for b in blocks {
            build_prose_node(&frag, &mut txn, b);
        }
    }
    let txn = doc.transact();
    prose_html::fragment_to_html(&frag, &txn)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Deterministic injected generator — the unit-test stand-in for the tool
    /// layer's nanoid mint.
    fn counter() -> impl FnMut() -> String {
        let mut n = 0u32;
        move || {
            n += 1;
            format!("blk-test-{n:04}")
        }
    }

    #[test]
    fn a_cluster_cites_each_of_its_references_once() {
        // A newer editor's cluster repeats its first reference as `refId`. Every
        // reference in it counts as cited, once per citation, so a delete of
        // one cited only inside the cluster is refused (DSK-235).
        let html = "<p id=\"blk-a\">see <span data-citation data-ref-id=\"knuth1997\" data-label=\"[1, 2]\" \
             data-items=\"[{&quot;refId&quot;:&quot;knuth1997&quot;},{&quot;refId&quot;:&quot;lamport1994&quot;}]\">[1, 2]</span> \
             and <span data-citation data-ref-id=\"knuth1997\" data-items=\"not json\">[1]</span></p>";
        let cited = collect_citations(html);
        assert_eq!(
            cited,
            vec![
                ("knuth1997".to_string(), "blk-a".to_string()),
                ("lamport1994".to_string(), "blk-a".to_string()),
                ("knuth1997".to_string(), "blk-a".to_string()),
            ]
        );
    }

    #[test]
    fn collects_leaf_ids_in_document_order_keeping_duplicates() {
        let html = "<h2 id=\"blk-a\">t</h2><ul><li><p id=\"blk-b\">x</p></li>\
             <li><p id=\"blk-b\">y</p></li></ul><p>bare</p>";
        assert_eq!(collect_block_ids(html), vec!["blk-a", "blk-b", "blk-b"]);
    }

    #[test]
    fn fills_only_missing_ids_and_keeps_existing() {
        let mut mint = counter();
        let out = fill_block_ids("<h2 id=\"blk-keep\">t</h2><p>x</p>", &HashSet::new(), &mut mint);
        assert!(out.contains("id=\"blk-keep\""), "existing id lost: {out}");
        assert!(out.contains("id=\"blk-test-0001\""), "missing id not filled: {out}");
    }

    #[test]
    fn returns_input_unchanged_when_nothing_to_fill() {
        // Byte-for-byte passthrough — an already-complete page never churns
        // through parse/serialize normalization (whitespace, attr order).
        let html = "<h2   id=\"blk-a\">t</h2><p id=\"blk-b\">x</p>";
        let mut mint = counter();
        let out = fill_block_ids(html, &HashSet::new(), &mut mint);
        assert_eq!(out, html);
    }

    #[test]
    fn remints_ids_colliding_with_taken() {
        // Pasted-back get_prose output: its ids already live on the page, so
        // the incoming copy is re-minted instead of poisoning resolution.
        let taken: HashSet<String> = ["blk-onpage".to_string()].into();
        let mut mint = counter();
        let out = fill_block_ids("<p id=\"blk-onpage\">copy</p>", &taken, &mut mint);
        assert!(!out.contains("blk-onpage"), "taken id not re-minted: {out}");
        assert!(out.contains("blk-test-0001"), "re-mint missing: {out}");
    }

    #[test]
    fn remints_later_in_content_duplicates_keeping_the_first() {
        let mut mint = counter();
        let out = fill_block_ids(
            "<p id=\"blk-dup\">first</p><p id=\"blk-dup\">second</p>",
            &HashSet::new(),
            &mut mint,
        );
        assert!(out.contains("<p id=\"blk-dup\">first</p>"), "first occurrence lost: {out}");
        assert!(out.contains("<p id=\"blk-test-0001\">second</p>"), "duplicate kept: {out}");
    }

    #[test]
    fn fills_nested_leaves_and_empty_id_values() {
        let mut mint = counter();
        let out = fill_block_ids(
            "<blockquote><p>quoted</p></blockquote><pre id=\"\"><code>c</code></pre>",
            &HashSet::new(),
            &mut mint,
        );
        assert!(out.contains("<p id=\"blk-test-0001\">quoted</p>"), "nested leaf unfilled: {out}");
        assert!(out.contains("<pre id=\"blk-test-0002\">"), "empty id not replaced: {out}");
    }

    /// The ids under `html`'s leaves, in order.
    fn ids_in(html: &str) -> Vec<String> {
        collect_block_ids(html)
    }

    #[test]
    fn a_rewrite_gives_unchanged_blocks_their_ids_back() {
        let previous = r#"<p id="blk-a">one</p><p id="blk-b">two</p><p id="blk-c">three</p>"#;
        let rewrite = "<p>one</p><p>two, changed</p><p>three</p>";
        let mut mint = counter();
        let out = fill_block_ids_reusing(rewrite, previous, &HashSet::new(), &mut mint);
        assert_eq!(ids_in(&out), ["blk-a", "blk-test-0001", "blk-c"], "{out}");
    }

    #[test]
    fn repeated_blocks_take_the_old_ids_in_order_and_never_twice() {
        let previous = r#"<p id="blk-a">same</p><p id="blk-b">same</p>"#;
        let mut mint = counter();
        let out = fill_block_ids_reusing("<p>same</p><p>same</p><p>same</p>", previous, &HashSet::new(), &mut mint);
        assert_eq!(ids_in(&out), ["blk-a", "blk-b", "blk-test-0001"], "{out}");
    }

    #[test]
    fn an_id_the_new_content_keeps_or_one_taken_elsewhere_is_not_handed_out() {
        let previous = r#"<p id="blk-a">one</p><p id="blk-b">two</p>"#;
        // The rewrite keeps blk-a on other content: "one" mustn't get it too.
        let mut mint = counter();
        let out = fill_block_ids_reusing(r#"<p id="blk-a">new</p><p>one</p>"#, previous, &HashSet::new(), &mut mint);
        assert_eq!(ids_in(&out), ["blk-a", "blk-test-0001"], "{out}");
        // blk-b is taken elsewhere on the page.
        let taken: HashSet<String> = ["blk-b".to_string()].into_iter().collect();
        let mut mint = counter();
        let out = fill_block_ids_reusing("<p>two</p>", previous, &taken, &mut mint);
        assert_eq!(ids_in(&out), ["blk-test-0001"], "{out}");
    }

    /// The rewrite names blk-a for a later block: an earlier id-less block
    /// with blk-a's old content mustn't take it first.
    #[test]
    fn an_id_the_new_content_names_later_is_not_handed_to_an_earlier_block() {
        let previous = r#"<p id="blk-a">one</p>"#;
        let mut mint = counter();
        let out = fill_block_ids_reusing(r#"<p>one</p><p id="blk-a">new</p>"#, previous, &HashSet::new(), &mut mint);
        assert_eq!(ids_in(&out), ["blk-test-0001", "blk-a"], "{out}");
    }

    /// A page that held an id twice (a corrupt state) still hands it out once.
    #[test]
    fn a_page_that_held_an_id_twice_hands_it_out_once() {
        let previous = r#"<p id="blk-a">same</p><p id="blk-a">same</p>"#;
        let mut mint = counter();
        let out = fill_block_ids_reusing("<p>same</p><p>same</p>", previous, &HashSet::new(), &mut mint);
        assert_eq!(ids_in(&out), ["blk-a", "blk-test-0001"], "{out}");
    }
}
