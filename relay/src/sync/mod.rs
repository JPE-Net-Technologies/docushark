//! Authoritative server-side Yjs CRDT (Phase 20.4 / JP-34).
//!
//! Holds one `Y.Doc` per *active* document. The relay is the source of
//! truth: on `JOIN_DOC` it hydrates the doc from the JSON snapshot and
//! answers the joining client's `SyncStep1` with authoritative state;
//! inbound SYNC frames are applied to the Y.Doc and rebroadcast to peers.
//! This removes whole-document last-write-wins and is the foundation for
//! JP-36 (Y.Doc → JSON persistence) and MCP write tools.
//!
//! **Persistence (JP-36):** the server flattens each dirty Y.Doc back to its
//! JSON snapshot on an interval, on last-client eviction, and on graceful
//! shutdown (`ServerState::snapshot_*` + `DocHandle::flatten_into`). Durability
//! no longer depends on a client REST save.
//!
//! **Concurrency:** `yrs::Doc` carries its own internal transaction lock and
//! is `Send + Sync`, so handles are shared via `Arc` with no extra `Mutex`.
//! Every decode/apply/encode is a short, fully synchronous critical section —
//! a transaction is **never** held across an `.await`.

pub(crate) mod agent_prose;
mod binary;
mod decode_guard;
mod flatten;
mod hydration;
mod left_out;
mod places;
mod prose_block;
mod prose_html;
mod prose_ids;
mod prose_parse;
pub(crate) mod prose_schema;
mod prose_table;
mod prose_validate;
mod protocol;
mod settings;
#[cfg(test)]
mod lifecycle_tests;
#[cfg(test)]
mod prose_fixture_tests;
#[cfg(test)]
mod roundtrip_tests;
#[cfg(test)]
mod restore_contract_tests;

/// Apply an anchored, block-level prose edit to a page's HTML off the live path
/// (the MCP cold path for a non-resident document). See [`prose_block`].
pub use prose_block::replace_block_in_html;
pub use prose_block::{
    delete_block_in_html, insert_block_in_html, insert_block_in_html_with_ids, move_block_in_html,
    moved_unit_html, normalize_section_body, repair_list_item_heads, replace_block_in_html_with_ids,
    InsertSide, TargetSpec,
};
pub use prose_ids::{collect_block_ids, collect_citations, fill_block_ids, fill_block_ids_reusing};
pub use prose_table::{
    edit_table_in_html, edit_table_in_html_lazy, table_grid_in_html, GridView, Side as TableSide, TableEditOutcome,
    TableOp, TableSel,
};

pub use prose_validate::ProseFix;

/// Validate + normalize prose HTML for the MCP write gate (JP-328): parse to
/// blocks, run the structural sanitizer, and return the scoped diff of fixes
/// (empty when clean). The build/seed paths sanitize independently, so this is
/// purely to surface "here's what was malformed and how it was healed" back to
/// the MCP author.
///
/// JP-514: also reports what the HTML parse itself could not represent
/// (unwrapped or removed elements, atom text), which the structural sanitizer
/// cannot see because it only ever receives the parsed nodes.
///
/// DSK-67: each fix also names its top-level block's durable id where `html`
/// carries one; [`validate_prose_write`] reads the ids from the HTML a write
/// stores.
pub fn validate_prose_html(html: &str) -> Vec<ProseFix> {
    validate_prose_write(html, html)
}

/// Prose HTML as a document holds it once the editor's rules have read it:
/// parsed, sanitized and written out again, as every live write and every
/// hydration of a stored page does. The parse decodes character references
/// (`&#58;` reads as `:`), so a string can say more here than it did as given.
pub fn stored_html(html: &str) -> String {
    let (blocks, _fixes) = prose_validate::sanitize_blocks(prose_parse::html_to_blocks(html));
    prose_ids::blocks_to_html(&blocks)
}

/// The `blob://` that starts a blob reference (`crate::api::collect_blob_uris_in_str`
/// reads one as this and 64 lowercase hex digits).
const BLOB_URI_PREFIX: &[u8; 7] = b"blob://";

/// For each byte, the places of a blob reference it can stand in, as bits:
/// bit k for the reference's k-th character (`blob://`, then 64 hex digits).
const BLOB_URI_NEXT: [u128; 256] = {
    let mut table = [0u128; 256];
    let mut c = 0;
    while c < 256 {
        let mut k = 0;
        while k < BLOB_URI_PREFIX.len() {
            if BLOB_URI_PREFIX[k] as usize == c {
                table[c] |= 1 << k;
            }
            k += 1;
        }
        let b = c as u8;
        if b.is_ascii_digit() || (b >= b'a' && b <= b'f') {
            table[c] |= ((1u128 << 64) - 1) << BLOB_URI_PREFIX.len();
        }
        c += 1;
    }
    table
};

/// Whether [`stored_html`] could find a blob reference in `html` that the
/// string, read as written, doesn't show. A `false` is certain; a `true` only
/// means a parse is needed to know.
///
/// The parse changes characters in two ways. It decodes character references,
/// and it leaves out markup, so text on both sides of it can meet: a tag, a
/// comment, the content of a `<script>`, a block it moves aside. Text keeps its
/// order, and every stretch it leaves out starts at a `<` and ends at a `>`.
/// So a reference the string doesn't show either has a character written as a
/// character reference ([`blob_uri_reference_chars`]), or breaks at a `<` and
/// goes on right after a later `>`. One pass looks for both, taking any stretch
/// from a `<` to a later `>` as one the parse may leave out.
pub fn may_hide_blob_uri(html: &str) -> bool {
    let done = 1u128 << (BLOB_URI_PREFIX.len() + 64);
    let bytes = html.as_bytes();
    // Bit k: the reference's first k characters are read and the next byte
    // may be its k-th. `shown`: read as written; `hidden`: read through a
    // character reference or a stretch the parse may leave out; `broken`: read
    // up to a `<`, to go on after any later `>`. Bit 0 of `shown` is always
    // set: a reference may start at any byte.
    let (mut shown, mut hidden, mut broken) = (1u128, 0u128, 0u128);
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'&' {
            if let Some((chars, len, end)) = blob_uri_reference_chars(bytes, i) {
                for &c in &chars[..len] {
                    hidden = ((shown | hidden) & BLOB_URI_NEXT[c as usize]) << 1;
                    shown = 1;
                    if hidden & done != 0 {
                        return true;
                    }
                }
                i = end;
                continue;
            }
        }
        let c = bytes[i];
        // A reference read in full before the `<` is one the string shows.
        if c == b'<' {
            broken |= (shown | hidden) & !1 & !done;
        }
        let resumed = if c == b'>' { broken } else { 0 };
        hidden = ((hidden & BLOB_URI_NEXT[c as usize]) << 1) | resumed;
        shown = ((shown & BLOB_URI_NEXT[c as usize]) << 1) | 1;
        if hidden & done != 0 {
            return true;
        }
        i += 1;
    }
    false
}

/// The characters a character reference at `bytes[at]` (an `&`) reads as,
/// their count and where the reference ends, for the references that can
/// read as part of a blob reference; `None` for anything else, which reads as
/// characters that aren't (`&amp;`, `&nbsp;`, …) or as itself.
///
/// A numeric reference reads as one character, as the parse reads it, `;` or
/// not. Of the named references, three read as a character a blob reference is
/// made of: `&colon;` (`:`), `&sol;` (`/`) and `&fjlig;` (`fj`, whose `f` is a
/// hex digit). They are matched without their `;` too.
fn blob_uri_reference_chars(bytes: &[u8], at: usize) -> Option<([u8; 2], usize, usize)> {
    let rest = &bytes[at + 1..];
    if let Some(after_hash) = rest.strip_prefix(b"#") {
        let (radix, digits) = match after_hash.first() {
            Some(b'x' | b'X') => (16, &after_hash[1..]),
            _ => (10, after_hash),
        };
        let n = digits.iter().take_while(|d| char::from(**d).is_digit(radix)).count();
        if n == 0 {
            return None;
        }
        let value = digits[..n].iter().fold(0u32, |v, d| {
            let digit = char::from(*d).to_digit(radix).unwrap_or(0);
            v.saturating_mul(radix).saturating_add(digit).min(0x11_0000)
        });
        let mut end = at + 1 + (rest.len() - digits.len()) + n;
        if bytes.get(end) == Some(&b';') {
            end += 1;
        }
        // NUL and anything past ASCII read as characters no reference holds.
        let c = if (1..0x80).contains(&value) { value as u8 } else { 0xFF };
        return Some(([c, 0], 1, end));
    }
    for (name, chars) in [(&b"colon"[..], &b":"[..]), (b"sol", b"/"), (b"fjlig", b"fj")] {
        if rest.starts_with(name) {
            let mut end = at + 1 + name.len();
            if bytes.get(end) == Some(&b';') {
                end += 1;
            }
            let mut out = [0u8; 2];
            out[..chars.len()].copy_from_slice(chars);
            return Some((out, chars.len(), end));
        }
    }
    None
}

/// [`validate_prose_html`] for a write that stores `written`: the HTML as given
/// with block ids filled (DSK-67). The fixes come from `html`, since the fill
/// parses and re-serializes, and what the parse dropped is gone from `written`;
/// each fix then names the durable id its top-level block carries in
/// `written`, so the writer can address that block next. The fill keeps the
/// parsed top-level blocks in order, so the two line up by index.
pub fn validate_prose_write(html: &str, written: &str) -> Vec<ProseFix> {
    let (blocks, losses) = prose_parse::html_to_blocks_with_losses(html);
    let (_blocks, fixes) = prose_validate::sanitize_blocks(blocks);
    let mut all = prose_validate::loss_fixes(&losses);
    all.extend(fixes);
    if all.is_empty() {
        return all;
    }
    let stored = prose_parse::html_to_blocks(written);
    for fix in &mut all {
        let index = fix.path.split('/').next().and_then(|i| i.parse::<usize>().ok());
        fix.block_id = index.and_then(|i| stored.get(i)).and_then(|block| {
            block
                .attrs
                .iter()
                .find(|(k, v)| k == "id" && !v.is_empty())
                .map(|(_, v)| v.clone())
        });
    }
    all
}

/// Name each fix's block by the id an anchored write gave it (DSK-67). The
/// fixes come from validating the written fragment as given (its top-level
/// blocks, by index); `ids` are the ids the write left on the blocks it wrote,
/// one per block. The write sanitizes the fragment, which can merge or split
/// blocks; when the counts differ the indexes no longer line up, so no fix is
/// named rather than a wrong one.
pub fn name_fix_blocks(fixes: &mut [ProseFix], fragment_html: &str, ids: &[Option<String>]) {
    if fixes.is_empty() || prose_parse::html_to_blocks(fragment_html).len() != ids.len() {
        return;
    }
    for fix in fixes.iter_mut() {
        let index = fix.path.split('/').next().and_then(|i| i.parse::<usize>().ok());
        fix.block_id = index.and_then(|i| ids.get(i).cloned().flatten());
    }
}

/// Error code for a whole-page prose write refused because the page changed
/// after the caller read it (JP-513). Errors are strings in this layer; the
/// tool layer matches this prefix to decide whether to re-read and retry.
pub const ERR_STALE_WRITE: &str = "ERR_STALE_WRITE";

/// A prose page's content revision (JP-513): `rev-` plus the first 8 bytes of
/// the SHA-256 of the page HTML, in hex. Computed over exactly the HTML the MCP
/// reads return, so a read and a later write precondition compare like for
/// like. Equal content gives an equal revision; any change gives a new one.
pub fn prose_revision(html: &str) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(html.as_bytes());
    format!("rev-{}", hex::encode(&digest[..8]))
}

/// The refusal for a write whose revision precondition no longer holds. It
/// deliberately does not name the current revision: the caller must re-read
/// the page and apply its change to what is there now, not resend the same
/// content under a fresher revision.
pub fn stale_write_error(expected: &str) -> String {
    format!(
        "{ERR_STALE_WRITE}: the page changed after revision {expected} was read, so nothing was \
         written. Re-read it (get_prose, get_outline or get_table) and apply your change to the \
         current content."
    )
}

/// True when `err` is a [`stale_write_error`].
pub fn is_stale_write(err: &str) -> bool {
    err.starts_with(ERR_STALE_WRITE)
}

/// A precondition for a whole-page prose write (JP-513).
pub struct RevisionCheck<'a> {
    /// The revision the caller's change was based on.
    pub expected: &'a str,
    /// What the reads return for this page while its live fragment is empty
    /// (the JSON projection), so an empty page still has a comparable revision.
    pub empty_fallback: &'a str,
}

pub use flatten::says_the_same;
pub use hydration::{shape_ids_in_json, total_shape_count};
pub use protocol::{SyncError, SyncOutcome};

use left_out::Stored;
use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{
    Arc, Mutex, MutexGuard, PoisonError, RwLock, RwLockReadGuard, RwLockWriteGuard, TryLockError,
};
use std::time::{Duration, Instant};

use serde_json::Value;
use yrs::types::Attrs;
use yrs::types::ToJson;
use yrs::{
    Any, Array, Doc, Map, ReadTxn, Text, Transact, TransactionMut, Xml, XmlElementPrelim,
    XmlFragment, XmlFragmentRef, XmlTextPrelim,
};

use crate::server::protocol::{DocId, WorkspaceId};

/// Count shapes across **all** of a `Y.Doc`'s per-page `shapes:<id>` maps
/// (JP-340), summing each. Mirrors [`doc_prose_count`]'s `prose:*` root scan:
/// `root_refs` gives the names (a binary-hydrated doc hasn't branded its root
/// kinds, but the names are always present), and each is read back through the
/// typed getter. Directly comparable with the JSON-side `total_shape_count`.
///
/// An OLD single-`shapes`-root sidecar (pre-JP-340) has no `shapes:<id>` roots,
/// so it counts 0 here — which, against a JSON snapshot with shapes, trips the
/// poison arm and rebuilds from JSON (discarding the stale-layout sidecar). Both
/// count sides must move to all-pages together (poison symmetry).
fn doc_shape_count(doc: &Doc) -> usize {
    let names: Vec<String> = {
        let txn = doc.transact();
        txn.root_refs()
            .map(|(name, _)| name)
            .filter(|name| name.starts_with("shapes:"))
            .map(String::from)
            .collect()
    };
    names
        .iter()
        .map(|name| doc.get_or_insert_map(name.as_str()).len(&doc.transact()) as usize)
        .sum()
}

/// The id of every shape in the live `Y.Doc`, across all pages (DSK-306), as
/// [`doc_shape_count`] counts them.
fn doc_shape_ids(doc: &Doc) -> HashSet<String> {
    let names: Vec<String> = {
        let txn = doc.transact();
        txn.root_refs()
            .map(|(name, _)| name)
            .filter(|name| name.starts_with("shapes:"))
            .map(String::from)
            .collect()
    };
    let mut ids = HashSet::new();
    for name in &names {
        // The handle before the txn: `get_or_insert_*` inside one deadlocks.
        let map = doc.get_or_insert_map(name.as_str());
        let txn = doc.transact();
        ids.reserve(map.len(&txn) as usize);
        ids.extend(map.keys(&txn).map(str::to_string));
    }
    ids
}

/// True when a snapshot would drop a resident doc from N>0 shapes to 0 — the
/// signature of a tombstone poisoning (and, indistinguishably at the relay, a
/// genuine select-all+delete). JP-180 backs the prior state up into the
/// recovery store before persisting either way, so the zeroing is never
/// permanent and a real delete-all still goes through.
pub fn suspicious_zeroing(prior: usize, current: usize) -> bool {
    prior > 0 && current == 0
}

/// DSK-306: how long after a shape is first seen emptying the page of it
/// still counts as the drawing being undone rather than a loss.
pub const FRESH_SHAPE_WINDOW: Duration = Duration::from_secs(10 * 60);

/// Count the `prose:<pageId>` roots that currently hold content (JP-189). Prose
/// pages bind to Tiptap's `Collaboration` extension as `Y.XmlFragment`s named
/// `prose:<pageId>`. A page is "non-empty" when its fragment has ≥1 child node —
/// Tiptap never leaves a page truly empty (it keeps an empty paragraph), so a
/// `prose:*` root at 0 length is an abnormal zeroing, not a user edit.
///
/// `root_refs` is used only for the **names**: a doc hydrated from a binary
/// update (`doc_from_update`) — or the live relay doc, whose prose roots only
/// ever arrive via applied client updates — hasn't *branded* its root type
/// kinds, so the `Out` value isn't reliably `YXmlFragment`. The name is always
/// present, though; we read each prose root through the typed getter, which
/// brands + exposes its length.
fn doc_prose_count(doc: &Doc) -> usize {
    let names: Vec<String> = {
        let txn = doc.transact();
        txn.root_refs()
            .map(|(name, _)| name)
            .filter(|name| name.starts_with("prose:"))
            .map(String::from)
            .collect()
    };
    names
        .iter()
        .filter(|name| doc.get_or_insert_xml_fragment(name.as_str()).len(&doc.transact()) > 0)
        .count()
}

/// A binary sidecar of a document body, hydrated as the relay hydrates one and
/// tagged with `server_version` (DSK-307): what the empty-page guard keeps of a
/// document only ever saved as JSON, which has no sidecar to copy.
pub fn sidecar_from_body(body: &Value, server_version: u64) -> Vec<u8> {
    let Hydrated { doc, .. } = DocHandle::hydrate_doc(body, None, false);
    binary::encode_snapshot(server_version, &doc)
}

/// Whether a binary sidecar holds what the document's stored body does
/// (DSK-307), or `None` when it doesn't read back as a document at all. It
/// doesn't when it's behind the body, a JSON write it never saw (the version
/// tag hydration checks, JP-468), or lacks a shape the body lists, as a
/// poisoned sidecar the hydrate rejected does. One with changes missing may show
/// less than the body. A copy of such a sidecar is no version of the body, so the
/// empty-page guard keeps the body as well.
pub fn sidecar_holds_body(bytes: &[u8], body: &Value) -> Option<bool> {
    let (_, update) = binary::decode_header(bytes)?;
    let (doc, missing) = binary::live_doc_from_update(update).ok()?;
    if missing || sidecar_behind_body(bytes, body) {
        return Some(false);
    }
    let ids = doc_shape_ids(&doc);
    Some(hydration::shape_ids_in_json(body).iter().all(|id| ids.contains(id)))
}

/// Whether a sidecar is behind its document's stored body (DSK-307): tagged
/// with an older version than the body's, so a JSON write landed that it
/// never saw, the check hydration makes (JP-468). One whose header doesn't
/// read isn't behind; it isn't a sidecar at all.
pub fn sidecar_behind_body(bytes: &[u8], body: &Value) -> bool {
    let Some((bin_version, _)) = binary::decode_header(bytes) else {
        return false;
    };
    body.get("serverVersion")
        .and_then(Value::as_u64)
        .is_some_and(|version| bin_version < version)
}

/// Whether two sidecars hold the same document, whatever version each is
/// tagged with (DSK-313). They're compared by what makes up a CRDT's state,
/// the changes it has seen and the deletions among them, because their bytes
/// hardly ever match: a map value, which every shape is, is written in its
/// hash map's order, and that's a new one each time the document is loaded. A
/// sidecar that doesn't read back matches only its own bytes, and so does one with
/// changes missing: what it has seen says nothing of what comes after those.
pub fn same_document(a: &[u8], b: &[u8]) -> bool {
    a == b || matches!((binary::state_of(a), binary::state_of(b)), (Some(a), Some(b)) if a == b)
}

/// Non-empty `prose:*` page count of a document body, hydrated as the relay
/// hydrates one (DSK-311): the writing pages a restore puts in place. A
/// restore's own snapshot measures against this, not the live handle after its
/// overlay, which a client's wipe landing meanwhile would lower with it.
pub fn prose_count_in_body(body: &Value) -> usize {
    let Hydrated { doc, .. } = DocHandle::hydrate_doc(body, None, false);
    doc_prose_count(&doc)
}

/// Non-empty `prose:*` page count of a binary `Y.Doc` sidecar (JP-189), or
/// `None` if the blob can't be decoded. Used to read the *prior* persisted prose
/// state: the previous sidecar is the comparison baseline where there is one
/// (a document only ever saved as JSON is measured from its body, DSK-307).
pub fn prose_count_in_binary(bytes: &[u8]) -> Option<usize> {
    let (_version, update) = binary::decode_header(bytes)?;
    let doc = binary::doc_from_update(update).ok()?;
    Some(doc_prose_count(&doc))
}

/// True when a snapshot would empty **≥2** prose pages at once (JP-189). A user
/// can only clear the one prose editor they're focused on, so multiple pages
/// going non-empty → empty in a single snapshot is structurally impossible from
/// a real edit — unambiguous poison. (Unlike shapes, where a select-all+delete
/// legitimately zeroes everything, so JP-180 can only back-up-and-still-persist;
/// here the signal is high enough to alarm on confidently.) A single page
/// emptying is left alone to avoid false positives on a genuine page clear/delete.
pub fn suspicious_prose_zeroing(prior: usize, current: usize) -> bool {
    prior.saturating_sub(current) >= 2
}

/// True when an automatic recovery-point capture is due (JP-185): the doc has
/// no point yet, or the newest one is at least `interval_secs` old. Pure so the
/// snapshot path's gating is testable without IO. `interval_secs == 0` means
/// periodic capture is disabled.
pub fn version_point_due(newest_created_at_ms: Option<u64>, now_ms: u64, interval_secs: u64) -> bool {
    if interval_secs == 0 {
        return false;
    }
    match newest_created_at_ms {
        None => true,
        Some(newest) => now_ms.saturating_sub(newest) >= interval_secs.saturating_mul(1000),
    }
}

/// The authoritative Y.Doc for a single active document, plus the sync
/// operations over it.
/// Where a block of shapes goes in a page's z-order, which runs back to front
/// (DSK-69).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OrderPlace {
    /// Behind everything: the start of the order.
    Back,
    /// In front of everything: the end of the order.
    Front,
    /// Just behind this shape.
    Below(String),
    /// Just in front of this shape.
    Above(String),
}

/// The index in `rest` (the order without the moved shapes) where the block
/// goes. An anchor that isn't there puts the block in front.
fn place_index(rest: &[Option<&str>], place: &OrderPlace) -> usize {
    let anchor = |a: &str| rest.iter().position(|e| *e == Some(a));
    match place {
        OrderPlace::Back => 0,
        OrderPlace::Front => rest.len(),
        OrderPlace::Below(a) => anchor(a).unwrap_or(rest.len()),
        OrderPlace::Above(a) => anchor(a).map_or(rest.len(), |i| i + 1),
    }
}

/// `order` with `ids` moved together to `place`, keeping their relative order:
/// the same result [`DocHandle::move_in_shape_order`] gives a live document,
/// for one stored as JSON. Ids not in `order` are ignored.
pub fn restacked(order: &[String], ids: &[String], place: &OrderPlace) -> Vec<String> {
    let moving: std::collections::HashSet<&str> = ids.iter().map(String::as_str).collect();
    let block: Vec<String> = order.iter().filter(|s| moving.contains(s.as_str())).cloned().collect();
    let rest: Vec<String> = order.iter().filter(|s| !moving.contains(s.as_str())).cloned().collect();
    let refs: Vec<Option<&str>> = rest.iter().map(|s| Some(s.as_str())).collect();
    let at = place_index(&refs, place);
    let mut out = rest.clone();
    out.splice(at..at, block);
    out
}

/// A document's CRDT as hydrated ([`DocHandle::hydrate_doc`]).
struct Hydrated {
    doc: Doc,
    /// It isn't what's stored any more: to be stored again.
    healed: bool,
    /// The stored body is newer than the sidecar: to be laid over it.
    stale: bool,
    /// The sidecar has changes that `doc` goes without.
    left_out: bool,
}

pub struct DocHandle {
    doc: Doc,
    /// Where everything in it is, to check updates against.
    places: Mutex<places::Places>,
    /// The page this doc was hydrated from (`activePageId`). Since JP-340 the
    /// flatten writes ALL pages' surfaces, so this is no longer "the page we
    /// write"; it's the divergence sentinel — `snapshot_doc` only persists when
    /// the stored `activePageId` still equals this, and `flatten_into` bails if
    /// it's gone from the JSON body. `None` when the snapshot had no active page
    /// — such a doc is never persisted.
    page_id: Option<String>,
    /// Set when an inbound update mutates the Y.Doc; cleared when the snapshot
    /// sweeper persists it. Gates the relay's JSON snapshots so unchanged docs
    /// aren't rewritten.
    dirty: AtomicBool,
    /// DSK-306: when each shape id was first seen in this live document
    /// (`None`: older, there when it was loaded or put back by a restore).
    /// A shape only ever saved as JSON is never in it.
    shapes_first_seen: Mutex<HashMap<String, Option<Instant>>>,
    /// Held for the whole of a snapshot, from taking the dirty flag to the
    /// last write (DSK-311): snapshots of one document never overlap. A sweep
    /// that had taken the flag but not yet written its sidecar left a
    /// restore's flush with nothing to write, and the restore kept an older
    /// sidecar as its "before-restore" version, losing an edit.
    snapshotting: Mutex<()>,
    /// The stored sidecar has changes that this document was loaded without
    /// ([`binary::live_doc_from_update`]). The first snapshot replaces it, and keeps
    /// it as a version before that.
    loaded_without_some: AtomicBool,
    /// The sweeper's backoff while this document's snapshot keeps panicking.
    /// Kept here, it goes with the handle when the document is evicted.
    snapshot_backoff: SweepBackoff,
}

/// How the sweeper backs off work that keeps panicking: a document's
/// snapshot, or one of its passes. After each failure in a row the work is
/// left for twice as many sweeps, up to a cap, and a try that goes through
/// clears that: for a snapshot, one that stores the document, whichever
/// flush ran it.
#[derive(Default)]
pub struct SweepBackoff {
    /// The failures in a row (the high half) and the sweeps the work is
    /// still left for (the low half), in one word: each change is one atomic
    /// step. A flush clearing it from another task, between a sweep's read
    /// and its write, would otherwise be lost, and the document left for up
    /// to the cap after a save.
    state: AtomicU64,
}

impl SweepBackoff {
    /// Whether this sweep is to leave the work alone. Each sweep that does
    /// counts down.
    pub fn skip(&self) -> bool {
        self.change(|state| ((state as u32) > 0).then(|| state - 1))
    }

    /// A try that panicked. Returns the failures in a row, and the sweeps the
    /// work is now left for: one after the first, twice as many after each
    /// next one, up to `cap`.
    pub fn failed(&self, cap: u32) -> (u32, u32) {
        let mut now = (0, 0);
        self.change(|state| {
            let failures = ((state >> 32) as u32).saturating_add(1);
            let skips = 1u32.checked_shl(failures - 1).unwrap_or(u32::MAX).min(cap.max(1));
            now = (failures, skips);
            Some((u64::from(failures) << 32) | u64::from(skips))
        });
        now
    }

    /// A try that went through (for a snapshot, one that stored the
    /// document, whichever flush ran it). Returns the failures in a row it
    /// ends.
    pub fn succeeded(&self) -> u32 {
        (self.state.swap(0, Ordering::Relaxed) >> 32) as u32
    }

    /// Change the state in one atomic step: `step` gives the new state, or
    /// `None` to leave it as it is. Whether it changed it. This is what
    /// `fetch_update` does, which newer toolchains deprecate for `try_update`
    /// (Rust 1.95), newer than the crate's minimum.
    fn change(&self, mut step: impl FnMut(u64) -> Option<u64>) -> bool {
        let mut state = self.state.load(Ordering::Relaxed);
        while let Some(next) = step(state) {
            match self.state.compare_exchange_weak(state, next, Ordering::Relaxed, Ordering::Relaxed) {
                Ok(_) => return true,
                Err(now) => state = now,
            }
        }
        false
    }
}

