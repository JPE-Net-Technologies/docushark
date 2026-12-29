/**
 * A very narrow ribbon (DSK-255), such as Power's 320 px notes column: the
 * tab switch becomes a compact menu, and Undo/Redo join the strip as the
 * group that folds first, so the tab's tools have room.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { Editor } from '@tiptap/core';

const h = vi.hoisted(() => ({ readOnly: false }));
vi.mock('../store/documentRegistry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../store/documentRegistry')>()),
  useActiveDocReadOnlyReason: () => (h.readOnly ? 'view-only' : null),
}));
import { extensions } from './TiptapEditor';
import { TiptapEditorProvider } from './TiptapEditorContext';
import { DocumentEditorToolbar } from './DocumentEditorToolbar';

let editor: Editor | null = null;
let host: HTMLElement | null = null;

afterEach(() => {
  h.readOnly = false;
  cleanup();
  vi.restoreAllMocks();
  editor?.destroy();
  host?.remove();
  editor = null;
});

/** Render the ribbon `width` px wide (jsdom has no layout). */
function renderAt(width: number) {
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const w = this.classList.contains('document-editor-toolbar') ? width : 0;
    return { left: 0, top: 0, right: w, bottom: 0, width: w, height: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
  });
  host = document.createElement('div');
  document.body.appendChild(host);
  editor = new Editor({ element: host, extensions, content: '<p>x</p>' });
  return render(
    <TiptapEditorProvider value={editor}>
      <DocumentEditorToolbar />
    </TiptapEditorProvider>,
  );
}

describe('a narrow ribbon (DSK-255)', () => {
  it('collapses the tab switch to a menu and moves Undo/Redo into the strip, to fold first', () => {
    const { container } = renderAt(320);
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(container.querySelector('[aria-label="Ribbon tab: Home"]')).not.toBeNull();
    const history = container.querySelector('.ribbon-panel-content .ribbon-history');
    expect(history).not.toBeNull();
    expect(history!.getAttribute('data-fold-priority')).toBe('5');
    expect(Number(history!.getAttribute('data-fold-priority'))).toBeLessThan(
      Math.min(...[...container.querySelectorAll('[data-group]')].map((g) => Number(g.getAttribute('data-fold-priority')))),
    );
  });

  it('measures the ribbon again when it replaces the View-only strip', () => {
    h.readOnly = true;
    const view = renderAt(320);
    expect(view.container.querySelector('.ribbon-history')).toBeNull();
    h.readOnly = false;
    view.rerender(
      <TiptapEditorProvider value={editor}>
        <DocumentEditorToolbar />
      </TiptapEditorProvider>,
    );
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(view.container.querySelector('.ribbon-panel-content .ribbon-history')).not.toBeNull();
  });

  it('keeps the tabs and Undo/Redo in the row when there is room', () => {
    const { container } = renderAt(800);
    expect(screen.getByRole('tablist', { name: 'Ribbon' })).toBeTruthy();
    expect(container.querySelector('.ribbon-panel-content .ribbon-history')).toBeNull();
    expect(container.querySelector('.ribbon-row > .ribbon-history')).not.toBeNull();
  });
});
