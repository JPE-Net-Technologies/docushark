//! DSK-269 — a delete reaches the people who have the document open.
//!
//! The relay announces a delete with a Deleted DOC_EVENT, to the members who
//! could read the document. The store has dropped the document's metadata by
//! the time the event goes out, so the readers are worked out from a copy taken
//! before the delete. These tests connect a reader (Carol, shared with) and a
//! member without access (Bob) and check who hears of a REST delete, an agent's
//! delete and a restore; and that a write to a deleted document is answered
//! with ERR_DELETED rather than dropped without a word.

use std::sync::Arc;
use std::time::Duration;

use docushark_relay::auth::WorkspaceRole;
use docushark_relay::config::{TenancyConfig, TenancyMode};
use docushark_relay::server::protocol::{
    encode_message, DocId, WorkspaceId, MESSAGE_AUTH, MESSAGE_AUTH_RESPONSE, MESSAGE_DOC_EVENT,
    MESSAGE_ERROR, MESSAGE_JOIN_DOC, MESSAGE_SYNC, PROTOCOL_VERSION,
};
use docushark_relay::server::{NetworkMode, ServerConfig, WebSocketServer};
use docushark_relay::test_support::OidcTestIssuer;
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tempfile::TempDir;
use tokio_tungstenite::tungstenite::Message as WsMessage;

const WS: &str = "ws_deletes";

type Socket =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

struct Harness {
    base: String,
    ws_base: String,
    issuer: OidcTestIssuer,
    server: Arc<WebSocketServer>,
    _tmp: TempDir,
}

impl Harness {
    /// A shared-tenancy relay (several people in one workspace) with private
    /// documents enforced, as in Cloud.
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
        let ws_base = bound.clone();
        let base = bound
            .strip_prefix("ws://")
            .map(|rest| format!("http://{rest}"))
            .unwrap_or(bound);

        // Keep one handle for the test and leak another for the process
        // lifetime: dropping the last Arc would tear the listener down.
        let kept = server.clone();
        std::mem::forget(server);

        Self { base, ws_base, issuer, server: kept, _tmp: tmp }
    }

    fn token(&self, sub: &str, role: WorkspaceRole) -> String {
        self.issuer.mint(sub, WS, role)
    }

    /// Create a document as its owner, with one empty page `p1`: the
    /// scaffold a restored version's shapes are merged onto.
    async fn put_doc(&self, owner: &str, id: &str, name: &str) {
        let resp = reqwest::Client::new()
            .put(format!("{}/api/docs/{}", self.base, id))
            .bearer_auth(self.token(owner, WorkspaceRole::Owner))
            .json(&json!({
                "id": id, "name": name, "pageOrder": ["p1"], "activePageId": "p1",
                "pages": { "p1": { "id": "p1", "shapes": {}, "shapeOrder": [] } }
            }))
            .send()
            .await
            .expect("put doc");
        assert!(resp.status().is_success(), "PUT failed: {}", resp.status());
    }

    /// Share with everyone in one request: the endpoint replaces the list.
    async fn share(&self, owner: &str, doc_id: &str, with: &[(&str, &str)]) {
        let shares: Vec<Value> = with
            .iter()
            .map(|(user, permission)| {
                json!({ "userId": user, "userName": user, "permission": permission, "sharedAt": 0 })
            })
            .collect();
        let resp = reqwest::Client::new()
            .post(format!("{}/api/docs/{}/share", self.base, doc_id))
            .bearer_auth(self.token(owner, WorkspaceRole::Owner))
            .json(&json!({ "shares": shares }))
            .send()
            .await
            .expect("share");
        assert!(resp.status().is_success(), "share failed: {}", resp.status());
    }

    async fn delete_doc(&self, owner: &str, doc_id: &str) {
        let resp = reqwest::Client::new()
            .delete(format!("{}/api/docs/{}", self.base, doc_id))
            .bearer_auth(self.token(owner, WorkspaceRole::Owner))
            .send()
            .await
            .expect("delete doc");
        assert!(resp.status().is_success(), "delete failed: {}", resp.status());
    }

    /// Connect and sign in, as an open editor sits in the workspace.
    async fn connect(&self, sub: &str, role: WorkspaceRole) -> Socket {
        let url = format!("{}/ws?protocolVersion={}", self.ws_base, PROTOCOL_VERSION);
        let (mut ws, _) = tokio_tungstenite::connect_async(&url).await.expect("ws connect");
        let auth = encode_message(MESSAGE_AUTH, &self.token(sub, role)).expect("encode auth");
        ws.send(WsMessage::Binary(auth)).await.expect("send auth");
        loop {
            let msg = tokio::time::timeout(Duration::from_secs(5), ws.next())
                .await
                .expect("auth timeout")
                .expect("ws stream")
                .expect("ws msg");
            if let WsMessage::Binary(data) = msg {
                if data.first() == Some(&MESSAGE_AUTH_RESPONSE) {
                    let payload: Value = serde_json::from_slice(&data[1..]).expect("auth json");
                    assert_eq!(payload["success"], json!(true), "auth failed for {sub}");
                    return ws;
                }
            }
        }
    }

    /// Open the document on this connection, as an editor window does.
    async fn join(&self, ws: &mut Socket, doc_id: &str) {
        let join = encode_message(MESSAGE_JOIN_DOC, &json!({ "docId": doc_id, "requestId": "j1" }))
            .expect("encode join");
        ws.send(WsMessage::Binary(join)).await.expect("send join");
        // Let the join's sync traffic go by before the test acts.
        drain(ws, Duration::from_millis(400)).await;
    }
}

