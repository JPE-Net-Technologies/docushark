/**
 * The whiteboard notes that other copies of a workspace document have, as far
 * as this session has seen: the workspace's own, and those the document is
 * opened from here. A note deleted here has to stay on the document's list of
 * deleted notes for as long as one of them has it: it would come back with that
 * copy. This module imports nothing from the store layer, so any store can use it.
 */
import type { DiagramDocument } from '../types/Document';
import { notesByKey } from '../types/Whiteboard';

/** By document, once this session has seen the workspace's copy. */
const seen = new Map<string, Set<string>>();

/** The workspace's copy of a document, just fetched. */
export function sawWorkspaceCopy(doc: DiagramDocument): void {
  seen.set(doc.id, new Set(Object.keys(notesByKey(doc.whiteboard))));
}

/**
 * Another copy: one the document is opened from here, or one on its way to the
 * workspace. That one counts before the answer is in, which can get lost.
 */
export function sawCopy(doc: DiagramDocument): void {
  const notes = seen.get(doc.id);
  if (notes) Object.keys(notesByKey(doc.whiteboard)).forEach((key) => notes.add(key));
}

/** Whether another copy may have a note. Until the workspace's has been seen, it may have any. */
export function mayBeElsewhere(docId: string, key: string): boolean {
  return seen.get(docId)?.has(key) ?? true;
}
