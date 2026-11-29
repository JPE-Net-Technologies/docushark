//! A restored version keeps its images and files (DSK-271).
//!
//! Blob cleanup keeps a blob while a kept version of a document refers to it,
//! so an image removed from a document comes back when the version from before
//! is restored. Before DSK-271 cleanup counted live documents only: the image
//! was released as soon as the document stopped referring to it, and the
//! restored version showed a broken image.
//!
//! The orphan grace is 0 here, so a release happens at once: these tests pin
//! the reference counting itself, not the grace.

use std::sync::Arc;

use docushark_relay::auth::WorkspaceRole;
use docushark_relay::config::{LimitsConfig, TenancyConfig, TenancyMode};
use docushark_relay::server::documents::DocumentStore;
use docushark_relay::server::protocol::{DocId, WorkspaceId};
use docushark_relay::server::{NetworkMode, ServerConfig, WebSocketServer};
use docushark_relay::sync::DocHandle;
use docushark_relay::test_support::OidcTestIssuer;
use reqwest::StatusCode;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tempfile::TempDir;

const WS: &str = "ws_version_blobs";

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
        let (base, server) = Self::relay_at(tmp.path(), &issuer).await;
        Self { base, issuer, server, _tmp: tmp }
    }

    /// Another relay on this one's data, as after a restart. Returns its base URL.
    async fn restart(&self) -> String {
        Self::relay_at(self._tmp.path(), &self.issuer).await.0
    }

    async fn relay_at(dir: &std::path::Path, issuer: &OidcTestIssuer) -> (String, Arc<WebSocketServer>) {
        let server = Arc::new(WebSocketServer::new());
        server.set_app_data_dir(dir.to_path_buf()).await;
        server.set_auth(issuer.auth_state()).await;
        server
            .set_tenancy(TenancyConfig {
                mode: TenancyMode::Shared,
                workspace_id: None,
                limits: LimitsConfig { blob_gc_grace_secs: 0, ..Default::default() },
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

        // Keep one handle for the test and leak another for the process
        // lifetime: dropping the last Arc would tear the listener down.
        let kept = server.clone();
        std::mem::forget(server);
        (base, kept)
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

    /// Upload a blob; returns its hash.
    async fn upload(&self, data: &[u8]) -> String {
        let hash = hex::encode(Sha256::digest(data));
        let resp = reqwest::Client::new()
            .post(format!("{}/api/blobs/{hash}", self.base))
            .bearer_auth(self.token())
            .body(data.to_vec())
            .send()
            .await
            .expect("upload");
        assert!(resp.status().is_success(), "upload failed: {}", resp.status());
        hash
    }

    async fn blob_status(&self, hash: &str) -> StatusCode {
        self.blob_status_at(&self.base, hash).await
    }

    async fn blob_status_at(&self, base: &str, hash: &str) -> StatusCode {
        reqwest::Client::new()
            .get(format!("{base}/api/blobs/{hash}"))
            .bearer_auth(self.token())
            .send()
            .await
            .expect("blob get")
            .status()
    }

    /// Save a document with one page `p1`, holding an image shape when `image` is given.
    async fn put_doc(&self, id: &str, image: Option<&str>) {
        let shapes = match image {
            Some(hash) => json!({ "img1": image_shape(hash) }),
            None => json!({}),
        };
        let order: Vec<&str> = if image.is_some() { vec!["img1"] } else { vec![] };
        let refs: Vec<&str> = image.into_iter().collect();
        let resp = reqwest::Client::new()
            .put(format!("{}/api/docs/{}", self.base, id))
            .bearer_auth(self.token())
            .json(&json!({
                "id": id, "name": "Diagram", "pageOrder": ["p1"], "activePageId": "p1",
                "pages": { "p1": { "id": "p1", "shapes": shapes, "shapeOrder": order } },
                "blobReferences": refs,
            }))
            .send()
            .await
            .expect("put doc");
        assert!(resp.status().is_success(), "PUT failed: {}", resp.status());
    }

    /// Keep a version of the document holding the image. REST saves never
    /// write the binary sidecar a version copies (a live session does), so
    /// write one through the store, as the editor's session would leave it.
    async fn keep_version_with(&self, id: &str, hash: &str) -> String {
        let (ws, doc) = Self::ids(id);
        let handle = DocHandle::from_decoded(yrs::Doc::new(), Some("p1".to_string()));
        handle
            .insert_shapes("p1", &[("img1".to_string(), image_shape(hash))])
            .expect("insert image shape");
        let store = self.store().await;
        store.persist_ydoc_binary(&ws, &doc, &handle.encode_binary(1)).expect("persist sidecar");
        store.push_recovery_point(&ws, &doc);
        store
            .list_recovery_points(&ws, &doc)
            .first()
            .map(|p| p.id.clone())
            .expect("a kept version")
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

    async fn get_doc(&self, id: &str) -> Value {
        reqwest::Client::new()
            .get(format!("{}/api/docs/{}", self.base, id))
            .bearer_auth(self.token())
            .send()
            .await
            .expect("get doc")
            .json()
            .await
            .expect("doc json")
    }

    async fn delete_doc(&self, id: &str) {
        let resp = reqwest::Client::new()
            .delete(format!("{}/api/docs/{}", self.base, id))
            .bearer_auth(self.token())
            .send()
            .await
            .expect("delete doc");
        assert!(resp.status().is_success(), "DELETE failed: {}", resp.status());
    }
}

fn image_shape(hash: &str) -> Value {
    json!({
        "id": "img1", "type": "image", "x": 100, "y": 100, "width": 80, "height": 60,
        "blobRef": hash,
    })
}

/// The issue's case: an image is removed from a document, then the version
/// from before is restored. The image still downloads, and the restored
/// document refers to it.
#[tokio::test]
async fn an_image_removed_since_a_version_comes_back_when_the_version_is_restored() {
    let h = Harness::start().await;
    let image = h.upload(b"the diagram's image").await;
    h.put_doc("doc-img", Some(&image)).await;
    let point = h.keep_version_with("doc-img", &image).await;

    // The image is removed. A kept version still refers to it, so it stays;
    // before DSK-271 it was released here.
    h.put_doc("doc-img", None).await;
    assert_eq!(h.blob_status(&image).await, StatusCode::OK, "kept while a version refers to it");

    let (status, body) = h.restore("doc-img", &point).await;
    assert_eq!(status, StatusCode::OK, "restore failed: {body}");
    let new_id = body["newDocId"].as_str().expect("newDocId").to_string();

    let restored = h.get_doc(&new_id).await;
    assert_eq!(restored["pages"]["p1"]["shapes"]["img1"]["blobRef"], image, "the image shape is back: {restored}");
    assert_eq!(h.blob_status(&image).await, StatusCode::OK, "and its image downloads");
}

/// A version is the only thing keeping an image: deleting the document (and
/// with it its versions) releases it.
#[tokio::test]
async fn deleting_the_document_lets_go_of_what_its_versions_kept() {
    let h = Harness::start().await;
    let image = h.upload(b"an image only a version keeps").await;
    h.put_doc("doc-gone", Some(&image)).await;
    h.keep_version_with("doc-gone", &image).await;
    h.put_doc("doc-gone", None).await;
    assert_eq!(h.blob_status(&image).await, StatusCode::OK);

    h.delete_doc("doc-gone").await;
    assert_eq!(h.blob_status(&image).await, StatusCode::NOT_FOUND, "released with the document's versions");
}

/// A version kept after a restore still keeps its images: the restored
/// document inherits its source's versions, and their references with them.
#[tokio::test]
async fn the_restored_documents_versions_keep_their_images_too() {
    let h = Harness::start().await;
    let image = h.upload(b"an image in an older version").await;
    h.put_doc("doc-older", Some(&image)).await;
    let point = h.keep_version_with("doc-older", &image).await;
    h.put_doc("doc-older", None).await;

    let (status, body) = h.restore("doc-older", &point).await;
    assert_eq!(status, StatusCode::OK, "restore failed: {body}");
    let new_id = body["newDocId"].as_str().expect("newDocId").to_string();

    // The image is removed from the restored document too: its inherited
    // version still refers to it.
    h.put_doc(&new_id, None).await;
    assert_eq!(h.blob_status(&image).await, StatusCode::OK, "kept by the version the restore carried over");
}

/// Versions kept before this change have no record of what they refer to: the
/// first start after the upgrade reads them, before its sweep, so the sweep
/// keeps their images.
#[tokio::test]
async fn versions_kept_before_the_upgrade_are_read_at_startup() {
    let h = Harness::start().await;
    let image = h.upload(b"an image from before the upgrade").await;
    h.put_doc("doc-old", Some(&image)).await;
    h.keep_version_with("doc-old", &image).await;
    h.put_doc("doc-old", None).await;

    // As before the upgrade: no record of what the versions refer to.
    std::fs::remove_file(h._tmp.path().join("relay_documents").join("blob_version_refs.json"))
        .expect("the version-reference record exists");

    let restarted = h.restart().await;
    assert_eq!(
        h.blob_status_at(&restarted, &image).await,
        StatusCode::OK,
        "the startup sweep kept the image a version refers to"
    );
}
