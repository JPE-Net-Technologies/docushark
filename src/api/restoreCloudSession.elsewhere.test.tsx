/**
 * A sign-in with a device code has one token for all of a person's workspaces.
 * Taken out of the first one, they get the next with the token's renewal, and
 * nothing of the first is filed under it.
 */
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { activeWorkspaceId } from '../store/activeWorkspace';
import { useConnectionStore } from '../store/connectionStore';
import { useDocumentRegistry } from '../store/documentRegistry';
import { asksFor, useRelayDocumentStore, type DocumentProvider } from '../store/relayDocumentStore';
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

it.each([
  ['with Documents on the screen', true],
  ['with nothing that would ask for a list', false],
])('its documents are listed, and none of the first’s, %s', async (_, isShown) => {
  if (isShown) renderHook(() => useDocumentBrowserModel());
  await act(settled);
  let isRefused = false; // that starts the renewal, as its time does
  relay.instead = ({ path }) => (path === '/api/docs' && !isRefused ? ((isRefused = true), 401) : undefined);
  env.IS_REACT_ACT_ENVIRONMENT = false;
  await useRelayDocumentStore.getState().fetchDocumentList().catch(() => undefined);
  await settled();
  expect(activeWorkspaceId()).toBe('ws-b');
  expect(Object.keys(useRelayDocumentStore.getState().relayDocuments)).toEqual(['doc-b']);
  const filed = Object.values(useDocumentRegistry.getState().entries).map(({ record }) => ['workspaceId' in record && record.workspaceId, record.id]);
  expect(filed.sort()).toEqual([['ws-a', 'doc-a'], ['ws-a', 'loose'], ['ws-b', 'doc-b']]);
});

it('a list goes by the workspace only where both are known', () => {
  const of = (id: string | null) => ({ workspaceId: () => id }) as DocumentProvider;
  expect([asksFor(of('a'), 'a'), asksFor(of('a'), 'b')]).toEqual([true, false]);
  // Nobody signed in, a relay of one's own whose tokens name none, and a provider that can't tell.
  expect([asksFor(null, 'b'), asksFor(of(null), 'b'), asksFor(of('a'), null), asksFor({} as DocumentProvider, 'b')]).toEqual([true, true, true, true]);
});
