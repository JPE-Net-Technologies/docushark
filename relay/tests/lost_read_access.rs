//! A connection that loses read access to a document stops receiving it.
//!
//! The relay checks read access when a connection joins a document
//! (`JOIN_DOC`). These tests remove that access while a connection is joined,
//! by each path that can remove it, and check that from then on the connection
//! is told (`ERR_VIEW_FORBIDDEN`, the answer a refused join gets), receives none
//! of the document's updates or presence, and gets no answer to a state request
//! (`SyncStep1`). Connections that keep their access stay as they were: a
//! reader still reads, an editor lowered to viewer still reads and can't write,
//! and the readers of other documents, in the same workspace or another
//! workspace's document of the same id, are left alone.
//!
//! The paths: a share revoked, or lowered to none; a member's grants dropped by
//! the control plane (`purge-member`, `retain-members`); ownership moved off a
//! document every member could edit; a deleted document restored, which comes
//! back its restorer's and unshared. A save of a document that exists doesn't
//! change who can read it (the share list in its body isn't taken), so a
//! reader it leaves out stays as it was.

use std::sync::Arc;
use std::time::Duration;

use docushark_relay::auth::WorkspaceRole;
use docushark_relay::config::{TenancyConfig, TenancyMode};
use docushark_relay::server::protocol::{
    encode_message, DocId, WorkspaceId, MESSAGE_AUTH, MESSAGE_AUTH_RESPONSE, MESSAGE_AWARENESS,
    MESSAGE_ERROR, MESSAGE_HEARTBEAT, MESSAGE_JOIN_DOC, MESSAGE_SYNC, PROTOCOL_VERSION,
};
use docushark_relay::server::{NetworkMode, ServerConfig, WebSocketServer};
use docushark_relay::test_support::OidcTestIssuer;
use futures_util::{SinkExt, StreamExt};
use reqwest::StatusCode;
use serde_json::{json, Value};
use tempfile::TempDir;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use yrs::sync::SyncMessage;
use yrs::updates::decoder::Decode;
use yrs::updates::encoder::Encode;
use yrs::{Any, Doc, Map, ReadTxn, StateVector, Transact, Update};

const WS: &str = "alpha";
const OTHER_WS: &str = "beta";
const BEARER: &str = "test-control-plane-bearer";

/// Sync sub-types, the byte after `MESSAGE_SYNC`.
const STEP1: u8 = 0;
const STEP2: u8 = 1;
const UPDATE: u8 = 2;

/// How long a frame that should arrive may take. Only a failing test waits it
/// out.
const ARRIVES_MS: u64 = 5000;
/// How long to watch for a frame that must not arrive, once a frame sent at
/// the same time has reached another connection.
const QUIET_MS: u64 = 400;

type WsStream =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

/// An in-process relay: shared tenancy, per-document access enforced, and the
/// control plane's hooks enabled.
struct Relay {
    http: String,
    ws: String,
    issuer: OidcTestIssuer,
    server: Arc<WebSocketServer>,
    _tmp: TempDir,
}

impl Relay {
    async fn start() -> Self {
        Self::boot(tempfile::tempdir().expect("tempdir")).await
    }

    /// With `doc_id` on disk and no owner recorded, as documents made before
    /// owners were stamped are: every member of the workspace may edit it.
    /// The write path stamps an owner on every create, so the document is laid
    /// down before the relay starts.
    async fn start_with_unowned(doc_id: &str) -> Self {
        let tmp = tempfile::tempdir().expect("tempdir");
        let ws_dir = tmp.path().join("relay_documents/workspaces").join(WS);
        std::fs::create_dir_all(ws_dir.join("docs")).expect("docs dir");
        let body = json!({
            "id": doc_id,
            "name": "Unowned",
            "pageOrder": ["p1"],
            "activePageId": "p1",
            "pages": { "p1": { "id": "p1", "shapes": {}, "shapeOrder": [] } },
            "serverVersion": 1,
        });
        std::fs::write(ws_dir.join("docs").join(format!("{doc_id}.json")), body.to_string()).expect("body");
        let index = json!({
            doc_id: {
                "id": doc_id, "name": "Unowned", "pageCount": 1, "modifiedAt": 1,
                "createdAt": 1, "isRelayDocument": true, "serverVersion": 1,
            }
        });
        std::fs::write(ws_dir.join("index.json"), index.to_string()).expect("index");
        Self::boot(tmp).await
    }

