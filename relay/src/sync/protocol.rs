//! Yjs sync-protocol glue (JP-34).
//!
//! DocuShark frames a CRDT message as `[MESSAGE_SYNC=0][lib0 sync body]`.
//! The single `MESSAGE_SYNC` prefix byte *replaces* the y-protocols
//! top-level message tag, so the body is a bare y-protocols **sync**
//! message — `yrs::sync::SyncMessage`, not the top-level `yrs::sync::Message`.
//! We decode it as a `SyncMessage` (lib0-v1, wire-compatible with
//! the JS `y-protocols/sync` client) and drive the authoritative `Doc`.

use std::sync::Mutex;

use yrs::sync::SyncMessage;
use yrs::updates::encoder::Encode;
use yrs::{Doc, ReadTxn, Transact};

use crate::server::protocol::MESSAGE_SYNC;
use crate::sync::decode_guard::{apply_update, decode_sync_message, Applied, Source};
use crate::sync::places::Places;

/// What a single inbound sync frame produced. Both fields are already
/// `MESSAGE_SYNC`-prefixed and ready to put on the wire.
#[derive(Debug, Default)]
pub struct SyncOutcome {
    /// Send only back to the frame's sender (e.g. the SyncStep2 answer to a
    /// SyncStep1 request).
    pub reply: Option<Vec<u8>>,
    /// Fan out to the *other* clients on the same `(workspace, doc)`.
    pub broadcast: Option<Vec<u8>>,
    /// Some of what came builds on changes the document doesn't have, and was
    /// left out. The reply asks for them, unless the sender has just sent all it
    /// has.
    pub missing: bool,
}

/// Failure decoding or applying a sync frame. Non-fatal: the caller logs
/// and keeps the connection open.
#[derive(Debug)]
pub enum SyncError {
    Decode(String),
    Apply(String),
    /// It could be read, and isn't fit to apply or to pass on.
    Refused(String),
}

impl std::fmt::Display for SyncError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let (SyncError::Decode(why) | SyncError::Apply(why) | SyncError::Refused(why)) = self;
        f.write_str(why)
    }
}

/// Decode one inbound sync `body` (the bytes *after* the `MESSAGE_SYNC`
/// prefix), apply it to `doc`, and report what to send.
///
/// * `SyncStep1(sv)` → reply with `SyncStep2(state-as-update)` to the sender.
/// * `SyncStep2(update)` / `Update(update)` → apply, then rebroadcast the
///   update to peers. (Rebroadcasting the received update is idempotent and
///   is exactly what other peers need to converge.)
///
/// `body` is attacker-controlled: it arrives straight off a peer's WebSocket
/// (chunked frames funnel here too, after reassembly). Both decodes therefore
/// go through `decode_guard`, so malformed input is an ordinary
/// `SyncError::Decode`. `places` are those of `doc`.
pub fn process_sync_message(doc: &Doc, places: &Mutex<Places>, body: &[u8]) -> Result<SyncOutcome, SyncError> {
    let (update, is_everything) = match decode_sync_message(body)? {
        SyncMessage::SyncStep1(sv) => {
            let update = doc.transact().encode_state_as_update_v1(&sv);
            return Ok(SyncOutcome {
                reply: Some(frame_sync(SyncMessage::SyncStep2(update))),
                ..SyncOutcome::default()
            });
        }
        SyncMessage::SyncStep2(update) => (update, true),
        SyncMessage::Update(update) => (update, false),
    };
    let Applied { missing, changed } = apply_update(doc, places, &update, Source::Message)?;
    // What went in is what the others can take in, if there is any.
    let update = changed.unwrap_or(update);
    Ok(SyncOutcome {
        missing,
        reply: (missing && !is_everything).then(|| initial_sync_step1(doc)),
        broadcast: (!missing || update != NOTHING).then(|| frame_sync(SyncMessage::Update(update))),
    })
}

/// An update without blocks or deletions.
const NOTHING: [u8; 2] = [0, 0];

/// Build the relay-initiated `SyncStep1` frame that asks a client for what the
/// relay doesn't have: on join, so that it converges onto the relay's
/// authoritative state, and when it builds on something that's missing.
pub fn initial_sync_step1(doc: &Doc) -> Vec<u8> {
    let sv = doc.transact().state_vector();
    frame_sync(SyncMessage::SyncStep1(sv))
}

