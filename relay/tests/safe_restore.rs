//! A safe restore (DSK-270).
//!
//! Restoring a version makes a new document from it and retires the original.
//! These tests pin what makes that safe: what the original held at the time
//! of the restore is kept as a version of the new document; a retry returns the
//! first result instead of making another copy; two restores at once make one
//! copy; and if the original can't be retired, nothing changes.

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

/// What the document held when it was restored becomes a version of the new
/// document. Here the original's latest state (edits saved since the version
/// being restored was taken, with no version of their own yet) must be among
/// the restored document's versions. Before DSK-270 it was lost.
#[tokio::test]
async fn a_restore_keeps_what_the_original_held_as_a_version() {
    let h = Harness::start().await;
    h.put_doc("doc-draft").await;
    let point = h.seed_version("doc-draft").await;

    // Edits after the version was taken: saved, not yet a version.
    let (ws, doc) = Harness::ids("doc-draft");
    let latest = sidecar(Some("written after the panel opened"));
    h.store().await.persist_ydoc_binary(&ws, &doc, &latest).expect("persist latest");

    let (status, body) = h.restore("doc-draft", &point).await;
    assert_eq!(status, StatusCode::OK, "restore failed: {body}");
    let new_id = body["newDocId"].as_str().expect("newDocId").to_string();

    let store = h.store().await;
    let (_, new_doc) = Harness::ids(&new_id);
    let kept = store
        .list_recovery_points(&ws, &new_doc)
        .iter()
        .any(|p| store.read_recovery_point(&ws, &new_doc, &p.id).as_deref() == Some(latest.as_slice()));
    assert!(kept, "the original's latest state is a version of the restored document");
}

/// A retry (a dropped connection, a double click) returns the first result
/// and makes no second copy. Before DSK-270 the original was gone by then, so
/// a retry answered 404 and the person couldn't tell the restore had worked.
#[tokio::test]
async fn a_retried_restore_returns_the_first_result() {
    let h = Harness::start().await;
    h.put_doc("doc-draft").await;
    let point = h.seed_version("doc-draft").await;

    let (first_status, first) = h.restore("doc-draft", &point).await;
    assert_eq!(first_status, StatusCode::OK, "restore failed: {first}");
    let (again_status, again) = h.restore("doc-draft", &point).await;
    assert_eq!(again_status, StatusCode::OK, "retry answered {again_status}: {again}");
    assert_eq!(again["newDocId"], first["newDocId"], "the retry returns the first copy");

    let restored = h.names().await.into_iter().filter(|n| n.ends_with("(Restored)")).count();
    assert_eq!(restored, 1, "one restored document");
}

/// Two restores of a document at once make one copy. The other is refused
/// while the first runs (409), or, if it arrives after, returns its result.
#[tokio::test]
async fn two_restores_at_once_make_one_copy() {
    let h = Harness::start().await;
    h.put_doc("doc-draft").await;
    let point = h.seed_version("doc-draft").await;

    let (a, b) = tokio::join!(h.restore("doc-draft", &point), h.restore("doc-draft", &point));
    let mut copies = Vec::new();
    for (status, body) in [&a, &b] {
        match *status {
            StatusCode::OK => copies.push(body["newDocId"].clone()),
            StatusCode::CONFLICT => {}
            other => panic!("unexpected answer {other}: {body}"),
        }
    }
    assert!(!copies.is_empty(), "one of them restored");
    assert!(copies.windows(2).all(|w| w[0] == w[1]), "both name the same copy: {copies:?}");
    let restored = h.names().await.into_iter().filter(|n| n.ends_with("(Restored)")).count();
    assert_eq!(restored, 1, "one restored document");
}

/// If the original can't be retired, the restore is undone: the copy is
/// removed and the original stays. Before DSK-270 a failed delete was ignored
/// and both documents stayed live.
#[tokio::test]
async fn a_restore_whose_original_cant_be_retired_changes_nothing() {
    let h = Harness::start().await;
    h.put_doc("doc-draft").await;
    let point = h.seed_version("doc-draft").await;
    let (ws, doc) = Harness::ids("doc-draft");
    h.store().await.fail_next_delete(&ws, &doc);

    let (status, body) = h.restore("doc-draft", &point).await;
    assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR, "the restore reports failure: {body}");

    let names = h.names().await;
    assert!(names.iter().any(|n| n == "Draft"), "the original is still there: {names:?}");
    assert!(!names.iter().any(|n| n.ends_with("(Restored)")), "no copy is left behind: {names:?}");
    assert!(h.store().await.get_metadata(&ws, &doc).is_some(), "the original is intact");

    // A later restore works, now that nothing is in the way.
    let (status, body) = h.restore("doc-draft", &point).await;
    assert_eq!(status, StatusCode::OK, "a later restore works: {body}");
}
