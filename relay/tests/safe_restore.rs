//! A safe restore (DSK-270), in place (DSK-43).
//!
//! Restoring a version writes it into the same document, as ordinary edits.
//! These tests pin what makes that safe:
//! - the document keeps its id, and gets the version's content back;
//! - what it held at the time of the restore is kept as a version, so a
//!   restore can be undone;
//! - a retry returns the first result instead of restoring again, and two
//!   restores at once restore once;
//! - a tab still holding the old state can't save over the restore;
//! - a document nobody had open is unloaded again, and reopens restored;
//! - a restore over the document size ceiling changes nothing;
//! - agent prose stamps (DSK-14) are the version's: none if it had none.

use std::sync::Arc;

use docushark_relay::auth::WorkspaceRole;
use docushark_relay::config::{TenancyConfig, TenancyMode};
use docushark_relay::server::documents::DocumentStore;
use docushark_relay::server::protocol::{DocId, WorkspaceId};
use docushark_relay::server::{NetworkMode, ServerConfig, WebSocketServer};
use docushark_relay::test_support::OidcTestIssuer;
use reqwest::StatusCode;
use serde_json::{json, Value};
use tempfile::TempDir;

const WS: &str = "ws_restores";

struct Harness {
    base: String,
    issuer: OidcTestIssuer,
    server: Arc<WebSocketServer>,
    _tmp: TempDir,
}

impl Harness {
    async fn start() -> Self {
        let tmp = tempfile::tempdir().expect("tempdir");
        let issuer = OidcTestIssuer::new().await;

        let server = Arc::new(WebSocketServer::new());
        server.set_app_data_dir(tmp.path().to_path_buf()).await;
        server.set_auth(issuer.auth_state()).await;
        server
            .set_tenancy(TenancyConfig {
                mode: TenancyMode::Shared,
                workspace_id: None,
                ..TenancyConfig::default()
            })
            .await;
        server.set_enforce_private_docs(true);
        server
            .set_config(ServerConfig {
                port: 0,
                network_mode: NetworkMode::Localhost,
                max_connections: 0,
            })
            .await
            .expect("set_config");

        let bound = server.start(0).await.expect("start");
        let base = bound
            .strip_prefix("ws://")
            .map(|rest| format!("http://{rest}"))
            .unwrap_or(bound);

        // Keep one handle for the test and leak another for the process
        // lifetime: dropping the last Arc would tear the listener down.
        let kept = server.clone();
        std::mem::forget(server);

        Self { base, issuer, server: kept, _tmp: tmp }
    }

    fn token(&self) -> String {
        self.issuer.mint("alice", WS, WorkspaceRole::Owner)
    }

    fn ids(id: &str) -> (WorkspaceId, DocId) {
        (
            WorkspaceId::from_configured(WS).expect("workspace id"),
            DocId::from_http_path(id.to_string()).expect("doc id"),
        )
    }

    async fn store(&self) -> Arc<DocumentStore> {
        self.server.get_doc_store().await.expect("doc store")
    }

    /// Create a document with one empty page `p1`, the scaffold a restored
    /// version's shapes are merged onto.
    async fn put_doc(&self, id: &str) {
        let resp = reqwest::Client::new()
            .put(format!("{}/api/docs/{}", self.base, id))
            .bearer_auth(self.token())
            .json(&json!({
                "id": id, "name": "Draft", "pageOrder": ["p1"], "activePageId": "p1",
                "pages": { "p1": { "id": "p1", "shapes": {}, "shapeOrder": [] } }
            }))
            .send()
            .await
            .expect("put doc");
        assert!(resp.status().is_success(), "PUT failed: {}", resp.status());
    }

    /// Lay down a version to restore and return its id. REST saves never
    /// write the binary sidecar a version copies (a live session does), so
    /// seed one through the store, built with the real envelope.
    async fn seed_version(&self, id: &str) -> String {
        let (ws, doc) = Self::ids(id);
        let store = self.store().await;
        store.persist_ydoc_binary(&ws, &doc, &sidecar(None)).expect("persist sidecar");
        store.push_recovery_point(&ws, &doc);
        store
            .list_recovery_points(&ws, &doc)
            .first()
            .map(|p| p.id.clone())
            .expect("a version to restore")
    }

    async fn restore(&self, id: &str, point: &str) -> (StatusCode, Value) {
        let resp = reqwest::Client::new()
            .post(format!("{}/api/docs/{}/recovery/{}/restore", self.base, id, point))
            .bearer_auth(self.token())
            .send()
            .await
            .expect("restore");
        let status = resp.status();
        (status, resp.json().await.unwrap_or(Value::Null))
    }

