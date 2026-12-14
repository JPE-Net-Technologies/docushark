//! Anchored, block-level prose writes (JP-239 part 1).
//!
//! The whole-page replace ([`super::DocHandle::replace_prose`], JP-238) rebuilds
//! the entire `prose:<page>` fragment. That's the right default, but a localized
//! edit ("reword this paragraph") shouldn't touch the rest of the page — both to
//! keep the CRDT delta minimal and to narrow the concurrency blast radius.
//!
//! The mechanism is a **block-level compare-and-swap**: the agent passes the
//! current *text* of the block it intends to change (the `anchor`), and the relay
//! replaces that block only if the anchor matches **exactly one** top-level block.
//! If the block drifted (a concurrent edit changed its text), the anchor no
//! longer matches and the write is refused — the anchor *is* the write
//! confirmation. An optional `anchor_until` extends the target to the inclusive
//! span of blocks from `anchor` through `anchor_until`.
//!
//! Matching is on **normalized plain text** (trim + collapse whitespace), so the
//! anchor can be supplied as the block's text *or* as the HTML `get_prose`
//! returned for it — tags are stripped to text either way. Marks/styling don't
//! participate in matching.
//!
//! Both the live path ([`super::DocHandle::replace_prose_block`]) and the cold
//! JSON path ([`replace_block_in_html`]) funnel through
//! [`replace_block_in_fragment_with_ids`], so they can't diverge: the cold path applies
//! the exact same fragment surgery on a throwaway `Doc` and re-serializes via
//! [`super::prose_html`].

use yrs::{
    Any, Doc, Out, ReadTxn, Text, Transact, TransactionMut, Xml, XmlElementPrelim, XmlElementRef,
    XmlFragment, XmlFragmentRef, XmlOut,
};

use super::prose_parse::{self, PmChild, PmNode};
use super::prose_validate::{FixAction, ProseFix};
use super::{build_prose_children, build_prose_node, prose_html, prose_schema};

/// One addressable prose leaf in the fragment tree (JP-429): the smallest
/// text-bearing block (a paragraph, heading, or code block) — a bullet's line,
/// a table cell's line, a quote's line — *wherever* it sits. `path` is the raw
/// child-index chain from the fragment root; `text` is its normalized text, the
/// anchor. Addressing the leaf (never a container) means a targeted edit can
/// never destroy surrounding structure: the leaf's container and every sibling —
/// including nested lists/tables — are untouched by the splice.
struct Target {
    path: Vec<u32>,
    text: String,
    /// The leaf's durable block id (JP-432 Pillar C), when it carries one.
    id: Option<String>,
}

/// How a caller names a block (JP-432 Pillar C): a durable `id` (stable across
/// text edits), the block's current text (`anchor` — the ephemeral
/// compare-and-swap), or both. When both are given they must resolve to the
/// SAME block ([`resolve_spec`]) — the id never silently wins over a stale
/// anchor, and a stale id fails hard instead of falling back to the anchor
/// (which could hit a lookalike block).
#[derive(Clone, Copy, Debug, Default)]
pub struct TargetSpec<'a> {
    pub id: Option<&'a str>,
    pub anchor: Option<&'a str>,
}

impl<'a> TargetSpec<'a> {
    /// Anchor-only spec — the pre-Pillar-C addressing form.
    pub fn text(anchor: &'a str) -> Self {
        Self { id: None, anchor: Some(anchor) }
    }

    /// Id-only spec.
    pub fn by_id(id: &'a str) -> Self {
        Self { id: Some(id), anchor: None }
    }

    /// From optional tool args; [`resolve_spec`] rejects the both-`None` form.
    pub fn new(id: Option<&'a str>, anchor: Option<&'a str>) -> Self {
        Self { id, anchor }
    }
}

/// The text-bearing leaf blocks an anchor can target. Everything else is a
/// container the walk descends *through* to reach these (lists, tables, cells,
/// list items, blockquotes, callouts, and any unknown wrapper). Also the
/// id-bearing set (JP-432 Pillar C) — shared with `prose_ids` and mirrored by
/// the editor's `BLOCK_ID_TYPES` + the `BLOCK_ATTRS` id rows.
pub(super) const TEXT_LEAVES: &[&str] = &["paragraph", "heading", "codeBlock"];

/// Replace the addressable leaf(s) matching `target` (through `until`, if
/// given) with the blocks parsed from `new_html`, in a single transaction.
///
/// Addressing reaches leaves at any depth (JP-429): a bullet's line, a cell's
/// line, a quote's line — matched by their text anchor and/or durable id
/// ([`TargetSpec`], JP-432 Pillar C). Because a *leaf* is replaced in its own
/// container, every sibling and all surrounding structure (lists, tables,
/// nested blocks) pass through verbatim; a targeted edit can't destroy them.
/// A list item must still start with a line of text afterwards (DSK-337), as
/// [`insert_block_in_fragment_with_ids`] requires: a replacement that holds an
/// item starting with another block, or that would leave the anchored item
/// starting with one, is refused (`ERR_INSERT_ITEM_HEAD`). Resolution happens
/// before any mutation, so an `Err` (no match / ambiguous / bad range / item
/// head) leaves the fragment untouched. An edit that empties the leaf's
/// container (or the page) re-seeds a single empty paragraph (the editor's "a
/// page is never truly empty" invariant). When the replaced leaf carried an id
/// and the replacement names none, the id is copied onto the replacement's
/// first leaf — a rewrite doesn't break links/addresses pointing at the block.
///
/// `mint` (JP-432 Pillar C) fills fresh ids into id-less replacement leaves
/// and re-mints ids colliding with blocks OUTSIDE the replaced span (the
/// replaced span's own ids stay claimable — the pasted-back-content case).
/// It is injected by the MCP tool layer and `None` everywhere else, so this
/// crate stays RNG-free (JP-338 determinism; the fixture corpus drives these
/// ops directly).
///
/// Returns the durable id each written top-level block carries
/// ([`written_block_ids`]): inherited, kept or filled. The MCP tool layer maps
/// the write's `fixes` onto them (DSK-67).
pub fn replace_block_in_fragment_with_ids(
    frag: &XmlFragmentRef,
    txn: &mut TransactionMut,
    target: TargetSpec<'_>,
    until: Option<TargetSpec<'_>>,
    new_html: &str,
    mint: Option<&mut dyn FnMut() -> String>,
) -> Result<Vec<Option<String>>, String> {
    // Snapshot the addressable leaves up front (owned, so the read-borrow is
    // released before we mutate).
    let targets = collect_targets(frag, &*txn);

    let start = resolve_spec(&targets, target, "anchor")?;
    let start_path = start.path.clone();
    let start_id = start.id.clone();
    let start_text = start.text.clone();
    let start_idx = *start_path.last().expect("target path is non-empty");

    let end_idx = match until {
        None => start_idx,
        Some(until) => {
            let end = resolve_spec(&targets, until, "anchorUntil")?;
            // Must be a sibling of `anchor` (same parent block) — a span across
            // different containers (e.g. two separate bullets, each its own list
            // item) has no single slot to splice, so it's refused.
            let same_parent = end.path.len() == start_path.len()
                && end.path[..end.path.len() - 1] == start_path[..start_path.len() - 1];
            if !same_parent {
                return Err("ERR_ANCHOR_RANGE: anchorUntil must be a sibling of anchor \
                            (same parent block)"
                    .into());
            }
            let ei = *end.path.last().unwrap();
            if ei < start_idx {
                return Err("ERR_ANCHOR_RANGE: anchorUntil matches a block before anchor".into());
            }
            ei
        }
    };
    let parent_path: Vec<u32> = start_path[..start_path.len() - 1].to_vec();
    let count = end_idx - start_idx + 1;

    // Gate (JP-328): validate + normalize the inserted blocks before they reach
    // the fragment, so an anchored write can't smuggle a malformed node past the
    // whole-page gate. Covers the live path (replace_prose_block) and the cold
    // path (replace_block_in_html delegates here).
    let (mut new_blocks, fixes) =
        super::prose_validate::sanitize_blocks(prose_parse::html_to_blocks(new_html));
    if !fixes.is_empty() {
        log::info!("prose_validate healed {} defect(s) in anchored prose write: {fixes:?}", fixes.len());
    }
    // A list item must start with a line of text (DSK-337), as insert_block
    // requires: every item in the replacement, and the item whose first line
    // it replaces. Before any mutation, so a refusal leaves the fragment as it was.
    let first_line = (start_text.as_str(), start_id.as_deref());
    let span = (start_idx, end_idx);
    if let Some((head, place)) =
        headless_after_replace(frag, &*txn, &parent_path, span, &new_blocks, first_line)
    {
        return Err(item_head_refusal(
            &head,
            &place,
            "Begin the content with a line of text where it replaces a list item's first line (a \
             block after that line stays in the item), and begin each list item in it with one; \
             delete_block with wholeItem: true removes a whole item.",
        ));
    }

    // Id continuity (JP-432 Pillar C): a replacement that names no ids of its
    // own inherits the replaced leaf's id, so a content rewrite doesn't sever
    // links or MCP addresses pointing at the block. A replacement that DOES
    // carry an id keeps it (the explicit id wins). Deterministic — this copies
    // an existing id, it never mints (JP-338: nothing in this crate mints).
    if let Some(old_id) = start_id {
        if !any_leaf_has_id(&new_blocks) {
            attach_id_to_first_leaf(&mut new_blocks, &old_id);
        }
    }

    // Fill (tool-layer mint only): protect every id on the page EXCEPT the
    // replaced span's own — those stay claimable by the replacement content.
    if let Some(mint) = mint {
        let span = start_idx..=end_idx;
        let taken: std::collections::HashSet<String> = targets
            .iter()
            .filter(|t| {
                !(t.path.len() == start_path.len()
                    && t.path[..t.path.len() - 1] == parent_path[..]
                    && span.contains(t.path.last().unwrap()))
            })
            .filter_map(|t| t.id.clone())
            .collect();
        super::prose_ids::fill_blocks(&mut new_blocks, &taken, mint);
    }

    let ids = written_block_ids(&new_blocks);
    splice(frag, txn, &parent_path, start_idx, count, &new_blocks);
    reseed_if_empty(frag, txn, &parent_path);
    Ok(ids)
}

/// The durable id of each written top-level block: its own, or for a list item
/// the inserted content was wrapped in, its content's. None for a block that
/// carries none (a list, a table). One entry per block, in order (DSK-67).
pub fn written_block_ids(blocks: &[PmNode]) -> Vec<Option<String>> {
    fn own_id(node: &PmNode) -> Option<String> {
        node.attrs.iter().find(|(k, v)| k == "id" && !v.is_empty()).map(|(_, v)| v.clone())
    }
    blocks
        .iter()
        .map(|block| {
            own_id(block).or_else(|| match (block.node_type.as_str(), block.children.first()) {
                ("listItem" | "taskItem", Some(PmChild::Node(content))) => own_id(content),
                _ => None,
            })
        })
        .collect()
}

/// Where to place inserted blocks relative to the anchored unit (JP-435 / B3).
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum InsertSide {
    Before,
    After,
}

/// Insert the blocks parsed from `new_html` as **structural siblings** of the
/// unit the `anchor` resolves to — an additive edit that never rewrites the page
/// (JP-435, Pillar B). The anchor still matches a text *leaf* (reusing the same
/// resolver as the replace path); the verb then walks up to that leaf's
/// **structural unit** ([`resolve_structural_unit`]) and inserts beside it. When
/// the unit is a list item, inserted blocks are wrapped as new items of the same
/// kind, so "insert after this bullet" makes a new bullet — not a bare paragraph
/// dropped into the list. A list item must start with a line of text, as the
/// editor's schema requires (it drops an item that doesn't): beside a list
/// item, a block after a line joins that line's new item, and content that
/// begins with another block, or holds a list item that does, is refused
/// (`ERR_INSERT_ITEM_HEAD`). Resolution happens before any mutation, so an
/// `Err` leaves the fragment untouched.
///
/// Returns the durable id each inserted block carries ([`written_block_ids`];
/// for content wrapped into a list item, the content's), for the MCP tool
/// layer's `fixes` (DSK-67).
pub fn insert_block_in_fragment_with_ids(
    frag: &XmlFragmentRef,
    txn: &mut TransactionMut,
    target: TargetSpec<'_>,
    side: InsertSide,
    new_html: &str,
    mint: Option<&mut dyn FnMut() -> String>,
) -> Result<Vec<Option<String>>, String> {
    // Owned (releases the read-borrow before we mutate), mirroring the replace path.
    let targets = collect_targets(frag, &*txn);
    let anchor = resolve_spec(&targets, target, "anchor")?;
    let leaf_path = anchor.path.clone();
    let anchor_line = (anchor.text.clone(), anchor.id.clone());
    let unit = resolve_structural_unit(frag, &*txn, &leaf_path);

    // Same JP-328 gate as replace/whole-page: validate the inserted blocks first.
    let (new_blocks, fixes) =
        super::prose_validate::sanitize_blocks(prose_parse::html_to_blocks(new_html));
    if !fixes.is_empty() {
        log::info!("prose_validate healed {} defect(s) in structural insert: {fixes:?}", fixes.len());
    }
    if new_blocks.is_empty() {
        return Err("ERR_INSERT_EMPTY: no insertable content".into());
    }
    // Where the content holds a list item that doesn't start with a line, and
    // whether its first block would head a new item, for the refusal below.
    let content_place = headless_item_place(&new_blocks);
    let begins_with_block = unit.wrap.is_some()
        && new_blocks.first().is_some_and(|first| {
            !matches!(
                first.node_type.as_str(),
                "paragraph" | "bulletList" | "orderedList" | "taskList"
            )
        });
    // Wrap into list items of the unit's kind, after the gate: the gate has
    // seen the content as written, and the wrapper adds only items built to the
    // schema. (The gate keeps a listItem/taskItem wherever it sits, so a bare
    // one in the content is inserted as it is.)
    let mut blocks = match &unit.wrap {
        Some(item_type) => wrap_as_items(new_blocks, item_type),
        None => new_blocks,
    };
    // A list item must start with a line of text, as the editor's schema
    // (`paragraph block*`) requires: the editor drops an item that doesn't.
    // Every item in the content is checked, nested ones included.
    if let Some(item) = blocks.iter().find_map(first_headless_item) {
        let (head, place) = match content_place {
            Some(found) if !begins_with_block => found,
            _ => (
                item_head(item),
                new_item_place(&anchor_line.0, anchor_line.1.as_deref()),
            ),
        };
        return Err(item_head_refusal(
            &head,
            &place,
            "Begin the content, and each list item in it, with a line of text (beside a list item, \
             a block after a line joins that line's item), or anchor a block outside the list; \
             insert_section adds a heading with its body.",
        ));
    }
    if blocks.is_empty() {
        return Err("ERR_INSERT_EMPTY: no insertable content".into());
    }
    // Fill (tool-layer mint only, JP-432 Pillar C): inserted content is purely
    // additive, so every id already on the page is protected from collision.
    if let Some(mint) = mint {
        let taken: std::collections::HashSet<String> =
            targets.iter().filter_map(|t| t.id.clone()).collect();
        super::prose_ids::fill_blocks(&mut blocks, &taken, mint);
    }
    let idx = match side {
        InsertSide::Before => unit.index,
        InsertSide::After => unit.index + 1,
    };
    let ids = written_block_ids(&blocks);
    // count = 0 → pure insertion (remove nothing), reusing the splice machinery.
    splice(frag, txn, &unit.parent_path, idx, 0, &blocks);
    Ok(ids)
}

/// The structural unit a leaf belongs to, as a `(parent, index)` splice slot plus
/// the list-item type (if any) inserted content must be wrapped in. The unit's
/// path is always a *prefix* of the leaf's path — this is the "walk up one
/// container level" of the structural-addressing design.
struct StructuralUnit {
    /// Container holding the unit (empty = the fragment root).
    parent_path: Vec<u32>,
    /// The unit's index among that container's children.
    index: u32,
    /// List-item node type (`listItem` / `taskItem`) to wrap inserted blocks in,
    /// or `None` when the leaf is itself the flow block (top-level / quote / cell).
    wrap: Option<String>,
}

/// Resolve a leaf's enclosing structural unit (JP-435 / B2). Default is the
/// innermost unit: a leaf inside a **list item** promotes to the *item* (the
/// reorderable unit); anywhere else the leaf is itself a flow block within its
/// container (root / blockquote / callout / cell), operated on in place. Table
/// row/column ops are a separate verb (Pillar D), so a cell's leaf is still just
/// a flow block here.
fn resolve_structural_unit<T: ReadTxn>(
    frag: &XmlFragmentRef,
    txn: &T,
    leaf_path: &[u32],
) -> StructuralUnit {
    let len = leaf_path.len();
    // A top-level leaf is its own unit, directly under the fragment root.
    if len <= 1 {
        return StructuralUnit { parent_path: Vec::new(), index: leaf_path.first().copied().unwrap_or(0), wrap: None };
    }
    let parent_path = &leaf_path[..len - 1];
    let parent_tag = descend(frag, txn, parent_path).map(|e| e.tag().to_string());
    if matches!(parent_tag.as_deref(), Some("listItem") | Some("taskItem")) {
        // The list item is the unit; its parent is the list (one level further up).
        StructuralUnit {
            parent_path: leaf_path[..len - 2].to_vec(),
            index: leaf_path[len - 2],
            wrap: parent_tag,
        }
    } else {
        StructuralUnit { parent_path: parent_path.to_vec(), index: leaf_path[len - 1], wrap: None }
    }
}

