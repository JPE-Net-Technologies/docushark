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

/// The most content pairs the in-order match compares: the changed middle of
/// the old leaves × that of the new (their unchanged start and end are matched
/// directly). Past it, the middle is left to matching by content alone, which
/// keeps unchanged blocks' ids but can swap those of repeated content, rather
/// than spend the memory.
const REUSE_MATCH_CELLS: usize = 4_000_000;

/// [`fill_block_ids`] for a whole-page rewrite: an id-less block whose content
/// is unchanged from a block of `previous_html` gets that block's id back
/// instead of a fresh one, so its links and its "seen" record keep working
/// (DSK-14). Old and new are matched in order first (the longest common run of
/// content), so repeated content keeps its own ids: when an earlier copy goes,
/// a later one doesn't take its id. A block that moved falls outside that run,
/// so what's left is then matched by content, first come, first served. Only
/// ids the new content doesn't use itself, and that aren't `taken`, come back;
/// everything else is minted as before.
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
    // The leaves that will need an id, in order, as `fill_node` decides.
    let mut needing: Vec<String> = Vec::new();
    let mut kept: HashSet<String> = HashSet::new();
    for b in &blocks {
        collect_needing(b, taken, &mut kept, &mut needing);
    }
    // The old page's leaves whose ids may come back, in order.
    let mut old: Vec<(String, String)> = Vec::new();
    for b in &prose_parse::html_to_blocks(previous_html) {
        collect_reusable(b, &used, taken, &mut old);
    }
    let mut assigned: Vec<Option<String>> = vec![None; needing.len()];
    let old_prints: Vec<&str> = old.iter().map(|(print, _)| print.as_str()).collect();
    let new_prints: Vec<&str> = needing.iter().map(String::as_str).collect();
    let mut matched = vec![false; old.len()];
    for (o, n) in in_order_matches(&old_prints, &new_prints) {
        assigned[n] = Some(old[o].1.clone());
        matched[o] = true;
    }
    // Then what that left (a block that moved, or a middle past the cap): an
    // old id with the same content, first come, first served.
    let mut left: HashMap<&str, VecDeque<usize>> = HashMap::new();
    for (o, print) in old_prints.iter().enumerate() {
        if !matched[o] {
            left.entry(print).or_default().push_back(o);
        }
    }
    for (n, slot) in assigned.iter_mut().enumerate() {
        if slot.is_none() {
            if let Some(o) = left.get_mut(new_prints[n]).and_then(VecDeque::pop_front) {
                *slot = Some(old[o].1.clone());
            }
        }
    }
    // `fill_node` asks once per leaf that needs an id, in the same order.
    let mut next = 0usize;
    let mut reuse = |_: &PmNode| {
        let id = assigned.get(next).cloned().flatten();
        next += 1;
        id
    };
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

/// The pairs `(i, j)` of one longest sequence of equal items common to `a`
/// and `b`, in order. The unchanged start and end pair up directly (always
/// part of some longest sequence), so a small edit to a long page stays cheap;
/// the changed middle goes through the classic longest-common-subsequence
/// table, unless that would compare more than [`REUSE_MATCH_CELLS`] pairs
/// (the caller matches what's left by content).
fn in_order_matches<'a>(a: &[&'a str], b: &[&'a str]) -> Vec<(usize, usize)> {
    let (n, m) = (a.len(), b.len());
    let start = a.iter().zip(b).take_while(|(x, y)| x == y).count();
    let end = a[start..].iter().rev().zip(b[start..].iter().rev()).take_while(|(x, y)| x == y).count();
    let mut out: Vec<(usize, usize)> = (0..start).map(|k| (k, k)).collect();
    let (a_mid, b_mid) = (&a[start..n - end], &b[start..m - end]);
    if !a_mid.is_empty() && !b_mid.is_empty() && a_mid.len().saturating_mul(b_mid.len()) <= REUSE_MATCH_CELLS {
        // Equal content as equal numbers, so the table compares numbers.
        let mut codes: HashMap<&'a str, u32> = HashMap::new();
        let mut encode = |items: &[&'a str]| -> Vec<u32> {
            items
                .iter()
                .map(|item| {
                    let next = codes.len() as u32;
                    *codes.entry(*item).or_insert(next)
                })
                .collect()
        };
        let (a_codes, b_codes) = (encode(a_mid), encode(b_mid));
        out.extend(common_subsequence(&a_codes, &b_codes).into_iter().map(|(i, j)| (start + i, start + j)));
    }
    out.extend((0..end).map(|k| (n - end + k, m - end + k)));
    out
}