impl DocHandle {
    /// Build a handle by hydrating a fresh `Doc`. Prefers the binary sidecar
    /// (`ydoc_bin`, JP-108) — which preserves CRDT identity + prose across
    /// evict/rehydrate — and falls back to JSON hydration (JP-34) only when the
    /// binary is absent, undecodable, or poison-rejected.
    ///
    /// JP-468: a *version-stale* binary is no longer discarded. Discarding it
    /// meant a JSON rebuild whose deterministic prose seed re-minted the same
    /// `(client id, clock)` range with EVOLVED content — a CRDT identity
    /// collision that permanently forked every client room holding the earlier
    /// lineage (mid-word splices in the flatten, doubled blocks, duplicate
    /// block ids). Instead the stale binary stays the lineage base and the
    /// newer JSON is reconciled onto it as ordinary CRDT edits
    /// ([`Self::overlay_json`]) — the same rule the `/ydoc` endpoint
    /// already states for reads: JSON hydration mints fresh client ids the
    /// relay won't reproduce.
    ///
    /// The overlay runs HERE, before the handle is returned (and therefore
    /// before `DocRegistry::ensure` publishes it): a joiner that grabbed the
    /// handle mid-overlay would sync pre-overlay state and never receive the
    /// discarded frames.
    fn hydrate(doc_json: &Value, ydoc_bin: Option<&[u8]>, poison_guard: bool) -> Self {
        let page_id = doc_json
            .get("activePageId")
            .and_then(Value::as_str)
            .map(str::to_string);
        let Hydrated { doc, healed, stale: stale_overlay, left_out } = Self::hydrate_doc(doc_json, ydoc_bin, poison_guard);
        let handle = Self {
            doc,
            places: Mutex::default(),
            page_id,
            // Self-heal (JP-180): when the sanity check rejected a poisoned
            // binary sidecar and rebuilt from JSON, mark the handle dirty so the
            // next snapshot sweep overwrites the bad sidecar with the
            // JSON-correct state. A stale-binary hydrate (JP-468) is dirty
            // unconditionally: even a zero-diff overlay must trigger one sweep
            // so the sidecar is re-stamped with the bumped serverVersion —
            // otherwise every future hydrate re-runs the overlay forever.
            dirty: AtomicBool::new(healed || stale_overlay),
            shapes_first_seen: Mutex::new(HashMap::new()),
            snapshotting: Mutex::new(()),
            loaded_without_some: AtomicBool::new(left_out),
            snapshot_backoff: SweepBackoff::default(),
        };
        if stale_overlay {
            let sidecar = ydoc_bin.and_then(binary::decode_header).filter(|_| left_out);
            handle.overlay_since(doc_json, &sidecar.map(|(_, update)| Stored::read(update)).unwrap_or_default());
            // Heal AFTER the overlay: a JSON body persisted doubled (the
            // JP-338 signature) would re-double a clean binary through the
            // trim diff; healing last leaves a single body either way.
            heal_doubled_prose_in(&handle.doc);
        }
        // DSK-306: what the document held when it was loaded counts as older.
        handle.note_live_shapes_older();
        handle
    }

    /// Choose the hydration source.
    ///
    /// A decodable binary is ALWAYS the lineage base (JP-468). When it's
    /// version-stale — `persist_snapshot` preserves `serverVersion` while
    /// MCP/REST writes bump it, so a binary tagged older means an out-of-band
    /// JSON write landed after the last flush — `stale` is true and
    /// [`Self::hydrate`] reconciles the newer JSON on top. A tie or newer
    /// binary keeps today's binary-wins semantics untouched (the crash window
    /// where the sidecar wrote but the JSON flatten didn't must not regress
    /// prose to the older JSON).
    ///
    /// Poison sanity check (JP-180): a *current* binary is rejected when it
    /// decodes to 0 shapes while the JSON snapshot still holds N>0 — the
    /// signature of a tombstone-zeroed sidecar. We log loud, rebuild from JSON
    /// instead of silently serving empty, and flag `healed` so the caller
    /// rewrites the bad binary. A legitimate delete-all leaves *both* at 0, so
    /// this never fires on real empties. A stale one isn't asked: an agent may
    /// have drawn the first shapes in the closed document, and the newer JSON
    /// brings them, whichever it was.
    fn hydrate_doc(doc_json: &Value, ydoc_bin: Option<&[u8]>, poison_guard: bool) -> Hydrated {
        let mut poison_healed = false;
        let mut left_out = false;
        if let Some(bytes) = ydoc_bin {
            if let Some((bin_version, update)) = binary::decode_header(bytes) {
                let json_version = doc_json.get("serverVersion").and_then(Value::as_u64);
                let stale = json_version.is_some_and(|jv| bin_version < jv);
                {
                    match binary::live_doc_from_update(update) {
                        Ok((doc, missing)) => {
                            let mut body = Cow::Borrowed(doc_json);
                            if missing {
                                log::error!("binary Y.Doc hydrated without changes that build on others it lacks");
                                left_out = true;
                                body = Cow::Owned(left_out::body_without(doc_json, update, &doc));
                            }
                            let json_shapes = hydration::total_shape_count(&body);
                            if poison_guard && !stale && doc_shape_count(&doc) == 0 && json_shapes > 0 {
                                log::error!(
                                    "poisoned binary Y.Doc sidecar (0 shapes, JSON snapshot has {json_shapes}); \
                                     rebuilding from JSON and rewriting the sidecar"
                                );
                                poison_healed = true;
                                // fall through to the JSON rebuild below
                            } else {
                                // Prose backstop (JP-284): the binary sidecar is
                                // authoritative for the prose it carries, but if a
                                // page's fragment is empty while `richTextPages`
                                // has prose (an inconsistent sidecar — there's a
                                // shape poison guard above but no prose one), fill
                                // it so the relay is the guaranteed sole seeder and
                                // the client never has to. Idempotent: never
                                // re-seeds a populated fragment.
                                hydration::json_prose_to_ydoc(&body, &doc);
                                // JP-89: same backstop for the reference library —
                                // an older sidecar with no `references` map gets it
                                // backfilled from JSON (idempotent; never wipes a
                                // populated map).
                                hydration::json_references_to_ydoc(&body, &doc);
                                // Phase 3c: same backstop for the field library.
                                hydration::json_fields_to_ydoc(&body, &doc);
                                // DSK-246: and for the document settings.
                                settings::json_settings_to_ydoc(&body, &doc);
                                // DSK-14: and the agent's prose stamps.
                                agent_prose::json_agent_prose_to_ydoc(&body, &doc);
                                // JP-339: same backstop for the prose page list
                                // (an older sidecar with no `prosePages` map gets
                                // it backfilled from `richTextPages`; idempotent).
                                hydration::json_prose_pages_to_ydoc(&body, &doc);
                                // JP-339: same backstop for the canvas page list
                                // (an older sidecar with no `canvasPages` map gets
                                // it backfilled from `pages`; idempotent).
                                hydration::json_canvas_pages_to_ydoc(&body, &doc);
                                // JP-338 self-heal: collapse any prose fragment
                                // that hydrated as an exact `body+body` double
                                // (write-vs-hydrate lineage merge); dirty so the
                                // next snapshot rewrites the repaired state.
                                // (When `stale`, [`Self::hydrate`] heals AGAIN
                                // after the JSON overlay — a doubled JSON body
                                // would re-double through the trim diff.)
                                let healed = heal_doubled_prose_in(&doc);
                                if stale {
                                    let shapes = doc_shape_count(&doc);
                                    // First shapes, or a poisoned sidecar: they look the same.
                                    let first = shapes == 0 && json_shapes > 0;
                                    log::log!(
                                        if first { log::Level::Warn } else { log::Level::Info },
                                        "binary sidecar is version-stale (bin {bin_version} < json {}, \
                                         {shapes} shapes and {json_shapes}); \
                                         keeping it as the lineage base and overlaying the newer JSON \
                                         as CRDT edits (JP-468)",
                                        json_version.unwrap_or(0)
                                    );
                                }
                                return Hydrated { doc, healed, stale, left_out };
                            }
                        }
                        // The content is there, and its editing history isn't.
                        Err(e) => log::error!("binary Y.Doc hydrate failed ({e}); falling back to JSON"),
                    }
                }
            }
        }
        let doc = Doc::new();
        hydration::json_to_ydoc(doc_json, &doc);
        // JP-239 follow-up: the binary sidecar (above) carries prose with CRDT
        // identity; the JSON rebuild doesn't, so seed the live prose fragments
        // from `richTextPages` here. Without this, cold-authored prose (MCP, never
        // opened in an editor) hydrates empty and a joining editor renders blank.
        hydration::json_prose_to_ydoc(doc_json, &doc);
        // JP-89: seed the reference library into the authoritative Y.Doc so MCP +
        // editor ref edits converge per item instead of whole-field clobbering.
        hydration::json_references_to_ydoc(doc_json, &doc);
        // Phase 3c: same for the field library.
        hydration::json_fields_to_ydoc(doc_json, &doc);
        // DSK-246: and the document settings, every key.
        settings::json_settings_to_ydoc(doc_json, &doc);
        // DSK-14: and which prose blocks an agent wrote, and when.
        agent_prose::json_agent_prose_to_ydoc(doc_json, &doc);
        // JP-339: seed the prose page LIST (tab metadata) so MCP/editor tab edits
        // converge per item and surface live — removing the reload that triggered
        // the JP-338 dup. Metadata only; content stays in the `prose:<id>` seed.
        hydration::json_prose_pages_to_ydoc(doc_json, &doc);
        // JP-339: seed the canvas page LIST (tab metadata) so MCP/editor tab edits
        // converge per item and surface live — no reload. Metadata only; the
        // active page's shapes are seeded by json_to_ydoc above.
        hydration::json_canvas_pages_to_ydoc(doc_json, &doc);
        // JP-338 self-heal: a doc whose persisted `richTextPages` content was
        // already doubled hydrates doubled (the deterministic seed faithfully
        // re-creates `body+body`); collapse it here so the live doc — and the
        // next snapshot — are single.
        let healed = heal_doubled_prose_in(&doc);
        Hydrated { doc, healed: poison_healed || healed, stale: false, left_out }
    }

    /// Whether the stored sidecar is still one with changes that this document was
    /// loaded without. Asked by the snapshot that replaces it, so only once.
    pub(crate) fn take_loaded_without_some(&self) -> bool {
        self.loaded_without_some.swap(false, Ordering::Relaxed)
    }

    /// Number of shapes currently in the live `Y.Doc`, summed across all
    /// per-page surfaces (JP-340). Used by the JP-180 persist guard to detect an
    /// N→0 zeroing before it's written to disk.
    pub fn shape_count(&self) -> usize {
        doc_shape_count(&self.doc)
    }

    /// DSK-306: note the shapes the live document holds now. One not seen
    /// before is first seen `now`.
    pub fn note_live_shapes(&self, now: Instant) {
        let live = doc_shape_ids(&self.doc);
        let mut seen = self.shapes_first_seen.lock().unwrap_or_else(|e| e.into_inner());
        for id in live {
            if !seen.contains_key(&id) {
                seen.insert(id, Some(now));
            }
        }
    }

    /// DSK-306: take every shape the live document holds now as older: what
    /// it held when loaded, or what a restore put back, so emptying a page of
    /// them is reported.
    pub fn note_live_shapes_older(&self) {
        let live = doc_shape_ids(&self.doc);
        let mut seen = self.shapes_first_seen.lock().unwrap_or_else(|e| e.into_inner());
        seen.reserve(live.len());
        for id in live {
            seen.insert(id, None);
        }
    }

    /// DSK-306: whether every shape in `prior` was first seen in this live
    /// document within `window` of `now`, so emptying the page of them is the
    /// drawing being undone. An older shape, or one never live here (only
    /// ever saved as JSON), isn't fresh.
    pub fn all_shapes_fresh(&self, prior: &HashSet<String>, now: Instant, window: Duration) -> bool {
        let seen = self.shapes_first_seen.lock().unwrap_or_else(|e| e.into_inner());
        !prior.is_empty()
            && prior
                .iter()
                .all(|id| matches!(seen.get(id), Some(Some(at)) if now.saturating_duration_since(*at) <= window))
    }

    /// Number of non-empty `prose:*` pages currently in the live `Y.Doc`. Used
    /// by the JP-189 persist guard to detect a multi-page prose zeroing before
    /// it's written to disk.
    pub fn prose_count(&self) -> usize {
        doc_prose_count(&self.doc)
    }

    /// Serialize the live `prose:<page_id>` fragment to HTML (JP-201 resident
    /// read). `None` when the page has no prose root or it's empty — the caller
    /// then falls back to the JSON projection. Mirrors the editor's
    /// `editor.getHTML()` for the same page.
    pub fn prose_html(&self, page_id: &str) -> Option<String> {
        let name = format!("prose:{page_id}");
        // Grab the fragment handle before opening a txn (`get_or_insert_*`
        // transacts; nesting deadlocks), then read under a fresh txn.
        let frag = self.doc.get_or_insert_xml_fragment(name.as_str());
        let txn = self.doc.transact();
        if frag.len(&txn) == 0 {
            return None;
        }
        Some(prose_html::fragment_to_html(&frag, &txn))
    }

    /// [`Self::prose_html`], block by block.
    fn prose_blocks_html(&self, page_id: &str) -> Vec<String> {
        let frag = self.doc.get_or_insert_xml_fragment(format!("prose:{page_id}").as_str());
        prose_html::fragment_children_html(&frag, &self.doc.transact())
    }

    /// Every non-empty prose page in the live Y.Doc as `(page_id, html)`, the id
    /// parsed from each `prose:<id>` root. Order is unspecified — the caller
    /// merges name/order from the JSON snapshot (that metadata isn't CRDT-synced).
    pub fn prose_pages(&self) -> Vec<(String, String)> {
        let names: Vec<String> = {
            let txn = self.doc.transact();
            txn.root_refs()
                .map(|(name, _)| name)
                .filter(|name| name.starts_with("prose:"))
                .map(String::from)
                .collect()
        };
        let mut pages = Vec::new();
        for name in names {
            let frag = self.doc.get_or_insert_xml_fragment(name.as_str());
            let txn = self.doc.transact();
            if frag.len(&txn) == 0 {
                continue;
            }
            let html = prose_html::fragment_to_html(&frag, &txn);
            let page_id = name.strip_prefix("prose:").unwrap_or(&name).to_string();
            pages.push((page_id, html));
        }
        pages
    }

    /// Page ids whose `prose:<id>` root exists but holds nothing (JP-428) —
    /// the complement of [`Self::prose_pages`]. An existing-but-empty root
    /// means the content was deleted in this doc's lineage; the flatten
    /// clears the JSON copy so it stops resurrecting.
    fn empty_prose_page_ids(&self) -> Vec<String> {
        let names: Vec<String> = {
            let txn = self.doc.transact();
            txn.root_refs()
                .map(|(name, _)| name)
                .filter(|name| name.starts_with("prose:"))
                .map(String::from)
                .collect()
        };
        let mut ids = Vec::new();
        for name in names {
            let frag = self.doc.get_or_insert_xml_fragment(name.as_str());
            if frag.len(&self.doc.transact()) == 0 {
                ids.push(name.strip_prefix("prose:").unwrap_or(&name).to_string());
            }
        }
        ids
    }

    /// Encode the live `Y.Doc` as a binary sidecar blob tagged with
    /// `server_version` (JP-108). Captures the whole doc — every shared type,
    /// incl. prose — not just the active-page shapes the JSON flatten writes.
    pub fn encode_binary(&self, server_version: u64) -> Vec<u8> {
        binary::encode_snapshot(server_version, &self.doc)
    }

    /// What this document holds now, to diff against later: restoring a
    /// version in place (DSK-43) takes it before the overlay, then sends peers
    /// everything since as one update.
    pub(crate) fn state_vector(&self) -> yrs::StateVector {
        self.doc.transact().state_vector()
    }

    /// Everything this document gained since `since`, as one framed sync update
    /// for its peers.
    pub(crate) fn framed_update_since(&self, since: &yrs::StateVector) -> Vec<u8> {
        protocol::frame_update(self.doc.transact().encode_diff_v1(since))
    }

    /// Wrap an already-decoded `Doc` (JP-183 restore) without hydrating from
    /// JSON. `page_id` is the divergence sentinel `flatten_into` checks against
    /// the target body — pass the body's `activePageId`. Used to flatten a
    /// recovery point's CRDT state into a fresh document body and to re-encode it
    /// as the restored doc's sidecar. The handle is born clean (never persisted
    /// as a live doc — it's a one-shot reconstruction helper).
    pub fn from_decoded(doc: Doc, page_id: Option<String>) -> Self {
        let handle = Self {
            doc,
            places: Mutex::default(),
            page_id,
            dirty: AtomicBool::new(false),
            shapes_first_seen: Mutex::new(HashMap::new()),
            snapshotting: Mutex::new(()),
            loaded_without_some: AtomicBool::new(false),
            snapshot_backoff: SweepBackoff::default(),
        };
        handle.note_live_shapes_older();
        handle
    }

    /// Build a restore helper handle from a binary `.ydoc` sidecar blob (JP-183):
    /// decode the header + lib0-v1 state, returning `Err` on a corrupt blob.
    /// `page_id` is the `flatten_into` divergence sentinel — pass the target
    /// body's `activePageId`. Keeps the private `binary` module encapsulated.
    pub fn from_sidecar_bytes(bytes: &[u8], page_id: Option<String>) -> Result<Self, String> {
        let (_version, update) =
            binary::decode_header(bytes).ok_or("recovery point header is invalid")?;
        let doc = binary::doc_from_update(update)?;
        Ok(Self::from_decoded(doc, page_id))
    }

    /// Apply one inbound sync frame body (bytes *after* the `MESSAGE_SYNC`
    /// prefix) and report what to send back / broadcast. Marks the doc dirty
    /// when the frame actually changed state (an applied update → a broadcast).
    ///
    /// A frame that can carry changes (sync step 2 or an update, told by its
    /// message type) marks the doc before they go in, too: a close deciding
    /// meanwhile finds it changed ([`DocRegistry::close_if_unchanged`]). The
    /// doc is marked again once they're in, for a snapshot that took the flag
    /// meanwhile. A frame that fails leaves the flag to the next snapshot,
    /// which stores the same state again and clears it, as it does for an
    /// update that changes nothing.
    pub fn handle_sync_message(&self, body: &[u8]) -> Result<SyncOutcome, SyncError> {
        if matches!(body.first(), Some(&yrs::sync::protocol::MSG_SYNC_STEP_2 | &yrs::sync::protocol::MSG_SYNC_UPDATE)) {
            self.dirty.store(true, Ordering::Relaxed);
        }
        let outcome = protocol::process_sync_message(&self.doc, &self.places, body)?;
        if outcome.broadcast.is_some() {
            self.dirty.store(true, Ordering::Relaxed);
        }
        Ok(outcome)
    }

    /// The relay-initiated `SyncStep1` frame to push authoritative state to a
    /// client that just joined.
    pub fn sync_step1_frame(&self) -> Vec<u8> {
        protocol::initial_sync_step1(&self.doc)
    }

    /// The page id to flatten into, if this doc has one.
    pub fn page_id(&self) -> Option<&str> {
        self.page_id.as_deref()
    }

    /// Atomically read-and-clear the dirty flag. Loss-safe: an apply landing
    /// during/after a snapshot re-sets `dirty`, so the next tick re-persists.
    pub fn take_dirty(&self) -> bool {
        self.dirty.swap(false, Ordering::Relaxed)
    }

    /// Whether the document changed since a snapshot last took the dirty flag
    /// ([`Self::take_dirty`]), leaving the flag as it is.
    pub fn is_dirty(&self) -> bool {
        self.dirty.load(Ordering::Relaxed)
    }

