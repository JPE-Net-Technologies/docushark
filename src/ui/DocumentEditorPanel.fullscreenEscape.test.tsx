/**
 * Full screen and what's open over it: Escape closes that, and the editor stays
 * in full screen.
 *
 * - **An open list** (DSK-93), such as a code block's languages. It portals to
 *   the body, so its Escape reached the panel's window listener too.
 * - **A file**, which fills the screen there. The panel heard the Escape first
 *   and left full screen, and the file docked beside the writing instead of
 *   closing.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render } from '@testing-library/react';

vi.mock('./layout/useMobileAdaptation', () => ({ useMobileAdaptation: () => ({ mobileActive: false }) }));
vi.mock('./TiptapEditor', () => ({ TiptapEditor: () => null }));
vi.mock('./CollaborativeProseEditor', () => ({ CollaborativeProseEditor: () => null }));
vi.mock('./DocumentEditorToolbar', () => ({ DocumentEditorToolbar: () => null }));
vi.mock('./mobile/MobileProseToolbar', () => ({ MobileProseToolbar: () => null }));
vi.mock('./ProseSelectionBubble', () => ({ ProseSelectionBubble: () => null }));
// The file's bytes never arrive: what's tested is around it.
vi.mock('../storage/blobResolver', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../storage/blobResolver')>()),
  resolveBlobObjectUrl: () => new Promise(() => {}),
}));

import { DocumentEditorPanel } from './DocumentEditorPanel';
import { FileViewerHost } from './FileViewerHost';
import type { FileDescriptor } from './fileDescriptor';
import { useSessionStore } from '../store/sessionStore';

afterEach(cleanup);

describe('the full-screen editor and Escape', () => {
  it('stays in full screen when Escape closes an open list, and leaves it otherwise', () => {
    const onToggleFullscreen = vi.fn();
    render(<DocumentEditorPanel isFullscreen onToggleFullscreen={onToggleFullscreen} />);

    const list = document.createElement('div');
    list.setAttribute('role', 'menu');
    list.setAttribute('data-state', 'open');
    const option = document.createElement('div');
    option.tabIndex = -1;
    list.appendChild(option);
    document.body.appendChild(list);
    try {
      fireEvent.keyDown(option, { key: 'Escape' });
      expect(onToggleFullscreen).not.toHaveBeenCalled();
    } finally {
      list.remove();
    }

    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(onToggleFullscreen).toHaveBeenCalledTimes(1);
  });

  it.each<[string, () => Element]>([
    ['in the file', () => document.querySelector('.file-viewer-content')!],
    // Where the keyboard falls when the button that had it goes, as Cite's does.
    ['nowhere', () => document.body],
  ])('stays in full screen when Escape closes a file: the keyboard %s', (_where, target) => {
    const onToggleFullscreen = vi.fn();
    const manual = { blobRef: 'a', sourceId: 'a', fileName: 'manual.txt', mimeType: 'text/plain', fileSize: 1, fileCategory: 'text' };
    useSessionStore.getState().setEditorFullscreen(true);
    render(
      <>
        <DocumentEditorPanel isFullscreen onToggleFullscreen={onToggleFullscreen} />
        <FileViewerHost />
      </>,
    );
    act(() => useSessionStore.getState().openFileViewerFor(manual as FileDescriptor));
    fireEvent.keyDown(target(), { key: 'Escape' });
    expect(document.querySelector('.file-viewer-content')).toBeNull();
    expect(onToggleFullscreen).not.toHaveBeenCalled();
    act(() => useSessionStore.getState().setEditorFullscreen(false));
  });
});
