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
  const why = WORKSPACE_FULL_REASONS[full];
  if (readOnlyReason === null) return `${why} Your changes are saved on this device, and DocuShark keeps trying.`;
  // A document they can't change has none to keep. When it's for want of room, that ends.
  return isNotLive(readOnlyReason)
    ? `${why} ${readOnlyExplanation(readOnlyReason)} DocuShark keeps trying.`
    : `${why} DocuShark keeps trying.`;
}
