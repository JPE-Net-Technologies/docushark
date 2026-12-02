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
const FALLBACK_CANVAS = 480;
/** Keyboard nudge step for arrow-key resizing (px). */
const KEY_STEP = 16;

export function RelaxedSplitHandle() {
  const width = useUIPreferencesStore((s) => s.relaxedSplitCanvasWidth);
  const setWidth = useUIPreferencesStore((s) => s.setRelaxedSplitCanvasWidth);
  // Live width of the secondary canvas pane (the gutter's next sibling). Tracked so a
  // drag/nudge starting from the responsive (`null`) default seeds from the
  // actual rendered width, and so aria-valuenow stays accurate while responsive.
  const [measuredWidth, setMeasuredWidth] = useState(FALLBACK_CANVAS);
  const gutterRef = useRef<HTMLDivElement>(null);

  // Keep `measuredWidth` in sync with the pane's rendered width.
  useLayoutEffect(() => {
    const el = gutterRef.current?.nextElementSibling as HTMLElement | null | undefined;
    if (!el) return;
    const update = () => setMeasuredWidth(el.offsetWidth || FALLBACK_CANVAS);
    update();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Effective width as a number, whether explicit (dragged) or responsive.
  const effectiveWidth = width ?? measuredWidth;

  // Double-click resets the split to the responsive ~50/50 default.
  const handleDoubleClick = useCallback(() => {
    setWidth(null);
  }, [setWidth]);

  // The canvas is docked right, so the handle is on its left edge: dragging
  // left (and ArrowLeft) widens it and narrows the prose. A drag or key from
  // the responsive default starts from the measured width.
  return (
    <div ref={gutterRef} className="relaxed-split-gutter">
      <Tooltip content="Drag to resize · Double-click to reset" placement="left">
        <EdgeResizeHandle
          edge="left"
          size={effectiveWidth}
          min={MIN_CANVAS}
          max={MAX_CANVAS}
          step={KEY_STEP}
          onResize={setWidth}
          onReset={handleDoubleClick}
          label="Resize prose editor"
        />
      </Tooltip>
    </div>
  );
}
