/**
 * Keyboard page navigation (JP-357, DSK-263).
 *
 * Steps through every page in print order, the writing pages and then the
 * diagrams, as the page strip shows them, from the current page (the one on
 * the view last worked in), and opens the next one in the view it needs. It
 * stops at both ends.
 *
 * Bound to Alt+PageDown and Alt+PageUp, which browsers leave alone, and to
 * Ctrl+PageDown and Ctrl+Tab, which only reach the desktop app (a browser keeps
 * them for its own tabs). "Next page" and "Previous page" are in the palette
 * too.
 */

import { usePageStore } from '../store/pageStore';
import { useRichTextPagesStore } from '../store/richTextPagesStore';
import { isPageDeletePending } from '../store/pendingPageDeleteStore';
import { isActiveDocReadOnly } from '../store/documentRegistry';
import { openPage } from '../ui/pages/openPage';
import { readCurrentPage } from '../ui/pages/pagesOnScreen';
import { buildPageSequence, indexInSequence, type PageRef } from '../ui/pages/pageSequence';
import { renamePageFromAnywhere } from '../ui/pages/renamePage';

/** Every page with a record, in print order, without those waiting out a delete's Undo (DSK-260). */
function pagesInOrder(): PageRef[] {
  const prose = useRichTextPagesStore.getState();
  const canvas = usePageStore.getState();
  const pending = new Set([...prose.pageOrder, ...canvas.pageOrder].filter(isPageDeletePending));
  return buildPageSequence(prose.pageOrder, canvas.pageOrder, pending).filter((page) =>
    page.kind === 'prose' ? prose.pages[page.id] !== undefined : canvas.pages[page.id] !== undefined,
  );
}

/** Open the page one step from the current one. */
export function navigateActivePage(dir: 'next' | 'prev'): void {
  const sequence = pagesInOrder();
  const at = indexInSequence(sequence, readCurrentPage());
  if (at === -1) return;
  const target = sequence[at + (dir === 'next' ? 1 : -1)];
  if (target) openPage(target.kind, target.id);
}

/**
 * True while a field other than the writing has focus, where F2 is the
 * field's own: an input, or editable text on the canvas such as a sticky note.
 * The prose editor is editable text too, but F2 renames its page from there.
 */
function inTextField(): boolean {
  const el = typeof document !== 'undefined' ? document.activeElement : null;
  if (!el) return false;
  const tag = el.tagName.toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return true;
  const editable =
    (el as HTMLElement).isContentEditable === true || el.closest('[contenteditable=""], [contenteditable="true"]') !== null;
  return editable && !el.closest('.ProseMirror');
}

/** Whether F2 can rename the current page: the document is editable, and a mirrored page takes its source's name. */
export function canRenameCurrentPage(): boolean {
  if (inTextField() || isActiveDocReadOnly()) return false;
  const page = readCurrentPage();
  if (!page) return false;
  if (page.kind === 'prose') {
    const record = useRichTextPagesStore.getState().pages[page.id];
    return record !== undefined && !record.mirror;
  }
  return usePageStore.getState().pages[page.id] !== undefined;
}

/** Rename the current page (F2): on its tab where the strip draws it, else in a dialog. */
export function renameCurrentPage(): void {
  const page = readCurrentPage();
  if (page) renamePageFromAnywhere(page);
}
