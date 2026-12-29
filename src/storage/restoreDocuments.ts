/**
 * Putting a backup's documents back (Settings → Backup & Restore).
 *
 * It loses nothing: a document that the backup changes back, or that a Replace
 * finds missing from it, goes to Trash as it is now. Workspace documents belong
 * to their workspace, so neither mode changes one.
 */

import type { DiagramDocument, DocumentMetadata } from '../types/Document';
import { flushAutoSaveNow, runBeforeDocumentSwitch } from '../store/autoSaveGuard';
import { isWorkspaceDocument, loadDocumentFromStorage, usePersistenceStore } from '../store/persistenceStore';
import { asPersonalCopy, useTrashStore } from '../store/trashStore';
import type { RestoreOptions } from './ArchiveTypes';
import { getTrashCount, MAX_TRASH_ITEMS, permanentlyDeleteFromTrash } from './TrashStorage';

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
  if (isWorkspaceDocument(doc.id)) return 'workspace';
  const here = loadDocumentFromStorage(doc.id);
  if (here) return JSON.stringify(here) === JSON.stringify(doc) ? 'unchanged' : 'changed';
  return doc.isRelayDocument ? 'copy' : 'added';
}

/** Of a backup's documents: how many a workspace here has, and how many come back as personal copies. */
export function workspaceDocumentsIn(documents: DiagramDocument[]): { here: number; copies: number } {
  return {
    here: documents.filter(({ id }) => isWorkspaceDocument(id)).length,
    copies: documents.filter((doc) => doc.isRelayDocument && arrivalOf(doc) === 'copy').length,
  };
}

/** This device's personal documents but these, the last edited at the end: a full Trash drops what went in first. */
function personalDocumentsBut(ids: ReadonlySet<string>): DocumentMetadata[] {
  return usePersistenceStore
    .getState()
    .getDocumentList()
    .filter(({ id }) => !ids.has(id) && !isWorkspaceDocument(id))
    .reverse();
}

/** What a Replace does to the documents on this device. */
export interface ReplacePlan {
  /** Go back to how the backup has them. What's here now goes to Trash. */
  changed: number;
  /** Aren't in the backup, and go to Trash. */
  missing: number;
  /** Trash holds only so many: how many of the oldest in it are deleted for good. */
  overflow: number;
}

export function planReplace(documents: DiagramDocument[]): ReplacePlan {
  // The open document's latest edits count too.
  flushAutoSaveNow();
  // A backup without documents says nothing about those here.
  if (documents.length === 0) return { changed: 0, missing: 0, overflow: 0 };
  const changed = documents.filter((doc) => arrivalOf(doc) === 'changed').length;
  const missing = personalDocumentsBut(new Set(documents.map(({ id }) => id))).length;
  const toTrash = changed + missing;
  return { changed, missing, overflow: toTrash > 0 ? Math.max(0, getTrashCount() + toTrash - MAX_TRASH_ITEMS) : 0 };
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
  // Finish and save what's open: its latest edits go where the document goes.
  runBeforeDocumentSwitch();
  flushAutoSaveNow();
  const { currentDocumentId: open, adoptDocument, deleteDocument, loadDocument, newDocument } = usePersistenceStore.getState();
  const outcome: RestoredDocuments = { restored: [], trashed: 0, warnings: [] };
  const bringBack = (doc: DiagramDocument) => {
    adoptDocument(doc);
    outcome.restored.push(doc);
  };

  for (const doc of documents) {
    const arrival = arrivalOf(doc);
    const choice = mode === 'replace' ? 'replace' : (conflictResolutions[`doc:${doc.id}`] ?? 'keep-existing');
    try {
      if (arrival === 'added') bringBack(doc);
      else if (arrival === 'copy') bringBack(asPersonalCopy(doc));
      else if (arrival !== 'changed' || choice === 'keep-existing') continue;
      else if (choice === 'keep-both') bringBack({ ...asPersonalCopy(doc), name: `${doc.name} (restored)` });
      else if (!putBack(doc, bringBack)) outcome.warnings.push(`“${doc.name}” stays as it is: Trash has no room for the version you have now.`);
      else outcome.trashed += 1;
    } catch (error) {
      console.error(`Failed to restore document ${doc.id}:`, error);
      outcome.warnings.push(`“${doc.name}” couldn’t be restored. This device’s storage may be full.`);
    }
  }

  // The editor still has the version that went to Trash. A document it can't
  // show (from a newer DocuShark) mustn't stay under it either: the next save
  // would write what's on screen over it.
  if (open && outcome.restored.some(({ id }) => id === open) && !loadDocument(open)) {
    newDocument(undefined, { discardOpen: true });
  }

  if (mode === 'replace' && documents.length > 0) {
    const missing = personalDocumentsBut(new Set([...documents, ...outcome.restored].map(({ id }) => id)));
    if (outcome.warnings.length > 0) {
      if (missing.length > 0) outcome.warnings.push('So the documents that aren’t in the backup were left where they are.');
    } else {
      for (const { id, name } of missing) {
        if (deleteDocument(id)) outcome.trashed += 1;
        else outcome.warnings.push(`“${name}” is still here: Trash has no room for it.`);
      }
    }
  }
  return outcome;
}

/** The backup's version in place of the one here, which goes to Trash as a copy. False when Trash can't take it. */
function putBack(doc: DiagramDocument, bringBack: (doc: DiagramDocument) => void): boolean {
  const here = loadDocumentFromStorage(doc.id);
  if (!here) return false;
  // Under an id of its own: from Trash it comes back beside the document, not over it.
  const copy = asPersonalCopy(here);
  if (!useTrashStore.getState().trashLocal(copy)) return false;
  try {
    bringBack(doc);
  } catch (error) {
    permanentlyDeleteFromTrash(copy.id);
    useTrashStore.getState().refresh();
    throw error;
  }
  return true;
}
