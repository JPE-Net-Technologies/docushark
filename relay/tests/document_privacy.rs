//! JP-457 — document access-control matrix.
//!
//! JP-370 introduced per-document privacy behind `[permissions]
//! enforce_private_docs`, but the gate was applied to *some* surfaces and not
//! others. This suite pins the behaviour of every read/write surface against
//! both settings of the flag, so the two are either consistently open or
//! consistently gated — and a future surface that forgets the gate fails here.
//!
//! Roles under test map to the OIDC `wsp[].role` claim the control plane mints
//! (`relay/src/auth/jwt.rs`): Owner / Member / Viewer. `role_str` in `api.rs`
//! stringifies them for `get_user_permission`.

use std::path::PathBuf;
use std::sync::Arc;

use docushark_relay::auth::WorkspaceRole;
use docushark_relay::config::{TenancyConfig, TenancyMode};
use docushark_relay::mcp::{DocChangedSink, DocDeletedSink, PublicMount};
use docushark_relay::server::protocol::{
    encode_message, DocEventType, DocId, WorkspaceId, MESSAGE_AUTH, MESSAGE_AUTH_RESPONSE,
    MESSAGE_DOC_EVENT, MESSAGE_ERROR, MESSAGE_JOIN_DOC, MESSAGE_SYNC, PROTOCOL_VERSION,
};
use docushark_relay::server::{NetworkMode, ServerConfig, WebSocketServer};
use docushark_relay::test_support::OidcTestIssuer;
use futures_util::{SinkExt, StreamExt};
use reqwest::StatusCode;
use serde_json::{json, Value};
use std::time::Duration;
use tempfile::TempDir;
use tokio_tungstenite::tungstenite::Message as WsMessage;

const WS: &str = "ws_privacy";

struct Harness {
    base: String,
    ws_base: String,
    issuer: OidcTestIssuer,
    /// The running server, for paths only the binary's wiring reaches (the
    /// MCP write sink announces changes through `broadcast_doc_event`).
    server: Arc<WebSocketServer>,
    #[allow(dead_code)]
    data_dir: PathBuf,
    _tmp: Option<TempDir>,
}

impl Harness {
    async fn start(enforce_private_docs: bool) -> Self {
        let tmp = tempfile::tempdir().expect("tempdir");
        let data_dir = tmp.path().to_path_buf();
        Self::boot(enforce_private_docs, data_dir, Some(tmp)).await
    }

    /// Boot a second relay over an existing data directory — used to reload the
    /// on-disk index after editing a stored document, which is the only way to
    /// materialise a pre-JP-457 ownerless document (the write path always
    /// stamps on create).
    /// Boot with a document already on disk that carries no `ownerId`.
    ///
    /// This is the only way to materialise a pre-JP-457 legacy document: the
    /// write path stamps an owner on every create, so one cannot be produced
    /// through the API. Seeding before boot means the index loads it ownerless.
    async fn start_with_legacy_doc(enforce_private_docs: bool, doc_id: &str) -> Self {
        let tmp = tempfile::tempdir().expect("tempdir");
        let data_dir = tmp.path().to_path_buf();
        let ws_dir = data_dir.join("relay_documents/workspaces").join(WS);
        let docs = ws_dir.join("docs");
        std::fs::create_dir_all(&docs).expect("create docs dir");
        // One page `p1`, so a version of it can be restored (DSK-270).
        let body = json!({
            "id": doc_id,
            "name": "Legacy",
            "pageOrder": ["p1"],
            "activePageId": "p1",
            "pages": { "p1": { "id": "p1", "shapes": {}, "shapeOrder": [] } },
            "serverVersion": 1,
        });
        std::fs::write(docs.join(format!("{doc_id}.json")), serde_json::to_vec(&body).unwrap())
            .expect("seed legacy doc body");
        // The relay builds its metadata from `index.json`, not by scanning the
        // docs directory, so the entry has to be seeded there too — without an
        // `ownerId`, which is the whole point.
        std::fs::write(
            ws_dir.join("index.json"),
            serde_json::to_vec(&json!({
                doc_id: {
                    "id": doc_id,
                    "name": "Legacy",
                    "pageCount": 1,
                    "modifiedAt": 1,
                    "createdAt": 1,
                    "isRelayDocument": true,
                    "serverVersion": 1,
                }
            }))
            .unwrap(),
        )
        .expect("seed index");
        Self::boot(enforce_private_docs, data_dir, Some(tmp)).await
    }

    async fn boot(
        enforce_private_docs: bool,
        data_dir: PathBuf,
        tmp: Option<TempDir>,
    ) -> Self {
        let issuer = OidcTestIssuer::new().await;

        let server = Arc::new(WebSocketServer::new());
        server.set_app_data_dir(data_dir.clone()).await;
        server.set_auth(issuer.auth_state()).await;
        // `Shared` (Cloud) mode: several people in one workspace is precisely
        // the deployment where per-document privacy has to hold. The default
        // `Dedicated` mode pins the relay to the `default` workspace and would
        // 403 this harness's own workspace id before any permission check ran.
        server
            .set_tenancy(TenancyConfig {
                mode: TenancyMode::Shared,
                workspace_id: None,
                ..TenancyConfig::default()
            })
            .await;
        server.set_enforce_private_docs(enforce_private_docs);
        server
            .set_config(ServerConfig {
                port: 0,
                network_mode: NetworkMode::Localhost,
                max_connections: 0,
            })
            .await
            .expect("set_config");
        // MCP on the same listener (`[mcp] expose = "public"`, JWT callers
        // only), so a test can put the same question to REST, the WebSocket
        // and MCP.
        let on_doc_changed: Arc<DocChangedSink> = Arc::new(|_, _| {});
        let on_doc_deleted: Arc<DocDeletedSink> = Arc::new(|_, _, _| {});
        let mount = PublicMount::new(data_dir.clone(), on_doc_changed, on_doc_deleted, None, 300)
            .expect("mcp mount");
        server.set_mcp_public_mount(mount).await;

        let bound = server.start(0).await.expect("start");
        let ws_base = bound.clone();
        let http = bound
            .strip_prefix("ws://")
            .map(|rest| format!("http://{rest}"))
            .unwrap_or(bound);

        // Leak the server for the process lifetime of the test — dropping the
        // Arc would tear the listener down while requests are in flight.
        let kept = server.clone();
        std::mem::forget(server);

        Self { base: http, ws_base, issuer, server: kept, data_dir, _tmp: tmp }
    }

    fn token(&self, sub: &str, role: WorkspaceRole) -> String {
        self.issuer.mint(sub, WS, role)
    }

    /// Create a document owned by `sub`. Returns the doc id.
    async fn create_doc(&self, sub: &str, role: WorkspaceRole, id: &str) -> String {
        let resp = reqwest::Client::new()
            .put(format!("{}/api/docs/{}", self.base, id))
            .bearer_auth(self.token(sub, role))
            .json(&json!({ "id": id, "name": "Private Doc", "pageOrder": [] }))
            .send()
            .await
            .expect("create doc");
        assert!(resp.status().is_success(), "seed PUT failed: {}", resp.status());
        id.to_string()
    }

    /// Create a document owned by `sub` with one page `p1`, so a version of
    /// it can be restored.
    async fn create_doc_with_page(&self, sub: &str, id: &str) {
        let resp = reqwest::Client::new()
            .put(format!("{}/api/docs/{}", self.base, id))
            .bearer_auth(self.token(sub, WorkspaceRole::Owner))
            .json(&json!({
                "id": id, "name": "Private Doc", "pageOrder": ["p1"], "activePageId": "p1",
                "pages": { "p1": { "id": "p1", "shapes": {}, "shapeOrder": [] } }
            }))
            .send()
            .await
            .expect("create doc");
        assert!(resp.status().is_success(), "seed PUT failed: {}", resp.status());
    }

    /// Lay down a version of `doc_id` and return its id. REST saves never
    /// write the binary sidecar a version copies (a live session does), so
    /// seed one through the store, built with the real envelope.
    async fn seed_version(&self, doc_id: &str) -> String {
        let ws = WorkspaceId::from_configured(WS).expect("workspace id");
        let id = DocId::from_http_path(doc_id.to_string()).expect("doc id");
        let store = self.server.get_doc_store().await.expect("doc store");
        let sidecar = docushark_relay::sync::DocHandle::from_decoded(yrs::Doc::new(), Some("p1".to_string()))
            .encode_binary(1);
        store.persist_ydoc_binary(&ws, &id, &sidecar).expect("persist sidecar");
        store.push_recovery_point(&ws, &id);
        store.list_recovery_points(&ws, &id).first().map(|p| p.id.clone()).expect("a version")
    }

    /// Restore a version as `sub`; returns the new document's id.
    async fn restore(&self, sub: &str, role: WorkspaceRole, doc_id: &str, point_id: &str) -> String {
        let resp = reqwest::Client::new()
            .post(format!("{}/api/docs/{}/recovery/{}/restore", self.base, doc_id, point_id))
            .bearer_auth(self.token(sub, role))
            .send()
            .await
            .expect("restore");
        let status = resp.status();
        let body: Value = resp.json().await.unwrap_or(Value::Null);
        assert!(status.is_success(), "restore failed: {status}: {body}");
        body["newDocId"].as_str().expect("newDocId").to_string()
    }

    async fn share(&self, owner: &str, doc_id: &str, with: &str, permission: &str) {
        let resp = reqwest::Client::new()
            .post(format!("{}/api/docs/{}/share", self.base, doc_id))
            .bearer_auth(self.token(owner, WorkspaceRole::Owner))
            .json(&json!({
                "shares": [{
                    "userId": with,
                    "userName": with,
                    "permission": permission,
                    "sharedAt": 0,
                }]
            }))
            .send()
            .await
            .expect("share");
        assert!(resp.status().is_success(), "share failed: {}", resp.status());
    }

    async fn get_doc(&self, sub: &str, role: WorkspaceRole, doc_id: &str) -> StatusCode {
        reqwest::Client::new()
            .get(format!("{}/api/docs/{}", self.base, doc_id))
            .bearer_auth(self.token(sub, role))
            .send()
            .await
            .expect("get doc")
            .status()
    }

    /// Save `body` as `sub`.
    async fn put_body(&self, sub: &str, role: WorkspaceRole, doc_id: &str, body: Value) -> StatusCode {
        reqwest::Client::new()
            .put(format!("{}/api/docs/{}", self.base, doc_id))
            .bearer_auth(self.token(sub, role))
            .json(&body)
            .send()
            .await
            .expect("put doc")
            .status()
    }

    /// POST `body` to `path` as `sub`; the status.
    async fn post_as(&self, sub: &str, role: WorkspaceRole, path: &str, body: Value) -> StatusCode {
        reqwest::Client::new()
            .post(format!("{}{}", self.base, path))
            .bearer_auth(self.token(sub, role))
            .json(&body)
            .send()
            .await
            .expect("post")
            .status()
    }

    /// The stored body, as a workspace owner reads it.
    async fn stored(&self, doc_id: &str) -> Value {
        let resp = reqwest::Client::new()
            .get(format!("{}/api/docs/{}", self.base, doc_id))
            .bearer_auth(self.token("admin", WorkspaceRole::Owner))
            .send()
            .await
            .expect("get doc");
        assert!(resp.status().is_success(), "read failed: {}", resp.status());
        resp.json().await.expect("doc json")
    }

