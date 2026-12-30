/**
 * One person in two workspaces, A then B, in one run of the app: each workspace's saved styles and
 * collections stay its own. The app's own switch, sign-in, stores and relay client, against a
 * relay that keeps both workspaces' lists.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ getWorkspaceToken: vi.fn() }));
vi.mock('../api/webClient', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../api/webClient')>();
  return { ...mod, webClient: { ...mod.webClient, getWorkspaceToken: h.getWorkspaceToken } };
});

import { completeCloudSignIn } from '../api/completeCloudSignIn';
import { standUpRestProvider } from '../api/restoreCloudSession';
import { activeWorkspaceId } from '../store/activeWorkspace';
import { useCollaborationStore } from '../collaboration/collaborationStore';
import { useCollectionStore } from '../store/collectionStore';
import { useConnectionStore } from '../store/connectionStore';
import { syncedActions } from '../store/collectionSync';
import { useStyleProfileStore } from '../store/styleProfileStore';
import * as sync from '../store/styleProfileSync';
import { switchWorkspace } from './switchWorkspace';

const hourFromNow = () => Math.floor(Date.now() / 1000) + 3600;
const token = (workspaceId: string) =>
  `x.${btoa(JSON.stringify({ sub: 'dev', exp: hourFromNow(), wsp: [{ id: workspaceId, role: 'member' }] }))}.x`;
const style = (id: string) => ({ id, name: id, properties: { fill: '#111', stroke: '#222', strokeWidth: 2, opacity: 1 }, createdAt: 1 });

type Kept = Record<'style-profiles' | 'collections', { list: Array<{ id: string; name: string }>; version: number }>;
let relay: Record<string, Kept>;

/** The relay: a list is the workspace's that the token names. */
async function answer(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const path = new URL(String(input)).pathname;
  const claims = new Headers(init?.headers).get('authorization')!.split('.')[1]!;
  const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
  if (!relay[JSON.parse(atob(claims)).wsp[0].id]) throw new TypeError('Failed to fetch');
  const which = path.endsWith('/style-profiles') ? 'style-profiles' : path.endsWith('/collections') ? 'collections' : null;
  if (!which) return json({ documents: [] });
  const field = which === 'collections' ? 'collections' : 'profiles';
  const kept = relay[JSON.parse(atob(claims)).wsp[0].id]![which];
  if (init?.method === 'PUT') {
    kept.list = JSON.parse(String(init.body))[field];
    kept.version += 1;
    return json({ success: true, newVersion: kept.version });
  }
  return json({ [field]: kept.list, version: kept.version });
}

const names = (workspaceId: string, which: keyof Kept) => relay[workspaceId]![which].list.map((entry) => entry.name);
const stylesHere = () => useStyleProfileStore.getState().profiles.filter((p) => !p.id.startsWith('default-')).map((p) => p.name);
const collectionsHere = () => Object.values(useCollectionStore.getState().collections).map((c) => c.name);

beforeEach(async () => {
  vi.stubGlobal('fetch', vi.fn(answer));
  useStyleProfileStore.getState().clearProfiles();
  useCollectionStore.getState().reset();
  relay = {
    'ws-a': { 'style-profiles': { list: [style('A style')], version: 1 }, collections: { list: [{ id: 'ca', name: 'A collection' }], version: 1 } },
    'ws-b': {
      'style-profiles': { list: [style('B style'), style('B second')], version: 1 },
      collections: { list: [{ id: 'cb', name: 'B collection' }], version: 1 },
    },
  };
  await completeCloudSignIn({ relayUrl: 'http://relay.test', cloudBaseUrl: 'http://web.test', token: token('ws-a'), expiresAt: hourFromNow() * 1000 });
  await vi.waitFor(() => expect(stylesHere()).toEqual(['A style']));
  await vi.waitFor(() => expect(collectionsHere()).toEqual(['A collection']));
  h.getWorkspaceToken.mockResolvedValue({
    token: token('ws-b'), expiresAt: hourFromNow(), relayUrl: 'http://relay.test', workspaceName: 'B', workspaceSlug: 'b',
  });
});
afterEach(() => {
  useCollaborationStore.getState().stopSession();
  vi.unstubAllGlobals();
});

describe('switching from workspace A to B', () => {
  it('shows none of A’s styles from the moment B is active, then B’s', async () => {
    useStyleProfileStore.getState().addProfile('My own', { fill: '#111', stroke: null, strokeWidth: 1, opacity: 1 });
    await switchWorkspace('ws-b');
    expect(activeWorkspaceId()).toBe('ws-b');
    expect(stylesHere()).toEqual(['My own']);
    await vi.waitFor(() => expect(stylesHere()).toEqual(['My own', 'B style', 'B second']));
  });

  it('and back to A shows A’s again, though B’s never came', async () => {
    relay['ws-b'] = undefined!; // so it answers nothing
    await switchWorkspace('ws-b');
    expect(stylesHere()).toEqual([]);
    h.getWorkspaceToken.mockResolvedValue({
      token: token('ws-a'), expiresAt: hourFromNow(), relayUrl: 'http://relay.test', workspaceName: 'A', workspaceSlug: 'a',
    });
    await switchWorkspace('ws-a');
    await vi.waitFor(() => expect(stylesHere()).toEqual(['A style']));
  });

  it('a style changed in B changes that one, in B', async () => {
    await switchWorkspace('ws-b');
    await vi.waitFor(() => expect(stylesHere()).toContain('B style'));
    useStyleProfileStore.getState().renameProfile('B style', 'B renamed');
    await sync.pushStyleProfile('B style');
    expect(names('ws-b', 'style-profiles')).toEqual(['B renamed', 'B second']);
    expect(names('ws-a', 'style-profiles')).toEqual(['A style']);
  });

  it('a collection made in B joins B’s, and A’s stay A’s', async () => {
    await switchWorkspace('ws-b');
    syncedActions.renameCollection('ca', 'A renamed from B');
    syncedActions.createCollection('New in B');
    await vi.waitFor(() => expect(names('ws-b', 'collections')).toEqual(['B collection', 'New in B']));
    expect(names('ws-a', 'collections')).toEqual(['A collection']);
    await vi.waitFor(() => expect(collectionsHere()).toEqual(['B collection', 'New in B']));
  });
});

describe('signing out of workspace A', () => {
  it('takes A’s styles away, and signing in to A again brings them back, however soon', async () => {
    useCollaborationStore.getState().stopSession();
    expect(stylesHere()).toEqual([]);
    useConnectionStore.getState().setToken(token('ws-a'), hourFromNow() * 1000);
    standUpRestProvider('http://relay.test', token('ws-a'), { fetchList: false });
    await sync.ensureStyleProfilesHydrated();
    expect(stylesHere()).toEqual(['A style']);
  });
});
