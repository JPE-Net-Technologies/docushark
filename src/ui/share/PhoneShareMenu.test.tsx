/**
 * The phone's Share (DSK-276): an icon in the top bar opening the desktop
 * menu's items as a bottom sheet, greyed with the same reason where they can't
 * run. Before it, a phone shared only from Tools, which leaves out what can't
 * run and says nothing.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';

vi.mock('../layout/useMobileAdaptation', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../layout/useMobileAdaptation')>();
  return { ...mod, readMobileActive: () => true };
});

import { registerShareActions, SHARE_BLOCK_REASONS } from '../../services/shareActions';
import { useConnectionStore } from '../../store/connectionStore';
import { useRelayDocumentStore } from '../../store/relayDocumentStore';
import { useDocumentRegistry } from '../../store/documentRegistry';
import { usePersistenceStore } from '../../store/persistenceStore';
import { useUserStore } from '../../store/userStore';
import type { DocumentRecord } from '../../types/DocumentRegistry';
import { PhoneShareMenu } from './ShareMenu';

function openDocument(record: Partial<DocumentRecord>, role: string | null): void {
  useDocumentRegistry.setState({
    activeDocumentId: 'doc-1',
    entries: { 'doc-1': { record: { id: 'doc-1', name: 'Report', ...record } as DocumentRecord, isLoading: false } },
  });
  usePersistenceStore.setState({ currentDocumentId: 'doc-1' });
  useConnectionStore.setState({ token: role ? 'token' : null, tokenExpiresAt: null });
  useRelayDocumentStore.setState({ authenticated: role !== null });
  // The provider that reaches the workspace; the session stands it up.
  useRelayDocumentStore.getState().setProvider(role ? ({} as never) : null);
  useUserStore.setState({ currentUser: role ? ({ id: 'me', role } as never) : null });
}

const sheet = () => screen.getByRole('dialog', { name: 'Share' });
const rows = () => within(sheet()).getAllByRole('menuitem');
const openShare = () => fireEvent.click(screen.getByRole('button', { name: /Share/ }));

beforeAll(registerShareActions);
beforeEach(() => openDocument({ type: 'remote', permission: 'owner' }, 'member'));
afterEach(cleanup);

describe("the phone's Share", () => {
  it('opens a sheet with sharing with people, then the files to send', () => {
    render(<PhoneShareMenu />);
    openShare();
    expect(rows().map((el) => el.textContent)).toEqual([
      'Share with people…',
      'Publish a link…',
      'Export to PDF…',
      'Download a copy',
    ]);
    expect(within(sheet()).queryByRole('note')).toBeNull();
  });

  it('keeps what can’t run now, greyed, and says why', () => {
    openDocument({ type: 'local' }, 'member');
    render(<PhoneShareMenu />);
    openShare();
    const people = rows().filter((el) => /Share with people|Publish a link/.test(el.textContent ?? ''));
    expect(people).toHaveLength(2);
    for (const el of people) expect((el as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true').toBe(true);
    expect(within(sheet()).getByRole('note').textContent).toBe(SHARE_BLOCK_REASONS.local);
  });

  it('runs an item from the sheet', () => {
    openDocument({ type: 'local' }, null);
    const opened = vi.fn();
    window.addEventListener('docushark:open-pdf-export', opened);
    render(<PhoneShareMenu />);
    openShare();
    fireEvent.click(within(sheet()).getByRole('menuitem', { name: /Export to PDF/ }));
    window.removeEventListener('docushark:open-pdf-export', opened);
    expect(opened).toHaveBeenCalledTimes(1);
  });
});
