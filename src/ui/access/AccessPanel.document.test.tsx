/**
 * Changing who has a document, in the Access panel, with the app's own stores and questions:
 * nothing changed there is lost without a word, handing a document over says whom it takes
 * access from, and a publication that failed says so.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { AccessPanel } from './AccessPanel';
import { ConfirmDialogHost } from '../confirm/ConfirmDialog';
import { useConfirmStore } from '../confirm/confirmStore';
import { RelayError } from '../../api/relayClient';
import { WebClientError } from '../../api/webClient';
import { useConnectionStore } from '../../store/connectionStore';
import { useDocumentRegistry } from '../../store/documentRegistry';
import { useNotificationStore } from '../../store/notificationStore';
import { getEffectivePermission, useRelayDocumentStore, type DocumentProvider } from '../../store/relayDocumentStore';
import { useWorkspaceDirectory } from '../../store/workspaceDirectoryStore';
import type { DocumentMetadata } from '../../types/Document';

const site = vi.hoisted(() => ({
  getWorkspaceMembers: vi.fn(),
  listInvites: vi.fn(),
  getShareLink: vi.fn(),
  mintShareLink: vi.fn(),
  revokeShareLink: vi.fn(),
}));
vi.mock('../../api/webClient', async (original) => ({
  ...(await original<typeof import('../../api/webClient')>()),
  webClient: site,
}));
vi.mock('../components/RichSelect', () => ({
  RichSelect: ({ value, onChange, items, ariaLabel }: { value: string; onChange: (v: string) => void; items: { value: string; label: string }[]; ariaLabel: string }) => (
    <select aria-label={ariaLabel} value={value} onChange={(e) => onChange(e.target.value)}>
      {items.map((i) => (
        <option key={i.value} value={i.value}>
          {i.label}
        </option>
      ))}
    </select>
  ),
}));

const PEOPLE = { ada: ['Ada', 'owner'], ben: ['Ben', 'member'], chloe: ['Chloé', 'member'], dev: ['Dev', 'viewer'] } as const;
const everybody = Object.entries(PEOPLE).map(([userId, [displayName, role]]) => ({ userId, displayName, email: `${userId}@x.co`, role }));
const share = (userId: string, permission: 'view' | 'edit') => ({ userId, userName: userId, permission, sharedAt: 1 });

const server = { updateDocumentShares: vi.fn(), transferDocumentOwnership: vi.fn(), publishDocument: vi.fn(), unpublishDocument: vi.fn(), getPublishStatus: vi.fn() };
const UNPUBLISHED = { published: false, stale: false, maxBytes: null };
const PUBLISHED = { published: true, publishedAt: 1, bytes: 10, stale: true, maxBytes: null };
const LINK = { token: 'T', createdBy: 'ada', createdAt: null, publishedAt: null, revokedAt: null, viewCount: 0 };

/** The workspace's list as it's read from the server, by whoever is signed in. */
function listed(over: Partial<DocumentMetadata>) {
  const me = useConnectionStore.getState().user!;
  const plan: DocumentMetadata = { id: 'plan', name: 'Plan', pageCount: 1, createdAt: 1, modifiedAt: 1, ownerId: 'ada', ownerName: 'ada', sharedWith: [], ...over };
  useRelayDocumentStore.setState({ relayDocuments: { plan } });
  useDocumentRegistry.getState().registerRemote(plan, 'relay', getEffectivePermission(plan, me.id, me.role));
}

const onClose = vi.fn();
async function openAs(who: keyof typeof PEOPLE, over: Partial<DocumentMetadata> = {}) {
  const part = (v: object) => Buffer.from(JSON.stringify(v)).toString('base64url');
  useConnectionStore.setState({ token: `${part({ alg: 'none' })}.${part({ sub: who })}.x` });
  useConnectionStore.getState().setUser({ id: who, username: who, role: PEOPLE[who][1] });
  listed(over);
  render(
    <>
      <AccessPanel scope="document" documentId="plan" onClose={onClose} />
      <ConfirmDialogHost />
    </>,
  );
  await waitFor(() => expect(screen.getByText('4 members · 1 with full access')).toBeTruthy());
}

const rung = () => within(screen.getByText('This document').closest<HTMLElement>('.access-rung')!);
const link = () => within(screen.getByText('Anyone with the link').closest<HTMLElement>('.access-rung')!);
const row = (name: string) => rung().getAllByText(name).find((e) => e.matches('.access-person__name'))!.closest<HTMLElement>('li')!;
/** Who is listed on the document, in order. */
const listedThere = () => rung().getAllByRole('listitem').map((li) => li.querySelector('.access-person__name')!.firstChild!.textContent);
const set = (name: string, to: string) => fireEvent.change(rung().getByLabelText(`Access for ${name}`), { target: { value: to } });
const press = async (name: string | RegExp, where: Pick<typeof screen, 'getByRole'> = screen) => {
  await act(async () => {
    fireEvent.click(where.getByRole('button', { name }));
  });
};
const question = () => screen.queryByRole('alertdialog');
const alerts = () => screen.queryAllByRole('alert').map((a) => a.textContent);