/// Frame a raw lib0-v1 Yjs `update` as a server-initiated sync message
/// (`MESSAGE_SYNC` + `SyncMessage::Update`), ready for `broadcast_to_doc`.
/// Relay-originated writes (MCP, JP-35) push a CRDT delta to the clients
/// joined to a doc using the *same* frame shape `process_sync_message`
/// rebroadcasts for peer updates — so clients apply it identically, merging
/// rather than reloading.
pub fn frame_update(update: Vec<u8>) -> Vec<u8> {
    frame_sync(SyncMessage::Update(update))
}

/// Prefix a `SyncMessage`'s lib0-v1 encoding with the `MESSAGE_SYNC` byte.
fn frame_sync(msg: SyncMessage) -> Vec<u8> {
    let mut data = Vec::with_capacity(1 + 64);
    data.push(MESSAGE_SYNC);
    data.extend(msg.encode_v1());
    data
}

#[cfg(test)]
mod tests {
    use super::*;
    use yrs::sync::SyncMessage;
    use yrs::updates::decoder::Decode;
    use yrs::updates::encoder::Encode;
    use yrs::{Any, Doc, Map, StateVector, Transact, Update};

    /// Handle a message for a document of which nothing is known yet.
    fn process_sync_message(doc: &Doc, body: &[u8]) -> Result<SyncOutcome, SyncError> {
        super::process_sync_message(doc, &Mutex::default(), body)
    }

    /// A doc carrying a single shape keyed by `id` in the `shapes` map.
    fn doc_with_shape(id: &str) -> Doc {
        let doc = Doc::new();
        let shapes = doc.get_or_insert_map("shapes");
        {
            let mut txn = doc.transact_mut();
            shapes.insert(&mut txn, id, Any::String("rect".into()));
        }
        doc
    }

    #[test]
    fn sync_step1_is_answered_with_step2_state() {
        let server = doc_with_shape("s1");
        let body = SyncMessage::SyncStep1(StateVector::default()).encode_v1();

        let outcome = process_sync_message(&server, &body).unwrap();
        assert!(outcome.broadcast.is_none());
        let reply = outcome.reply.expect("SyncStep1 must be answered");
        assert_eq!(reply[0], MESSAGE_SYNC);

        // The reply must be a SyncStep2 that, applied to a fresh client doc,
        // delivers the server's shape — i.e. the relay is authoritative.
        let update = match SyncMessage::decode_v1(&reply[1..]).unwrap() {
            SyncMessage::SyncStep2(u) => u,
            _ => panic!("expected SyncStep2 reply"),
        };
        let client = Doc::new();
        let cshapes = client.get_or_insert_map("shapes");
        client
            .transact_mut()
            .apply_update(Update::decode_v1(&update).unwrap())
            .unwrap();
        assert!(cshapes.contains_key(&client.transact(), "s1"));
    }

    /// JP-309 end-to-end (headless): a real Yjs update is framed like the
    /// client does, split into many tiny fragments, reassembled by the relay's
    /// `ChunkReassembler`, then applied via this same sync path — proving
    /// chunked delivery merges identically to a single frame and rebroadcasts.
    #[test]
    fn chunked_update_reassembles_and_applies_like_a_single_frame() {
        use crate::server::chunk::ChunkReassembler;
        use std::time::Instant;

        let update = doc_with_shape("s1")
            .transact()
            .encode_state_as_update_v1(&StateVector::default());
        let frame = frame_update(update); // [MESSAGE_SYNC | lib0 Update]

        // Split into deliberately tiny fragments to force reassembly.
        let chunk_size = 7usize;
        let total = frame.len().div_ceil(chunk_size) as u32;
        assert!(total > 1, "test needs multiple fragments");

        let mut r = ChunkReassembler::default();
        let now = Instant::now();
        let msg_id = [9u8; 16];
        let mut reassembled = None;
        for seq in 0..total {
            let start = seq as usize * chunk_size;
            let end = (start + chunk_size).min(frame.len());
            reassembled = r.push(msg_id, seq, total, &frame[start..end], now).unwrap();
        }
        let reassembled = reassembled.expect("complete on the final fragment");
        assert_eq!(reassembled, frame, "reassembled bytes are byte-identical");

        // Apply via the same path handle_sync uses.
        let server = Doc::new();
        let sshapes = server.get_or_insert_map("shapes");
        let outcome = process_sync_message(&server, &reassembled[1..]).unwrap();
        assert!(outcome.broadcast.is_some(), "applied update rebroadcasts to peers");
        assert!(
            sshapes.contains_key(&server.transact(), "s1"),
            "the chunked update merged into the authoritative doc"
        );
    }

