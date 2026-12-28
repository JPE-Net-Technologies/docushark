//! A stored document that's opened without some of it, and the body beside it.
//!
//! A sidecar can have changes that build on others that got lost on their way. The
//! document is opened without those ([`binary::live_doc_from_update`]), and an editor
//! that has the lost ones sends them all again. The body stored beside the sidecar shows
//! them too, as plain content, and what a document lacks is filled in from its body, or a
//! newer body laid over it. A page's text that came from there would be there twice once
//! the editor's own is back.

use serde_json::Value;
use yrs::Doc;

use crate::sync::decode_guard::{decode_update, Source};
use crate::sync::prose_ids::in_order_matches;
use crate::sync::prose_parse::{html_to_blocks, PmNode};
use crate::sync::prose_validate::sanitize_blocks;
use crate::sync::{binary, blocks_children_html, dedupe_order, DocHandle};

/// The stored `body` as it is with `doc`, opened from `stored`, saved into it: what `doc`
/// goes without isn't filled in from that.
pub fn body_without(body: &Value, stored: &[u8], doc: &Doc) -> Value {
    let mut without = body.clone();
    if let Ok(has) = decode_update(stored, Source::Reading) {
        // Filling in is for a sidecar from before a document had its shapes or its text in
        // it. If a later one has some, a page that has something in the body has it here too,
        // or it's left out. That's as good as emptied, which is what a save makes of a page
        // that's there, with nothing on it.
        let pages = |pages: Option<&Value>, of: &str| -> Vec<String> {
            let names: Vec<String> = keys(pages).map(|page| format!("{of}:{page}")).collect();
            if has.blocks.any_named(&names) { names } else { vec![] }
        };
        for name in pages(body.get("pages"), "shapes") {
            doc.get_or_insert_map(name.as_str());
        }
        for name in pages(body.pointer("/richTextPages/pages"), "prose") {
            doc.get_or_insert_xml_fragment(name.as_str());
        }
        let active = body.get("activePageId").and_then(Value::as_str).map(str::to_string);
        DocHandle::from_decoded(doc.clone(), active).flatten_into(&mut without);
    }
    without
}

fn keys(of: Option<&Value>) -> impl Iterator<Item = &String> {
    of.and_then(Value::as_object).into_iter().flat_map(serde_json::Map::keys)
}

type Entries = serde_json::Map<String, Value>;

/// A document as it's stored, with all that it's opened without: how a body saved with
/// it may show it. There is none for a document that's opened whole.
#[derive(Default)]
pub struct Stored(Vec<DocHandle>);

impl Stored {
    /// A relay from before had it like the first of these once it had opened it again, and
    /// like the second until then.
    pub fn read(stored: &[u8]) -> Self {
        let read = [binary::doc_from_update(stored), binary::salvaged_doc_from_update(stored)];
        Self(read.into_iter().flatten().map(|doc| DocHandle::from_decoded(doc, None)).collect())
    }

    pub fn each(&self) -> &[DocHandle] {
        &self.0
    }

    /// One of its maps.
    pub fn map(&self, map: &str) -> Before {
        Before(self.0.iter().map(|doc| (doc.named_map_json(map), vec![])).collect())
    }

    /// What somebody did to a page since, going by the `newer` blocks that a newer body has
    /// for it: the changes to make to it as it is `here`. A block that's as it was stored is
    /// none, so what the page is opened without stays with the editor that brings it, and
    /// what's here of a paragraph that isn't whole stays too, to be completed.
    pub fn changes(&self, page: &str, newer: &[PmNode], here: &DocHandle) -> Vec<Change> {
        let read_back = |block: &String| blocks_children_html(&sanitize_blocks(html_to_blocks(block)).0).concat();
        let blocks = |doc: &DocHandle| -> Vec<String> { doc.prose_blocks_html(page).iter().map(read_back).collect() };
        let (here, written) = (blocks(here), blocks_children_html(newer));
        // They wrote on the page as one of these shows it, so on the one it's more like.
        let seen = self.0.iter().map(|doc| {
            let before = blocks(doc);
            let still = in_both(&before, &written);
            (before, still)
        });
        let apart = |(before, still): &(Vec<_>, Vec<Option<usize>>)| before.len() + written.len() - 2 * still.iter().flatten().count();
        let (before, still) = seen.min_by_key(apart).unwrap_or_default();
        let is_here = in_both(&before, &here);

        let mut stays = vec![true; here.len()];
        // For a written block that was there before: where the page goes on after it.
        let mut goes_on = vec![None; written.len()];
        let (mut from, mut from_here) = (0, 0);
        for to in (0..=before.len()).filter(|n| is_here.get(*n).map_or(true, Option::is_some)) {
            // Between two blocks that are here as they were: what's here instead of the
            // others, which goes if somebody took all of those out, or changed them.
            let to_here = is_here.get(to).copied().flatten().unwrap_or(here.len());
            let others: Vec<usize> = still[from..to].iter().copied().flatten().collect();
            if others.is_empty() && from < to {
                stays[from_here..to_here].fill(false);
            }
            others.into_iter().for_each(|n| goes_on[n] = Some(to_here));
            match still.get(to) {
                Some(Some(n)) => goes_on[*n] = Some(to_here + 1),
                Some(None) => stays[to_here] = false,
                None => {}
            }
            (from, from_here) = (to + 1, to_here + 1);
        }

        let mut comes = vec![vec![]; here.len() + 1];
        let mut at = 0;
        for (block, goes_on) in newer.iter().zip(goes_on) {
            match goes_on {
                Some(there) => at = there,
                None => comes[at].push(block.clone()),
            }
        }
        let changes = comes.into_iter().enumerate().map(|(at, comes)| Change { at, goes: stays.get(at) == Some(&false), comes });
        changes.filter(|change| change.goes || !change.comes.is_empty()).collect()
    }

