//! The revoked token ids (`jti`) the relay refuses (JP-77).
//!
//! Revocations arrive by push (`POST /api/v1/internal/revoke`) or from the
//! polling feed (`revocation_polling_url`), both documented in
//! `relay/docs/api/revocation.md`. Every token the relay accepts is checked
//! against this set, in memory.
//!
//! A relay with a data directory also keeps the set there, in [`FILE_NAME`],
//! so a revocation holds after a restart. `relay serve` reads the file
//! ([`super::start_revocations`]) before it accepts connections. The file is
//! written after each change ([`RevocationSet::save`]), whole or not at all: a
//! temporary file, synced, renamed over the old one, then the folder synced.
//! A crash mid-write leaves the file as it was. The polling feed's cursor is
//! kept with the set, so polling after a restart picks up where it stopped
//! ([`RevocationSet::poll_start`]). The file says which version of its format
//! it is ([`FILE_VERSION`]).
//!
//! A file that can't be read or doesn't parse doesn't stop the relay: it
//! starts without those revocations, keeps the file under another name, logs
//! an error, and polls from as far back as an entry is kept, so every
//! revocation the feed still serves comes back.
//!
//! An entry is forgotten [`KEEP_FOR_SECONDS`] after the later of its
//! `revoked_at` and the time this relay received it: the longest token
//! lifetime the relay accepts (90 days), plus its clock-skew allowance twice.
//! A token is revoked after it's issued, so by then every token the entry
//! could refuse has expired. Counting from when it was received as well means
//! a `revoked_at` in the past (a slow clock where it was revoked, a mistyped
//! push) never has the relay forget a revocation sooner than that after it
//! learned of it. Entries are forgotten when the set is loaded and at each
//! write, by this relay's clock: a clock that jumps forward by that long
//! forgets the whole set at the next write.
//!
//! The set holds at most 1M entries; past that, the entries due to be
//! forgotten soonest are dropped.

use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};

use chrono::{DateTime, TimeDelta, Utc};
use dashmap::mapref::entry::Entry as Slot;
use dashmap::DashMap;
use serde::{Deserialize, Serialize};

use super::jwt::{CLOCK_SKEW_SECONDS, MAX_TOKEN_LIFETIME_SECONDS};

const MAX_ENTRIES: usize = 1_000_000;

/// The file the set is kept in, in the relay's data directory.
pub const FILE_NAME: &str = "revocations.json";

/// How long an entry is kept: the longest token lifetime the relay accepts,
/// plus its clock-skew allowance twice, once for the leeway on `exp` and once
/// for a difference between this relay's clock and the issuer's.
pub const KEEP_FOR_SECONDS: u64 = MAX_TOKEN_LIFETIME_SECONDS + 2 * CLOCK_SKEW_SECONDS;

const KEEP_FOR: TimeDelta = TimeDelta::seconds(KEEP_FOR_SECONDS as i64);

/// How far back polling starts when the relay starts, at least: a day, as it
/// always has, which also covers a feed whose cursor wasn't kept.
const POLL_LOOKBACK: TimeDelta = TimeDelta::days(1);

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Revocation {
    pub jti: String,
    pub revoked_at: DateTime<Utc>,
}

/// What the set holds of one revoked `jti`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Entry {
    revoked_at: DateTime<Utc>,
    /// When this relay first received the revocation.
    received_at: DateTime<Utc>,
}

impl Entry {
    /// When the entry is kept from: the later of its `revoked_at` and when it
    /// was received.
    fn kept_from(&self) -> DateTime<Utc> {
        self.revoked_at.max(self.received_at)
    }

    /// Whether every token the entry could refuse has expired at `now`.
    fn forgotten_at(&self, now: DateTime<Utc>) -> bool {
        self.kept_from() < now - KEEP_FOR
    }
}

#[derive(Clone, Default)]
pub struct RevocationSet {
    inner: Arc<Inner>,
}

#[derive(Default)]
struct Inner {
    entries: DashMap<String, Entry>,
    /// The polling feed's cursor: the last `next_since` it returned.
    poll_since: Mutex<Option<DateTime<Utc>>>,
    /// Set by each change; a write takes it up. Only ever swapped, never
    /// stored, so the write that takes it up sees every change made before.
    changed: AtomicBool,
    /// Where the set is kept: `None` keeps it in memory only.
    file: Option<KeptIn>,
    /// A test's chance to act inside a write, once its list is made.
    #[cfg(test)]
    after_listing: Mutex<Option<Box<dyn FnOnce() + Send>>>,
}

struct KeptIn {
    path: PathBuf,
    /// One write at a time, held from the check for changes to the rename. A
    /// save waits for it without holding a thread.
    writing: Arc<tokio::sync::Mutex<()>>,
}

/// The version of the file's format this relay writes. A change that only
/// adds fields keeps it; one that changes what a field means raises it.
pub const FILE_VERSION: u32 = 1;

/// The file: its format's version, the set, and the polling feed's cursor.
/// Its `revocations` carry the push body's fields, so a kept file can be
/// pushed again as it is.
#[derive(Serialize, Deserialize)]
struct Stored {
    /// A file from before files said is version 1.
    #[serde(default = "version_one")]
    version: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    poll_since: Option<DateTime<Utc>>,
    revocations: Vec<StoredEntry>,
}

