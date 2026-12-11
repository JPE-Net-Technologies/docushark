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

use std::collections::{BTreeMap, HashMap};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use docushark_relay::auth::WorkspaceRole;
use docushark_relay::config::{S3StorageConfig, StorageConfig, TenancyConfig, TenancyMode};
use docushark_relay::mcp::{DocChangedSink, DocDeletedSink, PublicMount};
use docushark_relay::server::blobs::BlobStore;
use docushark_relay::server::documents::DocumentStore;
use docushark_relay::server::protocol::{
    encode_message, WorkspaceId, MESSAGE_AUTH, MESSAGE_AUTH_RESPONSE, MESSAGE_ERROR, MESSAGE_JOIN_DOC, PROTOCOL_VERSION,
};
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
const CONTROL_PLANE: &str = "control-plane-bearer";

// ───────────────────────────── fake object store ────────────────────────────

/// An in-memory S3 stand-in, path-style. Signatures are accepted unchecked.
#[derive(Clone, Default)]
struct FakeS3 {
    objects: Arc<Mutex<BTreeMap<String, Vec<u8>>>>,
    /// When each object was last uploaded, by a clock that ticks per upload.
    uploaded: Arc<Mutex<BTreeMap<String, u64>>>,
    clock: Arc<AtomicU64>,
    /// Answers every request with a 500.
    down: Arc<AtomicBool>,
    /// The keys read so far.
    reads: Arc<Mutex<Vec<String>>>,
    /// Answers a read of the object whose key ends so with a 500.
    unreadable: Arc<Mutex<Option<&'static str>>>,
    /// The next read of a key ending so is answered once released, with what
    /// the object held when it was asked for.
    held: Arc<Mutex<Option<(&'static str, Arc<tokio::sync::Notify>)>>>,
    /// How long a read of a document takes, in ms.
    slow: Arc<AtomicU64>,
    /// Answers a listing with a 500.
    unlistable: Arc<AtomicBool>,
    /// Answers the next writes (PUT or DELETE) of the object whose key ends
    /// so with a 500, as many as the count says.
    failing: Arc<Mutex<Option<(&'static str, usize)>>>,
}

impl FakeS3 {
    async fn serve() -> (Self, String) {
        use axum::extract::{Path as AxPath, Query, State};
        use axum::http::{Method, StatusCode as Ax};
        use axum::response::{IntoResponse, Response};

        async fn handle(
            State(s): State<FakeS3>,
            method: Method,
            AxPath(path): AxPath<String>,
            Query(query): Query<HashMap<String, String>>,
            body: axum::body::Bytes,
        ) -> Response {
            // Object storage names objects in NFC (DSK-324): ids in two
            // Unicode forms name one object.
            let path = icu_normalizer::ComposingNormalizerBorrowed::new_nfc().normalize(&path).into_owned();
            if path == BUCKET {
                return match s.down.load(Ordering::SeqCst) || s.unlistable.load(Ordering::SeqCst) {
                    true => Ax::INTERNAL_SERVER_ERROR.into_response(),
                    false => s.list(&query["prefix"]).into_response(),
                };
            }
            if method == Method::GET {
                s.reads.lock().unwrap().push(path.clone());
                if path.contains(&format!("{WS}/docs/")) {
                    tokio::time::sleep(Duration::from_millis(s.slow.load(Ordering::SeqCst))).await;
                }
                let hold = {
                    let mut held = s.held.lock().unwrap();
                    if held.as_ref().is_some_and(|(end, _)| path.ends_with(end)) { held.take() } else { None }
                };
                if let Some((_, release)) = hold {
                    let bytes = s.objects.lock().unwrap().get(&path).cloned();
                    release.notified().await;
                    return bytes.map_or(Ax::NOT_FOUND.into_response(), |bytes| (Ax::OK, bytes).into_response());
                }
            }
            let unreadable = s.unreadable.lock().unwrap().is_some_and(|end| method == Method::GET && path.ends_with(end));
            if unreadable || s.down.load(Ordering::SeqCst) {
                return Ax::INTERNAL_SERVER_ERROR.into_response();
            }
            if method == Method::PUT || method == Method::DELETE {
                let mut failing = s.failing.lock().unwrap();
                if let Some((end, left)) = failing.as_mut() {
                    if path.ends_with(*end) && *left > 0 {
                        *left -= 1;
                        return Ax::INTERNAL_SERVER_ERROR.into_response();
                    }
                }
            }
            match method {
                Method::PUT => {
                    s.upload(path, body.to_vec());
                    Ax::OK.into_response()
                }
                Method::DELETE => {
                    s.objects.lock().unwrap().remove(&path);
                    Ax::NO_CONTENT.into_response()
                }
                _ => match s.objects.lock().unwrap().get(&path) {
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

    fn upload(&self, path: String, bytes: Vec<u8>) {
        let now = self.clock.fetch_add(1, Ordering::SeqCst) + 1;
        self.uploaded.lock().unwrap().insert(path.clone(), now);
        self.objects.lock().unwrap().insert(path, bytes);
    }

    /// A ListObjectsV2 answer, in one page.
    fn list(&self, prefix: &str) -> String {
        let uploaded = self.uploaded.lock().unwrap();
        let contents: String = self
            .objects
            .lock()
            .unwrap()
            .iter()
            .filter_map(|(path, bytes)| {
                let key = path.strip_prefix(&format!("{BUCKET}/"))?;
                let at = chrono::DateTime::from_timestamp(*uploaded.get(path)? as i64, 0)?.to_rfc3339();
                key.starts_with(prefix).then(|| {
                    format!("<Contents><Key>{key}</Key><LastModified>{at}</LastModified><Size>{}</Size></Contents>", bytes.len())
                })
            })
            .collect();
        format!("<ListBucketResult><IsTruncated>false</IsTruncated>{contents}</ListBucketResult>")
    }

    /// Hold the next read of a key ending so, until the handle is notified.
    fn hold(&self, end: &'static str) -> Arc<tokio::sync::Notify> {
        let release = Arc::new(tokio::sync::Notify::new());
        *self.held.lock().unwrap() = Some((end, release.clone()));
        release
    }

    /// Wait until a held read has been asked for.
    async fn asked(&self) {
        while self.held.lock().unwrap().is_some() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }

    fn reads_of(&self, end: &str) -> usize {
        self.reads.lock().unwrap().iter().filter(|key| key.ends_with(end)).count()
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
        self.upload(format!("{BUCKET}/docs/{WS}/{name}"), value.to_string().into_bytes());
    }

    fn remove(&self, name: &str) {
        self.objects.lock().unwrap().remove(&format!("{BUCKET}/docs/{WS}/{name}"));
    }

    /// Drop a document from the stored index, then upload its body again if
    /// `lagging`: the upload of the index that names it failed. Otherwise the
    /// body is what a failed delete left behind.
    fn unlist(&self, id: &str, lagging: bool) {
        let mut index = self.json("index.json").expect("the stored index");
        index.as_object_mut().unwrap().remove(id);
        self.put("index.json", &index);
        if lagging {
            let name = format!("docs/{id}.json");
            self.put(&name, &self.json(&name).expect("the body"));
        }
    }

    /// The files the stored ledger grants.
    fn granted(&self) -> Vec<String> {
        let ledger = self.json("blob_ledger.json").unwrap_or_default();
        let mut hashes: Vec<String> =
            ledger["acls"].as_array().into_iter().flatten().filter_map(|h| h.as_str().map(str::to_string)).collect();
        hashes.sort();
        hashes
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

    /// Stop the relay and start it again on the same volume.
    async fn restart(&mut self) {
        self.server.stop().await.expect("stop");
        (self.base, self.server) = boot(self.dir.path(), &self.issuer, &self.endpoint).await;
    }

    /// Where the relay keeps one of the workspace's files on its volume.
    fn on_volume(&self, name: &str) -> std::path::PathBuf {
        self.dir.path().join(format!("relay_documents/workspaces/{WS}/{name}"))
    }

    /// Send a file through the relay, as an older editor does; returns its
    /// hash.
    async fn send_file(&self, bytes: &[u8]) -> (StatusCode, String) {
        let hash = BlobStore::compute_hash(bytes);
        let sent = reqwest::Client::new()
            .post(format!("{}/api/blobs/{hash}", self.base))
            .bearer_auth(self.issuer.mint("alice", WS, WorkspaceRole::Owner))
            .header("content-type", "image/png")
            .body(bytes.to_vec())
            .send()
            .await
            .expect("send a file");
        (sent.status(), hash)
    }

    /// A call from the control plane.
    async fn internal(&self, what: &str, body: Value) -> (StatusCode, Value) {
        let path = format!("/api/v1/internal/workspace/{WS}/{what}");
        self.request(CONTROL_PLANE.to_string(), Method::POST, &path, Some(body)).await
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

    /// Connect as Alice's tab does, and sign in.
    async fn connect(&self) -> Socket {
        let url = format!("{}/ws?protocolVersion={PROTOCOL_VERSION}", self.base.replacen("http", "ws", 1));
        let (mut ws, _) = tokio_tungstenite::connect_async(url).await.expect("ws connect");
        let token = self.issuer.mint("alice", WS, WorkspaceRole::Owner);
        ws.send(WsMessage::Binary(encode_message(MESSAGE_AUTH, &token).unwrap())).await.unwrap();
        loop {
            if let WsMessage::Binary(bytes) = ws.next().await.expect("open").expect("frame") {
                if bytes[0] == MESSAGE_AUTH_RESPONSE {
                    return ws;
                }
            }
        }
    }

    /// Open a document in a new tab; returns whether the relay let it in.
    async fn opens(&self, doc: &str) -> bool {
        join(&mut self.connect().await, doc).await.is_ok()
    }
}

/// Ask to join a document, as a tab does when it opens one or reconnects. The
/// relay answers with its state, or with a refusal, whose code is returned.
async fn join(tab: &mut Socket, doc: &str) -> Result<(), String> {
    tab.send(WsMessage::Binary(encode_message(MESSAGE_JOIN_DOC, &json!({ "docId": doc })).unwrap())).await.unwrap();
    let answer = tokio::time::timeout(Duration::from_secs(60), tab.next()).await.expect("an answer in time");
    match answer.expect("the connection is kept").expect("frame") {
        WsMessage::Binary(bytes) if bytes[0] == MESSAGE_ERROR => Err(String::from_utf8_lossy(&bytes[1..]).into_owned()),
        WsMessage::Binary(_) => Ok(()),
        other => panic!("answered with {other:?}"),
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
    server.set_revocation_push_bearer(Some(CONTROL_PLANE.into())).await;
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

/// Deleting a document whose id has a twin in another Unicode form keeps the
/// twin's stored objects (DSK-324). Object storage names objects in NFC, so
/// the two share one body and one sidecar there: the twin's own replace the
/// deleted document's, and a sidecar the twin doesn't have goes, even when
/// storage refuses the first try (the storage client tries again).
#[tokio::test]
async fn deleting_a_twin_in_another_form_keeps_the_others_stored_objects() {
    for (twin_has_sidecar, first_try_fails) in [(false, false), (true, false), (false, true), (true, true)] {
        let (fake, endpoint) = FakeS3::serve().await;
        let issuer = OidcTestIssuer::new().await;
        let dir = tempfile::tempdir().expect("tempdir");
        // Both stored before DSK-324's rule.
        {
            let ws: WorkspaceId = serde_json::from_value(json!(WS)).unwrap();
            let store = DocumentStore::new(dir.path().to_path_buf());
            for (id, name) in [("doc-K", "Kept"), ("doc-\u{212A}", "Deleted")] {
                let body = serde_json::to_vec(&json!({ "id": id, "name": name, "ownerId": "alice" })).unwrap();
                let sidecar = (twin_has_sidecar && id == "doc-K").then_some(&b"kept"[..]);
                store.install_restored_doc(&ws, &body, sidecar).expect("seed");
            }
        }
        let (base, server) = boot(dir.path(), &issuer, &endpoint).await;
        let relay = Relay { issuer, fake, endpoint, dir, base, server };
        // The startup backfill uploads every document, then the index: once
        // the index is stored, the backfill is done. Then the Kelvin-sign id
        // is the one that wrote the shared objects last.
        relay.fake.wait_for("the startup backfill", |s| s.index().len() == 2).await;
        relay.fake.put("docs/doc-K.json", &json!({ "id": "doc-\u{212A}", "name": "Deleted", "ownerId": "alice" }));
        let sidecar = format!("{BUCKET}/docs/{WS}/docs/doc-K.ydoc");
        relay.fake.upload(sidecar.clone(), b"deleted".to_vec());
        if first_try_fails {
            *relay.fake.failing.lock().unwrap() = Some(("doc-K.ydoc", 1));
        }

        let (status, _) = relay.as_owner(Method::DELETE, "/api/docs/doc-%E2%84%AA", None).await;
        assert_eq!(status, StatusCode::OK);
        // Stopping drains the mirror queue: what storage holds now is final.
        relay.server.stop().await.expect("stop");
        let case = format!("sidecar here: {twin_has_sidecar}, first try fails: {first_try_fails}");
        if first_try_fails {
            assert_eq!(relay.fake.failing.lock().unwrap().map(|(_, left)| left), Some(0), "{case}: the failure was used");
        }
        let body = relay.fake.json("docs/doc-K.json");
        assert_eq!(body.as_ref().map(|b| b["name"].clone()), Some(json!("Kept")), "{case}");
        let stored = relay.fake.objects.lock().unwrap().get(&sidecar).cloned();
        assert_eq!(stored.as_deref(), twin_has_sidecar.then_some(&b"kept"[..]), "{case}");
    }
}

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
    assert!(relay.opens("plan").await);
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

/// The last document made before a volume is lost can be in storage without the
/// index naming it, when that upload failed. It's listed again, and it's still
/// the one that's saved, also after a restart.
#[tokio::test]
async fn a_document_the_stored_index_missed_is_still_there() {
    let mut relay = Relay::just_replaced().await;
    relay.fake.unlist("plan", true);
    assert_eq!(relay.listed().await, DOCS);
    relay.restart().await;
    assert_eq!(relay.as_member(Method::PUT, "/api/docs/plan", Some(body("plan", "edited"))).await.0, StatusCode::FORBIDDEN);
    let (status, saved) = relay.as_owner(Method::PUT, "/api/docs/plan", Some(body("plan", "edited"))).await;
    assert_eq!((status, &saved["newVersion"]), (StatusCode::OK, &json!(2)), "an update of the document that exists");
}

/// The same when no index was ever stored. The listing is then all there is to
/// say that they exist, so it has to be read.
#[tokio::test]
async fn documents_without_a_stored_index_are_still_there() {
    let relay = Relay::just_replaced().await;
    relay.fake.remove("index.json");
    relay.fake.unlistable.store(true, Ordering::SeqCst);
    assert_eq!(relay.as_owner(Method::GET, "/api/docs", None).await.0, StatusCode::SERVICE_UNAVAILABLE);
    relay.fake.unlistable.store(false, Ordering::SeqCst);
    assert_eq!(relay.as_member(Method::PUT, "/api/docs/plan", Some(body("plan", "edited"))).await.0, StatusCode::FORBIDDEN);
    assert_eq!(relay.listed().await, DOCS);
}

/// A body older than the index that doesn't list it is what a failed delete
/// left behind. It isn't brought back.
#[tokio::test]
async fn what_a_failed_delete_left_behind_stays_deleted() {
    let relay = Relay::just_replaced().await;
    relay.fake.unlist("plan", false);
    assert_eq!(relay.listed().await, ["budget", "notes"]);
}

/// A list this version can't read isn't an empty one: it would be replaced by
/// the next change.
#[tokio::test]
async fn a_list_that_cannot_be_parsed_is_not_an_empty_one() {
    for (name, unparsable) in [
        ("index.json", json!({ "plan": { "pageCount": "three" } })),
        ("deleted-ids.json", json!({ "notes": "yesterday" })),
        ("collections.json", json!({ "version": "two" })),
        ("style-profiles.json", json!({ "version": "two" })),
        ("published.json", json!({ "version": "two", "entries": 1 })),
    ] {
        let relay = Relay::just_replaced().await;
        let readable = relay.fake.json(name);
        relay.fake.put(name, &unparsable);
        assert_eq!(relay.as_owner(Method::GET, "/api/docs", None).await.0, StatusCode::SERVICE_UNAVAILABLE, "{name}");
        assert_eq!(relay.as_owner(Method::PUT, "/api/docs/new", Some(body("new", "new"))).await.0, StatusCode::SERVICE_UNAVAILABLE, "{name}");
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(relay.fake.json(name), Some(unparsable), "{name} is as it was in storage");
        match readable {
            Some(readable) => relay.fake.put(name, &readable),
            None => relay.fake.remove(name),
        }
        assert_eq!(relay.listed().await, DOCS, "{name}");
    }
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

    relay.fake.put("index.json", &before);
    relay.replace().await;
    assert_eq!(relay.listed().await, ["budget", "notes"]);
    assert_eq!(
        relay.as_owner(Method::DELETE, "/api/docs/plan", None).await.0,
        StatusCode::GONE,
        "deleting it again on a new machine says it was deleted"
    );
}

/// A deleted document that is still listed (a save racing its delete can
/// leave one) is deleted again, as any listed document is; only then does a
/// delete of it answer 410.
#[tokio::test]
async fn a_deleted_document_still_listed_is_deleted_again() {
    let mut relay = Relay::running().await;
    let (index, body) = (relay.on_volume("index.json"), relay.on_volume("docs/plan.json"));
    let before = (std::fs::read(&index).expect("the volume's index"), std::fs::read(&body).expect("the body"));
    assert_eq!(relay.as_owner(Method::DELETE, "/api/docs/plan", None).await.0, StatusCode::OK);
    // What the race leaves: the tombstone, and the document listed again.
    relay.server.stop().await.expect("stop");
    std::fs::write(&index, &before.0).expect("index back");
    std::fs::write(&body, &before.1).expect("body back");
    relay.restart().await;
    assert!(relay.listed().await.contains(&"plan".to_string()), "listed though deleted");

    assert_eq!(relay.as_owner(Method::DELETE, "/api/docs/plan", None).await.0, StatusCode::OK, "deleted again");
    assert!(!relay.listed().await.contains(&"plan".to_string()));
    assert_eq!(relay.as_owner(Method::DELETE, "/api/docs/plan", None).await.0, StatusCode::GONE);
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
    assert_eq!(relay.send_file(b"a photo").await.0, StatusCode::SERVICE_UNAVAILABLE);
    let reply = relay.tool("docushark_list_documents", json!({})).await;
    assert!(reply.contains("ERR_STORAGE_UNAVAILABLE"), "{reply}");
    let skills = relay.tool("docushark_get_skills", json!({})).await;
    assert!(skills.contains("contentContract"), "a tool that needs no workspace still answers: {skills}");
    // The refusal that has a tab ask again after a while, on the connection it
    // has. Any other is final for it.
    let mut tab = relay.connect().await;
    let refused = join(&mut tab, "plan").await.expect_err("not let in yet");
    assert!(refused.contains("ERR_RATE_LIMIT"), "{refused}");

    relay.fake.down.store(false, Ordering::SeqCst);
    assert_eq!(join(&mut tab, "plan").await, Ok(()), "let in on the same connection");
    assert_eq!(relay.listed().await, DOCS);
    let (_, doc) = relay.as_owner(Method::GET, "/api/docs/plan", None).await;
    assert_eq!(doc["name"], "original");
}

/// One object that can't be read is enough to wait: none of what makes up a
/// workspace may be taken for absent, and then replaced in storage. Nor what's
/// on the volume by then for the whole of it, after a restart.
#[tokio::test]
async fn one_unreadable_object_is_waited_for() {
    for object in ["deleted-ids.json", "blob_ledger.json", "published.json", "collections.json", "style-profiles.json", "/index.json"] {
        let mut relay = Relay::just_replaced().await;
        let stored = relay.fake.objects.lock().unwrap().clone();
        *relay.fake.unreadable.lock().unwrap() = Some(object);
        let (status, _) = relay.as_owner(Method::PUT, "/api/docs/plan", Some(body("plan", "edited"))).await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{object}");
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(*relay.fake.objects.lock().unwrap(), stored, "{object}: storage is as it was");

        relay.restart().await;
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
    let holds = |s: &FakeS3, hash: &str| s.json("blob_ledger.json").is_some_and(|l| l.to_string().contains(hash));
    relay.fake.wait_for("both files in the ledger", |s| hashes.iter().all(|(_, hash)| holds(s, hash))).await;
    relay.fake.wait_for("both documents", |s| hashes.iter().all(|(id, hash)| s.json(&format!("docs/{id}.json")).is_some_and(|d| d.to_string().contains(hash)))).await;
    relay.replace().await;
    relay.fake.remove("blob_ledger.json");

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

/// That can take longer than a client waits. It goes on all the same, and the
/// next request finds it done.
#[tokio::test]
async fn a_restore_outlives_the_request_that_began_it() {
    let relay = Relay::just_replaced().await;
    relay.fake.remove("blob_ledger.json");
    relay.fake.slow.store(400, Ordering::SeqCst);
    let impatient = reqwest::Client::builder().timeout(Duration::from_millis(150)).build().unwrap();
    let token = relay.issuer.mint("alice", WS, WorkspaceRole::Owner);
    let gave_up = impatient.get(format!("{}/api/docs", relay.base)).bearer_auth(token).send().await;
    assert!(gave_up.is_err_and(|e| e.is_timeout()));
    tokio::time::sleep(Duration::from_millis(900)).await;
    assert!(relay.on_volume("index.json").exists(), "restored, with nobody waiting for it");
    assert_eq!(relay.listed().await, DOCS);
}

/// What the volume still has isn't read from storage, whose copy may be older.
/// Here only the index is gone.
#[tokio::test]
async fn a_part_on_the_volume_is_not_read_from_storage() {
    let mut relay = Relay::running().await;
    let (_, photo) = relay.send_file(b"a photo").await;
    let mut doc = body("plan", "with a photo");
    doc["blobReferences"] = json!([photo]);
    assert_eq!(relay.as_owner(Method::PUT, "/api/docs/plan", Some(doc)).await.0, StatusCode::OK);
    assert_eq!(relay.as_owner(Method::DELETE, "/api/docs/notes", None).await.0, StatusCode::OK);
    let one = json!({ "collections": [{ "id": "c1", "name": "Reports", "order": 0 }] });
    assert_eq!(relay.as_owner(Method::PUT, "/api/collections", Some(one)).await.0, StatusCode::OK);
    relay.fake.wait_for("the index without it", |s| s.index() == ["budget", "plan"]).await;

    relay.server.stop().await.expect("stop");
    std::fs::remove_file(relay.on_volume("index.json")).unwrap();
    relay.fake.reads.lock().unwrap().clear();
    (relay.base, relay.server) = boot(relay.dir.path(), &relay.issuer, &relay.endpoint).await;
    assert_eq!(relay.listed().await, ["budget", "plan"]);
    for part in ["deleted-ids.json", "collections.json"] {
        assert_eq!(relay.fake.reads_of(part), 0, "{part}");
    }
}

/// Everyone who needs a workspace waits for the same restore, so a burst of
/// requests asks storage once.
#[tokio::test]
async fn a_burst_of_first_requests_restores_once() {
    let relay = Arc::new(Relay::just_replaced().await);
    relay.fake.reads.lock().unwrap().clear();
    let release = relay.fake.hold("deleted-ids.json");
    let requests: Vec<_> = (0..20)
        .map(|_| {
            let relay = relay.clone();
            tokio::spawn(async move { relay.listed().await })
        })
        .collect();
    relay.fake.asked().await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    release.notify_one();
    for request in requests {
        assert_eq!(request.await.unwrap(), DOCS);
    }
    assert_eq!((relay.fake.reads_of("deleted-ids.json"), relay.fake.reads_of("/index.json")), (1, 1));
}

/// Whatever the first requests are, and however many at once.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn many_kinds_of_first_request_at_once() {
    let relay = Arc::new(Relay::just_replaced().await);
    let requests: Vec<_> = (0..36)
        .map(|n| {
            let relay = relay.clone();
            tokio::spawn(async move {
                let new = format!("new-{n}");
                match n % 6 {
                    0 => assert_eq!(relay.as_owner(Method::GET, "/api/docs", None).await.0, StatusCode::OK),
                    1 => assert_eq!(relay.as_owner(Method::GET, "/api/docs/plan", None).await.0, StatusCode::OK),
                    2 => assert_eq!(relay.as_owner(Method::PUT, &format!("/api/docs/{new}"), Some(body(&new, "new"))).await.0, StatusCode::OK),
                    3 => assert!(relay.opens("budget").await),
                    4 => assert!(relay.tool("docushark_list_documents", json!({})).await.contains("notes")),
                    _ => assert_eq!(relay.as_member(Method::PUT, "/api/docs/notes", Some(body("notes", "theirs"))).await.0, StatusCode::FORBIDDEN),
                }
            })
        })
        .collect();
    for request in requests {
        tokio::time::timeout(Duration::from_secs(30), request).await.expect("answered").unwrap();
    }
    assert_eq!(relay.listed().await.len(), 9, "three and six new ones");
    relay.fake.wait_for("all nine listed", |s| s.index().len() == 9).await;
}

/// A document whose body can't be read is not a missing one, and neither is
/// its sidecar: rebuilt without it, the document gets new CRDT identities and
/// doubles when a tab that has it open rejoins.
#[tokio::test]
async fn an_unreadable_document_is_not_a_missing_one() {
    let relay = Relay::just_replaced().await;
    assert_eq!(relay.listed().await, DOCS);
    for part in ["docs/plan.json", "docs/plan.ydoc"] {
        *relay.fake.unreadable.lock().unwrap() = Some(part);
        assert_eq!(relay.as_owner(Method::GET, "/api/docs/plan", None).await.0, StatusCode::SERVICE_UNAVAILABLE, "{part}");
        assert!(!relay.opens("plan").await, "{part}");
    }
    assert_eq!(relay.as_owner(Method::GET, "/api/docs/never-was", None).await.0, StatusCode::NOT_FOUND);
    *relay.fake.unreadable.lock().unwrap() = None;
    assert!(relay.opens("plan").await);
}

/// A save brings the sidecar back too, for the same reason.
#[tokio::test]
async fn a_save_brings_the_documents_sidecar_back_first() {
    let relay = Relay::just_replaced().await;
    relay.fake.upload(format!("{BUCKET}/docs/{WS}/docs/plan.ydoc"), b"the sidecar".to_vec());
    assert_eq!(relay.as_owner(Method::PUT, "/api/docs/plan", Some(body("plan", "edited"))).await.0, StatusCode::OK);
    assert_eq!(std::fs::read(relay.on_volume("docs/plan.ydoc")).unwrap(), b"the sidecar");
}

/// A document still being read from storage when it's saved or deleted here:
/// what's here by the time the read ends is newer.
#[tokio::test]
async fn a_slow_read_undoes_neither_a_save_nor_a_delete() {
    for delete in [false, true] {
        let relay = Arc::new(Relay::just_replaced().await);
        assert_eq!(relay.listed().await, DOCS);
        let release = relay.fake.hold("docs/plan.json");
        let reader = {
            let relay = relay.clone();
            tokio::spawn(async move { relay.as_owner(Method::GET, "/api/docs/plan", None).await })
        };
        relay.fake.asked().await;
        let (method, sent) = if delete { (Method::DELETE, None) } else { (Method::PUT, Some(body("plan", "edited"))) };
        assert_eq!(relay.as_owner(method, "/api/docs/plan", sent).await.0, StatusCode::OK);
        release.notify_one();
        reader.await.unwrap();
        let (status, doc) = relay.as_owner(Method::GET, "/api/docs/plan", None).await;
        if delete {
            assert_eq!(status, StatusCode::GONE);
            assert_eq!(relay.listed().await, ["budget", "notes"]);
        } else {
            assert_eq!((&doc["name"], &doc["serverVersion"]), (&json!("edited"), &json!(2)));
        }
    }
}

/// A document the index lists, whose body never reached storage before the
/// volume was lost. A tab that has it is told the relay doesn't, so it saves
/// its copy, and the document is back.
#[tokio::test]
async fn a_listed_document_without_a_body_comes_back_from_a_tab() {
    let relay = Relay::just_replaced().await;
    relay.fake.remove("docs/plan.json");
    let mut tab = relay.connect().await;
    let refused = join(&mut tab, "plan").await.expect_err("there's nothing to join");
    assert!(refused.contains("ERR_UNKNOWN_DOC"), "{refused}");
    assert_eq!(relay.as_owner(Method::PUT, "/api/docs/plan", Some(body("plan", "from the tab"))).await.0, StatusCode::OK);
    assert_eq!(join(&mut tab, "plan").await, Ok(()));
}

/// A file sent, or asked for, as the first request. What's recorded about the
/// workspace's files is brought back before another is added to it.
#[tokio::test]
async fn a_file_first_joins_the_workspaces_own() {
    let mut relay = Relay::running().await;
    let (status, photo) = relay.send_file(b"a photo").await;
    assert_eq!(status, StatusCode::OK);
    let mut doc = body("plan", "with a photo");
    doc["blobReferences"] = json!([photo]);
    assert_eq!(relay.as_owner(Method::PUT, "/api/docs/plan", Some(doc)).await.0, StatusCode::OK);
    assert_eq!(relay.as_owner(Method::DELETE, "/api/docs/notes", None).await.0, StatusCode::OK);
    relay.fake.wait_for("the ledger", |s| s.json("blob_ledger.json").is_some_and(|l| l["docRefs"].to_string().contains("plan"))).await;
    relay.fake.wait_for("the tombstone", |s| s.json("deleted-ids.json").is_some_and(|d| d.to_string().contains("notes"))).await;

    relay.replace().await;
    let (status, chart) = relay.send_file(b"a chart").await;
    assert_eq!(status, StatusCode::OK);
    let mut both = vec![photo.clone(), chart];
    both.sort();
    relay.fake.wait_for("both files in the ledger", |s| s.granted() == both).await;
    assert_eq!(relay.as_member(Method::PUT, "/api/docs/notes", Some(body("notes", "an old copy"))).await.0, StatusCode::GONE);

    relay.replace().await;
    let token = relay.issuer.mint("alice", WS, WorkspaceRole::Owner);
    let asked = reqwest::Client::new().head(format!("{}/api/blobs/{photo}", relay.base)).bearer_auth(token).send().await.unwrap();
    assert_eq!(asked.status(), StatusCode::NO_CONTENT, "the photo exists");
}

/// Someone who left the workspace loses their access to every document, also
/// the ones whose bodies aren't on the volume.
#[tokio::test]
async fn a_member_who_left_is_removed_from_documents_in_storage_too() {
    for (what, sent, count) in [
        ("purge-member", json!({ "user_id": "bob" }), "purged"),
        ("retain-members", json!({ "member_ids": ["alice"] }), "grants_dropped"),
    ] {
        let mut relay = Relay::running().await;
        for id in ["notes", "plan"] {
            let share = json!({ "shares": [{ "userId": "bob", "userName": "Bob", "permission": "edit" }] });
            assert_eq!(relay.as_owner(Method::POST, &format!("/api/docs/{id}/share"), Some(share)).await.0, StatusCode::OK);
        }
        let shared = |s: &FakeS3, name: &str| s.json(name).is_some_and(|d| d.to_string().contains("bob"));
        let listed = |s: &FakeS3| s.json("index.json").is_some_and(|i| i["notes"].to_string().contains("bob") && i["plan"].to_string().contains("bob"));
        relay.fake.wait_for("the shares", |s| shared(s, "docs/notes.json") && shared(s, "docs/plan.json") && listed(s)).await;
        relay.replace().await;

        // One can't be read: the other is done, and the answer is to try again.
        *relay.fake.unreadable.lock().unwrap() = Some("docs/plan.json");
        assert_eq!(relay.internal(what, sent.clone()).await.0, StatusCode::SERVICE_UNAVAILABLE, "{what}");
        relay.fake.wait_for("one share gone", |s| !shared(s, "docs/notes.json")).await;
        *relay.fake.unreadable.lock().unwrap() = None;
        let (status, done) = relay.internal(what, sent).await;
        assert_eq!((status, &done[count]), (StatusCode::OK, &json!(1)), "{what}");
        relay.fake.wait_for("no share", |s| !shared(s, "docs/plan.json")).await;
    }
}

/// DSK-316: a document that's only in storage gets a new name and tags, from
/// someone who may edit it, and keeps the rest.
#[tokio::test]
async fn a_document_in_storage_gets_a_new_name() {
    let relay = Relay::just_replaced().await;
    let change = |doc: &str, body: Value| (format!("/api/docs/{doc}/details"), Some(body));
    let (path, body) = change("plan", json!({ "name": "Bob's" }));
    assert_eq!(relay.as_member(Method::PUT, &path, body).await.0, StatusCode::FORBIDDEN);

    let mut expected = relay.as_owner(Method::GET, "/api/docs/plan", None).await.1;
    let (path, body) = change("plan", json!({ "name": " New plan ", "tags": ["q4"] }));
    assert_eq!(relay.as_owner(Method::PUT, &path, body).await.0, StatusCode::OK);
    let renamed = relay.as_owner(Method::GET, "/api/docs/plan", None).await.1;
    assert!(renamed["serverVersion"].as_u64() > expected["serverVersion"].as_u64());
    expected["name"] = json!("New plan");
    expected["tags"] = json!(["q4"]);
    expected["blobReferences"] = json!([]); // from opening it
    for stamped in ["modifiedAt", "serverVersion"] {
        expected[stamped] = renamed[stamped].clone();
    }
    assert_eq!(renamed, expected);
    assert_eq!(relay.listed().await, DOCS);

    for (doc, body, status) in [
        ("plan", json!({ "name": "  " }), StatusCode::BAD_REQUEST),
        ("plan", json!({}), StatusCode::BAD_REQUEST),
        ("plan", json!({ "name": "x".repeat(20_000) }), StatusCode::PAYLOAD_TOO_LARGE),
        ("nowhere", json!({ "name": "New" }), StatusCode::NOT_FOUND),
    ] {
        let (path, body) = change(doc, body);
        assert_eq!(relay.as_owner(Method::PUT, &path, body).await.0, status, "{doc}");
    }
    assert_eq!(relay.as_owner(Method::GET, "/api/docs/plan", None).await.1, renamed);
}

/// A volume can have a workspace without its collections, if an earlier
/// version restored it. Ones that can't be read aren't none, which the next
/// change would make true.
#[tokio::test]
async fn collections_that_cannot_be_read_are_not_taken_for_none() {
    let mut relay = Relay::running().await;
    let two = json!({ "collections": [{ "id": "c1", "name": "Reports", "order": 0 }, { "id": "c2", "name": "Clients", "order": 1 }] });
    assert_eq!(relay.as_owner(Method::PUT, "/api/collections", Some(two.clone())).await.0, StatusCode::OK);
    relay.fake.wait_for("the collections", |s| s.json("collections.json").is_some()).await;
    relay.server.stop().await.expect("stop");
    std::fs::remove_file(relay.on_volume("collections.json")).unwrap();
    (relay.base, relay.server) = boot(relay.dir.path(), &relay.issuer, &relay.endpoint).await;

    *relay.fake.unreadable.lock().unwrap() = Some("collections.json");
    assert_eq!(relay.as_owner(Method::GET, "/api/collections", None).await.0, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(relay.as_owner(Method::PUT, "/api/collections", Some(two)).await.0, StatusCode::SERVICE_UNAVAILABLE);
    *relay.fake.unreadable.lock().unwrap() = None;
    let (_, list) = relay.as_owner(Method::GET, "/api/collections", None).await;
    assert_eq!(list["collections"].as_array().map(Vec::len), Some(2));
}

/// Deleting a document ends its public copy, so it waits until it's known
/// whether there is one.
#[tokio::test]
async fn a_delete_waits_to_know_whether_there_is_a_public_copy() {
    let mut relay = Relay::running().await;
    relay.server.stop().await.expect("stop");
    std::fs::remove_file(relay.on_volume("published.json")).unwrap();
    (relay.base, relay.server) = boot(relay.dir.path(), &relay.issuer, &relay.endpoint).await;
    *relay.fake.unreadable.lock().unwrap() = Some("published.json");
    assert_eq!(relay.as_owner(Method::DELETE, "/api/docs/plan", None).await.0, StatusCode::SERVICE_UNAVAILABLE);
    *relay.fake.unreadable.lock().unwrap() = None;
    assert_eq!(relay.as_owner(Method::DELETE, "/api/docs/plan", None).await.0, StatusCode::OK);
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
        assert!(relay.opens("plan").await, "restarted {restarted}");
        for path in ["/api/collections", "/api/v1/style-profiles", "/api/docs/plan/publish"] {
            assert_eq!(relay.as_owner(Method::GET, path, None).await.0, StatusCode::OK, "{path}, restarted {restarted}");
        }
        assert_eq!(relay.as_owner(Method::DELETE, &format!("/api/docs/{new}"), None).await.0, StatusCode::OK);
    }
    let reads = relay.fake.reads.lock().unwrap().clone();
    assert!(!reads.iter().any(|key| key.contains("made-while-down")), "a new document isn't looked for in storage: {reads:?}");
}

/// Nor a workspace without documents: one nothing was made in yet, or whose
/// documents were all deleted. Its own list of those isn't replaced by an older
/// one from storage either.
#[tokio::test]
async fn a_machine_with_an_empty_workspace_carries_on_too() {
    let (fake, endpoint) = FakeS3::serve().await;
    let (issuer, dir) = (OidcTestIssuer::new().await, tempfile::tempdir().expect("tempdir"));
    let (base, server) = boot(dir.path(), &issuer, &endpoint).await;
    let mut relay = Relay { issuer, fake, endpoint, dir, base, server };
    assert!(relay.listed().await.is_empty(), "a new workspace");
    relay.fake.down.store(true, Ordering::SeqCst);
    relay.restart().await;
    assert!(relay.listed().await.is_empty());
    assert_eq!(relay.as_owner(Method::PUT, "/api/docs/first", Some(body("first", "new"))).await.0, StatusCode::OK);

    let mut relay = Relay::running().await;
    assert_eq!(relay.as_owner(Method::DELETE, "/api/docs/budget", None).await.0, StatusCode::OK);
    relay.fake.wait_for("the first tombstone", |s| s.json("deleted-ids.json").is_some()).await;
    relay.fake.down.store(true, Ordering::SeqCst);
    for id in ["notes", "plan"] {
        assert_eq!(relay.as_owner(Method::DELETE, &format!("/api/docs/{id}"), None).await.0, StatusCode::OK);
    }
    relay.restart().await;
    assert!(relay.listed().await.is_empty(), "with storage down");
    relay.restart().await;
    relay.fake.down.store(false, Ordering::SeqCst);
    assert_eq!(relay.as_owner(Method::GET, "/api/docs/plan", None).await.0, StatusCode::GONE, "still deleted");
}
