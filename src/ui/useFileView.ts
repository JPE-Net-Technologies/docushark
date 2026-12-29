/**
 * The open file and how it shows: for App, which lays out the panes, for
 * `FileViewerHost`, which shows the other two ways, and for what reads which
 * surfaces are on screen.
 */

import { useDocumentStore } from '../store/documentStore';
import { useSessionStore } from '../store/sessionStore';
import { useUIPreferencesStore } from '../store/uiPreferencesStore';
import type { FileDescriptor } from './fileDescriptor';
import {
  filePanePlacement,
  resolveViewerMode,
  ROOM_FOR_THREE_QUERY,
  type FilePanePlacement,
  type FileViewerMode,
  type FileViewInputs,
} from './fileViewerMode';
import { paneBand, resolvePanelState } from './layout/modes';
import { readBreakpointState, useBreakpoint } from './layout/useBreakpoint';
import { useActiveLayoutMode, useActivePanelState } from './layout/useLayout';
import { matchesMediaQuery, useMediaQuery } from './layout/useMediaQuery';
import { readMobileActive, useMobileAdaptation } from './layout/useMobileAdaptation';
import { useFileShapeDescriptor } from './useFileShapeDescriptor';

export interface FileView {
  file: FileDescriptor;
  mode: FileViewerMode;
  /** Where its pane is, or null when it isn't docked. */
  placement: FilePanePlacement | null;
  /** The ways it can show in this window. */
  ways: FileViewerMode[];
}

const surfaceOf = (source: 'shape' | 'prose') => (source === 'shape' ? 'canvas' : 'prose');

/** The open file, or null: none is open, or its shape has been deleted. */
export function useFileView(): FileView | null {
  const viewing = useSessionStore((s) => s.viewingFile);
  // Hooks can't be called in a branch: no id finds no shape.
  const onCanvas = useFileShapeDescriptor(viewing?.source === 'shape' ? viewing.shapeId : '');
  const requested = useUIPreferencesStore((s) => s.fileViewerMode);
  const mode = useActiveLayoutMode();
  const focus = useSessionStore((s) => s.relaxedFocus);
  const fullscreen = useSessionStore((s) => s.editorFullscreen);
  const band = paneBand(useBreakpoint());
  const documentVisible = useActivePanelState('document').visible;
  const { mobileActive } = useMobileAdaptation();
  const roomForThree = useMediaQuery(ROOM_FOR_THREE_QUERY);

  const file = viewing?.source === 'shape' ? onCanvas : viewing?.descriptor;
  if (!viewing || !file) return null;
  const from = surfaceOf(viewing.source);
  const inputs: FileViewInputs = { requested, from, mode, focus, band, documentVisible, fullscreen, mobileActive, roomForThree };
  return {
    file,
    mode: resolveViewerMode(inputs),
    placement: filePanePlacement(inputs),
    ways: (['docked', 'floating', 'modal'] as const).filter((way) => resolveViewerMode({ ...inputs, requested: way }) === way),
  };
}

/** Whether a docked file is in the canvas's place now, for commands, which run outside React. */
export function readCanvasCovered(): boolean {
  const { viewingFile, relaxedFocus: focus, editorFullscreen: fullscreen } = useSessionStore.getState();
  if (!viewingFile) return false;
  if (viewingFile.source === 'shape' && !useDocumentStore.getState().shapes[viewingFile.shapeId]) return false;
  const { fileViewerMode: requested, layout } = useUIPreferencesStore.getState();
  const mode = layout.defaultMode;
  return (
    filePanePlacement({
      requested,
      from: surfaceOf(viewingFile.source),
      mode,
      focus,
      band: paneBand(readBreakpointState()),
      documentVisible: resolvePanelState(mode, 'document', layout.modeOverrides[mode]?.document).visible,
      fullscreen,
      mobileActive: readMobileActive(),
      roomForThree: matchesMediaQuery(ROOM_FOR_THREE_QUERY),
    }) === 'instead-of-canvas'
  );
}