    /// The names of the documents in the library.
    async fn names(&self) -> Vec<String> {
        let body: Value = reqwest::Client::new()
            .get(format!("{}/api/docs", self.base))
            .bearer_auth(self.token())
            .send()
            .await
            .expect("list docs")
            .json()
            .await
            .expect("list json");
        body["documents"]
            .as_array()
            .or_else(|| body.as_array())
            .map(|docs| docs.iter().filter_map(|d| d["name"].as_str().map(str::to_string)).collect())
            .unwrap_or_default()
    }

    /// The stored document body.
    async fn doc(&self, id: &str) -> Value {
        let body: Value = reqwest::Client::new()
            .get(format!("{}/api/docs/{}", self.base, id))
            .bearer_auth(self.token())
            .send()
            .await
            .expect("get doc")
            .json()
            .await
            .expect("doc json");
        match body.get("document") {
            Some(doc) => doc.clone(),
            None => body,
        }
    }

    /// Save `body` as a client does, expecting the stored version when given.
    async fn save(&self, id: &str, body: &Value, expected: Option<u64>) -> StatusCode {
        let mut url = format!("{}/api/docs/{}", self.base, id);
        if let Some(version) = expected {
            url.push_str(&format!("?expectedVersion={version}"));
        }
        reqwest::Client::new()
            .put(url)
            .bearer_auth(self.token())
            .json(body)
            .send()
            .await
            .expect("save")
            .status()
    }

    /// Open Version history: the panel's capture, which saves the document's
    /// state as an on-demand version. Returns whether it saved one.
    async fn capture(&self, id: &str) -> bool {
        let body: Value = reqwest::Client::new()
            .post(format!("{}/api/docs/{}/recovery/capture", self.base, id))
            .bearer_auth(self.token())
            .send()
            .await
            .expect("capture")
            .json()
            .await
            .expect("capture json");
        body["captured"].as_bool().unwrap_or(false)
    }

    /// Lay down `sidecar` as a version and return its id.
    async fn seed_version_of(&self, id: &str, sidecar: &[u8]) -> String {
        let (ws, doc) = Self::ids(id);
        let store = self.store().await;
        store.persist_ydoc_binary(&ws, &doc, sidecar).expect("persist sidecar");
        store.push_recovery_point(&ws, &doc);
        store
            .list_recovery_points(&ws, &doc)
            .first()
            .map(|p| p.id.clone())
            .expect("a version to restore")
    }
}

/// A document body with one shape on page `p1` and a document font.
fn body_with(id: &str, shape: &str, font: &str) -> Value {
    json!({
        "id": id, "name": "Draft", "pageOrder": ["p1"], "activePageId": "p1",
        "pages": { "p1": {
            "id": "p1",
            "shapes": { shape: { "id": shape, "type": "rectangle", "x": 0, "y": 0, "width": 10, "height": 10 } },
            "shapeOrder": [shape]
        } },
        "settings": { "font": font }
    })
}

/// The sidecar a session on `body` would persist: `body` hydrated, encoded.
fn sidecar_of(body: &Value) -> Vec<u8> {
    let (ws, doc) = Harness::ids("doc-version");
    docushark_relay::sync::DocRegistry::new().ensure(&ws, &doc, body, None, false).encode_binary(1)
}

/// A sidecar with one page `p1`; `text` makes its bytes differ.
fn sidecar(text: Option<&str>) -> Vec<u8> {
    let doc = yrs::Doc::new();
    if let Some(text) = text {
        use yrs::{Map, Transact};
        let map = doc.get_or_insert_map("probe");
        let mut txn = doc.transact_mut();
        map.insert(&mut txn, "text", text);
    }
    docushark_relay::sync::DocHandle::from_decoded(doc, Some("p1".to_string())).encode_binary(1)
}

