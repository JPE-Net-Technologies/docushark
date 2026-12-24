/**
 * Whiteboard notes in a workspace document don't sync: the ones to keep are on
 * the device they were written on, however the document comes back. Through the
 * real stores and the real autosave; the workspace, this device's offline
 * copies and the sync engine are stood in for.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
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
import { useDocumentRegistry } from './documentRegistry';
import { loadDocumentFromStorage, reattachAwaitingRelayDocument, usePersistenceStore } from './persistenceStore';
import { useRelayDocumentStore, type DocumentProvider } from './relayDocumentStore';
import { useWhiteboardStore } from './whiteboardStore';

const SENT = 'sent when it moved to the workspace';
const workspace = new Map<string, DiagramDocument>();
let arrival: Promise<void>;

/** What the workspace holds: the notes a document had when it moved there, whatever is written since. */
function publish(id: string, modifiedAt: number): void {
  const note = { id: 'n', content: SENT, x: 0, y: 0, width: 1, height: 1, color: '#fff', zIndex: 1, createdAt: 1, modifiedAt: 1 };
  workspace.set(id, {
    id, name: id, version: 1, createdAt: 1, modifiedAt, isRelayDocument: true, activePageId: 'p1', pageOrder: ['p1'],
    pages: { p1: { id: 'p1', name: 'P1', shapes: {}, shapeOrder: [], createdAt: 0, modifiedAt } },
    whiteboard: { boards: { b: { id: 'b', name: 'Board 1', notes: { n: note }, noteOrder: ['n'], createdAt: 1 } }, boardOrder: ['b'], activeBoardId: 'b', isVisible: false },
  } as unknown as DiagramDocument);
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
