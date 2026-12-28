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

/// The most content pairs the longest-common-subsequence table compares: the
/// changed middle of the old leaves × that of the new (their unchanged start
/// and end pair up directly).
const REUSE_MATCH_CELLS: usize = 4_000_000;

/// The most insertions and deletions the edit search walks for a middle too
/// big for the table. Its memory grows with their square: about 4 MB here.
const REUSE_MAX_EDITS: usize = 1_000;

/// How many times a middle past both limits is split, gap within gap.
const SPLIT_DEPTH: usize = 16;

/// How far an anchor's two gaps may lean in opposite directions (more new
/// blocks than old on one side, more old than new on the other) before it's
/// taken for a block that moved across its neighbours' content.
const MOVED_ANCHOR_LEAN: usize = 8;

/// The limits of the in-order match (tests use small ones).
#[derive(Clone, Copy)]
struct MatchCaps {
    cells: usize,
    edits: usize,
}

const MATCH_CAPS: MatchCaps = MatchCaps { cells: REUSE_MATCH_CELLS, edits: REUSE_MAX_EDITS };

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
    fill_block_ids_reusing_within(html, previous_html, taken, mint, MATCH_CAPS)
}

/// [`fill_block_ids_reusing`] within the given limits.
fn fill_block_ids_reusing_within(
    html: &str,
    previous_html: &str,
    taken: &HashSet<String>,
    mint: &mut dyn FnMut() -> String,
    caps: MatchCaps,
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
    let (pairs, exact) = in_order_matches_within(&old_prints, &new_prints, caps);
    for (o, n) in pairs {
        assigned[n] = Some(old[o].1.clone());
        matched[o] = true;
    }
    // Then what that left, by content: blocks that moved, first come, first
    // served. When the page was too big and too changed to match exactly, the
    // in-order pairs are only a greedy guess, and repeated content left over
    // may belong anywhere along the run: then only content left over once on
    // each side pairs up, so ids are never shuffled along the page.
    let olds: Vec<usize> = (0..old.len()).filter(|&o| !matched[o]).collect();
    let news: Vec<usize> = (0..needing.len()).filter(|&n| assigned[n].is_none()).collect();
    for (o, n) in pair_by_content(&olds, &news, &old_prints, &new_prints, !exact) {
        assigned[n] = Some(old[o].1.clone());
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

/// The pairs `(i, j)` of equal items of `a` and `b`, in order on both sides,
/// and whether they are one longest such sequence. The unchanged start and end
/// pair up directly (always part of some longest sequence). The changed middle
/// goes through the classic longest-common-subsequence table when it fits
/// `caps.cells`, or else through an edit search (Myers) when it takes at most
/// `caps.edits` insertions and deletions: both find a longest sequence. Past
/// both, it's split at content found once on each side ([`split_at_anchors`]):
/// in order, but not necessarily longest.
fn in_order_matches_within<'a>(a: &[&'a str], b: &[&'a str], caps: MatchCaps) -> (Vec<(usize, usize)>, bool) {
    match_in_order(a, b, caps, 0)
}

/// [`in_order_matches_within`] the usual limits.
pub(super) fn in_order_matches(a: &[&str], b: &[&str]) -> Vec<(usize, usize)> {
    in_order_matches_within(a, b, MATCH_CAPS).0
}

/// [`in_order_matches_within`], `depth` splits down.
fn match_in_order<'a>(a: &[&'a str], b: &[&'a str], caps: MatchCaps, depth: usize) -> (Vec<(usize, usize)>, bool) {
    let (n, m) = (a.len(), b.len());
    let start = a.iter().zip(b).take_while(|(x, y)| x == y).count();
    let end = a[start..].iter().rev().zip(b[start..].iter().rev()).take_while(|(x, y)| x == y).count();
    let mut out: Vec<(usize, usize)> = (0..start).map(|k| (k, k)).collect();
    let (a_mid, b_mid) = (&a[start..n - end], &b[start..m - end]);
    let mut exact = true;
    if !a_mid.is_empty() && !b_mid.is_empty() {
        // Equal content as equal numbers, so the searches compare numbers.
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
        let middle = if a_mid.len().saturating_mul(b_mid.len()) <= caps.cells {
            common_subsequence(&a_codes, &b_codes)
        } else if let Some(pairs) = edit_path(&a_codes, &b_codes, caps.edits) {
            pairs
        } else {
            exact = false;
            split_at_anchors(a_mid, b_mid, &a_codes, &b_codes, caps, depth)
        };
        out.extend(middle.into_iter().map(|(i, j)| (start + i, start + j)));
    }
    out.extend((0..end).map(|k| (n - end + k, m - end + k)));
    (out, exact)
}