    async fn boot(tmp: TempDir) -> Self {
        let issuer = OidcTestIssuer::new().await;
        let server = Arc::new(WebSocketServer::new());
        server.set_app_data_dir(tmp.path().to_path_buf()).await;
        server.set_auth(issuer.auth_state()).await;
        server
            .set_tenancy(TenancyConfig { mode: TenancyMode::Shared, workspace_id: None, ..TenancyConfig::default() })
            .await;
        server.set_enforce_private_docs(true);
        server.set_revocation_push_bearer(Some(BEARER.to_string())).await;
        server
            .set_config(ServerConfig { port: 0, network_mode: NetworkMode::Localhost, max_connections: 0 })
            .await
            .expect("set_config");
        let ws = server.start(0).await.expect("start");
        let http = ws.strip_prefix("ws://").map(|rest| format!("http://{rest}")).expect("ws:// address");
        Self { http, ws, issuer, server, _tmp: tmp }
    }

    fn token(&self, sub: &str, role: WorkspaceRole) -> String {
        self.issuer.mint(sub, WS, role)
    }

    /// A document owned by `owner` (a workspace member), shared as `shares`
    /// says (user id, permission).
    async fn create(&self, owner: &str, doc_id: &str, shares: &[(&str, &str)]) {
        let status = reqwest::Client::new()
            .put(format!("{}/api/docs/{doc_id}", self.http))
            .bearer_auth(self.token(owner, WorkspaceRole::Member))
            .json(&json!({ "id": doc_id, "name": "Doc", "pageOrder": [] }))
            .send()
            .await
            .expect("create")
            .status();
        assert!(status.is_success(), "create {doc_id}: {status}");
        self.share(owner, doc_id, shares).await;
    }

    /// Replace the document's share list, as its owner.
    async fn share(&self, owner: &str, doc_id: &str, shares: &[(&str, &str)]) {
        let shares: Vec<Value> = shares
            .iter()
            .map(|(user, permission)| json!({ "userId": user, "userName": user, "permission": permission }))
            .collect();
        let status = reqwest::Client::new()
            .post(format!("{}/api/docs/{doc_id}/share", self.http))
            .bearer_auth(self.token(owner, WorkspaceRole::Member))
            .json(&json!({ "shares": shares }))
            .send()
            .await
            .expect("share")
            .status();
        assert_eq!(status, StatusCode::OK, "share {doc_id}");
    }

    /// A control-plane hook on the workspace: its status and answer.
    async fn call_control_plane(&self, hook: &str, body: Value) -> (StatusCode, Value) {
        let resp = reqwest::Client::new()
            .post(format!("{}/api/v1/internal/workspace/{WS}/{hook}", self.http))
            .bearer_auth(BEARER)
            .json(&body)
            .send()
            .await
            .expect("control-plane call");
        let status = resp.status();
        (status, resp.json().await.unwrap_or(Value::Null))
    }

    /// A control-plane hook on the workspace, which succeeds.
    async fn control_plane(&self, hook: &str, body: Value) {
        let (status, answer) = self.call_control_plane(hook, body).await;
        assert_eq!(status, StatusCode::OK, "{hook}: {answer}");
    }

    /// Make every write of `doc_id` fail while it can still be read: deleted,
    /// which leaves its tombstone, then listed again as it was stored.
    async fn fail_writes_of(&self, doc_id: &str) {
        let store = self.server.get_doc_store().await.expect("doc store");
        let ws = WorkspaceId::from_configured(WS).expect("workspace id");
        let id = DocId::from_http_path(doc_id.to_string()).expect("doc id");
        let body = serde_json::to_vec(&store.get_document(&ws, &id).expect("stored")).expect("body");
        assert!(store.delete_document(&ws, &id).expect("delete"), "deleted");
        store.install_restored_doc(&ws, &body, None).expect("listed again");
    }
}

