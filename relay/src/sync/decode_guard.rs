//! Taking untrusted bytes in with `yrs`: what it takes on trust is checked
//! first ([`decode_update`], [`decode_sync_message`]), and a panic in it can be
//! contained ([`guard_decode`], [`apply_update`]).
//!
//! # What is checked first
//!
//! `yrs` 0.27 makes room for as many entries as a message declares before it
//! reads any, reads a value inside a value by recursion, however deep, and
//! takes a string's bytes for UTF-8 without looking. Running out of memory or
//! of stack isn't a panic, so there would be nothing to contain. Each check
//! compares what's declared with what's there, and refuses only what couldn't
//! be read anyway, except that text must be text, a client id must fit its 53
//! bits, a deletion must end within a clock's range (which only a debug build
//! would notice), an update names a client once, and there are limits to how
//! many clients it names, how deep a value nests and how far a client's clocks
//! go ([`Source`]).
//!
//! Applying an update has two more: whether its blocks fit in the document
//! ([`crate::sync::places`]), and room on the stack for the clients it names
//! ([`with_room_for`]).
//!
//! # Panics (JP-476)
//!
//! `yrs` treats the client-id width as an internal invariant rather than an
//! input check. `StateVector::decode` (and the update decoder) feed the varint
//! they just read straight into `ClientID::new`, which asserts the value fits
//! the 53-bit JS-safe space:
//!
//! ```text
//! yrs-0.27.3/src/block.rs:92:  debug_assert!(value & Self::MASK == 0);
//! ```
//!
//! A remote peer only has to send a client id >= 2^53 to trip it — roughly ten
//! bytes of well-shaped garbage. `Decode` *is* the untrusted-input boundary and
//! already returns `Result`, so the correct upstream behaviour is `Err`, not an
//! assert. Until that lands we contain it here rather than hand-rolling a
//! second lib0 varint reader to pre-validate: a parallel decoder that can
//! disagree with the real one is a worse bug than the one being fixed.
//!
//! **Debug vs release.** `debug_assert!` is compiled out of release builds, so
//! release does not panic — it silently accepts the truncated id
//! (`ClientID::get` masks the high bits straight back off), which is an
//! identity collision in the CRDT rather than a crash. This guard therefore
//! fixes the crash class only; the truncation is an upstream correctness bug
//! and is reported as such. The ids that say whose blocks or clocks follow are
//! checked first, so there a release build refuses them too.

use std::panic::{catch_unwind, resume_unwind, AssertUnwindSafe};
use std::sync::{Arc, Mutex, PoisonError};

use yrs::encoding::read::{Cursor, Error, Read};
use yrs::encoding::varint::VarInt;
use yrs::sync::SyncMessage;
use yrs::updates::decoder::{Decode, Decoder, DecoderV1};
use yrs::block::BLOCK_SKIP_REF_NUMBER;
use yrs::{Any, ClientID, Doc, ReadTxn, Transact, TransactionMut, Update, WriteTxn, ID};

use crate::server::panic_message;
use crate::sync::places::{Blocks, Places};
use crate::sync::protocol::SyncError;

/// How far a client's clocks may go in a message: half of what there are. Nobody
/// writes that much. The relay is a client as well, under an id that everybody in
/// the document can see and use, and it can't write without a clock.
pub const MESSAGE_CLOCKS: u32 = u32::MAX / 2;

/// How deep a value in a message may nest. Real ones go fewer than ten deep. A
/// document is saved as JSON too, and that has to be read again, with the document's
/// own levels around them. The relay writes none deeper itself
/// ([`crate::sync::hydration::json_to_any`]).
pub const MAX_VALUE_DEPTH: usize = 100;

/// An update, and what its blocks say of themselves.
pub struct Decoded {
    pub update: Update,
    pub blocks: Blocks,
}

/// Where an update comes from.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Source {
    /// A client.
    Message,
    /// A document's sidecar, to go on from.
    Storage,
    /// A document's sidecar, only to read it: nothing more goes in after that.
    Reading,
    /// The same, for all that can be made out of it: what a relay from before showed
    /// of a document that had lost some.
    Salvage,
    /// A document in memory.
    Memory,
}

