/**
 * The open document's pages in the command palette (DSK-263): Ctrl+K, then a
 * page's name, finds any page, writing or diagram, and opens it in the view it
 * needs. On an Apple keyboard, which has no PgUp or PgDn, this is the quick way
 * to a page.
 */

import { usePageStore } from '../../store/pageStore';
import { isPageDeletePending } from '../../store/pendingPageDeleteStore';
import { useRichTextPagesStore } from '../../store/richTextPagesStore';
import { openPage } from '../pages/openPage';
import { PageKindIcon } from '../pages/PageKindIcon';
import { buildPageSequence } from '../pages/pageSequence';
import { readPageLabel } from '../pages/readPageLabel';
import { tabKey } from '../pages/tabKey';
import { matchName, registerResultSource, type PaletteResultItem } from './resultSources';

export const PAGE_RESULTS_ID = 'pages';

registerResultSource({
  id: PAGE_RESULTS_ID,
  section: 'Pages',
  rank: 10,
  limit: 8,
  search: (query) => {
    const pending = new Set(
      [...useRichTextPagesStore.getState().pageOrder, ...usePageStore.getState().pageOrder].filter(isPageDeletePending),
    );
    const sequence = buildPageSequence(
      useRichTextPagesStore.getState().pageOrder,
      usePageStore.getState().pageOrder,
      pending,
    );
    const results: PaletteResultItem[] = [];
    for (const page of sequence) {
      const exists =
        page.kind === 'prose'
          ? useRichTextPagesStore.getState().pages[page.id]
          : usePageStore.getState().pages[page.id];
      if (!exists) continue;
      const label = readPageLabel(page.kind, page.id);
      const match = matchName(query, label);
      if (!match) continue;
      results.push({
        id: tabKey(page.kind, page.id),
        label,
        icon: <PageKindIcon kind={page.kind} size={15} />,
        meta: page.kind === 'prose' ? 'Writing' : 'Diagram',
        ...match,
        run: () => openPage(page.kind, page.id),
      });
    }
    return results;
  },
});
