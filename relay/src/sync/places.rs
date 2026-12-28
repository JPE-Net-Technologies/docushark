//! Where every block of a document is, to check an update before it goes in.
//!
//! An update is a list of blocks, each from one client. A block says where it
//! goes: in a type, which is a named one or a block itself, or between two other
//! blocks. `yrs` expects that to add up, as it does in anything an editor wrote.
//! [`Places::admit`] makes sure of it, block by block:
//!
//! - what a block builds on is there, in the document or in the update;
//! - the blocks it goes between are in one list, and what it goes in is a type;
//! - that list may hold it. A document has named lists and maps of plain values,
//!   and pages: elements, with values for attributes, and text. `yrs` knows more
//!   kinds of block, and DocuShark uses none of those;
//! - types nest at most [`MAX_DEPTH`] deep: `yrs` deletes and reads what is inside
//!   a type by recursion.
//!
//! A block that builds on something missing is left out, along with whatever
//! builds on it, so that no document has blocks waiting in it. What a client wrote
//! builds on all it wrote before: `yrs` would take blocks from past a gap, but an
//! editor doesn't, and a gap can be filled in ways that can't be read back. Whoever
//! sent it can be asked for the rest. Only a stored document that's read, and that
//! nothing more goes into, keeps its gaps ([`Source::Reading`]), or even goes without
//! single blocks ([`Source::Salvage`]). Anything else wrong refuses the whole update.
//!
//! One thing is put differently on its way in. A key has one value at a time, and
//! the last it was set to counts. An editor that keeps the old ones for its undo
//! may send several as one block. Only the last goes in as a value, and those
//! before it as deleted, which each becomes when they come one by one.

use std::collections::hash_map::{Entry, RandomState};
use std::collections::{HashMap, HashSet};
use std::hash::{BuildHasher, Hash};
use std::ops::Range;
use std::sync::LazyLock;

use yrs::block::{
    BLOCK_GC_REF_NUMBER, BLOCK_ITEM_ANY_REF_NUMBER, BLOCK_ITEM_DELETED_REF_NUMBER, BLOCK_ITEM_FORMAT_REF_NUMBER,
    BLOCK_ITEM_STRING_REF_NUMBER, BLOCK_ITEM_TYPE_REF_NUMBER, BLOCK_SKIP_REF_NUMBER, HAS_ORIGIN, HAS_PARENT_SUB,
    HAS_RIGHT_ORIGIN,
};
use yrs::encoding::read::Error;
use yrs::encoding::write::Write;
use yrs::types::{TYPE_REFS_XML_ELEMENT, TYPE_REFS_XML_TEXT};
use yrs::{ClientID, ReadTxn, StateVector, TransactionMut, ID};

use crate::sync::decode_guard::{decode_update, Source};
use crate::sync::protocol::SyncError;

/// How deep types may nest, not counting the named one they all hang from.
pub const MAX_DEPTH: u16 = 500;

// ============================================================
// What an update says
// ============================================================

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Kind {
    /// Not a block, but a gap in what the update has.
    Skip,
    /// Collected: only its length is left.
    Collected,
    /// Deleted, and still in its place.
    Deleted,
    Value,
    Characters,
    Format,
    Element,
    Text,
}

/// Stands for a name, which nobody outside can make collide with another.
type Name = u64;

fn name(of: impl Hash) -> Name {
    static SECRET: LazyLock<RandomState> = LazyLock::new(RandomState::new);
    SECRET.hash_one(of)
}

#[derive(Clone, Copy)]
enum Goes {
    InNamed(Name),
    In(ID),
    Between(Option<ID>, Option<ID>),
}

struct Block {
    clock: u32,
    len: u32,
    kind: Kind,
    goes: Goes,
    key: Option<Name>,
    /// Where its content starts, the last of its values, and what comes after it,
    /// in the bytes of the update.
    content_at: usize,
    last_value_at: usize,
    ends_at: usize,
}

impl Block {
    fn end(&self) -> u32 {
        self.clock + self.len
    }

    fn grow(&mut self, by: u32) -> Result<(), Error> {
        self.len = self.len.saturating_add(by);
        match self.clock.checked_add(self.len) {
            Some(_) => Ok(()),
            None => Err(refused("a block ends past the last clock")),
        }
    }
}

/// The blocks of one client, by ascending clock.
struct Run {
    client: ClientID,
    clock: u32,
    /// Where the first block starts in the bytes of the update.
    starts_at: usize,
    blocks: Range<usize>,
}

/// The blocks of an update. The decoder tells it what it reads, call by call, so
/// there is no second reading to disagree with.
#[derive(Default)]
pub struct Blocks {
    /// Where the last block of a client may end.
    last_clock: u32,
    blocks: Vec<Block>,
    runs: Vec<Run>,
    run_of: HashMap<ClientID, usize>,
    /// Where the blocks end, and the deletions start, in the bytes of the update.
    ends_at: usize,
    /// Whether the last of `blocks` is still being read, and the names that come
    /// before its content: that of the type it's in, and its key.
    reading: bool,
    parent_name_next: bool,
    key_next: bool,
}

fn refused(why: &str) -> Error {
    Error::Custom(why.into())
}

impl Blocks {
    pub fn up_to(last_clock: u32) -> Self {
        Self { last_clock, ..Self::default() }
    }

    /// Whether something a client wrote is missing between its blocks.
    pub fn has_gaps(&self) -> bool {
        self.blocks.iter().any(|block| block.kind == Kind::Skip)
    }

    /// Whether something in it goes in a list or map with one of these names.
    pub fn any_named(&self, names: &[String]) -> bool {
        let names: HashSet<Name> = names.iter().map(|named| name(("named", named.as_str()))).collect();
        self.blocks.iter().any(|block| matches!(block.goes, Goes::InNamed(name) if names.contains(&name)))
    }

    /// A client's blocks come next, the first at `clock`, the bytes of the last
    /// client's having ended at `ended_at`. This one's start at `starts_at`.
    pub fn client(&mut self, client: ClientID, clock: u32, ended_at: usize, starts_at: usize) -> Result<(), Error> {
        self.finish(ended_at)?;
        match self.run_of.entry(client) {
            Entry::Occupied(_) => return Err(refused("an update names a client twice")),
            Entry::Vacant(run) => run.insert(self.runs.len()),
        };
        self.runs.push(Run { client, clock, starts_at, blocks: self.blocks.len()..self.blocks.len() });
        Ok(())
    }

    /// A block comes next, at `at` in the bytes. `skips` is the length of a gap.
    pub fn start(&mut self, info: u8, skips: u32, at: usize) -> Result<(), Error> {
        self.end_block(at)?;
        let kind = match info & 0b1111 {
            BLOCK_SKIP_REF_NUMBER => Kind::Skip,
            BLOCK_GC_REF_NUMBER => Kind::Collected,
            BLOCK_ITEM_DELETED_REF_NUMBER => Kind::Deleted,
            BLOCK_ITEM_ANY_REF_NUMBER => Kind::Value,
            BLOCK_ITEM_STRING_REF_NUMBER => Kind::Characters,
            BLOCK_ITEM_FORMAT_REF_NUMBER => Kind::Format,
            // Which of the two is read later.
            BLOCK_ITEM_TYPE_REF_NUMBER => Kind::Element,
            _ => return Err(refused("a document has no blocks of this kind")),
        };
        let Some(run) = self.runs.last_mut() else { return Err(refused("a block without a client")) };
        let clock = self.blocks[run.blocks.clone()].last().map_or(run.clock, Block::end);
        let placed = !matches!(kind, Kind::Skip | Kind::Collected);
        let named = placed && info & (HAS_ORIGIN | HAS_RIGHT_ORIGIN) == 0;
        let mut block = Block { clock, len: 0, kind, goes: Goes::Between(None, None), key: None, content_at: at, last_value_at: at, ends_at: at };
        block.grow(match kind {
            Kind::Skip => skips,
            Kind::Format | Kind::Element => 1,
            _ => 0,
        })?;
        self.blocks.push(block);
        run.blocks.end += 1;
        self.reading = true;
        self.parent_name_next = false;
        self.key_next = named && info & HAS_PARENT_SUB != 0;
        Ok(())
    }

    /// The block that's being read, or none before the first and after the last.
    fn current(&mut self) -> Option<&mut Block> {
        self.blocks.last_mut().filter(|_| self.reading)
    }

    pub fn right_id(&mut self, id: ID) {
        if let Some(block) = self.current() {
            let left = if let Goes::Between(left, _) = block.goes { left } else { None };
            block.goes = Goes::Between(left, Some(id));
        }
    }