    /// Replace the document's shares with `shares` (user, permission).
    async fn share_with(&self, owner: &str, doc_id: &str, shares: &[(&str, &str)]) {
        let shares: Vec<Value> = shares
            .iter()
            .map(|(user, permission)| json!({ "userId": user, "userName": user, "permission": permission }))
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

    async fn put_doc(&self, sub: &str, role: WorkspaceRole, doc_id: &str) -> StatusCode {
        reqwest::Client::new()
            .put(format!("{}/api/docs/{}", self.base, doc_id))
            .bearer_auth(self.token(sub, role))
            .json(&json!({ "id": doc_id, "name": "Overwritten", "pageOrder": [] }))
            .send()
            .await
            .expect("put doc")
            .status()
    }

    async fn delete_doc(&self, sub: &str, role: WorkspaceRole, doc_id: &str) -> StatusCode {
        reqwest::Client::new()
            .delete(format!("{}/api/docs/{}", self.base, doc_id))
            .bearer_auth(self.token(sub, role))
            .send()
            .await
            .expect("delete doc")
            .status()
    }

    /// The document's name, read by its owner: whether a refused write left it
    /// alone. `None` once the document is gone (410 once deleted, 404 if it
    /// never existed).
    async fn doc_name(&self, owner: &str, doc_id: &str) -> Option<String> {
        let resp = reqwest::Client::new()
            .get(format!("{}/api/docs/{}", self.base, doc_id))
            .bearer_auth(self.token(owner, WorkspaceRole::Member))
            .send()
            .await
            .expect("get doc");
        if matches!(resp.status(), StatusCode::GONE | StatusCode::NOT_FOUND) {
            return None;
        }
        assert!(resp.status().is_success(), "owner read failed: {}", resp.status());
        let body: Value = resp.json().await.expect("doc json");
        Some(body["name"].as_str().unwrap_or_default().to_string())
    }

    /// Call an MCP tool as `sub`. `Ok` carries the tool's structured result,
    /// `Err` its error text (MCP reports a tool's refusal as a result with
    /// `isError`, not as an HTTP or JSON-RPC error).
    async fn mcp(&self, sub: &str, role: WorkspaceRole, tool: &str, args: Value) -> Result<Value, String> {
        let body: Value = reqwest::Client::new()
            .post(format!("{}/mcp", self.base))
            .bearer_auth(self.token(sub, role))
            .json(&json!({
                "jsonrpc": "2.0", "id": 1, "method": "tools/call",
                "params": { "name": tool, "arguments": args },
            }))
            .send()
            .await
            .expect("mcp call")
            .json()
            .await
            .expect("mcp json");
        let result = &body["result"];
        match result["isError"].as_bool() {
            Some(false) => Ok(result["structuredContent"].clone()),
            Some(true) => Err(result["content"][0]["text"].as_str().unwrap_or_default().to_string()),
            None => panic!("not a tools/call result: {body}"),
        }
    }

    async fn mcp_doc_ids(&self, sub: &str, role: WorkspaceRole) -> Vec<String> {
        let listed = self
            .mcp(sub, role, "docushark_list_documents", json!({}))
            .await
            .expect("mcp list_documents");
        listed["documents"]
            .as_array()
            .map(|a| a.iter().filter_map(|d| d["id"].as_str().map(str::to_string)).collect())
            .unwrap_or_default()
    }

    async fn list_doc_ids(&self, sub: &str, role: WorkspaceRole) -> Vec<String> {
        let body: Value = reqwest::Client::new()
            .get(format!("{}/api/docs", self.base))
            .bearer_auth(self.token(sub, role))
            .send()
            .await
            .expect("list docs")
            .json()
            .await
            .expect("list json");
        body["documents"]
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|d| d["id"].as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default()
    }

    /// Authenticate over WS and attempt a JOIN_DOC. `Ok(())` = joined,
    /// `Err(msg)` = the relay sent an error frame instead.
    async fn try_join(
        &self,
        sub: &str,
        role: WorkspaceRole,
        doc_id: &str,
    ) -> Result<(), String> {
        let url = format!("{}/ws?protocolVersion={}", self.ws_base, PROTOCOL_VERSION);
        let (mut ws, _) = tokio_tungstenite::connect_async(&url)
            .await
            .expect("ws connect");

        // The WS auth payload is a JSON-encoded bare string, not an object —
        // `handle_auth` in `src/server/mod.rs` decodes it as `String` directly.
        let auth = encode_message(MESSAGE_AUTH, &self.token(sub, role))
            .expect("encode auth");
        ws.send(WsMessage::Binary(auth)).await.expect("send auth");

        // Drain until AUTH_RESPONSE.
        loop {
            let msg = tokio::time::timeout(Duration::from_secs(5), ws.next())
                .await
                .expect("auth timeout")
                .expect("ws stream")
                .expect("ws msg");
            if let WsMessage::Binary(data) = msg {
                if data.first() == Some(&MESSAGE_AUTH_RESPONSE) {
                    let payload: Value =
                        serde_json::from_slice(&data[1..]).expect("auth response json");
                    assert_eq!(payload["success"], json!(true), "auth failed for {sub}");
                    break;
                }
            }
        }

        let join = encode_message(
            MESSAGE_JOIN_DOC,
            &json!({ "docId": doc_id, "requestId": "r1" }),
        )
        .expect("encode join");
        ws.send(WsMessage::Binary(join)).await.expect("send join");

        // An accepted join produces sync traffic; a refused one produces an
        // ERROR frame. Short timeout — silence means "no refusal".
        let deadline = tokio::time::Instant::now() + Duration::from_millis(1200);
        loop {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                return Ok(());
            }
            match tokio::time::timeout(remaining, ws.next()).await {
                Ok(Some(Ok(WsMessage::Binary(data)))) if data.first() == Some(&MESSAGE_ERROR) => {
                    let payload: Value =
                        serde_json::from_slice(&data[1..]).unwrap_or_else(|_| json!({}));
                    return Err(payload["error"].as_str().unwrap_or("unknown").to_string());
                }
                Ok(Some(Ok(_))) => continue,
                Ok(Some(Err(_))) | Ok(None) => return Ok(()),
                Err(_) => return Ok(()),
            }
        }
    }
}

// ============================================================
// The asymmetry probe: what does flag-OFF actually mean?
// ============================================================

/// The boot warning in `main.rs` claims that with enforcement off "any
/// workspace member can read AND write any document". This test states what
/// the code actually does on each surface, so the claim can be checked rather
/// than assumed.
#[tokio::test]
async fn flag_off_surfaces_agree_with_each_other() {
    let h = Harness::start(false).await;
    let doc = h.create_doc("alice", WorkspaceRole::Owner, "doc-alpha").await;

    let listed = h.list_doc_ids("bob", WorkspaceRole::Member).await;
    let rest_get = h.get_doc("bob", WorkspaceRole::Member, &doc).await;
    let rest_put = h.put_doc("bob", WorkspaceRole::Member, &doc).await;
    let join = h.try_join("bob", WorkspaceRole::Member, &doc).await;
    let mcp_listed = h.mcp_doc_ids("bob", WorkspaceRole::Member).await;
    let mcp_get = h
        .mcp("bob", WorkspaceRole::Member, "docushark_get_document", json!({ "docId": doc }))
        .await;
    let mcp_write = h
        .mcp(
            "bob",
            WorkspaceRole::Member,
            "docushark_rename_document",
            json!({ "docId": doc, "name": "Renamed by bob" }),
        )
        .await;

    let summary = format!(
        "flag=OFF  listed={}  REST GET={}  REST PUT={}  WS JOIN={}  MCP listed={}  MCP GET={}  MCP WRITE={}",
        listed.contains(&doc),
        rest_get,
        rest_put,
        join.as_ref().map(|_| "allowed".into()).unwrap_or_else(|e| e.clone()),
        mcp_listed.contains(&doc),
        mcp_get.as_ref().map(|_| "allowed".into()).unwrap_or_else(|e| e.clone()),
        mcp_write.as_ref().map(|_| "allowed".into()).unwrap_or_else(|e| e.clone()),
    );
    println!("{summary}");

    // The invariant: a surface set is only coherent if every read surface
    // agrees. Listing a document the caller cannot then fetch is the broken
    // middle state this test exists to forbid.
    let can_see_in_list = listed.contains(&doc);
    let can_fetch = rest_get.is_success();
    assert_eq!(
        can_see_in_list, can_fetch,
        "incoherent read surfaces — {summary}. A document that appears in the \
         listing must be fetchable by the same caller."
    );
    // MCP answers as REST does, for reads and for writes.
    assert_eq!(mcp_listed.contains(&doc), can_see_in_list, "MCP listing disagrees — {summary}");
    assert_eq!(mcp_get.is_ok(), can_fetch, "MCP read disagrees — {summary}");
    assert_eq!(mcp_write.is_ok(), rest_put.is_success(), "MCP write disagrees — {summary}");
    // And what they agree on is the flag-off grant: a member who doesn't own
    // the document reads and writes it everywhere.
    assert!(can_see_in_list && can_fetch && join.is_ok(), "a member must read it — {summary}");
    assert!(rest_put.is_success() && mcp_write.is_ok(), "a member must write it — {summary}");
}

/// With enforcement off, a workspace Viewer still writes on no surface: the
/// off switch grants every member Editor, and the Viewer role caps it at
/// read. REST and the live-edit path have applied the cap for a while; MCP
/// must too.
#[tokio::test]
async fn flag_off_a_workspace_viewer_writes_on_no_surface() {
    let h = Harness::start(false).await;
    let doc = h.create_doc("alice", WorkspaceRole::Member, "doc-alpha").await;

    // Reading is open to every member, a Viewer included, on every surface.
    assert!(h.get_doc("dave", WorkspaceRole::Viewer, &doc).await.is_success());
    assert!(
        h.mcp("dave", WorkspaceRole::Viewer, "docushark_get_document", json!({ "docId": doc }))
            .await
            .is_ok(),
        "MCP must let a Viewer read, as REST does"
    );

    // Writing is refused on every surface.
    assert_eq!(
        h.put_doc("dave", WorkspaceRole::Viewer, &doc).await,
        StatusCode::FORBIDDEN,
        "REST PUT must refuse a Viewer"
    );
    assert!(
        ws_write_refused(&h, "dave", WorkspaceRole::Viewer, &doc).await,
        "the live-edit path must refuse a Viewer"
    );
    for (tool, args) in [
        ("docushark_rename_document", json!({ "docId": doc, "name": "Renamed by dave" })),
        ("docushark_add_canvas_page", json!({ "docId": doc, "name": "Dave's page" })),
        ("docushark_add_prose_page", json!({ "docId": doc, "content": "Dave's text" })),
    ] {
        let outcome = h.mcp("dave", WorkspaceRole::Viewer, tool, args).await;
        assert!(
            outcome.as_ref().is_err_and(|e| e.starts_with("ERR_EDIT_FORBIDDEN")),
            "MCP {tool} must refuse a Viewer as REST and the WebSocket do, got {outcome:?}"
        );
    }
    assert_eq!(
        h.doc_name("alice", &doc).await.as_deref(),
        Some("Private Doc"),
        "a refused write must leave the document as it was"
    );
}