/// Read and discard whatever arrives for `window`.
async fn drain(ws: &mut Socket, window: Duration) {
    let deadline = tokio::time::Instant::now() + window;
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return;
        }
        match tokio::time::timeout(remaining, ws.next()).await {
            Ok(Some(Ok(_))) => continue,
            _ => return,
        }
    }
}

/// How many Deleted events naming `doc_id` reach `ws` before `deadline`.
async fn deletions_heard(ws: &mut Socket, doc_id: &str, deadline: tokio::time::Instant) -> usize {
    let mut heard = 0;
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return heard;
        }
        match tokio::time::timeout(remaining, ws.next()).await {
            Ok(Some(Ok(WsMessage::Binary(data)))) if data.first() == Some(&MESSAGE_DOC_EVENT) => {
                let event: Value = serde_json::from_slice(&data[1..]).unwrap_or_else(|_| json!({}));
                if event["eventType"] == "deleted" && event["docId"] == doc_id {
                    heard += 1;
                }
            }
            Ok(Some(Ok(_))) => continue,
            _ => return heard,
        }
    }
}

/// What one socket heard about a document before a deadline.
#[derive(Debug, Default, PartialEq)]
struct Heard {
    deleted: usize,
    updated: usize,
    sync_updates: usize,
}

async fn heard_about(ws: &mut Socket, doc_id: &str, deadline: tokio::time::Instant) -> Heard {
    let mut got = Heard::default();
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return got;
        }
        match tokio::time::timeout(remaining, ws.next()).await {
            Ok(Some(Ok(WsMessage::Binary(data)))) => match data.first() {
                Some(&MESSAGE_DOC_EVENT) => {
                    let event: Value = serde_json::from_slice(&data[1..]).unwrap_or_else(|_| json!({}));
                    if event["docId"] == doc_id {
                        if event["eventType"] == "deleted" {
                            got.deleted += 1;
                        }
                        if event["eventType"] == "updated" {
                            got.updated += 1;
                        }
                    }
                }
                // A sync message whose first varint is 2 is an update.
                Some(&MESSAGE_SYNC) if data.get(1) == Some(&2) => got.sync_updates += 1,
                _ => {}
            },
            Ok(Some(Ok(_))) => continue,
            _ => return got,
        }
    }
}

/// Read Carol's and Bob's sockets over the same window, at once: reading one
/// after the other would leave the second no time, and pass by never looking.
async fn who_heard(carol: &mut Socket, bob: &mut Socket, doc_id: &str) -> (usize, usize) {
    let deadline = tokio::time::Instant::now() + Duration::from_millis(1500);
    tokio::join!(
        deletions_heard(carol, doc_id, deadline),
        deletions_heard(bob, doc_id, deadline),
    )
}

#[tokio::test]
async fn a_rest_delete_reaches_the_documents_readers_and_no_one_else() {
    let h = Harness::start().await;
    h.put_doc("alice", "doc-plan", "Plan").await;
    h.share("alice", "doc-plan", &[("carol", "view")]).await;

    // Carol has the document open; Bob sits in the workspace without access.
    let mut carol = h.connect("carol", WorkspaceRole::Member).await;
    h.join(&mut carol, "doc-plan").await;
    let mut bob = h.connect("bob", WorkspaceRole::Member).await;

    h.delete_doc("alice", "doc-plan").await;

    let (to_carol, to_bob) = who_heard(&mut carol, &mut bob, "doc-plan").await;
    assert_eq!(to_carol, 1, "a reader with the document open must hear of its deletion");
    assert_eq!(to_bob, 0, "a member who couldn't read the document must not hear of it");
}

