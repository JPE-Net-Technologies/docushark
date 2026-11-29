/**
 * The Pages sidebar over the page (DSK-263), where the window is too narrow to
 * dock it: a tablet standing up, a small window. It opens from the page
 * strip's sidebar button and closes once a page is picked ({@link openPage}
 * closes it), on Escape, or on a click on the page beside it, so the text
 * keeps its width.
 */

import { useEffect, useRef } from 'react';
import { useSessionStore } from '../../store/sessionStore';
import { ErrorBoundary } from '../ErrorBoundary';
import { NavigatorPanel } from '../NavigatorPanel';
import './PagesOverlay.css';

/** The strip's button that opened it, where focus goes back on Escape. */
const OPENER = '.page-strip [aria-label="Pages sidebar"]';

export function PagesOverlay() {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    ref.current?.focus({ preventScroll: true });
    const close = (refocus: boolean) => {
      useSessionStore.getState().setPagesOverlayOpen(false);
      if (refocus) document.querySelector<HTMLElement>(OPENER)?.focus();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      // A menu or dialog opened from the sidebar closes first, on its own.
      const owner = (e.target as Element | null)?.closest?.('[role="menu"], [role="dialog"], [role="listbox"]');
      if (owner && owner !== ref.current) return;
      close(true);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  return (
    <>
      <div
        className="pages-overlay-scrim"
        aria-hidden="true"
        onPointerDown={() => useSessionStore.getState().setPagesOverlayOpen(false)}
      />
      <div ref={ref} className="pages-overlay" role="dialog" aria-label="Pages" tabIndex={-1}>
        <ErrorBoundary sectionName="Pages">
          <NavigatorPanel />
        </ErrorBoundary>
      </div>
    </>
  );
}
