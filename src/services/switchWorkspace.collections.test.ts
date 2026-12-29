/**
 * One person in two workspaces, A then B: whose collections are shown, what's said when they can't be
 * read, and that a change made to one never reaches the other. The app's own switch, sign-in, stores
 * and relay client, against a relay that keeps both workspaces' documents and collections.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useCollaborationStore } from '../collaboration/collaborationStore';
import { getSyncStateManager } from '../collaboration/SyncStateManager';
import { useCollectionStore } from '../store/collectionStore';
import { syncedActions } from '../store/collectionSync';
import { useNotificationStore } from '../store/notificationStore';
import { saveDocumentPdfSettings, saveDocumentToStorage } from '../store/persistenceStore';
import { useRelayDocumentStore } from '../store/relayDocumentStore';
import { collectionsHere } from '../store/workspaceCollections';
import { closeWorkspaces, holdBack, openWorkspaces, relay, settled, signInTo } from '../test/twoWorkspaces';
import type { DiagramDocument } from '../types/Document';
import type { PDFSettings } from '../types/PDFExport';
import { switchWorkspace } from './switchWorkspace';

const collectionsOfA = ({ workspace, path }: { workspace: string; path: string }) => workspace === 'ws-a' && path === '/api/collections';

const names = () => Object.values(useCollectionStore.getState().collections).map((c) => c.name);
const namesIn = (workspace: string) => relay.workspaces[workspace]!.collections.map((c) => c.name);
const placeOf = (docId: string) => useCollectionStore.getState().assignments[docId];
const messages = () => useNotificationStore.getState().notifications.map((n) => n.message);

beforeEach(async () => {
  openWorkspaces();
  await signInTo('ws-a');
  await vi.waitFor(() => expect(names()).toEqual(['A collection']));
});
afterEach(closeWorkspaces);

describe('switching from workspace A to B', () => {
  it('drops A’s collections at once, keeps the personal ones, and then has B’s', async () => {
    const mine = useCollectionStore.getState().createCollection('Mine', undefined, 'local');
    useCollectionStore.getState().assignDocument('personal', mine);
    await switchWorkspace('ws-b');
    expect(names()).toEqual(['Mine']);
    expect(placeOf('doc-a')).toBeUndefined();
    expect(collectionsHere()).toBe('loading');

    await vi.waitFor(() => expect(collectionsHere()).toBe('known'));
    expect(names()).toEqual(['Mine', 'B collection']);
    expect([placeOf('doc-b'), placeOf('personal')]).toEqual(['cb', mine]);
  });

  it('says so when B’s can’t be read, and has them at the next try', async () => {
    relay.instead = ({ path }) => (path === '/api/collections' ? 503 : undefined);
    await switchWorkspace('ws-b');
    await vi.waitFor(() => expect(collectionsHere()).toBe('failed'));
    expect(names()).toEqual([]);

    relay.instead = () => undefined;
    const again = useRelayDocumentStore.getState().fetchDocumentList();
    expect(collectionsHere()).toBe('loading');
    await again;
    await vi.waitFor(() => expect(collectionsHere()).toBe('known'));
    expect(names()).toEqual(['B collection']);
  });

  it('says so when even B’s documents can’t be listed', async () => {
    relay.instead = ({ path }) => (path === '/api/docs' ? 'unreachable' : undefined);
    await switchWorkspace('ws-b');
    await vi.waitFor(() => expect(collectionsHere()).toBe('failed'));
  });

  it('keeps showing those it has read when a later read fails', async () => {
    relay.instead = () => 503;
    await useRelayDocumentStore.getState().fetchDocumentList().catch(() => undefined);
    await settled();
    expect(collectionsHere()).toBe('known');
    expect(names()).toEqual(['A collection']);
  });

  it('leaves an answer about A that comes in B where it belongs', async () => {
    const held = holdBack(collectionsOfA);
    await useRelayDocumentStore.getState().fetchDocumentList();
    await held.asked();
    await switchWorkspace('ws-b');
    held.release();
    await vi.waitFor(() => expect(collectionsHere()).toBe('known'));
    await settled();
    expect(names()).toEqual(['B collection']);
    expect(placeOf('doc-a')).toBeUndefined();
  });

  it('makes no change to B that was meant for A, and says it wasn’t saved', async () => {
    const held = holdBack(collectionsOfA);
    syncedActions.createCollection('Meant for A');
    syncedActions.renameCollection('ca', 'Also meant for A');
    await held.asked();
    await switchWorkspace('ws-b');
    held.release();
    await vi.waitFor(() => expect(collectionsHere()).toBe('known'));
    await settled();
    expect(names()).toEqual(['B collection']);
    expect([namesIn('ws-a'), namesIn('ws-b')]).toEqual([['A collection'], ['B collection']]);
    expect(messages()).toEqual([
      '“Meant for A” wasn’t created. You left its workspace before it was saved.',
      '“A collection” wasn’t renamed. You left its workspace before it was saved.',
    ]);
  });

  it('sends B nothing about a document of A’s that waited, and says it wasn’t moved', async () => {
    const held = holdBack(({ path }) => path === '/api/docs/doc-a/collection');
    syncedActions.assignDocuments(['doc-a'], null);
    await held.asked();
    syncedActions.assignDocuments(['doc-a'], 'ca'); // it waits for the one before
    await switchWorkspace('ws-b');
    held.release();
    await vi.waitFor(() => expect(messages()).toHaveLength(1));
    expect(messages()).toEqual(['“doc-a” wasn’t moved. You left its workspace before it was saved.']);
    expect(relay.workspaces['ws-b']!.docs).toEqual({ 'doc-b': 'cb' });
  });

  it('has B’s while A still doesn’t answer', async () => {
    const held = holdBack(collectionsOfA);
    syncedActions.renameCollection('ca', 'Not answered yet');
    await held.asked();
    await switchWorkspace('ws-b');
    await vi.waitFor(() => expect(names()).toEqual(['B collection']));
    held.release();
  });

  it('says so when there’s no way to the workspace to ask', async () => {
    useCollaborationStore.getState().stopSession();
    await useRelayDocumentStore.getState().fetchDocumentList();
    expect(collectionsHere()).toBe('failed');
  });

  it('shows none of A’s once signed out, whatever still comes in', async () => {
    const held = holdBack(collectionsOfA);
    syncedActions.recolorCollection('ca', '#ef4444');
    await held.asked();
    useCollaborationStore.getState().stopSession();
    held.release();
    await settled();
    expect(names()).toEqual([]);
    expect(useCollectionStore.getState().assignments).toEqual({});
  });
});

describe('a document of A saved whole after the switch', () => {
  const pdfSettings = { orientation: 'portrait' } as unknown as PDFSettings;
  const stored = (id: string, collectionId?: string): DiagramDocument => ({
    id, name: id, pages: {}, pageOrder: [], activePageId: '', createdAt: 1, modifiedAt: 1, version: 1, isRelayDocument: true,
    ...(collectionId ? { collectionId } : {}),
  });
  /** Save it in the background, and what then waits to be sent. */
  const queuedAfterSaving = (id: string) => {
    const queueSave = vi.spyOn(getSyncStateManager(), 'queueSave').mockReturnValue({} as never);
    saveDocumentPdfSettings(id, pdfSettings);
    return queueSave.mock.lastCall?.[0] as DiagramDocument;
  };

  it('stays in its collection there: having dropped A’s collections isn’t being in none', async () => {
    saveDocumentToStorage(stored('doc-a', 'ca'));
    await switchWorkspace('ws-b');
    expect(queuedAfterSaving('doc-a').collectionId).toBe('ca');
    await vi.waitFor(() => expect(collectionsHere()).toBe('known'));
    expect(queuedAfterSaving('doc-a').collectionId).toBe('ca');
  });

  it('is taken out of one it has left by then', async () => {
    saveDocumentToStorage(stored('loose', 'ca'));
    expect(queuedAfterSaving('loose').collectionId).toBeUndefined();
  });
});
