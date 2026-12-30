/**
 * Two ways out of a workspace in the account window, which used to sound alike: leaving it, and
 * taking it off this device. Each asks first and says what goes and what stays, and a failure
 * says which half of it didn't happen.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { CloudConnectPanel } from './CloudConnectPanel';
import { ConfirmDialogHost } from '../confirm/ConfirmDialog';
import { useConfirmStore } from '../confirm/confirmStore';
import { saveConnection } from '../../api/relayConnection';
import { WebClientError } from '../../api/webClient';
import { useConnectionStore } from '../../store/connectionStore';
import { useNotificationStore } from '../../store/notificationStore';
import { useRelayDocumentStore } from '../../store/relayDocumentStore';
import { useWorkspaceDirectory } from '../../store/workspaceDirectoryStore';

const h = vi.hoisted(() => ({ removeCurrentWorkspace: vi.fn(), leaveWorkspace: vi.fn() }));
vi.mock('../../services/removeWorkspace', () => ({ removeCurrentWorkspace: h.removeCurrentWorkspace }));
vi.mock('../../api/webClient', async (original) => ({
  ...(await original<typeof import('../../api/webClient')>()),
  webClient: { leaveWorkspace: h.leaveWorkspace, getWorkspaceMembers: async () => [], listWorkspaces: async () => [] },
}));

const onClose = vi.fn();
const press = (name: string) =>
  act(async () => {
    const button = screen.getByRole('button', { name });
    button.focus();
    fireEvent.click(button);
  });
const question = () => screen.queryByRole('alertdialog');
const told = () => useNotificationStore.getState().notifications.map((n) => n.message);

beforeEach(async () => {
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  h.removeCurrentWorkspace.mockResolvedValue(undefined);
  h.leaveWorkspace.mockResolvedValue(undefined);
  useConfirmStore.setState({ current: null, queue: [] });
  const token = `x.${btoa(JSON.stringify({ sub: 'ben', wsp: [{ id: 'ws', role: 'member' }] }))}.x`;
  await saveConnection('https://relay.test', token, { workspaceName: 'Harbour Survey' });
  useConnectionStore.getState().setToken(token, null);
  useConnectionStore.getState().setUser({ id: 'ben', username: 'Ben', role: 'member' });
  useRelayDocumentStore.setState({ authenticated: true });
  render(
    <>
      <CloudConnectPanel onClose={onClose} />
      <ConfirmDialogHost />
    </>,
  );
  await waitFor(() => expect(screen.getByText('Harbour Survey')).toBeTruthy());
});
afterEach(() => {
  cleanup();
  useNotificationStore.getState().dismissAll();
  useRelayDocumentStore.setState({ authenticated: false });
  useWorkspaceDirectory.getState().clear();
  useConnectionStore.getState().reset();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe('taking a workspace off this device', () => {
  it('says that the workspace stays, and what’s lost here', async () => {
    expect(screen.queryByText(/Remove workspace/)).toBeNull();
    await press('Remove from this device…');
    expect(question()?.textContent).toContain('Remove Harbour Survey from this device?');
    expect(question()?.textContent).toContain('Changes that haven’t synced yet are lost.');
    expect(question()?.textContent).toContain('The workspace stays as it is, for you and for everybody in it.');
    expect(h.removeCurrentWorkspace).not.toHaveBeenCalled();
  });

  it('does nothing when it’s cancelled, and gives the focus back', async () => {
    await press('Remove from this device…');
    expect(question()!.contains(document.activeElement)).toBe(true);
    await press('Cancel');
    expect(h.removeCurrentWorkspace).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Remove from this device…' }));
  });

  it('does it, and leaves nobody’s workspace', async () => {
    await press('Remove from this device…');
    await press('Remove from this device');
    expect(h.removeCurrentWorkspace).toHaveBeenCalledTimes(1);
    expect(h.leaveWorkspace).not.toHaveBeenCalled();
    expect(told()).toEqual(['The workspace and its documents were removed from this device.']);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('leaving a workspace', () => {
  const leave = async () => {
    await press('Leave workspace…');
    await press('Leave workspace');
  };

  it('says what happens to their documents, their links and what’s on this device', async () => {
    await press('Leave workspace…');
    const said = question()?.textContent;
    expect(said).toContain('Leave Harbour Survey?');
    expect(said).toContain('You lose access to every document in it, your own included.');
    expect(said).toContain('Your documents stay there');
    expect(said).toContain('Links you published stop working.');
    expect(said).toContain('are deleted from this device, and changes that haven’t synced yet are lost.');
  });

  it('that fails keeps everything here, and says why', async () => {
    h.leaveWorkspace.mockRejectedValue(new WebClientError(0, 'network_error', 'Failed to fetch'));
    await leave();
    expect(h.removeCurrentWorkspace).not.toHaveBeenCalled();
    expect(told()).toEqual(['DocuShark can’t be reached. Check your connection and try again.']);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('isn’t said to have failed where only clearing this device did', async () => {
    h.removeCurrentWorkspace.mockRejectedValue(new Error('IndexedDB'));
    await leave();
    expect(told()).toEqual(['You left the workspace, but some of its documents may still be on this device.']);
  });
});
