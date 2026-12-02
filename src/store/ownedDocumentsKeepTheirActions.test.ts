/**
 * DSK-19: the signed-in user is known whenever the session is, not only while
 * a socket is open.
 *
 * The document list arrives over REST, often with no socket at all: a cold
 * start, a local document open, the Documents home. Permissions are computed
 * as the list registers. Without a user, `getEffectivePermission` falls back to
 * its floor, so the user's own documents listed as 'viewer' and lost rename,
 * delete, move and sharing. A REST-only session now takes the user from its
 * token (`standUpRestProvider`), and leaving a shared document keeps the user
 * (`leaveStaysSignedIn.test.ts` pins that half).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { standUpRestProvider } from '../api/restoreCloudSession';
import { stopTokenExpirationMonitor, useConnectionStore } from './connectionStore';
import { useDocumentRegistry } from './documentRegistry';
import { useRelayDocumentStore } from './relayDocumentStore';
import { useUserStore } from './userStore';
import type { DocumentMetadata } from '../types/Document';

// The REST provider a session stands up lists `rest.listing`.
const rest = vi.hoisted(() => ({ listing: [] as unknown[] }));
vi.mock('../api/restDocumentProvider', () => ({
  RestDocumentProvider: class {
    listDocuments = async () => rest.listing;
    getDocument = async () => null;
  },
}));

/** A relay token for `sub`, unsigned: the editor reads it and never verifies it. */
function relayToken(sub: string): string {
  const part = (value: unknown) =>
    btoa(JSON.stringify(value)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const exp = Math.floor(Date.now() / 1000) + 3600;
  return `${part({ alg: 'HS256', typ: 'JWT' })}.${part({ sub, exp, wsp: [{ id: 'ws-1', role: 'member' }] })}.sig`;
}

function ownedBy(id: string, ownerId: string): DocumentMetadata {
  return { id, name: id, pageCount: 1, createdAt: 1, modifiedAt: 1, isRelayDocument: true, ownerId };
}

/** A provider whose listing is `docs`. */
function listing(docs: DocumentMetadata[]): void {
  useRelayDocumentStore.getState().setProvider({
    listDocuments: vi.fn(async () => docs),
    getDocument: vi.fn(),
    saveDocument: vi.fn(),
    deleteDocument: vi.fn(),
  } as never);
}

function permissionOf(id: string): string | undefined {
  const record = useDocumentRegistry.getState().entries[id]?.record;
  return record && 'permission' in record ? record.permission : undefined;
}

beforeEach(() => {
  useDocumentRegistry.setState({ entries: {} });
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  stopTokenExpirationMonitor();
  useConnectionStore.getState().reset();
  useRelayDocumentStore.setState({ authenticated: false, relayDocuments: {} });
  useRelayDocumentStore.getState().setProvider(null);
  vi.restoreAllMocks();
});

describe("the user's own documents without a socket (DSK-19)", () => {
  it('a REST-only session lists them as the owner', async () => {
    standUpRestProvider('http://relay.test:9876', relayToken('u1'), { fetchList: false });
    listing([ownedBy('mine', 'u1')]);

    await useRelayDocumentStore.getState().fetchDocumentList();

    expect(useUserStore.getState().currentUser?.id).toBe('u1');
    expect(permissionOf('mine')).toBe('owner');
  });

  it('a boot that lists straight away still registers them as the owner', async () => {
    // The boot path: the listing starts as the session is marked signed in,
    // before the user is set, so the user must land before the listing does.
    rest.listing = [ownedBy('mine', 'u1')];

    standUpRestProvider('http://relay.test:9876', relayToken('u1'), { fetchList: true });
    await vi.waitFor(() => expect(permissionOf('mine')).toBeDefined());

    expect(permissionOf('mine')).toBe('owner');
  });

  it("does not replace a user a socket session already set", () => {
    useConnectionStore.getState().setUser({ id: 'u1', username: 'Ada', role: 'owner' });

    standUpRestProvider('http://relay.test:9876', relayToken('u1'), { fetchList: false });

    expect(useUserStore.getState().currentUser).toMatchObject({ id: 'u1', username: 'Ada' });
  });
});