/// One signed-in connection, joined to one document, with a Y.Doc of its own
/// to write from.
struct Conn {
    stream: WsStream,
    doc: Doc,
    who: String,
}

impl Conn {
    /// Signed in as `sub` with a token for `ws`, and joined to `doc_id`: the
    /// relay has answered the join with its own state request.
    async fn joined(relay: &Relay, ws: &str, sub: &str, role: WorkspaceRole, doc_id: &str) -> Self {
        let url = format!("{}/ws?protocolVersion={}", relay.ws, PROTOCOL_VERSION);
        let (stream, _) = tokio_tungstenite::connect_async(&url).await.expect("ws connect");
        let mut conn = Self { stream, doc: Doc::new(), who: sub.to_string() };
        conn.send(encode_message(MESSAGE_AUTH, &relay.issuer.mint(sub, ws, role)).expect("auth frame")).await;
        let answer = conn.next(ARRIVES_MS, |f| f[0] == MESSAGE_AUTH_RESPONSE).await.expect("auth response");
        let answer: Value = serde_json::from_slice(&answer[1..]).expect("auth json");
        assert_eq!(answer["success"], json!(true), "{sub} signs in: {answer}");
        conn.send(encode_message(MESSAGE_JOIN_DOC, &json!({ "docId": doc_id })).expect("join frame")).await;
        let joined = conn
            .next(ARRIVES_MS, |f| f[0] == MESSAGE_ERROR || f.starts_with(&[MESSAGE_SYNC, STEP1]))
            .await
            .unwrap_or_else(|| panic!("{sub}: no answer to the join"));
        assert_eq!(joined[0], MESSAGE_SYNC, "{sub} refused: {}", error_of(&joined));
        conn
    }

    async fn send(&mut self, frame: Vec<u8>) {
        self.stream.send(WsMessage::Binary(frame)).await.expect("send");
    }

    /// The next frame within `ms` that `wanted` picks, skipping the others.
    async fn next(&mut self, ms: u64, wanted: impl Fn(&[u8]) -> bool) -> Option<Vec<u8>> {
        let deadline = tokio::time::Instant::now() + Duration::from_millis(ms);
        loop {
            let left = deadline.saturating_duration_since(tokio::time::Instant::now());
            match tokio::time::timeout(left, self.stream.next()).await {
                Ok(Some(Ok(WsMessage::Binary(frame)))) if !frame.is_empty() && wanted(&frame) => return Some(frame),
                Ok(Some(Ok(_))) => continue,
                _ => return None,
            }
        }
    }

    /// The error of the next ERROR frame within `ms`.
    async fn error_within(&mut self, ms: u64) -> Option<String> {
        self.next(ms, |f| f[0] == MESSAGE_ERROR).await.map(|f| error_of(&f))
    }

    /// Told it may no longer read the document, as a refused join is.
    async fn expect_told_access_removed(&mut self) {
        let error = self.error_within(ARRIVES_MS).await;
        assert!(
            error.as_deref().is_some_and(|e| e.starts_with("ERR_VIEW_FORBIDDEN")),
            "{} must be told its read access was removed; got {error:?}",
            self.who
        );
    }

    /// Write `key` into the document's settings.
    async fn write(&mut self, key: &str) {
        let before = self.doc.transact().state_vector();
        let settings = self.doc.get_or_insert_map("settings");
        {
            let mut txn = self.doc.transact_mut();
            settings.insert(&mut txn, key, Any::String(format!("by {}", self.who).into()));
        }
        let update = self.doc.transact().encode_state_as_update_v1(&before);
        self.send(sync_frame(SyncMessage::Update(update))).await;
    }

    /// The setting keys in the next update that reaches this connection
    /// within `ms`.
    async fn update_within(&mut self, ms: u64) -> Option<Vec<String>> {
        let frame = self.next(ms, |f| f.starts_with(&[MESSAGE_SYNC, UPDATE])).await?;
        Some(setting_keys(&frame))
    }

    async fn expect_update(&mut self, key: &str) {
        let keys = self.update_within(ARRIVES_MS).await;
        assert_eq!(keys, Some(vec![key.to_string()]), "{} must receive the update {key}", self.who);
    }

