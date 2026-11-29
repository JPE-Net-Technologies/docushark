/**
 * A page's label as it stands, for code that runs outside React (DSK-263):
 * the page commands, the palette's page results. The strip and the sidebar
 * use `useProsePageHeadings`, which keeps the same reading current.
 */

import { useCollaborationStore } from '../../collaboration/collaborationStore';
import { usePageStore } from '../../store/pageStore';
import { useRichTextPagesStore } from '../../store/richTextPagesStore';
import { firstHeadingInHtml, pageLabel, type PageKind } from './pageLabel';

/** A writing page's first heading: from the shared document in a shared one, else from its HTML. */
export function readProsePageHeading(pageId: string): string | null {
  const collab = useCollaborationStore.getState();
  const doc = collab.isActive ? collab.getYjsDocument() : null;
  if (doc) return doc.getProsePageHeading(pageId);
  return firstHeadingInHtml(useRichTextPagesStore.getState().pages[pageId]?.content ?? '');
}

/** A page's label: its name, else (a writing page) its first heading, else "Page N" or "Diagram N". */
export function readPageLabel(kind: PageKind, id: string): string {
  if (kind === 'prose') {
    return pageLabel('prose', useRichTextPagesStore.getState().pages[id]?.name ?? '', readProsePageHeading(id));
  }
  return pageLabel('canvas', usePageStore.getState().pages[id]?.name ?? '');
}
