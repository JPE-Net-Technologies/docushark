/** The title bar's connection label. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';

vi.mock('../../api/relayConnection', () => ({ loadConnection: async () => null, workspaceNamed: () => undefined }));

import { TitleBar } from './TitleBar';
import { useConnectionStore } from '../../store/connectionStore';

describe('TitleBar connection label', () => {
  beforeEach(() => useConnectionStore.getState().setToken('tok-1'));
  afterEach(() => {
    cleanup();
    useConnectionStore.getState().reset();
  });

  it('says the workspace is full, and why, through each try', () => {
    const { setStatus } = useConnectionStore.getState();
    setStatus('error', 'Full', 'editors');
    setStatus('connecting');
    render(<TitleBar />);
    expect(screen.getByText('Workspace full').parentElement?.title).toMatch(/Too many people are editing/);
  });

  it('says Offline for any other failure', () => {
    useConnectionStore.getState().setStatus('error', 'WebSocket error');
    render(<TitleBar />);
    expect(screen.getByText('Offline')).toBeTruthy();
  });
});
