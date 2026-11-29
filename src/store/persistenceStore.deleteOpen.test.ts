/**
 * Deleting the open document (DSK-292).
 *
 * Since DSK-260, `newDocument()` saves the open document before switching to
 * a new one. Deleting the open document switches through it, so the save
 * wrote the deleted document back under its own id: it stayed in the list
 * and was in the Trash as well. These tests run the real stores, with a
 * stand-in for the autosave hook: an edit leaves a save pending, and the
 * flush runs it, as `useAutoSave` does.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { usePersistenceStore, saveDocumentToStorage } from './persistenceStore';
import { registerAutoSaveCancel, registerAutoSaveFlush } from './autoSaveGuard';
import { useDocumentStore } from './documentStore';
import { useTrashStore } from './trashStore';
import { DOCUMENT_VERSION } from '../types/Document';
import type { DiagramDocument } from '../types/Document';
import type { RectangleShape } from '../shapes/Shape';
import '../shapes/Rectangle';

const ID = 'doc-delete-open';

let pending = false;

function localDoc(): DiagramDocument {
  return {
    id: ID,
    name: 'Delete me',
    pages: { p1: { id: 'p1', name: 'Page 1', shapes: {}, shapeOrder: [], createdAt: 1, modifiedAt: 2 } },
    pageOrder: ['p1'],
    activePageId: 'p1',
    createdAt: 1,
    modifiedAt: 2,
    version: DOCUMENT_VERSION,
    richTextPages: {
      pageOrder: ['rt-1'],
      pages: { 'rt-1': { id: 'rt-1', name: 'Notes', content: '<p>Some writing</p>', order: 0, createdAt: 1, modifiedAt: 2 } },
      activePageId: 'rt-1',
    },
  } as DiagramDocument;
}

/** An edit the autosave hasn't saved yet. */
function editUnsaved(shapeId: string): void {
  const shape: RectangleShape = {
    id: shapeId, type: 'rectangle', x: 0, y: 0, width: 100, height: 60, rotation: 0, opacity: 1,
    locked: false, visible: true, fill: '#4a90d9', stroke: '#2c5282', strokeWidth: 2, cornerRadius: 0,
  };
  useDocumentStore.getState().addShape(shape);
  pending = true;
}

const liveCopy = () => localStorage.getItem(`docushark-doc-${ID}`);
const trashCopy = () => localStorage.getItem(`docushark-trash-doc-${ID}`);

beforeEach(() => {
  localStorage.clear();
  useTrashStore.setState({ items: [] });
  pending = false;
  registerAutoSaveFlush(() => {
    if (!pending) return;
    pending = false;
    usePersistenceStore.getState().saveDocument();
  });
  registerAutoSaveCancel(() => {
    pending = false;
  });
  saveDocumentToStorage(localDoc());
  expect(usePersistenceStore.getState().loadDocument(ID)).toBe(true);
});

afterEach(() => {
  registerAutoSaveFlush(() => {});
  registerAutoSaveCancel(() => {});
});

describe('deleting the open document', () => {
  it('moves it to the Trash once and out of the list', () => {
    editUnsaved('s1');
    usePersistenceStore.getState().deleteDocument(ID);

    expect(liveCopy()).toBeNull();
    expect(usePersistenceStore.getState().documents[ID]).toBeUndefined();
    expect(usePersistenceStore.getState().currentDocumentId).not.toBe(ID);
    expect(useTrashStore.getState().items.filter((item) => item.id === ID)).toHaveLength(1);
  });

  it('leaves without saving even if a save is pending again after the Trash copy', () => {
    // A save that comes due again after the flush (for example, one the save
    // itself schedules) must not run on the way out.
    let rearm = true;
    registerAutoSaveFlush(() => {
      if (!pending) return;
      pending = false;
      usePersistenceStore.getState().saveDocument();
      if (rearm) {
        rearm = false;
        pending = true;
      }
    });
    editUnsaved('s1');
    usePersistenceStore.getState().deleteDocument(ID);
    expect(liveCopy()).toBeNull();
  });

  it('puts the edits still waiting to be saved in the Trash copy', () => {
    editUnsaved('s-unsaved');
    usePersistenceStore.getState().deleteDocument(ID);
    expect(trashCopy()).toContain('s-unsaved');
  });

  it('leaves no copy when deleted permanently', () => {
    editUnsaved('s1');
    usePersistenceStore.getState().permanentlyDeleteDocument(ID);
    expect(liveCopy()).toBeNull();
    expect(usePersistenceStore.getState().documents[ID]).toBeUndefined();
  });
});

describe('newDocument', () => {
  it('drops a pending save when the open document was deleted', () => {
    editUnsaved('s1');
    const save = vi.spyOn(usePersistenceStore.getState(), 'saveDocument');
    usePersistenceStore.getState().newDocument(undefined, { discardOpen: true });
    expect(save).not.toHaveBeenCalled();
    expect(pending).toBe(false);
    save.mockRestore();
  });

  it('still saves the open document before switching otherwise (control, DSK-260)', () => {
    editUnsaved('s-kept');
    usePersistenceStore.getState().newDocument();
    expect(liveCopy()).toContain('s-kept');
  });
});
