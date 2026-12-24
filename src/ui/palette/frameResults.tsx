/**
 * The open canvas page's frames in the command palette (DSK-238): Ctrl+K, then
 * a frame's title, finds it and brings it into view, fitted and selected.
 */

import { Frame } from 'lucide-react';
import { useDocumentStore } from '../../store/documentStore';
import { isFrame } from '../../shapes/frames';
import { showShape } from '../pages/showShape';
import { Icon } from '../icons';
import { matchName, registerResultSource, type PaletteResultItem } from './resultSources';

export const FRAME_RESULTS_ID = 'frames';

/** What a frame is called in the palette: its title, or "Frame" when it has none. */
export function frameTitle(shape: { label?: string }): string {
  return shape.label?.trim() || 'Frame';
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
        run: () => showShape(id),
      });
    }
    return results;
  },
});