/// The document keeps its id and gets the version's content back: here a
/// shape and the document font, over today's. Nothing else appears.
#[tokio::test]
async fn a_restore_brings_the_version_back_into_the_same_document() {
    let h = Harness::start().await;
    h.put_doc("doc-draft").await;
    let then = body_with("doc-draft", "then-shape", "Then, serif");
    let point = h.seed_version_of("doc-draft", &sidecar_of(&then)).await;
    // Today: a session persisted its state since, and the body was saved.
    let now = body_with("doc-draft", "now-shape", "Now, serif");
    let (ws, id) = Harness::ids("doc-draft");
    h.store().await.persist_ydoc_binary(&ws, &id, &sidecar_of(&now)).expect("persist today's sidecar");
    assert!(h.save("doc-draft", &now, None).await.is_success(), "today's content saved");

    let (status, ack) = h.restore("doc-draft", &point).await;
    assert_eq!(status, StatusCode::OK, "restore failed: {ack}");
    assert_eq!(ack["newDocId"], "doc-draft", "the document keeps its id");

    let doc = h.doc("doc-draft").await;
    let shapes = &doc["pages"]["p1"]["shapes"];
    assert!(shapes.get("then-shape").is_some(), "the version's shape is back: {shapes}");
    assert!(shapes.get("now-shape").is_none(), "today's shape is gone: {shapes}");
    assert_eq!(doc["settings"]["font"], "Then, serif", "the version's settings are back");
    assert_eq!(doc["name"], "Draft", "the name stays");
    assert_eq!(h.names().await, vec!["Draft".to_string()], "no second document");
}

/// What the document held at the restore is kept as one of its versions, so
/// the restore can be undone. Here its latest state (edits saved since the
/// version was taken, with no version of their own yet) must be among them.
#[tokio::test]
async fn a_restore_keeps_what_the_document_held_as_a_version() {
    let h = Harness::start().await;
    h.put_doc("doc-draft").await;
    let point = h.seed_version("doc-draft").await;

    // Edits after the version was taken: saved, not yet a version.
    let (ws, doc) = Harness::ids("doc-draft");
    let latest = sidecar_of(&body_with("doc-draft", "latest-shape", "Now, serif"));
    h.store().await.persist_ydoc_binary(&ws, &doc, &latest).expect("persist latest");

    let (status, body) = h.restore("doc-draft", &point).await;
    assert_eq!(status, StatusCode::OK, "restore failed: {body}");
    assert_eq!(body["newDocId"], "doc-draft", "restored in place");

    // Compared by what a version holds, not its bytes: a closed document is
    // opened and flushed before the capture (DSK-311), which re-encodes it.
    let store = h.store().await;
    let kept = store.list_recovery_points(&ws, &doc).iter().any(|p| {
        let bytes = store.read_recovery_point(&ws, &doc, &p.id).expect("a version");
        let mut held = json!({
            "id": "doc-draft", "name": "Draft", "pageOrder": ["p1"], "activePageId": "p1",
            "pages": { "p1": { "id": "p1", "shapes": {}, "shapeOrder": [] } }
        });
        let handle = docushark_relay::sync::DocHandle::from_sidecar_bytes(&bytes, Some("p1".to_string()))
            .expect("the version decodes");
        handle.flatten_into(&mut held) && held["pages"]["p1"]["shapes"].get("latest-shape").is_some()
    });
    assert!(kept, "the document's latest state is one of its versions");
}

/// DSK-311: opening Version history on a document nobody has open saves what
/// it holds now, a write that reached only its stored body (an agent's, a REST
/// save) included.
#[tokio::test]
async fn opening_version_history_keeps_a_write_made_while_closed() {
    let h = Harness::start().await;
    h.put_doc("doc-draft").await;
    let then = body_with("doc-draft", "then-shape", "Then, serif");
    h.seed_version_of("doc-draft", &sidecar_of(&then)).await;
    let written = body_with("doc-draft", "written-while-closed", "Then, serif");
    assert!(h.save("doc-draft", &written, None).await.is_success(), "written while closed");

    assert!(h.capture("doc-draft").await, "the panel's capture saves the document's state");
    let (ws, doc) = Harness::ids("doc-draft");
    let store = h.store().await;
    let newest = store.newest_recovery_point(&ws, &doc).expect("a version");
    let bytes = store.read_recovery_point(&ws, &doc, &newest.id).expect("its bytes");
    let mut held = h.doc("doc-draft").await;
    let handle = docushark_relay::sync::DocHandle::from_sidecar_bytes(&bytes, Some("p1".to_string()))
        .expect("the version decodes");
    assert!(handle.flatten_into(&mut held), "the version flattens");
    assert!(
        held["pages"]["p1"]["shapes"].get("written-while-closed").is_some(),
        "the version holds the write: {}",
        held["pages"]["p1"]["shapes"]
    );
}

