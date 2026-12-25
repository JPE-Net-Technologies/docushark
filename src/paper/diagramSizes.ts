/**
 * The diagrams in the writing, and how big each prints: what Paper Mode's page
 * breaks depend on besides the text. A diagram can grow on the canvas while
 * nothing in the writing changes.
 */
import type { JSONContent } from '@tiptap/core';
import { findGroup } from '../store/diagramSources';
import { getExportBounds } from '../utils/exportUtils';
import type { PDFRichTextPage } from '../utils/pdfExport/context';

/** The groups shown in `pages`, each once, in the order they're met. */
export function diagramsIn(pages: readonly PDFRichTextPage[]): string[] {
  const ids = new Set<string>();
  const look = (node: JSONContent | undefined) => {
    const id = node?.type === 'embeddedGroup' ? node.attrs?.['groupId'] : undefined;
    if (typeof id === 'string') ids.add(id);
    node?.content?.forEach(look);
  };
  pages.forEach((page) => look(page.content.content));
  return [...ids];
}

/**
 * How big each group prints now, as one string to compare. A group that's gone
 * or hidden has no size. To a tenth of a pixel: moving a shape can change its
 * size in the last decimal places.
 */
export function diagramSizes(groupIds: readonly string[]): string {
  return groupIds
    .map((id) => {
      const source = findGroup(id);
      const bounds = source && getExportBounds(source, 'selection');
      return bounds ? `${bounds.width.toFixed(1)}×${bounds.height.toFixed(1)}` : '';
    })
    .join(' ');
}
