/**
 * Rename a page from anywhere (DSK-263): F2 renames the current page.
 *
 * The strip renames inline, on the page's tab, when it draws that tab: it
 * answers the event by cancelling it. Otherwise (full screen, the Pages
 * sidebar in the strip's place, a page in a folded group, a phone) the name is
 * asked for in a dialog.
 */

import { usePageStore } from '../../store/pageStore';
import { useRichTextPagesStore } from '../../store/richTextPagesStore';
import { promptDialog } from '../confirm/confirmStore';
import type { PageRef } from './pageSequence';
import { readPageLabel } from './readPageLabel';

/** Asks the strip to rename a page inline; cancelled when it does. */
export const RENAME_PAGE = 'docushark:rename-page';

export function renamePageFromAnywhere(page: PageRef): void {
  const inline = !window.dispatchEvent(new CustomEvent<PageRef>(RENAME_PAGE, { detail: page, cancelable: true }));
  if (inline) return;
  const shown = readPageLabel(page.kind, page.id);
  void promptDialog({ title: 'Rename page', label: 'Page name', initialValue: shown, confirmLabel: 'Rename' }).then(
    (name) => {
      const value = name?.trim();
      // Unchanged text leaves a default name as it is, so a writing page keeps following its heading.
      if (!value || value === shown) return;
      if (page.kind === 'prose') useRichTextPagesStore.getState().renamePage(page.id, value);
      else usePageStore.getState().renamePage(page.id, value);
    },
  );
}
