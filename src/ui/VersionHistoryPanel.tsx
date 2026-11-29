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
 *  - **Restore** — POST the recovery point back to the relay. The relay writes
 *    it as a NEW document and tombstones the source id (JP-375); the caller
 *    navigates via `onRestored`. Non-trivial, so it confirms first.
 *  - **Save to local** — fetch the version's content (non-destructive) and
 *    adopt it as a fresh LOCAL document, so you keep a copy without touching
 *    the cloud doc.
 *
 * All relay access goes through the authed REST provider (`getDocProvider`),
 * the same path as document CRUD.
 */

import { useCallback, useEffect, useState } from 'react';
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
  type VersionSummary,
} from '../utils/versionSummary';
import type { RelayRecoveryPoint } from '../api/relayClient';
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
   * Called after a successful restore with the new document id, to open it.
   * The panel stays open, as "Restoring…", until this settles (DSK-272).
   */
  onRestored?: (newDocId: string) => void | Promise<void>;
  /** A restore has started: its document is about to be retired (DSK-272). */
  onRestoreStart?: () => void;
  /** A restore has ended, opened or failed. */
  onRestoreEnd?: () => void;
}

/** Why Restore isn't offered here, shown in its place (DSK-272). */
export const RESTORE_OWNERS_ONLY =
  "Only the document's owner or a workspace owner can restore a version. Save to local makes a copy of your own.";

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
  const [summaryError, setSummaryError] = useState<string | null>(null);

  const load = useCallback(() => {
    const provider = getDocProvider();
    if (!provider?.listRecoveryPoints) {
      setError('Version history is only available for cloud documents.');
      setPoints([]);
      return;
    }
    setError(null);
    // Capture-on-open (JP-428): ask the relay for a fresh point first so the
    // timeline leads with current state instead of the last periodic tick.
    // Best-effort — an old relay (404) or transient failure still lists.
    const fresh = provider.captureRecoveryPoint
      ? provider.captureRecoveryPoint(docId).catch(() => undefined)
      : Promise.resolve(undefined);
    fresh
      .then(() => provider.listRecoveryPoints!(docId))
      .then((p) => setPoints(p))
      .catch((e) => {
        setError(e instanceof Error ? e.message : 'Failed to load version history.');
        setPoints([]);
      });
  }, [docId]);

  useEffect(() => {
    load();
  }, [load]);

  // The current document's summary is the "vs current" baseline for every
  // version, so fetch it once when the panel opens.
  useEffect(() => {
    const provider = getDocProvider();
    if (!provider) return;
    let cancelled = false;
    provider
      .getDocument(docId)
      .then((result) => {
        if (cancelled) return;
        const doc: DiagramDocument = 'document' in result ? result.document : result;
        setCurrentSummary(summarizeDocument(doc));
      })
      .catch(() => {
        // Delta is a nicety — the list still renders without it.
      });
    return () => {
      cancelled = true;
    };
  }, [docId]);

  const handleSelect = useCallback(
    (point: RelayRecoveryPoint) => {
      setSummaryError(null);
      setSelectedId((prev) => (prev === point.id ? null : point.id));
      if (summaries[point.id]) return;
      const provider = getDocProvider();
      if (!provider?.getRecoveryPointContent) return;
      provider
        .getRecoveryPointContent(docId, point.id)
        .then((content) => {
          setSummaries((prev) => ({ ...prev, [point.id]: summarizeDocument(content) }));
        })
        .catch((e) => {
          setSummaryError(
            e instanceof Error ? e.message : "Couldn't load this version's contents.",
          );
        });
    },
    [docId, summaries],
  );

  const handleRestore = useCallback(
    async (point: RelayRecoveryPoint) => {
      const provider = getDocProvider();
      if (!provider?.restoreRecoveryPoint) return;
      const ok = await confirmDialog({
        title: 'Restore this version?',
        message: `Restore "${docName}" to its state from ${formatTimestamp(point.createdAt)}.`,
        details:
          'This restores as a new document and retires the current one. Collaborators who have it open keep an offline local copy; everyone else finds their copy in Trash.',
        confirmLabel: 'Restore',
      });
      if (!ok) return;
      setBusyId(point.id);
      setRestoring(true);
      onRestoreStart?.();
      try {
        const ack = await provider.restoreRecoveryPoint(docId, point.id);
        const { newDocId } = ack;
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
        await onRestored?.(newDocId);
        useNotificationStore.getState().success('Document restored as a new copy.');
        onClose();
      } catch (e) {
        setRestoring(false);
        useNotificationStore
          .getState()
          .error(`Restore failed: ${e instanceof Error ? e.message : 'unknown error'}`);
      } finally {
        setBusyId(null);
        onRestoreEnd?.();
      }
    },
    [docId, docName, onClose, onRestored, onRestoreStart, onRestoreEnd],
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
          `[version-history] save-to-local doc=${docId} point=${point.id} words=${summarizeDocument(content).totalWords}`,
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
          .error(`Couldn't save a local copy: ${e instanceof Error ? e.message : 'unknown error'}`);
      } finally {
        setBusyId(null);
      }
    },
    [docId, docName],
  );

  const renderSummary = (point: RelayRecoveryPoint) => {
    const summary = summaries[point.id];
    if (!summary) {
      return (
        <p className="version-history__summary-note">
          {summaryError ?? 'Loading version contents…'}
        </p>
      );
    }
    const delta = currentSummary ? diffVersionSummaries(currentSummary, summary) : null;
    const shapeDelta = delta ? signed(delta.shapeDelta) : null;
    const wordDelta = delta ? signed(delta.wordDelta) : null;
    const unchanged =
      delta &&
      !shapeDelta &&
      !wordDelta &&
      delta.pagesOnlyInVersion.length === 0 &&
      delta.pagesOnlyInCurrent.length === 0;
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
            {unchanged && <span>Same page and shape counts as current.</span>}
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
      <div className="version-history__content">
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
          {error && <p className="version-history__error">{error}</p>}
          {points === null ? (
            <p className="version-history__empty">Loading…</p>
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
                        {selected && renderSummary(point)}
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
