//! S3 / Cloudflare R2 blob byte storage.
//!
//! The relay needs only a thin slice of the S3 API: **presigned PUT/GET URLs**
//! so clients transfer blob bytes directly to/from R2 (never through the
//! relay), plus server-side **HEAD** (confirm an upload landed + read its real
//! size at finalize) and **DELETE** (reclaim GC'd bytes). That's a small,
//! fully-specified SigV4 surface — implemented here over the `reqwest` client
//! the relay already ships, deliberately *not* pulling in the `aws-sdk-s3`
//! dependency tree (keeps the relay's low MSRV + a lean build; see the module
//! comment in `Cargo.toml`).
//!
//! Object keys are **per-workspace**: `{prefix}ws/{workspace}/{ab}/{cd}/{hash}`.
//! Scoping the key to the workspace makes tenant isolation a property of the
//! storage layout itself — a presigned URL can only ever address one tenant's
//! prefix — at the cost of cross-workspace byte dedup, consistent with the
//! relay's existing full-size-per-grant metering.

use std::time::Duration;

use bytes::Bytes;
use chrono::{DateTime, Utc};
use hmac::{Hmac, Mac};
use sha2::{Digest, Sha256};

use crate::server::protocol::{DocId, WorkspaceId};

type HmacSha256 = Hmac<Sha256>;

const ALGORITHM: &str = "AWS4-HMAC-SHA256";
const AWS4_REQUEST: &str = "aws4_request";
const SERVICE: &str = "s3";
const UNSIGNED_PAYLOAD: &str = "UNSIGNED-PAYLOAD";
/// SHA-256 of the empty string — the payload hash for body-less requests.
const EMPTY_SHA256: &str =
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/// Total attempts per R2 request — the first, plus two retries.
///
/// R2 answers a small share of requests with a server-side 5xx; that is normal
/// object-store behaviour, not a fault. Without a retry a *single* such blip
/// permanently dropped a durable write (JP-508: one `500` on a doc mirror
/// during a cold-start backfill paged as an incident). Three attempts covers
/// an isolated blip without letting a real outage sit in a queue worker —
/// worst case adds well under a second before the failure is reported.
const R2_MAX_ATTEMPTS: u32 = 3;

/// Base backoff before the first retry; doubles per attempt.
const R2_RETRY_BASE_DELAY: Duration = Duration::from_millis(120);

/// Bounds the TCP + TLS handshake to R2.
const R2_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

/// Bounds each individual read from an R2 connection — **not** the whole
/// transfer, so a genuinely slow large upload still completes as long as bytes
/// keep moving.
const R2_READ_TIMEOUT: Duration = Duration::from_secs(30);

/// Whether an HTTP status earns another attempt.
///
/// **5xx / 408 / 429 only.** A 4xx is the server telling us the request itself
/// is wrong — a 403 from an expired credential (JP-505) or a 404 — and
/// retrying it just burns time before reporting the same failure. Getting this
/// boundary wrong in the permissive direction would have turned that outage
/// into a slow one rather than a loud one.
fn status_is_retryable(status: reqwest::StatusCode) -> bool {
    status.is_server_error()
        || status == reqwest::StatusCode::REQUEST_TIMEOUT
        || status == reqwest::StatusCode::TOO_MANY_REQUESTS
}

/// Backoff for `attempt` (1 = the delay before the second attempt), with
/// jitter over the lower half of the window.
///
/// The jitter matters more here than the doubling: the mirror worker, the
/// ledger sweep and the startup backfill all hammer R2 concurrently, so a
/// fixed backoff would re-collide them in lockstep after a shared outage.
fn retry_delay(attempt: u32) -> Duration {
    // Clamp the exponent rather than trusting the caller: an unclamped
    // `1 << (attempt - 1)` overflows a u32 at attempt 33, which panics in debug
    // and — far worse — wraps to 1 in release, silently collapsing the backoff
    // to the base delay and hammering R2 at exactly the moment it is struggling.
    // `R2_MAX_ATTEMPTS` keeps that unreachable today; this keeps it unreachable
    // if someone raises it.
    let exponent = (attempt - 1).min(16);
    let window = R2_RETRY_BASE_DELAY.saturating_mul(1u32 << exponent);
    let half = window / 2;
    half + half.mul_f64(rand::random::<f64>())
}

/// Connection + credential parameters for the S3/R2 byte store.
#[derive(Debug, Clone)]
pub struct S3Config {
    /// Base endpoint, e.g. `https://<acct>.r2.cloudflarestorage.com`. No
    /// trailing slash (normalized on construction).
    pub endpoint: String,
    /// Bucket name (path-style addressing — the bucket is the first path
    /// segment, which is the robust choice against a custom R2 endpoint).
    pub bucket: String,
    /// Signing region. `"auto"` for Cloudflare R2.
    pub region: String,
    pub access_key_id: String,
    pub secret_access_key: String,
    /// Optional key prefix (e.g. `"blobs/"`); empty for none. Always ends with
    /// `/` when non-empty (normalized on construction).
    pub key_prefix: String,
    /// Presigned PUT URL lifetime. Generous by default — a slow large upload
    /// must finish inside it; the content-length pin keeps a long TTL safe.
    pub put_ttl_secs: u64,
    /// Presigned GET URL lifetime.
    pub get_ttl_secs: u64,
}

/// A minted presigned upload: the URL the client PUTs to, the headers it must
/// echo for the signature to validate, the object key, and when the URL lapses.
#[derive(Debug, Clone)]
pub struct PresignedUpload {
    pub url: String,
    /// Headers the client must send on the PUT (these are signed).
    pub headers: Vec<(String, String)>,
    /// The object key the bytes land at (informational for the client/logs).
    pub key: String,
    /// Unix-millis expiry of the presigned URL.
    pub expires_at: u64,
}

/// Says which workspaces' objects may be written, and counts the writes under
/// way. The relay's is its record of closed workspaces: nothing more of a
/// closed one is written, and closing waits for the writes already under way.
pub trait WriteGate: Send + Sync {
    /// Begin a write to `ws`'s objects: `None` refuses it. The write is under
    /// way until the returned value is dropped.
    fn begin(&self, ws: &WorkspaceId) -> Option<Box<dyn Send>>;
    /// Whether a write under way may send another attempt.
    fn writable(&self, ws: &WorkspaceId) -> bool;
    /// Resolves once writes may begin at all: what queued writes wait for
    /// ([`S3Backend::writes_may_begin`]).
    fn opened(&self) -> futures_util::future::BoxFuture<'_, ()>;
}

/// Why a write to `key`, an object of `ws`, isn't sent.
fn refused(key: &str, ws: &WorkspaceId) -> String {
    format!("R2 write to {key} refused: workspace {} isn't open to writes", ws.as_str())
}

/// S3/R2-backed blob bytes. Holds the credentials + a `reqwest` client and
/// exposes the presign / HEAD / DELETE / proxy-transfer operations the relay
/// needs. All object keys are workspace-scoped (see the module docs).
pub struct S3Backend {
    config: S3Config,
    http: reqwest::Client,
    /// Asked before every write to a workspace's objects; see
    /// [`Self::gate_writes`].
    gate: std::sync::OnceLock<std::sync::Arc<dyn WriteGate>>,
    /// Told whether each durable write succeeded: the process's monitor, or a
    /// test's own.
    durability: &'static crate::observability::DurabilityMonitor,
    /// Whether upload links are bound to the file they are made for
    /// (`[storage.s3] bind_uploads`); see [`Self::presign_put_bound`].
    bind_uploads: bool,
}

/// The header that carries a file's SHA-256 on a bound upload, and that
/// storage returns on a HEAD with checksum mode on.
pub const CHECKSUM_SHA256: &str = "x-amz-checksum-sha256";
/// The user metadata a bound upload link stores with the object: a nonce that
/// says whose link stored it ([`S3Backend::upload_nonce`]).
pub const UPLOAD_NONCE: &str = "x-amz-meta-upload-nonce";
/// How long after its link was made a nonce counts as its caller's: as long as
/// sending the bytes does. It is well past the link's own lapse, because an
/// upload begun in time may take much longer than the link lasts.
const UPLOAD_NONCE_TTL_MS: u64 = crate::server::blobs::POSSESSION_TTL_MS;

/// The `x-amz-checksum-sha256` value of the file whose hash is `hash`: its 32
/// bytes, base64-encoded.
pub fn checksum_sha256_of(hash: &str) -> String {
    base64_standard(&hex::decode(hash).unwrap_or_default())
}

