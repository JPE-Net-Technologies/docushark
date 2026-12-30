/**
 * For whatever waits before it changes a document: for a file to be stored, for
 * its preview, for the network. By then somebody can have opened another document
 * or another page, and it would land there.
 */
import { mustStillBeEditable } from '../store/documentRegistry';
import { usePageStore } from '../store/pageStore';
import { usePersistenceStore } from '../store/persistenceStore';
import { useRichTextPagesStore } from '../store/richTextPagesStore';

const open = () => ({ id: usePersistenceStore.getState().currentDocumentId, loads: useRichTextPagesStore.getState().loads });

/** Remembers which document is open, and answers later whether it still is. */
export function sameDocument(): () => boolean {
  const before = open();
  return () => {
    const now = open();
    // A new one gets its id only when it's first saved. One that's loaded again keeps it.
    return now.loads === before.loads || (before.id !== null && now.id === before.id);
  };
}

/** The same of the page that's shown, too: of the diagrams, or of the text. */
export function samePage(kind: 'canvas' | 'prose'): () => boolean {
  const shown = () => (kind === 'canvas' ? usePageStore : useRichTextPagesStore).getState().activePageId;
  const [isSameDocument, before] = [sameDocument(), shown()];
  return () => isSameDocument() && shown() === before;
}

/** Why something wasn't added, in the middle of a sentence. */
export const MOVED_ON = 'you had gone on to another page or document by then';

/**
 * What to ask right before something is added that had to wait. It throws why
 * that can't be added any more: another page is shown, or another document,
 * nothing can be added to this one now, or its text has another editor by then.
 */
export function willLandIn(kind: 'document' | 'canvas' | 'prose'): (what: string, editor?: { isDestroyed: boolean } | null) => void {
  const isHere = kind === 'document' ? sameDocument() : samePage(kind);
  return (what, editor) => {
    if (!isHere()) throw new Error(`${what} wasn’t added: ${MOVED_ON}.`);
    mustStillBeEditable();
    if (editor?.isDestroyed) throw new Error(`${what} wasn’t added: the text was opened again meanwhile. Add it once more.`);
  };
}