    /// Hold for the whole of a snapshot of this document (DSK-311): another
    /// snapshot of it waits until this one has written everything.
    pub fn snapshot_guard(&self) -> std::sync::MutexGuard<'_, ()> {
        self.snapshotting.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// [`Self::snapshot_guard`], unless another snapshot of this document
    /// holds it.
    pub fn try_snapshot_guard(&self) -> Option<MutexGuard<'_, ()>> {
        match self.snapshotting.try_lock() {
            Ok(guard) => Some(guard),
            Err(TryLockError::Poisoned(poisoned)) => Some(poisoned.into_inner()),
            Err(TryLockError::WouldBlock) => None,
        }
    }

    /// The sweeper's backoff for this document's snapshot.
    pub fn snapshot_backoff(&self) -> &SweepBackoff {
        &self.snapshot_backoff
    }

    /// Re-mark dirty (used to retry after a failed snapshot write).
    pub fn mark_dirty(&self) {
        self.dirty.store(true, Ordering::Relaxed);
    }

    /// Flatten the live Y.Doc into `json` — every page's shapes plus prose,
    /// references, fields, and the page lists (JP-36 / JP-340). Returns
    /// `false` (writing nothing) if this doc has no page id or the hydrated
    /// active page is absent in `json` (divergence).
    pub fn flatten_into(&self, json: &mut Value) -> bool {
        let Some(page_id) = &self.page_id else {
            return false;
        };
        if !flatten::flatten_into(&self.doc, page_id, json) {
            return false;
        }
        // JP-201 Slice 3: also project the live prose pages into
        // `richTextPages` so MCP/preview/cold readers see prose (which the
        // shape-only flatten above never wrote). Read projection only — restore
        // stays binary-sidecar based.
        flatten::project_prose_into(&self.prose_pages(), json);
        // JP-428: and clear pages whose root exists but was emptied in this
        // lineage, so deleted prose stops resurrecting from the JSON copy.
        flatten::clear_prose_content_for(&self.empty_prose_page_ids(), json);
        // JP-89: re-assert the reference library from the authoritative Y.Doc, so
        // a merged set (incl. live MCP/peer adds) is what persists.
        flatten::project_references_into(&self.doc, json);
        // Phase 3c: same for the field library (live MCP/peer field edits).
        flatten::project_fields_into(&self.doc, json);
        // DSK-246: and the document settings, every key (known or not).
        settings::project_settings_into(&self.doc, json);
        // DSK-14: and the agent's prose stamps.
        agent_prose::project_agent_prose_into(&self.doc, json);
        // JP-339: re-assert the prose page LIST from the authoritative Y.Doc.
        // After `project_prose_into` (content overlay) so content is preserved and
        // only tab metadata/order is merged; prunes pages deleted in the Y.Doc.
        flatten::project_prose_pages_into(&self.doc, json);
        // JP-339: re-assert the canvas page LIST from the authoritative Y.Doc.
        // After `flatten_into` above (active-page shapes) so shapes are preserved
        // and only tab metadata/order is merged; prunes pages deleted in the Y.Doc.
        flatten::project_canvas_pages_into(&self.doc, json);
        true
    }

    /// JP-468: reconcile a NEWER JSON body onto this (binary-hydrated) lineage
    /// as ordinary CRDT edits — the stale-sidecar overlay. Every broadcast
    /// frame the reused write methods return is deliberately dropped. Two
    /// callers:
    /// - [`Self::hydrate`], before the handle is published by the registry, so
    ///   no peer can observe pre-overlay state (there is nobody to send to);
    /// - restoring a version in place (DSK-43), on the resident handle: the
    ///   caller takes a state vector first and sends peers ONE update with
    ///   everything since, rather than a frame per write.
    ///
    /// JSON-wins semantics mirror the old stale-path JSON rebuild exactly,
    /// with two deliberate rules from the design review:
    /// - **A present container is authoritative for its entries; an absent
    ///   container carries no opinion** (a legacy/partial body must never read
    ///   as "delete everything").
    /// - **A present-but-empty prose content maps to a cleared fragment**
    ///   (`clear_prose`), never to a seeded empty paragraph — preserving the
    ///   "empty page = empty fragment" invariant.
    ///
    /// Prose goes through [`Self::replace_prose`] (the JP-441 trim diff): an
    /// unchanged page is a byte-equal zero-diff no-op; a changed page splices
    /// only the changed window ON the existing lineage — which is the whole
    /// point: no fresh client id ever touches a page that has history.
    pub(crate) fn overlay_json(&self, doc_json: &Value) {
        self.overlay_since(doc_json, &Stored::default());
    }

    /// [`Self::overlay_json`], for a document that was opened without some of what's
    /// `stored`. What the JSON still says as that did, or lacks as that did, nobody wrote
    /// since. It's left alone here: an editor that has it sends it.
    fn overlay_since(&self, doc_json: &Value, stored: &Stored) {
        // ---- metadata: title / updatedAt / tags (compare-first, churn-free) ----
        {
            let metadata = self.doc.get_or_insert_map("metadata");
            let before = stored.map("metadata");
            let (cur_title, cur_updated, cur_tags) = {
                let txn = self.doc.transact();
                let title = match metadata.get(&txn, "title") {
                    Some(yrs::Out::Any(Any::String(s))) => Some(s.to_string()),
                    _ => None,
                };
                let updated = match metadata.get(&txn, "updatedAt") {
                    Some(yrs::Out::Any(Any::Number(n))) => Some(n as u64),
                    _ => None,
                };
                let tags = match metadata.get(&txn, "tags") {
                    Some(yrs::Out::Any(a @ Any::Array(_))) => Some(flatten::any_to_json(&a)),
                    _ => None,
                };
                (title, updated, tags)
            };
            let json_title = doc_json.get("name").and_then(Value::as_str);
            let json_updated = doc_json.get("modifiedAt").and_then(Value::as_u64);
            if let Some(name) = json_title {
                if cur_title.as_deref() != Some(name) && !before.says("title", doc_json.get("name")) {
                    let _ = self.set_metadata_title(name, json_updated.unwrap_or(0));
                }
            }
            let json_tags = doc_json.get("tags").cloned();
            if let Some(tags) = json_tags.as_ref().and_then(Value::as_array) {
                if cur_tags.as_ref().and_then(Value::as_array) != Some(tags) && !before.says("tags", json_tags.as_ref()) {
                    let mut txn = self.doc.transact_mut();
                    let seeded: Vec<Any> = tags
                        .iter()
                        .filter_map(Value::as_str)
                        .map(|t| Any::String(t.into()))
                        .collect();
                    metadata.insert(&mut txn, "tags", Any::Array(seeded.into()));
                }
            }
            let _ = cur_updated; // updatedAt travels with the title write above
        }

        // ---- shapes, per canvas page (container: doc_json["pages"]) ----
        if let Some(pages) = doc_json.get("pages").and_then(Value::as_object) {
            let listed = stored.map("canvasPages");
            for (pid, page) in pages {
                let json_shapes = page
                    .get("shapes")
                    .and_then(Value::as_object)
                    .cloned()
                    .unwrap_or_default();
                let live = self.shapes_json(pid);
                let before = stored.ordered(&format!("shapes:{pid}"), &format!("shapeOrder:{pid}"));
                let mut inserts: Vec<(String, Value)> = Vec::new();
                for (id, shape) in json_shapes.iter().filter(|(id, shape)| !before.says(id, Some(shape))) {
                    match live.get(id) {
                        None => inserts.push((id.clone(), shape.clone())),
                        Some(cur) if cur != shape => {
                            let _ = self.overwrite_shape(pid, id, shape.clone());
                        }
                        Some(_) => {}
                    }
                }
                if !inserts.is_empty() {
                    // insert_shapes appends to shapeOrder too; the order rewrite
                    // below settles the final sequence.
                    let _ = self.insert_shapes(pid, &inserts);
                }
                let doomed: Vec<String> = live
                    .keys()
                    .filter(|id| !json_shapes.contains_key(*id) && !before.says(id, None))
                    .cloned()
                    .collect();
                if !doomed.is_empty() {
                    let _ = self.delete_shapes(pid, &doomed);
                }
                if let Some(order) = before.order(page.get("shapeOrder"), &json_shapes, self.shape_order(pid)) {
                    let _ = self.set_shape_order(pid, &order);
                }
            }
            // Shape surfaces for pages the JSON no longer has (deleted
            // out-of-band): clear, matching what a JSON rebuild would produce.
            for pid in self.named_page_roots("shapes:") {
                if !pages.contains_key(&pid) && !listed.says(&pid, None) {
                    let _ = self.clear_shapes(&pid);
                }
            }
        }

        // ---- reference library (container: doc_json["references"]) ----
        if let Some(lib) = doc_json.get("references").and_then(Value::as_object) {
            let json_items = lib
                .get("items")
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            let live = self.references_json();
            let before = stored.ordered("references", "referenceOrder");
            let upserts: Vec<(String, Value)> = json_items
                .iter()
                .filter(|(id, item)| live.get(*id) != Some(item) && !before.says(id, Some(item)))
                .map(|(id, item)| (id.clone(), item.clone()))
                .collect();
            if !upserts.is_empty() {
                let _ = self.insert_references(&upserts);
            }
            let doomed: Vec<String> = live
                .keys()
                .filter(|id| !json_items.contains_key(*id) && !before.says(id, None))
                .cloned()
                .collect();
            if !doomed.is_empty() {
                let _ = self.delete_references(&doomed);
            }
            if let Some(order) = before.order(lib.get("itemOrder"), &json_items, self.reference_order()) {
                let _ = self.set_reference_order(&order);
            }
            if let Some(style) = lib.get("style").and_then(Value::as_str) {
                if self.citation_style().as_deref() != Some(style) && !stored.map("metadata").says("citationStyle", lib.get("style")) {
                    let metadata = self.doc.get_or_insert_map("metadata");
                    let mut txn = self.doc.transact_mut();
                    metadata.insert(&mut txn, "citationStyle", Any::String(style.into()));
                }
            }
        }

        // ---- field library (container: doc_json["fields"]) ----
        if let Some(lib) = doc_json.get("fields").and_then(Value::as_object) {
            let json_items = lib
                .get("fields")
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            let live = self.fields_json();
            let before = stored.ordered("fields", "fieldOrder");
            let upserts: Vec<(String, Value)> = json_items
                .iter()
                .filter(|(name, field)| live.get(*name) != Some(field) && !before.says(name, Some(field)))
                .map(|(name, field)| (name.clone(), field.clone()))
                .collect();
            if !upserts.is_empty() {
                let _ = self.insert_fields(&upserts);
            }
            let doomed: Vec<String> = live
                .keys()
                .filter(|name| !json_items.contains_key(*name) && !before.says(name, None))
                .cloned()
                .collect();
            if !doomed.is_empty() {
                let _ = self.delete_fields(&doomed);
            }
            if let Some(order) = before.order(lib.get("order"), &json_items, self.field_order()) {
                let _ = self.set_field_order(&order);
            }
        }

        // ---- page lists + prose content (container: doc_json["richTextPages"]) ----
        if let Some(rtp) = doc_json.get("richTextPages").and_then(Value::as_object) {
            let json_pages = rtp
                .get("pages")
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            // Tab metadata (JP-339 map): upsert differing metas, drop removed.
            let live_meta = self.named_map_json("prosePages");
            let before = stored.ordered("prosePages", "prosePageOrder");
            for (id, page) in &json_pages {
                let target_meta = flatten::any_to_json(&hydration::prose_page_meta_any(id, page));
                if live_meta.get(id) != Some(&target_meta) && !before.says(id, Some(&target_meta)) {
                    let _ = self.set_prose_page_meta(id, page);
                }
            }
            for id in live_meta.keys().filter(|id| !json_pages.contains_key(*id) && !before.says(id, None)) {
                let _ = self.remove_prose_page(id);
            }
            if let Some(order) = before.order(rtp.get("pageOrder"), &json_pages, self.prose_page_order_json()) {
                let _ = self.set_prose_page_order(&order);
            }
            // Content: trim-diff each page onto the lineage; an empty page
            // clears; roots for deleted pages clear.
            for (id, page) in &json_pages {
                let content = page.get("content").and_then(Value::as_str).unwrap_or("");
                // What the live page flattens to, so nobody wrote it (DSK-317).
                // Read back from that HTML, a page can come out different: without
                // spaces at the end of a line, or a newer editor's block.
                if [self].into_iter().chain(stored.each()).any(|doc| doc.prose_html(id).as_deref() == Some(content)) {
                    continue;
                }
                let (blocks, _fixes) =
                    prose_validate::sanitize_blocks(prose_parse::html_to_blocks(content));
                if !hydration::is_empty_page(&blocks) {
                    let written = match stored.each() {
                        [] => self.replace_prose(id, content).map(drop),
                        _ => self.change_prose(id, stored.changes(id, &blocks, self)),
                    };
                    if let Err(e) = written {
                        log::warn!("stale-JSON prose overlay failed for page {id}: {e}");
                    }
                } else {
                    let has_live = {
                        let frag =
                            self.doc.get_or_insert_xml_fragment(format!("prose:{id}").as_str());
                        let txn = self.doc.transact();
                        frag.len(&txn) > 0
                    };
                    if has_live {
                        let _ = self.clear_prose(id);
                    }
                }
            }
            for pid in self.named_page_roots("prose:") {
                if !json_pages.contains_key(&pid) && !before.says(&pid, None) {
                    let _ = self.clear_prose(&pid);
                }
            }
        }

        // ---- canvas page list metadata (container: doc_json["pages"]) ----
        if let Some(pages) = doc_json.get("pages").and_then(Value::as_object) {
            let live_meta = self.named_map_json("canvasPages");
            let before = stored.ordered("canvasPages", "canvasPageOrder");
            for (id, page) in pages {
                let target_meta = flatten::any_to_json(&hydration::canvas_page_meta_any(id, page));
                if live_meta.get(id) != Some(&target_meta) && !before.says(id, Some(&target_meta)) {
                    let _ = self.set_canvas_page_meta(id, page);
                }
            }
            for id in live_meta.keys().filter(|id| !pages.contains_key(*id) && !before.says(id, None)) {
                let _ = self.remove_canvas_page(id);
            }
            if let Some(order) = before.order(doc_json.get("pageOrder"), pages, self.canvas_page_order_json()) {
                let _ = self.set_canvas_page_order(&order);
            }
        }

        // The next two are laid over whole: what's left alone is made as it is here.
        let mut doc_json = Cow::Borrowed(doc_json);
        for name in ["settings", agent_prose::AGENT_PROSE] {
            let (live, before) = (self.named_map_json(name), stored.map(name));
            let here = |theirs: &serde_json::Map<String, Value>| -> serde_json::Map<String, Value> {
                let keys: HashSet<&String> = theirs.keys().chain(live.keys()).collect();
                let is = |key: &String| if before.says(key, theirs.get(key)) { live.get(key) } else { theirs.get(key) };
                keys.into_iter().filter_map(|key| Some((key.clone(), is(key)?.clone()))).collect()
            };
            if let Some(changed) = doc_json.get(name).and_then(Value::as_object).filter(|_| !stored.each().is_empty()).map(here) {
                doc_json.to_mut()[name] = Value::Object(changed);
            }
        }

        // ---- document settings (container: doc_json["settings"], DSK-246) ----
        // Without this a restore would leave today's settings, and a
        // stale-sidecar hydrate would miss a settings change written through
        // REST or MCP while the document was closed.
        settings::overlay_settings_from_json(&doc_json, &self.doc);

        // ---- agent prose stamps (container: doc_json["agentProse"], DSK-14) ----
        // Stamps written while the document was closed live only in the JSON.
        agent_prose::overlay_agent_prose_from_json(&doc_json, &self.doc);
    }

    /// DSK-14: drop every agent prose stamp. A restore of a version that has
    /// none calls it: stamps describe the content they were written against,
    /// and the restore replaced that content.
    pub(crate) fn clear_agent_prose(&self) {
        agent_prose::clear_agent_prose(&self.doc);
    }

    /// Page ids for every non-empty root named `<prefix><id>` — the overlay's
    /// orphan scan (surfaces the JSON no longer knows). Non-mutating.
    fn named_page_roots(&self, prefix: &str) -> Vec<String> {
        let txn = self.doc.transact();
        txn.root_refs()
            .filter_map(|(name, _)| name.strip_prefix(prefix).map(str::to_string))
            .collect()
    }

    /// A named shared `Y.Map` as JSON (empty when unset) — the overlay's
    /// compare-first reader for the page-list metadata maps.
    fn named_map_json(&self, name: &str) -> serde_json::Map<String, Value> {
        let map = self.doc.get_or_insert_map(name);
        let txn = self.doc.transact();
        match flatten::any_to_json(&map.to_json(&txn)) {
            Value::Object(m) => m,
            _ => serde_json::Map::new(),
        }
    }

    /// A named order `Y.Array` as its string ids — the overlay's compare-first
    /// reader for the page-list order arrays.
    fn named_order_json(&self, name: &str) -> Vec<String> {
        let order = self.doc.get_or_insert_array(name);
        let txn = self.doc.transact();
        order
            .iter(&txn)
            .filter_map(|o| match o {
                yrs::Out::Any(Any::String(s)) => Some(s.to_string()),
                _ => None,
            })
            .collect()
    }

    /// The `prosePageOrder` array as page ids (JP-339 tab order).
    fn prose_page_order_json(&self) -> Vec<String> {
        self.named_order_json("prosePageOrder")
    }

    /// The `canvasPageOrder` array as page ids (JP-339 tab order).
    fn canvas_page_order_json(&self) -> Vec<String> {
        self.named_order_json("canvasPageOrder")
    }

    // ---- MCP authoritative write surface (JP-35 / JP-340 per-page) ----
    //
    // These let the MCP write tools mutate the *live* Y.Doc directly when a
    // doc is resident, instead of rewriting the lagging JSON snapshot. Each
    // op validates against, and applies to, the **named page's** `shapes:<id>`
    // map + `shapeOrder:<id>` array (JP-340 — every page is independently
    // live-editable) in one transaction, returns the framed CRDT delta for
    // `broadcast_to_doc`, and marks the handle dirty so the JP-36 snapshot
    // sweeper persists it (no JSON write on this path). Mirrors how an inbound
    // SYNC frame mutates the doc — durability is snapshot-driven, identical to
    // a connected editor's own edits.

    /// True if a shape with `id` exists on `page_id`'s surface.
    pub fn has_shape(&self, page_id: &str, id: &str) -> bool {
        let shapes = self.doc.get_or_insert_map(format!("shapes:{page_id}").as_str());
        shapes.contains_key(&self.doc.transact(), id)
    }

    /// Read a shape's whole JSON value from `page_id`'s surface. `None`
    /// if absent (or, defensively, if the stored value isn't a plain JSON
    /// `Any` — every shape is stored that way, matching `YjsDocument`).
    pub fn get_shape_json(&self, page_id: &str, id: &str) -> Option<Value> {
        let shapes = self.doc.get_or_insert_map(format!("shapes:{page_id}").as_str());
        match shapes.get(&self.doc.transact(), id) {
            Some(yrs::Out::Any(any)) => Some(flatten::any_to_json(&any)),
            _ => None,
        }
    }

    /// Insert one or more new shapes (`id` + whole JSON value) onto `page_id`
    /// and append their ids to `shapeOrder:<page_id>`, in a single transaction.
    /// Validates *all* ids are absent before mutating anything, so a duplicate
    /// id applies nothing. Returns the framed sync update to broadcast; marks dirty.
    pub fn insert_shapes(&self, page_id: &str, items: &[(String, Value)]) -> Result<Vec<u8>, String> {
        let shapes = self.doc.get_or_insert_map(format!("shapes:{page_id}").as_str());
        let order = self.doc.get_or_insert_array(format!("shapeOrder:{page_id}").as_str());
        let mut txn = self.doc.transact_mut();
        let before = txn.before_state().clone();
        for (id, _) in items {
            if shapes.contains_key(&txn, id) {
                // No shape inserted yet → returning here commits nothing.
                return Err(format!("Shape id '{}' already exists on page", id));
            }
        }
        for (id, shape) in items {
            shapes.insert(&mut txn, id.clone(), hydration::json_to_any(shape));
            order.push_back(&mut txn, Any::String(id.clone().into()));
        }
        let update = txn.encode_state_as_update_v1(&before);
        drop(txn);
        self.dirty.store(true, Ordering::Relaxed);
        Ok(protocol::frame_update(update))
    }

    /// Overwrite an existing shape's whole JSON value on `page_id` (used by
    /// `update_shape` after the caller merges its patch). Errors (applying
    /// nothing) if `id` is absent. Returns the framed sync update; marks dirty.
    pub fn overwrite_shape(&self, page_id: &str, id: &str, shape: Value) -> Result<Vec<u8>, String> {
        let shapes = self.doc.get_or_insert_map(format!("shapes:{page_id}").as_str());
        let mut txn = self.doc.transact_mut();
        let before = txn.before_state().clone();
        if !shapes.contains_key(&txn, id) {
            return Err(format!("Shape '{}' not found on page", id));
        }
        shapes.insert(&mut txn, id.to_string(), hydration::json_to_any(&shape));
        let update = txn.encode_state_as_update_v1(&before);
        drop(txn);
        self.dirty.store(true, Ordering::Relaxed);
        Ok(protocol::frame_update(update))
    }

    /// `page_id`'s `shapes` map as a JSON object (id → whole shape value).
    /// Used by the MCP `delete_shape` cascade to find connectors referencing a
    /// doomed shape, and by `reorder`/diagnostics. Empty object if unset.
    pub fn shapes_json(&self, page_id: &str) -> serde_json::Map<String, Value> {
        let shapes = self.doc.get_or_insert_map(format!("shapes:{page_id}").as_str());
        let txn = self.doc.transact();
        match flatten::any_to_json(&shapes.to_json(&txn)) {
            Value::Object(m) => m,
            _ => serde_json::Map::new(),
        }
    }

    /// Clear `page_id`'s shape surface (`shapes:<id>` + `shapeOrder:<id>`) to
    /// empty (used by `delete_canvas_page` so a deleted page's shapes leave the
    /// live Y.Doc + binary sidecar). Mirrors [`clear_prose`]. Returns the framed
    /// delta to broadcast; marks dirty.
    pub fn clear_shapes(&self, page_id: &str) -> Vec<u8> {
        let shapes = self.doc.get_or_insert_map(format!("shapes:{page_id}").as_str());
        let order = self.doc.get_or_insert_array(format!("shapeOrder:{page_id}").as_str());
        let mut txn = self.doc.transact_mut();
        let before = txn.before_state().clone();
        shapes.clear(&mut txn);
        let len = order.len(&txn);
        if len > 0 {
            order.remove_range(&mut txn, 0, len);
        }
        let update = txn.encode_state_as_update_v1(&before);
        drop(txn);
        self.dirty.store(true, Ordering::Relaxed);
        protocol::frame_update(update)
    }

    /// Remove `ids` from `page_id`'s `shapes` map and `shapeOrder`, in one
    /// transaction. Ids that are absent are ignored. `shapeOrder` is rebuilt
    /// without the removed ids (order of survivors preserved). Returns the framed
    /// delta to broadcast; marks dirty. The caller computes the full id set
    /// (the target shape plus any connectors that reference it).
    pub fn delete_shapes(&self, page_id: &str, ids: &[String]) -> Result<Vec<u8>, String> {
        let shapes = self.doc.get_or_insert_map(format!("shapes:{page_id}").as_str());
        let order = self.doc.get_or_insert_array(format!("shapeOrder:{page_id}").as_str());
        let drop_set: std::collections::HashSet<&str> = ids.iter().map(String::as_str).collect();
        let mut txn = self.doc.transact_mut();
        let before = txn.before_state().clone();
        for id in ids {
            shapes.remove(&mut txn, id.as_str());
        }
        // Rebuild shapeOrder without the removed ids (survivors keep their order).
        let kept: Vec<String> = order
            .iter(&txn)
            .filter_map(|o| match o {
                yrs::Out::Any(Any::String(s)) => Some(s.to_string()),
                _ => None,
            })
            .filter(|s| !drop_set.contains(s.as_str()))
            .collect();
        let len = order.len(&txn);
        if len > 0 {
            order.remove_range(&mut txn, 0, len);
        }
        for s in &kept {
            order.push_back(&mut txn, Any::String(s.as_str().into()));
        }
        let update = txn.encode_state_as_update_v1(&before);
        drop(txn);
        self.dirty.store(true, Ordering::Relaxed);
        Ok(protocol::frame_update(update))
    }

    // ---- Reference library (JP-89) — live Y.Doc surface ----

    /// The `references` `Y.Map` as a JSON object (id → CSLItem). Used by the MCP
    /// `add_reference` live path to dedup against the merged library and by
    /// `list_references` to read the resident library. Empty object if unset.
    pub fn references_json(&self) -> serde_json::Map<String, Value> {
        let references = self.doc.get_or_insert_map("references");
        let txn = self.doc.transact();
        match flatten::any_to_json(&references.to_json(&txn)) {
            Value::Object(m) => m,
            _ => serde_json::Map::new(),
        }
    }

    /// The `referenceOrder` array as a list of reference ids (display order).
    pub fn reference_order(&self) -> Vec<String> {
        let order = self.doc.get_or_insert_array("referenceOrder");
        let txn = self.doc.transact();
        order
            .iter(&txn)
            .filter_map(|o| match o {
                yrs::Out::Any(Any::String(s)) => Some(s.to_string()),
                _ => None,
            })
            .collect()
    }

    /// The active citation style from `metadata.citationStyle`, if set.
    pub fn citation_style(&self) -> Option<String> {
        let metadata = self.doc.get_or_insert_map("metadata");
        let txn = self.doc.transact();
        match metadata.get(&txn, "citationStyle") {
            Some(yrs::Out::Any(Any::String(s))) => Some(s.to_string()),
            _ => None,
        }
    }

    /// Set the document title in the live `metadata` Y.Map (keys `title` +
    /// `updatedAt`), in one transaction — the CRDT-native document rename for a
    /// resident doc, mirroring the client's `setMetadata({ title })`. Returns the
    /// framed delta to broadcast so open editors update their title without a
    /// reload; marks dirty. `updated_at` should match the JSON `modifiedAt` the
    /// caller stamped on the same rename, so the flatten title-adoption guard
    /// (adopt `metadata.title` only when `updatedAt >= modifiedAt`) keeps the new
    /// title rather than reverting it.
    pub fn set_metadata_title(&self, title: &str, updated_at: u64) -> Vec<u8> {
        self.set_details(Some(title), None, updated_at)
    }

    /// When the live title or tags were last set, which the flatten compares
    /// with the stored `modifiedAt`.
    pub fn details_updated_at(&self) -> u64 {
        let metadata = self.doc.get_or_insert_map("metadata");
        match metadata.get(&self.doc.transact(), "updatedAt") {
            Some(yrs::Out::Any(Any::Number(at))) if at >= 0.0 => at as u64,
            _ => 0,
        }
    }

    /// [`Self::set_metadata_title`] for the title, the tags or both (DSK-316).
    pub fn set_details(&self, title: Option<&str>, tags: Option<&[String]>, updated_at: u64) -> Vec<u8> {
        let metadata = self.doc.get_or_insert_map("metadata");
        let mut txn = self.doc.transact_mut();
        let before = txn.before_state().clone();
        if let Some(title) = title {
            metadata.insert(&mut txn, "title", Any::String(title.into()));
        }
        if let Some(tags) = tags {
            let tags: Vec<Any> = tags.iter().map(|tag| Any::String(tag.as_str().into())).collect();
            metadata.insert(&mut txn, "tags", Any::Array(tags.into()));
        }
        metadata.insert(&mut txn, "updatedAt", Any::Number(updated_at as f64));
        let update = txn.encode_state_as_update_v1(&before);
        drop(txn);
        self.dirty.store(true, Ordering::Relaxed);
        protocol::frame_update(update)
    }

    /// Insert reference(s) into the live `references` `Y.Map` and append any new
    /// ids to `referenceOrder`, in one transaction (INVARIANT A: strictly
    /// per-item `set` — never a whole-map rewrite, so a concurrent writer's
    /// not-yet-observed ref can't be wiped). An id already present is overwritten
    /// (LWW, same as a re-add) without a duplicate `referenceOrder` entry. Returns
    /// the framed CRDT delta to broadcast; marks dirty. The caller dedups against
    /// [`references_json`] before calling.
    pub fn insert_references(&self, items: &[(String, Value)]) -> Vec<u8> {
        let references = self.doc.get_or_insert_map("references");
        let order = self.doc.get_or_insert_array("referenceOrder");
        let mut txn = self.doc.transact_mut();
        let before = txn.before_state().clone();
        let existing: std::collections::HashSet<String> = order
            .iter(&txn)
            .filter_map(|o| match o {
                yrs::Out::Any(Any::String(s)) => Some(s.to_string()),
                _ => None,
            })
            .collect();
        for (id, item) in items {
            references.insert(&mut txn, id.clone(), hydration::json_to_any(item));
            if !existing.contains(id) {
                order.push_back(&mut txn, Any::String(id.clone().into()));
            }
        }
        let update = txn.encode_state_as_update_v1(&before);
        drop(txn);
        self.dirty.store(true, Ordering::Relaxed);
        protocol::frame_update(update)
    }

    /// Remove reference(s) from the live `references` `Y.Map` and rebuild
    /// `referenceOrder` without them (survivor order preserved), in one
    /// transaction — the deletion half of the JSON-wins stale overlay
    /// (JP-468). Absent ids are ignored. Returns the framed delta; marks dirty.
    pub fn delete_references(&self, ids: &[String]) -> Vec<u8> {
        let references = self.doc.get_or_insert_map("references");
        let order = self.doc.get_or_insert_array("referenceOrder");
        let drop_set: std::collections::HashSet<&str> = ids.iter().map(String::as_str).collect();
        let mut txn = self.doc.transact_mut();
        let before = txn.before_state().clone();
        for id in ids {
            references.remove(&mut txn, id.as_str());
        }
        let kept: Vec<String> = order
            .iter(&txn)
            .filter_map(|o| match o {
                yrs::Out::Any(Any::String(s)) => Some(s.to_string()),
                _ => None,
            })
            .filter(|s| !drop_set.contains(s.as_str()))
            .collect();
        let len = order.len(&txn);
        if len > 0 {
            order.remove_range(&mut txn, 0, len);
        }
        for s in &kept {
            order.push_back(&mut txn, Any::String(s.as_str().into()));
        }
        let update = txn.encode_state_as_update_v1(&before);
        drop(txn);
        self.dirty.store(true, Ordering::Relaxed);
        protocol::frame_update(update)
    }

    /// Replace `referenceOrder` with `order` (clear + repush, one txn) — the
    /// order half of the JSON-wins stale overlay (JP-468). Mirrors
    /// [`Self::set_shape_order`]; the caller compares first so an unchanged
    /// order never churns tombstones. Returns the framed delta; marks dirty.
    pub fn set_reference_order(&self, order: &[String]) -> Vec<u8> {
        let arr = self.doc.get_or_insert_array("referenceOrder");
        let mut txn = self.doc.transact_mut();
        let before = txn.before_state().clone();
        let len = arr.len(&txn);
        if len > 0 {
            arr.remove_range(&mut txn, 0, len);
        }
        for id in order {
            arr.push_back(&mut txn, Any::String(id.as_str().into()));
        }
        let update = txn.encode_state_as_update_v1(&before);
        drop(txn);
        self.dirty.store(true, Ordering::Relaxed);
        protocol::frame_update(update)
    }

    /// The `fields` `Y.Map` as a JSON object (name → Field). Used by the MCP
    /// `set_fields` live path to read the merged library and by `list_fields` to
    /// read the resident library. Empty object if unset. (Phase 3c.)
    pub fn fields_json(&self) -> serde_json::Map<String, Value> {
        let fields = self.doc.get_or_insert_map("fields");
        let txn = self.doc.transact();
        match flatten::any_to_json(&fields.to_json(&txn)) {
            Value::Object(m) => m,
            _ => serde_json::Map::new(),
        }
    }

    /// The `fieldOrder` array as a list of field names (display order). (Phase 3c.)
    pub fn field_order(&self) -> Vec<String> {
        let order = self.doc.get_or_insert_array("fieldOrder");
        let txn = self.doc.transact();
        order
            .iter(&txn)
            .filter_map(|o| match o {
                yrs::Out::Any(Any::String(s)) => Some(s.to_string()),
                _ => None,
            })
            .collect()
    }

    /// Insert/update field(s) into the live `fields` `Y.Map` and append any new
    /// names to `fieldOrder`, in one transaction (INVARIANT A: strictly per-item
    /// `set` — never a whole-map rewrite, so a concurrent writer's not-yet-observed
    /// field can't be wiped). A name already present is overwritten (LWW — i.e.
    /// "edit a value") without a duplicate `fieldOrder` entry. Returns the framed
    /// CRDT delta to broadcast; marks dirty. (Phase 3c.)
    pub fn insert_fields(&self, items: &[(String, Value)]) -> Vec<u8> {
        let fields = self.doc.get_or_insert_map("fields");
        let order = self.doc.get_or_insert_array("fieldOrder");
        let mut txn = self.doc.transact_mut();
        let before = txn.before_state().clone();
        let existing: std::collections::HashSet<String> = order
            .iter(&txn)
            .filter_map(|o| match o {
                yrs::Out::Any(Any::String(s)) => Some(s.to_string()),
                _ => None,
            })
            .collect();
        for (name, field) in items {
            fields.insert(&mut txn, name.clone(), hydration::json_to_any(field));
            if !existing.contains(name) {
                order.push_back(&mut txn, Any::String(name.clone().into()));
            }
        }
        let update = txn.encode_state_as_update_v1(&before);
        drop(txn);
        self.dirty.store(true, Ordering::Relaxed);
        protocol::frame_update(update)
    }

    /// Remove field(s) from the live `fields` `Y.Map` and rebuild `fieldOrder`
    /// without them (survivor order preserved), in one transaction — the
    /// deletion half of the JSON-wins stale overlay (JP-468). Absent names are
    /// ignored. Returns the framed delta; marks dirty.
    pub fn delete_fields(&self, names: &[String]) -> Vec<u8> {
        let fields = self.doc.get_or_insert_map("fields");
        let order = self.doc.get_or_insert_array("fieldOrder");
        let drop_set: std::collections::HashSet<&str> = names.iter().map(String::as_str).collect();
        let mut txn = self.doc.transact_mut();
        let before = txn.before_state().clone();
        for name in names {
            fields.remove(&mut txn, name.as_str());
        }
        let kept: Vec<String> = order
            .iter(&txn)
            .filter_map(|o| match o {
                yrs::Out::Any(Any::String(s)) => Some(s.to_string()),
                _ => None,
            })
            .filter(|s| !drop_set.contains(s.as_str()))
            .collect();
        let len = order.len(&txn);
        if len > 0 {
            order.remove_range(&mut txn, 0, len);
        }
        for s in &kept {
            order.push_back(&mut txn, Any::String(s.as_str().into()));
        }
        let update = txn.encode_state_as_update_v1(&before);
        drop(txn);
        self.dirty.store(true, Ordering::Relaxed);
        protocol::frame_update(update)
    }

    /// Replace `fieldOrder` with `order` (clear + repush, one txn) — the order
    /// half of the JSON-wins stale overlay (JP-468). Mirrors
    /// [`Self::set_reference_order`]; compare before calling. Returns the
    /// framed delta; marks dirty.
    pub fn set_field_order(&self, order: &[String]) -> Vec<u8> {
        let arr = self.doc.get_or_insert_array("fieldOrder");
        let mut txn = self.doc.transact_mut();
        let before = txn.before_state().clone();
        let len = arr.len(&txn);
        if len > 0 {
            arr.remove_range(&mut txn, 0, len);
        }
        for id in order {
            arr.push_back(&mut txn, Any::String(id.as_str().into()));
        }
        let update = txn.encode_state_as_update_v1(&before);
        drop(txn);
        self.dirty.store(true, Ordering::Relaxed);
        protocol::frame_update(update)
    }

    /// Clear the live `prose:<page_id>` fragment to empty (used by
    /// `delete_prose_page` so a resident editor's view of a removed page goes
    /// blank). Returns the framed delta; marks dirty. The page's removal from the
    /// (client-local, non-CRDT) prose page list is a separate JSON write.
    pub fn clear_prose(&self, page_id: &str) -> Vec<u8> {
        let name = format!("prose:{page_id}");
        let frag = self.doc.get_or_insert_xml_fragment(name.as_str());
        let mut txn = self.doc.transact_mut();
        let before = txn.before_state().clone();
        let len = frag.len(&txn);
        if len > 0 {
            frag.remove_range(&mut txn, 0, len);
        }
        let update = txn.encode_state_as_update_v1(&before);
        drop(txn);
        self.dirty.store(true, Ordering::Relaxed);
        protocol::frame_update(update)
    }

    /// `page_id`'s z-order (`shapeOrder:<id>`) as a list of shape ids. Used by
    /// the MCP `reorder_shapes` tool to validate a requested order is a
    /// permutation of the current one before applying it.
    pub fn shape_order(&self, page_id: &str) -> Vec<String> {
        let order = self.doc.get_or_insert_array(format!("shapeOrder:{page_id}").as_str());
        let txn = self.doc.transact();
        order
            .iter(&txn)
            .filter_map(|o| match o {
                yrs::Out::Any(Any::String(s)) => Some(s.to_string()),
                _ => None,
            })
            .collect()
    }

    /// Replace `page_id`'s `shapeOrder` with `order` (clear + repush, one txn).
    /// The caller is responsible for validating `order` is a permutation of the
    /// current ids (see the MCP `reorder_shapes` tool) — this just applies it.
    /// Returns the framed delta to broadcast; marks dirty.
    /// Move `ids` within `page_id`'s z-order as one block, keeping their
    /// relative order (DSK-69): to the back, to the front, or just below or
    /// above another shape. Edits the array in place, removing the moved items
    /// and inserting them once, so a concurrent change to the rest of the order
    /// survives; [`set_shape_order`] replaces the whole array. Ids not in the
    /// order are ignored. Returns the framed delta to broadcast; marks dirty.
    pub fn move_in_shape_order(&self, page_id: &str, ids: &[String], place: &OrderPlace) -> Vec<u8> {
        let arr = self.doc.get_or_insert_array(format!("shapeOrder:{page_id}").as_str());
        let mut txn = self.doc.transact_mut();
        let before = txn.before_state().clone();
        let entries: Vec<Option<String>> = arr
            .iter(&txn)
            .map(|o| match o {
                yrs::Out::Any(Any::String(s)) => Some(s.to_string()),
                _ => None,
            })
            .collect();
        let moving: std::collections::HashSet<&str> = ids.iter().map(String::as_str).collect();
        let is_moving = |e: &Option<String>| e.as_deref().is_some_and(|s| moving.contains(s));
        let block: Vec<String> = entries.iter().filter(|e| is_moving(e)).flatten().cloned().collect();
        if !block.is_empty() {
            // Back to front, so earlier indices stay valid.
            for (i, e) in entries.iter().enumerate().rev() {
                if is_moving(e) {
                    arr.remove(&mut txn, i as u32);
                }
            }
            let rest: Vec<Option<&str>> = entries.iter().filter(|e| !is_moving(e)).map(|e| e.as_deref()).collect();
            let at = place_index(&rest, place);
            arr.insert_range(&mut txn, at as u32, block.iter().map(|s| Any::String(s.as_str().into())));
        }
        let update = txn.encode_state_as_update_v1(&before);
        drop(txn);
        self.dirty.store(true, Ordering::Relaxed);
        protocol::frame_update(update)
    }

    pub fn set_shape_order(&self, page_id: &str, order: &[String]) -> Vec<u8> {
        let arr = self.doc.get_or_insert_array(format!("shapeOrder:{page_id}").as_str());
        let mut txn = self.doc.transact_mut();
        let before = txn.before_state().clone();
        let len = arr.len(&txn);
        if len > 0 {
            arr.remove_range(&mut txn, 0, len);
        }
        for id in order {
            arr.push_back(&mut txn, Any::String(id.as_str().into()));
        }
        let update = txn.encode_state_as_update_v1(&before);
        drop(txn);
        self.dirty.store(true, Ordering::Relaxed);
        protocol::frame_update(update)
    }

    // ---- MCP prose page-LIST write surface (JP-339) ----
    //
    // The prose page list (tabs) lives in the authoritative Y.Doc as
    // `prosePages` (id → metadata Y.Map) + `prosePageOrder` (Y.Array), mirroring
    // the client's `YjsDocument`. These let the MCP page tools mutate the live
    // list when a doc is resident — broadcasting the delta so connected clients
    // see the tab add/rename/reorder/delete WITHOUT a reload (the JP-338 dup
    // trigger). Durability is snapshot-driven (the JP-36 flatten projects the
    // list back), identical to the prose-content write path.

    /// Set/replace one prose page's metadata in `prosePages` (+ append its id to
    /// `prosePageOrder` if new). `page_json` is the page's full stored object;
    /// `content` is stripped (it's owned by the `prose:<id>` fragment). Per-item
    /// (never a whole-map rewrite) so a concurrent writer's page isn't wiped.
    /// Returns the framed delta to broadcast; marks dirty.
    pub fn set_prose_page_meta(&self, page_id: &str, page_json: &Value) -> Vec<u8> {
        let pages = self.doc.get_or_insert_map("prosePages");
        let order = self.doc.get_or_insert_array("prosePageOrder");
        let mut txn = self.doc.transact_mut();
        let before = txn.before_state().clone();
        pages.insert(
            &mut txn,
            page_id.to_string(),
            hydration::prose_page_meta_any(page_id, page_json),
        );
        let already = order.iter(&txn).any(
            |o| matches!(o, yrs::Out::Any(Any::String(s)) if s.as_ref() == page_id),
        );
        if !already {
            order.push_back(&mut txn, Any::String(page_id.into()));
        }
        let update = txn.encode_state_as_update_v1(&before);
        drop(txn);
        self.dirty.store(true, Ordering::Relaxed);
        protocol::frame_update(update)
    }

    /// Stamp what an MCP prose write changed on `page_id` (DSK-14): the
    /// page's entry in the `agentProse` map, with `changes` applied at `now`.
    /// Returns the framed delta to broadcast, or None when nothing changed;
    /// marks dirty.
    pub fn stamp_agent_prose(
        &self,
        page_id: &str,
        changes: &agent_prose::ProseChanges,
        now: u64,
    ) -> Option<Vec<u8>> {
        let current = agent_prose::page_stamps(&self.doc, page_id);
        let next = agent_prose::apply(&current, changes, now);
        if next == current {
            return None;
        }
        let map = self.doc.get_or_insert_map(agent_prose::AGENT_PROSE);
        let mut txn = self.doc.transact_mut();
        let before = txn.before_state().clone();
        if next.is_empty() {
            map.remove(&mut txn, page_id);
        } else {
            map.insert(&mut txn, page_id.to_string(), hydration::json_to_any(&Value::Object(next)));
        }
        let update = txn.encode_state_as_update_v1(&before);
        drop(txn);
        self.dirty.store(true, Ordering::Relaxed);
        Some(protocol::frame_update(update))
    }

    /// Remove one prose page from `prosePages` + `prosePageOrder` (a tab delete).
    /// The page's `prose:<id>` fragment is cleared separately via
    /// [`clear_prose`]. Returns the framed delta to broadcast; marks dirty.
    pub fn remove_prose_page(&self, page_id: &str) -> Vec<u8> {
        let pages = self.doc.get_or_insert_map("prosePages");
        let order = self.doc.get_or_insert_array("prosePageOrder");
        let mut txn = self.doc.transact_mut();
        let before = txn.before_state().clone();
        pages.remove(&mut txn, page_id);
        // Drop every occurrence from the order array (defensive against a
        // pre-doubled array), scanning back-to-front so indices stay valid.
        let ids: Vec<String> = order
            .iter(&txn)
            .filter_map(|o| match o {
                yrs::Out::Any(Any::String(s)) => Some(s.to_string()),
                _ => None,
            })
            .collect();
        for (i, id) in ids.iter().enumerate().rev() {
            if id == page_id {
                order.remove(&mut txn, i as u32);
            }
        }
        let update = txn.encode_state_as_update_v1(&before);
        drop(txn);
        self.dirty.store(true, Ordering::Relaxed);
        protocol::frame_update(update)
    }

    /// Replace `prosePageOrder` with `order` (clear + repush, one txn) — the tab
    /// reorder. Mirrors [`set_shape_order`]; the caller validates `order` is a
    /// permutation. Returns the framed delta to broadcast; marks dirty.
    pub fn set_prose_page_order(&self, order: &[String]) -> Vec<u8> {
        let arr = self.doc.get_or_insert_array("prosePageOrder");
        let mut txn = self.doc.transact_mut();
        let before = txn.before_state().clone();
        let len = arr.len(&txn);
        if len > 0 {
            arr.remove_range(&mut txn, 0, len);
        }
        for id in order {
            arr.push_back(&mut txn, Any::String(id.as_str().into()));
        }
        let update = txn.encode_state_as_update_v1(&before);
        drop(txn);
        self.dirty.store(true, Ordering::Relaxed);
        protocol::frame_update(update)
    }

    // ---- MCP canvas page-LIST write surface (JP-339) ----
    //
    // The canvas page list (tabs) lives in the authoritative Y.Doc as
    // `canvasPages` (id → metadata Y.Map) + `canvasPageOrder` (Y.Array),
    // mirroring the client's `YjsDocument`. These let the MCP canvas-page tools
    // mutate the live list when a doc is resident — broadcasting the delta so
    // connected clients see the tab add/rename/reorder/delete WITHOUT a reload.
    // A page's shapes are NOT here (only the active page's shapes live in the
    // `shapes` surface). Durability is snapshot-driven (the JP-36 flatten
    // projects the list back).

    /// Set/replace one canvas page's metadata in `canvasPages` (+ append its id
    /// to `canvasPageOrder` if new). `page_json` is the page's full stored object;
    /// `shapes`/`shapeOrder` are stripped. Per-item (never a whole-map rewrite).
    /// Returns the framed delta to broadcast; marks dirty.
    pub fn set_canvas_page_meta(&self, page_id: &str, page_json: &Value) -> Vec<u8> {
        let pages = self.doc.get_or_insert_map("canvasPages");
        let order = self.doc.get_or_insert_array("canvasPageOrder");
        let mut txn = self.doc.transact_mut();
        let before = txn.before_state().clone();
        pages.insert(
            &mut txn,
            page_id.to_string(),
            hydration::canvas_page_meta_any(page_id, page_json),
        );
        let already = order.iter(&txn).any(
            |o| matches!(o, yrs::Out::Any(Any::String(s)) if s.as_ref() == page_id),
        );
        if !already {
            order.push_back(&mut txn, Any::String(page_id.into()));
        }
        let update = txn.encode_state_as_update_v1(&before);
        drop(txn);
        self.dirty.store(true, Ordering::Relaxed);
        protocol::frame_update(update)
    }

    /// Remove one canvas page from `canvasPages` + `canvasPageOrder` (a tab
    /// delete). Returns the framed delta to broadcast; marks dirty.
    pub fn remove_canvas_page(&self, page_id: &str) -> Vec<u8> {
        let pages = self.doc.get_or_insert_map("canvasPages");
        let order = self.doc.get_or_insert_array("canvasPageOrder");
        let mut txn = self.doc.transact_mut();
        let before = txn.before_state().clone();
        pages.remove(&mut txn, page_id);
        let ids: Vec<String> = order
            .iter(&txn)
            .filter_map(|o| match o {
                yrs::Out::Any(Any::String(s)) => Some(s.to_string()),
                _ => None,
            })
            .collect();
        for (i, id) in ids.iter().enumerate().rev() {
            if id == page_id {
                order.remove(&mut txn, i as u32);
            }
        }
        let update = txn.encode_state_as_update_v1(&before);
        drop(txn);
        self.dirty.store(true, Ordering::Relaxed);
        protocol::frame_update(update)
    }

    /// Replace `canvasPageOrder` with `order` (clear + repush, one txn) — the tab
    /// reorder. Mirrors [`set_shape_order`]; the caller validates the permutation.
    /// Returns the framed delta to broadcast; marks dirty.
    pub fn set_canvas_page_order(&self, order: &[String]) -> Vec<u8> {
        let arr = self.doc.get_or_insert_array("canvasPageOrder");
        let mut txn = self.doc.transact_mut();
        let before = txn.before_state().clone();
        let len = arr.len(&txn);
        if len > 0 {
            arr.remove_range(&mut txn, 0, len);
        }
        for id in order {
            arr.push_back(&mut txn, Any::String(id.as_str().into()));
        }
        let update = txn.encode_state_as_update_v1(&before);
        drop(txn);
        self.dirty.store(true, Ordering::Relaxed);
        protocol::frame_update(update)
    }

    /// Replace a page's prose by rebuilding its `prose:<page_id>` fragment from
    /// `html` in a single transaction (JP-238). Whole-page replace: clear the
    /// fragment, parse the HTML to PM nodes ([`prose_parse`]), and rebuild —
    /// returns the framed CRDT delta to broadcast; marks dirty. The inverse of
    /// the [`prose_html`] read serializer (shared [`prose_schema`] mapping).
    ///
    /// One atomic txn ⇒ peers apply it as a single change (no transient-empty
    /// render) and the JP-189 prose-zeroing guard only sees the final state.
    /// Empty/whitespace `html` rebuilds a single empty paragraph — the editor's
    /// "a page is never truly empty" invariant.
    ///
    /// On a non-empty page the write is **surgical** (JP-441): unchanged
    /// leading/trailing blocks are never touched, so a collaborating editor's
    /// caret, scroll position, and concurrent edits outside the changed window
    /// all survive. A write whose HTML matches the current projection is a
    /// no-op (empty update, no dirty mark).
    pub fn replace_prose(&self, page_id: &str, html: &str) -> Result<Vec<u8>, String> {
        self.replace_prose_checked(page_id, html, None).map(|(framed, _revision)| framed)
    }

    /// [`Self::replace_prose`] with an optional revision precondition (JP-513).
    /// The check runs inside the same transaction as the write, so no
    /// concurrent edit can land between the check and the write; a mismatch
    /// returns [`stale_write_error`] and writes nothing. Also returns the page's
    /// revision after the write, computed inside the transaction, so it
    /// certifies exactly what this call wrote and never a concurrent edit.
    pub fn replace_prose_checked(
        &self,
        page_id: &str,
        html: &str,
        check: Option<&RevisionCheck<'_>>,
    ) -> Result<(Vec<u8>, String), String> {
        let name = format!("prose:{page_id}");
        // Grab the fragment handle before opening the txn (`get_or_insert_*`
        // transacts; nesting deadlocks).
        let frag = self.doc.get_or_insert_xml_fragment(name.as_str());

        // Gate: validate + normalize before the tree reaches the Y.Doc (JP-328),
        // so a malformed node can't crash the client's NodeView reconciliation.
        let (mut blocks, fixes) = prose_validate::sanitize_blocks(prose_parse::html_to_blocks(html));
        if !fixes.is_empty() {
            log::info!(
                "prose_validate healed {} defect(s) seeding prose:{page_id}: {fixes:?}",
                fixes.len()
            );
        }
        if blocks.is_empty() {
            blocks.push(prose_parse::PmNode {
                node_type: "paragraph".to_string(),
                attrs: Vec::new(),
                children: Vec::new(),
            });
        }

        let mut txn = self.doc.transact_mut();
        let before = txn.before_state().clone();
        let len = frag.len(&txn);
        // The page as the reads see it: the live blocks, or (empty fragment)
        // the JSON projection the caller supplied.
        let live = (len > 0).then(|| prose_html::fragment_children_html(&frag, &txn));
        if let Some(check) = check {
            let current = match &live {
                Some(children) => children.concat(),
                None => check.empty_fallback.to_string(),
            };
            if prose_revision(&current) != check.expected {
                drop(txn);
                return Err(stale_write_error(check.expected));
            }
        }
        if len == 0 {
            // JP-338: FIRST seed of an empty fragment (a new `add_prose_page`, or
            // the first `set_prose` into the empty default page) — build the
            // **deterministic** lineage, identical to what a future re-hydration
            // (`json_prose_to_ydoc`) produces, so a client that caches this write
            // dedupes on merge instead of doubling. JP-468 tombstone guard: an
            // empty fragment can still carry the seed client's clocks
            // (select-all-delete tombstones the original seed in place), and a
            // same-id re-apply would dedupe into the tombstones — the page
            // comes up silently empty while the write reports success. When
            // the seed client already has history here, build under the doc's
            // own client id instead (there is a lineage; nothing to dedupe).
            if let Some((seed_client, update)) = deterministic_seed_update(page_id, &blocks) {
                if has_written(&txn, seed_client) {
                    for node in &blocks {
                        build_prose_node(&frag, &mut txn, node);
                    }
                } else {
                    let _ = txn.apply_update(update);
                }
            }
        } else {
            // Rewrite/edit of existing content (the live client-id is correct
            // here; the content already had a lineage). JP-441: a surgical trim
            // diff, NOT a clear+rebuild — tombstoning every child collapses
            // collaborating editors' relative-position carets to doc-end
            // (y-prosemirror can't map a selection through a fully-replaced
            // fragment) and makes the concurrent-edit blast radius the whole
            // page. Both comparison sides go through the SAME serializer: the
            // round-trip fixed point makes an unchanged block byte-equal, so
            // trimming the common prefix/suffix and splicing only the middle
            // window leaves every untouched block's CRDT items alive. Worst
            // case (nothing in common) degrades to the old full rewrite; a
            // page whose blocks just gained ids (first fill of a legacy
            // id-less page) is exactly that one-time worst case.
            let live = live.unwrap_or_default();
            let incoming = blocks_children_html(&blocks);
            let (old_len, new_len) = (live.len(), incoming.len());
            let mut prefix = 0usize;
            while prefix < old_len && prefix < new_len && live[prefix] == incoming[prefix] {
                prefix += 1;
            }
            let mut suffix = 0usize;
            while suffix < old_len - prefix
                && suffix < new_len - prefix
                && live[old_len - 1 - suffix] == incoming[new_len - 1 - suffix]
            {
                suffix += 1;
            }
            if prefix == old_len && prefix == new_len {
                // Zero-diff: the page already projects to exactly this HTML.
                // Skip the mutation AND the dirty mark (nothing to flatten);
                // return the framed empty update so callers' broadcast path
                // stays uniform (clients apply it as a no-op).
                let revision = prose_revision(&live.concat());
                let update = txn.encode_state_as_update_v1(&before);
                drop(txn);
                return Ok((protocol::frame_update(update), revision));
            }
            prose_block::splice(
                &frag,
                &mut txn,
                &[],
                prefix as u32,
                (old_len - suffix - prefix) as u32,
                &blocks[prefix..new_len - suffix],
            );
        }
        let revision = prose_revision(&prose_html::fragment_to_html(&frag, &txn));
        let update = txn.encode_state_as_update_v1(&before);
        drop(txn);
        self.dirty.store(true, Ordering::Relaxed);
        Ok((protocol::frame_update(update), revision))
    }

    /// Change single blocks of a page, and nothing between them. The changes are in order.
    fn change_prose(&self, page_id: &str, changes: Vec<left_out::Change>) -> Result<(), String> {
        let frag = self.doc.get_or_insert_xml_fragment(format!("prose:{page_id}").as_str());
        if frag.len(&self.doc.transact()) == 0 {
            // A first text is written like any other.
            let comes: Vec<prose_parse::PmNode> = changes.into_iter().flat_map(|change| change.comes).collect();
            return if comes.is_empty() { Ok(()) } else { self.replace_prose(page_id, &prose_ids::blocks_to_html(&comes)).map(drop) };
        }
        let mut txn = self.doc.transact_mut();
        for left_out::Change { at, goes, comes } in changes.iter().rev() {
            prose_block::splice(&frag, &mut txn, &[], *at as u32, u32::from(*goes), comes);
        }
        drop(txn);
        self.dirty.store(true, Ordering::Relaxed);
        Ok(())
    }

    /// Anchored, block-level prose write (JP-239): replace only the block(s)
    /// matching `target` (through `until`, if given) with `html`, in one
    /// transaction. Targets resolve by text anchor and/or durable id
    /// ([`TargetSpec`], JP-432 Pillar C). Returns the framed CRDT delta to
    /// broadcast; marks dirty. An `Err` (no match / ambiguous / bad range)
    /// leaves the live fragment untouched — the delta touches only the changed
    /// blocks, so a concurrent edit elsewhere on the page is preserved. See
    /// [`prose_block`].
    pub fn replace_prose_block(
        &self,
        page_id: &str,
        target: prose_block::TargetSpec<'_>,
        until: Option<prose_block::TargetSpec<'_>>,
        html: &str,
        mint: Option<&mut dyn FnMut() -> String>,
    ) -> Result<Vec<u8>, String> {
        self.replace_prose_block_with_ids(page_id, target, until, html, mint).map(|(framed, _)| framed)
    }

    /// [`Self::replace_prose_block`], also returning the durable id each written
    /// top-level block carries, for the MCP tool layer's `fixes` (DSK-67).
    pub fn replace_prose_block_with_ids(
        &self,
        page_id: &str,
        target: prose_block::TargetSpec<'_>,
        until: Option<prose_block::TargetSpec<'_>>,
        html: &str,
        mint: Option<&mut dyn FnMut() -> String>,
    ) -> Result<(Vec<u8>, Vec<Option<String>>), String> {
        let name = format!("prose:{page_id}");
        let frag = self.doc.get_or_insert_xml_fragment(name.as_str());
        let mut txn = self.doc.transact_mut();
        let before = txn.before_state().clone();
        let ids = prose_block::replace_block_in_fragment_with_ids(&frag, &mut txn, target, until, html, mint)?;
        let update = txn.encode_state_as_update_v1(&before);
        drop(txn);
        self.dirty.store(true, Ordering::Relaxed);
        Ok((protocol::frame_update(update), ids))
    }

    /// Anchored, **additive** prose write (JP-435): insert `html` as a structural
    /// sibling of the block matching `anchor`, on `side`. Returns the framed CRDT
    /// delta to broadcast; marks dirty. An `Err` (no match / ambiguous) leaves the
    /// live fragment untouched, and the delta touches only the inserted blocks, so
    /// a concurrent edit elsewhere on the page is preserved. See [`prose_block`].
    pub fn insert_prose_block(
        &self,
        page_id: &str,
        target: prose_block::TargetSpec<'_>,
        side: prose_block::InsertSide,
        html: &str,
        mint: Option<&mut dyn FnMut() -> String>,
    ) -> Result<Vec<u8>, String> {
        self.insert_prose_block_with_ids(page_id, target, side, html, mint).map(|(framed, _)| framed)
    }

    /// [`Self::insert_prose_block`], also returning the durable id each inserted
    /// block carries, for the MCP tool layer's `fixes` (DSK-67).
    pub fn insert_prose_block_with_ids(
        &self,
        page_id: &str,
        target: prose_block::TargetSpec<'_>,
        side: prose_block::InsertSide,
        html: &str,
        mint: Option<&mut dyn FnMut() -> String>,
    ) -> Result<(Vec<u8>, Vec<Option<String>>), String> {
        let name = format!("prose:{page_id}");
        let frag = self.doc.get_or_insert_xml_fragment(name.as_str());
        let mut txn = self.doc.transact_mut();
        let before = txn.before_state().clone();
        let ids = prose_block::insert_block_in_fragment_with_ids(&frag, &mut txn, target, side, html, mint)?;
        let update = txn.encode_state_as_update_v1(&before);
        drop(txn);
        self.dirty.store(true, Ordering::Relaxed);
        Ok((protocol::frame_update(update), ids))
    }

    /// Anchored, structural delete (JP-435 / B4): remove the block the `anchor`
    /// resolves to (a paragraph, a heading, a bullet; inside a list item that
    /// holds more, just that line unless `whole_item`; DSK-335), not just blank
    /// its text. Returns the framed CRDT delta; marks dirty. An `Err` leaves the
    /// live fragment untouched. See [`prose_block::delete_block_in_fragment`].
    pub fn delete_prose_block(
        &self,
        page_id: &str,
        target: prose_block::TargetSpec<'_>,
        whole_item: bool,
    ) -> Result<Vec<u8>, String> {
        let name = format!("prose:{page_id}");
        let frag = self.doc.get_or_insert_xml_fragment(name.as_str());
        let mut txn = self.doc.transact_mut();
        let before = txn.before_state().clone();
        prose_block::delete_block_in_fragment(&frag, &mut txn, target, whole_item)?;
        let update = txn.encode_state_as_update_v1(&before);
        drop(txn);
        self.dirty.store(true, Ordering::Relaxed);
        Ok(protocol::frame_update(update))
    }

    /// Anchored, structural move (JP-435 / B5): relocate the block `anchor`
    /// resolves to, placing it before/after the `target_anchor` block. Returns the
    /// framed CRDT delta; marks dirty. An `Err` leaves the live fragment untouched.
    pub fn move_prose_block(
        &self,
        page_id: &str,
        source: prose_block::TargetSpec<'_>,
        dest: prose_block::TargetSpec<'_>,
        side: prose_block::InsertSide,
    ) -> Result<Vec<u8>, String> {
        let name = format!("prose:{page_id}");
        let frag = self.doc.get_or_insert_xml_fragment(name.as_str());
        let mut txn = self.doc.transact_mut();
        let before = txn.before_state().clone();
        prose_block::move_block_in_fragment(&frag, &mut txn, source, dest, side)?;
        let update = txn.encode_state_as_update_v1(&before);
        drop(txn);
        self.dirty.store(true, Ordering::Relaxed);
        Ok(protocol::frame_update(update))
    }
}

