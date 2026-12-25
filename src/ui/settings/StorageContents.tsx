/**
 * What uses the space on the Storage page (DSK-310): the workspace's largest
 * documents, and the copies of its documents kept on this device, each with a
 * way to remove it.
 */

import { useCallback, useMemo, useRef, useState } from 'react';
import { listOfflineCopies, removeOfflineCopy, type AskedFirst, type CopyStays, type OfflineCopy } from '../../services/offlineCopies';
import { activeWorkspaceId } from '../../store/activeWorkspace';
import { useConnectionStore } from '../../store/connectionStore';
import { useDocumentRegistry } from '../../store/documentRegistry';
import { formatStorageSize } from '../../utils/byteSize';
import { confirmDialog } from '../confirm/confirmStore';

/** How many rows a list shows before "Show all". */
export const ROWS_SHOWN = 5;

/** The workspace's largest documents, by their own size. Nothing until their sizes are known. */
export function LargestDocuments({ onOpen }: { onOpen?: ((id: string) => void) | undefined }) {
  const entries = useDocumentRegistry((s) => s.entries);
  const largest = useMemo(() => {
    const workspaceId = activeWorkspaceId();
    return Object.values(entries)
      .map((entry) => entry.record)
      .filter((record) => (record.type === 'remote' || record.type === 'cached') && record.workspaceId === workspaceId)
      .filter((record) => (record.sizeBytes ?? 0) > 0)
      .sort((a, b) => b.sizeBytes! - a.sizeBytes! || a.name.localeCompare(b.name))
      .slice(0, ROWS_SHOWN);
  }, [entries]);
  if (largest.length === 0) return null;
  return (
    <div className="storage-contents">
      <h5 id="storage-largest" className="storage-contents__title">
        Largest documents
      </h5>
      <ul className="storage-contents__list" aria-labelledby="storage-largest">
        {largest.map((record) => (
          <li key={record.id} className="storage-contents__row">
            {onOpen ? (
              <button className="storage-contents__name storage-contents__name--open" title={record.name} onClick={() => onOpen(record.id)}>
                {record.name}
              </button>
            ) : (
              <span className="storage-contents__name">{record.name}</span>
            )}
            <span className="storage-contents__size">{formatStorageSize(record.sizeBytes!)}</span>
          </li>
        ))}
      </ul>
      <p className="storage-overview__muted">Without their images and files, which count under Files.</p>
    </div>
  );
}

/** What happens to work that doesn't sync, for the person to agree to before a copy is removed. */
const GOES_WITH_IT: Record<AskedFirst, string> = {
  notes: 'Its whiteboard goes back to how it is in your workspace: notes written or changed here are lost, and any deleted here come back.',
  whiteboard: 'Its whiteboard goes back to how it is in your workspace: no note is lost, and any deleted here come back.',
  settings: 'Its PDF settings are only on this device, and go with it.',
};

const isAskedFirst = (why: CopyStays | null): why is AskedFirst => why !== null && why in GOES_WITH_IT;

/** Why a copy stayed, for the person who asked to remove it. */
export function whyCopyStays(why: Exclude<CopyStays, AskedFirst>, name: string): string {
  switch (why) {
    case 'open':
      return `“${name}” is open, so its copy stays.`;
    case 'unsynced':
      return `“${name}” has changes here that the workspace doesn't have yet, so its copy stays.`;
    case 'files':
      return `“${name}” uses a file that your workspace doesn't have and couldn't be sent, so its copy stays. The workspace may be full.`;
    case 'unreachable':
      return `Your workspace can't be reached, so the copy of “${name}” stays: until then, it's how you open it here.`;
    case 'gone':
      return `“${name}” isn't in your workspace any more, or isn't shared with you. Its copy may be the only one, so it stays.`;
  }
}

interface OfflineCopiesProps {
  /** A copy was removed, and files with it. */
  onRemoved?: () => void;
}

/**
 * The copies of workspace documents kept on this device, the largest first.
 * Opening a document keeps one, and so does Make available offline. Each
 * workspace has its own list, also when the page is open across a switch.
 */
