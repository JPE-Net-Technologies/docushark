/**
 * A workspace document's saves, files and live session go to its own workspace
 * (DSK-320). One relay serves many, and what's sent lands in the one the token
 * names, so each of them asks whose document it is.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const ensureCollabSessionForDoc = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('../collaboration/ensureCollabSession', () => ({ ensureCollabSessionForDoc }));

import { STORAGE_KEYS, type DiagramDocument, type DocumentMetadata } from '../types/Document';
import { clearRememberedWorkspaceId } from './activeWorkspace';
import { useConnectionStore } from './connectionStore';
import { useDocumentRegistry } from './documentRegistry';
import { belongsToAnotherWorkspace, documentWorkspaceId } from './documentWorkspace';
import { initializePersistence, usePersistenceStore } from './persistenceStore';
import { useRelayDocumentStore, type DocumentProvider } from './relayDocumentStore';

/** A relay token naming one workspace, or none. */
function token(workspaceId?: string): string {
  const part = (o: unknown) => btoa(JSON.stringify(o)).replace(/=+$/, '');
  return `${part({ alg: 'none' })}.${part(workspaceId ? { wsp: [{ id: workspaceId, role: 'member' }] } : { sub: 'me' })}.x`;
}
const signInTo = (workspaceId?: string) => useConnectionStore.getState().setToken(token(workspaceId), null);
const meta = (id: string): DocumentMetadata => ({ id, name: id, pageCount: 1, createdAt: 1, modifiedAt: 1 });
const registry = () => useDocumentRegistry.getState();
/** A document of `workspaceId`, listed while signed in to it. */
function listed(id: string, workspaceId?: string): void {
  signInTo(workspaceId);
  registry().registerRemote(meta(id), 'relay', 'owner', 'synced');
}
/** What the offline cache notes of the copies it holds. */
function copies(...held: Array<[id: string, workspaceId: string]>): void {
  localStorage.setItem(
    'docushark-relay-cache-meta',
    JSON.stringify(held.map(([id, workspaceId]) => ({ key: `${workspaceId}\0${id}`, id, workspaceId, cachedAt: 1, size: 1, relayId: 'relay' }))),
  );
}

beforeEach(() => {
  localStorage.clear();
  registry().reset();
  useConnectionStore.getState().reset();
  clearRememberedWorkspaceId();
  useRelayDocumentStore.getState().setProvider(null);
  useRelayDocumentStore.setState({ documentCache: {} });
  ensureCollabSessionForDoc.mockClear();
});

describe('the workspace a document belongs to', () => {
  it('is the one it was listed in, with or without a connection', () => {
    listed('plan', 'ws-a');
    signInTo('ws-b');
    expect(documentWorkspaceId('plan')).toBe('ws-a');
    registry().convertToCached('plan');
    expect(documentWorkspaceId('plan')).toBe('ws-a');
  });

  it('is told by its only offline copy before it’s listed', () => {
    copies(['plan', 'ws-a'], ['other', 'ws-b']);
    expect(documentWorkspaceId('plan')).toBe('ws-a');
    copies(['plan', 'ws-a'], ['plan', 'ws-b']);
    expect(documentWorkspaceId('plan')).toBeUndefined();
  });

  it('is none for a personal document, even one that came from a workspace', () => {
    copies(['plan', 'ws-a']);
    registry().registerLocal(meta('plan'));
    expect(documentWorkspaceId('plan')).toBeUndefined();
  });

  it('is unknown when none was known at the time', () => {
    listed('plan');
    expect(documentWorkspaceId('plan')).toBeUndefined();
  });
});

describe('belonging to another workspace', () => {
  it('takes a token that names one, and a document known to be in a different one', () => {
    listed('plan', 'ws-a');
    expect(belongsToAnotherWorkspace('plan')).toBe(false);
    signInTo('ws-b');
    expect(belongsToAnotherWorkspace('plan')).toBe(true);
    expect(belongsToAnotherWorkspace('plan', token('ws-a'))).toBe(false);
    expect(belongsToAnotherWorkspace('unheard-of')).toBe(false);
  });

  it('never applies on a relay with a single workspace, or signed out', () => {
    listed('plan', 'ws-a');
    expect(belongsToAnotherWorkspace('plan', token())).toBe(false);
    expect(belongsToAnotherWorkspace('plan', token('default'))).toBe(false);
    expect(belongsToAnotherWorkspace('plan', null)).toBe(false);
  });
});

