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
