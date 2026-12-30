/**
 * Putting a backup's documents back (Settings → Backup & Restore).
 *
 * It loses nothing: a document that the backup changes back, or that a Replace
 * finds missing from it, goes to Trash as it is now. Workspace documents belong
 * to their workspace, so neither mode changes one.
 */

import type { DiagramDocument, DocumentMetadata } from '../types/Document';
import { isSyncedDocument } from '../types/DocumentRegistry';
import { cancelPendingAutoSave, requestSaveNow, runBeforeDocumentSwitch } from '../store/autoSaveGuard';
import { useDocumentRegistry } from '../store/documentRegistry';
import {
  asLocalDocument,
  isWorkspaceDocument,
  loadDocumentFromStorage,
  openWorkspaceDocumentId,
  usePersistenceStore,
} from '../store/persistenceStore';
import { asPersonalCopy, useTrashStore } from '../store/trashStore';
import type { RestoreOptions } from './ArchiveTypes';
import { getTrashCount, MAX_TRASH_ITEMS, permanentlyDeleteFromTrash, settleTrashMove } from './TrashStorage';

/**
 * What a document in a backup is to this device:
 * - `added`: it isn't here.
 * - `unchanged`, `changed`: a personal document here, the same as in the backup or not.
 * - `workspace`: it's in a workspace here, and stays as it is there.
 * - `copy`: it was in a workspace, and none here has it. It comes back as a
 *   personal copy under a new id, so it can't stand in for the workspace's.
 */
export type Arrival = 'added' | 'unchanged' | 'changed' | 'workspace' | 'copy';

export function arrivalOf(doc: DiagramDocument): Arrival {
  if (isInWorkspaceHere(doc.id)) return 'workspace';
  const here = loadDocumentFromStorage(doc.id);
  // A workspace's copy that no list shows (signed out, say) is nobody's to see, and stays.
  if (!here || here.isRelayDocument) return here || doc.isRelayDocument ? 'copy' : 'added';
  return isSameDocument(here, doc) ? 'unchanged' : 'changed';
}

/** Whether it's among the workspace documents the app lists, or open as one. */
function isInWorkspaceHere(id: string): boolean {
  const record = useDocumentRegistry.getState().getRecord(id);
  return (record !== undefined && isSyncedDocument(record)) || openWorkspaceDocumentId() === id;
}

/** As this device would keep them: a restored document has fields of its own that the backup's hasn't. */
function isSameDocument(a: DiagramDocument, b: DiagramDocument): boolean {
  return JSON.stringify(asLocalDocument(a)) === JSON.stringify(asLocalDocument(b));
}

/** Of a backup's documents: how many a workspace here has, and how many come back as personal copies. */
export function workspaceDocumentsIn(documents: DiagramDocument[]): { here: number; copies: number } {
  const arrivals = documents.map(arrivalOf);
  return {
    here: arrivals.filter((arrival) => arrival === 'workspace').length,
    copies: arrivals.filter((arrival) => arrival === 'copy').length,
  };
}

/** This device's personal documents but these. */
function personalDocumentsBut(ids: ReadonlySet<string>): DocumentMetadata[] {
  return usePersistenceStore
    .getState()
    .getDocumentList()
    .filter(({ id }) => !ids.has(id) && !isWorkspaceDocument(id));
}

/** Save what's open. False when it couldn't be saved: only the editor has the latest edits then. */
function saveWhatIsOpen(): boolean {
  if (usePersistenceStore.getState().isDirty) requestSaveNow();
  return !usePersistenceStore.getState().isDirty;
}

/** What a Replace does to the documents on this device. */
export interface ReplacePlan {
  /** Go back to how the backup has them. What's here now goes to Trash. */
  changed: number;
  /** Aren't in the backup, and go to Trash. */
  missing: number;
  /** Trash holds only so many. Deleted for good: this many of those in it now, from the oldest… */
  dropped: number;
  /** …and, when that isn't enough, this many of those that go there, from the one edited longest ago. */
  droppedToo: number;
}

export function planReplace(documents: DiagramDocument[]): ReplacePlan {
  // The open document's latest edits count too. What still waits for an Undo
  // goes on waiting: the answer may be no.
  saveWhatIsOpen();
  // A backup without documents says nothing about those here.
  if (documents.length === 0) return { changed: 0, missing: 0, dropped: 0, droppedToo: 0 };
  const changed = documents.filter((doc) => arrivalOf(doc) === 'changed').length;
  const missing = personalDocumentsBut(new Set(documents.map(({ id }) => id))).length;
  const inTrash = getTrashCount();
  const over = changed + missing > 0 ? Math.max(0, inTrash + changed + missing - MAX_TRASH_ITEMS) : 0;
  const dropped = Math.min(over, inTrash);
  return { changed, missing, dropped, droppedToo: over - dropped };
}

