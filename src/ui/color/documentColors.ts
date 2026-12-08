/**
 * The colours a document already uses, for the picker's "In this document"
 * row: the quick way to make a new shape or a heading match the rest.
 */

import { useDocumentStore } from '../../store/documentStore';
import { usePageStore } from '../../store/pageStore';
import { useRichTextPagesStore } from '../../store/richTextPagesStore';
import { parseColorInput } from '../../utils/color';

/** How many the picker shows: one row, as long as Recent's. */
export const DOCUMENT_COLORS_SHOWN = 8;

/** A colour given in a page's HTML: a text colour, a highlight, a table cell's fill. */
const IN_HTML = /(?:\bcolor\s*:|\bbackground-color\s*:|\bdata-color=")\s*(#[0-9a-f]{3,8}\b|rgb\([^)]*\))/gi;

/** A property that holds a colour. */
const isColorKey = (key: string) => key === 'fill' || key === 'stroke' || /color$/i.test(key);

/**
 * The colours used across the document's diagrams and writing, the most used
 * first. A see-through colour (a group's faint background) isn't one to match,
 * and neither is Automatic.
 */
export function documentColors(limit = DOCUMENT_COLORS_SHOWN): string[] {
  const uses = new Map<string, number>();
  const count = (value: unknown) => {
    if (typeof value !== 'string' || /^(rgba|hsla)/i.test(value)) return;
    const color = parseColorInput(value);
    if (color) uses.set(color, (uses.get(color) ?? 0) + 1);
  };
  const countShape = (holder: object) => {
    for (const [key, value] of Object.entries(holder)) {
      if (isColorKey(key)) count(value);
      else if (key === 'customProperties' && value && typeof value === 'object') countShape(value);
    }
  };

  // The open page as it is now; the others as they were left.
  Object.values(useDocumentStore.getState().shapes).forEach(countShape);
  const { pages, activePageId } = usePageStore.getState();
  for (const page of Object.values(pages)) {
    if (page.id !== activePageId) Object.values(page.shapes).forEach(countShape);
  }
  for (const page of Object.values(useRichTextPagesStore.getState().pages)) {
    for (const match of page.content.matchAll(IN_HTML)) count(match[1]);
  }

  // Equal counts keep the order they were met in.
  return [...uses].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([color]) => color);
}