    #[test]
    fn update_is_applied_and_rebroadcast() {
        let server = Doc::new();
        let shapes = server.get_or_insert_map("shapes");

        // An update produced elsewhere that inserts s2.
        let producer = doc_with_shape("s2");
        let update = producer
            .transact()
            .encode_state_as_update_v1(&StateVector::default());
        let body = SyncMessage::Update(update).encode_v1();

        let outcome = process_sync_message(&server, &body).unwrap();
        assert!(outcome.reply.is_none());
        let bc = outcome.broadcast.expect("update must be rebroadcast");
        assert_eq!(bc[0], MESSAGE_SYNC);
        assert!(shapes.contains_key(&server.transact(), "s2"));
    }

    /// Independent wire-framing guard: hand-encode the y-protocols sync
    /// "Update" framing (`varuint(messageYjsUpdate=2)` then a
    /// length-prefixed `varuint8array`) WITHOUT yrs's `SyncMessage` encoder,
    /// proving our decode matches the JS `y-protocols` framing — a yrs↔yrs
    /// round-trip alone can't catch a framing bug shared by both ends.
    #[test]
    fn decodes_hand_framed_yprotocols_update() {
        let producer = doc_with_shape("s3");
        let update = producer
            .transact()
            .encode_state_as_update_v1(&StateVector::default());

        let mut body = Vec::new();
        write_varuint(&mut body, 2); // messageYjsUpdate
        write_varuint(&mut body, update.len() as u64); // varuint8array length
        body.extend_from_slice(&update);

        let server = Doc::new();
        let shapes = server.get_or_insert_map("shapes");
        let outcome = process_sync_message(&server, &body).unwrap();
        assert!(outcome.broadcast.is_some());
        assert!(shapes.contains_key(&server.transact(), "s3"));
    }

    /// lib0 unsigned variable-length integer (matches y-protocols/lib0).
    fn write_varuint(out: &mut Vec<u8>, mut n: u64) {
        loop {
            let mut byte = (n & 0x7f) as u8;
            n >>= 7;
            if n != 0 {
                byte |= 0x80;
            }
            out.push(byte);
            if n == 0 {
                break;
            }
        }
    }

    // ============================================================
    // JP-476: oversized client ids must be rejected, never panic
    // ============================================================
    //
    // `yrs` asserts its 53-bit client-id bound *inside* the decoder
    // (`block.rs:92`) instead of returning `Err`, so a peer can panic the frame
    // handler with a client id >= 2^53. Two production call sites read one from
    // untrusted bytes — `StateVector::decode` (`state_vector.rs:125`, the
    // SyncStep1 path) and `impl Decode for ClientID` (`block.rs:149`, the update
    // path) — so both are pinned here.
    //
    // These shrink the randomized finding to a fixed input: the original was
    // `DOCUSHARK_FUZZ_SEED=1785484546059070237` against
    // `fuzz_ws_awareness_and_mcp_workspace_mismatch`, where a garbage SYNC frame
    // panicked the handler, dropped the sender's socket, and surfaced as the
    // *next* iteration's awareness assertion. A seed only reproduces by luck;
    // these always do.

    /// One bit past the largest client id `yrs` accepts.
    const OVERSIZED_CLIENT_ID: u64 = 1 << 53;

    #[test]
    fn oversized_client_id_in_sync_step1_is_rejected_not_panicked() {
        let mut sv = Vec::new();
        write_varuint(&mut sv, 1); // one state-vector entry
        write_varuint(&mut sv, OVERSIZED_CLIENT_ID); // client
        write_varuint(&mut sv, 0); // clock

        let mut body = Vec::new();
        write_varuint(&mut body, 0); // MSG_SYNC_STEP_1
        write_varuint(&mut body, sv.len() as u64); // length-prefixed buf
        body.extend_from_slice(&sv);

        let doc = doc_with_shape("s1");
        let err = process_sync_message(&doc, &body)
            .expect_err("an out-of-range client id must be rejected");
        assert!(
            matches!(err, SyncError::Refused(_)),
            "expected a refusal, got {err:?}"
        );
    }

