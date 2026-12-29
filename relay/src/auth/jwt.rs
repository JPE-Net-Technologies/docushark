//! RS256 JWT validation against an OIDC issuer (JP-77).
//!
//! The relay no longer mints tokens — it strictly validates inbound
//! ones against a JWKS-published key, the configured `iss`/`aud`, and
//! the in-memory revocation set. The legacy HS256 + bcrypt path was
//! removed alongside the `/api/auth/*` routes.

use std::time::{SystemTime, UNIX_EPOCH};

use jsonwebtoken::{decode, decode_header, Algorithm, Validation};
use serde::{Deserialize, Serialize};

use super::{AuthError, JwksCache, RevocationSet};

/// Skew tolerance from `relay/docs/api/token-format.md` §"Validation
/// order".
pub(crate) const CLOCK_SKEW_SECONDS: u64 = 60;

/// AU-5b (JP-300): hard ceiling on accepted token lifetime (`exp - iat`), as
/// insurance against an issuer misconfigured to mint absurdly long-lived
/// bearers (a long-lived token in a plaintext MCP config is the system's most
/// likely theft vector). 90 days.
pub(crate) const MAX_TOKEN_LIFETIME_SECONDS: u64 = 90 * 24 * 60 * 60;

/// Whether a token's declared lifetime is within [`MAX_TOKEN_LIFETIME_SECONDS`].
/// Pure so it can be unit-tested without minting a signed token. A token whose
/// `exp` precedes `iat` is left to the normal expiry check (lifetime 0 here).
fn lifetime_within_ceiling(iat: u64, exp: u64) -> bool {
    exp.saturating_sub(iat) <= MAX_TOKEN_LIFETIME_SECONDS
}

/// `wsp[].role` values the relay enforces on document operations.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WorkspaceRole {
    Owner,
    Member,
    Viewer,
}

