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
//!
//! A closed workspace is the one a machine starting cold must not restore. The
//! tests of closing a workspace, at the end, use the same fake storage.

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
    encode_message, WorkspaceId, MESSAGE_AUTH, MESSAGE_AUTH_RESPONSE, MESSAGE_ERROR, MESSAGE_HEARTBEAT, MESSAGE_JOIN_DOC,
    MESSAGE_SYNC, PROTOCOL_VERSION,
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
    /// Every write asked for (PUT or DELETE), by key, in the order asked.
    writes: Arc<Mutex<Vec<String>>>,
    /// The next PUT of a key ending so is taken in once released.
    held_write: Arc<Mutex<Option<(String, Arc<tokio::sync::Notify>)>>>,
    /// The SHA-256 each object's bytes were checked against when stored, as
    /// the PUT sent it (`x-amz-checksum-sha256`).
    checksums: Arc<Mutex<BTreeMap<String, String>>>,
    /// Each object's user metadata (`x-amz-meta-*`).
    metadata: Arc<Mutex<BTreeMap<String, Vec<(String, String)>>>>,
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
            headers: axum::http::HeaderMap,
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
            if method == Method::PUT || method == Method::DELETE {
                s.writes.lock().unwrap().push(path.clone());
                let hold = {
                    let mut held = s.held_write.lock().unwrap();
                    if held.as_ref().is_some_and(|(end, _)| method == Method::PUT && path.ends_with(end.as_str())) {
                        held.take()
                    } else {
                        None
                    }
                };
                if let Some((_, release)) = hold {
                    release.notified().await;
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
                    // Storage checks a SHA-256 the PUT sends, and keeps it
                    // with the object, beside its user metadata.
                    let checksum = headers.get("x-amz-checksum-sha256").and_then(|v| v.to_str().ok()).map(str::to_string);
                    if checksum.as_ref().is_some_and(|sent| *sent != base64_sha256(&body)) {
                        return (Ax::BAD_REQUEST, "<Error><Code>BadDigest</Code></Error>").into_response();
                    }
                    let metadata = headers
                        .iter()
                        .filter(|(name, _)| name.as_str().starts_with("x-amz-meta-"))
                        .filter_map(|(name, value)| Some((name.as_str().to_string(), value.to_str().ok()?.to_string())))
                        .collect();
                    s.upload_with(path, body.to_vec(), checksum, metadata);
                    Ax::OK.into_response()
                }
                Method::DELETE => {
                    s.objects.lock().unwrap().remove(&path);
                    s.checksums.lock().unwrap().remove(&path);
                    s.metadata.lock().unwrap().remove(&path);
                    Ax::NO_CONTENT.into_response()
                }
                _ => {
                    let Some(bytes) = s.objects.lock().unwrap().get(&path).cloned() else {
                        return Ax::NOT_FOUND.into_response();
                    };
                    let mut answer = (Ax::OK, bytes).into_response();
                    let checksum_mode = headers.get("x-amz-checksum-mode").is_some_and(|v| v.as_bytes().eq_ignore_ascii_case(b"ENABLED"));
                    if let Some(checksum) = s.checksums.lock().unwrap().get(&path).filter(|_| checksum_mode) {
                        answer.headers_mut().insert("x-amz-checksum-sha256", checksum.parse().expect("a header value"));
                    }
                    for (name, value) in s.metadata.lock().unwrap().get(&path).into_iter().flatten() {
                        let name = axum::http::HeaderName::from_bytes(name.as_bytes()).expect("a header name");
                        answer.headers_mut().insert(name, value.parse().expect("a header value"));
                    }
                    answer
                }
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
        self.upload_with(path, bytes, None, Vec::new());
    }

    /// Store `bytes` at `path`, checked against `checksum` if one was sent,
    /// with `metadata`. A PUT replaces both.
    fn upload_with(&self, path: String, bytes: Vec<u8>, checksum: Option<String>, metadata: Vec<(String, String)>) {
        let now = self.clock.fetch_add(1, Ordering::SeqCst) + 1;
        self.uploaded.lock().unwrap().insert(path.clone(), now);
        match checksum {
            Some(checksum) => self.checksums.lock().unwrap().insert(path.clone(), checksum),
            None => self.checksums.lock().unwrap().remove(&path),
        };
        self.metadata.lock().unwrap().insert(path.clone(), metadata);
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

    /// Hold the next PUT of a key ending so, until the handle is notified.
    fn hold_write(&self, end: String) -> Arc<tokio::sync::Notify> {
        let release = Arc::new(tokio::sync::Notify::new());
        *self.held_write.lock().unwrap() = Some((end, release.clone()));
        release
    }

    /// Wait until a held write has been asked for.
    async fn asked_write(&self) {
        while self.held_write.lock().unwrap().is_some() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }

    /// The record of `ws`'s closure, as stored.
    fn closure(&self, ws: &str) -> Option<Vec<u8>> {
        self.objects.lock().unwrap().get(&format!("{BUCKET}/closed/{ws}.json")).cloned()
    }

    /// How many writes storage has been asked for so far.
    fn writes_so_far(&self) -> usize {
        self.writes.lock().unwrap().len()
    }

    /// The writes to `ws`'s documents and files asked for after the first
    /// `since`.
    fn writes_to(&self, ws: &str, since: usize) -> Vec<String> {
        let (docs, files) = (format!("{BUCKET}/docs/{ws}/"), format!("{BUCKET}/ws/{ws}/"));
        self.writes.lock().unwrap()[since..].iter().filter(|key| key.starts_with(&docs) || key.starts_with(&files)).cloned().collect()
    }

    /// The reads of `ws`'s documents and files asked for after the first
    /// `since`.
    fn reads_of_workspace(&self, ws: &str, since: usize) -> Vec<String> {
        let (docs, files) = (format!("{BUCKET}/docs/{ws}/"), format!("{BUCKET}/ws/{ws}/"));
        self.reads.lock().unwrap()[since..].iter().filter(|key| key.starts_with(&docs) || key.starts_with(&files)).cloned().collect()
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
    /// Whether the relay binds upload links to their file.
    bind: bool,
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
        let relay = Self { issuer, fake, endpoint, dir, base, server, bind: false };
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
        (self.base, self.server) = boot_as(self.dir.path(), &self.issuer, &self.endpoint, None, self.bind).await;
    }

    /// Stop the relay and start it again on the same volume.
    async fn restart(&mut self) {
        self.server.stop().await.expect("stop");
        (self.base, self.server) = boot_as(self.dir.path(), &self.issuer, &self.endpoint, None, self.bind).await;
    }

    /// [`Self::restart`], closing workspaces with a wait of `close_wait` for
    /// the writes under way.
    async fn restart_waiting(&mut self, close_wait: Duration) {
        self.server.stop().await.expect("stop");
        (self.base, self.server) = boot_with(self.dir.path(), &self.issuer, &self.endpoint, Some(close_wait)).await;
    }

    /// Where the relay keeps one of the workspace's files on its volume.
    fn on_volume(&self, name: &str) -> std::path::PathBuf {
        self.dir.path().join(format!("relay_documents/workspaces/{WS}/{name}"))
    }

    /// [`Self::send_file`] as `sub`, a member.
    async fn send_file_as(&self, sub: &str, bytes: &[u8]) -> (StatusCode, String) {
        let hash = BlobStore::compute_hash(bytes);
        let sent = reqwest::Client::new()
            .post(format!("{}/api/blobs/{hash}", self.base))
            .bearer_auth(self.issuer.mint(sub, WS, WorkspaceRole::Member))
            .header("content-type", "image/png")
            .body(bytes.to_vec())
            .send()
            .await
            .expect("send a file");
        (sent.status(), hash)
    }

    /// Send a file straight to storage, as the editor does: `asker` asks for
    /// an upload URL and puts the bytes there, then `finalizer` finalizes the
    /// upload. Returns the file's hash.
    async fn upload_directly(&self, asker: &str, finalizer: &str, bytes: &[u8]) -> String {
        let hash = BlobStore::compute_hash(bytes);
        let minted = self.ask_for_upload_url(asker, &hash, bytes.len()).await;
        let mut put = reqwest::Client::new().put(minted["url"].as_str().expect("an upload URL"));
        for (name, value) in minted["headers"].as_object().into_iter().flatten() {
            put = put.header(name.as_str(), value.as_str().unwrap_or_default());
        }
        let put = put.body(bytes.to_vec()).send().await.expect("put the bytes");
        assert!(put.status().is_success(), "put: {}", put.status());
        self.finalize(finalizer, &hash).await;
        hash
    }

    /// As `sub`, a member, ask for an upload URL for `hash`, and send nothing.
    async fn ask_for_upload_url(&self, sub: &str, hash: &str, size: usize) -> Value {
        let minted: Value = reqwest::Client::new()
            .post(format!("{}/api/v1/blobs/{hash}/upload-url", self.base))
            .bearer_auth(self.issuer.mint(sub, WS, WorkspaceRole::Member))
            .json(&json!({ "size": size, "mimeType": "image/png" }))
            .send()
            .await
            .expect("ask for an upload URL")
            .json()
            .await
            .expect("an upload URL");
        assert!(minted["url"].is_string(), "no upload URL: {minted}");
        minted
    }

    /// What `download-url` answers `sub`, a member, for `hash`.
    async fn download_url_status(&self, sub: &str, hash: &str) -> StatusCode {
        reqwest::Client::new()
            .post(format!("{}/api/v1/blobs/{hash}/download-url", self.base))
            .bearer_auth(self.issuer.mint(sub, WS, WorkspaceRole::Member))
            .send()
            .await
            .expect("download-url")
            .status()
    }

    async fn finalize(&self, sub: &str, hash: &str) {
        let done = reqwest::Client::new()
            .post(format!("{}/api/v1/blobs/{hash}/finalize", self.base))
            .bearer_auth(self.issuer.mint(sub, WS, WorkspaceRole::Member))
            .json(&json!({ "mimeType": "image/png" }))
            .send()
            .await
            .expect("finalize");
        assert!(done.status().is_success(), "finalize: {}", done.status());
    }

    /// As `sub`, a member, create a document and add a prose page showing the
    /// image `hash`, as an import does once its files are sent.
    async fn names_in_a_new_document(&self, sub: &str, hash: &str) -> Result<(), String> {
        let token = self.issuer.mint(sub, WS, WorkspaceRole::Member);
        let call = |name: &str, args: Value| {
            json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": { "name": name, "arguments": args } })
        };
        let created = call("docushark_create_document", json!({ "name": "Imported" }));
        let (status, created) = self.request(token.clone(), Method::POST, "/mcp", Some(created)).await;
        assert_eq!(status, StatusCode::OK, "{created}");
        let doc = created["result"]["structuredContent"]["id"].as_str().unwrap_or_else(|| panic!("{created}")).to_string();
        let page = call("docushark_add_prose_page", json!({ "docId": doc, "content": format!("![photo](blob://{hash})") }));
        let (status, added) = self.request(token, Method::POST, "/mcp", Some(page)).await;
        assert_eq!(status, StatusCode::OK, "{added}");
        match added["result"]["isError"].as_bool() {
            Some(false) => Ok(()),
            _ => Err(added["result"]["content"][0]["text"].as_str().unwrap_or_default().to_string()),
        }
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
    boot_with(dir, issuer, endpoint, None).await
}

/// [`boot`], with how long closing a workspace waits for the writes under way.
async fn boot_with(dir: &Path, issuer: &OidcTestIssuer, endpoint: &str, close_wait: Option<Duration>) -> (String, Arc<WebSocketServer>) {
    boot_as(dir, issuer, endpoint, close_wait, false).await
}

/// [`boot_with`], binding upload links to their file or not.
async fn boot_as(
    dir: &Path,
    issuer: &OidcTestIssuer,
    endpoint: &str,
    close_wait: Option<Duration>,
    bind_uploads: bool,
) -> (String, Arc<WebSocketServer>) {
    let server = Arc::new(WebSocketServer::new());
    if let Some(wait) = close_wait {
        server.set_close_wait(wait).await;
    }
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
                bind_uploads,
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
        let relay = Relay { issuer, fake, endpoint, dir, base, server, bind: false };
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
    let mut relay = Relay { issuer, fake, endpoint, dir, base, server, bind: false };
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

// ─────────────────────────── closing a workspace ────────────────────────────
//
// The control plane closes a workspace for good. The record of it goes to the
// volume and to storage first; then every way in refuses the workspace, its
// connected tabs are told and let go, and nothing more of it reaches storage.
// A machine starting cold reads the record before it would restore the
// workspace.

/// A workspace on the same relay that closing `WS` leaves alone.
const OTHER: &str = "ws_still_open";

/// The close code and reason a tab of a closed workspace is told.
const CLOSED: (u16, &str) = (4410, "workspace closed");

impl Relay {
    /// Close `ws` as the control plane does, carrying `bearer`.
    async fn close_with(&self, bearer: Option<&str>, ws: &str) -> (StatusCode, Value) {
        let mut request = reqwest::Client::new().post(format!("{}/api/v1/internal/workspace/{ws}/close", self.base));
        if let Some(bearer) = bearer {
            request = request.bearer_auth(bearer);
        }
        let response = request.send().await.expect("close");
        (response.status(), response.json().await.unwrap_or_default())
    }

    /// Close the workspace.
    async fn close(&self) -> (StatusCode, Value) {
        self.close_with(Some(CONTROL_PLANE), WS).await
    }

    /// Where the relay keeps the record of `ws`'s closure on its volume.
    fn closure_on_volume(&self, ws: &str) -> std::path::PathBuf {
        self.dir.path().join(format!("relay_documents/closed/{ws}.json"))
    }

    /// A token of `ws`'s owner: Alice's workspace, or Carol's other one.
    fn owner_of(&self, ws: &str) -> String {
        let owner = if ws == WS { "alice" } else { "carol" };
        self.issuer.mint(owner, ws, WorkspaceRole::Owner)
    }

    /// As the owner of `ws`.
    async fn in_workspace(&self, ws: &str, method: Method, path: &str, body: Option<Value>) -> (StatusCode, Value) {
        self.request(self.owner_of(ws), method, path, body).await
    }

    /// Send a file through the relay as the owner of `ws`; returns its hash.
    async fn send_file_in(&self, ws: &str, bytes: &[u8]) -> (StatusCode, String) {
        let hash = BlobStore::compute_hash(bytes);
        let sent = reqwest::Client::new()
            .post(format!("{}/api/blobs/{hash}", self.base))
            .bearer_auth(self.owner_of(ws))
            .header("content-type", "image/png")
            .body(bytes.to_vec())
            .send()
            .await
            .expect("send a file");
        (sent.status(), hash)
    }

    /// Wait until the other workspace's file bookkeeping in storage has `hash`.
    async fn their_bookkeeping_has(&self, hash: &str) {
        let key = format!("{BUCKET}/docs/{OTHER}/blob_ledger.json");
        self.fake
            .wait_for("their file in their bookkeeping", |s| {
                s.objects.lock().unwrap().get(&key).is_some_and(|b| String::from_utf8_lossy(b).contains(hash))
            })
            .await;
    }

    /// Call an MCP tool as the owner of `ws`; returns its text.
    async fn tool_in(&self, ws: &str, name: &str, args: Value) -> String {
        let call = json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": { "name": name, "arguments": args } });
        let (status, reply) = self.in_workspace(ws, Method::POST, "/mcp", Some(call)).await;
        assert_eq!(status, StatusCode::OK, "{reply}");
        reply["result"]["content"][0]["text"].as_str().map(str::to_string).unwrap_or_else(|| reply.to_string())
    }

    /// Connect a tab and sign in to `ws` as its owner; returns the tab and the
    /// relay's answer.
    async fn sign_in(&self, ws: &str) -> (Socket, Value) {
        let url = format!("{}/ws?protocolVersion={PROTOCOL_VERSION}", self.base.replacen("http", "ws", 1));
        let (mut tab, _) = tokio_tungstenite::connect_async(url).await.expect("ws connect");
        tab.send(WsMessage::Binary(encode_message(MESSAGE_AUTH, &self.owner_of(ws)).unwrap())).await.unwrap();
        loop {
            let frame = tokio::time::timeout(Duration::from_secs(30), tab.next()).await.expect("an answer in time");
            if let WsMessage::Binary(bytes) = frame.expect("open").expect("frame") {
                if bytes[0] == MESSAGE_AUTH_RESPONSE {
                    return (tab, serde_json::from_slice(&bytes[1..]).expect("an answer"));
                }
            }
        }
    }
}

/// A REST answer refusing a closed workspace: 410, with a code that tells it
/// from a deleted document's.
fn refused_as_closed(answer: &(StatusCode, Value)) -> bool {
    answer.0 == StatusCode::GONE && answer.1["errorCode"] == "WORKSPACE_CLOSED"
}

/// Read until the relay closes the tab's connection; returns the close code
/// and reason it sent.
async fn closed_with(tab: &mut Socket) -> (u16, String) {
    let until = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        match tokio::time::timeout_at(until, tab.next()).await.expect("closed in time") {
            Some(Ok(WsMessage::Close(Some(frame)))) => return (u16::from(frame.code), frame.reason.into_owned()),
            Some(Ok(WsMessage::Close(None))) => panic!("closed without a code"),
            Some(Ok(_)) => continue,
            Some(Err(e)) => panic!("the connection failed instead: {e}"),
            None => panic!("the connection ended without a close frame"),
        }
    }
}

/// Whether the tab's connection has ended.
async fn ended(tab: &mut Socket) -> bool {
    matches!(tokio::time::timeout(Duration::from_secs(5), tab.next()).await, Ok(None | Some(Err(_))))
}

/// A heartbeat there and back: what the tab sent before it has been handled,
/// and the connection is open.
async fn round_trip(tab: &mut Socket) {
    tab.send(WsMessage::Binary(vec![MESSAGE_HEARTBEAT])).await.expect("open");
    let until = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        match tokio::time::timeout_at(until, tab.next()).await.expect("an echo in time") {
            Some(Ok(WsMessage::Binary(bytes))) if bytes == [MESSAGE_HEARTBEAT] => return,
            Some(Ok(WsMessage::Close(frame))) => panic!("closed: {frame:?}"),
            Some(Ok(_)) => continue,
            other => panic!("the connection ended: {other:?}"),
        }
    }
}