/// True when any [`TEXT_LEAVES`] node in the tree carries a non-empty `id`.
fn any_leaf_has_id(blocks: &[PmNode]) -> bool {
    fn walk(node: &PmNode) -> bool {
        if TEXT_LEAVES.contains(&node.node_type.as_str()) {
            return node.attrs.iter().any(|(k, v)| k == "id" && !v.is_empty());
        }
        node.children.iter().any(|c| match c {
            PmChild::Node(n) => walk(n),
            PmChild::Text { .. } => false,
        })
    }
    blocks.iter().any(walk)
}

/// Copy `id` onto the first [`TEXT_LEAVES`] node (document order) that lacks
/// one — the id-continuity half of the replace path. No-op when the tree holds
/// no leaves (e.g. an atoms-only replacement).
fn attach_id_to_first_leaf(blocks: &mut [PmNode], id: &str) {
    fn walk(node: &mut PmNode, id: &str) -> bool {
        if TEXT_LEAVES.contains(&node.node_type.as_str()) {
            if !node.attrs.iter().any(|(k, _)| k == "id") {
                node.attrs.push(("id".to_string(), id.to_string()));
            }
            return true;
        }
        for c in &mut node.children {
            if let PmChild::Node(n) = c {
                if walk(n, id) {
                    return true;
                }
            }
        }
        false
    }
    for b in blocks.iter_mut() {
        if walk(b, id) {
            return;
        }
    }
}

/// Wrap each block as a list item of `item_type` (`listItem` / `taskItem`) unless
/// it already is one. A new `taskItem` defaults to unchecked.
///
/// A list among the blocks gives up its items instead, and they join the
/// anchor's list at the anchor's level (DSK-335): wrapping the list whole would
/// nest it, one level too deep, under a new item with no text of its own.
///
/// Any other block that can't start a list item (anything but a paragraph)
/// joins the new item before it, as the editor keeps an image or a code block
/// under a bullet's line. One that comes first stays its own item, for the
/// caller to refuse.
fn wrap_as_items(blocks: Vec<PmNode>, item_type: &str) -> Vec<PmNode> {
    let mut items: Vec<PmNode> = Vec::new();
    for block in blocks {
        if matches!(block.node_type.as_str(), "bulletList" | "orderedList" | "taskList") {
            for child in block.children {
                if let PmChild::Node(item) = child {
                    items.push(as_item(item, item_type));
                }
            }
        } else if block.node_type != "paragraph" && !items.is_empty() {
            if let Some(last) = items.last_mut() {
                last.children.push(PmChild::Node(block));
            }
        } else {
            items.push(as_item(block, item_type));
        }
    }
    items
}

/// `node` as a list item of `item_type`: an item of that type as it is; an item
/// of the other kind converted, keeping its content (a new `taskItem` is
/// unchecked, a `listItem` has no checkbox); any other block wrapped.
fn as_item(node: PmNode, item_type: &str) -> PmNode {
    if node.node_type == item_type {
        return node;
    }
    let attrs = if item_type == "taskItem" {
        vec![("checked".to_string(), "false".to_string())]
    } else {
        Vec::new()
    };
    let children = if matches!(node.node_type.as_str(), "listItem" | "taskItem") {
        node.children
    } else {
        vec![PmChild::Node(node)]
    };
    PmNode { node_type: item_type.to_string(), attrs, children }
}

/// True when a list item starts with a paragraph, as the editor's schema
/// (`paragraph block*`) requires.
fn starts_with_line(item: &PmNode) -> bool {
    matches!(item.children.first(), Some(PmChild::Node(first)) if first.node_type == "paragraph")
}

/// The first list item, in document order, in `node`'s subtree (`node`
/// included) that doesn't start with a line of text.
fn first_headless_item(node: &PmNode) -> Option<&PmNode> {
    if matches!(node.node_type.as_str(), "listItem" | "taskItem") && !starts_with_line(node) {
        return Some(node);
    }
    node.children.iter().find_map(|child| match child {
        PmChild::Node(n) => first_headless_item(n),
        PmChild::Text { .. } => None,
    })
}

/// What would head a list item that doesn't start with a line, in words, for a
/// refusal.
fn item_head(item: &PmNode) -> String {
    match item.children.first() {
        Some(PmChild::Node(first)) => block_name(&first.node_type),
        Some(PmChild::Text { .. }) => "bare text".to_string(),
        None => "nothing".to_string(),
    }
}

/// A block of `node_type`, in words, for a message.
fn block_name(node_type: &str) -> String {
    let name = match node_type {
        "paragraph" => "a line of text",
        "heading" => "a heading",
        "codeBlock" => "a code block",
        "blockquote" => "a quote",
        "table" => "a table",
        "tableRow" => "a table row",
        "tableCell" | "tableHeader" => "a table cell",
        "horizontalRule" => "a rule",
        "image" => "an image",
        "callout" => "a callout",
        "bulletList" | "orderedList" | "taskList" => "a nested list",
        "listItem" => "a list item",
        "taskItem" => "a task item",
        "mathBlock" => "a math block",
        "figure" => "a figure",
        "figcaption" => "a caption",
        "gallery" => "a gallery",
        "bibliography" => "a bibliography",
        "embeddedGroup" => "an embedded group",
        other => {
            let words = lower_words(other);
            return match words.ends_with(" block") {
                true => format!("a {words}"),
                false => format!("a {words} block"),
            };
        }
    };
    name.to_string()
}

/// A `camelCase` node type as lowercase words: `someType` → `some type`.
fn lower_words(node_type: &str) -> String {
    let mut out = String::with_capacity(node_type.len() + 4);
    for c in node_type.chars() {
        if c.is_uppercase() {
            out.push(' ');
        }
        out.extend(c.to_lowercase());
    }
    out
}

/// The refusal for a write that would make a list item start with `head` (a
/// block, in words), naming the item by `place`, then `advice` for the tool the
/// content came through. The first sentence is the same for every write.
fn item_head_refusal(head: &str, place: &str, advice: &str) -> String {
    format!(
        "ERR_INSERT_ITEM_HEAD: a list item must start with a line of text, and this content \
         would make one that starts with {head} ({place}). {advice}"
    )
}

/// A line's text for a message, quoted: whitespace collapsed, cut at 40
/// characters.
fn quoted(text: &str) -> String {
    let text = normalize(text);
    match text.char_indices().nth(40) {
        Some((cut, _)) => format!("\"{}…\"", &text[..cut]),
        None => format!("\"{text}\""),
    }
}

/// The first list item in content, in document order, that doesn't start with
/// a line of text: the block that would head it (in words) and where it is
/// (`item 2 of the list at block 1 of the content`). The same item
/// [`first_headless_item`] finds.
fn headless_item_place(blocks: &[PmNode]) -> Option<(String, String)> {
    blocks.iter().enumerate().find_map(|(i, block)| {
        headless_place_in(block, &format!("block {} of the content", i + 1), true)
    })
}

/// [`headless_item_place`] in `node`'s subtree. `name` says where `node` is;
/// `top`: `node` is a block of the content itself.
fn headless_place_in(node: &PmNode, name: &str, top: bool) -> Option<(String, String)> {
    if matches!(node.node_type.as_str(), "listItem" | "taskItem") && !starts_with_line(node) {
        return Some((item_head(node), name.to_string()));
    }
    let list = matches!(
        node.node_type.as_str(),
        "bulletList" | "orderedList" | "taskList"
    );
    node.children.iter().enumerate().find_map(|(i, child)| {
        let PmChild::Node(child) = child else {
            return None;
        };
        if !list {
            // A quote's, a cell's or an item's blocks are where it is.
            return headless_place_in(child, name, false);
        }
        let list_name = if top {
            format!("the list at {name}")
        } else {
            format!("a list in {name}")
        };
        headless_place_in(child, &format!("item {} of {list_name}", i + 1), false)
    })
}

/// The new item an insert beside a list item would make of a block that
/// begins the content, named by the anchored line's text or id.
fn new_item_place(text: &str, id: Option<&str>) -> String {
    if !normalize(text).is_empty() {
        format!("the new item beside {}", quoted(text))
    } else if let Some(id) = id {
        format!("the new item beside {id}")
    } else {
        "the new item".to_string()
    }
}

/// What would head a list item after a replace of the lines `start..=end`
/// under `parent_path` with `new_blocks`, when it isn't a line of text, and
/// where that item is (DSK-337): the first such item in the replacement, or the
/// item the lines belong to when the span starts at its first line, named by
/// that line's text or id (`first_line`). `None` when every item still starts
/// with a line.
fn headless_after_replace<T: ReadTxn>(
    frag: &XmlFragmentRef,
    txn: &T,
    parent_path: &[u32],
    (start, end): (u32, u32),
    new_blocks: &[PmNode],
    first_line: (&str, Option<&str>),
) -> Option<(String, String)> {
    if let Some(found) = headless_item_place(new_blocks) {
        return Some(found);
    }
    if start != 0 {
        return None;
    }
    let item = descend(frag, txn, parent_path)
        .filter(|e| matches!(e.tag().as_ref(), "listItem" | "taskItem"))?;
    // The item's first block after the write: the replacement's, or with an
    // empty replacement the block after the span. An item left empty gets an
    // empty line ([`reseed_if_empty`]).
    let head = match new_blocks.first() {
        Some(first) => (first.node_type != "paragraph").then(|| block_name(&first.node_type)),
        None => match item.get(txn, end + 1)? {
            XmlOut::Element(next) => {
                (next.tag().as_ref() != "paragraph").then(|| block_name(next.tag()))
            }
            _ => Some("bare text".to_string()),
        },
    }?;
    // A target is matched by its text or its id, so it has one of them.
    let place = match first_line {
        (text, _) if !normalize(text).is_empty() => {
            format!("the item whose first line is {}", quoted(text))
        }
        (_, Some(id)) => format!("the item whose first line is {id}"),
        _ => "the anchored item".to_string(),
    };
    Some((head, place))
}

/// Give every list item in whole content (a page, or a section's body) that
/// doesn't start with a line of text an empty line before its first block, as
/// the editor's schema (`paragraph block*`) requires (DSK-337). An item's first
/// block is taken as the write gate will leave it ([`gated_head`]): an item the
/// gate empties, or that it leaves headed by a line, is not touched. Returns
/// the content, serialized again only when an item was repaired, and a fix per
/// item: `nodeType` is the block that began it, `path` where the item is
/// (`0/bulletList/2/listItem`: the third item of the list at block 0).
///
/// Whole-content writes only: an anchored write refuses instead
/// (`ERR_INSERT_ITEM_HEAD`), and no read or hydration path calls it, so a page
/// stored before the rule loads as it is.
pub fn repair_list_item_heads(html: &str) -> (String, Vec<ProseFix>) {
    let mut blocks = prose_parse::html_to_blocks(html);
    let fixes = repair_blocks(&mut blocks);
    if fixes.is_empty() {
        return (html.to_string(), fixes);
    }
    (super::prose_ids::blocks_to_html(&blocks), fixes)
}

/// [`repair_list_item_heads`] for a section's body, which is spliced into its
/// page between headings: always serialized again from its blocks, so it is
/// complete HTML on its own. An unclosed `<ul><li>` spliced as written would
/// take in every section after it.
pub fn normalize_section_body(html: &str) -> (String, Vec<ProseFix>) {
    let mut blocks = prose_parse::html_to_blocks(html);
    let fixes = repair_blocks(&mut blocks);
    (super::prose_ids::blocks_to_html(&blocks), fixes)
}

/// [`repair_list_item_heads`] on parsed blocks, in place.
fn repair_blocks(blocks: &mut [PmNode]) -> Vec<ProseFix> {
    let mut fixes = Vec::new();
    for (i, block) in blocks.iter_mut().enumerate() {
        let path = format!("{i}/{}", block.node_type);
        repair_items(block, &path, &mut fixes);
    }
    fixes
}

/// Repair the items in `node`'s subtree (`node` included), each item before
/// the items nested in it. Paths count the line an item gets.
fn repair_items(node: &mut PmNode, path: &str, fixes: &mut Vec<ProseFix>) {
    if matches!(node.node_type.as_str(), "listItem" | "taskItem") {
        if let Some(head) = gated_head(node).filter(|head| head != "paragraph") {
            node.children.insert(0, PmChild::Node(empty_paragraph()));
            fixes.push(ProseFix {
                path: path.to_string(),
                node_type: head,
                action: FixAction::AddedLine,
                reason: "a list item must start with a line of text; this one began with the \
                         block in nodeType, so an empty line was added before it",
                count: None,
                block_id: None,
            });
        }
    }
    for (i, child) in node.children.iter_mut().enumerate() {
        if let PmChild::Node(child) = child {
            let child_path = format!("{path}/{i}/{}", child.node_type);
            repair_items(child, &child_path, fixes);
        }
    }
}

/// Blocks the write gate keeps as they are, whatever they hold, so
/// [`gated_head`] needn't run it over them (a nested list can be large).
const KEPT_BY_THE_GATE: &[&str] = &[
    "paragraph",
    "heading",
    "codeBlock",
    "blockquote",
    "callout",
    "bulletList",
    "orderedList",
    "taskList",
];

/// The type of the block that will head `item` once the write gate
/// ([`super::prose_validate::sanitize_blocks`]) has run: its first child the
/// gate keeps, as the gate may drop a block (an empty table) or replace one
/// with what it holds. `None` when the gate keeps nothing, and then gives the
/// item an empty line itself.
fn gated_head(item: &PmNode) -> Option<String> {
    item.children.iter().find_map(|child| match child {
        PmChild::Node(n) if KEPT_BY_THE_GATE.contains(&n.node_type.as_str()) => {
            Some(n.node_type.clone())
        }
        PmChild::Node(n) => {
            let (kept, _) = super::prose_validate::sanitize_blocks(vec![n.clone()]);
            kept.into_iter().next().map(|k| k.node_type)
        }
        PmChild::Text { .. } => None,
    })
}

/// The nearest list item holding the leaf at `leaf_path`, even through a quote,
/// callout or table within the item: its list's path and its index there.
/// `None` outside any list.
fn enclosing_item<T: ReadTxn>(frag: &XmlFragmentRef, txn: &T, leaf_path: &[u32]) -> Option<(Vec<u32>, u32)> {
    (1..leaf_path.len()).rev().find_map(|end| {
        let tag = descend(frag, txn, &leaf_path[..end]).map(|e| e.tag().to_string())?;
        matches!(tag.as_str(), "listItem" | "taskItem").then(|| (leaf_path[..end - 1].to_vec(), leaf_path[end - 1]))
    })
}

/// Delete the block the `anchor` resolves to (JP-435 / B4) — remove a whole
/// bullet / paragraph / heading, not just blank its text (an empty write only
/// clears a leaf's inline content). Emptied containers are fixed up
/// ([`prune_or_reseed_empty`]): an empty list is removed, the page and block+
/// containers never go truly empty.
///
/// Inside a list item (DSK-335):
/// - the item's only line removes the item: the bullet goes;
/// - a line of an item that holds more is removed on its own, so the item keeps
///   its other lines and its nested items;
/// - with `whole_item`, the nearest item holding the block goes with everything
///   in it, nested items included, even from a line inside a quote, callout or
///   table within the item: the explicit address for deleting an item that
///   holds more;
/// - an item's first line followed by anything but a paragraph is refused
///   (`ERR_DELETE_ITEM_HEAD`): a list item must start with a paragraph, and
///   guessing would either lose the nested content or invent an empty line to
///   head the item.
///
/// Refusals happen before any mutation, so an `Err` leaves the fragment untouched.
pub fn delete_block_in_fragment(
    frag: &XmlFragmentRef,
    txn: &mut TransactionMut,
    target: TargetSpec<'_>,
    whole_item: bool,
) -> Result<(), String> {
    let targets = collect_targets(frag, &*txn);
    let leaf_path = resolve_spec(&targets, target, "anchor")?.path.clone();
    if whole_item {
        if let Some((list_path, index)) = enclosing_item(frag, &*txn, &leaf_path) {
            splice(frag, txn, &list_path, index, 1, &[]);
            prune_or_reseed_empty(frag, txn, &list_path);
            return Ok(());
        }
    }
    let unit = resolve_structural_unit(frag, &*txn, &leaf_path);
    if unit.wrap.is_some() {
        let item_path = &leaf_path[..leaf_path.len() - 1];
        let line = *leaf_path.last().expect("a leaf inside an item has a path");
        let lines = descend(frag, &*txn, item_path).map_or(1, |item| item.len(&*txn));
        if lines > 1 {
            if line == 0 {
                let mut next = item_path.to_vec();
                next.push(1);
                let next_is_paragraph =
                    descend(frag, &*txn, &next).is_some_and(|e| e.tag().as_ref() == "paragraph");
                if !next_is_paragraph {
                    return Err("ERR_DELETE_ITEM_HEAD: that line heads a list item that holds more \
                        (nested items or other blocks), and a list item must start with a line of \
                        text. Pass wholeItem: true to delete the item with everything in it, or \
                        delete or move its other blocks first."
                        .into());
                }
            }
            splice(frag, txn, item_path, line, 1, &[]);
            return Ok(());
        }
    }
    splice(frag, txn, &unit.parent_path, unit.index, 1, &[]);
    prune_or_reseed_empty(frag, txn, &unit.parent_path);
    Ok(())
}

