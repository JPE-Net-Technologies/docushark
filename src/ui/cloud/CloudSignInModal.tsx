/**
 * Cloud sign-in modal — overlay + centered card chrome around
 * <CloudConnectPanel/>. Mirrors `confirm/ConfirmDialog` (portal mount lives in
 * <CloudSignInHost/>).
 *
 * While a device-code sign-in is pending (the panel reports busy via
 * `onBusyChange`), a backdrop click does NOT dismiss — an accidental click-out
 * mid-authorization used to cancel the whole flow (JP-420). The blocked click
 * is acknowledged with a brief card pulse and focus moves to the panel's
 * Cancel, so stopping remains one explicit action away (Escape and the X
 * button also still work).
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useBackdropDismiss } from '../components/useBackdropDismiss';
import { useDialogKeys } from '../components/useDialogKeys';
import { useReturnFocus } from '../components/useReturnFocus';
import { Cloud, X } from 'lucide-react';
import { CloudConnectPanel } from './CloudConnectPanel';
import bannerUrl from '../../assets/cloud-signin-banner.webp';
import './CloudSignInModal.css';

interface CloudSignInModalProps {
  onClose: () => void;
}

export function CloudSignInModal({ onClose }: CloudSignInModalProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const [panelBusy, setPanelBusy] = useState(false);
  // Non-zero while the "blocked backdrop click" pulse animation plays; reset on
  // animation end so a later blocked click can re-trigger it.
  const [pulsing, setPulsing] = useState(false);

  useReturnFocus();
  // A question this window asks ("Leave …?") keeps its own Escape.
  useDialogKeys(dialogRef, onClose);
  useEffect(() => {
    closeRef.current?.focus();
  }, []);

  // A press on the backdrop itself (not a drag from inside the card, and not
  // one that only dismissed the location select's open list, DSK-93).
  const handleBackdropPress = useCallback(
    () => {
      if (!panelBusy) {
        onClose();
        return;
      }
      // Blocked: acknowledge instead of going inert — pulse the card and land
      // focus on the in-flow Cancel (fall back to the X button).
      setPulsing(true);
      const cancel = dialogRef.current?.querySelector<HTMLElement>(
        '.cloud-connect__device .cloud-connect__btn--secondary',
      );
      (cancel ?? closeRef.current)?.focus();
    },
    [panelBusy, onClose],
  );
  const backdrop = useBackdropDismiss(handleBackdropPress);

  return (
    <div className="cloud-signin-overlay" {...backdrop}>
      <div
        ref={dialogRef}
        className={`cloud-signin-modal${pulsing ? ' cloud-signin-modal--pulse' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby="cloud-signin-title"
        onAnimationEnd={() => setPulsing(false)}
      >
        {/* Decorative brand hero (the web banner) with a scrim that fades into
            the card background, so the overlaid title reads in both themes. */}
        <header
          className="cloud-signin-modal__hero"
          style={{ backgroundImage: `url(${bannerUrl})` }}
        >
          <h2 id="cloud-signin-title" className="cloud-signin-modal__title">
            <Cloud size={18} aria-hidden="true" />
            DocuShark Cloud
          </h2>
          <button
            ref={closeRef}
            type="button"
            className="cloud-signin-modal__close"
            onClick={onClose}
            aria-label="Close"
          >
            <X size={18} aria-hidden="true" />
          </button>
        </header>
        <CloudConnectPanel onClose={onClose} onBusyChange={setPanelBusy} />
      </div>
    </div>
  );
}

export default CloudSignInModal;
