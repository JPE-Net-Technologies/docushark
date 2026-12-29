/**
 * StatusBar ambient connection chip (JP-237): a persistent Offline/Reconnecting
 * indicator for relay-backed docs that aren't synced — visible even when no
 * provider is attached and no toast can fire.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';

let offline = false;
vi.mock('../collaboration/sharedDocOffline', () => ({
  useSharedDocOffline: () => offline,
}));

import { StatusBar } from './StatusBar';
import { useConnectionStore } from '../store/connectionStore';
import { closeDocument, openEditableDocument, openReadOnlyDocument } from '../test/openDocument';

describe('StatusBar connection chip', () => {
  beforeEach(() => {
    cleanup();
    useConnectionStore.getState().reset();
    offline = false;
  });

  it('hides the chip when not offline (local doc / online)', () => {
    offline = false;
    render(<StatusBar />);
    expect(screen.queryByText('Offline')).toBeNull();
    expect(screen.queryByText('Reconnecting…')).toBeNull();
  });

  it('shows "Offline" when a relay doc is offline and idle', () => {
    offline = true;
    useConnectionStore.getState().setStatus('disconnected');
    render(<StatusBar />);
    expect(screen.getByText('Offline')).toBeTruthy();
  });

  it('shows "Workspace full", with the reason, and keeps it through each try', () => {
    offline = true;
    const { setStatus } = useConnectionStore.getState();
    setStatus('error', 'Full', 'connections');
    setStatus('connecting');
    render(<StatusBar />);
    expect(screen.getByText('Workspace full').parentElement?.title).toMatch(/too many people and devices/);
    expect(screen.queryByText('Reconnecting…')).toBeNull();
  });

  it('promises that changes are kept only where the document takes some', () => {
    offline = true;
    useConnectionStore.getState().setStatus('disconnected');
    const title = () => screen.getByText('Offline').parentElement!.getAttribute('title');
    openEditableDocument();
    const { unmount } = render(<StatusBar />);
    expect(title()).toBe("You're offline. Changes are saved on this device and will sync when you reconnect.");
    unmount();
    for (const [reason, says] of [
      ['not-here-yet', 'This document isn’t fully on this device yet. You can edit it once your workspace can be reached.'],
      ['content-lost', 'The workspace has lost this document’s content. You can edit it once a copy has been put back.'],
    ] as const) {
      openReadOnlyDocument(reason);
      const bar = render(<StatusBar />);
      expect(title()).toBe(`You're offline. ${says}`);
      bar.unmount();
    }
    closeDocument();
  });

  it('shows "Reconnecting…" while connecting', () => {
    offline = true;
    useConnectionStore.getState().setStatus('connecting');
    render(<StatusBar />);
    expect(screen.getByText('Reconnecting…')).toBeTruthy();
  });
});
