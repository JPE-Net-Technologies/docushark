import type { DocumentMetadata } from '../types/Document';

/**
 * A workspace document as the server leaves it once `by` has made somebody else its owner
 * (`transfer_ownership_as` in `relay/src/server/documents.rs`).
 *
 * Whoever asked stays on it: they can edit it, or keep the share they had. The owner before
 * gets nothing. Where the workspace's owner hands over somebody else's document, that person
 * can open it afterwards only if it was shared with them.
 */
export function handedOver(doc: DocumentMetadata, to: { id: string; name: string }, by: string): DocumentMetadata {
  const sharedWith = (doc.sharedWith ?? []).filter((share) => share.userId !== to.id);
  if (!sharedWith.some((share) => share.userId === by)) {
    sharedWith.push({ userId: by, userName: by, permission: 'edit', sharedAt: Date.now() });
  }
  return { ...doc, ownerId: to.id, ownerName: to.name, sharedWith };
}