/// Standard base64, with padding.
fn base64_standard(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let n = (u32::from(chunk[0]) << 16)
            | (u32::from(*chunk.get(1).unwrap_or(&0)) << 8)
            | u32::from(*chunk.get(2).unwrap_or(&0));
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

/// What storage says of an object at finalize.
#[derive(Debug, Clone, PartialEq)]
pub struct StoredObject {
    pub size: u64,
    /// The SHA-256 storage checked the bytes against when they were stored,
    /// if it kept one.
    pub checksum_sha256: Option<String>,
    /// The nonce of the bound link that stored the bytes, if any.
    pub nonce: Option<String>,
}

impl StoredObject {
    /// Whether storage checked the bytes against the SHA-256 of the file
    /// whose hash is `hash`. No checksum is no match.
    pub fn checksum_matches(&self, hash: &str) -> bool {
        self.checksum_sha256.as_deref() == Some(checksum_sha256_of(hash).as_str())
    }
}

impl S3Backend {
    /// Build the backend, normalizing the endpoint + key prefix.
    pub fn new(mut config: S3Config) -> Self {
        config.endpoint = config.endpoint.trim_end_matches('/').to_string();
        if !config.key_prefix.is_empty() && !config.key_prefix.ends_with('/') {
            config.key_prefix.push('/');
        }
        Self {
            config,
            // Timeouts are not optional here. The doc-mirror worker drains its
            // queue *serially*, awaiting each transfer, so a single R2 request
            // that stalls without ever answering halts every later durable
            // write for the life of the process — and because nothing ever
            // returns an error, the durability monitor never fires and the
            // outage is both total and invisible. That is a strictly worse
            // failure than the one this module reports on, and an untimed
            // client is the only thing standing between here and it.
            http: reqwest::Client::builder()
                .connect_timeout(R2_CONNECT_TIMEOUT)
                .read_timeout(R2_READ_TIMEOUT)
                .build()
                // Only fails if the TLS backend cannot initialize, which is
                // exactly when `Client::new()` would have panicked anyway.
                .expect("R2 HTTP client"),
            gate: std::sync::OnceLock::new(),
            durability: crate::observability::durability(),
            bind_uploads: false,
        }
    }

    /// Bind upload links to the file they are made for, or not (the default).
    pub fn binding_uploads(mut self, on: bool) -> Self {
        self.bind_uploads = on;
        self
    }

    /// Whether upload links are bound to the file they are made for.
    pub fn binds_uploads(&self) -> bool {
        self.bind_uploads
    }

    /// The nonce of a link made at `made_ms` (ms since the epoch) for `user`'s
    /// upload of `hash` to `ws`: that time, and a signature over all four. The
    /// key comes from the storage credentials, so nothing has to be
    /// remembered: a nonce holds across a restart, and for every relay that
    /// shares the storage.
    fn upload_nonce(&self, ws: &WorkspaceId, user: &str, hash: &str, made_ms: u64) -> String {
        format!("{made_ms:x}-{}", hex::encode(self.nonce_mac(ws, user, hash, made_ms).finalize().into_bytes()))
    }

    /// Whether a bound link made for `user`'s upload of `hash` to `ws` stored
    /// `object`: they sent its bytes.
    pub fn stored_through_link_of(&self, object: &StoredObject, ws: &WorkspaceId, user: &str, hash: &str) -> bool {
        let now_ms = Utc::now().timestamp_millis().max(0) as u64;
        object.nonce.as_deref().is_some_and(|nonce| self.upload_nonce_is_for(nonce, ws, user, hash, now_ms))
    }

    /// Whether `nonce` is that of a link made for `user`'s upload of `hash` to
    /// `ws`, in the [`UPLOAD_NONCE_TTL_MS`] before `now_ms`.
    fn upload_nonce_is_for(&self, nonce: &str, ws: &WorkspaceId, user: &str, hash: &str, now_ms: u64) -> bool {
        let Some((made, signature)) = nonce.split_once('-') else {
            return false;
        };
        let (Ok(made_ms), Ok(signature)) = (u64::from_str_radix(made, 16), hex::decode(signature)) else {
            return false;
        };
        now_ms.saturating_sub(made_ms) < UPLOAD_NONCE_TTL_MS
            && self.nonce_mac(ws, user, hash, made_ms).verify_slice(&signature).is_ok()
    }

    /// The signature of a nonce, unfinished. The user comes last: a workspace
    /// id and a hash hold no line break, so no two callers' texts are equal.
    fn nonce_mac(&self, ws: &WorkspaceId, user: &str, hash: &str, made_ms: u64) -> HmacSha256 {
        let key = hmac(self.config.secret_access_key.as_bytes(), b"docushark bound upload nonce v1");
        let mut mac = HmacSha256::new_from_slice(&key).expect("HMAC accepts any key length");
        mac.update(format!("{made_ms}\n{}\n{hash}\n{user}", ws.as_str()).as_bytes());
        mac
    }

    /// Refuse every write (PUT or DELETE) to the objects of a workspace `gate`
    /// doesn't call writable, before each attempt is sent, and have `gate`
    /// count the writes under way. Every write funnels through
    /// [`Self::put_payload_at`] and [`Self::delete_object_at`], so no writer
    /// can miss it: a queue's, a request's still under way when the workspace
    /// closed, or a future one. Objects outside a workspace's folders, such as
    /// a closure record, aren't gated. Set once.
    pub fn gate_writes(&self, gate: std::sync::Arc<dyn WriteGate>) {
        let _ = self.gate.set(gate);
    }

    /// The workspace whose documents (`docs/<ws>/`) or files (`ws/<ws>/`) `key`
    /// names. A workspace id holds no `/`.
    fn workspace_of_key<'k>(&self, key: &'k str) -> Option<&'k str> {
        let rest = key.strip_prefix(self.config.key_prefix.as_str())?;
        let rest = rest.strip_prefix("docs/").or_else(|| rest.strip_prefix("ws/"))?;
        rest.split_once('/').map(|(ws, _)| ws)
    }

    /// Resolves once writes may begin at all, as the gate says: for a queue
    /// of writes to wait on, where a request's own write is refused instead.
    pub async fn writes_may_begin(&self) {
        if let Some(gate) = self.gate.get() {
            gate.opened().await;
        }
    }

    /// Begin a write to `key`: refused (`Err`) when it's an object of a
    /// workspace that isn't open, and otherwise under way, as far as the gate
    /// counts, until the returned value is dropped.
    fn begin_write(&self, key: &str) -> Result<Option<Box<dyn Send>>, String> {
        let Some(gate) = self.gate.get() else { return Ok(None) };
        match self.workspace_of_key(key).and_then(WorkspaceId::from_configured) {
            Some(ws) => match gate.begin(&ws) {
                Some(under_way) => Ok(Some(under_way)),
                None => Err(refused(key, &ws)),
            },
            None => Ok(None),
        }
    }

    /// `Err` for another attempt of a write to the objects of a workspace that
    /// isn't writable any more.
    fn check_write(&self, key: &str) -> Result<(), String> {
        let Some(gate) = self.gate.get() else { return Ok(()) };
        match self.workspace_of_key(key).and_then(WorkspaceId::from_configured) {
            Some(ws) if !gate.writable(&ws) => Err(refused(key, &ws)),
            _ => Ok(()),
        }
    }

    /// Workspace-scoped, content-addressed object key
    /// (`{prefix}ws/{workspace}/{ab}/{cd}/{hash}`). The two-level shard mirrors
    /// the filesystem backend and keeps any one R2 listing prefix shallow.
    pub fn object_key(&self, ws: &WorkspaceId, hash: &str) -> String {
        let (a, b) = if hash.len() >= 4 {
            (&hash[0..2], &hash[2..4])
        } else {
            ("zz", "zz")
        };
        format!(
            "{}ws/{}/{}/{}/{}",
            self.config.key_prefix,
            ws.as_str(),
            a,
            b,
            hash
        )
    }

    /// The listing prefix for a workspace's blob objects, `{prefix}ws/{workspace}/`:
    /// the part of [`Self::object_key`] before the shard.
    pub fn workspace_blob_prefix(&self, ws: &WorkspaceId) -> String {
        format!("{}ws/{}/", self.config.key_prefix, ws.as_str())
    }

    /// The hash a listed key holds, if it is exactly the key [`Self::object_key`]
    /// gives `ws`'s blob of that hash: a 64-hex SHA-256 under its own shard.
    /// Anything else under the prefix is not a blob this relay stored, so the
    /// stranded-file scan (DSK-64) never counts it.
    pub fn hash_of_object_key(&self, ws: &WorkspaceId, key: &str) -> Option<String> {
        let rest = key.strip_prefix(&self.workspace_blob_prefix(ws))?;
        let (shard, hash) = rest.rsplit_once('/')?;
        let is_hash = hash.len() == 64 && hash.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
        (is_hash && shard == format!("{}/{}", &hash[0..2], &hash[2..4])).then(|| hash.to_string())
    }

    /// Object key for a workspace **document** object (JP-200), mirroring the
    /// local volume layout (`workspaces/<ws>/docs/<id>.<ext>`):
    /// `{prefix}docs/{ws}/docs/{doc_id}.{ext}`. Distinct from the
    /// content-addressed `ws/<...>` blob keys, in the **same paired bucket** so a
    /// region migration that copies the bucket carries documents along. The
    /// `docs/<ws>/docs/` nesting keeps a doc named `index` from colliding with the
    /// per-workspace index object below.
    pub fn doc_object_key(&self, ws: &WorkspaceId, doc_id: &DocId, ext: &str) -> String {
        format!(
            "{}docs/{}/docs/{}.{}",
            self.config.key_prefix,
            ws.as_str(),
            doc_id.as_str(),
            ext
        )
    }

    /// Object key for a workspace's document **index** (JP-200):
    /// `{prefix}docs/{ws}/index.json`. Best-effort listing restore; doc
    /// reachability never depends on it (restore is by-id).
    pub fn workspace_index_key(&self, ws: &WorkspaceId) -> String {
        format!("{}docs/{}/index.json", self.config.key_prefix, ws.as_str())
    }

    /// Object key for a workspace's collection-definitions registry:
    /// `{prefix}docs/{ws}/collections.json`. Sits beside the doc index so a
    /// region migration carries it along. Client-authoritative content; loss
    /// only costs collection titles until the editor re-pushes.
    pub fn workspace_collections_key(&self, ws: &WorkspaceId) -> String {
        format!("{}docs/{}/collections.json", self.config.key_prefix, ws.as_str())
    }

    /// Object key for a workspace's style-profile registry:
    /// `{prefix}docs/{ws}/style-profiles.json`. Beside the collections registry
    /// for the same reason — a region migration that copies the workspace
    /// subtree carries a user's saved styles with it.
    pub fn workspace_style_profiles_key(&self, ws: &WorkspaceId) -> String {
        format!(
            "{}docs/{}/style-profiles.json",
            self.config.key_prefix,
            ws.as_str()
        )
    }

    /// Object key for a doc's **public projection artifact** or its manifest:
    /// `{prefix}docs/{ws}/public/{docId}.{json|manifest.json}`. Deliberately
    /// inside the workspace's `docs/{ws}/` subtree — a region migration that
    /// copies the subtree carries published artifacts along — and in a sibling
    /// directory to `docs/`, so no document id can collide with it.
    pub fn doc_public_key(&self, ws: &WorkspaceId, doc_id: &DocId, suffix: &str) -> String {
        format!(
            "{}docs/{}/public/{}.{}",
            self.config.key_prefix,
            ws.as_str(),
            doc_id.as_str(),
            suffix
        )
    }

    /// Object key for a workspace's **published-projection registry**:
    /// `{prefix}docs/{ws}/published.json`. Sits beside the doc index so a
    /// region migration carries it along.
    pub fn workspace_published_key(&self, ws: &WorkspaceId) -> String {
        format!("{}docs/{}/published.json", self.config.key_prefix, ws.as_str())
    }

    /// Object key for a workspace's **deleted-id tombstone registry** (JP-375):
    /// `{prefix}docs/{ws}/deleted-ids.json`. Sits beside the doc index so a cold
    /// machine restoring from R2 knows which ids are dead and refuses to
    /// resurrect them via restore-on-miss.
    pub fn workspace_deleted_ids_key(&self, ws: &WorkspaceId) -> String {
        format!("{}docs/{}/deleted-ids.json", self.config.key_prefix, ws.as_str())
    }

    /// Object key for a workspace's **blob ledger** (JP-232):
    /// `{prefix}docs/{ws}/blob_ledger.json`. Durable per-workspace projection of
    /// the blob bookkeeping (ACLs + per-doc refs + size/mime) so a recycled
    /// machine — whose on-volume sidecars are gone — restores reads, GC refcounts,
    /// and quota without re-walking the doc corpus. Sits beside the doc index in
    /// the same paired bucket so a region migration carries it along.
    pub fn blob_ledger_key(&self, ws: &WorkspaceId) -> String {
        format!("{}docs/{}/blob_ledger.json", self.config.key_prefix, ws.as_str())
    }

    /// Object key for the record of a workspace's **closure**:
    /// `{prefix}closed/{ws}.json`, the id in Unicode NFC as storage names it.
    /// Outside the workspace's `docs/{ws}/` and `ws/{ws}/` folders, so it
    /// outlasts them (see `server::closure`).
    pub fn closure_key(&self, ws: &WorkspaceId) -> String {
        let id = icu_normalizer::ComposingNormalizerBorrowed::new_nfc().normalize(ws.as_str());
        format!("{}{}.json", self.closures_prefix(), id)
    }

    /// Where the closure records are: `{prefix}closed/`.
    pub fn closures_prefix(&self) -> String {
        format!("{}closed/", self.config.key_prefix)
    }

    /// Canonical request URI (path-style): `/{bucket}/{uri-encoded-key}`, with
    /// `/` preserved inside the key. This exact string is both signed and used
    /// as the request path, so they can never disagree.
    fn canonical_uri(&self, key: &str) -> String {
        format!(
            "/{}/{}",
            uri_encode(&self.config.bucket, false),
            uri_encode(key, false)
        )
    }

    fn scheme(&self) -> &str {
        if self.config.endpoint.starts_with("http://") {
            "http"
        } else {
            "https"
        }
    }

    /// Host (with port if non-default) — must match what `reqwest` sends as the
    /// `Host` header, since SigV4 signs it.
    fn host_header(&self) -> String {
        self.config
            .endpoint
            .strip_prefix("https://")
            .or_else(|| self.config.endpoint.strip_prefix("http://"))
            .unwrap_or(&self.config.endpoint)
            .to_string()
    }

    /// Mint a presigned PUT URL for a workspace's blob. Only `content_type` is
    /// pinned into the signature. `content-length` is deliberately **not** signed:
    /// it's a forbidden header in browser `fetch` and is stripped by the Tauri
    /// http plugin, so signing it would break the signature on those transports.
    /// The finalize `HEAD` re-reads the authoritative size, so size is still
    /// enforced (and over-quota objects reclaimed) regardless.
    pub fn presign_put(&self, ws: &WorkspaceId, hash: &str, content_type: &str) -> PresignedUpload {
        let now = Utc::now();
        let key = self.object_key(ws, hash);
        let signed: Vec<(String, String)> =
            vec![("content-type".to_string(), content_type.to_string())];
        let url = self.presign("PUT", &key, self.config.put_ttl_secs, &signed, now);
        let expires_at =
            now.timestamp_millis().max(0) as u64 + self.config.put_ttl_secs.saturating_mul(1000);
        PresignedUpload {
            url,
            headers: signed,
            key,
            expires_at,
        }
    }

    /// [`Self::presign_put`], bound to the file it is made for and to `user`,
    /// who asked for it. The link also signs the file's SHA-256
    /// ([`CHECKSUM_SHA256`]), so storage refuses any other bytes, and a nonce
    /// ([`UPLOAD_NONCE`]), which storage keeps with the object, so finalize
    /// can tell whose link stored it.
    pub fn presign_put_bound(&self, ws: &WorkspaceId, user: &str, hash: &str, content_type: &str) -> PresignedUpload {
        let now = Utc::now();
        let nonce = self.upload_nonce(ws, user, hash, now.timestamp_millis().max(0) as u64);
        let key = self.object_key(ws, hash);
        let signed: Vec<(String, String)> = vec![
            ("content-type".to_string(), content_type.to_string()),
            (CHECKSUM_SHA256.to_string(), checksum_sha256_of(hash)),
            (UPLOAD_NONCE.to_string(), nonce),
        ];
        let url = self.presign("PUT", &key, self.config.put_ttl_secs, &signed, now);
        let expires_at =
            now.timestamp_millis().max(0) as u64 + self.config.put_ttl_secs.saturating_mul(1000);
        PresignedUpload {
            url,
            headers: signed,
            key,
            expires_at,
        }
    }

    /// Mint a presigned GET URL for a workspace's blob (host-only signature; a
    /// GET has no body or pinned headers).
    pub fn presign_get(&self, ws: &WorkspaceId, hash: &str) -> String {
        self.presign_get_with_ttl(ws, hash, self.config.get_ttl_secs)
    }

    /// [`presign_get`] with an explicit TTL. The MCP surface (JP-430) passes a
    /// tighter lifetime than the editor's `get_ttl_secs`: a URL returned from a
    /// tool call lands in a chat transcript, so it should outlive the fetch,
    /// not the conversation.
    ///
    /// [`presign_get`]: Self::presign_get
    pub fn presign_get_with_ttl(&self, ws: &WorkspaceId, hash: &str, ttl_secs: u64) -> String {
        let key = self.object_key(ws, hash);
        self.presign("GET", &key, ttl_secs, &[], Utc::now())
    }

    /// Core SigV4 query-string presigner. `extra_signed` are header
    /// `(name, value)` pairs the client must echo; `host` is always signed.
    fn presign(
        &self,
        method: &str,
        key: &str,
        expires_secs: u64,
        extra_signed: &[(String, String)],
        now: DateTime<Utc>,
    ) -> String {
        let canonical_uri = self.canonical_uri(key);
        presign_url_at(
            self.scheme(),
            &self.host_header(),
            &canonical_uri,
            &self.config.region,
            &self.config.access_key_id,
            &self.config.secret_access_key,
            method,
            expires_secs,
            extra_signed,
            now,
        )
    }

    /// HEAD the object: `Ok(Some(size))` if present, `Ok(None)` on 404,
    /// `Err` on any other failure. Used by finalize to read the authoritative
    /// size after a direct client upload.
    pub async fn head_object(&self, ws: &WorkspaceId, hash: &str) -> Result<Option<u64>, String> {
        Ok(self.head_object_typed(ws, hash).await?.map(|(size, _ct)| size))
    }

    /// HEAD the object, returning both the authoritative `size` and the stored
    /// `Content-Type` (`None` if the object carries no content-type header).
    /// `Ok(None)` on 404. Used by JP-232 blob-bookkeeping reconstruction so a
    /// restored blob recovers its true mime, not a placeholder.
    pub async fn head_object_typed(
        &self,
        ws: &WorkspaceId,
        hash: &str,
    ) -> Result<Option<(u64, Option<String>)>, String> {
        let key = self.object_key(ws, hash);
        let resp = self
            .send_signed("HEAD", &key, Bytes::new(), EMPTY_SHA256, &[])
            .await?;
        if resp.status().as_u16() == 404 {
            return Ok(None);
        }
        if !resp.status().is_success() {
            return Err(format!("R2 HEAD {} -> {}", key, failure(resp, ERROR_BODY_WAIT).await));
        }
        let content_type = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .map(|v| v.to_string());
        let size = resp
            .headers()
            .get(reqwest::header::CONTENT_LENGTH)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.parse::<u64>().ok());
        match size {
            Some(s) => Ok(Some((s, content_type))),
            None => Err(format!("R2 HEAD {} missing content-length", key)),
        }
    }

    /// HEAD the object with checksum mode on, for finalize of a bound upload:
    /// its size, the SHA-256 storage checked it against, and the nonce of the
    /// link that stored it. `Ok(None)` on 404.
    pub async fn head_object_checked(&self, ws: &WorkspaceId, hash: &str) -> Result<Option<StoredObject>, String> {
        let key = self.object_key(ws, hash);
        let checksum_mode = [("x-amz-checksum-mode".to_string(), "ENABLED".to_string())];
        let resp = self
            .send_signed("HEAD", &key, Bytes::new(), EMPTY_SHA256, &checksum_mode)
            .await?;
        if resp.status().as_u16() == 404 {
            return Ok(None);
        }
        if !resp.status().is_success() {
            return Err(format!("R2 HEAD {} -> {}", key, failure(resp, ERROR_BODY_WAIT).await));
        }
        let header = |name: &str| {
            resp.headers().get(name).and_then(|v| v.to_str().ok()).map(|v| v.trim().to_string())
        };
        let size = header(reqwest::header::CONTENT_LENGTH.as_str())
            .and_then(|v| v.parse::<u64>().ok())
            .ok_or_else(|| format!("R2 HEAD {} missing content-length", key))?;
        Ok(Some(StoredObject {
            size,
            checksum_sha256: header(CHECKSUM_SHA256),
            nonce: header(UPLOAD_NONCE),
        }))
    }

    /// DELETE the object. A 404 is treated as success (idempotent reclaim).
    pub async fn delete_object(&self, ws: &WorkspaceId, hash: &str) -> Result<(), String> {
        self.delete_object_at(&self.object_key(ws, hash)).await
    }

    /// PUT bytes at an **explicit key** (JP-200 document objects). Server-side
    /// SigV4 PUT through the relay, signing the payload + content-type.
    pub async fn put_object_at(
        &self,
        key: &str,
        data: Vec<u8>,
        content_type: &str,
    ) -> Result<(), String> {
        let payload_hash = hex::encode(Sha256::digest(&data));
        self.put_payload_at(key, Bytes::from(data), &payload_hash, content_type).await
    }

    /// [`Self::put_object_at`] for bytes whose SHA-256 the caller already
    /// has, as lowercase hex: `payload_hash`.
    async fn put_payload_at(
        &self,
        key: &str,
        data: Bytes,
        payload_hash: &str,
        content_type: &str,
    ) -> Result<(), String> {
        let _under_way = self.begin_write(key)?;
        let resp = self
            .send_signed(
                "PUT",
                key,
                data,
                payload_hash,
                &[("content-type".to_string(), content_type.to_string())],
            )
            .await?;
        if resp.status().is_success() {
            self.durability.on_success();
            Ok(())
        } else {
            // Every durable write funnels through here — doc mirrors, the
            // workspace index, collections, style profiles, deleted ids, the
            // published registry, the blob ledger, and blob bytes themselves.
            // Reporting at this choke point rather than at each call site is
            // what makes it impossible for a future writer to add a durable
            // write that fails silently, which is exactly how JP-505 went
            // unnoticed in both environments at once.
            //
            // The monitor decides how loudly: an outage is announced on its
            // first failure and then at intervals, never once per failed write.
            // Call sites keep their own `warn!` with the per-op detail.
            //
            // Counted even if this write is cancelled while R2's error is
            // read: then with the status alone.
            let failed = FailedWrite {
                monitor: self.durability,
                key,
                err: Some(format!("R2 PUT {} -> {}", key, resp.status())),
            };
            let err = format!("R2 PUT {} -> {}", key, failure(resp, ERROR_BODY_WAIT).await);
            failed.count(&err);
            Err(err)
        }
    }

    /// GET bytes at an **explicit key** (JP-200). `Ok(None)` on 404 so callers can
    /// treat a truly-absent object distinctly from a transient failure.
    pub async fn get_object_at(&self, key: &str) -> Result<Option<Vec<u8>>, String> {
        self.get_object_within(key, R2_MAX_ATTEMPTS, None).await
    }

    /// [`Self::get_object_at`] in one attempt, answered within `within`: for a
    /// caller that mustn't keep a client waiting on storage. A failure still
    /// names its status, however long R2's error document takes.
    pub async fn get_object_at_once(&self, key: &str, within: Duration) -> Result<Option<Vec<u8>>, String> {
        let by = tokio::time::Instant::now() + within;
        tokio::time::timeout_at(by, self.get_object_within(key, 1, Some(by)))
            .await
            .unwrap_or_else(|_| Err(format!("R2 GET {}: no answer within {:?}", key, within)))
    }

    /// A GET in at most `attempts` attempts. With an answer due `by`, R2's
    /// error document is waited for through at most half of what's left, so
    /// the status is reported in time.
    async fn get_object_within(
        &self,
        key: &str,
        attempts: u32,
        by: Option<tokio::time::Instant>,
    ) -> Result<Option<Vec<u8>>, String> {
        let resp = self
            .send_signed_with("GET", key, &self.canonical_uri(key), &[], Bytes::new(), EMPTY_SHA256, &[], attempts)
            .await?;
        if resp.status().as_u16() == 404 {
            return Ok(None);
        }
        if !resp.status().is_success() {
            let wait = match by {
                Some(by) => ERROR_BODY_WAIT.min(by.saturating_duration_since(tokio::time::Instant::now()) / 2),
                None => ERROR_BODY_WAIT,
            };
            return Err(format!("R2 GET {} -> {}", key, failure(resp, wait).await));
        }
        resp.bytes()
            .await
            .map(|b| Some(b.to_vec()))
            .map_err(|e| format!("R2 GET {} body: {}", key, e))
    }

    /// DELETE the object at an **explicit key** (JP-200). 404 = success (idempotent).
    pub async fn delete_object_at(&self, key: &str) -> Result<(), String> {
        let _under_way = self.begin_write(key)?;
        let resp = self
            .send_signed("DELETE", key, Bytes::new(), EMPTY_SHA256, &[])
            .await?;
        let code = resp.status().as_u16();
        if resp.status().is_success() || code == 404 {
            Ok(())
        } else {
            Err(format!("R2 DELETE {} -> {}", key, failure(resp, ERROR_BODY_WAIT).await))
        }
    }

    /// Proxy upload: PUT bytes through the relay to R2 (the fallback path for
    /// clients that can't reach R2 directly). The hot path is the presigned
    /// direct PUT; this exists so a CORS/egress issue degrades instead of fails.
    ///
    /// `hash` is the blob's address, the SHA-256 of `data` as lowercase hex,
    /// which every caller has computed or checked from these bytes. It's
    /// signed as the payload's hash rather than hashing up to `max_blob_bytes`
    /// again, and `data` goes out without a copy.
    pub async fn put_object(
        &self,
        ws: &WorkspaceId,
        hash: &str,
        data: Bytes,
        content_type: &str,
    ) -> Result<(), String> {
        self.put_payload_at(&self.object_key(ws, hash), data, hash, content_type)
            .await
    }

    /// Proxy download: GET bytes from R2 through the relay. Not wired into a
    /// handler — downloads always 302-redirect straight to a presigned GET — but
    /// kept (and integration-tested) as the symmetric counterpart to
    /// `put_object` for any future proxy-download fallback.
    #[allow(dead_code)]
    pub async fn get_object(&self, ws: &WorkspaceId, hash: &str) -> Result<Option<Vec<u8>>, String> {
        self.get_object_at(&self.object_key(ws, hash)).await
    }

    /// List every object whose key starts with `prefix` (ListObjectsV2,
    /// following continuation tokens): one workspace's files for the
    /// stranded-file scan (DSK-64), or its documents when it's restored
    /// (DSK-314).
    pub async fn list_objects(&self, prefix: &str) -> Result<Vec<ListedObject>, String> {
        let bucket_uri = format!("/{}", uri_encode(&self.config.bucket, false));
        let mut objects = Vec::new();
        let mut token: Option<String> = None;
        for _ in 0..LIST_MAX_PAGES {
            let mut query = vec![
                ("list-type".to_string(), "2".to_string()),
                ("prefix".to_string(), prefix.to_string()),
            ];
            if let Some(t) = &token {
                query.push(("continuation-token".to_string(), t.clone()));
            }
            let resp = self
                .send_signed_to("GET", prefix, &bucket_uri, &query, Bytes::new(), EMPTY_SHA256, &[])
                .await?;
            if !resp.status().is_success() {
                return Err(format!("R2 LIST {} -> {}", prefix, failure(resp, ERROR_BODY_WAIT).await));
            }
            let body = resp
                .text()
                .await
                .map_err(|e| format!("R2 LIST {} body: {}", prefix, e))?;
            let page = parse_list_objects_v2(&body).map_err(|e| format!("R2 LIST {}: {}", prefix, e))?;
            objects.extend(page.objects);
            match page.next_token {
                None => return Ok(objects),
                Some(next) if token.as_ref() == Some(&next) => {
                    return Err(format!("R2 LIST {}: the continuation token repeated", prefix))
                }
                Some(next) => token = Some(next),
            }
        }
        Err(format!("R2 LIST {}: more than {} pages", prefix, LIST_MAX_PAGES))
    }

    /// Issue a SigV4 header-authenticated request to R2, retrying transient
    /// failures. `extra_headers` are signed alongside
    /// `host`/`x-amz-date`/`x-amz-content-sha256`.
    ///
    /// ## Why the retry lives here and not at the call sites
    ///
    /// Two reasons, one of them a correctness requirement:
    ///
    /// 1. **Every attempt must be signed afresh.** A SigV4 signature carries
    ///    the timestamp it was made at and R2 rejects a stale one, so a retry
    ///    that replayed the first attempt's headers would draw a *403* after a
    ///    backoff — an auth error invented by the retry itself, which is about
    ///    the most misleading failure this module could produce. Signing
    ///    inside the loop makes that impossible to get wrong.
    /// 2. Every verb benefits: the doc-mirror PUT, the restore-on-miss GET
    ///    (JP-200) and the GC DELETE. All three address a fixed key and are
    ///    idempotent — a replayed PUT rewrites identical bytes, a replayed
    ///    DELETE treats 404 as success — so retrying is safe for all of them.
    ///
    /// `body` is [`Bytes`] rather than `reqwest::Body` precisely so an attempt
    /// can be rebuilt: a `Body` is consumed by sending it, and blob payloads
    /// are far too large to clone per attempt.
    async fn send_signed(
        &self,
        method: &str,
        key: &str,
        body: Bytes,
        payload_hash: &str,
        extra_headers: &[(String, String)],
    ) -> Result<reqwest::Response, String> {
        let canonical_uri = self.canonical_uri(key);
        self.send_signed_to(method, key, &canonical_uri, &[], body, payload_hash, extra_headers)
            .await
    }

    /// One attempt's URL and signed headers. The query is canonicalized once
    /// and that string is both sent and signed, so R2 can't see a query other
    /// than the one the signature covers.
    fn signed_parts(
        &self,
        method: &str,
        canonical_uri: &str,
        query: &[(String, String)],
        payload_hash: &str,
        extra_headers: &[(String, String)],
        now: DateTime<Utc>,
    ) -> (String, Vec<(String, String)>) {
        let canonical_query = canonical_query(query);
        let url = if canonical_query.is_empty() {
            format!("{}://{}{}", self.scheme(), self.host_header(), canonical_uri)
        } else {
            format!("{}://{}{}?{}", self.scheme(), self.host_header(), canonical_uri, canonical_query)
        };
        let signed = sign_headers_at(
            &self.host_header(),
            canonical_uri,
            &canonical_query,
            &self.config.region,
            &self.config.access_key_id,
            &self.config.secret_access_key,
            method,
            payload_hash,
            extra_headers,
            now,
        );
        (url, signed)
    }

    /// [`Self::send_signed`] to an explicit canonical URI, with a query: the
    /// bucket-level listing addresses the bucket, not an object. `key` names
    /// the request in errors and logs.
    #[allow(clippy::too_many_arguments)]
    async fn send_signed_to(
        &self,
        method: &str,
        key: &str,
        canonical_uri: &str,
        query: &[(String, String)],
        body: Bytes,
        payload_hash: &str,
        extra_headers: &[(String, String)],
    ) -> Result<reqwest::Response, String> {
        self.send_signed_with(method, key, canonical_uri, query, body, payload_hash, extra_headers, R2_MAX_ATTEMPTS)
            .await
    }

    /// [`Self::send_signed_to`] in at most `attempts` attempts. A write (PUT or
    /// DELETE) is checked with the gate before every attempt, so one that
    /// failed isn't sent again once its workspace has closed.
    #[allow(clippy::too_many_arguments)]
    async fn send_signed_with(
        &self,
        method: &str,
        key: &str,
        canonical_uri: &str,
        query: &[(String, String)],
        body: Bytes,
        payload_hash: &str,
        extra_headers: &[(String, String)],
        attempts: u32,
    ) -> Result<reqwest::Response, String> {
        let m = reqwest::Method::from_bytes(method.as_bytes())
            .map_err(|e| format!("bad method {}: {}", method, e))?;
        let write = m == reqwest::Method::PUT || m == reqwest::Method::DELETE;

        let mut attempt = 1;
        loop {
            if write {
                self.check_write(key)?;
            }
            let (url, signed) =
                self.signed_parts(method, canonical_uri, query, payload_hash, extra_headers, Utc::now());
            // `Bytes::clone` is a refcount bump, not a copy of the payload.
            let mut req = self
                .http
                .request(m.clone(), &url)
                .body(reqwest::Body::from(body.clone()));
            for (k, v) in signed {
                req = req.header(k, v);
            }

            let outcome = req.send().await;
            // A transport error (connection reset, TLS hiccup, timeout) is
            // transient by nature — there is no status to inspect, and the
            // request may never have reached R2 at all.
            let retryable = match &outcome {
                Ok(resp) => status_is_retryable(resp.status()),
                Err(_) => true,
            };
            if !retryable || attempt >= attempts {
                return outcome.map_err(|e| format!("R2 {} {}: {}", method, key, e));
            }

            let delay = retry_delay(attempt);
            // `debug`, not `warn`: a retried blip that then succeeds is not an
            // incident, and logging it at warn would re-teach the reflex that
            // JP-505 was about — that warnings in this path are noise.
            log::debug!(
                "R2 {} {} attempt {}/{} failed ({}) — retrying in {:?}",
                method,
                key,
                attempt,
                attempts,
                match &outcome {
                    Ok(r) => r.status().to_string(),
                    Err(e) => e.to_string(),
                },
                delay,
            );
            tokio::time::sleep(delay).await;
            attempt += 1;
        }
    }
}

