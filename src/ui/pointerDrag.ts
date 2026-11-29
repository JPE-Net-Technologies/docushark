import type { PointerEvent as ReactPointerEvent } from 'react';

/**
 * Starting a drag from a press, for a mouse, a finger or a pen alike (DSK-286).
 *
 * The app's dividers and drag handles listened only for mouse events. A finger
 * doesn't send those while it moves (a touch screen sends them only for a tap,
 * after it lifts), so on an iPad the hover style showed and nothing moved.
 * Pointer events cover all three.
 *
 * Returns whether the press starts a drag: the primary pointer only, and for a
 * mouse only its main button. It stops the press's default, so the drag
 * doesn't select text or, on a touch screen, also fire a tap's mouse events,
 * and it captures the pointer, so the drag keeps reporting as it crosses the
 * canvas or leaves the window. Follow it with {@link followPointerDrag}.
 */
export function beginPointerDrag(e: ReactPointerEvent<Element>): boolean {
  if (!e.isPrimary) return false;
  if (e.pointerType === 'mouse' && e.button !== 0) return false;
  e.preventDefault();
  try {
    e.currentTarget.setPointerCapture(e.pointerId);
  } catch {
    // Unsupported, or the pointer has already gone: the document still hears it.
  }
  return true;
}

/**
 * Follow a drag on the document until it ends: `pointerup`, or `pointercancel`
 * when the system takes the pointer back (a finger can be claimed mid-drag).
 * Returns the cleanup, for an effect.
 */
export function followPointerDrag(onMove: (e: PointerEvent) => void, onEnd: (e: PointerEvent) => void): () => void {
  document.addEventListener('pointermove', onMove);
  document.addEventListener('pointerup', onEnd);
  document.addEventListener('pointercancel', onEnd);
  return () => {
    document.removeEventListener('pointermove', onMove);
    document.removeEventListener('pointerup', onEnd);
    document.removeEventListener('pointercancel', onEnd);
  };
}