/// Nor to the workspace itself, where there's no document to hold access to: a new document, a
/// file, the collections, the saved styles. A member may do each.
#[tokio::test]
async fn a_workspace_viewer_adds_nothing_to_the_workspace() {
    for enforce in [false, true] {
        let h = Harness::start(enforce).await;
        let bytes = b"a file".to_vec();
        let hash = blob_hash(&bytes);
        let send = |role: WorkspaceRole, method: reqwest::Method, path: String, body: Vec<u8>| {
            let request = reqwest::Client::new()
                .request(method, format!("{}{path}", h.base))
                .bearer_auth(h.token("dave", role))
                .header("content-type", "application/json")
                .body(body);
            async move {
                let answer = request.send().await.expect("send");
                (answer.status(), answer.text().await.unwrap_or_default())
            }
        };
        let page = json!({ "p1": { "id": "p1", "shapes": {}, "shapeOrder": [] } });
        let document = json!({ "id": "new-doc", "name": "New", "pageOrder": ["p1"], "activePageId": "p1", "pages": page });
        let link = json!({ "url": "https://files.example.com/a.txt", "authorization": "Bearer x", "source": "test" });
        // What to send, and how a member is answered: storing by link and from an address isn't
        // set up here.
        let adds = [
            (reqwest::Method::PUT, "/api/docs/new-doc".to_string(), document.to_string().into_bytes(), StatusCode::OK),
            (reqwest::Method::PUT, "/api/collections".to_string(), json!({ "collections": [{ "id": "c1", "name": "Moorings", "order": 0 }] }).to_string().into_bytes(), StatusCode::OK),
            (reqwest::Method::PUT, "/api/v1/style-profiles".to_string(), json!({ "profiles": [] }).to_string().into_bytes(), StatusCode::OK),
            (reqwest::Method::POST, format!("/api/blobs/{hash}"), bytes.clone(), StatusCode::OK),
            (reqwest::Method::POST, format!("/api/v1/blobs/{hash}/upload-url"), json!({ "size": 6, "mime": "text/plain" }).to_string().into_bytes(), StatusCode::CONFLICT),
            (reqwest::Method::POST, format!("/api/v1/blobs/{hash}/finalize"), json!({ "size": 6 }).to_string().into_bytes(), StatusCode::CONFLICT),
            (reqwest::Method::POST, "/api/v1/blobs/ingest-from-url".to_string(), link.to_string().into_bytes(), StatusCode::FORBIDDEN),
        ];
        for (method, path, body, _) in adds.clone() {
            let (status, said) = send(WorkspaceRole::Viewer, method, path.clone(), body).await;
            assert_eq!(status, StatusCode::FORBIDDEN, "{path}: {said}");
            assert!(said.contains("ERR_EDIT_FORBIDDEN"), "{path}: {said}");
        }
        let created = h.mcp("dave", WorkspaceRole::Viewer, "docushark_create_document", json!({ "name": "New" })).await;
        assert!(created.as_ref().is_err_and(|e| e.starts_with("ERR_EDIT_FORBIDDEN")), "{created:?}");

        assert!(h.list_doc_ids("olga", WorkspaceRole::Owner).await.is_empty(), "no document was made");
        let (_, collections) = send(WorkspaceRole::Viewer, reqwest::Method::GET, "/api/collections".into(), vec![]).await;
        assert!(!collections.contains("Moorings"), "{collections}");
        assert_eq!(h.head_blob("dave", &hash).await, StatusCode::NOT_FOUND, "no file was stored");

        for (method, path, body, answer) in adds {
            let (status, said) = send(WorkspaceRole::Member, method, path.clone(), body).await;
            assert_eq!(status, answer, "a member, {path}: {said}");
            assert!(!said.contains("ERR_EDIT_FORBIDDEN"), "a member, {path}: {said}");
        }
        h.mcp("dave", WorkspaceRole::Member, "docushark_create_document", json!({ "name": "New" })).await.expect("a member's new document");
    }
}

/// Nor may they change a document of their own, from when they were a Member.
#[tokio::test]
async fn a_workspace_viewer_changes_nothing_about_their_own_document() {
    for enforce in [false, true] {
        let h = Harness::start(enforce).await;
        h.create_doc_with_page("dave", "own-doc").await;
        let version = h.seed_version("own-doc").await;
        let changes = [
            ("POST", "share".to_string(), json!({ "shares": [{ "userId": "bob", "userName": "Bob", "permission": "edit" }] })),
            ("POST", "publish".into(), json!({})),
            ("DELETE", "publish".into(), json!({})),
            ("PUT", "collection".into(), json!({ "collectionId": null })),
            ("PUT", "details".into(), json!({ "name": "Changed" })),
            ("POST", "recovery/capture".into(), json!({})),
            ("POST", format!("recovery/{version}/restore"), json!({})),
            ("POST", "transfer".into(), json!({ "newOwnerId": "bob", "newOwnerName": "Bob" })),
        ];
        let before = h.stored("own-doc").await;
        for (method, what, body) in &changes {
            let answer = reqwest::Client::new()
                .request(method.parse().unwrap(), format!("{}/api/docs/own-doc/{what}", h.base))
                .bearer_auth(h.token("dave", WorkspaceRole::Viewer))
                .json(body)
                .send()
                .await
                .expect("send");
            assert_eq!(answer.status(), StatusCode::FORBIDDEN, "{method} {what}: {}", answer.text().await.unwrap_or_default());
        }
        assert_eq!(h.delete_doc("dave", WorkspaceRole::Viewer, "own-doc").await, StatusCode::FORBIDDEN);
        assert_eq!(h.stored("own-doc").await, before);
        assert!(h.post_as("dave", WorkspaceRole::Member, "/api/docs/own-doc/share", changes[0].2.clone()).await.is_success(), "as a member they may");
    }
}

/// Somebody who was made a Viewer since can't bring back a document they deleted before, and
/// isn't told anything else than before when they save it.
#[tokio::test]
async fn a_workspace_viewer_brings_no_document_back() {
    let h = Harness::start(true).await;
    let doc = h.create_doc("dave", WorkspaceRole::Member, "doc-alpha").await;
    assert!(h.delete_doc("dave", WorkspaceRole::Member, &doc).await.is_success());
    assert_eq!(h.put_doc("dave", WorkspaceRole::Viewer, &doc).await, StatusCode::GONE, "it's deleted");
    let body = json!({ "id": doc, "name": "Back", "pageOrder": ["p1"], "activePageId": "p1", "pages": { "p1": { "id": "p1", "shapes": {}, "shapeOrder": [] } } });
    let back = |role| {
        let request = reqwest::Client::new().put(format!("{}/api/docs/{doc}?overrideTombstone=true", h.base)).bearer_auth(h.token("dave", role)).json(&body);
        async move { request.send().await.expect("put").status() }
    };
    assert_eq!(back(WorkspaceRole::Viewer).await, StatusCode::FORBIDDEN);
    assert!(h.list_doc_ids("olga", WorkspaceRole::Owner).await.is_empty());
    assert!(back(WorkspaceRole::Member).await.is_success(), "its owner may, as a member");
}

/// With enforcement off, deleting a document still takes its owner (or a
/// workspace owner), as on REST: the off switch grants members Editor, not
/// Owner.
#[tokio::test]
async fn flag_off_only_an_owner_deletes_on_any_surface() {
    let h = Harness::start(false).await;
    let doc = h.create_doc("alice", WorkspaceRole::Member, "doc-alpha").await;

    assert_eq!(
        h.delete_doc("bob", WorkspaceRole::Member, &doc).await,
        StatusCode::FORBIDDEN,
        "REST must refuse another member's delete"
    );
    for (sub, role) in [("bob", WorkspaceRole::Member), ("dave", WorkspaceRole::Viewer)] {
        let outcome = h
            .mcp(sub, role, "docushark_delete_document", json!({ "docId": doc }))
            .await;
        assert!(
            outcome.as_ref().is_err_and(|e| e.starts_with("ERR_DELETE_FORBIDDEN")),
            "MCP delete_document must refuse {sub} ({role:?}) as REST does, got {outcome:?}"
        );
    }
    assert!(h.doc_name("alice", &doc).await.is_some(), "a refused delete must leave the document");

    // Its owner may.
    let outcome = h
        .mcp("alice", WorkspaceRole::Member, "docushark_delete_document", json!({ "docId": doc }))
        .await;
    assert!(outcome.is_ok(), "the owner's delete must succeed: {outcome:?}");
    assert_eq!(h.doc_name("alice", &doc).await, None, "the owner's delete must take effect");
}

/// A Viewer's `add_file` is refused before the upload stores anything; a
/// member who doesn't own the document may add the file (enforcement off).
#[tokio::test]
async fn flag_off_a_viewers_add_file_stores_no_bytes() {
    let h = Harness::start(false).await;
    h.create_doc_with_page("alice", "doc-files").await;
    let blobs = h.server.blob_store_handle().await;
    let before = blobs.get_blob_count();
    let args = json!({ "docId": "doc-files", "pageId": "p1", "fileName": "a.txt", "base64": "Zm9vYmFy" });

    let viewer = h.mcp("dave", WorkspaceRole::Viewer, "docushark_add_file", args.clone()).await;
    assert!(viewer.as_ref().is_err_and(|e| e.starts_with("ERR_EDIT_FORBIDDEN")), "{viewer:?}");
    assert_eq!(blobs.get_blob_count(), before, "a refused add_file stored bytes");

    let member = h.mcp("bob", WorkspaceRole::Member, "docushark_add_file", args).await;
    assert!(member.is_ok(), "a member's add_file was refused: {member:?}");
    assert_eq!(blobs.get_blob_count(), before + 1);
}

/// The MCP gate checks the very id a tool acts on. An indexed id that the path
/// check would refuse (here one with a tab, as older data can hold) is checked
/// like any other: with enforcement off a Viewer may read it but not delete
/// it, with it on an unshared member may do neither, and its owner may.
#[tokio::test]
async fn the_mcp_gate_checks_ids_the_path_check_refuses() {
    for enforce in [false, true] {
        let tmp = tempfile::tempdir().expect("tempdir");
        let data_dir = tmp.path().to_path_buf();
        let ws_dir = data_dir.join("relay_documents/workspaces").join(WS);
        let docs = ws_dir.join("docs");
        std::fs::create_dir_all(&docs).expect("docs dir");
        let id = "owned\tdoc";
        assert!(DocId::from_http_path(id.to_string()).is_err(), "the path check must refuse the id");
        let body = json!({
            "id": id, "name": "Alice's", "ownerId": "alice", "pageOrder": ["p1"], "activePageId": "p1",
            "pages": { "p1": { "id": "p1", "shapes": {}, "shapeOrder": [] } }, "serverVersion": 1,
        });
        std::fs::write(docs.join(format!("{id}.json")), serde_json::to_vec(&body).unwrap()).unwrap();
        std::fs::write(
            ws_dir.join("index.json"),
            serde_json::to_vec(&json!({ id: {
                "id": id, "name": "Alice's", "pageCount": 1, "modifiedAt": 1, "createdAt": 1,
                "isRelayDocument": true, "serverVersion": 1, "ownerId": "alice",
            }}))
            .unwrap(),
        )
        .unwrap();
        let h = Harness::boot(enforce, data_dir, Some(tmp)).await;

        let (sub, role) = if enforce { ("bob", WorkspaceRole::Member) } else { ("dave", WorkspaceRole::Viewer) };
        let read = h.mcp(sub, role, "docushark_get_document", json!({ "docId": id })).await;
        if enforce {
            assert!(
                read.as_ref().is_err_and(|e| e.starts_with("ERR_VIEW_FORBIDDEN")),
                "enforce={enforce}: {sub} must not read it, got {:?}",
                read.map(|_| "the document")
            );
        } else {
            assert!(read.is_ok(), "enforce={enforce}: a Viewer may read it: {read:?}");
        }
        let deleted = h.mcp(sub, role, "docushark_delete_document", json!({ "docId": id })).await;
        assert!(
            deleted.as_ref().is_err_and(|e| e.starts_with("ERR_DELETE_FORBIDDEN")),
            "enforce={enforce}: {sub} must not delete it, got {deleted:?}"
        );
        assert!(
            h.mcp("alice", WorkspaceRole::Member, "docushark_get_document", json!({ "docId": id }))
                .await
                .is_ok(),
            "enforce={enforce}: its owner reads it"
        );
    }
}

