/**
 * Whiteboard notes in a workspace document don't sync: the ones to keep are on
 * the device they were written on, however the document comes back. Through the
 * real stores and the real autosave; the workspace, this device's offline
 * copies and the sync engine are stood in for.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';

const offline = vi.hoisted(() => new Map<string, string>());
vi.mock('../storage/RelayDocumentCache', () => ({
  RelayDocumentCache: {
    get: async (_workspace: string, id: string) => (offline.has(id) ? JSON.parse(offline.get(id)!) : null),
    put: async (doc: { id: string }) => void offline.set(doc.id, JSON.stringify(doc)),
    getMeta: () => null,
    list: () => [],
    getCachedIds: () => [...offline.keys()],
    has: (_workspace: string, id: string) => offline.has(id),
    remove: async (_workspace: string, id: string) => void offline.delete(id),
  },
}));
vi.mock('../collaboration/ensureCollabSession', () => ({
  ensureCollabSessionForDoc: async (id: string) => {
    const { useCollaborationStore } = await import('../collaboration/collaborationStore');
    useCollaborationStore.setState({ isActive: true, config: { documentId: id } } as never);
  },
}));

import { useAutoSave } from '../hooks/useAutoSave';
import { openDocumentById } from '../services/openDocument';
import type { DiagramDocument } from '../types/Document';
import { useCollaborationStore } from '../collaboration/collaborationStore';
import { withAutoSaveSuppressed } from './autoSaveGuard';
import { useConnectionStore } from './connectionStore';
import { useDocumentRegistry } from './documentRegistry';
import { loadDocumentFromStorage, reattachAwaitingRelayDocument, saveDocumentToStorage, usePersistenceStore } from './persistenceStore';
import { strandRefusedWork, useRelayDocumentStore, type DocumentProvider } from './relayDocumentStore';
import { useWhiteboardStore } from './whiteboardStore';
import { MAX_DELETED_NOTES, mergeNotes, notesByKey } from '../types/Whiteboard';
import { mayBeElsewhere } from './notesElsewhere';
import { DocumentTransferService } from '../services/DocumentTransferService';
import { recoverFromTrash } from '../storage/TrashStorage';

const SENT = 'sent when it moved to the workspace';
const workspace = new Map<string, DiagramDocument>();
let arrival: Promise<void>;

/** The notes a document moved to the workspace with, each as it was at that time. */
type Sent = [id: string, content: string, writtenAt: number][];
/** The notes deleted before it moved there, and when. */
type Deleted = Record<string, number>;
const document = (id: string, modifiedAt: number, sent: Sent, deletedNotes?: Deleted): DiagramDocument =>
  ({
    id, name: id, version: 1, createdAt: 1, modifiedAt, isRelayDocument: true, activePageId: 'p1', pageOrder: ['p1'],
    pages: { p1: { id: 'p1', name: 'P1', shapes: {}, shapeOrder: [], createdAt: 0, modifiedAt } },
    whiteboard: {
      boards: {
        b: {
          id: 'b', name: 'Board 1', createdAt: 1, noteOrder: sent.map(([note]) => note),
          notes: Object.fromEntries(sent.map(([note, content, at]) => [note, { id: note, content, x: 0, y: 0, width: 1, height: 1, color: '#fff', zIndex: 1, createdAt: at, modifiedAt: at }])),
        },
      },
      boardOrder: ['b'], activeBoardId: 'b', isVisible: false, ...(deletedNotes && { deletedNotes }),
    },
  }) as unknown as DiagramDocument;

/** What the workspace holds: the notes a document had when it moved there, whatever is written since. */
function publish(id: string, modifiedAt: number, sent: Sent = [['n', SENT, 1]], deleted?: Deleted): void {
  workspace.set(id, document(id, modifiedAt, sent, deleted));
  const listed = [...workspace.values()];
  useRelayDocumentStore.setState({
    relayDocuments: Object.fromEntries(listed.map((d) => [d.id, { id: d.id, name: d.name, modifiedAt: d.modifiedAt } as never])),
  });
  useDocumentRegistry.setState({
    entries: Object.fromEntries(
      listed.map((d) => [d.id, { record: { id: d.id, name: d.name, type: 'remote', relayId: 'r', permission: 'owner', syncState: 'synced', modifiedAt: d.modifiedAt }, isLoading: false }]),
    ),
  } as never);
}

