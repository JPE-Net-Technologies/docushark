/**
 * Unpin, in the header of a panel docked because it was pinned (DSK-301). In
 * Designer and Technician a panel flies out from its rail until it's pinned
 * (the fly-out's header has the pin), and pinned it docks; this button puts it
 * back. Before it, only the header's right-click menu could, which a touch
 * screen can't open. Anywhere else it draws nothing: those layouts place their
 * panels themselves, and pinning means nothing there.
 */
import { PinOff } from 'lucide-react';
import { Icon } from '../icons';
import { isFlyoutLayout } from './modes';
import type { PanelId } from './types';
import { useActiveLayoutMode, useActivePanelState, useLayoutActions } from './useLayout';
import './PanelUnpinButton.css';

interface PanelUnpinButtonProps {
  panelId: PanelId;
  /** What the panel is called, as its fly-out's pin names it ("Properties and Layers"). */
  label: string;
}

export function PanelUnpinButton({ panelId, label }: PanelUnpinButtonProps) {
  const mode = useActiveLayoutMode();
  const state = useActivePanelState(panelId);
  const { togglePin } = useLayoutActions();
  if (!isFlyoutLayout(mode) || state.pinned !== true) return null;
  const name = `Unpin ${label}`;
  return (
    <button
      type="button"
      className="panel-unpin-button"
      onClick={() => togglePin(panelId)}
      aria-label={name}
      title={`${name}: it flies out from its rail again`}
    >
      <Icon icon={PinOff} size={14} />
    </button>
  );
}