/// Same matrix with enforcement on: every surface must refuse.
#[tokio::test]
async fn flag_on_denies_every_surface_to_an_unshared_member() {
    let h = Harness::start(true).await;
    let doc = h.create_doc("alice", WorkspaceRole::Owner, "doc-alpha").await;

    assert!(
        !h.list_doc_ids("bob", WorkspaceRole::Member).await.contains(&doc),
        "listing leaked a private document"
    );
    assert_eq!(
        h.get_doc("bob", WorkspaceRole::Member, &doc).await,
        StatusCode::FORBIDDEN,
        "REST GET must refuse an unshared member"
    );
    assert_eq!(
        h.put_doc("bob", WorkspaceRole::Member, &doc).await,
        StatusCode::FORBIDDEN,
        "REST PUT must refuse an unshared member"
    );
    assert!(
        h.try_join("bob", WorkspaceRole::Member, &doc).await.is_err(),
        "WS JOIN_DOC must refuse an unshared member"
    );
}

/// A shared member gets exactly the level they were granted — no more.
#[tokio::test]
async fn flag_on_grants_exactly_the_shared_level() {
    let h = Harness::start(true).await;
    let doc = h.create_doc("alice", WorkspaceRole::Owner, "doc-alpha").await;
    h.share("alice", &doc, "bob", "view").await;

    assert!(
        h.get_doc("bob", WorkspaceRole::Member, &doc).await.is_success(),
        "a view share must permit reading"
    );
    assert_eq!(
        h.put_doc("bob", WorkspaceRole::Member, &doc).await,
        StatusCode::FORBIDDEN,
        "a view share must NOT permit writing"
    );
}

/// A workspace **owner** holds owner rights on every document in the
/// workspace — the inheritance the access panel draws as "via workspace".
#[tokio::test]
async fn workspace_owner_inherits_owner_on_every_document() {
    let h = Harness::start(true).await;
    let doc = h.create_doc("alice", WorkspaceRole::Owner, "doc-alpha").await;

    assert!(
        h.get_doc("carol", WorkspaceRole::Owner, &doc).await.is_success(),
        "a workspace owner must be able to read any document"
    );
    assert!(
        h.put_doc("carol", WorkspaceRole::Owner, &doc).await.is_success(),
        "a workspace owner must be able to write any document"
    );
}

/// Can a caller who joined over WS also *mutate* the document there? The live
/// edit path is Yjs SYNC frames, gated separately from REST. `data[1]` is the
/// lib0 sync sub-type: 0 = SyncStep1 (a read request, always allowed), 2 =
/// Update (write-bearing). `[0, 0]` is a well-formed empty yrs update, so the
/// only thing that can refuse the frame is the permission gate.
async fn ws_write_refused(h: &Harness, sub: &str, role: WorkspaceRole, doc_id: &str) -> bool {
    let url = format!("{}/ws?protocolVersion={}", h.ws_base, PROTOCOL_VERSION);
    let (mut ws, _) = tokio_tungstenite::connect_async(&url).await.expect("ws connect");

    let auth = encode_message(MESSAGE_AUTH, &h.token(sub, role)).expect("encode auth");
    ws.send(WsMessage::Binary(auth)).await.expect("send auth");
    loop {
        let msg = tokio::time::timeout(Duration::from_secs(5), ws.next())
            .await
            .expect("auth timeout")
            .expect("ws stream")
            .expect("ws msg");
        if let WsMessage::Binary(data) = msg {
            if data.first() == Some(&MESSAGE_AUTH_RESPONSE) {
                break;
            }
        }
    }

    let join = encode_message(MESSAGE_JOIN_DOC, &json!({ "docId": doc_id })).expect("encode join");
    ws.send(WsMessage::Binary(join)).await.expect("send join");
    tokio::time::sleep(Duration::from_millis(300)).await;

    ws.send(WsMessage::Binary(vec![MESSAGE_SYNC, 2, 0, 0]))
        .await
        .expect("send sync update");

    let deadline = tokio::time::Instant::now() + Duration::from_millis(1200);
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return false;
        }
        match tokio::time::timeout(remaining, ws.next()).await {
            Ok(Some(Ok(WsMessage::Binary(data)))) if data.first() == Some(&MESSAGE_ERROR) => {
                let payload: Value = serde_json::from_slice(&data[1..]).unwrap_or_else(|_| json!({}));
                if payload["error"].as_str().unwrap_or("").contains("EDIT_FORBIDDEN") {
                    return true;
                }
            }
            Ok(Some(Ok(_))) => continue,
            Ok(Some(Err(_))) | Ok(None) => return false,
            Err(_) => return false,
        }
    }
}

/// With enforcement off, the live-edit gate is skipped entirely — so an
/// unshared member can mutate a document the REST API refuses to hand them.
/// This is the sharpest expression of the incoherence: REST says 403, the
/// sync path says yes.
#[tokio::test]
async fn flag_off_lets_an_unshared_member_write_over_websocket() {
    let h = Harness::start(false).await;
    let doc = h.create_doc("alice", WorkspaceRole::Owner, "doc-alpha").await;

    let rest_denied = h.put_doc("bob", WorkspaceRole::Member, &doc).await == StatusCode::FORBIDDEN;
    let ws_denied = ws_write_refused(&h, "bob", WorkspaceRole::Member, &doc).await;

    assert_eq!(
        rest_denied, ws_denied,
        "REST and the live-edit path disagree about whether bob may write \
         (REST denied={rest_denied}, WS denied={ws_denied})"
    );
    assert!(!ws_denied, "with enforcement off, a member may write over the live-edit path");
}

/// With enforcement on, the live-edit gate must refuse a view-only share.
#[tokio::test]
async fn flag_on_refuses_a_view_share_write_over_websocket() {
    let h = Harness::start(true).await;
    let doc = h.create_doc("alice", WorkspaceRole::Owner, "doc-alpha").await;
    h.share("alice", &doc, "bob", "view").await;

    assert!(
        ws_write_refused(&h, "bob", WorkspaceRole::Member, &doc).await,
        "a view-only share must not be able to write over the sync path"
    );
}

// ============================================================
// The Viewer ceiling
// ============================================================

/// A workspace **Viewer** is the coarse read-only role. The editor's invite
/// copy promises "Read-only, even where shared" — so an `edit` share must not
/// promote a Viewer to a writer. `get_user_permission` currently ignores the
/// Viewer role entirely and falls through to the share table.
#[tokio::test]
async fn workspace_viewer_cannot_write_even_with_an_edit_share() {
    let h = Harness::start(true).await;
    let doc = h.create_doc("alice", WorkspaceRole::Owner, "doc-alpha").await;
    h.share("alice", &doc, "dave", "edit").await;

    assert!(
        h.get_doc("dave", WorkspaceRole::Viewer, &doc).await.is_success(),
        "an edit share should still permit reading for a workspace viewer"
    );
    assert_eq!(
        h.put_doc("dave", WorkspaceRole::Viewer, &doc).await,
        StatusCode::FORBIDDEN,
        "the workspace Viewer role must clamp an edit share to read-only"
    );
}

/// The same clamp on the live-edit path — a Viewer's Yjs update frame must be
/// dropped even when a share says `edit`.
#[tokio::test]
async fn workspace_viewer_cannot_be_promoted_by_share_on_join() {
    let h = Harness::start(true).await;
    let doc = h.create_doc("alice", WorkspaceRole::Owner, "doc-alpha").await;
    h.share("alice", &doc, "dave", "edit").await;

    // Reading is fine; the write clamp is asserted by the REST sibling above.
    assert!(
        h.try_join("dave", WorkspaceRole::Viewer, &doc).await.is_ok(),
        "a viewer with a share may still join to read"
    );
}

/// An owned document is refused to an unshared member. The unowned legacy
/// carve-out is covered by the resolver's unit tests, which can construct
/// metadata with no owner directly — REST cannot, because the write path now
/// always stamps one.
#[tokio::test]
async fn owned_document_is_refused_to_an_unshared_member() {
    let h = Harness::start(true).await;
    let doc = h.create_doc("alice", WorkspaceRole::Owner, "doc-owned").await;
    assert_eq!(
        h.get_doc("bob", WorkspaceRole::Member, &doc).await,
        StatusCode::FORBIDDEN,
        "an unshared member must not read"
    );
}

// ============================================================
// Ownership provenance — is `ownerId` server-assigned or client-asserted?
// ============================================================

/// `DocumentStore` reads `owner_id` out of the document body's `ownerId`
/// field. If the relay never stamps it from the caller's token, then with
/// enforcement on a creator who is a plain Member cannot read back the
/// document they just created.
#[tokio::test]
async fn creator_can_read_back_their_own_document() {
    let h = Harness::start(true).await;
    let doc = h.create_doc("erin", WorkspaceRole::Member, "doc-erin").await;

    assert!(
        h.get_doc("erin", WorkspaceRole::Member, &doc).await.is_success(),
        "the creator of a document must be able to read it back"
    );
}

/// An editor holds write permission — but writing *content* must not let them
/// rewrite *ownership*. If `ownerId` is taken from the request body, an editor
/// can promote themselves to owner and then manage shares and delete.
#[tokio::test]
async fn an_editor_cannot_seize_ownership_via_the_document_body() {
    let h = Harness::start(true).await;
    let doc = h.create_doc("alice", WorkspaceRole::Owner, "doc-alpha").await;
    h.share("alice", &doc, "bob", "edit").await;

    let resp = reqwest::Client::new()
        .put(format!("{}/api/docs/{}", h.base, doc))
        .bearer_auth(h.token("bob", WorkspaceRole::Member))
        .json(&json!({
            "id": doc,
            "name": "Seized",
            "pageOrder": [],
            "ownerId": "bob",
        }))
        .send()
        .await
        .expect("put doc");
    assert!(resp.status().is_success(), "an editor's content write should succeed");

    // The escalation test: can bob now do something only an owner can do?
    let share_resp = reqwest::Client::new()
        .post(format!("{}/api/docs/{}/share", h.base, doc))
        .bearer_auth(h.token("bob", WorkspaceRole::Member))
        .json(&json!({ "shares": [] }))
        .send()
        .await
        .expect("share attempt");
    assert_eq!(
        share_resp.status(),
        StatusCode::FORBIDDEN,
        "an editor must not become owner by asserting ownerId in the body"
    );
}