export interface RestoredDocuments {
  /** Those now here from the backup, under the ids they have here. */
  restored: DiagramDocument[];
  /** How many went to Trash. */
  trashed: number;
  warnings: string[];
}

/** Not interrupted by anything (no `await`), so nothing saves or edits a document halfway. */
export function restoreDocuments(
  documents: DiagramDocument[],
  { mode, conflictResolutions }: Pick<RestoreOptions, 'mode' | 'conflictResolutions'>,
): RestoredDocuments {
  runBeforeDocumentSwitch();
  const saved = saveWhatIsOpen();
  const { currentDocumentId: open, adoptDocument, deleteDocument, loadDocument, newDocument } = usePersistenceStore.getState();
  const unsaved = saved ? null : open;
  const outcome: RestoredDocuments = { restored: [], trashed: 0, warnings: [] };
  const warn = (warning: string) => outcome.warnings.push(warning);
  const bringBack = (doc: DiagramDocument) => {
    adoptDocument(doc);
    outcome.restored.push(doc);
  };

  // A full Trash drops the last in its list: of those that go there now, the ones edited longest ago.
  const inTrash: { id: string; modifiedAt: number }[] = [];
  const editedAfter = (modifiedAt: number) => new Set(inTrash.filter((d) => d.modifiedAt > modifiedAt).map(({ id }) => id));

  /** The backup's version in place of the one here, which goes to Trash as a copy. False when Trash can't take it. */
  const putBack = (doc: DiagramDocument, here: DiagramDocument): boolean => {
    // Under an id of its own, the version in Trash leaves the document its collection.
    const copy = asPersonalCopy(here);
    const { trashLocal, refresh } = useTrashStore.getState();
    if (!trashLocal(copy, { behind: editedAfter(here.modifiedAt), pending: true })) return false;
    try {
      bringBack(doc);
    } catch (error) {
      permanentlyDeleteFromTrash(copy.id);
      refresh();
      throw error;
    }
    settleTrashMove(copy.id);
    refresh();
    inTrash.push({ id: copy.id, modifiedAt: here.modifiedAt });
    outcome.trashed += 1;
    return true;
  };

  for (const doc of documents) {
    const stored = arrivalOf(doc);
    // What's stored can be the backup's version while the editor has edits that found no room.
    const arrival = stored === 'unchanged' && doc.id === unsaved ? 'changed' : stored;
    const choice = mode === 'replace' ? 'replace' : (conflictResolutions[`doc:${doc.id}`] ?? 'keep-existing');
    if (arrival === 'unchanged' || arrival === 'workspace' || (arrival === 'changed' && choice === 'keep-existing')) continue;
    try {
      if (arrival === 'copy') bringBack(asPersonalCopy(doc));
      else if (arrival === 'changed' && choice === 'keep-both') bringBack({ ...asPersonalCopy(doc), name: `${doc.name} (restored)` });
      else if (doc.id === unsaved) warn(`“${doc.name}” stays as it is: your latest edits to it couldn’t be saved.`);
      else if (arrival === 'added') bringBack(doc);
      else if (!putBack(doc, loadDocumentFromStorage(doc.id)!)) {
        warn(`“${doc.name}” stays as it is: Trash has no room for the version you have now.`);
      }
    } catch (error) {
      console.error(`Failed to restore document ${doc.id}:`, error);
      warn(`“${doc.name}” couldn’t be restored. This device’s storage may be full.`);
    }
  }

  // The editor still has the version that went to Trash, and nothing may save
  // it over the one that came back, as opening a document would do first. One
  // the editor can't show (from a newer DocuShark) mustn't stay under it either.
  if (open && outcome.restored.some(({ id }) => id === open)) {
    cancelPendingAutoSave();
    if (!loadDocument(open)) newDocument(undefined, { discardOpen: true });
  }

  if (mode === 'replace' && documents.length > 0) {
    const missing = personalDocumentsBut(new Set([...documents, ...outcome.restored].map(({ id }) => id)));
    if (outcome.warnings.length > 0) {
      if (missing.length > 0) warn('So the documents that aren’t in the backup were left where they are.');
    } else {
      for (const { id, name, modifiedAt } of missing) {
        if (id === unsaved) warn(`“${name}” is still here: your latest edits to it couldn’t be saved.`);
        else if (!deleteDocument(id, { behind: editedAfter(modifiedAt) })) warn(`“${name}” is still here: Trash has no room for it.`);
        else {
          inTrash.push({ id, modifiedAt });
          outcome.trashed += 1;
        }
      }
    }
  }
  return outcome;
}
