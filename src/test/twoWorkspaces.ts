/**
 * One person in two workspaces, A and B: a stand-in for the relay that keeps each one's documents and
 * collections, and answers for the workspace of the token it's shown. With it a test runs the app's own
 * sign-in, switch, stores and relay client. Start with {@link openWorkspaces}, end with {@link closeWorkspaces}.
 */
import { vi } from 'vitest';
import { completeCloudSignIn } from '../api/completeCloudSignIn';
import type { RelayCollectionDef } from '../api/relayClient';
import { saveConnection } from '../api/relayConnection';
import { webClient } from '../api/webClient';
import { useCollaborationStore } from '../collaboration/collaborationStore';
import { useCollectionStore } from '../store/collectionStore';
import { useConnectionStore } from '../store/connectionStore';
import { useNotificationStore } from '../store/notificationStore';

export interface FakeWorkspace {
  name: string;
  /** What the person is in it. */
  role: 'owner' | 'member' | 'viewer';
  /** Its documents, and the collection each is in. */
  docs: Record<string, string | null>;
  /** Those of its documents that are somebody else's, and that the person may only view. */
  viewOnly: string[];
  collections: RelayCollectionDef[];
  version: number;
}
interface Request {
  workspace: string;
  method: string;
  path: string;
}

/** The relay: what it keeps, and what it does with a request instead of answering it. */
export const relay = {
  workspaces: {} as Record<string, FakeWorkspace>,
  /** An error status, no answer at all, or an answer later. */
  instead: (_: Request): number | 'unreachable' | Promise<void> | undefined => undefined,
};

const hourFromNow = () => Math.floor(Date.now() / 1000) + 3600;
const token = (id: string) =>
  `x.${btoa(JSON.stringify({ sub: 'dev', exp: hourFromNow(), wsp: [{ id, role: relay.workspaces[id]!.role }] }))}.x`;

async function answer(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const { pathname: path } = new URL(String(input));
  const method = init?.method ?? 'GET';
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const claims = new Headers(init?.headers).get('authorization')?.split('.')[1];
  if (!claims) return json({ error: 'not the relay’s' }, 404);
  const id: string = JSON.parse(atob(claims)).wsp[0].id;

  const other = relay.instead({ workspace: id, method, path });
  if (other === 'unreachable') throw new TypeError('Failed to fetch');
  if (typeof other === 'number') return json({ error: 'refused' }, other);
  await other;

  const workspace = relay.workspaces[id]!;
  const moved = /^\/api\/docs\/([^/]+)\/collection$/.exec(path)?.[1];
  if (moved) {
    workspace.docs[moved] = JSON.parse(String(init!.body)).collectionId;
    return json({ success: true });
  }
  if (path === '/api/docs') {
    const documents = Object.entries(workspace.docs).map(([docId, collectionId]) => ({
      id: docId, name: docId, pageCount: 1, createdAt: 1, modifiedAt: 1, isRelayDocument: true,
      ...(collectionId ? { collectionId } : {}),
      ...(workspace.viewOnly.includes(docId)
        ? { ownerId: 'somebody', sharedWith: [{ userId: 'dev', userName: 'Dev', permission: 'view', sharedAt: 1 }] }
        : { ownerId: 'dev' }),
    }));
    return json({ documents });
  }
  if (path === '/api/collections' && method === 'PUT') {
    workspace.collections = JSON.parse(String(init!.body)).collections;
    workspace.version += 1;
    return json({ success: true, newVersion: workspace.version });
  }
  if (path === '/api/collections') return json({ collections: workspace.collections, version: workspace.version });
  if (path === '/api/v1/style-profiles') return json({ profiles: [], version: 1 });
  return json({ error: 'not found' }, 404);
}

/** Keep the answers to these requests back until they're released. */
export function holdBack(which: (request: Request) => boolean) {
  const waiting: Array<() => void> = [];
  relay.instead = (request) => (which(request) ? new Promise<void>((done) => waiting.push(done)) : undefined);
  return {
    asked: () => vi.waitFor(() => { if (waiting.length === 0) throw new Error('not asked yet'); }),
    release: () => {
      relay.instead = () => undefined;
      waiting.splice(0).forEach((done) => done());
    },
  };
}

/** Sign in, as the browser does once it has a token for the workspace. */
export const signInTo = (id: string) =>
  completeCloudSignIn({
    relayUrl: 'http://relay.test', cloudBaseUrl: 'http://web.test', token: token(id), expiresAt: hourFromNow() * 1000,
    workspaceName: relay.workspaces[id]!.name, workspaceSlug: id,
  });

/** Another tab has signed in to the workspace, and this one takes that session on, as `ensureCollabSession` does. */
export async function takeOnSessionIn(id: string): Promise<void> {
  const jwtExpiresAt = hourFromNow() * 1000;
  const { name: workspaceName } = relay.workspaces[id]!;
  await saveConnection('http://relay.test', token(id), { cloudBaseUrl: 'http://web.test', jwtExpiresAt, workspaceName, workspaceSlug: id });
  useConnectionStore.getState().setToken(token(id), jwtExpiresAt);
}

/** The answers on their way have come and been dealt with. */
export const settled = async () => {
  for (let i = 0; i < 20; i++) await new Promise((done) => setTimeout(done, 0));
};

/** Both workspaces, with one collection each, and nobody signed in. */
export function openWorkspaces(): void {
  localStorage.clear();
  vi.stubGlobal('fetch', vi.fn(answer));
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(webClient, 'listWorkspaces').mockResolvedValue([]);
  vi.spyOn(webClient, 'getWorkspaceToken').mockImplementation(async (id) => ({
    token: token(id), expiresAt: hourFromNow(), relayUrl: 'http://relay.test', workspaceName: relay.workspaces[id]!.name, workspaceSlug: id,
  }));
  useCollectionStore.getState().reset();
  useNotificationStore.getState().dismissAll();
  relay.instead = () => undefined;
  relay.workspaces = {
    'ws-a': {
      name: 'Harbour Survey', role: 'member', docs: { 'doc-a': 'ca', loose: null }, viewOnly: [],
      collections: [{ id: 'ca', name: 'A collection', order: 0 }], version: 1,
    },
    'ws-b': {
      name: 'North Pier', role: 'member', docs: { 'doc-b': 'cb' }, viewOnly: [],
      collections: [{ id: 'cb', name: 'B collection', order: 0 }], version: 1,
    },
  };
}
export async function closeWorkspaces(): Promise<void> {
  await settled();
  useCollaborationStore.getState().stopSession();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
}