    #[test]
    fn oversized_client_id_in_update_is_rejected_not_panicked() {
        let mut update = Vec::new();
        write_varuint(&mut update, 1); // one client block
        write_varuint(&mut update, 1); // one struct in it
        write_varuint(&mut update, OVERSIZED_CLIENT_ID); // client
        write_varuint(&mut update, 0); // clock

        let mut body = Vec::new();
        write_varuint(&mut body, 2); // MSG_SYNC_UPDATE
        write_varuint(&mut body, update.len() as u64);
        body.extend_from_slice(&update);

        let doc = doc_with_shape("s1");
        let err = process_sync_message(&doc, &body)
            .expect_err("an out-of-range client id must be rejected");
        assert!(
            matches!(err, SyncError::Refused(_)),
            "expected a refusal, got {err:?}"
        );
    }

    // ============================================================
    // What a message declares is checked before it's decoded
    // ============================================================

    /// A sync frame: its kind (0 asks for state, 2 carries an update), then `payload`.
    fn frame(kind: u64, payload: &[u8]) -> Vec<u8> {
        let mut body = Vec::new();
        write_varuint(&mut body, kind);
        write_varuint(&mut body, payload.len() as u64);
        body.extend_from_slice(payload);
        body
    }

    /// An update that sets `key` in the `shapes` map to the encoded `value`.
    fn update_setting(key: &str, value: &[u8]) -> Vec<u8> {
        let mut update = vec![1, 1, 7, 0]; // one client, one block; client 7 from its first change
        update.push(0b0010_1000); // a value, under a key of its parent
        update.push(1); // the parent is a named root
        write_varuint(&mut update, 6);
        update.extend_from_slice(b"shapes");
        write_varuint(&mut update, key.len() as u64);
        update.extend_from_slice(key.as_bytes());
        update.push(1); // one value
        update.extend_from_slice(value);
        update.push(0); // nothing deleted
        update
    }

    fn refusal(body: &[u8]) -> String {
        match process_sync_message(&doc_with_shape("s1"), body) {
            Err(SyncError::Refused(why)) => why,
            other => panic!("expected the message to be refused, got {other:?}"),
        }
    }

    #[test]
    fn a_state_request_naming_more_clients_than_it_holds_is_refused() {
        let naming = |clients: u32| {
            let mut known = Vec::new();
            write_varuint(&mut known, clients as u64);
            known.extend_from_slice(&[1, 1, 2, 2]); // two of them
            frame(0, &known)
        };
        process_sync_message(&doc_with_shape("s1"), &naming(2)).expect("as many as it holds");
        assert!(refusal(&naming(3)).contains("more than it holds"));
        assert!(refusal(&naming(u32::MAX)).contains("more than it holds"));
    }

    #[test]
    fn an_update_deleting_more_ranges_than_it_holds_is_refused() {
        let mut update = vec![0, 1, 7]; // no blocks; one client's deletions, client 7
        write_varuint(&mut update, u32::MAX as u64);
        update.extend_from_slice(&[0, 1]); // one range
        assert!(refusal(&frame(2, &update)).contains("more than it holds"));
    }

    #[test]
    fn a_deletion_past_the_last_clock_is_refused() {
        let deleting = |from: u32, len: u32| {
            let mut update = vec![0, 1, 7, 1]; // no blocks; client 7's deletions, in one range
            write_varuint(&mut update, from as u64);
            write_varuint(&mut update, len as u64);
            frame(2, &update)
        };
        process_sync_message(&doc_with_shape("s1"), &deleting(5, u32::MAX - 5)).expect("up to the last clock");
        assert!(refusal(&deleting(5, u32::MAX - 4)).contains("past the last clock"));
    }

    #[test]
    fn a_list_or_map_declaring_more_than_it_holds_is_refused() {
        for kind in [117u8, 118] {
            let mut value = vec![kind];
            write_varuint(&mut value, 1 << 40);
            assert!(refusal(&frame(2, &update_setting("s2", &value))).contains("more than it holds"));
        }
    }