/// DSK-311: a document only ever written as JSON (made by an agent, never
/// opened) has no sidecar. Opening Version history on it opens it, writes its
/// first sidecar and saves that as a version, rather than finding nothing to
/// keep.
#[tokio::test]
async fn opening_version_history_on_a_document_never_opened_saves_it() {
    let h = Harness::start().await;
    h.put_doc("doc-draft").await;
    let (ws, doc) = Harness::ids("doc-draft");
    assert!(h.store().await.load_ydoc_binary(&ws, &doc).is_none(), "never opened: no sidecar");

    assert!(h.capture("doc-draft").await, "a version of it is saved");
    assert_eq!(h.store().await.list_recovery_points(&ws, &doc).len(), 1);
}

/// DSK-309: opening Version history saves the state as an on-demand version.
/// A restore made straight after, with no edit between, finds that state
/// already saved and so used to save nothing; the next opening replaced the
/// on-demand version, and the state the restore replaced was gone. It must
/// stay a version, so the restore can be undone.
#[tokio::test]
async fn a_restore_right_after_the_panel_opens_keeps_what_it_replaced() {
    let h = Harness::start().await;
    h.put_doc("doc-draft").await;
    let point = h.seed_version("doc-draft").await;

    let (ws, doc) = Harness::ids("doc-draft");
    let today = sidecar_of(&body_with("doc-draft", "today-shape", "Now, serif"));
    h.store().await.persist_ydoc_binary(&ws, &doc, &today).expect("persist today");

    assert!(h.capture("doc-draft").await, "the panel's capture saves today");
    let (status, body) = h.restore("doc-draft", &point).await;
    assert_eq!(status, StatusCode::OK, "restore failed: {body}");
    // The panel opens again, on the restored state.
    h.capture("doc-draft").await;

    // Compared by what a version holds: the capture opens and flushes the
    // closed document first (DSK-311), which re-encodes it.
    let store = h.store().await;
    let kept = store.list_recovery_points(&ws, &doc).iter().any(|p| {
        let bytes = store.read_recovery_point(&ws, &doc, &p.id).expect("a version");
        let mut held = json!({
            "id": "doc-draft", "name": "Draft", "pageOrder": ["p1"], "activePageId": "p1",
            "pages": { "p1": { "id": "p1", "shapes": {}, "shapeOrder": [] } }
        });
        let handle = docushark_relay::sync::DocHandle::from_sidecar_bytes(&bytes, Some("p1".to_string()))
            .expect("the version decodes");
        handle.flatten_into(&mut held) && held["pages"]["p1"]["shapes"].get("today-shape").is_some()
    });
    assert!(kept, "the state the restore replaced is still a version");
}

/// A retry (a dropped connection, a double click) returns the first result
/// and doesn't restore again.
#[tokio::test]
async fn a_retried_restore_returns_the_first_result() {
    let h = Harness::start().await;
    h.put_doc("doc-draft").await;
    let point = h.seed_version("doc-draft").await;

    let (first_status, first) = h.restore("doc-draft", &point).await;
    assert_eq!(first_status, StatusCode::OK, "restore failed: {first}");
    let after_first = h.doc("doc-draft").await["serverVersion"].clone();
    let (again_status, again) = h.restore("doc-draft", &point).await;
    assert_eq!(again_status, StatusCode::OK, "retry answered {again_status}: {again}");
    assert_eq!(again, first, "the retry returns the first result");
    assert_eq!(h.doc("doc-draft").await["serverVersion"], after_first, "and doesn't restore again");
}

/// Two restores of a document at once restore it once. The other is refused
/// while the first runs (409), or, if it arrives after, returns its result.
#[tokio::test]
async fn two_restores_at_once_restore_once() {
    let h = Harness::start().await;
    h.put_doc("doc-draft").await;
    let point = h.seed_version("doc-draft").await;
    let before = h.doc("doc-draft").await["serverVersion"].as_u64().expect("a version");

    let (a, b) = tokio::join!(h.restore("doc-draft", &point), h.restore("doc-draft", &point));
    let mut restored = 0;
    for (status, body) in [&a, &b] {
        match *status {
            StatusCode::OK => {
                assert_eq!(body["newDocId"], "doc-draft", "in place: {body}");
                restored += 1;
            }
            StatusCode::CONFLICT => {}
            other => panic!("unexpected answer {other}: {body}"),
        }
    }
    assert!(restored >= 1, "one of them restored");
    assert_eq!(
        h.doc("doc-draft").await["serverVersion"].as_u64(),
        Some(before + 1),
        "the document was restored once"
    );
    assert_eq!(h.names().await, vec!["Draft".to_string()], "one document");
}