/// A tab's edit: a shape added to page `p1`, as a SYNC frame.
fn an_edit(id: &str) -> Vec<u8> {
    use yrs::sync::SyncMessage;
    use yrs::updates::encoder::Encode;
    use yrs::{Any, Doc, Map, ReadTxn, StateVector, Transact};
    let doc = Doc::new();
    let shapes = doc.get_or_insert_map("shapes:p1");
    let shape = Any::Map(Arc::new(HashMap::from([
        ("id".to_string(), Any::String(id.into())),
        ("type".to_string(), Any::String("rectangle".into())),
        ("x".to_string(), Any::Number(5.0)),
        ("y".to_string(), Any::Number(6.0)),
    ])));
    {
        let mut txn = doc.transact_mut();
        shapes.insert(&mut txn, id, shape);
    }
    let update = doc.transact().encode_state_as_update_v1(&StateVector::default());
    let mut frame = vec![MESSAGE_SYNC];
    frame.extend(SyncMessage::Update(update).encode_v1());
    frame
}

/// Whether a stored or saved body of a document has the shape.
fn has_shape(body: &[u8], id: &str) -> bool {
    serde_json::from_slice::<Value>(body).is_ok_and(|doc| doc["pages"]["p1"]["shapes"].get(id).is_some())
}

/// Only the control plane closes a workspace: without its bearer, or with
/// another, the request is refused and changes nothing.
#[tokio::test]
async fn closing_takes_the_control_planes_bearer() {
    let relay = Relay::running().await;
    for bearer in [None, Some(""), Some("not-the-bearer")] {
        assert_eq!(relay.close_with(bearer, WS).await.0, StatusCode::UNAUTHORIZED, "{bearer:?}");
    }
    assert!(!relay.closure_on_volume(WS).exists(), "no record on the volume");
    assert!(relay.fake.closure(WS).is_none(), "no record in storage");
    assert_eq!(relay.listed().await, DOCS, "still served");
    assert!(relay.opens("plan").await, "still open to a tab");
}

/// The closure is recorded on the machine's volume and in storage, outside
/// the workspace's own folders, before the answer.
#[tokio::test]
async fn a_closure_is_recorded_on_the_volume_and_in_storage() {
    let relay = Relay::running().await;
    let (status, answer) = relay.close().await;
    assert_eq!((status, &answer["closed"]), (StatusCode::OK, &json!(true)), "{answer}");
    let kept = std::fs::read(relay.closure_on_volume(WS)).expect("the record on the volume");
    let record: Value = serde_json::from_slice(&kept).expect("a record");
    assert_eq!(record["workspace"], json!(WS));
    assert!(record["closedAt"].as_u64().is_some_and(|at| at > 0), "{record}");
    assert_eq!(answer["closed_at"], record["closedAt"]);
    assert_eq!(relay.fake.closure(WS).as_deref(), Some(&kept[..]), "the same record in storage");
}

/// Every way in refuses a closed workspace, with an answer that says so for
/// good: its documents, its files, the control plane's other hooks, a tab
/// signing in and an agent. None of it writes to storage.
#[tokio::test]
async fn every_way_in_refuses_a_closed_workspace() {
    let relay = Relay::running().await;
    let (status, photo) = relay.send_file(b"a photo").await;
    assert_eq!(status, StatusCode::OK);
    relay.fake.wait_for("the photo in the ledger", |s| s.granted().contains(&photo)).await;
    tokio::time::sleep(Duration::from_millis(200)).await; // what was sent lands
    let since = relay.fake.writes_so_far();
    assert_eq!(relay.close().await.0, StatusCode::OK);

    let requests = [
        (Method::GET, "/api/docs".to_string(), None),
        (Method::GET, "/api/docs/plan".to_string(), None),
        (Method::PUT, "/api/docs/plan".to_string(), Some(body("plan", "edited"))),
        (Method::PUT, "/api/docs/brand-new".to_string(), Some(body("brand-new", "new"))),
        (Method::DELETE, "/api/docs/plan".to_string(), None),
        (Method::GET, "/api/collections".to_string(), None),
        (Method::GET, "/api/v1/usage".to_string(), None),
        (Method::GET, format!("/api/blobs/{photo}"), None),
        (Method::POST, format!("/api/v1/blobs/{}/upload-url", "d".repeat(64)), Some(json!({ "size": 7 }))),
    ];
    for (method, path, sent) in requests {
        let answer = relay.as_owner(method.clone(), &path, sent).await;
        assert!(refused_as_closed(&answer), "{method} {path}: {answer:?}");
    }
    let asked = reqwest::Client::new().head(format!("{}/api/blobs/{photo}", relay.base)).bearer_auth(relay.owner_of(WS)).send().await.unwrap();
    assert_eq!(asked.status(), StatusCode::GONE, "asking for a file");
    assert_eq!(relay.send_file(b"a chart").await.0, StatusCode::GONE, "sending a file");
    for (hook, sent) in [("purge-member", json!({ "user_id": "bob" })), ("retain-members", json!({ "member_ids": ["alice"] }))] {
        let answer = relay.internal(hook, sent).await;
        assert!(refused_as_closed(&answer), "{hook}: {answer:?}");
    }

    let (mut tab, answer) = relay.sign_in(WS).await;
    assert_eq!((&answer["success"], &answer["error"]), (&json!(false), &json!("ERR_WORKSPACE_CLOSED")), "{answer}");
    assert_eq!(closed_with(&mut tab).await, (CLOSED.0, CLOSED.1.to_string()));
    assert!(ended(&mut tab).await, "let go");

    for (tool, args) in [
        ("docushark_list_documents", json!({})),
        ("docushark_get_document", json!({ "docId": "plan" })),
        ("docushark_create_document", json!({ "name": "From an agent" })),
        ("docushark_get_skills", json!({})),
    ] {
        let reply = relay.tool_in(WS, tool, args).await;
        assert!(reply.starts_with("ERR_WORKSPACE_CLOSED"), "{tool}: {reply}");
    }

    relay.server.stop().await.expect("stop"); // what was queued is done
    assert_eq!(relay.fake.writes_to(WS, since), Vec::<String>::new(), "written after the closure");
    assert_eq!(relay.fake.index(), DOCS, "the stored index as it was");
}

