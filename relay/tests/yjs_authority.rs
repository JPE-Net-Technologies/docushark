//! JP-34 — the relay holds an authoritative Y.Doc per active document.
//!
//! These tests drive a real in-process relay over a WebSocket and assert the
//! two guarantees JP-34 adds on top of the pre-existing opaque-forwarding
//! sync path:
//!
//!   1. **Authority on join** — a client that joins a doc and asks for state
//!      (`SyncStep1`) receives the relay's hydrated state (`SyncStep2`),
//!      with `shapeOrder` carrying each id exactly once (the no-duplication
//!      guarantee — the client adopts relay state rather than independently
//!      re-hydrating).
//!   2. **Live broadcast** — an `Update` from one client is applied to the
//!      authoritative Y.Doc and rebroadcast to the other client on the doc.
//!
//! The WS client harness mirrors `tests/cross_tenant_isolation.rs`.

use std::sync::Arc;
use std::time::Duration;

use docushark_relay::auth::WorkspaceRole;
use docushark_relay::config::{TenancyConfig, TenancyMode};
use docushark_relay::mcp::{McpConfig as InternalMcpConfig, McpServer};
use docushark_relay::server::protocol::{
    encode_message, DocId, MESSAGE_AUTH, MESSAGE_AUTH_RESPONSE, MESSAGE_DOC_EVENT, MESSAGE_ERROR,
    MESSAGE_JOIN_DOC, MESSAGE_SYNC, PROTOCOL_VERSION,
};
use docushark_relay::server::{NetworkMode, ServerConfig, WebSocketServer};
use docushark_relay::sync::DocHandle;
use docushark_relay::test_support::OidcTestIssuer;
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tempfile::TempDir;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use yrs::sync::SyncMessage;
use yrs::updates::decoder::Decode;
use yrs::updates::encoder::Encode;
use yrs::{
    Xml,
    Any, Array, Doc, GetString, Map, ReadTxn, StateVector, Transact, Update,
    XmlElementPrelim, XmlFragment, XmlOut, XmlTextPrelim,
};

// ----------------------------------------------------------------------
// Relay + WS client harness
// ----------------------------------------------------------------------

struct Relay {
    ws_base: String,
    http: String,
    server: Arc<WebSocketServer>,
    issuer: OidcTestIssuer,
    _tmp: TempDir,
}

async fn start_relay() -> Relay {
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
    server
        .set_config(ServerConfig {
            port: 0,
            network_mode: NetworkMode::Localhost,
            max_connections: 0,
        })
        .await
        .expect("set_config");

    let bound = server.start(0).await.expect("start");
    let http = bound
        .strip_prefix("ws://")
        .map(|rest| format!("http://{rest}"))
        .unwrap_or_else(|| bound.clone());

    Relay {
        ws_base: bound,
        http,
        server,
        issuer,
        _tmp: tmp,
    }
}

/// Seed a document over REST so JOIN_DOC's existence check passes and the
/// relay has a snapshot to hydrate from.
async fn put_doc(http: &str, token: &str, body: Value) {
    let id = body["id"].as_str().expect("doc id").to_string();
    let resp = reqwest::Client::new()
        .put(format!("{http}/api/docs/{id}"))
        .bearer_auth(token)
        .json(&body)
        .send()
        .await
        .expect("PUT doc");
    assert!(resp.status().is_success(), "seed PUT: {}", resp.status());
}

/// DELETE a document over REST (JP-375 fence tests). Returns the HTTP status.
async fn delete_doc(http: &str, token: &str, id: &str) -> reqwest::StatusCode {
    reqwest::Client::new()
        .delete(format!("{http}/api/docs/{id}"))
        .bearer_auth(token)
        .send()
        .await
        .expect("DELETE doc")
        .status()
}

/// PUT a document over REST returning the raw status (JP-375 — used to assert a
/// tombstoned re-create is refused with 410, and that the override restores it).
async fn put_doc_status(
    http: &str,
    token: &str,
    body: Value,
    query: &str,
) -> reqwest::StatusCode {
    let id = body["id"].as_str().expect("doc id").to_string();
    reqwest::Client::new()
        .put(format!("{http}/api/docs/{id}{query}"))
        .bearer_auth(token)
        .json(&body)
        .send()
        .await
        .expect("PUT doc")
        .status()
}

type WsStream =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

struct WsClient {
    stream: WsStream,
}

impl WsClient {
    async fn connect(ws_base: &str) -> Self {
        let url = format!("{ws_base}/ws?protocolVersion={PROTOCOL_VERSION}");
        let (stream, _resp) = tokio_tungstenite::connect_async(&url)
            .await
            .expect("ws connect");
        Self { stream }
    }

    async fn auth(&mut self, token: &str) {
        let frame = encode_message(MESSAGE_AUTH, &token.to_string()).expect("encode auth");
        self.stream
            .send(WsMessage::Binary(frame))
            .await
            .expect("send auth");
        loop {
            let msg = self.stream.next().await.expect("auth stream end").expect("auth");
            if let WsMessage::Binary(bytes) = msg {
                if bytes.first().copied() == Some(MESSAGE_AUTH_RESPONSE) {
                    let body: Value = serde_json::from_slice(&bytes[1..]).expect("auth json");
                    assert_eq!(body["success"], json!(true), "auth failed: {body}");
                    return;
                }
            }
        }
    }

    async fn join_doc(&mut self, doc_id: &str) {
        let frame =
            encode_message(MESSAGE_JOIN_DOC, &json!({ "docId": doc_id })).expect("encode join");
        self.stream
            .send(WsMessage::Binary(frame))
            .await
            .expect("send join");
    }

    async fn send_sync(&mut self, body: &[u8]) {
        let mut frame = Vec::with_capacity(1 + body.len());
        frame.push(MESSAGE_SYNC);
        frame.extend_from_slice(body);
        self.stream
            .send(WsMessage::Binary(frame))
            .await
            .expect("send sync");
    }

    async fn recv_within(&mut self, ms: u64) -> Option<(u8, Vec<u8>)> {
        match tokio::time::timeout(Duration::from_millis(ms), self.stream.next()).await {
            Ok(Some(Ok(WsMessage::Binary(bytes)))) => {
                let ty = *bytes.first()?;
                Some((ty, bytes))
            }
            _ => None,
        }
    }
}

/// A client-side Y.Doc that mirrors `YjsDocument`'s shared types. Shapes are
/// per-page (`shapes:<id>`/`shapeOrder:<id>`, JP-340), so the shape helpers take
/// the page id they target — exactly as the real client binds one page's surface.
struct LocalDoc {
    doc: Doc,
}

impl LocalDoc {
    fn new() -> Self {
        Self { doc: Doc::new() }
    }

    /// Apply any inbound SYNC frame; SyncStep2/Update are applied to the doc.
    /// Returns true if the frame mutated state.
    fn apply_frame(&self, full_bytes: &[u8]) -> bool {
        let Ok(msg) = SyncMessage::decode_v1(&full_bytes[1..]) else {
            return false;
        };
        let update = match msg {
            SyncMessage::SyncStep2(u) | SyncMessage::Update(u) => u,
            SyncMessage::SyncStep1(_) => return false,
        };
        let Ok(update) = Update::decode_v1(&update) else {
            return false;
        };
        self.doc.transact_mut().apply_update(update).is_ok()
    }

    /// Insert a shape into `page`'s surface (`shapes:<page>`) locally and return
    /// the incremental update frame body (a `SyncMessage::Update`, lib0-encoded)
    /// the client would send.
    fn insert_shape_update(&self, page: &str, id: &str) -> Vec<u8> {
        let before = self.doc.transact().state_vector();
        let shapes = self.doc.get_or_insert_map(format!("shapes:{page}"));
        {
            let mut txn = self.doc.transact_mut();
            shapes.insert(&mut txn, id, sample_shape(id));
        }
        let update = self
            .doc
            .transact()
            .encode_state_as_update_v1(&before);
        SyncMessage::Update(update).encode_v1()
    }

    /// Put a paragraph at the start of a page's `prose:<page>` fragment and
    /// return the incremental `Update` frame. Prose is invisible
    /// to the relay's shapes-only JSON flatten, so it only survives eviction via
    /// the binary sidecar (JP-108).
    fn insert_prose_update(&self, page: &str, text: &str) -> Vec<u8> {
        let before = self.doc.transact().state_vector();
        // Grab the shared-type handle before opening a txn (get_or_insert_*
        // transacts internally; doing it under a live txn deadlocks).
        let prose = self.doc.get_or_insert_xml_fragment(format!("prose:{page}"));
        {
            let mut txn = self.doc.transact_mut();
            prose.insert(&mut txn, 0, XmlElementPrelim::new("paragraph", [XmlTextPrelim::new(text).into()]));
        }
        let update = self.doc.transact().encode_state_as_update_v1(&before);
        SyncMessage::Update(update).encode_v1()
    }

    fn prose_text(&self, page: &str) -> String {
        let prose = self.doc.get_or_insert_xml_fragment(format!("prose:{page}"));
        prose.get_string(&self.doc.transact())
    }

    /// Set a document setting (the `settings` map, DSK-246) locally and return
    /// the incremental `Update` frame.
    fn set_setting_update(&self, key: &str, value: &str) -> Vec<u8> {
        let before = self.doc.transact().state_vector();
        let settings = self.doc.get_or_insert_map("settings");
        {
            let mut txn = self.doc.transact_mut();
            settings.insert(&mut txn, key, Any::String(value.into()));
        }
        let update = self.doc.transact().encode_state_as_update_v1(&before);
        SyncMessage::Update(update).encode_v1()
    }

    /// A document setting's string value, if the doc holds one.
    fn setting(&self, key: &str) -> Option<String> {
        let settings = self.doc.get_or_insert_map("settings");
        let txn = self.doc.transact();
        match settings.get(&txn, key) {
            Some(yrs::Out::Any(Any::String(s))) => Some(s.to_string()),
            _ => None,
        }
    }

    /// Render the page's `prose:<page>` XmlFragment to a flat string (the PM-XML
    /// shape, e.g. `<paragraph>text</paragraph>`) — enough to assert content
    /// arrived live from a relay-side write.
    fn prose_fragment_string(&self, page: &str) -> String {
        let frag = self.doc.get_or_insert_xml_fragment(format!("prose:{page}"));
        let txn = self.doc.transact();
        let mut s = String::new();
        for node in frag.children(&txn) {
            match node {
                XmlOut::Element(el) => s.push_str(&el.get_string(&txn)),
                XmlOut::Text(t) => s.push_str(&t.get_string(&txn)),
                XmlOut::Fragment(_) => {}
            }
        }
        s
    }

    /// Insert a paragraph into a page's `prose:<page>` fragment as a real
    /// `XmlFragment` (paragraph element + text) — the shape y-prosemirror
    /// produces — so the relay can serialize it to HTML (JP-201). Returns the
    /// `Update` frame a client would send.
    fn insert_prose_paragraph(&self, page: &str, text: &str) -> Vec<u8> {
        let before = self.doc.transact().state_vector();
        let frag = self.doc.get_or_insert_xml_fragment(format!("prose:{page}"));
        {
            let mut txn = self.doc.transact_mut();
            let p = frag.push_back(&mut txn, XmlElementPrelim::empty("paragraph"));
            p.push_back(&mut txn, XmlTextPrelim::new(text));
        }
        let update = self.doc.transact().encode_state_as_update_v1(&before);
        SyncMessage::Update(update).encode_v1()
    }

    fn has_shape(&self, page: &str, id: &str) -> bool {
        let shapes = self.doc.get_or_insert_map(format!("shapes:{page}"));
        shapes.contains_key(&self.doc.transact(), id)
    }