/// The read side of R2 document storage the **restore-on-miss** path (JP-200)
/// needs, abstracted so the restore logic is unit-testable against an in-memory
/// fake. Kept generic (no `dyn`) so it needs no `async-trait` dependency —
/// callers use `impl DocObjectStore` / `<S: DocObjectStore>`. The write side
/// (mirror worker) uses the concrete [`S3Backend`] methods directly.
pub trait DocObjectStore: Send + Sync {
    /// Fetch a document object (`json` / `ydoc`) by id. `Ok(None)` = absent (404),
    /// `Err` = transient failure.
    fn get_doc_object(
        &self,
        ws: &WorkspaceId,
        doc_id: &DocId,
        ext: &str,
    ) -> impl std::future::Future<Output = Result<Option<Vec<u8>>, String>> + Send;

    /// Fetch a workspace's document index (best-effort listing restore).
    fn get_workspace_index(
        &self,
        ws: &WorkspaceId,
    ) -> impl std::future::Future<Output = Result<Option<Vec<u8>>, String>> + Send;

    /// The documents uploaded after the workspace's index was, or all of them
    /// when it has none (DSK-314): the ones an index whose last upload failed
    /// may not list. An older body it doesn't list is what a failed delete left
    /// behind. Uploads go up in order, so the two can't be mixed up.
    fn documents_since_index(
        &self,
        ws: &WorkspaceId,
    ) -> impl std::future::Future<Output = Result<Vec<DocId>, String>> + Send;

    /// Fetch a workspace's collection-definitions registry (best-effort restore).
    fn get_workspace_collections(
        &self,
        ws: &WorkspaceId,
    ) -> impl std::future::Future<Output = Result<Option<Vec<u8>>, String>> + Send;

    /// Fetch a workspace's style-profile registry (best-effort restore so a
    /// cold machine keeps the user's saved styles and their meter contribution).
    fn get_workspace_style_profiles(
        &self,
        ws: &WorkspaceId,
    ) -> impl std::future::Future<Output = Result<Option<Vec<u8>>, String>> + Send;

    /// Fetch a workspace's deleted-id tombstone registry (JP-375; best-effort
    /// restore so a cold machine won't resurrect tombstoned ids).
    fn get_workspace_deleted_ids(
        &self,
        ws: &WorkspaceId,
    ) -> impl std::future::Future<Output = Result<Option<Vec<u8>>, String>> + Send;

    /// Fetch a workspace's published-projection registry (best-effort restore
    /// so a cold machine keeps the meter contribution and status surface).
    fn get_workspace_published(
        &self,
        ws: &WorkspaceId,
    ) -> impl std::future::Future<Output = Result<Option<Vec<u8>>, String>> + Send;
}

impl DocObjectStore for S3Backend {
    async fn get_doc_object(
        &self,
        ws: &WorkspaceId,
        doc_id: &DocId,
        ext: &str,
    ) -> Result<Option<Vec<u8>>, String> {
        self.get_object_at(&self.doc_object_key(ws, doc_id, ext)).await
    }

    async fn get_workspace_index(&self, ws: &WorkspaceId) -> Result<Option<Vec<u8>>, String> {
        self.get_object_at(&self.workspace_index_key(ws)).await
    }

    async fn documents_since_index(&self, ws: &WorkspaceId) -> Result<Vec<DocId>, String> {
        let index_key = self.workspace_index_key(ws);
        let workspace = index_key.trim_end_matches("index.json");
        let objects = self.list_objects(workspace).await?;
        let index_at = objects.iter().find(|o| o.key == index_key).map(|o| o.last_modified_ms);
        Ok(objects
            .iter()
            .filter(|o| match index_at {
                None => true,
                Some(index_at) => index_at.is_some() && o.last_modified_ms >= index_at,
            })
            .filter_map(|o| o.key.strip_prefix(workspace)?.strip_prefix("docs/")?.strip_suffix(".json"))
            .filter_map(|id| DocId::from_body_id(id.to_string()).ok())
            .collect())
    }

    async fn get_workspace_collections(&self, ws: &WorkspaceId) -> Result<Option<Vec<u8>>, String> {
        self.get_object_at(&self.workspace_collections_key(ws)).await
    }

    async fn get_workspace_style_profiles(
        &self,
        ws: &WorkspaceId,
    ) -> Result<Option<Vec<u8>>, String> {
        self.get_object_at(&self.workspace_style_profiles_key(ws)).await
    }

