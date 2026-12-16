---
title: Token Revocation
description: How the relay revokes tokens — push and polling transports, propagation windows, and failure modes.
---

# Token Revocation

The relay supports two revocation transports:

1. **Push (preferred).** The operator's control plane POSTs to the relay's `/api/v1/internal/revoke` endpoint when a token is revoked. Propagation is typically sub-second.
2. **Polling fallback.** The relay periodically polls a configured `revocation_polling_url` for revocations since the last poll. Covers cases where the push transport fails.

Both transports may be enabled at once. The relay deduplicates revocations by `jti`.

## Why a window

Revocation cannot be instantaneous in a distributed system. The relay accepts a propagation window between "control plane marks token revoked" and "every relay rejects requests bearing it." For the push transport, the happy-path window is the round-trip + retry budget — about 1 second under normal conditions. For the polling fallback, the window is the polling interval (default 60s).

A 60s window is well within industry norms for token revocation (Stripe API keys, GitHub PATs are minute-scale). The threat model worth worrying about — an active attacker acting on a stolen token *immediately* — is better defended by:

- Anomaly detection at the issuer (new IP, new device → step-up).
- Short token lifetimes (limit damage even if revocation fails).
- DPoP token-binding (out of scope for v1).

Operators with stricter requirements should shorten the polling interval.

## Push transport

### Endpoint

`POST /api/v1/internal/revoke`

### Authentication

`Authorization: Bearer <revocation_push_bearer>` — the shared secret configured in `relay.toml` `[auth]`. Constant-time comparison.

### Request body

```json
{
  "revocations": [
    { "jti": "tok_01H...", "revoked_at": "2026-05-21T15:00:00Z" },
    { "jti": "tok_02H...", "revoked_at": "2026-05-21T15:00:01Z" }
  ]
}
```

The relay applies each revocation at once, and answers `204 No Content` once the set is saved to its volume (see [Revocation set semantics](#revocation-set-semantics)).

### Failure behaviour

- `401` — bad bearer. The control plane should rotate and retry.
- `500` with `revocations applied but not saved; retry` — the revocations are in effect, but the relay couldn't save them to its volume, so a restart would lose them. Retry: a revocation applied twice changes nothing, and the retry saves the set again.
- `5xx` — relay-side problem. The control plane should retry with backoff. The polling fallback covers persistent failures.

### Outbound confirmation

::: warning Not yet implemented
The `revocation.applied` webhook below is part of the [Webhooks](./webhooks)
forward spec — the relay does **not** emit it today. Confirm propagation via the
push endpoint's own `2xx`/polling for now.
:::

After successful application, the relay is specified to emit a `revocation.applied` webhook (see [Webhooks](./webhooks)) so the control plane can confirm propagation per-relay.

## Polling fallback

### Configuration

```toml
[auth]
revocation_polling_url = "https://control-plane.example.com/api/v1/revocations"
revocation_polling_bearer = "<shared secret>"
revocation_polling_interval_seconds = 60
```

### Protocol

Every `revocation_polling_interval_seconds`, the relay GETs:

```
GET https://control-plane.example.com/api/v1/revocations?since=<iso-8601>
```

Expected response:

```json
{
  "revocations": [
    { "jti": "tok_01H...", "revoked_at": "2026-05-21T15:00:00Z" },
    { "jti": "tok_02H...", "revoked_at": "2026-05-21T15:00:01Z" }
  ],
  "next_since": "2026-05-21T15:00:01Z"
}
```

The relay applies each revocation and advances `since` to `next_since`. On error, `since` is not advanced; the relay retries on the next interval.

The relay keeps `since` with its revocations on its volume. When it starts, it polls from there, or from a day back if that's further back, but never further back than revocations are kept (90 days). So a relay that was down for three days catches up on all three. Without a `since` it can trust (a first start, a missing or damaged file, or a file in a later version of its format), it polls from 90 days back, so it learns every revocation of a token that may still be valid. What a poll brings is in effect at once, and written to the volume right after, in the background: a slow volume never holds up polling.

The control plane is expected to serve revocations in stable timestamp order and to honour `since` as an exclusive lower bound. It may serve them a page at a time. While a page brings revocations and moves `next_since` on, the relay asks again from it at once, up to 100 pages a poll; then it waits for the next interval. A page must end on a whole timestamp, never between revocations that share one `revoked_at`: the next request asks only for those after it, so the rest of them would never be served.

## Revocation set semantics

- **JTI-keyed.** Revocations identify tokens by `jti` claim, not by `sub`. Revoking all of a user's tokens means listing every active JTI.
- **Kept across restarts.** The relay keeps its revocations on its volume, in `revocations.json` in its data directory (`[storage] path` or `RELAY_DATA_DIR`; `/data` in the container image), and reads them before it accepts connections. A change is written to the file whole or not at all. A pushed revocation is written before the push is answered; a polled one soon after it's applied, and if the write fails, again after the next poll. After a restart there is nothing to do. Push revocations again only if the volume itself is lost, such as on a new machine. The file says which version of its format it is (`"version": 1`); a file without one is version 1. Any new field that holds revocations raises the version, as does a change to what a field means. A relay that finds a file in a later version reads the fields it knows, keeps a copy as `revocations.json.v<N>` before it rewrites the file, and polls from 90 days back, as revocations it can't read may lie behind the file's `since`.
- **Forgotten after 90 days.** An entry is dropped 90 days (plus two minutes, twice the clock-skew allowance) after its `revoked_at`, or after the relay received it if that's later. The relay refuses any token whose lifetime (`exp` − `iat`) exceeds 90 days, and a token is revoked after it's issued, so by then every token the entry could refuse has expired. This is judged by the relay's own clock: a clock that jumps 90 days or more ahead forgets the whole set at the next write.
- **Bounded memory.** The relay caps the in-memory revocation set at 1M entries. Beyond this it evicts the entries due to be forgotten soonest (by the later of `revoked_at` and when the relay received them) — choose token TTLs and revocation patterns accordingly.

## Revocation failure modes

By default the relay **does not enforce revocation** — if both push and polling transports are unconfigured, the revocation set is empty, so every otherwise-valid token is accepted (there is nothing to check against). This is fail-open on revocation. To make revocation enforceable, configure at least one transport.

If `revocations.json` can't be read or parsed when the relay starts, the relay starts anyway, without those revocations, as on a new volume: refusing to start would take every document on the relay offline. It renames the file to `revocations.json.unreadable-<ms>` (the time, in Unix milliseconds), logs an error, and polls from as far back as revocations are kept (90 days), so every revocation a polling feed still serves comes back. With push alone, push them again: the file's `revocations` array has the push body's shape.

If the volume can't be written, polled revocations still take effect, and pushes are answered `500`. The poller logs its first failed save as an error and later ones as warnings, until a save succeeds, which it logs once.

If you configure both transports and both fail simultaneously, the relay continues serving with the last-known revocation set. This is intentional — a control-plane outage should not knock all relays offline. If your threat model requires fail-closed-on-staleness, decommission stale relays externally. The relay has no revocation-staleness metric; `/metrics` reports `relay_revocation_set_size`. Watch the log for `revocation poll:` warnings.