    fn order_len(&self, page: &str) -> u32 {
        let order = self.doc.get_or_insert_array(format!("shapeOrder:{page}"));
        order.len(&self.doc.transact())
    }
}

fn sample_shape(id: &str) -> Any {
    Any::Map(std::sync::Arc::new(std::collections::HashMap::from([
        ("id".to_string(), Any::String(id.into())),
        ("type".to_string(), Any::String("rectangle".into())),
        ("x".to_string(), Any::Number(5.0)),
        ("y".to_string(), Any::Number(6.0)),
    ])))
}

// ----------------------------------------------------------------------
// Tests
// ----------------------------------------------------------------------

#[tokio::test]
async fn join_delivers_authoritative_state_without_duplication() {
    let relay = start_relay().await;
    let token = relay.issuer.mint("alice", "default", WorkspaceRole::Owner);

    put_doc(
        &relay.http,
        &token,
        json!({
            "id": "doc-a", "name": "Authority", "pageOrder": ["p1"],
            "activePageId": "p1", "createdAt": 1, "modifiedAt": 2,
            "ownerId": "alice", "ownerName": "alice",
            "pages": {"p1": {
                "id": "p1",
                "shapes": {"s1": {"id": "s1", "type": "rectangle", "x": 10, "y": 20}},
                "shapeOrder": ["s1"]
            }}
        }),
    )
    .await;

    let mut client = WsClient::connect(&relay.ws_base).await;
    client.auth(&token).await;
    client.join_doc("doc-a").await;

    // Ask the relay for full state; an empty state vector means "I have nothing".
    let local = LocalDoc::new();
    client
        .send_sync(&SyncMessage::SyncStep1(StateVector::default()).encode_v1())
        .await;

    // Read frames until the seeded shape lands (relay sends its own SyncStep1
    // plus the SyncStep2 answer to ours).
    for _ in 0..10 {
        if let Some((ty, bytes)) = client.recv_within(300).await {
            if ty == MESSAGE_SYNC {
                local.apply_frame(&bytes);
            }
        }
        if local.has_shape("p1", "s1") {
            break;
        }
    }

    assert!(
        local.has_shape("p1", "s1"),
        "client did not receive the relay's authoritative shape"
    );
    assert_eq!(
        local.order_len("p1"),
        1,
        "shapeOrder must carry s1 exactly once — no independent-hydration dup"
    );

    relay.server.stop().await.expect("stop");
}

/// JP-335: `GET /api/docs/:id/ydoc` serves the authoritative binary Y.Doc
/// sidecar so a client can prefetch the relay's exact CRDT state, edit it
/// offline, and dedupe on reconnect (the served bytes ARE the relay's lineage).
#[tokio::test]
async fn ydoc_endpoint_serves_authoritative_binary_sidecar() {
    let relay = start_relay().await;
    let token = relay.issuer.mint("alice", "default", WorkspaceRole::Owner);

    put_doc(
        &relay.http,
        &token,
        json!({
            "id": "doc-yd", "name": "Sidecar", "pageOrder": ["p1"],
            "activePageId": "p1", "ownerId": "alice", "ownerName": "alice",
            "pages": {"p1": {
                "id": "p1",
                "shapes": {"s1": {"id": "s1", "type": "rectangle", "x": 5, "y": 6}},
                "shapeOrder": ["s1"]
            }}
        }),
    )
    .await;

    // Join + sync to bring up the live authoritative handle so the endpoint has a
    // handle/sidecar to serve.
    let mut client = WsClient::connect(&relay.ws_base).await;
    client.auth(&token).await;
    client.join_doc("doc-yd").await;
    client
        .send_sync(&SyncMessage::SyncStep1(StateVector::default()).encode_v1())
        .await;
    let local = LocalDoc::new();
    for _ in 0..10 {
        if let Some((ty, bytes)) = client.recv_within(300).await {
            if ty == MESSAGE_SYNC {
                local.apply_frame(&bytes);
            }
        }
        if local.has_shape("p1", "s1") {
            break;
        }
    }

    // Unauthenticated → rejected (same auth gate as `GET /api/docs/:id`).
    let no_auth = reqwest::Client::new()
        .get(format!("{}/api/docs/doc-yd/ydoc", relay.http))
        .send()
        .await
        .expect("GET no auth");
    assert!(
        no_auth.status().is_client_error(),
        "unauthenticated ydoc must be rejected, got {}",
        no_auth.status()
    );

    // Authenticated read → 200 octet-stream, DSKY-framed, decodes to the shape.
    let resp = reqwest::Client::new()
        .get(format!("{}/api/docs/doc-yd/ydoc", relay.http))
        .bearer_auth(&token)
        .send()
        .await
        .expect("GET ydoc");
    assert_eq!(resp.status(), reqwest::StatusCode::OK, "ydoc GET status");
    assert_eq!(
        resp.headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok()),
        Some("application/octet-stream"),
        "ydoc content-type"
    );
    let bytes = resp.bytes().await.expect("ydoc bytes").to_vec();
    assert!(
        bytes.len() > 16 && &bytes[0..4] == b"DSKY",
        "sidecar must be DSKY-framed, got {} bytes",
        bytes.len()
    );

    // Decode the payload (skip the 16-byte header) and confirm CRDT content —
    // the client will `Y.applyUpdate` exactly this into its local Y.Doc.
    let update = Update::decode_v1(&bytes[16..]).expect("decode sidecar update");
    let doc = Doc::new();
    doc.transact_mut().apply_update(update).expect("apply sidecar");
    let shapes = doc.get_or_insert_map("shapes:p1");
    assert!(
        shapes.contains_key(&doc.transact(), "s1"),
        "sidecar carries the seeded shape"
    );

    relay.server.stop().await.expect("stop");
}

#[tokio::test]
async fn update_from_one_client_reaches_the_other() {
    let relay = start_relay().await;
    let token = relay.issuer.mint("alice", "default", WorkspaceRole::Owner);

    put_doc(
        &relay.http,
        &token,
        json!({
            "id": "doc-b", "name": "Live", "pageOrder": ["p1"],
            "activePageId": "p1", "ownerId": "alice", "ownerName": "alice",
            "pages": {"p1": {"id": "p1", "shapes": {}, "shapeOrder": []}}
        }),
    )
    .await;

    // Two clients on the same doc.
    let mut a = WsClient::connect(&relay.ws_base).await;
    a.auth(&token).await;
    a.join_doc("doc-b").await;
    let a_local = LocalDoc::new();

    let mut b = WsClient::connect(&relay.ws_base).await;
    b.auth(&token).await;
    b.join_doc("doc-b").await;
    let b_local = LocalDoc::new();

    // Both sync to the (empty) authoritative doc first so they share roots.
    for client_doc in [(&mut a, &a_local), (&mut b, &b_local)] {
        let (client, local) = client_doc;
        client
            .send_sync(&SyncMessage::SyncStep1(StateVector::default()).encode_v1())
            .await;
        for _ in 0..5 {
            if let Some((ty, bytes)) = client.recv_within(150).await {
                if ty == MESSAGE_SYNC {
                    local.apply_frame(&bytes);
                }
            }
        }
    }

    // A inserts a shape and sends the incremental update.
    let update = a_local.insert_shape_update("p1", "s2");
    a.send_sync(&update).await;

    // B must receive and apply it.
    let mut delivered = false;
    for _ in 0..12 {
        if let Some((ty, bytes)) = b.recv_within(300).await {
            if ty == MESSAGE_SYNC {
                b_local.apply_frame(&bytes);
            }
        }
        if b_local.has_shape("p1", "s2") {
            delivered = true;
            break;
        }
    }

    assert!(
        delivered,
        "peer B never received A's shape via the authoritative relay broadcast"
    );

    relay.server.stop().await.expect("stop");
}

// ----------------------------------------------------------------------
// JP-36 — relay-side persistence (no client REST save required)
// ----------------------------------------------------------------------

/// REST `GET /api/docs/:id` → the doc body.
async fn get_doc(http: &str, token: &str, id: &str) -> Value {
    reqwest::Client::new()
        .get(format!("{http}/api/docs/{id}"))
        .bearer_auth(token)
        .send()
        .await
        .expect("GET doc")
        .json()
        .await
        .expect("doc json")
}

/// Join a doc and pull the relay's authoritative state into `local`.
async fn join_and_sync(client: &mut WsClient, local: &LocalDoc, doc_id: &str) {
    client.join_doc(doc_id).await;
    client
        .send_sync(&SyncMessage::SyncStep1(StateVector::default()).encode_v1())
        .await;
    for _ in 0..6 {
        if let Some((ty, bytes)) = client.recv_within(150).await {
            if ty == MESSAGE_SYNC {
                local.apply_frame(&bytes);
            }
        }
    }
}

#[tokio::test]
async fn evict_flush_persists_without_rest_save() {
    let relay = start_relay().await;
    let token = relay.issuer.mint("alice", "default", WorkspaceRole::Owner);

    put_doc(
        &relay.http,
        &token,
        json!({
            "id": "persist-doc", "name": "Persist", "pageOrder": ["p1"],
            "activePageId": "p1", "ownerId": "alice", "ownerName": "alice",
            "pages": {"p1": {"id": "p1", "shapes": {}, "shapeOrder": []}}
        }),
    )
    .await;

    let version_before = get_doc(&relay.http, &token, "persist-doc").await["serverVersion"].clone();

    // Client edits over CRDT only — never calls REST save.
    let mut client = WsClient::connect(&relay.ws_base).await;
    client.auth(&token).await;
    let local = LocalDoc::new();
    join_and_sync(&mut client, &local, "persist-doc").await;
    client.send_sync(&local.insert_shape_update("p1", "s1")).await;
    // Let the relay apply the update before we disconnect.
    tokio::time::sleep(std::time::Duration::from_millis(150)).await;

    // Disconnecting drops the last participant → relay evict-flush snapshots.
    drop(client);
    tokio::time::sleep(std::time::Duration::from_millis(400)).await;

    let doc = get_doc(&relay.http, &token, "persist-doc").await;
    assert!(
        doc["pages"]["p1"]["shapes"].get("s1").is_some(),
        "shape was not persisted by the relay (no client REST save): {doc}"
    );
    assert_eq!(
        doc["serverVersion"], version_before,
        "relay snapshot must not bump serverVersion"
    );

    relay.server.stop().await.expect("stop");
}

/// DSK-246: a document setting a client writes over CRDT, one the relay has no
/// code for, persists through eviction into the JSON copy, and a client that
/// joins later receives it.
#[tokio::test]
async fn document_settings_persist_through_eviction_and_reach_a_later_client() {
    let relay = start_relay().await;
    let token = relay.issuer.mint("alice", "default", WorkspaceRole::Owner);

    put_doc(
        &relay.http,
        &token,
        json!({
            "id": "settings-doc", "name": "Settings", "pageOrder": ["p1"],
            "activePageId": "p1", "ownerId": "alice", "ownerName": "alice",
            "pages": {"p1": {"id": "p1", "shapes": {}, "shapeOrder": []}},
            "settings": {"font": "Inter, sans-serif"}
        }),
    )
    .await;

    let mut client = WsClient::connect(&relay.ws_base).await;
    client.auth(&token).await;
    let local = LocalDoc::new();
    join_and_sync(&mut client, &local, "settings-doc").await;
    assert_eq!(local.setting("font").as_deref(), Some("Inter, sans-serif"), "seeded from the stored copy");

    client.send_sync(&local.set_setting_update("fromANewerBuild", "kept")).await;
    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    // The last participant leaving makes the relay flush the document.
    drop(client);
    tokio::time::sleep(std::time::Duration::from_millis(400)).await;

    let doc = get_doc(&relay.http, &token, "settings-doc").await;
    assert_eq!(
        doc["settings"],
        json!({"font": "Inter, sans-serif", "fromANewerBuild": "kept"}),
        "the JSON copy holds every setting: {doc}"
    );

    let mut later = WsClient::connect(&relay.ws_base).await;
    later.auth(&token).await;
    let fresh = LocalDoc::new();
    join_and_sync(&mut later, &fresh, "settings-doc").await;
    assert_eq!(fresh.setting("fromANewerBuild").as_deref(), Some("kept"));
    assert_eq!(fresh.setting("font").as_deref(), Some("Inter, sans-serif"));

    relay.server.stop().await.expect("stop");
}

