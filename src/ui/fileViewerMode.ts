/**
 * How an open file shows.
 *
 * - **docked**, the default: a pane beside the writing or the canvas.
 * - **floating**: a window that can be moved over the page.
 * - **modal**: the full screen.
 *
 * A pane and a window both need room to sit beside something. On a phone, in a
 * narrow or short window, and in the writing's own full screen, a file always
 * takes the full screen, whatever was last chosen.
 */

import type { EditingSurface, LayoutMode, RelaxedFocus } from './layout/types';
import type { ViewportBand } from '../platform/device';
import { surfacesOnScreen } from './layout/modes';

export type FileViewerMode = 'docked' | 'modal' | 'floating';

/** Where the pane goes: beside what's on screen, or in the canvas's place. */
export type FilePanePlacement = 'beside' | 'instead-of-canvas';

/** A window wide enough for the writing, the canvas and a file side by side. */
export const ROOM_FOR_THREE_QUERY = '(min-width: 1440px)';

/** What decides how an open file shows. */
export interface FileViewInputs {
  requested: FileViewerMode;
  /** The surface the file was opened from. */
  from: EditingSurface;
  mode: LayoutMode;
  focus: RelaxedFocus;
  /** The band the panes are laid out for (`paneBand`). */
  band: ViewportBand;
  documentVisible: boolean;
  /** The writing view fills the window. */
  fullscreen: boolean;
  mobileActive: boolean;
  /** {@link ROOM_FOR_THREE_QUERY} */
  roomForThree: boolean;
}

export function resolveViewerMode(i: FileViewInputs): FileViewerMode {
  if (i.mobileActive) return 'modal';
  // The window floats over everything, the writing's full screen included.
  if (i.requested === 'docked' && (i.band === 'narrow' || i.fullscreen)) return 'modal';
  return i.requested;
}

/**
 * Where a docked file goes, or null when it isn't docked.
 *
 * With one surface on screen, the file sits beside it. With both, a file
 * opened from the writing takes the canvas's place, so it can be read next to
 * the words that cite it. One opened from the canvas sits beside the canvas
 * when all three fit, and otherwise takes its place too.
 */
export function filePanePlacement(i: FileViewInputs): FilePanePlacement | null {
  if (resolveViewerMode(i) !== 'docked') return null;
  const shown = surfacesOnScreen(i.mode, i.focus, i.band, i.documentVisible);
  if (!shown.prose || !shown.canvas) return 'beside';
  return i.from === 'canvas' && i.roomForThree ? 'beside' : 'instead-of-canvas';
}
