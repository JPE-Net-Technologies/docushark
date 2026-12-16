//! The polling transport for revocations (see `relay/docs/api/revocation.md`).

use super::{RevocationBatch, RevocationSet};

/// Polling fallback for the revocation transport. Loops at the configured
/// cadence, fetches new revocations since the last successful poll, applies
/// them to the set, and saves the set with the feed's cursor (`next_since`).
/// It starts from [`RevocationSet::poll_start`]: where the last run stopped,
/// or a day back if that's further. On any error, `since` is *not* advanced;
/// the next loop iteration retries.
pub async fn poll_revocations(
    url: String,
    bearer: String,
    interval: std::time::Duration,
    revocations: RevocationSet,
) {
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(10))
        .build()
        .expect("reqwest client");
    let mut since = revocations.poll_start(chrono::Utc::now());
    let mut ticker = tokio::time::interval(interval);
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        ticker.tick().await;
        let response = client
            .get(&url)
            .bearer_auth(&bearer)
            // Emit the JS-interoperable RFC3339 subset: `Z` suffix + millisecond
            // precision. Plain `to_rfc3339()` uses a numeric `+00:00` offset,
            // which some runtimes' `Date.parse` (e.g. workerd) reject, 400ing
            // the poll. `next_since` echoed back from the control plane is
            // re-normalised here too, so a populated batch can't re-break it.
            .query(&[("since", since.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))])
            .send()
            .await;
        let body = match response {
            Ok(r) if r.status().is_success() => r.json::<RevocationBatch>().await,
            Ok(r) => {
                log::warn!("revocation poll: HTTP {}", r.status());
                continue;
            }
            Err(e) => {
                log::warn!("revocation poll: {}", e);
                continue;
            }
        };
        match body {
            Ok(batch) => {
                if !batch.revocations.is_empty() {
                    log::info!("revocation poll: applied {} entries", batch.revocations.len());
                    revocations.revoke_many(&batch.revocations);
                }
                if let Some(next) = batch.next_since {
                    since = next;
                    revocations.set_poll_since(next);
                }
                if let Err(e) = revocations.save().await {
                    log::error!("revocation poll: the revocations couldn't be saved: {}", e);
                }
            }
            Err(e) => log::warn!("revocation poll: decode {}", e),
        }
    }
}