    async fn get_workspace_deleted_ids(&self, ws: &WorkspaceId) -> Result<Option<Vec<u8>>, String> {
        self.get_object_at(&self.workspace_deleted_ids_key(ws)).await
    }

    async fn get_workspace_published(&self, ws: &WorkspaceId) -> Result<Option<Vec<u8>>, String> {
        self.get_object_at(&self.workspace_published_key(ws)).await
    }
}

/// A bound on one listing's pages (1,000 keys each): it ends a listing that
/// never stops rather than looping for ever.
const LIST_MAX_PAGES: usize = 10_000;

/// One object a listing returned.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ListedObject {
    pub key: String,
    pub size: u64,
    /// Last-modified time (Unix ms); `None` when absent or unreadable.
    pub last_modified_ms: Option<u64>,
}

/// One page of a ListObjectsV2 response.
#[derive(Debug, Default, PartialEq, Eq)]
struct ListPage {
    objects: Vec<ListedObject>,
    /// The token for the next page; `None` on the last.
    next_token: Option<String>,
}

/// Read what the stranded-file scan needs from a ListObjectsV2 response: each
/// object's key, size and last-modified time, and the next page's token. The
/// response has a flat, documented shape, so a few tag reads replace an XML
/// dependency.
fn parse_list_objects_v2(xml: &str) -> Result<ListPage, String> {
    if !xml.contains("<ListBucketResult") {
        return Err("not a ListObjectsV2 response".to_string());
    }
    let mut objects = Vec::new();
    let mut rest = xml;
    while let Some(start) = rest.find("<Contents>") {
        let after = &rest[start + "<Contents>".len()..];
        let end = after.find("</Contents>").ok_or("an unterminated <Contents>")?;
        let entry = &after[..end];
        let key = tag_text(entry, "Key").ok_or("a listed object without a <Key>")?;
        objects.push(ListedObject {
            key: xml_unescape(key),
            size: tag_text(entry, "Size")
                .and_then(|s| s.trim().parse().ok())
                .unwrap_or(0),
            last_modified_ms: tag_text(entry, "LastModified")
                .and_then(|t| DateTime::parse_from_rfc3339(t.trim()).ok())
                .and_then(|t| u64::try_from(t.timestamp_millis()).ok()),
        });
        rest = &after[end + "</Contents>".len()..];
    }
    let next_token = if tag_text(xml, "IsTruncated").is_some_and(|t| t.trim() == "true") {
        let token = tag_text(xml, "NextContinuationToken")
            .ok_or("a truncated listing without a continuation token")?;
        Some(xml_unescape(token))
    } else {
        None
    };
    Ok(ListPage { objects, next_token })
}

/// The most of a failed answer's body read for R2's error code. An S3
/// `<Error>` document is a few hundred bytes, and its code comes first.
const ERROR_BODY_MAX_BYTES: usize = 8 * 1024;

/// The longest a failed answer's body is waited for: past this the error says
/// what had arrived. An error document comes with its status, so this is
/// short: the status alone used to be reported at once, a failed write
/// mustn't wait long on a body that stalls, and a caller's own wait on storage
/// (two seconds for a quick read) must leave time to report the status.
const ERROR_BODY_WAIT: Duration = Duration::from_millis(500);

/// The most characters of R2's error code, and of its message, an error keeps.
const ERROR_CODE_MAX_CHARS: usize = 64;
const ERROR_MESSAGE_MAX_CHARS: usize = 200;

/// A failed answer from R2, for the end of an error: its status, then the
/// `<Code>` and `<Message>` of its error document when it has one, as in
/// `409 Conflict (OperationAborted: A conflicting conditional operation is
/// currently in progress against this resource. Please try again.)`. The status
/// alone says little: an expired credential, a bad signature, a skewed clock
/// and a missing permission are all a 403. The document is waited for no
/// longer than `wait`.
async fn failure(resp: reqwest::Response, wait: Duration) -> String {
    let status = resp.status();
    let body = read_capped(resp, ERROR_BODY_MAX_BYTES, wait).await;
    match error_detail(&body) {
        Some(detail) => format!("{status} ({detail})"),
        None => status.to_string(),
    }
}

/// A failed durable write, counted once with the durability monitor: by
/// [`Self::count`] with R2's whole error, or, if the write is dropped first
/// (its caller cancelled while that error was read), with the error it was
/// made with, the status alone.
struct FailedWrite<'a> {
    monitor: &'a crate::observability::DurabilityMonitor,
    key: &'a str,
    /// What's counted if the write is dropped; `None` once it's counted.
    err: Option<String>,
}

impl FailedWrite<'_> {
    fn count(mut self, err: &str) {
        self.err = None;
        self.monitor.on_failure(self.key, err);
    }
}

impl Drop for FailedWrite<'_> {
    fn drop(&mut self) {
        if let Some(err) = self.err.take() {
            self.monitor.on_failure(self.key, &err);
        }
    }
}

/// At most `max` bytes of `resp`'s body, as much as arrives within `within`.
async fn read_capped(mut resp: reqwest::Response, max: usize, within: Duration) -> Vec<u8> {
    let mut body = Vec::new();
    let reading = async {
        while body.len() < max {
            match resp.chunk().await {
                Ok(Some(chunk)) => body.extend_from_slice(&chunk[..chunk.len().min(max - body.len())]),
                Ok(None) | Err(_) => break,
            }
        }
    };
    // Cut short, the read leaves what had arrived.
    let _ = tokio::time::timeout(within, reading).await;
    body
}

/// `Code: Message` from an S3 `<Error>` document, or the code alone, each made
/// one line of printable ASCII and cut to length. Nothing else of the
/// document: an S3 `SignatureDoesNotMatch` one also carries the access key id,
/// the string to sign and the canonical request. `None` when the body isn't
/// an error document, names no code, or has a code [`fit_to_report`] refuses;
/// a message it refuses is left out.
fn error_detail(body: &[u8]) -> Option<String> {
    let text = String::from_utf8_lossy(body);
    let error = &text[text.find("<Error>")? + "<Error>".len()..];
    let code = plain_text(tag_text(error, "Code")?, ERROR_CODE_MAX_CHARS);
    if !fit_to_report(&code) {
        return None;
    }
    // Checked joined, as the error reporter reads it: a code that ends in
    // `Authorization` and its message make `authorization:`.
    let detail = tag_text(error, "Message")
        .map(|message| plain_text(message, ERROR_MESSAGE_MAX_CHARS))
        .filter(|message| !message.is_empty())
        .map(|message| format!("{code}: {message}"))
        .filter(|detail| fit_to_report(detail));
    Some(detail.unwrap_or(code))
}

/// Whether R2's `text` may go into an error. Not if it's empty. Not if the
/// error reporter would take it for a credential: the reporter drops the whole
/// event that carries one (`crate::observability`), and with it the failure.
/// And not if it names an AWS account: an AWS S3 `AccessDenied` gives the
/// account id, the principal and the resource's ARN.
fn fit_to_report(text: &str) -> bool {
    !text.is_empty() && !crate::observability::looks_like_credential(text) && !names_an_account(text)
}

/// Whether `text` holds an ARN, or twelve or more digits in a row, which may
/// be an AWS account id.
fn names_an_account(text: &str) -> bool {
    text.to_ascii_lowercase().contains("arn:")
        || text.split(|c: char| !c.is_ascii_digit()).any(|digits| digits.len() >= 12)
}

/// An XML element's text as one line of printable ASCII: its references read,
/// each run of white space one space, any other character that isn't
/// printable ASCII dropped (a control character, or a format character that
/// reorders or hides text), and at most `max` characters, the last three
/// `...` if it was cut.
fn plain_text(text: &str, max: usize) -> String {
    let printable: String = xml_unescape(text)
        .chars()
        .map(|c| if c.is_whitespace() { ' ' } else { c })
        .filter(|c| c.is_ascii_graphic() || *c == ' ')
        .collect();
    let line = printable.split_whitespace().collect::<Vec<_>>().join(" ");
    if line.len() <= max {
        return line;
    }
    // ASCII, so any byte is a character's end.
    let mut cut = line[..max.saturating_sub(3)].to_string();
    cut.push_str("...");
    cut
}

/// The text of the first `<tag>…</tag>` in `xml`.
fn tag_text<'a>(xml: &'a str, tag: &str) -> Option<&'a str> {
    let open = format!("<{}>", tag);
    let start = xml.find(&open)? + open.len();
    let len = xml[start..].find(&format!("</{}>", tag))?;
    Some(&xml[start..start + len])
}

/// `text` with its XML references read: the five predefined entities, and
/// references to a character by its number (`&#10;`, `&#xD;`). Each is read
/// once, so `&amp;lt;` reads `&lt;`. One that isn't among these, or names no
/// character, stays as it was.
fn xml_unescape(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find('&') {
        out.push_str(&rest[..at]);
        rest = &rest[at + 1..];
        // A reference's name runs to its `;`, with nothing a name can't hold
        // between: one pass over the text, however many `&` it holds.
        let len = rest.find(|c: char| !c.is_ascii_alphanumeric() && c != '#').unwrap_or(rest.len());
        match rest[len..].starts_with(';').then(|| referenced(&rest[..len])).flatten() {
            Some(c) => {
                out.push(c);
                rest = &rest[len + 1..];
            }
            None => out.push('&'),
        }
    }
    out.push_str(rest);
    out
}

/// The character the XML reference `&name;` stands for, if any.
fn referenced(name: &str) -> Option<char> {
    match name {
        "lt" => Some('<'),
        "gt" => Some('>'),
        "quot" => Some('"'),
        "apos" => Some('\''),
        "amp" => Some('&'),
        _ => {
            let number = name.strip_prefix('#')?;
            let (digits, radix) = match number.strip_prefix('x') {
                Some(hex) => (hex, 16),
                None => (number, 10),
            };
            if digits.is_empty() || !digits.chars().all(|c| c.is_digit(radix)) {
                return None;
            }
            char::from_u32(u32::from_str_radix(digits, radix).ok()?)
        }
    }
}

/// RFC3986 URI-encode per AWS SigV4. Unreserved chars pass through; `/` is kept
/// only when `encode_slash` is false (path segments preserve their slashes).
fn uri_encode(input: &str, encode_slash: bool) -> String {
    let mut out = String::with_capacity(input.len());
    for &b in input.as_bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            b'/' if !encode_slash => out.push('/'),
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}

fn sha256_hex(data: &[u8]) -> String {
    hex::encode(Sha256::digest(data))
}

fn hmac(key: &[u8], data: &[u8]) -> Vec<u8> {
    let mut mac = HmacSha256::new_from_slice(key).expect("HMAC accepts any key length");
    mac.update(data);
    mac.finalize().into_bytes().to_vec()
}

/// Derive the SigV4 signing key: `HMAC` chained over date → region → service →
/// `aws4_request`, seeded with `"AWS4"+secret`.
fn signing_key(secret: &str, datestamp: &str, region: &str) -> Vec<u8> {
    let k_date = hmac(format!("AWS4{}", secret).as_bytes(), datestamp.as_bytes());
    let k_region = hmac(&k_date, region.as_bytes());
    let k_service = hmac(&k_region, SERVICE.as_bytes());
    hmac(&k_service, AWS4_REQUEST.as_bytes())
}

/// Build the sorted canonical-headers block + the `;`-joined signed-headers
/// list from `(name, value)` pairs (names lowercased, values trimmed).
fn canonical_headers(pairs: &[(String, String)]) -> (String, String) {
    let mut hs: Vec<(String, String)> = pairs
        .iter()
        .map(|(k, v)| (k.to_lowercase(), v.trim().to_string()))
        .collect();
    hs.sort_by(|a, b| a.0.cmp(&b.0));
    let signed = hs.iter().map(|(k, _)| k.as_str()).collect::<Vec<_>>().join(";");
    let canonical = hs.iter().map(|(k, v)| format!("{}:{}\n", k, v)).collect::<String>();
    (canonical, signed)
}

/// SigV4 query-string presign with an injectable clock (the `_at` suffix marks
/// the testable seam; the public callers pass `Utc::now()`).
#[allow(clippy::too_many_arguments)]
fn presign_url_at(
    scheme: &str,
    host: &str,
    canonical_uri: &str,
    region: &str,
    access_key: &str,
    secret: &str,
    method: &str,
    expires_secs: u64,
    extra_signed: &[(String, String)],
    now: DateTime<Utc>,
) -> String {
    let amz_date = now.format("%Y%m%dT%H%M%SZ").to_string();
    let datestamp = now.format("%Y%m%d").to_string();
    let credential_scope = format!("{}/{}/{}/{}", datestamp, region, SERVICE, AWS4_REQUEST);

    let mut header_pairs = vec![("host".to_string(), host.to_string())];
    header_pairs.extend(extra_signed.iter().cloned());
    let (canonical_header_block, signed_headers) = canonical_headers(&header_pairs);

    // Canonical query string: the X-Amz-* params, sorted by key, URI-encoded.
    let credential = format!("{}/{}", access_key, credential_scope);
    let mut query = [
        ("X-Amz-Algorithm".to_string(), ALGORITHM.to_string()),
        ("X-Amz-Credential".to_string(), credential),
        ("X-Amz-Date".to_string(), amz_date.clone()),
        ("X-Amz-Expires".to_string(), expires_secs.to_string()),
        ("X-Amz-SignedHeaders".to_string(), signed_headers.clone()),
    ];
    query.sort_by(|a, b| a.0.cmp(&b.0));
    let canonical_query = query
        .iter()
        .map(|(k, v)| format!("{}={}", uri_encode(k, true), uri_encode(v, true)))
        .collect::<Vec<_>>()
        .join("&");

    let canonical_request = format!(
        "{}\n{}\n{}\n{}\n{}\n{}",
        method, canonical_uri, canonical_query, canonical_header_block, signed_headers, UNSIGNED_PAYLOAD
    );
    let string_to_sign = format!(
        "{}\n{}\n{}\n{}",
        ALGORITHM,
        amz_date,
        credential_scope,
        sha256_hex(canonical_request.as_bytes())
    );
    let signature = hex::encode(hmac(
        &signing_key(secret, &datestamp, region),
        string_to_sign.as_bytes(),
    ));

    format!(
        "{}://{}{}?{}&X-Amz-Signature={}",
        scheme, host, canonical_uri, canonical_query, signature
    )
}

/// The SigV4 canonical query string for `pairs`: sorted by name (then value),
/// each name and value URI-encoded with `/` encoded too, joined by `&`. The
/// same string is sent as the request's query, so the two can't disagree.
fn canonical_query(pairs: &[(String, String)]) -> String {
    let mut encoded: Vec<(String, String)> = pairs
        .iter()
        .map(|(k, v)| (uri_encode(k, true), uri_encode(v, true)))
        .collect();
    encoded.sort();
    encoded
        .iter()
        .map(|(k, v)| format!("{}={}", k, v))
        .collect::<Vec<_>>()
        .join("&")
}

