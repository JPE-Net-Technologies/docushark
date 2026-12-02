/**
 * EdgeResizeHandle — the one handle that resizes a panel from its edge
 * (DSK-294): the docked panels, the Properties panel, the Split divider and
 * the floating Layers panel.
 *
 * - **Pointer:** a mouse, a finger or a pen drags it (`beginPointerDrag`); the
 *   page shows the resize cursor and selects no text while it does.
 * - **Keyboard:** it's a focusable separator. The arrow keys along its axis
 *   resize by `step` (the key toward the panel's outside grows it), Home and
 *   End go to the smallest and largest size.
 * - **Double-click** goes back to the default size, where there is one.
 *
 * The target and the drawn mark are separate (`resizeHandle.css`): a thin
 * line, and an invisible strip around it at least 24px across for a mouse and
 * 44px for a finger. The strip is centred on the edge, so it reaches past the
 * panel: the panel's frame must not clip it (`DockedPanel` holds its handle
 * outside the clipping box for that reason).
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type HTMLAttributes,
  type KeyboardEvent,
  type PointerEvent,
  type Ref,
} from 'react';

import { beginPointerDrag, followPointerDrag } from '../pointerDrag';
import './resizeHandle.css';

/** The edge of its panel the handle sits on. */
export type ResizeEdge = 'left' | 'right' | 'top' | 'bottom';

/** What a wrapping Tooltip adds to its child. */
type PassedThrough = Pick<HTMLAttributes<HTMLDivElement>, 'onMouseEnter' | 'onMouseLeave' | 'onFocus' | 'onBlur'>;

export interface EdgeResizeHandleProps extends PassedThrough {
  edge: ResizeEdge;
  /** The panel's size along the handle's axis now, in px. */
  size: number;
  min: number;
  /**
   * The largest size. A function is read when a key or a drag needs it, for a
   * limit that depends on the layout around the panel at that moment.
   */
  max: number | (() => number);
  /** A new size, already clamped to `min`…`max`, while dragging and on each key. */
  onResize: (size: number) => void;
  /** A drag began. */
  onResizeStart?: () => void;
  /** The drag is over, with the size it ended on. */
  onResizeEnd?: (size: number) => void;
  /** Double-click: back to the default size. */
  onReset?: () => void;
  /** What the handle resizes, for assistive tech: "Resize panel". */
  label: string;
  /** Pixels per arrow key. */
  step?: number;
  className?: string;
  /** The handle's element, for a caller that measures around it. */
  handleRef?: Ref<HTMLDivElement>;
}

/** Default pixels per arrow key. */
export const RESIZE_KEY_STEP = 16;

/**
 * Which way a drag or a key grows the panel: +1 when moving toward larger
 * coordinates (right, down) grows it, which is when the handle is on the
 * panel's right or bottom edge.
 */
function growSign(edge: ResizeEdge): 1 | -1 {
  return edge === 'right' || edge === 'bottom' ? 1 : -1;
}

function isHorizontalAxis(edge: ResizeEdge): boolean {
  return edge === 'left' || edge === 'right';
}