fn version_one() -> u32 {
    1
}

#[derive(Serialize, Deserialize)]
struct StoredEntry {
    jti: String,
    revoked_at: DateTime<Utc>,
    received_at: DateTime<Utc>,
}

impl RevocationSet {
    /// A set kept in memory only.
    pub fn new() -> Self {
        Self::default()
    }

    /// The set kept in `dir`, read now from its file there. Never fails: with
    /// no file, or one that can't be read or parsed, the set starts empty (an
    /// unreadable file is kept as `revocations.json.unreadable-<ms>`, an error
    /// logged, and polling starts as far back as an entry is kept). Every
    /// change is written back to the file by [`Self::save`].
    pub fn load(dir: &Path) -> Self {
        Self::load_at(dir, Utc::now())
    }

    fn load_at(dir: &Path, now: DateTime<Utc>) -> Self {
        let path = dir.join(FILE_NAME);
        let set = Self {
            inner: Arc::new(Inner {
                file: Some(KeptIn { path: path.clone(), writing: Arc::default() }),
                ..Inner::default()
            }),
        };
        let stored = match std::fs::read(&path) {
            Ok(bytes) => match serde_json::from_slice::<Stored>(&bytes) {
                Ok(stored) => stored,
                Err(e) => return set.lost_its_file(&format!("don't parse ({e})"), now),
            },
            Err(e) if e.kind() == io::ErrorKind::NotFound => return set,
            Err(e) => return set.lost_its_file(&format!("can't be read ({e})"), now),
        };
        if stored.version > FILE_VERSION {
            log::warn!(
                "the revocations kept at {} are in a later version of the file's format ({}) than this \
                 relay's ({}): read for the fields this relay knows, and written in its own at the next change",
                path.display(),
                stored.version,
                FILE_VERSION,
            );
        }
        let listed = stored.revocations.len();
        for kept in stored.revocations {
            let entry = Entry { revoked_at: kept.revoked_at, received_at: kept.received_at };
            if !entry.forgotten_at(now) {
                set.inner.entries.insert(kept.jti, entry);
            }
        }
        *set.inner.poll_since.lock().unwrap_or_else(PoisonError::into_inner) = stored.poll_since;
        set.enforce_cap();
        let forgotten = listed - set.len();
        if forgotten > 0 {
            // So the next write leaves them out of the file too.
            set.inner.changed.swap(true, Ordering::SeqCst);
        }
        log::info!(
            "revocations: {} kept at {} ({} older than {} days forgotten)",
            set.len(),
            path.display(),
            forgotten,
            KEEP_FOR.num_days(),
        );
        set
    }

    /// After a file that can't be used is set aside, none of it is known: so
    /// polling starts as far back as an entry is kept, failing closed. That's
    /// written at once, so a restart before any change does the same.
    fn lost_its_file(self, problem: &str, now: DateTime<Utc>) -> Self {
        let Some(kept_in) = &self.inner.file else {
            return self;
        };
        set_aside(&kept_in.path, problem, now);
        *self.inner.poll_since.lock().unwrap_or_else(PoisonError::into_inner) = Some(now - KEEP_FOR);
        if let Err(e) = self.inner.write(kept_in, now) {
            log::error!("the revocations couldn't be written to {}: {}", kept_in.path.display(), e);
            self.inner.changed.swap(true, Ordering::SeqCst);
        }
        self
    }

    /// Apply a batch by `jti`, in effect at once; kept on the volume once
    /// [`Self::save`] has written it. A `jti` already in the set keeps the
    /// later `revoked_at` and the time it was first received, so applying a
    /// revocation again changes nothing.
    pub fn revoke_many(&self, items: &[Revocation]) {
        let now = Utc::now();
        let mut changed = false;
        for r in items {
            match self.inner.entries.entry(r.jti.clone()) {
                Slot::Occupied(mut held) => {
                    if r.revoked_at > held.get().revoked_at {
                        held.get_mut().revoked_at = r.revoked_at;
                        changed = true;
                    }
                }
                Slot::Vacant(free) => {
                    free.insert(Entry { revoked_at: r.revoked_at, received_at: now });
                    changed = true;
                }
            }
        }
        if changed {
            self.enforce_cap();
            self.inner.changed.swap(true, Ordering::SeqCst);
        }
    }

    pub fn is_revoked(&self, jti: &str) -> bool {
        self.inner.entries.contains_key(jti)
    }

    pub fn len(&self) -> usize {
        self.inner.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.inner.entries.is_empty()
    }

    /// Return all revocations newer than `since`, sorted ascending.
    /// Used by tests + the optional internal mirror endpoint.
    pub fn since(&self, since: DateTime<Utc>) -> Vec<Revocation> {
        let mut out: Vec<Revocation> = self
            .inner
            .entries
            .iter()
            .filter_map(|e| {
                let ts = e.value().revoked_at;
                if ts > since {
                    Some(Revocation { jti: e.key().clone(), revoked_at: ts })
                } else {
                    None
                }
            })
            .collect();
        out.sort_by_key(|r| r.revoked_at);
        out
    }

