/**
 * RelaxedSplitHandle — draggable divider between the prose editor and the
 * secondary canvas in the Relaxed `split` focus. Lives on the left edge of the
 * canvas pane; dragging resizes the prose editor (the canvas takes a fixed
 * width, the prose flexes to fill the rest). Width persists app-level in
 * `uiPreferencesStore.relaxedSplitCanvasWidth`.
 *
 * That width is `null` by default — a responsive ~50/50 CSS clamp owns the
 * split until the user drags (or arrow-keys) the divider, which captures a
 * concrete px width. Double-click resets back to the responsive default.
 *
 * The handle (EdgeResizeHandle, DSK-294) sits in a zero-width gutter that App
 * renders just before the canvas pane, not inside the pane: the pane clips its
 * content, which cut off the half of the target that lies over the prose.
 */

import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { useUIPreferencesStore } from '../../store/uiPreferencesStore';
import { Tooltip } from '../Tooltip';
import { EdgeResizeHandle } from './EdgeResizeHandle';
import './RelaxedSplitHandle.css';

const MIN_CANVAS = 280;
const MAX_CANVAS = 960;
/** aria/fallback width used before the pane has been measured. */
const FALLBACK_WIDTH = 480;
/** Keyboard nudge step for arrow-key resizing (px). */
const KEY_STEP = 16;

export function RelaxedSplitHandle() {
  const width = useUIPreferencesStore((s) => s.relaxedSplitCanvasWidth);
  const setWidth = useUIPreferencesStore((s) => s.setRelaxedSplitCanvasWidth);
  return <SplitHandle width={width} onWidth={setWidth} min={MIN_CANVAS} max={MAX_CANVAS} label="Resize prose editor" />;
}

interface SplitHandleProps {
  /** The pane's explicit width, or null while its CSS sets it. */
  width: number | null;
  onWidth: (width: number | null) => void;
  min: number;
  max: number | (() => number);
  label: string;
}

/** The divider on the left edge of the pane rendered right after it: Split's canvas, or a docked file. */
export function SplitHandle({ width, onWidth, min, max, label }: SplitHandleProps) {
  // Live width of the pane (the gutter's next sibling). Tracked so a
  // drag/nudge starting from the responsive (`null`) default seeds from the
  // actual rendered width, and so aria-valuenow stays accurate while responsive.
  const [measuredWidth, setMeasuredWidth] = useState<number | null>(null);
  const gutterRef = useRef<HTMLDivElement>(null);

  // Keep `measuredWidth` in sync with the pane's rendered width.
  useLayoutEffect(() => {
    const el = gutterRef.current?.nextElementSibling as HTMLElement | null | undefined;
    if (!el) return;
    const update = () => setMeasuredWidth(el.offsetWidth || null);
    update();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Effective width as a number, whether explicit (dragged) or responsive. A
  // pane gives way where the row is short of room: the divider moves from where
  // it is then, not from where the explicit width would put it.
  const shownWidth = measuredWidth ?? width ?? FALLBACK_WIDTH;
  const effectiveWidth = Math.min(width ?? shownWidth, shownWidth);

  // Double-click resets the split to the responsive ~50/50 default.
  const handleDoubleClick = useCallback(() => {
    onWidth(null);
  }, [onWidth]);

  // The pane is on the right, so the handle is on its left edge: dragging
  // left (and ArrowLeft) widens it and narrows what's beside it. A drag or key from
  // the responsive default starts from the measured width.
  return (
    <div ref={gutterRef} className="relaxed-split-gutter">
      <Tooltip content="Drag to resize · Double-click to reset" placement="left">
        <EdgeResizeHandle
          edge="left"
          size={effectiveWidth}
          min={min}
          max={max}
          step={KEY_STEP}
          onResize={onWidth}
          onReset={handleDoubleClick}
          label={label}
        />
      </Tooltip>
    </div>
  );
}
