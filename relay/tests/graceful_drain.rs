//! DSK-73: a stopping relay lets its connections go before it takes the final
//! snapshot.
//!
//! Before, `stop()` snapshotted at once and the process exited with every
//! socket still open: clients saw the connection drop with no close frame, and
//! an edit that arrived after the snapshot was merged into a Y.Doc that was
//! never saved again. Now each connection is asked to close (1012, "service
//! restart"), is read until it does, and `stop()` returns only once they have
//! gone (or the drain ran out), so everything merged is on disk when it does.

use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use docushark_relay::auth::WorkspaceRole;
use docushark_relay::config::{TenancyConfig, TenancyMode};
use docushark_relay::server::protocol::{
    encode_message, MESSAGE_AUTH, MESSAGE_AUTH_RESPONSE, MESSAGE_JOIN_DOC, MESSAGE_SYNC, PROTOCOL_VERSION,
};
use docushark_relay::server::{NetworkMode, ServerConfig, ShutdownTiming, WebSocketServer};
use docushark_relay::test_support::OidcTestIssuer;
use futures_util::{SinkExt, StreamExt};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use serde_json::{json, Value};
use tokio_tungstenite::tungstenite::Message as WsMessage;
use yrs::sync::SyncMessage;
use yrs::updates::encoder::Encode;
use yrs::{Any, Doc, Map, ReadTxn, StateVector, Transact};

type WsStream = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

struct Relay {
    ws_base: String,
    http: String,
    server: Arc<WebSocketServer>,
}

async fn start_relay(dir: &Path, issuer: &OidcTestIssuer, timing: Option<ShutdownTiming>) -> Relay {
    let server = Arc::new(WebSocketServer::new());
    server.set_app_data_dir(dir.to_path_buf()).await;
    server.set_auth(issuer.auth_state()).await;
    server
        .set_tenancy(TenancyConfig { mode: TenancyMode::Shared, workspace_id: None, ..TenancyConfig::default() })
        .await;
    server
        .set_config(ServerConfig { port: 0, network_mode: NetworkMode::Localhost, max_connections: 0 })
        .await
        .expect("set_config");
    if let Some(timing) = timing {
        server.set_shutdown_timing(timing).await;
    }
    let bound = server.start(0).await.expect("start");
    let http = bound.strip_prefix("ws://").map(|rest| format!("http://{rest}")).unwrap_or_else(|| bound.clone());
    Relay { ws_base: bound, http, server }
}

async fn put_doc(http: &str, token: &str, id: &str) {
    let body = json!({
        "id": id, "name": id, "pageOrder": ["p1"], "activePageId": "p1", "ownerId": "alice", "ownerName": "alice",
        "pages": {"p1": {"id": "p1", "shapes": {}, "shapeOrder": []}}
    });
    let resp = reqwest::Client::new()
        .put(format!("{http}/api/docs/{id}"))
        .bearer_auth(token)
        .json(&body)
        .send()
        .await
        .expect("PUT doc");
    assert!(resp.status().is_success(), "seed PUT: {}", resp.status());
}

async fn get_doc(http: &str, token: &str, id: &str) -> Value {
    reqwest::Client::new()
        .get(format!("{http}/api/docs/{id}"))
        .bearer_auth(token)
        .send()
        .await
        .expect("GET doc")
        .json()
        .await
        .expect("doc json")
}

/// A client signed in and joined to `doc_id`, its initial sync exchanged.
async fn joined_client(relay: &Relay, token: &str, doc_id: &str) -> (WsStream, Doc) {
    let url = format!("{}/ws?protocolVersion={PROTOCOL_VERSION}", relay.ws_base);
    let (mut ws, _) = tokio_tungstenite::connect_async(&url).await.expect("ws connect");
    ws.send(WsMessage::Binary(encode_message(MESSAGE_AUTH, &token.to_string()).unwrap())).await.unwrap();
    loop {
        if let Some(Ok(WsMessage::Binary(bytes))) = ws.next().await {
            if bytes.first() == Some(&MESSAGE_AUTH_RESPONSE) {
                break;
            }
        }
    }
    ws.send(WsMessage::Binary(encode_message(MESSAGE_JOIN_DOC, &json!({ "docId": doc_id })).unwrap()))
        .await
        .unwrap();
    let mut step1 = vec![MESSAGE_SYNC];
    step1.extend(SyncMessage::SyncStep1(StateVector::default()).encode_v1());
    ws.send(WsMessage::Binary(step1)).await.unwrap();
    // Let the join and the relay's answer settle.
    while tokio::time::timeout(Duration::from_millis(150), ws.next()).await.is_ok() {}
    (ws, Doc::new())
}

/// The update frame that adds shape `id` to page p1.
fn add_shape_frame(doc: &Doc, id: &str) -> Vec<u8> {
    let before = doc.transact().state_vector();
    let shapes = doc.get_or_insert_map("shapes:p1");
    {
        let mut txn = doc.transact_mut();
        shapes.insert(
            &mut txn,
            id,
            Any::Map(Arc::new(std::collections::HashMap::from([
                ("id".to_string(), Any::String(id.into())),
                ("type".to_string(), Any::String("rectangle".into())),
                ("x".to_string(), Any::Number(5.0)),
                ("y".to_string(), Any::Number(6.0)),
            ]))),
        );
    }
    let update = doc.transact().encode_state_as_update_v1(&before);
    let mut frame = vec![MESSAGE_SYNC];
    frame.extend(SyncMessage::Update(update).encode_v1());
    frame
}