impl Source {
    fn name(self) -> &'static str {
        match self {
            Source::Message => "sync update",
            Source::Storage | Source::Reading | Source::Salvage => "binary sidecar",
            Source::Memory => "live document",
        }
    }

    /// How many clients one may name.
    fn max_clients(self) -> usize {
        match self {
            Source::Message => 10_000,
            // Far more than anybody's document has: each stands for a time it
            // was opened and edited.
            Source::Storage | Source::Reading | Source::Salvage => 100_000,
            Source::Memory => usize::MAX,
        }
    }

    /// How deep a value may nest.
    fn max_value_depth(self) -> usize {
        match self {
            Source::Message => MAX_VALUE_DEPTH,
            // As deep as JSON is read: a relay from before took such values from it.
            Source::Storage | Source::Reading | Source::Salvage | Source::Memory => 127,
        }
    }

    /// Where the last block of a client may end.
    fn last_clock(self) -> u32 {
        match self {
            Source::Message => MESSAGE_CLOCKS,
            // The relay may have gone on from there.
            Source::Storage | Source::Reading | Source::Salvage | Source::Memory => u32::MAX,
        }
    }
}

/// Decode an update.
pub fn decode_update(bytes: &[u8], from: Source) -> Result<Decoded, SyncError> {
    if clients_named(bytes) > from.max_clients() {
        return Err(SyncError::Refused("an update names too many clients".into()));
    }
    checked(from.name(), || {
        let mut decoder = Checked {
            inner: DecoderV1::from(bytes),
            len: bytes.len(),
            last_number_at: 0,
            deletions_at: None,
            blocks: Blocks::up_to(from.last_clock()),
            max_value_depth: from.max_value_depth(),
            overdrawn: false,
            deleted_from: 0,
        };
        let update = Update::decode(&mut decoder)?;
        // Without deletions, their number is the last there is.
        let Checked { mut blocks, last_number_at, deletions_at, .. } = decoder;
        blocks.finish(deletions_at.unwrap_or(last_number_at))?;
        Ok(Decoded { update, blocks })
    })
}

/// How many clients an update says it has blocks from: its first number. Where
/// even that can't be read, neither can the update.
fn clients_named(bytes: &[u8]) -> usize {
    Cursor::new(bytes).read_var::<u32>().map_or(0, |clients| clients as usize)
}

/// Decode a client's sync message. The update inside one is left as bytes, for
/// [`decode_update`].
pub fn decode_sync_message(body: &[u8]) -> Result<SyncMessage, SyncError> {
    checked("sync frame", || {
        check_state_request(body)?;
        SyncMessage::decode_v1(body)
    })
}

/// [`guard_decode`], telling what a check here refused from what can't be read.
/// Only the checks make an [`Error::Custom`].
fn checked<T>(what: &str, decode: impl FnOnce() -> Result<T, Error>) -> Result<T, SyncError> {
    let mut refused = false;
    let read = guard_decode(what, || decode().inspect_err(|e| refused = matches!(e, Error::Custom(_))));
    read.map_err(|why| if refused { SyncError::Refused(why) } else { SyncError::Decode(why) })
}

/// An update that was applied.
pub struct Applied {
    /// Some of it builds on something the document doesn't have.
    pub missing: bool,
    /// What went in, if that isn't the update as it came.
    pub changed: Option<Vec<u8>>,
}

/// Do `work` in a transaction. A panic in it is held until the transaction has
/// gone.
///
/// A transaction commits as it's dropped. Dropped by a panic, it would commit
/// what was half done in the middle of the clean-up, and a second panic there
/// ends the process. Held, the panic goes on from here as any other does, for
/// the caller to contain.
pub fn in_transaction<T>(doc: &Doc, work: impl FnOnce(&mut TransactionMut) -> T) -> T {
    let mut txn = doc.transact_mut();
    let done = catch_unwind(AssertUnwindSafe(|| work(&mut txn)));
    drop(txn);
    done.unwrap_or_else(|panic| resume_unwind(panic))
}