/// [`delete_block_in_fragment`] on a page's HTML without a live `Doc` — the MCP
/// cold path, the structural-delete analog of [`replace_block_in_html`].
pub fn delete_block_in_html(
    current_html: &str,
    target: TargetSpec<'_>,
    whole_item: bool,
) -> Result<String, String> {
    let doc = Doc::new();
    let frag = doc.get_or_insert_xml_fragment("prose:scratch");
    {
        let mut txn = doc.transact_mut();
        for node in &prose_parse::html_to_blocks(current_html) {
            build_prose_node(&frag, &mut txn, node);
        }
        delete_block_in_fragment(&frag, &mut txn, target, whole_item)?;
    }
    let txn = doc.transact();
    Ok(prose_html::fragment_to_html(&frag, &txn))
}

/// Node types that hold *items* (list items / rows / cells), not flow content —
/// an empty one is invalid and gets removed. Everything else that can be emptied
/// (the root, or a block+ container like a list item / cell / blockquote /
/// callout) instead reseeds a paragraph to stay schema-valid.
fn is_item_container(tag: &str) -> bool {
    matches!(tag, "bulletList" | "orderedList" | "taskList" | "table" | "tableRow")
}

/// Fix up a container a structural delete may have emptied: an empty item
/// container (list / table / row) is removed, recursing up to its now-maybe-empty
/// parent; any other emptied container (root / list item / cell / blockquote /
/// callout) reseeds one empty paragraph. A no-op when the container is non-empty.
fn prune_or_reseed_empty(frag: &XmlFragmentRef, txn: &mut TransactionMut, container_path: &[u32]) {
    if container_path.is_empty() {
        if frag.len(&*txn) == 0 {
            build_prose_node(frag, txn, &empty_paragraph());
        }
        return;
    }
    let Some(el) = descend(frag, &*txn, container_path) else {
        return;
    };
    if el.len(&*txn) > 0 {
        return;
    }
    if is_item_container(el.tag().as_ref()) {
        // Remove the empty list/table/row, then prune the parent it left behind.
        let parent = &container_path[..container_path.len() - 1];
        let idx = *container_path.last().unwrap();
        splice(frag, txn, parent, idx, 1, &[]);
        prune_or_reseed_empty(frag, txn, parent);
    } else {
        // root / list item / cell / blockquote / callout must hold block+.
        build_prose_node(&el, txn, &empty_paragraph());
    }
}

/// Move the structural unit `anchor` resolves to, placing it before/after the
/// unit `target_anchor` resolves to (JP-435 / B5, JP-438). This first cut handles
/// **same-context** moves — reorder bullets within/across lists, reorder
/// top-level blocks — and refuses cross-context moves (a bullet to top level, or
/// vice versa: the lift/sink case) with `ERR_MOVE_CROSS_CONTEXT`. The source unit
/// (a whole bullet + its subtree, or a flow block) is extracted marks-and-all via
/// a serialize→reparse round-trip, removed, then re-inserted at the target — which
/// is re-resolved by its anchor *after* the removal, so index shifts never bite.
pub fn move_block_in_fragment(
    frag: &XmlFragmentRef,
    txn: &mut TransactionMut,
    source: TargetSpec<'_>,
    dest: TargetSpec<'_>,
    side: InsertSide,
) -> Result<(), String> {
    let targets = collect_targets(frag, &*txn);
    let src_leaf = resolve_spec(&targets, source, "anchor")?.path.clone();
    let tgt_leaf = resolve_spec(&targets, dest, "targetAnchor")?.path.clone();

    let src_unit = resolve_structural_unit(frag, &*txn, &src_leaf);
    let tgt_unit = resolve_structural_unit(frag, &*txn, &tgt_leaf);

    let mut src_unit_path = src_unit.parent_path.clone();
    src_unit_path.push(src_unit.index);
    let mut tgt_unit_path = tgt_unit.parent_path.clone();
    tgt_unit_path.push(tgt_unit.index);

    // Guards.
    if src_unit_path == tgt_unit_path {
        return Err("ERR_MOVE_SELF: anchor and targetAnchor resolve to the same block".into());
    }
    if tgt_unit_path.starts_with(&src_unit_path) {
        return Err("ERR_MOVE_INTO_SELF: cannot move a block to a position inside its own subtree".into());
    }
    // Same-context only for now (list-item <-> list-item, or flow <-> flow).
    if src_unit.wrap.is_some() != tgt_unit.wrap.is_some() {
        return Err("ERR_MOVE_CROSS_CONTEXT: moving a list item to the top level (or vice \
                    versa) isn't supported yet — anchor and targetAnchor must be the same kind \
                    (both bullets, or both top-level blocks)"
            .into());
    }

    // Extract the source unit as a PmNode (marks + nested subtree preserved).
    let src_el = descend(frag, &*txn, &src_unit_path)
        .ok_or_else(|| "ERR_MOVE_SOURCE_GONE: source block could not be read".to_string())?;
    let src_html = prose_html::element_to_html(&src_el, &*txn);
    let moved = reparse_unit(&src_html, src_unit.wrap.as_deref())
        .ok_or_else(|| "ERR_MOVE_EXTRACT: could not extract the source block".to_string())?;

    // Remove the source (+ prune emptied containers), then re-resolve the target
    // by its (unchanged) spec so the removal's index shift is irrelevant.
    splice(frag, txn, &src_unit.parent_path, src_unit.index, 1, &[]);
    prune_or_reseed_empty(frag, txn, &src_unit.parent_path);

    let targets2 = collect_targets(frag, &*txn);
    let tgt_leaf2 = resolve_spec(&targets2, dest, "targetAnchor")?.path.clone();
    let tgt_unit2 = resolve_structural_unit(frag, &*txn, &tgt_leaf2);
    let idx = match side {
        InsertSide::Before => tgt_unit2.index,
        InsertSide::After => tgt_unit2.index + 1,
    };
    splice(frag, txn, &tgt_unit2.parent_path, idx, 0, std::slice::from_ref(&moved));
    Ok(())
}

/// Reparse an extracted unit's HTML back into a single PmNode. A list item is
/// wrapped in its list so a bare `<li>` parses to a `listItem`, then pulled out.
fn reparse_unit(html: &str, wrap: Option<&str>) -> Option<PmNode> {
    match wrap {
        Some(item_type) => {
            let list_html = if item_type == "taskItem" {
                format!("<ul data-type=\"taskList\">{html}</ul>")
            } else {
                format!("<ul>{html}</ul>")
            };
            let list = prose_parse::html_to_blocks(&list_html).pop()?;
            list.children.into_iter().find_map(|c| match c {
                PmChild::Node(n) => Some(n),
                PmChild::Text { .. } => None,
            })
        }
        None => prose_parse::html_to_blocks(html).into_iter().next(),
    }
}

/// The HTML of the unit `source` resolves to in `current_html`: what
/// [`move_block_in_fragment`] lifts and moves (a top-level block, or a list
/// item with its subtree). The agent-prose stamp (DSK-14) uses it to stamp
/// exactly what a move moved.
pub fn moved_unit_html(current_html: &str, source: TargetSpec<'_>) -> Result<String, String> {
    let doc = Doc::new();
    let frag = doc.get_or_insert_xml_fragment("prose:scratch");
    let mut txn = doc.transact_mut();
    for node in &prose_parse::html_to_blocks(current_html) {
        build_prose_node(&frag, &mut txn, node);
    }
    let targets = collect_targets(&frag, &txn);
    let leaf = resolve_spec(&targets, source, "anchor")?.path.clone();
    let unit = resolve_structural_unit(&frag, &txn, &leaf);
    let mut path = unit.parent_path.clone();
    path.push(unit.index);
    let el = descend(&frag, &txn, &path)
        .ok_or_else(|| "ERR_MOVE_SOURCE_GONE: source block could not be read".to_string())?;
    Ok(prose_html::element_to_html(&el, &txn))
}

/// [`move_block_in_fragment`] on a page's HTML without a live `Doc` — the MCP cold
/// path, the structural-move analog of [`replace_block_in_html`].
pub fn move_block_in_html(
    current_html: &str,
    source: TargetSpec<'_>,
    dest: TargetSpec<'_>,
    side: InsertSide,
) -> Result<String, String> {
    let doc = Doc::new();
    let frag = doc.get_or_insert_xml_fragment("prose:scratch");
    {
        let mut txn = doc.transact_mut();
        for node in &prose_parse::html_to_blocks(current_html) {
            build_prose_node(&frag, &mut txn, node);
        }
        move_block_in_fragment(&frag, &mut txn, source, dest, side)?;
    }
    let txn = doc.transact();
    Ok(prose_html::fragment_to_html(&frag, &txn))
}

/// Walk the fragment into a flat list of addressable leaf [`Target`]s: descend
/// through every container (lists, tables, cells, list items, blockquotes,
/// callouts, unknown wrappers) and emit each text-bearing leaf ([`TEXT_LEAVES`])
/// with its path + normalized text. A leaf holds only inline content, so it's
/// never descended into.
fn collect_targets<T: ReadTxn>(frag: &XmlFragmentRef, txn: &T) -> Vec<Target> {
    let mut out = Vec::new();
    for (i, node) in frag.children(txn).enumerate() {
        walk_target(&node, txn, vec![i as u32], 0, &mut out);
    }
    out
}

/// Depth-bounded like the serializer and parser (JP-248): a live `prose:`
/// fragment can be nested arbitrarily deep via the raw WS sync path (bypassing
/// the parser's cap), so an unbounded walk here would overflow the stack and
/// abort the relay on a pathological doc. Beyond [`prose_schema::MAX_PROSE_DEPTH`]
/// leaves are simply unaddressable — the same content the serializer omits.
fn walk_target<T: ReadTxn>(
    node: &XmlOut,
    txn: &T,
    path: Vec<u32>,
    depth: usize,
    out: &mut Vec<Target>,
) {
    if depth >= prose_schema::MAX_PROSE_DEPTH {
        return;
    }
    let XmlOut::Element(el) = node else {
        return; // stray text/fragment at block level — not addressable
    };
    if TEXT_LEAVES.contains(&el.tag().as_ref()) {
        out.push(Target {
            path,
            text: normalize(&all_text(el, txn)),
            id: str_attr(el, txn, "id").filter(|s| !s.is_empty()),
        });
        return; // a leaf holds only inline content
    }
    // A container → descend to reach the leaves inside it.
    for (i, child) in el.children(txn).enumerate() {
        let mut p = path.clone();
        p.push(i as u32);
        walk_target(&child, txn, p, depth + 1, out);
    }
}

/// A string attribute of a live element (`None` when absent or non-string).
fn str_attr<T: ReadTxn>(el: &XmlElementRef, txn: &T, name: &str) -> Option<String> {
    match el.get_attribute(txn, name)? {
        Out::Any(Any::String(s)) => Some(s.to_string()),
        _ => None,
    }
}

/// Resolve a [`TargetSpec`] against the collected leaves (JP-432 Pillar C).
///
/// Id path: exact match on the durable id — `ERR_ID_NOT_FOUND` on 0 (a stale
/// id FAILS HARD; no anchor fallback), `ERR_ID_AMBIGUOUS` on n>1 (duplicate
/// ids are a defect to surface, never silently picked from). When an anchor is
/// also given, the resolved block's text must equal the anchor's
/// (`ERR_ID_ANCHOR_MISMATCH`) — the caller's content check stays a real
/// compare-and-swap. Anchor-only path: [`resolve_target`], unchanged. Unlike
/// the anchor, an id can address an empty-text block.
fn resolve_spec<'a>(
    targets: &'a [Target],
    spec: TargetSpec<'_>,
    field: &str,
) -> Result<&'a Target, String> {
    if let Some(id) = spec.id {
        if id.trim().is_empty() {
            return Err(format!("ERR_ID_NOT_FOUND: {field} id is empty"));
        }
        let hits: Vec<&Target> = targets.iter().filter(|t| t.id.as_deref() == Some(id)).collect();
        let hit = match hits.len() {
            0 => {
                return Err(format!(
                    "ERR_ID_NOT_FOUND: no prose block carries {field} id {id:?} — the block may \
                     have been deleted (ids are never re-minted), or it never had an id; re-read \
                     the page with get_prose"
                ))
            }
            1 => hits[0],
            n => {
                return Err(format!(
                    "ERR_ID_AMBIGUOUS: {n} prose blocks carry {field} id {id:?} — the page holds \
                     duplicate ids; address the block by its anchor text instead"
                ))
            }
        };
        if let Some(anchor) = spec.anchor {
            let needle = normalize(&anchor_to_text(anchor));
            if hit.text != needle {
                return Err(format!(
                    "ERR_ID_ANCHOR_MISMATCH: {field} id {id:?} resolves to a block whose current \
                     text {:?} does not match the given anchor — re-read the page and retry with \
                     its current content",
                    hit.text
                ));
            }
        }
        return Ok(hit);
    }
    match spec.anchor {
        Some(anchor) => resolve_target(targets, anchor, field),
        None => Err(format!("ERR_TARGET_MISSING: {field} requires an anchor text and/or an id")),
    }
}

/// Find the single leaf whose normalized text equals the anchor's. `field` names
/// the offending argument in the error.
fn resolve_target<'a>(targets: &'a [Target], raw: &str, field: &str) -> Result<&'a Target, String> {
    let needle = normalize(&anchor_to_text(raw));
    if needle.is_empty() {
        return Err(format!("ERR_ANCHOR_EMPTY: {field} has no text content"));
    }
    let hits: Vec<&Target> = targets.iter().filter(|t| t.text == needle).collect();
    match hits.len() {
        0 => Err(format!(
            "ERR_ANCHOR_NOT_FOUND: no prose block matches {field}={raw:?} — its text may have \
             changed, or you must pass the block's full text"
        )),
        1 => Ok(hits[0]),
        n => Err(format!(
            "ERR_ANCHOR_AMBIGUOUS: {n} prose blocks match {field}={raw:?} — include more of the \
             block's text to identify exactly one"
        )),
    }
}

/// Remove `count` children starting at `start` under the element at `parent_path`
/// (the fragment root when the path is empty) and insert `nodes` in their place.
/// `pub(super)` for the JP-441 whole-page trim diff in [`super`] (`replace_prose`).
pub(super) fn splice(
    frag: &XmlFragmentRef,
    txn: &mut TransactionMut,
    parent_path: &[u32],
    start: u32,
    count: u32,
    nodes: &[PmNode],
) {
    if parent_path.is_empty() {
        frag.remove_range(txn, start, count);
        for (i, node) in nodes.iter().enumerate() {
            build_prose_node_at(frag, txn, start + i as u32, node);
        }
    } else if let Some(parent) = descend(frag, &*txn, parent_path) {
        parent.remove_range(txn, start, count);
        for (i, node) in nodes.iter().enumerate() {
            build_prose_node_at(&parent, txn, start + i as u32, node);
        }
    }
}

/// If a delete emptied the leaf's container (the page root, or a content block
/// like a list item / cell / blockquote that must hold `block+`), re-seed one
/// empty paragraph — the editor's "never truly empty" invariant. A leaf's parent
/// is always the root or a block-holding container (never a list/table/row, which
/// hold items/rows/cells, not leaves), so a single-level reseed suffices.
fn reseed_if_empty(frag: &XmlFragmentRef, txn: &mut TransactionMut, parent_path: &[u32]) {
    if parent_path.is_empty() {
        if frag.len(&*txn) == 0 {
            build_prose_node(frag, txn, &empty_paragraph());
        }
    } else if let Some(el) = descend(frag, &*txn, parent_path) {
        if el.len(&*txn) == 0 {
            build_prose_node(&el, txn, &empty_paragraph());
        }
    }
}

/// Resolve the element at `path` (non-empty) by walking child indices from the
/// fragment root. `None` if any step is missing or not an element.
fn descend<T: ReadTxn>(frag: &XmlFragmentRef, txn: &T, path: &[u32]) -> Option<XmlElementRef> {
    let mut el = match frag.get(txn, *path.first()?)? {
        XmlOut::Element(e) => e,
        _ => return None,
    };
    for &idx in &path[1..] {
        el = match el.get(txn, idx)? {
            XmlOut::Element(e) => e,
            _ => return None,
        };
    }
    Some(el)
}

/// All descendant text of a leaf element (its inline content), concatenated.
fn all_text<T: ReadTxn>(el: &XmlElementRef, txn: &T) -> String {
    let mut out = String::new();
    collect_all_text(el, txn, 0, &mut out);
    out
}