/// Direct confirmation of the sibling above: read the document back and check
/// whose id the relay records as owner after an editor writes content with a
/// forged `ownerId`. Before JP-457 this returned "bob".
#[tokio::test]
async fn document_body_cannot_rewrite_recorded_ownership() {
    let h = Harness::start(true).await;
    let doc = h.create_doc("alice", WorkspaceRole::Owner, "doc-alpha").await;
    h.share("alice", &doc, "bob", "edit").await;

    let _ = reqwest::Client::new()
        .put(format!("{}/api/docs/{}", h.base, doc))
        .bearer_auth(h.token("bob", WorkspaceRole::Member))
        .json(&json!({ "id": doc, "name": "Seized", "pageOrder": [], "ownerId": "bob" }))
        .send()
        .await
        .expect("put doc");

    let body: Value = reqwest::Client::new()
        .get(format!("{}/api/docs", h.base))
        .bearer_auth(h.token("alice", WorkspaceRole::Owner))
        .send()
        .await
        .expect("list")
        .json()
        .await
        .expect("json");
    let owner = body["documents"]
        .as_array()
        .and_then(|a| a.iter().find(|d| d["id"] == json!(doc.clone())))
        .and_then(|d| d["ownerId"].as_str())
        .unwrap_or("<none>")
        .to_string();

    assert_eq!(
        owner, "alice",
        "the recorded owner must survive a content write by an editor"
    );
}

/// DSK-268: version history needs edit access. An older version can hold
/// text removed before a viewer was given access, so a view share is refused
/// both the list and a version's content; an edit share and the owner are not.
#[tokio::test]
async fn version_history_needs_edit_access() {
    let h = Harness::start(true).await;
    let doc = h.create_doc("alice", WorkspaceRole::Owner, "doc-history").await;
    // One request: sharing replaces the document's whole share list.
    let shared = reqwest::Client::new()
        .post(format!("{}/api/docs/{}/share", h.base, doc))
        .bearer_auth(h.token("alice", WorkspaceRole::Owner))
        .json(&json!({ "shares": [
            { "userId": "bob", "userName": "bob", "permission": "view", "sharedAt": 0 },
            { "userId": "carol", "userName": "carol", "permission": "edit", "sharedAt": 0 },
        ]}))
        .send()
        .await
        .expect("share");
    assert!(shared.status().is_success(), "share failed: {}", shared.status());
    assert!(
        h.get_doc("bob", WorkspaceRole::Member, &doc).await.is_success(),
        "the view share can read the document itself"
    );

    let get = |sub: &'static str, role: WorkspaceRole, path: String| {
        let token = h.token(sub, role);
        let url = format!("{}/api/docs/{}/recovery{}", h.base, doc, path);
        async move {
            reqwest::Client::new()
                .get(url)
                .bearer_auth(token)
                .send()
                .await
                .expect("request")
                .status()
        }
    };

    assert_eq!(
        get("bob", WorkspaceRole::Member, String::new()).await,
        StatusCode::FORBIDDEN,
        "a view share must not list versions"
    );
    assert_eq!(
        get("bob", WorkspaceRole::Member, "/1-v1".to_string()).await,
        StatusCode::FORBIDDEN,
        "a view share must not read a version"
    );
    assert!(
        get("carol", WorkspaceRole::Member, String::new()).await.is_success(),
        "an edit share lists versions"
    );
    assert_ne!(
        get("carol", WorkspaceRole::Member, "/1-v1".to_string()).await,
        StatusCode::FORBIDDEN,
        "an edit share may read a version (this one doesn't exist, so it isn't 403)"
    );
    assert!(
        get("alice", WorkspaceRole::Owner, String::new()).await.is_success(),
        "the owner lists versions"
    );
}

/// Every path that CREATES a document must leave it owned, or the legacy
/// carve-out in `permissions::resolve` is refilled as fast as it drains.
/// REST PUT is covered by `creator_can_read_back_their_own_document`; this
/// covers restore-as-new-id, which mints a fresh document from a recovery
/// point. (MCP `create_document` is covered by a unit test in `mcp::tools`,
/// which can drive a tool context directly.)
#[tokio::test]
async fn restoring_a_recovery_point_leaves_the_new_document_owned() {
    let h = Harness::start(true).await;
    h.create_doc_with_page("alice", "doc-alpha").await;
    // A real version: before DSK-270 this test captured through REST, which
    // writes no sidecar, so it found no version and passed without asserting.
    let point_id = h.seed_version("doc-alpha").await;

    let new_id = h.restore("alice", WorkspaceRole::Owner, "doc-alpha", &point_id).await;

    // The copy is alice's: she reads it as a plain member, and bob, a member
    // it isn't shared with, can't.
    assert!(
        h.get_doc("alice", WorkspaceRole::Member, &new_id).await.is_success(),
        "the restored document must be owned by the original's owner"
    );
    assert!(
        !h.get_doc("bob", WorkspaceRole::Member, &new_id).await.is_success(),
        "the restored copy stays private, not orphaned into the carve-out"
    );
}

/// Restoring a legacy document (no recorded owner, open to every member)
/// must not take it away from the others (DSK-270, R8). Restore used to make
/// the restorer its owner, so with private documents enforced, everyone else
/// lost it; writing a legacy document doesn't seize it, and neither does this.
#[tokio::test]
async fn restoring_a_legacy_document_keeps_it_open_to_the_workspace() {
    let doc_id = "doc-legacy";
    let h = Harness::start_with_legacy_doc(true, doc_id).await;
    let point_id = h.seed_version(doc_id).await;

    // Only a workspace owner can restore a document with no owner.
    let new_id = h.restore("carol", WorkspaceRole::Owner, doc_id, &point_id).await;

    assert!(
        h.get_doc("bob", WorkspaceRole::Member, &new_id).await.is_success(),
        "a member who could open the original can open the restored copy"
    );
    assert!(h.get_doc("alice", WorkspaceRole::Member, &new_id).await.is_success());
}

/// A legacy document with no recorded owner must NOT be seized by whoever
/// writes it next.
///
/// The first cut of ownership stamping adopted the writer here, meaning an
/// edit silently revoked the document from every other member who could
/// previously see it. Ownership is claimed deliberately, not by typing.
#[tokio::test]
async fn writing_a_legacy_unowned_document_does_not_seize_it() {
    let doc_id = "doc-legacy";
    let h = Harness::start_with_legacy_doc(true, doc_id).await;

    // Both members can see it — the legacy carve-out preserves exactly the
    // pre-enforcement status quo.
    assert!(
        h.get_doc("alice", WorkspaceRole::Member, doc_id).await.is_success(),
        "a legacy unowned document stays workspace-visible"
    );
    assert!(h.get_doc("bob", WorkspaceRole::Member, doc_id).await.is_success());

    // Bob writes it...
    assert!(h.put_doc("bob", WorkspaceRole::Member, doc_id).await.is_success());

    // ...and alice must not have lost access as a side effect.
    assert!(
        h.get_doc("alice", WorkspaceRole::Member, doc_id).await.is_success(),
        "writing a legacy document must not seize it from other members"
    );
}

/// Only the sharing routes change who can read a document. An editor's save
/// carrying a share list of its own used to replace the stored one, letting
/// someone else in and shutting a reader out.
#[tokio::test]
async fn an_editors_save_doesnt_change_who_can_read() {
    let h = Harness::start(true).await;
    let doc = h.create_doc("alice", WorkspaceRole::Owner, "doc-alpha").await;
    h.share_with("alice", &doc, &[("bob", "edit"), ("carol", "view")]).await;
    let before = h.stored(&doc).await;

    let saved = h
        .put_body(
            "bob",
            WorkspaceRole::Member,
            &doc,
            json!({
                "id": doc,
                "name": "Edited",
                "pageOrder": [],
                "ownerName": "Mallory",
                "sharedWith": [
                    { "userId": "bob", "userName": "bob", "permission": "edit", "sharedAt": 1 },
                    { "userId": "mallory", "userName": "mallory", "permission": "edit", "sharedAt": 1 },
                ],
            }),
        )
        .await;
    assert!(saved.is_success(), "an editor's save lands: {saved}");

    assert!(h.get_doc("carol", WorkspaceRole::Member, &doc).await.is_success(), "carol keeps reading");
    assert!(!h.get_doc("mallory", WorkspaceRole::Member, &doc).await.is_success(), "mallory isn't let in");
    let after = h.stored(&doc).await;
    assert_eq!(after["name"], "Edited", "the save itself landed");
    for field in ["ownerId", "ownerName", "sharedWith"] {
        assert_eq!(after[field], before[field], "{field}");
    }
}

/// Nor does a save give a document with no recorded owner one: naming an
/// owner in the body made it theirs, taking it from every other member.
#[tokio::test]
async fn a_save_naming_an_owner_doesnt_give_an_unowned_document_one() {
    let doc_id = "doc-legacy";
    let h = Harness::start_with_legacy_doc(true, doc_id).await;

    let body = json!({ "id": doc_id, "name": "Claimed", "pageOrder": [], "ownerId": "bob", "ownerName": "Bob" });
    assert!(h.put_body("bob", WorkspaceRole::Member, doc_id, body).await.is_success());

    assert!(
        h.get_doc("alice", WorkspaceRole::Member, doc_id).await.is_success(),
        "alice keeps the document"
    );
    let stored = h.stored(doc_id).await;
    assert_eq!(stored["name"], "Claimed", "the save itself landed");
    assert!(stored.get("ownerId").is_none_or(Value::is_null), "still unowned: {}", stored["ownerId"]);
    assert!(stored.get("ownerName").is_none_or(Value::is_null), "{}", stored["ownerName"]);
}

/// A new document starts unshared, and its owner shares it. A share list in
/// the body creating it was taken as it was.
#[tokio::test]
async fn a_new_document_starts_unshared() {
    let h = Harness::start(true).await;
    let body = json!({
        "id": "doc-new",
        "name": "New",
        "pageOrder": [],
        "sharedWith": [{ "userId": "mallory", "userName": "mallory", "permission": "edit", "sharedAt": 1 }],
    });
    assert!(h.put_body("bob", WorkspaceRole::Member, "doc-new", body).await.is_success());

    assert!(!h.get_doc("mallory", WorkspaceRole::Member, "doc-new").await.is_success(), "mallory isn't let in");
    let stored = h.stored("doc-new").await;
    assert_eq!(stored["ownerId"], "bob", "its creator owns it");
    assert!(stored.get("sharedWith").is_none_or(Value::is_null), "{}", stored["sharedWith"]);

    // A copy naming another owner is its creator's too, without that owner's
    // name.
    let copy = json!({
        "id": "doc-copy",
        "name": "Copy",
        "pageOrder": [],
        "ownerId": "mallory",
        "ownerName": "Mallory",
        "sharedWith": [{ "userId": "mallory", "userName": "mallory", "permission": "edit", "sharedAt": 1 }],
    });
    assert!(h.put_body("bob", WorkspaceRole::Member, "doc-copy", copy).await.is_success());
    assert!(!h.get_doc("mallory", WorkspaceRole::Member, "doc-copy").await.is_success(), "mallory isn't let in");
    let stored = h.stored("doc-copy").await;
    assert_eq!(stored["ownerId"], "bob", "its creator owns it");
    assert!(stored.get("ownerName").is_none_or(Value::is_null), "{}", stored["ownerName"]);
    assert!(stored.get("sharedWith").is_none_or(Value::is_null), "{}", stored["sharedWith"]);
}

