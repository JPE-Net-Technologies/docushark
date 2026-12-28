/**
 * The prose ribbon on a read-only document (JP-462).
 *
 * Found live: a document shared view-only opened correctly read-only, and then
 * rendered the full formatting ribbon anyway — sixty-odd controls driving an
 * editor that is already `editable: false`. Nothing was corrupted, and the
 * relay drops a viewer's writes regardless (JP-457), so this was never a
 * data-integrity bug. It is a truthfulness bug: the surface answered "here is
 * everything you can do" when the answer was "nothing".
 *
 * This matters more now than when it was filed. Every visitor arriving on a
 * share link is a read-only viewer, so this ribbon is the first thing a reader
 * sees — it has to say what it means.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, cleanup } from '@testing-library/react';

const h = vi.hoisted(() => ({ reason: null as string | null }));

vi.mock('../store/documentRegistry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../store/documentRegistry')>()),
  useActiveDocReadOnlyReason: () => h.reason,
}));
vi.mock('./TiptapEditorContext', () => ({
  useTiptapEditor: () => ({
    isActive: () => false,
    on: vi.fn(),
    off: vi.fn(),
    // Both prose editors register undo and redo; the ribbon asks whether they can run.
    can: () => ({ chain: () => ({ focus: () => ({ run: () => true }) }), undo: () => false, redo: () => false }),
    // The colour pickers read the selection's current colour so each opens
    // showing the colour in effect (JP-485).
    getAttributes: () => ({}),
    state: { selection: {} },
  }),
}));

import { DocumentEditorToolbar } from './DocumentEditorToolbar';
import { useConnectionStore } from '../store/connectionStore';
import { useUIPreferencesStore } from '../store/uiPreferencesStore';

beforeEach(() => {
  h.reason = null;
  useUIPreferencesStore.setState({ viewOnlyNoticeDismissed: false });
});
afterEach(cleanup);

describe('DocumentEditorToolbar', () => {
  it('offers the full ribbon on an editable document', () => {
    render(<DocumentEditorToolbar />);
    expect(screen.getByRole('button', { name: 'Bold' })).toBeTruthy();
    expect(screen.queryByText(/View only/)).toBeNull();
  });

  it('replaces the ribbon with a View only strip when the document is read-only', () => {
    h.reason = 'view-only';
    render(<DocumentEditorToolbar />);

    // The load-bearing assertion: no formatting control is offered at all.
    expect(screen.queryByRole('button', { name: 'Bold' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Italic' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Insert or edit link' })).toBeNull();

    // And the reason is on screen, rather than left to be discovered by clicking.
    expect(screen.getByText(/View only/)).toBeTruthy();
  });

  it('says why, not just that', () => {
    h.reason = 'view-only';
    render(<DocumentEditorToolbar />);
    expect(screen.getByText(/permission to edit/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Dismiss view-only notice' })).toBeTruthy();
  });

  it('on a document moving to Trash, says so: no word of permission, and no × to dismiss it', () => {
    h.reason = 'moving-to-trash';
    render(<DocumentEditorToolbar />);

    expect(screen.queryByRole('button', { name: 'Bold' })).toBeNull();
    expect(screen.getByRole('status').textContent).toBe('Moving to Trash…');
    expect(screen.queryByText(/permission|View only/)).toBeNull();
    // Its "Don't show this again" would hide the view-only notice for good.
    expect(screen.queryByRole('button', { name: 'Dismiss view-only notice' })).toBeNull();
  });

  it('on a document moving to Personal, says that', () => {
    h.reason = 'moving-to-personal';
    render(<DocumentEditorToolbar />);
    expect(screen.getByRole('status').textContent).toBe('Moving to Personal…');
  });

  it('says so even where the view-only notice was dismissed for good', () => {
    useUIPreferencesStore.setState({ viewOnlyNoticeDismissed: true });
    h.reason = 'moving-to-trash';
    render(<DocumentEditorToolbar />);
    expect(screen.getByRole('status').textContent).toBe('Moving to Trash…');
  });

  it.each([
    ['not-here-yet', 'This document isn’t fully on this device yet. You can edit it once your workspace can be reached.'],
    ['content-lost', 'The workspace has lost this document’s content. You can edit it once a copy has been put back.'],
  ])('on a document that can’t go live (%s), says why and until when, for as long as that lasts', (reason, says) => {
    useConnectionStore.setState({ token: 'signed in' });
    vi.useFakeTimers();
    // Neither of the view-only notice's ways to go applies: this one is news.
    useUIPreferencesStore.setState({ viewOnlyNoticeDismissed: true });
    h.reason = reason;
    render(<DocumentEditorToolbar />);
    act(() => void vi.advanceTimersByTime(60_000));
    vi.useRealTimers();

    expect(screen.queryByRole('button', { name: 'Bold' })).toBeNull();
    expect(screen.getByRole('status').textContent).toBe(says);
    expect(screen.queryByText(/permission|View only/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Dismiss view-only notice' })).toBeNull();
  });
});