const write = (text: string) => {
  const { addNote, setNoteContent } = useWhiteboardStore.getState();
  setNoteContent(addNote(10, 10), text);
};
type Boards = Record<string, { notes: Record<string, { content: string }> }>;
const contents = (boards: Boards = {}) => Object.values(boards).flatMap((b) => Object.values(b.notes).map((n) => n.content));
const shown = () => contents(useWhiteboardStore.getState().boards as Boards);
const saved = (id: string) => contents(loadDocumentFromStorage(id)?.whiteboard?.boards as Boards);
const autosave = () => vi.advanceTimersByTimeAsync(5000);

function Autosave() {
  useAutoSave();
  return null;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  localStorage.clear();
  offline.clear();
  workspace.clear();
  usePersistenceStore.setState({ currentDocumentId: null, documents: {}, isDirty: false, autoSaveEnabled: true, isAwaitingRelayLoad: false, relayDocContentPending: false });
  useRelayDocumentStore.setState({ documentCache: {}, relayDocuments: {}, loadingDocs: new Set() });
  arrival = Promise.resolve();
  const getDocument = async (id: string) => {
    await arrival;
    return { document: structuredClone(workspace.get(id)!), serverVersion: 1 };
  };
  useRelayDocumentStore.getState().setProvider({ getDocument } as unknown as DocumentProvider);
  useCollaborationStore.setState({ isActive: false, config: null } as never);
  useConnectionStore.setState({ status: 'disconnected', host: null } as never);
  publish('x', 100);
  publish('y', 100);
  render(<Autosave />);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Write a note in `x`, let it save, and go to another document. */
async function writeAndLeave(): Promise<void> {
  await openDocumentById('x');
  expect(shown()).toEqual([SENT]);
  write('written here');
  await autosave();
  await openDocumentById('y');
}

it.each([
  ['the workspace has nothing newer', () => {}],
  ['the workspace has a newer copy', () => publish('x', Date.now() + 60_000)],
  [
    'the offline copy was dropped to make room',
    () => {
      useRelayDocumentStore.setState({ documentCache: {} });
      offline.delete('x');
      publish('x', Date.now() + 60_000);
    },
  ],
])('keeps the notes written here when the document is opened again and %s', async (_case, meanwhile) => {
  await writeAndLeave();
  meanwhile();
  await openDocumentById('x');
  await autosave();
  expect(shown()).toEqual([SENT, 'written here']);
  expect(saved('x')).toEqual([SENT, 'written here']);
});

it.each([
  ['saved', true],
  ['not saved, as autosave is off', false],
])('keeps a note written while a newer copy is on its way: %s', async (_case, autoSaveEnabled) => {
  await openDocumentById('x');
  await autosave();
  usePersistenceStore.setState({ autoSaveEnabled });
  // The app starts again on the stored copy, and fetches the newer one.
  useRelayDocumentStore.setState({ documentCache: {} });
  publish('x', Date.now() + 60_000);
  usePersistenceStore.setState({ isAwaitingRelayLoad: true });
  let arrive!: () => void;
  arrival = new Promise((resolve) => (arrive = resolve));
  const reattached = reattachAwaitingRelayDocument();
  await vi.advanceTimersByTimeAsync(500);
  write('written meanwhile');
  await vi.advanceTimersByTimeAsync(500);
  arrive();
  await reattached;
  await autosave();
  expect(shown()).toEqual([SENT, 'written meanwhile']);
  expect(saved('x')).toEqual([SENT, 'written meanwhile']);
});

it('saves and sends a note that was changed while the save before it was on its way', async () => {
  await openDocumentById('x');
  await autosave();
  // Without a live session the whole document is sent, and the answer takes a while.
  useCollaborationStore.setState({ isActive: false, config: null } as never);
  useConnectionStore.setState({ status: 'authenticated', host: { address: 'r' } } as never);
  const sent: string[][] = [];
  const answers: (() => void)[] = [];
  const saveDocument = async (doc: DiagramDocument) => {
    sent.push(contents(doc.whiteboard!.boards as Boards));
    await new Promise<void>((resolve) => answers.push(resolve));
    return { newVersion: sent.length + 1 };
  };
  useRelayDocumentStore.getState().setProvider({ saveDocument } as unknown as DocumentProvider);

  write('first');
  await autosave();
  expect(sent).toEqual([[SENT, 'first']]);
  write('second');
  answers[0]!();
  await autosave();
  expect(sent).toEqual([[SENT, 'first'], [SENT, 'first', 'second']]);
  expect(saved('x')).toEqual([SENT, 'first', 'second']);
  expect(usePersistenceStore.getState().isDirty).toBe(false);
});

it('takes the notes the document was sent with where there are none here', async () => {
  // Never opened on this device; and started again with no copy of it, only its name.
  await openDocumentById('x');
  expect(shown()).toEqual([SENT]);

  localStorage.clear();
  offline.clear();
  useRelayDocumentStore.setState({ documentCache: {} });
  publish('x', Date.now() + 60_000);
  useWhiteboardStore.getState().loadSnapshot({ boards: {}, boardOrder: [], activeBoardId: null, isVisible: false });
  usePersistenceStore.setState({ currentDocumentId: 'x', isDirty: false, isAwaitingRelayLoad: true, relayDocContentPending: true });
  await reattachAwaitingRelayDocument();
  expect(shown()).toEqual([SENT]);
});

describe('notes sent by another device: the document went to Personal there, and back', () => {
  const later = () => Date.now() + 60_000;

  it('come in, beside those written here', async () => {
    await writeAndLeave();
    publish('x', later(), [['n', SENT, 1], ['m', 'written there', Date.now()]]);
    await openDocumentById('x');
    expect(shown()).toEqual([SENT, 'written here', 'written there']);
  });

  it('come in even when they were written before this device last saved the document', async () => {
    const writtenAt = Date.now();
    await vi.advanceTimersByTimeAsync(1000);
    await writeAndLeave();
    publish('x', later(), [['n', SENT, 1], ['m', 'written there', writtenAt]]);
    await openDocumentById('x');
    expect(shown()).toContain('written there');
  });

  it('are the ones to keep where they were changed last', async () => {
    await openDocumentById('x');
    await openDocumentById('y');
    publish('x', later(), [['n', 'corrected there', Date.now()]]);
    await openDocumentById('x');
    expect(shown()).toEqual(['corrected there']);
  });

  it('go along when the document moves to Personal here, which deletes the workspace’s copy', async () => {
    await writeAndLeave();
    publish('x', later(), [['n', SENT, 1], ['m', 'written there', Date.now()]]);
    const service = new DocumentTransferService({
      loadDocument: loadDocumentFromStorage, saveDocument: saveDocumentToStorage, getCurrentUser: () => ({ id: 'u', displayName: 'U' }),
      saveToHost: async () => {}, deleteFromHost: async () => {}, isAuthenticated: () => true, updateMetadata: () => {},
      isOnHost: async () => false, removeDocument: () => {}, restorePersonal: () => {}, workspace: () => 'ws1', takeBackFromHost: async () => {}, goOnUnderAnotherId: () => {},
      openDocument: async (id) => usePersistenceStore.getState().loadRemoteDocument(await useRelayDocumentStore.getState().loadRelayDocument(id)),
      takeWhole: async (id) => loadDocumentFromStorage(id)!,
    });
    const { document: personal } = await service.transferToPersonal('x');
    expect(contents(personal!.whiteboard!.boards as Boards)).toEqual([SENT, 'written here', 'written there']);
  });
});

it('takes the newer of two notes when this device’s copy is an old backup', async () => {
  saveDocumentToStorage({ ...document('x', 50, [['n', 'as it was backed up', 50]]), isRelayDocument: false });
  publish('x', 100, [['n', 'corrected, then moved', 90]]);
  await openDocumentById('x');
  expect(shown()).toEqual(['corrected, then moved']);
});

it.each([
  ['a note', () => useWhiteboardStore.getState().deleteNote('n')],
  ['every note', () => useWhiteboardStore.getState().clear()],
])('doesn’t bring back %s deleted here', async (_case, remove) => {
  await openDocumentById('x');
  remove();
  expect(shown()).toEqual([]);
  await autosave();
  await openDocumentById('y');
  publish('x', Date.now() + 60_000);
  await openDocumentById('x');
  expect(shown()).toEqual([]);
  // Nor when the app starts again in between.
  useWhiteboardStore.getState().reset();
  usePersistenceStore.setState({ currentDocumentId: null });
  useRelayDocumentStore.setState({ documentCache: {} });
  publish('x', Date.now() + 120_000);
  await openDocumentById('x');
  expect(shown()).toEqual([]);
});

describe('a note deleted on one device, and still in the other’s copy', () => {
  const later = () => Date.now() + 60_000;
  const deletedNotes = (id: string) => loadDocumentFromStorage(id)!.whiteboard!.deletedNotes;

  it('comes back when it was changed there after it was deleted here, and isn’t taken as deleted again', async () => {
    await openDocumentById('x');
    useWhiteboardStore.getState().deleteNote('n');
    await autosave();
    expect(deletedNotes('x')).toEqual({ 'b/n': expect.any(Number) });
    await openDocumentById('y');
    publish('x', later(), [['n', 'worked on there since', Date.now()]]);
    await openDocumentById('x');
    await autosave();
    expect(shown()).toEqual(['worked on there since']);
    expect(saved('x')).toEqual(['worked on there since']);
    expect(deletedNotes('x')).toBeUndefined();
  });

  it('goes here too when it was deleted there', async () => {
    await writeAndLeave();
    publish('x', later(), [], { 'b/n': Date.now() });
    await openDocumentById('x');
    await autosave();
    expect(shown()).toEqual(['written here']);
    expect(saved('x')).toEqual(['written here']);
    // It's in the copies that go on from here.
    expect(deletedNotes('x')).toEqual({ 'b/n': expect.any(Number) });
  });

  it('stays here when it was changed here after it was deleted there', async () => {
    await openDocumentById('x');
    const deletedThere = Date.now();
    await vi.advanceTimersByTimeAsync(1000);
    useWhiteboardStore.getState().setNoteContent('n', 'worked on here since');
    await autosave();
    await openDocumentById('y');
    publish('x', later(), [], { 'b/n': deletedThere });
    await openDocumentById('x');
    expect(shown()).toEqual(['worked on here since']);
  });

  it('isn’t brought back by an old backup on this device', async () => {
    saveDocumentToStorage({ ...document('x', 50, [['n', SENT, 1], ['m', 'also backed up', 1]]), isRelayDocument: false });
    publish('x', 100, [['m', 'also backed up', 1]], { 'b/n': 60 });
    await openDocumentById('x');
    expect(shown()).toEqual(['also backed up']);
  });

  it.each([
    ['goes from the screen when another tab deleted it', () => {}, []],
    ['stays on the screen when it was changed there after another tab deleted it', () => useWhiteboardStore.getState().setNoteContent('n', 'still at it'), ['still at it']],
  ])('%s, and this one loads the document again', async (_case, meanwhile, expected) => {
    await openDocumentById('x');
    saveDocumentToStorage({ ...loadDocumentFromStorage('x')!, whiteboard: document('x', 1, [], { 'b/n': Date.now() }).whiteboard! });
    await vi.advanceTimersByTimeAsync(10);
    withAutoSaveSuppressed(meanwhile);
    // Nothing newer in the workspace: this tab's own copy, from before the other's.
    usePersistenceStore.getState().loadRemoteDocument(await useRelayDocumentStore.getState().loadRelayDocument('x'));
    expect(shown()).toEqual(expected);
    expect(saved('x')).toEqual(expected);
  });
});

it.each<[string, object, boolean]>([
  ['the order of a board’s notes', { noteOrder: null }, true],
  ['a board’s notes', { notes: null }, false],
])('opens a document with nothing stored for %s, as a file written by hand can have', async (_case, part, hasNotes) => {
  await writeAndLeave();
  publish('x', Date.now() + 60_000, [['m', 'written there', 1]]);
  Object.assign(workspace.get('x')!.whiteboard!.boards['b']!, part);
  await openDocumentById('x');
  expect(usePersistenceStore.getState().currentDocumentId).toBe('x');
  expect(shown()).toEqual([SENT, 'written here', ...(hasNotes ? ['written there'] : [])]);
  await openDocumentById('y');

  // Now it's this device's copy that has nothing there.
  const stored = document('x', 1, [['n', SENT, 1]]);
  Object.assign(stored.whiteboard!.boards['b']!, part);
  saveDocumentToStorage(stored);
  publish('x', Date.now() + 120_000, [['m', 'written there', 1]]);
  await openDocumentById('x');
  expect(usePersistenceStore.getState().currentDocumentId).toBe('x');
  expect(shown()).toEqual([...(hasNotes ? [SENT] : []), 'written there']);
});

describe('a note deleted here that the workspace still has, with more deleted since than a document remembers', () => {
  const later = () => Date.now() + 60_000;
  const remembered = (id: string) => Object.keys(loadDocumentFromStorage(id)!.whiteboard!.deletedNotes!);
  /** Notes written and deleted here, one after the other, each at its own time. */
  const writeAndDelete = (count: number) => {
    for (let i = 0; i < count; i++) {
      vi.advanceTimersByTime(1);
      const { addNote, deleteNote } = useWhiteboardStore.getState();
      deleteNote(addNote(0, 0));
    }
  };

  it('doesn’t come back when the others were deleted elsewhere', async () => {
    await openDocumentById('x');
    useWhiteboardStore.getState().deleteNote('n');
    await autosave();
    const theirs = Object.fromEntries(Array.from({ length: MAX_DELETED_NOTES }, (_, i) => [`b/there${i}`, Date.now() + i]));
    // Each opening is from a newer copy, which has the note as well.
    for (let opening = 0; opening < 3; opening++) {
      await openDocumentById('y');
      publish('x', later() + opening, [['n', SENT, 1]], theirs);
      await openDocumentById('x');
      expect(shown()).toEqual([]);
    }
  });

  it('doesn’t come back when the others were written and deleted here, of which only the latest are remembered', async () => {
    await openDocumentById('x');
    useWhiteboardStore.getState().deleteNote('n');
    writeAndDelete(MAX_DELETED_NOTES + 5);
    await autosave();
    expect(remembered('x')).toHaveLength(MAX_DELETED_NOTES + 1);
    expect(remembered('x')).toContain('b/n');
    await openDocumentById('y');
    publish('x', later());
    await openDocumentById('x');
    expect(shown()).toEqual([]);
    expect(remembered('x')).toHaveLength(MAX_DELETED_NOTES + 1);
  });

  it('doesn’t come back when the document was sent there with it, after this device last looked', async () => {
    await openDocumentById('x');
    write('sent later');
    await autosave();
    // As moving a document to the workspace does it.
    const sent = loadDocumentFromStorage('x')!;
    useRelayDocumentStore.getState().setProvider({ saveDocument: async () => ({ newVersion: 2 }) } as unknown as DocumentProvider);
    await useRelayDocumentStore.getState().saveToHost(sent);
    useWhiteboardStore.getState().clear();
    writeAndDelete(MAX_DELETED_NOTES + 5);
    await autosave();
    expect(mergeNotes(sent.whiteboard, loadDocumentFromStorage('x')!.whiteboard)!.boards['b']!.notes).toEqual({});
  });

  it('doesn’t come back from the copy this device opens the document from, where only this device had it', async () => {
    await writeAndLeave();
    publish('x', later(), []);
    await openDocumentById('x');
    expect(shown()).toEqual([SENT, 'written here']);
    useWhiteboardStore.getState().clear();
    writeAndDelete(MAX_DELETED_NOTES + 5);
    await openDocumentById('y');
    // Nothing newer in the workspace: this is the copy made at the last opening.
    await openDocumentById('x');
    expect(shown()).toEqual([]);
  });

  it('doesn’t come back from the copy the list of documents keeps, which has the notes written here', async () => {
    await writeAndLeave();
    // From memory this time, so the note comes from the copy stored here.
    await openDocumentById('x');
    expect(shown()).toEqual([SENT, 'written here']);
    useWhiteboardStore.getState().clear();
    writeAndDelete(MAX_DELETED_NOTES + 5);
    await autosave();
    // Signed out, only the copies on this device are left to open it from.
    usePersistenceStore.getState().newDocument();
    useRelayDocumentStore.getState().setProvider(null);
    useRelayDocumentStore.getState().clearRelayDocuments();
    await openDocumentById('x');
    expect(usePersistenceStore.getState().currentDocumentId).toBe('x');
    expect(shown()).toEqual([]);
  });

  it('counts as elsewhere once the offline copy has it, which gets the notes written here', async () => {
    await openDocumentById('x');
    write('written here');
    await autosave();
    const mine = notesByKey(loadDocumentFromStorage('x')!.whiteboard);
    useRelayDocumentStore.setState({ documentCache: {} });
    publish('x', later());
    await useRelayDocumentStore.getState().loadRelayDocument('x');
    expect(Object.keys(mine)).toHaveLength(2);
    expect(Object.keys(mine).every((key) => mayBeElsewhere('x', key))).toBe(true);
    expect(mayBeElsewhere('x', 'b/never-there')).toBe(false);
  });

  it('counts as elsewhere while a copy the document is opened from still has it', async () => {
    await openDocumentById('x');
    write('deleted here');
    const deleted = Object.keys(useWhiteboardStore.getState().boards['b']!.notes).find((id) => id !== 'n')!;
    useWhiteboardStore.getState().deleteNote(deleted);
    await autosave();
    expect(mayBeElsewhere('x', `b/${deleted}`)).toBe(false);
    usePersistenceStore.getState().loadRemoteDocument(document('x', later(), [['n', SENT, 1], [deleted, 'deleted here', 1]]));
    expect(shown()).toEqual([SENT]);
    expect(mayBeElsewhere('x', `b/${deleted}`)).toBe(true);
  });

  it('is remembered with all the others while this session hasn’t seen which the workspace has', async () => {
    // Opened from the copies on this device, as at a start without a connection.
    const copy = document('never-fetched', later(), [['n', SENT, 1]]);
    saveDocumentToStorage(copy);
    offline.set(copy.id, JSON.stringify(copy));
    publish(copy.id, 100);
    await openDocumentById(copy.id);
    useWhiteboardStore.getState().deleteNote('n');
    writeAndDelete(MAX_DELETED_NOTES + 5);
    await autosave();
    expect(remembered(copy.id)).toHaveLength(MAX_DELETED_NOTES + 6);
  });
});

describe('whether the whiteboard is open', () => {
  const isOpen = () => useWhiteboardStore.getState().isVisible;
  const says = (id: string, isVisible: boolean) => Object.assign(workspace.get(id)!.whiteboard!, { isVisible });
  /** The connection comes back, with a newer copy in the workspace. */
  const reattach = async (isVisible: boolean) => {
    publish('x', Date.now() + 60_000);
    says('x', isVisible);
    useRelayDocumentStore.setState({ documentCache: {} });
    usePersistenceStore.setState({ isAwaitingRelayLoad: true });
    await reattachAwaitingRelayDocument();
  };

  it('isn’t taken from the workspace’s copy, and isn’t stored in the copies here', async () => {
    says('x', true);
    await openDocumentById('x');
    expect(isOpen()).toBe(false);

    useWhiteboardStore.getState().setVisibility(true);
    const stored = () => [loadDocumentFromStorage('x'), JSON.parse(offline.get('x')!)].map((copy) => copy.whiteboard.isVisible);
    await reattach(true);
    expect(stored()).toEqual([false, false]);
    write('written with it open');
    await autosave();
    expect(stored()).toEqual([false, false]);
  });

  it('stays as it is when the document on screen is loaded again', async () => {
    await openDocumentById('x');
    await reattach(true);
    expect(isOpen()).toBe(false);
    useWhiteboardStore.getState().setVisibility(true);
    await reattach(false);
    expect(isOpen()).toBe(true);
  });

  it('starts closed in another document', async () => {
    await openDocumentById('x');
    useWhiteboardStore.getState().setVisibility(true);
    await openDocumentById('y');
    expect(isOpen()).toBe(false);
  });
});

it('keeps this device’s notes in the copy that goes to Trash', async () => {
  await writeAndLeave();
  // The offline copy is refreshed from the workspace, then a colleague deletes the document.
  publish('x', Date.now() + 60_000);
  useRelayDocumentStore.setState({ documentCache: {} });
  await useRelayDocumentStore.getState().loadRelayDocument('x');
  useRelayDocumentStore.getState().strandOrDemoteDeletedDoc('x', 'a-colleague');
  await vi.advanceTimersByTimeAsync(100);
  expect(contents(recoverFromTrash('x').document!.whiteboard!.boards as Boards)).toEqual([SENT, 'written here']);
});

describe('the copy that goes to Trash has the notes written here, when the copy it’s made from doesn’t', () => {
  const { strandOrDemoteDeletedDoc, trashRelayDocument } = useRelayDocumentStore.getState();
  const deletedByColleague = async () => strandOrDemoteDeletedDoc('x', 'a-colleague');
  const movedToTrash = async () => {
    useRelayDocumentStore.getState().setProvider({ deleteDocument: async () => {} } as unknown as DocumentProvider);
    await trashRelayDocument('x');
  };
  /** The copy in memory, as it came from the workspace, says it's later than the save here. */
  const clockBehind = async () => {
    publish('x', Date.now() + 60_000);
    await writeAndLeave();
  };
  const openAgain = async () => {
    await writeAndLeave();
    await openDocumentById('x');
  };
  /** An older version kept only the workspace's notes in the offline copy. */
  const oldOfflineCopy = async () => {
    await writeAndLeave();
    offline.set('x', JSON.stringify(document('x', Date.now() + 60_000, [['n', SENT, 1]])));
  };

  it.each<[string, () => Promise<void>, () => Promise<unknown>]>([
    ['a colleague deletes the document, and this device’s clock is behind', clockBehind, deletedByColleague],
    ['a colleague deletes the document, open here for the second time', openAgain, deletedByColleague],
    ['it’s moved to Trash here, and this device’s clock is behind', clockBehind, movedToTrash],
    ['it’s moved to Trash here, open for the second time', openAgain, movedToTrash],
    ['the workspace refuses its unsent work, and an older version made its offline copy', oldOfflineCopy, () => strandRefusedWork('x')],
  ])('%s', async (_, before, toTrash) => {
    await before();
    await toTrash();
    await vi.advanceTimersByTimeAsync(100);
    // Trash has the only copy.
    expect(loadDocumentFromStorage('x')).toBeNull();
    expect(contents(recoverFromTrash('x').document!.whiteboard!.boards as Boards)).toEqual([SENT, 'written here']);
  });
});

it('keeps a note another tab saved when this one loads the document again', async () => {
  await openDocumentById('x');
  const stored = loadDocumentFromStorage('x')!;
  saveDocumentToStorage({ ...stored, whiteboard: document('x', 1, [['n', SENT, 1], ['t', 'from the other tab', 5]]).whiteboard! });
  publish('x', Date.now() + 60_000);
  useRelayDocumentStore.setState({ documentCache: {} });
  usePersistenceStore.getState().loadRemoteDocument(await useRelayDocumentStore.getState().loadRelayDocument('x'));
  expect(saved('x')).toEqual([SENT, 'from the other tab']);
});