    #[test]
    fn a_value_nested_past_the_limit_is_refused() {
        // Lists of one, each in the next, around a null.
        let nested = |depth: usize| {
            let mut value = [117u8, 1].repeat(depth);
            value.push(126);
            frame(2, &update_setting("s2", &value))
        };
        let doc = doc_with_shape("s1");
        process_sync_message(&doc, &nested(100)).expect("as deep as is let through");
        assert!(refusal(&nested(101)).contains("too deep"));
        assert!(refusal(&nested(200_000)).contains("too deep"));
    }

    /// What the relay puts in a document itself, a stored one or an agent's shape,
    /// it has read as JSON, which may nest deeper than a message.
    #[test]
    fn a_value_as_deep_as_json_is_read_stops_nobody_from_writing() {
        // A relay from before took it from there.
        let depth = (1..).take_while(|&depth| serde_json::from_str::<serde_json::Value>(&nested_json(depth)).is_ok()).last().unwrap();
        let value = (0..depth).fold(Any::Null, |inside, _| Any::Array([inside].into()));
        let doc = doc_with_shape("s1");
        doc.get_or_insert_map("shapes").insert(&mut doc.transact_mut(), "deep", value);
        process_sync_message(&doc, &frame(2, &update_setting("s2", &[126]))).expect("an editor's change goes in");
        let state = doc.transact().encode_state_as_update_v1(&StateVector::default());
        crate::sync::binary::live_doc_from_update(&state).expect("and it can be loaded again");
    }

    fn nested_json(depth: usize) -> String {
        format!("{}1{}", "[".repeat(depth), "]".repeat(depth))
    }

    /// As it does when it moves a shape that an agent drew, or undoes its deletion.
    #[test]
    fn an_editor_can_send_back_whatever_the_relay_makes_of_json() {
        let read = |depth| crate::sync::hydration::json_to_any(&serde_json::from_str(&nested_json(depth)).unwrap());
        assert_eq!(serde_json::to_string(&read(100)).unwrap(), nested_json(100), "all of it");
        for depth in [100, 101, 127] {
            let editor = Doc::new();
            editor.get_or_insert_map("shapes").insert(&mut editor.transact_mut(), "deep", read(depth));
            let update = editor.transact().encode_state_as_update_v1(&StateVector::default());
            process_sync_message(&doc_with_shape("s1"), &frame(2, &update)).unwrap_or_else(|e| panic!("{depth} deep: {e}"));
        }
    }

    #[test]
    fn text_that_is_not_utf8_is_refused() {
        let not_text = [0xF0u8, 0x9F];
        let string = |bytes: &[u8]| {
            let mut value = vec![119u8, bytes.len() as u8];
            value.extend_from_slice(bytes);
            value
        };
        // As a value, as a key inside a value, and as the key it's set under.
        let mut keyed = vec![118u8, 1, 2];
        keyed.extend_from_slice(&not_text);
        keyed.push(126);
        let mut under = update_setting("kk", &[126]);
        let at = under.windows(2).position(|pair| pair == b"kk").unwrap();
        under[at..at + 2].copy_from_slice(&not_text);
        for update in [update_setting("s2", &string(&not_text)), update_setting("s2", &keyed), under] {
            assert!(refusal(&frame(2, &update)).contains("not text"));
        }
        process_sync_message(&doc_with_shape("s1"), &frame(2, &update_setting("s2", &string("🦈".as_bytes()))))
            .expect("text is let through");
    }

