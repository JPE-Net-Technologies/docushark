//! DSK-17 — keep only current members' document grants, and clear account ids
//! from name fields, over the real REST surface.
//!
//! `POST /api/v1/internal/workspace/:ws/retain-members` is handed a workspace's
//! member ids and drops every `sharedWith` grant naming anyone else: grants
//! orphaned before JP-378's leave hook existed, or by an identity removed out of
//! band. Such grants are inert (a non-member can't get a token for the
//! workspace) but they show as "Former member" and count towards "N people have
//! access". The same pass clears `ownerName` / `lastModifiedByName` where they
//! hold an account id rather than a name. A dry run reports the same counts and
//! changes nothing. Gated like `purge-member`: the control plane's shared bearer.

use std::sync::Arc;

use docushark_relay::auth::WorkspaceRole;
use docushark_relay::config::{TenancyConfig, TenancyMode};
use docushark_relay::server::protocol::WorkspaceId;
use docushark_relay::server::{NetworkMode, ServerConfig, WebSocketServer};
use docushark_relay::test_support::OidcTestIssuer;
use reqwest::StatusCode;
use serde_json::{json, Value};
use tempfile::TempDir;

const PUSH_BEARER: &str = "test-retain-bearer";
const WS: &str = "alpha";
/// An account id in the shape the identity provider issues.
const ACCOUNT_ID: &str = "3f35f5c8-1d2e-4b6a-9c0d-7e8f9a0b1c2d";
const OTHER_ACCOUNT_ID: &str = "82235b04-aa11-4c2d-8e3f-0123456789ab";

async fn start_relay(bearer: Option<&str>) -> (Arc<WebSocketServer>, String, OidcTestIssuer, TempDir) {
    let tmp = tempfile::tempdir().expect("tempdir");
    let issuer = OidcTestIssuer::new().await;
    let server = Arc::new(WebSocketServer::new());
    server.set_app_data_dir(tmp.path().to_path_buf()).await;
    server.set_auth(issuer.auth_state()).await;
    server
        .set_tenancy(TenancyConfig { mode: TenancyMode::Shared, workspace_id: None, ..TenancyConfig::default() })
        .await;
    server.set_revocation_push_bearer(bearer.map(str::to_string)).await;
    server
        .set_config(ServerConfig { port: 0, network_mode: NetworkMode::Localhost, max_connections: 0 })
        .await
        .expect("set_config");
    let bound = server.start(0).await.expect("start");
    let http = bound.strip_prefix("ws://").map(|rest| format!("http://{rest}")).unwrap_or(bound);
    (server, http, issuer, tmp)
}

fn share(user_id: &str, shared_at: u64) -> Value {
    json!({ "userId": user_id, "userName": user_id, "permission": "edit", "sharedAt": shared_at })
}

/// Seed a document owned by `owner-1` with these grants and name fields.
/// Through the store: a save doesn't set a document's shares, and this way
/// each grant keeps the `sharedAt` it's given.
async fn save_doc(server: &WebSocketServer, id: &str, shares: Vec<Value>, names: Value) {
    let mut body = json!({ "id": id, "name": id, "ownerId": "owner-1", "sharedWith": shares });
    for (k, v) in names.as_object().expect("names object") {
        body[k] = v.clone();
    }
    let store = server.get_doc_store().await.expect("doc store");
    let ws = WorkspaceId::from_configured(WS).expect("workspace id");
    store.save_document(&ws, body).unwrap_or_else(|e| panic!("seed save for {id} failed: {e}"));
}

async fn get_doc(http: &str, token: &str, id: &str) -> Value {
    reqwest::Client::new()
        .get(format!("{http}/api/docs/{id}"))
        .bearer_auth(token)
        .send()
        .await
        .expect("get request")
        .json()
        .await
        .expect("get json")
}

fn grantees(doc: &Value) -> Vec<String> {
    doc["sharedWith"]
        .as_array()
        .map(|a| a.iter().filter_map(|e| e["userId"].as_str().map(str::to_string)).collect())
        .unwrap_or_default()
}

async fn retain(http: &str, bearer: &str, ws: &str, body: Value) -> (StatusCode, Value) {
    let resp = reqwest::Client::new()
        .post(format!("{http}/api/v1/internal/workspace/{ws}/retain-members"))
        .bearer_auth(bearer)
        .json(&body)
        .send()
        .await
        .expect("retain request");
    let status = resp.status();
    (status, resp.json().await.unwrap_or(Value::Null))
}

/// Two documents with a former member's grant, two with only members, and
/// name fields holding an account id or a real name.
async fn seed(server: &WebSocketServer) {
    save_doc(
        server,
        "d1",
        vec![share("member-a", 1), share("former-x", 2)],
        json!({ "ownerName": "owner-1", "lastModifiedBy": "owner-1", "lastModifiedByName": ACCOUNT_ID }),
    )
    .await;
    save_doc(
        server,
        "d2",
        vec![share("former-x", 3), share("former-y", 4), share("member-b", 5)],
        json!({ "ownerName": "Justin P.", "lastModifiedBy": "member-b", "lastModifiedByName": "Member B" }),
    )
    .await;
    save_doc(
        server,
        "d3",
        vec![share("member-a", 6)],
        json!({ "ownerName": "Justin P.", "lastModifiedBy": "owner-1", "lastModifiedByName": "Justin P." }),
    )
    .await;
    // Members only, but its owner name holds an account id.
    save_doc(
        server,
        "d4",
        vec![share("member-b", 7)],
        json!({ "ownerName": OTHER_ACCOUNT_ID, "lastModifiedBy": "member-b", "lastModifiedByName": "Member B" }),
    )
    .await;
}

