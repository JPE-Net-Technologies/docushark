/**
 * DockedPanel — generic resizable wrapper used for the Document panel in
 * Phase A (Properties stays inside FlyoutPanel for fly-out layouts and
 * docks via PropertyPanel's own width logic for Power).
 *
 * Reads the active panel's width from the store, clamps to min/max, and
 * writes drag-induced width changes back via the layout actions hook.
 */

import { ReactNode, useCallback, useRef } from 'react';
import { useActivePanelState, useActiveLayoutMode } from './useLayout';
import { useUIPreferencesStore } from '../../store/uiPreferencesStore';
import type { PanelId } from './types';
import { EdgeResizeHandle } from './EdgeResizeHandle';
import './DockedPanel.css';

const DEFAULT_MIN = 200;
const DEFAULT_MAX = 600;
/**
 * Room a docked panel always leaves its neighbours (the canvas), so a wide
 * maximum can't push them off screen (DSK-90).
 */
export const NEIGHBOUR_ROOM = 320;

/** The boxes laid out in `row`: a `display: contents` wrapper gives way to its children. */
function flexItems(row: Element): Element[] {
  return Array.from(row.children).flatMap((child) =>
    getComputedStyle(child).display === 'contents' ? flexItems(child) : [child],
  );
}

/**
 * The widest `panel` may be in its row: the row's width, less the fixed-width
 * items beside it (other docked panels) and NEIGHBOUR_ROOM for the flexible
 * one (the canvas). Infinity when there's no laid-out row to measure.
 */
export function roomInRow(panel: HTMLElement): number {
  let row = panel.parentElement;
  while (row && getComputedStyle(row).display === 'contents') row = row.parentElement;
  const rowWidth = row?.getBoundingClientRect().width ?? 0;
  if (!row || rowWidth <= 0) return Infinity;
  let fixed = 0;
  for (const item of flexItems(row)) {
    if (item === panel || item.contains(panel)) continue;
    if (Number(getComputedStyle(item).flexGrow) > 0) continue;
    fixed += item.getBoundingClientRect().width;
  }
  return rowWidth - fixed - NEIGHBOUR_ROOM;
}
interface DockedPanelProps {
  panelId: PanelId;
  side: 'left' | 'right';
  defaultWidth?: number;
  minWidth?: number;
  maxWidth?: number;
  children: ReactNode;
}

export function DockedPanel({
  panelId,
  side,
  defaultWidth = 320,
  minWidth = DEFAULT_MIN,
  maxWidth = DEFAULT_MAX,
  children,
}: DockedPanelProps) {
  const state = useActivePanelState(panelId);
  const mode = useActiveLayoutMode();
  const setPanelWidthFor = useUIPreferencesStore((s) => s.setPanelWidthFor);

  const width = state.width ?? defaultWidth;
  const frameRef = useRef<HTMLDivElement>(null);

  // The widest the panel may be now: its maximum, or what its row can spare
  // beside NEIGHBOUR_ROOM, whichever is less.
  const widest = useCallback(() => {
    const room = frameRef.current ? roomInRow(frameRef.current) : Infinity;
    return Math.max(minWidth, Math.min(maxWidth, room));
  }, [minWidth, maxWidth]);

  const resize = useCallback(
    (next: number) => setPanelWidthFor(mode, panelId, next),
    [setPanelWidthFor, mode, panelId],
  );

  // Double-click the divider resets the panel to its default width.
  const reset = useCallback(() => {
    setPanelWidthFor(mode, panelId, Math.max(minWidth, Math.min(widest(), defaultWidth)));
  }, [setPanelWidthFor, mode, panelId, minWidth, widest, defaultWidth]);

  // The frame is the row's flex item and holds the handle; the panel inside it
  // clips its content. A handle inside the clipping box would lose the half of
  // its target that lies past the edge (JP-310), so it sits in the frame.
  return (
    <div
      ref={frameRef}
      className={`docked-panel-frame docked-panel-frame-${side}`}
      // A width saved in a wider window still leaves the neighbours their room.
      style={{ width, flex: `0 0 ${width}px`, maxWidth: `calc(100% - ${NEIGHBOUR_ROOM}px)` }}
    >
      <div className={`docked-panel docked-panel-${side}`}>{children}</div>
      <EdgeResizeHandle
        // Docked left, the handle is on the panel's right edge, and the other way round.
        edge={side === 'left' ? 'right' : 'left'}
        size={width}
        min={minWidth}
        max={widest}
        onResize={resize}
        onReset={reset}
        label="Resize panel"
      />
    </div>
  );
}
