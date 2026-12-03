/**
 * The onboarding hint showing, if any (DSK-22): a notification card at the
 * bottom left, clear of the notifications at the right. "Got it" dismisses
 * this hint for good; "Don't show hints" turns them all off (Settings, General,
 * turns them back on). A hint may offer something to do first: the pin
 * suggestion's Pin it (DSK-40). It stays until one is chosen.
 */
import { Lightbulb, X } from 'lucide-react';
import { useHintStore } from '../../store/hintStore';
import { hintDefinition } from './registry';
import { Icon } from '../icons';
import '../NotificationToast.css';
import './HintToast.css';

export function HintToast() {
  const current = useHintStore((state) => state.current);
  const dismiss = useHintStore((state) => state.dismiss);
  const disableAll = useHintStore((state) => state.disableAll);
  if (!current) return null;
  const hint = hintDefinition(current);

  return (
    <div className="hint-toast-container">
      <div className="notification-toast notification-toast--info hint-toast" role="status" aria-live="polite">
        <span className="notification-toast__spine" aria-hidden="true" />
        <div className="notification-toast__icon">
          <Icon icon={Lightbulb} size={20} />
        </div>
        <div className="notification-toast__content">
          <p className="notification-toast__title">{hint.title}</p>
          <p className="notification-toast__message notification-toast__message--secondary">{hint.message()}</p>
          <div className="hint-toast__actions">
            {hint.action && (
              <button
                type="button"
                className="notification-toast__action-btn"
                onClick={() => {
                  hint.action!.run();
                  dismiss(current);
                }}
              >
                {hint.action.label}
              </button>
            )}
            <button
              type="button"
              className={hint.action ? 'hint-toast__secondary' : 'notification-toast__action-btn'}
              onClick={() => dismiss(current)}
            >
              {hint.dismissLabel ?? 'Got it'}
            </button>
            <button type="button" className="hint-toast__off" onClick={disableAll}>
              Don't show hints
            </button>
          </div>
        </div>
        <div className="notification-toast__actions">
          <button
            type="button"
            className="notification-toast__dismiss-btn"
            onClick={() => dismiss(current)}
            aria-label="Dismiss hint"
          >
            <Icon icon={X} size={16} />
          </button>
        </div>
      </div>
    </div>
  );
}