    /// The id of the block on its left, or that of the type it's in.
    pub fn left_id(&mut self, id: ID) {
        if let Some(block) = self.current() {
            block.goes = match block.goes {
                Goes::InNamed(_) => Goes::In(id),
                _ => Goes::Between(Some(id), None),
            };
        }
    }

    /// The type it's in comes next: its name if it's `named`, or its id.
    pub fn parent(&mut self, named: bool) {
        self.parent_name_next = named;
        if let Some(block) = self.current() {
            block.goes = Goes::InNamed(0);
        }
    }

    pub fn string(&mut self, read: &str) -> Result<(), Error> {
        let (parent, key) = (self.parent_name_next, self.key_next);
        let Some(block) = self.current() else { return Ok(()) };
        if parent {
            block.goes = Goes::InNamed(name(("named", read)));
            self.parent_name_next = false;
        } else if key {
            block.key = Some(name(("key", read)));
            self.key_next = false;
        } else if block.kind == Kind::Characters {
            let len = if read.is_ascii() { read.len() } else { read.encode_utf16().count() };
            block.grow(len as u32)?;
        }
        Ok(())
    }

    /// A block's length comes next, or the number of its values, at `at`.
    pub fn length(&mut self, len: u32, at: usize) -> Result<(), Error> {
        let Some(block) = self.current() else { return Ok(()) };
        block.content_at = at;
        if matches!(block.kind, Kind::Collected | Kind::Deleted) { block.grow(len) } else { Ok(()) }
    }

    /// A value comes next, at `at`.
    pub fn value(&mut self, at: usize) -> Result<(), Error> {
        match self.current() {
            Some(block) if block.kind == Kind::Value => {
                block.last_value_at = at;
                block.grow(1)
            }
            _ => Ok(()),
        }
    }

    pub fn shared_type(&mut self, number: u8) -> Result<(), Error> {
        let kind = match number {
            TYPE_REFS_XML_ELEMENT => Kind::Element,
            TYPE_REFS_XML_TEXT => Kind::Text,
            _ => return Err(refused("a document has no types of this kind")),
        };
        if let Some(block) = self.current() {
            block.kind = kind;
        }
        Ok(())
    }

    fn end_block(&mut self, at: usize) -> Result<(), Error> {
        let last_clock = self.last_clock;
        if let Some(block) = self.current() {
            block.ends_at = at;
            if block.end() > last_clock {
                return Err(refused("a block ends past the last clock"));
            }
            // An empty one of any other kind `yrs` leaves out as it reads it. One of
            // these it keeps, and then it can't tell what is where.
            if block.len == 0 && matches!(block.kind, Kind::Skip | Kind::Collected) {
                return Err(refused("a gap or a collected block is empty"));
            }
        }
        self.reading = false;
        Ok(())
    }

    /// The last block of a client has been read, up to `at` in the bytes.
    pub fn finish(&mut self, at: usize) -> Result<(), Error> {
        self.end_block(at)?;
        self.ends_at = at;
        match self.runs.last() {
            Some(run) if self.blocks[run.blocks.clone()].iter().all(|block| block.len == 0) => {
                Err(refused("an update names a client without blocks"))
            }
            _ => Ok(()),
        }
    }
}

// ============================================================
// What a document has
// ============================================================

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Holder {
    Named,
    Element,
    Text,
    /// A key of one of those: the values it was set to, one after another.
    Key,
}

/// The list a block is in.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
struct List {
    name: Name,
    holder: Holder,
    /// How many types it's inside of, the named one left out.
    depth: u16,
}

impl List {
    fn may_hold(self, block: &Block) -> bool {
        match (self.holder, block.kind) {
            (_, Kind::Deleted) => true,
            (Holder::Named | Holder::Key, Kind::Value) => true,
            (Holder::Named, Kind::Element | Kind::Text) => true,
            (Holder::Element, Kind::Element | Kind::Text) => true,
            (Holder::Text, Kind::Characters | Kind::Format) => true,
            _ => false,
        }
    }
}

/// Where a block is, and what it is. One that was collected isn't anywhere.
type Place = Option<(List, Kind)>;

/// Clocks of one client whose blocks are in the same place.
#[derive(Clone, Copy)]
struct Span {
    from: u32,
    to: u32,
    place: Place,
}

/// The spans of one client, by ascending clock.
type Spans = Vec<Span>;

fn span_at(spans: &Spans, clock: u32) -> Option<usize> {
    let at = spans.partition_point(|span| span.from <= clock).checked_sub(1)?;
    (clock < spans[at].to).then_some(at)
}

fn add_span(spans: &mut Spans, span: Span) {
    match spans.last_mut() {
        Some(last) if last.to == span.from && last.place == span.place => last.to = span.to,
        _ => spans.push(span),
    }
}

/// Where the blocks of an update are once they're in.
pub struct Placed(HashMap<ClientID, Spans>);

/// Where everything in a live document is. It's worked out when the first update
/// comes, and kept up to date with each.
#[derive(Default)]
pub struct Places {
    clients: HashMap<ClientID, Spans>,
    /// What the document had when this was last up to date. The relay writes in it
    /// as well, and that doesn't come through here. Nor is it all under the relay's
    /// own client id: a page's first text has one made from that text.
    seen: Option<StateVector>,
    /// Whether it's been reported that the document itself doesn't add up.
    reported: bool,
}

impl Places {
    /// Check `update` against the document `txn` is about to change with it. Where it's
    /// from tells what may be past a gap.
    pub fn admit<'a>(&mut self, txn: &TransactionMut, update: &'a Blocks, from: Source) -> Result<Admitted<'a>, SyncError> {
        self.catch_up(txn)?;
        Admission::of(self, update, from)
    }

    /// What was `placed` is in the document now, in `txn`.
    pub fn keep(&mut self, txn: &TransactionMut, placed: Placed) {
        for (client, spans) in placed.0 {
            let known = self.clients.entry(client).or_default();
            spans.into_iter().for_each(|span| add_span(known, span));
        }
        self.seen = Some(txn.state_vector());
    }

    /// Add what the relay wrote itself since the last update, or everything.
    fn catch_up(&mut self, txn: &TransactionMut) -> Result<(), SyncError> {
        if self.seen.as_ref() == Some(&txn.state_vector()) {
            return Ok(());
        }
        let since = txn.encode_diff_v1(self.seen.as_ref().unwrap_or(&StateVector::default()));
        let missed = decode_update(&since, Source::Memory)?.blocks;
        let placed = Admission::of(self, &missed, Source::Memory).and_then(|admitted| match admitted.is_part() {
            false => Ok(admitted.placed),
            true => Err(SyncError::Refused("some of it builds on what isn't there".into())),
        });
        let placed = placed.inspect_err(|e| {
            // It's the relay's own copy, so this isn't the update's fault.
            if !std::mem::replace(&mut self.reported, true) {
                log::error!("a live document doesn't add up, so nothing more goes in: {e}");
            }
        })?;
        self.keep(txn, placed);
        Ok(())
    }
}

/// What of an update can go in.
pub struct Admitted<'a> {
    update: &'a Blocks,
    /// The blocks that can.
    pub placed: Placed,
    /// How many of each run's blocks can.
    taken: Vec<usize>,
    /// Those of the update's blocks that set a key several times.
    several: HashSet<usize>,
    /// Those that can't, with others after them that can.
    skipped: HashSet<usize>,
}

impl Admitted<'_> {
    /// Whether some can't, for want of what they build on.
    pub fn is_part(&self) -> bool {
        !self.skipped.is_empty() || self.update.runs.iter().zip(&self.taken).any(|(run, &taken)| taken < run.blocks.len())
    }

    /// What goes in, or `None` if that's the update as it is. `bytes` are those it
    /// was read from.
    pub fn changed(&self, bytes: &[u8]) -> Option<Vec<u8>> {
        if !self.is_part() && self.several.is_empty() {
            return None;
        }
        let Blocks { blocks, runs, ends_at, .. } = self.update;
        let kept = runs.iter().zip(&self.taken).map(|(run, taken)| (run, run.blocks.start..run.blocks.start + taken));
        // Without any but empty blocks, the client isn't named.
        let kept: Vec<_> = kept.filter(|(_, taken)| blocks[taken.clone()].iter().any(|block| block.len > 0)).collect();
        let mut out = Vec::with_capacity(bytes.len());
        out.write_var(kept.len() as u32);
        for (run, taken) in kept {
            let several = taken.clone().filter(|n| self.several.contains(n)).count();
            out.write_var((taken.len() + several) as u32);
            out.write_var(run.client.get());
            out.write_var(run.clock);
            let mut starts_at = run.starts_at;
            for n in taken {
                let block = &blocks[n];
                if self.skipped.contains(&n) {
                    out.write_u8(BLOCK_SKIP_REF_NUMBER);
                    out.write_var(block.len);
                } else if self.several.contains(&n) {
                    last_value(&mut out, run.client, block, &bytes[..block.ends_at], starts_at);
                } else {
                    out.write_all(&bytes[starts_at..block.ends_at]);
                }
                starts_at = block.ends_at;
            }
        }
        out.write_all(&bytes[*ends_at..]);
        Some(out)
    }
}