    /// One of its maps, and the list that orders it.
    pub fn ordered(&self, map: &str, order: &str) -> Before {
        Before(self.0.iter().map(|doc| (doc.named_map_json(map), doc.named_order_json(order))).collect())
    }
}

/// What comes before a page's block `at`, and whether that one goes.
#[derive(Debug, PartialEq)]
pub struct Change {
    pub at: usize,
    pub goes: bool,
    pub comes: Vec<PmNode>,
}

/// For each block of `a`, which one of `b` it is, if any. They're in the same order.
fn in_both(a: &[String], b: &[String]) -> Vec<Option<usize>> {
    let mut both = vec![None; a.len()];
    let [a, b] = [a, b].map(|blocks| blocks.iter().map(String::as_str).collect::<Vec<_>>());
    in_order_matches(&a, &b).into_iter().for_each(|(in_a, in_b)| both[in_a] = Some(in_b));
    both
}

/// How a map and its order may have been saved. What a newer body still says the same way,
/// nobody has written since.
pub struct Before(Vec<(Entries, Vec<String>)>);

impl Before {
    /// Whether it had this value under the key, or none.
    pub fn says(&self, key: &str, value: Option<&Value>) -> bool {
        self.0.iter().any(|(entries, _)| entries.get(key) == value)
    }

    /// The order a body gives its `entries`, to be written where it's another here: `None`
    /// if it isn't, or wasn't.
    pub fn order(&self, order: Option<&Value>, entries: &Entries, here: Vec<String>) -> Option<Vec<String>> {
        let has = |id: &str| entries.contains_key(id);
        let order = order.and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str);
        let mut order = dedupe_order(order, has);
        if order == here || self.0.iter().any(|(_, before)| dedupe_order(before.iter().map(String::as_str), has) == order) {
            return None;
        }
        // What the body lacked before as well keeps its place in the list, if it has one.
        order.extend(here.into_iter().filter(|id| !has(id) && self.says(id, None)));
        Some(order)
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;
    use std::panic::{catch_unwind, AssertUnwindSafe};
    use std::sync::atomic::Ordering;

    use rand::rngs::StdRng;
    use rand::{Rng, SeedableRng};
    use serde_json::{json, Value};
    use yrs::sync::SyncMessage;
    use yrs::updates::decoder::Decode;
    use yrs::updates::encoder::Encode;
    use yrs::{Array, Doc, Map, ReadTxn, Text, Transact, Update, XmlElementPrelim, XmlFragment, XmlOut, XmlTextPrelim};

    use super::keys;
    use crate::sync::hydration::json_to_any;
    use crate::sync::DocHandle;

