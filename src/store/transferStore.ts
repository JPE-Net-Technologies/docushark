/**
 * Transfer Store
 *
 * Surfaces the progress of an in-flight document transfer (Local ↔ Cloud)
 * into shared state so the UI can show the phase and block concurrent
 * transfers. `DocumentTransferService` owns the two-phase-commit logic and
 * already rejects overlapping transfers; this store mirrors its `onProgress`
 * callbacks so React components don't have to thread the callback themselves.
 *
 * JP-83.
 */

import { create } from 'zustand';
import type { TransferDirection, TransferState } from '../services/DocumentTransferService';

interface TransferStoreState {
  /** Current transfer phase, or `'idle'` when none is running. */
  phase: TransferState;
  /** Document id being transferred (null when idle). */
  docId: string | null;
  /** Direction of the active/last transfer. */
  direction: TransferDirection | null;
  /** Error from the last failed transfer (cleared on the next `begin`). */
  error: string | null;
  /** The transfer of another tab, or one that a closed app left behind, until that's through. */
  elsewhere: { docId: string; direction: TransferDirection } | null;
}

interface TransferStoreActions {
  /** Mark a transfer as starting; clears any prior error. */
  begin: (docId: string, direction: TransferDirection) => void;
  /** Mirror a `DocumentTransferService` progress callback. */
  setPhase: (phase: TransferState) => void;
  /** Record a terminal failure (leaves `error` visible until next `begin`). */
  fail: (error: string) => void;
  /** Return to the idle state. */
  reset: () => void;
}

const initialState: Omit<TransferStoreState, 'elsewhere'> = {
  phase: 'idle',
  docId: null,
  direction: null,
  error: null,
};

export const useTransferStore = create<TransferStoreState & TransferStoreActions>()((set) => ({
  ...initialState,
  elsewhere: null,
  begin: (docId, direction) => set({ phase: 'preparing', docId, direction, error: null }),
  setPhase: (phase) => set({ phase }),
  fail: (error) => set({ phase: 'failed', error }),
  reset: () => set(initialState),
}));

/** Phases where a transfer is still running (UI should block new transfers). */
export function isTransferRunning(phase: TransferState): boolean {
  return phase !== 'idle' && phase !== 'committed' && phase !== 'rolled-back' && phase !== 'failed';
}

/** Where a document is on its way to. */
export type Moving = 'moving-to-personal' | 'moving-to-workspace';

type Transfer = Omit<TransferStoreState, 'error'>;
function movingOf({ phase, docId, direction, elsewhere }: Transfer, id: string | null): Moving | null {
  if (id === null) return null;
  if (elsewhere?.docId === id) return elsewhere.direction === 'to-personal' ? 'moving-to-personal' : 'moving-to-workspace';
  if (docId !== id) return null;
  if (direction === 'to-personal') return isTransferRunning(phase) ? 'moving-to-personal' : null;
  // The workspace has it by then, and it's still to be opened from there. `reset` ends it.
  return isTransferRunning(phase) || phase === 'committed' ? 'moving-to-workspace' : null;
}

/**
 * Where a document is on its way to, if it's being moved. It's read-only until
 * the move ends. The copy that's moved is taken before that, and what was done
 * after it would be in neither place: the workspace deletes the document once
 * the personal copy is stored, or its own takes the place of the personal one.
 */
export const whereMoving = (id: string | null): Moving | null => movingOf(useTransferStore.getState(), id);

/** Reactive form of {@link whereMoving}. */
export const useWhereMoving = (id: string | null): Moving | null => useTransferStore((state) => movingOf(state, id));

/** Whether any document is on its way, or still to be opened where it went. The next one waits for that. */
export function isMoveUnderWay(): boolean {
  const { docId, elsewhere } = useTransferStore.getState();
  return elsewhere !== null || whereMoving(docId) !== null;
}

/** Human-readable label for a transfer phase (for inline progress UI). */
export function transferPhaseLabel(direction: TransferDirection | null, phase: TransferState): string {
  const target = direction === 'to-personal' ? 'Personal' : 'Relay';
  switch (phase) {
    case 'preparing':
    case 'prepared':
      return `Preparing move to ${target}…`;
    case 'executing':
      return `Moving to ${target}…`;
    case 'committing':
      return `Finishing move to ${target}…`;
    case 'rolling-back':
      return 'Rolling back…';
    default:
      return '';
  }
}
