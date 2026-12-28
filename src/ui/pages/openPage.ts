/**
 * Open a page, in the view it needs (DSK-261, DSK-263): the layout decides
 * what's on screen, and the page only chooses what's shown in it.
 *
 * - **Relaxed:** a diagram opens in the canvas and a writing page in the text,
 *   switching Write · Split · Canvas only when the page isn't on screen. Split
 *   shows both, except where the panes are laid out narrow (a phone, either
 *   way up): there Split shows the text alone.
 * - **Designer, Technician, Power:** the canvas is always on screen; a writing
 *   page opens the document panel if it's hidden.
 * - **Full screen** covers the canvas, so a diagram leaves it, and closes a file
 *   docked in the canvas's place.
 * - **The Pages sidebar over the page** (a narrow window) closes: a page has
 *   been picked.
 *
 * The page's view becomes the one last worked in, so the page keys step on
 * from it.
 */

import { paneBand, resolvePanelState } from '../layout/modes';
import { readBreakpointState } from '../layout/useBreakpoint';
import { usePageStore } from '../../store/pageStore';
import { useRichTextPagesStore } from '../../store/richTextPagesStore';
import { useSessionStore } from '../../store/sessionStore';
import { useUIPreferencesStore } from '../../store/uiPreferencesStore';
import { readCanvasCovered } from '../useFileView';
import type { PageKind } from './pageLabel';
import type { RelaxedFocus } from '../layout/types';

/**
 * Whether Relaxed's focus shows the canvas. Split shows it beside the text,
 * except where the panes are laid out narrow (a phone, either way up).
 */
function relaxedShowsCanvas(focus: RelaxedFocus): boolean {
  const onePane = paneBand(readBreakpointState()) === 'narrow';
  return focus === 'diagram' || (focus === 'split' && !onePane);
}

/** A file docked in the canvas's place gives it back. */
function uncoverCanvas(): void {
  if (readCanvasCovered()) useSessionStore.getState().closeFileViewer();
}

/**
 * Bring the canvas on screen: out of full screen, which covers it, and in
 * Relaxed to Canvas focus when the focus hides it. The other layouts always
 * show it. "Show layers" uses it for the Layers panel inside the canvas.
 */
export function showCanvas(): void {
  const session = useSessionStore.getState();
  if (session.editorFullscreen) session.setEditorFullscreen(false);
  uncoverCanvas();
  if (useUIPreferencesStore.getState().layout.defaultMode !== 'relaxed') return;
  if (!relaxedShowsCanvas(session.relaxedFocus)) session.setRelaxedFocus('diagram');
}

/**
 * Bring the writing on screen, with the canvas still beside it where both fit:
 * the document panel when it's hidden, and in Relaxed, Split.
 */
export function showWriting(): void {
  const prefs = useUIPreferencesStore.getState();
  const mode = prefs.layout.defaultMode;
  const documentPanel = resolvePanelState(mode, 'document', prefs.layout.modeOverrides[mode]?.document);
  if (!documentPanel.visible) prefs.setPanelVisibleFor(mode, 'document', true);
  const session = useSessionStore.getState();
  if (mode === 'relaxed' && session.relaxedFocus === 'diagram') session.setRelaxedFocus('split');
}

/** Show a page, bringing its view on screen when it isn't. */
export function openPage(kind: PageKind, id: string): void {
  if (kind === 'prose') useRichTextPagesStore.getState().setActivePage(id);
  else usePageStore.getState().setActivePage(id);

  const session = useSessionStore.getState();
  session.setLastSurface(kind);
  if (kind === 'canvas') {
    if (session.editorFullscreen) session.setEditorFullscreen(false);
    uncoverCanvas();
  }
  session.setPagesOverlayOpen(false);

  const prefs = useUIPreferencesStore.getState();
  const mode = prefs.layout.defaultMode;
  if (kind === 'prose') {
    const documentPanel = resolvePanelState(mode, 'document', prefs.layout.modeOverrides[mode]?.document);
    if (!documentPanel.visible) prefs.setPanelVisibleFor(mode, 'document', true);
  }
  if (mode !== 'relaxed') return;

  const focus = session.relaxedFocus;
  const textShown = focus === 'write' || focus === 'split';
  if (kind === 'prose' && !textShown) session.setRelaxedFocus('write');
  else if (kind === 'canvas' && !relaxedShowsCanvas(focus)) session.setRelaxedFocus('diagram');
}
