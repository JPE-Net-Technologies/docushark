//! Blob cleanup keeps its pending reclaims across a restart, and finds the
//! files a lost one left behind (DSK-64).
//!
//! When a blob's last reference goes, cleanup waits out the orphan grace
//! before reclaiming its bytes, so a dropped reference can still be corrected
//! (JP-127). Those pending reclaims were held in memory only: a restart forgot
//! them, and the files stayed in storage, unreadable and never deleted. They
//! are now saved beside the rest of the blob bookkeeping and, in object-storage
//! mode, in the workspace's ledger, so a recycled machine keeps them too. A
//! reclaim restored at start-up waits a full grace from the restart, since no
//! client could correct anything while the relay was down.
//!
//! A scan at start-up finds the files a lost reclaim already left behind, in
//! the workspaces whose bookkeeping the relay holds: it reports them in the log
//! and on `/metrics`, and in `reclaim` mode releases them through the grace,
//! as cleanup releases any orphan.
//!
//! The grace here is 1 s, so a test can outwait it. Cleanup also leaves alone a
//! blob uploaded within the grace, so each test waits that out before dropping
//! a reference.

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use docushark_relay::auth::WorkspaceRole;
use docushark_relay::config::{
    BlobOrphanScan, LimitsConfig, S3StorageConfig, StorageConfig, TenancyConfig, TenancyMode,
};
use docushark_relay::server::{NetworkMode, ServerConfig, WebSocketServer};
use docushark_relay::test_support::OidcTestIssuer;
use reqwest::StatusCode;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tempfile::TempDir;

const WS: &str = "ws_blob_orphans";
/// A workspace with no bookkeeping on the relay's volume.
const OTHER_WS: &str = "ws_blob_orphans_elsewhere";
/// The fake object store's bucket (path-style: the first URL segment).
const BUCKET: &str = "orphan-test-bucket";
const GRACE_SECS: u64 = 1;
/// Longer than the grace, with room for a slow machine.
const PAST_GRACE: Duration = Duration::from_millis(1600);
/// Two hours ago, in ms: older than the scan's one-hour cutoff.
fn hours_ago() -> i64 {
    now_ms() - 2 * 3600 * 1000
}

/// The default limits: the scan only reports.
fn limits() -> LimitsConfig {
    LimitsConfig {
        blob_gc_grace_secs: GRACE_SECS,
        ..Default::default()
    }
}

fn reclaiming() -> LimitsConfig {
    LimitsConfig {
        blob_orphan_scan: BlobOrphanScan::Reclaim,
        ..limits()
    }
}

