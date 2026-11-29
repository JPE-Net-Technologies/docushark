/**
 * Full screen for the writing view, at the end of the page strip in Relaxed
 * (DSK-263). It used to sit in the tab row above the text, which moved into
 * the strip; the top bar has no room to spare for it between 640 and about
 * 1,130 pixels. It shows while the text is on screen. Escape, or the
 * panel's own button, leaves full screen. The docked layouts have the same
 * control in the document panel's header, and a phone in its page bar.
 */

import { Maximize2 } from 'lucide-react';
import { Icon } from '../icons';
import { useSessionStore } from '../../store/sessionStore';
import { useActiveLayoutMode } from './useLayout';

export function FullScreenToggle() {
  const mode = useActiveLayoutMode();
  const focus = useSessionStore((s) => s.relaxedFocus);
  const setFullscreen = useSessionStore((s) => s.setEditorFullscreen);
  if (mode !== 'relaxed' || focus === 'diagram') return null;
  return (
    <button
      type="button"
      className="page-strip-tool"
      onClick={() => setFullscreen(true)}
      title="Full screen: the text alone (Esc to leave)"
      aria-label="Full screen"
    >
      <Icon icon={Maximize2} size={15} />
    </button>
  );
}