const MEMBERS: &[&str] = &["owner-1", "member-a", "member-b"];

#[tokio::test]
async fn a_dry_run_counts_and_changes_nothing() {
    let (server, http, issuer, _tmp) = start_relay(Some(PUSH_BEARER)).await;
    let owner = issuer.mint("owner-1", WS, WorkspaceRole::Owner);
    seed(&server).await;
    let before = get_doc(&http, &owner, "d1").await;

    let (status, body) = retain(&http, PUSH_BEARER, WS, json!({ "member_ids": MEMBERS, "dry_run": true })).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["dry_run"], json!(true));
    assert_eq!(body["documents"], json!(3), "d1, d2 and d4 would change: {body}");
    assert_eq!(body["grants_dropped"], json!(3), "former-x twice, former-y once: {body}");
    assert_eq!(body["names_cleared"], json!(3), "d1's two names and d4's owner name: {body}");

    let after = get_doc(&http, &owner, "d1").await;
    assert_eq!(grantees(&after), grantees(&before), "a dry run changes nothing");
    assert_eq!(after["ownerName"], before["ownerName"]);
    assert_eq!(after["serverVersion"], before["serverVersion"], "not even a version bump");
}

#[tokio::test]
async fn it_keeps_members_grants_verbatim_and_drops_the_rest() {
    let (server, http, issuer, _tmp) = start_relay(Some(PUSH_BEARER)).await;
    let owner = issuer.mint("owner-1", WS, WorkspaceRole::Owner);
    seed(&server).await;
    let d3_before = get_doc(&http, &owner, "d3").await;

    let (status, body) = retain(&http, PUSH_BEARER, WS, json!({ "member_ids": MEMBERS })).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["dry_run"], json!(false));
    assert_eq!(body["documents"], json!(3), "{body}");
    assert_eq!(body["grants_dropped"], json!(3), "{body}");
    assert_eq!(body["names_cleared"], json!(3), "{body}");

    let d1 = get_doc(&http, &owner, "d1").await;
    assert_eq!(grantees(&d1), vec!["member-a"]);
    assert_eq!(d1["sharedWith"][0], share("member-a", 1), "a kept grant is kept verbatim");
    assert!(d1.get("ownerName").map_or(true, Value::is_null), "an account id isn't a name: {d1}");
    assert!(d1.get("lastModifiedByName").map_or(true, Value::is_null), "{d1}");
    assert_eq!(d1["ownerId"], json!("owner-1"), "the ids themselves stay");
    assert_eq!(d1["lastModifiedBy"], json!("owner-1"));

    let d2 = get_doc(&http, &owner, "d2").await;
    assert_eq!(grantees(&d2), vec!["member-b"]);
    assert_eq!(d2["ownerName"], json!("Justin P."), "a real name stays");
    assert_eq!(d2["lastModifiedByName"], json!("Member B"));

    let d3 = get_doc(&http, &owner, "d3").await;
    assert_eq!(d3["serverVersion"], d3_before["serverVersion"], "a document with nothing to change isn't rewritten");

    let d4 = get_doc(&http, &owner, "d4").await;
    assert_eq!(grantees(&d4), vec!["member-b"]);
    assert!(d4.get("ownerName").map_or(true, Value::is_null), "an account id isn't a name: {d4}");
    assert_eq!(d4["lastModifiedByName"], json!("Member B"));

    // Idempotent: a second run finds nothing.
    let (status, body) = retain(&http, PUSH_BEARER, WS, json!({ "member_ids": MEMBERS })).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["documents"], json!(0), "{body}");
}

#[tokio::test]
async fn an_empty_member_list_is_refused() {
    let (server, http, issuer, _tmp) = start_relay(Some(PUSH_BEARER)).await;
    let owner = issuer.mint("owner-1", WS, WorkspaceRole::Owner);
    seed(&server).await;
    // A workspace always has a member; an empty list is a caller's mistake that
    // would drop every grant.
    let (status, _) = retain(&http, PUSH_BEARER, WS, json!({ "member_ids": [] })).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(grantees(&get_doc(&http, &owner, "d1").await), vec!["member-a", "former-x"]);
}

#[tokio::test]
async fn it_is_gated_like_purge_member() {
    let (_server, http, _issuer, _tmp) = start_relay(Some(PUSH_BEARER)).await;
    let body = json!({ "member_ids": ["owner-1"] });
    assert_eq!(retain(&http, "wrong", WS, body.clone()).await.0, StatusCode::UNAUTHORIZED);
    assert_eq!(retain(&http, PUSH_BEARER, "a..b", body).await.0, StatusCode::BAD_REQUEST);

    let (_server, http, _issuer, _tmp) = start_relay(None).await;
    let (status, _) = retain(&http, PUSH_BEARER, WS, json!({ "member_ids": ["owner-1"] })).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "transport disabled");
}
