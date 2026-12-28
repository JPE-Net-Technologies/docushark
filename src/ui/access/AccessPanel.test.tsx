/**
 * Access panel (JP-456).
 *
 * The panel's whole claim is that provenance is legible — that you can see
 * *why* someone can open a document. These tests pin that claim, plus the two
 * rules the copy asserts:
 *
 *  - a workspace **owner** holds owner rights on every document (the relay's
 *    `get_user_permission` returns Owner for `wsp[].role == "owner"` before it
 *    looks at shares), so they appear on a document with "owns the workspace"; and
 *  - plain membership grants **nothing** — those people only appear once
 *    explicitly shared with.
 *
 * If either drifts from `relay/src/server/permissions.rs`, the panel starts
 * lying to users about who can read their documents, which is worth a test.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, cleanup, waitFor, fireEvent } from '@testing-library/react';
import { AccessPanel } from './AccessPanel';
import { useConnectionStore } from '../../store/connectionStore';
import { WebClientError } from '../../api/webClient';
import { confirmDialog } from '../confirm/confirmStore';

const h = vi.hoisted(() => ({
  members: [] as unknown[],
  getWorkspaceMembers: vi.fn(),
  listInvites: vi.fn(async () => []),
  entries: {} as Record<string, unknown>,
  relayDocuments: {} as Record<string, unknown>,
  currentUser: { id: 'u-owner', username: 'Justin', role: 'owner' } as unknown,
  updateDocumentShares: vi.fn(async () => {}),
  createInvite: vi.fn(),
  revokeInvite: vi.fn(),
  removeMember: vi.fn(),
  told: vi.fn(),
}));

vi.mock('../../api/webClient', async (original) => ({
  ...(await original<typeof import('../../api/webClient')>()),
  webClient: {
    getWorkspaceMembers: h.getWorkspaceMembers,
    listInvites: h.listInvites,
    createInvite: h.createInvite,
    revokeInvite: h.revokeInvite,
    removeMember: h.removeMember,
  },
}));
vi.mock('../../store/documentRegistry', () => ({
  useDocumentRegistry: Object.assign(
    (sel: (s: unknown) => unknown) => sel({ entries: h.entries, updateRecord: vi.fn() }),
    { getState: () => ({ entries: h.entries, updateRecord: vi.fn() }) },
  ),
}));
vi.mock('../../store/relayDocumentStore', () => ({
  useRelayDocumentStore: (sel: (s: unknown) => unknown) =>
    sel({
      relayDocuments: h.relayDocuments,
      updateDocumentShares: h.updateDocumentShares,
      transferDocumentOwnership: vi.fn(),
    }),
}));
vi.mock('../../store/userStore', () => ({
  useUserStore: (sel: (s: unknown) => unknown) => sel({ currentUser: h.currentUser }),
}));
vi.mock('../../store/notificationStore', () => ({
  useNotificationStore: { getState: () => ({ success: vi.fn(), error: h.told, info: vi.fn() }) },
}));
vi.mock('../confirm/confirmStore', () => ({ confirmDialog: vi.fn(async () => true) }));
vi.mock('../components/RichSelect', () => ({
  RichSelect: ({ ariaLabel }: { ariaLabel?: string }) => <button type="button">{ariaLabel}</button>,
}));

const OWNER = { userId: 'u-owner', displayName: 'Justin', email: 'j@x.co', role: 'owner' };
const MEMBER = { userId: 'u-mem', displayName: 'Priya', email: 'p@x.co', role: 'member' };
const SHAREE = { userId: 'u-share', displayName: 'Tom', email: 't@x.co', role: 'member' };

const DOC_ID = 'doc-1';

function seedDocument(shares: Array<{ userId: string; userName: string; permission: string }>) {
  h.entries = {
    [DOC_ID]: {
      record: {
        type: 'remote',
        id: DOC_ID,
        name: 'Quarterly Plan',
        ownerId: 'u-owner',
        ownerName: 'Justin',
        permission: 'owner',
      },
    },
  };
  h.relayDocuments = { [DOC_ID]: { sharedWith: shares } };
}

/** Signed in to the workspace as this person: the token names them, as a real one does. */
function signedInAs(userId: string) {
  const part = (claims: object) => Buffer.from(JSON.stringify(claims)).toString('base64url');
  useConnectionStore.setState({ token: `${part({ alg: 'RS256' })}.${part({ sub: userId })}.signature` });
}

beforeEach(() => {
  vi.clearAllMocks();
  signedInAs('u-owner');
  h.currentUser = { id: 'u-owner', username: 'Justin', role: 'owner' };
  h.getWorkspaceMembers.mockResolvedValue([OWNER, MEMBER, SHAREE]);
  h.listInvites.mockResolvedValue([]);
  seedDocument([]);
});
afterEach(cleanup);

