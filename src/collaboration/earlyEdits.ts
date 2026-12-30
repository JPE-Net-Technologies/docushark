/**
 * What's drawn before the canvas follows the document's Y.Doc (DSK-318).
 *
 * That takes a moment after a document opens, and longer on a slow connection.
 * The Y.Doc's shapes then replace the canvas, and so may the saved document
 * before that, when a fresh copy arrives. So what was drawn meanwhile is noted
 * here, and made again on top of the Y.Doc.
 *
 * That's new shapes, and the fields changed on others. Never deletions: a load
 * that cleared the canvas by mistake would become one of everybody's shapes.
 * A deleted shape coming back once is the better fault.
 */

import { resolveDrawOrder } from '../shapes/GroupHierarchy';
import { isConnector, type Shape } from '../shapes/Shape';
import { useDocumentStore } from '../store/documentStore';
import { usePageStore } from '../store/pageStore';
import type { YjsDocument } from './YjsDocument';

type Shapes = Record<string, Shape>;

/** A shape as it was before the first edit, null for a new one, and as it is after the last, null when deleted. */
interface Touched {
  was: Shape | null;
  now: Shape | null;
}

/** A shape that was there before, as it is now, and the fields that make the difference. */
interface Changed {
  id: string;
  now: Shape;
  updates: Partial<Shape>;
}

export class EarlyEdits {
  private docId: string | undefined;
  private pages = new Map<string, Map<string, Touched>>();

  /**
   * A session starts on `docId`, or stops, without one. Another session on the
   * same document, as after signing in, still needs what was noted.
   */
  begin(docId: string | undefined): void {
    if (docId !== this.docId) this.pages.clear();
    this.docId = docId;
  }

  /** The Y.Doc has them already: it was filled from the canvas. */
  forget(): void {
    this.pages.clear();
  }

  /** Note what one change of the canvas, showing `pageId`, did to its shapes. */
  note(pageId: string, now: Shapes, before: Shapes): void {
    const page = this.pages.get(pageId) ?? new Map<string, Touched>();
    this.pages.set(pageId, page);
    for (const id of Object.keys({ ...before, ...now })) {
      if (now[id] === before[id]) continue;
      const first = page.get(id);
      page.set(id, { was: first ? first.was : before[id] ?? null, now: now[id] ?? null });
    }
  }

  /** Whether every shape there is was drawn since the document opened: it was saved without any. */
  coverEverything(): boolean {
    const { pages, activePageId } = usePageStore.getState();
    return Object.values(pages).every((page) => {
      const shapes = page.id === activePageId ? useDocumentStore.getState().shapes : page.shapes;
      return Object.keys(shapes).every((id) => this.pages.get(page.id)?.get(id)?.was === null);
    });
  }

  /** Make them again, now that the views follow `yjsDoc`. A page or a shape that's gone by now stays gone. */
  replay(yjsDoc: YjsDocument): void {
    const noted = [...this.pages];
    this.pages.clear();
    for (const [pageId, touched] of noted) {
      const added: Shape[] = [];
      const changed: Changed[] = [];
      for (const [id, { was, now }] of touched) {
        if (now && was) changed.push({ id, now, updates: changedFields(now, was) });
        else if (now) added.push(now);
      }
      const { pages, activePageId } = usePageStore.getState();
      if (pageId === activePageId) replayOnCanvas(added, changed.map(withoutRoute));
      else if (pages[pageId]) replayElsewhere(yjsDoc, pageId, added, changed);
    }
  }
}

/**
 * As the person's own edits. One change for all the altered shapes, so that
 * their connectors are routed once, around what's there now.
 */
function replayOnCanvas(added: Shape[], changed: Changed[]): void {
  const store = useDocumentStore.getState();
  store.addShapes(added);
  store.updateShapes(changed);
  store.reorderShapes(useDocumentStore.getState().shapeOrder); // the shapes in a new group leave the order
}

/**
 * Without where a connector meets its shapes, and its bends. The engine worked
 * those out from the canvas as it was, and does so again for what's there now.
 */
function withoutRoute({ id, now, updates }: Changed): Changed {
  if (!isConnector(now)) return { id, now, updates };
  const computed = [
    ...(now.startShapeId ? ['x', 'y'] : []),
    ...(now.endShapeId ? ['x2', 'y2'] : []),
    ...(now.startShapeId || now.endShapeId ? ['waypoints'] : []),
  ];
  const own = Object.entries(updates).filter(([key]) => !computed.includes(key));
  return { id, now, updates: Object.fromEntries(own) as Partial<Shape> };
}

function replayElsewhere(
  yjsDoc: YjsDocument,
  pageId: string,
  added: Shape[],
  changed: Changed[],
): void {
  const there = new Map(yjsDoc.getShapesForPage(pageId).map((shape) => [shape.id, shape]));
  const altered = changed.flatMap(({ id, updates }) => {
    const shape = there.get(id);
    return shape ? [{ ...shape, ...updates } as Shape] : [];
  });
  const shapes = Object.fromEntries([...there.values(), ...altered, ...added].map((shape) => [shape.id, shape]));
  const { order } = resolveDrawOrder(shapes, yjsDoc.getShapeOrderForPage(pageId));
  yjsDoc.seedPageShapes(pageId, [...altered, ...added], order);
}

function changedFields(now: Shape, was: Shape): Partial<Shape> {
  const before = was as unknown as Record<string, unknown>;
  const changed = Object.entries(now).filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(before[key]));
  return Object.fromEntries(changed) as Partial<Shape>;
}
