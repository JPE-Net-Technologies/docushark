/**
 * What the workspace is called that this tab is in, when another tab has gone to
 * another one: both save their sign-in in the same place.
 */
import { renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { loadConnection, saveConnection } from '../../api/relayConnection';
import { useConnectionStore } from '../../store/connectionStore';
import { closeWorkspaces, openWorkspaces, settled, signInTo, takeOnSessionIn } from '../../test/twoWorkspaces';
import { useActiveWorkspaceName, useSavedWorkspace } from './useSavedWorkspace';

const RELAY = 'http://relay.test';
const token = () => useConnectionStore.getState().token!;
const saved = async () => (await loadConnection())?.workspaceName ?? null;

beforeEach(openWorkspaces);
afterEach(closeWorkspaces);

it('is never what the other one is called, and stays what it was', async () => {
  await signInTo('ws-b');
  const theirs = token();
  await signInTo('ws-a');
  const mine = token();
  await saveConnection(RELAY, theirs, { workspaceName: 'North Pier', workspaceSlug: 'ws-b' }); // the other tab switches
  // Nothing has shown the name in this tab until now.
  const { result } = renderHook(() => [useActiveWorkspaceName(), useSavedWorkspace().name]);
  await waitFor(() => expect(result.current).toEqual(['Harbour Survey', 'Harbour Survey']));
  await saveConnection(RELAY, mine); // this one opens a document
  expect(await saved()).toBe('Harbour Survey');
  // Everything that shows a name reads it again with a new token.
  useConnectionStore.getState().setToken(`${mine}2`, Date.now() + 60_000);
  await settled();
  expect(result.current).toEqual(['Harbour Survey', 'Harbour Survey']);
});

it('is nothing rather than what the other one is called, for a tab that never knew', async () => {
  await saveConnection(RELAY, null, { workspaceName: 'North Pier', workspaceSlug: 'ws-b' });
  useConnectionStore.getState().setToken(`x.${btoa(JSON.stringify({ sub: 'dev', wsp: [{ id: 'ws-new', role: 'member' }] }))}.x`);
  const { result } = renderHook(() => [useActiveWorkspaceName(), useSavedWorkspace().name]);
  await settled();
  expect(result.current).toEqual([null, null]);
});

it('is that of the other one once this tab goes there too, and nothing when nobody is signed in', async () => {
  await signInTo('ws-a');
  const { result } = renderHook(() => [useActiveWorkspaceName(), useSavedWorkspace().name]);
  await waitFor(() => expect(result.current).toEqual(['Harbour Survey', 'Harbour Survey']));
  await takeOnSessionIn('ws-b');
  await waitFor(() => expect(result.current).toEqual(['North Pier', 'North Pier']));
  useConnectionStore.getState().setToken(null);
  // The documents listed are still that workspace's.
  await waitFor(() => expect(result.current).toEqual(['North Pier', null]));
});
