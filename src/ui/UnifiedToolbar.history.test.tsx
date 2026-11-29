/**
 * Version history in the top bar belongs to the document it opened for
 * (DSK-272): if another document opens, the panel closes rather than showing
 * one document's versions under another's name.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';

vi.mock('../store/relayDocumentStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../store/relayDocumentStore')>()),
  // No cloud provider: the panel shows its "cloud documents only" note, enough to see it's open.
  getDocProvider: () => null,
}));

import { UnifiedToolbar } from './UnifiedToolbar';
import { useDocumentRegistry } from '../store/documentRegistry';

const panel = () => screen.queryByRole('dialog', { name: /Version history/ });

afterEach(cleanup);

describe('version history in the top bar', () => {
  it('opens for the open document, and closes when another one opens', () => {
    act(() => useDocumentRegistry.getState().setActiveDocument('doc-a'));
    render(<UnifiedToolbar />);
    act(() => {
      window.dispatchEvent(new CustomEvent('docushark:open-version-history'));
    });
    expect(panel()).toBeTruthy();

    act(() => useDocumentRegistry.getState().setActiveDocument('doc-b'));
    expect(panel()).toBeNull();
  });
});
