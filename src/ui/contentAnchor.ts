/**
 * Measure where floating elements hang by default (DSK-267): the bottom of
 * the lowest toolbar row at the top of the window, and the right edge of the
 * editing area. See `ContentAnchor` in `floatingPosition.ts`.
 *
 * The rows are the top bar, the page strip or a phone's page bar, a docked
 * document panel's header, the ribbon, and the canvas toolbar. Only rows in
 * the window's upper half count: a phone's formatting bar sits at the bottom.
 */

import { useLayoutEffect, useState } from 'react';
import { useSessionStore } from '../store/sessionStore';
import type { ContentAnchor } from './floatingPosition';
import { useActiveLayoutMode, useActivePanelState } from './layout/useLayout';

const TOP_ROWS = [
  '.unified-toolbar',
  '.page-strip',
  '.mobile-page-bar',
  '.document-editor-panel-header',
  '.document-editor-toolbar',
  '.canvas-toolbar',
].join(', ');

const EDITING_AREAS = '.canvas-area-wrapper:not(.is-collapsed), .document-area-wrapper:not(.is-collapsed)';

export function measureContentAnchor(): ContentAnchor | null {
  if (typeof document === 'undefined') return null;
  const half = window.innerHeight / 2;
  let rowsBottom = 0;
  for (const row of document.querySelectorAll<HTMLElement>(TOP_ROWS)) {
    const r = row.getBoundingClientRect();
    if (r.height > 0 && r.top < half) rowsBottom = Math.max(rowsBottom, r.bottom);
  }
  if (rowsBottom === 0) return null;
  let right = 0;
  for (const area of document.querySelectorAll<HTMLElement>(EDITING_AREAS)) {
    const r = area.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) right = Math.max(right, r.right);
  }
  return { right: right || window.innerWidth, rowsBottom };
}

/**
 * The anchor, kept current: measured again when the window resizes and when
 * the rows can change (a layout or view switch, full screen, a panel shown or
 * hidden), then once more a frame later, after the rows have laid out.
 */
export function useContentAnchor(): ContentAnchor | null {
  const [anchor, setAnchor] = useState<ContentAnchor | null>(null);
  const mode = useActiveLayoutMode();
  const focus = useSessionStore((s) => s.relaxedFocus);
  const fullscreen = useSessionStore((s) => s.editorFullscreen);
  const documentVisible = useActivePanelState('document').visible;
  const pagesVisible = useActivePanelState('navigator').visible;

  useLayoutEffect(() => {
    const measure = () => {
      const next = measureContentAnchor();
      setAnchor((prev) =>
        prev && next && prev.right === next.right && prev.rowsBottom === next.rowsBottom ? prev : next,
      );
    };
    measure();
    const frame = requestAnimationFrame(measure);
    window.addEventListener('resize', measure);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('resize', measure);
    };
  }, [mode, focus, fullscreen, documentVisible, pagesVisible]);

  return anchor;
}