/// Serialize `blocks` through a scratch fragment, one HTML string per block —
/// the incoming-side twin of [`prose_html::fragment_children_html`] for the
/// JP-441 trim diff. Uses the same build/serialize pair as the write path, so
/// an unchanged block compares byte-equal to its live counterpart.
fn blocks_children_html(blocks: &[prose_parse::PmNode]) -> Vec<String> {
    let doc = Doc::new();
    let frag = doc.get_or_insert_xml_fragment("prose:scratch");
    {
        let mut txn = doc.transact_mut();
        for b in blocks {
            build_prose_node(&frag, &mut txn, b);
        }
    }
    let txn = doc.transact();
    prose_html::fragment_children_html(&frag, &txn)
}

/// Append one PM node (and its subtree) to `parent`. Generic over the parent
/// kind (`XmlFragmentRef` at the root, `XmlElementRef` when recursing).
fn build_prose_node<P: XmlFragment>(parent: &P, txn: &mut TransactionMut, node: &prose_parse::PmNode) {
    let el = parent.push_back(txn, XmlElementPrelim::empty(node.node_type.as_str()));
    for (k, v) in &node.attrs {
        // Typed write (JP-326): mirror the JS types y-prosemirror stores, so
        // relay-authored and editor-authored nodes are indistinguishable to
        // the browser (a string "false" `checked` renders as a checked box).
        el.insert_attribute(txn, k.as_str(), prose_schema::typed_attr_any(&node.node_type, k, v));
    }
    build_prose_children(&el, txn, &node.children);
}

fn build_prose_children<P: XmlFragment>(
    parent: &P,
    txn: &mut TransactionMut,
    children: &[prose_parse::PmChild],
) {
    for child in children {
        match child {
            prose_parse::PmChild::Text { text, marks } => {
                if text.is_empty() {
                    continue;
                }
                let xtext = parent.push_back(txn, XmlTextPrelim::new(text.as_str()));
                if !marks.is_empty() {
                    // Format the whole inserted run at once — `len()` is in the
                    // doc's offset unit, so we never miscompute multibyte ranges.
                    let run_len = xtext.len(&*txn);
                    if run_len > 0 {
                        xtext.format(txn, 0, run_len, marks_to_attrs(marks));
                    }
                }
            }
            prose_parse::PmChild::Node(node) => build_prose_node(parent, txn, node),
        }
    }
}

/// A per-page, content-independent **bootstrap** client-id for deterministic
/// prose seeding (JP-319). FNV-1a over the page id — stable across builds and
/// hosts (unlike `DefaultHasher`), so any relay or client that seeds the same
/// page produces byte-identical CRDT items.
///
/// This is **not** a live-edit client-id and does **not** reintroduce the JP-172
/// collision class: it authors only deterministic, never-yet-live bootstrap
/// content, scoped to a single page within a single doc (page ids are unique per
/// doc); live editors keep their random ids. Its sole job is to make a re-seed —
/// a later rehydrate, or a client that cached the prior bootstrap in y-indexeddb
/// — DEDUPE on merge instead of concatenating (the lineage-churn fix).
/// Keep-first dedupe of a `shapeOrder`-style id sequence, dropping ids for which
/// `present` is false (orphans). JP-330: `shapeOrder` is a CRDT `Y.Array` (a
/// sequence, not a set), so non-idempotent seeding (re-hydration) or a
/// dual-origin merge can leave it with the same id twice while the `shapes`
/// `Y.Map` stays unique. Every consumer that surfaces order — flatten (persist),
/// `get_page` (agent read), hydration (re-seed) — routes through this so the
/// rendered/served/stored order is canonical regardless of the live array.
pub(crate) fn dedupe_order<'a>(
    ids: impl IntoIterator<Item = &'a str>,
    present: impl Fn(&str) -> bool,
) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    ids.into_iter()
        .filter(|id| present(id) && seen.insert(id.to_string()))
        .map(|id| id.to_string())
        .collect()
}