/// The relay's `/metrics`, once its startup scan in `mode` has finished.
async fn scan_metrics(base: &str, mode: &str) -> String {
    let done = format!("relay_blob_orphan_scan_completed{{mode=\"{mode}\"}} 1");
    for _ in 0..200 {
        let text = reqwest::get(format!("{base}/metrics"))
            .await
            .expect("metrics")
            .text()
            .await
            .expect("metrics text");
        if text.lines().any(|line| line == done) {
            return text;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("the {mode} scan never finished");
}

/// One series' value in `/metrics` text.
fn metric(text: &str, series: &str) -> f64 {
    text.lines()
        .find_map(|line| {
            line.strip_prefix(series)
                .and_then(|rest| rest.strip_prefix(' '))
        })
        .and_then(|v| v.trim().parse().ok())
        .unwrap_or_else(|| panic!("no {series} on /metrics"))
}

fn sha256(data: &[u8]) -> String {
    hex::encode(Sha256::digest(data))
}

// ─────────────────────────────── harness ────────────────────────────────────

#[derive(Clone)]
enum Storage {
    Filesystem,
    /// The S3-compatible endpoint of a [`FakeS3`].
    S3(String),
}

struct Harness {
    issuer: OidcTestIssuer,
    storage: Storage,
    /// The relay's volume. Replaced by [`Harness::recycle`].
    dir: TempDir,
    base: String,
    server: Arc<WebSocketServer>,
}

impl Harness {
    async fn start(storage: Storage, limits: LimitsConfig) -> Self {
        let dir = tempfile::tempdir().expect("tempdir");
        let issuer = OidcTestIssuer::new().await;
        let (base, server) = boot(dir.path(), &issuer, &storage, limits).await;
        Self {
            issuer,
            storage,
            dir,
            base,
            server,
        }
    }

    /// Stop the relay, wait `downtime`, and start another on the same volume.
    /// The first is stopped so its own cleanup can't act while it's down.
    async fn restart_after(&mut self, downtime: Duration, limits: LimitsConfig) {
        self.stop().await;
        tokio::time::sleep(downtime).await;
        self.start_again(limits).await;
    }

    async fn stop(&self) {
        self.server.stop().await.expect("stop");
    }

    /// Start a relay on the same volume, after [`Harness::stop`].
    async fn start_again(&mut self, limits: LimitsConfig) {
        let (base, server) = boot(self.dir.path(), &self.issuer, &self.storage, limits).await;
        self.base = base;
        self.server = server;
    }

    /// The relay's blob bookkeeping file `name`, on the volume.
    fn sidecar(&self, name: &str) -> PathBuf {
        self.dir.path().join("relay_documents").join(name)
    }

    /// Stop the relay and start another on an empty volume, over the same
    /// object store: a recycled machine.
    async fn recycle(&mut self, limits: LimitsConfig) {
        self.server.stop().await.expect("stop");
        self.dir = tempfile::tempdir().expect("tempdir");
        let (base, server) = boot(self.dir.path(), &self.issuer, &self.storage, limits).await;
        self.base = base;
        self.server = server;
    }

    fn token(&self) -> String {
        self.issuer.mint("alice", WS, WorkspaceRole::Owner)
    }

    /// Upload a blob the way the editor does on this storage; returns its hash.
    async fn upload(&self, data: &[u8]) -> String {
        let hash = sha256(data);
        let client = reqwest::Client::new();
        match self.storage {
            Storage::Filesystem => {
                let resp = client
                    .post(format!("{}/api/blobs/{hash}", self.base))
                    .bearer_auth(self.token())
                    .body(data.to_vec())
                    .send()
                    .await
                    .expect("upload");
                assert!(resp.status().is_success(), "upload: {}", resp.status());
            }
            Storage::S3(_) => {
                // Presign, PUT straight to the store, then finalize.
                let mint: Value = client
                    .post(format!("{}/api/v1/blobs/{hash}/upload-url", self.base))
                    .bearer_auth(self.token())
                    .json(&json!({ "size": data.len(), "mimeType": "text/plain" }))
                    .send()
                    .await
                    .expect("upload-url")
                    .json()
                    .await
                    .expect("upload-url json");
                let mut put = client
                    .put(mint["url"].as_str().expect("url"))
                    .body(data.to_vec());
                for (k, v) in mint["headers"].as_object().expect("headers") {
                    put = put.header(k.as_str(), v.as_str().expect("header value"));
                }
                let resp = put.send().await.expect("direct PUT");
                assert!(resp.status().is_success(), "direct PUT: {}", resp.status());
                let resp = client
                    .post(format!("{}/api/v1/blobs/{hash}/finalize", self.base))
                    .bearer_auth(self.token())
                    .json(&json!({ "mimeType": "text/plain" }))
                    .send()
                    .await
                    .expect("finalize");
                assert!(resp.status().is_success(), "finalize: {}", resp.status());
            }
        }
        hash
    }

    /// Save a document whose only content is its blob references.
    async fn put_doc(&self, id: &str, refs: &[&str]) {
        let resp = reqwest::Client::new()
            .put(format!("{}/api/docs/{id}", self.base))
            .bearer_auth(self.token())
            .json(&json!({ "id": id, "blobReferences": refs }))
            .send()
            .await
            .expect("put doc");
        assert!(resp.status().is_success(), "put doc: {}", resp.status());
    }

    /// Whether the workspace can read the blob (a filesystem relay serves it).
    async fn blob_status(&self, hash: &str) -> StatusCode {
        reqwest::Client::new()
            .get(format!("{}/api/blobs/{hash}", self.base))
            .bearer_auth(self.token())
            .send()
            .await
            .expect("blob get")
            .status()
    }

    /// Whether a filesystem relay still holds the blob's bytes.
    fn bytes_on_disk(&self, hash: &str) -> bool {
        self.blob_path(hash).exists()
    }

    fn blob_path(&self, hash: &str) -> PathBuf {
        self.dir
            .path()
            .join("relay_documents/blobs")
            .join(&hash[0..2])
            .join(&hash[2..4])
            .join(hash)
    }
}

async fn boot(
    dir: &Path,
    issuer: &OidcTestIssuer,
    storage: &Storage,
    limits: LimitsConfig,
) -> (String, Arc<WebSocketServer>) {
    let server = Arc::new(WebSocketServer::new());
    server.set_app_data_dir(dir.to_path_buf()).await;
    server.set_auth(issuer.auth_state()).await;
    if let Storage::S3(endpoint) = storage {
        server
            .set_storage(StorageConfig {
                backend: "s3".into(),
                path: dir.to_path_buf(),
                s3: Some(S3StorageConfig {
                    endpoint: endpoint.clone(),
                    bucket: BUCKET.into(),
                    access_key_id: "test-access".into(),
                    secret_access_key: "test-secret".into(),
                    ..S3StorageConfig::default()
                }),
            })
            .await;
    }
    server
        .set_tenancy(TenancyConfig {
            mode: TenancyMode::Shared,
            workspace_id: None,
            limits,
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
    let base = bound
        .strip_prefix("ws://")
        .map(|rest| format!("http://{rest}"))
        .unwrap_or(bound);
    (base, server)
}

// ───────────────────────────── fake object store ────────────────────────────

/// An in-memory S3 stand-in, path-style (`/{bucket}/{key…}`): PUT, GET, HEAD,
/// DELETE, and ListObjectsV2 on the bucket. Signatures are accepted unchecked.
/// A listing pages two keys at a time, so the relay must follow continuation
/// tokens.
#[derive(Clone, Default)]
struct FakeS3 {
    state: Arc<Mutex<FakeState>>,
}

#[derive(Default)]
struct FakeState {
    /// Bucket-relative key → object.
    objects: BTreeMap<String, FakeObject>,
}

struct FakeObject {
    bytes: Vec<u8>,
    modified_ms: i64,
}

const LIST_PAGE: usize = 2;

impl FakeS3 {
    async fn serve() -> (Self, String) {
        use axum::extract::{Path as AxPath, Query, State};
        use axum::http::{header, StatusCode as Ax};
        use axum::response::{IntoResponse, Response};

        fn relative(path: &str) -> Option<String> {
            path.strip_prefix(&format!("{BUCKET}/")).map(str::to_string)
        }

        async fn put(
            State(s): State<FakeS3>,
            AxPath(path): AxPath<String>,
            body: axum::body::Bytes,
        ) -> Ax {
            match relative(&path) {
                Some(key) => {
                    s.insert(&key, &body, now_ms());
                    Ax::OK
                }
                None => Ax::NOT_FOUND,
            }
        }
        async fn get(
            State(s): State<FakeS3>,
            AxPath(path): AxPath<String>,
            Query(q): Query<HashMap<String, String>>,
        ) -> Response {
            if path == BUCKET && q.get("list-type").map(String::as_str) == Some("2") {
                return ([(header::CONTENT_TYPE, "application/xml")], s.list(&q)).into_response();
            }
            let found = relative(&path).and_then(|key| s.object(&key));
            match found {
                Some(bytes) => (Ax::OK, bytes).into_response(),
                None => Ax::NOT_FOUND.into_response(),
            }
        }
        async fn head(State(s): State<FakeS3>, AxPath(path): AxPath<String>) -> Response {
            match relative(&path).and_then(|key| s.object(&key)) {
                Some(bytes) => (
                    Ax::OK,
                    [
                        (header::CONTENT_LENGTH, bytes.len().to_string()),
                        (header::CONTENT_TYPE, "text/plain".into()),
                    ],
                )
                    .into_response(),
                None => Ax::NOT_FOUND.into_response(),
            }
        }
        async fn delete(State(s): State<FakeS3>, AxPath(path): AxPath<String>) -> Ax {
            if let Some(key) = relative(&path) {
                s.state.lock().unwrap().objects.remove(&key);
            }
            Ax::NO_CONTENT
        }

        let fake = FakeS3::default();
        let app = axum::Router::new()
            .route(
                "/*path",
                axum::routing::get(get).head(head).put(put).delete(delete),
            )
            .with_state(fake.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind fake s3");
        let addr = listener.local_addr().expect("fake s3 addr");
        tokio::spawn(async move {
            axum::serve(listener, app).await.ok();
        });
        (fake, format!("http://{addr}"))
    }

    /// The object key the relay gives a workspace's blob.
    fn blob_key(ws: &str, hash: &str) -> String {
        format!("ws/{ws}/{}/{}/{hash}", &hash[0..2], &hash[2..4])
    }

    fn insert(&self, key: &str, bytes: &[u8], modified_ms: i64) {
        self.state.lock().unwrap().objects.insert(
            key.to_string(),
            FakeObject {
                bytes: bytes.to_vec(),
                modified_ms,
            },
        );
    }

    fn object(&self, key: &str) -> Option<Vec<u8>> {
        self.state
            .lock()
            .unwrap()
            .objects
            .get(key)
            .map(|o| o.bytes.clone())
    }

    fn has(&self, key: &str) -> bool {
        self.object(key).is_some()
    }

    /// Wait for a queued delete to reach the store.
    async fn wait_until_gone(&self, key: &str) {
        for _ in 0..200 {
            if !self.has(key) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        panic!("{key} was never deleted");
    }

    /// Wait for the workspace's mirrored ledger to satisfy `pred`.
    async fn wait_for_ledger(&self, ws: &str, pred: impl Fn(&Value) -> bool) -> Value {
        let key = format!("docs/{ws}/blob_ledger.json");
        for _ in 0..200 {
            if let Some(bytes) = self.object(&key) {
                if let Ok(ledger) = serde_json::from_slice::<Value>(&bytes) {
                    if pred(&ledger) {
                        return ledger;
                    }
                }
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        panic!(
            "the ledger at {key} never matched; it is {:?}",
            self.object(&key).map(String::from_utf8)
        );
    }

    /// A ListObjectsV2 page: keys under `prefix`, after the continuation
    /// token (the last key of the previous page).
    fn list(&self, q: &HashMap<String, String>) -> String {
        let prefix = q.get("prefix").cloned().unwrap_or_default();
        let after = q.get("continuation-token").cloned();
        let state = self.state.lock().unwrap();
        let matching: Vec<(&String, &FakeObject)> = state
            .objects
            .iter()
            .filter(|(k, _)| k.starts_with(&prefix))
            .filter(|(k, _)| after.as_ref().map_or(true, |a| k.as_str() > a.as_str()))
            .collect();
        let page = &matching[..matching.len().min(LIST_PAGE)];
        let truncated = matching.len() > page.len();
        let mut xml = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
             <ListBucketResult xmlns=\"http://s3.amazonaws.com/doc/2006-03-01/\">\
             <Name>{BUCKET}</Name><Prefix>{prefix}</Prefix><KeyCount>{}</KeyCount>\
             <MaxKeys>{LIST_PAGE}</MaxKeys><IsTruncated>{truncated}</IsTruncated>",
            page.len()
        );
        if truncated {
            xml.push_str(&format!(
                "<NextContinuationToken>{}</NextContinuationToken>",
                page.last().unwrap().0
            ));
        }
        for (key, obj) in page {
            let modified = chrono::DateTime::from_timestamp_millis(obj.modified_ms)
                .unwrap()
                .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
            xml.push_str(&format!(
                "<Contents><Key>{key}</Key><LastModified>{modified}</LastModified>\
                 <ETag>&quot;0123&quot;</ETag><Size>{}</Size>\
                 <StorageClass>STANDARD</StorageClass></Contents>",
                obj.bytes.len()
            ));
        }
        xml.push_str("</ListBucketResult>");
        xml
    }
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

// ─────────────────────── pending reclaims across a restart ───────────────────

/// Filesystem: a reclaim pending when the relay stops still happens, a full
/// grace after it starts again.
#[tokio::test]
async fn a_pending_reclaim_survives_a_restart() {
    let mut h = Harness::start(Storage::Filesystem, limits()).await;
    let hash = h.upload(b"pending across a restart").await;
    h.put_doc("d1", &[&hash]).await;
    tokio::time::sleep(PAST_GRACE).await;
    h.put_doc("d1", &[]).await;
    assert_eq!(
        h.blob_status(&hash).await,
        StatusCode::NOT_FOUND,
        "released at once"
    );
    assert!(h.bytes_on_disk(&hash), "its bytes wait out the grace");

    // Down for longer than the grace: the reclaim still waits a full grace
    // from the restart, so a client can correct a dropped reference first.
    h.restart_after(PAST_GRACE, limits()).await;
    tokio::time::sleep(PAST_GRACE).await;
    assert!(
        h.bytes_on_disk(&hash),
        "nothing reclaims it before a client could act"
    );

    h.upload(b"an upload runs the reclaim").await;
    assert!(
        !h.bytes_on_disk(&hash),
        "the reclaim pending at the restart happens"
    );
}

/// Object storage: a delete pending when the relay stops still happens, a
/// full grace after it starts again.
#[tokio::test]
async fn a_pending_object_delete_survives_a_restart() {
    let (fake, endpoint) = FakeS3::serve().await;
    let mut h = Harness::start(Storage::S3(endpoint), limits()).await;
    let hash = h.upload(b"an object pending across a restart").await;
    let key = FakeS3::blob_key(WS, &hash);
    h.put_doc("d1", &[&hash]).await;
    tokio::time::sleep(PAST_GRACE).await;
    h.put_doc("d1", &[]).await;
    assert!(fake.has(&key), "its delete waits out the grace");

    h.restart_after(PAST_GRACE, limits()).await;
    tokio::time::sleep(PAST_GRACE).await;
    assert!(
        fake.has(&key),
        "nothing deletes it before a client could act"
    );

    h.upload(b"a finalize runs the reclaim").await;
    fake.wait_until_gone(&key).await;
}

/// Object storage, volume lost: the workspace's ledger carries the pending
/// delete, so the machine that restores the workspace still deletes it.
#[tokio::test]
async fn a_recycled_machine_still_deletes_what_was_pending() {
    let (fake, endpoint) = FakeS3::serve().await;
    let mut h = Harness::start(Storage::S3(endpoint), limits()).await;
    let hash = h.upload(b"pending when the volume went").await;
    let key = FakeS3::blob_key(WS, &hash);
    h.put_doc("d1", &[&hash]).await;
    tokio::time::sleep(PAST_GRACE).await;
    h.put_doc("d1", &[]).await;
    fake.wait_for_ledger(WS, |ledger| {
        ledger["pendingDeletes"]
            .as_array()
            .is_some_and(|p| p.iter().any(|h2| h2 == &json!(hash)))
    })
    .await;

    h.recycle(limits()).await;
    // The first request for the workspace restores its bookkeeping from the
    // ledger; the delete then waits a full grace.
    h.upload(b"the first touch restores the ledger").await;
    tokio::time::sleep(PAST_GRACE).await;
    assert!(
        fake.has(&key),
        "nothing deletes it before a client could act"
    );

    h.upload(b"a later finalize runs the reclaim").await;
    fake.wait_until_gone(&key).await;
}

// ─────────────────────── the scan for stranded files ────────────────────────

/// Objects planted in the store while the relay is down, as a lost delete
/// leaves them.
struct Planted {
    /// The workspace's own blob object, old, that nothing holds.
    stranded: String,
    /// Another, written ten minutes ago: past the grace, but it may be an
    /// upload awaiting its finalize, so younger than the scan counts.
    fresh: String,
    /// Old and held by nothing, in a workspace this relay has no
    /// bookkeeping for: never judged.
    elsewhere: String,
    /// Under the workspace's prefix but not a blob key.
    not_a_blob: String,
}

const STRANDED: &[u8] = b"stranded bytes";

fn plant(fake: &FakeS3) -> Planted {
    let planted = Planted {
        stranded: FakeS3::blob_key(WS, &sha256(STRANDED)),
        fresh: FakeS3::blob_key(WS, &sha256(b"fresh bytes")),
        elsewhere: FakeS3::blob_key(OTHER_WS, &sha256(b"elsewhere bytes")),
        not_a_blob: format!("ws/{WS}/notes.txt"),
    };
    fake.insert(&planted.stranded, STRANDED, hours_ago());
    fake.insert(&planted.fresh, b"fresh bytes", now_ms() - 10 * 60 * 1000);
    fake.insert(&planted.elsewhere, b"elsewhere bytes", hours_ago());
    fake.insert(&planted.not_a_blob, b"notes", hours_ago());
    planted
}

/// A relay on object storage whose workspace has bookkeeping: a document
/// holding one uploaded file. Returns it with that file's key.
async fn s3_workspace_holding_a_file(endpoint: String) -> (Harness, String) {
    let h = Harness::start(Storage::S3(endpoint), limits()).await;
    let held = h.upload(b"held by a document").await;
    h.put_doc("d1", &[&held]).await;
    (h, FakeS3::blob_key(WS, &held))
}

/// By default the scan reports what nothing holds and deletes nothing.
#[tokio::test]
async fn the_scan_reports_stranded_objects_and_by_default_changes_nothing() {
    let (fake, endpoint) = FakeS3::serve().await;
    let (mut h, held) = s3_workspace_holding_a_file(endpoint).await;
    h.stop().await;
    let planted = plant(&fake);

    h.start_again(limits()).await;
    let m = scan_metrics(&h.base, "log").await;
    assert_eq!(metric(&m, "relay_blob_orphan_scan_stranded_files"), 1.0);
    assert_eq!(
        metric(&m, "relay_blob_orphan_scan_stranded_bytes"),
        STRANDED.len() as f64
    );
    assert_eq!(metric(&m, "relay_blob_orphan_scan_released_files"), 0.0);
    assert_eq!(metric(&m, "relay_blob_orphan_scan_failed_workspaces"), 0.0);
    assert_eq!(metric(&m, "relay_blob_pending_reclaims"), 0.0);

    tokio::time::sleep(PAST_GRACE).await;
    h.upload(b"a finalize runs the reclaim").await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    for key in [
        &held,
        &planted.stranded,
        &planted.fresh,
        &planted.elsewhere,
        &planted.not_a_blob,
    ] {
        assert!(fake.has(key), "{key} kept");
    }
}

/// In `reclaim` mode the scan releases what nothing holds, through the grace,
/// and nothing else.
#[tokio::test]
async fn the_scan_in_reclaim_mode_releases_only_what_nothing_holds() {
    let (fake, endpoint) = FakeS3::serve().await;
    let (mut h, held) = s3_workspace_holding_a_file(endpoint).await;
    h.stop().await;
    let planted = plant(&fake);

    h.start_again(reclaiming()).await;
    let m = scan_metrics(&h.base, "reclaim").await;
    assert_eq!(metric(&m, "relay_blob_orphan_scan_stranded_files"), 1.0);
    assert_eq!(metric(&m, "relay_blob_orphan_scan_released_files"), 1.0);
    assert_eq!(
        metric(&m, "relay_blob_pending_reclaims"),
        1.0,
        "released through the grace"
    );
    assert!(fake.has(&planted.stranded), "not deleted at start-up");

    tokio::time::sleep(PAST_GRACE).await;
    h.upload(b"a finalize runs the reclaim").await;
    fake.wait_until_gone(&planted.stranded).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    for key in [
        &held,
        &planted.fresh,
        &planted.elsewhere,
        &planted.not_a_blob,
    ] {
        assert!(fake.has(key), "{key} kept");
    }
}

/// Filesystem: a blob whose reclaim a relay before DSK-64 lost stays on disk,
/// unreadable. The scan reports it, and in `reclaim` mode releases it.
#[tokio::test]
async fn the_scan_finds_a_blob_a_lost_reclaim_left_on_disk() {
    const LOST: &[u8] = b"its reclaim was lost";
    let mut h = Harness::start(Storage::Filesystem, limits()).await;
    let lost = h.upload(LOST).await;
    h.put_doc("d1", &[&lost]).await;
    tokio::time::sleep(PAST_GRACE).await;
    h.put_doc("d1", &[]).await;
    h.stop().await;
    // Lose the pending reclaim, as a restart before DSK-64 did, and make the
    // blob hours old.
    std::fs::remove_file(h.sidecar("blob_pending_reclaims.json")).expect("the reclaim was saved");
    let index_path = h.sidecar("blob_index.json");
    let mut index: Value = serde_json::from_slice(&std::fs::read(&index_path).unwrap()).unwrap();
    index[&lost]["createdAt"] = json!(hours_ago());
    std::fs::write(&index_path, serde_json::to_vec(&index).unwrap()).unwrap();

    h.start_again(limits()).await;
    let m = scan_metrics(&h.base, "log").await;
    assert_eq!(metric(&m, "relay_blob_orphan_scan_stranded_files"), 1.0);
    assert_eq!(
        metric(&m, "relay_blob_orphan_scan_stranded_bytes"),
        LOST.len() as f64
    );
    tokio::time::sleep(PAST_GRACE).await;
    h.upload(b"an upload runs the reclaim").await;
    assert!(h.bytes_on_disk(&lost), "reported, not released");

    h.restart_after(Duration::ZERO, reclaiming()).await;
    let m = scan_metrics(&h.base, "reclaim").await;
    assert_eq!(metric(&m, "relay_blob_orphan_scan_released_files"), 1.0);
    assert!(h.bytes_on_disk(&lost), "released through the grace");
    tokio::time::sleep(PAST_GRACE).await;
    h.upload(b"another upload runs the reclaim").await;
    assert!(!h.bytes_on_disk(&lost), "reclaimed");
}

/// Durable-write health is on `/metrics` where there is an object store to
/// write to, and absent where there isn't.
#[tokio::test]
async fn metrics_show_durable_write_health_only_with_an_object_store() {
    let (_fake, endpoint) = FakeS3::serve().await;
    let h = Harness::start(Storage::S3(endpoint), limits()).await;
    h.upload(b"a durable write that succeeds").await;
    let m = reqwest::get(format!("{}/metrics", h.base)).await.expect("metrics").text().await.expect("text");
    assert_eq!(metric(&m, "relay_durable_writes_failing"), 0.0);
    assert_eq!(metric(&m, "relay_durable_write_consecutive_failures"), 0.0);
    assert!(metric(&m, "relay_durable_write_last_success_timestamp_seconds") > 1.7e9, "a success was recorded");

    let fs = Harness::start(Storage::Filesystem, limits()).await;
    let m = reqwest::get(format!("{}/metrics", fs.base)).await.expect("metrics").text().await.expect("text");
    assert!(!m.contains("relay_durable_write"), "{m}");
}