    /// The polling feed's cursor, as last recorded (or as kept on the volume).
    pub fn poll_since(&self) -> Option<DateTime<Utc>> {
        *self.inner.poll_since.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Record the polling feed's cursor (its `next_since`), to be kept with
    /// the set.
    pub fn set_poll_since(&self, at: DateTime<Utc>) {
        let mut held = self.inner.poll_since.lock().unwrap_or_else(PoisonError::into_inner);
        if *held != Some(at) {
            *held = Some(at);
            self.inner.changed.swap(true, Ordering::SeqCst);
        }
    }

    /// Where polling starts when the relay starts: the cursor kept on the
    /// volume, or a day back if that's further back, but never further back
    /// than an entry is kept. After a file that couldn't be used, that far
    /// back.
    pub fn poll_start(&self, now: DateTime<Utc>) -> DateTime<Utc> {
        let a_day_back = now - POLL_LOOKBACK;
        let start = self.poll_since().map_or(a_day_back, |kept| kept.min(a_day_back));
        start.max(now - KEEP_FOR)
    }

    /// Write the set to its file if it changed since the last write, and
    /// forget its expired entries. Returns once a write holding every change
    /// made before the call has ended. A set kept in memory only has nothing
    /// to write. After a failed write the next call tries again, changes or
    /// not.
    pub async fn save(&self) -> io::Result<()> {
        self.save_at(Utc::now()).await
    }

    async fn save_at(&self, now: DateTime<Utc>) -> io::Result<()> {
        let Some(kept_in) = &self.inner.file else {
            return Ok(());
        };
        // A save waits its turn without holding a thread. The write that has
        // it runs on the blocking pool (it syncs twice) and keeps the turn to
        // its end, even if its caller stops waiting, so writes land in the
        // order their lists were made.
        let turn = kept_in.writing.clone().lock_owned().await;
        let inner = self.inner.clone();
        tokio::task::spawn_blocking(move || {
            let _turn = turn;
            inner.write_if_changed(now)
        })
        .await
        .unwrap_or_else(|e| Err(io::Error::other(e)))
    }

    fn enforce_cap(&self) {
        self.keep_at_most(MAX_ENTRIES);
    }

    /// Drop the entries due to be forgotten soonest, until at most `max` are
    /// left.
    fn keep_at_most(&self, max: usize) {
        let overflow = self.inner.entries.len().saturating_sub(max);
        if overflow == 0 {
            return;
        }
        let mut by_age: Vec<(DateTime<Utc>, String)> = self
            .inner
            .entries
            .iter()
            .map(|e| (e.value().kept_from(), e.key().clone()))
            .collect();
        by_age.sort_unstable();
        for (_, jti) in by_age.into_iter().take(overflow) {
            self.inner.entries.remove(&jti);
        }
        log::warn!(
            "revocation set hit {} cap; evicted the {} entries due to be forgotten soonest",
            max,
            overflow
        );
    }
}

impl Inner {
    /// Write the file if the set changed since the last write; the caller has
    /// the turn. A failed write leaves the set marked changed, for the next
    /// save to try again.
    fn write_if_changed(&self, now: DateTime<Utc>) -> io::Result<()> {
        let Some(kept_in) = &self.file else {
            return Ok(());
        };
        if !self.changed.swap(false, Ordering::SeqCst) {
            return Ok(());
        }
        let written = self.write(kept_in, now);
        if written.is_err() {
            self.changed.swap(true, Ordering::SeqCst);
        }
        written
    }