describe('AccessPanel — the ladder', () => {
  const rungs = () => screen.getAllByRole('heading', { level: 3 }).map((h3) => h3.textContent);

  it('starts with the document it was opened from, and ends with the workspace', async () => {
    render(<AccessPanel scope="document" documentId={DOC_ID} onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByText('Priya')).toBeTruthy());
    expect(rungs()).toEqual(['This document', 'Anyone with the link', 'Collection', 'Workspace']);
  });

  it('starts with the workspace, and has no document, in workspace scope', async () => {
    render(<AccessPanel scope="workspace" documentId={null} onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByText('Priya')).toBeTruthy());
    expect(rungs()).toEqual(['Workspace', 'Collection']);
  });

  it('states that membership alone grants no document access', async () => {
    render(<AccessPanel scope="workspace" documentId={null} onClose={vi.fn()} />);

    // The relay grants None for an unshared document; the panel must not imply
    // that adding someone to the workspace shares your work with them.
    await waitFor(() =>
      expect(
        screen.getByText(/Everyone else needs to be added to a document/),
      ).toBeTruthy(),
    );
  });
});

describe('AccessPanel — who is looking', () => {
  const row = (name: string) => screen.getByText(name).closest('li')!;
  const open = async () => {
    render(<AccessPanel scope="workspace" documentId={null} onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByText('Priya')).toBeTruthy());
  };

  it('a member is themselves, and is offered nothing only the owner can do', async () => {
    signedInAs('u-mem');
    await open();
    expect(row('Priya').textContent).toContain('You');
    expect(row('Justin').textContent).not.toContain('You');
    expect(screen.queryByRole('button', { name: /Create invite link/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Remove / })).toBeNull();
    expect(h.listInvites).not.toHaveBeenCalled();
  });

  it('it’s the person signed in now, not when the panel was opened', async () => {
    signedInAs('u-mem');
    await open();
    act(() => signedInAs('u-owner'));
    expect(row('Justin').textContent).toContain('You');
    expect(screen.getByRole('button', { name: /Create invite link/ })).toBeTruthy();
  });

  it('the owner can invite, and remove anybody but themselves', async () => {
    await open();
    expect(row('Justin').textContent).toContain('You');
    expect(screen.getByRole('button', { name: /Create invite link/ })).toBeTruthy();
    expect(screen.getAllByRole('button', { name: /^Remove / }).map((b) => b.getAttribute('aria-label'))).toEqual([
      'Remove Priya from the workspace',
      'Remove Tom from the workspace',
    ]);
    expect(h.listInvites).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['u-owner', 'You own it'],
    ['u-mem', 'Justin owns it'],
  ])('to %s a document says "%s"', async (who, said) => {
    signedInAs(who);
    render(<AccessPanel scope="document" documentId={DOC_ID} onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByText(said)).toBeTruthy());
  });

  it('nobody is told that they own a document whose owner isn’t known', async () => {
    h.getWorkspaceMembers.mockResolvedValue([MEMBER]);
    delete (h.entries[DOC_ID] as { record: { ownerName?: string } }).record.ownerName;
    signedInAs('u-mem');
    render(<AccessPanel scope="document" documentId={DOC_ID} onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByText('Priya')).toBeTruthy());
    expect(screen.queryByText('You own it')).toBeNull();
  });

  it('somebody the list doesn’t have, or nobody, is offered nothing', async () => {
    signedInAs('u-elsewhere');
    await open();
    expect(screen.queryByText('You')).toBeNull();
    expect(screen.queryByRole('button', { name: /Create invite link/ })).toBeNull();
    cleanup();
    useConnectionStore.setState({ token: null });
    await open();
    expect(screen.queryByText('You')).toBeNull();
    expect(screen.queryByRole('button', { name: /Create invite link/ })).toBeNull();
  });
});