/// A tab connected to the workspace is told, by a close code and reason of
/// its own, and let go. Its edit the relay hadn't saved yet stays unsaved, on
/// the volume and in storage.
#[tokio::test]
async fn a_connected_tab_is_told_and_let_go_and_its_edit_stays_unsaved() {
    let relay = Relay::running().await;
    // The edit is one the relay keeps: made and left, it's saved.
    let mut tab = relay.connect().await;
    join(&mut tab, "notes").await.expect("joined");
    tab.send(WsMessage::Binary(an_edit("s1"))).await.unwrap();
    round_trip(&mut tab).await;
    tab.close(None).await.unwrap();
    relay.fake.wait_for("the edit in storage", |s| s.json("docs/notes.json").is_some_and(|d| d["pages"]["p1"]["shapes"].get("s1").is_some())).await;
    tokio::time::sleep(Duration::from_millis(200)).await; // what was sent lands

    let mut tab = relay.connect().await;
    join(&mut tab, "plan").await.expect("joined");
    tab.send(WsMessage::Binary(an_edit("s1"))).await.unwrap();
    round_trip(&mut tab).await;
    let since = relay.fake.writes_so_far();
    let saved = (std::fs::read(relay.on_volume("docs/plan.json")).unwrap(), std::fs::read(relay.on_volume("docs/plan.ydoc")).ok());
    assert!(!has_shape(&saved.0, "s1"), "not saved yet");

    assert_eq!(relay.close().await.0, StatusCode::OK);
    assert_eq!(closed_with(&mut tab).await, (CLOSED.0, CLOSED.1.to_string()));
    assert!(ended(&mut tab).await, "let go");
    relay.server.stop().await.expect("stop"); // and with it the last saves
    let after = (std::fs::read(relay.on_volume("docs/plan.json")).unwrap(), std::fs::read(relay.on_volume("docs/plan.ydoc")).ok());
    assert_eq!(after, saved, "nothing saved on the volume");
    assert!(relay.fake.json("docs/plan.json").is_some_and(|d| d["pages"]["p1"]["shapes"].get("s1").is_none()), "nor in storage");
    assert_eq!(relay.fake.writes_to(WS, since), Vec::<String>::new(), "written after the closure");
}

/// The workspace is closed from the closure's first step: a tab that asks for
/// a document while the record is still being written is given nothing, and
/// is told and let go once it is written.
#[tokio::test]
async fn a_join_while_the_closure_is_recorded_is_not_answered() {
    let relay = Relay::running().await;
    let (mut tab, answer) = relay.sign_in(WS).await;
    assert_eq!(answer["success"], json!(true), "{answer}");
    // Storage takes its time over the record of the closure.
    let release = relay.fake.hold_write(format!("closed/{WS}.json"));
    let joining = async {
        relay.fake.asked_write().await;
        let join = encode_message(MESSAGE_JOIN_DOC, &json!({ "docId": "plan" })).unwrap();
        tab.send(WsMessage::Binary(join)).await.unwrap();
        let answered = tokio::time::timeout(Duration::from_millis(500), tab.next()).await;
        release.notify_one();
        answered
    };
    let ((status, _), answered) = tokio::join!(relay.close(), joining);
    assert_eq!(status, StatusCode::OK);
    assert!(answered.is_err(), "the join was answered: {answered:?}");
    assert_eq!(closed_with(&mut tab).await, (CLOSED.0, CLOSED.1.to_string()));
}

/// Work queued for storage before the closure is dropped, not uploaded:
/// nothing of the workspace reaches storage after it, also when the relay
/// stops and flushes. Another workspace's work goes on.
#[tokio::test]
async fn work_queued_before_a_closure_is_dropped() {
    let relay = Relay::running().await;
    tokio::time::sleep(Duration::from_millis(200)).await; // what was sent lands
    // Storage takes its time over the other workspace's document, and this
    // workspace's saves queue up behind it.
    let release = relay.fake.hold_write(format!("{OTHER}/docs/elsewhere.json"));
    let elsewhere = relay.in_workspace(OTHER, Method::PUT, "/api/docs/elsewhere", Some(body("elsewhere", "theirs"))).await;
    assert_eq!(elsewhere.0, StatusCode::OK);
    relay.fake.asked_write().await;
    let since = relay.fake.writes_so_far();
    for id in DOCS {
        let saved = relay.as_owner(Method::PUT, &format!("/api/docs/{id}"), Some(body(id, "queued"))).await;
        assert_eq!(saved.0, StatusCode::OK, "{id}");
    }

    assert_eq!(relay.close().await.0, StatusCode::OK);
    release.notify_one();
    relay.server.stop().await.expect("stop"); // drains the queue
    assert_eq!(relay.fake.writes_to(WS, since), Vec::<String>::new(), "written after the closure");
    for id in DOCS {
        assert_eq!(relay.fake.json(&format!("docs/{id}.json")).map(|d| d["name"].clone()), Some(json!("original")), "{id}");
    }
    let theirs = relay.fake.objects.lock().unwrap().get(&format!("{BUCKET}/docs/{OTHER}/docs/elsewhere.json")).cloned();
    assert!(theirs.is_some(), "the other workspace's document is stored");
}

/// So is file bookkeeping queued before the closure: storage is asked nothing
/// more of the workspace, whichever queue the work waits in.
#[tokio::test]
async fn file_bookkeeping_queued_before_a_closure_is_dropped() {
    let relay = Relay::running().await;
    tokio::time::sleep(Duration::from_millis(200)).await; // what was sent lands
    // Storage takes its time over the other workspace's bookkeeping, and this
    // workspace's queues up behind it.
    let release = relay.fake.hold_write(format!("{OTHER}/blob_ledger.json"));
    assert_eq!(relay.send_file_in(OTHER, b"their photo").await.0, StatusCode::OK);
    relay.fake.asked_write().await;
    assert_eq!(relay.send_file_in(WS, b"a photo").await.0, StatusCode::OK);
    let since = relay.fake.writes_so_far();

    assert_eq!(relay.close().await.0, StatusCode::OK);
    release.notify_one();
    // Bookkeeping is written in turn, a batch at a time: once the other
    // workspace's is written twice more, this workspace's has been dealt with.
    for next in [b"their chart".as_slice(), b"their map"] {
        let (status, hash) = relay.send_file_in(OTHER, next).await;
        assert_eq!(status, StatusCode::OK);
        relay.their_bookkeeping_has(&hash).await;
    }
    assert_eq!(relay.fake.writes_to(WS, since), Vec::<String>::new(), "written after the closure");
}

/// The machine the workspace was on uploads nothing of it when it restarts,
/// and a machine starting cold, with an empty volume over the same storage,
/// reads the closures in storage when it starts: it restores nothing, serves
/// nothing and uploads nothing, and doesn't need the record on its volume. The
/// first to ask, either time, is a tab signing in.
#[tokio::test]
async fn a_restarted_or_cold_machine_refuses_a_closed_workspace() {
    let mut relay = Relay::running().await;
    tokio::time::sleep(Duration::from_millis(200)).await; // what was sent lands
    assert_eq!(relay.close().await.0, StatusCode::OK);
    let since = relay.fake.writes_so_far();
    for cold in [false, true] {
        if cold {
            relay.replace().await;
        } else {
            relay.restart().await;
        }
        let reads = relay.fake.reads.lock().unwrap().len();
        let (mut tab, answer) = relay.sign_in(WS).await;
        assert_eq!(answer["error"], json!("ERR_WORKSPACE_CLOSED"), "cold {cold}: {answer}");
        assert_eq!(closed_with(&mut tab).await, (CLOSED.0, CLOSED.1.to_string()), "cold {cold}");
        for (method, path, sent) in [
            (Method::GET, "/api/docs", None),
            (Method::PUT, "/api/docs/plan", Some(body("plan", "edited"))),
            (Method::GET, "/api/docs/plan", None),
        ] {
            let answer = relay.as_owner(method.clone(), path, sent).await;
            assert!(refused_as_closed(&answer), "cold {cold}: {method} {path}: {answer:?}");
        }
        assert_eq!(relay.send_file(b"a photo").await.0, StatusCode::GONE, "cold {cold}");
        let reply = relay.tool_in(WS, "docushark_list_documents", json!({})).await;
        assert!(reply.starts_with("ERR_WORKSPACE_CLOSED"), "cold {cold}: {reply}");
        assert_eq!(relay.closure_on_volume(WS).exists(), !cold, "cold {cold}: the record on the volume");
        if cold {
            assert!(!relay.on_volume("index.json").exists(), "nothing restored");
            assert_eq!(relay.fake.reads_of_workspace(WS, reads), Vec::<String>::new(), "nothing of it read");
        }
    }
    relay.server.stop().await.expect("stop");
    assert_eq!(relay.fake.writes_to(WS, since), Vec::<String>::new(), "uploaded after the closure");
}

/// A closure recorded in storage by another machine since this one started,
/// of a workspace this one doesn't hold, holds here too: an agent asking first
/// is refused, even by the tools that read nothing of the workspace, as the
/// record is read from storage, and kept. Another workspace's agent is
/// answered.
#[tokio::test]
async fn an_agent_first_to_ask_after_a_closure_elsewhere_is_refused() {
    let relay = Relay::just_replaced().await;
    let elsewhere = json!({ "workspace": WS, "closedAt": 1 });
    relay.fake.upload(format!("{BUCKET}/closed/{WS}.json"), serde_json::to_vec(&elsewhere).unwrap());
    let reply = relay.tool_in(WS, "docushark_get_skills", json!({})).await;
    assert!(reply.starts_with("ERR_WORKSPACE_CLOSED"), "{reply}");
    assert!(relay.closure_on_volume(WS).exists(), "the record kept on the volume");
    let reply = relay.tool_in(WS, "docushark_list_documents", json!({})).await;
    assert!(reply.starts_with("ERR_WORKSPACE_CLOSED"), "{reply}");
    let reply = relay.tool_in(OTHER, "docushark_get_skills", json!({})).await;
    assert!(!reply.starts_with("ERR_"), "another workspace's agent: {reply}");
    assert!(!relay.closure_on_volume(OTHER).exists());
}

/// A closure storage doesn't take is answered with a 503, to be tried again,
/// and holds on the machine meanwhile: the workspace is refused, and nothing of
/// it is read from storage or restored. Closing again records it in storage,
/// with the first closure's time.
#[tokio::test]
async fn a_closure_storage_did_not_take_holds_until_closing_again_records_it() {
    const HALF: &str = "ws_half_closed";
    let relay = Relay::running().await;
    *relay.fake.failing.lock().unwrap() = Some(("closed/ws_half_closed.json", usize::MAX));
    assert_eq!(relay.close_with(Some(CONTROL_PLANE), HALF).await.0, StatusCode::SERVICE_UNAVAILABLE);
    assert!(relay.fake.closure(HALF).is_none(), "not in storage");
    let kept: Value = serde_json::from_slice(&std::fs::read(relay.closure_on_volume(HALF)).expect("on the volume")).unwrap();
    *relay.fake.failing.lock().unwrap() = None;

    let reads = relay.fake.reads.lock().unwrap().len();
    let answer = relay.in_workspace(HALF, Method::GET, "/api/docs", None).await;
    assert!(refused_as_closed(&answer), "{answer:?}");
    assert_eq!(relay.fake.reads_of_workspace(HALF, reads), Vec::<String>::new(), "nothing of it read");
    assert!(!relay.dir.path().join(format!("relay_documents/workspaces/{HALF}/index.json")).exists(), "nothing restored");

    let (status, answer) = relay.close_with(Some(CONTROL_PLANE), HALF).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    assert_eq!(answer["closed_at"], kept["closedAt"], "the first closure's time");
    let stored: Value = serde_json::from_slice(&relay.fake.closure(HALF).expect("in storage now")).unwrap();
    assert_eq!(stored, kept);
}