    /// Forget the expired entries, then write the rest, with the poll cursor,
    /// whole or not at all.
    fn write(&self, kept_in: &KeptIn, now: DateTime<Utc>) -> io::Result<()> {
        // The cursor before the entries: the poller records the cursor after
        // the entries it came with, so the list below holds them all.
        let poll_since = *self.poll_since.lock().unwrap_or_else(PoisonError::into_inner);
        self.entries.retain(|_, entry| !entry.forgotten_at(now));
        let mut revocations: Vec<StoredEntry> = self
            .entries
            .iter()
            .map(|e| StoredEntry {
                jti: e.key().clone(),
                revoked_at: e.value().revoked_at,
                received_at: e.value().received_at,
            })
            .collect();
        #[cfg(test)]
        {
            // Taken out first, so the hook doesn't run under its own lock.
            let act = self.after_listing.lock().unwrap_or_else(PoisonError::into_inner).take();
            if let Some(act) = act {
                act();
            }
        }
        revocations.sort_by(|a, b| a.revoked_at.cmp(&b.revoked_at).then_with(|| a.jti.cmp(&b.jti)));
        let bytes = serde_json::to_vec(&Stored { version: FILE_VERSION, poll_since, revocations })?;
        crate::server::documents::write_atomic(&kept_in.path, &bytes)?;
        let dir = match kept_in.path.parent() {
            Some(dir) if !dir.as_os_str().is_empty() => dir,
            _ => Path::new("."),
        };
        std::fs::File::open(dir)?.sync_all()
    }
}

/// Keep a file that can't be used under another name, and say so.
fn set_aside(path: &Path, problem: &str, now: DateTime<Utc>) {
    let aside = path.with_file_name(format!("{FILE_NAME}.unreadable-{}", now.timestamp_millis()));
    match std::fs::rename(path, &aside) {
        Ok(()) => log::error!(
            "the revocations kept at {} {}: starting without them; the file is kept as {}",
            path.display(),
            problem,
            aside.display(),
        ),
        Err(e) => log::error!(
            "the revocations kept at {} {}: starting without them; the file couldn't be kept \
             aside ({}), so it's replaced",
            path.display(),
            problem,
            e,
        ),
    }
}

/// Body shape for the push endpoint + polling response.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RevocationBatch {
    pub revocations: Vec<Revocation>,
    /// Polling responses populate this with the highest `revoked_at`
    /// observed; push requests omit it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_since: Option<DateTime<Utc>>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn rev(jti: &str, at: &str) -> Revocation {
        Revocation {
            jti: jti.to_string(),
            revoked_at: DateTime::parse_from_rfc3339(at).unwrap().with_timezone(&Utc),
        }
    }

    fn revoked_at(jti: &str, at: DateTime<Utc>) -> Revocation {
        Revocation { jti: jti.to_string(), revoked_at: at }
    }

    fn days(n: i64) -> TimeDelta {
        TimeDelta::days(n)
    }

    /// Write a file as a relay would have kept it.
    fn keep(dir: &Path, file: serde_json::Value) {
        std::fs::write(dir.join(FILE_NAME), file.to_string()).unwrap();
    }

    fn stored(dir: &Path) -> serde_json::Value {
        serde_json::from_slice(&std::fs::read(dir.join(FILE_NAME)).unwrap()).unwrap()
    }

    #[cfg(unix)]
    fn inode(dir: &Path) -> u64 {
        use std::os::unix::fs::MetadataExt;
        std::fs::metadata(dir.join(FILE_NAME)).unwrap().ino()
    }

    fn files_in(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }

    /// The next write of a set, held once its list is made until told to go
    /// on (or ten seconds pass).
    struct PausedWrite {
        listed: tokio::sync::oneshot::Receiver<()>,
        go_on: std::sync::mpsc::Sender<()>,
    }

    impl PausedWrite {
        fn next_of(set: &RevocationSet) -> Self {
            let (has_listed, listed) = tokio::sync::oneshot::channel();
            let (go_on, until_told) = std::sync::mpsc::channel::<()>();
            *set.inner.after_listing.lock().unwrap() = Some(Box::new(move || {
                let _ = has_listed.send(());
                let _ = until_told.recv_timeout(std::time::Duration::from_secs(10));
            }));
            Self { listed, go_on }
        }

        /// Wait until the write has made its list, and is held.
        async fn listed(&mut self) {
            tokio::time::timeout(std::time::Duration::from_secs(10), &mut self.listed)
                .await
                .expect("the write made its list")
                .unwrap();
        }

        fn go_on(&self) {
            let _ = self.go_on.send(());
        }
    }

    fn saving(set: &RevocationSet) -> tokio::task::JoinHandle<io::Result<()>> {
        let set = set.clone();
        tokio::spawn(async move { set.save().await })
    }

    /// Wait, `within` at most, until `holds` is true.
    async fn wait_until(what: &str, within: std::time::Duration, holds: impl Fn() -> bool) {
        let until = tokio::time::Instant::now() + within;
        while tokio::time::Instant::now() < until {
            if holds() {
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        panic!("waited {within:?} for: {what}");
    }

    /// A revocation feed, as the control plane serves one: the entries newer
    /// than the `since` it's asked for. A test may add entries as it goes.
    struct TestFeed {
        entries: Mutex<Vec<(String, DateTime<Utc>)>>,
        asked: std::sync::atomic::AtomicUsize,
    }

    impl TestFeed {
        async fn serve(entries: &[(&str, DateTime<Utc>)]) -> (Arc<Self>, String) {
            let feed = Arc::new(Self {
                entries: Mutex::new(entries.iter().map(|(jti, at)| (jti.to_string(), *at)).collect()),
                asked: Default::default(),
            });
            let app = axum::Router::new().route("/revocations", axum::routing::get(Self::page)).with_state(feed.clone());
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = format!("http://{}/revocations", listener.local_addr().unwrap());
            tokio::spawn(async move { axum::serve(listener, app).await.ok() });
            (feed, url)
        }

        async fn page(
            axum::extract::State(feed): axum::extract::State<Arc<Self>>,
            axum::extract::Query(query): axum::extract::Query<std::collections::HashMap<String, String>>,
        ) -> axum::Json<serde_json::Value> {
            feed.asked.fetch_add(1, Ordering::SeqCst);
            let since = DateTime::parse_from_rfc3339(&query["since"]).unwrap().with_timezone(&Utc);
            let newer: Vec<(String, DateTime<Utc>)> =
                feed.entries.lock().unwrap().iter().filter(|(_, at)| *at > since).cloned().collect();
            axum::Json(json!({
                "revocations": newer.iter().map(|(jti, at)| json!({ "jti": jti, "revoked_at": at })).collect::<Vec<_>>(),
                "next_since": newer.iter().map(|(_, at)| *at).max(),
            }))
        }

        fn add(&self, jti: &str, at: DateTime<Utc>) {
            self.entries.lock().unwrap().push((jti.to_string(), at));
        }

        fn asked(&self) -> usize {
            self.asked.load(Ordering::SeqCst)
        }
    }

    /// `at` to the millisecond, as a feed stamps revocations.
    fn ms(at: DateTime<Utc>) -> DateTime<Utc> {
        DateTime::from_timestamp_millis(at.timestamp_millis()).unwrap()
    }

    #[test]
    fn revoke_and_check() {
        let set = RevocationSet::new();
        set.revoke_many(&[rev("tok_a", "2026-05-25T00:00:00Z")]);
        assert!(set.is_revoked("tok_a"));
        assert!(!set.is_revoked("tok_b"));
    }

    #[test]
    fn since_filters_and_sorts() {
        let set = RevocationSet::new();
        set.revoke_many(&[
            rev("tok_b", "2026-05-25T00:00:02Z"),
            rev("tok_a", "2026-05-25T00:00:01Z"),
            rev("tok_c", "2026-05-25T00:00:03Z"),
        ]);
        let after = set.since(
            DateTime::parse_from_rfc3339("2026-05-25T00:00:01Z")
                .unwrap()
                .with_timezone(&Utc),
        );
        let jtis: Vec<_> = after.iter().map(|r| r.jti.as_str()).collect();
        assert_eq!(jtis, ["tok_b", "tok_c"]);
    }

    #[test]
    fn revoke_is_idempotent() {
        let set = RevocationSet::new();
        let r = rev("tok_a", "2026-05-25T00:00:00Z");
        set.revoke_many(&[r.clone(), r.clone()]);
        assert_eq!(set.len(), 1);
    }

    #[test]
    fn an_entry_is_kept_for_the_longest_token_lifetime_and_twice_the_skew_allowance() {
        assert_eq!(KEEP_FOR_SECONDS, 90 * 24 * 60 * 60 + 2 * 60);
        let dir = tempfile::tempdir().unwrap();
        let now = Utc::now();
        let edge = now - KEEP_FOR;
        keep(
            dir.path(),
            json!({ "revocations": [
                { "jti": "on_the_edge", "revoked_at": edge, "received_at": edge },
                { "jti": "past_it", "revoked_at": edge - TimeDelta::seconds(1), "received_at": edge - TimeDelta::seconds(1) },
            ]}),
        );
        let set = RevocationSet::load_at(dir.path(), now);
        assert!(set.is_revoked("on_the_edge"));
        assert!(!set.is_revoked("past_it"));
    }

    #[test]
    fn an_entry_is_kept_from_the_later_of_its_revoked_at_and_when_it_was_received() {
        let dir = tempfile::tempdir().unwrap();
        let now = Utc::now();
        keep(
            dir.path(),
            json!({ "revocations": [
                // A revoked_at long past, received yesterday: kept.
                { "jti": "received_lately", "revoked_at": now - days(200), "received_at": now - days(1) },
                // Received long ago, revoked lately by its own account: kept.
                { "jti": "revoked_lately", "revoked_at": now - days(1), "received_at": now - days(200) },
                { "jti": "both_long_ago", "revoked_at": now - days(200), "received_at": now - days(200) },
            ]}),
        );
        let set = RevocationSet::load_at(dir.path(), now);
        assert!(set.is_revoked("received_lately"));
        assert!(set.is_revoked("revoked_lately"));
        assert!(!set.is_revoked("both_long_ago"));
    }

    #[tokio::test]
    async fn a_revocation_dated_long_ago_is_kept_from_when_it_arrives() {
        let dir = tempfile::tempdir().unwrap();
        let set = RevocationSet::load(dir.path());
        set.revoke_many(&[revoked_at("backdated", Utc::now() - days(200))]);
        set.save().await.unwrap();
        assert!(RevocationSet::load(dir.path()).is_revoked("backdated"));
    }

    #[tokio::test]
    async fn the_set_and_the_poll_cursor_hold_across_a_reload() {
        let dir = tempfile::tempdir().unwrap();
        let cursor = Utc::now() - days(3);
        let set = RevocationSet::load(dir.path());
        set.revoke_many(&[revoked_at("tok_a", Utc::now())]);
        set.set_poll_since(cursor);
        set.save().await.unwrap();
        let received = set.inner.entries.get("tok_a").unwrap().received_at;

        let again = RevocationSet::load(dir.path());
        assert!(again.is_revoked("tok_a"));
        assert_eq!(again.poll_since(), Some(cursor));
        assert_eq!(again.inner.entries.get("tok_a").unwrap().received_at, received, "when it was received is kept");
    }

    #[tokio::test]
    async fn each_write_forgets_what_has_expired_since() {
        let dir = tempfile::tempdir().unwrap();
        let loaded_at = Utc::now();
        let almost = loaded_at - KEEP_FOR + TimeDelta::seconds(60);
        keep(
            dir.path(),
            json!({ "revocations": [{ "jti": "expiring", "revoked_at": almost, "received_at": almost }] }),
        );
        let set = RevocationSet::load_at(dir.path(), loaded_at);
        assert!(set.is_revoked("expiring"));

        set.revoke_many(&[revoked_at("fresh", loaded_at)]);
        set.save_at(loaded_at + TimeDelta::seconds(120)).await.unwrap();
        assert!(!set.is_revoked("expiring"), "forgotten in memory");
        assert!(set.is_revoked("fresh"));
        // Read back as of the load, which would still keep it: it's gone from
        // the file itself.
        assert!(!RevocationSet::load_at(dir.path(), loaded_at).is_revoked("expiring"));
    }

    #[tokio::test]
    async fn what_a_load_forgets_leaves_the_file_at_the_next_save() {
        let dir = tempfile::tempdir().unwrap();
        let now = Utc::now();
        keep(
            dir.path(),
            json!({ "revocations": [
                { "jti": "expired", "revoked_at": now - days(100), "received_at": now - days(100) },
                { "jti": "live", "revoked_at": now, "received_at": now },
            ]}),
        );
        let set = RevocationSet::load_at(dir.path(), now);
        set.save_at(now).await.unwrap();
        let file = stored(dir.path());
        let jtis: Vec<&str> = file["revocations"].as_array().unwrap().iter().map(|e| e["jti"].as_str().unwrap()).collect();
        assert_eq!(jtis, ["live"]);
    }

    #[test]
    fn a_newer_revoked_at_replaces_an_older_one_and_an_older_one_changes_nothing() {
        let set = RevocationSet::new();
        set.revoke_many(&[rev("tok_a", "2026-05-25T00:00:02Z")]);
        set.inner.changed.swap(false, Ordering::SeqCst);

        set.revoke_many(&[rev("tok_a", "2026-05-25T00:00:01Z")]);
        assert!(!set.inner.changed.load(Ordering::SeqCst), "an older revoked_at changes nothing");
        assert_eq!(set.since(DateTime::<Utc>::MIN_UTC)[0].revoked_at, rev("x", "2026-05-25T00:00:02Z").revoked_at);

        set.revoke_many(&[rev("tok_a", "2026-05-25T00:00:03Z")]);
        assert!(set.inner.changed.load(Ordering::SeqCst));
        assert_eq!(set.since(DateTime::<Utc>::MIN_UTC)[0].revoked_at, rev("x", "2026-05-25T00:00:03Z").revoked_at);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn nothing_changed_nothing_written() {
        let dir = tempfile::tempdir().unwrap();
        let set = RevocationSet::load(dir.path());
        set.save().await.unwrap();
        assert!(files_in(dir.path()).is_empty(), "an empty, unchanged set writes nothing");

        let r = revoked_at("tok_a", Utc::now());
        set.revoke_many(std::slice::from_ref(&r));
        set.save().await.unwrap();
        let written = inode(dir.path());
        set.save().await.unwrap();
        set.revoke_many(&[r]);
        set.save().await.unwrap();
        assert_eq!(inode(dir.path()), written, "the same revocation again is no change");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_write_replaces_the_file_whole_and_a_torn_temporary_file_is_ignored() {
        let dir = tempfile::tempdir().unwrap();
        let set = RevocationSet::load(dir.path());
        set.revoke_many(&[revoked_at("tok_a", Utc::now())]);
        set.save().await.unwrap();
        let first = inode(dir.path());
        set.revoke_many(&[revoked_at("tok_b", Utc::now())]);
        set.save().await.unwrap();
        // A new file renamed over the old one, never the old one rewritten in
        // place: so a write cut short can't leave half a file.
        assert_ne!(inode(dir.path()), first);
        assert_eq!(files_in(dir.path()), [FILE_NAME], "no temporary file left");

        // What a crash mid-write leaves: a temporary file cut short.
        std::fs::write(dir.path().join(format!(".{FILE_NAME}.tmp-1-0")), b"{\"revocations\":[{\"jti\":\"to").unwrap();
        let again = RevocationSet::load(dir.path());
        assert!(again.is_revoked("tok_a") && again.is_revoked("tok_b"));
    }

    #[tokio::test]
    async fn a_write_whose_caller_stopped_waiting_still_lands_before_the_next() {
        let dir = tempfile::tempdir().unwrap();
        let set = RevocationSet::load(dir.path());
        set.revoke_many(&[revoked_at("first", Utc::now())]);
        let mut paused = PausedWrite::next_of(&set);

        // A push whose client hangs up mid-write: its write goes on, its
        // caller doesn't wait.
        let first = saving(&set);
        paused.listed().await;
        first.abort();

        set.revoke_many(&[revoked_at("second", Utc::now())]);
        let mut second = saving(&set);
        // The second write waits its turn: if it could finish now, the first
        // would land after it, with the older list.
        let waited = tokio::time::timeout(std::time::Duration::from_millis(300), &mut second).await;
        assert!(waited.is_err(), "a save finished while an earlier write was still under way");
        paused.go_on();
        second.await.unwrap().unwrap();

        let kept = RevocationSet::load(dir.path());
        assert!(kept.is_revoked("first"));
        assert!(kept.is_revoked("second"), "the older list didn't land over the newer one");
    }

    #[tokio::test]
    async fn a_failed_write_is_tried_again_by_the_next_save() {
        let parent = tempfile::tempdir().unwrap();
        let dir = parent.path().join("data");
        std::fs::create_dir(&dir).unwrap();
        let set = RevocationSet::load(&dir);
        set.revoke_many(&[revoked_at("tok_a", Utc::now())]);

        // A file where the folder was: nothing can be written there.
        std::fs::remove_dir(&dir).unwrap();
        std::fs::write(&dir, b"").unwrap();
        assert!(set.save().await.is_err());

        std::fs::remove_file(&dir).unwrap();
        std::fs::create_dir(&dir).unwrap();
        set.save().await.unwrap();
        assert!(RevocationSet::load(&dir).is_revoked("tok_a"));
    }

    #[tokio::test]
    async fn a_file_that_does_not_parse_is_set_aside_and_replaced() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(FILE_NAME), b"{ not json").unwrap();

        let set = RevocationSet::load(dir.path());
        assert!(set.is_empty());
        let names = files_in(dir.path());
        assert_eq!(names.len(), 2, "{names:?}");
        assert_eq!(names[0], FILE_NAME, "a new file, written at once");
        assert!(names[1].starts_with(&format!("{FILE_NAME}.unreadable-")), "set aside as {}", names[1]);
        assert_eq!(std::fs::read(dir.path().join(&names[1])).unwrap(), b"{ not json");

        set.revoke_many(&[revoked_at("tok_a", Utc::now())]);
        set.save().await.unwrap();
        assert!(RevocationSet::load(dir.path()).is_revoked("tok_a"));
    }

    #[test]
    fn a_file_that_cannot_be_read_is_set_aside() {
        let dir = tempfile::tempdir().unwrap();
        // A folder by the file's name can't be read as a file.
        std::fs::create_dir(dir.path().join(FILE_NAME)).unwrap();

        let set = RevocationSet::load(dir.path());
        assert!(set.is_empty());
        let names = files_in(dir.path());
        assert_eq!(names.len(), 2, "{names:?}");
        assert!(names[1].starts_with(&format!("{FILE_NAME}.unreadable-")), "set aside as {}", names[1]);
    }

    #[test]
    fn a_kept_file_can_be_pushed_again_as_it_is() {
        // The file's entries carry the push body's fields.
        let entry = serde_json::to_value(StoredEntry {
            jti: "tok_a".into(),
            revoked_at: Utc::now(),
            received_at: Utc::now(),
        })
        .unwrap();
        let pushed: RevocationBatch = serde_json::from_value(json!({ "revocations": [entry] })).unwrap();
        assert_eq!(pushed.revocations[0].jti, "tok_a");
    }

    #[test]
    fn polling_starts_from_the_kept_cursor_or_a_day_back_whichever_is_further() {
        let now = Utc::now();
        let set = RevocationSet::new();
        assert_eq!(set.poll_start(now), now - days(1), "no cursor: a day back");

        set.set_poll_since(now - days(3));
        assert_eq!(set.poll_start(now), now - days(3), "down three days: all three");

        set.set_poll_since(now - TimeDelta::hours(1));
        assert_eq!(set.poll_start(now), now - days(1), "never less than a day");

        set.set_poll_since(now - days(200));
        assert_eq!(set.poll_start(now), now - KEEP_FOR, "never further back than an entry is kept");
    }

    #[tokio::test]
    async fn a_set_in_memory_saves_nowhere() {
        let set = RevocationSet::new();
        set.revoke_many(&[revoked_at("tok_a", Utc::now())]);
        set.save().await.unwrap();
        assert!(set.is_revoked("tok_a"));
    }

    #[tokio::test]
    async fn the_kept_file_is_listed_by_revoked_at() {
        let dir = tempfile::tempdir().unwrap();
        let set = RevocationSet::load(dir.path());
        let now = Utc::now();
        set.revoke_many(&[revoked_at("later", now), revoked_at("earlier", now - days(1))]);
        set.save().await.unwrap();
        let jtis: Vec<String> = stored(dir.path())["revocations"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| e["jti"].as_str().unwrap().to_string())
            .collect();
        assert_eq!(jtis, ["earlier", "later"]);
    }

    #[tokio::test]
    async fn a_save_returns_once_the_write_that_took_its_change_has_ended() {
        let dir = tempfile::tempdir().unwrap();
        let set = RevocationSet::load(dir.path());
        set.revoke_many(&[revoked_at("pushed", Utc::now())]);
        let mut paused = PausedWrite::next_of(&set);
        // Another save (the poller's) takes up the push's change, and its
        // write is under way.
        let other = saving(&set);
        paused.listed().await;
        // The push's own save has nothing left to write, but its change isn't
        // on the volume until that write ends, so it waits for it: a 204 means
        // saved.
        let mut push = saving(&set);
        let early = tokio::time::timeout(std::time::Duration::from_millis(300), &mut push).await;
        paused.go_on();
        assert!(early.is_err(), "the save returned while the write holding its change was under way");
        other.await.unwrap().unwrap();
        push.await.unwrap().unwrap();
        assert!(RevocationSet::load(dir.path()).is_revoked("pushed"));
    }

    #[tokio::test]
    async fn the_cursor_kept_never_runs_ahead_of_the_revocations_kept() {
        // Catching up from five days back, a page from four days back arrives
        // while a write is under way. Kept without its revocations, its cursor
        // would have a restart poll from after them, and they're older than
        // the day polling always looks back.
        let dir = tempfile::tempdir().unwrap();
        let now = Utc::now();
        let set = RevocationSet::load(dir.path());
        set.set_poll_since(now - days(5));
        let mut paused = PausedWrite::next_of(&set);
        let write = saving(&set);
        paused.listed().await;
        let paged = now - days(4);
        set.revoke_many(&[revoked_at("paged", paged)]);
        set.set_poll_since(paged);
        paused.go_on();
        write.await.unwrap().unwrap();

        // A restart before the next write.
        let after = RevocationSet::load(dir.path());
        assert!(
            after.is_revoked("paged") || after.poll_start(now) < paged,
            "neither kept nor polled for again: the cursor kept is {:?}",
            after.poll_since()
        );
    }

    #[tokio::test]
    async fn after_a_file_is_set_aside_polling_starts_as_far_back_as_an_entry_is_kept() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(FILE_NAME), b"{ not json").unwrap();
        let now = Utc::now();
        let set = RevocationSet::load_at(dir.path(), now);
        assert_eq!(set.poll_start(now), now - KEEP_FOR, "so every revocation the feed still serves comes back");
        // Written at once: a restart before any change polls as far back.
        let again = RevocationSet::load_at(dir.path(), now);
        assert_eq!(again.poll_start(now), now - KEEP_FOR);
        assert_eq!(files_in(dir.path()).len(), 2, "the file set aside is set aside once");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn polling_goes_on_while_a_write_is_stuck() {
        let now = Utc::now();
        let (feed, url) = TestFeed::serve(&[("first", ms(now - TimeDelta::hours(1)))]).await;
        let dir = tempfile::tempdir().unwrap();
        let set = RevocationSet::load(dir.path());
        let mut paused = PausedWrite::next_of(&set);
        let poller = tokio::spawn(crate::auth::poll_revocations(
            url,
            "feed-bearer".into(),
            std::time::Duration::from_millis(20),
            set.clone(),
        ));
        // The first page's write is stuck (a hung volume).
        paused.listed().await;
        let asked = feed.asked();
        feed.add("second", ms(now));
        // Polling goes on, and what it brings is in effect at once: well
        // within the time the write is held, which is ten seconds.
        let soon = std::time::Duration::from_secs(2);
        wait_until("the second revocation is applied", soon, || set.is_revoked("second")).await;
        assert!(feed.asked() > asked);
        assert!(!RevocationSet::load(dir.path()).is_revoked("second"), "the write is still stuck");
        // Once the volume answers, the file catches up.
        paused.go_on();
        let kept = || RevocationSet::load(dir.path()).is_revoked("second");
        wait_until("the second revocation is kept", std::time::Duration::from_secs(10), kept).await;
        poller.abort();
    }

    #[test]
    fn saves_waiting_their_turn_hold_no_thread() {
        // Two blocking threads: the stuck write has one. If each save waiting
        // its turn held one too, nothing else would get the other.
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .max_blocking_threads(2)
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(async {
            let dir = tempfile::tempdir().unwrap();
            let set = RevocationSet::load(dir.path());
            set.revoke_many(&[revoked_at("tok_0", Utc::now())]);
            let mut paused = PausedWrite::next_of(&set);
            let stuck = saving(&set);
            paused.listed().await;
            let waiting: Vec<_> = (1..=10)
                .map(|i| {
                    set.revoke_many(&[revoked_at(&format!("tok_{i}"), Utc::now())]);
                    saving(&set)
                })
                .collect();
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            let other_work =
                tokio::time::timeout(std::time::Duration::from_secs(2), tokio::task::spawn_blocking(|| ())).await;
            paused.go_on();
            assert!(other_work.is_ok(), "the saves waiting their turn held every blocking thread");
            stuck.await.unwrap().unwrap();
            for save in waiting {
                save.await.unwrap().unwrap();
            }
            assert!(RevocationSet::load(dir.path()).is_revoked("tok_10"));
        });
    }

    #[tokio::test]
    async fn the_file_says_which_version_of_its_format_it_is() {
        let dir = tempfile::tempdir().unwrap();
        let set = RevocationSet::load(dir.path());
        set.revoke_many(&[revoked_at("tok_a", Utc::now())]);
        set.save().await.unwrap();
        assert_eq!(stored(dir.path())["version"], 1);
        // Files without one, from before, are version 1: the other tests keep
        // them so.
    }

    #[test]
    fn a_file_in_a_later_version_is_read_for_what_this_relay_knows_of_it() {
        let dir = tempfile::tempdir().unwrap();
        let now = Utc::now();
        keep(
            dir.path(),
            json!({ "version": 2, "added": true, "revocations": [
                { "jti": "tok_a", "revoked_at": now, "received_at": now, "expires_at": now + days(1) },
            ]}),
        );
        let set = RevocationSet::load(dir.path());
        assert!(set.is_revoked("tok_a"));
        assert_eq!(files_in(dir.path()), [FILE_NAME], "not set aside");
    }

    #[test]
    fn past_the_cap_the_entries_due_to_be_forgotten_soonest_go() {
        let now = Utc::now();
        let set = RevocationSet::new();
        let entries = &set.inner.entries;
        // Dated long ago, received yesterday: kept from yesterday.
        entries.insert("backdated".into(), Entry { revoked_at: now - days(200), received_at: now - days(1) });
        entries.insert("older".into(), Entry { revoked_at: now - days(10), received_at: now - days(10) });
        entries.insert("newest".into(), Entry { revoked_at: now, received_at: now });
        set.keep_at_most(2);
        assert!(!set.is_revoked("older"));
        assert!(set.is_revoked("backdated"), "kept from when it was received");
        assert!(set.is_revoked("newest"));
    }
}
