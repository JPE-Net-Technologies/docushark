/**
 * ConnectionStatusBanner (JP-237): renders ONLY in the terminal `offline` phase
 * (never during normal reconnecting) and while the workspace is full, and
 * "Reconnect" retries + opens the relay quick-connect menu.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { act, render, screen, fireEvent, cleanup } from '@testing-library/react';

const reconnectNow = vi.fn();
vi.mock('../collaboration/collaborationStore', () => ({
  useCollaborationStore: { getState: () => ({ reconnectNow }) },
}));

import { ConnectionStatusBanner } from './ConnectionStatusBanner';
import { useConnectionStore, type ConnectionStatus } from '../store/connectionStore';
import { closeDocument, openEditableDocument, openReadOnlyDocument } from '../test/openDocument';

describe('ConnectionStatusBanner', () => {
  beforeEach(() => {
    reconnectNow.mockClear();
    useConnectionStore.getState().reset();
    cleanup();
  });

  it('renders nothing while online', () => {
    useConnectionStore.getState().setReconnectPhase('online');
    const { container } = render(<ConnectionStatusBanner />);
    expect(container.firstChild).toBeNull();
  });

  it('renders nothing while reconnecting (no flashing during recovery)', () => {
    useConnectionStore.getState().setReconnectPhase('reconnecting');
    const { container } = render(<ConnectionStatusBanner />);
    expect(container.firstChild).toBeNull();
  });

  it('renders the banner only when offline (terminal)', () => {
    useConnectionStore.getState().setReconnectPhase('offline');
    render(<ConnectionStatusBanner />);
    expect(screen.getByText(/connection lost/i)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Reconnect' })).toBeTruthy();
  });

  it.each([
    ['connections', /^This workspace is full right now: .* saved on this device, and DocuShark keeps trying\.$/],
    ['editors', /^Too many people are editing in this workspace .* saved on this device, and DocuShark keeps trying\.$/],
  ] as const)('says why the document is not live while the workspace is full (%s)', (full, words) => {
    useConnectionStore.getState().setStatus('error', 'Full', full);
    render(<ConnectionStatusBanner />);
    expect(screen.getByText(words)).toBeTruthy();
    // It tries by itself, and signing in again wouldn't help.
    expect(screen.queryByRole('button', { name: 'Reconnect' })).toBeNull();
  });

  it('stays through each try, and stays away once dismissed', () => {
    const { setStatus } = useConnectionStore.getState();
    const refuse = () => act(() => setStatus('error', 'Full', 'connections'));
    const retry = () => act(() => ['connecting', 'connected', 'authenticating'].forEach((s) => setStatus(s as ConnectionStatus)));
    refuse();
    render(<ConnectionStatusBanner />);
    retry();
    expect(screen.queryByText(/workspace is full/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    refuse();
    retry();
    expect(screen.queryByText(/workspace is full/)).toBeNull();

    // Let in, then refused again later: that's news.
    act(() => setStatus('authenticated'));
    refuse();
    expect(screen.queryByText(/workspace is full/)).toBeTruthy();
    act(() => setStatus('authenticated'));
    expect(screen.queryByText(/workspace is full/)).toBeNull();
  });

  it('promises that changes are kept only where the document takes some', () => {
    useConnectionStore.getState().setReconnectPhase('offline');
    openEditableDocument();
    const { unmount } = render(<ConnectionStatusBanner />);
    expect(screen.getByText('Workspace connection lost. Your changes are saved locally.')).toBeTruthy();
    unmount();
    for (const [reason, says] of [
      ['not-here-yet', 'This document isn’t fully on this device yet. You can edit it once your workspace can be reached.'],
      ['content-lost', 'The workspace has lost this document’s content. You can edit it once a copy has been put back.'],
    ] as const) {
      openReadOnlyDocument(reason);
      const banner = render(<ConnectionStatusBanner />);
      expect(screen.getByText(`Workspace connection lost. ${says}`)).toBeTruthy();
      banner.unmount();
    }
    closeDocument();
  });

  it('promises nothing in a full workspace either, for a document that takes no changes', () => {
    openReadOnlyDocument('not-here-yet');
    useConnectionStore.getState().setStatus('error', 'Full', 'connections');
    render(<ConnectionStatusBanner />);
    expect(screen.getByRole('status').textContent).toContain(
      'too many people and devices are connected. This document isn’t fully on this device yet. ' +
        'You can edit it once your workspace has room. DocuShark keeps trying.',
    );
    closeDocument();
  });

  it('tells a viewer nothing about changes: they have none', () => {
    openReadOnlyDocument('view-only');
    useConnectionStore.getState().setReconnectPhase('offline');
    const { unmount } = render(<ConnectionStatusBanner />);
    expect(screen.getByText('Workspace connection lost.')).toBeTruthy();
    unmount();
    useConnectionStore.getState().setStatus('error', 'Full', 'connections');
    render(<ConnectionStatusBanner />);
    expect(screen.getByText(/^This workspace is full right now: .*\. DocuShark keeps trying\.$/).textContent).not.toMatch(/changes|saved/);
    closeDocument();
  });

  it('Reconnect retries and opens the relay quick-connect menu', () => {
    useConnectionStore.getState().setReconnectPhase('offline');
    const onEvent = vi.fn();
    window.addEventListener('docushark:open-cloud-connect', onEvent);
    render(<ConnectionStatusBanner />);

    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));

    expect(reconnectNow).toHaveBeenCalledTimes(1);
    expect(onEvent).toHaveBeenCalledTimes(1);
    window.removeEventListener('docushark:open-cloud-connect', onEvent);
  });
});