/// Closing one workspace leaves the others alone: their documents open, save
/// and reach storage, their tabs stay connected and their agents work.
#[tokio::test]
async fn closing_a_workspace_leaves_the_others_alone() {
    let relay = Relay::running().await;
    let made = relay.in_workspace(OTHER, Method::PUT, "/api/docs/elsewhere", Some(body("elsewhere", "theirs"))).await;
    assert_eq!(made.0, StatusCode::OK);
    let (mut theirs, answer) = relay.sign_in(OTHER).await;
    assert_eq!(answer["success"], json!(true), "{answer}");
    join(&mut theirs, "elsewhere").await.expect("joined");

    assert_eq!(relay.close().await.0, StatusCode::OK);
    tokio::time::sleep(Duration::from_millis(200)).await; // every tab has rechecked
    round_trip(&mut theirs).await;
    let (status, list) = relay.in_workspace(OTHER, Method::GET, "/api/docs", None).await;
    assert_eq!(status, StatusCode::OK);
    assert!(list.to_string().contains("elsewhere"), "{list}");
    let edited = relay.in_workspace(OTHER, Method::PUT, "/api/docs/elsewhere", Some(body("elsewhere", "edited"))).await;
    assert_eq!(edited.0, StatusCode::OK);
    let key = format!("{BUCKET}/docs/{OTHER}/docs/elsewhere.json");
    relay
        .fake
        .wait_for("their edit in storage", |s| {
            s.objects.lock().unwrap().get(&key).is_some_and(|b| serde_json::from_slice::<Value>(b).is_ok_and(|d| d["name"] == "edited"))
        })
        .await;
    let reply = relay.tool_in(OTHER, "docushark_list_documents", json!({})).await;
    assert!(reply.contains("elsewhere"), "{reply}");
    let (_, answer) = relay.sign_in(OTHER).await;
    assert_eq!(answer["success"], json!(true), "a new tab signs in: {answer}");
    round_trip(&mut theirs).await;
    assert!(!relay.closure_on_volume(OTHER).exists() && relay.fake.closure(OTHER).is_none());
}

/// Closing a closed workspace succeeds again and changes nothing: the record
/// keeps the first closure's time, also on a machine starting cold.
#[tokio::test]
async fn closing_again_succeeds_and_keeps_the_first_record() {
    let mut relay = Relay::running().await;
    let (status, first) = relay.close().await;
    assert_eq!(status, StatusCode::OK);
    let kept = std::fs::read(relay.closure_on_volume(WS)).expect("the record");
    for cold in [false, true] {
        if cold {
            relay.replace().await;
        }
        tokio::time::sleep(Duration::from_millis(5)).await; // a later time
        let (status, again) = relay.close().await;
        assert_eq!((status, &again["closed_at"]), (StatusCode::OK, &first["closed_at"]), "cold {cold}: {again}");
        assert_eq!(std::fs::read(relay.closure_on_volume(WS)).ok(), Some(kept.clone()), "cold {cold}");
        assert_eq!(relay.fake.closure(WS), Some(kept.clone()), "cold {cold}");
        assert!(refused_as_closed(&relay.as_owner(Method::GET, "/api/docs", None).await), "cold {cold}");
    }
}

/// A workspace the relay has never seen is closed all the same, so that it
/// can't be made or served later, on this machine or on a cold one.
#[tokio::test]
async fn a_workspace_never_seen_is_closed_for_good() {
    const NEVER: &str = "ws_never_seen";
    let mut relay = Relay::running().await;
    let (status, answer) = relay.close_with(Some(CONTROL_PLANE), NEVER).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    for cold in [false, true] {
        if cold {
            relay.replace().await;
        }
        let token = relay.issuer.mint("dave", NEVER, WorkspaceRole::Owner);
        let made = relay.request(token.clone(), Method::PUT, "/api/docs/first", Some(body("first", "new"))).await;
        assert!(refused_as_closed(&made), "cold {cold}: {made:?}");
        assert!(refused_as_closed(&relay.request(token, Method::GET, "/api/docs", None).await), "cold {cold}");
        let folder = relay.dir.path().join(format!("relay_documents/workspaces/{NEVER}"));
        assert!(!folder.exists(), "cold {cold}: never made");
    }
    let objects = relay.fake.objects.lock().unwrap();
    assert!(objects.keys().all(|key| !key.contains(&format!("/{NEVER}/"))), "nothing of it stored");
}

/// A closure that can't be read isn't taken for an open workspace. A machine
/// without the workspace restores nothing of it while the closed workspaces in
/// storage can't be listed, answering as while storage is down, and refuses it
/// once they can be. A record that makes no sense closes its workspace all the
/// same in storage; on the volume, where it's the only word, it leaves the
/// workspace unknown. Closing again repairs either.
#[tokio::test]
async fn a_closure_that_cannot_be_read_is_not_an_open_workspace() {
    // Storage that can't be listed when a machine without the workspace starts.
    let mut relay = Relay::running().await;
    assert_eq!(relay.close().await.0, StatusCode::OK);
    relay.fake.unlistable.store(true, Ordering::SeqCst);
    relay.replace().await;
    assert_eq!(relay.as_owner(Method::GET, "/api/docs", None).await.0, StatusCode::SERVICE_UNAVAILABLE);
    let reply = relay.tool_in(WS, "docushark_list_documents", json!({})).await;
    assert!(reply.starts_with("ERR_STORAGE_UNAVAILABLE"), "{reply}");
    assert!(!relay.on_volume("index.json").exists(), "nothing restored");
    relay.fake.unlistable.store(false, Ordering::SeqCst);
    assert!(refused_as_closed(&relay.as_owner(Method::GET, "/api/docs", None).await), "once listed");
    let (_, answer) = relay.sign_in(WS).await;
    assert_eq!(answer["error"], json!("ERR_WORKSPACE_CLOSED"), "{answer}");
    assert!(!relay.on_volume("index.json").exists(), "nothing restored");

    // In storage, making no sense, found when the workspace would be restored.
    let mut relay = Relay::running().await;
    relay.replace().await;
    relay.fake.upload(format!("{BUCKET}/closed/{WS}.json"), b"not a closure".to_vec());
    assert!(refused_as_closed(&relay.as_owner(Method::GET, "/api/docs", None).await), "closed all the same");
    assert!(!relay.on_volume("index.json").exists(), "nothing restored");
    assert_eq!(relay.close().await.0, StatusCode::OK, "closing again repairs it");
    assert!(serde_json::from_slice::<Value>(&relay.fake.closure(WS).unwrap()).is_ok(), "repaired in storage");
    assert!(refused_as_closed(&relay.as_owner(Method::GET, "/api/docs", None).await));

    // On the volume, making no sense, and the only record there is.
    let mut relay = Relay::running().await;
    assert_eq!(relay.close().await.0, StatusCode::OK);
    relay.server.stop().await.expect("stop");
    std::fs::write(relay.closure_on_volume(WS), b"not a closure").unwrap();
    relay.fake.objects.lock().unwrap().remove(&format!("{BUCKET}/closed/{WS}.json"));
    let since = relay.fake.writes_so_far();
    (relay.base, relay.server) = boot(relay.dir.path(), &relay.issuer, &relay.endpoint).await;
    assert_eq!(relay.as_owner(Method::GET, "/api/docs", None).await.0, StatusCode::SERVICE_UNAVAILABLE);
    tokio::time::sleep(Duration::from_millis(300)).await; // the start-up uploads
    assert_eq!(relay.fake.writes_to(WS, since), Vec::<String>::new(), "uploaded nothing");
    assert_eq!(relay.close().await.0, StatusCode::OK, "closing again repairs it");
    let repaired = std::fs::read(relay.closure_on_volume(WS)).unwrap();
    assert!(serde_json::from_slice::<Value>(&repaired).is_ok(), "repaired on the volume");
    assert!(refused_as_closed(&relay.as_owner(Method::GET, "/api/docs", None).await));
}

/// Closing waits for the writes to the workspace's objects already under way:
/// it isn't answered while one is, and once it is, storage holds all it will
/// ever hold of the workspace.
#[tokio::test]
async fn closing_waits_for_the_writes_under_way() {
    let relay = Relay::running().await;
    tokio::time::sleep(Duration::from_millis(200)).await; // what was sent lands
    let release = relay.fake.hold_write(format!("{WS}/docs/plan.json"));
    let saved = relay.as_owner(Method::PUT, "/api/docs/plan", Some(body("plan", "saved before the closure"))).await;
    assert_eq!(saved.0, StatusCode::OK);
    relay.fake.asked_write().await; // its upload is under way
    let closing = relay.close();
    tokio::pin!(closing);
    assert!(tokio::time::timeout(Duration::from_millis(400), &mut closing).await.is_err(), "answered while a write was under way");
    release.notify_one();
    assert_eq!(closing.await.0, StatusCode::OK);
    let stored = relay.fake.objects.lock().unwrap().clone();
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(*relay.fake.objects.lock().unwrap() == stored, "storage changed after the answer");
    let name = relay.fake.json("docs/plan.json").map(|d| d["name"].clone());
    assert_eq!(name, Some(json!("saved before the closure")), "the write under way landed first");
}

/// A write under way that storage fails while the workspace closes isn't sent
/// again: the answer waits for it to end, and storage keeps what it had.
#[tokio::test]
async fn a_write_failed_while_closing_is_not_sent_again() {
    let relay = Relay::running().await;
    tokio::time::sleep(Duration::from_millis(200)).await; // what was sent lands
    let release = relay.fake.hold_write(format!("{WS}/docs/plan.json"));
    *relay.fake.failing.lock().unwrap() = Some(("docs/plan.json", 1));
    let saved = relay.as_owner(Method::PUT, "/api/docs/plan", Some(body("plan", "after the closure"))).await;
    assert_eq!(saved.0, StatusCode::OK);
    relay.fake.asked_write().await; // its upload is under way
    let releasing = async {
        tokio::time::sleep(Duration::from_millis(100)).await;
        release.notify_one();
    };
    let ((status, _), ()) = tokio::join!(relay.close(), releasing);
    assert_eq!(status, StatusCode::OK);
    let since = relay.fake.writes_so_far();
    tokio::time::sleep(Duration::from_millis(1500)).await; // longer than a retry's delay
    assert_eq!(relay.fake.writes_to(WS, since), Vec::<String>::new(), "written after the answer");
    assert_eq!(relay.fake.failing.lock().unwrap().map(|(_, left)| left), Some(0), "storage failed the write");
    let name = relay.fake.json("docs/plan.json").map(|d| d["name"].clone());
    assert_eq!(name, Some(json!("original")), "the failed write was sent again");
}

/// A write that outlasts the close's wait has it answered "try again" (503):
/// the workspace is closed meanwhile, and the next close waits again.
#[tokio::test]
async fn a_write_outlasting_the_wait_has_the_close_tried_again() {
    let mut relay = Relay::running().await;
    relay.restart_waiting(Duration::from_millis(300)).await;
    tokio::time::sleep(Duration::from_millis(200)).await; // the start-up uploads land
    let release = relay.fake.hold_write(format!("{WS}/docs/plan.json"));
    assert_eq!(relay.as_owner(Method::PUT, "/api/docs/plan", Some(body("plan", "slow"))).await.0, StatusCode::OK);
    relay.fake.asked_write().await; // its upload is under way
    assert_eq!(relay.close().await.0, StatusCode::SERVICE_UNAVAILABLE);
    assert!(refused_as_closed(&relay.as_owner(Method::GET, "/api/docs", None).await), "closed meanwhile");
    let closing = relay.close();
    tokio::pin!(closing);
    assert!(tokio::time::timeout(Duration::from_millis(150), &mut closing).await.is_err(), "it waits again");
    release.notify_one();
    assert_eq!(closing.await.0, StatusCode::OK);
}

