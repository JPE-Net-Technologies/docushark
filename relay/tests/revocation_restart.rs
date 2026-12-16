//! Revocations hold across a relay restart.
//!
//! `relay serve` keeps its revocations in its data directory
//! (`revocations.json`) and reads them before it accepts connections. A
//! restart here is what matters about one: a new revocation set, read from the
//! same directory.

use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::extract::{Query, State};
use axum::Json;
use chrono::{DateTime, Utc};
use docushark_relay::auth::{poll_revocations, RevocationSet, WorkspaceRole};
use docushark_relay::server::{NetworkMode, ServerConfig, WebSocketServer};
use docushark_relay::test_support::OidcTestIssuer;
use serde_json::{json, Value};

const PUSH_BEARER: &str = "test-push-bearer";

/// A relay over `data`, checking tokens against `revocations`.
struct Relay {
    base: String,
    server: Arc<WebSocketServer>,
}

impl Relay {
    async fn start(issuer: &OidcTestIssuer, data: &Path, revocations: RevocationSet) -> Self {
        let server = Arc::new(WebSocketServer::new());
        server.set_app_data_dir(data.to_path_buf()).await;
        server.set_auth(issuer.auth_state_with(revocations)).await;
        server.set_revocation_push_bearer(Some(PUSH_BEARER.to_string())).await;
        server
            .set_config(ServerConfig { port: 0, network_mode: NetworkMode::Localhost, max_connections: 0 })
            .await
            .expect("set_config");
        let bound = server.start(0).await.expect("start");
        let base = bound.strip_prefix("ws://").map(|rest| format!("http://{rest}")).unwrap_or(bound);
        Self { base, server }
    }

    /// The status of a request authorized by `token`.
    async fn status_for(&self, token: &str) -> u16 {
        reqwest::Client::new()
            .get(format!("{}/api/docs", self.base))
            .bearer_auth(token)
            .send()
            .await
            .expect("list documents")
            .status()
            .as_u16()
    }

    /// Push one revocation, as the control plane does.
    async fn push(&self, jti: &str, revoked_at: DateTime<Utc>) -> u16 {
        reqwest::Client::new()
            .post(format!("{}/api/v1/internal/revoke", self.base))
            .bearer_auth(PUSH_BEARER)
            .json(&json!({ "revocations": [{ "jti": jti, "revoked_at": revoked_at }] }))
            .send()
            .await
            .expect("push")
            .status()
            .as_u16()
    }

    async fn stop(self) {
        self.server.stop().await.expect("stop");
    }
}

async fn jti_of(issuer: &OidcTestIssuer, token: &str) -> String {
    issuer.validate(token, None).await.expect("a valid token").jti
}

/// `at` to the millisecond, as the feed stamps revocations and the poller
/// sends its cursor.
fn ms(at: DateTime<Utc>) -> DateTime<Utc> {
    DateTime::from_timestamp_millis(at.timestamp_millis()).expect("a time in range")
}

#[tokio::test]
async fn a_pushed_revocation_holds_after_a_restart() {
    let data = tempfile::tempdir().expect("tempdir");
    let issuer = OidcTestIssuer::new().await;
    let revoked = issuer.mint("alice", "default", WorkspaceRole::Owner);
    let other = issuer.mint("bob", "default", WorkspaceRole::Owner);

    let relay = Relay::start(&issuer, data.path(), RevocationSet::load(data.path())).await;
    assert_eq!(relay.status_for(&revoked).await, 200);
    assert_eq!(relay.push(&jti_of(&issuer, &revoked).await, Utc::now()).await, 204);
    assert_eq!(relay.status_for(&revoked).await, 401);
    relay.stop().await;

    // The restart: a new set, read from the same directory.
    let relay = Relay::start(&issuer, data.path(), RevocationSet::load(data.path())).await;
    assert_eq!(relay.status_for(&revoked).await, 401, "revoked before the restart, so refused after it");
    assert_eq!(relay.status_for(&other).await, 200, "a token nobody revoked still works");
    relay.stop().await;
}

