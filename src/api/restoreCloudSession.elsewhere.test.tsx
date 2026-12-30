/**
 * A sign-in with a device code has one token for all of a person's workspaces.
 * Taken out of the first one, they get the next with the token's renewal, and
 * nothing of the first is filed under it.
 */
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { useCollaborationStore } from '../collaboration/collaborationStore';
import { activeWorkspaceId } from '../store/activeWorkspace';
import { syncedActions } from '../store/collectionSync';
import { useConnectionStore } from '../store/connectionStore';
import { useDocumentRegistry } from '../store/documentRegistry';
import { getDocProvider, useRelayDocumentStore } from '../store/relayDocumentStore';
import { collectionsHere } from '../store/workspaceCollections';
import { closeWorkspaces, openWorkspaces, relay, settled, signInTo, takeOnSessionIn } from '../test/twoWorkspaces';
import { useDocumentBrowserModel } from '../ui/settings/useDocumentBrowserModel';
import { registerTokenRefresher } from './tokenRefresh';

// `act` would hold a page's effects back until the renewal is over. In a browser they run at once.
const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
beforeEach(async () => {
  openWorkspaces();
  // What a renewed token for the second workspace looks like.
  await takeOnSessionIn('ws-b');
  const { token, tokenExpiresAt } = useConnectionStore.getState();
  registerTokenRefresher(async () => ({ token: token!, expiresAt: tokenExpiresAt }));
  await signInTo('ws-a');
});
afterEach(async () => {
  env.IS_REACT_ACT_ENVIRONMENT = true;
  cleanup();
  registerTokenRefresher(null);
  await closeWorkspaces();
});

/** Taken out of the first workspace, and its token about to lapse. Nothing asks for a list by itself unless Documents is on the screen. */
async function renewed(how: () => unknown, isShown: boolean): Promise<string[]> {
  if (isShown) renderHook(() => useDocumentBrowserModel());
  await act(settled);
  const asked: string[] = [];
  relay.instead = ({ workspace, method, path }) => void asked.push(`${workspace} ${method} ${path}`);
  env.IS_REACT_ACT_ENVIRONMENT = false;
  await how();
  await settled();
  expect(activeWorkspaceId()).toBe('ws-b');
  return asked;
}
/** The workspace refuses the old token, as once its time is over. */
const refused = () => {
  const { instead } = relay;
  let isRefused = false;
  relay.instead = (request) => (request.path === '/api/docs' && !isRefused ? ((isRefused = true), 401) : instead(request));
  return useRelayDocumentStore.getState().fetchDocumentList().catch(() => undefined);
};
/** Somebody comes back to the app shortly before that. */
const wake = () => {
  useConnectionStore.setState({ tokenExpiresAt: Date.now() + 30_000 });
  useCollaborationStore.getState().handleAppWake();
};

it.each([
  ['when it’s refused, with Documents on the screen', refused, true],
  ['when it’s refused, with nothing that would ask', refused, false],
  ['on coming back to the app, with Documents on the screen', wake, true],
  ['on coming back to the app, with nothing that would ask', wake, false],
])('its documents are listed, and none of the first’s, %s', async (_, how, isShown) => {
  await renewed(how, isShown);
  expect(Object.keys(useRelayDocumentStore.getState().relayDocuments)).toEqual(['doc-b']);
  expect(collectionsHere()).toBe('known');
  const filed = Object.values(useDocumentRegistry.getState().entries).map(({ record }) => ['workspaceId' in record && record.workspaceId, record.id]);
  expect(filed.sort()).toEqual([['ws-a', 'doc-a'], ['ws-a', 'loose'], ['ws-b', 'doc-b']]);
});

it('and what’s made then is the next one’s, over whichever way the token came', async () => {
  // Another tab's, as `ensureCollabSession` takes it on: nothing replaces the connection.
  const asked = await renewed(() => takeOnSessionIn('ws-b'), false);
  syncedActions.createCollection('Soundings', undefined, 'workspace');
  await settled();
  await settled();
  expect(relay.workspaces['ws-b']!.collections.map(({ name }) => name)).toEqual(['B collection', 'Soundings']);
  expect(relay.workspaces['ws-a']!.collections.map(({ name }) => name)).toEqual(['A collection']);
  expect(asked.filter((request) => request.startsWith('ws-a'))).toEqual([]);
});

it('and the first one’s documents aren’t deleted there', async () => {
  const asked = await renewed(() => takeOnSessionIn('ws-b'), false);
  await expect(useRelayDocumentStore.getState().deleteFromHost('doc-a')).rejects.toThrow('another workspace');
  expect(asked.filter((request) => request.includes('DELETE'))).toEqual([]);
});

it('but what’s under way at a switch ends where it began, and its refusal says nothing of the next', async () => {
  await settled();
  const first = getDocProvider()!;
  const asked: string[] = [];
  let isRefusing = false;
  relay.instead = ({ workspace, path }) => (asked.push(`${workspace} ${path}`), isRefusing && workspace === 'ws-a' ? 401 : undefined);
  await signInTo('ws-b');
  await settled();
  const second = getDocProvider();
  asked.length = 0;
  await first.listDocuments();
  isRefusing = true;
  registerTokenRefresher(async () => null);
  await first.listDocuments().catch(() => undefined);
  await settled();
  expect(asked).toEqual(['ws-a /api/docs', 'ws-a /api/docs']);
  expect(getDocProvider()).toBe(second);
  expect(useRelayDocumentStore.getState().authenticated).toBe(true);
});