/// The deterministic seed identity for one `(page, canonical content)` pair.
///
/// JP-468: the identity covers the **content**, not just the page id. A
/// client id claims a clock sequence — two seeds that share an id MUST be
/// byte-identical or every peer holding the first one skips the second's
/// overlapping clocks and splices its tail at foreign origins (the mid-word
/// corruption this fixed). Deriving the id from the canonical serialization
/// keeps the JP-338 dedupe property (identical content → identical id →
/// byte-identical items) while making an *evolved* re-seed a distinct client:
/// the worst case becomes visible duplication, never a silent identity
/// collision.
///
/// SHA-256 (already in-tree for blob addressing / SigV4), truncated to the
/// 53-bit JS-safe `ClientID` space — a keyless FNV here would let a malicious
/// collaborator craft content whose seed identity collides with the current
/// one and corrupt the doc deliberately; pre-image cost is what matters, not
/// the truncated width.
fn deterministic_seed_client_id(page_id: &str, canonical_html: &str) -> u64 {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(page_id.as_bytes());
    hasher.update([0x1f]); // domain separator: page id vs content
    hasher.update(canonical_html.as_bytes());
    let digest = hasher.finalize();
    let mut eight = [0u8; 8];
    eight.copy_from_slice(&digest[..8]);
    // yrs `ClientID` is a 53-bit (JS-safe-integer) value — the top 11 bits must
    // be zero. Fold into the low 53 bits.
    u64::from_le_bytes(eight) & ((1u64 << 53) - 1)
}

/// Seed one prose page's `prose:<page_id>` fragment into `live`
/// **deterministically** (JP-319): build the blocks in a throwaway Doc whose
/// client-id is fixed by [`deterministic_seed_client_id`], encode it as an
/// update, and apply that to `live`. Because the seed's client-id + clocks +
/// content are fully determined by `(page_id, blocks)`, seeding identical
/// content always yields identical CRDT items — so when two independently-seeded
/// copies meet (a relay rehydrate vs a client's cached bootstrap) they dedupe
/// rather than doubling. Re-applying the same seed is a no-op.
fn seed_prose_deterministic(live: &Doc, page_id: &str, blocks: &[prose_parse::PmNode]) {
    let Some((seed_client, update)) = deterministic_seed_update(page_id, blocks) else {
        return;
    };
    // Tombstone guard (JP-468, review finding): an EMPTY fragment can still
    // carry this seed client's clocks — select-all-delete leaves the original
    // seed items tombstoned in place. Re-applying a same-id seed there dedupes
    // into the tombstones and the page comes up silently empty. When the seed
    // client already has history in this doc, build under the doc's own client
    // id instead — the doc demonstrably has a lineage, so there is no
    // independent-seeder dedupe left to preserve.
    if has_written(&live.transact(), seed_client) {
        let frag = live.get_or_insert_xml_fragment(format!("prose:{page_id}").as_str());
        let mut txn = live.transact_mut();
        for node in blocks {
            build_prose_node(&frag, &mut txn, node);
        }
    } else {
        let _ = live.transact_mut().apply_update(update);
    }
}

/// Whether the document has anything of this client. Its clock doesn't tell: that
/// is where the client's first gap starts, and a stored document can have one.
fn has_written(txn: &impl ReadTxn, client: u64) -> bool {
    txn.state_vector().contains_client(&yrs::ClientID::new(client))
}

/// Build the deterministic seed **update** for a page's prose (the shared core of
/// [`seed_prose_deterministic`]): author the blocks in a throwaway `Doc` whose
/// client-id is fixed by [`deterministic_seed_client_id`], then encode the full
/// state as a v1 update. Applying it to an **empty** `prose:<page_id>` fragment —
/// on any relay or client — yields byte-identical CRDT items, so independent
/// seeders dedupe on merge instead of doubling. Returned (rather than applied),
/// alongside the seed client id, so callers can apply it inside their own
/// transaction (JP-338: `replace_prose`'s first-seed) and run the tombstone
/// guard first. `None` only on a malformed (undecodable) update, which never
/// happens for content we just built.
///
/// **Canonicalize-then-build (JP-468, review finding):** the CRDT items must
/// be a pure function of the CANONICAL form, not of whichever HTML variant
/// reached us — parsing raw vs canonical HTML yields structurally different
/// blocks with identical projections (`SKIP_ATTR_DEFAULTS` keeps an explicit
/// `colspan="1"` on parse but omits it on serialize; attr order follows the
/// input). Same projection + different items + one shared id is exactly the
/// same-id/different-items collision again. So: serialize the incoming
/// blocks, re-parse that, build items from the re-parse, and derive the id
/// from the re-serialized fixed point.
fn deterministic_seed_update(
    page_id: &str,
    blocks: &[prose_parse::PmNode],
) -> Option<(u64, yrs::Update)> {
    use yrs::updates::decoder::Decode;
    let first_pass: String = blocks_children_html(blocks).concat();
    let (canonical, _fixes) =
        prose_validate::sanitize_blocks(prose_parse::html_to_blocks(&first_pass));
    let canonical_html: String = blocks_children_html(&canonical).concat();
    let seed_client = deterministic_seed_client_id(page_id, &canonical_html);
    let seed = Doc::with_client_id(seed_client);
    let frag = seed.get_or_insert_xml_fragment(format!("prose:{page_id}").as_str());
    {
        let mut txn = seed.transact_mut();
        for node in &canonical {
            build_prose_node(&frag, &mut txn, node);
        }
    }
    let update = seed
        .transact()
        .encode_state_as_update_v1(&yrs::StateVector::default());
    yrs::Update::decode_v1(&update).ok().map(|u| (seed_client, u))
}

/// JP-338 self-heal: if a `prose:<id>` fragment is the body concatenated **exactly
/// twice** — the write-vs-hydrate lineage-merge signature — drop the duplicate
/// half. Returns whether it collapsed.
///
/// **Strict**: fires only on an exact full-fragment 2× repetition — an even
/// top-level child count where the first half serializes byte-identically to the
/// second. Never a per-block dedup, so prose that legitimately repeats a paragraph
/// is left untouched. The delete is a normal CRDT op, so whoever runs it (relay on
/// hydrate, or a client after sync) propagates the repair to every peer.
pub(crate) fn collapse_doubled_prose(frag: &XmlFragmentRef, txn: &mut TransactionMut) -> bool {
    let n = frag.len(txn);
    // Require ≥2 blocks per half (n ≥ 4): the real bug doubles a whole multi-block
    // page body, while two identical *single* paragraphs (n == 2) are plausibly
    // intentional — never collapse those.
    if n < 4 || n % 2 != 0 {
        return false;
    }
    let half = n / 2;
    let first = prose_html::fragment_children_range_to_html(frag, txn, 0, half);
    if first.is_empty() {
        return false;
    }
    let second = prose_html::fragment_children_range_to_html(frag, txn, half, n);
    if first != second {
        return false;
    }
    frag.remove_range(txn, half, half);
    true
}

/// Collapse any doubled `prose:*` fragments in `doc` in place (JP-338 self-heal on
/// hydrate). Returns whether anything changed — the caller marks the handle dirty
/// so the next snapshot rewrites the repaired state. Repairs a doc whose persisted
/// `richTextPages` content was already doubled (it hydrates doubled, then heals).
fn heal_doubled_prose_in(doc: &Doc) -> bool {
    let names: Vec<String> = {
        let txn = doc.transact();
        txn.root_refs()
            .map(|(name, _)| name)
            .filter(|name| name.starts_with("prose:"))
            .map(String::from)
            .collect()
    };
    let mut healed = false;
    for name in names {
        let frag = doc.get_or_insert_xml_fragment(name.as_str());
        let mut txn = doc.transact_mut();
        if collapse_doubled_prose(&frag, &mut txn) {
            healed = true;
        }
    }
    healed
}

/// All of a run's marks as one Yjs formatting attribute set: boolean marks →
/// `true`, `link` → `{ href }` (matching the read side's `link_href`).
fn marks_to_attrs(marks: &[prose_parse::PmMark]) -> Attrs {
    let mut attrs = Attrs::new();
    for m in marks {
        // A mark with an href (`link`) or allowlisted attrs (a highlight /
        // textStyle `color` — JP-432) is stored as a `Map` keyed by the PM attr
        // name (`href` / `color`); a bare boolean mark stays `true`.
        let value = if m.href.is_some() || !m.attrs.is_empty() {
            let mut map: std::collections::HashMap<String, Any> = std::collections::HashMap::new();
            if let Some(href) = &m.href {
                map.insert("href".to_string(), Any::String(href.as_str().into()));
            }
            for (k, v) in &m.attrs {
                map.insert(k.clone(), Any::String(v.as_str().into()));
            }
            Any::Map(Arc::new(map))
        } else {
            Any::Bool(true)
        };
        attrs.insert(Arc::from(m.name.as_str()), value);
    }
    attrs
}

/// A resident document's key: its workspace and its id.
type DocKey = (WorkspaceId, DocId);

/// In-memory registry of active-document Y.Docs, keyed by `(workspace, doc)`.
///
/// Entries are pure caches: created on demand (hydrated from the snapshot)
/// and evicted by the WS server when no connected client references the doc.
/// Liveness is owned by the server's client table — this type holds no
/// refcount of its own, which keeps eviction race-free against the
/// connect/disconnect path.
///
/// Hydrating a document can take a while (decoding its sidecar, building
/// every page), so it runs outside the map's lock: one document's hydration
/// holds up no read, hydration or eviction of another. The callers of one
/// document take turns instead, on a turn of its own, as every caller did on
/// the map's lock before: the first hydrates and the others wait for it and
/// share its handle, and a read or an eviction of a document waits for a
/// hydration of it under way. A write that asked whether the document is
/// open during its hydration then reaches the live document, rather than
/// the stored body the hydration had already read.
///
/// Lock order: a document's turn, then `turns`, then `docs`. None of them is
/// taken while one later in that order is held. Giving a turn back takes
/// `turns`, so no guard on `docs` may be alive when a [`Turn`] drops: a
/// function holding a turn reads and changes the map in calls and statements
/// of their own ([`Self::resident`], [`Self::put_in`]), never in its last
/// expression, whose temporaries Rust 2021 drops after the function's
/// locals. The document store calls in holding a document's save lock (a
/// delete's [`Self::evict`], a snapshot's [`Self::is_current`]), so that lock
/// comes before all of these, and no hydration takes it. A handle's snapshot
/// lock comes first of all: a snapshot writes holding it and then the save
/// lock, and a close decides holding it and then the turn
/// ([`Self::close_if_unchanged`]). Holding the turn, the close also reads
/// the server's client map, which it only tries, never waits for.
#[derive(Default)]
pub struct DocRegistry {
    docs: RwLock<HashMap<DocKey, Arc<DocHandle>>>,
    /// The turn of each document a caller holds: one hydrating it, or one
    /// waiting for that hydration. A turn is in the map exactly while a
    /// caller holds a copy of it ([`Turn`]); copies are taken and given back
    /// only under this lock, so the last caller out removes it.
    turns: Mutex<HashMap<DocKey, Arc<Mutex<()>>>>,
    /// Tests only: told of each hydration (`"hydrate"`), of each caller
    /// about to wait for another's turn on a document (`"wait"`), of each
    /// turn given back (`"give-back"`), of each listing holding the turns
    /// (`"listing"`) and of each close that found the document unused
    /// (`"closing"`), so a test can hold one while it does other things
    /// ([`Self::at`]).
    #[cfg(test)]
    hook: Mutex<Option<RegistryHook>>,
}

/// A test's hook at the points of [`DocRegistry::at`].
#[cfg(test)]
type RegistryHook = Arc<dyn Fn(&str, &DocId) + Send + Sync>;

/// A caller's copy of a document's turn ([`DocRegistry::turns`]), given back
/// when it's dropped, by a panic too.
struct Turn<'r> {
    registry: &'r DocRegistry,
    key: &'r DocKey,
    turn: Option<Arc<Mutex<()>>>,
}

impl Turn<'_> {
    /// Wait for the turn, and take it. The poison of a caller that panicked
    /// holding it is ignored: a hydration that panicked had put nothing in.
    fn take(&self) -> MutexGuard<'_, ()> {
        let turn = self.turn.as_ref().expect("a turn is held until it's dropped");
        match turn.try_lock() {
            Ok(taken) => taken,
            Err(TryLockError::Poisoned(poisoned)) => poisoned.into_inner(),
            Err(TryLockError::WouldBlock) => {
                self.registry.at("wait", &self.key.1);
                turn.lock().unwrap_or_else(PoisonError::into_inner)
            }
        }
    }
}

impl Drop for Turn<'_> {
    fn drop(&mut self) {
        if let Some(turn) = self.turn.take() {
            self.registry.give_back(self.key, turn);
        }
    }
}

impl DocRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// A named point in a hydration, where a test can hold or fail it. Does
    /// nothing outside tests.
    #[cfg(test)]
    fn at(&self, point: &str, doc_id: &DocId) {
        let hook = self.hook.lock().unwrap_or_else(PoisonError::into_inner).clone();
        if let Some(hook) = hook {
            hook(point, doc_id);
        }
    }

    /// See the test build's [`Self::at`].
    #[cfg(not(test))]
    #[inline(always)]
    fn at(&self, _point: &str, _doc_id: &DocId) {}

    /// The map, to read. A poisoned lock is recovered: each change to the map
    /// is one call, so a panic can't leave it half-changed, and passing the
    /// poison on would only fail every later caller, the sweeper included.
    fn docs(&self) -> RwLockReadGuard<'_, HashMap<DocKey, Arc<DocHandle>>> {
        self.docs.read().unwrap_or_else(PoisonError::into_inner)
    }

    /// The map, to change. See [`Self::docs`] for a poisoned lock.
    fn docs_mut(&self) -> RwLockWriteGuard<'_, HashMap<DocKey, Arc<DocHandle>>> {
        self.docs.write().unwrap_or_else(PoisonError::into_inner)
    }

    /// The turns. See [`Self::docs`] for a poisoned lock.
    fn turns(&self) -> MutexGuard<'_, HashMap<DocKey, Arc<Mutex<()>>>> {
        self.turns.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// A copy of the document's turn, made if no caller holds one.
    fn turn<'r>(&'r self, key: &'r DocKey) -> Turn<'r> {
        let turn = Arc::clone(self.turns().entry(key.clone()).or_default());
        Turn { registry: self, key, turn: Some(turn) }
    }

    /// A copy of the document's turn if a caller holds one: a hydration of it
    /// is under way.
    fn turn_under_way<'r>(&'r self, key: &'r DocKey) -> Option<Turn<'r>> {
        let turn = self.turns().get(key).map(Arc::clone)?;
        Some(Turn { registry: self, key, turn: Some(turn) })
    }

    /// Give back a copy of a turn, and remove the turn if it was the last.
    fn give_back(&self, key: &DocKey, turn: Arc<Mutex<()>>) {
        self.at("give-back", &key.1);
        let mut turns = self.turns();
        // Exact: copies are only made and dropped under this lock. Two are
        // the map's and this one.
        if Arc::strong_count(&turn) == 2 && turns.get(key).is_some_and(|held| Arc::ptr_eq(held, &turn)) {
            turns.remove(key);
        }
        drop(turn);
    }

    /// Return the handle for `(ws, doc_id)` if one is already resident. A
    /// hydration of it under way is waited for, and its handle returned.
    pub fn get(&self, ws: &WorkspaceId, doc_id: &DocId) -> Option<Arc<DocHandle>> {
        let key = (ws.clone(), doc_id.clone());
        if let Some(handle) = self.resident(&key) {
            return Some(handle);
        }
        if let Some(under_way) = self.turn_under_way(&key) {
            drop(under_way.take());
        }
        // Read again, also with no turn: a hydration that has just ended put
        // its handle in before giving its turn back.
        self.resident(&key)
    }

    /// The handle of `key`, if one is in. The map's lock is taken and let go
    /// within this call (see the lock order on [`DocRegistry`]).
    fn resident(&self, key: &DocKey) -> Option<Arc<DocHandle>> {
        self.docs().get(key).cloned()
    }

    /// Put `hydrated` in for `key`, unless a handle is in already, and return
    /// the one in. The map's lock is taken and let go within this call, so a
    /// caller's turn is given back after it with no lock on the map.
    fn put_in(&self, key: &DocKey, hydrated: Arc<DocHandle>) -> Arc<DocHandle> {
        Arc::clone(self.docs_mut().entry(key.clone()).or_insert(hydrated))
    }

    /// Return the resident handle, or hydrate one from `doc_json` (preferring
    /// the binary sidecar `ydoc_bin` when current, JP-108) and insert it.
    /// Idempotent: concurrent callers share the first hydration. Only the
    /// document's turn is held while it runs, not the registry's lock.
    pub fn ensure(
        &self,
        ws: &WorkspaceId,
        doc_id: &DocId,
        doc_json: &Value,
        ydoc_bin: Option<&[u8]>,
        poison_guard: bool,
    ) -> Arc<DocHandle> {
        let opened = self.open(ws, doc_id, || {
            Ok::<_, std::convert::Infallible>(DocHandle::hydrate(doc_json, ydoc_bin, poison_guard))
        });
        match opened {
            Ok(handle) => handle,
            Err(never) => match never {},
        }
    }

    /// [`Self::ensure`] for a document whose stored body and sidecar `load`
    /// reads, only if no handle is resident, and only once the document's turn
    /// is held. An eviction waits for a turn held ([`Self::evict`]), so one
    /// made after a document's body is removed leaves no handle of it: a
    /// hydration ends before it and is dropped, or starts after it and finds
    /// no body. Read before the turn, a body could go in after the eviction.
    /// A delete evicts holding the document's save lock, so `load` must not
    /// take it.
    pub fn ensure_loaded<E>(
        &self,
        ws: &WorkspaceId,
        doc_id: &DocId,
        poison_guard: bool,
        load: impl FnOnce() -> Result<(Value, Option<Vec<u8>>), E>,
    ) -> Result<Arc<DocHandle>, E> {
        self.open(ws, doc_id, || {
            let (doc_json, ydoc_bin) = load()?;
            Ok(DocHandle::hydrate(&doc_json, ydoc_bin.as_deref(), poison_guard))
        })
    }

    /// The resident handle of `(ws, doc_id)`, or the one `hydrate` makes, put
    /// in. Idempotent: concurrent callers share the first hydration. Only the
    /// document's turn is held while `hydrate` runs, not the registry's lock.
    fn open<E>(
        &self,
        ws: &WorkspaceId,
        doc_id: &DocId,
        hydrate: impl FnOnce() -> Result<DocHandle, E>,
    ) -> Result<Arc<DocHandle>, E> {
        let key = (ws.clone(), doc_id.clone());
        if let Some(handle) = self.resident(&key) {
            return Ok(handle);
        }
        let turn = self.turn(&key);
        let _turn = turn.take();
        // A caller before us in the turn hydrated it.
        if let Some(handle) = self.resident(&key) {
            return Ok(handle);
        }
        self.at("hydrate", doc_id);
        let hydrated = Arc::new(hydrate()?);
        // Not the map's guard itself as the last expression: it would outlive
        // `turn`, whose drop takes `turns` (see the lock order).
        Ok(self.put_in(&key, hydrated))
    }

    /// Tell `hook` of the points of [`Self::at`], from a test of another
    /// module.
    #[cfg(test)]
    pub(crate) fn set_hook(&self, hook: impl Fn(&str, &DocId) + Send + Sync + 'static) {
        *self.hook.lock().unwrap_or_else(PoisonError::into_inner) = Some(Arc::new(hook));
    }

    /// Drop the handle for `(ws, doc_id)`. Called by the server once the last
    /// client on the doc disconnects (the server snapshots it first, JP-36).
    /// A hydration of it under way is waited for, and its handle dropped as
    /// well: a document evicted to be opened afresh (its open page deleted,
    /// say) mustn't keep a handle hydrated from the body before the change.
    pub fn evict(&self, ws: &WorkspaceId, doc_id: &DocId) {
        let key = (ws.clone(), doc_id.clone());
        let under_way = self.turn_under_way(&key);
        let _turn = under_way.as_ref().map(Turn::take);
        self.docs_mut().remove(&key);
    }

    /// Drop `handle`, the resident handle of `(ws, doc_id)`, if nothing uses
    /// it and it is unchanged since its last written snapshot (its dirty flag
    /// isn't set). Decided holding the handle's snapshot lock, so a snapshot
    /// that took the flag has written by then or put the flag back, and then
    /// the document's turn, so no opening of it lands meanwhile. `unused`
    /// says, holding both, that nothing uses the document, and what it
    /// returns is held until the handle is gone: the server's client map,
    /// read, so a client joining waits for the close and then opens the
    /// document afresh. One in use stays open for its user, and one that
    /// changed for the caller to flush again.
    pub fn close_if_unchanged<Unused>(
        &self,
        ws: &WorkspaceId,
        doc_id: &DocId,
        handle: &Arc<DocHandle>,
        unused: impl FnOnce() -> Option<Unused>,
    ) -> Closing {
        let _no_snapshot = handle.snapshot_guard();
        let key = (ws.clone(), doc_id.clone());
        let turn = self.turn(&key);
        let _turn = turn.take();
        if !self.resident(&key).is_some_and(|open| Arc::ptr_eq(&open, handle)) {
            return Closing::NotOpen;
        }
        let Some(_unused) = unused() else {
            return Closing::InUse;
        };
        self.at("closing", doc_id);
        if handle.is_dirty() {
            return Closing::Changed;
        }
        self.docs_mut().remove(&key);
        Closing::Closed
    }

    /// Whether `handle` is the resident handle of `(ws, doc_id)`, the
    /// document's live state: not one evicted that a caller still holds (one a
    /// sweep listed before its document was deleted, and maybe restored over
    /// its id since), which a snapshot mustn't write as the document's.
    pub fn is_current(&self, ws: &WorkspaceId, doc_id: &DocId, handle: &Arc<DocHandle>) -> bool {
        let key = (ws.clone(), doc_id.clone());
        self.docs().get(&key).is_some_and(|resident| Arc::ptr_eq(resident, handle))
    }

    /// Snapshot of all resident `(key, handle)` pairs, cloned under the read
    /// lock so the caller can iterate (and do I/O) without holding it. Used by
    /// the JP-36 snapshot sweeper. A document being hydrated is listed once
    /// it's in.
    pub fn entries(&self) -> Vec<((WorkspaceId, DocId), Arc<DocHandle>)> {
        self.docs()
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect()
    }

    /// The documents open, and those being opened. [`Self::entries`] lists a
    /// document only once its hydration is done, though its turn is taken
    /// from the start. A pass that must reach every document of a workspace
    /// (closing it), or leave alone those in use (the volume cache), lists
    /// these instead. Both maps are read under their locks at once, in the
    /// registry's lock order (the turns, then the map), so a hydration ending
    /// meanwhile is in one or the other.
    pub fn open_or_opening(&self) -> Vec<(WorkspaceId, DocId)> {
        let turns = self.turns();
        // Where a test can hold the listing, between the two locks.
        #[cfg(test)]
        self.at("listing", &DocId::from_http_path("listing".to_string()).expect("a valid id"));
        let docs = self.docs();
        let mut keys: Vec<DocKey> = docs.keys().cloned().collect();
        keys.extend(turns.keys().filter(|key| !docs.contains_key(*key)).cloned());
        keys
    }

    /// Number of resident docs. Exposed as `relay_active_docs_total` on
    /// `/metrics` (JP-404) — resident Y.Docs are the pod's main memory
    /// driver, so surge visibility keys off this count.
    pub fn len(&self) -> usize {
        self.docs().len()
    }

    #[allow(dead_code)]
    pub fn is_empty(&self) -> bool {
        self.docs().is_empty()
    }
}

/// What [`DocRegistry::close_if_unchanged`] did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Closing {
    /// The handle went: nothing used it, and it was unchanged since its last
    /// written snapshot.
    Closed,
    /// It changed since, and stays open, to be flushed again.
    Changed,
    /// Something uses it (a client joined to the document), and it stays
    /// open for that.
    InUse,
    /// It isn't the document's resident handle: none is, or another.
    NotOpen,
}

/// The live documents a store's delete closes: the handle goes, unsaved, once
/// a hydration of it under way has ended.
impl crate::server::documents::LiveDocuments for DocRegistry {
    fn close(&self, ws: &WorkspaceId, doc_id: &DocId) {
        self.evict(ws, doc_id);
    }
}

#[cfg(test)]
mod tests {
    use super::{
        binary, collapse_doubled_prose, hydration, prose_html, protocol, Closing, DocHandle, DocRegistry,
        TransactionMut, XmlFragmentRef, FRESH_SHAPE_WINDOW,
    };
    use serde_json::json;
    use std::sync::atomic::Ordering;
    use std::sync::Arc;
    use yrs::{Any, Array, Doc, Map, ReadTxn, Transact, XmlElementPrelim, XmlFragment, XmlTextPrelim};

    use crate::server::protocol::{DocId, WorkspaceId};

    /// A JSON body with one shape on its active page, at `server_version`.
    fn json_body(server_version: u64) -> serde_json::Value {
        json!({
            "id": "d", "serverVersion": server_version, "activePageId": "p1",
            "pages": {"p1": {"shapes": {"s1": {"id": "s1"}}, "shapeOrder": ["s1"]}}
        })
    }

    /// Write a paragraph in `prose:p1`.
    fn write_prose(doc: &Doc, text: &str) {
        let page = doc.get_or_insert_xml_fragment("prose:p1");
        page.push_back(&mut doc.transact_mut(), XmlElementPrelim::new("paragraph", [XmlTextPrelim::new(text).into()]));
    }

    fn prose_of(doc: &Doc) -> String {
        prose_html::fragment_to_html(&doc.get_or_insert_xml_fragment("prose:p1"), &doc.transact())
    }

    /// A binary sidecar carrying a `prose:p1` text the JSON body never has, so
    /// tests can tell which source hydration chose.
    fn binary_with_prose(server_version: u64, text: &str) -> Vec<u8> {
        let doc = Doc::new();
        write_prose(&doc, text);
        // Per-page surface (JP-340): carry the same shape `json_body` has on its
        // own `shapes:p1` so a *current* binary isn't a false poison-guard trigger
        // (0 binary shapes while JSON has N>0).
        let shapes = doc.get_or_insert_map("shapes:p1");
        let mut txn = doc.transact_mut();
        shapes.insert(&mut txn, "s1", yrs::Any::String("rect".into()));
        drop(txn);
        binary::encode_snapshot(server_version, &doc)
    }

    /// A binary sidecar with `server_version` and **no shapes** (only prose) —
    /// the poison signature when paired with a JSON body that has shapes.
    fn poisoned_binary(server_version: u64) -> Vec<u8> {
        let doc = Doc::new();
        write_prose(&doc, "orphan prose");
        binary::encode_snapshot(server_version, &doc)
    }

    /// A JSON body whose active page has no shapes, at `server_version`.
    fn empty_json_body(server_version: u64) -> serde_json::Value {
        json!({
            "id": "d", "serverVersion": server_version, "activePageId": "p1",
            "pages": {"p1": {"shapes": {}, "shapeOrder": []}}
        })
    }

    #[test]
    fn hydrate_prefers_binary_when_version_matches() {
        let handle =
            DocHandle::hydrate(&json_body(5), Some(&binary_with_prose(5, "from binary")), true);
        // Binary used → its prose is present (JSON hydration never creates it).
        assert_eq!(prose_of(&handle.doc), "<p>from binary</p>");
    }

    /// A binary sidecar whose `prose:p1` is a REAL `Y.XmlFragment` (paragraph +
    /// text) — the shape y-prosemirror produces. The Text-typed
    /// [`binary_with_prose`] fixture predates JP-468 and stays only for tests
    /// where the prose payload is a source marker, not a prose model.
    fn binary_with_fragment_prose(server_version: u64, text: &str) -> Vec<u8> {
        use yrs::{XmlElementPrelim, XmlFragment, XmlTextPrelim};
        let doc = Doc::new();
        let frag = doc.get_or_insert_xml_fragment("prose:p1");
        let shapes = doc.get_or_insert_map("shapes:p1");
        let mut txn = doc.transact_mut();
        let p = frag.push_back(&mut txn, XmlElementPrelim::empty("paragraph"));
        p.push_back(&mut txn, XmlTextPrelim::new(text));
        shapes.insert(&mut txn, "s1", yrs::Any::String("rect".into()));
        drop(txn);
        binary::encode_snapshot(server_version, &doc)
    }

