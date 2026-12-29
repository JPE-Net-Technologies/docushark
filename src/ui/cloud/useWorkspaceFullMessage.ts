import { WORKSPACE_FULL_REASONS } from '../../collaboration/workspaceFull';
import { useConnectionStore } from '../../store/connectionStore';
import { isNotLive, readOnlyExplanation, useActiveDocReadOnlyReason } from '../../store/documentRegistry';

/**
 * What somebody kept out of a full workspace reads, wherever the connection
 * state shows; null while there's room.
 */
export function useWorkspaceFullMessage(): string | null {
  const full = useConnectionStore((s) => s.workspaceFull);
  const readOnlyReason = useActiveDocReadOnlyReason();
  if (full === null) return null;
  // A document that can't go live takes no changes: there are none to keep.
  return isNotLive(readOnlyReason)
    ? `${WORKSPACE_FULL_REASONS[full]} ${readOnlyExplanation(readOnlyReason)} DocuShark keeps trying.`
    : `${WORKSPACE_FULL_REASONS[full]} Your changes are saved on this device, and DocuShark keeps trying.`;
}
