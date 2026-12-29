/**
 * One person in two workspaces, A then B: whose collections are shown, what's said when they can't be
 * read, and that a change made to one never reaches the other. The app's own switch, sign-in, stores
 * and relay client, against a relay that keeps both workspaces' documents and collections.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ getWorkspaceToken: vi.fn() }));
vi.mock('../api/webClient', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../api/webClient')>();
  return { ...mod, webClient: { ...mod.webClient, getWorkspaceToken: h.getWorkspaceToken } };
});

import { completeCloudSignIn } from '../api/completeCloudSignIn';
import { useCollaborationStore } from '../collaboration/collaborationStore';
import { getSyncStateManager } from '../collaboration/SyncStateManager';
import { useCollectionStore } from '../store/collectionStore';
import { syncedActions } from '../store/collectionSync';
import { useNotificationStore } from '../store/notificationStore';
import { saveDocumentPdfSettings, saveDocumentToStorage } from '../store/persistenceStore';
import { useRelayDocumentStore } from '../store/relayDocumentStore';
import { collectionsHere } from '../store/workspaceCollections';
import type { DiagramDocument } from '../types/Document';
import type { PDFSettings } from '../types/PDFExport';
import { switchWorkspace } from './switchWorkspace';

const hourFromNow = () => Math.floor(Date.now() / 1000) + 3600;
const token = (workspaceId: string) =>
  `x.${btoa(JSON.stringify({ sub: 'dev', exp: hourFromNow(), wsp: [{ id: workspaceId, role: 'member' }] }))}.x`;

interface Workspace {
  /** Its documents, and the collection each is in. */
  docs: Record<string, string | null>;
  collections: Array<{ id: string; name: string; order: number }>;
  version: number;
}
let relay: Record<string, Workspace>;
/** What the relay does with a request instead of answering it: an error status, no answer at all, or later. */
let instead: (request: { workspace: string; method: string; path: string }) => number | 'unreachable' | Promise<void> | undefined;

async function answer(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const { pathname: path } = new URL(String(input));
  const method = init?.method ?? 'GET';
  const claims = new Headers(init?.headers).get('authorization')!.split('.')[1]!;
  const id: string = JSON.parse(atob(claims)).wsp[0].id;
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  const other = instead({ workspace: id, method, path });
  if (other === 'unreachable') throw new TypeError('Failed to fetch');
  if (typeof other === 'number') return json({ error: 'refused' }, other);
  await other;

  const workspace = relay[id]!;
  const moved = /^\/api\/docs\/([^/]+)\/collection$/.exec(path)?.[1];
  if (moved) {
    workspace.docs[moved] = JSON.parse(String(init!.body)).collectionId;
    return json({ success: true });
  }
  if (path === '/api/docs') {
    const documents = Object.entries(workspace.docs).map(([docId, collectionId]) => ({
      id: docId, name: docId, pageCount: 1, createdAt: 1, modifiedAt: 1, ownerId: 'dev', isRelayDocument: true,
      ...(collectionId ? { collectionId } : {}),
    }));
    return json({ documents });
  }
  if (path === '/api/collections' && method === 'PUT') {
    workspace.collections = JSON.parse(String(init!.body)).collections;
    workspace.version += 1;
    return json({ success: true, newVersion: workspace.version });
  }
  if (path === '/api/collections') return json({ collections: workspace.collections, version: workspace.version });
  return json({ profiles: [], version: 1 });
}

/** Keep the answers to these requests back until they're released. */
function holdBack(which: (request: { workspace: string; path: string }) => boolean) {
  const waiting: Array<() => void> = [];
  instead = (request) => (which(request) ? new Promise<void>((done) => waiting.push(done)) : undefined);
  return {
    asked: () => vi.waitFor(() => expect(waiting.length).toBeGreaterThan(0)),
    release: () => {
      instead = () => undefined;
      waiting.splice(0).forEach((done) => done());
    },
  };
}
const collectionsOfA = ({ workspace, path }: { workspace: string; path: string }) => workspace === 'ws-a' && path === '/api/collections';

const names = () => Object.values(useCollectionStore.getState().collections).map((c) => c.name);
const namesIn = (workspace: string) => relay[workspace]!.collections.map((c) => c.name);
const placeOf = (docId: string) => useCollectionStore.getState().assignments[docId];
const messages = () => useNotificationStore.getState().notifications.map((n) => n.message);
const signInTo = (id: string) =>
  completeCloudSignIn({ relayUrl: 'http://relay.test', cloudBaseUrl: 'http://web.test', token: token(id), expiresAt: hourFromNow() * 1000 });
/** The answers on their way have come and been dealt with. */
const settled = async () => {
  for (let i = 0; i < 20; i++) await new Promise((done) => setTimeout(done, 0));
};

beforeEach(async () => {
  localStorage.clear();
  vi.stubGlobal('fetch', vi.fn(answer));
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  instead = () => undefined;
  useCollectionStore.getState().reset();
  useNotificationStore.getState().dismissAll();
  relay = {
    'ws-a': { docs: { 'doc-a': 'ca', loose: null }, collections: [{ id: 'ca', name: 'A collection', order: 0 }], version: 1 },
    'ws-b': { docs: { 'doc-b': 'cb' }, collections: [{ id: 'cb', name: 'B collection', order: 0 }], version: 1 },
  };
  await signInTo('ws-a');
  await vi.waitFor(() => expect(names()).toEqual(['A collection']));
  h.getWorkspaceToken.mockImplementation(async (id: string) => ({
    token: token(id), expiresAt: hourFromNow(), relayUrl: 'http://relay.test', workspaceName: id, workspaceSlug: id,
  }));
});
afterEach(async () => {
  await settled();
  useCollaborationStore.getState().stopSession();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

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
    instead = ({ path }) => (path === '/api/collections' ? 503 : undefined);
    await switchWorkspace('ws-b');
    await vi.waitFor(() => expect(collectionsHere()).toBe('failed'));
    expect(names()).toEqual([]);

    instead = () => undefined;
    const again = useRelayDocumentStore.getState().fetchDocumentList();
    expect(collectionsHere()).toBe('loading');
    await again;
    await vi.waitFor(() => expect(collectionsHere()).toBe('known'));
    expect(names()).toEqual(['B collection']);
  });

  it('says so when even B’s documents can’t be listed', async () => {
    instead = ({ path }) => (path === '/api/docs' ? 'unreachable' : undefined);
    await switchWorkspace('ws-b');
    await vi.waitFor(() => expect(collectionsHere()).toBe('failed'));
  });

  it('keeps showing those it has read when a later read fails', async () => {
    instead = () => 503;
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