#[tokio::test]
async fn a_push_that_cannot_be_saved_is_answered_500_and_holds_meanwhile() {
    let data = tempfile::tempdir().expect("tempdir");
    let kept_in = tempfile::tempdir().expect("tempdir");
    let issuer = OidcTestIssuer::new().await;
    let token = issuer.mint("alice", "default", WorkspaceRole::Owner);
    let jti = jti_of(&issuer, &token).await;
    let relay = Relay::start(&issuer, data.path(), RevocationSet::load(kept_in.path())).await;

    // The folder the set is kept in is replaced by a file: nothing can be
    // written there, whoever runs the test.
    let folder = kept_in.path().to_path_buf();
    std::fs::remove_dir_all(&folder).expect("remove the folder");
    std::fs::write(&folder, b"not a folder").expect("a file in its place");

    let revoked_at = Utc::now();
    assert_eq!(relay.push(&jti, revoked_at).await, 500, "not saved, and the control plane is told");
    assert_eq!(relay.status_for(&token).await, 401, "in effect all the same");

    // With the folder back, the control plane's retry is saved, though it
    // changes nothing in the set.
    std::fs::remove_file(&folder).expect("remove the file");
    std::fs::create_dir(&folder).expect("the folder again");
    assert_eq!(relay.push(&jti, revoked_at).await, 204);
    assert!(RevocationSet::load(&folder).is_revoked(&jti));
    relay.stop().await;
}

/// A revocation feed. It serves the entries newer than the `since` it's asked
/// for, as the control plane does, and notes each `since`.
struct Feed {
    entries: Vec<(String, DateTime<Utc>)>,
    asked: Mutex<Vec<DateTime<Utc>>>,
}

impl Feed {
    /// Serve `entries`; returns the feed and its URL.
    async fn serve(entries: &[(&str, DateTime<Utc>)]) -> (Arc<Self>, String) {
        let feed = Arc::new(Self {
            entries: entries.iter().map(|(jti, at)| (jti.to_string(), *at)).collect(),
            asked: Mutex::new(Vec::new()),
        });
        let app = axum::Router::new()
            .route("/revocations", axum::routing::get(Self::page))
            .with_state(feed.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.expect("bind the feed");
        let url = format!("http://{}/revocations", listener.local_addr().expect("its address"));
        tokio::spawn(async move { axum::serve(listener, app).await.ok() });
        (feed, url)
    }

    async fn page(State(feed): State<Arc<Self>>, Query(query): Query<HashMap<String, String>>) -> Json<Value> {
        let since = DateTime::parse_from_rfc3339(&query["since"]).expect("an RFC 3339 since").with_timezone(&Utc);
        feed.asked.lock().unwrap().push(since);
        let newer: Vec<&(String, DateTime<Utc>)> = feed.entries.iter().filter(|(_, at)| *at > since).collect();
        Json(json!({
            "revocations": newer.iter().map(|(jti, at)| json!({ "jti": jti, "revoked_at": at })).collect::<Vec<_>>(),
            "next_since": newer.iter().map(|(_, at)| *at).max(),
        }))
    }

    fn asked(&self) -> Vec<DateTime<Utc>> {
        self.asked.lock().unwrap().clone()
    }

    /// Wait until the feed has been asked `n` times. The poller saves a page
    /// before it asks for the next, so a second request means the first page
    /// is saved.
    async fn wait_until_asked(&self, n: usize) {
        for _ in 0..500 {
            if self.asked().len() >= n {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("the feed was asked {} times, not {}", self.asked().len(), n);
    }
}

fn poll(url: &str, revocations: RevocationSet) -> tokio::task::JoinHandle<()> {
    tokio::spawn(poll_revocations(url.to_string(), "feed-bearer".to_string(), Duration::from_millis(20), revocations))
}

#[tokio::test]
async fn a_polled_revocation_holds_after_a_restart() {
    let data = tempfile::tempdir().expect("tempdir");
    let stamped = ms(Utc::now() - chrono::Duration::hours(1));
    let (feed, url) = Feed::serve(&[("tok_polled", stamped)]).await;

    let poller = poll(&url, RevocationSet::load(data.path()));
    feed.wait_until_asked(2).await;
    poller.abort();

    let after = RevocationSet::load(data.path());
    assert!(after.is_revoked("tok_polled"));
    assert_eq!(after.poll_since(), Some(stamped), "the feed's cursor is kept with it");
}

#[tokio::test]
async fn polling_after_a_restart_catches_up_on_the_whole_time_the_relay_was_down() {
    let data = tempfile::tempdir().expect("tempdir");
    let now = Utc::now();
    let stopped_at = ms(now - chrono::Duration::days(3));
    let (feed, url) = Feed::serve(&[("tok_while_down", ms(now - chrono::Duration::days(2)))]).await;

    // The relay last polled three days ago: the feed's cursor then is kept
    // with the set.
    let before = RevocationSet::load(data.path());
    before.set_poll_since(stopped_at);
    before.save().await.expect("save");

    let poller = poll(&url, RevocationSet::load(data.path()));
    feed.wait_until_asked(2).await;
    poller.abort();

    assert_eq!(feed.asked()[0], stopped_at, "polling picks up where it stopped, not a day back");
    assert!(RevocationSet::load(data.path()).is_revoked("tok_while_down"));
}