/// Depth-bounded (JP-248): a leaf normally holds only shallow inline content,
/// but a raw-sync fragment can nest elements arbitrarily inside one, so cap the
/// recursion to keep anchor matching from overflowing the stack.
fn collect_all_text<T: ReadTxn>(el: &XmlElementRef, txn: &T, depth: usize, out: &mut String) {
    if depth >= prose_schema::MAX_PROSE_DEPTH {
        return;
    }
    for child in el.children(txn) {
        match child {
            XmlOut::Element(cel) => collect_all_text(&cel, txn, depth + 1, out),
            XmlOut::Text(t) => {
                for run in t.diff(txn, |_| ()) {
                    if let Out::Any(Any::String(s)) = &run.insert {
                        out.push_str(s);
                    }
                }
            }
            XmlOut::Fragment(f) => {
                for c in f.children(txn) {
                    if let XmlOut::Element(cel) = &c {
                        collect_all_text(cel, txn, depth + 1, out);
                    }
                }
            }
        }
    }
}

/// Apply [`replace_block_in_fragment_with_ids`] to a page's HTML without a live `Doc`:
/// build a throwaway fragment from `current_html`, run the same surgery, and
/// re-serialize. Used by the MCP cold path (a non-resident document edits its
/// JSON `richTextPages[*].content`).
pub fn replace_block_in_html(
    current_html: &str,
    target: TargetSpec<'_>,
    until: Option<TargetSpec<'_>>,
    new_html: &str,
    mint: Option<&mut dyn FnMut() -> String>,
) -> Result<String, String> {
    replace_block_in_html_with_ids(current_html, target, until, new_html, mint).map(|(html, _)| html)
}

/// [`replace_block_in_html`], also returning the written blocks' ids
/// ([`replace_block_in_fragment_with_ids`]).
pub fn replace_block_in_html_with_ids(
    current_html: &str,
    target: TargetSpec<'_>,
    until: Option<TargetSpec<'_>>,
    new_html: &str,
    mint: Option<&mut dyn FnMut() -> String>,
) -> Result<(String, Vec<Option<String>>), String> {
    let doc = Doc::new();
    let frag = doc.get_or_insert_xml_fragment("prose:scratch");
    let ids = {
        let mut txn = doc.transact_mut();
        for node in &prose_parse::html_to_blocks(current_html) {
            build_prose_node(&frag, &mut txn, node);
        }
        replace_block_in_fragment_with_ids(&frag, &mut txn, target, until, new_html, mint)?
    };
    let txn = doc.transact();
    Ok((prose_html::fragment_to_html(&frag, &txn), ids))
}

/// [`insert_block_in_fragment_with_ids`] on a page's HTML without a live `Doc` — the MCP
/// cold path (a non-resident document edits its JSON `richTextPages[*].content`),
/// the structural-insert analog of [`replace_block_in_html`].
pub fn insert_block_in_html(
    current_html: &str,
    target: TargetSpec<'_>,
    side: InsertSide,
    new_html: &str,
    mint: Option<&mut dyn FnMut() -> String>,
) -> Result<String, String> {
    insert_block_in_html_with_ids(current_html, target, side, new_html, mint).map(|(html, _)| html)
}

/// [`insert_block_in_html`], also returning the inserted blocks' ids
/// ([`insert_block_in_fragment_with_ids`]).
pub fn insert_block_in_html_with_ids(
    current_html: &str,
    target: TargetSpec<'_>,
    side: InsertSide,
    new_html: &str,
    mint: Option<&mut dyn FnMut() -> String>,
) -> Result<(String, Vec<Option<String>>), String> {
    let doc = Doc::new();
    let frag = doc.get_or_insert_xml_fragment("prose:scratch");
    let ids = {
        let mut txn = doc.transact_mut();
        for node in &prose_parse::html_to_blocks(current_html) {
            build_prose_node(&frag, &mut txn, node);
        }
        insert_block_in_fragment_with_ids(&frag, &mut txn, target, side, new_html, mint)?
    };
    let txn = doc.transact();
    Ok((prose_html::fragment_to_html(&frag, &txn), ids))
}

/// Insert one PM node (and subtree) at `index` among `parent`'s children. The
/// positional analog of [`super::build_prose_node`] (which appends); children are
/// still appended into the freshly-inserted element.
fn build_prose_node_at<P: XmlFragment>(
    parent: &P,
    txn: &mut TransactionMut,
    index: u32,
    node: &PmNode,
) {
    let el = parent.insert(txn, index, XmlElementPrelim::empty(node.node_type.as_str()));
    for (k, v) in &node.attrs {
        // Typed write (JP-326) — keep in lockstep with `super::build_prose_node`.
        el.insert_attribute(
            txn,
            k.as_str(),
            crate::sync::prose_schema::typed_attr_any(&node.node_type, k, v),
        );
    }
    build_prose_children(&el, txn, &node.children);
}