/// The pairs for a middle too big and too changed to match exactly. Content
/// found once on each side, kept in one increasing chain, anchors it. Each gap
/// between anchors is then matched as a whole middle is: its own unchanged
/// ends, the table, the edit search, or a further split. An anchor that looks
/// moved ([`drop_moved_anchors`]) is left out, since it would split a run in
/// the wrong place. With nothing to anchor on, or past [`SPLIT_DEPTH`], the
/// middle pairs greedily in order. Every pair stays in order, so nothing
/// crosses.
fn split_at_anchors<'a>(
    a: &[&'a str],
    b: &[&'a str],
    a_codes: &[u32],
    b_codes: &[u32],
    caps: MatchCaps,
    depth: usize,
) -> Vec<(usize, usize)> {
    let anchors = if depth < SPLIT_DEPTH {
        drop_moved_anchors(unique_anchors(a, b), a.len(), b.len())
    } else {
        Vec::new()
    };
    if anchors.is_empty() {
        return greedy_in_order(a_codes, b_codes);
    }
    let mut out = Vec::new();
    let (mut from_a, mut from_b) = (0, 0);
    for (i, j) in anchors {
        let (pairs, _) = match_in_order(&a[from_a..i], &b[from_b..j], caps, depth + 1);
        out.extend(pairs.into_iter().map(|(x, y)| (from_a + x, from_b + y)));
        out.push((i, j));
        (from_a, from_b) = (i + 1, j + 1);
    }
    let (pairs, _) = match_in_order(&a[from_a..], &b[from_b..], caps, depth + 1);
    out.extend(pairs.into_iter().map(|(x, y)| (from_a + x, from_b + y)));
    out
}

/// `anchors` (in order, within sides of `a_len` and `b_len` items) without the
/// ones that look moved: a block that moved across its neighbours' content
/// leaves its gap before leaning one way (many more new blocks than old, say)
/// and its gap after leaning the other, by [`MOVED_ANCHOR_LEAN`] or more. An
/// edit beside an anchor leans one gap only. Gaps are measured against the
/// anchors around it as found.
fn drop_moved_anchors(anchors: Vec<(usize, usize)>, a_len: usize, b_len: usize) -> Vec<(usize, usize)> {
    let lean = MOVED_ANCHOR_LEAN as isize;
    let count = anchors.len();
    let mut kept = Vec::with_capacity(count);
    for k in 0..count {
        let (i, j) = anchors[k];
        let (from_a, from_b) = if k == 0 { (0, 0) } else { (anchors[k - 1].0 + 1, anchors[k - 1].1 + 1) };
        let (to_a, to_b) = if k + 1 == count { (a_len, b_len) } else { anchors[k + 1] };
        // Old blocks less new ones, before the anchor and after it.
        let before = (i - from_a) as isize - (j - from_b) as isize;
        let after = (to_a - i - 1) as isize - (to_b - j - 1) as isize;
        let moved = (before <= -lean && after >= lean) || (before >= lean && after <= -lean);
        if !moved {
            kept.push((i, j));
        }
    }
    kept
}

/// The pairs `(i, j)` of content that appears exactly once in `a` and once in
/// `b`, keeping one longest run of them in the same order on both sides.
fn unique_anchors(a: &[&str], b: &[&str]) -> Vec<(usize, usize)> {
    // Content -> (times in a, where in a, times in b, where in b).
    let mut seen: HashMap<&str, (u32, usize, u32, usize)> = HashMap::new();
    for (i, item) in a.iter().enumerate() {
        let entry = seen.entry(*item).or_insert((0, i, 0, 0));
        entry.0 += 1;
    }
    for (j, item) in b.iter().enumerate() {
        if let Some(entry) = seen.get_mut(item) {
            entry.2 += 1;
            entry.3 = j;
        }
    }
    let mut pairs: Vec<(usize, usize)> =
        seen.values().filter(|e| e.0 == 1 && e.2 == 1).map(|e| (e.1, e.3)).collect();
    pairs.sort_unstable();
    let in_b: Vec<usize> = pairs.iter().map(|&(_, j)| j).collect();
    increasing_chain(&in_b).into_iter().map(|k| pairs[k]).collect()
}

/// Positions in `seq` of one longest strictly increasing run, in order
/// (patience sorting).
fn increasing_chain(seq: &[usize]) -> Vec<usize> {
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
    let mut chain = Vec::new();
    let mut cursor = tails.last().copied();
    while let Some(i) = cursor {
        chain.push(i);
        cursor = prev[i];
    }
    chain.reverse();
    chain
}

/// Pair new leaves `news` with old leaves `olds` of the same content, first
/// come, first served, as `(old, new)`. When `once_only`, only content left
/// over exactly once on each side pairs up.
fn pair_by_content(
    olds: &[usize],
    news: &[usize],
    old_prints: &[&str],
    new_prints: &[&str],
    once_only: bool,
) -> Vec<(usize, usize)> {
    let mut left: HashMap<&str, VecDeque<usize>> = HashMap::new();
    for &o in olds {
        left.entry(old_prints[o]).or_default().push_back(o);
    }
    if once_only {
        let mut wanted: HashMap<&str, usize> = HashMap::new();
        for &n in news {
            *wanted.entry(new_prints[n]).or_default() += 1;
        }
        left.retain(|print, olds| olds.len() == 1 && wanted.get(print) == Some(&1));
    }
    let mut out = Vec::new();
    for &n in news {
        if let Some(o) = left.get_mut(new_prints[n]).and_then(VecDeque::pop_front) {
            out.push((o, n));
        }
    }
    out
}

/// The pairs `(i, j)` of one longest common subsequence of `a` and `b`, found
/// along a shortest edit script (Myers' O((N+M)·D) search), or `None` when that
/// takes more than `max_edits` insertions and deletions.
fn edit_path(a: &[u32], b: &[u32], max_edits: usize) -> Option<Vec<(usize, usize)>> {
    let (n, m) = (a.len() as isize, b.len() as isize);
    let max_d = max_edits.min(a.len() + b.len()) as isize;
    // v[k + off]: the furthest x reached on diagonal k = x - y.
    let off = max_d + 1;
    let mut v = vec![0isize; (2 * max_d + 3) as usize];
    // Each step's furthest x on diagonals -d, -d + 2, ..., d, for the walk back.
    let mut trace: Vec<Vec<isize>> = Vec::new();
    for d in 0..=max_d {
        let mut row = Vec::with_capacity((d + 1) as usize);
        for k in (-d..=d).step_by(2) {
            let i = (k + off) as usize;
            let mut x = if k == -d || (k != d && v[i - 1] < v[i + 1]) { v[i + 1] } else { v[i - 1] + 1 };
            let mut y = x - k;
            while x < n && y < m && a[x as usize] == b[y as usize] {
                x += 1;
                y += 1;
            }
            v[i] = x;
            row.push(x);
            if x >= n && y >= m {
                trace.push(row);
                return Some(walk_back(&trace, n, m));
            }
        }
        trace.push(row);
    }
    None
}

/// The matched pairs along the path [`edit_path`] found, from `(n, m)` back.
fn walk_back(trace: &[Vec<isize>], n: isize, m: isize) -> Vec<(usize, usize)> {
    let at = |row: &[isize], d: isize, k: isize| row[((k + d) / 2) as usize];
    let mut pairs = Vec::new();
    let (mut x, mut y) = (n, m);
    for d in (1..trace.len() as isize).rev() {
        let k = x - y;
        let prev = &trace[(d - 1) as usize];
        let down = k == -d || (k != d && at(prev, d - 1, k - 1) < at(prev, d - 1, k + 1));
        let prev_k = if down { k + 1 } else { k - 1 };
        let prev_x = at(prev, d - 1, prev_k);
        let prev_y = prev_x - prev_k;
        // Back along this step's run of matches to where its edit landed.
        let (from_x, from_y) = if down { (prev_x, prev_y + 1) } else { (prev_x + 1, prev_y) };
        while x > from_x && y > from_y {
            x -= 1;
            y -= 1;
            pairs.push((x as usize, y as usize));
        }
        (x, y) = (prev_x, prev_y);
    }
    // The first run of matches, from (0, 0).
    while x > 0 && y > 0 {
        x -= 1;
        y -= 1;
        pairs.push((x as usize, y as usize));
    }
    pairs.reverse();
    pairs
}

/// Pairs of equal items, in order on both sides: each item of `b` takes the
/// next item of `a` with the same content after the last pair. Never out of
/// order, though it may miss matches.
fn greedy_in_order(a: &[u32], b: &[u32]) -> Vec<(usize, usize)> {
    let mut where_in_a: HashMap<u32, Vec<usize>> = HashMap::new();
    for (i, &code) in a.iter().enumerate() {
        where_in_a.entry(code).or_default().push(i);
    }
    let mut out = Vec::new();
    let mut next = 0usize;
    for (j, code) in b.iter().enumerate() {
        if let Some(places) = where_in_a.get(code) {
            if let Some(&i) = places.get(places.partition_point(|&i| i < next)) {
                out.push((i, j));
                next = i + 1;
            }
        }
    }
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

    /// What an id-less rewrite stamps, given the page before it and after.
    fn stamped_after(previous: &str, filled: &str) -> usize {
        crate::sync::agent_prose::changes(previous, filled).stamped.len()
    }

    /// The fourth review's case: past the cap, sections with blank spacers,
    /// the first heading renamed, the last body edited and the first spacer
    /// dropped. Every unchanged block keeps its own id, and only the two
    /// changed blocks are stamped (not the spacers, by shuffled ids).
    #[test]
    fn past_the_cap_repeated_spacers_keep_their_own_ids() {
        let k = 700; // 2,100 blocks
        let previous: String = (0..k)
            .map(|i| format!(r#"<h2 id="h{i}">Section {i}</h2><p id="b{i}">Body {i}</p><p id="s{i}"></p>"#))
            .collect();
        let html: String = (0..k)
            .map(|i| {
                let heading = if i == 0 { "Renamed".to_string() } else { format!("Section {i}") };
                let body = if i == k - 1 { "Edited".to_string() } else { format!("Body {i}") };
                let spacer = if i == 0 { "" } else { "<p></p>" };
                format!("<h2>{heading}</h2><p>{body}</p>{spacer}")
            })
            .collect();
        let mut mint = counter();
        let out = fill_block_ids_reusing(&html, &previous, &HashSet::new(), &mut mint);
        let ids = ids_in(&out);
        let mut expected: Vec<String> = Vec::new();
        for i in 0..k {
            expected.push(if i == 0 { "new".into() } else { format!("h{i}") });
            expected.push(if i == k - 1 { "new".into() } else { format!("b{i}") });
            if i > 0 {
                expected.push(format!("s{i}"));
            }
        }
        assert_eq!(ids.len(), expected.len());
        for (at, (got, want)) in ids.iter().zip(&expected).enumerate() {
            if want == "new" {
                assert!(got.starts_with("blk-test-"), "block {at} changed: a fresh id, got {got}");
            } else {
                assert_eq!(got, want, "block {at} keeps its own id");
            }
        }
        assert_eq!(stamped_after(&previous, &out), 2, "the renamed heading and the edited body");
    }

    /// Past the cap, a table-like run of labels and repeated "Yes" cells with
    /// a row gone and both ends changed: the other cells keep their own ids.
    #[test]
    fn past_the_cap_repeated_cells_keep_their_own_ids_when_a_row_goes() {
        let rows = 1060; // 2,120 blocks
        let previous: String = (0..rows)
            .map(|i| format!(r#"<p id="l{i}">Row {i}</p><p id="y{i}">Yes</p>"#))
            .collect();
        let html: String = (0..rows)
            .filter(|&i| i != 500)
            .map(|i| {
                let label = if i == 0 { "Renamed".to_string() } else { format!("Row {i}") };
                let cell = if i == rows - 1 { "No" } else { "Yes" };
                format!("<p>{label}</p><p>{cell}</p>")
            })
            .collect();
        let mut mint = counter();
        let out = fill_block_ids_reusing(&html, &previous, &HashSet::new(), &mut mint);
        let ids = ids_in(&out);
        let mut expected: Vec<String> = Vec::new();
        for i in (0..rows).filter(|&i| i != 500) {
            expected.push(if i == 0 { "new".into() } else { format!("l{i}") });
            expected.push(if i == rows - 1 { "new".into() } else { format!("y{i}") });
        }
        assert_eq!(ids.len(), expected.len());
        for (at, (got, want)) in ids.iter().zip(&expected).enumerate() {
            if want == "new" {
                assert!(got.starts_with("blk-test-"), "block {at} changed: a fresh id, got {got}");
            } else {
                assert_eq!(got, want, "block {at} keeps its own id");
            }
        }
        assert_eq!(stamped_after(&previous, &out), 2, "the renamed label and the changed cell");
    }

    /// Under the cap, repeated blocks that moved keep their ids even when
    /// another copy was deleted: here the in-order match can only keep A, B
    /// and C, so the Ys pair by content, first come. Only a piece too big to
    /// match in order (and with nothing to split at) holds back ambiguous
    /// content.
    #[test]
    fn moved_repeated_blocks_keep_their_ids_when_another_copy_goes() {
        let previous = r#"<p id="a">A</p><p id="b">B</p><p id="c">C</p><p id="y1">Y</p><p id="y2">Y</p><p id="y3">Y</p>"#;
        let mut mint = counter();
        let out = fill_block_ids_reusing("<p>Y</p><p>Y</p><p>A</p><p>B</p><p>C</p>", previous, &HashSet::new(), &mut mint);
        assert_eq!(ids_in(&out), ["y1", "y2", "a", "b", "c"], "{out}");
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

    /// A small deterministic generator for the property tests.
    fn xorshift(seed: &mut u64) -> u64 {
        *seed ^= *seed << 13;
        *seed ^= *seed >> 7;
        *seed ^= *seed << 17;
        *seed
    }

    fn random_codes(seed: &mut u64, alphabet: u64, max_len: u64) -> Vec<u32> {
        let len = xorshift(seed) % (max_len + 1);
        (0..len).map(|_| (xorshift(seed) % alphabet) as u32).collect()
    }

    /// Valid pairs: equal items, increasing on both sides.
    fn assert_in_order(a: &[u32], b: &[u32], pairs: &[(usize, usize)]) {
        for w in pairs.windows(2) {
            assert!(w[0].0 < w[1].0 && w[0].1 < w[1].1, "out of order: {pairs:?}");
        }
        for &(i, j) in pairs {
            assert_eq!(a[i], b[j], "unequal pair ({i}, {j})");
        }
    }

    /// The edit search finds a longest common subsequence, as the table does,
    /// and gives up exactly when that takes more edits than allowed.
    #[test]
    fn edit_path_finds_a_longest_common_subsequence() {
        let mut seed = 0x2545_f491_4f6c_dd1d;
        for _ in 0..3000 {
            let alphabet = 1 + xorshift(&mut seed) % 4;
            let a = random_codes(&mut seed, alphabet, 14);
            let b = random_codes(&mut seed, alphabet, 14);
            let longest = common_subsequence(&a, &b).len();
            let pairs = edit_path(&a, &b, 64).expect("28 edits at most");
            assert_in_order(&a, &b, &pairs);
            assert_eq!(pairs.len(), longest, "a = {a:?}, b = {b:?}");
            let edits = a.len() + b.len() - 2 * longest;
            assert!(edit_path(&a, &b, edits).is_some(), "found within {edits} edits");
            if edits > 0 {
                assert!(edit_path(&a, &b, edits - 1).is_none(), "not within {}", edits - 1);
            }
        }
    }

    /// The greedy pairing never crosses and only pairs equal content.
    #[test]
    fn greedy_in_order_never_crosses() {
        let mut seed = 0x9e37_79b9_7f4a_7c15;
        for _ in 0..3000 {
            let alphabet = 1 + xorshift(&mut seed) % 4;
            let a = random_codes(&mut seed, alphabet, 20);
            let b = random_codes(&mut seed, alphabet, 20);
            assert_in_order(&a, &b, &greedy_in_order(&a, &b));
        }
        assert_eq!(greedy_in_order(&[0, 1, 0, 1], &[1, 0, 1, 0]), [(1, 0), (2, 1), (3, 2)]);
    }

    /// An all-repeated page past the table's cap, its first Yes gone and its
    /// last No changed: the edit search keeps every other id in place.
    #[test]
    fn past_the_cap_an_all_repeated_page_keeps_its_ids() {
        let pairs = 1100; // 2,200 blocks, every one repeated
        let previous: String = (0..pairs).map(|i| format!(r#"<p id="y{i}">Yes</p><p id="n{i}">No</p>"#)).collect();
        let html: String = (0..pairs)
            .map(|i| {
                let yes = if i == 0 { "" } else { "<p>Yes</p>" };
                let no = if i == pairs - 1 { "<p>Maybe</p>" } else { "<p>No</p>" };
                format!("{yes}{no}")
            })
            .collect();
        let mut mint = counter();
        let out = fill_block_ids_reusing(&html, &previous, &HashSet::new(), &mut mint);
        let ids = ids_in(&out);
        let mut expected: Vec<String> = Vec::new();
        for i in 0..pairs {
            if i > 0 {
                expected.push(format!("y{i}"));
            }
            expected.push(if i == pairs - 1 { "new".into() } else { format!("n{i}") });
        }
        assert_eq!(ids.len(), expected.len());
        for (at, (got, want)) in ids.iter().zip(&expected).enumerate() {
            if want == "new" {
                assert!(got.starts_with("blk-test-"), "block {at}: a fresh id, got {got}");
            } else {
                assert_eq!(got, want, "block {at} keeps its own id");
            }
        }
        assert_eq!(stamped_after(&previous, &out), 1, "only Maybe");
    }

    /// The fifth review's cases, past the table's cap: a long run of repeated
    /// pairs with a unique block moved into its middle and one line added, a
    /// copy deleted at the start and another added at the end, and two flips
    /// far apart. Each stamps only what changed.
    #[test]
    fn past_the_cap_few_edits_shuffle_nothing() {
        let run = |from: usize, to: usize| -> String { (from..to).map(|_| "<p>Yes</p><p>No</p>").collect() };
        let ids_run = |from: usize, to: usize| -> String {
            (from..to).map(|i| format!(r#"<p id="y{i}">Yes</p><p id="n{i}">No</p>"#)).collect()
        };
        // A unique block moved to the middle, a line added at the end.
        let previous = format!(r#"<p id="u">Unique</p>{}"#, ids_run(0, 1100));
        let html = format!("{}<p>Unique</p>{}<p>Added</p>", run(0, 550), run(550, 1100));
        let mut mint = counter();
        let out = fill_block_ids_reusing(&html, &previous, &HashSet::new(), &mut mint);
        let ids = ids_in(&out);
        assert_eq!((ids[0].as_str(), ids[1].as_str(), ids[1100].as_str(), ids[1101].as_str()), ("y0", "n0", "u", "y550"));
        assert_eq!(stamped_after(&previous, &out), 2, "Unique moved, Added new");
        // A copy deleted at the start, another added at the end.
        let previous = ids_run(0, 1100);
        let html = format!("<p>No</p>{}<p>Yes</p>", run(1, 1100));
        let mut mint = counter();
        let out = fill_block_ids_reusing(&html, &previous, &HashSet::new(), &mut mint);
        let ids = ids_in(&out);
        assert_eq!((ids[0].as_str(), ids[1].as_str(), ids[2].as_str()), ("n0", "y1", "n1"));
        assert_eq!(stamped_after(&previous, &out), 1, "the added Yes");
        // Two flips far apart.
        let previous = ids_run(0, 1100);
        let html: String = (0..1100)
            .map(|i| match i {
                100 => "<p>No</p><p>No</p>",
                1000 => "<p>Yes</p><p>Yes</p>",
                _ => "<p>Yes</p><p>No</p>",
            })
            .collect();
        let mut mint = counter();
        let out = fill_block_ids_reusing(&html, &previous, &HashSet::new(), &mut mint);
        // (Between the flips, keeping each pair's ids and slipping them by one
        // pair are equally long matches of identical content; either is fine.)
        assert_eq!(stamped_after(&previous, &out), 2, "the two flipped blocks");
    }

    /// Past the table's cap, the last block of a long repeated run moved to
    /// the front: the edit search keeps every other id and the move is
    /// stamped. (Pairing greedily would jump to the end and lose them all.)
    #[test]
    fn past_the_cap_a_block_moved_to_the_front_keeps_the_run_in_place() {
        let previous: String = (0..1100)
            .map(|i| format!(r#"<p id="y{i}">Yes</p><p id="n{i}">No</p>"#))
            .chain(std::iter::once(r#"<p id="z">Last</p>"#.to_string()))
            .collect();
        let html: String = std::iter::once("<p>Last</p>".to_string())
            .chain((0..1100).map(|_| "<p>Yes</p><p>No</p>".to_string()))
            .collect();
        let mut mint = counter();
        let out = fill_block_ids_reusing(&html, &previous, &HashSet::new(), &mut mint);
        let ids = ids_in(&out);
        assert_eq!(ids[0], "z");
        for i in 0..1100 {
            assert_eq!((ids[1 + 2 * i].as_str(), ids[2 + 2 * i].as_str()), (format!("y{i}").as_str(), format!("n{i}").as_str()));
        }
        assert_eq!(stamped_after(&previous, &out), 1, "the moved block");
    }

    /// Past both limits (tiny ones here), the middle pairs greedily in order,
    /// a block that moved still pairs when its content is left over once on
    /// each side, and repeated content left over doesn't pair at all.
    #[test]
    fn past_both_limits_pairs_stay_in_order() {
        let tiny = MatchCaps { cells: 1, edits: 1 };
        let previous = r#"<p id="a">A</p><p id="b">B</p><p id="y1">Y</p><p id="y2">Y</p><p id="c">C</p><p id="d">D</p>"#;
        let mut mint = counter();
        let out = fill_block_ids_reusing_within("<p>D2</p><p>B</p><p>Y</p><p>Y</p><p>C</p><p>A</p>", previous, &HashSet::new(), &mut mint, tiny);
        assert_eq!(ids_in(&out), ["blk-test-0001", "b", "y1", "y2", "c", "a"], "{out}");
        assert_eq!(stamped_after(previous, &out), 2, "D2 new, A moved");
        let previous = r#"<p id="y1">Y</p><p id="y2">Y</p><p id="a">A</p><p id="b">B</p>"#;
        let mut mint = counter();
        let out = fill_block_ids_reusing_within("<p>A</p><p>B</p><p>Y</p><p>Y</p>", previous, &HashSet::new(), &mut mint, tiny);
        assert_eq!(ids_in(&out), ["a", "b", "blk-test-0001", "blk-test-0002"], "{out}");
    }

    /// The sixth review's case: past both limits (600 paragraphs rewritten,
    /// so more than 1,000 edits, on a page past the table's cap), an 800-row
    /// table of labels and "Yes" cells gains a row at the top. Every unchanged
    /// cell keeps its own id, and only the 603 changed blocks are stamped.
    #[test]
    fn past_both_limits_a_long_table_keeps_its_ids() {
        let previous: String = (0..600)
            .map(|i| format!(r#"<p id="p{i}">Para {i}</p>"#))
            .chain((0..800).map(|k| format!(r#"<p id="l{k}">Label {k}</p><p id="y{k}">Yes</p>"#)))
            .chain(std::iter::once(r#"<p id="z">Last</p>"#.to_string()))
            .collect();
        let html: String = (0..600)
            .map(|i| format!("<p>Rewritten {i}</p>"))
            .chain(std::iter::once("<p>Label new</p><p>Yes</p>".to_string()))
            .chain((0..800).map(|k| format!("<p>Label {k}</p><p>Yes</p>")))
            .chain(std::iter::once("<p>Last, changed</p>".to_string()))
            .collect();
        let mut mint = counter();
        let out = fill_block_ids_reusing(&html, &previous, &HashSet::new(), &mut mint);
        let ids = ids_in(&out);
        for k in 0..800 {
            assert_eq!((ids[602 + 2 * k].as_str(), ids[603 + 2 * k].as_str()), (format!("l{k}").as_str(), format!("y{k}").as_str()), "row {k}");
        }
        assert_eq!(stamped_after(&previous, &out), 603, "600 rewritten, the new row's two cells, the last paragraph");
    }

    /// Past both limits, unique content that swapped places can't anchor
    /// both ways: pairs stay in order (one of the two keeps its id).
    #[test]
    fn past_both_limits_crossing_unique_content_stays_in_order() {
        let tiny = MatchCaps { cells: 1, edits: 1 };
        let previous = r#"<p id="p">P</p><p id="q">Q</p><p id="z">Z</p>"#;
        let mut mint = counter();
        let out = fill_block_ids_reusing_within("<p>Q</p><p>P</p><p>W</p>", previous, &HashSet::new(), &mut mint, tiny);
        let ids = ids_in(&out);
        assert_eq!(ids.len(), 3);
        assert!(ids.contains(&"p".to_string()) && ids.contains(&"q".to_string()), "both move or keep their ids: {ids:?}");
        assert!(ids[2].starts_with("blk-test-"), "W is new");
    }

    /// Anchors appear exactly once on each side.
    #[test]
    fn anchors_are_content_found_once_on_each_side() {
        assert_eq!(unique_anchors(&["x", "x", "u"], &["x", "u"]), [(2, 1)]);
        assert_eq!(unique_anchors(&["u", "x"], &["x", "x", "u"]), [(0, 2)]);
        assert_eq!(unique_anchors(&["p", "q"], &["q", "p"]).len(), 1, "crossing: one stays");
    }

    /// One longest strictly increasing run, in order.
    #[test]
    fn increasing_chain_keeps_one_longest_run_in_order() {
        assert_eq!(increasing_chain(&[3, 0, 1, 5, 2, 4]), [1, 2, 4, 5]);
        assert_eq!(increasing_chain(&[]), Vec::<usize>::new());
        assert_eq!(increasing_chain(&[2, 2]).len(), 1, "strictly");
    }

    /// The seventh review's case: past both limits, a lone unique block moved
    /// into the middle of a long repeated run. Anchoring on it would pair the
    /// run's second half with its first; pairing greedily keeps every block,
    /// so that wins, and the moved block is stamped.
    #[test]
    fn past_both_limits_a_lone_moved_anchor_keeps_the_run_in_place() {
        let previous: String = (0..600)
            .map(|i| format!(r#"<p id="p{i}">Para {i}</p>"#))
            .chain(std::iter::once(r#"<p id="u">Unique</p>"#.to_string()))
            .chain((0..1100).map(|i| format!(r#"<p id="y{i}">Yes</p><p id="n{i}">No</p>"#)))
            .collect();
        let html: String = (0..600)
            .map(|i| format!("<p>Rewritten {i}</p>"))
            .chain((0..550).map(|_| "<p>Yes</p><p>No</p>".to_string()))
            .chain(std::iter::once("<p>Unique</p>".to_string()))
            .chain((550..1100).map(|_| "<p>Yes</p><p>No</p>".to_string()))
            .chain(std::iter::once("<p>Added</p>".to_string()))
            .collect();
        let mut mint = counter();
        let out = fill_block_ids_reusing(&html, &previous, &HashSet::new(), &mut mint);
        let ids = ids_in(&out);
        for i in 0..550 {
            assert_eq!((ids[600 + 2 * i].as_str(), ids[601 + 2 * i].as_str()), (format!("y{i}").as_str(), format!("n{i}").as_str()));
        }
        assert_eq!(ids[1700], "u");
        assert_eq!((ids[1701].as_str(), ids[1702].as_str()), ("y550", "n550"));
        assert_eq!(stamped_after(&previous, &out), 602, "600 rewritten, Unique moved, Added");
    }

    /// The eighth review's case: both earlier triggers on one page, past both
    /// limits. The table keeps its anchors (its gaps are balanced); the moved
    /// unique block doesn't (its gaps lean opposite ways), so the repeated run
    /// matches exactly. Every row keeps its ids, and only real changes are
    /// stamped.
    #[test]
    fn past_both_limits_a_table_and_a_moved_anchor_on_one_page() {
        let previous: String = (0..600)
            .map(|i| format!(r#"<p id="p{i}">Para {i}</p>"#))
            .chain((0..800).map(|k| format!(r#"<p id="l{k}">Label {k}</p><p id="c{k}">Yes</p>"#)))
            .chain(std::iter::once(r#"<p id="u">Unique</p>"#.to_string()))
            .chain((0..1100).map(|i| format!(r#"<p id="y{i}">Yes</p><p id="n{i}">No</p>"#)))
            .collect();
        let html: String = (0..600)
            .map(|i| format!("<p>Rewritten {i}</p>"))
            .chain(std::iter::once("<p>Label new</p><p>Yes</p>".to_string()))
            .chain((0..800).map(|k| format!("<p>Label {k}</p><p>Yes</p>")))
            .chain((0..550).map(|_| "<p>Yes</p><p>No</p>".to_string()))
            .chain(std::iter::once("<p>Unique</p>".to_string()))
            .chain((550..1100).map(|_| "<p>Yes</p><p>No</p>".to_string()))
            .chain(std::iter::once("<p>Added</p>".to_string()))
            .collect();
        let mut mint = counter();
        let out = fill_block_ids_reusing(&html, &previous, &HashSet::new(), &mut mint);
        let ids = ids_in(&out);
        for k in 0..800 {
            assert_eq!((ids[602 + 2 * k].as_str(), ids[603 + 2 * k].as_str()), (format!("l{k}").as_str(), format!("c{k}").as_str()), "row {k}");
        }
        let run = 602 + 1600;
        for i in 0..550 {
            assert_eq!((ids[run + 2 * i].as_str(), ids[run + 1 + 2 * i].as_str()), (format!("y{i}").as_str(), format!("n{i}").as_str()));
        }
        assert_eq!(ids[run + 1100], "u");
        assert_eq!(stamped_after(&previous, &out), 604, "600 rewritten, the new row's two cells, Unique moved, Added");
    }

    /// An anchor is dropped only when its gaps lean opposite ways by the
    /// threshold: an insertion beside it leans one gap only.
    #[test]
    fn only_anchors_whose_gaps_lean_opposite_ways_are_dropped() {
        // One anchor at (0, 20): before it 0 old vs 20 new; after it 30 old vs 10 new.
        assert!(drop_moved_anchors(vec![(0, 20)], 31, 31).is_empty(), "moved");
        // Insertions before it only: before leans, after doesn't.
        assert_eq!(drop_moved_anchors(vec![(0, 20)], 11, 31), [(0, 20)]);
        // Leaning both the same way (more new on both sides): kept.
        assert_eq!(drop_moved_anchors(vec![(5, 20)], 10, 40), [(5, 20)]);
        // Under the threshold: kept.
        assert_eq!(drop_moved_anchors(vec![(3, 10)], 17, 17), [(3, 10)]);
        // Balanced neighbours keep each other.
        assert_eq!(drop_moved_anchors(vec![(1, 1), (3, 3), (5, 5)], 7, 7), [(1, 1), (3, 3), (5, 5)]);
    }
}