/// A tab still holding the document as it was can't save over the restore:
/// the restore moved the stored version on, so that save is refused.
#[tokio::test]
async fn a_save_from_before_the_restore_is_refused() {
    let h = Harness::start().await;
    h.put_doc("doc-draft").await;
    let point = h.seed_version("doc-draft").await;
    let before = h.doc("doc-draft").await["serverVersion"].as_u64().expect("a version");

    let (status, ack) = h.restore("doc-draft", &point).await;
    assert_eq!(status, StatusCode::OK, "restore failed: {ack}");
    assert!(ack["serverVersion"].as_u64() > Some(before), "the restore moved the version on: {ack}");

    let stale = body_with("doc-draft", "stale-shape", "Stale, serif");
    assert_eq!(h.save("doc-draft", &stale, Some(before)).await, StatusCode::CONFLICT);
    let shapes = h.doc("doc-draft").await["pages"]["p1"]["shapes"].clone();
    assert!(shapes.get("stale-shape").is_none(), "the stale save didn't land: {shapes}");
}

/// The version list says restores go in place, so the editor can say so
/// before one starts.
#[tokio::test]
async fn the_version_list_says_restores_go_in_place() {
    let h = Harness::start().await;
    h.put_doc("doc-draft").await;
    h.seed_version("doc-draft").await;
    let body: Value = reqwest::Client::new()
        .get(format!("{}/api/docs/doc-draft/recovery", h.base))
        .bearer_auth(h.token())
        .send()
        .await
        .expect("list versions")
        .json()
        .await
        .expect("versions json");
    assert_eq!(body["restoreInPlace"], true, "{body}");
}

/// A document nobody had open is loaded for the restore and unloaded after,
/// and the state it saved is the restored one: the next session starts there.
#[tokio::test]
async fn a_document_nobody_had_open_reopens_restored() {
    let h = Harness::start().await;
    h.put_doc("doc-draft").await;
    let point = h.seed_version_of("doc-draft", &sidecar_of(&body_with("doc-draft", "then-shape", "Then, serif"))).await;
    // Today: a session persisted its state since, and the body was saved.
    let now = body_with("doc-draft", "now-shape", "Now, serif");
    let (ws, doc) = Harness::ids("doc-draft");
    h.store().await.persist_ydoc_binary(&ws, &doc, &sidecar_of(&now)).expect("persist today's sidecar");
    assert!(h.save("doc-draft", &now, None).await.is_success());

    let (status, ack) = h.restore("doc-draft", &point).await;
    assert_eq!(status, StatusCode::OK, "restore failed: {ack}");
    assert!(h.server.sync_registry_handle().await.get(&ws, &doc).is_none(), "unloaded again");

    // What the next session starts from: the sidecar, flattened as the relay does.
    let store = h.store().await;
    let bytes = store.load_ydoc_binary(&ws, &doc).expect("a sidecar");
    let mut body = store.get_document(&ws, &doc).expect("stored body");
    let handle = docushark_relay::sync::DocHandle::from_sidecar_bytes(&bytes, Some("p1".to_string()))
        .expect("the sidecar decodes");
    assert!(handle.flatten_into(&mut body), "the sidecar flattens");
    let shapes = &body["pages"]["p1"]["shapes"];
    assert!(shapes.get("then-shape").is_some(), "the sidecar holds the version's shape: {shapes}");
    assert!(shapes.get("now-shape").is_none(), "and not today's: {shapes}");
    assert_eq!(body["settings"]["font"], "Then, serif", "and the version's settings");
}

/// A restore over the document size ceiling is refused before anything
/// changes. Open editors would otherwise get edits the save then refused.
#[tokio::test]
async fn a_restore_over_the_size_ceiling_changes_nothing() {
    let h = Harness::start().await;
    h.put_doc("doc-draft").await;
    let point = h.seed_version("doc-draft").await;
    let before = h.doc("doc-draft").await;

    let small = h.issuer.mint_with_max_doc_bytes("alice", WS, WorkspaceRole::Owner, Some(50));
    let resp = reqwest::Client::new()
        .post(format!("{}/api/docs/doc-draft/recovery/{}/restore", h.base, point))
        .bearer_auth(small)
        .send()
        .await
        .expect("restore");
    assert_eq!(resp.status(), StatusCode::PAYLOAD_TOO_LARGE);
    // Refused before the document was even loaded, so no editor got an edit.
    let (ws, doc) = Harness::ids("doc-draft");
    assert!(h.server.sync_registry_handle().await.get(&ws, &doc).is_none(), "never loaded");
    let after = h.doc("doc-draft").await;
    assert_eq!(after["serverVersion"], before["serverVersion"], "nothing was saved");
    assert_eq!(after["pages"], before["pages"], "nothing changed");
}

