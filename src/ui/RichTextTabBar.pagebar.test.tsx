/**
 * Under the phone's page bar the writing row isn't drawn, but the Notion
 * dialogs it hosts stay live: "New page from Notion…" still opens its picker
 * (DSK-261).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';

const hubState = vi.hoisted(() => ({ hub: { providers: [{ id: 'notion' }] }, ensureLoaded: async () => {} }));

vi.mock('../store/integrationHubStore', () => {
  const state = hubState;
  return {
    useIntegrationHubStore: Object.assign((selector: (s: typeof state) => unknown) => selector(state), {
      getState: () => state,
    }),
    providerLabel: (_hub: unknown, id: string) => id,
    workspaceIntegrationState: () => null,
  };
});

vi.mock('./integrations/MirrorResourcePicker', () => ({
  MirrorResourcePicker: ({ provider }: { provider: { id: string } }) => (
    <div role="dialog" aria-label={`Pick from ${provider.id}`} />
  ),
}));

import { RichTextTabBar } from './RichTextTabBar';
import { OPEN_MIRROR_PICKER } from '../services/integrationActions';
import { useRichTextPagesStore } from '../store/richTextPagesStore';

afterEach(cleanup);

describe('the writing row under the page bar', () => {
  it('draws no tabs, and still opens the Notion picker on request', () => {
    useRichTextPagesStore.setState({ pages: {}, pageOrder: [], activePageId: null });
    useRichTextPagesStore.getState().createPage('Prose', undefined, 'p1');
    render(<RichTextTabBar stripHidden />);
    expect(screen.queryByRole('tablist')).toBeNull();

    act(() => {
      window.dispatchEvent(new CustomEvent(OPEN_MIRROR_PICKER, { detail: { provider: 'notion' } }));
    });
    expect(screen.getByRole('dialog', { name: 'Pick from notion' })).toBeTruthy();
  });
});
