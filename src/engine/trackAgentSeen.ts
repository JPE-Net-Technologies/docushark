/**
 * Keeps "seen" up to date for the agent-change highlights (DSK-14): selecting
 * a shape marks its latest agent write seen, and so does an agent changing a
 * shape that's selected (it's in front of you).
 */
import { useDocumentStore } from '../store/documentStore';
import { useSessionStore } from '../store/sessionStore';
import { useAgentSeenStore } from '../store/agentSeenStore';
import { agentWriteAt } from '../shapes/provenance';

/** Mark the agent writes on the selected shapes seen. */
function markSelectedSeen(selected: ReadonlySet<string>): void {
  if (selected.size === 0) return;
  const { shapes } = useDocumentStore.getState();
  const { markSeen } = useAgentSeenStore.getState();
  for (const id of selected) {
    const shape = shapes[id];
    const at = shape ? agentWriteAt(shape) : null;
    if (at !== null) markSeen(id, at);
  }
}

/** Start tracking; returns the function that stops it. */
export function trackAgentSeen(): () => void {
  let selected = useSessionStore.getState().selectedIds;
  let shapes = useDocumentStore.getState().shapes;
  const offSession = useSessionStore.subscribe((state) => {
    if (state.selectedIds === selected) return;
    selected = state.selectedIds;
    markSelectedSeen(selected);
  });
  const offDocument = useDocumentStore.subscribe((state) => {
    if (state.shapes === shapes) return;
    shapes = state.shapes;
    markSelectedSeen(selected);
  });
  markSelectedSeen(selected);
  return () => {
    offSession();
    offDocument();
  };
}
