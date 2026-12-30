/**
 * VersionHistoryPanel (JP-185, grown out of the JP-183 backups drawer)
 *
 * The version-history surface for a cloud document — the collab-native answer
 * to "undo across sessions". Lists the relay's recovery points (captured
 * automatically: periodically while the document is edited, at session end,
 * and by the JP-180 poison guard), newest first and grouped by day. Selecting
 * a version fetches its content and shows a lightweight summary (pages, shape
 * counts, word counts, delta vs the current document). Two actions per
 * version:
 *
 *  - **Restore** — POST the recovery point back to the relay. Older relays
 *    write it as a NEW document and tombstone the source id (JP-375), and the
 *    caller opens the new one via `onRestored`. A relay that restores in place
 *    (DSK-43) writes it into this document as ordinary edits, under the same
 *    id. Non-trivial, so it confirms first.
 *  - **Save to local** — fetch the version's content (non-destructive) and
 *    adopt it as a fresh LOCAL document, so you keep a copy without touching
 *    the cloud doc.
 *
 * All relay access goes through the authed REST provider (`getDocProvider`),
 * the same path as document CRUD.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { getDocProvider, useRelayDocumentStore } from '../store/relayDocumentStore';
import { useNotificationStore } from '../store/notificationStore';
import { usePersistenceStore } from '../store/persistenceStore';
import { deriveBlobReferences } from '../storage/AssetBundler';
import { useDocumentRegistry } from '../store/documentRegistry';
import { useUserStore } from '../store/userStore';
import type { DiagramDocument } from '../types/Document';
import { canRestoreVersions } from './settings/useDocumentBrowserModel';
import { collapseRestoredMarks, migrateDocument, stripRestoredSuffix } from '../migrations/documentMigrations';
import { confirmDialog } from './confirm/confirmStore';
import {
  summarizeDocument,
  diffVersionSummaries,
  groupPointsByDay,
  type PageNamer,
  type VersionSummary,
} from '../utils/versionSummary';
import { firstHeadingInHtml, pageLabel } from './pages/pageLabel';
import { RelayError, type RelayRecoveryPoint } from '../api/relayClient';
import { isCollabContentDoc } from '../collaboration/collaborationStore';
import { repointShareLink, stashPendingRepoint } from '../share/publishFlow';
import { webClient } from '../api/webClient';
import { ModalShell } from './components/ModalShell';
import './VersionHistoryPanel.css';

interface VersionHistoryPanelProps {
  /** The cloud document whose versions to show. */
  docId: string;
  /** Display name (for the header + restored-copy naming). */
  docName: string;
  /** Close the panel. */
  onClose: () => void;
  /**
   * Called after a successful restore that needs a document (re)loaded: with
   * the new copy's id, to open it, after a restore as a new document; or with
   * this document's own id, to reload it, after an in-place restore (DSK-43)
   * in a session that isn't live (a live one gets the change from the relay).
   * The panel stays open, as "Restoring…", until this settles (DSK-272).
   */
  onRestored?: (docId: string, how: { inPlace: boolean }) => void | Promise<void>;
  /** A restore has started: its document is about to be retired or rewritten (DSK-272, DSK-43). */
  onRestoreStart?: () => void;
  /** A restore has ended, opened or failed. */
  onRestoreEnd?: () => void;
}

/** Why Restore isn't offered here, shown in its place (DSK-272). */
export const RESTORE_OWNERS_ONLY =
  "Only the document's owner or a workspace owner can restore a version. Save to local makes a copy of your own.";

/**
 * What a restore does, said before it starts. What comes back is the DSK-16
 * contract, pinned by relay/src/sync/restore_contract_tests.rs: the version's
 * pages and their content, references, fields and document settings; the rest
 * is the document's as it is now.
 *
 * As a new document (older relays): everyone else's copy goes to their Trash,
 * which is said (DSK-273); it used to say they keep it.
 */
export const RESTORE_AS_NEW_COPY_DETAILS =
  "The version becomes a new document that takes this one's place, with its pages, writing, diagrams, references, fields and document settings as they were. Its tags, collection, whiteboard notes and PDF settings stay as they are now. Anyone else with this document open, or with a copy on their device, is told, and their copy goes to their Trash.";