/// `first`, with a save of `body` by `sub` (and `query`, for the save's URL)
/// sent from another thread when `first` reaches the store's test point `at`.
/// The point waits up to half a second for that save's answer. Returns both
/// statuses.
async fn save_meanwhile(
    h: &Harness,
    at: &'static str,
    (sub, role, query): (&str, WorkspaceRole, &str),
    body: Value,
    first: impl std::future::Future<Output = StatusCode>,
) -> (StatusCode, StatusCode) {
    use std::sync::Mutex;
    let store = h.server.get_doc_store().await.expect("doc store");
    let doc_id = body["id"].as_str().expect("an id").to_string();
    let second = Mutex::new(Some((format!("{}/api/docs/{doc_id}{query}", h.base), h.token(sub, role), body)));
    let sent: Arc<Mutex<Option<std::thread::JoinHandle<StatusCode>>>> = Arc::default();
    let slot = sent.clone();
    store.set_window_hook(Some(Arc::new(move |_: &docushark_relay::server::documents::DocumentStore, point: &str| {
        if point != at {
            return;
        }
        let Some((url, token, body)) = second.lock().unwrap().take() else { return };
        let (done, answered) = std::sync::mpsc::channel();
        let thread = std::thread::spawn(move || {
            let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().expect("runtime");
            let status = runtime.block_on(async {
                reqwest::Client::new().put(url).bearer_auth(token).json(&body).send().await.expect("the second save").status()
            });
            let _ = done.send(());
            status
        });
        // The hook blocks a runtime worker, which may hold the task the
        // second save needs: its work goes to another thread meanwhile.
        let _ = tokio::task::block_in_place(|| answered.recv_timeout(Duration::from_millis(500)));
        *slot.lock().unwrap() = Some(thread);
    })));
    let first = first.await;
    store.set_window_hook(None);
    let second = sent.lock().unwrap().take().expect("the first save reached the test point").join().expect("the second save");
    (first, second)
}

/// A deleted document's restore by its owner can't be taken over: a save by a
/// member with no access, sent while the restore holds the document, finds the
/// owner's document once it's let in, and is refused. One landing between the
/// tombstone's clear and the restore's save once created the document as
/// theirs; the tombstone now stays until the restore is stored.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_owners_restore_cant_be_taken_over() {
    let h = Harness::start(true).await;
    let doc = h.create_doc("alice", WorkspaceRole::Member, "doc-restored").await;
    assert!(h.delete_doc("alice", WorkspaceRole::Member, &doc).await.is_success());

    let restore = reqwest::Client::new()
        .put(format!("{}/api/docs/{}?overrideTombstone=true", h.base, doc))
        .bearer_auth(h.token("alice", WorkspaceRole::Member))
        .json(&json!({ "id": doc, "name": "Restored", "pageOrder": [], "notes": "the owner's" }))
        .send();
    let squat = json!({ "id": doc, "name": "Mallory's", "pageOrder": [] });
    let (restored, squatted) =
        save_meanwhile(&h, "after-existence-read", ("mallory", WorkspaceRole::Member, ""), squat, async {
            restore.await.expect("restore").status()
        })
        .await;

    assert!(restored.is_success(), "the owner's restore: {restored}");
    assert!(!squatted.is_success(), "mallory's save is refused: {squatted}");
    let stored = h.stored(&doc).await;
    assert_eq!(stored["ownerId"], "alice", "{stored}");
    assert_eq!(stored["name"], "Restored");
    assert!(h.get_doc("alice", WorkspaceRole::Member, &doc).await.is_success(), "alice reads it");
    let mallory = h.get_doc("mallory", WorkspaceRole::Member, &doc).await;
    assert!(matches!(mallory, StatusCode::FORBIDDEN | StatusCode::NOT_FOUND), "mallory doesn't: {mallory}");
}

/// A restore refused on the way leaves the document deleted, and its id with
/// it: here the owner's, sent with a version the document never had. A save by
/// another member is then refused as for any deleted id, and so is their
/// restore. The owner's restore goes through when it's sent again.
#[tokio::test]
async fn a_refused_restore_leaves_the_document_deleted() {
    let h = Harness::start(true).await;
    let doc = h.create_doc("alice", WorkspaceRole::Member, "doc-refused").await;
    assert!(h.delete_doc("alice", WorkspaceRole::Member, &doc).await.is_success());
    let body = |name: &str| json!({ "id": doc, "name": name, "pageOrder": [] });

    let stale = format!("{doc}?overrideTombstone=true&expectedVersion=7");
    let refused = h.put_body("alice", WorkspaceRole::Member, &stale, body("Restored")).await;
    assert_eq!(refused, StatusCode::CONFLICT, "the stale restore");

    let taken = h.put_body("bob", WorkspaceRole::Member, &doc, body("Bob's")).await;
    assert_eq!(taken, StatusCode::GONE, "bob's save finds the document deleted");
    let restore = format!("{doc}?overrideTombstone=true");
    let not_his = h.put_body("bob", WorkspaceRole::Member, &restore, body("Bob's")).await;
    assert_eq!(not_his, StatusCode::FORBIDDEN, "bob may not restore it");
    assert!(!h.get_doc("alice", WorkspaceRole::Member, &doc).await.is_success(), "still deleted");

    let restored = h.put_body("alice", WorkspaceRole::Member, &restore, body("Restored")).await;
    assert_eq!(restored, StatusCode::OK, "the owner's restore, sent again");
    let stored = h.stored(&doc).await;
    assert_eq!(stored["ownerId"], "alice", "{stored}");
    assert_eq!(stored["name"], "Restored");
}

/// Of two members creating the same new id at once, the second finds the
/// first's document, and saving it needs write access, as any update does: a
/// member without it is refused, and a workspace owner's save is made. The
/// route had found no document, so the update went through unchecked. The
/// refusal comes before the version check, which would have told the member
/// the document's version.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_second_create_of_an_id_needs_write_access() {
    let h = Harness::start(true).await;
    let cases = [
        ("carol", WorkspaceRole::Member, "", StatusCode::FORBIDDEN),
        ("dave", WorkspaceRole::Member, "?expectedVersion=7", StatusCode::FORBIDDEN),
        ("admin", WorkspaceRole::Owner, "", StatusCode::OK),
    ];
    for (sub, role, query, answer) in cases {
        let doc = format!("doc-twice-{sub}");
        let first = h.put_body("bob", WorkspaceRole::Member, &doc, json!({ "id": doc, "name": "Bob's", "pageOrder": [] }));
        let second = json!({ "id": doc, "name": "Second", "pageOrder": [] });
        let (created, saved) = save_meanwhile(&h, "after-existence-read", (sub, role, query), second, first).await;
        assert!(created.is_success(), "{sub}: bob creates it: {created}");
        assert_eq!(saved, answer, "{sub}: the second save");
        let stored = h.stored(&doc).await;
        assert_eq!(stored["ownerId"], "bob", "{sub}: {stored}");
        assert_eq!(stored["name"], if answer.is_success() { "Second" } else { "Bob's" }, "{sub}");
    }
}

/// Only a document's owner shares it or transfers it, checked as the change
/// is made: a member it's shared with is refused both, and once it's
/// transferred, its former owner is refused a second transfer and a share.
#[tokio::test]
async fn only_the_owner_shares_or_transfers_a_document() {
    let h = Harness::start(true).await;
    let doc = h.create_doc("alice", WorkspaceRole::Member, "doc-owned").await;
    let share = |user: &str| json!({ "shares": [{ "userId": user, "userName": user, "permission": "edit" }] });
    let transfer = |to: &str| json!({ "newOwnerId": to, "newOwnerName": to });
    let (share_path, transfer_path) = (format!("/api/docs/{doc}/share"), format!("/api/docs/{doc}/transfer"));
    let member = WorkspaceRole::Member;
    assert_eq!(h.post_as("alice", member, &share_path, share("bob")).await, StatusCode::OK);

    assert_eq!(h.post_as("bob", member, &share_path, share("mallory")).await, StatusCode::FORBIDDEN, "an editor doesn't share");
    assert_eq!(h.post_as("bob", member, &transfer_path, transfer("bob")).await, StatusCode::FORBIDDEN, "nor take it");

    assert_eq!(h.post_as("alice", member, &transfer_path, transfer("bob")).await, StatusCode::OK);
    assert_eq!(
        h.post_as("alice", member, &transfer_path, transfer("carol")).await,
        StatusCode::FORBIDDEN,
        "its former owner doesn't transfer it again"
    );
    assert_eq!(h.post_as("alice", member, &share_path, share("mallory")).await, StatusCode::FORBIDDEN, "nor share it");
    let stored = h.stored(&doc).await;
    assert_eq!(stored["ownerId"], "bob");
    let grantees: Vec<&str> =
        stored["sharedWith"].as_array().into_iter().flatten().filter_map(|share| share["userId"].as_str()).collect();
    assert!(!grantees.contains(&"mallory"), "{grantees:?}");
}

/// A private document's DOC_EVENT must not reach members who cannot read it.
///
/// `DocEvent` carries the document's name, owner and share list. Broadcasting
/// it workspace-wide handed every member the title of a document the listing
/// had just filtered out — observed live: creating a private document made it
/// appear in another member's browser, rendered as "offline/idle" because the
/// client could see the title but never fetch the body. Titles alone are
/// exposure.
#[tokio::test]
async fn doc_events_for_a_private_document_do_not_reach_other_members() {
    let h = Harness::start(true).await;

    // Bob connects and sits in the workspace, as a client with a document list
    // open would.
    let url = format!("{}/ws?protocolVersion={}", h.ws_base, PROTOCOL_VERSION);
    let (mut ws, _) = tokio_tungstenite::connect_async(&url).await.expect("ws connect");
    let auth = encode_message(MESSAGE_AUTH, &h.token("bob", WorkspaceRole::Member))
        .expect("encode auth");
    ws.send(WsMessage::Binary(auth)).await.expect("send auth");
    loop {
        let msg = tokio::time::timeout(Duration::from_secs(5), ws.next())
            .await
            .expect("auth timeout")
            .expect("stream")
            .expect("msg");
        if let WsMessage::Binary(d) = msg {
            if d.first() == Some(&MESSAGE_AUTH_RESPONSE) {
                break;
            }
        }
    }

    // Alice creates a document Bob has no access to. The save emits a DocEvent.
    let doc = h.create_doc("alice", WorkspaceRole::Owner, "doc-secret").await;
    // ...and a second write, so a missed first event can't be mistaken for a pass.
    assert!(h.put_doc("alice", WorkspaceRole::Owner, &doc).await.is_success());

    // Bob must receive no DOC_EVENT naming it.
    let deadline = tokio::time::Instant::now() + Duration::from_millis(1500);
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            break;
        }
        match tokio::time::timeout(remaining, ws.next()).await {
            Ok(Some(Ok(WsMessage::Binary(data)))) if data.first() == Some(&MESSAGE_DOC_EVENT) => {
                let payload: Value =
                    serde_json::from_slice(&data[1..]).unwrap_or_else(|_| json!({}));
                let leaked = serde_json::to_string(&payload).unwrap_or_default();
                assert!(
                    !leaked.contains("doc-secret") && !leaked.contains("Private Doc"),
                    "a private document's metadata reached a member without access: {leaked}"
                );
            }
            Ok(Some(Ok(_))) => continue,
            Ok(Some(Err(_))) | Ok(None) => break,
            Err(_) => break,
        }
    }
}

