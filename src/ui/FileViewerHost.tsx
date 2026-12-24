/**
 * Mounts the file viewer for whatever is currently open (JP-495), on the full
 * screen or in its floating window. Docked, it's one of App's panes
 * (`DockedFileViewer`).
 *
 * Lives at app level, NOT inside the canvas. A collapsed canvas region gets
 * `display: none` (`.app-main > .is-collapsed`, App.css), so a host mounted
 * inside it would render the modal into a hidden subtree — invisible. That is
 * exactly the state a prose chip is usually clicked from: Relaxed → Write focus
 * hides the canvas. (`FloatingFileViewer` would have survived on its own since
 * it portals to `document.body`; the modal renders in place and would not.)
 */

import { useEffect, useRef } from 'react';
import { useSessionStore } from '../store/sessionStore';
import { useActiveLayoutMode } from './layout/useLayout';
import { useReturnFocus } from './layout/useReturnFocus';
import { useFileView } from './useFileView';
import { FileViewerModal } from './FileViewerModal';
import { FloatingFileViewer } from './FloatingFileViewer';

export function FileViewerHost() {
  const view = useFileView();
  const close = useSessionStore((s) => s.closeFileViewer);
  // Here, since a file can change the way it shows before it closes.
  useReturnFocus(view !== null);

  // Another layout, or Split, asks to see the canvas: a file in its place gives it back.
  const layout = useActiveLayoutMode();
  const focus = useSessionStore((s) => s.relaxedFocus);
  const shown = useRef({ layout, focus });
  useEffect(() => {
    const before = shown.current;
    shown.current = { layout, focus };
    if ((before.layout !== layout || before.focus !== focus) && view?.placement === 'instead-of-canvas') close();
  }, [layout, focus, view?.placement, close]);

  if (!view || view.mode === 'docked') return null;
  const Viewer = view.mode === 'floating' ? FloatingFileViewer : FileViewerModal;
  return <Viewer descriptor={view.file} onClose={close} />;
}
