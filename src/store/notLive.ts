/**
 * The open workspace document, while it can't go live on this device, and why:
 *
 * - `'not-here-yet'`: it isn't fully on this device, and nothing says it soon
 *   will be. The workspace is out of reach, or refused it, or nobody is signed
 *   in. Its Y.Doc isn't here to hold edits, so the next copy from the workspace
 *   replaced them, and nobody was told.
 * - `'content-lost'`: the workspace still lists it, but has lost its content.
 *   Somebody has to put a copy back first (`refusedDocument.ts`).
 *
 * It takes no edits until it goes live.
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

export type NotLiveReason = 'not-here-yet' | 'content-lost';

interface NotLiveState {
  /** The document's id. It can outlast the document being open, so compare it. */
  documentId: string | null;
  reason: NotLiveReason | null;
}

const NONE: NotLiveState = { documentId: null, reason: null };

export const useNotLiveStore = create<NotLiveState>(() => NONE);

/** Why a document can't go live, if it's the open one and can't. */
export function whyNotLive(id: string): NotLiveReason | null {
  const { documentId, reason } = useNotLiveStore.getState();
  return documentId === id ? reason : null;
}

/** Say which document can't, and why. */
export function setNotLive(id: string, reason: NotLiveReason): void {
  const now = useNotLiveStore.getState();
  if (now.documentId !== id || now.reason !== reason) useNotLiveStore.setState({ documentId: id, reason });
}

/** Say that none is known not to. */
export function clearNotLive(): void {
  if (useNotLiveStore.getState().documentId !== null) useNotLiveStore.setState(NONE);
}

/** Reactive form of {@link whyNotLive}. No document (`null`) has no reason. */
export function useWhyNotLive(id: string | null): NotLiveReason | null {
  return useNotLiveStore((state) => (id !== null && state.documentId === id ? state.reason : null));
}
