//! `/metrics` is for the control plane: with a control-plane bearer configured
//! (`revocation_push_bearer`), it answers only a request carrying that bearer.
//! The series include pod-wide usage (connections, storage, documents), which
//! isn't for anyone who finds the URL. A relay with no control plane (a
//! self-hosted one) keeps `/metrics` open, as Prometheus scrapers expect.
//! `/health` and `/version` stay open either way: deploys and the platform's
//! health check read them. A bearer set but empty counts as none: it would
//! otherwise match a request carrying no bearer at all.

use std::sync::Arc;

use docushark_relay::config::{TenancyConfig, TenancyMode};
use docushark_relay::server::{NetworkMode, ServerConfig, WebSocketServer};
use docushark_relay::test_support::OidcTestIssuer;
use reqwest::StatusCode;
use tempfile::TempDir;

const BEARER: &str = "test-control-plane-bearer";

async fn start_relay(bearer: Option<&str>) -> (Arc<WebSocketServer>, String, TempDir) {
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
    (server, http, tmp)
}

async fn get(url: String, bearer: Option<&str>) -> (StatusCode, String) {
    let mut req = reqwest::Client::new().get(url);
    if let Some(b) = bearer {
        req = req.bearer_auth(b);
    }
    let resp = req.send().await.expect("request");
    let status = resp.status();
    (status, resp.text().await.unwrap_or_default())
}

#[tokio::test]
async fn with_a_control_plane_metrics_need_its_bearer() {
    let (_server, http, _tmp) = start_relay(Some(BEARER)).await;

    assert_eq!(get(format!("{http}/metrics"), None).await.0, StatusCode::UNAUTHORIZED);
    assert_eq!(get(format!("{http}/metrics"), Some("wrong")).await.0, StatusCode::UNAUTHORIZED);
    let (status, body) = get(format!("{http}/metrics"), Some(BEARER)).await;
    assert_eq!(status, StatusCode::OK);
    assert!(body.contains("relay_build_info"), "{body}");
    // A refusal says nothing about the series.
    let (_, refused) = get(format!("{http}/metrics"), None).await;
    assert!(!refused.contains("relay_"), "{refused}");

    assert_eq!(get(format!("{http}/health"), None).await.0, StatusCode::OK);
    assert_eq!(get(format!("{http}/version"), None).await.0, StatusCode::OK);
}

#[tokio::test]
async fn without_a_control_plane_metrics_stay_open() {
    let (_server, http, _tmp) = start_relay(None).await;
    let (status, body) = get(format!("{http}/metrics"), None).await;
    assert_eq!(status, StatusCode::OK);
    assert!(body.contains("relay_build_info"), "{body}");
}

#[tokio::test]
async fn an_empty_bearer_is_no_bearer() {
    // `RELAY_REVOCATION_BEARER=` (set, but empty) must not let a request with
    // no bearer through the control plane's hooks.
    let (_server, http, _tmp) = start_relay(Some("")).await;
    let resp = reqwest::Client::new()
        .post(format!("{http}/api/v1/internal/workspace/ws-test/retain-members"))
        .json(&serde_json::json!({ "member_ids": [], "dry_run": true }))
        .send()
        .await
        .expect("request");
    assert_eq!(resp.status(), StatusCode::SERVICE_UNAVAILABLE, "the hooks are off, as with no bearer");
    // And `/metrics` is open, as on a relay without a control plane.
    assert_eq!(get(format!("{http}/metrics"), None).await.0, StatusCode::OK);
}