/// JP-108: prose (a non-shape shared type) must survive eviction. The relay's
/// JSON snapshot is shapes-only, so the only way a fresh client gets the prose
/// back is the binary `Y.Doc` sidecar persisted on evict-flush and re-hydrated
/// on the next join.
#[tokio::test]
async fn prose_survives_eviction_via_binary_sidecar() {
    let relay = start_relay().await;
    let token = relay.issuer.mint("alice", "default", WorkspaceRole::Owner);

    put_doc(
        &relay.http,
        &token,
        json!({
            "id": "prose-doc", "name": "Prose", "pageOrder": ["p1"],
            "activePageId": "p1", "ownerId": "alice", "ownerName": "alice",
            "pages": {"p1": {"id": "p1", "shapes": {}, "shapeOrder": []}}
        }),
    )
    .await;

    // Client A writes prose over CRDT, then leaves (last participant → evict).
    let mut a = WsClient::connect(&relay.ws_base).await;
    a.auth(&token).await;
    let local_a = LocalDoc::new();
    join_and_sync(&mut a, &local_a, "prose-doc").await;
    a.send_sync(&local_a.insert_prose_update("p1", "hello from prose"))
        .await;
    tokio::time::sleep(Duration::from_millis(150)).await;
    drop(a);
    tokio::time::sleep(Duration::from_millis(400)).await;

    // A fresh client joins; the relay re-hydrates (from the binary sidecar) and
    // answers SyncStep1 with state that still carries the prose.
    let mut b = WsClient::connect(&relay.ws_base).await;
    b.auth(&token).await;
    let local_b = LocalDoc::new();
    join_and_sync(&mut b, &local_b, "prose-doc").await;
    assert_eq!(
        local_b.prose_text("p1"),
        "<paragraph>hello from prose</paragraph>",
        "prose did not survive eviction — binary Y.Doc sidecar not used on re-hydrate"
    );

    relay.server.stop().await.expect("stop");
}

#[tokio::test]
async fn snapshot_skips_when_active_page_diverged() {
    let relay = start_relay().await;
    let token = relay.issuer.mint("alice", "default", WorkspaceRole::Owner);

    put_doc(
        &relay.http,
        &token,
        json!({
            "id": "div-doc", "name": "Diverge", "pageOrder": ["p1", "p2"],
            "activePageId": "p1", "ownerId": "alice", "ownerName": "alice",
            "pages": {
                "p1": {"id": "p1", "shapes": {}, "shapeOrder": []},
                "p2": {"id": "p2", "shapes": {}, "shapeOrder": []}
            }
        }),
    )
    .await;

    // Client hydrates page p1 and edits it.
    let mut client = WsClient::connect(&relay.ws_base).await;
    client.auth(&token).await;
    let local = LocalDoc::new();
    join_and_sync(&mut client, &local, "div-doc").await;
    client.send_sync(&local.insert_shape_update("p1", "s1")).await;
    tokio::time::sleep(std::time::Duration::from_millis(150)).await;

    // Stored active page diverges from the hydrated page (now p2).
    put_doc(
        &relay.http,
        &token,
        json!({
            "id": "div-doc", "name": "Diverge", "pageOrder": ["p1", "p2"],
            "activePageId": "p2", "ownerId": "alice", "ownerName": "alice",
            "pages": {
                "p1": {"id": "p1", "shapes": {}, "shapeOrder": []},
                "p2": {"id": "p2", "shapes": {}, "shapeOrder": []}
            }
        }),
    )
    .await;

    drop(client);
    tokio::time::sleep(std::time::Duration::from_millis(400)).await;

    // The relay must NOT have written the hydrated-page (p1) shapes into the
    // doc — the divergence guard skips rather than risk the wrong page.
    let doc = get_doc(&relay.http, &token, "div-doc").await;
    assert!(
        doc["pages"]["p1"]["shapes"].get("s1").is_none(),
        "divergence guard failed: relay wrote s1 into p1 despite activePageId=p2: {doc}"
    );

    relay.server.stop().await.expect("stop");
}

// ----------------------------------------------------------------------
// JP-35 — MCP shape writes target the live Y.Doc and reach connected clients
// ----------------------------------------------------------------------

/// Bring up the embedded MCP server sharing the *same* live registry +
/// broadcast channel as the running relay — the exact wiring `main.rs` does
/// post-`start()`. Returns the server handle + its `http://host:port` base.
async fn enable_mcp(relay: &Relay) -> (Arc<McpServer>, String) {
    let on_doc_changed: Arc<docushark_relay::mcp::DocChangedSink> = Arc::new(|_, _| {});
    let on_doc_deleted: Arc<docushark_relay::mcp::DocDeletedSink> = Arc::new(|_, _, _| {});
    let panic_counter = relay.server.panic_counter_handle();
    let rate_limit_rejections = relay.server.rate_limit_rejections_handle();
    let write_limiter = relay.server.build_write_limiter().await;
    let sync_registry = relay.server.sync_registry_handle().await;
    let on_doc_update = relay.server.doc_update_broadcaster().await;
    // JP-230: MCP shares the WS server's single DocumentStore (built on start()).
    let shared_doc_store = relay
        .server
        .get_doc_store()
        .await
        .expect("doc store available after start");
    let mcp = Arc::new(
        McpServer::new(
            relay._tmp.path().to_path_buf(),
            on_doc_changed,
            on_doc_deleted,
            panic_counter,
            rate_limit_rejections,
            write_limiter,
            None, // JP-249: MCP read limiter (unlimited in this test)
            relay.issuer.auth_state(),
            "default".to_string(),
            sync_registry,
            on_doc_update,
            shared_doc_store,
            false, // JP-370: private-doc enforcement off in this test
            relay.server.blob_store_handle().await,
            relay.server.s3_backend_handle().await,
            300, // JP-430: MCP blob URL TTL (unused here)
            docushark_relay::mcp::BlobWriteHandles::defaults_for_tests(),
        )
        .expect("McpServer::new"),
    );
    mcp.set_config(InternalMcpConfig { port: 0 })
        .await
        .expect("mcp set_config");
    let base = mcp.start().await.expect("mcp start");
    (mcp, base)
}

/// Call `docushark_add_shape` over the MCP HTTP endpoint, authenticating with
/// a relay JWT (same workspace as the WS editor). Returns the new shape id.
async fn mcp_add_shape(mcp_base: &str, token: &str, doc_id: &str, page_id: &str) -> String {
    let body = json!({
        "jsonrpc": "2.0", "id": 1, "method": "tools/call",
        "params": {"name": "docushark_add_shape", "arguments": {
            "docId": doc_id, "pageId": page_id,
            "shape": {"kind": "rectangle", "x": 42.0, "y": 7.0}
        }}
    });
    let res: Value = reqwest::Client::new()
        .post(format!("{mcp_base}/mcp"))
        .bearer_auth(token)
        .json(&body)
        .send()
        .await
        .expect("mcp post")
        .json()
        .await
        .expect("mcp json");
    res["result"]["structuredContent"]["id"]
        .as_str()
        .unwrap_or_else(|| panic!("no shape id in MCP result: {res}"))
        .to_string()
}

/// Call `docushark_get_prose` over MCP and return the `structuredContent`.
async fn mcp_get_prose(mcp_base: &str, token: &str, doc_id: &str) -> Value {
    let body = json!({
        "jsonrpc": "2.0", "id": 1, "method": "tools/call",
        "params": {"name": "docushark_get_prose", "arguments": {"docId": doc_id}}
    });
    let res: Value = reqwest::Client::new()
        .post(format!("{mcp_base}/mcp"))
        .bearer_auth(token)
        .json(&body)
        .send()
        .await
        .expect("mcp post")
        .json()
        .await
        .expect("mcp json");
    res["result"]["structuredContent"].clone()
}

