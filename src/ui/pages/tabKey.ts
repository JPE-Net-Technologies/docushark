/**
 * A tab's key in the page strip (DSK-263): its page's kind and id. A writing
 * page and a diagram can share a page id (pages made by an agent or an import
 * carry their own), so the strip never finds a tab by its page id alone.
 */

import type { PageKind } from './pageLabel';

/** The key of a page's tab. */
export function tabKey(kind: PageKind, id: string): string {
  return `${kind}:${id}`;
}

/** The page a tab key names. */
export function parseTabKey(key: string): { kind: PageKind; id: string } {
  const at = key.indexOf(':');
  const kind = key.slice(0, at) === 'canvas' ? 'canvas' : 'prose';
  return { kind, id: key.slice(at + 1) };
}