    /// JP-468: a version-stale sidecar is no longer discarded — it stays the
    /// lineage base and the newer JSON is reconciled onto it as CRDT edits.
    /// Discarding it was the corruption: the JSON rebuild re-seeded evolved
    /// prose under the page's deterministic client id, colliding with every
    /// client room holding the original lineage.
    #[test]
    fn hydrate_stale_binary_keeps_prose_lineage_and_overlays_json() {
        // Binary tagged v4; JSON bumped to v7 by an out-of-band write that
        // ALSO rewrote the page's prose (the cold MCP write shape).
        let mut body = json_body(7);
        body["richTextPages"] = json!({
            "pages": {"p1": {"id": "p1", "name": "Notes", "content": "<p>updated over REST</p>", "order": 0}},
            "pageOrder": ["p1"],
            "activePageId": "p1"
        });
        let handle = DocHandle::hydrate(
            &body,
            Some(&binary_with_fragment_prose(4, "from binary")),
            true,
        );
        // Handles BEFORE the txn (`get_or_insert_*` transacts; nesting deadlocks).
        let shapes = handle.doc.get_or_insert_map("shapes:p1");
        let frag = handle.doc.get_or_insert_xml_fragment("prose:p1");
        let txn = handle.doc.transact();
        assert!(shapes.contains_key(&txn, "s1"), "JSON shapes reconciled");
        assert_eq!(
            prose_html::fragment_to_html(&frag, &txn),
            "<p>updated over REST</p>",
            "newer JSON prose must overlay the binary lineage"
        );
        drop(txn);
        // Force-dirty on stale: one sweep must re-stamp the sidecar with the
        // bumped version, or every future hydrate re-runs the overlay.
        assert!(handle.take_dirty(), "stale hydrate must mark dirty");
    }

    /// JP-468: an out-of-band bump whose body carries NO richTextPages (a
    /// rename, a share update, a legacy partial body) has no opinion on prose
    /// — the binary lineage's content survives verbatim. Absence never erases.
    #[test]
    fn hydrate_stale_binary_without_json_prose_keeps_binary_prose() {
        let handle = DocHandle::hydrate(
            &json_body(7),
            Some(&binary_with_fragment_prose(4, "from binary")),
            true,
        );
        // Handle BEFORE the txn (`get_or_insert_*` transacts; nesting deadlocks).
        let frag = handle.doc.get_or_insert_xml_fragment("prose:p1");
        let txn = handle.doc.transact();
        assert_eq!(
            prose_html::fragment_to_html(&frag, &txn),
            "<p>from binary</p>",
            "absent richTextPages container must not erase binary prose"
        );
    }

    #[test]
    fn hydrate_binary_backstop_fills_only_empty_prose_fragments() {
        use yrs::{Map, XmlElementPrelim, XmlFragment, XmlTextPrelim};
        // Binary sidecar: current version, has shapes (not poisoned), carries
        // prose for p1 — but NOT p2.
        let bin = {
            let doc = Doc::new();
            let shapes = doc.get_or_insert_map("shapes:p1");
            let frag = doc.get_or_insert_xml_fragment("prose:p1");
            let mut txn = doc.transact_mut();
            shapes.insert(&mut txn, "s1", yrs::Any::String("rect".into()));
            let p = frag.push_back(&mut txn, XmlElementPrelim::empty("paragraph"));
            p.push_back(&mut txn, XmlTextPrelim::new("from binary"));
            drop(txn);
            binary::encode_snapshot(9, &doc)
        };
        // JSON at a lower version → the binary wins, but it has richTextPages for
        // BOTH pages.
        let json = json!({
            "id": "d", "serverVersion": 1, "activePageId": "p1",
            "pages": {"p1": {"shapes": {"s1": {"id": "s1"}}, "shapeOrder": ["s1"]}},
            "richTextPages": { "pageOrder": ["p1", "p2"], "pages": {
                "p1": {"content": "<p>should not override</p>"},
                "p2": {"content": "<p>backstop fill</p>"}
            }}
        });
        let handle = DocHandle::hydrate(&json, Some(&bin), true);
        // JP-284 backstop: p1 keeps the binary's prose (NOT overridden by
        // richTextPages); p2 — empty in the binary — is filled from richTextPages.
        assert_eq!(handle.prose_html("p1").as_deref(), Some("<p>from binary</p>"));
        assert_eq!(handle.prose_html("p2").as_deref(), Some("<p>backstop fill</p>"));
    }

    #[test]
    fn prose_html_serializes_live_fragment() {
        use yrs::{XmlElementPrelim, XmlFragment, XmlTextPrelim};
        // A binary sidecar whose `prose:p1` is a real XmlFragment (paragraph +
        // text) — the shape y-prosemirror produces, unlike the plain-text
        // `binary_with_prose` helper.
        let bin = {
            let doc = Doc::new();
            let frag = doc.get_or_insert_xml_fragment("prose:p1");
            {
                let mut txn = doc.transact_mut();
                let p = frag.push_back(&mut txn, XmlElementPrelim::empty("paragraph"));
                p.push_back(&mut txn, XmlTextPrelim::new("Live prose"));
            }
            binary::encode_snapshot(9, &doc)
        };
        // JSON at a lower version → hydration uses the binary sidecar.
        let handle = DocHandle::hydrate(&empty_json_body(1), Some(&bin), false);
        assert_eq!(handle.prose_html("p1").as_deref(), Some("<p>Live prose</p>"));
        assert!(handle.prose_html("absent").is_none(), "no fragment → None (caller uses JSON)");
        assert_eq!(
            handle.prose_pages(),
            vec![("p1".to_string(), "<p>Live prose</p>".to_string())]
        );
    }

    #[test]
    fn replace_prose_round_trips_through_the_serializer() {
        // html → replace_prose (parse + rebuild fragment) → prose_html (read).
        // The write parser + read serializer share `prose_schema`, so the common
        // subset is stable.
        let cases = [
            "<p>Hello <strong>world</strong></p>",
            "<h2>Title</h2><p>body</p>",
            "<ul><li><p>a</p></li><li><p>b</p></li></ul>",
            "<pre><code>let x = 1;</code></pre>",
            r#"<p><a href="https://x.test/a?b=1">go</a></p>"#,
            "<p>a<br>b</p>",
            "<p><strong><em>both</em></strong></p>",
            "<p>a &lt; b &amp; c</p>",
            // JP-89 custom prose-helper nodes (byte-exact round-trip — the
            // serializer's deterministic attr order matches these inputs).
            r#"<p>see <span data-citation data-ref-id="knuth1997" data-label="(Knuth, 1997)">(Knuth, 1997)</span>.</p>"#,
            r#"<div data-bibliography data-bib-html="&lt;div&gt;Knuth, D.&lt;/div&gt;"></div>"#,
        ];
        for html in cases {
            let handle = DocHandle::hydrate(&empty_json_body(1), None, false);
            let framed = handle.replace_prose("p1", html).expect("replace_prose");
            assert!(!framed.is_empty(), "a framed delta is returned to broadcast");
            assert_eq!(handle.prose_html("p1").as_deref(), Some(html), "round-trip: {html}");
        }
    }

    #[test]
    fn jp338_first_seed_dedupes_with_rehydration() {
        // Root-cause regression (Stage 1a): a page's FIRST content-write (into an
        // empty fragment) must use the deterministic lineage, so a client that
        // cached the write and the relay's later re-hydration DEDUPE on merge
        // instead of doubling. Before the fix the write used the live client-id
        // (lineage L) and this merge doubled.
        use yrs::updates::decoder::Decode;
        use yrs::{StateVector, Update};
        let html = "<h1>Architecture</h1><p>body text</p>";

        // First write via replace_prose (empty fragment → deterministic seed).
        let writer = DocHandle::hydrate(&empty_json_body(1), None, false);
        writer.replace_prose("p1", html).unwrap();
        let cached = writer
            .doc
            .transact()
            .encode_state_as_update_v1(&StateVector::default());

        // Independent fresh hydration of the same content from richTextPages (D).
        let json = json!({
            "id": "d", "serverVersion": 1, "activePageId": "p1",
            "pages": {"p1": {"shapes": {}, "shapeOrder": []}},
            "richTextPages": {"pageOrder": ["p1"], "pages": {"p1": {"content": html}}}
        });
        let relay = DocHandle::hydrate(&json, None, false);

        // The cached write meets the re-hydrated relay (the reload merge).
        {
            let mut txn = relay.doc.transact_mut();
            txn.apply_update(Update::decode_v1(&cached).unwrap()).unwrap();
        }
        assert_eq!(
            relay.prose_html("p1").as_deref(),
            Some(html),
            "deterministic first-seed dedupes on rehydrate — single copy, not doubled"
        );
    }

    #[test]
    fn a_first_text_whose_client_has_blocks_past_a_gap_is_written_under_the_relays_own() {
        let html = "<p>Hello</p>";
        let (client, _) = super::deterministic_seed_update("p1", &super::prose_parse::html_to_blocks(html)).unwrap();
        // A stored document has this client's blocks but for the first: three that
        // were collected. Its state vector says it has none.
        let mut update = vec![1, 2];
        yrs::encoding::write::Write::write_var(&mut update, client);
        update.extend([0, 10, 1, 0, 3, 0]);
        let mut stored = binary::encode_snapshot(9, &Doc::new());
        stored.truncate(stored.len() - 2);
        stored.extend(update);

        let written = DocHandle::hydrate(&empty_json_body(1), Some(&stored), false);
        written.replace_prose("p1", html).unwrap();
        assert_eq!(written.prose_html("p1").as_deref(), Some(html));

        let mut json = empty_json_body(1);
        json["richTextPages"] = json!({"pageOrder": ["p1"], "pages": {"p1": {"content": html}}});
        let hydrated = DocHandle::hydrate(&json, Some(&stored), false);
        assert_eq!(hydrated.prose_html("p1").as_deref(), Some(html));
    }

    #[test]
    fn jp338_collapse_doubled_prose_heals_exact_double() {
        use yrs::{Xml, XmlElementPrelim, XmlFragment, XmlTextPrelim};
        let doc = Doc::new();
        let frag = doc.get_or_insert_xml_fragment("prose:p1");
        {
            let mut txn = doc.transact_mut();
            // body = [h1, p]; doubled = [h1, p, h1, p] (the observed signature).
            for _ in 0..2 {
                let h = frag.push_back(&mut txn, XmlElementPrelim::empty("heading"));
                h.insert_attribute(&mut txn, "level", "1");
                h.push_back(&mut txn, XmlTextPrelim::new("Title"));
                let p = frag.push_back(&mut txn, XmlElementPrelim::empty("paragraph"));
                p.push_back(&mut txn, XmlTextPrelim::new("body"));
            }
        }
        {
            let mut txn = doc.transact_mut();
            assert!(collapse_doubled_prose(&frag, &mut txn), "exact double collapses");
        }
        let txn = doc.transact();
        assert_eq!(
            prose_html::fragment_to_html(&frag, &txn),
            "<h1>Title</h1><p>body</p>",
            "duplicate half removed"
        );
    }

    #[test]
    fn jp338_collapse_is_strict_no_false_positives() {
        use yrs::{XmlElementPrelim, XmlFragment, XmlTextPrelim};
        let para = |frag: &XmlFragmentRef, txn: &mut TransactionMut, label: &str| {
            let p = frag.push_back(txn, XmlElementPrelim::empty("paragraph"));
            p.push_back(txn, XmlTextPrelim::new(label));
        };

        // Two identical SINGLE paragraphs (n == 2) — plausibly intentional; never
        // collapse (the ≥2-blocks-per-half guard).
        let doc = Doc::new();
        let frag = doc.get_or_insert_xml_fragment("prose:p1");
        {
            let mut txn = doc.transact_mut();
            para(&frag, &mut txn, "same");
            para(&frag, &mut txn, "same");
        }
        {
            let mut txn = doc.transact_mut();
            assert!(!collapse_doubled_prose(&frag, &mut txn), "n==2 is never collapsed");
        }

        // Halves differ ([A,B,A,C]) — not a clean double → untouched.
        let doc2 = Doc::new();
        let frag2 = doc2.get_or_insert_xml_fragment("prose:p2");
        {
            let mut txn = doc2.transact_mut();
            for label in ["A", "B", "A", "C"] {
                para(&frag2, &mut txn, label);
            }
        }
        {
            let mut txn = doc2.transact_mut();
            assert!(!collapse_doubled_prose(&frag2, &mut txn), "unequal halves untouched");
        }
    }

    #[test]
    fn jp338_hydration_heals_already_doubled_richtextpages() {
        // Repair path: a doc whose persisted prose is already `body+body` hydrates
        // doubled, then self-heals to a single copy (so the next snapshot is clean).
        let html = "<h1>Overview</h1><p>the body</p>";
        let doubled = format!("{html}{html}");
        let json = json!({
            "id": "d", "serverVersion": 1, "activePageId": "p1",
            "pages": {"p1": {"shapes": {}, "shapeOrder": []}},
            "richTextPages": {"pageOrder": ["p1"], "pages": {"p1": {"content": doubled}}}
        });
        let handle = DocHandle::hydrate(&json, None, false);
        assert_eq!(
            handle.prose_html("p1").as_deref(),
            Some(html),
            "doubled richTextPages hydrates, then heals to single"
        );
    }