impl WorkspaceRole {
    /// The one canonical spelling of a role on the wire.
    ///
    /// Three spellings used to coexist: REST stringified `Member` as `"user"`,
    /// the WebSocket handler debug-formatted it as `"member"`, and the
    /// permissions layer matched a legacy `"admin"` that nothing produced. The
    /// editor keyed off `"admin"` as a result and every one of its checks was
    /// dead. This is the value clients see in `AuthResponse.role`.
    pub fn as_str(&self) -> &'static str {
        match self {
            WorkspaceRole::Owner => "owner",
            WorkspaceRole::Member => "member",
            WorkspaceRole::Viewer => "viewer",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkspaceClaim {
    pub id: String,
    pub role: WorkspaceRole,
    pub region: String,
    /// Per-workspace storage byte quota (single-meter free-tier model).
    /// Minted by the control plane from the workspace's tier. Absent on
    /// self-host / legacy tokens — the relay then falls back to
    /// `[tenancy.limits]`. The relay enforces the raw number; it never
    /// resolves tiers.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quota_bytes: Option<u64>,
    /// Per-workspace hard cap on the people editing at once, each counted once
    /// by `sub` (viewers are uncapped). Same minting/fallback story as
    /// `quota_bytes`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub editor_limit: Option<u32>,
    /// Per-workspace cap on live connections, editors and viewers together: a
    /// guard on what one workspace can cost a server, where each connection is
    /// a task, a send queue and a share of every broadcast. Same fallback story
    /// as `quota_bytes`; never enforced below `editor_limit`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connection_limit: Option<u32>,
    /// Per-document serialized-JSON size ceiling for REST/MCP document writes
    /// (JP-443). Same minting/fallback story as `quota_bytes`; absent →
    /// `[tenancy.limits].max_doc_bytes`. An abuse guard on a single document's
    /// footprint, independent of the storage quota.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_doc_bytes: Option<u64>,
}

/// Claim shape published in `relay/docs/api/token-format.md`. Optional
/// fields (`email`, `name`, `org_id`) are accepted but unused.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OidcClaims {
    pub iss: String,
    pub sub: String,
    /// `aud` may arrive as a single string or an array. `jsonwebtoken`
    /// normalises this for the validator; we deserialize it lazily as a
    /// JSON value and pluck the matching audience at validation time.
    pub aud: serde_json::Value,
    pub iat: u64,
    pub exp: u64,
    pub jti: String,
    #[serde(default)]
    pub wsp: Vec<WorkspaceClaim>,
}

impl OidcClaims {
    /// Single-string view of the audience claim (helper for callers
    /// that don't care about the array form).
    pub fn audience_str(&self) -> Option<&str> {
        match &self.aud {
            serde_json::Value::String(s) => Some(s.as_str()),
            serde_json::Value::Array(items) => items.iter().find_map(|v| v.as_str()),
            _ => None,
        }
    }
}

/// Config snapshot consumed by [`validate_token`]. Built from
/// `RelayConfig::auth` at startup; held on `ServerState`.
#[derive(Clone, Debug)]
pub struct OidcValidationConfig {
    pub issuer: String,
    pub audience: String,
    /// AU-2 (JP-300): an additional accepted audience — this pod's RFC 8707
    /// resource URI (`{origin}/mcp`). When set, a token is valid if its `aud`
    /// matches EITHER `audience` or `resource`, so the control plane can
    /// resource-bind tokens per pod (it mints `aud = [resource, audience]`)
    /// without breaking legacy `audience`-only tokens during rollout. `None`
    /// accepts only `audience`.
    pub resource: Option<String>,
}

/// The set of `aud` values this relay accepts: always `audience`, plus the
/// per-pod `resource` URI when configured. A token is accepted if its `aud`
/// intersects this set (jsonwebtoken's multi-audience semantics).
fn accepted_audiences(config: &OidcValidationConfig) -> Vec<&str> {
    let mut accepted = vec![config.audience.as_str()];
    if let Some(resource) = config.resource.as_deref() {
        accepted.push(resource);
    }
    accepted
}

/// Validate `token` end-to-end:
///   1. Parse header, enforce `alg = RS256`.
///   2. Resolve `kid` against the JWKS cache (one debounced refresh on
///      a miss).
///   3. Verify signature + standard `iss`/`aud`/`exp`/`iat` claims with
///      a 60-second skew tolerance.
///   4. Reject if `jti` is in the revocation set.
///
/// Workspace/region matching is handled by the protocol layer (see
/// `server::protocol::WorkspaceId::from_oidc_array`).
pub async fn validate_token(
    token: &str,
    config: &OidcValidationConfig,
    jwks: &JwksCache,
    revocations: &RevocationSet,
) -> Result<OidcClaims, AuthError> {
    let header = decode_header(token).map_err(|e| AuthError::MalformedToken(e.to_string()))?;
    if header.alg != Algorithm::RS256 {
        return Err(AuthError::UnsupportedAlgorithm);
    }
    let kid = header.kid.ok_or(AuthError::MissingKid)?;

    let key = match jwks.get(&kid).await? {
        Some(k) => k,
        None => {
            jwks.refresh_on_miss().await;
            match jwks.get(&kid).await? {
                Some(k) => k,
                None => return Err(AuthError::UnknownKid(kid)),
            }
        }
    };

    let mut validation = Validation::new(Algorithm::RS256);
    validation.set_issuer(&[config.issuer.as_str()]);
    validation.set_audience(&accepted_audiences(config));
    validation.leeway = CLOCK_SKEW_SECONDS;
    validation.validate_exp = true;
    validation.validate_nbf = false;
    validation.required_spec_claims = ["iss", "aud", "exp", "sub"]
        .iter()
        .map(|s| s.to_string())
        .collect();

    let data = decode::<OidcClaims>(token, &key, &validation).map_err(|e| {
        use jsonwebtoken::errors::ErrorKind as K;
        match e.kind() {
            K::InvalidSignature => AuthError::InvalidSignature,
            K::ExpiredSignature => AuthError::Expired,
            K::ImmatureSignature => AuthError::NotYetValid,
            K::InvalidIssuer => AuthError::IssuerMismatch,
            K::InvalidAudience => AuthError::AudienceMismatch,
            K::InvalidAlgorithm | K::InvalidAlgorithmName => AuthError::UnsupportedAlgorithm,
            _ => AuthError::MalformedToken(e.to_string()),
        }
    })?;

    // Belt-and-braces iat-skew check (jsonwebtoken doesn't validate
    // `iat` by default, but the spec says reject tokens issued absurdly
    // far in the future).
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    if data.claims.iat > now + CLOCK_SKEW_SECONDS {
        return Err(AuthError::NotYetValid);
    }

    // AU-5b: reject tokens whose declared lifetime exceeds the ceiling, even if
    // their `exp` is still in the future — insurance against issuer misconfig.
    if !lifetime_within_ceiling(data.claims.iat, data.claims.exp) {
        return Err(AuthError::ExcessiveLifetime);
    }

    if revocations.is_revoked(&data.claims.jti) {
        return Err(AuthError::Revoked);
    }

    Ok(data.claims)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::auth::{JwksCache, RevocationSet};
    use jsonwebtoken::{encode, EncodingKey, Header};
    use serde_json::json;

    fn cfg() -> OidcValidationConfig {
        OidcValidationConfig {
            issuer: "https://issuer.test".to_string(),
            audience: "docushark-relay".to_string(),
            resource: None,
        }
    }

    #[test]
    fn accepted_audiences_adds_resource_when_configured() {
        // No resource → only the legacy audience is accepted.
        let mut c = cfg();
        assert_eq!(accepted_audiences(&c), vec!["docushark-relay"]);

        // With a resource → both the legacy audience and the per-pod resource
        // are accepted (AU-2 non-breaking rollout).
        c.resource = Some("https://pod-a.example/mcp".to_string());
        assert_eq!(
            accepted_audiences(&c),
            vec!["docushark-relay", "https://pod-a.example/mcp"],
        );
    }

    fn empty_jwks() -> JwksCache {
        JwksCache::new("test://unused".to_string())
    }

    #[test]
    fn workspace_claim_limit_fields_round_trip() {
        // JP-81: the optional limits parse when present.
        let with: WorkspaceClaim = serde_json::from_value(json!({
            "id": "ws_1", "role": "owner", "region": "yyz",
            "quota_bytes": 262144000u64, "editor_limit": 2, "connection_limit": 60
        }))
        .unwrap();
        assert_eq!(with.quota_bytes, Some(262_144_000));
        assert_eq!(with.editor_limit, Some(2));
        assert_eq!(with.connection_limit, Some(60));

        // Absent fields default to None (legacy / self-host tokens parse).
        let without: WorkspaceClaim = serde_json::from_value(json!({
            "id": "ws_1", "role": "member", "region": "yyz"
        }))
        .unwrap();
        assert_eq!(without.quota_bytes, None);
        assert_eq!(without.editor_limit, None);
        assert_eq!(without.connection_limit, None);

        // None is omitted on the wire (skip_serializing_if).
        let serialized = serde_json::to_value(&without).unwrap();
        assert!(serialized.get("quota_bytes").is_none());
        assert!(serialized.get("editor_limit").is_none());
        assert!(serialized.get("connection_limit").is_none());
    }

    #[test]
    fn lifetime_ceiling_accepts_within_and_rejects_over() {
        let day = 24 * 60 * 60;
        // Exactly at the ceiling and a typical 30-day token are accepted.
        assert!(lifetime_within_ceiling(1000, 1000 + MAX_TOKEN_LIFETIME_SECONDS));
        assert!(lifetime_within_ceiling(1000, 1000 + 30 * day));
        // One day past the ceiling is rejected.
        assert!(!lifetime_within_ceiling(1000, 1000 + MAX_TOKEN_LIFETIME_SECONDS + day));
        // exp < iat → lifetime saturates to 0; the normal expiry check handles it.
        assert!(lifetime_within_ceiling(2000, 1000));
    }

    #[tokio::test]
    async fn rejects_hs256_before_key_lookup() {
        // An HS256 token must be rejected on the algorithm check, never
        // reaching the (empty) JWKS cache.
        let claims = json!({
            "iss": "https://issuer.test",
            "sub": "u1",
            "aud": "docushark-relay",
            "iat": 0u64,
            "exp": 9_999_999_999u64,
            "jti": "tok_x",
            "wsp": [],
        });
        let token = encode(
            &Header::new(Algorithm::HS256),
            &claims,
            &EncodingKey::from_secret(b"shared-secret").expect("hmac key"),
        )
        .unwrap();

        let err = validate_token(&token, &cfg(), &empty_jwks(), &RevocationSet::new())
            .await
            .unwrap_err();
        assert!(matches!(err, AuthError::UnsupportedAlgorithm));
    }

    #[tokio::test]
    async fn rejects_malformed_token() {
        let err = validate_token("not-a-jwt", &cfg(), &empty_jwks(), &RevocationSet::new())
            .await
            .unwrap_err();
        assert!(matches!(err, AuthError::MalformedToken(_)));
    }

    #[tokio::test]
    async fn rejects_unknown_kid_when_cache_empty() {
        // Hand-craft an RS256-headed token with a bogus signature. The
        // empty cache has no `last_success`, so the kid lookup returns
        // JwksUnavailable before signature verification is ever reached.
        fn b64(bytes: &[u8]) -> String {
            // RFC 4648 §5 base64url, no padding.
            const A: &[u8] =
                b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
            let mut out = String::new();
            for chunk in bytes.chunks(3) {
                let b = [
                    chunk[0],
                    *chunk.get(1).unwrap_or(&0),
                    *chunk.get(2).unwrap_or(&0),
                ];
                let n = ((b[0] as u32) << 16) | ((b[1] as u32) << 8) | (b[2] as u32);
                out.push(A[((n >> 18) & 63) as usize] as char);
                out.push(A[((n >> 12) & 63) as usize] as char);
                if chunk.len() > 1 {
                    out.push(A[((n >> 6) & 63) as usize] as char);
                }
                if chunk.len() > 2 {
                    out.push(A[(n & 63) as usize] as char);
                }
            }
            out
        }
        let header = json!({"alg": "RS256", "typ": "JWT", "kid": "unknown-kid"});
        let claims = json!({
            "iss": "https://issuer.test", "sub": "u1", "aud": "docushark-relay",
            "iat": 0u64, "exp": 9_999_999_999u64, "jti": "tok_x", "wsp": [],
        });
        let token = format!(
            "{}.{}.{}",
            b64(serde_json::to_string(&header).unwrap().as_bytes()),
            b64(serde_json::to_string(&claims).unwrap().as_bytes()),
            b64(b"not-a-real-signature"),
        );
        let err = validate_token(&token, &cfg(), &empty_jwks(), &RevocationSet::new())
            .await
            .unwrap_err();
        assert!(matches!(err, AuthError::JwksUnavailable), "got {err:?}");
    }
}
