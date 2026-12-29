/**
 * Which stored version of the open personal document this tab shows.
 *
 * A document can be open in two tabs, and each saves it whole. So the second
 * tab's save put the document back as that tab had opened it, and everything
 * written in the first one since was gone. Before it saves, a tab now asks here
 * whether the stored document is still the one it shows.
 *
 * A workspace's document isn't kept track of: its tabs merge.
 */

import type { DiagramDocument } from '../types/Document';

let shown: { id: string; savedAt: number } | null = null;

/** Changes made to a stored document rather than on the screen, and the date of the version they were made to. */
const madeTo = new WeakMap<DiagramDocument, number>();

/** This tab shows the document as it's stored now. */
export function showsStored({ id, modifiedAt, isRelayDocument }: DiagramDocument): void {
  shown = isRelayDocument ? null : { id, savedAt: modifiedAt };
}

/** Whether another tab has saved the document since this one opened or saved it. */
export function wasSavedElsewhere(stored: DiagramDocument): boolean {
  return shown?.id === stored.id && shown.savedAt !== stored.modifiedAt;
}

/** `doc` is a stored document with a change, read when it had this date. */
export function noteChangedFrom(doc: DiagramDocument, modifiedAt: number): void {
  madeTo.set(doc, modifiedAt);
}

/** This tab stored `doc`. A change to a version from another tab doesn't bring that version to the screen. */
export function noteStored(doc: DiagramDocument): void {
  if (shown?.id !== doc.id) return;
  const from = madeTo.get(doc);
  if (from === undefined || from === shown.savedAt) showsStored(doc);
}