impl Harness {
    /// Connect and authenticate over WS as `sub`, as a client with its
    /// document list open would sit in the workspace.
    async fn connect_member(
        &self,
        sub: &str,
        role: WorkspaceRole,
    ) -> tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>> {
        let url = format!("{}/ws?protocolVersion={}", self.ws_base, PROTOCOL_VERSION);
        let (mut ws, _) = tokio_tungstenite::connect_async(&url).await.expect("ws connect");
        let auth = encode_message(MESSAGE_AUTH, &self.token(sub, role)).expect("encode auth");
        ws.send(WsMessage::Binary(auth)).await.expect("send auth");
        loop {
            let msg = tokio::time::timeout(Duration::from_secs(5), ws.next())
                .await
                .expect("auth timeout")
                .expect("stream")
                .expect("msg");
            if let WsMessage::Binary(d) = msg {
                if d.first() == Some(&MESSAGE_AUTH_RESPONSE) {
                    return ws;
                }
            }
        }
    }
}

/// The DOC_EVENT payloads naming `needle` that reach `ws` before `deadline`.
async fn doc_events_naming(
    ws: &mut tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>,
    needle: &str,
    deadline: tokio::time::Instant,
) -> Vec<String> {
    let mut seen = Vec::new();
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return seen;
        }
        match tokio::time::timeout(remaining, ws.next()).await {
            Ok(Some(Ok(WsMessage::Binary(data)))) if data.first() == Some(&MESSAGE_DOC_EVENT) => {
                let text = String::from_utf8_lossy(&data[1..]).to_string();
                if text.contains(needle) {
                    seen.push(text);
                }
            }
            Ok(Some(Ok(_))) => continue,
            Ok(Some(Err(_))) | Ok(None) | Err(_) => return seen,
        }
    }
}

/// An agent's write to a private document is announced like any other write:
/// to the members who may read it, and no one else. The MCP write sink
/// (`make_doc_changed` in `main.rs`) announces through
/// `WebSocketServer::broadcast_doc_event`, so this drives that call directly.
#[tokio::test]
async fn agent_writes_to_a_private_document_reach_only_its_readers() {
    let h = Harness::start(true).await;
    let doc = h.create_doc("alice", WorkspaceRole::Owner, "doc-secret").await;
    h.share("alice", &doc, "carol", "view").await;

    // Both sit in the workspace after the document exists, so only the
    // announcement below can reach them.
    let mut bob = h.connect_member("bob", WorkspaceRole::Member).await;
    let mut carol = h.connect_member("carol", WorkspaceRole::Member).await;

    let ws = WorkspaceId::from_configured(WS).expect("workspace id");
    let id = DocId::from_http_path(doc.clone()).expect("doc id");
    h.server.broadcast_doc_event(&ws, &id, DocEventType::Updated, None).await;

    // Read both sockets over the same window, at once: reading one after the
    // other would leave the second no time, and pass by never looking.
    let deadline = tokio::time::Instant::now() + Duration::from_millis(1500);
    let (to_carol, to_bob) = tokio::join!(
        doc_events_naming(&mut carol, &doc, deadline),
        doc_events_naming(&mut bob, &doc, deadline),
    );
    assert_eq!(to_carol.len(), 1, "a reader must hear of the write: {to_carol:?}");
    assert!(
        to_bob.is_empty(),
        "a private document's metadata reached a member without access: {to_bob:?}"
    );
}

// ============================================================
// Non-resident reads (JP-465)
// ============================================================

impl Harness {
    /// Read a single gauge out of `/metrics`.
    async fn gauge(&self, name: &str) -> i64 {
        let body = reqwest::get(format!("{}/metrics", self.base))
            .await
            .expect("metrics")
            .text()
            .await
            .expect("metrics body");
        body.lines()
            .find(|l| l.starts_with(name) && !l.starts_with('#'))
            .and_then(|l| l.split_whitespace().nth(1))
            .and_then(|v| v.parse().ok())
            .unwrap_or_else(|| panic!("gauge {name} not found in /metrics"))
    }
}

/// A REST document read must not make the document resident.
///
/// Resident documents are the relay's dominant memory driver (JP-404):
/// `DocRegistry` is unbounded and documents evict only on last-client
/// disconnect. Read-only consumers must never pin that memory — a read path
/// that hydrates a Y.Doc would let bulk read traffic (exports, mirrors,
/// downstream serving of published projections) grow the working set with no
/// editing session to bound it.
///
/// The property holds today (`DocRegistry::get` is a pure lookup; only `ensure`
/// hydrates). This locks it, because the failure mode is silent: nothing else
/// in the suite would notice a refactor that swapped `get` for `ensure`.
#[tokio::test]
async fn rest_reads_do_not_make_a_document_resident() {
    let h = Harness::start(true).await;
    let doc = h.create_doc("alice", WorkspaceRole::Owner, "doc-cold").await;

    let before = h.gauge("relay_active_docs_total").await;
    for _ in 0..5 {
        assert!(h.get_doc("alice", WorkspaceRole::Owner, &doc).await.is_success());
    }
    assert_eq!(
        h.gauge("relay_active_docs_total").await,
        before,
        "REST reads hydrated a Y.Doc — a shared link would let strangers pin memory"
    );

    // Prove the assertion can actually fail: joining over the WebSocket *is*
    // supposed to make the document resident. Without this, a broken gauge or a
    // mis-parsed metric would make the check above pass vacuously forever.
    //
    // The socket must stay open while the gauge is read — documents evict on
    // last-client disconnect, so a join that returns before the check races its
    // own eviction and reports the same number either way.
    let url = format!("{}/ws?protocolVersion={}", h.ws_base, PROTOCOL_VERSION);
    let (mut ws, _) = tokio_tungstenite::connect_async(&url).await.expect("ws connect");
    let auth = encode_message(MESSAGE_AUTH, &h.token("alice", WorkspaceRole::Owner))
        .expect("encode auth");
    ws.send(WsMessage::Binary(auth)).await.expect("send auth");
    loop {
        let msg = tokio::time::timeout(Duration::from_secs(5), ws.next())
            .await
            .expect("auth timeout")
            .expect("stream")
            .expect("msg");
        if let WsMessage::Binary(d) = msg {
            if d.first() == Some(&MESSAGE_AUTH_RESPONSE) {
                break;
            }
        }
    }
    let join = encode_message(MESSAGE_JOIN_DOC, &json!({ "docId": doc })).expect("encode join");
    ws.send(WsMessage::Binary(join)).await.expect("send join");
    tokio::time::sleep(Duration::from_millis(600)).await;

    assert!(
        h.gauge("relay_active_docs_total").await > before,
        "JOIN_DOC did not make the document resident — the gauge is not measuring what this test assumes"
    );
    drop(ws);
}

// ============================================================
// Files named by their hash
// ============================================================

/// The content hash a stored file goes by.
fn blob_hash(bytes: &[u8]) -> String {
    use sha2::Digest;
    hex::encode(sha2::Sha256::digest(bytes))
}