    async fn expect_no_update(&mut self) {
        let keys = self.update_within(QUIET_MS).await;
        assert_eq!(keys, None, "{} must not receive the document's updates", self.who);
    }

    async fn presence(&mut self, payload: &[u8]) {
        let mut frame = vec![MESSAGE_AWARENESS];
        frame.extend_from_slice(payload);
        self.send(frame).await;
    }

    async fn presence_within(&mut self, ms: u64) -> Option<Vec<u8>> {
        self.next(ms, |f| f[0] == MESSAGE_AWARENESS).await.map(|f| f[1..].to_vec())
    }

    /// Whether a state request (SyncStep1) is answered. A heartbeat follows
    /// it, and the relay handles a connection's frames in order: an answer
    /// comes before the heartbeat's echo or not at all.
    async fn state_request_answered(&mut self) -> bool {
        self.send(sync_frame(SyncMessage::SyncStep1(StateVector::default()))).await;
        self.send(vec![MESSAGE_HEARTBEAT]).await;
        loop {
            let frame = self
                .next(ARRIVES_MS, |f| {
                    f == [MESSAGE_HEARTBEAT] || f.starts_with(&[MESSAGE_SYNC, STEP2]) || f[0] == MESSAGE_ERROR
                })
                .await
                .unwrap_or_else(|| panic!("{}: the heartbeat wasn't echoed", self.who));
            if frame == [MESSAGE_HEARTBEAT] {
                return false;
            }
            if frame.starts_with(&[MESSAGE_SYNC, STEP2]) {
                return true;
            }
            let error = error_of(&frame);
            let who = &self.who;
            assert!(!error.starts_with("ERR_RATE_LIMIT"), "{who}: a state request refused for load proves nothing");
        }
    }

    /// The setting keys of the whole document, as a state request returns it.
    async fn document_keys(&mut self) -> Vec<String> {
        self.send(sync_frame(SyncMessage::SyncStep1(StateVector::default()))).await;
        let frame = self
            .next(ARRIVES_MS, |f| f.starts_with(&[MESSAGE_SYNC, STEP2]))
            .await
            .unwrap_or_else(|| panic!("{}: no answer to a state request", self.who));
        let mut keys = setting_keys(&frame);
        keys.sort();
        keys
    }
}

fn sync_frame(message: SyncMessage) -> Vec<u8> {
    let mut frame = vec![MESSAGE_SYNC];
    frame.extend(message.encode_v1());
    frame
}

/// The setting keys a SYNC frame (SyncStep2 or Update) carries.
fn setting_keys(frame: &[u8]) -> Vec<String> {
    let update = match SyncMessage::decode_v1(&frame[1..]).expect("sync frame") {
        SyncMessage::SyncStep2(update) | SyncMessage::Update(update) => update,
        SyncMessage::SyncStep1(_) => return Vec::new(),
    };
    let doc = Doc::new();
    let settings = doc.get_or_insert_map("settings");
    doc.transact_mut().apply_update(Update::decode_v1(&update).expect("update")).expect("apply");
    let txn = doc.transact();
    settings.keys(&txn).map(str::to_string).collect()
}

fn error_of(frame: &[u8]) -> String {
    let body: Value = serde_json::from_slice(&frame[1..]).unwrap_or(Value::Null);
    body["error"].as_str().unwrap_or_default().to_string()
}

/// After `lost` was told, nothing of the document reaches it, though the
/// document goes on: `writer` edits and is present, `kept` receives both, and
/// only `kept` has its state requests answered.
async fn reaches_only_the_kept(writer: &mut Conn, kept: &mut Conn, lost: &mut Conn, key: &str) {
    writer.write(key).await;
    kept.expect_update(key).await;
    lost.expect_no_update().await;

    writer.presence(&[7, 7, 7]).await;
    assert_eq!(kept.presence_within(ARRIVES_MS).await, Some(vec![7, 7, 7]), "{} sees presence", kept.who);
    assert_eq!(lost.presence_within(QUIET_MS).await, None, "{} must not see the document's presence", lost.who);

    assert!(!lost.state_request_answered().await, "{} must get no state of the document", lost.who);
    assert!(kept.state_request_answered().await, "{} still gets the document's state", kept.who);
}