#[tokio::test]
async fn a_rest_delete_reaches_a_reader_with_only_the_library_open() {
    let h = Harness::start().await;
    h.put_doc("alice", "doc-notes", "Notes").await;
    h.share("alice", "doc-notes", &[("carol", "view")]).await;

    // Carol has not opened it: her library lists it, and must stop listing it.
    let mut carol = h.connect("carol", WorkspaceRole::Member).await;
    let mut bob = h.connect("bob", WorkspaceRole::Member).await;

    h.delete_doc("alice", "doc-notes").await;

    let (to_carol, to_bob) = who_heard(&mut carol, &mut bob, "doc-notes").await;
    assert_eq!(to_carol, 1, "a reader must hear of the deletion without having it open");
    assert_eq!(to_bob, 0, "a member who couldn't read the document must not hear of it");
}

/// The MCP `delete_document` tool reads the metadata, deletes, then calls the
/// sink wired in `main.rs`, which runs `after_mcp_doc_deleted`. This drives
/// that sequence against the running server (the tool's half, handing the
/// metadata to the sink, is covered in `src/mcp/tools.rs`).
#[tokio::test]
async fn an_agents_delete_reaches_the_documents_readers_and_no_one_else() {
    let h = Harness::start().await;
    h.put_doc("alice", "doc-agent", "Agent notes").await;
    h.share("alice", "doc-agent", &[("carol", "edit")]).await;

    let mut carol = h.connect("carol", WorkspaceRole::Member).await;
    h.join(&mut carol, "doc-agent").await;
    let mut bob = h.connect("bob", WorkspaceRole::Member).await;

    let ws = WorkspaceId::from_configured(WS).expect("workspace id");
    let id = DocId::from_http_path("doc-agent".to_string()).expect("doc id");
    let store = h.server.get_doc_store().await.expect("doc store");
    let former = store.get_metadata(&ws, &id);
    assert!(store.delete_document(&ws, &id).expect("delete"), "the document existed");
    h.server.after_mcp_doc_deleted(&ws, &id, former).await;

    let (to_carol, to_bob) = who_heard(&mut carol, &mut bob, "doc-agent").await;
    assert_eq!(to_carol, 1, "a reader must hear of an agent's delete");
    assert_eq!(to_bob, 0, "a member who couldn't read the document must not hear of it");
}

/// A restore puts an earlier version back into the same document (DSK-43), so
/// nobody hears that it's gone. Whoever has it open gets the change as one
/// edit, and its readers' document lists hear that it changed.
#[tokio::test]
async fn a_restore_in_place_reaches_readers_as_a_change_not_a_deletion() {
    let h = Harness::start().await;
    h.put_doc("alice", "doc-draft", "Draft").await;
    h.share("alice", "doc-draft", &[("carol", "view"), ("dave", "view")]).await;

    // A version to restore. REST saves never write the binary sidecar a
    // version copies (a live session does), so seed one through the store,
    // built with the real envelope, as the other restore tests do.
    let ws = WorkspaceId::from_configured(WS).expect("workspace id");
    let id = DocId::from_http_path("doc-draft".to_string()).expect("doc id");
    let store = h.server.get_doc_store().await.expect("doc store");
    let sidecar = docushark_relay::sync::DocHandle::from_decoded(yrs::Doc::new(), Some("p1".to_string()))
        .encode_binary(1);
    store.persist_ydoc_binary(&ws, &id, &sidecar).expect("persist sidecar");
    store.push_recovery_point(&ws, &id);

    let alice = h.token("alice", WorkspaceRole::Owner);
    let client = reqwest::Client::new();
    let points: Value = client
        .get(format!("{}/api/docs/doc-draft/recovery", h.base))
        .bearer_auth(&alice)
        .send()
        .await
        .expect("list versions")
        .json()
        .await
        .expect("versions json");
    let point_id = points["recoveryPoints"]
        .as_array()
        .and_then(|a| a.first())
        .and_then(|p| p["id"].as_str())
        .map(str::to_string)
        .unwrap_or_else(|| panic!("no version to restore: {points}"));

    // Carol has the old document open; Dave only lists it in his library.
    let mut carol = h.connect("carol", WorkspaceRole::Member).await;
    h.join(&mut carol, "doc-draft").await;
    let mut dave = h.connect("dave", WorkspaceRole::Member).await;
    let mut bob = h.connect("bob", WorkspaceRole::Member).await;

    let restored = client
        .post(format!("{}/api/docs/doc-draft/recovery/{}/restore", h.base, point_id))
        .bearer_auth(&alice)
        .send()
        .await
        .expect("restore");
    let status = restored.status();
    let ack: Value = restored.json().await.expect("restore ack");
    assert!(status.is_success(), "restore failed: {status}: {ack}");
    assert_eq!(ack["newDocId"], "doc-draft", "the document keeps its id");

    let deadline = tokio::time::Instant::now() + Duration::from_millis(1500);
    let (to_carol, to_dave, to_bob) = tokio::join!(
        heard_about(&mut carol, "doc-draft", deadline),
        heard_about(&mut dave, "doc-draft", deadline),
        heard_about(&mut bob, "doc-draft", deadline),
    );
    assert_eq!(
        to_carol,
        Heard { deleted: 0, updated: 1, sync_updates: 1 },
        "a reader with the document open gets the change as one edit, and nothing says it's gone"
    );
    assert_eq!(
        to_dave,
        Heard { deleted: 0, updated: 1, sync_updates: 0 },
        "a reader with only the library open hears that it changed"
    );
    assert_eq!(to_bob, Heard::default(), "a member who couldn't read the document hears nothing");
}

