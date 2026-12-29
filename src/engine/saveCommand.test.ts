/**
 * Save now, on Mod+S (DSK-203).
 *
 * Nothing bound Mod+S (only the long-dead FileMenu did), so in the PWA it
 * opened the browser's "Save page as" over the document. The command saves at
 * once through the autosave path, and claims the key even where there is
 * nothing to save, since a key the registry declines goes back to the browser.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const save = vi.hoisted(() => vi.fn());
const flush = vi.hoisted(() => vi.fn());
vi.mock('../store/autoSaveGuard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../store/autoSaveGuard')>()),
  requestSaveNow: save,
  flushAutoSaveNow: flush,
}));
const doc = vi.hoisted(() => ({ readOnly: null as string | null }));
vi.mock('../store/documentRegistry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../store/documentRegistry')>()),
  activeDocReadOnlyReason: () => doc.readOnly,
}));

import { commandShortcut, dispatchKey } from './CommandRegistry';
import { useNotificationStore } from '../store/notificationStore';
import { usePersistenceStore } from '../store/persistenceStore';

function modS(): KeyboardEvent {
  return new KeyboardEvent('keydown', { key: 's', ctrlKey: true, cancelable: true });
}

beforeEach(() => {
  vi.clearAllMocks();
  doc.readOnly = null;
  usePersistenceStore.setState({ relayDocContentPending: false });
  vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Linux x86_64');
});

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

describe('Save now on Mod+S (DSK-203)', () => {
  it('saves at once and keeps the browser dialog closed', () => {
    const event = modS();
    expect(dispatchKey(event, 'global')).toBe(true);
    expect(event.defaultPrevented).toBe(true);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('works while typing in the document', () => {
    const field = document.createElement('textarea');
    document.body.appendChild(field);
    field.focus();
    const event = modS();
    expect(dispatchKey(event, 'global')).toBe(true);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('on a view-only document, says so and still keeps the dialog closed', () => {
    doc.readOnly = 'view-only';
    const info = vi.spyOn(useNotificationStore.getState(), 'info');
    const event = modS();
    expect(dispatchKey(event, 'global')).toBe(true);
    expect(event.defaultPrevented).toBe(true);
    expect(save).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledTimes(1);
    expect(info).toHaveBeenCalledWith('This document is view only, so there is nothing to save.');
  });

  it('on a document moving to Trash, says that instead', () => {
    doc.readOnly = 'moving-to-trash';
    const info = vi.spyOn(useNotificationStore.getState(), 'info');
    const event = modS();
    expect(dispatchKey(event, 'global')).toBe(true);
    expect(event.defaultPrevented).toBe(true);
    expect(save).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledWith('This document is moving to Trash, so there is nothing to save.');
    expect(flush).not.toHaveBeenCalled();
  });

  it('on a document moving to Personal, too', () => {
    doc.readOnly = 'moving-to-personal';
    const info = vi.spyOn(useNotificationStore.getState(), 'info');
    expect(dispatchKey(modS(), 'global')).toBe(true);
    expect([save.mock.calls, flush.mock.calls]).toEqual([[], []]);
    expect(info).toHaveBeenCalledWith('This document is moving to Personal, so there is nothing to save.');
  });

  it.each([
    ['not-here-yet', 'This document isn’t fully on this device yet, so there is nothing to save.'],
    ['content-lost', 'The workspace has lost this document’s content. The copy on this device is saved.'],
    ['content-lost', 'The workspace has lost this document’s content, so there is nothing to save.', true],
  ])('on a document that can’t go live (%s), saves only what was still waiting, and says why: %s', (reason, message, hasNoCopy = false) => {
    doc.readOnly = reason;
    usePersistenceStore.setState({ relayDocContentPending: hasNoCopy });
    const info = vi.spyOn(useNotificationStore.getState(), 'info');
    expect(dispatchKey(modS(), 'global')).toBe(true);
    expect(save).not.toHaveBeenCalled(); // its saved copy would count as newer than it is
    expect(flush).toHaveBeenCalledTimes(1);
    expect(info).toHaveBeenCalledWith(message);
  });

  it('is labelled for the platform', () => {
    expect(commandShortcut('file.save')).toBe('Ctrl+S');
  });
});