/// Alice owns `doc`; Bob and Carol may read it; all three are joined, and an
/// update from Alice reaches both.
async fn three_joined(relay: &Relay, doc: &str, bob: &str) -> (Conn, Conn, Conn) {
    relay.create("alice", doc, &[("bob", bob), ("carol", "view")]).await;
    let mut alice = Conn::joined(relay, WS, "alice", WorkspaceRole::Member, doc).await;
    let mut bob = Conn::joined(relay, WS, "bob", WorkspaceRole::Member, doc).await;
    let mut carol = Conn::joined(relay, WS, "carol", WorkspaceRole::Member, doc).await;
    alice.write("before").await;
    bob.expect_update("before").await;
    carol.expect_update("before").await;
    (alice, bob, carol)
}

#[tokio::test]
async fn a_reader_whose_share_is_revoked_stops_receiving_the_document() {
    let relay = Relay::start().await;
    let (mut alice, mut bob, mut carol) = three_joined(&relay, "d-revoke", "view").await;

    relay.share("alice", "d-revoke", &[("carol", "view")]).await;

    bob.expect_told_access_removed().await;
    reaches_only_the_kept(&mut alice, &mut carol, &mut bob, "after").await;
}

#[tokio::test]
async fn a_member_whose_grants_are_purged_stops_receiving_the_document() {
    let relay = Relay::start().await;
    let (mut alice, mut bob, mut carol) = three_joined(&relay, "d-purge", "view").await;

    relay.control_plane("purge-member", json!({ "user_id": "bob" })).await;

    bob.expect_told_access_removed().await;
    reaches_only_the_kept(&mut alice, &mut carol, &mut bob, "after").await;
}

/// A purge that can't write one document still takes the member off the
/// others. It goes on past the failed write, and the documents it rewrote are
/// re-checked before it answers 500, for the control plane to try again.
#[tokio::test]
async fn a_purge_that_cant_write_one_document_still_stops_the_member_reading_the_others() {
    let relay = Relay::start().await;
    let (mut alice, mut bob, mut carol) = three_joined(&relay, "d-written", "view").await;
    relay.create("alice", "d-unwritable", &[("bob", "view")]).await;
    relay.fail_writes_of("d-unwritable").await;

    let (status, answer) = relay.call_control_plane("purge-member", json!({ "user_id": "bob" })).await;
    assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR, "a write failed: {answer}");

    bob.expect_told_access_removed().await;
    reaches_only_the_kept(&mut alice, &mut carol, &mut bob, "after").await;
}

#[tokio::test]
async fn a_retain_that_cant_write_one_document_still_stops_the_member_reading_the_others() {
    let relay = Relay::start().await;
    let (mut alice, mut bob, mut carol) = three_joined(&relay, "d-written", "view").await;
    relay.create("alice", "d-unwritable", &[("bob", "view")]).await;
    relay.fail_writes_of("d-unwritable").await;

    let body = json!({ "member_ids": ["alice", "carol"] });
    let (status, answer) = relay.call_control_plane("retain-members", body).await;
    assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR, "a write failed: {answer}");

    bob.expect_told_access_removed().await;
    reaches_only_the_kept(&mut alice, &mut carol, &mut bob, "after").await;
}

#[tokio::test]
async fn a_member_left_out_of_retain_members_stops_receiving_the_document() {
    let relay = Relay::start().await;
    let (mut alice, mut bob, mut carol) = three_joined(&relay, "d-retain", "view").await;

    relay.control_plane("retain-members", json!({ "member_ids": ["alice", "carol"] })).await;

    bob.expect_told_access_removed().await;
    reaches_only_the_kept(&mut alice, &mut carol, &mut bob, "after").await;
}

/// An editor whose share is set to none can neither read nor write: what it
/// sends after it was told goes nowhere.
#[tokio::test]
async fn an_editor_whose_share_is_set_to_none_stops_reading_and_writing() {
    let relay = Relay::start().await;
    let (mut alice, mut bob, mut carol) = three_joined(&relay, "d-none", "edit").await;
    bob.write("bob-before").await;
    carol.expect_update("bob-before").await;

    relay.share("alice", "d-none", &[("bob", "none"), ("carol", "view")]).await;

    bob.expect_told_access_removed().await;
    bob.write("bob-after").await;
    carol.expect_no_update().await;
    assert_eq!(carol.document_keys().await, ["before", "bob-before"], "Bob's write after he was told is refused");
    reaches_only_the_kept(&mut alice, &mut carol, &mut bob, "after").await;
}

