/**
 * Which pages are on screen (DSK-263).
 *
 * The open writing page is on screen while the text shows, and the open
 * diagram while the canvas shows. The strip lights their tabs and the Pages
 * sidebar their rows, so where both views are in sight, both light up. The
 * current page is the one on the view last worked in: the page keys step from
 * it, F2 renames it, and the strip keeps its tab in view.
 *
 * Read from the same inputs App renders with (`surfacesOnScreen`), plus the
 * writing view's full screen, which covers the canvas.
 */

import { useRichTextPagesStore } from '../../store/richTextPagesStore';
import { usePageStore } from '../../store/pageStore';
import { useSessionStore } from '../../store/sessionStore';
import { useUIPreferencesStore } from '../../store/uiPreferencesStore';
import { paneBand, resolveActiveSurface, resolvePanelState, resolveRegions, surfacesOnScreen } from '../layout/modes';
import { readBreakpointState, useBreakpoint } from '../layout/useBreakpoint';
import { useActiveLayoutMode, useActivePanelState } from '../layout/useLayout';
import { readCanvasCovered, useFileView } from '../useFileView';
import type { EditingSurface, LayoutMode, RelaxedFocus } from '../layout/types';
import type { ViewportBand } from '../../platform/device';
import type { PageRef } from './pageSequence';

/** What decides which views are on screen. */
export interface ScreenInputs {
  mode: LayoutMode;
  focus: RelaxedFocus;
  /** The band the panes are laid out for (`paneBand`). */
  band: ViewportBand;
  documentVisible: boolean;
  /** The writing view fills the window. */
  fullscreen: boolean;
  /** A docked file is in the canvas's place. */
  covered: boolean;
  /** The view last focused or pointed at. */
  last: EditingSurface | null;
}

/** The pages each view shows, and the current one. */
export interface LitPages {
  /** The open writing page, while the text is on screen. */
  prose: string | null;
  /** The open diagram, while the canvas is on screen. */
  canvas: string | null;
  /** The page on the view last worked in. */
  current: PageRef | null;
}

/** Which views are on screen. Full screen shows the text alone. */
export function viewsShown(inputs: ScreenInputs): Record<EditingSurface, boolean> {
  if (inputs.fullscreen) return { prose: true, canvas: false };
  const shown = surfacesOnScreen(inputs.mode, inputs.focus, inputs.band, inputs.documentVisible);
  return inputs.covered ? { ...shown, canvas: false } : shown;
}

/** The view the current page is on: the only one shown, else the one last worked in. */
export function currentView(inputs: ScreenInputs): EditingSurface {
  const shown = viewsShown(inputs);
  const primary = resolveRegions(inputs.mode, inputs.focus, inputs.band).primary === 'document' ? 'prose' : 'canvas';
  return resolveActiveSurface(shown, inputs.last, primary);
}

/** The lit pages and the current one, from the inputs and each kind's open page. Pure. */
export function litPages(inputs: ScreenInputs, proseActive: string | null, canvasActive: string | null): LitPages {
  const shown = viewsShown(inputs);
  const view = currentView(inputs);
  const open = { prose: proseActive, canvas: canvasActive };
  const other: EditingSurface = view === 'prose' ? 'canvas' : 'prose';
  // A kind always has a page, but if its open page is unset, fall back to the other's.
  const current: PageRef | null = open[view]
    ? { kind: view, id: open[view] }
    : open[other]
      ? { kind: other, id: open[other] }
      : null;
  return {
    prose: shown.prose ? proseActive : null,
    canvas: shown.canvas ? canvasActive : null,
    current,
  };
}

/** The inputs, kept current. */
export function useScreenInputs(): ScreenInputs {
  const mode = useActiveLayoutMode();
  const focus = useSessionStore((s) => s.relaxedFocus);
  const last = useSessionStore((s) => s.lastSurface);
  const fullscreen = useSessionStore((s) => s.editorFullscreen);
  const band = paneBand(useBreakpoint());
  const documentVisible = useActivePanelState('document').visible;
  const covered = useFileView()?.placement === 'instead-of-canvas';
  return { mode, focus, band, documentVisible, fullscreen, covered, last };
}

/** The lit pages, kept current. */
export function useLitPages(): LitPages {
  const inputs = useScreenInputs();
  const proseActive = useRichTextPagesStore((s) => s.activePageId);
  const canvasActive = usePageStore((s) => s.activePageId);
  // Recomputed on every render; it is a few comparisons.
  return litPages(inputs, proseActive, canvasActive);
}

/** The inputs as they stand, for commands, which run outside React. */
export function readScreenInputs(): ScreenInputs {
  const prefs = useUIPreferencesStore.getState();
  const mode = prefs.layout.defaultMode;
  const session = useSessionStore.getState();
  return {
    mode,
    focus: session.relaxedFocus,
    band: paneBand(readBreakpointState()),
    documentVisible: resolvePanelState(mode, 'document', prefs.layout.modeOverrides[mode]?.document).visible,
    fullscreen: session.editorFullscreen,
    covered: readCanvasCovered(),
    last: session.lastSurface,
  };
}

/** The current page as things stand, for commands. */
export function readCurrentPage(): PageRef | null {
  return litPages(
    readScreenInputs(),
    useRichTextPagesStore.getState().activePageId,
    usePageStore.getState().activePageId,
  ).current;
}
