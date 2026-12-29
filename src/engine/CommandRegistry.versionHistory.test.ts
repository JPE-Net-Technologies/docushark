/**
 * Version history needs edit access (DSK-268): the command behind Tools and the
 * palette is unavailable on a document the user can only view.
 */
import { describe, expect, it, vi } from 'vitest';

const access = vi.hoisted(() => ({ readOnly: null as string | null }));

vi.mock('../store/documentRegistry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../store/documentRegistry')>()),
  getActiveDocumentRecord: () => ({ type: 'remote' }),
  activeDocReadOnlyReason: () => access.readOnly,
}));

vi.mock('../store/connectionStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../store/connectionStore')>()),
  relaySessionUsable: () => true,
}));

import { getAllCommands } from './CommandRegistry';

const versionHistory = () => getAllCommands().find((c) => c.id === 'file.versionHistory');

describe('the Version history command', () => {
  it('is available on a workspace document the user can edit', () => {
    access.readOnly = null;
    expect(versionHistory()?.canExecute?.()).toBe(true);
  });

  it.each(['not-here-yet', 'content-lost'])('is available on one that can’t go live (%s): its versions are in the workspace', (reason) => {
    access.readOnly = reason;
    expect(versionHistory()?.canExecute?.()).toBe(true);
  });

  it.each(['view-only', 'moving-to-trash'])('is unavailable on one that is %s', (reason) => {
    access.readOnly = reason;
    expect(versionHistory()?.canExecute?.()).toBe(false);
  });
});
