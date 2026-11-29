/**
 * DockedPanel — generic resizable wrapper used for the Document panel in
 * Phase A (Properties stays inside FlyoutPanel for fly-out layouts and
 * docks via PropertyPanel's own width logic for Power).
 *
 * Reads the active panel's width from the store, clamps to min/max, and
 * writes drag-induced width changes back via the layout actions hook.
 */

import { ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { useActivePanelState, useActiveLayoutMode } from './useLayout';
import { useUIPreferencesStore } from '../../store/uiPreferencesStore';
import type { PanelId } from './types';
import './DockedPanel.css';
import './resizeHandle.css';
import { beginPointerDrag, followPointerDrag } from '../pointerDrag';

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
/** Keyboard nudge step for arrow-key resizing (px). */
const KEY_STEP = 16;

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
  const [isDragging, setIsDragging] = useState(false);
  const startXRef = useRef(0);
  const startWidthRef = useRef(width);
  const containerRef = useRef<HTMLDivElement>(null);

  // The widest the panel may be now: its maximum, or what its row can spare
  // beside NEIGHBOUR_ROOM, whichever is less.
  const widest = useCallback(() => {
    const room = containerRef.current ? roomInRow(containerRef.current) : Infinity;
    return Math.max(minWidth, Math.min(maxWidth, room));
  }, [minWidth, maxWidth]);

  const clampWidth = useCallback(
    (w: number) => Math.max(minWidth, Math.min(widest(), w)),
    [minWidth, widest]
  );

  const handlePointerDown = useCallback(
    (e: React.PointerEvent) => {
      if (!beginPointerDrag(e)) return;
      startXRef.current = e.clientX;
      startWidthRef.current = width;
      setIsDragging(true);
    },
    [width]
  );

  // Double-click the divider resets the panel to its default width.
  const handleDoubleClick = useCallback(() => {
    setPanelWidthFor(mode, panelId, clampWidth(defaultWidth));
  }, [setPanelWidthFor, mode, panelId, clampWidth, defaultWidth]);

  // Keyboard resize for the separator (a11y). Arrow direction follows the
  // visual edge: on a left-docked panel ArrowRight grows it; on a right-docked
  // panel ArrowRight shrinks it.
  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      const grow = side === 'left' ? 1 : -1;
      let next: number | null = null;
      if (e.key === 'ArrowRight') next = width + grow * KEY_STEP;
      else if (e.key === 'ArrowLeft') next = width - grow * KEY_STEP;
      else if (e.key === 'Home') next = minWidth;
      else if (e.key === 'End') next = widest();
      if (next === null) return;
      e.preventDefault();
      setPanelWidthFor(mode, panelId, clampWidth(next));
    },
    [side, width, minWidth, widest, setPanelWidthFor, mode, panelId, clampWidth]
  );

  useEffect(() => {
    if (!isDragging) return;
    const handleMove = (e: PointerEvent) => {
      const delta = side === 'right' ? startXRef.current - e.clientX : e.clientX - startXRef.current;
      setPanelWidthFor(mode, panelId, clampWidth(startWidthRef.current + delta));
    };
    const handleUp = () => setIsDragging(false);
    const stop = followPointerDrag(handleMove, handleUp);
    document.body.style.cursor = 'ew-resize';
    document.body.style.userSelect = 'none';
    return () => {
      stop();
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };
  }, [isDragging, mode, panelId, side, clampWidth, setPanelWidthFor]);

  return (
    <div
      ref={containerRef}
      className={`docked-panel docked-panel-${side}`}
      // A width saved in a wider window still leaves the neighbours their room.
      style={{ width, flex: `0 0 ${width}px`, maxWidth: `calc(100% - ${NEIGHBOUR_ROOM}px)` }}
    >
      {children}
      <div
        className={`resize-handle resize-handle--edge-${side === 'left' ? 'right' : 'left'} ${
          isDragging ? 'dragging' : ''
        }`}
        onPointerDown={handlePointerDown}
        onDoubleClick={handleDoubleClick}
        onKeyDown={handleKeyDown}
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize panel"
        aria-valuenow={Math.round(width)}
        aria-valuemin={minWidth}
        aria-valuemax={maxWidth}
        tabIndex={0}
      >
        <span className="resize-handle-grip" aria-hidden="true" />
      </div>
    </div>
  );
}