    #[test]
    fn custom_prose_nodes_survive_hydration() {
        // The JP-89 collab-foundation regression, on the open-doc path: a doc
        // hydrated from stored JSON whose prose carries a citation + bibliography
        // must keep them in the live Y.Doc (seed → serialize), not degrade the
        // <span> to plain text or drop the <div>. This is the exact flow that
        // failed on staging once a doc went resident.
        let content = concat!(
            r#"<p>Sorting is deep <span data-citation data-ref-id="knuth1997" data-label="(Knuth, 1997)">(Knuth, 1997)</span>.</p>"#,
            r#"<div data-bibliography data-bib-html="&lt;div&gt;Knuth, D.&lt;/div&gt;"></div>"#
        );
        let json = json!({
            "id": "d", "serverVersion": 1, "activePageId": "p1",
            "pages": {"p1": {"shapes": {}, "shapeOrder": []}},
            "richTextPages": { "pageOrder": ["p1"], "pages": {
                "p1": {"content": content}
            }}
        });
        let handle = DocHandle::hydrate(&json, None, false);
        let html = handle.prose_html("p1").expect("p1 prose seeded");
        assert!(html.contains(r#"data-ref-id="knuth1997""#), "citation ref survives: {html}");
        assert!(html.contains(r#"data-label="(Knuth, 1997)""#), "citation label survives: {html}");
        assert!(html.contains(r#"<div data-bibliography data-bib-html="&lt;div&gt;Knuth, D.&lt;/div&gt;">"#), "bibliography survives: {html}");
    }

    #[test]
    fn replace_prose_empty_yields_single_paragraph() {
        let handle = DocHandle::hydrate(&empty_json_body(1), None, false);
        handle.replace_prose("p1", "   ").expect("replace_prose");
        assert_eq!(handle.prose_html("p1").as_deref(), Some("<p></p>"));
    }

    #[test]
    fn replace_prose_clears_prior_content() {
        let handle = DocHandle::hydrate(&empty_json_body(1), None, false);
        handle.replace_prose("p1", "<p>first</p><p>second</p>").unwrap();
        handle.replace_prose("p1", "<p>only</p>").unwrap();
        assert_eq!(handle.prose_html("p1").as_deref(), Some("<p>only</p>"));
    }

    // --- JP-441: whole-page rewrites are surgical (trim diff) ---
    //
    // Probe: freshly-built CRDT items carry their text content verbatim in the
    // lib0-v1 update, while deletes encode only clock ranges. So "unchanged
    // block text absent from the delta" proves the block's items were never
    // tombstoned+rebuilt — the exact property y-prosemirror caret anchors and
    // concurrent edits depend on.

    fn contains_subslice(hay: &[u8], needle: &[u8]) -> bool {
        hay.windows(needle.len()).any(|w| w == needle)
    }

    #[test]
    fn jp441_middle_edit_emits_a_surgical_delta() {
        let handle = DocHandle::hydrate(&empty_json_body(1), None, false);
        handle
            .replace_prose("p1", "<p>alpha untouched</p><p>old middle</p><p>omega untouched</p>")
            .unwrap();
        let framed = handle
            .replace_prose("p1", "<p>alpha untouched</p><p>NEW MIDDLE</p><p>omega untouched</p>")
            .unwrap();
        assert_eq!(
            handle.prose_html("p1").as_deref(),
            Some("<p>alpha untouched</p><p>NEW MIDDLE</p><p>omega untouched</p>")
        );
        assert!(contains_subslice(&framed, b"NEW MIDDLE"), "delta carries the changed block");
        assert!(
            !contains_subslice(&framed, b"alpha untouched"),
            "prefix block was rebuilt — the trim failed"
        );
        assert!(
            !contains_subslice(&framed, b"omega untouched"),
            "suffix block was rebuilt — the trim failed"
        );
    }

    #[test]
    fn jp441_table_edit_leaves_surrounding_prose_untouched() {
        // The motivating shape: edit_table rides replace_prose; only the table
        // (the changed middle window) may be rebuilt.
        let handle = DocHandle::hydrate(&empty_json_body(1), None, false);
        let page = |v: &str| {
            format!(
                "<p>before table</p><table><tr><th><p>K</p></th></tr>\
                 <tr><td><p>{v}</p></td></tr></table><p>after table</p>"
            )
        };
        handle.replace_prose("p1", &page("v1")).unwrap();
        let framed = handle.replace_prose("p1", &page("v2")).unwrap();
        assert!(contains_subslice(&framed, b"v2"), "delta carries the edited table");
        assert!(!contains_subslice(&framed, b"before table"), "prefix paragraph rebuilt");
        assert!(!contains_subslice(&framed, b"after table"), "suffix paragraph rebuilt");
    }

    #[test]
    fn jp441_insert_and_delete_windows_are_surgical() {
        let handle = DocHandle::hydrate(&empty_json_body(1), None, false);
        handle.replace_prose("p1", "<p>keep one</p><p>keep two</p>").unwrap();

        // Pure append: the prefix covers every existing block.
        let framed = handle
            .replace_prose("p1", "<p>keep one</p><p>keep two</p><p>appended</p>")
            .unwrap();
        assert!(contains_subslice(&framed, b"appended"));
        assert!(!contains_subslice(&framed, b"keep one"));
        assert!(!contains_subslice(&framed, b"keep two"));

        // Pure delete of a middle block: tombstones only — no content at all.
        let framed = handle
            .replace_prose("p1", "<p>keep one</p><p>appended</p>")
            .unwrap();
        assert_eq!(
            handle.prose_html("p1").as_deref(),
            Some("<p>keep one</p><p>appended</p>")
        );
        assert!(!contains_subslice(&framed, b"keep"), "delete window carried content");
        assert!(!contains_subslice(&framed, b"appended"), "suffix block rebuilt on delete");
    }

    #[test]
    fn jp441_noop_rewrite_is_empty_and_does_not_mark_dirty() {
        let html = "<h2>Stable</h2><p>unchanged body</p>";
        let handle = DocHandle::hydrate(&empty_json_body(1), None, false);
        handle.replace_prose("p1", html).unwrap();
        handle.dirty.store(false, Ordering::Relaxed);

        let framed = handle.replace_prose("p1", html).unwrap();
        assert_eq!(handle.prose_html("p1").as_deref(), Some(html));
        assert!(
            !handle.dirty.load(Ordering::Relaxed),
            "zero-diff must not schedule a snapshot flatten"
        );
        // The payload is the canonical empty update — byte-identical to
        // encoding a transaction that changed nothing.
        let empty = {
            let txn = handle.doc.transact_mut();
            let before = txn.before_state().clone();
            txn.encode_state_as_update_v1(&before)
        };
        assert_eq!(framed, protocol::frame_update(empty));
    }

    #[test]
    fn jp441_duplicate_blocks_still_converge() {
        // Three identical empty paragraphs — the trim window is ambiguous but
        // any choice converges to the same projection.
        let handle = DocHandle::hydrate(&empty_json_body(1), None, false);
        handle.replace_prose("p1", "<p></p><p></p><p></p>").unwrap();
        handle.replace_prose("p1", "<p></p><p>filled in</p><p></p>").unwrap();
        assert_eq!(
            handle.prose_html("p1").as_deref(),
            Some("<p></p><p>filled in</p><p></p>")
        );
    }

    // --- JP-319 prose-integrity repro (RED until the fix lands) ---
    //
    // These two tests pin the two faces of the MCP-page seeding bug. They are
    // expected to FAIL on `master` — they are the acceptance gate (2a): the fix
    // (relay node-validation gate + seed stabilization) turns them green.

    #[test]
    fn jp319_src_less_image_is_not_seeded_as_a_naked_atom() {
        // The client's image node parses only `img[src]` and is an atom (no
        // children). An `<img>` with no src seeds an `image` element with no
        // `src` attribute, which the client can't reconcile — ReactNodeView's
        // desc-tree walk throws "Cannot read properties of undefined (reading
        // 'children')" on open. The relay must not seed a src-less image atom
        // (drop it, or keep it as literal text — never a naked `image` node).
        let handle = DocHandle::hydrate(&empty_json_body(1), None, false);
        handle.replace_prose("p1", r#"<img alt="logo">"#).unwrap();
        let html = handle.prose_html("p1").unwrap_or_default();
        assert!(
            !html.contains("<img") || html.contains("src=\""),
            "a src-less <img> must not survive as a naked image atom, got: {html}"
        );
    }

    #[test]
    fn jp319_image_attrs_survive_the_mcp_round_trip() {
        // pre-test #6: an image must keep src + sizing + float across an MCP
        // HTML→Y.Doc→HTML round-trip. Dropping width/height/data-float reset the
        // image to inline on every MCP edit; `data-float` ↔ `float` is the
        // HTML↔PM name translation that makes the float survive.
        let handle = DocHandle::hydrate(&empty_json_body(1), None, false);
        let html = r#"<img src="blob:abc" alt="logo" width="300" height="120" data-float="left">"#;
        handle.replace_prose("p1", html).unwrap();
        assert_eq!(handle.prose_html("p1").as_deref(), Some(html));
    }

    #[test]
    fn jp319_2d_structural_blocks_round_trip() {
        // Callout / figure / gallery now round-trip through the relay instead of
        // being silently unwrapped (lossy). HTML↔PM attr translation: callout
        // `data-variant`↔`variant`, gallery `data-layout`↔`layout`; gallery
        // images are lifted out of the render-only `.gallery-items` wrapper.
        let cases = [
            r#"<div data-callout data-variant="warning"><p>heads up</p></div>"#,
            r#"<figure><img src="blob:x" alt="diagram"><figcaption>Fig 1</figcaption></figure>"#,
            r#"<div data-gallery data-layout="row"><div class="gallery-items"><img src="blob:a"><img src="blob:b"></div></div>"#,
        ];
        for html in cases {
            let handle = DocHandle::hydrate(&empty_json_body(1), None, false);
            handle.replace_prose("p1", html).unwrap();
            assert_eq!(handle.prose_html("p1").as_deref(), Some(html), "round-trip: {html}");
        }
    }

    #[test]
    fn jp495_file_ref_survives_the_flatten_round_trip() {
        // The JP-432 failure mode is a node that PARSES but doesn't survive
        // reserialize — it vanishes on the next flatten, taking the only
        // reference to its blob with it. Byte-identical is the bar.
        let handle = DocHandle::hydrate(&empty_json_body(1), None, false);
        let html = concat!(
            r#"<p><span data-file-ref data-blob-ref="blob://"#,
            "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            r#"" data-file-name="notes.pdf" data-mime-type="application/pdf" data-file-size="12345">notes.pdf</span></p>"#
        );
        handle.replace_prose("p1", html).unwrap();
        assert_eq!(handle.prose_html("p1").as_deref(), Some(html));
    }

    #[test]
    fn jp495_file_ref_keeps_its_blob_discoverable_by_the_reference_walk() {
        // The point of the URI form (JP-494): a chip's blob must be visible to
        // refcounting and the publish manifest. A bare hash in the attribute
        // would be invisible, and nothing would fail loudly — the bytes would
        // just be swept later.
        let hash = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        let handle = DocHandle::hydrate(&empty_json_body(1), None, false);
        handle
            .replace_prose(
                "p1",
                &format!(
                    r#"<p><span data-file-ref data-blob-ref="blob://{hash}" data-file-name="a.zip">a.zip</span></p>"#
                ),
            )
            .unwrap();
        let mut body = empty_json_body(1);
        handle.flatten_into(&mut body);
        let refs = crate::api::collect_blob_references(&body);
        assert!(refs.contains(&hash.to_string()), "chip blob not found by the walk: {refs:?}");
    }

    #[test]
    fn jp495_file_ref_spacing_is_preserved_mid_sentence() {
        // Inline atoms are whitespace-sensitive: missing the run-membership or
        // whitespace rules shows up as a swallowed or doubled space around the
        // chip, which no schema test would catch.
        let handle = DocHandle::hydrate(&empty_json_body(1), None, false);
        let html = concat!(
            r#"<p>see <span data-file-ref data-blob-ref="blob://"#,
            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            r#"" data-file-name="spec.pdf">spec.pdf</span> for details</p>"#
        );
        handle.replace_prose("p1", html).unwrap();
        assert_eq!(handle.prose_html("p1").as_deref(), Some(html));
    }

    #[test]
    fn jp495_file_ref_survives_inside_a_table_cell() {
        // The reason the node is inline rather than block (user's call): a block
        // node cannot live in a cell. This is the case that regressed for
        // fieldRef when the atom was missing from the inline-run list.
        let handle = DocHandle::hydrate(&empty_json_body(1), None, false);
        let html = concat!(
            // No `<tbody>`: the relay normalizes it away, so writing it here
            // would test that normalization rather than the chip.
            r#"<table><tr><td><p><span data-file-ref data-blob-ref="blob://"#,
            "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
            r#"" data-file-name="q3.xlsx">q3.xlsx</span></p></td></tr></table>"#
        );
        handle.replace_prose("p1", html).unwrap();
        assert_eq!(handle.prose_html("p1").as_deref(), Some(html));
    }

    #[test]
    fn dsk67_fixes_are_named_by_the_written_ids_only_when_the_blocks_line_up() {
        let html = "<p>Press <kbd>K</kbd></p><p>ok</p>";
        let ids = vec![Some("blk-a".to_string()), Some("blk-b".to_string())];
        let mut fixes = super::validate_prose_html(html);
        super::name_fix_blocks(&mut fixes, html, &ids);
        assert_eq!(fixes[0].block_id.as_deref(), Some("blk-a"));
        // The write merged or split blocks: the indexes no longer line up.
        let mut fixes = super::validate_prose_html(html);
        super::name_fix_blocks(&mut fixes, html, &ids[..1]);
        assert_eq!(fixes[0].block_id, None);
    }

    #[test]
    fn dsk67_a_fix_names_its_blocks_id_where_the_html_carries_one() {
        let fixes = super::validate_prose_html(concat!(
            r#"<p id="b1">Press <kbd>K</kbd></p>"#,
            r#"<p>no id <a href="javascript:x">l</a></p>"#,
        ));
        assert_eq!(fixes.len(), 2, "{fixes:?}");
        assert_eq!((fixes[0].path.as_str(), fixes[0].block_id.as_deref()), ("0/paragraph", Some("b1")));
        assert_eq!((fixes[1].path.as_str(), fixes[1].block_id.as_deref()), ("1/paragraph", None));
        let json = serde_json::to_value(&fixes).unwrap();
        assert_eq!(json[0]["blockId"], "b1");
        assert!(json[1].get("blockId").is_none());
    }

    #[test]
    fn jp328_validate_prose_html_reports_a_diff_for_malformed_input() {
        // `validate_prose_html` is what the MCP set_prose/add_prose_page tools
        // call to surface the `fixes` diff to the author. Clean HTML reports no
        // fixes; malformed HTML (a ragged table the gate rebuilds rectangular)
        // reports at least one.
        assert!(
            super::validate_prose_html("<p>clean</p>").is_empty(),
            "well-formed prose must report no fixes"
        );
        let fixes =
            super::validate_prose_html("<table><tr><td>a</td><td>b</td></tr><tr><td>c</td></tr></table>");
        assert!(
            !fixes.is_empty(),
            "a ragged table must be reported as a fix so the author sees the heal"
        );
    }

    #[test]
    fn jp514_validate_reports_parse_losses_aggregated_with_counts() {
        // What the parse could not represent reaches the writer as `fixes`,
        // one entry per element with a count, located like a structural fix.
        let fixes = super::validate_prose_html(concat!(
            "<p>Press <kbd>Ctrl</kbd>+<kbd>C</kbd></p>",
            "<p><span data-field data-name=\"owner\">typed</span></p>",
        ));
        let json = serde_json::to_value(&fixes).unwrap();
        assert_eq!(json.as_array().map(Vec::len), Some(2), "{json}");
        assert_eq!(json[0]["action"], "unwrapped_element");
        assert_eq!(json[0]["nodeType"], "<kbd>");
        assert_eq!(json[0]["count"], 2);
        assert_eq!(json[0]["path"], "0/paragraph");
        assert_eq!(json[1]["action"], "stripped_atom_text");
        assert_eq!(json[1]["nodeType"], "fieldRef");
        assert_eq!(json[1]["count"], 1);
        assert_eq!(json[1]["path"], "1/paragraph");

        // A structural fix is not aggregated, so it carries no count.
        let structural =
            super::validate_prose_html("<table><tr><td>a</td><td>b</td></tr><tr><td>c</td></tr></table>");
        let json = serde_json::to_value(&structural).unwrap();
        assert!(json[0].get("count").is_none(), "{json}");
    }

    #[test]
    fn jp319_2d_figure_without_image_degrades_safely() {
        // `figcaption` has no block group on the client — emitting one standalone
        // would crash. A <figure> with no usable <img> must degrade to its text,
        // never leave an orphan figcaption.
        let handle = DocHandle::hydrate(&empty_json_body(1), None, false);
        handle
            .replace_prose("p1", "<figure><figcaption>orphan</figcaption></figure>")
            .unwrap();
        let html = handle.prose_html("p1").unwrap_or_default();
        assert!(!html.contains("figcaption"), "no standalone figcaption, got: {html}");
    }

    #[test]
    fn jp319_json_seed_lineage_churn_does_not_duplicate_on_merge() {
        use yrs::updates::decoder::Decode;
        use yrs::{StateVector, Update};
        // The duplication root (report #1 / pre-test #7): a page seeded from the
        // SAME JSON into two independent Docs gets two random client-ids → two
        // CRDT lineages for identical content (JP-172 made client-id random). When
        // a client carrying the prior lineage syncs with a freshly-rehydrated
        // relay Doc, the fragments concatenate and the page doubles.
        let snapshot = json!({
            "id": "d",
            "richTextPages": { "pageOrder": ["rt1"], "pages": { "rt1": {"content": "<p>hello</p>"} } }
        });
        let doc_a = Doc::new();
        hydration::json_prose_to_ydoc(&snapshot, &doc_a);
        let doc_b = Doc::new();
        hydration::json_prose_to_ydoc(&snapshot, &doc_b);

        let update_a = doc_a
            .transact()
            .encode_state_as_update_v1(&StateVector::default());
        doc_b
            .transact_mut()
            .apply_update(Update::decode_v1(&update_a).unwrap())
            .unwrap();

        let f = doc_b.get_or_insert_xml_fragment("prose:rt1");
        let txn = doc_b.transact();
        let html = super::prose_html::fragment_to_html(&f, &txn);
        assert_eq!(
            html, "<p>hello</p>",
            "JSON-seed lineage churn must not duplicate identical content on merge, got: {html}"
        );
    }

    #[test]
    fn hydrate_uses_json_when_no_binary() {
        let handle = DocHandle::hydrate(&json_body(1), None, true);
        let shapes = handle.doc.get_or_insert_map("shapes:p1");
        assert!(shapes.contains_key(&handle.doc.transact(), "s1"));
    }

    #[test]
    fn poison_binary_zero_json_nonzero_prefers_json_and_self_heals() {
        // Current-version binary with 0 shapes, JSON snapshot with 1 → poison.
        let handle = DocHandle::hydrate(&json_body(5), Some(&poisoned_binary(5)), true);
        let shapes = handle.doc.get_or_insert_map("shapes:p1");
        // Rebuilt from JSON: the shape is present…
        assert!(shapes.contains_key(&handle.doc.transact(), "s1"), "rebuilt from JSON");
        // …and the poisoned binary's orphan prose was discarded.
        assert_eq!(prose_of(&handle.doc), "", "poisoned binary ignored");
        // Self-heal: handle is dirty so the next snapshot rewrites the sidecar.
        assert!(handle.take_dirty(), "poison heal marks the handle dirty");
    }

    #[test]
    fn both_empty_is_not_a_false_poison() {
        // Binary 0 shapes + JSON 0 shapes (a legitimate empty doc) → no trigger,
        // not dirtied. Uses the binary unchanged (prose present proves it).
        let handle = DocHandle::hydrate(&empty_json_body(5), Some(&poisoned_binary(5)), true);
        assert_eq!(prose_of(&handle.doc), "<p>orphan prose</p>", "empty-vs-empty serves the binary unchanged");
        assert!(!handle.take_dirty(), "no heal, no dirty");
    }

    #[test]
    fn binary_nonzero_json_empty_keeps_binary() {
        // Binary has the shape, JSON is empty → binary is authoritative, no
        // false trigger (the guard only fires on binary 0 / JSON N>0).
        let handle =
            DocHandle::hydrate(&empty_json_body(5), Some(&binary_with_prose(5, "live")), true);
        let shapes = handle.doc.get_or_insert_map("shapes:p1");
        assert!(shapes.contains_key(&handle.doc.transact(), "s1"), "binary shapes kept");
        assert_eq!(prose_of(&handle.doc), "<p>live</p>", "binary preferred");
    }

    #[test]
    fn poison_guard_off_serves_binary_empty() {
        // Flag disabled → the old behavior: a current 0-shape binary is served
        // even though JSON has shapes (proves the guard gates the new path).
        let handle = DocHandle::hydrate(&json_body(5), Some(&poisoned_binary(5)), false);
        // Served the empty binary, not the JSON (which has a shape on p1): the
        // all-pages count is 0. (Reads via shape_count so it can't be fooled by a
        // bare empty `shapes:p1` root the JSON path would have populated.)
        assert_eq!(handle.shape_count(), 0, "served empty binary");
        assert!(!handle.take_dirty(), "no heal when guard is off");
    }

    /// DSK-306: shapes first seen in the live document are fresh for ten
    /// minutes; ones it held when loaded, or put back as older, aren't, and
    /// neither is one never live here.
    #[test]
    fn shapes_drawn_live_are_fresh_for_ten_minutes() {
        use std::collections::HashSet;
        use std::time::{Duration, Instant};
        let doc = yrs::Doc::new();
        {
            let shapes = doc.get_or_insert_map("shapes:p1");
            let mut txn = doc.transact_mut();
            shapes.insert(&mut txn, "old", Any::from("x"));
        }
        let handle = DocHandle::from_decoded(doc, Some("p1".into()));
        let ids = |list: &[&str]| list.iter().map(|s| s.to_string()).collect::<HashSet<_>>();
        let shape = |id: &str| (id.to_string(), json!({ "id": id, "type": "rectangle", "x": 0, "y": 0, "width": 10, "height": 10 }));
        let t0 = Instant::now();
        assert!(!handle.all_shapes_fresh(&ids(&["old"]), t0, FRESH_SHAPE_WINDOW), "held when loaded");
        handle.insert_shapes("p1", &[shape("new")]).unwrap();
        handle.note_live_shapes(t0);
        assert!(handle.all_shapes_fresh(&ids(&["new"]), t0 + Duration::from_secs(60), FRESH_SHAPE_WINDOW));
        assert!(handle.all_shapes_fresh(&ids(&["new"]), t0 + FRESH_SHAPE_WINDOW, FRESH_SHAPE_WINDOW), "up to the window");
        assert!(!handle.all_shapes_fresh(&ids(&["new"]), t0 + FRESH_SHAPE_WINDOW + Duration::from_secs(1), FRESH_SHAPE_WINDOW), "past it");
        assert!(!handle.all_shapes_fresh(&ids(&["old", "new"]), t0, FRESH_SHAPE_WINDOW), "mixed");
        assert!(!handle.all_shapes_fresh(&ids(&["saved-only"]), t0, FRESH_SHAPE_WINDOW), "never live here");
        assert!(!handle.all_shapes_fresh(&ids(&[]), t0, FRESH_SHAPE_WINDOW), "nothing to wipe");
        // A shape keeps the time it was first seen.
        handle.note_live_shapes(t0 + Duration::from_secs(500));
        assert!(!handle.all_shapes_fresh(&ids(&["new"]), t0 + FRESH_SHAPE_WINDOW + Duration::from_secs(1), FRESH_SHAPE_WINDOW));
        // A restore puts what's live back as older.
        handle.note_live_shapes_older();
        assert!(!handle.all_shapes_fresh(&ids(&["new"]), t0 + Duration::from_secs(60), FRESH_SHAPE_WINDOW), "put back by a restore");
    }

    #[test]
    fn suspicious_zeroing_only_fires_on_n_to_zero() {
        assert!(super::suspicious_zeroing(3, 0), "N>0 → 0 is suspicious");
        assert!(!super::suspicious_zeroing(0, 0), "empty → empty is fine");
        assert!(!super::suspicious_zeroing(0, 3), "growth is fine");
        assert!(!super::suspicious_zeroing(3, 2), "partial delete is fine");
    }

    // ---- JP-189 prose poison guard ----

    /// A `Y.Doc` with `non_empty` populated `prose:*` pages (one `<paragraph>`
    /// child each, the production `Y.XmlFragment` shape) plus `empty` empty ones
    /// and an unrelated `shapes` map (must be ignored by the prose count).
    fn prose_doc(non_empty: usize, empty: usize) -> Doc {
        use yrs::{XmlElementPrelim, XmlFragment};
        let doc = Doc::new();
        // Grab the root handles *before* the txn (`get_or_insert_*` transacts).
        let full: Vec<_> = (0..non_empty)
            .map(|i| doc.get_or_insert_xml_fragment(format!("prose:p{i}")))
            .collect();
        for i in 0..empty {
            doc.get_or_insert_xml_fragment(format!("prose:empty{i}"));
        }
        let shapes = doc.get_or_insert_map("shapes");
        let mut txn = doc.transact_mut();
        for frag in &full {
            frag.insert(&mut txn, 0, XmlElementPrelim::empty("paragraph"));
        }
        shapes.insert(&mut txn, "s1", yrs::Any::String("rect".into()));
        drop(txn);
        doc
    }

    #[test]
    fn doc_prose_count_counts_only_non_empty_prose_pages() {
        // 2 populated + 1 empty prose page; the shapes map is not prose.
        assert_eq!(super::doc_prose_count(&prose_doc(2, 1)), 2);
        assert_eq!(super::doc_prose_count(&prose_doc(0, 3)), 0);
        assert_eq!(super::doc_prose_count(&prose_doc(5, 0)), 5);
    }

    /// DSK-311: a body's writing pages that hold text, as hydrated, the
    /// baseline of a restore's own snapshot.
    #[test]
    fn prose_count_in_body_counts_pages_with_text() {
        let body = json!({
            "id": "d", "name": "D", "pageOrder": ["p1"], "activePageId": "p1",
            "pages": { "p1": { "id": "p1", "shapes": {}, "shapeOrder": [] } },
            "richTextPages": {
                "pages": {
                    "pa": { "id": "pa", "name": "A", "order": 0, "content": "<p>Alpha</p>" },
                    "pb": { "id": "pb", "name": "B", "order": 1, "content": "<p>Beta</p>" },
                    "pc": { "id": "pc", "name": "C", "order": 2, "content": "" }
                },
                "pageOrder": ["pa", "pb", "pc"]
            }
        });
        assert_eq!(super::prose_count_in_body(&body), 2);
    }

    #[test]
    fn prose_count_in_binary_roundtrips() {
        let blob = binary::encode_snapshot(1, &prose_doc(3, 0));
        assert_eq!(super::prose_count_in_binary(&blob), Some(3));
        assert_eq!(super::prose_count_in_binary(b"not a sidecar"), None);
    }

    #[test]
    fn suspicious_prose_zeroing_needs_two_pages_emptied() {
        assert!(super::suspicious_prose_zeroing(3, 1), "2 pages emptied = poison");
        assert!(super::suspicious_prose_zeroing(2, 0), "both pages emptied = poison");
        assert!(
            !super::suspicious_prose_zeroing(2, 1),
            "one page cleared is a legit edit"
        );
        assert!(!super::suspicious_prose_zeroing(1, 0), "single page emptied is allowed");
        assert!(!super::suspicious_prose_zeroing(0, 0), "no prose, no trigger");
        assert!(!super::suspicious_prose_zeroing(1, 5), "growth is fine");
    }

    #[test]
    fn version_point_due_gates_on_interval() {
        // Disabled interval never fires, even with no prior point.
        assert!(!super::version_point_due(None, 1_000_000, 0));
        // No prior point → due immediately.
        assert!(super::version_point_due(None, 1_000_000, 600));
        // Newer than the interval → not due; at/over the interval → due.
        assert!(!super::version_point_due(Some(1_000_000), 1_599_999, 600));
        assert!(super::version_point_due(Some(1_000_000), 1_600_000, 600));
        assert!(super::version_point_due(Some(1_000_000), 2_000_000, 600));
        // Clock skew (newest in the future) must not underflow.
        assert!(!super::version_point_due(Some(2_000_000), 1_000_000, 600));
    }

    fn key() -> (WorkspaceId, DocId) {
        (
            WorkspaceId::single_tenant(),
            DocId::from_http_path("doc-1".to_string()).unwrap(),
        )
    }

    #[test]
    fn ensure_is_idempotent_then_evicts() {
        let reg = DocRegistry::new();
        let (ws, doc) = key();
        let body = json!({"id": "doc-1", "name": "x"});

        assert!(reg.is_empty());

        let h1 = reg.ensure(&ws, &doc, &body, None, true);
        assert_eq!(reg.len(), 1);

        // A second ensure returns the same handle — one hydration only.
        let h2 = reg.ensure(&ws, &doc, &body, None, true);
        assert!(Arc::ptr_eq(&h1, &h2));
        assert_eq!(reg.len(), 1);
        assert!(reg.get(&ws, &doc).is_some());

        reg.evict(&ws, &doc);
        assert!(reg.is_empty());
        assert!(reg.get(&ws, &doc).is_none());
    }

    // ---- The registry while a document hydrates ----

    /// Long enough for anything that isn't stuck: only a failing test waits
    /// it out.
    const BOUND: std::time::Duration = std::time::Duration::from_secs(10);

    /// Set once, and waited on for up to [`BOUND`].
    #[derive(Default)]
    struct Latch {
        set: std::sync::Mutex<bool>,
        changed: std::sync::Condvar,
    }

    impl Latch {
        fn set(&self) {
            *self.set.lock().unwrap() = true;
            self.changed.notify_all();
        }

        /// Whether it was set within [`BOUND`].
        fn wait(&self) -> bool {
            let set = self.set.lock().unwrap();
            *self.changed.wait_timeout_while(set, BOUND, |set| !*set).unwrap().0
        }
    }

    /// A registry that tells `hook` of each hydration and each wait for a turn.
    fn hooked_registry(hook: impl Fn(&str, &DocId) + Send + Sync + 'static) -> Arc<DocRegistry> {
        let registry = Arc::new(DocRegistry::new());
        *registry.hook.lock().unwrap() = Some(Arc::new(hook));
        registry
    }

    fn doc_named(id: &str) -> DocId {
        DocId::from_http_path(id.to_string()).unwrap()
    }

    /// A client's edit marks its document changed before the edit goes in, and
    /// it stays marked once it's in: a close deciding while it goes in finds
    /// the document changed ([`DocRegistry::close_if_unchanged`]). A frame
    /// asking for state marks nothing.
    #[test]
    fn a_sync_edit_marks_the_document_changed_before_it_goes_in() {
        use yrs::updates::encoder::Encode;
        use yrs::{Map, Transact};
        let handle = Arc::new(DocHandle::hydrate(&json_body(1), None, false));
        handle.take_dirty();
        let asked = handle.doc.transact().state_vector();
        handle.handle_sync_message(&yrs::sync::SyncMessage::SyncStep1(asked).encode_v1()).unwrap();
        assert!(!handle.is_dirty(), "a frame asking for state changes nothing");

        let marked = Arc::new(std::sync::Mutex::new(Vec::new()));
        let (watched, seen) = (handle.clone(), marked.clone());
        let subscription = handle.doc.observe_update_v1(move |_, _| seen.lock().unwrap().push(watched.is_dirty()));

        let client = yrs::Doc::new();
        client.get_or_insert_map("settings").insert(&mut client.transact_mut(), "theme", "dark");
        let update = client.transact().encode_state_as_update_v1(&yrs::StateVector::default());
        handle.handle_sync_message(&yrs::sync::SyncMessage::Update(update).encode_v1()).unwrap();
        drop(subscription);

        assert_eq!(*marked.lock().unwrap(), [true], "changed as the edit went in");
        assert!(handle.is_dirty(), "and once it's in");
    }

    /// A close is decided for one handle: a handle in use or changed since
    /// its last snapshot stays open, and one no longer the document's open
    /// handle (its document deleted, and opened again since) leaves the open
    /// one alone.
    #[test]
    fn a_close_drops_only_its_own_unused_unchanged_handle() {
        let registry = DocRegistry::new();
        let ws = WorkspaceId::single_tenant();
        let id = doc_named("doc-1");
        let unused = || Some(());
        let old = registry.ensure(&ws, &id, &json_body(1), None, false);
        registry.evict(&ws, &id);
        let open = registry.ensure(&ws, &id, &json_body(2), None, false);
        assert_eq!(registry.close_if_unchanged(&ws, &id, &old, unused), Closing::NotOpen);
        assert!(registry.get(&ws, &id).is_some_and(|h| Arc::ptr_eq(&h, &open)), "the open one stays");

        assert_eq!(registry.close_if_unchanged(&ws, &id, &open, || None::<()>), Closing::InUse);
        assert!(registry.get(&ws, &id).is_some(), "one in use stays open");
        open.mark_dirty();
        assert_eq!(registry.close_if_unchanged(&ws, &id, &open, unused), Closing::Changed);
        assert!(registry.get(&ws, &id).is_some(), "a changed one stays open");
        assert!(open.take_dirty(), "still to be flushed");
        assert_eq!(registry.close_if_unchanged(&ws, &id, &open, unused), Closing::Closed);
        assert!(registry.get(&ws, &id).is_none());
    }

    /// Open `id` in `registry` on another thread.
    fn open_elsewhere(registry: &Arc<DocRegistry>, id: &str) -> std::thread::JoinHandle<Arc<DocHandle>> {
        let (registry, id) = (Arc::clone(registry), doc_named(id));
        std::thread::spawn(move || registry.ensure(&WorkspaceId::single_tenant(), &id, &json_body(1), None, false))
    }

    /// A hydration reads the stored body holding the document's turn, so an
    /// eviction made while it reads waits for it, and drops the handle it put
    /// in. A delete evicts once the store has removed the body, so it leaves
    /// no handle of the deleted document. Here the eviction is asked for while
    /// the body is read.
    #[test]
    fn an_eviction_made_while_the_body_is_read_drops_the_handle() {
        let registry = Arc::new(DocRegistry::new());
        let ws = WorkspaceId::single_tenant();
        let id = doc_named("deleted");
        let (evicted, eviction) = std::sync::mpsc::channel();
        let mut ended_during_the_read = false;
        let opened = registry.ensure_loaded(&ws, &id, false, || {
            let (registry, ws, id) = (Arc::clone(&registry), ws.clone(), id.clone());
            std::thread::spawn(move || {
                registry.evict(&ws, &id);
                let _ = evicted.send(());
            });
            // Given the time to end, it waits for this read instead.
            ended_during_the_read = eviction.recv_timeout(std::time::Duration::from_millis(200)).is_ok();
            Ok::<_, String>((json_body(1), None))
        });
        assert!(opened.is_ok());
        assert!(!ended_during_the_read, "the eviction waited for the read");
        eviction.recv_timeout(BOUND).expect("the eviction ended");
        assert!(registry.get(&ws, &id).is_none(), "and dropped the handle");
    }

    /// Hydrating one document doesn't hold up reads, hydrations or evictions
    /// of others: it runs outside the registry's lock.
    #[test]
    fn one_documents_hydration_does_not_hold_up_another() {
        let (started, finish) = (Arc::new(Latch::default()), Arc::new(Latch::default()));
        let (s, f) = (Arc::clone(&started), Arc::clone(&finish));
        let registry = hooked_registry(move |point, doc| {
            if point == "hydrate" && doc.as_str() == "slow" {
                s.set();
                f.wait();
            }
        });
        let ws = WorkspaceId::single_tenant();
        let open = registry.ensure(&ws, &doc_named("open"), &json_body(1), None, false);
        let slow = open_elsewhere(&registry, "slow");
        assert!(started.wait(), "the slow hydration began");

        let (answered, answers) = std::sync::mpsc::channel();
        let elsewhere = {
            let registry = Arc::clone(&registry);
            std::thread::spawn(move || {
                let ws = WorkspaceId::single_tenant();
                let read = registry.get(&ws, &doc_named("open"));
                registry.ensure(&ws, &doc_named("other"), &json_body(1), None, false);
                let listed = registry.entries().len();
                registry.evict(&ws, &doc_named("other"));
                answered.send((read, listed, registry.len())).unwrap();
            })
        };
        let answer = answers.recv_timeout(BOUND);
        finish.set();
        let slow = slow.join().unwrap();
        elsewhere.join().unwrap();

        let (read, listed, left) = answer.expect("the registry answered while another document hydrated");
        assert!(Arc::ptr_eq(&read.expect("still open"), &open));
        assert_eq!(listed, 2, "open and other; slow wasn't in yet");
        assert_eq!(left, 1, "other evicted");
        assert!(Arc::ptr_eq(&registry.get(&ws, &doc_named("slow")).unwrap(), &slow));
    }

    /// A reader of a document being hydrated waits for that hydration and gets
    /// its handle, as when the hydration held the registry's lock. An agent's
    /// write made meanwhile then reaches the live document, not the stored
    /// body the hydration has already read.
    #[test]
    fn a_reader_of_a_document_being_hydrated_gets_its_handle() {
        let (started, waiting) = (Arc::new(Latch::default()), Arc::new(Latch::default()));
        let (s, w) = (Arc::clone(&started), Arc::clone(&waiting));
        let registry = hooked_registry(move |point, _| match point {
            // Held until someone waits for it.
            "hydrate" => {
                s.set();
                w.wait();
            }
            "wait" => w.set(),
            _ => {}
        });
        let hydrating = open_elsewhere(&registry, "doc-1");
        assert!(started.wait(), "the hydration began");

        let read = registry.get(&WorkspaceId::single_tenant(), &doc_named("doc-1"));
        let hydrated = hydrating.join().unwrap();
        assert!(Arc::ptr_eq(&read.expect("the reader got the handle being hydrated"), &hydrated));
    }

    /// An eviction of a document being hydrated waits for that hydration, then
    /// evicts what it made, as when the hydration held the registry's lock.
    /// Deleting a document's open page evicts it so that it's opened afresh: a
    /// handle hydrated from the body before the change must not stay.
    #[test]
    fn an_eviction_waits_for_the_hydration_under_way() {
        let (started, waiting) = (Arc::new(Latch::default()), Arc::new(Latch::default()));
        let (s, w) = (Arc::clone(&started), Arc::clone(&waiting));
        let registry = hooked_registry(move |point, _| match point {
            "hydrate" => {
                s.set();
                w.wait();
            }
            "wait" => w.set(),
            _ => {}
        });
        let hydrating = open_elsewhere(&registry, "doc-1");
        assert!(started.wait(), "the hydration began");

        registry.evict(&WorkspaceId::single_tenant(), &doc_named("doc-1"));
        hydrating.join().unwrap();
        assert!(
            registry.get(&WorkspaceId::single_tenant(), &doc_named("doc-1")).is_none(),
            "evicted after the hydration, not before it"
        );
    }

    /// Callers opening one document at once share one hydration and get one
    /// handle.
    #[test]
    fn callers_opening_one_document_share_one_hydration() {
        const CALLERS: usize = 8;
        let hydrations = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let waits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let all_waiting = Arc::new(Latch::default());
        let (h, w, all) = (Arc::clone(&hydrations), Arc::clone(&waits), Arc::clone(&all_waiting));
        let registry = hooked_registry(move |point, _| match point {
            // Held until every other caller waits for it.
            "hydrate" => {
                h.fetch_add(1, Ordering::SeqCst);
                all.wait();
            }
            "wait" => {
                if w.fetch_add(1, Ordering::SeqCst) + 1 == CALLERS - 1 {
                    all.set();
                }
            }
            _ => {}
        });
        let start = Arc::new(std::sync::Barrier::new(CALLERS));
        let callers: Vec<_> = (0..CALLERS)
            .map(|_| {
                let (registry, start) = (Arc::clone(&registry), Arc::clone(&start));
                std::thread::spawn(move || {
                    start.wait();
                    registry.ensure(&WorkspaceId::single_tenant(), &doc_named("doc-1"), &json_body(1), None, false)
                })
            })
            .collect();
        let handles: Vec<Arc<DocHandle>> = callers.into_iter().map(|c| c.join().unwrap()).collect();

        assert!(handles.iter().all(|h| Arc::ptr_eq(h, &handles[0])), "one handle");
        assert_eq!(hydrations.load(Ordering::SeqCst), 1, "one hydration");
        assert!(registry.turns.lock().unwrap().is_empty(), "the last caller out removed the turn");
    }

    /// A hydration that panics leaves the registry working, the snapshot
    /// sweeper's listing included, and the document can be opened again.
    #[test]
    fn a_hydration_that_panics_leaves_the_registry_working() {
        let failing = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let f = Arc::clone(&failing);
        let registry = hooked_registry(move |point, doc| {
            if point == "hydrate" && doc.as_str() == "broken" && f.load(Ordering::SeqCst) {
                panic!("hydration failed");
            }
        });
        let ws = WorkspaceId::single_tenant();
        let failed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            registry.ensure(&ws, &doc_named("broken"), &json_body(1), None, false)
        }));
        assert!(failed.is_err(), "the hydration failed");
        assert!(registry.turns.lock().unwrap().is_empty(), "its turn was given back");

        assert!(registry.get(&ws, &doc_named("broken")).is_none());
        registry.ensure(&ws, &doc_named("other"), &json_body(1), None, false);
        assert_eq!(registry.entries().len(), 1);
        assert_eq!(registry.len(), 1);
        failing.store(false, Ordering::SeqCst);
        let mended = registry.ensure(&ws, &doc_named("broken"), &json_body(1), None, false);
        assert!(Arc::ptr_eq(&registry.get(&ws, &doc_named("broken")).unwrap(), &mended));
        registry.evict(&ws, &doc_named("other"));
        assert!(registry.get(&ws, &doc_named("other")).is_none());
    }

    /// A poisoned lock is recovered. Each change to the map is one call, so a
    /// panic can't leave it half-changed, and passing the poison on would only
    /// fail every later caller, the sweeper included.
    #[test]
    fn a_poisoned_registry_lock_is_recovered() {
        let registry = Arc::new(DocRegistry::new());
        let ws = WorkspaceId::single_tenant();
        let open = registry.ensure(&ws, &doc_named("open"), &json_body(1), None, false);
        let poisoner = Arc::clone(&registry);
        let _ = std::thread::spawn(move || {
            // In the registry's lock order.
            let _turns = poisoner.turns.lock().unwrap();
            let _docs = poisoner.docs.write().unwrap();
            panic!("poison the registry's locks");
        })
        .join();
        assert!(registry.docs.is_poisoned() && registry.turns.is_poisoned());

        assert!(Arc::ptr_eq(&registry.get(&ws, &doc_named("open")).unwrap(), &open));
        registry.ensure(&ws, &doc_named("other"), &json_body(1), None, false);
        assert_eq!(registry.len(), 2);
        assert_eq!(registry.entries().len(), 2);
        assert!(!registry.is_empty());
        registry.evict(&ws, &doc_named("other"));
        assert!(registry.get(&ws, &doc_named("other")).is_none());
    }

    /// A turn stays while a caller still holds it: here a reader, holding its
    /// copy, about to wait. Given back by the hydration while the reader was
    /// still to wait, it would be gone for anyone arriving meanwhile, who
    /// would then not wait for a later hydration of the document. The last
    /// caller out removes it.
    #[test]
    fn a_turn_stays_until_its_last_caller_is_out() {
        let (started, reader_waiting, hydrated) =
            (Arc::new(Latch::default()), Arc::new(Latch::default()), Arc::new(Latch::default()));
        let (s, w, h) = (Arc::clone(&started), Arc::clone(&reader_waiting), Arc::clone(&hydrated));
        let registry = hooked_registry(move |point, _| match point {
            // The hydration waits for the reader to hold its copy...
            "hydrate" => {
                s.set();
                w.wait();
            }
            // ...and the reader, its copy held, waits for the hydration to end.
            "wait" => {
                w.set();
                h.wait();
            }
            _ => {}
        });
        let key = (WorkspaceId::single_tenant(), doc_named("doc-1"));
        let hydrating = open_elsewhere(&registry, "doc-1");
        assert!(started.wait(), "the hydration began");
        let reader = {
            let registry = Arc::clone(&registry);
            std::thread::spawn(move || registry.get(&WorkspaceId::single_tenant(), &doc_named("doc-1")))
        };
        let opened = hydrating.join().unwrap();

        assert!(registry.turns.lock().unwrap().contains_key(&key), "the reader still holds the turn");
        hydrated.set();
        let read = reader.join().unwrap();
        assert!(Arc::ptr_eq(&read.expect("the reader got the handle"), &opened));
        assert!(registry.turns.lock().unwrap().is_empty(), "the last caller out removed it");
    }

    /// Callers waiting for the turn of a hydration that panics, which leaves
    /// the turn's lock poisoned, carry on: a waiting opener hydrates the
    /// document itself, a waiting reader answers, and no turn is left.
    #[test]
    fn callers_waiting_on_a_hydration_that_panics_carry_on() {
        let (started, both_waiting) = (Arc::new(Latch::default()), Arc::new(Latch::default()));
        let first = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let waits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let (s, b, f, n) = (Arc::clone(&started), Arc::clone(&both_waiting), Arc::clone(&first), Arc::clone(&waits));
        let registry = hooked_registry(move |point, _| match point {
            "hydrate" if f.swap(false, Ordering::SeqCst) => {
                s.set();
                b.wait();
                panic!("the first hydration fails while two callers wait for it");
            }
            "wait" => {
                if n.fetch_add(1, Ordering::SeqCst) + 1 == 2 {
                    b.set();
                }
            }
            _ => {}
        });
        let failing = open_elsewhere(&registry, "doc-1");
        assert!(started.wait(), "the first hydration began");
        let opener = open_elsewhere(&registry, "doc-1");
        let reader = {
            let registry = Arc::clone(&registry);
            std::thread::spawn(move || registry.get(&WorkspaceId::single_tenant(), &doc_named("doc-1")).is_some())
        };
        assert!(failing.join().is_err(), "the first hydration panicked");
        let opened = opener.join().expect("the waiting opener carried on");
        reader.join().expect("the waiting reader carried on");
        let resident = registry.get(&WorkspaceId::single_tenant(), &doc_named("doc-1")).expect("opened");
        assert!(Arc::ptr_eq(&resident, &opened), "the opener's hydration is the one in");
        assert!(registry.turns.lock().unwrap().is_empty(), "no turn left");
    }

    /// A hydration gives its turn back holding no lock on the map, so a
    /// listing of the documents open or being opened, which takes the turns
    /// and then the map, can run at that moment. When the map's write guard
    /// of `ensure`'s last expression was still held there (a function's last
    /// expression keeps its temporaries past its locals in Rust 2021), each
    /// waited for the other for good.
    #[test]
    fn a_turn_is_given_back_holding_no_lock_on_the_map() {
        let (giving_back, listing) = (Arc::new(Latch::default()), Arc::new(Latch::default()));
        let (g, l) = (Arc::clone(&giving_back), Arc::clone(&listing));
        let registry = hooked_registry(move |point, _| match point {
            // The hydration is giving its turn back: it carries on once the
            // listing holds the turns.
            "give-back" => {
                g.set();
                l.wait();
            }
            "listing" => l.set(),
            _ => {}
        });
        let opener = open_elsewhere(&registry, "doc-1");
        assert!(giving_back.wait(), "the hydration is giving its turn back");
        let (listed, received) = std::sync::mpsc::channel();
        let lister = {
            let registry = Arc::clone(&registry);
            std::thread::spawn(move || listed.send(registry.open_or_opening()).unwrap())
        };
        let keys = received
            .recv_timeout(BOUND)
            .expect("the listing finished: the hydration held no lock on the map as it gave its turn back");
        assert!(keys.iter().any(|(_, doc)| doc.as_str() == "doc-1"), "the hydrated document is listed");
        opener.join().unwrap();
        lister.join().unwrap();
        assert!(registry.turns.lock().unwrap().is_empty(), "no turn left");
    }

    /// A reader arriving while a hydration that panicked is still giving its
    /// turn back finds the turn poisoned and free, and reads on: nothing is
    /// in for the document, and no turn is left.
    #[test]
    fn a_reader_arriving_as_a_failed_hydration_gives_its_turn_back_reads_on() {
        let first = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let failed = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let (giving_back, read) = (Arc::new(Latch::default()), Arc::new(Latch::default()));
        let (fi, fa, g, r) = (Arc::clone(&first), Arc::clone(&failed), Arc::clone(&giving_back), Arc::clone(&read));
        let registry = hooked_registry(move |point, _| match point {
            "hydrate" if fi.swap(false, Ordering::SeqCst) => {
                fa.store(true, Ordering::SeqCst);
                panic!("the hydration fails");
            }
            // The failed hydration gives its turn back once the reader is done.
            "give-back" if fa.swap(false, Ordering::SeqCst) => {
                g.set();
                r.wait();
            }
            _ => {}
        });
        let opener = open_elsewhere(&registry, "doc-1");
        assert!(giving_back.wait(), "the failed hydration is giving its turn back");
        let reader = {
            let registry = Arc::clone(&registry);
            std::thread::spawn(move || registry.get(&WorkspaceId::single_tenant(), &doc_named("doc-1")))
        };
        let answer = reader.join();
        read.set();
        assert!(opener.join().is_err(), "the hydration panicked");
        assert!(answer.expect("the reader carried on past the poisoned turn").is_none(), "nothing is in");
        assert!(registry.turns.lock().unwrap().is_empty(), "no turn left");
    }

    // ---- JP-339: prose page-LIST as a shared type ----

    #[test]
    fn prose_page_list_round_trips_through_hydrate_handle_and_flatten() {
        let json = json!({
            "id": "d", "serverVersion": 1, "activePageId": "p1",
            "pages": {"p1": {"shapes": {}, "shapeOrder": []}},
            "richTextPages": {
                "activePageId": "rt-page-1",
                "pageOrder": ["rt-page-1"],
                "pages": {"rt-page-1": {"id": "rt-page-1", "name": "Page 1", "order": 0,
                                        "content": "<p>hi</p>"}}
            }
        });
        let handle = DocHandle::hydrate(&json, None, false);

        // Add a tab live, reorder it ahead of the default, then flatten.
        handle.set_prose_page_meta(
            "rt-3",
            &json!({"id": "rt-3", "name": "New", "order": 1, "content": "<p>ignored</p>"}),
        );
        handle.set_prose_page_order(&["rt-3".to_string(), "rt-page-1".to_string()]);

        let mut out = json.clone();
        assert!(handle.flatten_into(&mut out));
        let rtp = &out["richTextPages"];
        assert_eq!(rtp["pages"]["rt-3"]["name"], json!("New"), "added tab flattened");
        assert_eq!(rtp["pages"]["rt-3"]["content"], json!(""), "meta carries no content");
        assert_eq!(rtp["pages"]["rt-page-1"]["content"], json!("<p>hi</p>"), "content preserved");
        assert_eq!(rtp["pageOrder"], json!(["rt-3", "rt-page-1"]), "reorder flattened");

        // Now delete the added tab → it disappears from the flattened list.
        handle.remove_prose_page("rt-3");
        let mut out2 = json.clone();
        assert!(handle.flatten_into(&mut out2));
        assert!(out2["richTextPages"]["pages"].get("rt-3").is_none(), "deleted tab pruned");
        assert_eq!(out2["richTextPages"]["pageOrder"], json!(["rt-page-1"]));
    }

    // ---- JP-339: canvas page-LIST as a shared type ----

    #[test]
    fn canvas_page_list_round_trips_through_hydrate_handle_and_flatten() {
        let json = json!({
            "id": "d", "serverVersion": 1, "activePageId": "p1",
            "pageOrder": ["p1"],
            "pages": {"p1": {"id": "p1", "name": "Page 1",
                             "shapes": {"s1": {"id": "s1"}}, "shapeOrder": ["s1"]}}
        });
        let handle = DocHandle::hydrate(&json, None, false);

        // Add a tab live, reorder it ahead of the default, then flatten.
        handle.set_canvas_page_meta(
            "p2",
            &json!({"id": "p2", "name": "Diagram", "shapes": {"x": {}}, "shapeOrder": ["x"]}),
        );
        handle.set_canvas_page_order(&["p2".to_string(), "p1".to_string()]);

        let mut out = json.clone();
        assert!(handle.flatten_into(&mut out));
        assert_eq!(out["pages"]["p2"]["name"], json!("Diagram"), "added tab flattened");
        assert_eq!(out["pages"]["p2"]["shapeOrder"], json!([]), "meta carries no shapes");
        assert_eq!(out["pages"]["p1"]["shapeOrder"], json!(["s1"]), "active-page shapes preserved");
        assert_eq!(out["pageOrder"], json!(["p2", "p1"]), "reorder flattened");

        // Delete the added tab → it disappears from the flattened list.
        handle.remove_canvas_page("p2");
        let mut out2 = json.clone();
        assert!(handle.flatten_into(&mut out2));
        assert!(out2["pages"].get("p2").is_none(), "deleted tab pruned");
        assert_eq!(out2["pageOrder"], json!(["p1"]));
    }

    // ---- JP-89: reference library as a shared type ----

    fn empty_lib_json(version: u64) -> serde_json::Value {
        json!({
            "id": "d", "serverVersion": version, "activePageId": "p1",
            "pages": {"p1": {"shapes": {}, "shapeOrder": []}}
        })
    }

    #[test]
    fn references_round_trip_through_hydrate_and_flatten() {
        let json = json!({
            "id": "d", "serverVersion": 1, "activePageId": "p1",
            "pages": {"p1": {"shapes": {}, "shapeOrder": []}},
            "references": {
                "items": {"knuth1997": {"id": "knuth1997", "type": "book"}},
                "itemOrder": ["knuth1997"], "style": "mla"
            }
        });
        let handle = DocHandle::hydrate(&json, None, false);
        assert!(handle.references_json().contains_key("knuth1997"));
        assert_eq!(handle.reference_order(), vec!["knuth1997".to_string()]);
        assert_eq!(handle.citation_style().as_deref(), Some("mla"));

        let mut out = json.clone();
        assert!(handle.flatten_into(&mut out));
        assert_eq!(out["references"]["itemOrder"], json!(["knuth1997"]));
        assert_eq!(out["references"]["style"], json!("mla"));
    }

    // ---- DSK-246: document settings, every key, through the real handle ----

    fn settings_json(settings: serde_json::Value) -> serde_json::Value {
        json!({
            "id": "d", "serverVersion": 1, "activePageId": "p1",
            "pages": {"p1": {"shapes": {}, "shapeOrder": []}},
            "settings": settings
        })
    }

    /// A client writes a setting, as a newer build would.
    fn client_sets(handle: &DocHandle, key: &str, value: &str) {
        let settings = handle.doc.get_or_insert_map("settings");
        let mut txn = handle.doc.transact_mut();
        settings.insert(&mut txn, key, Any::String(value.into()));
    }

    #[test]
    fn document_settings_survive_flatten_and_rehydration_with_unknown_keys() {
        let json = settings_json(json!({"font": "Inter, sans-serif"}));
        let handle = DocHandle::hydrate(&json, None, false);
        client_sets(&handle, "pageSize", "a4");

        let mut out = json.clone();
        assert!(handle.flatten_into(&mut out));
        assert_eq!(out["settings"], json!({"font": "Inter, sans-serif", "pageSize": "a4"}));

        // Evicted, then loaded again from the JSON alone: nothing lost.
        let again = DocHandle::hydrate(&out, None, false);
        let mut out2 = out.clone();
        assert!(again.flatten_into(&mut out2));
        assert_eq!(out2["settings"], out["settings"]);
    }

    #[test]
    fn document_settings_come_from_the_sidecar_when_it_has_them() {
        let json = settings_json(json!({"font": "Inter, sans-serif"}));
        let handle = DocHandle::hydrate(&json, None, false);
        client_sets(&handle, "font", "'Source Serif 4', serif");
        let sidecar = handle.encode_binary(1);

        // The JSON copy is stale; the sidecar holds the live value.
        let again = DocHandle::hydrate(&json, Some(&sidecar), false);
        let mut out = json.clone();
        assert!(again.flatten_into(&mut out));
        assert_eq!(out["settings"], json!({"font": "'Source Serif 4', serif"}));
    }

    #[test]
    fn an_older_sidecar_without_settings_is_backfilled_from_json() {
        let bare = json!({
            "id": "d", "serverVersion": 1, "activePageId": "p1",
            "pages": {"p1": {"shapes": {}, "shapeOrder": []}}
        });
        let old = DocHandle::hydrate(&bare, None, false).encode_binary(1);
        let json = settings_json(json!({"font": "Inter, sans-serif"}));
        let handle = DocHandle::hydrate(&json, Some(&old), false);
        let mut out = json.clone();
        assert!(handle.flatten_into(&mut out));
        assert_eq!(out["settings"], json!({"font": "Inter, sans-serif"}));
    }

    // ---- JP-159: collection membership survives hydrate → flatten ----

    #[test]
    fn collection_id_survives_hydrate_and_flatten() {
        // `collectionId` is an inert top-level field: hydrate ignores it and
        // flatten_into only rewrites pages/metadata/shared types, so a relay
        // snapshot (JP-36) can't drop a document's collection membership. This is
        // what lets the editor's stamped membership persist across collab saves.
        let json = json!({
            "id": "d", "serverVersion": 1, "activePageId": "p1",
            "pages": {"p1": {"shapes": {}, "shapeOrder": []}},
            "collectionId": "col-1"
        });
        let handle = DocHandle::hydrate(&json, None, false);
        let mut out = json.clone();
        assert!(handle.flatten_into(&mut out));
        assert_eq!(out["collectionId"], json!("col-1"), "membership preserved through flatten");

        // A body with no membership never gains one.
        let bare = json!({
            "id": "d", "serverVersion": 1, "activePageId": "p1",
            "pages": {"p1": {"shapes": {}, "shapeOrder": []}}
        });
        let handle2 = DocHandle::hydrate(&bare, None, false);
        let mut out2 = bare.clone();
        assert!(handle2.flatten_into(&mut out2));
        assert!(out2.get("collectionId").is_none(), "no membership invented");
    }

    #[test]
    fn concurrent_mcp_and_author_adds_both_survive() {
        use yrs::updates::decoder::Decode;
        use yrs::{StateVector, Update};

        // Resident doc, empty library. Capture the shared base BEFORE either add.
        let handle = DocHandle::hydrate(&empty_lib_json(1), None, false);
        let base = handle
            .doc
            .transact()
            .encode_state_as_update_v1(&StateVector::default());

        // A "client" cloned from the same base — it has NOT seen the MCP add.
        let client = binary::doc_from_update(&base).unwrap();

        // MCP add (id A) lands on the authoritative Y.Doc (per-item set).
        handle.insert_references(&[("refA".to_string(), json!({"id": "refA", "type": "book"}))]);

        // Concurrently, the client adds a DIFFERENT ref (id B) to its own copy.
        {
            let refs = client.get_or_insert_map("references");
            let order = client.get_or_insert_array("referenceOrder");
            let mut txn = client.transact_mut();
            refs.insert(&mut txn, "refB", hydration::json_to_any(&json!({"id": "refB", "type": "article-journal"})));
            order.push_back(&mut txn, Any::String("refB".into()));
        }

        // The client's update flows to the relay and merges into the authoritative doc.
        let client_update = client
            .transact()
            .encode_state_as_update_v1(&StateVector::default());
        {
            let mut txn = handle.doc.transact_mut();
            txn.apply_update(Update::decode_v1(&client_update).unwrap()).unwrap();
        }

        // BOTH survive — no clobber on simultaneous add (the user's headline concern).
        let merged = handle.references_json();
        assert!(merged.contains_key("refA"), "MCP-added ref survived: {merged:?}");
        assert!(merged.contains_key("refB"), "author-added ref survived: {merged:?}");
        let order = handle.reference_order();
        assert!(order.contains(&"refA".to_string()) && order.contains(&"refB".to_string()));

        // And flatten emits both.
        let mut out = empty_lib_json(1);
        assert!(handle.flatten_into(&mut out));
        let items = out["references"]["items"].as_object().unwrap();
        assert!(items.contains_key("refA") && items.contains_key("refB"));
    }

    #[test]
    fn binary_backstop_backfills_references_without_wiping() {
        use yrs::Map;
        // A binary sidecar predating the feature: has shapes, NO references map.
        let bin = {
            let doc = Doc::new();
            let shapes = doc.get_or_insert_map("shapes:p1");
            let mut txn = doc.transact_mut();
            shapes.insert(&mut txn, "s1", Any::String("rect".into()));
            drop(txn);
            binary::encode_snapshot(9, &doc)
        };
        // JSON (lower version → binary wins) DOES carry a library.
        let json = json!({
            "id": "d", "serverVersion": 1, "activePageId": "p1",
            "pages": {"p1": {"shapes": {"s1": {"id": "s1"}}, "shapeOrder": ["s1"]}},
            "references": {"items": {"k": {"id": "k", "type": "book"}}, "itemOrder": ["k"]}
        });
        let handle = DocHandle::hydrate(&json, Some(&bin), true);
        // Backstop seeded the library into the Y.Doc (would otherwise be empty →
        // flatten would wipe the JSON's refs).
        assert!(handle.references_json().contains_key("k"), "references backfilled from JSON");
        let mut out = json.clone();
        assert!(handle.flatten_into(&mut out));
        assert_eq!(out["references"]["itemOrder"], json!(["k"]));
    }

    // ---- DSK-69: moving shapes in the z-order without replacing it ----

    fn ids(v: &[&str]) -> Vec<String> {
        v.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn restacked_moves_a_block_keeping_its_order() {
        use super::{restacked, OrderPlace};
        let order = ids(&["s1", "s2", "s3", "s4", "s5"]);
        // Given out of order, the block keeps the order it had: s2 before s4.
        let block = ids(&["s4", "s2"]);
        assert_eq!(restacked(&order, &block, &OrderPlace::Front), ids(&["s1", "s3", "s5", "s2", "s4"]));
        assert_eq!(restacked(&order, &block, &OrderPlace::Back), ids(&["s2", "s4", "s1", "s3", "s5"]));
        assert_eq!(restacked(&order, &block, &OrderPlace::Above("s1".into())), ids(&["s1", "s2", "s4", "s3", "s5"]));
        assert_eq!(restacked(&order, &block, &OrderPlace::Below("s1".into())), ids(&["s2", "s4", "s1", "s3", "s5"]));
        assert_eq!(restacked(&order, &block, &OrderPlace::Above("s5".into())), ids(&["s1", "s3", "s5", "s2", "s4"]));
        // Ids the order doesn't hold are ignored; an anchor it doesn't hold puts the block in front.
        assert_eq!(restacked(&order, &ids(&["s9"]), &OrderPlace::Back), order);
        assert_eq!(restacked(&order, &ids(&["s1"]), &OrderPlace::Below("s9".into())), ids(&["s2", "s3", "s4", "s5", "s1"]));
    }

    /// A relay-side handle whose page p1 holds `order`.
    fn handle_with_order(order: &[&str]) -> DocHandle {
        let doc = Doc::new();
        {
            let arr = doc.get_or_insert_array("shapeOrder:p1");
            let mut txn = doc.transact_mut();
            for id in order {
                arr.push_back(&mut txn, Any::String((*id).into()));
            }
        }
        DocHandle::from_decoded(doc, Some("p1".into()))
    }

    #[test]
    fn move_in_shape_order_matches_restacked() {
        use super::{restacked, OrderPlace};
        let start = ["s1", "s2", "s3", "s4", "s5"];
        for place in [
            OrderPlace::Front,
            OrderPlace::Back,
            OrderPlace::Above("s1".into()),
            OrderPlace::Below("s5".into()),
            OrderPlace::Below("s9".into()),
        ] {
            let handle = handle_with_order(&start);
            let block = ids(&["s4", "s2"]);
            handle.move_in_shape_order("p1", &block, &place);
            assert_eq!(handle.shape_order("p1"), restacked(&ids(&start), &block, &place), "{place:?}");
        }
    }

    #[test]
    fn moving_shapes_in_place_keeps_a_concurrent_reorder() {
        use super::OrderPlace;
        use yrs::sync::SyncMessage;
        use yrs::updates::decoder::Decode;
        use yrs::updates::encoder::Encode;
        use yrs::{StateVector, Update};

        let handle = handle_with_order(&["s1", "s2", "s3", "s4", "s5"]);
        // An editor holding the same document (the relay's own state, so both
        // sides share the same items).
        let editor = Doc::new();
        let state = handle.doc.transact().encode_state_as_update_v1(&StateVector::default());
        editor.transact_mut().apply_update(Update::decode_v1(&state).unwrap()).unwrap();
        let editor_order = |doc: &Doc| -> Vec<String> {
            let arr = doc.get_or_insert_array("shapeOrder:p1");
            let txn = doc.transact();
            arr.iter(&txn)
                .filter_map(|o| match o {
                    yrs::Out::Any(Any::String(s)) => Some(s.to_string()),
                    _ => None,
                })
                .collect()
        };
        assert_eq!(editor_order(&editor), ids(&["s1", "s2", "s3", "s4", "s5"]));

        // At the same moment, the editor sends s5 to the back...
        let before = editor.transact().state_vector();
        {
            let arr = editor.get_or_insert_array("shapeOrder:p1");
            let mut txn = editor.transact_mut();
            arr.remove(&mut txn, 4);
            arr.insert(&mut txn, 0, Any::String("s5".into()));
        }
        let editor_update = editor.transact().encode_state_as_update_v1(&before);
        // ...and an agent brings s2 to the front on the relay.
        let framed = handle.move_in_shape_order("p1", &ids(&["s2"]), &OrderPlace::Front);

        // Each side takes the other's change.
        handle.handle_sync_message(&SyncMessage::Update(editor_update).encode_v1()).unwrap();
        let SyncMessage::Update(relay_update) = SyncMessage::decode_v1(&framed[1..]).unwrap() else {
            panic!("the relay's move is an update");
        };
        editor.transact_mut().apply_update(Update::decode_v1(&relay_update).unwrap()).unwrap();

        // Both moves land, each shape once, on both sides. Replacing the whole
        // order (set_shape_order) would have left s5 in it twice.
        let expected = ids(&["s5", "s1", "s3", "s4", "s2"]);
        assert_eq!(handle.shape_order("p1"), expected);
        assert_eq!(editor_order(&editor), expected);
    }
}

#[cfg(test)]
mod blob_uri_hiding_tests {
    use super::{may_hide_blob_uri, stored_html};
    use std::collections::BTreeSet;

    /// A hash whose last digit is `f`, so `&fjlig;` (`fj`) can spell it.
    const H: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    fn refs(s: &str) -> BTreeSet<String> {
        let mut out = BTreeSet::new();
        crate::api::collect_blob_uris_in_str(s, &mut out);
        out
    }

    /// `blob://H` written every way the parse can turn into it: broken at each
    /// character by markup the parse may leave out, each character written as a
    /// character reference, in text and in attributes, and as stray text the
    /// parse gathers around a block it moves aside.
    fn encodings() -> Vec<String> {
        let uri: Vec<char> = format!("blob://{H}").chars().collect();
        let part = |a: usize, b: usize| uri[a..b].iter().collect::<String>();
        let n = uri.len();
        let markup = [
            "<!-- c -->", "<!---->", "<b></b>", "<i></i>", "<span></span>", "<span>", "</span>",
            "<strong>", "</strong>", "<kbd></kbd>", "<script>x</script>", "<script>blob:/</script>",
            "<style>p{}</style>", "<title>t</title>", "<head>h</head>", "<noscript>n</noscript>",
            "<object>o</object>", "<wbr>", "<input type=\"checkbox\">", "<img>", "<br>", "</p><p>",
            "<a href=\"https://x.y\">", "</a>", "<span data-x=\"a>b\">", "<![CDATA[x]]>", "<?x ?>",
            "<span data-file-ref data-file-name=\"x\">x</span>",
        ];
        let mut out = Vec::new();
        for at in 1..n {
            for m in markup {
                out.push(format!("<p>{}{m}{}</p>", part(0, at), part(at, n)));
                out.push(format!("<ul><li>{}{m}{}</li></ul>", part(0, at), part(at, n)));
            }
        }
        for (at, c) in uri.iter().enumerate() {
            let code = *c as u32;
            let mut forms = vec![
                format!("&#{code};"),
                format!("&#x{code:x};"),
                format!("&#X{code:X};"),
                format!("&#00{code};"),
                format!("&#{code}"),
            ];
            match c {
                ':' => forms.push("&colon;".into()),
                '/' => forms.push("&sol;".into()),
                _ => {}
            }
            for form in forms {
                let spelled = format!("{}{form}{}", part(0, at), part(at + 1, n));
                out.push(format!("<p>{spelled}</p>"));
                out.push(format!("<p><img src=\"{spelled}\"></p>"));
                out.push(format!("<p><a href=\"{spelled}\">x</a></p>"));
                out.push(format!("<p><span data-file-ref data-blob-ref=\"{spelled}\" data-file-name=\"x\">x</span></p>"));
            }
        }
        out.push(format!("<p>{}&fjlig;</p>", part(0, n - 1)));
        out.push(format!("<p><img src=\"{}&fjlig;\"></p>", part(0, n - 1)));
        out.push(format!("<table><tr>blob:/<td>x</td>/{H}</tr></table>"));
        out.push(format!("<ul>blob:/<li><p>x</p></li>/{H}</ul>"));
        out.push(format!("<div data-gallery>blob:/<img src=\"x\"> <img src=\"y\">/{H}</div>"));
        out.push(format!("<figure>blob:/<img src=\"x\">/{H}</figure>"));
        out.push(format!("<p>blob:/<!--</p><h2>x</h2><p>-->/{H}</p>"));
        out.push(format!("<p>b<!-- -->lo&#98;:<span>/</span>&sol;{H}</p>"));
        out
    }

    /// Wherever the parse finds a reference the string doesn't show,
    /// `may_hide_blob_uri` has said so.
    #[test]
    fn may_hide_blob_uri_sees_every_reference_the_parse_reveals() {
        let mut revealed = 0;
        for html in encodings() {
            let shown = refs(&html);
            let stored = refs(&stored_html(&html));
            if !stored.is_subset(&shown) {
                revealed += 1;
                assert!(may_hide_blob_uri(&html), "the parse finds a reference in {html}");
            }
        }
        // The encodings reach the parse's ways of revealing one.
        assert!(revealed > 2000, "only {revealed} encodings revealed a reference");
    }

    /// Prose that hides no reference reads as such, references shown in it
    /// included, so most writes are scanned and never parsed.
    #[test]
    fn may_hide_blob_uri_passes_prose_that_hides_nothing() {
        let uri = format!("blob://{H}");
        for html in [
            "<p>lorem ipsum dolor sit amet</p>".repeat(3000),
            format!("<p>see</p><img src=\"{uri}\"><p>more</p>"),
            format!("<p>{uri}</p><p>next</p>"),
            format!("<p>a link to <a href=\"{uri}\">it</a> on GitHub</p><p>the web</p>"),
            "<p>Tom &amp; Jerry&nbsp;&mdash; it&#39;s &lt;fine&gt; &#8212; &#x2014;</p>".to_string(),
            format!("<p><span data-file-ref data-blob-ref=\"{uri}\" data-file-name=\"a.zip\">a.zip</span></p>"),
            format!("<p>blob:/<b>x</b></p><p>no reference</p>"),
        ] {
            assert!(!may_hide_blob_uri(&html), "{html}");
        }
    }
}
