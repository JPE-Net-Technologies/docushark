import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { webClient, type WorkspaceSummary } from '../../api/webClient';
import { CloudSignInHost } from '../cloud/CloudSignInHost';
import { useCloudSignInStore } from '../cloud/cloudSignInStore';
import { RailWorkspaceSwitcher } from './RailWorkspaceSwitcher';

afterEach(() => {
  cleanup();
  useCloudSignInStore.getState().close();
  vi.restoreAllMocks();
});

const workspace = (name: string, role: WorkspaceSummary['role']): WorkspaceSummary => ({
  id: name,
  name,
  slug: null,
  region: 'yyz',
  role,
});

/** Open the menu as somebody who belongs to these; returns what asks for a workspace of one's own. */
async function openMenu(roster: WorkspaceSummary[] | Error, signedIn = true) {
  vi.spyOn(webClient, 'listWorkspaces').mockImplementation(async () => {
    if (roster instanceof Error) throw roster;
    return roster;
  });
  const onCreateWorkspace = vi.fn();
  render(
    <RailWorkspaceSwitcher
      signedIn={signedIn}
      isConnectedToHost={false}
      onOpenWebAccount={vi.fn()}
      onCreateWorkspace={onCreateWorkspace}
    />,
  );
  await act(async () => {});
  await act(async () => fireEvent.click(screen.getByRole('button', { expanded: false })));
  return onCreateWorkspace;
}
const create = () => screen.queryByRole('menuitem', { name: 'Create your own workspace' });

describe('the workspace menu', () => {
  it('has the keyboard again when the sign-in window it opened closes', async () => {
    render(
      <>
        <RailWorkspaceSwitcher
          signedIn={false}
          isConnectedToHost={false}
          onOpenWebAccount={vi.fn()}
          onCreateWorkspace={vi.fn()}
        />
        <CloudSignInHost />
      </>,
    );
    const menu = screen.getByTitle('Sign in to DocuShark Cloud');
    fireEvent.click(menu);
    const item = screen.getByRole('menuitem', { name: 'Sign in to DocuShark Cloud' });
    item.focus();
    fireEvent.click(item);
    fireEvent.click(await screen.findByLabelText('Close'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(menu);
  });

  it('offers a workspace of their own to somebody who has only joined others', async () => {
    const onCreateWorkspace = await openMenu([workspace('Harbour Survey', 'member'), workspace('Reef Notes', 'viewer')]);
    // Right after the ones they have.
    const items = screen.getAllByRole('menuitem').map((item) => item.textContent);
    expect(items.findIndex((text) => text?.includes('Reef Notes')) + 1).toBe(items.indexOf('Create your own workspace'));
    fireEvent.click(create()!);
    expect(onCreateWorkspace).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it.each(['Create your own workspace', 'Open web account'])('has the keyboard again after "%s"', async (name) => {
    await openMenu([workspace('Harbour Survey', 'member')]);
    const item = screen.getByRole('menuitem', { name });
    item.focus();
    fireEvent.click(item);
    expect(document.activeElement).toBe(screen.getByRole('button', { expanded: false }));
  });

  it('does not offer it to somebody who has one, is signed out, or whose workspaces could not be read', async () => {
    await openMenu([workspace('Harbour Survey', 'member'), workspace('Mine', 'owner')]);
    expect(screen.getByText('Mine')).toBeDefined();
    expect(create()).toBeNull();
    cleanup();
    await openMenu([workspace('Harbour Survey', 'member')], false);
    expect(create()).toBeNull();
    cleanup();
    await openMenu(new Error('unreachable'));
    expect(create()).toBeNull();
  });
});
