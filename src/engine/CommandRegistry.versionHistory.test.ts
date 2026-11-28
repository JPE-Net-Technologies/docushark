/**
 * Version history needs edit access (DSK-268): the command behind Tools and the
 * palette is unavailable on a document the user can only view.
 */
import { describe, expect, it, vi } from 'vitest';

const access = vi.hoisted(() => ({ readOnly: false }));

vi.mock('../store/documentRegistry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../store/documentRegistry')>()),
  getActiveDocumentRecord: () => ({ type: 'remote' }),
  isActiveDocReadOnly: () => access.readOnly,
}));

vi.mock('../store/connectionStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../store/connectionStore')>()),
  relaySessionUsable: () => true,
}));

import { getAllCommands } from './CommandRegistry';

const versionHistory = () => getAllCommands().find((c) => c.id === 'file.versionHistory');

describe('the Version history command', () => {
  it('is available on a workspace document the user can edit', () => {
    access.readOnly = false;
    expect(versionHistory()?.canExecute?.()).toBe(true);
  });

  it('is unavailable on one the user can only view', () => {
    access.readOnly = true;
    expect(versionHistory()?.canExecute?.()).toBe(false);
  });
});