/// Normalize text for anchor comparison: trim and collapse internal whitespace
/// runs to a single space — so a write isn't foiled by re-wrapped HTML or
/// markdown vs. editor whitespace.
pub(super) fn normalize(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Plain text of an anchor argument. The anchor may be raw text or an HTML block
/// (what `get_prose` returns) — parse it leniently and flatten the text so either
/// form matches.
pub(super) fn anchor_to_text(raw: &str) -> String {
    let mut out = String::new();
    for node in &prose_parse::html_to_blocks(raw) {
        pm_node_text(node, &mut out);
    }
    out
}

pub(super) fn pm_node_text(node: &PmNode, out: &mut String) {
    for child in &node.children {
        match child {
            PmChild::Text { text, .. } => out.push_str(text),
            PmChild::Node(n) => pm_node_text(n, out),
        }
    }
}

fn empty_paragraph() -> PmNode {
    PmNode {
        node_type: "paragraph".to_string(),
        attrs: Vec::new(),
        children: Vec::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Build a fragment from HTML, apply a block replace, return the new HTML.
    fn apply(current: &str, anchor: &str, until: Option<&str>, new: &str) -> Result<String, String> {
        replace_block_in_html(current, TargetSpec::text(anchor), until.map(TargetSpec::text), new, None)
    }

    #[test]
    fn replaces_single_matched_paragraph() {
        let out = apply(
            "<p>Intro.</p><p>Replace me.</p><p>Outro.</p>",
            "Replace me.",
            None,
            "<p>Fresh text.</p>",
        )
        .unwrap();
        assert_eq!(out, "<p>Intro.</p><p>Fresh text.</p><p>Outro.</p>");
    }

    #[test]
    fn anchor_accepts_the_blocks_html() {
        // Agent pastes back the HTML get_prose returned for the block.
        let out = apply(
            "<p>keep</p><p>old</p>",
            "<p>old</p>",
            None,
            "<p>new</p>",
        )
        .unwrap();
        assert_eq!(out, "<p>keep</p><p>new</p>");
    }

    #[test]
    fn replacement_can_expand_to_multiple_blocks() {
        let out = apply(
            "<h1>Title</h1><p>stub</p>",
            "stub",
            None,
            "<p>one</p><p>two</p>",
        )
        .unwrap();
        assert_eq!(out, "<h1>Title</h1><p>one</p><p>two</p>");
    }

    #[test]
    fn range_replaces_inclusive_span() {
        let out = apply(
            "<p>a</p><p>b</p><p>c</p><p>d</p>",
            "b",
            Some("c"),
            "<p>merged</p>",
        )
        .unwrap();
        assert_eq!(out, "<p>a</p><p>merged</p><p>d</p>");
    }

    #[test]
    fn whitespace_is_normalized_for_matching() {
        let out = apply(
            "<p>hello   world</p>",
            "hello world",
            None,
            "<p>done</p>",
        )
        .unwrap();
        assert_eq!(out, "<p>done</p>");
    }

    #[test]
    fn marks_dont_block_a_text_match() {
        let out = apply(
            "<p>see <strong>this</strong> now</p>",
            "see this now",
            None,
            "<p>gone</p>",
        )
        .unwrap();
        assert_eq!(out, "<p>gone</p>");
    }

    #[test]
    fn not_found_is_an_error() {
        let err = apply("<p>a</p>", "missing", None, "<p>x</p>").unwrap_err();
        assert!(err.starts_with("ERR_ANCHOR_NOT_FOUND"), "{err}");
    }

    #[test]
    fn ambiguous_is_an_error() {
        let err = apply("<p>dup</p><p>dup</p>", "dup", None, "<p>x</p>").unwrap_err();
        assert!(err.starts_with("ERR_ANCHOR_AMBIGUOUS"), "{err}");
    }

    #[test]
    fn reversed_range_is_an_error() {
        let err = apply("<p>a</p><p>b</p>", "b", Some("a"), "<p>x</p>").unwrap_err();
        assert!(err.starts_with("ERR_ANCHOR_RANGE"), "{err}");
    }

    #[test]
    fn emptying_the_page_reseeds_a_paragraph() {
        // Replacing the only block with empty content leaves one empty paragraph.
        let out = apply("<p>only</p>", "only", None, "").unwrap();
        assert_eq!(out, "<p></p>");
    }

    // ---- JP-435 (Pillar B): structural insert ----

    fn ins(current: &str, anchor: &str, side: InsertSide, new: &str) -> Result<String, String> {
        insert_block_in_html(current, TargetSpec::text(anchor), side, new, None)
    }

    #[test]
    fn insert_after_a_bullet_creates_a_sibling_bullet() {
        let out = ins(
            "<ul><li><p>first</p></li><li><p>second</p></li></ul>",
            "first",
            InsertSide::After,
            "<p>inserted</p>",
        )
        .unwrap();
        assert_eq!(
            out,
            "<ul><li><p>first</p></li><li><p>inserted</p></li><li><p>second</p></li></ul>"
        );
    }

    // ---- DSK-335 review: a block that can't start a list item ----

    #[test]
    fn insert_a_heading_beside_a_bullet_is_refused() {
        let err = ins("<ul><li><p>a</p></li></ul>", "a", InsertSide::After, "<h2>Title</h2>").unwrap_err();
        assert!(err.starts_with("ERR_INSERT_ITEM_HEAD"), "{err}");
        assert!(err.contains("a heading"), "the refusal names what can't head an item: {err}");
        assert!(err.contains("insert_section"), "the refusal names a way forward: {err}");
    }

    #[test]
    fn insert_beside_a_bullet_refuses_each_block_that_cant_start_an_item() {
        for new in [
            "<pre><code>x</code></pre>",
            "<blockquote><p>q</p></blockquote>",
            "<table><tbody><tr><td><p>c</p></td></tr></tbody></table>",
            "<ul><li><ul><li><p>deep</p></li></ul></li></ul>",
        ] {
            let err = ins("<ul><li><p>a</p></li></ul>", "a", InsertSide::After, new).unwrap_err();
            assert!(err.starts_with("ERR_INSERT_ITEM_HEAD"), "{new}: {err}");
        }
    }

    #[test]
    fn insert_beside_a_task_item_refuses_a_heading_too() {
        let page = "<ul data-type=\"taskList\"><li data-type=\"taskItem\" data-checked=\"false\"><p>open</p></li></ul>";
        let err = ins(page, "open", InsertSide::After, "<h3>Later</h3>").unwrap_err();
        assert!(err.starts_with("ERR_INSERT_ITEM_HEAD"), "{err}");
    }

    #[test]
    fn a_block_after_a_line_joins_that_lines_item() {
        let out = ins("<ul><li><p>a</p></li></ul>", "a", InsertSide::After, "<p>line</p><h2>Title</h2>").unwrap();
        assert_eq!(out, "<ul><li><p>a</p></li><li><p>line</p><h2>Title</h2></li></ul>");
    }

    #[test]
    fn a_line_with_an_image_keeps_the_image_in_its_item() {
        // The parser makes the image a block of its own; it stays under its line,
        // as the editor keeps it.
        let out = ins("<ul><li><p>a</p></li></ul>", "a", InsertSide::After, "<p>see <img src=\"x.png\"></p>").unwrap();
        assert_eq!(out, "<ul><li><p>a</p></li><li><p>see</p><img src=\"x.png\"></li></ul>");
    }

    #[test]
    fn a_nested_item_that_starts_with_a_heading_is_refused() {
        let err = ins(
            "<ul><li><p>a</p></li></ul>",
            "a",
            InsertSide::After,
            "<ul><li><p>p</p><ul><li><h2>x</h2></li></ul></li></ul>",
        )
        .unwrap_err();
        assert!(err.starts_with("ERR_INSERT_ITEM_HEAD"), "{err}");
        assert!(err.contains("starts with a heading"), "the refusal names the block in words: {err}");
    }

    #[test]
    fn a_headless_item_after_the_first_block_is_refused_too() {
        let beside_a_bullet =
            ins("<ul><li><p>a</p></li></ul>", "a", InsertSide::After, "<p>ok</p><ul><li><h2>x</h2></li></ul>")
                .unwrap_err();
        assert!(beside_a_bullet.starts_with("ERR_INSERT_ITEM_HEAD"), "{beside_a_bullet}");
        let at_the_top =
            ins("<p>a</p>", "a", InsertSide::After, "<p>ok</p><ul><li><pre><code>c</code></pre></li></ul>").unwrap_err();
        assert!(at_the_top.starts_with("ERR_INSERT_ITEM_HEAD"), "{at_the_top}");
    }

    #[test]
    fn a_list_item_that_starts_with_a_code_block_is_refused_at_the_top_level_too() {
        let err = ins("<p>a</p>", "a", InsertSide::After, "<ul><li><pre><code>c</code></pre></li></ul>").unwrap_err();
        assert!(err.starts_with("ERR_INSERT_ITEM_HEAD"), "{err}");
        assert!(err.contains("starts with a code block"), "{err}");
    }

    #[test]
    fn a_heading_beside_a_top_level_paragraph_is_still_inserted() {
        let out = ins("<p>a</p>", "a", InsertSide::After, "<h2>Title</h2>").unwrap();
        assert_eq!(out, "<p>a</p><h2>Title</h2>");
    }

    #[test]
    fn a_checked_task_item_inserted_beside_a_task_item_stays_checked() {
        let page = "<ul data-type=\"taskList\"><li data-type=\"taskItem\" data-checked=\"false\"><p>open</p></li></ul>";
        let out = ins(
            page,
            "open",
            InsertSide::After,
            "<ul data-type=\"taskList\"><li data-type=\"taskItem\" data-checked=\"true\"><p>done</p></li></ul>",
        )
        .unwrap();
        assert!(out.contains("data-checked=\"true\"><p>done</p>"), "{out}");
        assert!(out.contains("data-checked=\"false\"><p>open</p>"), "{out}");
    }

    // ---- DSK-335: a list inserted beside a list item ----

    #[test]
    fn insert_a_list_beside_a_bullet_adds_sibling_bullets() {
        let out = ins(
            "<ul><li><p>a</p></li><li><p>d</p></li></ul>",
            "a",
            InsertSide::After,
            "<ul><li><p>b</p></li><li><p>c</p></li></ul>",
        )
        .unwrap();
        assert_eq!(out, "<ul><li><p>a</p></li><li><p>b</p></li><li><p>c</p></li><li><p>d</p></li></ul>");
    }

    #[test]
    fn insert_a_list_beside_a_nested_bullet_stays_at_its_level() {
        let out = ins(
            "<ul><li><p>parent</p><ul><li><p>child</p></li></ul></li></ul>",
            "child",
            InsertSide::After,
            "<ul><li><p>sibling</p></li></ul>",
        )
        .unwrap();
        assert_eq!(out, "<ul><li><p>parent</p><ul><li><p>child</p></li><li><p>sibling</p></li></ul></li></ul>");
    }

    #[test]
    fn an_inserted_list_keeps_its_own_nesting() {
        let out = ins(
            "<ul><li><p>a</p></li></ul>",
            "a",
            InsertSide::After,
            "<ul><li><p>b</p><ul><li><p>b1</p></li></ul></li></ul>",
        )
        .unwrap();
        assert_eq!(out, "<ul><li><p>a</p></li><li><p>b</p><ul><li><p>b1</p></li></ul></li></ul>");
    }

    #[test]
    fn a_paragraph_and_a_list_beside_a_bullet_become_bullets() {
        let out = ins("<ul><li><p>a</p></li></ul>", "a", InsertSide::After, "<p>intro</p><ul><li><p>x</p></li></ul>")
            .unwrap();
        assert_eq!(out, "<ul><li><p>a</p></li><li><p>intro</p></li><li><p>x</p></li></ul>");
    }

    #[test]
    fn an_ordered_list_beside_a_bullet_joins_as_bullets() {
        let out = ins("<ul><li><p>a</p></li></ul>", "a", InsertSide::After, "<ol><li><p>one</p></li></ol>").unwrap();
        assert_eq!(out, "<ul><li><p>a</p></li><li><p>one</p></li></ul>");
    }

    #[test]
    fn a_bullet_list_beside_a_task_item_joins_as_unchecked_task_items() {
        let page = "<ul data-type=\"taskList\"><li data-type=\"taskItem\" data-checked=\"true\"><p>done</p></li></ul>";
        let out = ins(page, "done", InsertSide::After, "<ul><li><p>todo</p></li></ul>").unwrap();
        assert_eq!(out.matches("data-type=\"taskItem\"").count(), 2, "{out}");
        assert!(!out.contains("<ul><li>"), "no plain bullet nested inside: {out}");
        assert!(out.contains("data-checked=\"false\""), "the new task item is unchecked: {out}");
    }

    #[test]
    fn a_task_list_beside_a_bullet_joins_as_plain_bullets() {
        let out = ins(
            "<ul><li><p>a</p></li></ul>",
            "a",
            InsertSide::After,
            "<ul data-type=\"taskList\"><li data-type=\"taskItem\" data-checked=\"true\"><p>t</p></li></ul>",
        )
        .unwrap();
        assert_eq!(out, "<ul><li><p>a</p></li><li><p>t</p></li></ul>");
    }

    #[test]
    fn an_empty_list_beside_a_bullet_is_refused() {
        let err = ins("<ul><li><p>a</p></li></ul>", "a", InsertSide::After, "<ul></ul>").unwrap_err();
        assert!(err.starts_with("ERR_INSERT_EMPTY"), "{err}");
    }

    #[test]
    fn a_list_beside_a_top_level_paragraph_stays_a_list() {
        let out = ins("<p>a</p>", "a", InsertSide::After, "<ul><li><p>b</p></li></ul>").unwrap();
        assert_eq!(out, "<p>a</p><ul><li><p>b</p></li></ul>");
    }

    // ---- DSK-337: whole content (a page, a section's body) is repaired ----

    /// A list whose item starts with each block that can't start a list item:
    /// the block's type, the block as a refusal names it, and the list as the
    /// repair stores it.
    const HEADLESS_LISTS: &[(&str, &str, &str, &str)] = &[
        (
            "<ul><li><img src=\"x.png\"></li></ul>",
            "image",
            "an image",
            "<ul><li><p></p><img src=\"x.png\"></li></ul>",
        ),
        (
            "<ul><li><pre><code>c</code></pre></li></ul>",
            "codeBlock",
            "a code block",
            "<ul><li><p></p><pre><code>c</code></pre></li></ul>",
        ),
        (
            "<ul><li><h2>h</h2></li></ul>",
            "heading",
            "a heading",
            "<ul><li><p></p><h2>h</h2></li></ul>",
        ),
        (
            "<ul><li><table><tbody><tr><td><p>c</p></td></tr></tbody></table></li></ul>",
            "table",
            "a table",
            "<ul><li><p></p><table><tr><td><p>c</p></td></tr></table></li></ul>",
        ),
        (
            "<ul><li><blockquote><p>q</p></blockquote></li></ul>",
            "blockquote",
            "a quote",
            "<ul><li><p></p><blockquote><p>q</p></blockquote></li></ul>",
        ),
        (
            "<ul><li><ul><li><p>deep</p></li></ul></li></ul>",
            "bulletList",
            "a nested list",
            "<ul><li><p></p><ul><li><p>deep</p></li></ul></li></ul>",
        ),
    ];

    /// Content whose list items all start with a line of text.
    const WELL_FORMED: &[&str] = &[
        "",
        "<p>a</p><h2>t</h2><pre><code>c</code></pre><img src=\"x.png\">",
        "<ul><li><p>a</p><img src=\"x.png\"><pre><code>c</code></pre><blockquote><p>q</p></blockquote>\
         <table><tbody><tr><td><p>c</p></td></tr></tbody></table></li><li><p>b</p><ul><li><p>b1</p></li></ul></li></ul>",
        "<ol><li><p>one</p><ol><li><p>one.one</p></li></ol></li></ol>",
        "<ul data-type=\"taskList\"><li data-type=\"taskItem\" data-checked=\"true\"><p>done</p></li></ul>",
    ];

    /// The repair's output and its fixes as (path, node type), every fix an
    /// added line.
    fn repaired(html: &str) -> (String, Vec<(String, String)>) {
        let (out, fixes) = repair_list_item_heads(html);
        for fix in &fixes {
            assert_eq!(fix.action, FixAction::AddedLine, "{fix:?}");
            assert!(fix.reason.contains("empty line"), "{fix:?}");
        }
        (
            out,
            fixes
                .into_iter()
                .map(|fix| (fix.path, fix.node_type))
                .collect(),
        )
    }

    fn fix(path: &str, node_type: &str) -> (String, String) {
        (path.to_string(), node_type.to_string())
    }

    #[test]
    fn whole_content_gives_an_item_that_starts_with_a_block_an_empty_line() {
        for (html, node_type, _, stored) in HEADLESS_LISTS {
            let (out, fixes) = repaired(html);
            assert_eq!(out, *stored, "{html}");
            assert_eq!(fixes, [fix("0/bulletList/0/listItem", node_type)], "{html}");
            // Nothing is left to repair, and the write gate finds every item headed.
            assert_eq!(repair_list_item_heads(&out), (out.clone(), Vec::new()));
            let (blocks, _) =
                super::super::prose_validate::sanitize_blocks(prose_parse::html_to_blocks(&out));
            assert!(
                blocks.iter().find_map(first_headless_item).is_none(),
                "{out}"
            );
        }
    }

    #[test]
    fn the_repair_gives_a_line_to_what_insert_block_refuses() {
        // The same content: insert_block refuses it, naming the block, and a
        // whole-content write repairs it, naming the same block's type.
        for (html, node_type, head, _) in HEADLESS_LISTS {
            let err = ins("<p>a</p>", "a", InsertSide::After, html).unwrap_err();
            let named =
                format!("starts with {head} (item 1 of the list at block 1 of the content)");
            assert!(err.contains(&named), "{err}");
            assert_eq!(
                repaired(html).1,
                [fix("0/bulletList/0/listItem", node_type)]
            );
        }
        for html in WELL_FORMED.iter().filter(|html| !html.is_empty()) {
            ins("<p>a</p>", "a", InsertSide::After, html).unwrap();
            assert!(repaired(html).1.is_empty(), "{html}");
        }
    }

    #[test]
    fn nested_numbered_task_and_later_items_are_repaired_where_they_are() {
        for (html, stored, fixes) in [
            (
                "<ul><li><p>parent</p><ul><li><h3>x</h3></li></ul></li></ul>",
                "<ul><li><p>parent</p><ul><li><p></p><h3>x</h3></li></ul></li></ul>",
                vec![fix("0/bulletList/0/listItem/1/bulletList/0/listItem", "heading")],
            ),
            (
                "<ol><li><p>one</p></li><li><pre><code>c</code></pre></li></ol>",
                "<ol><li><p>one</p></li><li><p></p><pre><code>c</code></pre></li></ol>",
                vec![fix("0/orderedList/1/listItem", "codeBlock")],
            ),
            (
                "<p>intro</p><ul><li><p>ok</p></li></ul><ul><li><img src=\"x.png\"></li></ul>",
                "<p>intro</p><ul><li><p>ok</p></li></ul><ul><li><p></p><img src=\"x.png\"></li></ul>",
                vec![fix("2/bulletList/0/listItem", "image")],
            ),
            (
                "<ul data-type=\"taskList\"><li data-type=\"taskItem\" data-checked=\"false\"><h3>t</h3></li></ul>",
                "<ul data-type=\"taskList\"><li data-type=\"taskItem\" data-checked=\"false\"><p></p><h3>t</h3></li></ul>",
                vec![fix("0/taskList/0/taskItem", "heading")],
            ),
            (
                "<blockquote><ul><li><h2>x</h2></li></ul></blockquote>",
                "<blockquote><ul><li><p></p><h2>x</h2></li></ul></blockquote>",
                vec![fix("0/blockquote/0/bulletList/0/listItem", "heading")],
            ),
            (
                // An item that starts with a list whose item starts with a block:
                // both get a line, the outer one first, and the inner path counts
                // the outer item's new line.
                "<ul><li><ul><li><pre><code>c</code></pre></li></ul></li></ul>",
                "<ul><li><p></p><ul><li><p></p><pre><code>c</code></pre></li></ul></li></ul>",
                vec![
                    fix("0/bulletList/0/listItem", "bulletList"),
                    fix("0/bulletList/0/listItem/1/bulletList/0/listItem", "codeBlock"),
                ],
            ),
        ] {
            assert_eq!(repaired(html), (stored.to_string(), fixes), "{html}");
        }
    }

    #[test]
    fn a_list_in_a_table_cell_is_repaired() {
        let (out, fixes) = repaired(
            "<table><tbody><tr><td><ul><li><pre><code>c</code></pre></li></ul></td></tr></tbody></table>",
        );
        assert_eq!(
            out,
            "<table><tr><td><ul><li><p></p><pre><code>c</code></pre></li></ul></td></tr></table>"
        );
        assert_eq!(fixes.len(), 1, "{fixes:?}");
        assert!(
            fixes[0].0.ends_with("/tableCell/0/bulletList/0/listItem"),
            "{fixes:?}"
        );
        assert_eq!(fixes[0].1, "codeBlock");
    }

    #[test]
    fn well_formed_content_is_returned_as_given() {
        for html in WELL_FORMED {
            assert_eq!(
                repair_list_item_heads(html),
                (html.to_string(), Vec::new()),
                "{html}"
            );
        }
    }

    #[test]
    fn an_item_headed_by_a_line_once_parsed_and_gated_is_left_as_given() {
        // Decided as the item will be stored. The parser makes bare text in a
        // tight list a line, unwraps a wrapper it has no node for, drops an
        // image with no src, and makes a figure with no image, or a caption
        // outside one, a line; the write gate gives a blank item an empty line
        // and drops an empty table.
        for html in [
            "<ul><li></li></ul>",
            "<ul data-type=\"taskList\"><li data-type=\"taskItem\" data-checked=\"false\"></li></ul>",
            "<ul><li>tight</li></ul>",
            "<ul><li><div><p>a</p></div></li></ul>",
            "<ul><li><img alt=\"no src\"><p>a</p></li></ul>",
            "<ul><li><figure><figcaption>words</figcaption></figure></li></ul>",
            "<ul><li><figcaption>cap</figcaption><pre><code>c</code></pre></li></ul>",
            "<ul><li><table></table><p>a</p></li></ul>",
        ] {
            assert_eq!(repair_list_item_heads(html), (html.to_string(), Vec::new()), "{html}");
        }
        // Before a code block, an image with no src (the parser drops it) or an
        // empty table (the gate drops it) leaves the code block heading the
        // item: the fix names it.
        for html in [
            "<ul><li><img alt=\"no src\"><pre><code>c</code></pre></li></ul>",
            "<ul><li><table></table><pre><code>c</code></pre></li></ul>",
        ] {
            let (out, fixes) = repaired(html);
            assert!(out.starts_with("<ul><li><p></p>"), "{out}");
            assert_eq!(
                fixes,
                [fix("0/bulletList/0/listItem", "codeBlock")],
                "{html}"
            );
        }
    }

    #[test]
    fn a_section_body_is_complete_html_on_its_own() {
        // Spliced before the next section, an unclosed list must not take it in.
        let (body, fixes) = normalize_section_body("<ul><li>");
        assert!(fixes.is_empty(), "{fixes:?}");
        let page =
            prose_parse::html_to_blocks(&format!("<h2>New</h2>{body}<h2>A</h2><p>alpha</p>"));
        let kinds: Vec<&str> = page.iter().map(|block| block.node_type.as_str()).collect();
        assert_eq!(
            kinds,
            ["heading", "bulletList", "heading", "paragraph"],
            "{body}"
        );
        // And it is repaired like a page.
        let (body, fixes) = normalize_section_body("<ul><li><pre><code>c</code></pre></li></ul>");
        assert_eq!(body, "<ul><li><p></p><pre><code>c</code></pre></li></ul>");
        assert_eq!(fixes.len(), 1);
        assert_eq!(normalize_section_body("").0, "");
    }

    // ---- DSK-337: an anchored replace keeps a list item headed by a line ----

    #[test]
    fn replacing_an_items_only_line_with_a_block_is_refused() {
        for (new, head) in [
            ("<h2>T</h2>", "a heading"),
            ("<pre><code>c</code></pre>", "a code block"),
            ("<img src=\"x.png\">", "an image"),
            (
                "<table><tbody><tr><td><p>c</p></td></tr></tbody></table>",
                "a table",
            ),
            ("<blockquote><p>q</p></blockquote>", "a quote"),
            ("<ul><li><p>x</p></li></ul>", "a nested list"),
        ] {
            let err = apply("<ul><li><p>a</p></li></ul>", "a", None, new).unwrap_err();
            assert!(err.starts_with("ERR_INSERT_ITEM_HEAD"), "{new}: {err}");
            let named = format!("starts with {head} (the item whose first line is \"a\").");
            assert!(err.contains(&named), "{new}: {err}");
        }
    }

    #[test]
    fn replacing_a_task_items_line_with_a_heading_is_refused() {
        let page = "<ul data-type=\"taskList\"><li data-type=\"taskItem\" data-checked=\"false\"><p>open</p></li></ul>";
        let err = apply(page, "open", None, "<h3>Later</h3>").unwrap_err();
        assert!(err.starts_with("ERR_INSERT_ITEM_HEAD"), "{err}");
        assert!(
            err.contains("(the item whose first line is \"open\")"),
            "{err}"
        );
    }

    #[test]
    fn an_anchored_refusal_names_the_item_by_its_first_lines_text_or_id() {
        // By its first line's text, cut to 40 characters.
        let long = "a first line much longer than forty characters in all";
        let err = apply(
            &format!("<ul><li><p>{long}</p></li></ul>"),
            long,
            None,
            "<h2>T</h2>",
        )
        .unwrap_err();
        assert!(
            err.contains(
                "(the item whose first line is \"a first line much longer than forty char…\")"
            ),
            "{err}"
        );
        // By its id, when the line has no text.
        let err = replace_block_in_html(
            "<ul><li><p id=\"blk-empty\"></p></li></ul>",
            TargetSpec::by_id("blk-empty"),
            None,
            "<h2>T</h2>",
            None,
        )
        .unwrap_err();
        assert!(
            err.contains("(the item whose first line is blk-empty)"),
            "{err}"
        );
    }

    #[test]
    fn a_refusal_names_an_item_in_the_content_by_its_place() {
        for (new, place) in [
            (
                "<p>x</p><ul><li><p>ok</p></li><li><pre><code>c</code></pre></li></ul>",
                "a code block (item 2 of the list at block 2 of the content)",
            ),
            (
                "<ul><li><p>p</p><ul><li><h2>x</h2></li></ul></li></ul>",
                "a heading (item 1 of a list in item 1 of the list at block 1 of the content)",
            ),
            (
                "<blockquote><ul><li><img src=\"x.png\"></li></ul></blockquote>",
                "an image (item 1 of a list in block 1 of the content)",
            ),
        ] {
            let replaced = apply("<p>a</p>", "a", None, new).unwrap_err();
            assert!(
                replaced.contains(&format!("starts with {place}.")),
                "{replaced}"
            );
            let inserted = ins("<p>a</p>", "a", InsertSide::After, new).unwrap_err();
            assert!(
                inserted.contains(&format!("starts with {place}.")),
                "{inserted}"
            );
        }
        // Beside a bullet, a block that begins the content would head a new item.
        let err = ins(
            "<ul><li><p>a</p></li></ul>",
            "a",
            InsertSide::After,
            "<h2>T</h2>",
        )
        .unwrap_err();
        assert!(
            err.contains("starts with a heading (the new item beside \"a\")."),
            "{err}"
        );
        // When the content also holds such an item, the block it begins with
        // comes first.
        let err = ins(
            "<ul><li><p>a</p></li></ul>",
            "a",
            InsertSide::After,
            "<h2>T</h2><ul><li><pre><code>c</code></pre></li></ul>",
        )
        .unwrap_err();
        assert!(
            err.contains("starts with a heading (the new item beside \"a\")."),
            "{err}"
        );
        // A content list's item is named where the content holds it, beside a bullet too.
        let err = ins(
            "<ul><li><p>a</p></li></ul>",
            "a",
            InsertSide::After,
            "<p>x</p><ul><li><pre><code>c</code></pre></li></ul>",
        )
        .unwrap_err();
        assert!(
            err.contains("(item 1 of the list at block 2 of the content)"),
            "{err}"
        );
    }

    #[test]
    fn emptying_an_items_first_line_before_bare_text_is_refused() {
        // A list item holding text directly, as only a raw-synced fragment can:
        // emptying its line would leave the text heading it.
        let doc = Doc::new();
        let frag = doc.get_or_insert_xml_fragment("prose:bare");
        {
            let mut txn = doc.transact_mut();
            let list = frag.push_back(&mut txn, XmlElementPrelim::empty("bulletList"));
            let item = list.push_back(&mut txn, XmlElementPrelim::empty("listItem"));
            let line = item.push_back(&mut txn, XmlElementPrelim::empty("paragraph"));
            line.push_back(&mut txn, yrs::XmlTextPrelim::new("a"));
            item.push_back(&mut txn, yrs::XmlTextPrelim::new("loose"));
        }
        let mut txn = doc.transact_mut();
        let err = replace_block_in_fragment_with_ids(
            &frag,
            &mut txn,
            TargetSpec::text("a"),
            None,
            "",
            None,
        )
        .unwrap_err();
        assert!(
            err.contains("starts with bare text (the item whose first line is \"a\")"),
            "{err}"
        );
    }

    #[test]
    fn messages_name_blocks_in_words() {
        for (node_type, words) in [
            ("listItem", "a list item"),
            ("taskItem", "a task item"),
            ("mathBlock", "a math block"),
            ("figure", "a figure"),
            ("gallery", "a gallery"),
            ("orderedList", "a nested list"),
            ("someWidget", "a some widget block"),
            ("fancyBlock", "a fancy block"),
        ] {
            assert_eq!(block_name(node_type), words);
        }
        let math = apply(
            "<ul><li><p>a</p></li></ul>",
            "a",
            None,
            "<div data-math-block data-latex=\"x\"></div>",
        )
        .unwrap_err();
        assert!(math.contains("starts with a math block ("), "{math}");
        let figure = apply(
            "<ul><li><p>a</p></li></ul>",
            "a",
            None,
            "<figure><img src=\"x.png\"><figcaption>c</figcaption></figure>",
        )
        .unwrap_err();
        assert!(figure.contains("starts with a figure ("), "{figure}");
    }

    #[test]
    fn a_line_then_a_block_replacing_an_items_first_line_stay_in_the_item() {
        let out = apply(
            "<ul><li><p>a</p></li></ul>",
            "a",
            None,
            "<p>line</p><h2>Title</h2>",
        )
        .unwrap();
        assert_eq!(out, "<ul><li><p>line</p><h2>Title</h2></li></ul>");
    }

    #[test]
    fn a_line_replacing_an_items_first_line_keeps_the_blocks_after_it() {
        let out = apply(
            "<ul><li><p>a</p><img src=\"x.png\"></li></ul>",
            "a",
            None,
            "<p>b</p>",
        )
        .unwrap();
        assert_eq!(out, "<ul><li><p>b</p><img src=\"x.png\"></li></ul>");
    }

    #[test]
    fn a_block_replacing_a_later_line_of_an_item_is_kept() {
        let out = apply(
            "<ul><li><p>a</p><p>b</p></li></ul>",
            "b",
            None,
            "<h2>Title</h2>",
        )
        .unwrap();
        assert_eq!(out, "<ul><li><p>a</p><h2>Title</h2></li></ul>");
    }

    #[test]
    fn a_block_replacing_a_first_line_outside_a_list_item_is_kept() {
        // Only a list item needs a line first: the page and a quote don't.
        let top = apply("<p>a</p><p>b</p>", "a", None, "<h2>T</h2>").unwrap();
        assert_eq!(top, "<h2>T</h2><p>b</p>");
        let quoted = apply(
            "<blockquote><p>q</p><p>r</p></blockquote>",
            "q",
            None,
            "<pre><code>c</code></pre>",
        )
        .unwrap();
        assert_eq!(
            quoted,
            "<blockquote><pre><code>c</code></pre><p>r</p></blockquote>"
        );
        let in_item = apply(
            "<ul><li><p>a</p><blockquote><p>q</p></blockquote></li></ul>",
            "q",
            None,
            "<h2>T</h2>",
        )
        .unwrap();
        assert_eq!(
            in_item,
            "<ul><li><p>a</p><blockquote><h2>T</h2></blockquote></li></ul>"
        );
    }

    #[test]
    fn a_replacement_holding_a_headless_item_is_refused_anywhere() {
        for (page, anchor, new, head) in [
            (
                "<p>a</p>",
                "a",
                "<ul><li><pre><code>c</code></pre></li></ul>",
                "a code block",
            ),
            (
                "<ul><li><p>a</p><p>b</p></li></ul>",
                "b",
                "<ul><li><h2>x</h2></li></ul>",
                "a heading",
            ),
            (
                "<blockquote><p>q</p></blockquote>",
                "q",
                "<p>ok</p><ul><li><p>p</p><ul><li><img src=\"x.png\"></li></ul></li></ul>",
                "an image",
            ),
        ] {
            let err = apply(page, anchor, None, new).unwrap_err();
            assert!(err.starts_with("ERR_INSERT_ITEM_HEAD"), "{new}: {err}");
            assert!(
                err.contains(&format!("starts with {head} (")),
                "{new}: {err}"
            );
        }
    }

    #[test]
    fn emptying_an_items_first_line_before_a_block_is_refused() {
        for (page, head) in [
            (
                "<ul><li><p>parent</p><ul><li><p>child</p></li></ul></li></ul>",
                "a nested list",
            ),
            (
                "<ul><li><p>parent</p><pre><code>c</code></pre></li></ul>",
                "a code block",
            ),
        ] {
            let err = apply(page, "parent", None, "").unwrap_err();
            assert!(err.starts_with("ERR_INSERT_ITEM_HEAD"), "{page}: {err}");
            let named = format!("starts with {head} (the item whose first line is \"parent\").");
            assert!(err.contains(&named), "{page}: {err}");
        }
    }

    #[test]
    fn emptying_an_items_first_line_before_another_line_keeps_that_line() {
        let out = apply("<ul><li><p>one</p><p>two</p></li></ul>", "one", None, "").unwrap();
        assert_eq!(out, "<ul><li><p>two</p></li></ul>");
    }

    #[test]
    fn emptying_an_items_only_line_leaves_an_empty_line() {
        let out = apply("<ul><li><p>a</p></li><li><p>b</p></li></ul>", "a", None, "").unwrap();
        assert_eq!(out, "<ul><li><p></p></li><li><p>b</p></li></ul>");
    }

    #[test]
    fn a_span_from_an_items_first_line_must_leave_a_line_first() {
        let page = "<ul><li><p>a</p><p>b</p><p>c</p></li></ul>";
        let err = apply(page, "a", Some("b"), "<pre><code>x</code></pre>").unwrap_err();
        assert!(err.starts_with("ERR_INSERT_ITEM_HEAD"), "{err}");
        let out = apply(page, "a", Some("b"), "<p>x</p><pre><code>y</code></pre>").unwrap();
        assert_eq!(
            out,
            "<ul><li><p>x</p><pre><code>y</code></pre><p>c</p></li></ul>"
        );
        let emptied = apply(page, "a", Some("b"), "").unwrap();
        assert_eq!(emptied, "<ul><li><p>c</p></li></ul>");
        let nested = "<ul><li><p>a</p><p>b</p><ul><li><p>sub</p></li></ul></li></ul>";
        let err = apply(nested, "a", Some("b"), "").unwrap_err();
        assert!(
            err.contains("starts with a nested list (the item whose first line is \"a\")."),
            "{err}"
        );
    }

    #[test]
    fn a_refused_anchored_replace_leaves_the_live_fragment_untouched() {
        let page = "<ul><li><p>parent</p><ul><li><p>child</p></li></ul></li></ul>";
        let doc = Doc::new();
        let frag = doc.get_or_insert_xml_fragment("prose:live");
        {
            let mut txn = doc.transact_mut();
            for node in &prose_parse::html_to_blocks(page) {
                build_prose_node(&frag, &mut txn, node);
            }
        }
        for new in ["<h2>T</h2>", "", "<ul><li><h2>x</h2></li></ul>"] {
            let mut txn = doc.transact_mut();
            let err = replace_block_in_fragment_with_ids(
                &frag,
                &mut txn,
                TargetSpec::text("parent"),
                None,
                new,
                None,
            )
            .unwrap_err();
            assert!(err.starts_with("ERR_INSERT_ITEM_HEAD"), "{new:?}: {err}");
        }
        let txn = doc.transact();
        assert_eq!(prose_html::fragment_to_html(&frag, &txn), page);
    }

    #[test]
    fn insert_before_a_bullet() {
        let out = ins("<ul><li><p>a</p></li></ul>", "a", InsertSide::Before, "<p>zero</p>").unwrap();
        assert_eq!(out, "<ul><li><p>zero</p></li><li><p>a</p></li></ul>");
    }

    #[test]
    fn insert_before_lands_before_despite_a_prior_deletes_tombstone() {
        // Live-path repro (2026-07-12): on a resident doc each MCP verb is its own
        // transaction on the SAME Doc, so a structural delete leaves a tombstone
        // that later index math must not count. Scratch-doc tests (fresh Doc per
        // call) can never catch a skew here — this is the composed move sequence.
        let doc = Doc::new();
        let frag = doc.get_or_insert_xml_fragment("prose:t");
        {
            let mut txn = doc.transact_mut();
            for node in &prose_parse::html_to_blocks(
                "<ol><li><p>Make some bullets</p></li><li><p>Make edits</p></li></ol>",
            ) {
                build_prose_node(&frag, &mut txn, node);
            }
        }
        {
            let mut txn = doc.transact_mut();
            delete_block_in_fragment(&frag, &mut txn, TargetSpec::text("Make edits"), false).unwrap();
        }
        {
            let mut txn = doc.transact_mut();
            insert_block_in_fragment_with_ids(
                &frag,
                &mut txn,
                TargetSpec::text("Make some bullets"),
                InsertSide::Before,
                "<p>Make edits</p>",
                None,
            )
            .unwrap();
        }
        let expected = "<ol><li><p>Make edits</p></li><li><p>Make some bullets</p></li></ol>";
        let update = {
            let txn = doc.transact();
            assert_eq!(prose_html::fragment_to_html(&frag, &txn), expected, "local order");
            txn.encode_state_as_update_v1(&yrs::StateVector::default())
        };
        // The local linked list is not the contract — the ENCODED update is. A
        // peer (the editor, the next hydration) re-integrates every item from its
        // origins alone; an unanchored index-0 insert loses the YATA client-id
        // tiebreak and silently lands elsewhere. Assert the re-integrated order.
        use yrs::updates::decoder::Decode;
        let doc2 = Doc::new();
        let frag2 = doc2.get_or_insert_xml_fragment("prose:t");
        {
            let mut txn = doc2.transact_mut();
            txn.apply_update(yrs::Update::decode_v1(&update).unwrap()).unwrap();
        }
        let txn = doc2.transact();
        assert_eq!(prose_html::fragment_to_html(&frag2, &txn), expected, "re-integrated order");
    }

    #[test]
    fn insert_before_survives_reintegration_with_foreign_seed_lineage() {
        // Exact live shape (2026-07-12): hydration seeds the resident Y.Doc by
        // applying a SCRATCH doc's update (foreign client id), then the handle's
        // own client inserts at index 0. If the insert is unanchored
        // (origin=null, rightOrigin=null), YATA's client-id tiebreak — not the
        // index — decides where peers place it. Handle id > seed id mirrors the
        // observed failure (8058… > 2170…).
        use yrs::updates::decoder::Decode;
        let seed = Doc::with_client_id(1);
        let sfrag = seed.get_or_insert_xml_fragment("prose:t");
        {
            let mut txn = seed.transact_mut();
            for node in &prose_parse::html_to_blocks(
                "<ol><li><p>Make some bullets</p></li><li><p>Make edits</p></li></ol>",
            ) {
                build_prose_node(&sfrag, &mut txn, node);
            }
        }
        let seed_update = seed
            .transact()
            .encode_state_as_update_v1(&yrs::StateVector::default());

        // The "handle" doc: hydrated by applying the seed update (foreign lineage).
        let doc = Doc::with_client_id(2);
        let frag = doc.get_or_insert_xml_fragment("prose:t");
        {
            let mut txn = doc.transact_mut();
            txn.apply_update(yrs::Update::decode_v1(&seed_update).unwrap()).unwrap();
        }
        {
            let mut txn = doc.transact_mut();
            delete_block_in_fragment(&frag, &mut txn, TargetSpec::text("Make edits"), false).unwrap();
        }
        {
            let mut txn = doc.transact_mut();
            insert_block_in_fragment_with_ids(
                &frag,
                &mut txn,
                TargetSpec::text("Make some bullets"),
                InsertSide::Before,
                "<p>Make edits</p>",
                None,
            )
            .unwrap();
        }
        let expected = "<ol><li><p>Make edits</p></li><li><p>Make some bullets</p></li></ol>";
        let update = {
            let txn = doc.transact();
            assert_eq!(prose_html::fragment_to_html(&frag, &txn), expected, "local order");
            txn.encode_state_as_update_v1(&yrs::StateVector::default())
        };
        // What every peer and the next hydration will see.
        let doc2 = Doc::with_client_id(3);
        let frag2 = doc2.get_or_insert_xml_fragment("prose:t");
        {
            let mut txn = doc2.transact_mut();
            txn.apply_update(yrs::Update::decode_v1(&update).unwrap()).unwrap();
        }
        let txn = doc2.transact();
        assert_eq!(prose_html::fragment_to_html(&frag2, &txn), expected, "re-integrated order");
    }

    #[test]
    fn insert_after_a_top_level_paragraph() {
        let out = ins("<p>one</p><p>three</p>", "one", InsertSide::After, "<p>two</p>").unwrap();
        assert_eq!(out, "<p>one</p><p>two</p><p>three</p>");
    }

    #[test]
    fn insert_after_a_nested_bullet_stays_in_the_sub_list() {
        let out = ins(
            "<ul><li><p>parent</p><ul><li><p>child</p></li></ul></li></ul>",
            "child",
            InsertSide::After,
            "<p>sibling</p>",
        )
        .unwrap();
        assert_eq!(
            out,
            "<ul><li><p>parent</p><ul><li><p>child</p></li><li><p>sibling</p></li></ul></li></ul>"
        );
    }

    #[test]
    fn insert_inside_a_blockquote_stays_inside() {
        let out = ins("<blockquote><p>q1</p></blockquote>", "q1", InsertSide::After, "<p>q2</p>")
            .unwrap();
        assert_eq!(out, "<blockquote><p>q1</p><p>q2</p></blockquote>");
    }

    #[test]
    fn insert_after_a_task_item_creates_an_unchecked_task_item() {
        let out = ins(
            "<ul data-type=\"taskList\"><li data-type=\"taskItem\" data-checked=\"true\"><p>done</p></li></ul>",
            "done",
            InsertSide::After,
            "<p>next</p>",
        )
        .unwrap();
        assert!(out.contains("data-type=\"taskList\""), "task list lost: {out}");
        assert!(out.contains("data-checked=\"false\""), "new item should be an unchecked task item: {out}");
        assert!(out.contains("next"), "inserted content lost: {out}");
    }

    #[test]
    fn insert_with_a_bad_anchor_errors_and_changes_nothing() {
        let err = ins("<p>a</p>", "missing", InsertSide::After, "<p>x</p>").unwrap_err();
        assert!(err.starts_with("ERR_ANCHOR_NOT_FOUND"), "{err}");
    }

    #[test]
    fn insert_of_empty_content_is_an_error() {
        let err = ins("<p>a</p>", "a", InsertSide::After, "").unwrap_err();
        assert!(err.starts_with("ERR_INSERT_EMPTY"), "{err}");
    }

    // ---- JP-435 (Pillar B): structural delete ----

    fn del(current: &str, anchor: &str) -> Result<String, String> {
        delete_block_in_html(current, TargetSpec::text(anchor), false)
    }

    fn del_item(current: &str, anchor: &str) -> Result<String, String> {
        delete_block_in_html(current, TargetSpec::text(anchor), true)
    }

    // ---- DSK-335: a line inside a list item ----

    #[test]
    fn delete_one_line_of_an_item_keeps_its_other_lines_and_nested_items() {
        let out = del(
            "<ul><li><p>one</p><p>two</p><ul><li><p>sub</p></li></ul></li><li><p>next</p></li></ul>",
            "two",
        )
        .unwrap();
        assert_eq!(out, "<ul><li><p>one</p><ul><li><p>sub</p></li></ul></li><li><p>next</p></li></ul>");
    }

    #[test]
    fn delete_an_items_first_line_keeps_the_line_after_it() {
        let out = del("<ul><li><p>one</p><p>two</p></li></ul>", "one").unwrap();
        assert_eq!(out, "<ul><li><p>two</p></li></ul>");
    }

    #[test]
    fn delete_a_line_heading_nested_items_is_refused_and_changes_nothing() {
        let err = del("<ul><li><p>parent</p><ul><li><p>child</p></li></ul></li></ul>", "parent").unwrap_err();
        assert!(err.starts_with("ERR_DELETE_ITEM_HEAD"), "{err}");
        assert!(err.contains("wholeItem"), "the refusal names the explicit address: {err}");
    }

    #[test]
    fn delete_a_line_heading_any_non_paragraph_block_is_refused() {
        let ordered = del("<ul><li><p>head</p><ol><li><p>n</p></li></ol></li></ul>", "head").unwrap_err();
        assert!(ordered.starts_with("ERR_DELETE_ITEM_HEAD"), "{ordered}");
        let quoted = del("<ul><li><p>head</p><blockquote><p>q</p></blockquote></li></ul>", "head").unwrap_err();
        assert!(quoted.starts_with("ERR_DELETE_ITEM_HEAD"), "{quoted}");
    }

    #[test]
    fn delete_a_line_heading_a_heading_or_code_block_is_refused() {
        for second in ["<h2>h</h2>", "<pre><code>c</code></pre>"] {
            let page = format!("<ul><li><p>a</p>{second}</li></ul>");
            let err = del(&page, "a").unwrap_err();
            assert!(err.starts_with("ERR_DELETE_ITEM_HEAD"), "{second}: {err}");
        }
    }

    #[test]
    fn whole_item_from_a_line_inside_a_quote_in_the_item_deletes_the_item() {
        let out = del_item(
            "<ul><li><p>bullet one</p><blockquote><p>quoted</p></blockquote></li><li><p>two</p></li></ul>",
            "quoted",
        )
        .unwrap();
        assert_eq!(out, "<ul><li><p>two</p></li></ul>");
    }

    #[test]
    fn whole_item_from_a_table_cell_in_the_item_deletes_the_item() {
        let out = del_item(
            "<ul><li><p>one</p><table><tbody><tr><td><p>cell</p></td></tr></tbody></table></li><li><p>two</p></li></ul>",
            "cell",
        )
        .unwrap();
        assert_eq!(out, "<ul><li><p>two</p></li></ul>");
    }

    #[test]
    fn whole_item_on_a_lists_only_item_removes_the_emptied_list() {
        let out = del_item("<p>a</p><ul><li><p>only</p><p>more</p></li></ul>", "only").unwrap();
        assert_eq!(out, "<p>a</p>");
    }

    #[test]
    fn whole_item_on_the_only_item_in_a_quote_or_cell_leaves_an_empty_line() {
        let quoted = del_item("<blockquote><ul><li><p>only</p></li></ul></blockquote>", "only").unwrap();
        assert_eq!(quoted, "<blockquote><p></p></blockquote>");
        let cell = del_item("<table><tbody><tr><td><ul><li><p>only</p></li></ul></td></tr></tbody></table>", "only").unwrap();
        assert_eq!(cell, "<table><tr><td><p></p></td></tr></table>");
    }

    #[test]
    fn whole_item_on_a_nested_item_deletes_only_that_item() {
        let out = del_item(
            "<ul><li><p>parent</p><ul><li><p>child</p></li><li><p>sibling</p></li></ul></li></ul>",
            "child",
        )
        .unwrap();
        assert_eq!(out, "<ul><li><p>parent</p><ul><li><p>sibling</p></li></ul></li></ul>");
    }

    #[test]
    fn whole_item_deletes_the_item_with_its_nested_items() {
        let out = del_item(
            "<ul><li><p>parent</p><ul><li><p>child</p></li></ul></li><li><p>other</p></li></ul>",
            "parent",
        )
        .unwrap();
        assert_eq!(out, "<ul><li><p>other</p></li></ul>");
    }

    #[test]
    fn whole_item_from_a_later_line_deletes_the_whole_item() {
        let out = del_item("<ul><li><p>one</p><p>two</p></li><li><p>next</p></li></ul>", "two").unwrap();
        assert_eq!(out, "<ul><li><p>next</p></li></ul>");
    }

    #[test]
    fn whole_item_outside_a_list_deletes_just_the_block() {
        let out = del_item("<p>a</p><p>b</p>", "b").unwrap();
        assert_eq!(out, "<p>a</p>");
    }

    #[test]
    fn delete_one_line_of_a_task_item_keeps_the_item() {
        let page = "<ul data-type=\"taskList\"><li data-type=\"taskItem\" data-checked=\"false\">\
                    <p>first</p><p>second</p></li></ul>";
        let out = del(page, "second").unwrap();
        assert!(out.contains("<p>first</p>") && !out.contains("second"), "{out}");
        assert!(out.contains("data-type=\"taskItem\""), "the task item stays: {out}");
    }

    #[test]
    fn delete_a_middle_bullet_keeps_the_others() {
        let out = del("<ul><li><p>a</p></li><li><p>b</p></li><li><p>c</p></li></ul>", "b").unwrap();
        assert_eq!(out, "<ul><li><p>a</p></li><li><p>c</p></li></ul>");
    }

    #[test]
    fn delete_the_only_bullet_removes_the_empty_list() {
        let out = del("<p>keep</p><ul><li><p>only</p></li></ul><p>tail</p>", "only").unwrap();
        assert_eq!(out, "<p>keep</p><p>tail</p>");
    }

    #[test]
    fn delete_a_top_level_paragraph_keeps_siblings() {
        let out = del("<p>a</p><p>b</p><p>c</p>", "b").unwrap();
        assert_eq!(out, "<p>a</p><p>c</p>");
    }

    #[test]
    fn delete_the_only_block_reseeds_an_empty_paragraph() {
        let out = del("<p>only</p>", "only").unwrap();
        assert_eq!(out, "<p></p>");
    }

    #[test]
    fn delete_a_nested_sub_bullet_removes_the_emptied_sub_list() {
        let out = del("<ul><li><p>parent</p><ul><li><p>child</p></li></ul></li></ul>", "child").unwrap();
        assert_eq!(out, "<ul><li><p>parent</p></li></ul>");
    }

    #[test]
    fn delete_a_line_in_a_blockquote_keeps_the_quote() {
        let out = del("<blockquote><p>q1</p><p>q2</p></blockquote>", "q1").unwrap();
        assert_eq!(out, "<blockquote><p>q2</p></blockquote>");
    }

    #[test]
    fn delete_the_last_quote_line_reseeds_inside_the_quote() {
        let out = del("<blockquote><p>lone</p></blockquote>", "lone").unwrap();
        assert_eq!(out, "<blockquote><p></p></blockquote>");
    }

    #[test]
    fn delete_with_a_bad_anchor_errors() {
        let err = del("<p>a</p>", "missing").unwrap_err();
        assert!(err.starts_with("ERR_ANCHOR_NOT_FOUND"), "{err}");
    }

    // ---- JP-435 / JP-438 (Pillar B): structural move (same-context) ----

    fn mv(current: &str, anchor: &str, target: &str, side: InsertSide) -> Result<String, String> {
        move_block_in_html(current, TargetSpec::text(anchor), TargetSpec::text(target), side)
    }

    #[test]
    fn move_a_bullet_up_within_a_list() {
        let out = mv(
            "<ul><li><p>a</p></li><li><p>b</p></li><li><p>c</p></li></ul>",
            "c", "a", InsertSide::Before,
        )
        .unwrap();
        assert_eq!(out, "<ul><li><p>c</p></li><li><p>a</p></li><li><p>b</p></li></ul>");
    }

    #[test]
    fn move_a_bullet_down_within_a_list() {
        let out = mv(
            "<ul><li><p>a</p></li><li><p>b</p></li><li><p>c</p></li></ul>",
            "a", "b", InsertSide::After,
        )
        .unwrap();
        assert_eq!(out, "<ul><li><p>b</p></li><li><p>a</p></li><li><p>c</p></li></ul>");
    }

    #[test]
    fn move_a_bullet_with_its_children_preserves_the_subtree() {
        let out = mv(
            "<ul><li><p>parent</p><ul><li><p>child</p></li></ul></li><li><p>other</p></li></ul>",
            "parent", "other", InsertSide::After,
        )
        .unwrap();
        assert_eq!(
            out,
            "<ul><li><p>other</p></li><li><p>parent</p><ul><li><p>child</p></li></ul></li></ul>"
        );
    }

    #[test]
    fn move_reorders_top_level_blocks() {
        let out = mv("<p>a</p><p>b</p><p>c</p>", "c", "a", InsertSide::Before).unwrap();
        assert_eq!(out, "<p>c</p><p>a</p><p>b</p>");
    }

    #[test]
    fn move_a_bullet_across_lists_removes_the_emptied_source_list() {
        let out = mv(
            "<ul><li><p>x</p></li></ul><p>gap</p><ul><li><p>b</p></li></ul>",
            "x", "b", InsertSide::After,
        )
        .unwrap();
        assert_eq!(out, "<p>gap</p><ul><li><p>b</p></li><li><p>x</p></li></ul>");
    }

    #[test]
    fn move_cross_context_is_refused() {
        let err = mv("<ul><li><p>bul</p></li></ul><p>top</p>", "bul", "top", InsertSide::After)
            .unwrap_err();
        assert!(err.starts_with("ERR_MOVE_CROSS_CONTEXT"), "{err}");
    }

    #[test]
    fn move_onto_itself_is_refused() {
        let err = mv("<p>a</p><p>b</p>", "a", "a", InsertSide::After).unwrap_err();
        assert!(err.starts_with("ERR_MOVE_SELF"), "{err}");
    }

    #[test]
    fn move_into_own_child_is_refused() {
        let err = mv(
            "<ul><li><p>parent</p><ul><li><p>child</p></li></ul></li></ul>",
            "parent", "child", InsertSide::After,
        )
        .unwrap_err();
        assert!(err.starts_with("ERR_MOVE_INTO_SELF"), "{err}");
    }

    #[test]
    fn move_with_a_bad_anchor_errors() {
        let err = mv("<p>a</p><p>b</p>", "missing", "a", InsertSide::After).unwrap_err();
        assert!(err.starts_with("ERR_ANCHOR_NOT_FOUND"), "{err}");
    }

    #[test]
    fn move_to_front_survives_reintegration_with_foreign_seed_lineage() {
        // The live shape that broke JP-438's first cut: hydration seeds the
        // resident Y.Doc by applying a scratch doc's update (foreign client id),
        // then the handle's own client moves a block to the FRONT — an index-0
        // insert. On unpatched yrs (vendor/README.md) that prepend was created
        // unanchored, lost YATA's client-id tiebreak to the seed's head item,
        // and the "move" became a silent visual no-op. Assert both the local
        // order and what every peer re-integrates from the encoded update.
        use yrs::updates::decoder::Decode;
        let seed = Doc::with_client_id(1);
        let sfrag = seed.get_or_insert_xml_fragment("prose:t");
        {
            let mut txn = seed.transact_mut();
            for node in &prose_parse::html_to_blocks(
                "<ol><li><p>first</p></li><li><p>second</p></li></ol>",
            ) {
                build_prose_node(&sfrag, &mut txn, node);
            }
        }
        let seed_update = seed
            .transact()
            .encode_state_as_update_v1(&yrs::StateVector::default());

        let doc = Doc::with_client_id(2);
        let frag = doc.get_or_insert_xml_fragment("prose:t");
        {
            let mut txn = doc.transact_mut();
            txn.apply_update(yrs::Update::decode_v1(&seed_update).unwrap()).unwrap();
        }
        {
            let mut txn = doc.transact_mut();
            move_block_in_fragment(&frag, &mut txn, TargetSpec::text("second"), TargetSpec::text("first"), InsertSide::Before)
                .unwrap();
        }
        let expected = "<ol><li><p>second</p></li><li><p>first</p></li></ol>";
        let update = {
            let txn = doc.transact();
            assert_eq!(prose_html::fragment_to_html(&frag, &txn), expected, "local order");
            txn.encode_state_as_update_v1(&yrs::StateVector::default())
        };
        let doc2 = Doc::with_client_id(3);
        let frag2 = doc2.get_or_insert_xml_fragment("prose:t");
        {
            let mut txn = doc2.transact_mut();
            txn.apply_update(yrs::Update::decode_v1(&update).unwrap()).unwrap();
        }
        let txn = doc2.transact();
        assert_eq!(
            prose_html::fragment_to_html(&frag2, &txn),
            expected,
            "re-integrated order"
        );
    }

    #[test]
    fn jp328_anchored_write_heals_a_srcless_image() {
        // The anchored path must run the same JP-328 gate as the whole-page
        // replace: a src-less <img> (a naked atom that crashes the client's
        // NodeView reconciliation) is dropped before it reaches the fragment.
        let out = apply(
            "<p>keep</p><p>swap</p>",
            "swap",
            None,
            "<p>before<img>after</p>",
        )
        .unwrap();
        assert_eq!(out, "<p>keep</p><p>beforeafter</p>");
        assert!(!out.contains("<img"), "src-less image must not survive the gate: {out}");
    }

    #[test]
    fn jp328_anchored_write_rebuilds_a_ragged_table() {
        // A ragged table (rows of differing cell counts) is padded to the
        // rectangular table>tableRow+>cell+ the client schema requires, so the
        // anchored write can't smuggle a malformed table past the gate.
        let out = apply(
            "<p>anchor</p>",
            "anchor",
            None,
            "<table><tr><td>a</td><td>b</td></tr><tr><td>c</td></tr></table>",
        )
        .unwrap();
        // Both rows must now carry two cells (the second was padded).
        assert_eq!(out.matches("<td").count(), 4, "ragged table must be padded rectangular: {out}");
    }

    #[test]
    fn untouched_blocks_are_preserved_verbatim() {
        let out = apply(
            "<h2>Goals</h2><ul><li><p>one</p></li></ul><p>target</p>",
            "target",
            None,
            "<p>replaced</p>",
        )
        .unwrap();
        assert_eq!(
            out,
            "<h2>Goals</h2><ul><li><p>one</p></li></ul><p>replaced</p>"
        );
    }

    // ---- JP-429: nested-unit anchoring (bullets, cells, blockquotes) ----------

    #[test]
    fn replaces_a_single_bullet_leaving_the_list_and_siblings() {
        // The reported bug: an agent must be able to change ONE bullet without
        // rewriting the whole list.
        let out = apply(
            "<ul><li><p>one</p></li><li><p>two</p></li><li><p>three</p></li></ul>",
            "two",
            None,
            "two revised",
        )
        .unwrap();
        assert_eq!(
            out,
            "<ul><li><p>one</p></li><li><p>two revised</p></li><li><p>three</p></li></ul>"
        );
    }

    #[test]
    fn a_bullet_stays_a_bullet_when_replaced_with_a_paragraph() {
        // Coercion: replacing a list item with `<p>` content keeps it an <li>.
        let out = apply("<ol><li><p>a</p></li></ol>", "a", None, "<p>b</p>").unwrap();
        assert_eq!(out, "<ol><li><p>b</p></li></ol>");
    }

    #[test]
    fn clearing_a_bullets_text_keeps_an_empty_bullet() {
        // A content edit (empty replacement) clears the bullet's text but keeps
        // the bullet — removing the item is a structural op (deferred), so we
        // never destroy list structure from a text edit.
        let out = apply("<ul><li><p>only</p></li></ul>", "only", None, "").unwrap();
        assert_eq!(out, "<ul><li><p></p></li></ul>");
    }

    #[test]
    fn nested_sub_bullet_is_addressed_independently_of_its_parent() {
        // The parent item's own text ("outer") and the sub-bullet ("inner") are
        // distinct anchors; editing the sub-bullet leaves the parent line intact.
        let out = apply(
            "<ul><li><p>outer</p><ul><li><p>inner</p></li></ul></li></ul>",
            "inner",
            None,
            "inner!",
        )
        .unwrap();
        assert_eq!(
            out,
            "<ul><li><p>outer</p><ul><li><p>inner!</p></li></ul></li></ul>"
        );
    }

    #[test]
    fn anchor_until_spans_sibling_leaves_in_one_parent() {
        // Sibling leaves under the SAME parent (here two top-level paragraphs)
        // collapse into the replacement; surrounding blocks are untouched.
        let out = apply(
            "<h1>T</h1><p>a</p><p>b</p><p>c</p>",
            "a",
            Some("b"),
            "merged",
        )
        .unwrap();
        assert_eq!(out, "<h1>T</h1><p>merged</p><p>c</p>");
    }

    #[test]
    fn cross_parent_range_is_refused() {
        // Two bullets live in separate list items (separate parents), so a span
        // across them has no single slot — refuse rather than corrupt.
        let err = apply(
            "<ul><li><p>a</p></li><li><p>b</p></li></ul>",
            "a",
            Some("b"),
            "x",
        )
        .unwrap_err();
        assert!(err.starts_with("ERR_ANCHOR_RANGE"), "{err}");
    }

    #[test]
    fn replaces_a_single_table_cell_keeping_the_row() {
        let out = apply(
            "<table><tr><td><p>a</p></td><td><p>b</p></td></tr></table>",
            "b",
            None,
            "b2",
        )
        .unwrap();
        assert_eq!(
            out,
            "<table><tr><td><p>a</p></td><td><p>b2</p></td></tr></table>"
        );
    }

    #[test]
    fn a_deeply_nested_leaf_is_edited_without_touching_its_ancestors() {
        // The generative regression: a heading buried in nested blockquotes beside
        // a list — editing it must leave the list and wrappers verbatim.
        let doc = "<blockquote><blockquote>\
            <ul><li><p>b0</p></li><li><p>b1</p></li></ul><h2>deep</h2>\
            </blockquote></blockquote>";
        // Supply HTML to keep it a heading; the surrounding list + wrappers are
        // untouched.
        let out = apply(doc, "deep", None, "<h2>DEEP</h2>").unwrap();
        assert_eq!(
            out,
            "<blockquote><blockquote>\
             <ul><li><p>b0</p></li><li><p>b1</p></li></ul><h2>DEEP</h2>\
             </blockquote></blockquote>"
        );
    }

    #[test]
    fn inner_lines_of_a_blockquote_are_addressable_and_isolated() {
        // A blockquote wrapping a list: the quote's own line and each inner bullet
        // are separately addressable, and editing one leaves the rest intact.
        let doc = "<blockquote><p>quote</p><ul><li><p>b1</p></li><li><p>b2</p></li></ul></blockquote>";
        let q = apply(doc, "quote", None, "quote!").unwrap();
        assert_eq!(
            q,
            "<blockquote><p>quote!</p><ul><li><p>b1</p></li><li><p>b2</p></li></ul></blockquote>"
        );
        let b = apply(doc, "b1", None, "b1!").unwrap();
        assert_eq!(
            b,
            "<blockquote><p>quote</p><ul><li><p>b1!</p></li><li><p>b2</p></li></ul></blockquote>"
        );
    }

    #[test]
    fn deep_resident_fragment_does_not_overflow_the_anchor_walk() {
        // JP-248: a live prose: fragment can be nested arbitrarily deep via the
        // raw WS sync path (bypassing the parser's cap). The anchor walk must be
        // depth-bounded like the serializer, or it overflows the stack (aborting
        // the relay) on an anchored set_prose. Build a pathologically deep
        // subtree beside a shallow, addressable leaf; anchoring the shallow leaf
        // must complete — the walk stops at the cap instead of recursing to the
        // bottom. The test *finishing* is the proof.
        use yrs::XmlTextPrelim;
        let doc = Doc::new();
        let frag = doc.get_or_insert_xml_fragment("prose:deep");
        {
            let mut txn = doc.transact_mut();
            let p = frag.push_back(&mut txn, XmlElementPrelim::empty("paragraph"));
            p.push_back(&mut txn, XmlTextPrelim::new("top"));
            let mut cur = frag.push_back(&mut txn, XmlElementPrelim::empty("blockquote"));
            for _ in 0..10_000 {
                cur = cur.push_back(&mut txn, XmlElementPrelim::empty("blockquote"));
            }
            let deep_p = cur.push_back(&mut txn, XmlElementPrelim::empty("paragraph"));
            deep_p.push_back(&mut txn, XmlTextPrelim::new("bottom"));
            replace_block_in_fragment_with_ids(&frag, &mut txn, TargetSpec::text("top"), None, "<p>TOP</p>", None).unwrap();
        }
        let txn = doc.transact();
        let out = prose_html::fragment_to_html(&frag, &txn);
        assert!(out.starts_with("<p>TOP</p>"), "shallow leaf not replaced: {}", &out[..out.len().min(40)]);
    }

    #[test]
    fn identical_bullets_are_ambiguous() {
        let err = apply(
            "<ul><li><p>dup</p></li><li><p>dup</p></li></ul>",
            "dup",
            None,
            "x",
        )
        .unwrap_err();
        assert!(err.starts_with("ERR_ANCHOR_AMBIGUOUS"), "{err}");
    }

    // ---- JP-429: generative invariants (seed-logged, house fuzz style) --------

    /// Build a random valid prose doc with **uniquely-labelled** leaf text, plus
    /// the set of every leaf label it contains. Bounded depth so it terminates.
    fn gen_doc(rng: &mut impl rand::Rng, next: &mut u32, depth: u32) -> (String, Vec<String>) {
        let mut html = String::new();
        let mut labels = Vec::new();
        let blocks = 1 + rng.gen_range(0..4u32);
        for _ in 0..blocks {
            match rng.gen_range(0..if depth == 0 { 3 } else { 5 }) {
                0 => {
                    let l = format!("t{}", *next);
                    *next += 1;
                    html.push_str(&format!("<p>{l}</p>"));
                    labels.push(l);
                }
                1 => {
                    let l = format!("t{}", *next);
                    *next += 1;
                    html.push_str(&format!("<h2>{l}</h2>"));
                    labels.push(l);
                }
                2 => {
                    // A list of leaf items (no nested lists here — that's covered
                    // by the recursive case below, which the guard refuses to
                    // wholesale-replace, so its items are edited instead).
                    html.push_str("<ul>");
                    for _ in 0..1 + rng.gen_range(0..3u32) {
                        let l = format!("t{}", *next);
                        *next += 1;
                        html.push_str(&format!("<li><p>{l}</p></li>"));
                        labels.push(l);
                    }
                    html.push_str("</ul>");
                }
                3 => {
                    // A single-row table of leaf cells.
                    html.push_str("<table><tr>");
                    for _ in 0..1 + rng.gen_range(0..3u32) {
                        let l = format!("t{}", *next);
                        *next += 1;
                        html.push_str(&format!("<td><p>{l}</p></td>"));
                        labels.push(l);
                    }
                    html.push_str("</tr></table>");
                }
                _ => {
                    let (inner, inner_labels) = gen_doc(rng, next, depth - 1);
                    html.push_str(&format!("<blockquote>{inner}</blockquote>"));
                    labels.extend(inner_labels);
                }
            }
        }
        (html, labels)
    }

    /// Invariants over random nested docs: every uniquely-texted, non-wrapping
    /// unit is editable; the edit changes ONLY that unit's text (no other label is
    /// lost or altered); and re-applying the same anchor is a fixed point. Prints
    /// the seed on failure for deterministic repro (`DOCUSHARK_FUZZ_SEED`).
    #[test]
    fn generative_anchored_edits_never_lose_sibling_content() {
        use rand::SeedableRng;
        let seed: u64 = std::env::var("DOCUSHARK_FUZZ_SEED")
            .ok()
            .and_then(|s| s.parse().ok())
            .unwrap_or_else(|| rand::random());
        let mut rng = rand::rngs::StdRng::seed_from_u64(seed);

        for _ in 0..300 {
            let mut next = 0u32;
            let (doc, labels) = gen_doc(&mut rng, &mut next, 2);
            // Pick a label to edit that is unambiguous and not a wrapping unit.
            let frag_html = doc.clone();
            let target = labels.iter().find(|l| {
                // resolvable to exactly one unit, and editing it is allowed
                matches!(apply(&frag_html, l, None, &format!("{l}_X")), Ok(_))
            });
            let Some(label) = target else { continue };
            let out = apply(&doc, label, None, &format!("{label}_X"))
                .unwrap_or_else(|e| panic!("seed={seed} doc={doc:?} anchor={label:?}: {e}"));
            // The edited label is gone-as-standalone (now `{label}_X`), every OTHER
            // label survives verbatim, and the new text is present.
            assert!(out.contains(&format!("{label}_X")), "seed={seed}: edit not applied: {out}");
            for other in labels.iter().filter(|l| *l != label) {
                assert!(
                    out.contains(&format!(">{other}<")),
                    "seed={seed}: sibling label {other:?} lost editing {label:?}\n doc={doc}\n out={out}"
                );
            }
            // Fixed point: serialize→parse→serialize is stable.
            let twice = apply(&out, &format!("{label}_X"), None, &format!("{label}_X"))
                .unwrap_or_else(|e| panic!("seed={seed} refixed: {e}"));
            assert_eq!(out, twice, "seed={seed}: not a fixed point");
        }
    }

    /// No-collateral-damage invariant: after an anchored edit, every unit whose
    /// own text isn't the anchor serializes byte-identically to before. Here the
    /// whole surrounding document is asserted verbatim, which is the strongest
    /// form for a fixed fixture.
    #[test]
    fn edit_touches_only_the_matched_unit() {
        let before = "<h2>H</h2><ul><li><p>a</p></li><li><p>target</p></li></ul>\
                      <table><tr><td><p>c1</p></td><td><p>c2</p></td></tr></table><p>tail</p>";
        let out = apply(before, "target", None, "TARGET").unwrap();
        assert_eq!(
            out,
            "<h2>H</h2><ul><li><p>a</p></li><li><p>TARGET</p></li></ul>\
             <table><tr><td><p>c1</p></td><td><p>c2</p></td></tr></table><p>tail</p>"
        );
    }

    // ---- JP-432 Pillar C: durable-id addressing ----

    fn apply_by_id(current: &str, id: &str, new: &str) -> Result<String, String> {
        replace_block_in_html(current, TargetSpec::by_id(id), None, new, None)
    }

    #[test]
    fn resolves_by_id_and_replacement_inherits_the_id() {
        let out = apply_by_id(
            "<p id=\"blk-a\">one</p><p id=\"blk-b\">two</p>",
            "blk-b",
            "<p>changed</p>",
        )
        .unwrap();
        // Continuity: the id-less replacement inherits the replaced block's id.
        assert_eq!(out, "<p id=\"blk-a\">one</p><p id=\"blk-b\">changed</p>");
    }

    #[test]
    fn id_addresses_an_empty_text_block() {
        // ERR_ANCHOR_EMPTY applies only to the anchor path — an id reaches a
        // block whose text an anchor never could.
        let out =
            apply_by_id("<p id=\"blk-empty\"></p><p>x</p>", "blk-empty", "<p>filled</p>").unwrap();
        assert_eq!(out, "<p id=\"blk-empty\">filled</p><p>x</p>");
    }

    #[test]
    fn stale_id_fails_hard_even_with_a_valid_anchor() {
        let err = replace_block_in_html(
            "<p>real text</p>",
            TargetSpec::new(Some("blk-gone"), Some("real text")),
            None,
            "<p>x</p>",
            None,
        )
        .unwrap_err();
        assert!(err.starts_with("ERR_ID_NOT_FOUND"), "{err}");
    }

    #[test]
    fn duplicate_ids_are_ambiguous() {
        let err =
            apply_by_id("<p id=\"blk-d\">a</p><p id=\"blk-d\">b</p>", "blk-d", "<p>x</p>")
                .unwrap_err();
        assert!(err.starts_with("ERR_ID_AMBIGUOUS"), "{err}");
    }

    #[test]
    fn id_anchor_mismatch_is_refused() {
        let err = replace_block_in_html(
            "<p id=\"blk-a\">actual</p><p>other</p>",
            TargetSpec::new(Some("blk-a"), Some("other")),
            None,
            "<p>x</p>",
            None,
        )
        .unwrap_err();
        assert!(err.starts_with("ERR_ID_ANCHOR_MISMATCH"), "{err}");
    }

    #[test]
    fn id_with_agreeing_anchor_resolves() {
        let out = replace_block_in_html(
            "<p id=\"blk-a\">agree</p>",
            TargetSpec::new(Some("blk-a"), Some("agree")),
            None,
            "<p>done</p>",
            None,
        )
        .unwrap();
        assert_eq!(out, "<p id=\"blk-a\">done</p>");
    }

    #[test]
    fn explicit_replacement_id_wins_over_continuity() {
        let out = apply_by_id("<p id=\"blk-old\">x</p>", "blk-old", "<p id=\"blk-new\">y</p>")
            .unwrap();
        assert_eq!(out, "<p id=\"blk-new\">y</p>");
    }

    #[test]
    fn missing_both_anchor_and_id_is_refused() {
        let err = replace_block_in_html("<p>x</p>", TargetSpec::default(), None, "<p>y</p>", None)
            .unwrap_err();
        assert!(err.starts_with("ERR_TARGET_MISSING"), "{err}");
    }

    #[test]
    fn mint_fills_new_blocks_after_continuity() {
        let mut n = 0u32;
        let mut mint = move || {
            n += 1;
            format!("blk-mint-{n:02}")
        };
        // The id-less replacement's FIRST leaf inherits blk-b (continuity); the
        // second is filled by the injected mint.
        let out = replace_block_in_html(
            "<p id=\"blk-a\">keep</p><p id=\"blk-b\">gone</p>",
            TargetSpec::by_id("blk-b"),
            None,
            "<p>one</p><p>two</p>",
            Some(&mut mint),
        )
        .unwrap();
        assert_eq!(
            out,
            "<p id=\"blk-a\">keep</p><p id=\"blk-b\">one</p><p id=\"blk-mint-01\">two</p>"
        );
    }

    #[test]
    fn mint_remints_ids_stolen_from_other_live_blocks() {
        let mut n = 0u32;
        let mut mint = move || {
            n += 1;
            format!("blk-mint-{n:02}")
        };
        // The replacement re-declares blk-a — ANOTHER live block's id — so the
        // fill re-mints it instead of creating a duplicate.
        let out = replace_block_in_html(
            "<p id=\"blk-a\">keep</p><p id=\"blk-b\">gone</p>",
            TargetSpec::by_id("blk-b"),
            None,
            "<p id=\"blk-a\">stolen</p>",
            Some(&mut mint),
        )
        .unwrap();
        assert_eq!(out, "<p id=\"blk-a\">keep</p><p id=\"blk-mint-01\">stolen</p>");
    }

    #[test]
    fn pasted_back_own_block_keeps_its_id_under_mint() {
        // The replaced span's own ids are excluded from `taken`, so pasting back
        // an edited copy of the block (the get_prose round-trip) keeps its id —
        // and nothing needs minting at all.
        let mut mint = || -> String { panic!("nothing should be minted") };
        let out = replace_block_in_html(
            "<p id=\"blk-a\">keep</p><p id=\"blk-b\">old</p>",
            TargetSpec::by_id("blk-b"),
            None,
            "<p id=\"blk-b\">edited</p>",
            Some(&mut mint),
        )
        .unwrap();
        assert_eq!(out, "<p id=\"blk-a\">keep</p><p id=\"blk-b\">edited</p>");
    }

    #[test]
    fn insert_by_id_fills_inserted_blocks() {
        let mut n = 0u32;
        let mut mint = move || {
            n += 1;
            format!("blk-mint-{n:02}")
        };
        let out = insert_block_in_html(
            "<p id=\"blk-a\">first</p>",
            TargetSpec::by_id("blk-a"),
            InsertSide::After,
            "<p>added</p>",
            Some(&mut mint),
        )
        .unwrap();
        assert_eq!(out, "<p id=\"blk-a\">first</p><p id=\"blk-mint-01\">added</p>");
    }

    #[test]
    fn delete_and_move_resolve_by_id() {
        let out = delete_block_in_html(
            "<p id=\"blk-a\">a</p><p id=\"blk-b\">b</p>",
            TargetSpec::by_id("blk-a"),
            false,
        )
        .unwrap();
        assert_eq!(out, "<p id=\"blk-b\">b</p>");

        let out = move_block_in_html(
            "<p id=\"blk-a\">a</p><p id=\"blk-b\">b</p>",
            TargetSpec::by_id("blk-b"),
            TargetSpec::by_id("blk-a"),
            InsertSide::Before,
        )
        .unwrap();
        assert_eq!(out, "<p id=\"blk-b\">b</p><p id=\"blk-a\">a</p>");
    }

    #[test]
    fn id_targeted_move_survives_reintegration_with_foreign_seed_lineage() {
        // Structural-verb rule (JP-326): single-doc tests are blind to
        // integration-order bugs — seed via a FOREIGN client id + apply_update,
        // then assert the ENCODED update re-integrates identically.
        use yrs::updates::decoder::Decode;
        let seed = Doc::with_client_id(1);
        let sfrag = seed.get_or_insert_xml_fragment("prose:t");
        {
            let mut txn = seed.transact_mut();
            for node in &prose_parse::html_to_blocks(
                "<p id=\"blk-one\">alpha</p><p id=\"blk-two\">beta</p>",
            ) {
                build_prose_node(&sfrag, &mut txn, node);
            }
        }
        let seed_update =
            seed.transact().encode_state_as_update_v1(&yrs::StateVector::default());

        let doc = Doc::with_client_id(2);
        let frag = doc.get_or_insert_xml_fragment("prose:t");
        {
            let mut txn = doc.transact_mut();
            txn.apply_update(yrs::Update::decode_v1(&seed_update).unwrap()).unwrap();
        }
        {
            let mut txn = doc.transact_mut();
            move_block_in_fragment(
                &frag,
                &mut txn,
                TargetSpec::by_id("blk-two"),
                TargetSpec::by_id("blk-one"),
                InsertSide::Before,
            )
            .unwrap();
        }
        let expected = "<p id=\"blk-two\">beta</p><p id=\"blk-one\">alpha</p>";
        let update = {
            let txn = doc.transact();
            assert_eq!(prose_html::fragment_to_html(&frag, &txn), expected, "local order");
            txn.encode_state_as_update_v1(&yrs::StateVector::default())
        };
        let doc2 = Doc::new();
        let frag2 = doc2.get_or_insert_xml_fragment("prose:t");
        {
            let mut txn = doc2.transact_mut();
            txn.apply_update(yrs::Update::decode_v1(&update).unwrap()).unwrap();
        }
        let txn = doc2.transact();
        assert_eq!(prose_html::fragment_to_html(&frag2, &txn), expected, "re-integrated order");
    }
}

#[cfg(test)]
mod dsk67_written_ids {
    use super::*;

    #[test]
    fn a_replacement_reports_the_id_it_inherited_and_an_insert_the_ids_it_minted() {
        let page = r#"<p id="blk-1">one</p><ul><li><p id="blk-2">two</p></li></ul>"#;
        let mut n = 0;
        let mut mint = || {
            n += 1;
            format!("blk-new{n}")
        };
        let (_, ids) = replace_block_in_html_with_ids(page, TargetSpec::by_id("blk-1"), None, "<p>uno</p>", Some(&mut mint)).unwrap();
        assert_eq!(ids, vec![Some("blk-1".to_string())]);
        // Inserted beside a bullet, content is wrapped as a new item: its id is the content's.
        let (html, ids) = insert_block_in_html_with_ids(page, TargetSpec::by_id("blk-2"), InsertSide::After, "<p>three</p>", Some(&mut mint)).unwrap();
        let id = ids[0].clone().expect("a minted id");
        assert!(id.starts_with("blk-new"), "{id}");
        assert!(html.contains(&format!(r#"id="{id}""#)), "{html}");
    }
}
