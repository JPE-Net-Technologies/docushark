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

/// The most pages one poll fetches back to back. A page that brings
/// revocations and moves the cursor on may have more behind it, so the poller
/// asks again at once, until a page brings none, the cursor stays put, or it
/// has fetched this many: a long catch-up (90 days, on a first start) isn't
/// held to a page an interval, with the newest revocations last.
pub const PAGES_PER_POLL: usize = 100;

/// Polling fallback for the revocation transport. Loops at the configured
/// cadence, fetches new revocations since the last successful poll (as many
/// pages as there are, up to [`PAGES_PER_POLL`]), applies them to the set, in
/// effect at once, and has the set saved with the feed's cursor
/// (`next_since`). Saving takes its own course: a slow or stuck volume holds
/// up the file, never the polling. It starts from
/// [`RevocationSet::poll_start`]: where the last run stopped, or a day back if
/// that's further, or with no cursor to trust, as far back as entries are
/// kept. On any error, `since` is *not* advanced; the next loop iteration
/// retries.
pub async fn poll_revocations(url: String, bearer: String, interval: Duration, revocations: RevocationSet) {
    // A save asked for while one is under way follows it: one, for however
    // many pages asked meanwhile.
    let save_asked = tokio::sync::Notify::new();
    let saving = async {
        let mut reports = SaveReports::default();
        loop {
            save_asked.notified().await;
            let saved = revocations.save().await;
            match (reports.record(saved.is_ok()), saved) {
                (SaveReport::Failed, Err(e)) => log::error!(
                    "revocation poll: the revocations couldn't be saved: {}; further failures are warnings \
                     until a save succeeds",
                    e
                ),
                (SaveReport::StillFailing, Err(e)) => {
                    log::warn!("revocation poll: the revocations still couldn't be saved: {}", e)
                }
                (SaveReport::Recovered, _) => log::info!("revocation poll: the revocations are saved again"),
                _ => {}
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
            for _ in 0..PAGES_PER_POLL {
                let Some(batch) = fetch_page(&client, &url, &bearer, since).await else {
                    break;
                };
                let brought = !batch.revocations.is_empty();
                if brought {
                    log::info!("revocation poll: applied {} entries", batch.revocations.len());
                    revocations.revoke_many(&batch.revocations);
                }
                let before = since;
                if let Some(next) = batch.next_since {
                    since = next;
                    revocations.set_poll_since(next);
                }
                // After every page, changes or not, so a failed write is
                // tried again.
                save_asked.notify_one();
                if !brought || since <= before {
                    break;
                }
            }
        }
    };
    tokio::join!(polling, saving);
}

/// One page of the feed from `since`, or `None`, logged, if it couldn't be
/// had.
async fn fetch_page(
    client: &reqwest::Client,
    url: &str,
    bearer: &str,
    since: chrono::DateTime<chrono::Utc>,
) -> Option<RevocationBatch> {
    let response = client
        .get(url)
        .bearer_auth(bearer)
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
            return None;
        }
        Err(e) => {
            log::warn!("revocation poll: {}", e);
            return None;
        }
    };
    body.map_err(|e| log::warn!("revocation poll: decode {}", e)).ok()
}

/// How loudly the poller reports its saves. A volume that can't be written
/// would fail a save every poll: the first failure is an error, later ones
/// warnings until a save succeeds, and that recovery is reported once.
#[derive(Default)]
struct SaveReports {
    failing: bool,
}

#[derive(Debug, PartialEq, Eq)]
enum SaveReport {
    Saved,
    Failed,
    StillFailing,
    Recovered,
}

impl SaveReports {
    fn record(&mut self, saved: bool) -> SaveReport {
        let report = match (saved, self.failing) {
            (true, false) => SaveReport::Saved,
            (true, true) => SaveReport::Recovered,
            (false, false) => SaveReport::Failed,
            (false, true) => SaveReport::StillFailing,
        };
        self.failing = !saved;
        report
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_volume_that_fails_is_an_error_once_then_warnings_until_a_save_succeeds() {
        let mut reports = SaveReports::default();
        assert_eq!(reports.record(true), SaveReport::Saved);
        assert_eq!(reports.record(false), SaveReport::Failed);
        assert_eq!(reports.record(false), SaveReport::StillFailing);
        assert_eq!(reports.record(false), SaveReport::StillFailing);
        assert_eq!(reports.record(true), SaveReport::Recovered);
        assert_eq!(reports.record(true), SaveReport::Saved);
        assert_eq!(reports.record(false), SaveReport::Failed, "a new failure after the recovery");
    }
}