/// A machine that holds the workspace reads the closures in storage when it
/// starts: one whose record its volume lost (a crash before the record's
/// rename reached the disk) still holds, nothing of the workspace is served or
/// uploaded, and the record is kept on the volume again.
#[tokio::test]
async fn a_closure_the_volume_lost_holds_on_the_machine_with_the_workspace() {
    let mut relay = Relay::running().await;
    tokio::time::sleep(Duration::from_millis(200)).await; // what was sent lands
    assert_eq!(relay.close().await.0, StatusCode::OK);
    relay.server.stop().await.expect("stop");
    std::fs::remove_file(relay.closure_on_volume(WS)).unwrap();
    let since = relay.fake.writes_so_far();
    (relay.base, relay.server) = boot(relay.dir.path(), &relay.issuer, &relay.endpoint).await;
    assert!(relay.closure_on_volume(WS).exists(), "kept on the volume again");
    assert!(refused_as_closed(&relay.as_owner(Method::GET, "/api/docs", None).await));
    assert!(refused_as_closed(&relay.as_owner(Method::PUT, "/api/docs/plan", Some(body("plan", "reopened"))).await));
    let (mut tab, answer) = relay.sign_in(WS).await;
    assert_eq!(answer["error"], json!("ERR_WORKSPACE_CLOSED"), "{answer}");
    assert_eq!(closed_with(&mut tab).await, (CLOSED.0, CLOSED.1.to_string()));
    tokio::time::sleep(Duration::from_millis(300)).await; // the start-up uploads
    assert_eq!(relay.fake.writes_to(WS, since), Vec::<String>::new(), "uploaded after the restart");
}

/// An id in another Unicode form is the same workspace (storage names objects
/// in NFC): closing one spelling closes the other, which writes nothing over
/// the closed one's stored objects. Neither spelling is refused before.
#[tokio::test]
async fn closing_one_spelling_of_a_workspace_closes_every_spelling() {
    let relay = Relay::running().await;
    let (composed, decomposed) = ("w\u{e9}", "we\u{301}");
    for ws in [decomposed, composed] {
        let made = relay.in_workspace(ws, Method::PUT, "/api/docs/twin", Some(body("twin", ws))).await;
        assert_eq!(made.0, StatusCode::OK, "{ws:?}");
    }
    tokio::time::sleep(Duration::from_millis(300)).await; // what was sent lands
    assert_eq!(relay.close_with(Some(CONTROL_PLANE), composed).await.0, StatusCode::OK);
    let since = relay.fake.writes_so_far();
    for ws in [composed, decomposed] {
        assert!(refused_as_closed(&relay.in_workspace(ws, Method::GET, "/api/docs", None).await), "{ws:?}");
        let saved = relay.in_workspace(ws, Method::PUT, "/api/docs/twin", Some(body("twin", "after the closure"))).await;
        assert!(refused_as_closed(&saved), "{ws:?}: {saved:?}");
        let (_, answer) = relay.sign_in(ws).await;
        assert_eq!(answer["error"], json!("ERR_WORKSPACE_CLOSED"), "{ws:?}");
    }
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(relay.fake.writes_to(composed, since), Vec::<String>::new(), "the closed objects written through a twin");
}

/// Closing again on a machine without the volume's record, while the stored
/// record can't be read for a moment, has the close tried again rather than a
/// new time put over the first.
#[tokio::test]
async fn closing_again_while_the_record_cannot_be_read_keeps_the_first_time() {
    let mut relay = Relay::running().await;
    let (_, first) = relay.close().await;
    relay.replace().await;
    tokio::time::sleep(Duration::from_millis(5)).await; // a later time
    *relay.fake.unreadable.lock().unwrap() = Some("closed/ws_cold_machine.json");
    assert_eq!(relay.close().await.0, StatusCode::SERVICE_UNAVAILABLE);
    *relay.fake.unreadable.lock().unwrap() = None;
    let (status, again) = relay.close().await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(again["closed_at"], first["closed_at"], "the first closure's time");
    let stored: Value = serde_json::from_slice(&relay.fake.closure(WS).expect("in storage")).unwrap();
    assert_eq!(stored["closedAt"], first["closed_at"]);
}

/// A sign-in on a machine that doesn't hold the workspace waits on storage for
/// the closure record a couple of seconds at most, and its heartbeat with it:
/// then it goes on as while storage can't be read.
#[tokio::test]
async fn a_sign_in_waits_on_storage_for_a_couple_of_seconds_at_most() {
    let relay = Relay::just_replaced().await;
    let release = relay.fake.hold("closed/ws_cold_machine.json");
    let url = format!("{}/ws?protocolVersion={PROTOCOL_VERSION}", relay.base.replacen("http", "ws", 1));
    let (mut tab, _) = tokio_tungstenite::connect_async(url).await.expect("ws connect");
    tab.send(WsMessage::Binary(encode_message(MESSAGE_AUTH, &relay.owner_of(WS)).unwrap())).await.unwrap();
    tab.send(WsMessage::Binary(vec![MESSAGE_HEARTBEAT])).await.unwrap();
    let answered = tokio::time::timeout(Duration::from_secs(4), tab.next()).await;
    release.notify_one();
    let Ok(Some(Ok(WsMessage::Binary(frame)))) = answered else { panic!("nothing back within 4 s: {answered:?}") };
    assert_eq!(frame[0], MESSAGE_AUTH_RESPONSE);
    let answer: Value = serde_json::from_slice(&frame[1..]).unwrap();
    assert_eq!(answer["success"], json!(true), "{answer}");
}

/// Closes of a workspace take turns: two at once, on a machine whose volume
/// has no record, answer the same time, the one stored.
#[tokio::test]
async fn two_closes_at_once_answer_the_same_time() {
    let relay = Relay::just_replaced().await;
    let release = relay.fake.hold("closed/ws_cold_machine.json");
    let second = async {
        relay.fake.asked().await; // the first close is reading the stored record
        let second = relay.close();
        tokio::pin!(second);
        let early = tokio::time::timeout(Duration::from_millis(300), &mut second).await;
        tokio::time::sleep(Duration::from_millis(5)).await; // a later time
        release.notify_one();
        match early {
            Ok(answer) => answer,
            Err(_) => second.await,
        }
    };
    let ((first_status, first), (second_status, second)) = tokio::join!(relay.close(), second);
    assert_eq!((first_status, second_status), (StatusCode::OK, StatusCode::OK));
    assert_eq!(first["closed_at"], second["closed_at"], "one time for both");
    let stored: Value = serde_json::from_slice(&relay.fake.closure(WS).expect("in storage")).unwrap();
    assert_eq!(stored["closedAt"], first["closed_at"], "the one stored");
}