/// JP-201: an MCP `get_prose` of a resident doc reflects prose a connected
/// editor just typed into the live Y.Doc — *before* any snapshot flatten —
/// where the JSON store still shows the old (empty) content.
#[tokio::test]
async fn jp201_mcp_get_prose_reads_live_prose_fragment() {
    let relay = start_relay().await;
    let (mcp, mcp_base) = enable_mcp(&relay).await;
    let token = relay.issuer.mint("alice", "default", WorkspaceRole::Owner);

    // Seed a doc whose JSON prose page `rt1` is empty.
    put_doc(
        &relay.http,
        &token,
        json!({
            "id": "doc-prose", "name": "Prose", "pageOrder": ["p1"],
            "activePageId": "p1", "ownerId": "alice", "ownerName": "alice",
            "pages": {"p1": {"id": "p1", "shapes": {}, "shapeOrder": []}},
            "richTextPages": {
                "pageOrder": ["rt1"],
                "pages": {"rt1": {"name": "Page 1", "order": 0, "content": "<p></p>"}}
            }
        }),
    )
    .await;

    // Cold read (no client connected) → the JSON projection: empty.
    let cold = mcp_get_prose(&mcp_base, &token, "doc-prose").await;
    assert_eq!(cold["pages"][0]["content"], "<p></p>", "cold read serves JSON");

    // An editor connects + joins → doc becomes resident, then types prose into
    // `rt1`'s fragment (a live Y.Doc update, never a REST save).
    let mut editor = WsClient::connect(&relay.ws_base).await;
    editor.auth(&token).await;
    let local = LocalDoc::new();
    join_and_sync(&mut editor, &local, "doc-prose").await;
    editor
        .send_sync(&local.insert_prose_paragraph("rt1", "Hello live"))
        .await;

    // Resident read reflects the live fragment within one snapshot interval
    // (default 10s; we poll well under it, so no flatten has run).
    let mut content = String::new();
    for _ in 0..25 {
        let res = mcp_get_prose(&mcp_base, &token, "doc-prose").await;
        content = res["pages"][0]["content"].as_str().unwrap_or("").to_string();
        if content.contains("Hello live") {
            // Page metadata still comes from JSON (not CRDT-synced).
            assert_eq!(res["pages"][0]["name"], "Page 1", "name preserved from JSON");
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(content, "<p>Hello live</p>", "resident read serves the live Y.Doc prose");

    mcp.stop().await.ok();
    relay.server.stop().await.expect("stop");
}

/// Call `docushark_set_prose` over MCP (markdown content).
async fn mcp_set_prose(mcp_base: &str, token: &str, doc_id: &str, page_id: &str, content: &str) {
    let body = json!({
        "jsonrpc": "2.0", "id": 1, "method": "tools/call",
        "params": {"name": "docushark_set_prose", "arguments": {
            "docId": doc_id, "pageId": page_id, "content": content, "format": "markdown"
        }}
    });
    let res: Value = reqwest::Client::new()
        .post(format!("{mcp_base}/mcp"))
        .bearer_auth(token)
        .json(&body)
        .send()
        .await
        .expect("mcp post")
        .json()
        .await
        .expect("mcp json");
    assert_eq!(res["result"]["structuredContent"]["ok"], true, "set_prose failed: {res}");
}

/// JP-238: an MCP `set_prose` on a **resident** doc rebuilds the live `prose:`
/// fragment and broadcasts the delta — a connected WS editor receives it live
/// (the write-side mirror of the JP-201 read test).
#[tokio::test]
async fn jp238_mcp_set_prose_reaches_connected_editor() {
    let relay = start_relay().await;
    let (mcp, mcp_base) = enable_mcp(&relay).await;
    let token = relay.issuer.mint("alice", "default", WorkspaceRole::Owner);

    put_doc(
        &relay.http,
        &token,
        json!({
            "id": "doc-write", "name": "Write", "pageOrder": ["p1"],
            "activePageId": "p1", "ownerId": "alice", "ownerName": "alice",
            "pages": {"p1": {"id": "p1", "shapes": {}, "shapeOrder": []}},
            "richTextPages": {
                "pageOrder": ["rt1"],
                "pages": {"rt1": {"name": "Page 1", "order": 0, "content": "<p></p>"}}
            }
        }),
    )
    .await;

    // Editor joins → doc resident.
    let mut editor = WsClient::connect(&relay.ws_base).await;
    editor.auth(&token).await;
    let local = LocalDoc::new();
    join_and_sync(&mut editor, &local, "doc-write").await;

    // MCP agent writes prose.
    mcp_set_prose(&mcp_base, &token, "doc-write", "rt1", "Agent wrote this").await;

    // The editor receives the prose delta live (merges, no reload).
    let mut delivered = false;
    for _ in 0..25 {
        if let Some((ty, bytes)) = editor.recv_within(200).await {
            if ty == MESSAGE_SYNC {
                local.apply_frame(&bytes);
            }
        }
        if local.prose_fragment_string("rt1").contains("Agent wrote this") {
            delivered = true;
            break;
        }
    }
    assert!(delivered, "editor never received the MCP prose via the live broadcast path");

    // And an MCP read reflects it too.
    let prose = mcp_get_prose(&mcp_base, &token, "doc-write").await;
    assert!(
        prose["pages"][0]["content"].as_str().unwrap_or("").contains("Agent wrote this"),
        "get_prose did not reflect the write: {prose}"
    );

    mcp.stop().await.ok();
    relay.server.stop().await.expect("stop");
}

async fn mcp_set_prose_anchored(
    mcp_base: &str,
    token: &str,
    doc_id: &str,
    page_id: &str,
    anchor: &str,
    content: &str,
) -> Value {
    let body = json!({
        "jsonrpc": "2.0", "id": 1, "method": "tools/call",
        "params": {"name": "docushark_set_prose", "arguments": {
            "docId": doc_id, "pageId": page_id, "content": content,
            "format": "html", "anchor": anchor
        }}
    });
    reqwest::Client::new()
        .post(format!("{mcp_base}/mcp"))
        .bearer_auth(token)
        .json(&body)
        .send()
        .await
        .expect("mcp post")
        .json()
        .await
        .expect("mcp json")
}

async fn mcp_delete_shape(mcp_base: &str, token: &str, doc_id: &str, page_id: &str, id: &str) -> Value {
    let body = json!({
        "jsonrpc": "2.0", "id": 1, "method": "tools/call",
        "params": {"name": "docushark_delete_shape", "arguments": {
            "docId": doc_id, "pageId": page_id, "id": id
        }}
    });
    reqwest::Client::new()
        .post(format!("{mcp_base}/mcp"))
        .bearer_auth(token)
        .json(&body)
        .send()
        .await
        .expect("mcp post")
        .json()
        .await
        .expect("mcp json")
}

/// JP-246: an MCP `delete_shape` on a **resident** doc removes the shape from the
/// live Y.Doc and broadcasts the delta — a connected editor drops it live.
#[tokio::test]
async fn jp246_delete_shape_reaches_connected_editor() {
    let relay = start_relay().await;
    let (mcp, mcp_base) = enable_mcp(&relay).await;
    let token = relay.issuer.mint("alice", "default", WorkspaceRole::Owner);

    put_doc(
        &relay.http,
        &token,
        json!({
            "id": "doc-del", "name": "Del", "pageOrder": ["p1"],
            "activePageId": "p1", "ownerId": "alice", "ownerName": "alice",
            "pages": {"p1": {"id": "p1", "shapes": {}, "shapeOrder": []}}
        }),
    )
    .await;

    // Editor joins → resident, adds a shape, syncs it to the relay's Y.Doc.
    let mut editor = WsClient::connect(&relay.ws_base).await;
    editor.auth(&token).await;
    let local = LocalDoc::new();
    join_and_sync(&mut editor, &local, "doc-del").await;
    editor.send_sync(&local.insert_shape_update("p1", "s1")).await;
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert!(local.has_shape("p1", "s1"));

    // Agent deletes it via MCP.
    let res = mcp_delete_shape(&mcp_base, &token, "doc-del", "p1", "s1").await;
    let deleted = res["result"]["structuredContent"]["deleted"].as_array();
    assert!(
        deleted.is_some_and(|a| a.iter().any(|v| v == "s1")),
        "delete_shape should report s1: {res}"
    );

    // The editor receives the deletion live.
    let mut gone = false;
    for _ in 0..25 {
        if let Some((ty, bytes)) = editor.recv_within(200).await {
            if ty == MESSAGE_SYNC {
                local.apply_frame(&bytes);
            }
        }
        if !local.has_shape("p1", "s1") {
            gone = true;
            break;
        }
    }
    assert!(gone, "editor should drop the shape via the live delete broadcast");

    mcp.stop().await.ok();
    relay.server.stop().await.expect("stop");
}

/// JP-239: an anchored `set_prose` on a **resident** doc replaces only the block
/// matching the anchor, leaving the other blocks untouched — and broadcasts the
/// minimal delta so a connected editor merges just that change. A stale anchor is
/// refused.
#[tokio::test]
async fn jp239_mcp_anchored_set_prose_replaces_only_matched_block() {
    let relay = start_relay().await;
    let (mcp, mcp_base) = enable_mcp(&relay).await;
    let token = relay.issuer.mint("alice", "default", WorkspaceRole::Owner);

    put_doc(
        &relay.http,
        &token,
        json!({
            "id": "doc-anchor", "name": "Anchor", "pageOrder": ["p1"],
            "activePageId": "p1", "ownerId": "alice", "ownerName": "alice",
            "pages": {"p1": {"id": "p1", "shapes": {}, "shapeOrder": []}},
            "richTextPages": {
                "pageOrder": ["rt1"],
                "pages": {"rt1": {"name": "Page 1", "order": 0, "content": "<p></p>"}}
            }
        }),
    )
    .await;

    // Editor joins → doc resident, then types two paragraphs into the live
    // fragment so there's something to anchor against.
    let mut editor = WsClient::connect(&relay.ws_base).await;
    editor.auth(&token).await;
    let local = LocalDoc::new();
    join_and_sync(&mut editor, &local, "doc-anchor").await;
    editor.send_sync(&local.insert_prose_paragraph("rt1", "First block")).await;
    editor.send_sync(&local.insert_prose_paragraph("rt1", "Second block")).await;
    tokio::time::sleep(Duration::from_millis(200)).await;

    // Agent rewrites ONLY the first block, anchored by its text.
    let res = mcp_set_prose_anchored(
        &mcp_base,
        &token,
        "doc-anchor",
        "rt1",
        "First block",
        "<p>Rewritten first</p>",
    )
    .await;
    assert_eq!(res["result"]["structuredContent"]["ok"], true, "anchored set_prose failed: {res}");

    // The editor receives the targeted delta; the matched block changed and the
    // other block is preserved verbatim.
    let mut ok = false;
    for _ in 0..25 {
        if let Some((ty, bytes)) = editor.recv_within(200).await {
            if ty == MESSAGE_SYNC {
                local.apply_frame(&bytes);
            }
        }
        let s = local.prose_fragment_string("rt1");
        if s.contains("Rewritten first") && s.contains("Second block") {
            ok = true;
            break;
        }
    }
    let s = local.prose_fragment_string("rt1");
    assert!(ok, "editor never got the anchored block replace: {s:?}");
    assert!(!s.contains("First block"), "the old block text should be gone: {s:?}");

    // A stale anchor (no such block) is refused with ERR_ANCHOR_NOT_FOUND.
    let res = mcp_set_prose_anchored(
        &mcp_base,
        &token,
        "doc-anchor",
        "rt1",
        "Nonexistent block",
        "<p>nope</p>",
    )
    .await;
    let text = res["result"]["content"][0]["text"].as_str().unwrap_or("");
    assert!(
        res["result"]["isError"] == json!(true) && text.contains("ERR_ANCHOR_NOT_FOUND"),
        "stale anchor should be refused: {res}"
    );

    mcp.stop().await.ok();
    relay.server.stop().await.expect("stop");
}

/// JP-429: an anchored `set_prose` targeting a **nested bullet** on a resident
/// doc rewrites only that bullet's line in the live Y.Doc and broadcasts the
/// delta — the surrounding list and the sibling bullet are preserved. Proves the
/// live path (`replace_prose_block`) reaches leaves nested inside lists, not just
/// top-level blocks (the whole point of the issue).
#[tokio::test]
async fn jp429_anchored_edit_reaches_a_nested_bullet() {
    let relay = start_relay().await;
    let (mcp, mcp_base) = enable_mcp(&relay).await;
    let token = relay.issuer.mint("alice", "default", WorkspaceRole::Owner);

    put_doc(
        &relay.http,
        &token,
        json!({
            "id": "doc-nested", "name": "Nested", "pageOrder": ["p1"],
            "activePageId": "p1", "ownerId": "alice", "ownerName": "alice",
            "pages": {"p1": {"id": "p1", "shapes": {}, "shapeOrder": []}},
            "richTextPages": {
                "pageOrder": ["rt1"],
                "pages": {"rt1": {"name": "Page 1", "order": 0,
                    "content": "<ul><li><p>alpha</p></li><li><p>beta</p></li></ul>"}}
            }
        }),
    )
    .await;

    // Editor joins → doc resident; the relay hydrates the list into the live
    // fragment (JP-239 cold-seed), so there's a nested bullet to anchor against.
    let mut editor = WsClient::connect(&relay.ws_base).await;
    editor.auth(&token).await;
    let local = LocalDoc::new();
    join_and_sync(&mut editor, &local, "doc-nested").await;
    let mut seeded = false;
    for _ in 0..25 {
        if let Some((ty, bytes)) = editor.recv_within(200).await {
            if ty == MESSAGE_SYNC {
                local.apply_frame(&bytes);
            }
        }
        if local.prose_fragment_string("rt1").contains("beta") {
            seeded = true;
            break;
        }
    }
    assert!(seeded, "editor never received the hydrated list");

    // Agent edits ONLY the second bullet, anchored by its text.
    let res = mcp_set_prose_anchored(
        &mcp_base,
        &token,
        "doc-nested",
        "rt1",
        "beta",
        "<p>beta revised</p>",
    )
    .await;
    assert_eq!(res["result"]["structuredContent"]["ok"], true, "anchored bullet edit failed: {res}");

    // The editor receives the targeted delta: the bullet changed, and the sibling
    // bullet + the list structure are preserved.
    let mut ok = false;
    for _ in 0..25 {
        if let Some((ty, bytes)) = editor.recv_within(200).await {
            if ty == MESSAGE_SYNC {
                local.apply_frame(&bytes);
            }
        }
        if local.prose_fragment_string("rt1").contains("beta revised") {
            ok = true;
            break;
        }
    }
    let s = local.prose_fragment_string("rt1");
    assert!(ok, "editor never got the anchored bullet replace: {s:?}");
    assert!(s.contains("alpha"), "sibling bullet lost: {s:?}");
    assert!(
        s.contains("bulletList") || s.contains("listItem"),
        "list structure lost — the container did not pass through: {s:?}"
    );

    mcp.stop().await.ok();
    relay.server.stop().await.expect("stop");
}

/// JP-239 follow-up: prose that exists only in a doc's JSON `richTextPages`
/// (authored cold via MCP, never opened in an editor) is seeded into the live
/// `prose:` fragment on hydration — so a joining editor receives it via the
/// authoritative SyncStep1 instead of rendering blank.
#[tokio::test]
async fn jp239_cold_authored_prose_seeds_into_joining_editor() {
    let relay = start_relay().await;
    let token = relay.issuer.mint("alice", "default", WorkspaceRole::Owner);

    // A doc whose prose lives only in JSON — no live session ever ran, so there
    // is no binary sidecar; hydration must rebuild from JSON.
    put_doc(
        &relay.http,
        &token,
        json!({
            "id": "cold-prose", "name": "Cold", "pageOrder": ["p1"],
            "activePageId": "p1", "ownerId": "alice", "ownerName": "alice",
            "pages": {"p1": {"id": "p1", "shapes": {}, "shapeOrder": []}},
            "richTextPages": {
                "pageOrder": ["rt1"],
                "pages": {"rt1": {"id": "rt1", "name": "Page 1", "order": 0,
                    "content": "<p>Authored by an agent, never opened.</p>"}}
            }
        }),
    )
    .await;

    // Editor joins → relay hydrates from JSON (no sidecar) and seeds the prose.
    let mut editor = WsClient::connect(&relay.ws_base).await;
    editor.auth(&token).await;
    let local = LocalDoc::new();
    join_and_sync(&mut editor, &local, "cold-prose").await;

    let mut seen = local.prose_fragment_string("rt1").contains("Authored by an agent");
    for _ in 0..15 {
        if seen {
            break;
        }
        if let Some((ty, bytes)) = editor.recv_within(150).await {
            if ty == MESSAGE_SYNC {
                local.apply_frame(&bytes);
            }
        }
        seen = local.prose_fragment_string("rt1").contains("Authored by an agent");
    }
    assert!(
        seen,
        "cold-authored JSON prose should hydrate into the live fragment and reach \
         the joining editor: {:?}",
        local.prose_fragment_string("rt1")
    );

    relay.server.stop().await.expect("stop");
}

/// JP-201 Slice 3: the snapshot flatten projects live prose into the JSON
/// `richTextPages`, so a cold reader (REST / non-resident MCP) sees prose the
/// shape-only flatten never wrote — without re-seeding the Y.Doc (restore stays
/// binary-sidecar based).
#[tokio::test]
async fn jp201_flatten_projects_prose_into_json_on_evict() {
    let relay = start_relay().await;
    let token = relay.issuer.mint("alice", "default", WorkspaceRole::Owner);

    put_doc(
        &relay.http,
        &token,
        json!({
            "id": "flat-prose", "name": "Flat", "pageOrder": ["p1"],
            "activePageId": "p1", "ownerId": "alice", "ownerName": "alice",
            "pages": {"p1": {"id": "p1", "shapes": {}, "shapeOrder": []}},
            "richTextPages": {
                "pageOrder": ["rt1"],
                "pages": {"rt1": {"id": "rt1", "name": "Page 1", "order": 0, "content": "<p></p>"}}
            }
        }),
    )
    .await;

    // A client types prose, then leaves (last participant → evict-flush).
    let mut a = WsClient::connect(&relay.ws_base).await;
    a.auth(&token).await;
    let local = LocalDoc::new();
    join_and_sync(&mut a, &local, "flat-prose").await;
    a.send_sync(&local.insert_prose_paragraph("rt1", "Durable prose"))
        .await;
    tokio::time::sleep(Duration::from_millis(150)).await;
    drop(a);
    tokio::time::sleep(Duration::from_millis(400)).await;

    // Cold REST read now carries the prose (projected by the flatten).
    let doc = get_doc(&relay.http, &token, "flat-prose").await;
    assert_eq!(
        doc["richTextPages"]["pages"]["rt1"]["content"], "<p>Durable prose</p>",
        "flatten projected live prose into JSON: {doc}"
    );
    assert_eq!(
        doc["richTextPages"]["pages"]["rt1"]["name"], "Page 1",
        "JSON page name preserved"
    );

    relay.server.stop().await.expect("stop");
}

#[tokio::test]
async fn jp35_mcp_live_write_reaches_connected_client() {
    let relay = start_relay().await;
    let (mcp, mcp_base) = enable_mcp(&relay).await;
    let token = relay.issuer.mint("alice", "default", WorkspaceRole::Owner);
    println!("\n● relay + MCP up; JWT minted in-process (no OAuth / real workspace needed)");

    put_doc(
        &relay.http,
        &token,
        json!({
            "id": "doc-live", "name": "Live MCP", "pageOrder": ["p1"],
            "activePageId": "p1", "ownerId": "alice", "ownerName": "alice",
            "pages": {"p1": {"id": "p1", "shapes": {}, "shapeOrder": []}}
        }),
    )
    .await;
    println!("● seeded doc-live (active page p1, 0 shapes)");

    // An editor connects + joins → the doc becomes RESIDENT (live).
    let mut editor = WsClient::connect(&relay.ws_base).await;
    editor.auth(&token).await;
    let local = LocalDoc::new();
    join_and_sync(&mut editor, &local, "doc-live").await;
    println!(
        "● editor connected + joined doc-live → now resident/live ({} shapes synced)",
        local.order_len("p1")
    );

    // An MCP agent writes a shape over HTTP.
    let new_id = mcp_add_shape(&mcp_base, &token, "doc-live", "p1").await;
    println!("● MCP agent called add_shape → new shape id = {new_id}");

    // The editor receives the CRDT delta LIVE — it merges, no reload.
    let mut delivered = false;
    for _ in 0..25 {
        if let Some((ty, bytes)) = editor.recv_within(200).await {
            if ty == MESSAGE_SYNC {
                local.apply_frame(&bytes);
            }
        }
        if local.has_shape("p1", &new_id) {
            delivered = true;
            break;
        }
    }
    println!("● editor received the MCP-authored shape live: {delivered}");
    assert!(
        delivered,
        "editor never received the MCP shape via the live broadcast path"
    );

    // The JSON snapshot was NOT rewritten — the live path leaves durability to
    // the JP-36 snapshot sweeper, exactly like a human editor's own edits.
    let doc = get_doc(&relay.http, &token, "doc-live").await;
    let json_shapes = doc["pages"]["p1"]["shapes"].as_object().unwrap().len();
    println!(
        "● on-disk JSON still has {json_shapes} shape(s) — live write skipped JSON (sweeper persists later)"
    );
    assert_eq!(json_shapes, 0, "live write must not touch the JSON store");

    println!("✓ JP-35 live path verified end-to-end over real sockets\n");
    mcp.stop().await.ok();
    relay.server.stop().await.expect("stop");
}

/// Call `docushark_generate_diagram` over MCP. Returns the `structuredContent`
/// ({nodes: {logicalId: shapeId}, edges: [...], layout, routing}).
async fn mcp_generate_diagram(
    mcp_base: &str,
    token: &str,
    doc_id: &str,
    page_id: &str,
    nodes: Value,
    edges: Value,
) -> Value {
    let body = json!({
        "jsonrpc": "2.0", "id": 1, "method": "tools/call",
        "params": {"name": "docushark_generate_diagram", "arguments": {
            "docId": doc_id, "pageId": page_id, "nodes": nodes, "edges": edges
        }}
    });
    let res: Value = reqwest::Client::new()
        .post(format!("{mcp_base}/mcp"))
        .bearer_auth(token)
        .json(&body)
        .send()
        .await
        .expect("mcp post")
        .json()
        .await
        .expect("mcp json");
    res["result"]["structuredContent"].clone()
}

/// JP-320 Report #2: `generate_diagram` on a **resident** doc writes the live
/// Y.Doc (a connected editor sees the shapes via the CRDT broadcast) and leaves
/// the JSON store to the snapshot sweeper — the same live path every other
/// shape tool uses. Previously it wrote JSON directly, so the shapes never
/// reached the authoritative Y.Doc and were invisible / clobberable.
#[tokio::test]
async fn jp320_generate_diagram_reaches_connected_client() {
    let relay = start_relay().await;
    let (mcp, mcp_base) = enable_mcp(&relay).await;
    let token = relay.issuer.mint("alice", "default", WorkspaceRole::Owner);

    put_doc(
        &relay.http,
        &token,
        json!({
            "id": "doc-gen", "name": "Gen", "pageOrder": ["p1"],
            "activePageId": "p1", "ownerId": "alice", "ownerName": "alice",
            "pages": {"p1": {"id": "p1", "shapes": {}, "shapeOrder": []}}
        }),
    )
    .await;

    let mut editor = WsClient::connect(&relay.ws_base).await;
    editor.auth(&token).await;
    let local = LocalDoc::new();
    join_and_sync(&mut editor, &local, "doc-gen").await;

    let gen = mcp_generate_diagram(
        &mcp_base,
        &token,
        "doc-gen",
        "p1",
        json!([{"id": "a", "label": "A"}, {"id": "b", "label": "B"}]),
        json!([{"from": "a", "to": "b"}]),
    )
    .await;
    let node_a = gen["nodes"]["a"].as_str().unwrap_or_else(|| panic!("no node id: {gen}")).to_string();
    let node_b = gen["nodes"]["b"].as_str().expect("node b").to_string();

    // The editor receives the generated shapes live (poll until both nodes land).
    let mut delivered = false;
    for _ in 0..30 {
        if let Some((ty, bytes)) = editor.recv_within(200).await {
            if ty == MESSAGE_SYNC {
                local.apply_frame(&bytes);
            }
        }
        if local.has_shape("p1", &node_a) && local.has_shape("p1", &node_b) {
            delivered = true;
            break;
        }
    }
    assert!(delivered, "editor never received the generated shapes live");

    // The AGENT's read-back is now consistent: `get_page` on a resident doc
    // reads the live Y.Doc (the write path), so the agent sees the diagram it
    // just generated. This is the exact field symptom — the human (rendering
    // the doc) saw the shapes while the agent's read returned empty, because the
    // old generate_diagram wrote only the JSON the agent's resident read skips.
    let page = mcp_get_page(&mcp_base, &token, "doc-gen", "p1").await;
    let read_shapes = page["shapes"].as_array().map(|a| a.len()).unwrap_or(0);
    assert_eq!(read_shapes, 3, "agent get_page must read back the generated shapes: {page}");

    // Live path leaves the JSON snapshot to the sweeper, like a human's edits.
    let doc = get_doc(&relay.http, &token, "doc-gen").await;
    let json_shapes = doc["pages"]["p1"]["shapes"].as_object().unwrap().len();
    assert_eq!(json_shapes, 0, "live generate must not touch the JSON store");

    mcp.stop().await.ok();
    relay.server.stop().await.expect("stop");
}

/// Call `docushark_get_page` over MCP and return the `structuredContent`
/// ({shapes: [...], source}).
async fn mcp_get_page(mcp_base: &str, token: &str, doc_id: &str, page_id: &str) -> Value {
    let body = json!({
        "jsonrpc": "2.0", "id": 1, "method": "tools/call",
        "params": {"name": "docushark_get_page", "arguments": {"docId": doc_id, "pageId": page_id}}
    });
    let res: Value = reqwest::Client::new()
        .post(format!("{mcp_base}/mcp"))
        .bearer_auth(token)
        .json(&body)
        .send()
        .await
        .expect("mcp post")
        .json()
        .await
        .expect("mcp json");
    res["result"]["structuredContent"].clone()
}

/// JP-320 Report #2 (cold path): `generate_diagram` on a **non-resident** doc
/// (no editor joined) persists to the JSON store — the shapes are durably saved
/// and readable, not a silent no-op.
#[tokio::test]
async fn jp320_generate_diagram_persists_on_cold_doc() {
    let relay = start_relay().await;
    let (mcp, mcp_base) = enable_mcp(&relay).await;
    let token = relay.issuer.mint("alice", "default", WorkspaceRole::Owner);

    put_doc(
        &relay.http,
        &token,
        json!({
            "id": "doc-cold", "name": "Cold", "pageOrder": ["p1"],
            "activePageId": "p1", "ownerId": "alice", "ownerName": "alice",
            "pages": {"p1": {"id": "p1", "shapes": {}, "shapeOrder": []}}
        }),
    )
    .await;

    let gen = mcp_generate_diagram(
        &mcp_base,
        &token,
        "doc-cold",
        "p1",
        json!([{"id": "a", "label": "A"}, {"id": "b", "label": "B"}]),
        json!([{"from": "a", "to": "b"}]),
    )
    .await;
    assert!(gen["nodes"]["a"].is_string(), "result reports node ids: {gen}");

    // No editor was ever connected → cold path → the JSON store holds the shapes
    // (2 nodes + 1 connector).
    let doc = get_doc(&relay.http, &token, "doc-cold").await;
    let shapes = doc["pages"]["p1"]["shapes"].as_object().expect("shapes map");
    assert_eq!(shapes.len(), 3, "cold generate must persist all shapes: {doc}");

    mcp.stop().await.ok();
    relay.server.stop().await.expect("stop");
}

/// JP-320 Report #4: concurrent same-page writes must not silently drop one.
/// The reported repro — a parallel `delete_shape` + `generate_diagram` leaving
/// the page empty — was a symptom of Report #2: delete hit the live Y.Doc while
/// generate wrote JSON, and the live doc clobbered the generated shapes on
/// flatten. With both on the live path the writes serialize on the Y.Doc txn:
/// the deleted shape is gone AND the generated shapes survive.
#[tokio::test]
async fn jp320_concurrent_delete_and_generate_no_loss() {
    let relay = start_relay().await;
    let (mcp, mcp_base) = enable_mcp(&relay).await;
    let token = relay.issuer.mint("alice", "default", WorkspaceRole::Owner);

    put_doc(
        &relay.http,
        &token,
        json!({
            "id": "doc-race", "name": "Race", "pageOrder": ["p1"],
            "activePageId": "p1", "ownerId": "alice", "ownerName": "alice",
            "pages": {"p1": {"id": "p1", "shapes": {}, "shapeOrder": []}}
        }),
    )
    .await;

    // Editor joins → resident; seed shape s1 into the live Y.Doc.
    let mut editor = WsClient::connect(&relay.ws_base).await;
    editor.auth(&token).await;
    let local = LocalDoc::new();
    join_and_sync(&mut editor, &local, "doc-race").await;
    editor.send_sync(&local.insert_shape_update("p1", "s1")).await;
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert!(local.has_shape("p1", "s1"));

    // Fire delete(s1) and generate(g) concurrently on the same page.
    let del = mcp_delete_shape(&mcp_base, &token, "doc-race", "p1", "s1");
    let gen = mcp_generate_diagram(
        &mcp_base,
        &token,
        "doc-race",
        "p1",
        json!([{"id": "g", "label": "G"}]),
        json!([]),
    );
    let (_del_res, gen_res) = tokio::join!(del, gen);
    let gen_node = gen_res["nodes"]["g"].as_str().expect("generated node id").to_string();

    // The editor converges: s1 dropped, the generated shape present (not lost).
    let mut ok = false;
    for _ in 0..30 {
        if let Some((ty, bytes)) = editor.recv_within(200).await {
            if ty == MESSAGE_SYNC {
                local.apply_frame(&bytes);
            }
        }
        if local.has_shape("p1", &gen_node) && !local.has_shape("p1", "s1") {
            ok = true;
            break;
        }
    }
    assert!(ok, "generated shape lost or delete didn't apply under concurrency");

    mcp.stop().await.ok();
    relay.server.stop().await.expect("stop");
}

/// JP-320 papercut: `add_canvas_page` creates a real, targetable canvas page,
/// and `rename_canvas_page` renames it — mirroring the prose page tools. The
/// page list is JSON-only, so a cold (no editor joined) round-trip is enough.
#[tokio::test]
async fn jp320_add_and_rename_canvas_page_round_trip() {
    let relay = start_relay().await;
    let (mcp, mcp_base) = enable_mcp(&relay).await;
    let token = relay.issuer.mint("alice", "default", WorkspaceRole::Owner);

    put_doc(
        &relay.http,
        &token,
        json!({
            "id": "doc-canvas", "name": "Canvas", "pageOrder": ["p1"],
            "activePageId": "p1", "ownerId": "alice", "ownerName": "alice",
            "pages": {"p1": {"id": "p1", "name": "Canvas", "shapes": {}, "shapeOrder": []}}
        }),
    )
    .await;

    // Add a second canvas page.
    let add = json!({
        "jsonrpc": "2.0", "id": 1, "method": "tools/call",
        "params": {"name": "docushark_add_canvas_page", "arguments": {"docId": "doc-canvas"}}
    });
    let add_res: Value = reqwest::Client::new()
        .post(format!("{mcp_base}/mcp"))
        .bearer_auth(&token)
        .json(&add)
        .send()
        .await
        .expect("mcp post")
        .json()
        .await
        .expect("mcp json");
    let new_page = add_res["result"]["structuredContent"]["id"]
        .as_str()
        .unwrap_or_else(|| panic!("no canvas page id: {add_res}"))
        .to_string();

    // The new page is real + targetable: add a shape to it.
    let shape_id = mcp_add_shape(&mcp_base, &token, "doc-canvas", &new_page).await;
    let doc = get_doc(&relay.http, &token, "doc-canvas").await;
    assert!(
        doc["pageOrder"].as_array().unwrap().iter().any(|v| v == &json!(new_page)),
        "new page in pageOrder: {doc}"
    );
    assert!(
        doc["pages"][&new_page]["shapes"][&shape_id].is_object(),
        "shape landed on the new canvas page: {doc}"
    );
    assert_eq!(doc["pages"][&new_page]["name"], json!("Canvas p.2"), "default name (monotonic)");

    // Rename it; the change is reflected in the document.
    let ren = json!({
        "jsonrpc": "2.0", "id": 1, "method": "tools/call",
        "params": {"name": "docushark_rename_canvas_page", "arguments": {
            "docId": "doc-canvas", "pageId": new_page, "name": "Architecture"
        }}
    });
    reqwest::Client::new()
        .post(format!("{mcp_base}/mcp"))
        .bearer_auth(&token)
        .json(&ren)
        .send()
        .await
        .expect("mcp post")
        .json::<Value>()
        .await
        .expect("mcp json");
    let doc = get_doc(&relay.http, &token, "doc-canvas").await;
    assert_eq!(doc["pages"][&new_page]["name"], json!("Architecture"), "renamed");

    mcp.stop().await.ok();
    relay.server.stop().await.expect("stop");
}

/// Call an MCP tool and return the `result` object.
async fn mcp_call(mcp_base: &str, token: &str, name: &str, args: Value) -> Value {
    let body = json!({
        "jsonrpc": "2.0", "id": 1, "method": "tools/call",
        "params": {"name": name, "arguments": args}
    });
    reqwest::Client::new()
        .post(format!("{mcp_base}/mcp"))
        .bearer_auth(token)
        .json(&body)
        .send()
        .await
        .expect("mcp post")
        .json::<Value>()
        .await
        .expect("mcp json")["result"]
        .clone()
}

/// JP-342: `list_icons` is discoverable + filters, and an `iconId` set via
/// `add_shape` round-trips onto the persisted shape (the apply path).
#[tokio::test]
async fn jp342_list_icons_and_icon_apply_round_trip() {
    let relay = start_relay().await;
    let (mcp, mcp_base) = enable_mcp(&relay).await;
    let token = relay.issuer.mint("alice", "default", WorkspaceRole::Owner);

    // list_icons is advertised in tools/list.
    let list: Value = reqwest::Client::new()
        .post(format!("{mcp_base}/mcp"))
        .bearer_auth(&token)
        .json(&json!({"jsonrpc": "2.0", "id": 1, "method": "tools/list"}))
        .send()
        .await
        .expect("post")
        .json()
        .await
        .expect("json");
    let names: Vec<&str> = list["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    assert!(names.contains(&"docushark_list_icons"), "list_icons not advertised");

    // Category filter narrows to cloud-aws and caps to the limit, but reports
    // the true total so an agent knows to refine.
    let icons = mcp_call(
        &mcp_base,
        &token,
        "docushark_list_icons",
        json!({"category": "cloud-aws", "limit": 3}),
    )
    .await;
    let sc = &icons["structuredContent"];
    assert_eq!(sc["returned"].as_u64().unwrap(), 3);
    assert!(sc["total"].as_u64().unwrap() >= 3);
    for i in sc["icons"].as_array().unwrap() {
        assert_eq!(i["category"], "cloud-aws");
    }

    // Apply path: add a rectangle with an icon, read it back, assert the icon
    // fields persisted on the shape.
    put_doc(
        &relay.http,
        &token,
        json!({
            "id": "doc-icon", "name": "Icons", "pageOrder": ["p1"],
            "activePageId": "p1", "ownerId": "alice", "ownerName": "alice",
            "pages": {"p1": {"id": "p1", "name": "Page 1", "shapes": {}, "shapeOrder": []}}
        }),
    )
    .await;

    let add = mcp_call(
        &mcp_base,
        &token,
        "docushark_add_shape",
        json!({
            "docId": "doc-icon", "pageId": "p1",
            "shape": {
                "kind": "rectangle", "x": 10.0, "y": 20.0,
                "iconId": "builtin:arrow-right",
                "iconDisplayMode": "icon-only"
            }
        }),
    )
    .await;
    let shape_id = add["structuredContent"]["id"]
        .as_str()
        .unwrap_or_else(|| panic!("no shape id: {add}"))
        .to_string();

    let doc = get_doc(&relay.http, &token, "doc-icon").await;
    let shape = &doc["pages"]["p1"]["shapes"][&shape_id];
    assert_eq!(shape["iconId"], "builtin:arrow-right", "iconId persisted: {shape}");
    assert_eq!(shape["iconDisplayMode"], "icon-only", "display mode persisted");

    // An unknown display mode is dropped (renderer default), iconId still set.
    let add2 = mcp_call(
        &mcp_base,
        &token,
        "docushark_add_shape",
        json!({
            "docId": "doc-icon", "pageId": "p1",
            "shape": {"kind": "rectangle", "x": 0.0, "y": 0.0, "iconId": "builtin:database", "iconDisplayMode": "bogus"}
        }),
    )
    .await;
    let id2 = add2["structuredContent"]["id"].as_str().unwrap().to_string();
    let doc2 = get_doc(&relay.http, &token, "doc-icon").await;
    let shape2 = &doc2["pages"]["p1"]["shapes"][&id2];
    assert_eq!(shape2["iconId"], "builtin:database");
    assert!(shape2["iconDisplayMode"].is_null(), "bogus mode dropped: {shape2}");

    mcp.stop().await.ok();
    relay.server.stop().await.expect("stop");
}

// ----------------------------------------------------------------------
// JP-375 — deleted-doc tombstone + stale-rejoin fence
// ----------------------------------------------------------------------

/// Once a doc is deleted, a JOIN_DOC for its id is rejected with `ERR_DELETED`
/// (not silently dropped) so the client strands its local copy instead of
/// merging a stale Y.Doc back into a re-created / restored doc.
#[tokio::test]
async fn join_on_deleted_doc_is_rejected_with_err_deleted() {
    let relay = start_relay().await;
    let token = relay.issuer.mint("alice", "default", WorkspaceRole::Owner);
    let body = json!({
        "id": "doc-del", "name": "Doomed", "pageOrder": ["p1"],
        "activePageId": "p1", "createdAt": 1, "modifiedAt": 2,
        "ownerId": "alice", "ownerName": "alice",
        "pages": {"p1": {"id": "p1", "shapes": {}, "shapeOrder": []}}
    });
    put_doc(&relay.http, &token, body).await;
    assert!(delete_doc(&relay.http, &token, "doc-del").await.is_success());

    let mut client = WsClient::connect(&relay.ws_base).await;
    client.auth(&token).await;
    client.join_doc("doc-del").await;

    let mut saw_err_deleted = false;
    for _ in 0..10 {
        if let Some((ty, bytes)) = client.recv_within(300).await {
            if ty == MESSAGE_ERROR {
                let err: Value = serde_json::from_slice(&bytes[1..]).expect("err json");
                if err["error"].as_str() == Some("ERR_DELETED") {
                    saw_err_deleted = true;
                    break;
                }
            }
        }
    }
    assert!(saw_err_deleted, "JOIN_DOC on a deleted doc must return ERR_DELETED");

    relay.server.stop().await.expect("stop");
}

/// A blind re-create (PUT) of a tombstoned id is refused with 410; the
/// deliberate owner override (`overrideTombstone=true`) lifts the tombstone and
/// restores it. This is the transfer-resurrection guard + its escape hatch.
#[tokio::test]
async fn tombstoned_recreate_is_410_until_owner_override() {
    let relay = start_relay().await;
    let token = relay.issuer.mint("alice", "default", WorkspaceRole::Owner);
    let body = json!({
        "id": "doc-res", "name": "Res", "pageOrder": ["p1"],
        "activePageId": "p1", "createdAt": 1, "modifiedAt": 2,
        "ownerId": "alice", "ownerName": "alice",
        "pages": {"p1": {"id": "p1", "shapes": {}, "shapeOrder": []}}
    });
    put_doc(&relay.http, &token, body.clone()).await;
    assert!(delete_doc(&relay.http, &token, "doc-res").await.is_success());

    // Blind re-create → 410 Gone.
    let status = put_doc_status(&relay.http, &token, body.clone(), "").await;
    assert_eq!(status.as_u16(), 410, "tombstoned re-create must be 410");

    // Owner override → restored, and readable again.
    let status = put_doc_status(&relay.http, &token, body, "?overrideTombstone=true").await;
    assert!(status.is_success(), "owner override should restore: {status}");

    let resp = reqwest::Client::new()
        .get(format!("{}/api/docs/doc-res", relay.http))
        .bearer_auth(&token)
        .send()
        .await
        .expect("GET");
    assert!(resp.status().is_success(), "restored doc should be readable");

    relay.server.stop().await.expect("stop");
}

/// A deleted document's live state goes with it. Here its owner is still
/// joined when it's deleted, and a workspace owner then restores the id with a
/// body of her own: the document opens from that body, with nothing of the
/// deleted one's.
#[tokio::test]
async fn a_document_restored_over_a_deleted_one_opens_from_its_own_body() {
    let relay = start_relay().await;
    let alice = relay.issuer.mint("alice", "default", WorkspaceRole::Member);
    let olive = relay.issuer.mint("olive", "default", WorkspaceRole::Owner);
    put_doc(&relay.http, &alice, json!({ "id": "doc-reused", "name": "Alice's", "pageOrder": [] })).await;
    let mut owner = WsClient::connect(&relay.ws_base).await;
    owner.auth(&alice).await;
    let local = LocalDoc::new();
    join_and_sync(&mut owner, &local, "doc-reused").await;
    owner.send_sync(&local.set_setting_update("alices", "hers")).await;
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert!(delete_doc(&relay.http, &alice, "doc-reused").await.is_success());

    let olives = json!({ "id": "doc-reused", "name": "Olive's", "pageOrder": [], "settings": {"olives": "hers"} });
    let restored = put_doc_status(&relay.http, &olive, olives, "?overrideTombstone=true").await;
    assert!(restored.is_success(), "the workspace owner's restore: {restored}");

    let mut later = WsClient::connect(&relay.ws_base).await;
    later.auth(&olive).await;
    let fresh = LocalDoc::new();
    join_and_sync(&mut later, &fresh, "doc-reused").await;
    assert_eq!(fresh.setting("alices"), None, "nothing of the deleted document's");
    assert_eq!(fresh.setting("olives").as_deref(), Some("hers"), "it opens from its own body");

    relay.server.stop().await.expect("stop");
}

/// Whether `client` hears that `doc_id` was deleted before 300 ms pass with
/// nothing more.
async fn hears_deleted(client: &mut WsClient, doc_id: &str) -> bool {
    let mut heard = false;
    while let Some((ty, bytes)) = client.recv_within(300).await {
        if ty == MESSAGE_DOC_EVENT {
            let event: Value = serde_json::from_slice(&bytes[1..]).unwrap_or_default();
            heard |= event["eventType"] == "deleted" && event["docId"] == doc_id;
        }
    }
    heard
}

/// A delete that fails once it has removed the document's body (here its
/// workspace's index can't be written) answers an error, and the document is
/// deleted all the same: a client still joined hears of it, no one else's
/// save takes the id, and its live state goes with it, so its owner's
/// restore opens from the restored body. One that fails before it removes
/// anything leaves the document as it was, and no one hears of a deletion.
#[tokio::test]
async fn a_delete_that_fails_part_way_leaves_the_document_deleted() {
    let relay = start_relay().await;
    let alice = relay.issuer.mint("alice", "default", WorkspaceRole::Member);
    let bob = relay.issuer.mint("bob", "default", WorkspaceRole::Member);
    put_doc(&relay.http, &alice, json!({ "id": "doc-failed", "name": "Alice's", "pageOrder": [] })).await;
    let mut owner = WsClient::connect(&relay.ws_base).await;
    owner.auth(&alice).await;
    let local = LocalDoc::new();
    join_and_sync(&mut owner, &local, "doc-failed").await;
    owner.send_sync(&local.set_setting_update("alices", "hers")).await;
    tokio::time::sleep(Duration::from_millis(150)).await;

    let store = relay.server.get_doc_store().await.expect("the store");
    let ws = docushark_relay::server::protocol::WorkspaceId::single_tenant();
    store.fail_next_delete(&ws, &DocId::from_http_path("doc-failed".to_string()).unwrap());
    let refused = delete_doc(&relay.http, &alice, "doc-failed").await;
    assert_eq!(refused, reqwest::StatusCode::INTERNAL_SERVER_ERROR);
    assert!(!hears_deleted(&mut owner, "doc-failed").await, "a delete that removed nothing isn't heard of");
    assert_eq!(get_doc(&relay.http, &alice, "doc-failed").await["name"], "Alice's", "the document is as it was");

    let index = relay._tmp.path().join("relay_documents").join("workspaces").join("default").join("index.json");
    std::fs::remove_file(&index).expect("the workspace's index");
    std::fs::create_dir_all(index.join("blocker")).unwrap();
    let deleted = delete_doc(&relay.http, &alice, "doc-failed").await;
    std::fs::remove_dir_all(&index).unwrap();
    assert_eq!(deleted, reqwest::StatusCode::INTERNAL_SERVER_ERROR, "the failure is reported");

    assert!(hears_deleted(&mut owner, "doc-failed").await, "the client still joined hears of the deletion");

    let bobs = json!({ "id": "doc-failed", "name": "Bob's", "pageOrder": [] });
    let taken = put_doc_status(&relay.http, &bob, bobs, "").await;
    assert_eq!(taken, reqwest::StatusCode::GONE, "no one else's save takes the id");

    let back = json!({ "id": "doc-failed", "name": "Back", "pageOrder": [], "settings": {"restored": "yes"} });
    let restored = put_doc_status(&relay.http, &alice, back, "?overrideTombstone=true").await;
    assert!(restored.is_success(), "its owner's restore: {restored}");
    let mut later = WsClient::connect(&relay.ws_base).await;
    later.auth(&alice).await;
    let fresh = LocalDoc::new();
    join_and_sync(&mut later, &fresh, "doc-failed").await;
    assert_eq!(fresh.setting("alices"), None, "nothing of the deleted document's live state");
    assert_eq!(fresh.setting("restored").as_deref(), Some("yes"), "it opens from its own body");

    relay.server.stop().await.expect("stop");
}

/// A restore starts from the restored body. Its owner, still joined when it
/// was deleted, gets that state when it asks, as a client joining does, and
/// nothing older is flushed over it once they leave.
#[tokio::test]
async fn a_restore_starts_from_the_restored_body_for_a_client_still_joined() {
    let relay = start_relay().await;
    let alice = relay.issuer.mint("alice", "default", WorkspaceRole::Member);
    put_doc(&relay.http, &alice, json!({ "id": "doc-back", "name": "Doc", "pageOrder": [] })).await;
    let mut owner = WsClient::connect(&relay.ws_base).await;
    owner.auth(&alice).await;
    let local = LocalDoc::new();
    join_and_sync(&mut owner, &local, "doc-back").await;
    owner.send_sync(&local.set_setting_update("before", "deleted")).await;
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert!(delete_doc(&relay.http, &alice, "doc-back").await.is_success());

    let body = json!({ "id": "doc-back", "name": "Doc", "pageOrder": [], "settings": {"restored": "yes"} });
    let restored = put_doc_status(&relay.http, &alice, body, "?overrideTombstone=true").await;
    assert!(restored.is_success(), "the owner's restore: {restored}");

    // Still joined, the owner asks for the document's state.
    let asked = LocalDoc::new();
    owner.send_sync(&SyncMessage::SyncStep1(StateVector::default()).encode_v1()).await;
    for _ in 0..6 {
        if let Some((MESSAGE_SYNC, bytes)) = owner.recv_within(150).await {
            asked.apply_frame(&bytes);
        }
    }
    assert_eq!(asked.setting("restored").as_deref(), Some("yes"), "the restored state");
    assert_eq!(asked.setting("before"), None, "nothing from before the delete");

    let mut later = WsClient::connect(&relay.ws_base).await;
    later.auth(&alice).await;
    let fresh = LocalDoc::new();
    join_and_sync(&mut later, &fresh, "doc-back").await;
    assert_eq!(fresh.setting("restored").as_deref(), Some("yes"), "a client joining gets it too");
    assert_eq!(fresh.setting("before"), None);

    // The last to leave makes the relay flush what it holds.
    drop(owner);
    drop(later);
    tokio::time::sleep(Duration::from_millis(400)).await;
    let doc = get_doc(&relay.http, &alice, "doc-back").await;
    assert_eq!(doc["settings"], json!({"restored": "yes"}), "the restored body stays: {doc}");

    relay.server.stop().await.expect("stop");
}

/// DSK-43: restoring a recovery point puts its content back into the SAME
/// document, which stays live: nothing is deleted or tombstoned. Exercises the
/// full HTTP restore over a real relay, with a deterministically-seeded
/// recovery point (binary sidecar → recovery ring).
#[tokio::test]
async fn restore_recovery_point_restores_in_place_without_a_tombstone() {
    let relay = start_relay().await;
    let token = relay.issuer.mint("alice", "default", WorkspaceRole::Owner);

    // Seed the source doc with an (empty) page p1 — the scaffold the recovery
    // flatten merges the recovered shapes onto.
    put_doc(
        &relay.http,
        &token,
        json!({
            "id": "doc-rec", "name": "Recoverable", "pageOrder": ["p1"],
            "activePageId": "p1", "createdAt": 1, "modifiedAt": 2,
            "ownerId": "alice", "ownerName": "alice",
            "pages": {"p1": {"id": "p1", "shapes": {}, "shapeOrder": []}}
        }),
    )
    .await;

    // Manufacture a recovery point: a binary sidecar whose CRDT state carries a
    // shape on p1, copied into the doc's recovery ring (mirrors the poison-guard
    // backup, JP-180).
    let store = relay.server.get_doc_store().await.expect("doc store");
    let ws = store.known_workspaces().into_iter().next().expect("workspace");
    let doc_id = DocId::from_body_id("doc-rec".to_string()).unwrap();
    let rec = Doc::new();
    {
        let shapes = rec.get_or_insert_map("shapes:p1");
        let order = rec.get_or_insert_array("shapeOrder:p1");
        let mut txn = rec.transact_mut();
        shapes.insert(&mut txn, "s1", sample_shape("s1"));
        order.push_back(&mut txn, Any::String("s1".into()));
    }
    let blob = DocHandle::from_decoded(rec, Some("p1".to_string())).encode_binary(1);
    store.persist_ydoc_binary(&ws, &doc_id, &blob).expect("persist sidecar");
    store.push_recovery_point(&ws, &doc_id);

    // List recovery points over HTTP → point id.
    let points: Value = reqwest::Client::new()
        .get(format!("{}/api/docs/doc-rec/recovery", relay.http))
        .bearer_auth(&token)
        .send()
        .await
        .expect("list")
        .json()
        .await
        .expect("list json");
    let point_id = points["recoveryPoints"][0]["id"]
        .as_str()
        .expect("point id")
        .to_string();

    // Restore → the same id.
    let resp = reqwest::Client::new()
        .post(format!(
            "{}/api/docs/doc-rec/recovery/{point_id}/restore",
            relay.http
        ))
        .bearer_auth(&token)
        .send()
        .await
        .expect("restore");
    assert!(resp.status().is_success(), "restore failed: {}", resp.status());
    let restore: Value = resp.json().await.expect("restore json");
    assert_eq!(restore["newDocId"], "doc-rec", "the document keeps its id");

    // The document carries the recovered shape.
    let doc: Value = reqwest::Client::new()
        .get(format!("{}/api/docs/doc-rec", relay.http))
        .bearer_auth(&token)
        .send()
        .await
        .expect("get doc")
        .json()
        .await
        .expect("doc json");
    assert!(
        doc["pages"]["p1"]["shapes"]["s1"].is_object(),
        "the restored document should carry the recovered shape: {doc}"
    );

    // Nothing was retired: a later save to the id is an ordinary save, where a
    // tombstone would answer 410.
    let save = put_doc_status(
        &relay.http,
        &token,
        json!({"id":"doc-rec","name":"Recoverable","pageOrder":["p1"],"activePageId":"p1",
               "pages":{"p1":{"id":"p1","shapes":{},"shapeOrder":[]}}}),
        "",
    )
    .await;
    assert!(save.is_success(), "the document is still live: {save}");

    relay.server.stop().await.expect("stop");
}

/// JP-185: the relay captures recovery points automatically — a first point on
/// the first dirty snapshot of an edit session (periodic capture, no poison
/// event required), nothing when a session changes no bytes (dedupe), and a
/// session-end point once content changed again.
#[tokio::test]
async fn automatic_version_capture_on_edit_and_session_end() {
    let relay = start_relay().await;
    let token = relay.issuer.mint("alice", "default", WorkspaceRole::Owner);

    put_doc(
        &relay.http,
        &token,
        json!({
            "id": "doc-ver", "name": "Versioned", "pageOrder": ["p1"],
            "activePageId": "p1", "createdAt": 1, "modifiedAt": 2,
            "ownerId": "alice", "ownerName": "alice",
            "pages": {"p1": {"id": "p1", "shapes": {}, "shapeOrder": []}}
        }),
    )
    .await;

    let count_points = || async {
        let points: Value = reqwest::Client::new()
            .get(format!("{}/api/docs/doc-ver/recovery", relay.http))
            .bearer_auth(&token)
            .send()
            .await
            .expect("list")
            .json()
            .await
            .expect("list json");
        points["recoveryPoints"]
            .as_array()
            .map(|a| a.len())
            .unwrap_or(0)
    };

    // Wait (bounded) for the disconnect-driven eviction snapshot to land.
    let wait_for_points = |expected: usize| async move {
        for _ in 0..50 {
            if count_points().await == expected {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        false
    };

    // Session 1: join, add a shape, disconnect. The eviction snapshot persists
    // the sidecar and — with no prior point — the periodic capture fires
    // immediately; the session-end dedupe then sees identical bytes and skips.
    {
        let mut c = WsClient::connect(&relay.ws_base).await;
        c.auth(&token).await;
        c.join_doc("doc-ver").await;
        let local = LocalDoc::new();
        c.send_sync(&local.insert_shape_update("p1", "s1")).await;
        // Let the relay apply the update before the socket drops.
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    assert!(
        wait_for_points(1).await,
        "an edit session should leave exactly one recovery point, got {}",
        count_points().await
    );

    // Session 2: join and leave without editing — no snapshot (not dirty) and
    // the session-end capture dedupes against the unchanged sidecar.
    {
        let mut c = WsClient::connect(&relay.ws_base).await;
        c.auth(&token).await;
        c.join_doc("doc-ver").await;
        tokio::time::sleep(Duration::from_millis(300)).await;
    }
    // Give any (wrong) capture a moment to land before asserting stability.
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(
        count_points().await,
        1,
        "an idle session must not add a recovery point"
    );

    // Session 3: edit again and leave. The newest point is seconds old (< the
    // 600s periodic interval), so this exercises the session-end path: changed
    // bytes → a second point.
    {
        let mut c = WsClient::connect(&relay.ws_base).await;
        c.auth(&token).await;
        c.join_doc("doc-ver").await;
        let local = LocalDoc::new();
        c.send_sync(&local.insert_shape_update("p1", "s2")).await;
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    assert!(
        wait_for_points(2).await,
        "a changed session should add a session-end recovery point, got {}",
        count_points().await
    );

    relay.server.stop().await.expect("stop");
}

/// JP-428: the user-reported fidelity scenario end-to-end — prose = text +
/// gallery (numeric attrs, as the live editor stores them) + text, captured
/// on demand, read back through the recovery content endpoint. The version
/// must carry ALL of it: the gallery with its images and sizing, and the
/// content after it. Also proves the capture endpoint's dedupe (`captured:
/// false` on an unchanged doc).
#[tokio::test]
async fn on_demand_capture_preserves_gallery_and_trailing_prose() {
    let relay = start_relay().await;
    let token = relay.issuer.mint("alice", "default", WorkspaceRole::Owner);

    put_doc(
        &relay.http,
        &token,
        json!({
            "id": "doc-fid", "name": "Fidelity", "pageOrder": ["p1"],
            "activePageId": "p1", "createdAt": 1, "modifiedAt": 2,
            "ownerId": "alice", "ownerName": "alice",
            "pages": {"p1": {"id": "p1", "shapes": {}, "shapeOrder": []}},
            "richTextPages": {"pageOrder": ["r1"], "pages": {
                "r1": {"id": "r1", "name": "Notes", "content": ""}
            }}
        }),
    )
    .await;

    // Live session: build prose exactly as the editor's y-prosemirror binding
    // does — paragraph, gallery with an image carrying NUMERIC width, then a
    // trailing paragraph typed after the gallery.
    let mut c = WsClient::connect(&relay.ws_base).await;
    c.auth(&token).await;
    c.join_doc("doc-fid").await;
    let local = LocalDoc::new();
    let update = {
        let before = local.doc.transact().state_vector();
        let frag = local.doc.get_or_insert_xml_fragment("prose:r1");
        {
            let mut txn = local.doc.transact_mut();
            let p1 = frag.push_back(&mut txn, XmlElementPrelim::empty("paragraph"));
            p1.push_back(&mut txn, XmlTextPrelim::new("text before"));
            let gallery = frag.push_back(&mut txn, XmlElementPrelim::empty("gallery"));
            gallery.insert_attribute(&mut txn, "layout", "grid");
            let img = gallery.push_back(&mut txn, XmlElementPrelim::empty("image"));
            img.insert_attribute(&mut txn, "src", "blob://abc123");
            img.insert_attribute(&mut txn, "width", Any::Number(220.0));
            let p2 = frag.push_back(&mut txn, XmlElementPrelim::empty("paragraph"));
            p2.push_back(&mut txn, XmlTextPrelim::new("newly added text after"));
        }
        let u = local.doc.transact().encode_state_as_update_v1(&before);
        yrs::sync::SyncMessage::Update(u).encode_v1()
    };
    c.send_sync(&update).await;
    tokio::time::sleep(Duration::from_millis(300)).await;

    // Capture NOW (what the Version History panel does on open).
    let client = reqwest::Client::new();
    let cap: Value = client
        .post(format!("{}/api/docs/doc-fid/recovery/capture", relay.http))
        .bearer_auth(&token)
        .send()
        .await
        .expect("capture")
        .json()
        .await
        .expect("capture json");
    assert_eq!(cap["captured"], json!(true), "first capture writes a point: {cap}");

    // Unchanged doc → dedupe.
    let cap2: Value = client
        .post(format!("{}/api/docs/doc-fid/recovery/capture", relay.http))
        .bearer_auth(&token)
        .send()
        .await
        .expect("capture 2")
        .json()
        .await
        .expect("capture 2 json");
    assert_eq!(cap2["captured"], json!(false), "unchanged doc dedupes: {cap2}");

    // Read the newest point's content — full prose fidelity.
    let points: Value = client
        .get(format!("{}/api/docs/doc-fid/recovery", relay.http))
        .bearer_auth(&token)
        .send()
        .await
        .expect("list")
        .json()
        .await
        .expect("list json");
    let point_id = points["recoveryPoints"][0]["id"].as_str().expect("point id");
    let content: Value = client
        .get(format!("{}/api/docs/doc-fid/recovery/{point_id}", relay.http))
        .bearer_auth(&token)
        .send()
        .await
        .expect("content")
        .json()
        .await
        .expect("content json");
    let prose = content["richTextPages"]["pages"]["r1"]["content"]
        .as_str()
        .expect("prose content");
    assert!(prose.contains("text before"), "leading text lost: {prose}");
    assert!(prose.contains("data-gallery"), "gallery lost: {prose}");
    assert!(prose.contains("src=\"blob://abc123\""), "gallery image lost: {prose}");
    assert!(prose.contains("width=\"220\""), "numeric image width lost: {prose}");
    assert!(
        prose.contains("newly added text after"),
        "content after the gallery lost: {prose}"
    );

    relay.server.stop().await.expect("stop");
}
