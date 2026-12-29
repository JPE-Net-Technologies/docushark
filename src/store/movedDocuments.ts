/**
 * The personal documents that a move from a workspace made on this device.
 *
 * Every tab writes the whole list of documents, as it knows it. One that was
 * open before a move doesn't know the document the move made, and when it's the
 * last to write, nothing shows that document at the next start, while the
 * workspace's copy is gone. So its id is kept here as well, until somebody
 * deletes it (`deleteDocumentFromStorage`), and a start lists it again.
 *
 * No imports: the persistence store, which forgets them, is imported by the
 * code that lists them, as with `refusedSaves.ts`.
 */

const KEY = 'docushark-moved-documents';

export function movedDocuments(): string[] {
  try {
    const ids = JSON.parse(localStorage.getItem(KEY) ?? '[]') as unknown;
    return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

/** Throws when there's no room for it, as storing the document does. */
export function rememberMovedDocument(id: string): void {
  if (!movedDocuments().includes(id)) localStorage.setItem(KEY, JSON.stringify([...movedDocuments(), id]));
}

export function forgetMovedDocument(id: string): void {
  const moved = movedDocuments();
  const left = moved.filter((other) => other !== id);
  if (left.length === moved.length) return;
  if (left.length === 0) localStorage.removeItem(KEY);
  else localStorage.setItem(KEY, JSON.stringify(left));
}