/// The pairs `(i, j)` of one longest common subsequence of `a` and `b`.
fn common_subsequence(a: &[u32], b: &[u32]) -> Vec<(usize, usize)> {
    let (n, m) = (a.len(), b.len());
    let width = m + 1;
    let mut table = vec![0u32; (n + 1) * width];
    for i in (0..n).rev() {
        for j in (0..m).rev() {
            table[i * width + j] = if a[i] == b[j] {
                table[(i + 1) * width + j + 1] + 1
            } else {
                table[(i + 1) * width + j].max(table[i * width + j + 1])
            };
        }
    }
    let (mut i, mut j) = (0, 0);
    let mut out = Vec::new();
    while i < n && j < m {
        if a[i] == b[j] {
            out.push((i, j));
            i += 1;
            j += 1;
        } else if table[(i + 1) * width + j] >= table[i * width + j + 1] {
            i += 1;
        } else {
            j += 1;
        }
    }
    out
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

/// The content of each leaf under `node` that [`fill_node`] will give an id
/// (its id is missing, empty, `taken`, or an earlier leaf's), in order.
fn collect_needing(node: &PmNode, taken: &HashSet<String>, kept: &mut HashSet<String>, out: &mut Vec<String>) {
    if TEXT_LEAVES.contains(&node.node_type.as_str()) {
        let current = node.attrs.iter().find(|(k, _)| k == "id").map(|(_, v)| v.as_str()).unwrap_or_default();
        if !current.is_empty() && !taken.contains(current) && !kept.contains(current) {
            kept.insert(current.to_string());
        } else {
            out.push(leaf_fingerprint(node));
        }
        return;
    }
    for c in &node.children {
        if let PmChild::Node(n) = c {
            collect_needing(n, taken, kept, out);
        }
    }
}

/// The leaves under `node` whose ids a rewrite may hand back, in order, as
/// (content, id): only ids the new content doesn't use and that aren't `taken`.
fn collect_reusable(node: &PmNode, used: &HashSet<String>, taken: &HashSet<String>, out: &mut Vec<(String, String)>) {
    if TEXT_LEAVES.contains(&node.node_type.as_str()) {
        if let Some((_, id)) = node.attrs.iter().find(|(k, v)| k == "id" && !v.is_empty()) {
            if !used.contains(id) && !taken.contains(id) {
                out.push((leaf_fingerprint(node), id.clone()));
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

    /// The review's case: with an earlier copy of repeated content gone, a
    /// later copy keeps its own id, not the earlier one's.
    #[test]
    fn repeated_content_keeps_its_own_ids_when_an_earlier_copy_goes() {
        let previous = r#"<h2 id="n1">Notes</h2><p id="a">a</p><h2 id="p">Plan</h2><p id="b">b</p><h2 id="n2">Notes</h2><p id="c">c</p>"#;
        let mut mint = counter();
        let out = fill_block_ids_reusing("<h2>Plan</h2><p>b</p><h2>Notes</h2><p>c</p>", previous, &HashSet::new(), &mut mint);
        assert_eq!(ids_in(&out), ["p", "b", "n2", "c"], "{out}");
    }

    #[test]
    fn identical_cells_keep_their_own_ids_when_a_row_goes() {
        let previous = r#"<p id="ra">Alpha</p><p id="ya">Yes</p><p id="rb">Beta</p><p id="yb">Yes</p><p id="rg">Gamma</p><p id="yg">Yes</p>"#;
        let mut mint = counter();
        let out = fill_block_ids_reusing("<p>Beta</p><p>Yes</p><p>Gamma</p><p>Yes</p>", previous, &HashSet::new(), &mut mint);
        assert_eq!(ids_in(&out), ["rb", "yb", "rg", "yg"], "{out}");
    }

    #[test]
    fn blank_spacers_keep_their_own_ids() {
        let previous = r#"<p id="x">x</p><p id="e1"></p><p id="y">y</p><p id="e2"></p>"#;
        let mut mint = counter();
        let out = fill_block_ids_reusing("<p></p><p>y</p><p></p>", previous, &HashSet::new(), &mut mint);
        assert_eq!(ids_in(&out), ["e1", "y", "e2"], "{out}");
    }

    /// A long page with one paragraph changed: every other block keeps its id,
    /// however long the page and wherever the change (the unchanged start and
    /// end match directly; either alone would leave a middle over the cap).
    #[test]
    fn a_long_page_with_one_change_keeps_every_other_id() {
        let previous: String = (0..3000).map(|i| format!(r#"<p id="b{i}">para {i}</p>"#)).collect();
        for changed in [10, 1500, 2990] {
            let html: String = (0..3000)
                .map(|i| if i == changed { "<p>rewritten</p>".to_string() } else { format!("<p>para {i}</p>") })
                .collect();
            let mut mint = counter();
            let out = fill_block_ids_reusing(&html, &previous, &HashSet::new(), &mut mint);
            let ids = ids_in(&out);
            assert_eq!(ids.len(), 3000);
            for (i, id) in ids.iter().enumerate() {
                if i == changed {
                    assert_eq!(id, "blk-test-0001", "the changed paragraph gets a fresh id");
                } else {
                    assert_eq!(id, &format!("b{i}"), "paragraph {i} keeps its id (change at {changed})");
                }
            }
        }
    }

    /// The third review's case: a block that moved in an id-less rewrite
    /// keeps its id (in-order matching alone leaves it out).
    #[test]
    fn a_reordered_block_keeps_its_id() {
        let previous = r#"<p id="a">alpha</p><p id="b">beta</p><p id="c">gamma</p>"#;
        let mut mint = counter();
        let out = fill_block_ids_reusing("<p>gamma</p><p>alpha</p><p>beta</p>", previous, &HashSet::new(), &mut mint);
        assert_eq!(ids_in(&out), ["c", "a", "b"], "{out}");
    }

    /// The third review's case: past the comparison cap (here its first and
    /// last blocks changed, so nothing trims), blocks are still matched by
    /// content, and every unchanged one keeps its id.
    #[test]
    fn past_the_cap_unchanged_blocks_keep_their_ids() {
        let n = 2010; // 2010 × 2010 pairs, over the cap
        assert!(n * n > REUSE_MATCH_CELLS);
        let previous: String = (0..n).map(|i| format!(r#"<p id="b{i}">para {i}</p>"#)).collect();
        let html: String = (0..n)
            .map(|i| if i == 0 || i == n - 1 { format!("<p>changed {i}</p>") } else { format!("<p>para {i}</p>") })
            .collect();
        let mut mint = counter();
        let out = fill_block_ids_reusing(&html, &previous, &HashSet::new(), &mut mint);
        let ids = ids_in(&out);
        assert_eq!(ids.len(), n);
        assert!(ids[0].starts_with("blk-test-") && ids[n - 1].starts_with("blk-test-"), "the changed ends are new");
        for (i, id) in ids.iter().enumerate().take(n - 1).skip(1) {
            assert_eq!(id, &format!("b{i}"), "paragraph {i} keeps its id");
        }
    }

    /// The in-order table is skipped past the cap: only the unchanged start
    /// and end pair up (the rest is left to matching by content).
    #[test]
    fn the_in_order_table_is_skipped_past_the_cap() {
        let n = 2100;
        assert!(n * n > REUSE_MATCH_CELLS);
        let middle: Vec<String> = (0..n).map(|i| format!("x {i}")).collect();
        let a: Vec<&str> = std::iter::once("start")
            .chain(middle.iter().map(String::as_str))
            .chain(std::iter::once("end"))
            .collect();
        let b: Vec<&str> = std::iter::once("start")
            .chain(middle.iter().rev().map(String::as_str))
            .chain(std::iter::once("end"))
            .collect();
        assert_eq!(in_order_matches(&a, &b), [(0, 0), (n + 1, n + 1)]);
    }

    /// Matched in order: the middle's table pairs repeated content with its
    /// own copy even when the start and end differ.
    #[test]
    fn the_middle_matches_repeated_content_in_order() {
        let previous = r#"<p id="s">start</p><p id="y1">Yes</p><p id="g">gone</p><p id="y2">Yes</p><p id="e">end</p>"#;
        let mut mint = counter();
        let out = fill_block_ids_reusing("<p>new start</p><p>Yes</p><p>Yes</p><p>new end</p>", previous, &HashSet::new(), &mut mint);
        assert_eq!(ids_in(&out), ["blk-test-0001", "y1", "y2", "blk-test-0002"], "{out}");
    }
}
