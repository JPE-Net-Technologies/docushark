import { useEffect, useState } from 'react';
import { useConnectionStore } from '../store/connectionStore';
import { useCollaborationStore } from '../collaboration/collaborationStore';
import { isNotLive, readOnlyExplanation, useActiveDocReadOnlyReason } from '../store/documentRegistry';
import { useWorkspaceFullMessage } from './cloud/useWorkspaceFullMessage';
import './ConnectionStatusBanner.css';

/**
 * Terminal connection banner (JP-237).
 *
 * Shows when reconnection has failed and can't be re-established on its own
 * — retries exhausted, auth rejected, or the user cancelled
 * (`reconnectPhase === 'offline'`). Transient reconnects are handled by the
 * single updatable "reconnecting…" toast, NOT here, so the banner no longer
 * flashes on every status flip during normal recovery.
 *
 * "Reconnect" retries the existing session immediately and opens the relay
 * quick-connect menu so the user can re-pair if the token/relay needs it.
 *
 * It also says why while the workspace has no room for this connection. There's
 * nothing to press then: the provider keeps trying.
 */
export function ConnectionStatusBanner() {
  const phase = useConnectionStore((s) => s.reconnectPhase);
  const workspaceFull = useConnectionStore((s) => s.workspaceFull);
  const fullMessage = useWorkspaceFullMessage();
  // A document that can't go live takes no changes: there are none to keep.
  const readOnlyReason = useActiveDocReadOnlyReason();
  const [dismissed, setDismissed] = useState(false);

  // A fresh offline transition re-shows the banner even if a prior one was
  // dismissed (reset whenever the phase changes). So does a full workspace.
  useEffect(() => {
    setDismissed(false);
  }, [phase, workspaceFull]);

  if (dismissed || (phase !== 'offline' && !workspaceFull)) return null;

  const handleReconnect = () => {
    useCollaborationStore.getState().reconnectNow();
    // Open the relay quick-connect menu (Documents → Cloud) so the user can
    // re-pair if the immediate retry can't restore the session on its own.
    window.dispatchEvent(new CustomEvent('docushark:open-cloud-connect'));
  };

  return (
    <div
      className={`connection-banner connection-banner--${workspaceFull ? 'warning' : 'error'}`}
      role="status"
    >
      <span className="connection-banner__icon" aria-hidden="true">
        ⚠
      </span>
      <span className="connection-banner__message">
        {fullMessage ??
          (readOnlyReason === null
            ? 'Workspace connection lost. Your changes are saved locally.'
            : `Workspace connection lost.${isNotLive(readOnlyReason) ? ` ${readOnlyExplanation(readOnlyReason)}` : ''}`)}
      </span>
      <div className="connection-banner__actions">
        {!workspaceFull && (
          <button className="connection-banner__retry" onClick={handleReconnect}>
            Reconnect
          </button>
        )}
        <button
          className="connection-banner__dismiss"
          onClick={() => setDismissed(true)}
          aria-label="Dismiss"
        >
          ✕
        </button>
      </div>
    </div>
  );
}
