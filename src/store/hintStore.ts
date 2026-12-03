/**
 * Onboarding hints (DSK-22): which have been dismissed, whether hints are on,
 * and the one showing. One shows at a time. A dismissed hint never comes back
 * unless the dismissed ones are reset in Settings; "Don't show hints" turns
 * them all off. Kept per device.
 */
import { create } from 'zustand';
import { persist, createJSONStorage } from 'zustand/middleware';
import type { PanelId } from '../ui/layout/types';

/** The fixed hints, and the pin suggestion for each panel (DSK-40). */
export type HintId =
  | 'controls-intro'
  | 'flyout-panels'
  | 'command-palette'
  | 'style-profiles'
  | `flyout-pin:${PanelId}`;

export interface HintState {
  dismissed: HintId[];
  hintsDisabled: boolean;
  /** The hint showing, if any. */
  current: HintId | null;
  /** Show `id`, unless hints are off, it was dismissed, or another is showing. */
  showHint: (id: HintId) => void;
  /** Dismiss `id` for good ("Got it"), whether it's showing or not. */
  dismiss: (id: HintId) => void;
  /** "Don't show hints": turn them all off. */
  disableAll: () => void;
  setHintsDisabled: (disabled: boolean) => void;
  /** Show the dismissed hints again. */
  resetDismissed: () => void;
}

export const useHintStore = create<HintState>()(
  persist(
    (set, get) => ({
      dismissed: [],
      hintsDisabled: false,
      current: null,
      showHint: (id) => {
        const { hintsDisabled, dismissed, current } = get();
        if (hintsDisabled || current !== null || dismissed.includes(id)) return;
        set({ current: id });
      },
      dismiss: (id) =>
        set((state) => ({
          dismissed: state.dismissed.includes(id) ? state.dismissed : [...state.dismissed, id],
          current: state.current === id ? null : state.current,
        })),
      disableAll: () => set({ hintsDisabled: true, current: null }),
      setHintsDisabled: (disabled) => set(disabled ? { hintsDisabled: true, current: null } : { hintsDisabled: false }),
      resetDismissed: () => set({ dismissed: [] }),
    }),
    {
      name: 'docushark-hints',
      storage: createJSONStorage(() => localStorage),
      // The hint showing is this session's; what was dismissed, and the switch, are kept.
      partialize: (state) => ({ dismissed: state.dismissed, hintsDisabled: state.hintsDisabled }),
    },
  ),
);
