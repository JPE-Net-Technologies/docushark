/**
 * The document's diagrams as they are now, on whichever canvas page: what the
 * writing shows a picture of, and what the PDF prints for it.
 *
 * Shapes live in three places. The open page's are in the document store. In a
 * shared document every page's are in its Y.Doc, where other people's edits
 * land. Otherwise a page that isn't open keeps its shapes in the page store.
 * Reading only the first made a diagram vanish from the writing, and silently
 * from the PDF, whenever another canvas page was open.
 */
import { isOpenSessionDoc, useCollaborationStore } from '../collaboration/collaborationStore';
import { groupPicture } from '../shapes/groupPicture';
import { isGroup, type GroupShape, type Shape } from '../shapes/Shape';
import type { ExportData } from '../utils/exportUtils';
import { useDocumentStore } from './documentStore';
import { usePageStore } from './pageStore';

interface CanvasPageNow {
  id: string;
  shapes: Record<string, Shape>;
  shapeOrder: readonly string[];
}

/** Each canvas page with its shapes now: the open one first, then the others in order. */
function* canvasPagesNow(): Generator<CanvasPageNow> {
  const { pages, pageOrder, activePageId } = usePageStore.getState();
  const { shapes, shapeOrder } = useDocumentStore.getState();
  yield { id: activePageId ?? '', shapes, shapeOrder };

  // Until its content has arrived, the shared document has nothing to read, and the page store has the saved copy.
  const { getYjsDocument, isAdopted } = useCollaborationStore.getState();
  const shared = getYjsDocument();
  const live = isAdopted && shared && isOpenSessionDoc(shared.getDoc()) ? shared : null;
  for (const id of pageOrder) {
    const page = pages[id];
    if (!page || id === activePageId) continue;
    const now = live?.readPageShapes(id);
    yield { id, shapes: now?.shapes ?? page.shapes, shapeOrder: now?.order ?? page.shapeOrder };
  }
}

/** A group, the canvas page it's drawn on, and what a picture of it shows. */
export interface GroupSource extends ExportData {
  group: GroupShape;
  pageId: string;
}

/** Find a group on any canvas page. Null when it was deleted or ungrouped. */
export function findGroup(groupId: string | null | undefined): GroupSource | null {
  if (!groupId) return null;
  for (const page of canvasPagesNow()) {
    const picture = groupPicture(groupId, page.shapes, page.shapeOrder);
    if (picture) return { ...picture, group: picture.shapes[groupId] as GroupShape, pageId: page.id };
  }
  return null;
}

/** A group the writing can show, and where it is. */
export interface GroupChoice {
  group: GroupShape;
  pageId: string;
}

/** Every page's top-level groups, the open page's first, each page's in its own order. */
export function listGroups(): GroupChoice[] {
  return [...canvasPagesNow()].flatMap((page) =>
    page.shapeOrder.flatMap((id) => {
      const shape = page.shapes[id];
      return shape && isGroup(shape) ? [{ group: shape, pageId: page.id }] : [];
    }),
  );
}

/** Whether two finds of a group would draw the same picture. Shapes are replaced, never changed in place. */
export function samePicture(a: GroupSource | null, b: GroupSource | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.pageId !== b.pageId) return false;
  if (a.shapeOrder.length !== b.shapeOrder.length || a.shapeOrder.some((id, i) => id !== b.shapeOrder[i])) return false;
  const ids = Object.keys(a.shapes);
  return ids.length === Object.keys(b.shapes).length && ids.every((id) => a.shapes[id] === b.shapes[id]);
}

/** How long the diagrams must be still before their pictures are looked at again. */
export const DIAGRAMS_SETTLE_MS = 300;

const listeners = new Set<() => void>();
let stopWatching: (() => void) | null = null;

/** Hear when any canvas page's shapes may have changed, once they've settled. */
export function watchDiagrams(listener: () => void): () => void {
  listeners.add(listener);
  stopWatching ??= startWatching();
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0) return;
    stopWatching?.();
    stopWatching = null;
  };
}

function startWatching(): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const changed = () => {
    clearTimeout(timer);
    timer = setTimeout(() => [...listeners].forEach((listener) => listener()), DIAGRAMS_SETTLE_MS);
  };
  const offShapes = useDocumentStore.subscribe((now, before) => {
    if (now.shapes !== before.shapes || now.shapeOrder !== before.shapeOrder) changed();
  });
  const offPages = usePageStore.subscribe((now, before) => {
    if (now.pages !== before.pages || now.activePageId !== before.activePageId) changed();
  });
  // Other people's edits to a page that isn't open reach only the shared document,
  // and each session has its own.
  let offShared = () => {};
  const follow = () => {
    offShared();
    const doc = useCollaborationStore.getState().getYjsDocument()?.getDoc();
    doc?.on('update', changed);
    offShared = () => doc?.off('update', changed);
  };
  follow();
  const offSession = useCollaborationStore.subscribe((now, before) => {
    if (now.sessionEpoch === before.sessionEpoch && now.isActive === before.isActive) return;
    follow();
    changed();
  });
  return () => {
    clearTimeout(timer);
    offShapes();
    offPages();
    offShared();
    offSession();
  };
}
