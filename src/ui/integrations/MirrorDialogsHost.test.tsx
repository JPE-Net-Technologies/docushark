/**
 * The mirrored pages' dialogs open by event, wherever they're asked for
 * (DSK-263): the picker for "New page from Notion…", and "Add subpages…".
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';

const hubState = vi.hoisted(() => ({ hub: { providers: [{ id: 'notion' }] }, ensureLoaded: async () => {} }));

vi.mock('../../store/integrationHubStore', () => {
  const state = hubState;
  return {
    useIntegrationHubStore: Object.assign((selector: (s: typeof state) => unknown) => selector(state), {
      getState: () => state,
    }),
    providerLabel: (_hub: unknown, id: string) => id,
    workspaceIntegrationState: () => null,
  };
});

vi.mock('./MirrorResourcePicker', () => ({
  MirrorResourcePicker: ({ provider }: { provider: { id: string } }) => (
    <div role="dialog" aria-label={`Pick from ${provider.id}`} />
  ),
}));

vi.mock('./IngestSubpagesDialog', () => ({
  IngestSubpagesDialog: ({ pageId }: { pageId: string }) => <div role="dialog" aria-label={`Subpages of ${pageId}`} />,
}));

import { MirrorDialogsHost } from './MirrorDialogsHost';
import { openIngestSubpages, openMirrorPicker } from '../../services/integrationActions';

afterEach(cleanup);

describe('MirrorDialogsHost', () => {
  it('opens a provider’s picker on request', () => {
    render(<MirrorDialogsHost />);
    expect(screen.queryByRole('dialog')).toBeNull();
    act(() => openMirrorPicker('notion'));
    expect(screen.getByRole('dialog', { name: 'Pick from notion' })).toBeTruthy();
  });

  it('ignores a provider the hub doesn’t offer', () => {
    render(<MirrorDialogsHost />);
    act(() => openMirrorPicker('confluence'));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('opens Add subpages for a mirrored page on request', () => {
    render(<MirrorDialogsHost />);
    act(() => openIngestSubpages('p1'));
    expect(screen.getByRole('dialog', { name: 'Subpages of p1' })).toBeTruthy();
  });
});