/// Milliseconds since the epoch: a stamp's time.
fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// `body` with agent prose stamps on page `p1`.
fn stamped(body: &Value, stamps: Value) -> Value {
    let mut body = body.clone();
    body["agentProse"] = json!({ "p1": stamps });
    body
}

/// Restore `point` into `doc-draft`, whose live state (today's sidecar) holds
/// `live_stamps` while its stored body, saved by a client, holds none. Returns
/// what the next session starts from: the sidecar flattened over the stored
/// body, which `snapshot_doc` also re-flattened.
async fn restore_over_live_stamps(h: &Harness, point: &str, live_stamps: Value) -> (Value, Value) {
    let now = body_with("doc-draft", "now-shape", "Now, serif");
    let (ws, doc) = Harness::ids("doc-draft");
    h.store()
        .await
        .persist_ydoc_binary(&ws, &doc, &sidecar_of(&stamped(&now, live_stamps)))
        .expect("persist today's sidecar");
    assert!(h.save("doc-draft", &now, None).await.is_success(), "today's body saved");

    let (status, ack) = h.restore("doc-draft", point).await;
    assert_eq!(status, StatusCode::OK, "restore failed: {ack}");
    let store = h.store().await;
    let stored = store.get_document(&ws, &doc).expect("stored body");
    let bytes = store.load_ydoc_binary(&ws, &doc).expect("a sidecar");
    let mut next = stored.clone();
    let handle = docushark_relay::sync::DocHandle::from_sidecar_bytes(&bytes, Some("p1".to_string()))
        .expect("the sidecar decodes");
    assert!(handle.flatten_into(&mut next), "the sidecar flattens");
    (stored, next)
}

/// The stamps in `body`, `{}` when it has none.
fn stamps_in(body: &Value) -> Value {
    body.get("agentProse").cloned().unwrap_or_else(|| json!({}))
}

/// Stamps describe the content they were written against. A version with
/// none clears today's, here stamps the live document holds that no save has
/// written to the stored body yet: they'd otherwise mark restored blocks as
/// an agent's changes.
#[tokio::test]
async fn a_restore_clears_stamps_the_version_does_not_have() {
    let h = Harness::start().await;
    h.put_doc("doc-draft").await;
    let then = body_with("doc-draft", "then-shape", "Then, serif");
    let point = h.seed_version_of("doc-draft", &sidecar_of(&then)).await;

    // The setup holds: today's sidecar carries the stamp.
    let probe = sidecar_of(&stamped(&then, json!({ "blk-aaaaaaaaaa": now_ms() })));
    let mut seen = then.clone();
    docushark_relay::sync::DocHandle::from_sidecar_bytes(&probe, Some("p1".to_string()))
        .expect("decodes")
        .flatten_into(&mut seen);
    assert!(seen["agentProse"]["p1"].get("blk-aaaaaaaaaa").is_some(), "a sidecar keeps stamps: {seen}");

    let (stored, next) =
        restore_over_live_stamps(&h, &point, json!({ "blk-aaaaaaaaaa": now_ms() })).await;
    assert_eq!(stamps_in(&stored), json!({}), "the stored body has no stamps: {stored}");
    assert_eq!(stamps_in(&next), json!({}), "nor does the next session: {next}");
}

/// A version's own stamps come back with it, over today's.
#[tokio::test]
async fn a_restore_brings_back_the_versions_stamps() {
    let h = Harness::start().await;
    h.put_doc("doc-draft").await;
    let at = now_ms();
    let then = stamped(
        &body_with("doc-draft", "then-shape", "Then, serif"),
        json!({ "blk-then000000": at }),
    );
    let point = h.seed_version_of("doc-draft", &sidecar_of(&then)).await;

    let (stored, next) =
        restore_over_live_stamps(&h, &point, json!({ "blk-now0000000": at + 1 })).await;
    let expected = json!({ "p1": { "blk-then000000": at } });
    assert_eq!(stamps_in(&stored), expected, "the stored body has the version's stamps: {stored}");
    assert_eq!(stamps_in(&next), expected, "and so does the next session: {next}");
}