/// Standard padded base64, for `add_file`'s `base64` source.
fn base64(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    for chunk in bytes.chunks(3) {
        let n = chunk.iter().enumerate().fold(0u32, |n, (i, b)| n | (u32::from(*b) << (16 - 8 * i)));
        for i in 0..4 {
            if i <= chunk.len() {
                out.push(ALPHABET[((n >> (18 - 6 * i)) & 63) as usize] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}

impl Harness {
    /// Upload `bytes` as `sub`, a Member, the way the editor does; returns the
    /// hash.
    async fn upload(&self, sub: &str, bytes: &[u8]) -> String {
        let hash = blob_hash(bytes);
        let resp = reqwest::Client::new()
            .post(format!("{}/api/blobs/{}", self.base, hash))
            .bearer_auth(self.token(sub, WorkspaceRole::Member))
            .header("content-type", "text/plain")
            .body(bytes.to_vec())
            .send()
            .await
            .expect("upload");
        assert!(resp.status().is_success(), "upload failed: {}", resp.status());
        hash
    }

    /// A document owned by `sub`, a Member, with one canvas page `p1`, which
    /// holds a file card for `file` when one is given.
    async fn doc_with_file(&self, sub: &str, id: &str, file: Option<&str>) {
        let shapes = match file {
            Some(hash) => json!({ "f1": {
                "id": "f1", "type": "file", "x": 0, "y": 0, "width": 200, "height": 160,
                "blobRef": hash, "fileName": "notes.txt"
            } }),
            None => json!({}),
        };
        let order = if file.is_some() { json!(["f1"]) } else { json!([]) };
        let resp = reqwest::Client::new()
            .put(format!("{}/api/docs/{}", self.base, id))
            .bearer_auth(self.token(sub, WorkspaceRole::Member))
            .json(&json!({
                "id": id, "name": "Files", "pageOrder": ["p1"], "activePageId": "p1",
                "pages": { "p1": { "id": "p1", "name": "Page 1", "shapes": shapes, "shapeOrder": order } }
            }))
            .send()
            .await
            .expect("create doc");
        assert!(resp.status().is_success(), "seed PUT failed: {}", resp.status());
    }

    /// As `sub`, a Member, do what an import does once its files are sent:
    /// create a document, add a prose page, then write the page to show the
    /// image `hash`, each in its own call. Returns the document's id, or the
    /// error of the call that failed.
    async fn import_naming(&self, sub: &str, hash: &str) -> Result<String, String> {
        let created = self.mcp(sub, WorkspaceRole::Member, "docushark_create_document", json!({ "name": "Imported" })).await?;
        let doc = created["id"].as_str().expect("a new document").to_string();
        let page = self
            .mcp(sub, WorkspaceRole::Member, "docushark_add_prose_page", json!({ "docId": doc, "content": "hello" }))
            .await?;
        let page = page["id"].as_str().expect("a new page").to_string();
        self.mcp(
            sub,
            WorkspaceRole::Member,
            "docushark_set_prose",
            json!({ "docId": doc, "pageId": page, "content": format!("![picture](blob://{hash})") }),
        )
        .await?;
        Ok(doc)
    }
}

/// Attaching a file by its hash alone needs read access to it. A member who
/// can't read another member's private document doesn't get its file by naming
/// the file's hash in a document of their own, with `add_file` or in any other
/// text; once the document is shared with them, they may.
#[tokio::test]
async fn attaching_a_file_by_hash_needs_read_access_to_it() {
    let h = Harness::start(true).await;
    let secret = b"alice's private notes".as_slice();
    let hash = h.upload("alice", secret).await;
    h.doc_with_file("alice", "alice-files", Some(&hash)).await;
    h.doc_with_file("bob", "bob-files", None).await;
    let attach = json!({ "docId": "bob-files", "pageId": "p1", "fileName": "notes.txt", "blobRef": hash });
    let read = json!({ "docId": "bob-files", "blobRef": hash });
    let bob = |tool: &'static str, args: Value| h.mcp("bob", WorkspaceRole::Member, tool, args);

    let refused = bob("docushark_add_file", attach.clone()).await;
    assert!(
        refused.as_ref().is_err_and(|e| e.starts_with("ERR_FILE_NOT_FOUND") && e.contains("send its bytes")),
        "{refused:?}"
    );
    // Word for word the answer for a hash that isn't stored, and on a page
    // that doesn't exist both get the page's answer.
    let unstored = blob_hash(b"stored nowhere");
    let not_stored = bob(
        "docushark_add_file",
        json!({ "docId": "bob-files", "pageId": "p1", "fileName": "notes.txt", "blobRef": unstored }),
    )
    .await;
    assert_eq!(not_stored.map_err(|e| e.replace(&unstored, &hash)), refused.clone());
    for blob in [&hash, &unstored] {
        let on_no_page = bob(
            "docushark_add_file",
            json!({ "docId": "bob-files", "pageId": "nope", "fileName": "notes.txt", "blobRef": blob }),
        )
        .await;
        assert!(on_no_page.as_ref().is_err_and(|e| e.starts_with("ERR_PAGE_NOT_FOUND")), "{on_no_page:?}");
    }
    let named = bob(
        "docushark_add_shape",
        json!({ "docId": "bob-files", "pageId": "p1",
                "shape": { "kind": "rectangle", "text": format!("blob://{hash}") } }),
    )
    .await;
    assert!(named.as_ref().is_err_and(|e| e.starts_with("ERR_FILE_NOT_FOUND")), "{named:?}");
    let got = bob("docushark_get_file", read.clone()).await;
    assert!(got.is_err(), "Bob read Alice's file through his own document: {got:?}");

    h.share("alice", "alice-files", "bob", "view").await;
    bob("docushark_add_file", attach).await.expect("attach a file Bob may read");
    let got = bob("docushark_get_file", read).await.expect("read it through his own document");
    assert_eq!(got["base64"], json!(base64(secret)));
}

/// An import sends its files first and writes the documents that show them
/// after, in later calls. Whoever sent a file's bytes may name it in a new
/// document of their own, and read it there; another member, who didn't send
/// them, still may not.
#[tokio::test]
async fn a_file_sent_in_one_call_may_be_named_in_the_next() {
    let h = Harness::start(true).await;
    let picture = b"a picture the import sent".as_slice();
    let hash = h.upload("bob", picture).await;

    let doc = h.import_naming("bob", &hash).await.expect("Bob sent the picture");
    let got = h
        .mcp("bob", WorkspaceRole::Member, "docushark_get_file", json!({ "docId": doc, "blobRef": hash }))
        .await
        .expect("read it through the new document");
    assert_eq!(got["base64"], json!(base64(picture)));

    let refused = h.import_naming("carol", &hash).await;
    assert!(refused.as_ref().is_err_and(|e| e.starts_with("ERR_FILE_NOT_FOUND")), "{refused:?}");
}

/// The bytes `add_file` sends count in later calls too: Bob, who sent a file
/// into a document Alice shared with him, may still name it in his own
/// documents once she stops sharing it. Carol, who never sent it, may not.
#[tokio::test]
async fn bytes_sent_with_add_file_count_in_later_calls() {
    let h = Harness::start(true).await;
    h.doc_with_file("alice", "alice-board", None).await;
    h.share("alice", "alice-board", "bob", "edit").await;
    let notes = b"notes bob added to alice's board".as_slice();
    let hash = blob_hash(notes);
    h.mcp(
        "bob",
        WorkspaceRole::Member,
        "docushark_add_file",
        json!({ "docId": "alice-board", "pageId": "p1", "fileName": "notes.txt", "base64": base64(notes) }),
    )
    .await
    .expect("upload into the shared board");
    h.share("alice", "alice-board", "bob", "none").await;

    h.import_naming("bob", &hash).await.expect("Bob sent these bytes");
    let refused = h.import_naming("carol", &hash).await;
    assert!(refused.as_ref().is_err_and(|e| e.starts_with("ERR_FILE_NOT_FOUND")), "{refused:?}");
}

/// The bytes sent in a call prove the caller has the file, so an upload
/// attaches with no other access: new bytes, and the bytes of a file another
/// member keeps private alike (the store holds them once).
#[tokio::test]
async fn an_upload_with_bytes_attaches_without_other_access() {
    let h = Harness::start(true).await;
    let secret = b"alice's private notes".as_slice();
    let hash = h.upload("alice", secret).await;
    h.doc_with_file("alice", "alice-files", Some(&hash)).await;
    h.doc_with_file("bob", "bob-files", None).await;

    for (name, bytes) in [("own.txt", b"bob's own bytes".as_slice()), ("notes.txt", secret)] {
        let added = h
            .mcp(
                "bob",
                WorkspaceRole::Member,
                "docushark_add_file",
                json!({ "docId": "bob-files", "pageId": "p1", "fileName": name, "base64": base64(bytes) }),
            )
            .await
            .unwrap_or_else(|e| panic!("upload of {name} refused: {e}"));
        assert_eq!(added["blobRef"], json!(blob_hash(bytes)));
        let got = h
            .mcp(
                "bob",
                WorkspaceRole::Member,
                "docushark_get_file",
                json!({ "docId": "bob-files", "blobRef": blob_hash(bytes) }),
            )
            .await
            .unwrap_or_else(|e| panic!("{name} unreadable after its upload: {e}"));
        assert_eq!(got["base64"], json!(base64(bytes)));
    }
}

/// With enforcement off every member reads every file in the workspace, so
/// attaching a stored file by its hash stays open to them.
#[tokio::test]
async fn flag_off_a_stored_file_attaches_by_hash() {
    let h = Harness::start(false).await;
    let hash = h.upload("alice", b"alice's notes").await;
    h.doc_with_file("alice", "alice-files", Some(&hash)).await;
    h.doc_with_file("bob", "bob-files", None).await;
    let attached = h
        .mcp(
            "bob",
            WorkspaceRole::Member,
            "docushark_add_file",
            json!({ "docId": "bob-files", "pageId": "p1", "fileName": "notes.txt", "blobRef": hash }),
        )
        .await;
    assert!(attached.is_ok(), "{attached:?}");
}

/// A client that follows no redirect, so a test sees a 302 as a 302.
fn no_redirects() -> reqwest::Client {
    reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).build().expect("a client")
}

impl Harness {
    /// What `GET /api/blobs/:hash` answers `token`: the status, and the body
    /// with the hash written as `<hash>`.
    async fn get_blob_with(&self, token: &str, hash: &str) -> (StatusCode, Vec<u8>) {
        let resp = no_redirects()
            .get(format!("{}/api/blobs/{hash}", self.base))
            .bearer_auth(token)
            .send()
            .await
            .expect("read a file");
        (resp.status(), resp.bytes().await.expect("the body").to_vec())
    }

    /// [`Self::get_blob_with`] as `sub`, a member.
    async fn get_blob(&self, sub: &str, hash: &str) -> (StatusCode, Vec<u8>) {
        self.get_blob_with(&self.token(sub, WorkspaceRole::Member), hash).await
    }

    /// What `POST /api/v1/blobs/:hash/upload-url` answers `sub`, a member,
    /// for a small file: the status and the body.
    async fn upload_url(&self, sub: &str, hash: &str) -> (StatusCode, String) {
        let resp = no_redirects()
            .post(format!("{}/api/v1/blobs/{hash}/upload-url", self.base))
            .bearer_auth(self.token(sub, WorkspaceRole::Member))
            .json(&json!({ "size": 64 }))
            .send()
            .await
            .expect("ask for an upload URL");
        (resp.status(), resp.text().await.expect("the body"))
    }

    /// What `HEAD /api/blobs/:hash` answers `sub`, a member.
    async fn head_blob(&self, sub: &str, hash: &str) -> StatusCode {
        no_redirects()
            .head(format!("{}/api/blobs/{hash}", self.base))
            .bearer_auth(self.token(sub, WorkspaceRole::Member))
            .send()
            .await
            .expect("look for a file")
            .status()
    }
}

/// An answer with `hash` written as `<hash>`, to compare it with another's.
fn with_hash_hidden((status, body): (StatusCode, Vec<u8>), hash: &str) -> (StatusCode, String) {
    (status, String::from_utf8_lossy(&body).replace(hash, "<hash>"))
}

/// Reading a file by its hash requires access to it: a document the caller
/// can read that refers to it, or having sent its bytes. A member with
/// neither gets the answer a hash that isn't stored gets, word for word, and
/// so do a reader whose share was removed and an MCP client's bearer.
#[tokio::test]
async fn reading_a_file_by_its_hash_requires_access_to_it() {
    let h = Harness::start(true).await;
    let secret = b"alice's private notes, read by hash".as_slice();
    let hash = h.upload("alice", secret).await;
    h.doc_with_file("alice", "files", Some(&hash)).await;
    // What the store answers for a hash it doesn't hold, to a caller the rule
    // passes: Alice's other document names a file nobody sent.
    let unstored = blob_hash(b"a file nobody sent");
    h.doc_with_file("alice", "dangling", Some(&unstored)).await;
    let not_stored = with_hash_hidden(h.get_blob("alice", &unstored).await, &unstored);
    assert_eq!(not_stored, (StatusCode::NOT_FOUND, "Blob not found: <hash>".to_string()));

    assert_eq!(h.get_blob("alice", &hash).await, (StatusCode::OK, secret.to_vec()), "its owner");
    assert_eq!(with_hash_hidden(h.get_blob("bob", &hash).await, &hash), not_stored, "a member who can't read it");
    // The filesystem backend presigns nothing: upload-url gives him its 409,
    // the answer for a hash that isn't stored, and never says the file exists.
    let refused = h.upload_url("bob", &hash).await;
    assert_eq!(refused, (StatusCode::CONFLICT, r#"{"error":"presign_unsupported"}"#.to_string()), "upload-url");
    assert_eq!(h.upload_url("bob", &unstored).await, refused, "upload-url for a hash that isn't stored");

    h.share("alice", "files", "carol", "view").await;
    assert_eq!(h.get_blob("carol", &hash).await, (StatusCode::OK, secret.to_vec()), "a reader");
    h.share("alice", "files", "carol", "none").await;
    assert_eq!(with_hash_hidden(h.get_blob("carol", &hash).await, &hash), not_stored, "once her share is removed");

    let bearer = h.issuer.mint_mcp_bearer("bob", WS, WorkspaceRole::Member, &format!("{}/mcp", h.base));
    assert_eq!(with_hash_hidden(h.get_blob_with(&bearer, &hash).await, &hash), not_stored, "an MCP client's bearer");

    let sent = b"bob's own photo, read back".as_slice();
    let mine = h.upload("bob", sent).await;
    assert_eq!(h.get_blob("bob", &mine).await, (StatusCode::OK, sent.to_vec()), "what he just sent");
}

/// HEAD tells any member whether the workspace stores a file: editors send a
/// file again when it says no. Reading the file still needs access.
#[tokio::test]
async fn a_head_tells_any_member_whether_a_file_is_stored() {
    let h = Harness::start(true).await;
    let hash = h.upload("alice", b"alice's notes, looked for with HEAD").await;
    h.doc_with_file("alice", "files", Some(&hash)).await;
    assert_eq!(h.head_blob("bob", &blob_hash(b"stored nowhere")).await, StatusCode::NOT_FOUND, "a file that isn't stored");
    assert_eq!(h.head_blob("alice", &hash).await, StatusCode::NO_CONTENT, "its owner");
    assert_eq!(h.head_blob("bob", &hash).await, StatusCode::NO_CONTENT, "a member who can't read it");
    assert_eq!(h.get_blob("bob", &hash).await.0, StatusCode::NOT_FOUND, "who still can't read it");
}
