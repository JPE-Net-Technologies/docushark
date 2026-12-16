//! A relay's revocations at start-up, and the polling transport for them (see
//! `relay/docs/api/revocation.md`).

use std::path::Path;
use std::time::Duration;

use super::{RevocationBatch, RevocationSet};
use crate::config::AuthConfig;

/// A relay's revocations as it starts: the set kept in `data_dir`, read now,
/// before the relay accepts connections, and, if `auth` names a polling feed,
/// polled from where that set's cursor says, by the task returned.
pub fn start_revocations(
    data_dir: &Path,
    auth: &AuthConfig,
) -> (RevocationSet, Option<tokio::task::JoinHandle<()>>) {
    let revocations = RevocationSet::load(data_dir);
    let poller = match (&auth.revocation_polling_url, &auth.revocation_polling_bearer) {
        (Some(url), Some(bearer)) => Some(tokio::spawn(poll_revocations(
            url.clone(),
            bearer.clone(),
            auth.revocation_polling_interval(),
            revocations.clone(),
        ))),
        _ => None,
    };
    (revocations, poller)
}

/// Polling fallback for the revocation transport. Loops at the configured
/// cadence, fetches new revocations since the last successful poll, applies
/// them to the set, in effect at once, and has the set saved with the feed's
/// cursor (`next_since`). Saving takes its own course: a slow or stuck volume
/// holds up the file, never the polling. It starts from
/// [`RevocationSet::poll_start`]: where the last run stopped, or a day back if
/// that's further. On any error, `since` is *not* advanced; the next loop
/// iteration retries.
pub async fn poll_revocations(url: String, bearer: String, interval: Duration, revocations: RevocationSet) {
    // A save asked for while one is under way follows it: one, for however
    // many polls asked meanwhile.
    let save_asked = tokio::sync::Notify::new();
    let saving = async {
        loop {
            save_asked.notified().await;
            if let Err(e) = revocations.save().await {
                log::error!("revocation poll: the revocations couldn't be saved: {}", e);
            }
        }
    };
    let polling = async {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(10))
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
                    // After every poll, changes or not, so a failed write is
                    // tried again.
                    save_asked.notify_one();
                }
                Err(e) => log::warn!("revocation poll: decode {}", e),
            }
        }
    };
    tokio::join!(polling, saving);
}
