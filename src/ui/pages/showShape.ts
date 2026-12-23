/**
 * Bring a shape into view, fitted and selected: a frame found in the command
 * palette, or the group a picture in the writing shows.
 */
import { fitCameraTo } from '../../engine/canvasZoom';
import { shapeRegistry } from '../../shapes/ShapeRegistry';
import { useDocumentStore } from '../../store/documentStore';
import { usePageStore } from '../../store/pageStore';
import { useSessionStore } from '../../store/sessionStore';
import { openPage, showCanvas } from './openPage';

/** How long to wait for a page's shapes: a shared document loads them once its view has followed. */
const PAGE_LOAD_MS = 3000;

/** Bring the open page's shape `id` into view, fitted, and select it. */
export function showShape(id: string): void {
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

/** Open the canvas page a group is on, and show it there. */
export function showGroup(pageId: string, groupId: string): void {
  if (!usePageStore.getState().pages[pageId] || usePageStore.getState().activePageId === pageId) {
    showShape(groupId);
    return;
  }
  openPage('canvas', pageId);
  if (useDocumentStore.getState().shapes[groupId]) {
    showShape(groupId);
    return;
  }
  const stop = useDocumentStore.subscribe((state) => {
    if (!state.shapes[groupId]) return;
    done();
    showShape(groupId);
  });
  const timer = setTimeout(() => done(), PAGE_LOAD_MS);
  function done() {
    clearTimeout(timer);
    stop();
  }
}
