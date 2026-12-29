import { usePendingSyncPages } from '../store/pendingSyncPages';
import type { YjsDocument } from './YjsDocument';

/**
 * Whether the relay has ever told this device of the document: its Y.Doc knows
 * a page that wasn't made here offline. Those are in it without the rest.
 */
export function wasEverSynced(yjsDoc: YjsDocument): boolean {
  const { pending } = usePendingSyncPages.getState();
  const known = [...Object.keys(yjsDoc.getCanvasPageList().pages), ...yjsDoc.pagesWithShapes()];
  return known.some((pageId) => !(pageId in pending));
}