/// Write a block of several values, from `starts_at` to the end of `bytes`, as two:
/// one that's deleted, in the same place, and after that the last value.
fn last_value(out: &mut Vec<u8>, client: ClientID, block: &Block, bytes: &[u8], starts_at: usize) {
    let placed = bytes[starts_at] & !0b1111;
    out.write_u8(placed | BLOCK_ITEM_DELETED_REF_NUMBER);
    out.write_all(&bytes[starts_at + 1..block.content_at]);
    out.write_var(block.len - 1);
    out.write_u8(placed | HAS_ORIGIN | BLOCK_ITEM_ANY_REF_NUMBER);
    let before = ID::new(client, block.end() - 2);
    let right = if let Goes::Between(_, right) = block.goes { right } else { None };
    for id in std::iter::once(before).chain(right) {
        out.write_var(id.client.get());
        out.write_var(id.clock);
    }
    out.write_var(1u32);
    out.write_all(&bytes[block.last_value_at..]);
}

/// An update being checked.
struct Admission<'k, 'a> {
    known: &'k Places,
    update: &'a Blocks,
    /// Whether what's past a gap goes in.
    gaps: bool,
    /// Whether what comes after a block that can't go in may still.
    skips: bool,
    placed: HashMap<ClientID, Spans>,
    taken: Vec<usize>,
    /// Whether the next block of each run can't go in, nor any after it.
    stuck: Vec<bool>,
    several: HashSet<usize>,
    skipped: HashSet<usize>,
}

impl<'k, 'a> Admission<'k, 'a> {
    fn of(known: &'k Places, update: &'a Blocks, from: Source) -> Result<Admitted<'a>, SyncError> {
        let runs = update.runs.len();
        let mut admission = Self {
            known,
            update,
            gaps: matches!(from, Source::Reading | Source::Salvage),
            skips: from == Source::Salvage,
            placed: HashMap::new(),
            taken: vec![0; runs],
            stuck: vec![false; runs],
            several: HashSet::new(),
            skipped: HashSet::new(),
        };
        // Runs that wait, each for a block of the next one, and for which.
        let mut waiting: Vec<(usize, ID)> = Vec::new();
        let mut waits = vec![false; runs];
        for first in 0..runs {
            let mut run = first;
            loop {
                let needed = waiting.last().copied();
                if let Some((before, _)) = needed.filter(|&(_, id)| admission.place(id).is_some()) {
                    waiting.pop();
                    waits[before] = false;
                    run = before;
                } else if admission.stuck[run] || admission.taken[run] == update.runs[run].blocks.len() {
                    // It goes no further, so what waits for it won't either.
                    let Some((before, _)) = waiting.pop() else { break };
                    waits[before] = false;
                    admission.leave_next(before);
                    run = before;
                } else if let Some(missing) = admission.next_block(run)? {
                    match update.run_of.get(&missing.client) {
                        Some(&other) if other != run && !waits[other] => {
                            waiting.push((run, missing));
                            waits[run] = true;
                            run = other;
                        }
                        // It isn't in the update, or waits for this one in turn.
                        _ => admission.leave_next(run),
                    }
                } else {
                    admission.taken[run] += 1;
                }
            }
        }
        let Self { placed, mut taken, several, skipped, .. } = admission;
        // A client's blocks don't end in a gap.
        for (run, taken) in update.runs.iter().zip(&mut taken) {
            while *taken > 0 && skipped.contains(&(run.blocks.start + *taken - 1)) {
                *taken -= 1;
            }
        }
        Ok(Admitted { update, placed: Placed(placed), taken, several, skipped })
    }

    /// The next block of this run builds on something that can't come.
    fn leave_next(&mut self, run: usize) {
        if self.skips {
            self.skipped.insert(self.update.runs[run].blocks.start + self.taken[run]);
            self.taken[run] += 1;
        } else {
            self.stuck[run] = true;
        }
    }

    /// Where the block with this id is, or `None` if it's missing.
    fn place(&self, id: ID) -> Option<Place> {
        [&self.known.clients, &self.placed].into_iter().find_map(|clients| {
            let spans = clients.get(&id.client)?;
            Some(spans[span_at(spans, id.clock)?].place)
        })
    }

    /// Place the next block of this run, unless it builds on a block that's
    /// missing: then that one's id.
    fn next_block(&mut self, run: usize) -> Result<Option<ID>, SyncError> {
        let update = self.update;
        let Run { client, ref blocks, .. } = update.runs[run];
        let at = blocks.start + self.taken[run];
        let block = &update.blocks[at];
        // The document has the start of it, or all.
        let has = self.known.clients.get(&client).and_then(|spans| spans.last()).map_or(0, |last| last.to);
        let from = block.clock.max(has);
        if from >= block.end() {
            return Ok(None);
        }
        let before = match from.checked_sub(1).map(|clock| ID::new(client, clock)) {
            Some(id) => match self.place(id) {
                None if !self.gaps => return Ok(Some(id)),
                place => place,
            },
            None => None,
        };
        let refuse = |why: &str| SyncError::Refused(format!("block {}:{} {why}", client.get(), block.clock));
        let list = match (block.kind, block.goes) {
            (Kind::Skip, _) if self.gaps => return Ok(None),
            (Kind::Skip, _) => return Ok(Some(ID::new(client, from))),
            (Kind::Collected, _) => None,
            (_, Goes::InNamed(name)) => Some(List { name, holder: Holder::Named, depth: 0 }),
            (_, Goes::In(id)) => {
                let Some(place) = self.place(id) else { return Ok(Some(id)) };
                inside(id, place).map_err(refuse)?
            }
            (_, Goes::Between(left, right)) => {
                let mut list = None;
                for id in left.into_iter().chain(right) {
                    let Some(place) = self.place(id) else { return Ok(Some(id)) };
                    list = both(list, place).map_err(refuse)?;
                }
                list
            }
        };
        let list = match block.key {
            Some(key) => list.map(|list| List { name: name((list.name, key)), holder: Holder::Key, ..list }),
            None => list,
        };
        // The rest of a block that the document has the start of goes on from there.
        let list = match before.flatten() {
            place if from > block.clock && block.kind != Kind::Collected => both(list, place).map_err(refuse)?,
            _ => list,
        };
        if let Some(list) = list {
            if !list.may_hold(block) {
                return Err(refuse("is of a kind that its list doesn't hold"));
            }
            if matches!(block.kind, Kind::Element | Kind::Text) && list.depth >= MAX_DEPTH {
                return Err(refuse("is a type nested too deep"));
            }
            if list.holder == Holder::Key && block.kind == Kind::Value && block.len > 1 {
                self.several.insert(at);
            }
        }
        let span = Span { from, to: block.end(), place: list.map(|list| (list, block.kind)) };
        add_span(self.placed.entry(client).or_default(), span);
        Ok(None)
    }
}

/// The list inside the block with this id, which is at `place`. There is none in
/// one that was deleted: whatever goes in it is collected.
fn inside(id: ID, place: Place) -> Result<Option<List>, &'static str> {
    let Some((around, kind)) = place else { return Ok(None) };
    let holder = match kind {
        Kind::Element => Holder::Element,
        Kind::Text => Holder::Text,
        Kind::Deleted => return Ok(None),
        _ => return Err("is in something that isn't a type"),
    };
    Ok(Some(List { name: name(("type", id.client, id.clock)), holder, depth: around.depth + 1 }))
}