    #[test]
    fn an_update_with_everything_a_document_has_is_read_as_the_library_reads_it() {
        use yrs::{Array, Text, Xml, XmlElementPrelim, XmlFragment, XmlTextPrelim};
        let doc = Doc::new();
        let shapes = doc.get_or_insert_map("shapes");
        let order = doc.get_or_insert_array("order");
        let prose = doc.get_or_insert_xml_fragment("prose");
        let words = {
            let mut txn = doc.transact_mut();
            let every = [
                ("nothing", Any::Null),
                ("missing", Any::Undefined),
                ("yes", Any::Bool(true)),
                ("no", Any::Bool(false)),
                ("whole", Any::Number(-117.0)),
                ("half", Any::Number(0.5)),
                ("tenth", Any::Number(0.1)),
                ("big", Any::BigInt(i64::MIN)),
                ("words", Any::String("🦈 é 117 118".into())),
                ("empty", Any::String("".into())),
                ("bytes", Any::Buffer(vec![0u8, 117, 118, 255].into())),
            ];
            let map: std::collections::HashMap<String, Any> =
                every.iter().map(|(k, v)| (k.to_string(), v.clone())).collect();
            // Bytes are only ever part of a value.
            for (key, value) in every.into_iter().filter(|(key, _)| *key != "bytes") {
                shapes.insert(&mut txn, key, value);
            }
            shapes.insert(&mut txn, "map", Any::Map(map.clone().into()));
            let list: Vec<Any> = map.values().cloned().chain([Any::Map(map.clone().into()), Any::Array(vec![].into())]).collect();
            shapes.insert(&mut txn, "list", Any::Array(list.into()));
            order.insert_range(&mut txn, 0, ["a", "b", "c", "d", "e"]);
            let paragraph = prose.insert(&mut txn, 0, XmlElementPrelim::empty("paragraph"));
            paragraph.insert_attribute(&mut txn, "id", "p1");
            let words = paragraph.insert(&mut txn, 0, XmlTextPrelim::new("one two 🦈 three"));
            words.format(&mut txn, 0, 3, [("bold".into(), Any::Bool(true))].into());
            words
        };
        {
            // Deletions in several places, so the delete set has several ranges.
            let mut txn = doc.transact_mut();
            order.remove(&mut txn, 1);
            order.remove(&mut txn, 2);
            words.remove_range(&mut txn, 3, 4);
            shapes.remove(&mut txn, "half");
        }
        let update = doc.transact().encode_state_as_update_v1(&StateVector::default());

        let relay = Doc::new();
        process_sync_message(&relay, &frame(2, &update)).expect("a whole document is let through");
        let read = relay.transact().encode_state_as_update_v1(&StateVector::default());
        assert_eq!(Update::decode_v1(&read).unwrap(), Update::decode_v1(&update).unwrap());
        let missing = relay.get_or_insert_map("shapes").get(&relay.transact(), "map").is_none();
        assert!(!missing, "the map came through");
    }

    /// A transaction commits as it's dropped, by a panic too, and a second panic
    /// in that commit would end the process instead of the connection.
    #[test]
    fn a_panic_in_a_transaction_reaches_the_caller_when_the_commit_panics_too() {
        use std::panic::{catch_unwind, AssertUnwindSafe};
        let doc = doc_with_shape("s1");
        let shapes = doc.get_or_insert_map("shapes");
        let working = || {
            catch_unwind(AssertUnwindSafe(|| {
                crate::sync::decode_guard::in_transaction(&doc, |txn| -> () {
                    shapes.insert(txn, "s2", "half done");
                    panic!("in the work")
                })
            }))
        };
        assert!(working().is_err(), "the caller has the panic to contain");

        let commits = doc.observe_transaction_cleanup(|_, _| panic!("in the commit")).unwrap();
        assert!(working().is_err(), "and when the commit panics as well");

        drop(commits);
        let asks = frame(0, &StateVector::default().encode_v1());
        assert!(process_sync_message(&doc, &asks).unwrap().reply.is_some(), "and the document isn't left locked");
    }

    /// The relay must survive the frame *and stay usable* — the JP-476 failure
    /// mode was not the rejection itself but the panic unwinding out of
    /// `handle_message`, which tore down the sender's connection and made the
    /// next legitimate frame vanish.
    #[test]
    fn doc_still_serves_sync_after_rejecting_an_oversized_client_id() {
        let mut sv = Vec::new();
        write_varuint(&mut sv, 1);
        write_varuint(&mut sv, OVERSIZED_CLIENT_ID);
        write_varuint(&mut sv, 0);
        let mut hostile = Vec::new();
        write_varuint(&mut hostile, 0);
        write_varuint(&mut hostile, sv.len() as u64);
        hostile.extend_from_slice(&sv);

        let server = doc_with_shape("s1");
        assert!(process_sync_message(&server, &hostile).is_err());

        // A well-formed SyncStep1 immediately afterwards still gets an answer.
        let body = SyncMessage::SyncStep1(StateVector::default()).encode_v1();
        let outcome = process_sync_message(&server, &body)
            .expect("relay must keep serving after a rejected frame");
        assert!(outcome.reply.is_some(), "expected a SyncStep2 answer");
    }
}
