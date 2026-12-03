/**
 * The open canvas page's frames in the command palette (DSK-238): Ctrl+K, then
 * a frame's title, finds it and brings it into view, fitted and selected.
 */

import { Frame } from 'lucide-react';
import { useDocumentStore } from '../../store/documentStore';
import { useSessionStore } from '../../store/sessionStore';
import { isFrame } from '../../shapes/frames';
import { shapeRegistry } from '../../shapes/ShapeRegistry';
import { fitCameraTo } from '../../engine/canvasZoom';
import { showCanvas } from '../pages/openPage';
import { Icon } from '../icons';
import { matchName, registerResultSource, type PaletteResultItem } from './resultSources';

export const FRAME_RESULTS_ID = 'frames';

/** What a frame is called in the palette: its title, or "Frame" when it has none. */
export function frameTitle(shape: { label?: string }): string {
  return shape.label?.trim() || 'Frame';
}

/** Bring the frame `id` into view, fitted, and select it. */
export function goToFrame(id: string): void {
  const shape = useDocumentStore.getState().shapes[id];
  if (!shape || !shapeRegistry.hasHandler(shape.type)) return;
  const bounds = shapeRegistry.getHandler(shape.type).getBounds(shape);
  const fit = () => useSessionStore.getState().setCamera(fitCameraTo(bounds));
  // The fit measures the canvas pane: when the canvas isn't on screen yet
  // (Write focus), wait for it to mount and lay out.
  const onScreen = document.querySelector('.canvas-area-wrapper') !== null;
  showCanvas();
  useSessionStore.getState().select([id]);
  if (onScreen) fit();
  else requestAnimationFrame(() => requestAnimationFrame(fit));
}

registerResultSource({
  id: FRAME_RESULTS_ID,
  section: 'Frames',
  rank: 20,
  limit: 8,
  search: (query) => {
    const { shapes, shapeOrder } = useDocumentStore.getState();
    const results: PaletteResultItem[] = [];
    for (const id of shapeOrder) {
      const shape = shapes[id];
      if (!isFrame(shape)) continue;
      const label = frameTitle(shape as { label?: string });
      const match = matchName(query, label);
      if (!match) continue;
      results.push({
        id,
        label,
        icon: <Icon icon={Frame} size={15} />,
        meta: 'Frame',
        ...match,
        run: () => goToFrame(id),
      });
    }
    return results;
  },
});
