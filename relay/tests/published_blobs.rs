//! A published copy keeps its images and files (DSK-296).
//!
//! A published copy reads the workspace's own blobs: its manifest lists their
//! keys, and nothing is copied. Blob cleanup keeps a blob while a published
//! copy lists it, as it does while a kept version refers to it (DSK-271), so
//! an image removed from a document stays in the copy published before. Before
//! DSK-296 cleanup counted documents and kept versions only: the image was
//! released as soon as the document dropped it, and the published copy showed
//! a broken image.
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

const WS: &str = "ws_published_blobs";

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

    /// Save a document with one page `p1` holding one image shape per hash.
    async fn put_doc(&self, id: &str, images: &[&str]) {
        let shapes: serde_json::Map<String, Value> = images
            .iter()
            .enumerate()
            .map(|(i, hash)| (format!("img{i}"), image_shape(&format!("img{i}"), hash)))
            .collect();
        let order: Vec<String> = (0..images.len()).map(|i| format!("img{i}")).collect();
        let resp = reqwest::Client::new()
            .put(format!("{}/api/docs/{}", self.base, id))
            .bearer_auth(self.token())
            .json(&json!({
                "id": id, "name": "Diagram", "pageOrder": ["p1"], "activePageId": "p1",
                "pages": { "p1": { "id": "p1", "shapes": shapes, "shapeOrder": order } },
                "blobReferences": images,
            }))
            .send()
            .await
            .expect("put doc");
        assert!(resp.status().is_success(), "PUT failed: {}", resp.status());
    }

    async fn publish(&self, id: &str) {
        let resp = reqwest::Client::new()
            .post(format!("{}/api/docs/{}/publish", self.base, id))
            .bearer_auth(self.token())
            .send()
            .await
            .expect("publish");
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        assert!(status.is_success(), "publish failed: {status} {body}");
    }

    async fn unpublish(&self, id: &str) {
        let resp = reqwest::Client::new()
            .delete(format!("{}/api/docs/{}/publish", self.base, id))
            .bearer_auth(self.token())
            .send()
            .await
            .expect("unpublish");
        assert!(resp.status().is_success(), "unpublish failed: {}", resp.status());
    }

    /// The hashes the published copy's manifest lists, read off the volume.
    async fn manifest_blobs(&self, id: &str) -> Vec<String> {
        let (ws, doc) = Self::ids(id);
        let path = self.store().await.public_manifest_path(&ws, &doc);
        let manifest: Value =
            serde_json::from_str(&std::fs::read_to_string(path).expect("manifest on disk")).expect("manifest json");
        let mut hashes: Vec<String> =
            manifest["blobs"].as_object().expect("blobs map").keys().cloned().collect();
        hashes.sort();
        hashes
    }

    /// Keep a version of the document holding the image. REST saves never
    /// write the binary sidecar a version copies (a live session does), so
    /// write one through the store, as the editor's session would leave it.
    async fn keep_version_with(&self, id: &str, hash: &str) -> String {
        let (ws, doc) = Self::ids(id);
        let handle = DocHandle::from_decoded(yrs::Doc::new(), Some("p1".to_string()));
        handle
            .insert_shapes("p1", &[("img0".to_string(), image_shape("img0", hash))])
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

fn image_shape(id: &str, hash: &str) -> Value {
    json!({
        "id": id, "type": "image", "x": 100, "y": 100, "width": 80, "height": 60,
        "blobRef": hash,
    })
}

/// The issue's case: an image is removed from a published document. The
/// published copy still lists it, so it stays; before DSK-296 it was released
/// here and the copy showed a broken image.
#[tokio::test]
async fn a_published_copy_keeps_an_image_its_document_removed() {
    let h = Harness::start().await;
    let image = h.upload(b"an image in the published copy").await;
    h.put_doc("doc-pub", &[&image]).await;
    h.publish("doc-pub").await;
    assert_eq!(h.manifest_blobs("doc-pub").await, vec![image.clone()], "the copy lists the image");

    h.put_doc("doc-pub", &[]).await;
    assert_eq!(h.blob_status(&image).await, StatusCode::OK, "kept while the published copy lists it");
}

/// Unpublishing ends the copy: an image only it still listed is released.
#[tokio::test]
async fn unpublishing_lets_go_of_what_only_the_published_copy_kept() {
    let h = Harness::start().await;
    let image = h.upload(b"an image only the published copy keeps").await;
    h.put_doc("doc-unpub", &[&image]).await;
    h.publish("doc-unpub").await;
    h.put_doc("doc-unpub", &[]).await;
    assert_eq!(h.blob_status(&image).await, StatusCode::OK);

    h.unpublish("doc-unpub").await;
    assert_eq!(h.blob_status(&image).await, StatusCode::NOT_FOUND, "released with the published copy");
}

/// Republishing replaces the copy: an image the new copy no longer lists is
/// released, and one it still lists stays.
#[tokio::test]
async fn republishing_without_an_image_lets_it_go() {
    let h = Harness::start().await;
    let dropped = h.upload(b"an image the document drops").await;
    let kept = h.upload(b"an image the document keeps").await;
    h.put_doc("doc-repub", &[&dropped, &kept]).await;
    h.publish("doc-repub").await;
    h.put_doc("doc-repub", &[&kept]).await;
    assert_eq!(h.blob_status(&dropped).await, StatusCode::OK, "the first copy still lists it");

    h.publish("doc-repub").await;
    assert_eq!(h.blob_status(&dropped).await, StatusCode::NOT_FOUND, "the new copy doesn't list it");
    assert_eq!(h.blob_status(&kept).await, StatusCode::OK);
}

/// Deleting a published document ends its copy too (JP-470), and with it what
/// the copy kept.
#[tokio::test]
async fn deleting_a_published_document_lets_go_of_its_copys_images() {
    let h = Harness::start().await;
    let image = h.upload(b"an image in a deleted document's copy").await;
    h.put_doc("doc-del", &[&image]).await;
    h.publish("doc-del").await;
    h.put_doc("doc-del", &[]).await;
    assert_eq!(h.blob_status(&image).await, StatusCode::OK);

    h.delete_doc("doc-del").await;
    assert_eq!(h.blob_status(&image).await, StatusCode::NOT_FOUND, "released with the document's copy");
}

/// A restore carries the published copy to the restored document (JP-470).
/// The carried copy keeps the images it lists, though the restored version
/// has none of them, and lets them go when it's unpublished.
#[tokio::test]
async fn a_restore_carries_the_published_copys_images_with_it() {
    let h = Harness::start().await;
    let in_copy = h.upload(b"an image only the published copy has").await;
    let in_version = h.upload(b"an image in the version restored").await;
    h.put_doc("doc-carry", &[&in_version]).await;
    let point = h.keep_version_with("doc-carry", &in_version).await;
    h.put_doc("doc-carry", &[&in_copy]).await;
    h.publish("doc-carry").await;
    h.put_doc("doc-carry", &[&in_version]).await;
    assert_eq!(h.blob_status(&in_copy).await, StatusCode::OK, "kept by the published copy");

    let (status, body) = h.restore("doc-carry", &point).await;
    assert_eq!(status, StatusCode::OK, "restore failed: {body}");
    assert_eq!(body["publishCarried"], true, "the publication moved to the restored document: {body}");
    let new_id = body["newDocId"].as_str().expect("newDocId").to_string();
    assert_eq!(h.manifest_blobs(&new_id).await, vec![in_copy.clone()], "the carried copy lists the image");
    assert_eq!(h.blob_status(&in_copy).await, StatusCode::OK, "kept by the carried copy");

    h.unpublish(&new_id).await;
    assert_eq!(h.blob_status(&in_copy).await, StatusCode::NOT_FOUND, "released with the carried copy");
}

/// Copies published before this change have no record of what they list: the
/// first start after the upgrade reads their manifests, before its sweep, so
/// the sweep keeps their images.
#[tokio::test]
async fn published_copies_from_before_the_upgrade_are_read_at_startup() {
    let h = Harness::start().await;
    let image = h.upload(b"an image published before the upgrade").await;
    h.put_doc("doc-old", &[&image]).await;
    h.publish("doc-old").await;
    h.put_doc("doc-old", &[]).await;

    // As before the upgrade: no record of what published copies list.
    std::fs::remove_file(h._tmp.path().join("relay_documents").join("blob_published_refs.json"))
        .expect("the published-reference record exists");

    let restarted = h.restart().await;
    assert_eq!(
        h.blob_status_at(&restarted, &image).await,
        StatusCode::OK,
        "the startup sweep kept the image the published copy lists"
    );
}

/// A workspace whose published registry isn't loaded at startup (on a machine
/// that hasn't restored it) is unknown, not empty: what its copies are
/// recorded as holding stays held.
#[tokio::test]
async fn a_workspace_whose_registry_isnt_loaded_keeps_its_copies_held() {
    let h = Harness::start().await;
    let image = h.upload(b"an image in an unloaded workspace's copy").await;
    h.put_doc("doc-cold", &[&image]).await;
    h.publish("doc-cold").await;
    h.put_doc("doc-cold", &[]).await;

    // The registry isn't on this machine: startup can't tell which
    // publications still exist.
    let registry = h._tmp.path().join("relay_documents").join("workspaces").join(WS).join("published.json");
    std::fs::remove_file(registry).expect("the published registry exists");

    let restarted = h.restart().await;
    assert_eq!(
        h.blob_status_at(&restarted, &image).await,
        StatusCode::OK,
        "the recorded hold survives a startup that doesn't know the workspace"
    );
}
