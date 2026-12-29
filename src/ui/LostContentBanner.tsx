import { useMemo, useState } from 'react';
import { TriangleAlert } from 'lucide-react';
import { putCopyBack, timeOfCopyHere } from '../services/putCopyBack';
import { useConnectionStore } from '../store/connectionStore';
import { readOnlyNotice, useActiveDocReadOnlyReason, useActiveDocumentId } from '../store/documentRegistry';
import { formatMoment } from '../utils/formatMoment';
import { Icon } from './icons';
import './ConnectionStatusBanner.css';

/**
 * Shown while the open document can't be edited because the workspace has lost
 * its content: what there is of it here, and the one thing to do about it.
 *
 * Not once the connection is given up: nothing can be put back then, and
 * `ConnectionStatusBanner` says what to do first.
 */
export function LostContentBanner() {
  const docId = useActiveDocumentId();
  const isLost = useActiveDocReadOnlyReason() === 'content-lost';
  const isOffline = useConnectionStore((s) => s.reconnectPhase === 'offline');
  const [busy, setBusy] = useState(false);
  const time = useMemo(() => (isLost && docId ? timeOfCopyHere(docId) : null), [isLost, docId]);
  if (!isLost || isOffline) return null;

  const handleClick = () => {
    setBusy(true);
    void putCopyBack().finally(() => setBusy(false));
  };

  const here =
    time === null
      ? 'This device has no copy of it. If it was open on another device, open it there.'
      : time === 'unknown'
        ? 'This device has a copy.'
        : `This device has a copy from ${formatMoment(time)}.`;

  return (
    <div className="connection-banner connection-banner--error" role="status">
      <Icon icon={TriangleAlert} size={14} />
      <span className="connection-banner__message">
        {readOnlyNotice('content-lost')}. {here}
      </span>
      {time !== null && (
        <div className="connection-banner__actions">
          <button type="button" className="connection-banner__retry" onClick={handleClick} disabled={busy}>
            {busy ? 'Putting this copy back…' : 'Put this copy back'}
          </button>
        </div>
      )}
    </div>
  );
}
