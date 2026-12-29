/**
 * Sharing from the editor (DSK-257): when the open document can be shared with
 * people, and what each Share command does.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useConnectionStore } from '../store/connectionStore';
import { useDocumentRegistry } from '../store/documentRegistry';
import { usePersistenceStore } from '../store/persistenceStore';
import { useRelayDocumentStore } from '../store/relayDocumentStore';
import { useUserStore } from '../store/userStore';
import type { DocumentRecord } from '../types/DocumentRegistry';
import { useAccessPanelStore } from '../ui/access/accessPanelStore';
import { registerAutoSaveFlush } from '../store/autoSaveGuard';
import { clearNotLive, setNotLive } from '../store/notLive';
import { currentShareActions, downloadCopy, SHARE_BLOCK_REASONS, shareBlock } from './shareActions';

const download = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('../storage/DocumentArchiveService', () => ({ exportAndDownloadDocumentArchive: download }));

const DOC = 'doc-1';

function open(record: Partial<DocumentRecord> | null): void {
  useDocumentRegistry.setState({
    activeDocumentId: record ? DOC : null,
    entries: record ? { [DOC]: { record: { id: DOC, name: 'Report', ...record } as DocumentRecord, isLoading: false } } : {},
  });
  usePersistenceStore.setState({ currentDocumentId: record ? DOC : null });
}

function signIn(role: string | null): void {
  useConnectionStore.setState({ token: role ? 'token' : null, tokenExpiresAt: null });
  useRelayDocumentStore.setState({ authenticated: role !== null });
  // The provider that reaches the workspace; the session stands it up.
  useRelayDocumentStore.getState().setProvider(role ? ({} as never) : null);
  useUserStore.setState({ currentUser: role ? ({ id: 'me', role } as never) : null });
}

beforeEach(() => {
  download.mockClear();
  useAccessPanelStore.setState({ isOpen: false, documentId: null, focus: null });
});
afterEach(() => {
  open(null);
  signIn(null);
});

describe('shareBlock', () => {
  it('lets the owner of a workspace document share it', () => {
    open({ type: 'remote', permission: 'owner' });
    signIn('member');
    expect(shareBlock()).toBeNull();
  });

  it('lets a workspace owner share any workspace document', () => {
    open({ type: 'remote', permission: 'editor' });
    signIn('owner');
    expect(shareBlock()).toBeNull();
  });

  it('says why a document can’t be shared', () => {
    open({ type: 'local' });
    signIn('member');
    expect(shareBlock()).toBe('local');
    open({ type: 'remote', permission: 'editor' });
    expect(shareBlock()).toBe('notOwner');
    open({ type: 'cached', permission: 'owner' });
    expect(shareBlock()).toBe('offline');
    open({ type: 'remote', permission: 'owner' });
    signIn(null);
    expect(shareBlock()).toBe('signedOut');
    open(null);
    expect(shareBlock()).toBe('noDocument');
  });

  it('says to sign in once the session’s provider is gone, its token kept until it expires (DSK-94)', () => {
    // Documents hides Edit permissions then; the Share menu offered it, and Save failed.
    open({ type: 'remote', permission: 'owner' });
    signIn('member');
    // What ending the session does.
    useRelayDocumentStore.getState().setProvider(null);
    useRelayDocumentStore.getState().setAuthenticated(false);
    expect(shareBlock()).toBe('signedOut');
    // Signing in again comes before connecting.
    open({ type: 'cached', permission: 'owner' });
    expect(shareBlock()).toBe('signedOut');
  });

  it('says to sign in once the token lapses, its provider not yet gone (DSK-94)', () => {
    open({ type: 'remote', permission: 'owner' });
    signIn('member');
    useConnectionStore.setState({ tokenExpiresAt: Date.now() - 1 });
    expect(shareBlock()).toBe('signedOut');
  });

  it('says to connect, not to sign in, when the connection drops (DSK-94)', () => {
    open({ type: 'remote', permission: 'owner' });
    signIn('member');
    // A drop clears `authenticated` while the session and its provider go on.
    useRelayDocumentStore.getState().setHostConnected(false);
    expect(useRelayDocumentStore.getState().authenticated).toBe(false);
    // Connecting again: sharing goes over the provider, not the socket.
    expect(shareBlock()).toBeNull();
    // The open document is kept as a copy until the connection is back.
    useDocumentRegistry.getState().convertToCached(DOC);
    expect(useDocumentRegistry.getState().entries[DOC]?.record.type).toBe('cached');
    expect(shareBlock()).toBe('offline');
  });

  it('has a reason for every block', () => {
    for (const reason of Object.values(SHARE_BLOCK_REASONS)) expect(reason.length).toBeGreaterThan(0);
  });
});

describe('the Share commands', () => {
  const command = (id: string) => currentShareActions().find((c) => c.id === id)!;

  it('are offered in the palette, the Tools grid and the Share menu', () => {
    for (const c of currentShareActions()) {
      expect(c.category).toBe('Share');
      expect(c.surfaces).toEqual(['palette', 'tools', 'shareMenu']);
      expect(c.icon).toBeTruthy();
    }
  });

  it('open the access panel for this document, at publishing for a link', () => {
    open({ type: 'remote', permission: 'owner' });
    signIn('member');
    expect(command('share.people').canExecute!()).toBe(true);
    command('share.people').execute();
    expect(useAccessPanelStore.getState()).toMatchObject({ isOpen: true, scope: 'document', documentId: DOC, focus: null });
    command('share.publish').execute();
    expect(useAccessPanelStore.getState()).toMatchObject({ isOpen: true, documentId: DOC, focus: 'publish' });
  });

  it('can’t share a document that is only on this device', () => {
    open({ type: 'local' });
    signIn('member');
    expect(command('share.people').canExecute!()).toBe(false);
    expect(command('share.publish').canExecute!()).toBe(false);
    expect(command('share.downloadCopy').canExecute!()).toBe(true);
  });

  it('don’t offer a copy of a published document to a guest reading it', async () => {
    // A guest's snapshot is never stored on the device, and its owner
    // published a view of it, not its source.
    open({ type: 'external', source: 'share-link' });
    expect(command('share.downloadCopy').canExecute!()).toBe(false);
    await downloadCopy();
    expect(download).not.toHaveBeenCalled();
  });

  it('saves the document before downloading a copy', async () => {
    open({ type: 'local' });
    const save = vi.fn();
    usePersistenceStore.setState({ saveDocument: save });
    await downloadCopy();
    expect(save).toHaveBeenCalledTimes(1);
    expect(download).toHaveBeenCalledWith(DOC);
    expect(save.mock.invocationCallOrder[0]).toBeLessThan(download.mock.invocationCallOrder[0]!);
  });

  it.each(['not-here-yet', 'content-lost'] as const)('downloads one that can’t go live (%s) with what was drawn while it opened, and saves nothing else', async (reason) => {
    // Saved with nothing new in it, its copy would count as newer than the workspace's.
    open({ type: 'remote', permission: 'owner' });
    setNotLive(DOC, reason);
    const save = vi.fn();
    const flush = vi.fn();
    registerAutoSaveFlush(flush);
    usePersistenceStore.setState({ saveDocument: save });
    await downloadCopy();
    clearNotLive();
    registerAutoSaveFlush(() => {});
    expect(save).not.toHaveBeenCalled();
    expect(flush).toHaveBeenCalledTimes(1);
    expect(flush.mock.invocationCallOrder[0]).toBeLessThan(download.mock.invocationCallOrder[0]!);
    expect(download).toHaveBeenCalledWith(DOC);
  });
});
