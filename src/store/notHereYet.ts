/**
 * The open workspace document, while it isn't fully on this device and nothing
 * says it soon will be: the workspace is out of reach, or refused it, or nobody
 * is signed in. It takes no edits until it goes live. Its Y.Doc isn't here to
 * hold them, so the next copy from the workspace replaced them, and nobody was
 * told.
 *
 * Not while a document is still opening: the canvas can be drawn on then
 * (`earlyEdits.ts`). `useCollaborationSync` says when that wait is over without
 * success, and the collaboration store takes the mark back as soon as the
 * document goes live, or its session starts again or ends.
 *
 * Session state, in a store of its own that is never persisted and imports
 * nothing from the store layer, as `movingToTrash.ts` is: the collaboration
 * store writes it, and imports the registry, whose read-only gate reads it.
 */
import { create } from 'zustand';

interface NotHereYetState {
  /** The document's id. It can outlast the document being open, so compare it. */
  documentId: string | null;
}

export const useNotHereYetStore = create<NotHereYetState>(() => ({ documentId: null }));

/** Whether a document is the open one that isn't fully on this device. */
export function isNotHereYet(id: string): boolean {
  return useNotHereYetStore.getState().documentId === id;
}

/** Say which document that is, or none. */
export function setNotHereYet(id: string | null): void {
  if (useNotHereYetStore.getState().documentId !== id) useNotHereYetStore.setState({ documentId: id });
}

/** Reactive form of {@link isNotHereYet}. No document (`null`) isn't one. */
export function useNotHereYet(id: string | null): boolean {
  return useNotHereYetStore((state) => id !== null && state.documentId === id);
}