/// An editor lowered to viewer still reads, so stays joined and is told
/// nothing; the relay refuses its writes.
#[tokio::test]
async fn an_editor_lowered_to_viewer_keeps_reading_and_cannot_write() {
    let relay = Relay::start().await;
    let (mut alice, mut bob, mut carol) = three_joined(&relay, "d-viewer", "edit").await;

    relay.share("alice", "d-viewer", &[("bob", "view"), ("carol", "view")]).await;

    assert_eq!(bob.error_within(QUIET_MS).await, None, "a reader is told nothing");
    alice.write("after").await;
    bob.expect_update("after").await;
    carol.expect_update("after").await;
    assert!(bob.state_request_answered().await, "a viewer still gets the document's state");

    bob.write("bob-after").await;
    let refused = bob.error_within(ARRIVES_MS).await;
    assert!(refused.as_deref().is_some_and(|e| e.starts_with("ERR_EDIT_FORBIDDEN")), "got {refused:?}");
    carol.expect_no_update().await;
    assert_eq!(carol.document_keys().await, ["after", "before"]);
}

/// A document with no owner recorded is open to every member. Given an owner,
/// it is that owner's (and the workspace owner's, who moved it); the members
/// it isn't shared with lose it.
#[tokio::test]
async fn members_lose_a_document_whose_ownership_moves_to_someone_else() {
    let relay = Relay::start_with_unowned("d-unowned").await;
    let mut alice = Conn::joined(&relay, WS, "alice", WorkspaceRole::Owner, "d-unowned").await;
    let mut bob = Conn::joined(&relay, WS, "bob", WorkspaceRole::Member, "d-unowned").await;
    let mut dave = Conn::joined(&relay, WS, "dave", WorkspaceRole::Member, "d-unowned").await;
    alice.write("before").await;
    bob.expect_update("before").await;
    dave.expect_update("before").await;

    let status = reqwest::Client::new()
        .post(format!("{}/api/docs/d-unowned/transfer", relay.http))
        .bearer_auth(relay.token("alice", WorkspaceRole::Owner))
        .json(&json!({ "newOwnerId": "dave", "newOwnerName": "Dave" }))
        .send()
        .await
        .expect("transfer")
        .status();
    assert_eq!(status, StatusCode::OK);

    bob.expect_told_access_removed().await;
    assert_eq!(dave.error_within(QUIET_MS).await, None, "the new owner is told nothing");
    reaches_only_the_kept(&mut alice, &mut dave, &mut bob, "after").await;
}

/// A save of a document that exists doesn't change who can read it: the share
/// list in its body isn't taken. A reader it leaves out is told nothing, and
/// goes on receiving the document.
#[tokio::test]
async fn a_save_whose_share_list_leaves_a_reader_out_doesnt_cut_them_off() {
    let relay = Relay::start().await;
    let (mut alice, mut bob, mut carol) = three_joined(&relay, "d-save", "view").await;

    let status = reqwest::Client::new()
        .put(format!("{}/api/docs/d-save", relay.http))
        .bearer_auth(relay.token("alice", WorkspaceRole::Member))
        .json(&json!({
            "id": "d-save", "name": "Doc", "pageOrder": [],
            "sharedWith": [{ "userId": "carol", "userName": "carol", "permission": "view", "sharedAt": 1 }],
        }))
        .send()
        .await
        .expect("save")
        .status();
    assert_eq!(status, StatusCode::OK);

    assert_eq!(bob.error_within(QUIET_MS).await, None, "bob is told nothing");
    alice.write("after").await;
    bob.expect_update("after").await;
    carol.expect_update("after").await;
    assert!(bob.state_request_answered().await, "bob still gets the document's state");
}