it('before somebody is removed, it says what becomes of their documents, links and copies', async () => {
  vi.mocked(confirmDialog).mockResolvedValueOnce(false);
  render(<AccessPanel scope="workspace" documentId={null} onClose={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Remove Priya from the workspace' }));
  const { title, message, details } = vi.mocked(confirmDialog).mock.calls[0]![0];
  expect(title).toBe('Remove Priya from the workspace?');
  expect(message).toContain('their own included. Those stay in the workspace');
  expect(details).toContain('Links they published stop working.');
  expect(details).toContain('They may keep copies that are already on their devices.');
  expect(h.removeMember).not.toHaveBeenCalled();
});

describe('AccessPanel — what it says when something fails', () => {
  const invites = async (error: Error) => {
    h.createInvite.mockRejectedValue(error);
    render(<AccessPanel scope="workspace" documentId={null} onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByRole('button', { name: /Create invite link/ })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: /Create invite link/ }));
    await waitFor(() => expect(h.told).toHaveBeenCalledTimes(1));
    return h.told.mock.calls[0]![0] as string;
  };

  it.each([
    ['the website’s own sentence', new WebClientError(500, 'create_failed', 'The change couldn’t be saved.'), 'The change couldn’t be saved.'],
    ['a refusal, in words', new WebClientError(403, 'owner_required'), 'Only the workspace’s owner can do this.'],
    ['somebody who was removed', new WebClientError(403, 'forbidden'), 'You aren’t in this workspace any more.'],
    ['a sign-in that has ended', new WebClientError(401, 'invalid_token'), 'You’re signed out of the workspace. Sign in again.'],
    ['nobody signed in', new WebClientError(0, 'not_signed_in', 'Not signed in to the cloud'), 'You’re signed out of the workspace. Sign in again.'],
    ['no connection, not the browser’s words', new WebClientError(0, 'network_error', 'Failed to fetch'), 'DocuShark can’t be reached. Check your connection and try again.'],
    ['a code nobody would understand', new WebClientError(502, 'http_502'), 'The invite link couldn’t be created. Try again in a moment.'],
    ['anything else', new TypeError('x is not a function'), 'The invite link couldn’t be created. Try again in a moment.'],
  ])('%s', async (_, error, said) => {
    expect(await invites(error)).toBe(said);
  });

  it('nor a code when a link or a person can’t be taken away', async () => {
    h.listInvites.mockResolvedValue([{ id: 'i1', url: 'https://example.com/invite/abc', role: 'member' }] as never);
    h.revokeInvite.mockRejectedValue(new WebClientError(502, 'http_502'));
    h.removeMember.mockRejectedValue(new WebClientError(502, 'http_502'));
    render(<AccessPanel scope="workspace" documentId={null} onClose={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Revoke invite' }));
    await waitFor(() => expect(h.told).toHaveBeenCalledWith('The invite link couldn’t be turned off. Try again in a moment.'));
    fireEvent.click(screen.getByRole('button', { name: 'Remove Priya from the workspace' }));
    await waitFor(() => expect(h.told).toHaveBeenCalledWith('Priya couldn’t be removed. Try again in a moment.'));
    expect(screen.getByText('Priya')).toBeTruthy();
  });

  it('somebody who had left already goes from the list without a word', async () => {
    h.removeMember.mockRejectedValue(new WebClientError(404, 'not_a_member'));
    render(<AccessPanel scope="workspace" documentId={null} onClose={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove Priya from the workspace' }));
    await waitFor(() => expect(screen.queryByText('Priya')).toBeNull());
    expect(h.told).not.toHaveBeenCalled();
  });

  it('a list that didn’t load says why in words', async () => {
    h.getWorkspaceMembers.mockRejectedValue(new WebClientError(500, 'http_500'));
    render(<AccessPanel scope="workspace" documentId={null} onClose={vi.fn()} />);
    const said = await screen.findByRole('alert');
    expect(said.textContent).toContain('The people in this workspace couldn’t be loaded.');
    expect(said.textContent).not.toContain('http_500');
    expect(said.textContent).toContain('Document sharing still works below.');
  });

  it.each([
    [new WebClientError(401, 'invalid_token'), 'You’re signed out of the workspace.'],
    [new WebClientError(403, 'forbidden'), 'You aren’t in this workspace any more.'],
    [new WebClientError(0, 'not_signed_in', 'Not signed in to the cloud'), 'You’re signed out of the workspace.'],
  ])('and doesn’t promise that sharing still works to somebody who’s out (%s)', async (error, why) => {
    h.getWorkspaceMembers.mockRejectedValue(error);
    render(<AccessPanel scope="workspace" documentId={null} onClose={vi.fn()} />);
    const said = await screen.findByRole('alert');
    expect(said.textContent).toContain(why);
    expect(said.textContent).not.toContain('Document sharing still works');
  });
});

describe('AccessPanel — provenance', () => {
  it('marks a workspace owner as inheriting access, not directly shared', async () => {
    // A second workspace owner who has NO explicit share on the document.
    h.getWorkspaceMembers.mockResolvedValue([
      OWNER,
      { ...MEMBER, role: 'owner' },
      SHAREE,
    ]);
    seedDocument([]);

    render(<AccessPanel scope="document" documentId={DOC_ID} onClose={vi.fn()} />);

    await waitFor(() => expect(screen.getByText('owns the workspace')).toBeTruthy());
    expect(screen.queryByText('shared directly')).toBeNull();
  });

  it('marks an explicit share as direct', async () => {
    seedDocument([{ userId: 'u-share', userName: 'Tom', permission: 'edit' }]);

    render(<AccessPanel scope="document" documentId={DOC_ID} onClose={vi.fn()} />);

    await waitFor(() => expect(screen.getByText('shared directly')).toBeTruthy());
  });

  it('does NOT list a plain member who has no share', async () => {
    seedDocument([]);

    render(<AccessPanel scope="document" documentId={DOC_ID} onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByText('This document')).toBeTruthy());

    // Priya is a workspace member with no share — the relay would refuse her,
    // so showing her on the document would be a lie.
    const docRung = screen.getByText('This document').closest('.access-rung');
    expect(docRung?.textContent).toContain('Justin');
    expect(docRung?.textContent).not.toContain('Priya');
  });

  it('flags a share held by someone no longer in the workspace', async () => {
    h.getWorkspaceMembers.mockResolvedValue([OWNER, MEMBER]);
    seedDocument([{ userId: 'u-gone', userName: 'Sam', permission: 'view' }]);

    render(<AccessPanel scope="document" documentId={DOC_ID} onClose={vi.fn()} />);

    await waitFor(() => expect(screen.getByText('Former member')).toBeTruthy());
  });

  it('says on the row what a former member can no longer do (DSK-17)', async () => {
    h.getWorkspaceMembers.mockResolvedValue([OWNER, MEMBER]);
    seedDocument([{ userId: 'u-gone', userName: 'Sam', permission: 'view' }]);
    render(<AccessPanel scope="document" documentId={DOC_ID} onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByText(/can no longer open this document/)).toBeTruthy());
  });

  it('removes every former member with one button, saved with the rest (DSK-17)', async () => {
    h.getWorkspaceMembers.mockResolvedValue([OWNER, MEMBER, SHAREE]);
    seedDocument([
      { userId: 'u-gone', userName: 'Sam', permission: 'view' },
      { userId: 'u-gone-2', userName: 'Lee', permission: 'edit' },
      { userId: 'u-share', userName: 'Tom', permission: 'view' },
    ]);
    render(<AccessPanel scope="document" documentId={DOC_ID} onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByText(/2 people listed here have left/)).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: 'Remove their access' }));
    expect(h.updateDocumentShares).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /Save 2 changes/ }));
    await waitFor(() => expect(h.updateDocumentShares).toHaveBeenCalledTimes(1));
    expect(h.updateDocumentShares).toHaveBeenCalledWith(DOC_ID, [
      { userId: 'u-share', userName: 'Tom', permission: 'view' },
    ]);
  });

  it('offers nothing to remove when everyone is still a member', async () => {
    seedDocument([{ userId: 'u-share', userName: 'Tom', permission: 'view' }]);
    render(<AccessPanel scope="document" documentId={DOC_ID} onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByText('Tom')).toBeTruthy());
    expect(screen.queryByRole('button', { name: 'Remove their access' })).toBeNull();
  });
});