/// The list of a block that's in `list` and next to one at `place`. A collected
/// one says nothing of a list.
fn both(list: Option<List>, place: Place) -> Result<Option<List>, &'static str> {
    match (list, place) {
        (Some(here), Some((there, _))) if here != there => Err("is in two lists at once"),
        (list, place) => Ok(list.or(place.map(|(there, _)| there))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sync::binary;
    use crate::sync::decode_guard::MESSAGE_CLOCKS;
    use crate::sync::protocol::{process_sync_message, SyncOutcome};
    use rand::rngs::StdRng;
    use rand::{Rng, SeedableRng};
    use std::sync::Mutex;
    use yrs::sync::SyncMessage;
    use yrs::updates::decoder::Decode;
    use yrs::updates::encoder::Encode;
    use yrs::{
        Any, Array, ArrayRef, Doc, GetString, Map, MapRef, Out, Text, Transact, Update, Xml, XmlElementPrelim,
        XmlFragment, XmlFragmentRef, XmlTextPrelim,
    };

    // ============================================================
    // Updates written by hand
    // ============================================================

    type Id = (u64, u32);

    /// Where a block goes.
    enum At {
        /// In the page named `r`, or the list named `l`.
        Root,
        List,
        In(Id),
        After(Id),
        Before(Id),
        Between(Id, Id),
    }

    fn number(out: &mut Vec<u8>, mut n: u64) {
        while n > 127 {
            out.push(128 | (n & 127) as u8);
            n >>= 7;
        }
        out.push(n as u8);
    }

    /// A block of the kind with this number, under `key` if it has one.
    fn block(kind: u8, at: At, key: Option<&str>, content: &[u8]) -> Vec<u8> {
        let named = if matches!(at, At::List) { b'l' } else { b'r' };
        let (flags, ids) = match at {
            At::Root | At::List => (0, vec![]),
            At::In(id) => (0, vec![id]),
            At::After(id) => (HAS_ORIGIN, vec![id]),
            At::Before(id) => (HAS_RIGHT_ORIGIN, vec![id]),
            At::Between(left, right) => (HAS_ORIGIN | HAS_RIGHT_ORIGIN, vec![left, right]),
        };
        let mut out = vec![kind | flags | if key.is_some() { HAS_PARENT_SUB } else { 0 }];
        if ids.is_empty() {
            out.extend([1, 1, named]);
        } else if flags == 0 {
            out.push(0);
        }
        for (client, clock) in ids {
            number(&mut out, client);
            number(&mut out, clock as u64);
        }
        if let Some(key) = key.filter(|_| flags == 0) {
            number(&mut out, key.len() as u64);
            out.extend(key.as_bytes());
        }
        out.extend(content);
        out
    }

    fn element(at: At) -> Vec<u8> {
        block(BLOCK_ITEM_TYPE_REF_NUMBER, at, None, &[TYPE_REFS_XML_ELEMENT, 1, b'p'])
    }

    fn text(at: At) -> Vec<u8> {
        block(BLOCK_ITEM_TYPE_REF_NUMBER, at, None, &[TYPE_REFS_XML_TEXT])
    }

    fn characters(at: At, of: &str) -> Vec<u8> {
        block(BLOCK_ITEM_STRING_REF_NUMBER, at, None, &[&[of.len() as u8], of.as_bytes()].concat())
    }

    fn values(at: At, key: Option<&str>, count: u8) -> Vec<u8> {
        block(BLOCK_ITEM_ANY_REF_NUMBER, at, key, &[vec![count], vec![126; count as usize]].concat())
    }

    fn deleted(at: At, key: Option<&str>, len: u32) -> Vec<u8> {
        let mut content = vec![];
        number(&mut content, len as u64);
        block(BLOCK_ITEM_DELETED_REF_NUMBER, at, key, &content)
    }

    fn collected(len: u8) -> Vec<u8> {
        vec![BLOCK_GC_REF_NUMBER, len]
    }

    fn gap(len: u8) -> Vec<u8> {
        vec![BLOCK_SKIP_REF_NUMBER, len]
    }

    /// `(client, clock of the first, blocks)`, and what's deleted: `(client, clock, how many)`.
    type Sent<'a> = (&'a [(u64, u32, Vec<Vec<u8>>)], &'a [(u64, u32, u32)]);

    fn update((clients, deleted): Sent) -> Vec<u8> {
        let mut out = vec![];
        number(&mut out, clients.len() as u64);
        for (client, clock, blocks) in clients {
            number(&mut out, blocks.len() as u64);
            number(&mut out, *client);
            number(&mut out, *clock as u64);
            out.extend(blocks.concat());
        }
        number(&mut out, deleted.len() as u64);
        for (client, clock, len) in deleted {
            number(&mut out, *client);
            out.push(1);
            number(&mut out, *clock as u64);
            number(&mut out, *len as u64);
        }
        out
    }

    /// A live document, as the relay holds one.
    #[derive(Default)]
    struct Live(Doc, Mutex<Places>);

    impl Live {
        /// A document as it's loaded from what's stored of it, and whether that's all.
        fn load(stored: &[u8]) -> (Self, bool) {
            let (doc, left_out) = binary::live_doc_from_update(stored).expect("it can be loaded");
            (Self(doc, Mutex::default()), !left_out)
        }

        fn with(sent: Sent) -> Self {
            let live = Self::default();
            live.takes(sent);
            live
        }

        fn hear(&self, message: SyncMessage) -> Result<SyncOutcome, SyncError> {
            process_sync_message(&self.0, &self.1, &message.encode_v1())
        }

        /// The whole update goes in.
        fn takes(&self, sent: Sent) {
            let outcome = self.hear(SyncMessage::Update(update(sent))).unwrap_or_else(|e| panic!("refused: {e}"));
            assert!(!outcome.missing && outcome.reply.is_none(), "something is said to be missing");
            self.is_sound();
        }

        /// The update is refused, and changes nothing.
        fn refuses(&self, sent: Sent, why: &str) {
            let before = self.state();
            match self.hear(SyncMessage::Update(update(sent))) {
                Err(SyncError::Refused(said)) => assert!(said.contains(why), "refused for another reason: {said}"),
                other => panic!("expected a refusal, {why}: got {other:?}"),
            }
            assert_eq!(self.state(), before, "and the document is as it was");
        }

        /// Only `clocks` of what clients sent goes in: how many each has then.
        fn takes_as_far_as(&self, sent: Sent, clocks: &[(u64, u32)]) {
            let outcome = self.hear(SyncMessage::Update(update(sent))).unwrap_or_else(|e| panic!("refused: {e}"));
            assert!(outcome.missing, "something is missing");
            let asked = SyncMessage::SyncStep1(self.0.transact().state_vector()).encode_v1();
            assert!(outcome.reply.expect("the sender is asked for it").ends_with(&asked));
            for &(client, clock) in clocks {
                assert_eq!(self.0.transact().state_vector().get(&ClientID::new(client)), clock, "client {client}");
            }
            self.is_sound();
        }

        fn state(&self) -> Vec<u8> {
            self.0.transact().encode_state_as_update_v1(&StateVector::default())
        }

        /// Nothing waits in the document, it can be loaded again, and what's
        /// known of it is what it has.
        fn is_sound(&self) {
            let state = self.state();
            assert!(Live::load(&state).1, "all of it can be loaded again");
            let txn = self.0.transact_mut();
            assert!(txn.store().pending_update().is_none() && txn.store().pending_ds().is_none(), "nothing waits");
            let mut fresh = Places::default();
            fresh.catch_up(&txn).unwrap();
            let mut known = self.1.lock().unwrap();
            known.catch_up(&txn).unwrap();
            for (client, spans) in &fresh.clients {
                let there = &known.clients[client];
                assert_eq!(there.last().unwrap().to, spans.last().unwrap().to, "clocks of {client:?}");
                for span in spans.iter().filter(|span| span.place.is_some()) {
                    let mut clock = span.from;
                    while clock < span.to {
                        let known = there[span_at(there, clock).unwrap()];
                        assert_eq!(known.place.map(|(list, _)| list), span.place.map(|(list, _)| list), "{client:?}:{clock}");
                        clock = known.to;
                    }
                }
            }
        }
    }

    // ============================================================
    // What a document may hold
    // ============================================================

    /// A page with an element, a text in that with a word, and a list with two values.
    fn start() -> Live {
        let blocks = vec![element(At::Root), text(At::In((1, 0))), characters(At::In((1, 1)), "one")];
        Live::with((&[(1, 0, blocks), (2, 0, vec![values(At::List, None, 2), values(At::List, Some("a"), 1)])], &[]))
    }

    const ELEMENT: Id = (1, 0);
    const TEXT: Id = (1, 1);
    const LETTER: Id = (1, 2);
    const VALUE: Id = (2, 0);
    const KEYED: Id = (2, 2);

    #[test]
    fn what_an_editor_writes_goes_in() {
        let bold = |at| block(BLOCK_ITEM_FORMAT_REF_NUMBER, at, None, b"\x04bold\x04true");
        for (what, blocks) in [
            ("a value, and several, in a list", vec![values(At::After(VALUE), None, 1), values(At::Before(VALUE), None, 3)]),
            ("a value under a key, and another after it", vec![values(At::List, Some("b"), 1), values(At::After(KEYED), Some("a"), 1)]),
            ("an attribute", vec![values(At::In(ELEMENT), Some("id"), 1), values(At::After((3, 0)), Some("id"), 1)]),
            ("an element with a text in it", vec![element(At::After(ELEMENT)), text(At::In((3, 0))), characters(At::In((3, 1)), "é 🦈")]),
            ("words among others, one bold", vec![bold(At::Between(LETTER, (1, 3))), characters(At::Between((3, 0), (1, 3)), "two")]),
            ("what was deleted, and collected", vec![deleted(At::After(LETTER), None, 4), deleted(At::In(ELEMENT), Some("id"), 3), collected(2)]),
        ] {
            println!("{what}");
            start().takes((&[(3, 0, blocks)], &[]));
        }
    }

    #[test]
    fn kinds_of_block_that_a_document_does_not_have_are_refused() {
        let doc = start();
        for (kind, content) in [(2, &[1, 1, b'1'][..]), (3, &[1, 1]), (5, &[1, b'1']), (9, &[1, b'd', 118, 0]), (11, &[0]), (15, &[])] {
            doc.refuses((&[(3, 0, vec![block(kind, At::Root, None, content)])], &[]), "no blocks of this kind");
        }
        for kind in [0, 1, 2, 4, 5, 7, 9, 15] {
            doc.refuses((&[(3, 0, vec![block(7, At::In(ELEMENT), None, &[kind, 1, b'p'])])], &[]), "no types of this kind");
        }
    }

    #[test]
    fn a_list_holds_what_it_may_and_nothing_else() {
        let doc = start();
        let bold = |at| block(BLOCK_ITEM_FORMAT_REF_NUMBER, at, None, b"\x04bold\x04true");
        for blocks in [
            // In a named list, or beside something in one.
            vec![characters(At::Root, "a")],
            vec![characters(At::After(VALUE), "a")],
            vec![bold(At::Before(ELEMENT))],
            // In an element.
            vec![characters(At::In(ELEMENT), "a")],
            vec![values(At::After(TEXT), None, 1)],
            // In a text.
            vec![element(At::In(TEXT))],
            vec![text(At::After(LETTER))],
            vec![values(At::Before(LETTER), None, 1)],
            // Under a key, whether it says so or its neighbour does.
            vec![element(At::After(KEYED))],
            vec![characters(At::After(KEYED), "a")],
            vec![block(BLOCK_ITEM_TYPE_REF_NUMBER, At::In(ELEMENT), Some("id"), &[TYPE_REFS_XML_TEXT])],
        ] {
            doc.refuses((&[(3, 0, blocks)], &[]), "a kind that its list doesn't hold");
        }
    }

    // ============================================================
    // Several values for one key
    // ============================================================

    /// A block with these numbers for values.
    fn numbers(at: At, key: Option<&str>, of: Range<u8>) -> Vec<u8> {
        let count = of.len() as u8;
        block(BLOCK_ITEM_ANY_REF_NUMBER, at, key, &[vec![count], of.flat_map(|n| [125, n]).collect()].concat())
    }

    #[test]
    fn several_values_for_a_key_go_in_as_they_would_one_by_one() {
        let key = |at| match at {
            At::In(_) | At::List => Some("new"),
            _ => None,
        };
        const GONE: Id = (1, 5);
        let places: [(&str, fn() -> At, Option<Id>); 6] = [
            ("a key of a list", || At::List, None),
            ("a new attribute", || At::In(ELEMENT), None),
            ("after the value there is", || At::After(KEYED), None),
            ("before it", || At::Before(KEYED), Some(KEYED)),
            ("where another one came in", || At::Between(KEYED, (4, 0)), Some((4, 0))),
            ("an attribute of an element that was deleted", || At::In(GONE), None),
        ];
        for (what, at, right) in places {
            for (first, deleted) in [(0, &[][..]), (0, &[(3, 0, 4)]), (0, &[(3, 1, 2)]), (1, &[]), (3, &[]), (3, &[(3, 0, 4)])] {
                println!("{what}, {first} known, {deleted:?} deleted");
                let next = |n: u8| right.map_or(At::After((3, n as u32 - 1)), |right| At::Between((3, n as u32 - 1), right));
                let one = |n: u8| match n {
                    0 => numbers(at(), key(at()), 0..1),
                    n => numbers(next(n), None, n..n + 1),
                };
                let [together, apart] = [(); 2].map(|_| {
                    let doc = start();
                    let another = numbers(At::After(KEYED), None, 9..10);
                    doc.takes((&[(GONE.0, GONE.1, vec![element(At::After(ELEMENT))]), (4, 0, vec![another])], &[(GONE.0, GONE.1, 1)]));
                    if first > 0 {
                        doc.takes((&[(3, 0, (0..first).map(one).collect())], &[]));
                    }
                    doc
                });
                together.takes((&[(3, 0, vec![numbers(at(), key(at()), 0..4), text(At::Root)])], deleted));
                apart.takes((&[(3, 0, (0..4).map(one).chain([text(At::Root)]).collect())], deleted));
                assert_eq!(together.state(), apart.state());
            }
        }
    }

    #[test]
    fn what_yjs_sends_of_a_key_set_several_times_goes_in() {
        let sent = |hex: &str| (0..hex.len() / 2).map(|n| u8::from_str_radix(&hex[2 * n..2 * n + 2], 16).unwrap()).collect();
        for (map, key, sent, shows) in [
            // A shape moved three times while offline. The editor keeps where it was, for its undo.
            ("shapes:p1", "s1", sent("010207002801097368617065733a7031027331037d017d027d03a80702017d040107010003"), 4),
            // One editor deletes what another has just changed, sets it, and undoes that.
            ("m", "a", sent("020108002801016d0161027d017d03020700a80801017d06a80700027d017d03020801000207010001"), 3),
        ] {
            let doc = Live::default();
            let outcome = doc.hear(SyncMessage::SyncStep2(sent)).unwrap();
            assert!(!outcome.missing && outcome.reply.is_none());
            doc.is_sound();
            // The others get what went in.
            let other = Live::default();
            other.hear(SyncMessage::decode_v1(&outcome.broadcast.unwrap()[1..]).unwrap()).unwrap();
            for doc in [doc, other] {
                let value = doc.0.get_or_insert_map(map).get(&doc.0.transact(), key);
                assert_eq!(value, Some(Out::Any(Any::from(shows as f64))));
            }
        }
    }

    // ============================================================
    // Where blocks go
    // ============================================================

    #[test]
    fn a_block_is_in_one_list() {
        let doc = start();
        for blocks in [
            vec![values(At::Between(VALUE, KEYED), None, 1)],
            vec![element(At::Between(ELEMENT, TEXT))],
            vec![deleted(At::Between(LETTER, TEXT), None, 1)],
            // Two elements, two keys of one, and the same key of two.
            vec![
                element(At::Root),
                element(At::Root),
                element(At::In((3, 0))),
                element(At::In((3, 1))),
                element(At::Between((3, 2), (3, 3))),
            ],
            vec![
                values(At::In(ELEMENT), Some("a"), 1),
                values(At::In(ELEMENT), Some("b"), 1),
                deleted(At::Between((3, 0), (3, 1)), None, 1),
            ],
            vec![
                element(At::Root),
                values(At::In(ELEMENT), Some("a"), 1),
                values(At::In((3, 0)), Some("a"), 1),
                deleted(At::Between((3, 1), (3, 2)), None, 1),
            ],
        ] {
            doc.refuses((&[(3, 0, blocks)], &[]), "in two lists at once");
        }
        for id in [VALUE, KEYED, LETTER] {
            doc.refuses((&[(3, 0, vec![element(At::In(id))])], &[]), "in something that isn't a type");
        }
    }

    #[test]
    fn a_block_goes_on_where_the_document_has_the_start_of_it() {
        let doc = start();
        // The document has "one" of this, in the text.
        doc.takes((&[(1, 2, vec![characters(At::In(TEXT), "one two")])], &[]));
        assert_eq!(doc.0.get_or_insert_xml_fragment("r").get_string(&doc.0.transact()), "<p>one two</p>");
        // It isn't in another list, nor of another kind.
        doc.refuses((&[(1, 2, vec![deleted(At::In(ELEMENT), None, 9)])], &[]), "in two lists at once");
        doc.refuses((&[(1, 2, vec![values(At::List, None, 9)])], &[]), "in two lists at once");
        doc.refuses((&[(1, 2, vec![values(At::After(LETTER), None, 9)])], &[]), "a kind that its list doesn't hold");
        doc.takes((&[(1, 2, vec![deleted(At::In(TEXT), None, 9)])], &[]));
        // What was collected since says nothing of a place.
        doc.takes((&[(1, 2, vec![collected(12)])], &[]));
    }

    #[test]
    fn what_goes_in_something_deleted_is_collected_with_it() {
        let doc = start();
        doc.takes((&[], &[(1, 0, 1)]));
        let blocks = || vec![characters(At::After((1, 4)), "more"), text(At::In(ELEMENT)), characters(At::In((3, 4)), "a")];
        doc.takes((&[(3, 0, blocks())], &[]));
        // The same once it's loaded again, when nothing says where those were.
        let (again, _) = Live::load(&doc.state());
        again.takes((&[(4, 0, vec![characters(At::After((3, 3)), "b"), element(At::In(TEXT)), text(At::In(ELEMENT))])], &[]));
        for doc in [doc, again] {
            assert_eq!(doc.0.get_or_insert_xml_fragment("r").get_string(&doc.0.transact()), "");
        }
    }

    // ============================================================
    // How deep types may nest
    // ============================================================

    /// `depth` elements of one client, each in the one before, the first `at`.
    fn nested(client: u64, depth: u16, at: At) -> (u64, u32, Vec<Vec<u8>>) {
        let below = (1..depth as u32).map(|clock| element(At::In((client, clock - 1))));
        (client, 0, std::iter::once(element(at)).chain(below).collect())
    }

    #[test]
    fn types_nest_to_the_limit_and_no_deeper() {
        let doc = Live::default();
        doc.refuses((&[nested(1, MAX_DEPTH + 1, At::Root)], &[]), "nested too deep");
        doc.takes((&[nested(1, MAX_DEPTH, At::Root)], &[]));
        let innermost = (1, MAX_DEPTH as u32 - 1);
        doc.refuses((&[(2, 0, vec![element(At::In(innermost))])], &[]), "nested too deep");
        doc.takes((&[(2, 0, vec![values(At::In(innermost), Some("a"), 1)])], &[]));
        for at in [At::After(innermost), At::Before(innermost)] {
            doc.refuses((&[nested(3, 2, at)], &[]), "nested too deep");
        }
        doc.takes((&[nested(3, 1, At::After(innermost)), nested(4, 3, At::Root)], &[(1, 0, 1)]));
        doc.refuses((&[nested(5, 2, At::Between((3, 0), (3, 0)))], &[]), "nested too deep");
    }

    #[test]
    fn what_the_relay_writes_itself_counts() {
        let doc = Live::with((&[nested(1, 1, At::Root)], &[]));
        let page = doc.0.get_or_insert_xml_fragment("r");
        let mut txn = doc.0.transact_mut();
        let mut inner = page.push_back(&mut txn, XmlElementPrelim::empty("p"));
        for _ in 1..400 {
            inner = inner.push_back(&mut txn, XmlElementPrelim::empty("p"));
        }
        let id = match AsRef::<yrs::branch::Branch>::as_ref(&inner).id() {
            yrs::BranchID::Nested(id) => (id.client.get(), id.clock),
            named => panic!("{named:?} isn't in anything"),
        };
        drop(txn);
        doc.refuses((&[nested(2, 101, At::In(id))], &[]), "nested too deep");
        doc.takes((&[nested(2, 100, At::In(id))], &[]));
    }

    #[test]
    fn nothing_goes_in_a_document_that_does_not_add_up_itself() {
        let past_a_gap = (77, 1, vec![element(At::Root)]);
        for (blocks, why) in [(nested(77, MAX_DEPTH + 1, At::Root), "nested too deep"), (past_a_gap, "what isn't there")] {
            let doc = start();
            doc.0.transact_mut().apply_update(Update::decode_v1(&update((&[blocks], &[]))).unwrap()).unwrap();
            for _ in 0..2 {
                doc.refuses((&[(3, 0, vec![element(At::Root)])], &[]), why);
            }
        }
    }

    #[test]
    fn what_the_relay_writes_under_another_client_id_counts_too() {
        let doc = start();
        // As a page's first text is, for whoever writes the same to be the same client.
        let first_text = update((&[nested(77, 3, At::Root)], &[]));
        doc.0.transact_mut().apply_update(Update::decode_v1(&first_text).unwrap()).unwrap();
        doc.takes((&[(3, 0, vec![text(At::In((77, 2))), element(At::After((77, 1)))])], &[]));
        doc.refuses((&[(4, 0, vec![element(At::Between((77, 0), (77, 1)))])], &[]), "in two lists at once");
        // And more of it, with its own in between.
        doc.0.get_or_insert_array("l").push_back(&mut doc.0.transact_mut(), 1.0);
        let more = update((&[(77, 3, vec![text(At::In((77, 1)))])], &[]));
        doc.0.transact_mut().apply_update(Update::decode_v1(&more).unwrap()).unwrap();
        doc.takes((&[(5, 0, vec![characters(At::In((77, 3)), "words")])], &[]));
    }

    #[test]
    fn a_stored_document_is_checked_as_well() {
        binary::doc_from_update(&update((&[nested(1, MAX_DEPTH, At::Root)], &[]))).expect("at the limit");
        for (blocks, why) in [
            (nested(1, MAX_DEPTH + 1, At::Root), "nested too deep"),
            ((1, 0, vec![element(At::Root), text(At::In((1, 0))), element(At::Between((1, 0), (1, 1)))]), "two lists"),
        ] {
            let said = binary::doc_from_update(&update((&[blocks], &[]))).unwrap_err();
            assert!(said.contains(why), "{said}");
        }
    }

    // ============================================================
    // What's missing
    // ============================================================

    #[test]
    fn what_builds_on_something_missing_is_left_out() {
        let more = || vec![element(At::After(ELEMENT)), element(At::After((9, 0))), element(At::After(ELEMENT))];
        // Client 9's isn't there. What this client wrote after that can't go in before it.
        start().takes_as_far_as((&[(3, 0, more())], &[]), &[(3, 1)]);
        // Nor can what others built on that, while the rest goes in.
        let on_that = vec![text(At::In((3, 0))), text(At::In((3, 2)))];
        start().takes_as_far_as((&[(3, 0, more()), (4, 0, on_that)], &[]), &[(3, 1), (4, 1)]);
        // An earlier one of its own, said to be left out or not.
        start().takes_as_far_as((&[(3, 1, vec![element(At::Root)])], &[]), &[(3, 0)]);
        start().takes_as_far_as((&[(3, 0, vec![element(At::Root), gap(1), element(At::Root)])], &[]), &[(3, 1)]);
        start().takes_as_far_as((&[(3, 0, vec![element(At::In((3, 0)))])], &[]), &[(3, 0)]);
        // Two that wait for each other.
        let around = [(3, 0, vec![element(At::Root), element(At::In((4, 1)))]), (4, 0, vec![element(At::Root), element(At::In((3, 1)))])];
        start().takes_as_far_as((&around, &[]), &[(3, 1), (4, 1)]);
        // A deletion of what isn't there. One of what is does its work, whatever is left out.
        for blocks in [vec![element(At::Root)], more()] {
            let doc = start();
            doc.takes_as_far_as((&[(3, 0, blocks)], &[(9, 0, 1), (2, 1, 5)]), &[(3, 1), (2, 3)]);
            assert_eq!(doc.0.get_or_insert_array("l").len(&doc.0.transact()), 1);
        }
    }

    #[test]
    fn it_does_not_matter_in_which_order_an_update_has_its_clients() {
        // Each builds on the other's, back and forth.
        let one = (3, 0, vec![element(At::Root), element(At::In((4, 0))), element(At::In((4, 1)))]);
        let two = (4, 0, vec![element(At::In((3, 0))), element(At::In((3, 1))), element(At::In((3, 2)))]);
        start().takes((&[one.clone(), two.clone()], &[]));
        start().takes((&[two, one], &[]));
    }

    #[test]
    fn whoever_builds_on_something_missing_is_asked_for_it_and_sends_it() {
        let editor = Doc::with_client_id(7);
        let page = editor.get_or_insert_xml_fragment("r");
        let write = |words: &str| {
            let before = editor.transact().state_vector();
            page.push_back(&mut editor.transact_mut(), XmlTextPrelim::new(words));
            editor.transact().encode_diff_v1(&before)
        };
        let relay = Live::default();
        let _lost = write("one ");
        let outcome = relay.hear(SyncMessage::Update(write("two"))).unwrap();
        assert!(outcome.missing && outcome.broadcast.is_none(), "nothing of it can go in, or is passed on");
        let SyncMessage::SyncStep1(has) = SyncMessage::decode_v1(&outcome.reply.unwrap()[1..]).unwrap() else {
            panic!("it's asked for what's missing");
        };
        let everything = editor.transact().encode_state_as_update_v1(&has);
        let outcome = relay.hear(SyncMessage::SyncStep2(everything)).unwrap();
        assert!(!outcome.missing && outcome.reply.is_none() && outcome.broadcast.is_some());
        assert_eq!(relay.0.get_or_insert_xml_fragment("r").get_string(&relay.0.transact()), "one two");
        relay.is_sound();
    }

    #[test]
    fn one_who_has_sent_everything_is_not_asked_again() {
        let relay = start();
        for (client, rest) in [(3, vec![element(At::In((9, 0)))]), (4, vec![gap(1), element(At::Root)])] {
            let everything = update((&[(client, 0, [vec![element(At::Root)], rest].concat())], &[]));
            let outcome = relay.hear(SyncMessage::SyncStep2(everything)).unwrap();
            assert!(outcome.missing && outcome.reply.is_none());
            // The others are sent what went in.
            let passed_on = update((&[(client, 0, vec![element(At::Root)])], &[]));
            let sent = SyncMessage::Update(passed_on).encode_v1();
            assert_eq!(outcome.broadcast.as_deref().map(|frame| &frame[1..]), Some(&sent[..]));
        }
    }

    #[test]
    fn what_a_stored_document_has_past_a_gap_comes_in_once_the_gap_is_filled() {
        // A relay from before kept these: of client 3 clocks 1 and 2 are missing, of client 4 the first.
        let past = || vec![element(At::Root), element(At::In((3, 3)))];
        let three = (3, 0, [vec![element(At::Root), gap(2)], past()].concat());
        let four = (4, 0, vec![gap(1), element(At::After((3, 0))), element(At::After((3, 3)))]);
        let stored = update((&[three, four, (5, 0, vec![element(At::After((3, 4)))])], &[]));
        let (doc, whole) = Live::load(&stored);
        assert!(!whole);
        doc.is_sound();
        let clocks = |doc: &Live| [3, 4, 5].map(|client| doc.0.transact().state_vector().get(&ClientID::new(client)));
        assert_eq!(clocks(&doc), [1, 0, 0], "and an editor is asked for all from there");
        // Somebody else goes on writing, and then one comes who has it all.
        doc.takes((&[(6, 0, vec![element(At::After((3, 0)))])], &[]));
        let whole = [vec![element(At::Root), element(At::Root), element(At::In((3, 1)))], past()].concat();
        let first = element(At::Root);
        doc.takes((&[(3, 0, whole), (4, 0, vec![first, element(At::After((3, 0))), element(At::After((3, 3)))])], &[]));
        doc.takes((&[(5, 0, vec![element(At::After((3, 4)))])], &[]));
        assert_eq!(clocks(&doc), [5, 3, 1]);
    }

    #[test]
    fn what_can_be_made_out_of_a_stored_document_goes_on_past_what_cannot_go_in() {
        let missing = || element(At::After((9, 0)));
        let stored = update((&[(3, 0, vec![element(At::Root), missing(), element(At::Root), missing()]), (4, 0, vec![missing()])], &[]));
        let blocks = decode_update(&stored, Source::Salvage).unwrap().blocks;
        let doc = Doc::new();
        let txn = doc.transact_mut();
        let goes_in = |from| Places::default().admit(&txn, &blocks, from).unwrap().changed(&stored).unwrap();
        // No client ends in a gap, or has nothing else.
        assert_eq!(goes_in(Source::Salvage), update((&[(3, 0, vec![element(At::Root), gap(1), element(At::Root)])], &[])));
        assert_eq!(goes_in(Source::Reading), update((&[(3, 0, vec![element(At::Root)])], &[])));
    }

    /// A relay from before kept what came after something lost, where that didn't
    /// build on it. Its documents have gaps, which the editors fill.
    #[test]
    fn what_an_older_relay_lost_goes_in_when_its_editors_send_it_again() {
        let mut gaps = 0;
        for seed in 0..150 {
            let mut rng = StdRng::seed_from_u64(seed);
            let old = Doc::new();
            let editors = [1, 2].map(|n| Doc::with_client_id(n * 1000 + seed));
            let hear = |doc: &Doc, update: &[u8]| doc.transact_mut().apply_update(Update::decode_v1(update).unwrap()).unwrap();
            for _ in 0..60 {
                let who = rng.gen_range(0..2);
                let before = editors[who].transact().state_vector();
                change(&editors[who], &mut rng);
                let update = editors[who].transact().encode_diff_v1(&before);
                hear(&editors[1 - who], &update);
                if rng.gen_bool(0.8) {
                    hear(&old, &update);
                }
            }
            let stored = old.transact().encode_state_as_update_v1(&StateVector::default());
            let kept = decode_update(&stored, Source::Storage).unwrap().blocks.blocks;
            gaps += kept.iter().filter(|block| block.kind == Kind::Skip).count();
            let shows = |doc: &Doc| {
                let (list, map, page) = roots(doc);
                let txn = doc.transact();
                (list.iter(&txn).map(|value| value.to_string(&txn)).collect::<Vec<_>>(), map.len(&txn), page.get_string(&txn))
            };
            // Read, it has all that such a relay finds in it.
            let loaded = Doc::new();
            hear(&loaded, &stored);
            assert_eq!(shows(&binary::doc_from_update(&stored).unwrap()), shows(&loaded), "seed {seed}");
            let (relay, _) = Live::load(&stored);
            relay.is_sound();
            let has = relay.0.transact().state_vector();
            for editor in &editors {
                let everything = editor.transact().encode_state_as_update_v1(&has);
                relay.hear(SyncMessage::SyncStep2(everything)).unwrap_or_else(|e| panic!("seed {seed}: refused: {e}"));
                relay.is_sound();
            }
            assert_eq!(shows(&relay.0), shows(&editors[0]), "seed {seed}");
        }
        assert!(gaps > 100, "{gaps} gaps: too few to tell");
    }

    // ============================================================
    // Updates that aren't any
    // ============================================================

    #[test]
    fn updates_that_cannot_be_are_refused() {
        let doc = start();
        doc.refuses((&[nested(3, 1, At::Root), nested(3, 1, At::Root)], &[]), "a client twice");
        doc.refuses((&[(3, 0, vec![])], &[]), "a client without blocks");
        doc.refuses((&[(1, 0, vec![]), (3, 0, vec![element(At::Root)])], &[]), "a client without blocks");
        doc.refuses((&[(3, 0, vec![characters(At::In(TEXT), "")])], &[]), "a client without blocks");
        doc.refuses((&[(3, 1, vec![deleted(At::Root, None, u32::MAX)])], &[]), "past the last clock");
        doc.refuses((&[(3, 0, vec![deleted(At::Root, None, u32::MAX), element(At::Root)])], &[]), "past the last clock");
        // `yrs` keeps an empty gap, or an empty collected block, and then can't tell what is where.
        for empty in [gap(0), collected(0)] {
            doc.refuses((&[(3, 0, vec![empty.clone(), element(At::Root)])], &[]), "is empty");
            doc.refuses((&[(3, 0, vec![element(At::Root), empty.clone()])], &[]), "is empty");
            doc.refuses((&[(1, 0, vec![empty, element(At::Root)])], &[(1, 0, 1)]), "is empty");
        }
        // An empty block of any other kind among others is nothing.
        doc.takes((&[(3, 0, vec![characters(At::In((9, 9)), ""), element(At::Root), characters(At::In(TEXT), "")])], &[]));
    }

    #[test]
    fn nobody_can_use_up_the_clocks_of_the_client_the_relay_is() {
        let doc = start();
        let relay = doc.0.client_id().get();
        for clocks in [MESSAGE_CLOCKS + 1, u32::MAX - 1] {
            doc.refuses((&[(relay, 0, vec![deleted(At::List, None, clocks)])], &[]), "past the last clock");
        }
        doc.takes((&[(relay, 0, vec![deleted(At::List, None, MESSAGE_CLOCKS)])], &[]));
        doc.refuses((&[(relay, MESSAGE_CLOCKS, vec![element(At::Root)])], &[]), "past the last clock");
        // The relay goes on from there, and so can the others, also once it's loaded again.
        doc.0.get_or_insert_array("l").push_back(&mut doc.0.transact_mut(), 1.0);
        let last = (relay, MESSAGE_CLOCKS);
        doc.takes((&[(3, 0, vec![values(At::After(last), None, 1)])], &[]));
        let (again, _) = Live::load(&doc.state());
        again.takes((&[(4, 0, vec![values(At::Before(last), None, 1)])], &[]));
        assert_eq!(again.0.get_or_insert_array("l").len(&again.0.transact()), 5);
    }

    /// A value by each client, written after the value of the one before.
    fn one_after_another(clients: Range<u64>) -> Vec<(u64, u32, Vec<Vec<u8>>)> {
        clients.rev().map(|client| (client, 0, vec![values(At::After((client - 1, 0)), None, 1)])).collect()
    }

    #[test]
    fn an_update_from_many_clients_is_applied_and_from_very_many_refused() {
        let doc = Live::with((&[(1, 0, vec![values(At::List, None, 1)])], &[]));
        doc.refuses((&one_after_another(2..10_003), &[]), "too many clients");
        doc.takes((&one_after_another(2..10_002), &[]));
        assert_eq!(doc.0.get_or_insert_array("l").len(&doc.0.transact()), 10_001);
    }

    // ============================================================
    // Whatever editors write
    // ============================================================

    fn roots(doc: &Doc) -> (ArrayRef, MapRef, XmlFragmentRef) {
        (doc.get_or_insert_array("list"), doc.get_or_insert_map("map"), doc.get_or_insert_xml_fragment("page"))
    }

    /// Something somebody might do, anywhere in the document.
    fn change(doc: &Doc, rng: &mut StdRng) {
        let (list, map, page) = roots(doc);
        let mut txn = doc.transact_mut();
        let words = ["a", "two words", "é", "🦈 shark"][rng.gen_range(0..4)];
        let key = ["a", "b", "🦈"][rng.gen_range(0..3)];
        let what = rng.gen_range(0..10);
        match rng.gen_range(0..6) {
            0 => {
                let len = list.len(&txn);
                let index = rng.gen_range(0..=len);
                match what {
                    0..=5 => list.insert_range(&mut txn, index, [Any::Null, Any::from(words), Any::from(1.5)]),
                    _ if len > 0 => list.remove(&mut txn, index.min(len - 1)),
                    _ => {}
                }
            }
            1 if what < 7 => drop(map.insert(&mut txn, key, words)),
            1 => drop(map.remove(&mut txn, key)),
            _ => {
                // Usually go in as far as there is something to go into.
                let mut at = None;
                loop {
                    let children: Vec<Out> = match &at {
                        None => page.children(&txn).map(Out::from).collect(),
                        Some(Out::YXmlElement(element)) => element.children(&txn).map(Out::from).collect(),
                        _ => vec![],
                    };
                    if children.is_empty() || rng.gen_bool(0.2) {
                        break;
                    }
                    at = Some(children[rng.gen_range(0..children.len())].clone());
                }
                match &at {
                    None => in_page(&page, &mut txn, rng, words),
                    Some(Out::YXmlElement(element)) if what < 2 => drop(element.insert_attribute(&mut txn, "a", words)),
                    Some(Out::YXmlElement(element)) => in_page(element, &mut txn, rng, words),
                    Some(Out::YXmlText(text)) => {
                        let len = text.len(&txn);
                        match what {
                            0..=6 => text.insert(&mut txn, 0, words),
                            7 if len > 0 => text.format(&mut txn, 0, len, [("bold".into(), Any::Bool(true))].into()),
                            _ if len > 0 => text.remove_range(&mut txn, 0, len),
                            _ => {}
                        }
                    }
                    _ => {}
                }
            }
        }
    }

    fn in_page(page: &impl XmlFragment, txn: &mut TransactionMut, rng: &mut StdRng, words: &str) {
        let len = page.len(txn);
        let index = rng.gen_range(0..=len);
        match rng.gen_range(0..10) {
            0..=5 => drop(page.insert(txn, index, XmlElementPrelim::empty("p"))),
            6..=7 => drop(page.insert(txn, index, XmlTextPrelim::new(words))),
            _ if len > 0 => page.remove_range(txn, index.min(len - 1), 1),
            _ => {}
        }
    }

    /// People who write in a document at once. What they send can be lost on the
    /// way, and is kept until it's asked for. In the end they all have the same.
    #[test]
    fn whatever_editors_write_goes_in_and_what_gets_lost_is_asked_for() {
        let (mut asked, mut changes) = (0, 0);
        for seed in 0..60 {
            let mut rng = StdRng::seed_from_u64(seed);
            let relay = Live::default();
            let editors: Vec<Doc> = (1..=3).map(|n| Doc::with_client_id(n * 1000 + seed)).collect();
            // What the relay has sent to each that it hasn't heard yet, in order.
            let mut unheard: Vec<Vec<SyncMessage>> = vec![vec![]; editors.len()];
            let mut say = |from: usize, message: SyncMessage, unheard: &mut Vec<Vec<SyncMessage>>| {
                let outcome = relay.hear(message).unwrap_or_else(|e| panic!("seed {seed}: refused: {e}"));
                let read = |frame: Vec<u8>| SyncMessage::decode_v1(&frame[1..]).unwrap();
                if let Some(update) = outcome.broadcast.map(read) {
                    (0..unheard.len()).filter(|to| *to != from).for_each(|to| unheard[to].push(update.clone()));
                }
                asked += u32::from(outcome.missing);
                unheard[from].extend(outcome.reply.map(read));
            };
            for turn in 0..90 {
                let who = rng.gen_range(0..editors.len());
                let editor = &editors[who];
                match rng.gen_range(0..10) {
                    // Hear the next message, or answer it.
                    0..=5 if !unheard[who].is_empty() => match unheard[who].remove(0) {
                        SyncMessage::SyncStep1(has) => {
                            let everything = editor.transact().encode_state_as_update_v1(&has);
                            say(who, SyncMessage::SyncStep2(everything), &mut unheard);
                        }
                        SyncMessage::SyncStep2(update) | SyncMessage::Update(update) => {
                            editor.transact_mut().apply_update(Update::decode_v1(&update).unwrap()).unwrap();
                            assert!(editor.transact().store().pending_update().is_none(), "seed {seed}: they can all be applied");
                        }
                    },
                    6 => {
                        // The relay writes something too.
                        let before = relay.0.transact().state_vector();
                        change(&relay.0, &mut rng);
                        let update = SyncMessage::Update(relay.0.transact().encode_diff_v1(&before));
                        unheard.iter_mut().for_each(|messages| messages.push(update.clone()));
                    }
                    _ => {
                        let before = editor.transact().state_vector();
                        change(editor, &mut rng);
                        changes += 1;
                        // One in eight never arrives.
                        if rng.gen_bool(7.0 / 8.0) {
                            say(who, SyncMessage::Update(editor.transact().encode_diff_v1(&before)), &mut unheard);
                        }
                    }
                }
                if turn % 30 == 29 {
                    relay.is_sound();
                }
            }
            // Everybody joins again, as after a lost connection.
            for (who, editor) in editors.iter().enumerate() {
                let has = relay.0.transact().state_vector();
                say(who, SyncMessage::SyncStep2(editor.transact().encode_state_as_update_v1(&has)), &mut unheard);
            }
            relay.is_sound();
            let content = |doc: &Doc| {
                let (list, map, page) = roots(doc);
                let txn = doc.transact();
                let mut map: Vec<_> = map.iter(&txn).map(|(key, value)| (key.to_string(), value.to_string(&txn))).collect();
                map.sort();
                (list.iter(&txn).map(|value| value.to_string(&txn)).collect::<Vec<_>>(), map, page.get_string(&txn))
            };
            for editor in &editors {
                let everything = relay.0.transact().encode_state_as_update_v1(&editor.transact().state_vector());
                editor.transact_mut().apply_update(Update::decode_v1(&everything).unwrap()).unwrap();
                assert_eq!(content(editor), content(&relay.0), "seed {seed}");
            }
        }
        assert!(asked > 100 && changes > 1_000, "{asked} times of {changes}: too few to tell");
    }
}