describe('what reaches the relay', () => {
  const file = 'a'.repeat(64);
  const doc = (id: string): DiagramDocument =>
    ({ ...meta(id), version: 1, pages: {}, pageOrder: [], activePageId: '', isRelayDocument: true, blobReferences: [file] }) as unknown as DiagramDocument;
  const uploaded = { total: 1, uploaded: 1, skipped: 0, failed: 0, errors: new Map() };
  let provider: { saveDocument: ReturnType<typeof vi.fn>; uploadBlobs: ReturnType<typeof vi.fn>; listDocuments: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    provider = {
      saveDocument: vi.fn(async () => ({ newVersion: 2 })),
      uploadBlobs: vi.fn(async () => uploaded),
      listDocuments: vi.fn(async () => [meta('listed')]),
    };
    useRelayDocumentStore.getState().setProvider(provider as unknown as DocumentProvider);
  });

  it('is a document of its own workspace, with its files', async () => {
    listed('plan', 'ws-a');
    await useRelayDocumentStore.getState().saveToHost(doc('plan'));
    expect(provider.uploadBlobs).toHaveBeenCalledTimes(1);
    expect(provider.saveDocument).toHaveBeenCalledTimes(1);
  });

  it('is nothing of another workspace’s document, not even its files', async () => {
    listed('plan', 'ws-a');
    signInTo('ws-b');
    await expect(useRelayDocumentStore.getState().saveToHost(doc('plan'))).rejects.toThrow('another workspace');
    await useRelayDocumentStore.getState().uploadCollabBlobs(doc('plan'));
    expect(provider.uploadBlobs).not.toHaveBeenCalled();
    expect(provider.saveDocument).not.toHaveBeenCalled();
  });

  it('is no document whose workspace was left while its files were on their way', async () => {
    listed('plan', 'ws-a');
    provider.uploadBlobs.mockImplementation(async () => {
      signInTo('ws-b');
      return uploaded;
    });
    await expect(useRelayDocumentStore.getState().saveToHost(doc('plan'))).rejects.toThrow('switched');
    expect(provider.saveDocument).not.toHaveBeenCalled();

    // Nor a personal one that was being moved into the workspace left.
    registry().registerLocal(meta('mine'));
    signInTo('ws-a');
    await expect(useRelayDocumentStore.getState().saveToHost(doc('mine'))).rejects.toThrow('switched');
    expect(provider.saveDocument).not.toHaveBeenCalled();
  });

  it.each([
    ['a switch of workspace', () => signInTo('ws-b')],
    ['a sign-out', () => useRelayDocumentStore.getState().setProvider(null)],
  ])('a listing that arrives after %s is not taken for the new one’s', async (_, change) => {
    signInTo('ws-a');
    provider.listDocuments.mockImplementation(async () => {
      change();
      return [meta('listed')];
    });
    const refresh = vi.fn(async () => {});
    useRelayDocumentStore.setState({ refreshStaleCachedDocuments: refresh });
    useRelayDocumentStore.getState().setAuthenticated(true);
    await vi.waitFor(() => expect(provider.listDocuments).toHaveBeenCalled());
    await new Promise((done) => setTimeout(done));
    expect(registry().getRecord('listed')).toBeUndefined();
    // Judged by that list, the new workspace's offline copies would all be gone.
    expect(refresh).not.toHaveBeenCalled();
  });

  it.each([
    ['a switch of workspace', () => signInTo('ws-b')],
    ['a sign-out', () => useRelayDocumentStore.getState().setProvider(null)],
  ])('a document that arrives after %s is not opened or kept', async (_, change) => {
    listed('plan', 'ws-a');
    Object.assign(provider, {
      getDocument: async () => {
        change();
        return doc('plan');
      },
    });
    await expect(useRelayDocumentStore.getState().loadRelayDocument('plan')).rejects.toThrow('left while');
    expect(useRelayDocumentStore.getState().documentCache['plan']).toBeUndefined();
  });
});

describe('opening a workspace document that isn’t listed yet', () => {
  it('registers it as the workspace’s, never as a local one', () => {
    signInTo('ws-a');
    const page = { id: 'p1', name: 'P', shapes: {}, shapeOrder: [], createdAt: 1, modifiedAt: 1 };
    usePersistenceStore.getState().loadRemoteDocument({ ...meta('new'), version: 2, pages: { p1: page }, pageOrder: ['p1'], activePageId: 'p1' });
    expect(registry().getRecord('new')?.type).toBe('remote');
    expect(documentWorkspaceId('new')).toBe('ws-a');
  });
});

describe('starting the app', () => {
  beforeEach(() => {
    const plan = { ...meta('plan'), version: 2, pages: { p1: { id: 'p1', name: 'P', shapes: {}, shapeOrder: [], createdAt: 1, modifiedAt: 1 } }, pageOrder: ['p1'], activePageId: 'p1', isRelayDocument: true };
    localStorage.setItem(`${STORAGE_KEYS.DOCUMENT_PREFIX}plan`, JSON.stringify(plan));
    localStorage.setItem(STORAGE_KEYS.CURRENT_DOCUMENT, 'plan');
    usePersistenceStore.setState({ currentDocumentId: null, documents: { plan: { ...meta('plan'), isRelayDocument: true } } });
    listed('plan', 'ws-a');
  });

  it('opens the last document in its own workspace, and signed out', () => {
    initializePersistence();
    expect(usePersistenceStore.getState().currentDocumentId).toBe('plan');
    usePersistenceStore.setState({ currentDocumentId: null });
    useConnectionStore.getState().setToken(null, null);
    initializePersistence();
    expect(usePersistenceStore.getState().currentDocumentId).toBe('plan');
  });

  it('starts on a new document when the last one is another workspace’s', () => {
    signInTo('ws-b');
    initializePersistence();
    expect(usePersistenceStore.getState().currentDocumentId).toBeNull();
    expect(ensureCollabSessionForDoc).not.toHaveBeenCalled();
  });
});