/// A machine restarted while storage is down serves the workspace from its
/// volume (DSK-314), and writes nothing of it to storage until it has read
/// which workspaces are closed there: queued writes wait, also once storage is
/// back, and a request's own write is answered as while storage is down. Once
/// the closures are read, the held writes land.
#[tokio::test]
async fn a_restart_while_storage_is_down_holds_writes_until_the_closures_are_read() {
    let mut relay = Relay::running().await;
    tokio::time::sleep(Duration::from_millis(200)).await; // what was sent lands
    relay.fake.down.store(true, Ordering::SeqCst);
    relay.restart().await;
    let (status, plan) = relay.as_owner(Method::GET, "/api/docs/plan", None).await;
    assert_eq!(status, StatusCode::OK, "served from the volume");
    assert_eq!(plan["name"], json!("original"));
    let saved = relay.as_owner(Method::PUT, "/api/docs/plan", Some(body("plan", "edited while storage is down"))).await;
    assert_eq!(saved.0, StatusCode::OK);
    assert_eq!(relay.as_owner(Method::DELETE, "/api/docs/notes", None).await.0, StatusCode::OK);
    // Storage back, but the closed workspaces there can't be listed yet.
    relay.fake.unlistable.store(true, Ordering::SeqCst);
    relay.fake.down.store(false, Ordering::SeqCst);
    let since = relay.fake.writes_so_far();
    assert_eq!(relay.send_file_in(WS, b"a file").await.0, StatusCode::BAD_GATEWAY, "a request's own write");
    let upload_url = format!("/api/v1/blobs/{}/upload-url", BlobStore::compute_hash(b"a file"));
    let asked = || relay.as_owner(Method::POST, &upload_url, Some(json!({ "size": 6, "mimeType": "image/png" })));
    let minted = asked().await;
    assert_eq!(minted.0, StatusCode::SERVICE_UNAVAILABLE, "nor through an upload URL: {minted:?}");
    tokio::time::sleep(Duration::from_millis(600)).await;
    assert_eq!(relay.fake.writes_to(WS, since), Vec::<String>::new(), "written before the closures were read");
    relay.fake.unlistable.store(false, Ordering::SeqCst);
    let landed = |fake: &FakeS3| {
        fake.json("docs/plan.json").is_some_and(|d| d["name"] == json!("edited while storage is down"))
            && fake.json("docs/notes.json").is_none()
    };
    let mut waited = 0;
    while !landed(&relay.fake) {
        assert!(waited < 600, "the held writes never landed");
        waited += 1;
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    let minted = asked().await;
    assert_eq!(minted.0, StatusCode::OK, "upload URLs once the closures are read: {minted:?}");
}

/// A closure only storage has (the volume's record lost), of a workspace a
/// machine serves from its volume while the closed workspaces can't be listed,
/// is applied once they can be, as a close is: its connections are told and
/// let go, REST answers 410, its record is kept on the volume again, and what
/// was written to the volume meanwhile never reaches storage.
#[tokio::test]
async fn a_closure_listed_late_is_applied_as_a_close_is() {
    let mut relay = Relay::running().await;
    tokio::time::sleep(Duration::from_millis(200)).await; // what was sent lands
    assert_eq!(relay.close().await.0, StatusCode::OK);
    relay.server.stop().await.expect("stop");
    std::fs::remove_file(relay.closure_on_volume(WS)).unwrap();
    relay.fake.unlistable.store(true, Ordering::SeqCst);
    let since = relay.fake.writes_so_far();
    (relay.base, relay.server) = boot(relay.dir.path(), &relay.issuer, &relay.endpoint).await;
    let (mut tab, answer) = relay.sign_in(WS).await;
    assert_eq!(answer["success"], json!(true), "served from the volume meanwhile: {answer}");
    join(&mut tab, "plan").await.expect("let in");
    let saved = relay.as_owner(Method::PUT, "/api/docs/plan", Some(body("plan", "edited after the closure"))).await;
    assert_eq!(saved.0, StatusCode::OK);
    relay.fake.unlistable.store(false, Ordering::SeqCst);
    assert_eq!(closed_with(&mut tab).await, (CLOSED.0, CLOSED.1.to_string()));
    assert!(refused_as_closed(&relay.as_owner(Method::GET, "/api/docs", None).await));
    assert!(relay.closure_on_volume(WS).exists(), "kept on the volume again");
    tokio::time::sleep(Duration::from_millis(500)).await; // anything held would land
    assert_eq!(relay.fake.writes_to(WS, since), Vec::<String>::new(), "written to storage");
    assert_eq!(relay.fake.json("docs/plan.json").map(|d| d["name"].clone()), Some(json!("original")));
}

/// A machine without a workspace restores it from storage only once it has
/// read which workspaces are closed there: until then a restore answers "try
/// again", having read nothing of the workspace, and it goes on as soon as
/// they can be read.
#[tokio::test]
async fn a_cold_restore_waits_for_the_closures_to_be_read() {
    let mut relay = Relay::running().await;
    tokio::time::sleep(Duration::from_millis(200)).await; // what was sent lands
    relay.fake.unlistable.store(true, Ordering::SeqCst);
    relay.replace().await;
    let reads = relay.fake.reads.lock().unwrap().len();
    assert_eq!(relay.as_owner(Method::GET, "/api/docs", None).await.0, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(relay.fake.reads_of_workspace(WS, reads), Vec::<String>::new(), "read before the closures");
    assert!(!relay.on_volume("index.json").exists(), "restored before the closures");
    relay.fake.unlistable.store(false, Ordering::SeqCst);
    assert_eq!(relay.listed().await, DOCS, "restored once they are read");
}

// ─────────────────────── files sent to object storage ───────────────────────

/// Bytes sent through the relay let their sender name the file in a document
/// of their own in a later call, with private documents enforced, also when
/// storage holds the file already. Bytes the store didn't take let no one name
/// it, nor do bytes put on an upload URL, which the relay never sees.
#[tokio::test]
async fn a_file_sent_through_the_relay_may_be_named_by_whoever_sent_it() {
    let relay = Relay::running().await;
    let photo = b"a photo sent through the relay".as_slice();
    let (status, through) = relay.send_file_as("bob", photo).await;
    assert_eq!(status, StatusCode::OK);
    let (status, again) = relay.send_file_as("carol", photo).await;
    assert_eq!((status, &again), (StatusCode::OK, &through), "storage holds it already");

    let lost = b"a photo the store didn't take".as_slice();
    let lost_hash = BlobStore::compute_hash(lost);
    *relay.fake.failing.lock().unwrap() = Some((Box::leak(lost_hash.clone().into_boxed_str()), 100));
    let (status, _) = relay.send_file_as("bob", lost).await;
    assert_eq!(status, StatusCode::BAD_GATEWAY);
    *relay.fake.failing.lock().unwrap() = None;

    let direct = relay.upload_directly("bob", "bob", b"a photo put on an upload URL").await;

    for sub in ["bob", "carol"] {
        assert_eq!(relay.names_in_a_new_document(sub, &through).await, Ok(()), "{sub} sent it");
    }
    for (sub, hash) in [("dave", &through), ("bob", &lost_hash), ("bob", &direct)] {
        let refused = relay.names_in_a_new_document(sub, hash).await;
        assert!(refused.as_ref().is_err_and(|e| e.starts_with("ERR_FILE_NOT_FOUND")), "{sub}, {hash}: {refused:?}");
    }
}

/// A finalize proves nothing about who sent the bytes: an upload URL is tied
/// neither to them nor to whoever asked for it. Bob asks for an upload URL for
/// a file and sends nothing; Alice then stores the file, through the relay or
/// on an upload URL of her own, and Bob finalizes. Bob may still not name the
/// file, so no document of his gives him a download URL for it.
#[tokio::test]
async fn a_finalize_lets_no_one_name_a_file_they_did_not_send() {
    let relay = Relay::running().await;
    let through_the_relay = b"alice's photo, sent through the relay".as_slice();
    let on_her_own_url = b"alice's photo, put on her own upload URL".as_slice();
    let refused = |r: &Result<(), String>| r.as_ref().is_err_and(|e| e.starts_with("ERR_FILE_NOT_FOUND"));
    for bytes in [through_the_relay, on_her_own_url] {
        let hash = BlobStore::compute_hash(bytes);
        relay.ask_for_upload_url("bob", &hash, bytes.len()).await;
        if bytes == through_the_relay {
            assert_eq!(relay.send_file_as("alice", bytes).await.0, StatusCode::OK);
        } else {
            relay.upload_directly("alice", "alice", bytes).await;
        }
        let before = relay.names_in_a_new_document("bob", &hash).await;
        assert!(refused(&before), "{before:?}");
        relay.finalize("bob", &hash).await;

        let named = relay.names_in_a_new_document("bob", &hash).await;
        let download = relay.download_url_status("bob", &hash).await;
        assert!(refused(&named) && download == StatusCode::NOT_FOUND, "bob: {named:?}, then download-url {download}");
        let control = relay.names_in_a_new_document("carol", &hash).await;
        assert!(refused(&control), "{control:?}");
    }
    // Those 404s are refusals: once a document of hers names the file she
    // sent, Alice gets a download URL for it.
    let hash = BlobStore::compute_hash(through_the_relay);
    assert_eq!(relay.names_in_a_new_document("alice", &hash).await, Ok(()));
    assert_eq!(relay.download_url_status("alice", &hash).await, StatusCode::OK);
}

/// An upload the relay refuses records no one as having the file: one over
/// the workspace's storage quota (507), and one put in storage whose record
/// couldn't be written (500).
#[tokio::test]
async fn a_refused_upload_lets_no_one_name_the_file() {
    let relay = Relay::running().await;
    let refused = |r: &Result<(), String>| r.as_ref().is_err_and(|e| e.starts_with("ERR_FILE_NOT_FOUND"));

    let over_quota = b"a photo over the quota".as_slice();
    let hash = BlobStore::compute_hash(over_quota);
    let sent = reqwest::Client::new()
        .post(format!("{}/api/blobs/{hash}", relay.base))
        .bearer_auth(relay.issuer.mint_with_limits("bob", WS, WorkspaceRole::Member, Some(1), None))
        .header("content-type", "image/png")
        .body(over_quota.to_vec())
        .send()
        .await
        .expect("send a file");
    assert_eq!(sent.status(), StatusCode::INSUFFICIENT_STORAGE);
    let named = relay.names_in_a_new_document("bob", &hash).await;
    assert!(refused(&named), "over the quota: {named:?}");

    // A directory where the record of stored files goes: the bytes reach
    // storage, and recording them fails.
    let record = relay.dir.path().join("relay_documents/blob_index.json");
    let _ = std::fs::remove_file(&record);
    std::fs::create_dir_all(&record).expect("a directory in the record's place");
    let (status, hash) = relay.send_file_as("bob", b"a photo whose record failed").await;
    assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
    let named = relay.names_in_a_new_document("bob", &hash).await;
    assert!(refused(&named), "record failed: {named:?}");
}

// ─────────────────────────────── reading files by hash ───────────────

/// What reading a file by its hash answers a caller: GET (a redirect is not
/// followed), HEAD, download-url, and the upload shortcut's status and
/// whether it says the file is stored.
#[derive(Debug, PartialEq)]
struct Reads {
    get: StatusCode,
    head: StatusCode,
    download_url: StatusCode,
    upload_url: (StatusCode, bool),
}

/// A caller who may read the file.
const READS: Reads = Reads {
    get: StatusCode::FOUND,
    head: StatusCode::NO_CONTENT,
    download_url: StatusCode::OK,
    upload_url: (StatusCode::OK, true),
};

/// Anyone else in the workspace. GET and download-url answer as for a file
/// that isn't stored ([`NOT_STORED`]), HEAD tells any member that the
/// workspace stores it, and the upload shortcut, which gives a file that isn't
/// stored an upload URL, asks for the bytes through the relay instead.
const REFUSED: Reads = Reads {
    get: StatusCode::NOT_FOUND,
    head: StatusCode::NO_CONTENT,
    download_url: StatusCode::NOT_FOUND,
    upload_url: (StatusCode::CONFLICT, false),
};

/// A file that isn't stored: nothing to read, and an upload URL for it.
const NOT_STORED: Reads = Reads {
    get: StatusCode::NOT_FOUND,
    head: StatusCode::NOT_FOUND,
    download_url: StatusCode::NOT_FOUND,
    upload_url: (StatusCode::OK, false),
};

impl Relay {
    fn member(&self, sub: &str) -> String {
        self.issuer.mint(sub, WS, WorkspaceRole::Member)
    }

    /// A private document of `sub`'s, a member, holding a file card for
    /// `hash`, saved as the editor saves it.
    async fn doc_with_file(&self, sub: &str, id: &str, hash: &str) {
        let file = json!({ "id": "f1", "type": "file", "x": 0, "y": 0, "width": 200, "height": 160,
            "blobRef": hash, "fileName": "photo.png" });
        let doc = json!({ "id": id, "name": "Photos", "pageOrder": ["p1"], "activePageId": "p1",
            "pages": { "p1": { "id": "p1", "name": "Page 1", "shapes": { "f1": file }, "shapeOrder": ["f1"] } } });
        let (status, answer) = self.request(self.member(sub), Method::PUT, &format!("/api/docs/{id}"), Some(doc)).await;
        assert_eq!(status, StatusCode::OK, "{answer}");
    }

    /// Share `id` with `with` at `permission`, as its owner; "none" removes it.
    async fn share(&self, owner: &str, id: &str, with: &str, permission: &str) {
        let shares = json!({ "shares": [{ "userId": with, "userName": with, "permission": permission, "sharedAt": 0 }] });
        let (status, answer) = self.request(self.member(owner), Method::POST, &format!("/api/docs/{id}/share"), Some(shares)).await;
        assert!(status.is_success(), "share: {status} {answer}");
    }

    /// What reading `hash` by its hash answers `token`.
    async fn reads(&self, token: &str, hash: &str) -> Reads {
        let client = reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).build().expect("a client");
        let url = |path: &str| format!("{}{path}", self.base);
        let get = client.get(url(&format!("/api/blobs/{hash}"))).bearer_auth(token).send().await.expect("GET").status();
        let head = client.head(url(&format!("/api/blobs/{hash}"))).bearer_auth(token).send().await.expect("HEAD").status();
        let download_url = client
            .post(url(&format!("/api/v1/blobs/{hash}/download-url")))
            .bearer_auth(token)
            .send()
            .await
            .expect("download-url")
            .status();
        let minted = client
            .post(url(&format!("/api/v1/blobs/{hash}/upload-url")))
            .bearer_auth(token)
            .json(&json!({ "size": 16, "mimeType": "image/png" }))
            .send()
            .await
            .expect("upload-url");
        let status = minted.status();
        let answer: Value = minted.json().await.unwrap_or_default();
        Reads { get, head, download_url, upload_url: (status, answer["exists"] == json!(true)) }
    }
}

/// Over object storage, reading a file by its hash requires access to it. A
/// reader of a document that refers to the file is redirected to the bytes,
/// gets a download URL and is told it is stored; so is whoever just sent its
/// bytes. Anyone else, including a reader whose share was removed and an MCP
/// client's bearer, gets a 404 and no redirect, while HEAD tells any member
/// that the workspace stores it. The rule holds after a restart and on a
/// machine that restored the workspace from storage, where the record of who
/// sent what is gone. While storage can't be read, a machine without the
/// workspace answers 503.
#[tokio::test]
async fn reading_a_file_by_its_hash_requires_access_to_it_over_storage() {
    let mut relay = Relay::running().await;
    let (status, hash) = relay.send_file_as("dana", b"dana's private photo").await;
    assert_eq!(status, StatusCode::OK);
    relay.doc_with_file("dana", "photos", &hash).await;
    relay.share("dana", "photos", "erin", "view").await;
    let (status, sent) = relay.send_file_as("carol", b"carol's photo, in no document yet").await;
    assert_eq!(status, StatusCode::OK);
    relay
        .fake
        .wait_for("the photo's reference in the ledger", |s| {
            s.json("blob_ledger.json").is_some_and(|ledger| {
                ledger["docRefs"].as_array().into_iter().flatten().any(|row| {
                    row["docId"] == json!("photos") && row["hashes"].as_array().is_some_and(|h| h.contains(&json!(hash)))
                })
            })
        })
        .await;
    relay
        .fake
        .wait_for("erin's share in the stored index", |s| {
            let index = s.json("index.json").unwrap_or_default();
            let entry = match &index {
                Value::Object(map) => map.get("photos").cloned(),
                Value::Array(list) => list.iter().find(|m| m["id"] == json!("photos")).cloned(),
                _ => None,
            };
            entry.is_some_and(|m| m["sharedWith"].as_array().is_some_and(|shares| shares.iter().any(|x| x["userId"] == json!("erin"))))
        })
        .await;
    let unstored = BlobStore::compute_hash(b"a photo nobody sent");
    // What the store answers for a hash it doesn't hold, to a caller the rule
    // passes (Dana's other document names a photo nobody sent), against what a
    // non-reader gets for a stored one.
    relay.doc_with_file("dana", "dangling", &unstored).await;
    let body_of = |hash: &str, sub: &str| {
        let (base, token, hash) = (relay.base.clone(), relay.member(sub), hash.to_string());
        async move {
            let answer = reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .expect("a client")
                .get(format!("{base}/api/blobs/{hash}"))
                .bearer_auth(token)
                .send()
                .await
                .expect("GET");
            (answer.status(), answer.text().await.expect("a body").replace(&hash, "<hash>"))
        }
    };
    let not_stored = body_of(&unstored, "dana").await;
    assert_eq!(not_stored, (StatusCode::NOT_FOUND, "Blob not found: <hash>".to_string()));
    assert_eq!(body_of(&hash, "bob").await, not_stored, "a non-reader gets the same answer, word for word");

    for phase in ["running", "restarted", "restored"] {
        match phase {
            "restarted" => relay.restart().await,
            "restored" => relay.replace().await,
            _ => {}
        }
        // On the restored machine this is the first request: it waits for the restore.
        assert_eq!(relay.reads(&relay.member("dana"), &hash).await, READS, "{phase}: its owner");
        assert_eq!(relay.reads(&relay.member("erin"), &hash).await, READS, "{phase}: a reader");
        assert_eq!(relay.reads(&relay.member("bob"), &hash).await, REFUSED, "{phase}: a member who can't read it");
        let bearer = relay.issuer.mint_mcp_bearer("bob", WS, WorkspaceRole::Member, &format!("{}/mcp", relay.base));
        assert_eq!(relay.reads(&bearer, &hash).await, REFUSED, "{phase}: an MCP client's bearer");
        assert_eq!(relay.reads(&relay.member("bob"), &unstored).await, NOT_STORED, "{phase}: a file that isn't stored");
        let sender = if phase == "running" { READS } else { REFUSED };
        assert_eq!(relay.reads(&relay.member("carol"), &sent).await, sender, "{phase}: whoever sent it");
        assert_eq!(relay.reads(&relay.member("bob"), &sent).await, REFUSED, "{phase}: not anyone else");
    }

    relay.share("dana", "photos", "erin", "none").await;
    assert_eq!(relay.reads(&relay.member("erin"), &hash).await, REFUSED, "once her share is removed");

    relay.replace().await;
    relay.fake.down.store(true, Ordering::SeqCst);
    let unavailable = Reads {
        get: StatusCode::SERVICE_UNAVAILABLE,
        head: StatusCode::SERVICE_UNAVAILABLE,
        download_url: StatusCode::SERVICE_UNAVAILABLE,
        upload_url: (StatusCode::SERVICE_UNAVAILABLE, false),
    };
    assert_eq!(relay.reads(&relay.member("dana"), &hash).await, unavailable, "storage down, its owner");
    assert_eq!(relay.reads(&relay.member("bob"), &hash).await, unavailable, "storage down, anyone");
    relay.fake.down.store(false, Ordering::SeqCst);
    assert_eq!(relay.reads(&relay.member("dana"), &hash).await, READS);
    assert_eq!(relay.reads(&relay.member("bob"), &hash).await, REFUSED);
}

// ───────────────────────────── bound upload links ───────────────────────────

/// The `x-amz-checksum-sha256` of `bytes`: their SHA-256, base64.
fn base64_sha256(bytes: &[u8]) -> String {
    use sha2::Digest;
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let digest = sha2::Sha256::digest(bytes);
    let mut out = String::new();
    for chunk in digest.chunks(3) {
        let n = (u32::from(chunk[0]) << 16) | (u32::from(*chunk.get(1).unwrap_or(&0)) << 8) | u32::from(*chunk.get(2).unwrap_or(&0));
        for i in 0..4 {
            out.push(if i <= chunk.len() { ALPHABET[((n >> (18 - 6 * i)) & 63) as usize] as char } else { '=' });
        }
    }
    out
}

/// HEAD and GET (a redirect not followed) for a file the caller may read...
const READ: (StatusCode, StatusCode) = (StatusCode::NO_CONTENT, StatusCode::FOUND);
/// ...and for one they may not, or that isn't stored.
const NOT_READ: (StatusCode, StatusCode) = (StatusCode::NOT_FOUND, StatusCode::NOT_FOUND);

impl Relay {
    /// The same workspace, on a machine that binds upload links to their file.
    async fn running_bound() -> Self {
        let mut relay = Self::running().await;
        relay.bind = true;
        relay.restart().await;
        relay
    }

    /// What `upload-url` answers `sub`, a member, for the file `bytes`.
    async fn mint(&self, sub: &str, bytes: &[u8]) -> (StatusCode, Value) {
        self.mint_with(self.member(sub), bytes).await
    }

    /// What `upload-url` answers the holder of `token` for the file `bytes`.
    async fn mint_with(&self, token: String, bytes: &[u8]) -> (StatusCode, Value) {
        let hash = BlobStore::compute_hash(bytes);
        let answer = reqwest::Client::new()
            .post(format!("{}/api/v1/blobs/{hash}/upload-url", self.base))
            .bearer_auth(token)
            .json(&json!({ "size": bytes.len(), "mimeType": "image/png" }))
            .send()
            .await
            .expect("upload-url");
        (answer.status(), answer.json().await.unwrap_or_default())
    }

    /// What storage answers a PUT of `bytes` to a minted link, sent with the
    /// headers the link came with, as the editor sends them.
    async fn put_on(&self, minted: &Value, bytes: &[u8]) -> StatusCode {
        let mut put = reqwest::Client::new().put(minted["url"].as_str().expect("an upload link"));
        for (name, value) in minted["headers"].as_object().into_iter().flatten() {
            put = put.header(name.as_str(), value.as_str().unwrap_or_default());
        }
        put.body(bytes.to_vec()).send().await.expect("put").status()
    }

    /// What finalize answers `sub`, a member, for the file `bytes`.
    async fn finalize_as(&self, sub: &str, bytes: &[u8]) -> (StatusCode, Value) {
        self.finalize_with(self.member(sub), bytes).await
    }

    /// What finalize answers the holder of `token` for the file `bytes`.
    async fn finalize_with(&self, token: String, bytes: &[u8]) -> (StatusCode, Value) {
        let hash = BlobStore::compute_hash(bytes);
        let answer = reqwest::Client::new()
            .post(format!("{}/api/v1/blobs/{hash}/finalize", self.base))
            .bearer_auth(token)
            .json(&json!({ "mimeType": "image/png" }))
            .send()
            .await
            .expect("finalize");
        (answer.status(), answer.json().await.unwrap_or_default())
    }

    /// What HEAD and GET answer `sub`, a member, for the file `bytes`.
    async fn head_and_get(&self, sub: &str, bytes: &[u8]) -> (StatusCode, StatusCode) {
        let hash = BlobStore::compute_hash(bytes);
        let client = reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).build().expect("a client");
        let url = format!("{}/api/blobs/{hash}", self.base);
        let head = client.head(&url).bearer_auth(self.member(sub)).send().await.expect("HEAD").status();
        let get = client.get(&url).bearer_auth(self.member(sub)).send().await.expect("GET").status();
        (head, get)
    }

    /// How many bytes of files the workspace has recorded.
    async fn recorded_file_bytes(&self) -> u64 {
        let (status, usage) = self.request(self.member("dana"), Method::GET, "/api/v1/usage", None).await;
        assert_eq!(status, StatusCode::OK, "{usage}");
        usage["blobBytes"].as_u64().expect("blobBytes")
    }

    /// Put `bytes` where `minted` would store them, as stored another way:
    /// with `checksum`, or none, and with the link's nonce or none.
    fn plant(&self, minted: &Value, bytes: &[u8], checksum: Option<String>, with_nonce: bool) {
        let key = minted["key"].as_str().expect("an object key");
        let name = "x-amz-meta-upload-nonce";
        let nonce = minted["headers"][name].as_str().expect("a nonce").to_string();
        let metadata = if with_nonce { vec![(name.to_string(), nonce)] } else { Vec::new() };
        self.fake.upload_with(format!("{BUCKET}/{key}"), bytes.to_vec(), checksum, metadata);
    }
}