/// [`decode_update`] and apply it to `doc`, whose `places` these are, as far as it
/// fits.
pub fn apply_update(doc: &Doc, places: &Mutex<Places>, bytes: &[u8], from: Source) -> Result<Applied, SyncError> {
    with_room_for(clients_named(bytes).min(from.max_clients()), || {
        let Decoded { mut update, blocks } = decode_update(bytes, from)?;
        // Held to the end: nothing else goes in meanwhile.
        let mut places = places.lock().unwrap_or_else(PoisonError::into_inner);
        in_transaction(doc, |txn| {
            let admitted = places.admit(txn, &blocks, from)?;
            let changed = admitted.changed(bytes);
            if let Some(changed) = &changed {
                update = decode_update(changed, from)?.update;
            }
            let is_part = admitted.is_part();
            let placed = admitted.placed;
            // If this fails, nothing is known of where it left off.
            let mut known = std::mem::take(&mut *places);
            txn.apply_update(update).map_err(|e| SyncError::Apply(e.to_string()))?;
            if txn.store().pending_update().is_some() {
                log::error!("{}: blocks that were let in are waiting", from.name());
            }
            // Deletions wait for the blocks they delete. They come again with those.
            let missing = is_part || txn.store().pending_ds().is_some();
            txn.prune_pending();
            known.keep(txn, placed);
            *places = known;
            Ok(Applied { missing, changed })
        })
    })
}

/// Do `work` with room on the stack for an update from this many clients. `yrs`
/// 0.27 passes over the clients whose blocks are all in place by recursion, a
/// level each, and a document gains a client each time somebody opens and edits
/// it. (0.28 loops, and doesn't need this.)
fn with_room_for<T: Send>(clients: usize, work: impl FnOnce() -> Result<T, SyncError> + Send) -> Result<T, SyncError> {
    /// So many fit on any thread.
    const FEW: usize = 1_000;
    /// A level takes a quarter of this in a debug build, and a tenth in a release build.
    const BYTES_EACH: usize = 1024;
    if clients <= FEW {
        return work();
    }
    std::thread::scope(|scope| {
        let roomy = std::thread::Builder::new().stack_size((2 << 20) + clients * BYTES_EACH);
        let working = roomy.spawn_scoped(scope, work);
        let working = working.map_err(|e| SyncError::Apply(format!("no thread for a large update: {e}")))?;
        working.join().unwrap_or_else(|panic| resume_unwind(panic))
    })
}

/// `yrs`'s own decoder, with a look ahead at what it would take on trust, and
/// note taken of the blocks.
struct Checked<'a> {
    inner: DecoderV1<'a>,
    /// How many bytes there are to read.
    len: usize,
    /// Where the last number starts that wasn't part of something else.
    last_number_at: usize,
    /// Where the deletions start, once there is one.
    deletions_at: Option<usize>,
    blocks: Blocks,
    max_value_depth: usize,
    /// The deletions coming next declare more than the message holds.
    overdrawn: bool,
    /// Where the deletion being read starts.
    deleted_from: u32,
}

impl Checked<'_> {
    /// The number that comes next, without reading past it.
    fn ahead<T: VarInt>(&mut self) -> Result<T, Error> {
        Cursor::new(self.inner.read_to_end()?).read_var()
    }

    /// How many bytes have been read.
    fn at(&mut self) -> Result<usize, Error> {
        Ok(self.len - self.inner.read_to_end()?.len())
    }

    /// A string that isn't a block's content or a name in front of it.
    fn text(&mut self) -> Result<&str, Error> {
        text(self.inner.read_buf()?)
    }
}

impl Read for Checked<'_> {
    fn read_u8(&mut self) -> Result<u8, Error> {
        self.inner.read_u8()
    }

    fn read_exact(&mut self, len: usize) -> Result<&[u8], Error> {
        self.inner.read_exact(len)
    }

    fn read_var<T: VarInt>(&mut self) -> Result<T, Error> {
        if self.overdrawn {
            return Err(overdrawn());
        }
        self.last_number_at = self.at()?;
        self.inner.read_var()
    }

    fn read_string(&mut self) -> Result<&str, Error> {
        let string = text(self.inner.read_buf()?)?;
        self.blocks.string(string)?;
        Ok(string)
    }
}