/// Read until the relay's close frame; returns its code. Reading once more
/// sends the client's own close in reply, as a browser does.
async fn read_close(ws: &mut WsStream) -> Option<u16> {
    let mut code = None;
    while let Ok(Some(msg)) = tokio::time::timeout(Duration::from_secs(5), ws.next()).await {
        match msg {
            Ok(WsMessage::Close(frame)) => {
                code = frame.map(|f| u16::from(f.code));
                break;
            }
            Ok(_) => continue,
            Err(_) => break,
        }
    }
    let _ = tokio::time::timeout(Duration::from_millis(500), ws.next()).await;
    code
}

/// Copy a data directory as it stands, to read it later as the next relay would.
fn copy_dir(from: &Path, to: &Path) {
    std::fs::create_dir_all(to).unwrap();
    for entry in std::fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        let target = to.join(entry.file_name());
        if entry.file_type().unwrap().is_dir() {
            copy_dir(&entry.path(), &target);
        } else {
            std::fs::copy(entry.path(), target).unwrap();
        }
    }
}

#[tokio::test]
async fn stopping_asks_each_client_to_close_with_service_restart() {
    let tmp = tempfile::tempdir().unwrap();
    let issuer = OidcTestIssuer::new().await;
    let relay = start_relay(tmp.path(), &issuer, None).await;
    let token = issuer.mint("alice", "default", WorkspaceRole::Owner);
    put_doc(&relay.http, &token, "d1").await;
    let (mut ws, _) = joined_client(&relay, &token, "d1").await;

    let server = relay.server.clone();
    let stopping = tokio::spawn(async move { server.stop().await });
    assert_eq!(read_close(&mut ws).await, Some(1012), "the relay asks clients to close with 1012");
    stopping.await.unwrap().expect("stop");
}

#[tokio::test]
async fn an_edit_that_arrives_as_the_relay_stops_is_on_disk_when_stop_returns() {
    let tmp = tempfile::tempdir().unwrap();
    let issuer = OidcTestIssuer::new().await;
    let relay = start_relay(tmp.path(), &issuer, None).await;
    let token = issuer.mint("alice", "default", WorkspaceRole::Owner);
    put_doc(&relay.http, &token, "d1").await;
    let (mut ws, doc) = joined_client(&relay, &token, "d1").await;

    // The edit leaves the client after the relay began stopping, before the
    // client has read the request to close; the client then takes its time.
    let frame = add_shape_frame(&doc, "late");
    let client = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(20)).await;
        ws.send(WsMessage::Binary(frame)).await.unwrap();
        tokio::time::sleep(Duration::from_millis(300)).await;
        let _ = read_close(&mut ws).await;
    });
    relay.server.stop().await.expect("stop");
    // What `stop()` left on disk, at the moment it returned: a process exits
    // right after, so nothing written later would count.
    let at_return = tempfile::tempdir().unwrap();
    copy_dir(tmp.path(), at_return.path());
    client.await.unwrap();

    let next = start_relay(at_return.path(), &issuer, None).await;
    let saved = get_doc(&next.http, &token, "d1").await;
    assert!(saved["pages"]["p1"]["shapes"].get("late").is_some(), "the late edit was lost: {saved}");
    next.server.stop().await.unwrap();
}

#[tokio::test]
async fn a_client_that_never_answers_is_dropped_when_the_drain_ends() {
    let tmp = tempfile::tempdir().unwrap();
    let issuer = OidcTestIssuer::new().await;
    let drain = Duration::from_millis(300);
    let relay = start_relay(tmp.path(), &issuer, Some(ShutdownTiming { drain, flush: Duration::from_secs(1), budget: Duration::from_secs(2) })).await;
    let token = issuer.mint("alice", "default", WorkspaceRole::Owner);
    put_doc(&relay.http, &token, "d1").await;
    // A raw WebSocket connection that never answers anything, not even the
    // request to close, as a hung or vanished client would.
    let addr = relay.http.trim_start_matches("http://").to_string();
    let mut silent = tokio::net::TcpStream::connect(&addr).await.unwrap();
    silent
        .write_all(
            format!(
                "GET /ws?protocolVersion={PROTOCOL_VERSION} HTTP/1.1\r\nHost: {addr}\r\nUpgrade: websocket\r\n\
                 Connection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n"
            )
            .as_bytes(),
        )
        .await
        .unwrap();
    let mut head = [0u8; 512];
    let n = silent.read(&mut head).await.unwrap();
    assert!(String::from_utf8_lossy(&head[..n]).starts_with("HTTP/1.1 101"), "upgrade refused");
    tokio::time::sleep(Duration::from_millis(100)).await;

    let started = Instant::now();
    relay.server.stop().await.expect("stop");
    let took = started.elapsed();
    assert!(took >= drain, "stop waited for the client: {took:?}");
    assert!(took < Duration::from_secs(2), "stop gave up on it after the drain: {took:?}");

    // And the relay closed its connection, not left it open behind it: the
    // close frame arrives, then the end of the stream.
    let mut buf = [0u8; 256];
    let mut closed = false;
    while let Ok(read) = tokio::time::timeout(Duration::from_millis(500), silent.read(&mut buf)).await {
        match read {
            Ok(0) | Err(_) => {
                closed = true;
                break;
            }
            Ok(_) => continue,
        }
    }
    assert!(closed, "the silent client's connection was left open");
}
