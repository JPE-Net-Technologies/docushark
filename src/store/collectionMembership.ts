import type { DiagramDocument } from '../types/Document';

/**
 * Give a document that's about to be saved whole the collection it's in, so a
 * content-save can't erase the relay's membership (the relay derives metadata
 * wholesale from the body) (JP-159). Pure + import-free so it's trivially
 * unit-testable and carries no module-cycle risk.
 *
 * `collectionId` is null for none. Undefined means this device can't tell
 * (`collectionOfDocument`), and then the document keeps the one it was stored
 * with: right after connecting, or once its workspace has been left.
 */
export function stampCollectionMembership(
  doc: DiagramDocument,
  collectionId: string | null | undefined,
): DiagramDocument {
  if (collectionId === undefined || collectionId === (doc.collectionId ?? null)) return doc;
  if (collectionId !== null) return { ...doc, collectionId };
  const { collectionId: _none, ...rest } = doc;
  return rest;
}