impl Decoder for Checked<'_> {
    /// Called before each client's deletions: its id, how many ranges it has,
    /// then the ranges, at least two bytes each. It can't fail, so the read
    /// that follows does.
    fn reset_ds_cur_val(&mut self) {
        self.inner.reset_ds_cur_val();
        // The first time, only their number has been read.
        self.deletions_at.get_or_insert(self.last_number_at);
        let holds = |rest: &[u8]| {
            let mut at = Cursor::new(rest);
            let _client: u64 = at.read_var()?;
            let ranges: u32 = at.read_var()?;
            Ok::<_, Error>(ranges as usize <= (rest.len() - at.next) / 2)
        };
        // Where even that can't be read, neither can the decoder.
        self.overdrawn = !self.inner.read_to_end().and_then(holds).unwrap_or(true);
    }

    fn read_any(&mut self) -> Result<Any, Error> {
        check_value(self.inner.read_to_end()?, self.max_value_depth)?;
        let at = self.at()?;
        self.blocks.value(at)?;
        self.inner.read_any()
    }

    fn read_json(&mut self) -> Result<Any, Error> {
        Any::from_json(self.text()?)
    }

    fn read_key(&mut self) -> Result<Arc<str>, Error> {
        Ok(self.text()?.into())
    }

    fn read_ds_clock(&mut self) -> Result<u32, Error> {
        self.deleted_from = self.inner.read_ds_clock()?;
        Ok(self.deleted_from)
    }

    fn read_ds_len(&mut self) -> Result<u32, Error> {
        let len = self.inner.read_ds_len()?;
        match self.deleted_from.checked_add(len) {
            Some(_) => Ok(len),
            None => Err(Error::Custom("a deletion ends past the last clock".into())),
        }
    }

    fn read_left_id(&mut self) -> Result<ID, Error> {
        let id = self.inner.read_left_id()?;
        self.blocks.left_id(id);
        Ok(id)
    }

    fn read_right_id(&mut self) -> Result<ID, Error> {
        let id = self.inner.read_right_id()?;
        self.blocks.right_id(id);
        Ok(id)
    }

    /// Called before each client's blocks. The clock of the first comes next.
    fn read_client(&mut self) -> Result<ClientID, Error> {
        client_id(self.ahead()?)?;
        let client = self.inner.read_client()?;
        let read = self.at()?;
        let mut rest = Cursor::new(self.inner.read_to_end()?);
        let clock = rest.read_var()?;
        // How many blocks this one has was the last number.
        self.blocks.client(client, clock, self.last_number_at, read + rest.next)?;
        Ok(client)
    }

    /// Called before each block.
    fn read_info(&mut self) -> Result<u8, Error> {
        let at = self.at()?;
        let info = self.inner.read_info()?;
        let skips = if info == BLOCK_SKIP_REF_NUMBER { self.ahead()? } else { 0 };
        self.blocks.start(info, skips, at)?;
        Ok(info)
    }

    fn read_parent_info(&mut self) -> Result<bool, Error> {
        let named = self.inner.read_parent_info()?;
        self.blocks.parent(named);
        Ok(named)
    }

    fn read_type_ref(&mut self) -> Result<u8, Error> {
        let kind = self.inner.read_type_ref()?;
        self.blocks.shared_type(kind)?;
        Ok(kind)
    }

    fn read_len(&mut self) -> Result<u32, Error> {
        let at = self.at()?;
        let len = self.inner.read_len()?;
        self.blocks.length(len, at)?;
        Ok(len)
    }

    fn read_to_end(&mut self) -> Result<&[u8], Error> {
        self.inner.read_to_end()
    }
}

/// A state request names the clients it knows: how many, then an id and a
/// clock for each, at least a byte apiece.
fn check_state_request(body: &[u8]) -> Result<(), Error> {
    const ASKS_FOR_STATE: u8 = 0;
    let mut message = Cursor::new(body);
    if message.read_var::<u8>()? != ASKS_FOR_STATE {
        return Ok(());
    }
    let known = message.read_buf()?;
    let mut at = Cursor::new(known);
    let clients: u32 = at.read_var()?;
    if clients as usize > (known.len() - at.next) / 2 {
        return Err(overdrawn());
    }
    for _ in 0..clients {
        client_id(at.read_var()?)?;
        let _clock: u32 = at.read_var()?;
    }
    Ok(())
}