/// Without bound upload links, the default, every answer is as before. The
/// link signs the content type only, a finalize records no one as having
/// sent the file, HEAD tells any member that it is stored, and a member who
/// can't read it is asked to send the bytes through the relay.
#[tokio::test]
async fn without_bound_upload_links_the_answers_stay_as_they_were() {
    let relay = Relay::running().await;
    let photo = b"dana's photo, on a link that isn't bound".as_slice();
    let (status, minted) = relay.mint("dana", photo).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(minted["headers"], json!({ "content-type": "image/png" }));
    assert!(minted["url"].as_str().unwrap().contains("X-Amz-SignedHeaders=content-type%3Bhost&"), "{minted}");
    assert_eq!(relay.put_on(&minted, photo).await, StatusCode::OK);
    assert_eq!(relay.finalize_as("dana", photo).await.0, StatusCode::OK);
    let found_unread = (StatusCode::NO_CONTENT, StatusCode::NOT_FOUND);
    assert_eq!(relay.head_and_get("dana", photo).await, found_unread, "a finalize records no one");
    assert_eq!(relay.head_and_get("bob", photo).await, found_unread, "HEAD tells any member");
    assert_eq!(relay.mint("bob", photo).await, (StatusCode::CONFLICT, json!({ "error": "presign_unsupported" })));
}

/// With upload links bound, the editor's own sequence (HEAD, upload-url,
/// PUT, finalize, HEAD) ends with the file found: the upload counts as
/// sending it, so the editor doesn't send it again. The link signs the
/// file's checksum and a nonce of its own, and hands both back.
#[tokio::test]
async fn with_bound_upload_links_an_upload_counts_as_sending_the_file() {
    let relay = Relay::running_bound().await;
    let photo = b"dana's photo, on a bound link".as_slice();
    assert_eq!(relay.head_and_get("dana", photo).await, NOT_READ, "not stored yet");
    let (status, minted) = relay.mint("dana", photo).await;
    assert_eq!(status, StatusCode::OK, "{minted}");
    let headers = &minted["headers"];
    assert_eq!(headers["content-type"], json!("image/png"));
    assert_eq!(headers["x-amz-checksum-sha256"], json!(base64_sha256(photo)));
    let nonce = headers["x-amz-meta-upload-nonce"].as_str().expect("a nonce").to_string();
    let url = minted["url"].as_str().unwrap();
    assert!(url.contains("X-Amz-SignedHeaders=content-type%3Bhost%3Bx-amz-checksum-sha256%3Bx-amz-meta-upload-nonce"), "{url}");
    let bobs = relay.mint("bob", photo).await.1;
    assert_ne!(bobs["headers"]["x-amz-meta-upload-nonce"], json!(nonce), "the nonce says whose link it is");

    assert_eq!(relay.put_on(&minted, photo).await, StatusCode::OK);
    assert_eq!(relay.finalize_as("dana", photo).await.0, StatusCode::OK);
    assert_eq!(relay.head_and_get("dana", photo).await, READ, "her upload counts as sending it");
    assert_eq!(relay.head_and_get("bob", photo).await, NOT_READ, "anyone else can't read it, HEAD included");
}

/// A bound link stores only its own file: storage refuses other bytes, and
/// nothing is stored or recorded. The file's own bytes are taken.
#[tokio::test]
async fn a_bound_upload_link_stores_only_its_file() {
    let relay = Relay::running_bound().await;
    let photo = b"dana's photo, and nothing else".as_slice();
    let (_, minted) = relay.mint("dana", photo).await;
    let before = relay.recorded_file_bytes().await;
    assert_eq!(relay.put_on(&minted, b"other bytes").await, StatusCode::BAD_REQUEST);
    assert_eq!(relay.finalize_as("dana", photo).await, (StatusCode::NOT_FOUND, json!({ "error": "object_not_uploaded" })));
    assert_eq!(relay.recorded_file_bytes().await, before);
    assert_eq!(relay.put_on(&minted, photo).await, StatusCode::OK);
}

/// Finalize records only bytes storage checked against the file's SHA-256.
/// An object stored with no checksum, or with another one, is refused even
/// for whoever sent it, and nothing is recorded.
#[tokio::test]
async fn a_finalize_records_only_what_storage_checked() {
    let relay = Relay::running_bound().await;
    let photo = b"a photo storage didn't check".as_slice();
    let (_, minted) = relay.mint("dana", photo).await;
    let before = relay.recorded_file_bytes().await;
    for checksum in [None, Some(base64_sha256(b"something else"))] {
        relay.plant(&minted, photo, checksum.clone(), true);
        let refused = relay.finalize_as("dana", photo).await;
        assert_eq!(refused, (StatusCode::CONFLICT, json!({ "error": "upload_unverified" })), "{checksum:?}");
        assert_eq!(relay.recorded_file_bytes().await, before, "{checksum:?}: nothing recorded");
        assert_eq!(relay.head_and_get("dana", photo).await, NOT_READ, "{checksum:?}");
    }
    // Nor other bytes put in the place of a file that's recorded.
    assert_eq!(relay.put_on(&minted, photo).await, StatusCode::OK);
    assert_eq!(relay.finalize_as("dana", photo).await.0, StatusCode::OK);
    relay.plant(&minted, b"other bytes", None, true);
    assert_eq!(relay.finalize_as("dana", photo).await.0, StatusCode::CONFLICT, "recorded already");
    // Storage that doesn't answer isn't storage without the file: the editor
    // tries again rather than sending it again.
    relay.fake.down.store(true, Ordering::SeqCst);
    assert_eq!(relay.finalize_as("dana", photo).await.0, StatusCode::BAD_GATEWAY);
    relay.fake.down.store(false, Ordering::SeqCst);
}

