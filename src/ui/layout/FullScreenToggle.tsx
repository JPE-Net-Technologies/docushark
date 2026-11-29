/**
 * Full screen for the writing view, with the view controls in Relaxed's top
 * bar (DSK-263). It used to sit in the tab row above the text, which moved
 * into the page strip. It shows while the text is on screen; Escape, or the
 * panel's own button, leaves full screen. The docked layouts have the same
 * control in the document panel's header, and a phone in its page bar.
 */

import { Maximize2 } from 'lucide-react';
import { Icon } from '../icons';
import { useSessionStore } from '../../store/sessionStore';

export function FullScreenToggle() {
  const focus = useSessionStore((s) => s.relaxedFocus);
  const setFullscreen = useSessionStore((s) => s.setEditorFullscreen);
  if (focus === 'diagram') return null;
  return (
    <div className="relaxed-focus-control" role="group" aria-label="Full screen">
      <button
        type="button"
        className="relaxed-focus-segment"
        onClick={() => setFullscreen(true)}
        title="Full screen: the text alone (Esc to leave)"
        aria-label="Full screen"
      >
        <Icon icon={Maximize2} size={14} />
      </button>
    </div>
  );
}