beforeEach(() => {
  vi.clearAllMocks();
  site.getWorkspaceMembers.mockResolvedValue(everybody);
  site.listInvites.mockResolvedValue([]);
  site.getShareLink.mockResolvedValue(null);
  for (const call of Object.values(server)) call.mockResolvedValue(undefined);
  server.getPublishStatus.mockResolvedValue(UNPUBLISHED);
  useRelayDocumentStore.getState().setProvider(server as unknown as DocumentProvider);
  useConfirmStore.setState({ current: null, queue: [] });
});
afterEach(() => {
  cleanup();
  useRelayDocumentStore.getState().setProvider(null);
  useRelayDocumentStore.setState({ relayDocuments: {}, error: null });
  useDocumentRegistry.setState({ entries: {} });
  useNotificationStore.getState().dismissAll();
  useWorkspaceDirectory.getState().clear();
  useConnectionStore.getState().reset();
});

describe('changes that aren’t saved', () => {
  const ways: [string, () => void][] = [
    ['the X', () => fireEvent.click(screen.getByRole('button', { name: 'Close' }))],
    ['Escape', () => fireEvent.keyDown(document.body, { key: 'Escape' })],
    [
      'a press outside',
      () => {
        const outside = document.querySelector('.modal-shell__overlay')!;
        fireEvent.pointerDown(outside);
        fireEvent.click(outside);
      },
    ],
  ];

  it.each(ways)('are asked about before the panel closes (%s), and kept', async (_, close) => {
    await openAs('ada', { sharedWith: [share('ben', 'edit')] });
    set('Ben', 'view');
    await act(async () => close());
    expect(question()?.textContent).toContain('Discard changes?');
    await press('Keep editing');
    expect(question()).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(rung().getByRole('button', { name: 'Save 1 change' })).toBeTruthy();
  });

  it.each(ways)('or discarded (%s)', async (_, close) => {
    await openAs('ada', { sharedWith: [share('ben', 'edit')] });
    set('Ben', 'none');
    await act(async () => close());
    await press('Discard changes');
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(server.updateDocumentShares).not.toHaveBeenCalled();
  });

  it.each(ways)('nobody is asked when there are none (%s)', async (_, close) => {
    await openAs('ada', { sharedWith: [share('ben', 'edit')] });
    set('Ben', 'view');
    set('Ben', 'edit');
    await act(async () => close());
    expect(question()).toBeNull();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('nor once they’re saved', async () => {
    await openAs('ada', { sharedWith: [share('ben', 'edit')] });
    set('Ben', 'view');
    await press('Save 1 change');
    await press('Close');
    expect(question()).toBeNull();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('stay when the workspace’s list is read again, with what it brings', async () => {
    await openAs('ada', { sharedWith: [share('ben', 'edit')] });
    set('Ben', 'view');
    act(() => listed({ sharedWith: [share('ben', 'edit'), share('chloe', 'edit')] }));
    await press('Save 1 change');
    expect(server.updateDocumentShares).toHaveBeenCalledWith('plan', [
      { userId: 'ben', userName: 'Ben', permission: 'view' },
      { userId: 'chloe', userName: 'Chloé', permission: 'edit' },
    ]);
  });

  it('somebody added and taken off again is no change', async () => {
    await openAs('ada');
    fireEvent.change(rung().getByLabelText('Add a person'), { target: { value: 'ben' } });
    await press('Add', rung());
    expect(rung().getByRole('button', { name: 'Save 1 change' })).toBeTruthy();
    expect(listedThere()).toEqual(['Ada', 'Ben']);
    set('Ben', 'none');
    expect(listedThere()).toEqual(['Ada']);
    expect(rung().getByRole<HTMLButtonElement>('button', { name: 'Save changes' }).disabled).toBe(true);
  });

  it('a save on its way isn’t asked about, and says so when it fails after the panel closed', async () => {
    let fail!: (error: Error) => void;
    server.updateDocumentShares.mockReturnValue(new Promise((_, reject) => (fail = reject)));
    await openAs('ada', { sharedWith: [share('ben', 'edit')] });
    set('Ben', 'view');
    await press('Save 1 change');
    await press('Close');
    expect(question()).toBeNull();
    expect(onClose).toHaveBeenCalledTimes(1);
    cleanup();
    await act(async () => fail(new TypeError('Failed to fetch')));
    expect(useNotificationStore.getState().notifications.map((n) => n.message)).toEqual([
      'Who has access to “Plan” couldn’t be saved. DocuShark can’t be reached. Check your connection and try again.',
    ]);
  });

  it('are still there after a save that failed, which says why in the panel', async () => {
    server.updateDocumentShares.mockRejectedValue(new RelayError(403, '/api/docs/plan/share', 'ERR_SHARE_FORBIDDEN'));
    await openAs('ada', { sharedWith: [share('ben', 'edit')] });
    set('Ben', 'view');
    await press('Save 1 change');
    expect(alerts()).toEqual([
      'Who has access to “Plan” couldn’t be saved. Only the document’s owner or the workspace’s owner can change who has access.',
    ]);
    expect(rung().getByRole('button', { name: 'Save 1 change' })).toBeTruthy();
  });
});

describe('making somebody else the owner', () => {
  it('names whose the document is, and what they lose', async () => {
    await openAs('ada', { ownerId: 'chloe', ownerName: 'chloe', sharedWith: [share('ben', 'edit')] });
    await press('Make owner', within(row('Ben')));
    expect(question()?.textContent).toContain('Ben becomes this document’s owner instead of Chloé.');
    expect(question()?.textContent).toContain('Chloé can’t open it any more');
    await press('Make owner', within(question()!));
    expect(server.transferDocumentOwnership).toHaveBeenCalledWith('plan', 'ben', 'Ben');
    expect(screen.getByText('Ben owns it')).toBeTruthy();
    expect(listedThere()).toEqual(['Ben', 'Ada']);
    // The workspace's owner still manages it.
    expect(rung().getByRole('button', { name: 'Save changes' })).toBeTruthy();
  });

  it('says what somebody loses who gives away their own', async () => {
    await openAs('ben', { ownerId: 'ben', ownerName: 'ben', sharedWith: [share('chloe', 'edit')] });
    await press('Make owner', within(row('Chloé')));
    expect(question()?.textContent).toContain('You can still edit it, but no longer share, publish or delete it.');
    await press('Make owner', within(question()!));
    expect(rung().queryByRole('button', { name: 'Save changes' })).toBeNull();
    expect(rung().getByText(/^Only the document’s owner or the workspace’s owner can change/)).toBeTruthy();
  });

  it('drops the changes they hadn’t saved, having said so, and doesn’t show them as made', async () => {
    await openAs('ben', { ownerId: 'ben', ownerName: 'ben', sharedWith: [share('chloe', 'edit'), share('dev', 'edit')] });
    set('Dev', 'view');
    await press('Make owner', within(row('Chloé')));
    expect(question()?.textContent).toContain('The changes you haven’t saved here are lost.');
    await press('Make owner', within(question()!));
    expect(row('Dev').textContent).toContain('Can edit');
    await press('Close');
    expect(question()).toBeNull();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('changes nothing when it’s cancelled, or refused, and then says why', async () => {
    await openAs('ada', { sharedWith: [share('ben', 'edit')] });
    await press('Make owner', within(row('Ben')));
    await press('Cancel');
    expect(server.transferDocumentOwnership).not.toHaveBeenCalled();
    server.transferDocumentOwnership.mockRejectedValue(new RelayError(500, '/api/docs/plan/transfer', 'write failed: 3'));
    await press('Make owner', within(row('Ben')));
    await press('Make owner', within(question()!));
    expect(alerts()).toEqual(['Ben couldn’t be made the owner of “Plan”. Try again in a moment.']);
    expect(screen.getByText('You own it')).toBeTruthy();
  });

  it('is offered beside nobody who couldn’t use it: a Viewer, or somebody who has left', async () => {
    await openAs('ada', { sharedWith: [share('ben', 'edit'), share('dev', 'edit'), { ...share('gone', 'edit'), userName: 'Imani' }] });
    const offered = (name: string) => within(row(name)).queryByRole('button', { name: 'Make owner' }) !== null;
    expect([offered('Ben'), offered('Dev'), offered('Imani')]).toEqual([true, false, false]);
  });

  it('nor beside anybody while their roles aren’t known yet', async () => {
    let arrive!: (people: unknown[]) => void;
    site.getWorkspaceMembers.mockReturnValue(new Promise((resolve) => (arrive = resolve)));
    const opened = openAs('ada', { sharedWith: [{ ...share('ben', 'edit'), userName: 'Ben' }] });
    await waitFor(() => expect(rung().getByText('Ben')).toBeTruthy());
    expect(rung().queryByRole('button', { name: 'Make owner' })).toBeNull();
    await act(async () => arrive(everybody));
    await opened;
    expect(rung().getByRole('button', { name: 'Make owner' })).toBeTruthy();
  });
});

describe('an owner who has left the workspace', () => {
  it('is marked so', async () => {
    await openAs('ada', { ownerId: 'gone', ownerName: 'Imani', sharedWith: [share('ben', 'edit')] });
    expect(screen.getByText('Its owner has left the workspace')).toBeTruthy();
    expect(row('Imani').textContent).toContain('Former member');
    await press('Make owner', within(row('Ben')));
    expect(question()?.textContent).toContain('Imani has left the workspace, so nothing changes for them.');
  });

  it('isn’t an integration, nor an id', async () => {
    await openAs('ada', { ownerId: 'service:mcp', ownerName: 'MCP integration' });
    expect(screen.getByText('MCP integration owns it')).toBeTruthy();
    expect(rung().queryByText('Former member')).toBeNull();
    cleanup();
    await openAs('ada', { ownerId: 'gone', ownerName: 'gone' });
    expect(listedThere()).toEqual(['Unknown user', 'Ada']);
  });
});

describe('publishing that fails', () => {
  const tryIt = async (name: string) => {
    await waitFor(() => expect(link().getByRole('button', { name })).toBeTruthy());
    await press(name, link());
  };

  it.each<[string, Error, string]>([
    ['no connection', new TypeError('Failed to fetch'), 'This document couldn’t be published. DocuShark can’t be reached. Check your connection and try again.'],
    ['words for developers', new RelayError(500, '/publish', 'os error 28'), 'This document couldn’t be published. Try again in a moment.'],
    ['a refusal', new RelayError(403, '/publish', 'ERR_DELETE_FORBIDDEN'), 'Only the document’s owner or the workspace’s owner can publish it.'],
  ])('says so, and still does once its state was read again (%s)', async (_, error, said) => {
    server.publishDocument.mockRejectedValue(error);
    await openAs('ada');
    await tryIt('Publish to the web');
    await waitFor(() => expect(server.getPublishStatus).toHaveBeenCalledTimes(2));
    expect(alerts()).toEqual([said]);
    // Trying again starts afresh.
    server.publishDocument.mockResolvedValue({ artifactKey: 'a', manifestKey: 'm', bytes: 10 });
    site.mintShareLink.mockResolvedValue(LINK);
    await tryIt('Publish to the web');
    expect(alerts()).toEqual([]);
  });

  it('isn’t called published where only its link is missing', async () => {
    server.publishDocument.mockResolvedValue({ artifactKey: 'a', manifestKey: 'm', bytes: 10 });
    site.mintShareLink.mockRejectedValue(new WebClientError(403, 'forbidden'));
    await openAs('ada');
    server.getPublishStatus.mockResolvedValue(PUBLISHED);
    await tryIt('Publish to the web');
    expect(alerts()).toEqual([
      'This document isn’t on the web yet, because its link couldn’t be made. Its link was turned off, and only the person who first published this document or the workspace’s owner can turn it on again.',
    ]);
  });

  it('nor called failed where readers have the new version', async () => {
    server.getPublishStatus.mockResolvedValue(PUBLISHED);
    site.getShareLink.mockResolvedValue(LINK);
    server.publishDocument.mockResolvedValue({ artifactKey: 'a', manifestKey: 'm', bytes: 10 });
    site.mintShareLink.mockRejectedValue(new WebClientError(500, 'http_500'));
    await openAs('ada');
    await tryIt('Republish');
    expect(alerts()).toEqual(['Readers see the new version, and the link works as before. Only its details couldn’t be updated.']);
  });

  it('a link that couldn’t be turned off still works, and says who can turn it off', async () => {
    server.getPublishStatus.mockResolvedValue(PUBLISHED);
    site.getShareLink.mockResolvedValue(LINK);
    site.revokeShareLink.mockRejectedValue(new WebClientError(403, 'forbidden'));
    await openAs('ben', { ownerId: 'ben', ownerName: 'ben' });
    await tryIt('Turn off link');
    await press('Turn off link', within(question()!));
    expect(alerts()).toEqual([
      'The link couldn’t be turned off, so it still works. Only the person who first published this document or the workspace’s owner can turn it off.',
    ]);
  });

  it('its state that couldn’t be read says so in words', async () => {
    server.getPublishStatus.mockRejectedValue(new RelayError(503, '/publish', 'storage: 0x1f'));
    await openAs('ada');
    await waitFor(() => expect(alerts()).toEqual(['Whether this document is published couldn’t be checked. Try again in a moment.']));
  });
});
