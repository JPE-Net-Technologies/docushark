//! A machine with an empty volume restores a workspace before acting on it
//! (DSK-314).
//!
//! Documents are mirrored to object storage so that a relay whose volume is
//! lost can carry on (JP-200). The first request it then gets can be any: a
//! tab reconnecting to its document, a save, a delete, an agent's tool call.
//! Whichever it is, the workspace is restored first, and the request is
//! answered as it would have been on the machine before. Acting on the empty
//! volume instead, a delete answered 404, a save counted as a new document,
//! and the index left behind, listing one document, replaced the workspace's
//! own in storage.

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use docushark_relay::auth::WorkspaceRole;
use docushark_relay::config::{S3StorageConfig, StorageConfig, TenancyConfig, TenancyMode};
use docushark_relay::mcp::{DocChangedSink, DocDeletedSink, PublicMount};
use docushark_relay::server::protocol::{encode_message, MESSAGE_AUTH, MESSAGE_AUTH_RESPONSE, MESSAGE_JOIN_DOC, PROTOCOL_VERSION};
use docushark_relay::server::{NetworkMode, ServerConfig, WebSocketServer};
use docushark_relay::test_support::OidcTestIssuer;
use futures_util::{SinkExt, StreamExt};
use reqwest::{Method, StatusCode};
use serde_json::{json, Value};
use tempfile::TempDir;
use tokio_tungstenite::tungstenite::Message as WsMessage;

const WS: &str = "ws_cold_machine";
const BUCKET: &str = "cold-test-bucket";
const DOCS: [&str; 3] = ["budget", "notes", "plan"];

// ───────────────────────────── fake object store ────────────────────────────

/// An in-memory S3 stand-in, path-style. Signatures are accepted unchecked.
#[derive(Clone, Default)]
struct FakeS3 {
    objects: Arc<Mutex<BTreeMap<String, Vec<u8>>>>,
    /// Answers every request with a 500.
    down: Arc<AtomicBool>,
    /// The keys read so far.
    reads: Arc<Mutex<Vec<String>>>,
    /// Answers a read of the object whose key ends so with a 500.
    unreadable: Arc<Mutex<Option<&'static str>>>,
}

