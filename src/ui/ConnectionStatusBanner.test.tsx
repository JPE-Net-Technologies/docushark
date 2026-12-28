/**
 * ConnectionStatusBanner (JP-237): renders ONLY in the terminal `offline` phase
 * (never during normal reconnecting), and "Reconnect" retries + opens the relay
 * quick-connect menu.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';

const reconnectNow = vi.fn();
vi.mock('../collaboration/collaborationStore', () => ({
  useCollaborationStore: { getState: () => ({ reconnectNow }) },
}));

import { ConnectionStatusBanner } from './ConnectionStatusBanner';
import { useConnectionStore } from '../store/connectionStore';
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
