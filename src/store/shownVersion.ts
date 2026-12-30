/**
 * Which stored version of the open personal document this tab shows.
 *
 * A document can be open in two tabs, and each saves it whole. So the second
 * tab's save put the document back as that tab had opened it, and everything
 * written in the first one since was gone. Before it saves, a tab now asks here
 * whether the stored document is still the one it shows.
 *
 * The versions of a workspace's document aren't compared: its tabs merge. It's
 * noted here all the same, as it can become a personal one while it's open.
 */

import { STORAGE_KEYS, type DiagramDocument } from '../types/Document';
import { isSameValue } from './mergeChanges';

/**
 * What a stored document begins with, which JSON skips: the tab that stored it had
 * looked at what others had stored. The DocuShark of before doesn't look. What one
 * of its tabs stores can lack everything that was written elsewhere since.
 */
export const LOOKED_FIRST = ' ';

let shown: DiagramDocument | null = null;

/** Whether a tab that doesn't look can lack some of what's shown: it hasn't stored that itself. */
let isNewsToOthers = true;

/** Whether such a tab has put its own version over the one shown here. */
let isOverwritten = false;

/** Changes made to a stored document rather than on the screen, and the date of the version they were made to. */
const madeTo = new WeakMap<DiagramDocument, number>();

/** This tab shows the document as it's stored now. */
export function showsStored(doc: DiagramDocument): void {
  const isAsBefore = !!shown && !isNewsToOthers && hasSameContent(doc, shown);
  isNewsToOthers = !isAsBefore && localStorage.getItem(STORAGE_KEYS.DOCUMENT_PREFIX + doc.id)?.startsWith(LOOKED_FIRST) !== false;
  shown = doc;
  isOverwritten = false;
}

/** The version shown here, if another tab has saved the document since this one opened or saved it. */
export function versionBefore(stored: DiagramDocument): DiagramDocument | null {
  return shown?.id === stored.id && !shown.isRelayDocument && shown.modifiedAt !== stored.modifiedAt ? shown : null;
}

/** Pages without their dates. An empty writing page has no text until it's opened, and an empty paragraph from then on. */
const undated = (pages: Record<string, { modifiedAt: number; content?: string }> = {}): object =>
  Object.fromEntries(Object.entries(pages).map(([id, { modifiedAt: _date, ...page }]) => [id, page.content === '' ? { ...page, content: '<p></p>' } : page]));

/**
 * Everything but the dates (each save dates the open page), the files (which follow
 * from the rest), and what was open: the pages, the board, and a second copy of the
 * open writing page's text. A document from before there were such pages has only that one.
 */
function contentOf(doc: DiagramDocument): object {
  const { modifiedAt: _date, blobReferences: _files, activePageId: _page, pages, richTextPages, richTextContent, whiteboard, ...content } = doc;
  return {
    ...content,
    pages: undated(pages),
    text: richTextPages?.pageOrder.length ? null : richTextContent?.content,
    dictionary: richTextContent?.customDictionary,
    writing: { ...richTextPages, pages: undated(richTextPages?.pages), activePageId: null },
    notes: { ...whiteboard, activeBoardId: null },
  };
}

/** Whether one version of a document has no change that the other lacks. */
export function hasSameContent(a: DiagramDocument, b: DiagramDocument): boolean {
  return isSameValue(contentOf(a), contentOf(b));
}

/**
 * Another tab stored this in the place of the version shown here. It's noted as it
 * happens: once a tab that looks has gone on from there, nothing says so any more.
 */
export function noteStoredElsewhere(text: string | null): void {
  if (!text || text.startsWith(LOOKED_FIRST) || !shown || shown.isRelayDocument || !isNewsToOthers) return;
  const theirs = JSON.parse(text) as DiagramDocument;
  if (theirs.id !== shown.id) return;
  if (hasSameContent(theirs, shown)) isNewsToOthers = false;
  else isOverwritten = true;
}

/** Whether what's shown here of this document can be missing from what's stored, though nothing was changed here since. */
export const isShownNowhereElse = (id: string | null): boolean => isOverwritten && shown?.id === id;

/** `doc` is a stored document with a change, read when it had this date. */
export function noteChangedFrom(doc: DiagramDocument, modifiedAt: number): void {
  madeTo.set(doc, modifiedAt);
}

/** This tab stored `doc`. A change to a version from another tab doesn't bring that version to the screen. */
export function noteStored(doc: DiagramDocument): void {
  if (shown?.id !== doc.id) return;
  const from = madeTo.get(doc);
  if (from === undefined || from === shown.modifiedAt) showsStored(doc);
}