export function EdgeResizeHandle({
  edge,
  size,
  min,
  max,
  onResize,
  onResizeStart,
  onResizeEnd,
  onReset,
  label,
  step = RESIZE_KEY_STEP,
  className,
  handleRef,
  ...passedThrough
}: EdgeResizeHandleProps) {
  const [dragging, setDragging] = useState(false);
  const latestRef = useRef(size);
  // The callbacks may change every render; the drag listeners read the latest.
  const callbacks = useRef({ onResize, onResizeEnd, min, max });
  callbacks.current = { onResize, onResizeEnd, min, max };

  const horizontal = isHorizontalAxis(edge);
  const largest = () => (typeof max === 'function' ? max() : max);

  // aria-valuemax tells assistive technology how far the edge can go. A `max`
  // that measures the page (a docked panel's row) is read when that matters:
  // on mount, when the handle takes focus, and after a resize. Read during
  // render, it forced a layout on every frame of a drag, since the panel
  // re-renders on each move.
  const [measuredMax, setMeasuredMax] = useState<number | null>(null);
  const measureMax = useCallback(() => {
    const limit = callbacks.current.max;
    if (typeof limit === 'function') setMeasuredMax(Math.round(limit()));
  }, []);
  useLayoutEffect(measureMax, [measureMax]);
  const ariaMax = typeof max === 'function' ? measuredMax ?? Math.round(size) : Math.round(max);

  // The drag in progress: its listeners and the page styles it set, undone
  // when it ends or the handle unmounts mid-drag.
  const stopDragRef = useRef<(() => void) | null>(null);
  useEffect(() => () => stopDragRef.current?.(), []);

  const handlePointerDown = useCallback(
    (e: PointerEvent<HTMLDivElement>) => {
      if (!beginPointerDrag(e)) return;
      // A handle inside something draggable (the floating Layers panel) must
      // not also start that.
      e.stopPropagation();
      stopDragRef.current?.();
      const sign = growSign(edge);
      const start = { at: horizontal ? e.clientX : e.clientY, size };
      latestRef.current = size;
      // Listen from the press itself, not from an effect after it renders: a
      // quick flick's first moves would otherwise go unheard.
      const onMove = (ev: globalThis.PointerEvent) => {
        const { min: lo, max: limit, onResize: resize } = callbacks.current;
        const hi = typeof limit === 'function' ? limit() : limit;
        const at = horizontal ? ev.clientX : ev.clientY;
        const next = Math.max(lo, Math.min(hi, start.size + sign * (at - start.at)));
        latestRef.current = next;
        resize(next);
      };
      const finish = () => {
        stopListening();
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
        stopDragRef.current = null;
      };
      const onEnd = () => {
        finish();
        setDragging(false);
        callbacks.current.onResizeEnd?.(latestRef.current);
        measureMax();
      };
      const stopListening = followPointerDrag(onMove, onEnd);
      stopDragRef.current = finish;
      document.body.style.cursor = horizontal ? 'ew-resize' : 'ns-resize';
      document.body.style.userSelect = 'none';
      setDragging(true);
      onResizeStart?.();
    },
    [edge, horizontal, size, onResizeStart, measureMax],
  );

  const handleKeyDown = useCallback(
    (e: KeyboardEvent<HTMLDivElement>) => {
      const sign = growSign(edge);
      const forward = horizontal ? 'ArrowRight' : 'ArrowDown';
      const back = horizontal ? 'ArrowLeft' : 'ArrowUp';
      let next: number | null = null;
      if (e.key === forward) next = size + sign * step;
      else if (e.key === back) next = size - sign * step;
      else if (e.key === 'Home') next = min;
      else if (e.key === 'End') next = largest();
      if (next === null) return;
      e.preventDefault();
      const clamped = Math.max(min, Math.min(largest(), next));
      onResize(clamped);
      onResizeEnd?.(clamped);
      measureMax();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [edge, horizontal, size, step, min, max, onResize, onResizeEnd],
  );

  return (
    <div
      {...passedThrough}
      ref={handleRef}
      className={['edge-handle', `edge-handle--${edge}`, dragging ? 'dragging' : '', className ?? '']
        .filter(Boolean)
        .join(' ')}
      role="separator"
      // A separator between side-by-side regions is vertical.
      aria-orientation={horizontal ? 'vertical' : 'horizontal'}
      aria-label={label}
      aria-valuenow={Math.round(size)}
      aria-valuemin={Math.round(min)}
      aria-valuemax={ariaMax}
      tabIndex={0}
      onFocus={(e) => {
        measureMax();
        passedThrough.onFocus?.(e);
      }}
      onPointerDown={handlePointerDown}
      onKeyDown={handleKeyDown}
      onDoubleClick={onReset}
    >
      <span className="edge-handle-mark" aria-hidden="true" />
    </div>
  );
}