/// Client ids are 53 bits, what a number holds in JavaScript.
fn client_id(id: u64) -> Result<(), Error> {
    if id >> 53 != 0 {
        return Err(Error::Custom("a client id has more than 53 bits".into()));
    }
    Ok(())
}

/// Walk the value at the start of `bytes` without building it: every value a
/// list or a map declares is there, none nests deeper than this, and text is text.
/// The tags are lib0's, as `Any::decode` reads them.
fn check_value(bytes: &[u8], max_depth: usize) -> Result<(), Error> {
    let mut at = Cursor::new(bytes);
    // The lists and maps being walked, outermost first: how many values each
    // still has, and whether each value has a key. The value itself is one.
    let mut open = vec![(1, false)];
    while let Some((left, keyed)) = open.last_mut() {
        if *left == 0 {
            open.pop();
            continue;
        }
        *left -= 1;
        if *keyed {
            text(at.read_buf()?)?;
        }
        match at.read_u8()? {
            120 | 121 | 126 | 127 => {} // true, false, null, undefined
            125 => {
                at.read_var::<i64>()?;
            }
            124 => {
                at.read_exact(4)?;
            }
            122 | 123 => {
                at.read_exact(8)?;
            }
            119 => {
                text(at.read_buf()?)?;
            }
            116 => {
                at.read_buf()?;
            }
            kind @ (117 | 118) => {
                let values: usize = at.read_var()?;
                if values > bytes.len() - at.next {
                    return Err(overdrawn());
                }
                if open.len() > max_depth {
                    return Err(Error::Custom("a value nests too deep".into()));
                }
                open.push((values, kind == 118));
            }
            _ => return Err(Error::UnexpectedValue),
        }
    }
    Ok(())
}

fn text(bytes: &[u8]) -> Result<&str, Error> {
    std::str::from_utf8(bytes).map_err(|_| Error::Custom("a string is not text".into()))
}

fn overdrawn() -> Error {
    Error::Custom("the message declares more than it holds".into())
}

/// Run an untrusted `yrs` decode, converting an upstream **panic** into an
/// ordinary `Err`.
///
/// Sound by construction: the closures below decode a `&[u8]` into an owned
/// value, or build and populate a throwaway `Doc` that the caller drops on
/// error. Neither touches shared state, so unwinding out of one cannot leave a
/// live document half-mutated — `AssertUnwindSafe` here is a real guarantee,
/// not a suppression.
///
/// Deliberately *not* applied to `apply_update` against the live authoritative
/// `Doc`: that call mutates shared state, so catching an unwind mid-apply would
/// trade a loud crash for a silently inconsistent document. A panic there must
/// stay fatal to the connection.
pub fn guard_decode<T, E: std::fmt::Display>(
    what: &str,
    decode: impl FnOnce() -> Result<T, E>,
) -> Result<T, String> {
    match catch_unwind(AssertUnwindSafe(decode)) {
        Ok(Ok(value)) => Ok(value),
        Ok(Err(e)) => Err(e.to_string()),
        Err(payload) => {
            let msg = panic_message(&payload);
            // Malformed input is a client-side fault, not a relay fault — warn
            // (not error) so a peer spraying garbage cannot mimic a real
            // server incident in the logs.
            log::warn!("{what}: yrs decoder panicked on malformed input: {msg}");
            Err(format!("decoder panicked on malformed input: {msg}"))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn passes_through_ok_and_err() {
        let ok = guard_decode("t", || Ok::<_, String>(7u8));
        assert_eq!(ok, Ok(7));

        let err = guard_decode("t", || Err::<u8, _>("bad varint"));
        assert_eq!(err, Err("bad varint".to_string()));
    }

    #[test]
    fn converts_panic_into_err() {
        let err = guard_decode("t", || -> Result<u8, String> { panic!("boom") })
            .expect_err("panic must surface as Err");
        assert!(err.contains("boom"), "message should carry the panic text: {err}");
    }
}