export function OfflineCopies(props: OfflineCopiesProps) {
  const workspaceId = useConnectionStore(() => activeWorkspaceId());
  return <WorkspaceCopies key={workspaceId} {...props} />;
}

/**
 * One status line is mounted throughout, so a screen reader hears what came of
 * a removal. The row goes with its button, so focus that was there moves to
 * that line.
 */
function WorkspaceCopies({ onRemoved }: OfflineCopiesProps) {
  const [copies, setCopies] = useState<OfflineCopy[]>(listOfflineCopies);
  const entries = useDocumentRegistry((s) => s.entries);
  const [showAll, setShowAll] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);
  const [outcome, setOutcome] = useState('');
  const list = useRef<HTMLUListElement>(null);
  const status = useRef<HTMLParagraphElement>(null);

  const remove = useCallback(
    async ({ id, name }: OfflineCopy) => {
      setRemoving(id);
      // A fresh answer each time, so the same one twice is announced twice.
      setOutcome('');
      let said = '';
      let removed = false;
      try {
        let why = await removeOfflineCopy(id);
        let agreed: Partial<Record<AskedFirst, boolean>> = {};
        while (isAskedFirst(why)) {
          const sure = await confirmDialog({
            title: `Remove the offline copy of “${name}”?`,
            message: GOES_WITH_IT[why],
            details: 'The document stays in your workspace.',
            confirmLabel: 'Remove copy',
          });
          if (!sure) break;
          agreed = { ...agreed, [why]: true };
          why = await removeOfflineCopy(id, agreed);
        }
        removed = why === null;
        if (!isAskedFirst(why)) said = why ? whyCopyStays(why, name) : `Removed the offline copy of “${name}”.`;
      } catch (error) {
        console.error('Failed to remove an offline copy:', id, error);
        said = `The offline copy of “${name}” couldn't be removed.`;
      }
      const focusGoes = removed && (list.current?.contains(document.activeElement) ?? false);
      setRemoving(null);
      setCopies(listOfflineCopies());
      setOutcome(said);
      if (focusGoes) status.current?.focus();
      if (removed) onRemoved?.();
    },
    [onRemoved],
  );

  if (copies.length === 0 && !outcome) return null;
  // Named as they're shown: after a switch of workspace, the names come later.
  const shown = (showAll ? copies : copies.slice(0, ROWS_SHOWN)).map((copy) => ({
    ...copy,
    name: entries[copy.id]?.record.name ?? copy.name,
  }));
  return (
    <div className="storage-contents">
      <h5 id="storage-copies" className="storage-contents__title">
        Offline copies ({copies.length})
      </h5>
      <ul ref={list} className="storage-contents__list" aria-labelledby="storage-copies">
        {shown.map((copy) => (
          <li key={copy.id} className="storage-contents__row">
            <span className="storage-contents__name" title={copy.name}>
              {copy.name}
            </span>
            <span className="storage-contents__size">{formatStorageSize(copy.size)}</span>
            <button
              className="storage-btn storage-contents__remove"
              aria-label={`Remove the offline copy of ${copy.name}`}
              aria-disabled={removing !== null}
              onClick={() => {
                if (removing === null) void remove(copy);
              }}
            >
              {removing === copy.id ? 'Removing…' : 'Remove'}
            </button>
          </li>
        ))}
      </ul>
      {copies.length > ROWS_SHOWN && (
        <button className="storage-contents__more" aria-expanded={showAll} onClick={() => setShowAll(!showAll)}>
          {showAll ? 'Show fewer' : `Show all ${copies.length}`}
        </button>
      )}
      <p ref={status} tabIndex={-1} role="status" className="storage-overview__status storage-overview__muted">
        {outcome}
      </p>
      <p className="storage-overview__muted">
        Workspace documents you can open offline. Removing one also frees the images and files nothing else
        here uses; the document stays in your workspace.
      </p>
    </div>
  );
}
