/**
 * Agent changes seen on this device (DSK-14): for each shape, the time of the
 * latest agent write seen here (its provenance `at`). A shape an agent writes
 * again after that is highlighted again. A write older than the highlight
 * window isn't highlighted anyway, so entries are dropped well past it.
 */
import { create } from 'zustand';
import { persist, createJSONStorage } from 'zustand/middleware';

/** How long a seen write is remembered: twice the highlight window. */
const KEEP_MS = 20 * 60 * 1000;

export interface AgentSeenState {
  /** Shape id → the time of the latest agent write seen. */
  seen: Record<string, number>;
  /** Mark the agent write at `at` on `shapeId` seen. Nothing changes (or is saved) when it already is. */
  markSeen: (shapeId: string, at: number) => void;
}

export const useAgentSeenStore = create<AgentSeenState>()(
  persist(
    (set, get) => ({
      seen: {},
      markSeen: (shapeId, at) => {
        // Checked before `set`: persist saves on every set, and this runs on
        // every change to a selected shape.
        if ((get().seen[shapeId] ?? -Infinity) >= at) return;
        const cutoff = Date.now() - KEEP_MS;
        const seen: Record<string, number> = {};
        for (const [id, t] of Object.entries(get().seen)) if (t >= cutoff) seen[id] = t;
        seen[shapeId] = at;
        set({ seen });
      },
    }),
    {
      name: 'docushark-agent-seen',
      storage: createJSONStorage(() => localStorage),
      partialize: (state) => ({ seen: state.seen }),
    },
  ),
);
