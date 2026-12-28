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

import { useLayoutEffect, useRef } from 'react';
import { useActiveDocumentId } from '../store/documentRegistry';
import { useSessionStore } from '../store/sessionStore';
import { useActiveLayoutMode } from './layout/useLayout';
import { useReturnFocus } from './layout/useReturnFocus';
import { useFileView } from './useFileView';
import { FileViewerModal } from './FileViewerModal';
import { FloatingFileViewer } from './FloatingFileViewer';

/** What belongs to an open file, for `useReturnFocus`: the file, and the divider of its pane. */
const PARTS = '.file-viewer-content, .relaxed-split-gutter';

export function FileViewerHost() {
  const view = useFileView();
  const close = useSessionStore((s) => s.closeFileViewer);
  // Here, since a file can change the way it shows before it closes.
  useReturnFocus(view !== null, PARTS);

  // What closes a file besides its own buttons. A layout effect: the file is
  // gone before the frame in which it would show where it no longer belongs.
  const documentId = useActiveDocumentId();
  const layout = useActiveLayoutMode();
  const focus = useSessionStore((s) => s.relaxedFocus);
  const fullscreen = useSessionStore((s) => s.editorFullscreen);
  const placement = view?.placement ?? null;
  // Its card was deleted, or another page opened. Left open, the file would be
  // back with the card, and take the keyboard from whatever has it by then.
  const cardIsGone = useSessionStore((s) => s.viewingFile !== null) && view === null;
  const last = useRef({ documentId, layout, focus, placement });
  useLayoutEffect(() => {
    const before = last.current;
    last.current = { documentId, layout, focus, placement };
    // Another document has its own files. (A new one gets its id when it's first saved.)
    const leftItsDocument = before.documentId !== null && before.documentId !== documentId;
    // Another layout, or Split, asks to see the canvas the file is standing in for.
    const canvasAskedFor = (before.layout !== layout || before.focus !== focus) && placement === 'instead-of-canvas';
    // The writing's full screen asks for the writing alone: a file that was docked, which
    // none is in full screen, goes.
    const writingAskedFor = fullscreen && before.placement !== null;
    if (leftItsDocument || canvasAskedFor || writingAskedFor || cardIsGone) close();
  }, [documentId, layout, focus, fullscreen, placement, cardIsGone, close]);

  if (!view || view.mode === 'docked') return null;
  const Viewer = view.mode === 'floating' ? FloatingFileViewer : FileViewerModal;
  return <Viewer descriptor={view.file} onClose={close} />;
}