/// A delete leaves the connections joined to the document: each is told the
/// document went and its writes are refused, but a client may stay. A restore
/// brings the document back its restorer's and unshared, so a reader it was
/// shared with stops receiving it once it's back. A workspace owner, who may
/// read every document, keeps it.
#[tokio::test]
async fn a_restored_document_stops_reaching_the_readers_its_delete_left_joined() {
    let relay = Relay::start().await;
    relay.create("alice", "d-restored", &[("bob", "view")]).await;
    let mut alice = Conn::joined(&relay, WS, "alice", WorkspaceRole::Member, "d-restored").await;
    let mut bob = Conn::joined(&relay, WS, "bob", WorkspaceRole::Member, "d-restored").await;
    let mut olive = Conn::joined(&relay, WS, "olive", WorkspaceRole::Owner, "d-restored").await;
    alice.write("before").await;
    bob.expect_update("before").await;
    olive.expect_update("before").await;

    let http = reqwest::Client::new();
    let token = relay.token("alice", WorkspaceRole::Member);
    let deleted = http
        .delete(format!("{}/api/docs/d-restored", relay.http))
        .bearer_auth(&token)
        .send()
        .await
        .expect("delete")
        .status();
    assert_eq!(deleted, StatusCode::OK, "delete");
    let restored = http
        .put(format!("{}/api/docs/d-restored?overrideTombstone=true", relay.http))
        .bearer_auth(&token)
        .json(&json!({ "id": "d-restored", "name": "Doc", "pageOrder": [] }))
        .send()
        .await
        .expect("restore")
        .status();
    assert_eq!(restored, StatusCode::OK, "restore");
    // The restored document has none of what she wrote, so neither has she.
    alice.doc = Doc::new();

    bob.expect_told_access_removed().await;
    reaches_only_the_kept(&mut alice, &mut olive, &mut bob, "after").await;
}

/// Connections are matched by workspace and document: revoking a share leaves
/// the readers of other documents where they were, though they may not read
/// this one. Here another document in the same workspace, and another
/// workspace's document of the same id.
#[tokio::test]
async fn a_revoke_leaves_the_readers_of_other_documents_alone() {
    let relay = Relay::start().await;
    let (mut alice, mut bob, mut carol) = three_joined(&relay, "d-same", "view").await;
    // Dave's own document, open in two of his tabs.
    relay.create("dave", "d-dave", &[]).await;
    let mut dave = Conn::joined(&relay, WS, "dave", WorkspaceRole::Member, "d-dave").await;
    let mut dave_tab = Conn::joined(&relay, WS, "dave", WorkspaceRole::Member, "d-dave").await;
    // The same id in the other workspace: Erin's, shared with Frank.
    let erin = relay.issuer.mint("erin", OTHER_WS, WorkspaceRole::Member);
    let status = reqwest::Client::new()
        .put(format!("{}/api/docs/d-same", relay.http))
        .bearer_auth(&erin)
        .json(&json!({ "id": "d-same", "name": "Erin's", "pageOrder": [] }))
        .send()
        .await
        .expect("create in the other workspace")
        .status();
    assert!(status.is_success(), "{status}");
    let status = reqwest::Client::new()
        .post(format!("{}/api/docs/d-same/share", relay.http))
        .bearer_auth(&erin)
        .json(&json!({ "shares": [{ "userId": "frank", "userName": "frank", "permission": "view" }] }))
        .send()
        .await
        .expect("share in the other workspace")
        .status();
    assert_eq!(status, StatusCode::OK);
    let mut erin = Conn::joined(&relay, OTHER_WS, "erin", WorkspaceRole::Member, "d-same").await;
    let mut frank = Conn::joined(&relay, OTHER_WS, "frank", WorkspaceRole::Member, "d-same").await;

    relay.share("alice", "d-same", &[("carol", "view")]).await;

    bob.expect_told_access_removed().await;
    assert_eq!(dave.error_within(QUIET_MS).await, None, "the reader of another document is told nothing");
    assert_eq!(frank.error_within(QUIET_MS).await, None, "the other workspace's reader is told nothing");
    dave_tab.write("dave").await;
    dave.expect_update("dave").await;
    erin.write("beta").await;
    frank.expect_update("beta").await;
    reaches_only_the_kept(&mut alice, &mut carol, &mut bob, "after").await;
}