/// SigV4 header-authentication. Returns the headers to attach to the request
/// (`Authorization`, `x-amz-date`, `x-amz-content-sha256`, plus any extras).
/// `canonical_query` is the request's query, from [`canonical_query`] (empty
/// for none).
#[allow(clippy::too_many_arguments)]
fn sign_headers_at(
    host: &str,
    canonical_uri: &str,
    canonical_query: &str,
    region: &str,
    access_key: &str,
    secret: &str,
    method: &str,
    payload_hash: &str,
    extra_headers: &[(String, String)],
    now: DateTime<Utc>,
) -> Vec<(String, String)> {
    let amz_date = now.format("%Y%m%dT%H%M%SZ").to_string();
    let datestamp = now.format("%Y%m%d").to_string();
    let credential_scope = format!("{}/{}/{}/{}", datestamp, region, SERVICE, AWS4_REQUEST);

    let mut header_pairs = vec![
        ("host".to_string(), host.to_string()),
        ("x-amz-content-sha256".to_string(), payload_hash.to_string()),
        ("x-amz-date".to_string(), amz_date.clone()),
    ];
    header_pairs.extend(extra_headers.iter().cloned());
    let (canonical_header_block, signed_headers) = canonical_headers(&header_pairs);

    let canonical_request = format!(
        "{}\n{}\n{}\n{}\n{}\n{}",
        method, canonical_uri, canonical_query, canonical_header_block, signed_headers, payload_hash
    );
    let string_to_sign = format!(
        "{}\n{}\n{}\n{}",
        ALGORITHM,
        amz_date,
        credential_scope,
        sha256_hex(canonical_request.as_bytes())
    );
    let signature = hex::encode(hmac(
        &signing_key(secret, &datestamp, region),
        string_to_sign.as_bytes(),
    ));

    let authorization = format!(
        "{} Credential={}/{}, SignedHeaders={}, Signature={}",
        ALGORITHM, access_key, credential_scope, signed_headers, signature
    );

    let mut out = vec![
        ("authorization".to_string(), authorization),
        ("x-amz-date".to_string(), amz_date),
        ("x-amz-content-sha256".to_string(), payload_hash.to_string()),
    ];
    out.extend(extra_headers.iter().cloned());
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    // AWS's documented worked example for a presigned S3 GET ("Authenticating
    // Requests: Using Query Parameters"). Pinning to this fixed vector proves
    // the whole canonicalize → derive-key → sign pipeline, deterministically
    // and offline.
    #[test]
    fn presign_get_matches_aws_documented_vector() {
        let now = Utc.with_ymd_and_hms(2013, 5, 24, 0, 0, 0).unwrap();
        let url = presign_url_at(
            "https",
            "examplebucket.s3.amazonaws.com",
            "/test.txt",
            "us-east-1",
            "AKIAIOSFODNN7EXAMPLE",
            "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
            "GET",
            86400,
            &[],
            now,
        );
        assert!(
            url.contains(
                "X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404"
            ),
            "presigned URL had wrong signature: {url}"
        );
        // Sanity-check the surrounding query shape too.
        assert!(url.contains("X-Amz-Algorithm=AWS4-HMAC-SHA256"));
        assert!(url.contains(
            "X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request"
        ));
        assert!(url.contains("X-Amz-SignedHeaders=host"));
    }

    // AWS's documented worked example for a header-signed "GET Bucket (List
    // Objects)" request (Signature Version 4, "Examples: Signature
    // Calculations"). It pins the canonical query: sorted, encoded, signed.
    #[test]
    fn a_signed_listing_matches_aws_documented_vector() {
        let now = Utc.with_ymd_and_hms(2013, 5, 24, 0, 0, 0).unwrap();
        let query = canonical_query(&[
            ("prefix".to_string(), "J".to_string()),
            ("max-keys".to_string(), "2".to_string()),
        ]);
        assert_eq!(query, "max-keys=2&prefix=J");
        let headers = sign_headers_at(
            "examplebucket.s3.amazonaws.com",
            "/",
            &query,
            "us-east-1",
            "AKIAIOSFODNN7EXAMPLE",
            "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
            "GET",
            EMPTY_SHA256,
            &[],
            now,
        );
        let auth = &headers.iter().find(|(k, _)| k == "authorization").expect("authorization").1;
        assert!(
            auth.ends_with(
                "Signature=34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7"
            ),
            "listing signed wrong: {auth}"
        );
    }

    /// The test object store accepts any signature, so this pins what R2
    /// checks: a listing sends exactly the query it signs.
    #[test]
    fn a_listing_sends_the_query_it_signs() {
        let backend = S3Backend::new(S3Config {
            endpoint: "https://acct.r2.cloudflarestorage.com".to_string(),
            bucket: "blobs".to_string(),
            region: "auto".to_string(),
            access_key_id: "k".to_string(),
            secret_access_key: "s".to_string(),
            key_prefix: "p".to_string(),
            put_ttl_secs: 3600,
            get_ttl_secs: 3600,
        });
        let now = Utc.with_ymd_and_hms(2026, 12, 1, 0, 0, 0).unwrap();
        let query = [
            ("list-type".to_string(), "2".to_string()),
            ("prefix".to_string(), "p/ws/alpha/".to_string()),
            ("continuation-token".to_string(), "a/b+c".to_string()),
        ];
        let (url, headers) = backend.signed_parts("GET", "/blobs", &query, EMPTY_SHA256, &[], now);
        let sent = "continuation-token=a%2Fb%2Bc&list-type=2&prefix=p%2Fws%2Falpha%2F";
        assert_eq!(url, format!("https://acct.r2.cloudflarestorage.com/blobs?{sent}"));
        let signed = sign_headers_at(
            "acct.r2.cloudflarestorage.com",
            "/blobs",
            sent,
            "auto",
            "k",
            "s",
            "GET",
            EMPTY_SHA256,
            &[],
            now,
        );
        assert_eq!(headers, signed);

        // An object request carries no query.
        let (url, _) = backend.signed_parts("HEAD", "/blobs/p/x", &[], EMPTY_SHA256, &[], now);
        assert_eq!(url, "https://acct.r2.cloudflarestorage.com/blobs/p/x");
    }

    #[test]
    fn the_canonical_query_encodes_what_a_continuation_token_carries() {
        let q = canonical_query(&[
            ("prefix".to_string(), "p/ws/a b/".to_string()),
            ("list-type".to_string(), "2".to_string()),
            ("continuation-token".to_string(), "1+x/y=".to_string()),
        ]);
        assert_eq!(q, "continuation-token=1%2Bx%2Fy%3D&list-type=2&prefix=p%2Fws%2Fa%20b%2F");
        assert_eq!(canonical_query(&[]), "");
    }

    #[test]
    fn a_listing_reads_keys_sizes_dates_and_the_next_token() {
        let page = parse_list_objects_v2(
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\
             <ListBucketResult xmlns=\"http://s3.amazonaws.com/doc/2006-03-01/\">\
             <Name>b</Name><Prefix>ws/a/</Prefix><KeyCount>2</KeyCount><MaxKeys>2</MaxKeys>\
             <IsTruncated>true</IsTruncated><NextContinuationToken>t&amp;1</NextContinuationToken>\
             <Contents><Key>ws/a/x&amp;y</Key><LastModified>2026-11-29T17:55:53.000Z</LastModified>\
             <ETag>&quot;e&quot;</ETag><Size>42</Size><StorageClass>STANDARD</StorageClass></Contents>\
             <Contents><Key>ws/a/z</Key><LastModified>yesterday</LastModified><Size>7</Size></Contents>\
             </ListBucketResult>",
        )
        .unwrap();
        assert_eq!(page.next_token.as_deref(), Some("t&1"));
        assert_eq!(
            page.objects,
            vec![
                ListedObject {
                    key: "ws/a/x&y".to_string(),
                    size: 42,
                    // 2026-11-29T17:55:53Z
                    last_modified_ms: Some(1_795_974_953_000),
                },
                // An unreadable date reads as unknown, never as old.
                ListedObject { key: "ws/a/z".to_string(), size: 7, last_modified_ms: None },
            ]
        );

        let last = parse_list_objects_v2(
            "<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>",
        )
        .unwrap();
        assert_eq!(last, ListPage::default(), "the last page, empty");

        for broken in [
            "<Error><Code>AccessDenied</Code></Error>",
            "<ListBucketResult><IsTruncated>true</IsTruncated></ListBucketResult>",
            "<ListBucketResult><Contents><Size>1</Size></Contents></ListBucketResult>",
            "<ListBucketResult><Contents><Key>k</Key>",
        ] {
            assert!(parse_list_objects_v2(broken).is_err(), "{broken}");
        }
    }

    #[test]
    fn only_a_blob_key_of_the_workspace_reads_back_as_its_hash() {
        let backend = S3Backend::new(S3Config {
            endpoint: "https://acct.r2.cloudflarestorage.com".to_string(),
            bucket: "blobs".to_string(),
            region: "auto".to_string(),
            access_key_id: "k".to_string(),
            secret_access_key: "s".to_string(),
            key_prefix: "p".to_string(),
            put_ttl_secs: 3600,
            get_ttl_secs: 3600,
        });
        let ws = WorkspaceId::from_configured("alpha").unwrap();
        let other = WorkspaceId::from_configured("alpha2").unwrap();
        let hash = format!("abcd{}", "0".repeat(60));
        assert_eq!(backend.workspace_blob_prefix(&ws), "p/ws/alpha/");
        let key = backend.object_key(&ws, &hash);
        assert_eq!(backend.hash_of_object_key(&ws, &key), Some(hash.clone()));
        for foreign in [
            backend.object_key(&other, &hash),
            format!("p/ws/alpha/ab/ce/{hash}"),
            format!("p/ws/alpha/{hash}"),
            format!("p/ws/alpha/ab/cd/{}", hash.to_uppercase()),
            format!("p/ws/alpha/ab/cd/{}", &hash[..63]),
            format!("p/ws/alpha/ab/cd/{hash}.tmp"),
            "p/docs/alpha/blob_ledger.json".to_string(),
        ] {
            assert_eq!(backend.hash_of_object_key(&ws, &foreign), None, "{foreign}");
        }
    }

    #[test]
    fn uri_encode_preserves_unreserved_and_handles_slash() {
        assert_eq!(uri_encode("AWS4-HMAC-SHA256", true), "AWS4-HMAC-SHA256");
        assert_eq!(uri_encode("a/b", false), "a/b");
        assert_eq!(uri_encode("a/b", true), "a%2Fb");
        assert_eq!(uri_encode("a b+c", true), "a%20b%2Bc");
    }

    #[test]
    fn object_key_is_workspace_scoped_and_sharded() {
        let backend = S3Backend::new(S3Config {
            endpoint: "https://acct.r2.cloudflarestorage.com".to_string(),
            bucket: "blobs".to_string(),
            region: "auto".to_string(),
            access_key_id: "k".to_string(),
            secret_access_key: "s".to_string(),
            key_prefix: "p".to_string(),
            put_ttl_secs: 3600,
            get_ttl_secs: 3600,
        });
        let ws = WorkspaceId::single_tenant();
        let key = backend.object_key(&ws, "abcd1234ef");
        // Prefix normalized to end with '/', workspace-scoped, two-level shard.
        assert_eq!(key, format!("p/ws/{}/ab/cd/abcd1234ef", ws.as_str()));
    }

    #[test]
    fn doc_object_key_mirrors_local_layout_and_avoids_index_collision() {
        let backend = S3Backend::new(S3Config {
            endpoint: "https://acct.r2.cloudflarestorage.com".to_string(),
            bucket: "blobs".to_string(),
            region: "auto".to_string(),
            access_key_id: "k".to_string(),
            secret_access_key: "s".to_string(),
            key_prefix: "p".to_string(),
            put_ttl_secs: 3600,
            get_ttl_secs: 3600,
        });
        let ws = WorkspaceId::single_tenant();
        let doc = DocId::from_http_path("my-doc".to_string()).unwrap();
        assert_eq!(
            backend.doc_object_key(&ws, &doc, "json"),
            format!("p/docs/{}/docs/my-doc.json", ws.as_str())
        );
        assert_eq!(
            backend.doc_object_key(&ws, &doc, "ydoc"),
            format!("p/docs/{}/docs/my-doc.ydoc", ws.as_str())
        );
        assert_eq!(
            backend.workspace_index_key(&ws),
            format!("p/docs/{}/index.json", ws.as_str())
        );
        // A doc literally named "index" must not collide with the index object:
        // it nests under `.../docs/index.json`, distinct from `.../index.json`.
        let index_doc = DocId::from_http_path("index".to_string()).unwrap();
        assert_ne!(
            backend.doc_object_key(&ws, &index_doc, "json"),
            backend.workspace_index_key(&ws)
        );
    }

    /// Build a backend from `RELAY_TEST_S3_*` env, or `None` to skip. Lets the
    /// roundtrip below run against MinIO / real R2 in CI or locally without
    /// hard-failing a plain `cargo test`.
    fn test_backend_from_env() -> Option<S3Backend> {
        let endpoint = std::env::var("RELAY_TEST_S3_ENDPOINT").ok()?;
        Some(S3Backend::new(S3Config {
            endpoint,
            bucket: std::env::var("RELAY_TEST_S3_BUCKET").unwrap_or_else(|_| "dsk-blobs-test".into()),
            region: std::env::var("RELAY_TEST_S3_REGION").unwrap_or_else(|_| "us-east-1".into()),
            access_key_id: std::env::var("RELAY_TEST_S3_ACCESS_KEY_ID").ok()?,
            secret_access_key: std::env::var("RELAY_TEST_S3_SECRET_ACCESS_KEY").ok()?,
            key_prefix: String::new(),
            put_ttl_secs: 900,
            get_ttl_secs: 900,
        }))
    }

    /// End-to-end against a real S3 server (MinIO or R2): presigned PUT (client
    /// upload) → HEAD → presigned GET (client download) → proxy PUT/GET →
    /// DELETE. Skipped unless `RELAY_TEST_S3_*` is set. This is what proves the
    /// SigV4 signer + wire actually validate against a live S3 implementation,
    /// beyond the offline AWS vector above.
    #[tokio::test]
    async fn s3_presigned_roundtrip_against_live_endpoint() {
        let Some(backend) = test_backend_from_env() else {
            eprintln!("skipping s3 roundtrip: RELAY_TEST_S3_ENDPOINT unset");
            return;
        };
        let ws = WorkspaceId::single_tenant();
        let body = b"hello R2 presigned world".to_vec();
        // A blob's key is its hash, which the proxy PUT signs as the payload's.
        let hash = hex::encode(Sha256::digest(&body));
        let http = reqwest::Client::new();

        // 1. Mint a presigned PUT and upload directly, echoing the signed headers.
        let mint = backend.presign_put(&ws, &hash, "text/plain");
        let mut put = http.put(&mint.url).body(body.clone());
        for (k, v) in &mint.headers {
            put = put.header(k, v);
        }
        let status = put.send().await.unwrap().status();
        assert!(status.is_success(), "presigned PUT failed: {status}");

        // 2. HEAD returns the authoritative size (what finalize reads).
        assert_eq!(
            backend.head_object(&ws, &hash).await.unwrap(),
            Some(body.len() as u64)
        );

        // 3. Mint a presigned GET and download directly — bytes round-trip.
        let get_url = backend.presign_get(&ws, &hash);
        let got = http.get(&get_url).send().await.unwrap();
        assert!(got.status().is_success(), "presigned GET failed");
        assert_eq!(got.bytes().await.unwrap().as_ref(), body.as_slice());

        // 4. Proxy PUT/GET fallback also works against the same key.
        backend.delete_object(&ws, &hash).await.unwrap();
        backend
            .put_object(&ws, &hash, Bytes::from(body.clone()), "text/plain")
            .await
            .unwrap();
        assert_eq!(
            backend.get_object(&ws, &hash).await.unwrap().as_deref(),
            Some(body.as_slice())
        );

        // 5. DELETE reclaims the object; HEAD then reports absent.
        backend.delete_object(&ws, &hash).await.unwrap();
        assert_eq!(backend.head_object(&ws, &hash).await.unwrap(), None);
    }

    /// End-to-end doc-object path (JP-200) against a real S3 server: explicit-key
    /// PUT → GET (via the `DocObjectStore` trait, the restore path) → DELETE →
    /// GET-absent. Skipped unless `RELAY_TEST_S3_*` is set. Proves the doc keys +
    /// server-side SigV4 PUT/GET/DELETE validate against a live implementation.
    #[tokio::test]
    async fn s3_doc_object_roundtrip_against_live_endpoint() {
        let Some(backend) = test_backend_from_env() else {
            eprintln!("skipping s3 doc-object roundtrip: RELAY_TEST_S3_ENDPOINT unset");
            return;
        };
        let ws = WorkspaceId::single_tenant();
        let doc = DocId::from_http_path("roundtrip-doc".to_string()).unwrap();
        let json = br#"{"id":"roundtrip-doc","name":"R"}"#.to_vec();
        let ydoc = b"DSKY-binary-sidecar".to_vec();

        let json_key = backend.doc_object_key(&ws, &doc, "json");
        let ydoc_key = backend.doc_object_key(&ws, &doc, "ydoc");

        backend.put_object_at(&json_key, json.clone(), "application/json").await.unwrap();
        backend.put_object_at(&ydoc_key, ydoc.clone(), "application/octet-stream").await.unwrap();

        // Read back through the trait — exactly what restore-on-miss uses.
        assert_eq!(
            DocObjectStore::get_doc_object(&backend, &ws, &doc, "json").await.unwrap().as_deref(),
            Some(json.as_slice())
        );
        assert_eq!(
            DocObjectStore::get_doc_object(&backend, &ws, &doc, "ydoc").await.unwrap().as_deref(),
            Some(ydoc.as_slice())
        );

        backend.delete_object_at(&json_key).await.unwrap();
        backend.delete_object_at(&ydoc_key).await.unwrap();
        assert_eq!(
            DocObjectStore::get_doc_object(&backend, &ws, &doc, "json").await.unwrap(),
            None
        );
    }

    #[test]
    fn blob_ledger_key_sits_beside_the_doc_index() {
        let backend = S3Backend::new(S3Config {
            endpoint: "https://acct.r2.cloudflarestorage.com".to_string(),
            bucket: "blobs".to_string(),
            region: "auto".to_string(),
            access_key_id: "AKID".to_string(),
            secret_access_key: "secret".to_string(),
            key_prefix: String::new(),
            put_ttl_secs: 900,
            get_ttl_secs: 900,
        });
        let ws = WorkspaceId::single_tenant();
        assert_eq!(
            backend.blob_ledger_key(&ws),
            format!("docs/{}/blob_ledger.json", ws.as_str())
        );
    }

    /// JP-232 R2 surface against a live S3 server: the `head_object_typed`
    /// content-type read (used by reconstruct) and the blob-ledger key
    /// put/get round-trip. Skipped unless `RELAY_TEST_S3_*` is set.
    #[tokio::test]
    async fn s3_ledger_and_typed_head_roundtrip_against_live_endpoint() {
        let Some(backend) = test_backend_from_env() else {
            eprintln!("skipping s3 ledger roundtrip: RELAY_TEST_S3_ENDPOINT unset");
            return;
        };
        let ws = WorkspaceId::single_tenant();
        let body = b"typed-head blob bytes".to_vec();
        let hash = hex::encode(Sha256::digest(&body));

        // Proxy PUT pins a content-type; the typed HEAD must read it back.
        backend.put_object(&ws, &hash, Bytes::from(body.clone()), "image/png").await.unwrap();
        let (size, ct) = backend.head_object_typed(&ws, &hash).await.unwrap().unwrap();
        assert_eq!(size, body.len() as u64);
        assert_eq!(ct.as_deref(), Some("image/png"));
        backend.delete_object(&ws, &hash).await.unwrap();
        assert_eq!(backend.head_object_typed(&ws, &hash).await.unwrap(), None);

        // Ledger object round-trips at its dedicated key.
        let key = backend.blob_ledger_key(&ws);
        let ledger = br#"{"acls":["abc"],"docRefs":[],"blobs":[]}"#.to_vec();
        backend.put_object_at(&key, ledger.clone(), "application/json").await.unwrap();
        assert_eq!(backend.get_object_at(&key).await.unwrap().as_deref(), Some(ledger.as_slice()));
        backend.delete_object_at(&key).await.unwrap();
        assert_eq!(backend.get_object_at(&key).await.unwrap(), None);
    }

    /// JP-232 end-to-end durability through live R2: drive the *real* mechanism
    /// — build a workspace's bookkeeping, serialize its ledger, PUT it to R2,
    /// simulate volume loss (a fresh `BlobStore`), GET + `install_ledger`, and
    /// assert reads/quota survive and the GC does not reclaim a still-referenced
    /// shared blob. Skipped unless `RELAY_TEST_S3_*` is set.
    #[tokio::test]
    async fn jp232_blob_ledger_survives_volume_loss_against_live_endpoint() {
        use crate::server::blobs::{BlobStore, WorkspaceBlobLedger};
        let Some(backend) = test_backend_from_env() else {
            eprintln!("skipping JP-232 ledger durability: RELAY_TEST_S3_ENDPOINT unset");
            return;
        };
        let ws = WorkspaceId::from_configured("jp232ws").unwrap();
        let a = b"shared blob A bytes";
        let ha = BlobStore::compute_hash(a);
        let b = b"docA-only blob B bytes";
        let hb = BlobStore::compute_hash(b);

        // Live pod: bookkeeping built, ledger serialized + PUT to R2.
        let dir = tempfile::tempdir().unwrap();
        let store = BlobStore::new(dir.path().to_path_buf());
        store.save_blob(&ws, &ha, a, "image/png", "u1").unwrap();
        store.save_blob(&ws, &hb, b, "application/pdf", "u1").unwrap();
        store.sync_doc_refs(&ws, "docA", [ha.clone(), hb.clone()].into_iter().collect()).unwrap();
        store.sync_doc_refs(&ws, "docB", [ha.clone()].into_iter().collect()).unwrap();
        let expected_size = store.get_workspace_size(&ws);

        let key = backend.blob_ledger_key(&ws);
        let bytes = serde_json::to_vec(&store.ledger_for_workspace(&ws)).unwrap();
        backend.put_object_at(&key, bytes, "application/json").await.unwrap();

        // Recycled machine: fresh volume, restore the ledger from R2.
        let dir2 = tempfile::tempdir().unwrap();
        let restored = BlobStore::new(dir2.path().to_path_buf());
        let got = backend.get_object_at(&key).await.unwrap().expect("ledger present in R2");
        let ledger: WorkspaceBlobLedger = serde_json::from_slice(&got).unwrap();
        restored.install_ledger(&ws, ledger).unwrap();

        // Reads + quota survive; GC keeps the shared blob, reclaims the docA-only one.
        assert!(restored.exists(&ws, &ha));
        assert_eq!(restored.get_workspace_size(&ws), expected_size);
        assert_eq!(restored.sweep_unreferenced(), 0, "full ref graph → nothing to reclaim");
        restored.release_doc_refs(&ws, "docA").unwrap();
        assert!(restored.exists(&ws, &ha), "shared blob still referenced by docB");
        assert!(!restored.exists(&ws, &hb), "docA-only blob reclaimed");

        backend.delete_object_at(&key).await.unwrap();
    }

    /// Against a real S3 server (MinIO or R2): a bound upload link stores only
    /// its file. A PUT of other bytes is refused and stores nothing; the
    /// file's own bytes are taken, and a HEAD with checksum mode on reads
    /// back the checksum and the nonce. Ignored by default: run it with
    /// `RELAY_TEST_S3_*` set and `--ignored`.
    #[tokio::test]
    #[ignore = "needs a live S3 endpoint in RELAY_TEST_S3_*"]
    async fn bound_upload_link_against_live_endpoint() {
        let Some(backend) = test_backend_from_env() else {
            eprintln!("skipping the bound upload check: RELAY_TEST_S3_ENDPOINT unset");
            return;
        };
        let backend = backend.binding_uploads(true);
        let ws = WorkspaceId::single_tenant();
        let body = format!("a bound upload, checked by storage ({:032x})", rand::random::<u128>()).into_bytes();
        let hash = hex::encode(Sha256::digest(&body));
        let mint = backend.presign_put_bound(&ws, "dana", &hash, "text/plain");
        let http = reqwest::Client::new();
        let put = |bytes: Vec<u8>| {
            let mut put = http.put(&mint.url).body(bytes);
            for (k, v) in &mint.headers {
                put = put.header(k, v);
            }
            put.send()
        };
        let refused = put(b"other bytes for the same link".to_vec()).await.unwrap().status();
        assert!(refused.is_client_error(), "other bytes: {refused}");
        assert_eq!(backend.head_object(&ws, &hash).await.unwrap(), None, "nothing stored");
        let taken = put(body.clone()).await.unwrap().status();
        assert!(taken.is_success(), "the file's own bytes: {taken}");
        let stored = backend.head_object_checked(&ws, &hash).await.unwrap().expect("stored");
        assert_eq!(stored.size, body.len() as u64);
        assert!(stored.checksum_matches(&hash), "{stored:?}");
        assert!(backend.stored_through_link_of(&stored, &ws, "dana", &hash), "{stored:?}");
        assert!(!backend.stored_through_link_of(&stored, &ws, "bob", &hash));
        backend.delete_object(&ws, &hash).await.unwrap();
    }

    #[test]
    fn presign_put_pins_content_type_only() {
        let backend = S3Backend::new(S3Config {
            endpoint: "https://acct.r2.cloudflarestorage.com".to_string(),
            bucket: "blobs".to_string(),
            region: "auto".to_string(),
            access_key_id: "AKID".to_string(),
            secret_access_key: "secret".to_string(),
            key_prefix: String::new(),
            put_ttl_secs: 900,
            get_ttl_secs: 900,
        });
        let ws = WorkspaceId::single_tenant();
        let mint = backend.presign_put(&ws, "deadbeefcafe", "image/png");
        // Only content-type (+ host) is signed; content-length is omitted because
        // it's a forbidden header on browser/Tauri transports.
        assert!(mint.url.contains("X-Amz-SignedHeaders=content-type%3Bhost"));
        assert!(mint.url.contains("X-Amz-Signature="));
        assert_eq!(
            mint.headers,
            vec![("content-type".to_string(), "image/png".to_string())]
        );
    }

    #[test]
    fn base64_matches_the_standard_vectors() {
        for (bytes, encoded) in [("", ""), ("f", "Zg=="), ("fo", "Zm8="), ("foo", "Zm9v"), ("foob", "Zm9vYg=="), ("fooba", "Zm9vYmE="), ("foobar", "Zm9vYmFy")] {
            assert_eq!(base64_standard(bytes.as_bytes()), encoded, "{bytes:?}");
        }
        // The SHA-256 of nothing, as S3 writes it.
        let empty = hex::encode(Sha256::digest(b""));
        assert_eq!(checksum_sha256_of(&empty), "47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=");
    }

    /// A bound upload link signs the file's checksum and its nonce besides the
    /// content type, and hands back all three for the client to send.
    #[test]
    fn presign_put_bound_signs_the_checksum_and_the_nonce() {
        let backend = S3Backend::new(S3Config {
            endpoint: "https://acct.r2.cloudflarestorage.com".to_string(),
            bucket: "blobs".to_string(),
            region: "auto".to_string(),
            access_key_id: "AKID".to_string(),
            secret_access_key: "secret".to_string(),
            key_prefix: String::new(),
            put_ttl_secs: 900,
            get_ttl_secs: 900,
        })
        .binding_uploads(true);
        assert!(backend.binds_uploads());
        let ws = WorkspaceId::single_tenant();
        let hash = hex::encode(Sha256::digest(b"a photo"));
        let mint = backend.presign_put_bound(&ws, "dana", &hash, "image/png");
        assert!(
            mint.url.contains("X-Amz-SignedHeaders=content-type%3Bhost%3Bx-amz-checksum-sha256%3Bx-amz-meta-upload-nonce"),
            "{}",
            mint.url
        );
        let nonce = mint.headers.last().expect("three headers").1.clone();
        assert_eq!(
            mint.headers,
            vec![
                ("content-type".to_string(), "image/png".to_string()),
                (CHECKSUM_SHA256.to_string(), base64_standard(&Sha256::digest(b"a photo"))),
                (UPLOAD_NONCE.to_string(), nonce.clone()),
            ]
        );
        assert!(backend.upload_nonce_is_for(&nonce, &ws, "dana", &hash, Utc::now().timestamp_millis() as u64));
        // Another caller, another nonce and signature; the unbound link signs
        // neither.
        let other = backend.presign_put_bound(&ws, "bob", &hash, "image/png");
        assert_ne!(other.headers, mint.headers);
        assert_ne!(other.url, mint.url);
        assert!(!backend.presign_put(&ws, &hash, "image/png").url.contains("x-amz-checksum-sha256"));
    }

    /// A nonce counts for whom and for what its link was made, for a day, and
    /// only as the relay wrote it. Nothing is remembered, so another process
    /// with the same storage credentials agrees, and one with others doesn't.
    #[test]
    fn an_upload_nonce_counts_for_whom_and_what_its_link_was_made() {
        let backend = |secret: &str| {
            S3Backend::new(S3Config {
                endpoint: "https://acct.r2.cloudflarestorage.com".to_string(),
                bucket: "blobs".to_string(),
                region: "auto".to_string(),
                access_key_id: "AKID".to_string(),
                secret_access_key: secret.to_string(),
                key_prefix: String::new(),
                put_ttl_secs: 900,
                get_ttl_secs: 900,
            })
        };
        let relay = backend("secret");
        let (ws, other) = (WorkspaceId::single_tenant(), WorkspaceId::from_configured("other").unwrap());
        let (h1, h2) = (hex::encode(Sha256::digest(b"1")), hex::encode(Sha256::digest(b"2")));
        let made = 1_800_000_000_000;
        let nonce = relay.upload_nonce(&ws, "dana", &h1, made);
        let counts = |nonce: &str, ws: &WorkspaceId, user: &str, hash: &str, now: u64| relay.upload_nonce_is_for(nonce, ws, user, hash, now);
        assert!(counts(&nonce, &ws, "dana", &h1, made + 1), "whose it is");
        assert!(!counts(&nonce, &ws, "bob", &h1, made + 1), "another caller");
        assert!(!counts(&nonce, &ws, "dana", &h2, made + 1), "another file");
        assert!(!counts(&nonce, &other, "dana", &h1, made + 1), "another workspace");

        assert!(counts(&nonce, &ws, "dana", &h1, made + UPLOAD_NONCE_TTL_MS - 1), "an upload that outlasts its link");
        assert!(!counts(&nonce, &ws, "dana", &h1, made + UPLOAD_NONCE_TTL_MS), "and not a day later");
        assert!(counts(&nonce, &ws, "dana", &h1, made - 5_000), "after a restart on a machine whose clock is behind");
        assert!(UPLOAD_NONCE_TTL_MS > 900 * 1000, "longer than a link lasts");

        assert!(backend("secret").upload_nonce_is_for(&nonce, &ws, "dana", &h1, made + 1), "after a restart");
        assert!(!backend("another").upload_nonce_is_for(&nonce, &ws, "dana", &h1, made + 1), "another storage key");

        let (_, signature) = nonce.split_once('-').unwrap();
        let later = format!("{:x}-{signature}", made + UPLOAD_NONCE_TTL_MS);
        assert!(!counts(&later, &ws, "dana", &h1, made + UPLOAD_NONCE_TTL_MS), "a time the relay didn't sign");
        for bad in ["", "-", "n0nce", signature, &nonce[..nonce.len() - 2], &format!("{nonce}00"), &format!("{made:x}-"), &format!("zz-{signature}")] {
            assert!(!counts(bad, &ws, "dana", &h1, made + 1), "{bad:?}");
        }
    }

    /// A PUT as the object store receives it: path, signed payload hash,
    /// content type, bytes.
    type ReceivedPut = (String, Option<String>, Option<String>, Vec<u8>);

    /// An S3 endpoint that records each PUT and answers 200; its URL.
    async fn recording_endpoint() -> (String, std::sync::Arc<std::sync::Mutex<Vec<ReceivedPut>>>) {
        use axum::extract::State;
        type Received = std::sync::Arc<std::sync::Mutex<Vec<ReceivedPut>>>;
        async fn put(
            State(received): State<Received>,
            uri: axum::http::Uri,
            headers: axum::http::HeaderMap,
            body: axum::body::Bytes,
        ) -> axum::http::StatusCode {
            let header = |name: &str| headers.get(name).and_then(|v| v.to_str().ok()).map(str::to_string);
            let put = (uri.path().to_string(), header("x-amz-content-sha256"), header("content-type"), body.to_vec());
            received.lock().unwrap().push(put);
            axum::http::StatusCode::OK
        }
        let received = Received::default();
        let app = axum::Router::new().route("/*key", axum::routing::put(put)).with_state(received.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.ok() });
        (endpoint, received)
    }

    /// A proxy upload goes out as it came: the bytes, signed with the blob's
    /// own hash as the payload's. That hash is the blob's address, which every
    /// caller computed or checked from these bytes, so they aren't hashed
    /// again. Any other PUT is signed with its bytes' hash, worked out here.
    #[tokio::test]
    async fn a_put_is_signed_with_its_bytes_hash() {
        let (endpoint, received) = recording_endpoint().await;
        let backend = S3Backend::new(S3Config {
            endpoint,
            bucket: "blobs".to_string(),
            region: "auto".to_string(),
            access_key_id: "k".to_string(),
            secret_access_key: "s".to_string(),
            key_prefix: String::new(),
            put_ttl_secs: 900,
            get_ttl_secs: 900,
        });
        let ws = WorkspaceId::single_tenant();
        let blob = b"proxy-uploaded bytes".to_vec();
        let hash = hex::encode(Sha256::digest(&blob));
        backend.put_object(&ws, &hash, Bytes::from(blob.clone()), "image/png").await.unwrap();
        let doc = br#"{"id":"d1"}"#.to_vec();
        backend.put_object_at("docs/w1/d1.json", doc.clone(), "application/json").await.unwrap();

        let received = received.lock().unwrap().clone();
        assert_eq!(
            received,
            vec![
                (
                    format!("/blobs/{}", backend.object_key(&ws, &hash)),
                    Some(hash.clone()),
                    Some("image/png".to_string()),
                    blob,
                ),
                (
                    "/blobs/docs/w1/d1.json".to_string(),
                    Some(hex::encode(Sha256::digest(&doc))),
                    Some("application/json".to_string()),
                    doc,
                ),
            ]
        );
    }

    // --- Retry policy (JP-508). The transport loop itself needs a live R2 to
    // exercise, but the two decisions it delegates are pure and are where the
    // damage would be: retrying a 4xx turns a credential outage (JP-505) into a
    // slow credential outage, and a fixed delay re-collides the queue workers.

    #[test]
    fn transient_statuses_are_retried() {
        for code in [500u16, 502, 503, 504, 408, 429] {
            assert!(
                status_is_retryable(reqwest::StatusCode::from_u16(code).unwrap()),
                "{code} should be retried"
            );
        }
    }

    #[test]
    fn client_errors_and_success_are_terminal() {
        // 403 is the JP-505 shape (dead credential) and 404 is "absent" — both
        // are answers, not blips. Retrying them only delays the report.
        for code in [200u16, 204, 400, 403, 404, 409, 412] {
            assert!(
                !status_is_retryable(reqwest::StatusCode::from_u16(code).unwrap()),
                "{code} must not be retried"
            );
        }
    }

    #[test]
    fn backoff_grows_and_stays_inside_its_window() {
        // Each attempt's delay lies in [window/2, window] where window doubles.
        for attempt in 1..=3u32 {
            let window = R2_RETRY_BASE_DELAY * (1 << (attempt - 1));
            for _ in 0..64 {
                let d = retry_delay(attempt);
                assert!(d >= window / 2, "attempt {attempt}: {d:?} below window/2");
                assert!(d <= window, "attempt {attempt}: {d:?} above window");
            }
        }
    }

    #[test]
    fn backoff_survives_an_attempt_cap_someone_raises_later() {
        // The exponent is clamped, so no attempt number can overflow the shift.
        // Without the clamp this panics in debug at attempt 33 and silently
        // collapses the backoff to the base delay in release — the opposite of
        // backing off, at the worst possible moment.
        for attempt in [32u32, 33, 64, 1000, u32::MAX] {
            let d = retry_delay(attempt);
            assert!(d >= R2_RETRY_BASE_DELAY / 2, "attempt {attempt} collapsed to {d:?}");
        }
    }

    #[test]
    fn backoff_is_jittered_not_fixed() {
        // A fixed backoff would march the mirror worker, ledger sweep and
        // startup backfill back into R2 in lockstep after a shared outage.
        let mut seen = std::collections::HashSet::new();
        for _ in 0..64 {
            seen.insert(retry_delay(2).as_nanos());
        }
        assert!(seen.len() > 1, "retry_delay(2) produced a constant delay");
    }

    #[test]
    fn the_whole_retry_budget_is_bounded() {
        // Worst case must stay well under a second: these run in background
        // queue workers, and a real outage should be reported, not absorbed.
        let worst: Duration = (1..R2_MAX_ATTEMPTS)
            .map(|a| R2_RETRY_BASE_DELAY * (1 << (a - 1)))
            .sum();
        assert!(worst < Duration::from_secs(1), "retry budget {worst:?} too slow");
    }

    /// A backend with `prefix`, pointed at a port nothing listens on.
    fn unreachable_backend(prefix: &str) -> S3Backend {
        S3Backend::new(S3Config {
            endpoint: "http://127.0.0.1:9".to_string(),
            bucket: "blobs".to_string(),
            region: "auto".to_string(),
            access_key_id: "k".to_string(),
            secret_access_key: "s".to_string(),
            key_prefix: prefix.to_string(),
            put_ttl_secs: 3600,
            get_ttl_secs: 3600,
        })
    }

    /// A workspace's closure record sits under the backend's key prefix, and
    /// outside the workspace's own folders, so removing those leaves it.
    #[test]
    fn a_closure_record_is_outside_the_workspaces_folders() {
        let ws = WorkspaceId::from_configured("w1").unwrap();
        for (prefix, expected) in [("", "closed/w1.json"), ("tenant-a/", "tenant-a/closed/w1.json"), ("tenant-a", "tenant-a/closed/w1.json")] {
            let backend = unreachable_backend(prefix);
            let key = backend.closure_key(&ws);
            assert_eq!(key, expected, "prefix {prefix:?}");
            assert!(!key.starts_with(&backend.workspace_blob_prefix(&ws)), "{key}");
            assert!(!key.starts_with(backend.workspace_index_key(&ws).trim_end_matches("index.json")), "{key}");
            assert_eq!(backend.workspace_of_key(&key), None, "{key}");
        }
        // Named in Unicode NFC, as storage names objects: one record for both
        // spellings of an id.
        let backend = unreachable_backend("");
        let (composed, decomposed) = (WorkspaceId::from_configured("w\u{e9}").unwrap(), WorkspaceId::from_configured("we\u{301}").unwrap());
        assert_eq!(backend.closure_key(&decomposed), "closed/w\u{e9}.json");
        assert_eq!(backend.closure_key(&composed), backend.closure_key(&decomposed));
        assert_eq!(backend.closures_prefix(), "closed/");
    }

    /// Calls a workspace writable unless it's the one named.
    struct AllBut(&'static str);

    impl WriteGate for AllBut {
        fn begin(&self, ws: &WorkspaceId) -> Option<Box<dyn Send>> {
            self.writable(ws).then(|| Box::new(()) as Box<dyn Send>)
        }

        fn writable(&self, ws: &WorkspaceId) -> bool {
            ws.as_str() != self.0
        }

        fn opened(&self) -> futures_util::future::BoxFuture<'_, ()> {
            Box::pin(async {})
        }
    }

    /// Lets a write begin, and its first attempt be sent, then calls every
    /// workspace closed: one closing while a write is under way.
    struct ClosesAfterTheFirstAttempt(std::sync::atomic::AtomicUsize);

    impl WriteGate for ClosesAfterTheFirstAttempt {
        fn begin(&self, _: &WorkspaceId) -> Option<Box<dyn Send>> {
            Some(Box::new(()))
        }

        fn writable(&self, _: &WorkspaceId) -> bool {
            self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 0
        }

        fn opened(&self) -> futures_util::future::BoxFuture<'_, ()> {
            Box::pin(async {})
        }
    }

    /// A write whose attempt failed isn't sent again once its workspace has
    /// closed: the gate is asked before every attempt, not only the first.
    #[tokio::test]
    async fn a_failed_write_is_not_sent_again_once_its_workspace_closes() {
        for put in [true, false] {
            let backend = unreachable_backend("p/");
            let gate = std::sync::Arc::new(ClosesAfterTheFirstAttempt(Default::default()));
            backend.gate_writes(gate.clone());
            let key = backend.doc_object_key(&WorkspaceId::from_configured("w1").unwrap(), &DocId::from_http_path("d1".to_string()).unwrap(), "json");
            let failed = match put {
                true => backend.put_object_at(&key, b"x".to_vec(), "application/json").await,
                false => backend.delete_object_at(&key).await,
            };
            let failed = failed.unwrap_err();
            assert!(failed.contains("isn't open"), "put {put}: the second attempt was refused, not sent: {failed}");
            assert_eq!(gate.0.load(std::sync::atomic::Ordering::SeqCst), 2, "put {put}: asked before each attempt");
        }
    }

    /// Counts the writes under way, and notes the count at each attempt.
    #[derive(Default)]
    struct Counting {
        under_way: std::sync::Arc<std::sync::atomic::AtomicUsize>,
        at_attempts: std::sync::Mutex<Vec<usize>>,
    }

    /// A write under way, as [`Counting`] counts it.
    struct Counted(std::sync::Arc<std::sync::atomic::AtomicUsize>);

    impl Drop for Counted {
        fn drop(&mut self) {
            self.0.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
        }
    }

    impl WriteGate for Counting {
        fn begin(&self, _: &WorkspaceId) -> Option<Box<dyn Send>> {
            self.under_way.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Some(Box::new(Counted(self.under_way.clone())))
        }

        fn writable(&self, _: &WorkspaceId) -> bool {
            self.at_attempts.lock().unwrap().push(self.under_way.load(std::sync::atomic::Ordering::SeqCst));
            true
        }

        fn opened(&self) -> futures_util::future::BoxFuture<'_, ()> {
            Box::pin(async {})
        }
    }

    /// A write to a workspace's objects is under way, as the gate counts it,
    /// through every attempt, and not once it has ended: what closing waits
    /// for.
    #[tokio::test]
    async fn a_write_is_counted_through_every_attempt() {
        for put in [true, false] {
            let backend = unreachable_backend("p/");
            let gate = std::sync::Arc::new(Counting::default());
            backend.gate_writes(gate.clone());
            let key = backend.doc_object_key(&WorkspaceId::from_configured("w1").unwrap(), &DocId::from_http_path("d1".to_string()).unwrap(), "json");
            let written = match put {
                true => backend.put_object_at(&key, b"x".to_vec(), "application/json").await,
                false => backend.delete_object_at(&key).await,
            };
            assert!(written.is_err(), "put {put}: storage can't be reached");
            let at_attempts = gate.at_attempts.lock().unwrap().clone();
            assert_eq!(at_attempts, vec![1; R2_MAX_ATTEMPTS as usize], "put {put}: under way at every attempt");
            assert_eq!(gate.under_way.load(std::sync::atomic::Ordering::SeqCst), 0, "put {put}: not after it ended");
        }
    }

    /// Nothing is written to the objects of a workspace the gate refuses,
    /// whoever asks: the write is refused before anything is sent. Another
    /// workspace's writes, and the closure record, go out as usual (here, to a
    /// port nothing listens on, so they fail on the way).
    #[tokio::test]
    async fn a_refused_workspaces_objects_are_never_written() {
        let backend = unreachable_backend("p/");
        backend.gate_writes(std::sync::Arc::new(AllBut("w1")));
        let (closed, open) = (WorkspaceId::from_configured("w1").unwrap(), WorkspaceId::from_configured("w2").unwrap());
        let doc = DocId::from_http_path("d1".to_string()).unwrap();
        let hash = "a".repeat(64);
        let refused = |e: &str| e.contains("isn't open");
        for key in [
            backend.doc_object_key(&closed, &doc, "json"),
            backend.workspace_index_key(&closed),
            backend.blob_ledger_key(&closed),
            backend.doc_public_key(&closed, &doc, "json"),
            backend.object_key(&closed, &hash),
        ] {
            let put = backend.put_object_at(&key, b"x".to_vec(), "application/json").await.unwrap_err();
            assert!(refused(&put), "PUT {key}: {put}");
            let delete = backend.delete_object_at(&key).await.unwrap_err();
            assert!(refused(&delete), "DELETE {key}: {delete}");
        }
        assert!(refused(&backend.put_object(&closed, &hash, Bytes::from_static(b"x"), "image/png").await.unwrap_err()));
        assert!(refused(&backend.delete_object(&closed, &hash).await.unwrap_err()));
        for key in [backend.doc_object_key(&open, &doc, "json"), backend.closure_key(&closed)] {
            let sent = backend.put_object_at(&key, b"x".to_vec(), "application/json").await.unwrap_err();
            assert!(!refused(&sent), "{key} goes out: {sent}");
        }
    }

    // --- What an R2 failure says. R2 answers a failed request with an S3
    // `<Error>` document. Its code tells an expired credential from a bad
    // signature, a skewed clock or a conflicting write, where the status alone
    // can't; nothing else of the document is kept.

    /// An S3-style signature error: past its code and message it carries the
    /// access key id, the string to sign and the canonical request.
    const SIGNATURE_DOES_NOT_MATCH: &str = "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<Error>\
        <Code>SignatureDoesNotMatch</Code>\
        <Message>The request signature we calculated does not match the signature you provided. Check your key and signing method.</Message>\
        <AWSAccessKeyId>AKIDEXAMPLE7QUSE4WZ</AWSAccessKeyId>\
        <StringToSign>AWS4-HMAC-SHA256\n20261216T120000Z\n20261216/auto/s3/aws4_request\n9e0e90d9c76de8fa5b200d8c849cd5b8</StringToSign>\
        <SignatureProvided>5d672d79c15b13162d9279b0855cfba6</SignatureProvided>\
        <StringToSignBytes>41 57 53 34 2d 48 4d 41 43</StringToSignBytes>\
        <CanonicalRequest>PUT\n/blobs/docs/ws/doc.json\n\nhost:acct.r2.cloudflarestorage.com\nx-amz-date:20261216T120000Z\n\nhost;x-amz-date\nUNSIGNED-PAYLOAD</CanonicalRequest>\
        <CanonicalRequestBytes>50 55 54 0a 2f 62</CanonicalRequestBytes>\
        <RequestId>4442587FB7D0A2F9</RequestId><HostId>host-id-example</HostId></Error>";

    /// What else a signature error carries, none of which may be repeated.
    const NOT_FROM_A_SIGNATURE_ERROR: [&str; 10] = [
        "AKIDEXAMPLE7QUSE4WZ",
        "AWS4-HMAC-SHA256",
        "aws4_request",
        "5d672d79c15b",
        "41 57 53 34",
        "50 55 54",
        "x-amz-date",
        "UNSIGNED-PAYLOAD",
        "4442587FB7D0A2F9",
        "host-id-example",
    ];

    const OPERATION_ABORTED: &str = "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\
        <Error><Code>OperationAborted</Code><Message>A conflicting conditional operation is currently in progress against this resource. Please try again.</Message></Error>";

    #[test]
    fn an_error_body_gives_its_code_and_message() {
        assert_eq!(
            error_detail(OPERATION_ABORTED.as_bytes()).as_deref(),
            Some("OperationAborted: A conflicting conditional operation is currently in progress against this resource. Please try again.")
        );
        assert_eq!(error_detail(b"<Error><Code>AccessDenied</Code></Error>").as_deref(), Some("AccessDenied"));
    }

    #[test]
    fn a_signature_error_gives_its_code_and_message_and_nothing_else() {
        let detail = error_detail(SIGNATURE_DOES_NOT_MATCH.as_bytes()).unwrap();
        assert_eq!(
            detail,
            "SignatureDoesNotMatch: The request signature we calculated does not match the signature you provided. Check your key and signing method."
        );
        for field in NOT_FROM_A_SIGNATURE_ERROR {
            assert!(!detail.contains(field), "{field} repeated: {detail}");
        }
    }

    #[test]
    fn a_body_that_is_not_an_error_document_gives_nothing() {
        assert_eq!(error_detail(b""), None);
        assert_eq!(error_detail(b"<html><body>502 Bad Gateway</body></html>"), None);
        assert_eq!(error_detail(b"{\"error\":\"rate limited\"}"), None);
        assert_eq!(error_detail(b"<html><Code>NotR2s</Code></html>"), None, "a code outside an <Error>");
        assert_eq!(error_detail(b"<Error><Message>no code</Message></Error>"), None, "no code, nothing said");
    }

    #[test]
    fn the_code_and_message_are_one_line_of_plain_text_cut_to_length() {
        let body = format!(
            "<Error><Code>Slow\u{1b}[31mDown</Code><Message>one\r\ntwo\tthree &quot;four&quot; &amp; {}</Message></Error>",
            "x".repeat(1000)
        );
        let detail = error_detail(body.as_bytes()).unwrap();
        assert!(detail.bytes().all(|b| (b' '..=b'~').contains(&b)), "{detail:?}");
        let (code, message) = detail.split_once(": ").unwrap();
        assert_eq!(code, "Slow[31mDown");
        assert!(message.starts_with("one two three \"four\" & xxx"), "{message}");
        assert_eq!(message.len(), ERROR_MESSAGE_MAX_CHARS, "{message}");
        assert!(message.ends_with("x..."), "a cut message says so: {message}");

        let long_code = format!("<Error><Code>{}</Code></Error>", "C".repeat(500));
        assert_eq!(error_detail(long_code.as_bytes()).unwrap().len(), ERROR_CODE_MAX_CHARS);
    }

    #[test]
    fn only_printable_ascii_is_kept() {
        // A format character isn't a control character, yet a bidi override
        // or isolate reorders what a log line shows, and a zero-width one or a
        // byte-order mark hides in it. R2's codes and messages are ASCII.
        let body = "<Error><Code>Access\u{202E}Denied</Code>\
                    <Message>a\u{202E}b\u{2066}c\u{200B}d\u{FEFF}e\u{061C}f\u{200F}g \u{e9}t\u{e9}</Message></Error>";
        assert_eq!(error_detail(body.as_bytes()).as_deref(), Some("AccessDenied: abcdefg t"));
        // White space of any kind is a space.
        let body = "<Error><Code>X</Code><Message>a\u{2028}b\u{2029}c\u{85}d\u{b}e\u{c}f\u{a0}g</Message></Error>";
        assert_eq!(error_detail(body.as_bytes()).as_deref(), Some("X: a b c d e f g"));
    }

    #[test]
    fn character_references_are_read_then_made_plain() {
        // A reference to a character that can't be one stays as it was.
        let body = b"<Error><Code>X</Code><Message>a&#10;b&amp;#10;c&#x110000;d&#34;e&#39;f&#xD;g&#x202E;h\
                     &#xD800;i&#99999999999;j&#;k&#x;l&#+10;m</Message></Error>";
        assert_eq!(
            error_detail(body).as_deref(),
            Some("X: a b&#10;c&#x110000;d\"e'f gh&#xD800;i&#99999999999;j&#;k&#x;l&#+10;m")
        );
        // A listing's keys are read the same way.
        assert_eq!(xml_unescape("a&#38;b&amp;c&lt;&#x2F;"), "a&b&c</");
        // A number is digits only: no sign, whatever reaches here.
        assert_eq!(referenced("#+10"), None);
        assert_eq!(referenced("#x+A"), None);
        assert_eq!(referenced("#65"), Some('A'));
    }

    #[test]
    fn what_the_error_reporter_would_drop_is_left_out() {
        // The reporter drops a whole event that looks like it carries a
        // credential, so a message naming a "secret" would lose the report.
        let body = b"<Error><Code>SignatureDoesNotMatch</Code><Message>Check your secret access key and signing method.</Message></Error>";
        assert_eq!(error_detail(body).as_deref(), Some("SignatureDoesNotMatch"));
        assert_eq!(error_detail(b"<Error><Code>BadPassword</Code><Message>x</Message></Error>"), None);
        // Neither of these looks like one alone, but joined they make
        // "authorization:", so the code is given alone.
        let body = b"<Error><Code>MissingAuthorization</Code><Message>The request carried none.</Message></Error>";
        assert_eq!(error_detail(body).as_deref(), Some("MissingAuthorization"));
    }

    #[test]
    fn a_message_that_names_an_account_is_left_out() {
        // An AWS S3 AccessDenied names the account, the principal and the
        // resource. The code alone is kept.
        let aws = b"<Error><Code>AccessDenied</Code><Message>User: arn:aws:iam::123456789012:user/relay is not \
                    authorized to perform: s3:PutObject on resource: &quot;arn:aws:s3:::b/docs/ws/doc.json&quot;\
                    </Message></Error>";
        assert_eq!(error_detail(aws).as_deref(), Some("AccessDenied"));
        let an_arn = b"<Error><Code>AccessDenied</Code><Message>No access to arn:aws:s3:::b</Message></Error>";
        assert_eq!(error_detail(an_arn).as_deref(), Some("AccessDenied"));
        let an_account = b"<Error><Code>AccessDenied</Code><Message>Account 123456789012 is suspended</Message></Error>";
        assert_eq!(error_detail(an_account).as_deref(), Some("AccessDenied"));
        assert_eq!(error_detail(b"<Error><Code>Denied123456789012</Code></Error>"), None);
        // Eleven digits in a row aren't an account id, nor are twelve apart.
        let numbers = b"<Error><Code>X</Code><Message>size 12345678901 over 123456 789012</Message></Error>";
        assert_eq!(error_detail(numbers).as_deref(), Some("X: size 12345678901 over 123456 789012"));
    }

    #[tokio::test]
    async fn an_error_body_is_read_no_further_than_its_cap() {
        let big = vec![b'x'; ERROR_BODY_MAX_BYTES * 4];
        let resp = reqwest::Response::from(axum::http::Response::builder().status(400).body(big).unwrap());
        assert_eq!(read_capped(resp, ERROR_BODY_MAX_BYTES, ERROR_BODY_WAIT).await.len(), ERROR_BODY_MAX_BYTES);
    }

    /// How a fake object store answers every request.
    #[derive(Clone)]
    enum Answer {
        Body(Vec<u8>),
        /// Sends these bytes of the body, then nothing more.
        Stalls(Vec<u8>),
    }

    /// A backend over a fake object store that `app` serves.
    async fn store_serving(app: axum::Router) -> S3Backend {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.ok() });
        S3Backend::new(S3Config {
            endpoint: format!("http://{addr}"),
            bucket: "blobs".to_string(),
            region: "auto".to_string(),
            access_key_id: "k".to_string(),
            secret_access_key: "s".to_string(),
            key_prefix: String::new(),
            put_ttl_secs: 3600,
            get_ttl_secs: 3600,
        })
    }

    /// A backend over an object store that answers every request `status`.
    async fn store_answering(status: u16, answer: Answer) -> S3Backend {
        use axum::response::IntoResponse;
        use futures_util::StreamExt;
        store_serving(axum::Router::new().route(
            "/*path",
            axum::routing::any(move || {
                let answer = answer.clone();
                async move {
                    let status = axum::http::StatusCode::from_u16(status).unwrap();
                    match answer {
                        Answer::Body(bytes) => (status, bytes).into_response(),
                        Answer::Stalls(start) => {
                            let body = futures_util::stream::iter([Ok::<_, std::io::Error>(Bytes::from(start))])
                                .chain(futures_util::stream::pending());
                            (status, axum::body::Body::from_stream(body)).into_response()
                        }
                    }
                }
            }),
        ))
        .await
    }

    /// A backend over an object store that answers every request `status`:
    /// the first with the first of `bodies`, the second with the second, and
    /// so on, then with no body.
    async fn store_answering_in_turn(status: u16, bodies: &[&str]) -> S3Backend {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let bodies: std::sync::Arc<Vec<String>> = std::sync::Arc::new(bodies.iter().map(|b| b.to_string()).collect());
        let answered = std::sync::Arc::new(AtomicUsize::new(0));
        store_serving(axum::Router::new().route(
            "/*path",
            axum::routing::any(move || {
                let body = bodies.get(answered.fetch_add(1, Ordering::SeqCst)).cloned().unwrap_or_default();
                async move { (axum::http::StatusCode::from_u16(status).unwrap(), body) }
            }),
        ))
        .await
    }

    /// Gives `store` a durability monitor of its own, so that what one test
    /// counts isn't another's.
    fn own_monitor(store: &mut S3Backend) -> &'static crate::observability::DurabilityMonitor {
        let monitor = Box::leak(Box::new(crate::observability::DurabilityMonitor::new(Duration::from_secs(300))));
        store.durability = monitor;
        monitor
    }

    #[tokio::test]
    async fn a_failed_write_names_r2_s_error_code() {
        let mut store = store_answering(409, Answer::Body(OPERATION_ABORTED.into())).await;
        let monitor = own_monitor(&mut store);
        let err = store.put_object_at("docs/ws/doc.json", b"{}".to_vec(), "application/json").await.unwrap_err();
        assert_eq!(
            err,
            "R2 PUT docs/ws/doc.json -> 409 Conflict (OperationAborted: A conflicting conditional operation is \
             currently in progress against this resource. Please try again.)"
        );
        // The durability report and the call sites' warnings log this string
        // as it is: the error reporter must not drop it.
        assert!(!crate::observability::looks_like_credential(&err), "{err}");
        assert_eq!(monitor.snapshot().consecutive_failures, 1, "counted once");
    }

    #[tokio::test]
    async fn a_failed_write_cancelled_while_r2_s_error_is_read_is_still_counted() {
        let mut store = store_answering(403, Answer::Stalls(b"<Error><Code>AccessDenied</Code>".to_vec())).await;
        let monitor = own_monitor(&mut store);
        let write = store.put_object_at("docs/ws/doc.json", b"{}".to_vec(), "application/json");
        assert!(tokio::time::timeout(ERROR_BODY_WAIT / 2, write).await.is_err(), "cut off while the error is read");
        assert_eq!(monitor.snapshot().consecutive_failures, 1);
    }

    #[tokio::test]
    async fn a_failed_write_s_error_is_one_the_reporter_keeps() {
        let body = "<Error><Code>MissingAuthorization</Code><Message>The request carried none.</Message></Error>";
        let store = store_answering(403, Answer::Body(body.into())).await;
        let err = store.put_object_at("docs/ws/doc.json", b"{}".to_vec(), "application/json").await.unwrap_err();
        assert_eq!(err, "R2 PUT docs/ws/doc.json -> 403 Forbidden (MissingAuthorization)");
        assert!(!crate::observability::looks_like_credential(&err), "{err}");
    }

    #[tokio::test]
    async fn a_signature_error_names_its_code_and_repeats_nothing_else() {
        let store = store_answering(403, Answer::Body(SIGNATURE_DOES_NOT_MATCH.into())).await;
        let err = store.get_object_at("docs/ws/doc.json").await.unwrap_err();
        assert!(
            err.starts_with("R2 GET docs/ws/doc.json -> 403 Forbidden (SignatureDoesNotMatch: The request signature"),
            "{err}"
        );
        for field in NOT_FROM_A_SIGNATURE_ERROR {
            assert!(!err.contains(field), "{field} repeated: {err}");
        }
        assert!(!crate::observability::looks_like_credential(&err), "{err}");
    }

    #[tokio::test]
    async fn a_retried_failure_names_the_code_of_its_last_answer() {
        let store = store_answering_in_turn(
            503,
            &[
                "<Error><Code>SlowDown</Code><Message>Please reduce your request rate.</Message></Error>",
                "<Error><Code>ServiceUnavailable</Code><Message>Please try again.</Message></Error>",
                "<Error><Code>InternalError</Code><Message>We encountered an internal error.</Message></Error>",
            ],
        )
        .await;
        let err = store.delete_object_at("docs/ws/doc.json").await.unwrap_err();
        assert_eq!(
            err,
            "R2 DELETE docs/ws/doc.json -> 503 Service Unavailable (InternalError: We encountered an internal error.)"
        );
    }

    #[tokio::test]
    async fn a_failed_listing_names_r2_s_error_code() {
        let denied = "<Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>";
        let store = store_answering(403, Answer::Body(denied.into())).await;
        assert_eq!(store.list_objects("p/").await.unwrap_err(), "R2 LIST p/ -> 403 Forbidden (AccessDenied: Access Denied)");
    }

    #[tokio::test]
    async fn a_failure_without_an_error_document_reads_as_before() {
        let html = store_answering(400, Answer::Body(b"<html>Bad Request</html>".to_vec())).await;
        assert_eq!(html.delete_object_at("k").await.unwrap_err(), "R2 DELETE k -> 400 Bad Request");
        let empty = store_answering(403, Answer::Body(Vec::new())).await;
        assert_eq!(empty.list_objects("p/").await.unwrap_err(), "R2 LIST p/ -> 403 Forbidden");
        // A HEAD's answer has no body.
        let head = store_answering(403, Answer::Body(OPERATION_ABORTED.into())).await;
        let hash = "a".repeat(64);
        let err = head.head_object_typed(&WorkspaceId::single_tenant(), &hash).await.unwrap_err();
        assert!(err.starts_with("R2 HEAD ") && err.ends_with(" -> 403 Forbidden"), "{err}");
    }

    #[tokio::test]
    async fn a_very_large_error_body_is_read_only_so_far() {
        let body = format!("<Error><Code>InvalidArgument</Code><Message>{}</Message></Error>", "x".repeat(1 << 20));
        let store = store_answering(400, Answer::Body(body.into())).await;
        let err = store.get_object_at("k").await.unwrap_err();
        // The message runs past what's read, so only the code is given.
        assert_eq!(err, "R2 GET k -> 400 Bad Request (InvalidArgument)");
    }

    #[tokio::test]
    async fn an_error_body_that_stalls_does_not_hold_up_the_report() {
        let store = store_answering(400, Answer::Stalls(b"<Error><Code>SlowDown</Code><Message>Please".to_vec())).await;
        let started = std::time::Instant::now();
        let err = store.get_object_at("k").await.unwrap_err();
        assert_eq!(err, "R2 GET k -> 400 Bad Request (SlowDown)");
        assert!(started.elapsed() < Duration::from_millis(1500), "took {:?}", started.elapsed());
    }

    #[tokio::test]
    async fn a_quick_read_names_the_status_however_long_r2_s_error_takes() {
        let store = store_answering(403, Answer::Stalls(b"<Error><Code>AccessDenied</Code><Mess".to_vec())).await;
        // The quick read's own budget, and one shorter than any wait on an
        // error document.
        for within in [crate::server::closure::QUICK_READ, ERROR_BODY_WAIT / 2] {
            let err = store.get_object_at_once("closures/ws.json", within).await.unwrap_err();
            assert_eq!(err, "R2 GET closures/ws.json -> 403 Forbidden (AccessDenied)", "within {within:?}");
        }
    }
}