/// An editor still joined to a document deleted from elsewhere keeps sending
/// edits. They are refused, and the relay says why, so the editor moves its
/// copy to Trash and leaves instead of typing into nothing.
#[tokio::test]
async fn a_write_to_a_deleted_document_is_answered_with_err_deleted() {
    let h = Harness::start().await;
    h.put_doc("alice", "doc-gone", "Gone").await;
    h.share("alice", "doc-gone", &[("carol", "edit")]).await;

    let mut carol = h.connect("carol", WorkspaceRole::Member).await;
    h.join(&mut carol, "doc-gone").await;

    h.delete_doc("alice", "doc-gone").await;
    drain(&mut carol, Duration::from_millis(300)).await;

    // An empty yrs update: the only thing that can refuse it is the relay.
    carol
        .send(WsMessage::Binary(vec![MESSAGE_SYNC, 2, 0, 0]))
        .await
        .expect("send update");

    let deadline = tokio::time::Instant::now() + Duration::from_millis(1500);
    let mut told = false;
    while !told {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            break;
        }
        match tokio::time::timeout(remaining, carol.next()).await {
            Ok(Some(Ok(WsMessage::Binary(data)))) if data.first() == Some(&MESSAGE_ERROR) => {
                let payload: Value = serde_json::from_slice(&data[1..]).unwrap_or_else(|_| json!({}));
                told = payload["error"] == "ERR_DELETED";
            }
            Ok(Some(Ok(_))) => continue,
            _ => break,
        }
    }
    assert!(told, "a write to a deleted document must be answered with ERR_DELETED");
}

/// A deleted id answers 410 Gone, as a write to it does, so a client can tell
/// "deleted" from "not here" (a cold index also answers 404) and move its copy
/// to Trash only on the former.
#[tokio::test]
async fn reading_a_deleted_document_answers_gone() {
    let h = Harness::start().await;
    h.put_doc("alice", "doc-old", "Old").await;
    h.share("alice", "doc-old", &[("carol", "view")]).await;
    h.delete_doc("alice", "doc-old").await;

    let get = |id: &'static str| {
        let url = format!("{}/api/docs/{}", h.base, id);
        let token = h.token("carol", WorkspaceRole::Member);
        async move { reqwest::Client::new().get(url).bearer_auth(token).send().await.expect("get").status() }
    };
    assert_eq!(get("doc-old").await, reqwest::StatusCode::GONE, "a deleted document answers 410");
    assert_eq!(get("doc-never").await, reqwest::StatusCode::NOT_FOUND, "an unknown id still answers 404");
}

/// Deleting a document that was deleted meanwhile answers 410 too, so a client
/// can tell its document went from "not here", and keep its copy as for any
/// document deleted elsewhere. It used to answer 404, from the permission
/// check, which finds no metadata for a deleted id.
#[tokio::test]
async fn deleting_a_deleted_document_answers_gone() {
    let h = Harness::start().await;
    h.put_doc("alice", "doc-old", "Old").await;
    h.put_doc("alice", "doc-live", "Live").await;
    h.share("alice", "doc-old", &[("carol", "view")]).await;
    h.share("alice", "doc-live", &[("carol", "view")]).await;
    h.delete_doc("alice", "doc-old").await;

    let delete = |sub: &'static str, role: WorkspaceRole, id: &'static str| {
        let url = format!("{}/api/docs/{}", h.base, id);
        let token = h.token(sub, role);
        async move { reqwest::Client::new().delete(url).bearer_auth(token).send().await.expect("delete").status() }
    };
    assert_eq!(delete("alice", WorkspaceRole::Owner, "doc-old").await, reqwest::StatusCode::GONE, "its owner, again");
    assert_eq!(delete("carol", WorkspaceRole::Member, "doc-old").await, reqwest::StatusCode::GONE, "a reader of it");
    assert_eq!(
        delete("alice", WorkspaceRole::Owner, "doc-never").await,
        reqwest::StatusCode::NOT_FOUND,
        "an unknown id still answers 404"
    );
    // Unchanged: a live document a reader may not delete is still refused.
    let refused = delete("carol", WorkspaceRole::Member, "doc-live").await;
    assert!(refused.is_client_error() && refused != reqwest::StatusCode::GONE, "refused with {refused}");
    assert_eq!(delete("alice", WorkspaceRole::Owner, "doc-live").await, reqwest::StatusCode::OK);
}