/** In place (DSK-43): the same document changes, for everyone, and can be changed back. */
export const RESTORE_IN_PLACE_DETAILS =
  "The document's pages, writing, diagrams, references, fields and document settings go back to how they were then. Its name, tags, collection, whiteboard notes and PDF settings stay as they are now. Anyone with it open sees the change. Its current state is saved in Version history first, so you can go back to it.";

/** Said once an in-place restore is done (DSK-43). */
export const RESTORED_IN_PLACE = 'Version restored. The state it replaced is saved in Version history.';

/**
 * Build the local-document copy of a version's content (JP-428): runs the
 * JP-347 migration funnel (version content skips the normal open path), mints
 * a fresh id, and strips relay-ownership fields. Pure — exported for tests.
 */
export function buildLocalCopyFromVersion(
  content: DiagramDocument,
  docName: string,
  createdAt: number,
): DiagramDocument {
  const copy = {
    ...migrateDocument(content),
    id: crypto.randomUUID(),
    // The copy keeps the document's name (JP-481). It used to become
    // `${docName} (Restored ${localeTimestamp})`, which put a machine-generated
    // string in a user-facing title and compounded on every subsequent restore
    // — `X (Restored A) (Restored B)`. The restore point is provenance, so it
    // rides in `restoredFrom` and renders as a badge. `migrateDocument` above
    // has already lifted any legacy suffix off the source CONTENT's name, but
    // `docName` arrives as a prop and needs the same treatment — otherwise
    // restoring a document that was named under the old scheme would carry its
    // suffix straight into the new copy. This stamp supersedes whatever the
    // name yielded, since this restore is the newer one.
    name: collapseRestoredMarks(stripRestoredSuffix(docName).name),
    restoredFrom: createdAt,
    isRelayDocument: false,
  };
  // The version's own references (DSK-272): the content endpoint serves the
  // version over the current document's body, whose `blobReferences` are the
  // current document's. A copy holding those would keep the wrong images and
  // let the right ones be cleaned up.
  copy.blobReferences = deriveBlobReferences({ ...copy, blobReferences: [] });
  delete copy.ownerId;
  delete copy.ownerName;
  delete copy.sharedWith;
  delete copy.collectionId;
  delete copy.serverVersion;
  // Relay docs carry a fossilized legacy richTextContent (frozen at the doc's
  // first REST save — the relay only maintains richTextPages). Never let it
  // shadow the version's real prose in the copy (JP-428).
  if ((copy.richTextPages?.pageOrder.length ?? 0) > 0) {
    delete copy.richTextContent;
  }
  return copy;
}

function formatTimestamp(ms: number): string {
  try {
    return new Date(ms).toLocaleString();
  } catch {
    return String(ms);
  }
}

function formatTimeOfDay(ms: number): string {
  try {
    return new Date(ms).toLocaleTimeString(undefined, {
      hour: 'numeric',
      minute: '2-digit',
    });
  } catch {
    return String(ms);
  }
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Version history is a cloud feature: nothing to retry. */
const CLOUD_ONLY = 'Version history is only available for cloud documents.';

/**
 * A version-history failure in words (DSK-273): what happened and what to do
 * next, never a raw status code or server message.
 */
export function describeVersionError(e: unknown, action: 'load' | 'open' | 'restore' | 'save'): string {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return "You're offline. Version history needs a connection.";
  }
  const status = e instanceof RelayError ? e.status : null;
  if (status === 403) {
    return action === 'restore'
      ? "You can't restore this document: only its owner or a workspace owner can."
      : "You don't have access to this document's versions.";
  }
  if (status === 404) return action === 'load' ? "This document's versions couldn't be found." : 'This version is no longer kept.';
  if (status === 409) return 'This document is being restored already. Try again in a moment.';
  if (status === 410) return 'This document has been deleted.';
  if (status !== null && status >= 500) return 'The server had a problem. Try again in a moment.';
  switch (action) {
    case 'load':
      return "Couldn't load the version history.";
    case 'open':
      return "Couldn't load this version's contents.";
    case 'restore':
      return "Couldn't restore this version.";
    case 'save':
      return "Couldn't save a local copy.";
  }
}