impl FakeS3 {
    async fn serve() -> (Self, String) {
        use axum::extract::{Path as AxPath, State};
        use axum::http::{Method, StatusCode as Ax};
        use axum::response::{IntoResponse, Response};

        async fn handle(State(s): State<FakeS3>, method: Method, AxPath(path): AxPath<String>, body: axum::body::Bytes) -> Response {
            if method == Method::GET {
                s.reads.lock().unwrap().push(path.clone());
            }
            let unreadable = s.unreadable.lock().unwrap().is_some_and(|end| method == Method::GET && path.ends_with(end));
            if unreadable || s.down.load(Ordering::SeqCst) {
                return Ax::INTERNAL_SERVER_ERROR.into_response();
            }
            let mut objects = s.objects.lock().unwrap();
            match method {
                Method::PUT => {
                    objects.insert(path, body.to_vec());
                    Ax::OK.into_response()
                }
                Method::DELETE => {
                    objects.remove(&path);
                    Ax::NO_CONTENT.into_response()
                }
                _ => match objects.get(&path) {
                    Some(bytes) => (Ax::OK, bytes.clone()).into_response(),
                    None => Ax::NOT_FOUND.into_response(),
                },
            }
        }

        let fake = FakeS3::default();
        let app = axum::Router::new().route("/*path", axum::routing::any(handle)).with_state(fake.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.expect("bind fake s3");
        let addr = listener.local_addr().expect("fake s3 addr");
        tokio::spawn(async move { axum::serve(listener, app).await.ok() });
        (fake, format!("http://{addr}"))
    }

    fn json(&self, name: &str) -> Option<Value> {
        let objects = self.objects.lock().unwrap();
        objects.get(&format!("{BUCKET}/docs/{WS}/{name}")).and_then(|b| serde_json::from_slice(b).ok())
    }

    /// The document ids in the workspace's stored index.
    fn index(&self) -> Vec<String> {
        let index = self.json("index.json").unwrap_or_default();
        let mut ids: Vec<String> = match &index {
            Value::Object(map) => map.keys().cloned().collect(),
            Value::Array(list) => list.iter().filter_map(|m| m["id"].as_str().map(str::to_string)).collect(),
            _ => Vec::new(),
        };
        ids.sort();
        ids
    }

    fn put(&self, name: &str, value: &Value) {
        self.objects.lock().unwrap().insert(format!("{BUCKET}/docs/{WS}/{name}"), value.to_string().into_bytes());
    }

    /// Drop a document from the stored index: it was made just before the
    /// volume was lost, and the index naming it never went up.
    fn unlist(&self, id: &str) {
        let mut index = self.json("index.json").expect("the stored index");
        index.as_object_mut().unwrap().remove(id);
        self.put("index.json", &index);
    }

    async fn wait_for(&self, what: &str, pred: impl Fn(&Self) -> bool) {
        for _ in 0..200 {
            if pred(self) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        let held: Vec<String> = self.objects.lock().unwrap().keys().cloned().collect();
        panic!("storage never had {what}; it holds {held:?} and lists {:?}", self.json("index.json"));
    }
}

// ─────────────────────────────── harness ────────────────────────────────────

struct Relay {
    issuer: OidcTestIssuer,
    fake: FakeS3,
    endpoint: String,
    dir: TempDir,
    base: String,
    server: Arc<WebSocketServer>,
}

impl Relay {
    /// A workspace of three private documents of Alice's, all in storage, on a
    /// machine that has just been replaced: its volume is empty.
    async fn just_replaced() -> Self {
        let mut relay = Self::running().await;
        relay.replace().await;
        relay
    }

    /// The same workspace, on the machine it was made on.
    async fn running() -> Self {
        let (fake, endpoint) = FakeS3::serve().await;
        let issuer = OidcTestIssuer::new().await;
        let dir = tempfile::tempdir().expect("tempdir");
        let (base, server) = boot(dir.path(), &issuer, &endpoint).await;
        let relay = Self { issuer, fake, endpoint, dir, base, server };
        for id in DOCS {
            let (status, _) = relay.as_owner(Method::PUT, &format!("/api/docs/{id}"), Some(body(id, "original"))).await;
            assert_eq!(status, StatusCode::OK, "seed {id}");
        }
        relay
            .fake
            .wait_for("the three documents", |s| s.index() == DOCS && DOCS.iter().all(|id| s.json(&format!("docs/{id}.json")).is_some()))
            .await;
        relay
    }

    /// Stop the relay and start another on an empty volume, over the same
    /// storage.
    async fn replace(&mut self) {
        self.server.stop().await.expect("stop");
        self.dir = tempfile::tempdir().expect("tempdir");
        (self.base, self.server) = boot(self.dir.path(), &self.issuer, &self.endpoint).await;
    }

    async fn request(&self, token: String, method: Method, path: &str, body: Option<Value>) -> (StatusCode, Value) {
        let mut request = reqwest::Client::new().request(method, format!("{}{path}", self.base)).bearer_auth(token);
        if let Some(body) = body {
            request = request.json(&body);
        }
        let response = request.send().await.expect("request");
        (response.status(), response.json().await.unwrap_or_default())
    }

    /// As Alice, who owns the documents and the workspace.
    async fn as_owner(&self, method: Method, path: &str, body: Option<Value>) -> (StatusCode, Value) {
        self.request(self.issuer.mint("alice", WS, WorkspaceRole::Owner), method, path, body).await
    }

    /// As Bob, a member the documents aren't shared with.
    async fn as_member(&self, method: Method, path: &str, body: Option<Value>) -> (StatusCode, Value) {
        self.request(self.issuer.mint("bob", WS, WorkspaceRole::Member), method, path, body).await
    }

    /// The ids the workspace lists, to its owner.
    async fn listed(&self) -> Vec<String> {
        let (status, list) = self.as_owner(Method::GET, "/api/docs", None).await;
        assert_eq!(status, StatusCode::OK);
        let docs = list.as_array().or_else(|| list["documents"].as_array()).expect("a list of documents");
        let mut ids: Vec<String> = docs.iter().map(|d| d["id"].as_str().expect("id").to_string()).collect();
        ids.sort();
        ids
    }

    /// Call an MCP tool as Alice; returns its text.
    async fn tool(&self, name: &str, args: Value) -> String {
        let call = json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": { "name": name, "arguments": args } });
        let (status, reply) = self.as_owner(Method::POST, "/mcp", Some(call)).await;
        assert_eq!(status, StatusCode::OK, "{reply}");
        reply["result"]["content"][0]["text"].as_str().map(str::to_string).unwrap_or_else(|| reply.to_string())
    }

    /// Join a document over the WebSocket, as a tab does when it reconnects.
    /// `None` when the relay drops the connection instead of answering.
    async fn join(&self, doc: &str) -> Option<Socket> {
        let url = format!("{}/ws?protocolVersion={PROTOCOL_VERSION}", self.base.replacen("http", "ws", 1));
        let (mut ws, _) = tokio_tungstenite::connect_async(url).await.expect("ws connect");
        let token = self.issuer.mint("alice", WS, WorkspaceRole::Owner);
        ws.send(WsMessage::Binary(encode_message(MESSAGE_AUTH, &token).unwrap())).await.unwrap();
        loop {
            if let WsMessage::Binary(bytes) = ws.next().await.expect("open").expect("frame") {
                if bytes[0] == MESSAGE_AUTH_RESPONSE {
                    break;
                }
            }
        }
        ws.send(WsMessage::Binary(encode_message(MESSAGE_JOIN_DOC, &json!({ "docId": doc })).unwrap())).await.unwrap();
        // The relay answers a join with a frame: its state, or a refusal.
        let answer = tokio::time::timeout(Duration::from_secs(60), ws.next()).await.expect("an answer, or a close");
        matches!(answer, Some(Ok(WsMessage::Binary(_)))).then_some(ws)
    }
}

type Socket = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

fn body(id: &str, name: &str) -> Value {
    json!({ "id": id, "name": name, "pageOrder": ["p1"], "activePageId": "p1",
            "pages": { "p1": { "id": "p1", "shapes": {}, "shapeOrder": [] } } })
}

async fn boot(dir: &Path, issuer: &OidcTestIssuer, endpoint: &str) -> (String, Arc<WebSocketServer>) {
    let server = Arc::new(WebSocketServer::new());
    server.set_app_data_dir(dir.to_path_buf()).await;
    server.set_auth(issuer.auth_state()).await;
    server.set_enforce_private_docs(true);
    server
        .set_storage(StorageConfig {
            backend: "s3".into(),
            path: dir.to_path_buf(),
            s3: Some(S3StorageConfig {
                endpoint: endpoint.into(),
                bucket: BUCKET.into(),
                access_key_id: "test-access".into(),
                secret_access_key: "test-secret".into(),
                ..S3StorageConfig::default()
            }),
        })
        .await;
    server.set_tenancy(TenancyConfig { mode: TenancyMode::Shared, workspace_id: None, ..TenancyConfig::default() }).await;
    server
        .set_config(ServerConfig { port: 0, network_mode: NetworkMode::Localhost, max_connections: 0 })
        .await
        .expect("set_config");
    let (changed, deleted): (Arc<DocChangedSink>, Arc<DocDeletedSink>) = (Arc::new(|_, _| {}), Arc::new(|_, _, _| {}));
    server.set_mcp_public_mount(PublicMount::new(dir.to_path_buf(), changed, deleted, None, 300).expect("mount")).await;
    let bound = server.start(0).await.expect("start");
    (bound.replacen("ws://", "http://", 1), server)
}

// ───────────────────────────────── tests ────────────────────────────────────

/// Whatever document is opened first, the whole workspace is listed after.
#[tokio::test]
async fn opening_one_document_first_leaves_the_others_listed() {
    let relay = Relay::just_replaced().await;
    let (status, doc) = relay.as_owner(Method::GET, "/api/docs/plan", None).await;
    assert_eq!((status, &doc["name"]), (StatusCode::OK, &json!("original")));
    assert_eq!(relay.listed().await, DOCS);
}

#[tokio::test]
async fn a_tab_rejoining_its_document_first_leaves_the_others_listed() {
    let relay = Relay::just_replaced().await;
    let tab = relay.join("plan").await;
    assert!(tab.is_some(), "joined");
    assert_eq!(relay.listed().await, DOCS);
}

/// A save as the first request updates the document, and the workspace's
/// stored index keeps every other one.
#[tokio::test]
async fn saving_one_document_first_keeps_the_others_in_the_stored_index() {
    let relay = Relay::just_replaced().await;
    let (status, saved) = relay.as_owner(Method::PUT, "/api/docs/plan", Some(body("plan", "edited"))).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(saved["newVersion"], json!(2), "an update, not a new document");
    relay.fake.wait_for("the edited plan", |s| s.json("docs/plan.json").is_some_and(|d| d["name"] == "edited")).await;
    tokio::time::sleep(Duration::from_millis(200)).await; // the index's upload follows
    assert_eq!(relay.fake.index(), DOCS, "the stored index");
    assert_eq!(relay.listed().await, DOCS);
}

/// A save is judged by the stored document's own access and owner.
#[tokio::test]
async fn a_save_keeps_to_the_documents_own_access() {
    let relay = Relay::just_replaced().await;
    let (status, _) = relay.as_member(Method::PUT, "/api/docs/plan", Some(body("plan", "edited"))).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (_, doc) = relay.as_owner(Method::GET, "/api/docs/plan", None).await;
    assert_eq!((&doc["name"], &doc["ownerId"]), (&json!("original"), &json!("alice")));
}

/// Also a document the stored index doesn't list yet: the last ones made
/// before a volume is lost can be in storage ahead of the index naming them.
#[tokio::test]
async fn a_document_the_index_lags_behind_is_still_the_one_saved() {
    let relay = Relay::just_replaced().await;
    relay.fake.unlist("plan");
    assert_eq!(relay.listed().await, ["budget", "notes"], "not listed");
    let (status, _) = relay.as_member(Method::PUT, "/api/docs/plan", Some(body("plan", "edited"))).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, saved) = relay.as_owner(Method::PUT, "/api/docs/plan", Some(body("plan", "edited"))).await;
    assert_eq!((status, &saved["newVersion"]), (StatusCode::OK, &json!(2)), "an update of the document that exists");
    assert_eq!(relay.listed().await, DOCS);
}

/// And it can be deleted.
#[tokio::test]
async fn a_document_the_index_lags_behind_can_be_deleted() {
    let relay = Relay::just_replaced().await;
    relay.fake.unlist("plan");
    assert_eq!(relay.as_owner(Method::DELETE, "/api/docs/plan", None).await.0, StatusCode::OK);
    relay.fake.wait_for("the delete", |s| s.json("docs/plan.json").is_none()).await;
}

/// A deleted document the stored index still lists (its upload was lost) isn't
/// listed again.
#[tokio::test]
async fn a_deleted_document_is_not_listed_again() {
    let mut relay = Relay::just_replaced().await;
    let before = relay.fake.json("index.json").expect("the stored index");
    assert_eq!(relay.as_owner(Method::DELETE, "/api/docs/plan", None).await.0, StatusCode::OK);
    relay.fake.wait_for("the tombstone", |s| s.json("deleted-ids.json").is_some_and(|d| d.to_string().contains("plan"))).await;
    relay.fake.wait_for("the index without it", |s| s.index() == ["budget", "notes"]).await;

    relay.server.stop().await.expect("stop");
    relay.fake.put("index.json", &before);
    (relay.base, relay.server, relay.dir) = {
        let dir = tempfile::tempdir().expect("tempdir");
        let (base, server) = boot(dir.path(), &relay.issuer, &relay.endpoint).await;
        (base, server, dir)
    };
    assert_eq!(relay.listed().await, ["budget", "notes"]);
}

/// A delete as the first request deletes the document and no other.
#[tokio::test]
async fn deleting_one_document_first_deletes_only_that_one() {
    let relay = Relay::just_replaced().await;
    let (status, _) = relay.as_owner(Method::DELETE, "/api/docs/plan", None).await;
    assert_eq!(status, StatusCode::OK);
    relay.fake.wait_for("the delete", |s| s.json("docs/plan.json").is_none()).await;
    tokio::time::sleep(Duration::from_millis(200)).await; // the index's upload
    assert_eq!(relay.fake.index(), ["budget", "notes"], "the stored index");
    assert_eq!(relay.listed().await, ["budget", "notes"]);
}

/// An agent's first call sees the workspace, and what it creates is added to
/// it.
#[tokio::test]
async fn an_agent_sees_the_workspace_and_adds_to_it() {
    let relay = Relay::just_replaced().await;
    let list = relay.tool("docushark_list_documents", json!({})).await;
    assert!(DOCS.iter().all(|id| list.contains(id)), "{list}");

    let relay = Relay::just_replaced().await;
    relay.tool("docushark_create_document", json!({ "name": "From an agent" })).await;
    relay.fake.wait_for("the agent's document", |s| !s.index().is_empty() && s.index() != DOCS).await;
    assert_eq!(relay.fake.index().len(), 4, "added to the stored index: {:?}", relay.fake.index());
}

/// An agent that starts with one document changes that one, and the stored
/// index hears of it, with no other request to restore the workspace.
#[tokio::test]
async fn an_agent_starting_with_one_document_changes_only_that_one() {
    let relay = Relay::just_replaced().await;
    relay.tool("docushark_rename_document", json!({ "docId": "plan", "name": "Renamed" })).await;
    relay.fake.wait_for("the new name", |s| s.json("index.json").is_some_and(|i| i["plan"]["name"] == "Renamed")).await;
    assert_eq!(relay.fake.index(), DOCS, "the stored index");
}

/// While storage can't be read, a machine without the workspace says so. It
/// doesn't call the workspace empty (a client takes a document that isn't
/// listed for a deleted one), and it takes nothing in. Once storage is back,
/// everything is there.
#[tokio::test]
async fn with_storage_down_nothing_is_taken_for_missing() {
    let relay = Relay::just_replaced().await;
    relay.fake.down.store(true, Ordering::SeqCst);
    for (method, path, sent) in [
        (Method::GET, "/api/docs", None),
        (Method::GET, "/api/docs/plan", None),
        (Method::PUT, "/api/docs/plan", Some(body("plan", "edited"))),
        (Method::PUT, "/api/docs/brand-new", Some(body("brand-new", "new"))),
        (Method::DELETE, "/api/docs/plan", None),
        (Method::GET, "/api/docs/plan/recovery", None),
    ] {
        let (status, _) = relay.as_owner(method.clone(), path, sent).await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{method} {path}");
    }
    let reply = relay.tool("docushark_list_documents", json!({})).await;
    assert!(reply.contains("ERR_STORAGE_UNAVAILABLE"), "{reply}");
    assert!(relay.join("plan").await.is_none(), "a tab is dropped, to reconnect later");

    relay.fake.down.store(false, Ordering::SeqCst);
    assert_eq!(relay.listed().await, DOCS);
    let (_, doc) = relay.as_owner(Method::GET, "/api/docs/plan", None).await;
    assert_eq!(doc["name"], "original");
}

/// One object that can't be read is enough to wait: none of what makes up a
/// workspace may be taken for absent, and then replaced in storage.
#[tokio::test]
async fn one_unreadable_object_is_waited_for() {
    for object in ["deleted-ids.json", "blob_ledger.json", "published.json", "collections.json", "style-profiles.json", "/index.json"] {
        let relay = Relay::just_replaced().await;
        let stored = relay.fake.objects.lock().unwrap().clone();
        *relay.fake.unreadable.lock().unwrap() = Some(object);
        let (status, _) = relay.as_owner(Method::PUT, "/api/docs/plan", Some(body("plan", "edited"))).await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{object}");
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(*relay.fake.objects.lock().unwrap(), stored, "{object}: storage is as it was");

        *relay.fake.unreadable.lock().unwrap() = None;
        assert_eq!(relay.listed().await, DOCS, "{object}");
    }
}

/// With its ledger gone too, a workspace's files are found again from its
/// documents: all of them or, when one can't be read, not yet.
#[tokio::test]
async fn files_are_found_again_from_every_document_or_not_yet() {
    let hashes = [("budget", "b".repeat(64)), ("plan", "c".repeat(64))];
    let mut relay = Relay::running().await;
    for (id, hash) in &hashes {
        let mut doc = body(id, "with a file");
        doc["blobReferences"] = json!([hash]);
        assert_eq!(relay.as_owner(Method::PUT, &format!("/api/docs/{id}"), Some(doc)).await.0, StatusCode::OK);
    }
    let ledger = format!("{BUCKET}/docs/{WS}/blob_ledger.json");
    let holds = |s: &FakeS3, hash: &str| s.json("blob_ledger.json").is_some_and(|l| l.to_string().contains(hash));
    relay.fake.wait_for("both files in the ledger", |s| hashes.iter().all(|(_, hash)| holds(s, hash))).await;
    relay.fake.wait_for("both documents", |s| hashes.iter().all(|(id, hash)| s.json(&format!("docs/{id}.json")).is_some_and(|d| d.to_string().contains(hash)))).await;
    relay.replace().await;
    relay.fake.objects.lock().unwrap().remove(&ledger);

    *relay.fake.unreadable.lock().unwrap() = Some("docs/plan.json");
    for _ in 0..2 {
        assert_eq!(relay.as_owner(Method::GET, "/api/docs", None).await.0, StatusCode::SERVICE_UNAVAILABLE);
    }
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(relay.fake.json("blob_ledger.json").is_none(), "no ledger made from half the documents");

    *relay.fake.unreadable.lock().unwrap() = None;
    assert_eq!(relay.listed().await, DOCS);
    relay.fake.wait_for("both files in a new ledger", |s| hashes.iter().all(|(_, hash)| holds(s, hash))).await;
}

/// A document whose body can't be read is not a missing one.
#[tokio::test]
async fn an_unreadable_document_is_not_a_missing_one() {
    let relay = Relay::just_replaced().await;
    *relay.fake.unreadable.lock().unwrap() = Some("docs/plan.json");
    assert_eq!(relay.listed().await, DOCS);
    assert_eq!(relay.as_owner(Method::GET, "/api/docs/plan", None).await.0, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(relay.as_owner(Method::GET, "/api/docs/never-was", None).await.0, StatusCode::NOT_FOUND);
}

/// The machine a workspace is on doesn't notice storage being down, also after
/// a restart: its documents open and save, and new ones can be made.
#[tokio::test]
async fn a_machine_with_the_workspace_carries_on_while_storage_is_down() {
    let mut relay = Relay::running().await;
    relay.fake.down.store(true, Ordering::SeqCst);
    for restarted in [false, true] {
        if restarted {
            relay.server.stop().await.expect("stop");
            (relay.base, relay.server) = boot(relay.dir.path(), &relay.issuer, &relay.endpoint).await;
        }
        let listed = relay.listed().await;
        assert!(DOCS.iter().all(|id| listed.contains(&id.to_string())), "restarted {restarted}: {listed:?}");
        assert_eq!(relay.as_owner(Method::GET, "/api/docs/plan", None).await.0, StatusCode::OK);
        assert_eq!(relay.as_owner(Method::PUT, "/api/docs/plan", Some(body("plan", "edited"))).await.0, StatusCode::OK);
        let new = format!("made-while-down-{restarted}");
        assert_eq!(relay.as_owner(Method::PUT, &format!("/api/docs/{new}"), Some(body(&new, "new"))).await.0, StatusCode::OK);
        assert!(relay.join("plan").await.is_some(), "joined, restarted {restarted}");
    }
    let reads = relay.fake.reads.lock().unwrap().clone();
    assert!(!reads.iter().any(|key| key.contains("made-while-down")), "a new document isn't looked for in storage: {reads:?}");
}
