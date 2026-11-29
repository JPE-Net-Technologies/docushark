/**
 * Full screen and an open list (DSK-93): Escape in a code block's language list
 * closes the list, and the editor stays in full screen. The list portals to the
 * body, so its Escape reached the panel's window listener too.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/react';

vi.mock('./layout/useMobileAdaptation', () => ({ useMobileAdaptation: () => ({ mobileActive: false }) }));
vi.mock('./TiptapEditor', () => ({ TiptapEditor: () => null }));
vi.mock('./CollaborativeProseEditor', () => ({ CollaborativeProseEditor: () => null }));
vi.mock('./DocumentEditorToolbar', () => ({ DocumentEditorToolbar: () => null }));
vi.mock('./mobile/MobileProseToolbar', () => ({ MobileProseToolbar: () => null }));
vi.mock('./ProseSelectionBubble', () => ({ ProseSelectionBubble: () => null }));

import { DocumentEditorPanel } from './DocumentEditorPanel';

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
});
