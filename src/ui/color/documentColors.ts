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

/** A colour in a tag of a page's HTML: a text colour, a highlight, a table cell's fill. */
const IN_TAG = /\bcolor\s*:\s*(#[0-9a-f]{3,8}\b|rgb\([\d\s,.]*\)|[a-z]+\b)/gi;

/** The text between tags, where code and prose may mention colours. */
const TEXT = />[^<]*/g;

/** A property that holds a colour. */
const isColorKey = (key: string) => key === 'fill' || key === 'stroke' || /(color|background)$/i.test(key);

/** A colour that lets what's behind it through, such as a group's faint background. */
const SEE_THROUGH = /^(rgba|hsla|#(.{4}|.{8})$)/i;

/** Whether a shape draws a colour it holds. A style profile sets some on every shape, whatever it is. */
function isDrawn(shape: Record<string, unknown>, key: string): boolean {
  const type = shape['type'];
  switch (key) {
    case 'fill':
      return type !== 'line' && type !== 'connector' && type !== 'group';
    case 'stroke':
      return type !== 'text' && type !== 'group' && shape['strokeWidth'] !== 0;
    case 'backgroundColor':
      return type !== 'group' || Boolean(shape['showBackground']);
    case 'borderColor':
      return type !== 'group' || Boolean(shape['borderWidth']);
    case 'labelColor':
    case 'labelBackground':
      // Without a label, a library shape may still write text of its own in it.
      return Boolean(shape['label'] || shape['customProperties']);
    case 'layerColor': // its badge in the Layers panel
      return false;
    default:
      return true;
  }
}

/**
 * The colours used across the document's diagrams and writing, the most used
 * first. A see-through colour isn't one to match, and neither is Automatic.
 */
export function documentColors(limit = DOCUMENT_COLORS_SHOWN): string[] {
  // As written first: thousands of shapes share a few colours, and parsing one costs more than counting it.
  const written = new Map<string, number>();
  const count = (value: unknown) => {
    if (typeof value === 'string') written.set(value, (written.get(value) ?? 0) + 1);
  };
  const countShape = (shape: Record<string, unknown>) => {
    if (shape['visible'] === false) return;
    for (const key in shape) if (isColorKey(key) && isDrawn(shape, key)) count(shape[key]);
    const custom = shape['customProperties'] as Record<string, unknown> | undefined;
    for (const key in custom) if (isColorKey(key)) count(custom[key]);
  };
  const countShapes = (shapes: object) => (Object.values(shapes) as Record<string, unknown>[]).forEach(countShape);

  // The open page as it is now; the others as they were left.
  countShapes(useDocumentStore.getState().shapes);
  const { pages, activePageId } = usePageStore.getState();
  for (const page of Object.values(pages)) {
    if (page.id !== activePageId) countShapes(page.shapes);
  }
  for (const page of Object.values(useRichTextPagesStore.getState().pages)) {
    // An imported page may come without content.
    for (const match of (page.content ?? '').replace(TEXT, '>').matchAll(IN_TAG)) count(match[1]);
  }

  const uses = new Map<string, number>();
  for (const [value, times] of written) {
    const color = SEE_THROUGH.test(value) ? null : parseColorInput(value);
    if (color) uses.set(color, (uses.get(color) ?? 0) + times);
  }
  // Equal counts keep the order they were met in.
  return [...uses].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([color]) => color);
}