/** Pages named as their tabs name them (DSK-273): a chosen name, else the first heading, else "Page N". */
const tabName: PageNamer = (kind, page) =>
  kind === 'prose' ? pageLabel('prose', page.name, firstHeadingInHtml(page.content ?? '')) : pageLabel('canvas', page.name);

/** Render a signed count ("+3", "−2") or null when unchanged. */
function signed(n: number): string | null {
  if (n === 0) return null;
  return n > 0 ? `+${n}` : `−${Math.abs(n)}`;
}

export function VersionHistoryPanel({
  docId,
  docName,
  onClose,
  onRestored,
  onRestoreStart,
  onRestoreEnd,
}: VersionHistoryPanelProps) {
  const [points, setPoints] = useState<RelayRecoveryPoint[] | null>(null);
  // How this relay restores, read with the list (DSK-43): in place, or (older
  // relays, which don't say) as a new document that retires this one.
  const [restoreInPlace, setRestoreInPlace] = useState(false);
  // Restoring: the panel stays, saying so, until the new copy opens (DSK-272).
  const [restoring, setRestoring] = useState(false);
  // Restore is offered to those who can use it: the owner, or a workspace
  // owner (DSK-272). Anyone else used to get "Restore failed".
  const record = useDocumentRegistry((s) => s.entries[docId]?.record);
  const role = useUserStore((s) => s.currentUser?.role);
  const mayRestore = record ? canRestoreVersions(record, role) : true;
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  /** Current document's summary — the delta baseline. Fetched once per open. */
  const [currentSummary, setCurrentSummary] = useState<VersionSummary | null>(null);
  /** Per-version summaries, cached across selections. */
  const [summaries, setSummaries] = useState<Record<string, VersionSummary>>({});
  /** Per-version errors from loading its contents, each with its own Retry (DSK-273). */
  const [summaryErrors, setSummaryErrors] = useState<Record<string, string>>({});
  /** Bumped by each load: an older load's late answers are dropped (DSK-273). */
  const loadSeq = useRef(0);
  /** Where focus goes when a Retry button it was on goes away (DSK-273). */
  const contentRef = useRef<HTMLDivElement>(null);
  const isClosed = useRef(false);
  useEffect(() => {
    isClosed.current = false;
    return () => {
      isClosed.current = true;
    };
  }, []);

  const load = useCallback(() => {
    const provider = getDocProvider();
    if (!provider?.listRecovery) {
      setError(CLOUD_ONLY);
      setPoints([]);
      return;
    }
    const seq = ++loadSeq.current;
    const isLatest = () => seq === loadSeq.current;
    setError(null);
    setPoints(null);
    // Capture-on-open (JP-428): ask the relay for a fresh point first so the
    // timeline leads with current state instead of the last periodic tick.
    // Best-effort — an old relay (404) or transient failure still lists.
    const fresh = provider.captureRecoveryPoint
      ? provider.captureRecoveryPoint(docId).catch(() => undefined)
      : Promise.resolve(undefined);
    // The "vs current" figures are read after the capture (DSK-273): it saves
    // the live state first, so they're current rather than the last save's,
    // and they can't race it.
    void fresh
      .then(() => provider.getDocument(docId))
      .then((result) => {
        if (!isLatest()) return;
        const doc: DiagramDocument = 'document' in result ? result.document : result;
        setCurrentSummary(summarizeDocument(doc, tabName));
      })
      .catch(() => {
        // Delta is a nicety — the list still renders without it.
      });
    void fresh
      .then(() => provider.listRecovery!(docId))
      .then((listing) => {
        if (!isLatest()) return;
        setPoints(listing.points);
        setRestoreInPlace(listing.restoreInPlace);
      })
      .catch((e) => {
        if (!isLatest()) return;
        setError(describeVersionError(e, 'load'));
        setPoints([]);
      });
  }, [docId]);

  /** Retry the list. The Retry button goes as it reloads, so focus stays in the panel (DSK-273). */
  const retryLoad = useCallback(() => {
    contentRef.current?.focus();
    load();
  }, [load]);

  useEffect(() => {
    load();
    return () => {
      // Closed, or another document: whatever is still on its way is dropped.
      loadSeq.current += 1;
    };
  }, [load]);

  /** Fetch a version's contents for its summary; also what Retry runs (DSK-273). */
  const fetchSummary = useCallback(
    (point: RelayRecoveryPoint) => {
      setSummaryErrors((prev) => {
        if (!(point.id in prev)) return prev;
        const next = { ...prev };
        delete next[point.id];
        return next;
      });
      const provider = getDocProvider();
      if (!provider?.getRecoveryPointContent) return;
      provider
        .getRecoveryPointContent(docId, point.id)
        .then((content) => {
          setSummaries((prev) => ({ ...prev, [point.id]: summarizeDocument(content, tabName) }));
        })
        .catch((e) => {
          setSummaryErrors((prev) => ({ ...prev, [point.id]: describeVersionError(e, 'open') }));
        });
    },
    [docId],
  );

  const handleSelect = useCallback(
    (point: RelayRecoveryPoint) => {
      setSelectedId((prev) => (prev === point.id ? null : point.id));
      if (summaries[point.id]) return;
      fetchSummary(point);
    },
    [summaries, fetchSummary],
  );

  const handleRestore = useCallback(
    async (point: RelayRecoveryPoint) => {
      const provider = getDocProvider();
      if (!provider?.restoreRecoveryPoint) return;
      const ok = await confirmDialog({
        title: 'Restore this version?',
        message: `Restore "${docName}" to its state from ${formatTimestamp(point.createdAt)}.`,
        details: restoreInPlace ? RESTORE_IN_PLACE_DETAILS : RESTORE_AS_NEW_COPY_DETAILS,
        confirmLabel: 'Restore',
        danger: true,
      });
      if (!ok) return;
      setBusyId(point.id);
      setRestoring(true);
      onRestoreStart?.();
      // Somebody can close the panel meanwhile, and go on in another document:
      // then this one doesn't open over it.
      const isWaitedFor = () => !isClosed.current || usePersistenceStore.getState().currentDocumentId === docId;
      try {
        const ack = await provider.restoreRecoveryPoint(docId, point.id);
        const { newDocId } = ack;
        if (newDocId === docId) {
          // DSK-43: restored in place, as ordinary edits to this document. Its
          // id and share link stay, so there is nothing to repoint, revoke or
          // open. (The ack still reports the publish state, but that is for
          // older editors, which revoke the link when nothing was carried.) A
          // live session gets the change from the relay as a sync frame, and
          // loading a REST snapshot into it would fight the CRDT that owns its
          // content (isCollabContentDoc). Any other session reloads it.
          await useRelayDocumentStore.getState().fetchDocumentList().catch(() => {});
          if (!isCollabContentDoc(docId) && isWaitedFor()) await onRestored?.(docId, { inPlace: true });
          useNotificationStore.getState().success(RESTORED_IN_PLACE);
          if (!isClosed.current) onClose();
          return;
        }
        // JP-470: the relay carried the frozen publish artifact to the new id
        // (or tore it down). Mirror that on the control plane: move the share
        // row so the public URL keeps working, or darken it when there is
        // nothing to move — a row left on the retired id would 404 forever.
        if (ack.publishCarried && ack.publishArtifactKey && ack.publishManifestKey) {
          const keys = {
            artifactKey: ack.publishArtifactKey,
            manifestKey: ack.publishManifestKey,
            ...(ack.publishBytes !== undefined ? { publishedBytes: ack.publishBytes } : {}),
          };
          const moved = await repointShareLink(docId, newDocId, keys);
          if (!moved.ok && moved.retryable) {
            stashPendingRepoint(newDocId, { previousDocId: docId, ...keys });
            useNotificationStore
              .getState()
              .warning(
                'Restored — the public link could not follow yet; it will be retried automatically.',
              );
          } else if (!moved.ok) {
            useNotificationStore.getState().warning(`Restored — ${moved.detail}`);
          }
        } else {
          void webClient.revokeShareLink(docId).catch(() => {});
        }
        // Refetch the list so the new doc appears immediately — don't rely on the
        // relay's Created broadcast (a REST-only session never receives it, and a
        // list view may not re-subscribe), which left it hidden until a reload.
        await useRelayDocumentStore.getState().fetchDocumentList().catch(() => {});
        // Open the new copy before the panel goes, so it never closes onto the
        // retired document (DSK-272).
        if (isWaitedFor()) await onRestored?.(newDocId, { inPlace: false });
        useNotificationStore.getState().success('Document restored as a new copy.');
        if (!isClosed.current) onClose();
      } catch (e) {
        setRestoring(false);
        useNotificationStore.getState().error(describeVersionError(e, 'restore'));
      } finally {
        setBusyId(null);
        onRestoreEnd?.();
      }
    },
    [docId, docName, onClose, onRestored, onRestoreStart, onRestoreEnd, restoreInPlace],
  );

  const handleSaveLocal = useCallback(
    async (point: RelayRecoveryPoint) => {
      const provider = getDocProvider();
      if (!provider?.getRecoveryPointContent) return;
      setBusyId(point.id);
      try {
        const content = await provider.getRecoveryPointContent(docId, point.id);
        // Field-test breadcrumb: which point was served and how much prose it
        // carried, so "the copy looks old" reports are correlatable with the
        // relay's recovery-read log line.
        console.info(
          `[version-history] save-to-local doc=${docId} point=${point.id} words=${summarizeDocument(content, tabName).totalWords}`,
        );
        const copy = buildLocalCopyFromVersion(content, docName, point.createdAt);
        // Into the local index too, as any local document (DSK-272): image
        // cleanup and Export Backup read the index, and missed a copy that was
        // only written to storage.
        usePersistenceStore.getState().adoptDocument(copy);
        // Pin the copy's blob bytes into local storage while the relay is at
        // hand (JP-428): a local doc can't re-fetch after sign-out, and its
        // images shouldn't depend on a live download when it's first opened.
        const blobHashes = copy.blobReferences ?? [];
        if (blobHashes.length > 0 && provider.downloadBlobs) {
          console.info(`[version-history] pinning ${blobHashes.length} blob(s) for local copy`);
          void provider.downloadBlobs(blobHashes).catch(() => undefined);
        }
        useNotificationStore
          .getState()
          .success(`Saved a local copy of the ${formatTimeOfDay(point.createdAt)} version.`);
      } catch (e) {
        useNotificationStore
          .getState()
          .error(describeVersionError(e, 'save'));
      } finally {
        setBusyId(null);
      }
    },
    [docId, docName],
  );

  const renderSummary = (point: RelayRecoveryPoint) => {
    const summary = summaries[point.id];
    if (!summary) {
      const summaryError = summaryErrors[point.id];
      return (
        <p className="version-history__summary-note">
          {summaryError ? (
            <>
              {summaryError}{' '}
              <button
                type="button"
                className="version-history__retry"
                onClick={(e) => {
                  // The button goes as the retry starts: focus stays on this version's row (DSK-273).
                  e.currentTarget
                    .closest('.version-history__row')
                    ?.querySelector<HTMLElement>('.version-history__row-main')
                    ?.focus();
                  fetchSummary(point);
                }}
              >
                Retry
              </button>
            </>
          ) : (
            'Loading version contents…'
          )}
        </p>
      );
    }
    const delta = currentSummary ? diffVersionSummaries(currentSummary, summary) : null;
    const shapeDelta = delta ? signed(delta.shapeDelta) : null;
    const wordDelta = delta ? signed(delta.wordDelta) : null;
    // The same pages with the same counts, page by page (DSK-273).
    const unchanged = delta?.samePageCounts ?? false;
    return (
      <div className="version-history__summary">
        <ul className="version-history__summary-pages">
          {summary.canvasPages.map((p) => (
            <li key={`c-${p.id}`}>
              <span className="version-history__page-name">{p.name}</span>
              <span className="version-history__page-count">
                {p.shapeCount} {p.shapeCount === 1 ? 'shape' : 'shapes'}
              </span>
            </li>
          ))}
          {summary.prosePages.map((p) => (
            <li key={`p-${p.id}`}>
              <span className="version-history__page-name">{p.name}</span>
              <span className="version-history__page-count">
                {p.wordCount} {p.wordCount === 1 ? 'word' : 'words'}
              </span>
            </li>
          ))}
        </ul>
        {delta && (
          <p className="version-history__delta">
            {delta.pagesOnlyInVersion.length > 0 && (
              <span>Restores {delta.pagesOnlyInVersion.join(', ')}. </span>
            )}
            {delta.pagesOnlyInCurrent.length > 0 && (
              <span>Removes {delta.pagesOnlyInCurrent.join(', ')}. </span>
            )}
            {(shapeDelta || wordDelta) && (
              <span>
                {[
                  shapeDelta ? `${shapeDelta} shapes` : null,
                  wordDelta ? `${wordDelta} words` : null,
                ]
                  .filter(Boolean)
                  .join(', ')}{' '}
                vs current.
              </span>
            )}
            {unchanged && <span>Same pages and counts as current.</span>}
          </p>
        )}
        <div className="version-history__actions">
          <button
            className="version-history__btn"
            disabled={busyId !== null}
            onClick={() => handleSaveLocal(point)}
          >
            Save to local
          </button>
          <button
            className="version-history__btn version-history__btn--primary"
            disabled={busyId !== null || !mayRestore}
            title={mayRestore ? undefined : RESTORE_OWNERS_ONLY}
            onClick={() => handleRestore(point)}
          >
            Restore
          </button>
        </div>
        {!mayRestore && <p className="version-history__summary-note">{RESTORE_OWNERS_ONLY}</p>}
      </div>
    );
  };

  return (
    // ModalShell (JP-481) — the shared overlay + card chrome this panel was
    // always meant to adopt (JP-456 deferred it to stay scoped). It brings the
    // portal, the focus trap, Escape handling and `aria-modal`, none of which
    // the hand-rolled shell had, and puts the panel on the same z-index as
    // every other dialog instead of its own 1000.
    <ModalShell
      title="Version history"
      subtitle={docName}
      onClose={onClose}
      className="version-history"
    >
      <div className="version-history__content" ref={contentRef} tabIndex={-1}>
          {restoring && (
            <p className="version-history__restoring" role="status">
              Restoring… The restored copy opens when it's ready.
            </p>
          )}
          <div className="version-history__current">
            <span className="version-history__time">Current version</span>
            <span className="version-history__sub">
              {currentSummary
                ? `${currentSummary.totalShapes} shapes · ${currentSummary.totalWords} words`
                : docName}
            </span>
          </div>
          {error && (
            <p className="version-history__error" role="alert">
              {error}
              {error !== CLOUD_ONLY && (
                <>
                  {' '}
                  <button type="button" className="version-history__retry" onClick={retryLoad}>
                    Retry
                  </button>
                </>
              )}
            </p>
          )}
          {points === null ? (
            <p className="version-history__empty" role="status">
              Loading versions…
            </p>
          ) : points.length === 0 ? (
            <p className="version-history__empty">
              No versions yet — versions are captured automatically as you edit.
            </p>
          ) : (
            groupPointsByDay(points).map((group) => (
              <section key={group.label} className="version-history__group">
                <h4 className="version-history__day">{group.label}</h4>
                <ul className="version-history__list">
                  {group.points.map((point) => {
                    const selected = selectedId === point.id;
                    return (
                      <li
                        key={point.id}
                        className={
                          selected
                            ? 'version-history__row version-history__row--selected'
                            : 'version-history__row'
                        }
                      >
                        <button
                          className="version-history__row-main"
                          aria-expanded={selected}
                          onClick={() => handleSelect(point)}
                        >
                          <span className="version-history__time">
                            {formatTimeOfDay(point.createdAt)}
                            {point.id === points[0]?.id && (
                              <span className="version-history__latest">Latest</span>
                            )}
                          </span>
                          <span className="version-history__sub">
                            v{point.serverVersion} · {formatSize(point.sizeBytes)}
                          </span>
                        </button>
                        {selected && (
                          // A live region that stays while its content changes
                          // (DSK-273), so loading, then the summary or an error,
                          // is announced.
                          <div className="version-history__detail" aria-live="polite">
                            {renderSummary(point)}
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </section>
            ))
          )}
      </div>
    </ModalShell>
  );
}