describe('AccessPanel — permission gating', () => {
  it('hides share editing from a non-owner of the document', async () => {
    h.entries = {
      [DOC_ID]: {
        record: {
          type: 'remote',
          id: DOC_ID,
          name: 'Quarterly Plan',
          ownerId: 'u-other',
          ownerName: 'Someone',
          permission: 'editor',
        },
      },
    };
    h.relayDocuments = { [DOC_ID]: { sharedWith: [] } };

    render(<AccessPanel scope="document" documentId={DOC_ID} onClose={vi.fn()} />);

    await waitFor(() =>
      expect(screen.getByText('Only the document’s owner or the workspace’s owner can change who has access.')).toBeTruthy(),
    );
    expect(screen.queryByRole('button', { name: 'Add' })).toBeNull();
  });

  it('offers no change before the workspace’s listing has brought the share list (DSK-94)', async () => {
    // A save replaces the whole list on the relay: one made now would drop every share not shown.
    h.relayDocuments = {};
    render(<AccessPanel scope="document" documentId={DOC_ID} onClose={vi.fn()} />);

    await waitFor(() => expect(screen.getByText(/once the workspace’s documents have loaded/)).toBeTruthy());
    expect(screen.queryByRole('button', { name: 'Add' })).toBeNull();
  });

  it('offers the owner changes once the share list is here', async () => {
    render(<AccessPanel scope="document" documentId={DOC_ID} onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Add' })).toBeTruthy());
  });

  it('explains that a local document cannot be shared', async () => {
    h.entries = {
      [DOC_ID]: { record: { type: 'local', id: DOC_ID, name: 'Scratch' } },
    };

    render(<AccessPanel scope="document" documentId={DOC_ID} onClose={vi.fn()} />);

    await waitFor(() =>
      expect(screen.getByText(/This document is on this device only/)).toBeTruthy(),
    );
  });
});
