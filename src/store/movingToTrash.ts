/**
 * Documents on their way to Trash: read-only until the move ends. Trash takes
 * its copy at the start of the move, and anything typed after that would miss
 * it, kept only in a stored copy nothing lists.
 *
 * Session state, in a store of its own that is never persisted. The document
 * registry is persisted, and its persist writes localStorage on every change,
 * after the change: kept there, the mark cost two writes of the whole registry
 * per move, and on a full storage the first one threw with the mark already
 * set, before the move could arrange to clear it. The document then stayed
 * read-only until a reload. This module imports nothing from the store layer,
 * so any store can read it.
 */
import { create } from 'zustand';

interface MovingToTrashState {
  /** Document id → true while its move to Trash runs. */
  moving: Record<string, true>;
}

export const useMovingToTrashStore = create<MovingToTrashState>(() => ({ moving: {} }));

/** Whether a document is on its way to Trash. */
export function isMovingToTrash(id: string): boolean {
  return useMovingToTrashStore.getState().moving[id] === true;
}

/** Mark a document read-only while it moves to Trash, or clear the mark. */
export function setMovingToTrash(id: string, moving: boolean): void {
  if (isMovingToTrash(id) === moving) return;
  const next = { ...useMovingToTrashStore.getState().moving };
  if (moving) next[id] = true;
  else delete next[id];
  useMovingToTrashStore.setState({ moving: next });
}

/** Reactive form of {@link isMovingToTrash}. No document (`null`) is not moving. */
export function useMovingToTrash(id: string | null): boolean {
  return useMovingToTrashStore((state) => id !== null && state.moving[id] === true);
}