    /// What an editor does. What it writes or draws has a name of its own.
    #[derive(Clone, Debug)]
    enum Does {
        /// Puts something in a map, and its name in the list that orders it.
        Adds(String, String, String, Value),
        /// Puts something under a key, whatever is there.
        Puts(&'static str, &'static str, Value),
        Moves(&'static str, String),
        Erases(&'static str, String),
        Writes(&'static str, String),
        /// Writes a kind of block that this relay doesn't know.
        WritesAnother(&'static str, String),
        /// Goes on with the last paragraph.
        Types(&'static str, String),
        Strikes(&'static str),
    }
    use Does::*;

    fn draws(on: &str, id: &str) -> Does {
        Adds(format!("shapes:{on}"), format!("shapeOrder:{on}"), id.into(), json!({ "id": id, "x": 0 }))
    }

    fn adds_a_page(id: &str) -> Does {
        Adds("prosePages".into(), "prosePageOrder".into(), id.into(), listed(id, id))
    }

    fn cites(id: &str) -> Does {
        Adds("references".into(), "referenceOrder".into(), id.into(), json!({ "id": id }))
    }

    fn defines(name: &str) -> Does {
        Adds("fields".into(), "fieldOrder".into(), name.into(), json!({ "name": name }))
    }

    fn writes(page: &'static str, words: &str) -> Does {
        Writes(page, words.into())
    }

    /// A writing page, or a canvas.
    fn renames(id: &'static str, name: &str) -> Does {
        match id.starts_with('p') {
            true => Puts("canvasPages", id, json!({ "id": id, "name": name })),
            false => Puts("prosePages", id, listed(id, name)),
        }
    }

    /// Do it, and give the message that tells of it.
    fn does(doc: &Doc, what: &Does) -> Vec<u8> {
        let page = |name: &str| doc.get_or_insert_xml_fragment(format!("prose:{name}").as_str());
        let put = |map: &str, key: &str, value: &Value| {
            let map = doc.get_or_insert_map(map);
            let mut txn = doc.transact_mut();
            map.insert(&mut txn, key, json_to_any(value));
            if matches!(key, "title" | "tags") {
                // Comes with its time, and this one is later than any save.
                map.insert(&mut txn, "updatedAt", (1u64 << 50) as f64);
            }
            txn.encode_update_v1()
        };
        match what {
            Adds(map, order, id, entry) => {
                let (map, order) = (doc.get_or_insert_map(map.as_str()), doc.get_or_insert_array(order.as_str()));
                let mut txn = doc.transact_mut();
                map.insert(&mut txn, id.as_str(), json_to_any(entry));
                order.push_back(&mut txn, id.as_str());
                txn.encode_update_v1()
            }
            Puts(map, key, value) => put(map, key, value),
            Moves(on, id) => {
                let shapes = format!("shapes:{on}");
                let drawn = doc.get_or_insert_map(shapes.as_str()).contains_key(&doc.transact(), id);
                if drawn { put(&shapes, id, &json!({ "id": id, "x": 1 })) } else { doc.transact_mut().encode_update_v1() }
            }
            Erases(on, id) => {
                let shapes = doc.get_or_insert_map(format!("shapes:{on}").as_str());
                let mut txn = doc.transact_mut();
                shapes.remove(&mut txn, id);
                txn.encode_update_v1()
            }
            Writes(on, words) => {
                let page = page(on);
                let mut txn = doc.transact_mut();
                page.push_back(&mut txn, XmlElementPrelim::new("paragraph", [XmlTextPrelim::new(words.as_str()).into()]));
                txn.encode_update_v1()
            }
            WritesAnother(on, words) => {
                let page = page(on);
                let mut txn = doc.transact_mut();
                page.push_back(&mut txn, XmlElementPrelim::new("somethingNew", [XmlTextPrelim::new(words.as_str()).into()]));
                txn.encode_update_v1()
            }
            Types(on, words) => {
                let page = page(on);
                let mut txn = doc.transact_mut();
                let last = page.len(&txn).checked_sub(1).and_then(|last| page.get(&txn, last));
                let text = last.and_then(|last| last.into_xml_element()).and_then(|last| last.first_child());
                if let Some(XmlOut::Text(text)) = text {
                    text.push(&mut txn, words);
                }
                txn.encode_update_v1()
            }
            Strikes(on) => {
                let page = page(on);
                let mut txn = doc.transact_mut();
                if page.len(&txn) > 1 {
                    page.remove_range(&mut txn, 0, 1);
                }
                txn.encode_update_v1()
            }
        }
    }

    fn page_entry(id: &str, content: &str) -> Value {
        json!({ "id": id, "name": id, "order": 0, "createdAt": 1, "modifiedAt": 1, "content": content })
    }

    /// The same in the list of pages, without what's on it.
    fn listed(id: &str, name: &str) -> Value {
        json!({ "id": id, "name": name, "order": 0, "createdAt": 1, "modifiedAt": 1 })
    }

    fn body() -> Value {
        json!({
            "id": "d", "name": "A document", "modifiedAt": 1, "serverVersion": 5, "activePageId": "p1", "pageOrder": ["p1", "p2"],
            "pages": { "p1": { "id": "p1", "name": "p1", "shapeOrder": [], "shapes": {} }, "p2": { "id": "p2", "name": "p2", "shapeOrder": [], "shapes": {} } },
            "richTextPages": { "activePageId": "r1", "pageOrder": ["r1", "r2"], "pages": { "r1": page_entry("r1", "<p>There at first</p>"), "r2": page_entry("r2", "") } },
        })
    }

    fn applies(doc: &Doc, update: &[u8]) {
        doc.transact_mut().apply_update(Update::decode_v1(update).unwrap()).unwrap();
    }

    fn everything(doc: &Doc) -> Vec<u8> {
        doc.transact().encode_state_as_update_v1(&yrs::StateVector::default())
    }

    /// A document that an editor worked on, and what a relay from before stored of it.
    struct Stored {
        editor: Doc,
        body: Value,
        sidecar: Vec<u8>,
    }

    impl Stored {
        /// The messages `lost` never arrived.
        fn after(done: &[Does], lost: &[usize]) -> Self {
            Self::by_a_relay_restarted(done, lost, None)
        }

        /// The same, by one that was restarted before a message. That relay is the library
        /// alone.
        fn by_a_relay_restarted(done: &[Does], lost: &[usize], restarted: Option<usize>) -> Self {
            let mut body = body();
            let (editor, mut older) = (Doc::with_client_id(1001), Doc::with_client_id(1 << 40));
            let first = everything(&DocHandle::hydrate(&body, None, true).doc);
            [&editor, &older].iter().for_each(|doc| applies(doc, &first));
            for (n, what) in done.iter().enumerate() {
                if restarted == Some(n) {
                    assert!(DocHandle::from_decoded(older.clone(), Some("p1".into())).flatten_into(&mut body));
                    let stored = everything(&older);
                    older = Doc::with_client_id((1 << 40) + 1);
                    applies(&older, &stored);
                }
                let message = does(&editor, what);
                if !lost.contains(&n) {
                    applies(&older, &message);
                }
            }
            let older = DocHandle::from_decoded(older, Some("p1".into()));
            assert!(older.flatten_into(&mut body));
            Self { editor, body, sidecar: older.encode_binary(5) }
        }

        fn opened(&self) -> DocHandle {
            DocHandle::hydrate(&self.body, Some(&self.sidecar), true)
        }

        /// As a snapshot does: the sidecar, and then the body.
        fn saved(&mut self, relay: &DocHandle) {
            self.sidecar = relay.encode_binary(self.body["serverVersion"].as_u64().unwrap());
            assert!(relay.flatten_into(&mut self.body));
        }

        /// The editor joins again: each sends the other what it lacks.
        fn editor_is_back(&self, relay: &DocHandle) {
            let everything = self.editor.transact().encode_state_as_update_v1(&relay.state_vector());
            relay.handle_sync_message(&SyncMessage::SyncStep2(everything).encode_v1()).expect("nothing is refused");
            let has = self.editor.transact().state_vector();
            let rest = relay.doc.transact().encode_state_as_update_v1(&has);
            applies(&self.editor, &rest);
            same(&shows(relay), &shows_of(&self.editor), "the relay and the editor");
        }
    }

    /// All that a document shows, without the times.
    fn shows(document: &DocHandle) -> Value {
        let mut shown = body();
        assert!(document.flatten_into(&mut shown));
        without_times(shown)
    }

    fn without_times(mut shown: Value) -> Value {
        let untimed = |of: &mut Value| drop(of.as_object_mut().unwrap().remove("modifiedAt"));
        untimed(&mut shown);
        shown["richTextPages"]["pages"].as_object_mut().unwrap().values_mut().for_each(untimed);
        shown
    }

    fn without_names(shown: &mut Value) {
        let unnamed = |of: &mut Value| ["name", "tags", "createdAt"].iter().for_each(|key| drop(of.as_object_mut().unwrap().remove(*key)));
        unnamed(shown);
        ["/pages", "/richTextPages/pages"].iter().for_each(|pages| shown.pointer_mut(pages).unwrap().as_object_mut().unwrap().values_mut().for_each(unnamed));
    }

    fn shows_of(doc: &Doc) -> Value {
        shows(&DocHandle::from_decoded(doc.clone(), Some("p1".into())))
    }

    /// Where two of those differ, and how.
    fn differences(a: &Value, b: &Value) -> Vec<String> {
        let (Value::Object(a), Value::Object(b)) = (a, b) else {
            return if a == b { vec![] } else { vec![format!(": {a} and {b}")] };
        };
        let keys: BTreeSet<&String> = a.keys().chain(b.keys()).collect();
        let under = |key| differences(&a[key], &b[key]).into_iter().map(move |rest| format!("/{key}{rest}"));
        keys.into_iter().flat_map(|key| match (a.get(key), b.get(key)) {
            (Some(_), Some(_)) => under(key).collect(),
            (a, b) => vec![format!("/{key}: {a:?} and {b:?}")],
        }).collect()
    }

    fn same(shown: &Value, expected: &Value, when: &str) {
        let differences = differences(shown, expected);
        assert!(differences.is_empty(), "{when}: {differences:#?}");
    }

    /// A writing page of its own, and a shape on one of the canvases that are there.
    fn an_agent_writes(stored: &mut Value, expected: &mut Value) {
        stored["serverVersion"] = json!(6);
        let on = keys(stored.get("pages")).next().cloned().expect("a canvas");
        for body in [stored, expected] {
            body["richTextPages"]["pages"]["agents"] = page_entry("agents", "<p>An agent's page</p>");
            body["richTextPages"]["pageOrder"].as_array_mut().unwrap().push(json!("agents"));
            body["pages"][&on]["shapes"]["agents"] = json!({ "id": "agents", "x": 7 });
            body["pages"][&on]["shapeOrder"].as_array_mut().unwrap().push(json!("agents"));
        }
    }

    /// One change got lost, and what came after it is in what's stored.
    fn cases() -> Vec<(&'static str, Vec<Does>, usize)> {
        vec![
            ("the rest of a page", vec![draws("p1", "s1"), writes("r1", "Lost"), writes("r1", "Third")], 1),
            ("a whole page", vec![draws("p1", "s1"), writes("r1", "Lost"), writes("r2", "Second page")], 1),
            ("a page and its name", vec![draws("p1", "s1"), draws("p1", "lost"), adds_a_page("r3"), writes("r3", "Third page")], 1),
            ("every shape", vec![writes("r1", "First"), draws("p1", "lost"), draws("p1", "s1"), draws("p1", "s2")], 1),
            ("a page's new name", vec![writes("r2", "Second page"), draws("p1", "lost"), renames("r2", "Renamed"), renames("p1", "Renamed")], 1),
            ("a move, and some of everything", vec![draws("p1", "s1"), draws("p1", "lost"), Moves("p1", "s1".into()), cites("c1"), defines("f1"), writes("r2", "Second page")], 1),
        ]
    }

    /// Once the editor is back, everything is there, and once: whether the document was
    /// only opened before that, or also changed, saved and opened again.
    #[test]
    fn what_a_document_was_opened_without_is_there_once_when_the_editor_is_back() {
        for (what, done, lost) in cases() {
            for saves in 0..3 {
                let mut stored = Stored::after(&done, &[lost]);
                let expected = shows_of(&stored.editor);
                let mut relay = stored.opened();
                assert_ne!(shows(&relay), expected, "{what}: something is left out");
                for _ in 0..saves {
                    stored.saved(&relay);
                    relay = stored.opened();
                }
                stored.editor_is_back(&relay);
                same(&shows(&relay), &expected, &format!("{what}, saved {saves} times"));
                // And it stays so.
                stored.saved(&relay);
                same(&shows(&stored.opened()), &expected, &format!("{what}, saved {saves} times, and opened again"));
            }
        }
    }

    /// An agent wrote to the closed document, so its body is newer than its sidecar.
    #[test]
    fn so_it_is_when_somebody_wrote_to_the_closed_document() {
        for (what, done, lost) in cases() {
            let mut stored = Stored::after(&done, &[lost]);
            let mut expected = shows_of(&stored.editor);
            an_agent_writes(&mut stored.body, &mut expected);
            let relay = stored.opened();
            assert!(relay.has_shape("p1", "agents"), "{what}: what the agent wrote is there");
            stored.editor_is_back(&relay);
            let shown = shows(&relay);
            for page in ["r1", "r2", "agents"] {
                let content = |shown: &Value| shown["richTextPages"]["pages"][page]["content"].clone();
                assert_eq!(content(&shown), content(&expected), "{what}: the text of {page}");
            }
            assert_eq!(shown["pages"], expected["pages"], "{what}: the shapes");
        }
    }

    /// The paragraphs of the first page, as they're shown.
    fn paragraphs(document: &DocHandle) -> Vec<String> {
        let content = shows(document)["richTextPages"]["pages"]["r1"]["content"].as_str().unwrap().to_string();
        content.split("</p>").filter(|words| !words.is_empty()).map(|words| words.trim_start_matches("<p>").to_string()).collect()
    }

    /// An agent changed that page of the closed document.
    fn an_agent_changes(stored: &mut Stored, change: impl Fn(&str) -> String) {
        let content = &mut stored.body["richTextPages"]["pages"]["r1"]["content"];
        let changed = change(content.as_str().unwrap());
        assert_ne!(content.as_str().unwrap(), changed, "a change");
        *content = json!(changed);
        stored.body["serverVersion"] = json!(6);
    }

    /// Only what somebody changed on a page is changed. The rest of what it's opened without
    /// comes once, with the editor, and a paragraph that isn't whole is completed.
    #[test]
    fn so_it_is_when_somebody_wrote_on_the_same_page() {
        let typed = |words: &str| Types("r1", words.into());
        // A drawing got lost. What came after it is in the body as well.
        let whole = [writes("r1", "First"), draws("p1", "lost"), writes("r1", "Third"), writes("r1", "Fourth")];
        let parts = [writes("r1", "First"), typed(" was"), draws("p1", "lost"), typed(" here"), writes("r1", "Third")];
        type Change = fn(&str) -> String;
        let cases: [(&str, &[Does], usize, Change, &[&str], &[&str]); 12] = [
            ("corrected", &whole, 1, |was| was.replace("First", "1st"), &["There at first", "1st"], &["There at first", "1st", "Third", "Fourth"]),
            ("taken out", &whole, 1, |was| was.replace("<p>First</p>", ""), &["There at first"], &["There at first", "Third", "Fourth"]),
            ("put before", &whole, 1, |was| format!("<p>New</p>{was}"), &["New", "There at first", "First"], &["New", "There at first", "First", "Third", "Fourth"]),
            ("put between", &whole, 1, |was| was.replace("<p>First", "<p>New</p><p>First"), &["There at first", "New", "First"], &["There at first", "New", "First", "Third", "Fourth"]),
            ("put last", &whole, 1, |was| format!("{was}<p>New</p>"), &["There at first", "First", "New"], &["There at first", "First", "Third", "Fourth", "New"]),
            ("two corrected", &whole, 1, |was| was.replace("There at", "Here at").replace("First", "1st"), &["Here at first", "1st"], &["Here at first", "1st", "Third", "Fourth"]),
            ("before one that isn't whole", &parts, 2, |was| was.replace("There at", "Here at"), &["Here at first", "First was"], &["Here at first", "First was here", "Third"]),
            ("put on both sides of it", &parts, 2, |was| format!("<p>New</p>{was}<p>Last</p>"), &["New", "There at first", "First was", "Last"], &["New", "There at first", "First was here", "Third", "Last"]),
            // What it's opened without can't be corrected or taken out for good.
            ("corrected past the gap", &whole, 1, |was| was.replace("Third", "3rd"), &["There at first", "First", "3rd"], &["There at first", "First", "Third", "Fourth", "3rd"]),
            ("one that isn't whole", &parts, 2, |was| was.replace("First", "1st"), &["There at first", "1st was here", "First was"], &["There at first", "1st was here", "First was here", "Third"]),
            ("all from there on", &parts, 2, |was| was.replace("<p>First was here</p><p>Third</p>", "<p>New</p>"), &["There at first", "New"], &["There at first", "New", "Third"]),
            ("all of it written anew", &whole, 1, |_| "<p>New</p>".into(), &["New"], &["New", "Third", "Fourth"]),
        ];
        for (what, done, lost, change, opened, back) in cases {
            for saves in 0..3 {
                let mut stored = Stored::after(done, &[lost]);
                an_agent_changes(&mut stored, change);
                let mut relay = stored.opened();
                for _ in 0..saves {
                    stored.saved(&relay);
                    relay = stored.opened();
                }
                assert_eq!(paragraphs(&relay), opened, "{what}, saved {saves} times");
                stored.editor_is_back(&relay);
                let sorted = |mut of: Vec<String>| { of.sort(); of };
                assert_eq!(sorted(paragraphs(&relay)), sorted(back.iter().map(ToString::to_string).collect()), "{what}, saved {saves} times, and the editor is back");
            }
        }
    }

    /// Where nobody wrote on the page, it stays exactly as it is, also with a block that can't
    /// be read back from the body.
    #[test]
    fn a_page_nobody_wrote_on_since_is_left_alone() {
        let done = [writes("r1", "First"), WritesAnother("r1", "Another".into()), draws("p1", "lost"), writes("r1", "Third")];
        let mut stored = Stored::after(&done, &[2]);
        let as_it_is = stored.opened().prose_blocks_html("r1");
        assert_eq!(as_it_is.len(), 3, "without the last: {as_it_is:?}");
        stored.body["serverVersion"] = json!(6);
        stored.body["richTextPages"]["pages"]["r2"]["content"] = json!("<p>An agent's</p>");
        let relay = stored.opened();
        assert_eq!(relay.prose_blocks_html("r1"), as_it_is);
        assert_eq!(relay.prose_html("r2").as_deref(), Some("<p>An agent's</p>"));
    }

    /// A block that's here, and that what was stored doesn't show, isn't one that somebody
    /// took out.
    #[test]
    fn a_block_nobody_can_have_seen_stays() {
        let with = |content: &str| {
            let mut body = body();
            body["richTextPages"]["pages"]["r1"] = page_entry("r1", content);
            body
        };
        let opened = |body: &Value| DocHandle::hydrate(body, None, true);
        let relay = opened(&with("<p>One</p><p>Only here</p><p>Three</p>"));
        let before = super::Stored(vec![opened(&with("<p>One</p><p>Three</p>"))]);
        relay.overlay_since(&with("<p>One</p><p>Three, corrected</p>"), &before);
        assert_eq!(paragraphs(&relay), ["One", "Three, corrected", "Only here"]);
    }

    /// The first text on a page is written the same by every relay that opens the document, so
    /// an editor that met two of them has it once.
    #[test]
    fn a_first_text_is_the_same_for_every_relay_that_opens_it() {
        let mut stored = Stored::after(&[draws("p1", "s1"), draws("p1", "lost"), writes("r1", "Third")], &[1]);
        stored.body["serverVersion"] = json!(6);
        stored.body["richTextPages"]["pages"]["r2"]["content"] = json!("<p>An agent's</p>");
        let (first, second) = (stored.opened(), stored.opened());
        assert!(second.loaded_without_some.load(Ordering::Relaxed));
        applies(&stored.editor, &everything(&first.doc));
        stored.editor_is_back(&second);
        assert_eq!(second.prose_html("r2").as_deref(), Some("<p>An agent's</p>"));
    }

    /// Whatever was written on the page, whatever of that was lost, and whatever an agent did
    /// to blocks that are here whole: each paragraph is there once, as whoever wrote it last
    /// left it.
    #[test]
    fn so_it_is_whatever_somebody_did_to_the_page() {
        let mut parts = 0;
        for seed in 0..500 {
            let mut rng = StdRng::seed_from_u64(seed);
            let done: Vec<Does> = (0..rng.gen_range(3..14)).map(|n| match rng.gen_range(0..11) {
                0..=4 => writes("r1", &format!("n{n}")),
                5..=8 => Types("r1", format!(" n{n}")),
                9 => draws("p1", &format!("n{n}")),
                _ => Strikes("r1"),
            }).collect();
            let lost: Vec<usize> = (0..done.len()).filter(|_| rng.gen_bool(0.2)).collect();
            let restarted = Some(rng.gen_range(0..2 * done.len()));
            let Ok(mut stored) = catch_unwind(AssertUnwindSafe(|| Stored::by_a_relay_restarted(&done, &lost, restarted))) else {
                continue;
            };
            let opened = stored.opened();
            if !opened.loaded_without_some.load(Ordering::Relaxed) {
                continue;
            }
            parts += 1;
            let here = paragraphs(&opened);
            let mut expected = paragraphs(&DocHandle::from_decoded(stored.editor.clone(), Some("p1".into())));
            let content = stored.body["richTextPages"]["pages"]["r1"]["content"].as_str().unwrap().to_string();
            let mut content: Vec<String> = content.split_inclusive("</p>").map(str::to_string).collect();
            for n in 0..rng.gen_range(1..4) {
                let new = format!("agent{n}");
                let block = format!("<p>{new}</p>");
                let at = rng.gen_range(0..=content.len());
                let words = content.get(at).map(|block| block.replace("<p>", "").replace("</p>", "")).unwrap_or_default();
                // One the editor goes on with, or that isn't here, isn't the agent's to change.
                let whole = here.contains(&words) && !expected.iter().any(|other| other.starts_with(&words) && *other != words);
                match rng.gen_range(0..3) {
                    0 if whole => {
                        content[at] = block;
                        expected.retain(|other| *other != words);
                        expected.push(new);
                    }
                    1 if whole && content.len() > 1 => {
                        content.remove(at);
                        expected.retain(|other| *other != words);
                    }
                    _ => {
                        content.insert(at, block);
                        expected.push(new);
                    }
                }
            }
            an_agent_changes(&mut stored, |_| content.concat());
            let mut relay = stored.opened();
            for _ in 0..rng.gen_range(0..3) {
                stored.saved(&relay);
                relay = stored.opened();
            }
            stored.editor_is_back(&relay);
            let mut shown = paragraphs(&relay);
            [&mut shown, &mut expected].into_iter().for_each(|of| of.sort());
            assert_eq!(shown, expected, "seed {seed}: {done:?}, lost {lost:?}, restarted {restarted:?}, by the agent {content:?}");
        }
        assert!(parts > 100, "{parts} had something left out");
    }

    /// What an editor changed later counts, though a relay from before showed and saved it
    /// as it was between.
    #[test]
    fn what_was_changed_again_is_as_it_was_changed_last() {
        let is = |id: &str, n: u8| json!({ "id": id, "name": id, "is": n });
        let of = |n: u8| -> Vec<Does> {
            let puts = [("references", "c1", is("c1", n)), ("fields", "f1", is("f1", n)), ("settings", "paper", json!(n)), ("agentProse", "r1", json!({ "a": n }))];
            let mut puts: Vec<Does> = puts.into_iter().map(|(map, key, value)| Puts(map, key, value)).collect();
            puts.extend([Puts("metadata", "title", json!(format!("Title {n}"))), Puts("metadata", "citationStyle", json!(format!("style {n}"))), renames("r1", &format!("Page {n}"))]);
            puts
        };
        let done = [vec![writes("r1", "Lost")], vec![cites("c1"), defines("f1")], of(1), of(2)].concat();
        let lost: Vec<usize> = [0].into_iter().chain(done.len() - of(2).len()..done.len()).collect();
        for agent in [false, true] {
            let mut stored = Stored::after(&done, &lost);
            assert_eq!(stored.body["references"]["items"]["c1"]["is"], json!(1), "as it was saved");
            let mut expected = shows_of(&stored.editor);
            if agent {
                an_agent_writes(&mut stored.body, &mut expected);
            }
            let relay = stored.opened();
            stored.editor_is_back(&relay);
            same(&shows(&relay), &without_times(expected), &format!("with an agent: {agent}"));
        }
    }

    /// A body in which everything says `n`, with some more pages, shapes and so on than `p1`.
    fn all_of_it(n: &str, more: &[&str]) -> Value {
        let ids: Vec<&str> = ["p1"].iter().chain(more).copied().collect();
        let each = |make: &dyn Fn(&str) -> Value| Value::Object(ids.iter().map(|id| (id.to_string(), make(id))).collect());
        let named = |id: &str| json!({ "id": id, "name": id, "is": n });
        let page = |id: &str| json!({ "id": id, "name": n, "order": 0, "createdAt": 1, "modifiedAt": 1, "content": format!("<p>{n}</p>") });
        json!({
            "id": "d", "name": n, "tags": [n], "modifiedAt": 2, "serverVersion": 6, "activePageId": "p1", "pageOrder": ids,
            "pages": each(&|id| json!({ "id": id, "name": n, "shapeOrder": ids, "shapes": each(&named) })),
            "richTextPages": { "activePageId": "p1", "pageOrder": ids, "pages": each(&page) },
            "references": { "style": n, "itemOrder": ids, "items": each(&named) },
            "fields": { "order": ids, "fields": each(&named) },
            "settings": { "paper": n }, "agentProse": { "p1": { (n): 1 } },
        })
    }

    /// What a newer body still says as it was stored, or still lacks, nobody wrote since: it
    /// stays as it is here. Everything else goes in.
    #[test]
    fn what_a_newer_body_says_as_it_was_stored_is_left_alone() {
        let opened = |body: &Value| DocHandle::hydrate(body, None, true);
        let (here, stored) = (all_of_it("here", &["here", "both"]), all_of_it("stored", &["stored", "both"]));
        let (relay, before) = (opened(&here), super::Stored(vec![opened(&stored)]));
        relay.overlay_since(&stored, &before);
        same(&shows(&relay), &shows(&opened(&here)), "a body that says nothing new");

        relay.overlay_since(&all_of_it("new", &["new"]), &before);
        // What only the document here has isn't in what was stored either, so nobody took it
        // out. What both had is gone.
        let mut expected = all_of_it("new", &["new"]);
        for (entries, order) in [
            ("/pages", "/pageOrder"),
            ("/pages/p1/shapes", "/pages/p1/shapeOrder"),
            ("/richTextPages/pages", "/richTextPages/pageOrder"),
            ("/references/items", "/references/itemOrder"),
            ("/fields/fields", "/fields/order"),
        ] {
            expected.pointer_mut(entries).unwrap()["here"] = here.pointer(entries).unwrap()["here"].clone();
            expected.pointer_mut(order).unwrap().as_array_mut().unwrap().push(json!("here"));
        }
        same(&shows(&relay), &shows(&opened(&expected)), "a body that says something new");

        // Over a document that was opened whole, a body goes as it is.
        relay.doc.get_or_insert_array("shapeOrder:p1").push_back(&mut relay.doc.transact_mut(), "nothing");
        relay.overlay_json(&all_of_it("last", &["last"]));
        assert_eq!(relay.shape_order("p1"), ["p1", "last"]);
        same(&shows(&relay), &shows(&opened(&all_of_it("last", &["last"]))), "no more than the body says");
    }

    /// A sidecar from before a document had the lists of its pages in it, or its text at all.
    #[test]
    fn so_it_is_with_a_sidecar_from_before() {
        let sidecar = |of: Doc| DocHandle::from_decoded(of, Some("p1".into())).encode_binary(5);
        let opens = |body: &Value, doc: &Doc, lost: &[u8]| {
            let older = Doc::with_client_id(1 << 40);
            applies(&older, lost);
            assert!(older.transact().state_vector().is_empty() || !lost.is_empty());
            let relay = DocHandle::hydrate(body, Some(&sidecar(older)), true);
            assert!(relay.loaded_without_some.load(Ordering::Relaxed), "something is left out");
            relay.handle_sync_message(&SyncMessage::SyncStep2(everything(doc)).encode_v1()).expect("nothing is refused");
            shows(&relay)
        };
        // Only shapes, the second message lost: the text is in the body alone.
        let editor = Doc::with_client_id(1001);
        let drawn: Vec<Vec<u8>> = ["s1", "s2", "s3"].map(|id| does(&editor, &draws("p1", id))).into();
        let mut stored = body();
        stored["pages"]["p1"] = json!({ "id": "p1", "name": "p1", "shapeOrder": ["s1", "s3"], "shapes": { "s1": { "id": "s1", "x": 0 }, "s3": { "id": "s3", "x": 0 } } });
        let shown = opens(&stored, &editor, &merged(&[&drawn[0], &drawn[2]]));
        assert_eq!(shown["richTextPages"]["pages"]["r1"]["content"], json!("<p>There at first</p>"), "from the body");
        assert_eq!(shown["pages"]["p1"]["shapeOrder"], json!(["s1", "s2", "s3"]));
        // Text as well, but no lists. All that's on the second page came after what was lost.
        let editor = Doc::with_client_id(1001);
        let written: Vec<Vec<u8>> = [("r1", "First"), ("r1", "Lost"), ("r2", "Second page")].map(|(page, words)| does(&editor, &writes(page, words))).into();
        let mut stored = body();
        stored["richTextPages"]["pages"]["r1"] = page_entry("r1", "<p>First</p>");
        stored["richTextPages"]["pages"]["r2"] = page_entry("r2", "<p>Second page</p>");
        let shown = opens(&stored, &editor, &merged(&[&written[0], &written[2]]));
        let content = |page: &str| shown["richTextPages"]["pages"][page]["content"].clone();
        assert_eq!([content("r1"), content("r2")], [json!("<p>First</p><p>Lost</p>"), json!("<p>Second page</p>")], "once");
    }

    fn merged(updates: &[&[u8]]) -> Vec<u8> {
        yrs::merge_updates_v1(updates).unwrap()
    }

    /// Such a sidecar may show less than the body, so a copy of it is no version of that.
    #[test]
    fn a_sidecar_with_changes_missing_is_no_version_of_its_body() {
        for (what, done, lost) in cases() {
            let holds = |lost: &[usize]| {
                let stored = Stored::after(&done, lost);
                crate::sync::sidecar_holds_body(&stored.sidecar, &stored.body)
            };
            assert_eq!([holds(&[]), holds(&[lost])], [Some(true), Some(false)], "{what}");
        }
    }

    /// An agent's first drawing in a closed document that only had text: the sidecar
    /// has no shapes, and nothing is wrong with it.
    #[test]
    fn an_agents_first_drawing_does_not_make_a_document_anew() {
        let mut stored = Stored::after(&[writes("r1", "First")], &[]);
        stored.body["serverVersion"] = json!(6);
        stored.body["pages"]["p1"]["shapes"]["agents"] = json!({ "id": "agents", "x": 7 });
        stored.body["pages"]["p1"]["shapeOrder"] = json!(["agents"]);
        let mut expected = shows_of(&stored.editor);
        expected["pages"] = stored.body["pages"].clone();
        let relay = stored.opened();
        stored.editor_is_back(&relay);
        same(&shows(&relay), &expected, "with the drawing");
    }

    /// Any document, with any of its messages lost, by a relay that may have been restarted
    /// since. Every other one was written to by an agent while it was closed.
    #[test]
    fn so_it_is_whatever_was_lost() {
        let (mut parts, mut unusable) = (0, 0);
        for seed in 0..500 {
            let mut rng = StdRng::seed_from_u64(seed);
            let mut pages = vec!["r1", "r2"];
            let done: Vec<Does> = (0..rng.gen_range(4..16)).map(|n| {
                let on = ["p1", "p2"][rng.gen_range(0..2)];
                let page = pages[rng.gen_range(0..pages.len())];
                let earlier = format!("n{}", rng.gen_range(0..=n));
                let name = format!("n{n}");
                match rng.gen_range(0..18) {
                    0..=2 => draws(on, &name),
                    3 => Moves(on, earlier),
                    4 => Erases(on, earlier),
                    5..=7 => writes(page, &name),
                    8 => Strikes(page),
                    9 if pages.len() < 3 => {
                        pages.push("r3");
                        adds_a_page("r3")
                    }
                    9..=10 => cites(&name),
                    11 => defines(&name),
                    12 => renames([page, on][rng.gen_range(0..2)], &name),
                    13 => Puts("metadata", "title", json!(name)),
                    14 => Puts("metadata", "tags", json!([name])),
                    15 => Puts("metadata", "citationStyle", json!(name)),
                    16 => Puts("agentProse", page, json!({ (name): 1 })),
                    _ => Puts("settings", "paper", json!(name)),
                }
            }).collect();
            let lost: Vec<usize> = (0..done.len()).filter(|_| rng.gen_bool(0.2)).collect();
            let restarted = Some(rng.gen_range(0..2 * done.len()));
            // The library alone can panic on what's left.
            let Ok(mut stored) = catch_unwind(AssertUnwindSafe(|| Stored::by_a_relay_restarted(&done, &lost, restarted))) else {
                unusable += 1;
                continue;
            };
            let mut expected = shows_of(&stored.editor);
            let agent = seed % 2 == 1;
            if agent {
                an_agent_writes(&mut stored.body, &mut expected);
                expected = without_times(expected);
            }
            let mut relay = stored.opened();
            parts += u32::from(relay.loaded_without_some.load(Ordering::Relaxed));
            for _ in 0..rng.gen_range(0..3) {
                stored.saved(&relay);
                relay = stored.opened();
            }
            stored.editor_is_back(&relay);
            let mut shown = shows(&relay);
            if agent {
                // Where the agent's comes among the others may differ. So may what a page or
                // the document is called: a relay from before may have saved an older name,
                // and nothing tells it from one the agent gave.
                [&mut shown, &mut expected].into_iter().for_each(|shown| {
                    without_names(shown);
                    for order in ["/pageOrder", "/richTextPages/pageOrder", "/pages/p1/shapeOrder", "/pages/p2/shapeOrder", "/references/itemOrder", "/fields/order"] {
                        let order = shown.pointer_mut(order).and_then(Value::as_array_mut);
                        order.into_iter().for_each(|order| order.sort_by_key(Value::to_string));
                    }
                });
            }
            same(&shown, &expected, &format!("seed {seed}: {done:?}, lost {lost:?}, restarted {restarted:?}"));
        }
        assert!(parts > 300 && unusable < 30, "{parts} opened without some, {unusable} unusable: too few to tell");
    }
}