/// Only the caller whose own link stored the file is recorded as having sent
/// it: not someone else who finalizes it, with no link or with a link that
/// didn't store it. Each link counts for whoever it was minted for.
#[tokio::test]
async fn a_finalize_counts_as_sending_only_through_ones_own_link() {
    let relay = Relay::running_bound().await;
    let photo = b"dana's photo, finalized by others too".as_slice();
    let not_stored = relay.finalize_as("bob", b"a photo nobody sent").await;
    assert_eq!(not_stored, (StatusCode::NOT_FOUND, json!({ "error": "object_not_uploaded" })));
    let (_, bobs) = relay.mint("bob", photo).await;
    let (_, danas) = relay.mint("dana", photo).await;
    assert_eq!(relay.put_on(&danas, photo).await, StatusCode::OK);
    // Bob has a link that didn't store it, Carol has none. Neither learns that
    // it's stored, before Dana finalizes it or after.
    for stored in ["sent", "recorded"] {
        for sub in ["bob", "carol"] {
            assert_eq!(relay.finalize_as(sub, photo).await, not_stored, "{sub}, once it is {stored}");
            assert_eq!(relay.head_and_get(sub, photo).await, NOT_READ, "{sub} didn't send it");
        }
        let recorded = if stored == "sent" { 0 } else { photo.len() as u64 };
        assert_eq!(relay.recorded_file_bytes().await, recorded, "only Dana's finalize records it");
        assert_eq!(relay.finalize_as("dana", photo).await.0, StatusCode::OK);
        assert_eq!(relay.head_and_get("dana", photo).await, READ);
    }
    // One stored another way, with no nonce: the same answer.
    let planted = b"a photo stored another way".as_slice();
    let (_, link) = relay.mint("dana", planted).await;
    relay.plant(&link, planted, Some(base64_sha256(planted)), false);
    assert_eq!(relay.finalize_as("carol", planted).await, not_stored);

    assert_eq!(relay.put_on(&bobs, photo).await, StatusCode::OK, "his own link, used now");
    assert_eq!(relay.finalize_as("bob", photo).await.0, StatusCode::OK);
    assert_eq!(relay.head_and_get("bob", photo).await, READ);
}

/// A link says whose it is by itself, so an upload under way while the relay
/// restarts finalizes as it would have, and counts as sending the file.
#[tokio::test]
async fn after_a_restart_an_upload_under_way_still_finalizes() {
    let mut relay = Relay::running_bound().await;
    let photo = b"dana's photo, finalized after a restart".as_slice();
    let (_, minted) = relay.mint("dana", photo).await;
    assert_eq!(relay.put_on(&minted, photo).await, StatusCode::OK);
    relay.restart().await;
    assert_eq!(relay.finalize_as("bob", photo).await.0, StatusCode::NOT_FOUND, "still not his");
    assert_eq!(relay.finalize_as("dana", photo).await.0, StatusCode::OK);
    assert_eq!(relay.head_and_get("dana", photo).await, READ);
}

/// A member who can't read a stored file gets a bound link, as for a file
/// that isn't stored, rather than a 409. Their PUT can only store the same
/// bytes, and once they have sent them, they may read the file. A reader is
/// told it is stored.
#[tokio::test]
async fn a_member_who_cant_read_a_stored_file_gets_a_bound_link() {
    let mut relay = Relay::running_bound().await;
    let photo = b"dana's private photo".as_slice();
    let (_, minted) = relay.mint("dana", photo).await;
    assert_eq!(relay.put_on(&minted, photo).await, StatusCode::OK);
    assert_eq!(relay.finalize_as("dana", photo).await.0, StatusCode::OK);
    relay.doc_with_file("dana", "photos", &BlobStore::compute_hash(photo)).await;

    let fields = |answer: &Value| answer.as_object().map(|o| o.keys().cloned().collect::<Vec<_>>()).unwrap_or_default();
    let (status, bobs) = relay.mint("bob", photo).await;
    let (unstored_status, unstored) = relay.mint("bob", b"a photo nobody sent").await;
    assert_eq!((status, fields(&bobs)), (unstored_status, fields(&unstored)), "as for a file that isn't stored: {bobs}");
    assert_eq!(bobs["headers"]["x-amz-checksum-sha256"], json!(base64_sha256(photo)));
    assert_eq!(relay.put_on(&bobs, b"other bytes").await, StatusCode::BAD_REQUEST);
    assert_eq!(relay.head_and_get("bob", photo).await, NOT_READ);
    assert_eq!(relay.put_on(&bobs, photo).await, StatusCode::OK);
    assert_eq!(relay.finalize_as("bob", photo).await.0, StatusCode::OK);
    assert_eq!(relay.head_and_get("bob", photo).await, READ, "he sent its bytes");

    relay.share("dana", "photos", "erin", "view").await;
    assert_eq!(relay.mint("erin", photo).await, (StatusCode::OK, json!({ "exists": true })), "a reader");
    // Reading it through a document is enough for HEAD too. After a restart
    // no one counts as having sent it, and the document's owner still finds it.
    assert_eq!(relay.head_and_get("erin", photo).await, READ, "a reader");
    assert_eq!(relay.finalize_as("erin", photo).await.0, StatusCode::OK, "a reader may be told it is stored");
    relay.restart().await;
    assert_eq!(relay.head_and_get("dana", photo).await, READ, "its document's owner, after a restart");
    assert_eq!(relay.head_and_get("erin", photo).await, READ, "a reader, after a restart");
    assert_eq!(relay.head_and_get("bob", photo).await, NOT_READ, "he sent it, before the restart");
}

/// A finalize can't bring back a deleted file. The document that held it is
/// gone and its bytes wait out their clean-up: a member with only the hash is
/// told it isn't stored, and nothing is recorded again.
#[tokio::test]
async fn a_finalize_by_someone_else_doesnt_bring_back_a_deleted_file() {
    let relay = Relay::running_bound().await;
    let photo = b"dana's photo, deleted with its document".as_slice();
    let (_, minted) = relay.mint("dana", photo).await;
    assert_eq!(relay.put_on(&minted, photo).await, StatusCode::OK);
    assert_eq!(relay.finalize_as("dana", photo).await.0, StatusCode::OK);
    relay.doc_with_file("dana", "photos", &BlobStore::compute_hash(photo)).await;
    assert_eq!(relay.recorded_file_bytes().await, photo.len() as u64);

    let (status, _) = relay.request(relay.member("dana"), Method::DELETE, "/api/docs/photos", None).await;
    assert!(status.is_success(), "{status}");
    let before = relay.recorded_file_bytes().await;
    assert_eq!(relay.finalize_as("bob", photo).await.0, StatusCode::NOT_FOUND);
    assert_eq!(relay.recorded_file_bytes().await, before, "nothing recorded again");
    assert_eq!(relay.head_and_get("bob", photo).await, NOT_READ);
}

/// The relay's own uploads carry no checksum and no nonce. A finalize of one
/// tells a stranger what they are told of a file that isn't stored, and a
/// reader what they were told before.
#[tokio::test]
async fn a_finalize_of_a_file_the_relay_stored_asks_the_read_rule_first() {
    let relay = Relay::running_bound().await;
    let photo = b"dana's photo, sent through the relay".as_slice();
    let (status, hash) = relay.send_file_as("dana", photo).await;
    assert_eq!(status, StatusCode::OK);
    let not_stored = relay.finalize_as("bob", b"a photo nobody sent").await;
    assert_eq!(relay.finalize_as("bob", photo).await, not_stored);
    relay.doc_with_file("dana", "photos", &hash).await;
    relay.share("dana", "photos", "erin", "view").await;
    assert_eq!(relay.finalize_as("erin", photo).await.0, StatusCode::OK, "a reader, of a file recorded already");
}

/// A reader's finalize isn't sending the file: she reads it through the
/// document, and no longer than that.
#[tokio::test]
async fn a_readers_finalize_doesnt_count_as_sending() {
    let relay = Relay::running_bound().await;
    let photo = b"dana's photo, shared and unshared".as_slice();
    let (_, minted) = relay.mint("dana", photo).await;
    assert_eq!(relay.put_on(&minted, photo).await, StatusCode::OK);
    assert_eq!(relay.finalize_as("dana", photo).await.0, StatusCode::OK);
    relay.doc_with_file("dana", "photos", &BlobStore::compute_hash(photo)).await;
    relay.share("dana", "photos", "erin", "view").await;
    assert_eq!(relay.finalize_as("erin", photo).await.0, StatusCode::OK);
    relay.share("dana", "photos", "erin", "none").await;
    assert_eq!(relay.head_and_get("erin", photo).await, NOT_READ, "she never sent it");
}

/// Bytes storage didn't check aren't recorded for a reader either: her
/// document names a file whose upload isn't finished.
#[tokio::test]
async fn a_readers_finalize_records_only_what_storage_checked() {
    let relay = Relay::running_bound().await;
    let photo = b"a photo a document names before it is stored".as_slice();
    let (_, minted) = relay.mint("dana", photo).await;
    relay.doc_with_file("dana", "photos", &BlobStore::compute_hash(photo)).await;
    relay.share("dana", "photos", "erin", "edit").await;
    let before = relay.recorded_file_bytes().await;
    relay.plant(&minted, b"other bytes", None, false);
    assert_eq!(relay.finalize_as("erin", photo).await, (StatusCode::CONFLICT, json!({ "error": "upload_unverified" })));
    assert_eq!(relay.recorded_file_bytes().await, before);
}

/// Over the quota, a finalize deletes only the caller's own upload: someone
/// else's, under way, stays.
#[tokio::test]
async fn over_the_quota_a_stranger_deletes_no_ones_upload() {
    let relay = Relay::running_bound().await;
    let photo = b"dana's photo, not finalized yet".as_slice();
    let (_, minted) = relay.mint("dana", photo).await;
    assert_eq!(relay.put_on(&minted, photo).await, StatusCode::OK);
    let bob = relay.issuer.mint_with_limits("bob", WS, WorkspaceRole::Member, Some(1), None);
    assert_eq!(relay.finalize_with(bob, photo).await.0, StatusCode::NOT_FOUND);
    assert_eq!(relay.finalize_as("dana", photo).await.0, StatusCode::OK, "still there");
}

/// Two people send one file at the same moment into a workspace with room for
/// one of it. Storage holds Bob's, so Dana's editor sends hers again: it's
/// counted already, and takes no more room. A file there is no room for is
/// refused at finalize, and one larger than the whole quota before it's sent.
#[tokio::test]
async fn a_file_counted_already_needs_no_more_room() {
    let relay = Relay::running_bound().await;
    let photo = [7u8; 60_000].as_slice();
    let token = |sub: &str| relay.issuer.mint_with_limits(sub, WS, WorkspaceRole::Member, Some(100_000), None);
    let (_, danas) = relay.mint_with(token("dana"), photo).await;
    let (_, bobs) = relay.mint_with(token("bob"), photo).await;
    assert_eq!(relay.put_on(&danas, photo).await, StatusCode::OK);
    assert_eq!(relay.put_on(&bobs, photo).await, StatusCode::OK);
    assert_eq!(relay.finalize_with(token("dana"), photo).await.0, StatusCode::NOT_FOUND, "storage holds his");
    assert_eq!(relay.finalize_with(token("bob"), photo).await.0, StatusCode::OK);
    let (status, again) = relay.mint_with(token("dana"), photo).await;
    assert_eq!(status, StatusCode::OK, "{again}");
    assert_eq!(relay.put_on(&again, photo).await, StatusCode::OK);
    assert_eq!(relay.finalize_with(token("dana"), photo).await.0, StatusCode::OK);
    assert_eq!(relay.recorded_file_bytes().await, photo.len() as u64, "counted once");

    let other = [8u8; 60_000].as_slice();
    let (_, link) = relay.mint_with(token("dana"), other).await;
    assert_eq!(relay.put_on(&link, other).await, StatusCode::OK);
    assert_eq!(relay.finalize_with(token("dana"), other).await.0, StatusCode::INSUFFICIENT_STORAGE);
    assert_eq!(relay.finalize_with(token("dana"), other).await.0, StatusCode::NOT_FOUND, "and not kept");
    assert_eq!(relay.mint_with(token("dana"), &[9u8; 100_001]).await.0, StatusCode::INSUFFICIENT_STORAGE);
}
