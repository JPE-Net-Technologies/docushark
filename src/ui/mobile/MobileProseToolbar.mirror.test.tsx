/**
 * The phone's prose bar on a mirror page (DSK-197).
 *
 * DSK-193 gave the desktop ribbon a mirror banner, but the phone's bottom bar
 * only checked the document-level read-only flag, so on a mirrored Notion page
 * its Bold, Italic, Underline, Heading and list buttons stayed live, doing
 * nothing, with no word that the page was a mirror.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';

const h = vi.hoisted(() => ({ reason: null as string | null, hasEditor: true }));

vi.mock('../../store/documentRegistry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../store/documentRegistry')>()),
  useActiveDocReadOnlyReason: () => h.reason,
}));
vi.mock('../TiptapEditorContext', () => ({
  useTiptapEditor: () => h.hasEditor && ({
    isActive: () => false,
    can: () => ({ undo: () => false, redo: () => false, sinkListItem: () => false, liftListItem: () => false }),
    on: vi.fn(),
    off: vi.fn(),
    isDestroyed: false,
    view: { dom: document.createElement('div') },
    // A caret, in no image and no underlined word (DSK-202 reads both).
    state: { selection: { from: 1, to: 1 } },
  }),
}));

import { MobileProseToolbar } from './MobileProseToolbar';
import { useConnectionStore } from '../../store/connectionStore';
import { useRichTextPagesStore } from '../../store/richTextPagesStore';
import type { PageMirrorMeta } from '../../types/PageMirror';

const MIRROR: PageMirrorMeta = {
  provider: 'notion',
  externalId: 'ext-1',
  url: 'https://www.notion.so/ext-1',
  syncedAt: Date.now() - 2 * 60 * 60 * 1000,
};

function openPage(mirror?: PageMirrorMeta) {
  const pageId = useRichTextPagesStore.getState().createPage('Mirror page');
  if (mirror) useRichTextPagesStore.getState().setPageMirror(pageId, mirror);
  useRichTextPagesStore.getState().setActivePage(pageId);
}

beforeEach(() => {
  h.reason = null;
  h.hasEditor = true;
  useRichTextPagesStore.setState({ pages: {}, pageOrder: [], activePageId: null });
});
afterEach(cleanup);

describe('MobileProseToolbar on a mirror page (DSK-197)', () => {
  it('shows the compact mirror banner instead of live marks', () => {
    openPage(MIRROR);
    render(<MobileProseToolbar />);

    expect(screen.queryByRole('button', { name: 'Bold' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'More formatting' })).toBeNull();
    expect(screen.getByText('Notion mirror · read-only')).toBeTruthy();
    expect(screen.getByText('Synced 2 h ago')).toBeTruthy();
  });

  it('carries the mirror actions as labelled icon buttons', () => {
    openPage(MIRROR);
    render(<MobileProseToolbar />);

    expect(screen.getByRole('button', { name: 'Refresh' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Open in Notion' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Detach' })).toBeTruthy();
  });

  it('keeps the formatting bar on an ordinary page', () => {
    openPage();
    render(<MobileProseToolbar />);

    expect(screen.getByRole('button', { name: 'Bold' })).toBeTruthy();
    expect(screen.queryByText(/mirror · read-only/)).toBeNull();
  });

  it('says View only, not mirror, when the whole document is read-only', () => {
    h.reason = 'view-only';
    openPage(MIRROR);
    render(<MobileProseToolbar />);

    expect(screen.getByText('View only')).toBeTruthy();
    expect(screen.queryByText(/mirror · read-only/)).toBeNull();
  });

  it('says Moving to Trash…, not View only, while the document moves to Trash', () => {
    h.reason = 'moving-to-trash';
    openPage();
    render(<MobileProseToolbar />);

    expect(screen.queryByRole('button', { name: 'Bold' })).toBeNull();
    expect(screen.getByRole('status').textContent).toBe('Moving to Trash…');
  });

  it.each([
    ['not-here-yet', true, 'This document isn’t fully on this device yet. You can edit it once your workspace can be reached.'],
    ['not-here-yet', false, 'This document isn’t fully on this device yet. You can edit it once your workspace can be reached.'],
    ['content-lost', true, 'The workspace has lost this document’s content. You can edit it once a copy has been put back.'],
    ['content-lost', false, 'The workspace has lost this document’s content. You can edit it once a copy has been put back.'],
  ])('says why a document can’t go live (%s), and until when (an editor: %s)', (reason, hasEditor, says) => {
    useConnectionStore.setState({ token: 'signed in' });
    // Its text shows without an editor as a rule, and a phone has no tooltips.
    Object.assign(h, { reason, hasEditor });
    openPage();
    render(<MobileProseToolbar />);

    expect(screen.queryByRole('button', { name: 'Bold' })).toBeNull();
    expect(screen.getByRole('status').textContent).toBe(says);
  });
});
