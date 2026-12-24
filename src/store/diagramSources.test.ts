/**
 * Finding a diagram for the writing and the PDF, on whichever canvas page it's
 * drawn. Real stores, and a real shared document where there is one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { YjsDocument as YjsDocumentType } from '../collaboration/YjsDocument';

const h = vi.hoisted(() => ({ session: null as YjsDocumentType | null, isOpen: true }));

vi.mock('../collaboration/collaborationStore', async () => {
  const { create } = await import('zustand');
  return {
    useCollaborationStore: create(() => ({ isActive: false, isAdopted: true, sessionEpoch: 0, getYjsDocument: () => h.session })),
    isOpenSessionDoc: () => h.isOpen,
  };
});

import '../shapes/Rectangle';
import '../shapes/Group';
import { useCollaborationStore } from '../collaboration/collaborationStore';
import { YjsDocument } from '../collaboration/YjsDocument';
import type { Shape } from '../shapes/Shape';
import { DIAGRAMS_SETTLE_MS, findGroup, listGroups, samePicture, watchDiagrams } from './diagramSources';
import { useDocumentStore } from './documentStore';
import { usePageStore } from './pageStore';

const base = { rotation: 0, opacity: 1, locked: false, visible: true };
const rect = (id: string, x = 0) => ({ ...base, id, type: 'rectangle', x, y: 0, width: 10, height: 10 }) as unknown as Shape;
const group = (id: string, ...childIds: string[]) => ({ ...base, id, type: 'group', x: 0, y: 0, childIds }) as unknown as Shape;
const connector = (id: string, startShapeId: string, endShapeId: string | null) =>
  ({ ...base, id, type: 'connector', x: 0, y: 0, x2: 1, y2: 1, startShapeId, endShapeId }) as unknown as Shape;

const byId = (shapes: Shape[]) => Object.fromEntries(shapes.map((shape) => [shape.id, shape]));
/** The open page's shapes, as the canvas has them. */
function draw(shapes: Shape[], shapeOrder = shapes.map((shape) => shape.id)) {
  useDocumentStore.setState({ shapes: byId(shapes), shapeOrder });
}
/** A page that isn't open, as the page store keeps it. */
function addClosedPage(id: string, shapes: Shape[]) {
  const page = { id, name: id, shapes: byId(shapes), shapeOrder: shapes.map((shape) => shape.id), createdAt: 0, modifiedAt: 0 };
  usePageStore.setState((state) => ({ pages: { ...state.pages, [id]: page }, pageOrder: [...state.pageOrder, id] }));
}

beforeEach(() => {
  h.session = null;
  h.isOpen = true;
  usePageStore.setState({ pages: {}, pageOrder: [], activePageId: null });
  addClosedPage('open', []);
  usePageStore.setState({ activePageId: 'open' });
  draw([]);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('what a picture of a group shows', () => {
  it('is the group and everything in it, at any depth, in stacking order', () => {
    draw([rect('a'), rect('b'), group('inner', 'b'), rect('elsewhere'), group('g', 'inner', 'a')], ['elsewhere', 'g']);
    const found = findGroup('g')!;
    expect(Object.keys(found.shapes).sort()).toEqual(['a', 'b', 'g', 'inner']);
    expect(found.shapeOrder).toEqual(['g']);
    expect(found).toMatchObject({ pageId: 'open', group: { id: 'g' } });
  });

  it('includes a connector that joins two of its shapes, grouped with them or not', () => {
    draw([rect('a'), rect('b'), rect('c'), connector('within', 'a', 'b'), connector('out', 'a', 'c'), connector('loose', 'a', null), group('g', 'a', 'b')], ['within', 'out', 'loose', 'c', 'g']);
    const found = findGroup('g')!;
    expect(Object.keys(found.shapes).sort()).toEqual(['a', 'b', 'g', 'within']);
    expect(found.shapeOrder).toEqual(['within', 'g']);
    // What an export of a selection draws.
    expect(found.selectedIds).toEqual(['within', 'g']);
  });

  it('ends, even for groups that hold each other', () => {
    draw([rect('a'), group('inner', 'g', 'a'), group('g', 'inner')], ['g']);
    expect(Object.keys(findGroup('g')!.shapes).sort()).toEqual(['a', 'g', 'inner']);
  });

  it('can be of a group inside another', () => {
    draw([rect('a'), group('inner', 'a'), group('outer', 'inner')], ['outer']);
    expect(findGroup('inner')).toMatchObject({ shapeOrder: ['inner'], shapes: { inner: {}, a: {} } });
  });

  it('is nothing for a shape that isn’t a group, or that isn’t there', () => {
    draw([rect('a')]);
    expect(findGroup('a')).toBeNull();
    expect(findGroup('gone')).toBeNull();
    expect(findGroup(null)).toBeNull();
  });
});

describe('a group on a canvas page that isn’t open', () => {
  it('is found in the document', () => {
    addClosedPage('second', [rect('a'), group('g', 'a')]);
    expect(findGroup('g')).toMatchObject({ pageId: 'second', group: { id: 'g' } });
  });

  it('is as other people left it, in a shared document', () => {
    addClosedPage('second', [rect('a', 1), group('g', 'a')]);
    h.session = new YjsDocument();
    h.session.seedPageShapes('second', [rect('a', 2), rect('added', 3), group('g', 'a', 'added')], ['g']);
    const found = findGroup('g')!;
    expect(found.shapes['a']).toMatchObject({ x: 2 });
    expect(found.shapes['added']).toBeDefined();
  });

  it('is gone when someone emptied its page, whatever this window remembers', () => {
    addClosedPage('second', [rect('a'), group('g', 'a')]);
    h.session = new YjsDocument();
    h.session.getDoc().getMap('shapes:second');
    expect(findGroup('g')).toBeNull();
  });

  it('is the saved copy until the shared document’s content has arrived', () => {
    addClosedPage('second', [rect('a'), group('g', 'a')]);
    h.session = new YjsDocument();
    // Empty because nothing has come yet, not because someone emptied it.
    h.session.getDoc().getMap('shapes:second');
    useCollaborationStore.setState({ isAdopted: false });
    expect(findGroup('g')).not.toBeNull();
    useCollaborationStore.setState({ isAdopted: true });
    expect(findGroup('g')).toBeNull();
  });

  it('is this window’s own copy while the shared document hasn’t that page yet', () => {
    addClosedPage('second', [rect('a'), group('g', 'a')]);
    h.session = new YjsDocument();
    expect(findGroup('g')).not.toBeNull();
    expect(h.session.getDoc().share.has('shapes:second')).toBe(false);
  });

  it('is never read from another document’s session', () => {
    addClosedPage('second', [rect('a', 1), group('g', 'a')]);
    h.session = new YjsDocument();
    h.session.seedPageShapes('second', [rect('a', 2), group('g', 'a')], ['g']);
    h.isOpen = false;
    expect(findGroup('g')!.shapes['a']).toMatchObject({ x: 1 });
  });
});

describe('the groups there are to choose from', () => {
  it('are every page’s, the open page’s first, without the groups inside them', () => {
    addClosedPage('second', [rect('a'), group('two', 'a')]);
    draw([rect('b'), group('inner', 'b'), group('one', 'inner')], ['one']);
    expect(listGroups().map(({ group: { id }, pageId }) => [id, pageId])).toEqual([
      ['one', 'open'],
      ['two', 'second'],
    ]);
  });
});

describe('whether a picture has to be drawn again', () => {
  const look = () => findGroup('g');
  beforeEach(() => draw([rect('a'), rect('b'), rect('other'), group('g', 'a', 'b')]));

  it('no: something else changed', () => {
    const before = look();
    useDocumentStore.getState().updateShape('other', { x: 5 });
    expect(samePicture(before, look())).toBe(true);
  });

  it.each([
    ['a shape in it changed', () => useDocumentStore.getState().updateShape('a', { x: 5 })],
    ['its own look did', () => useDocumentStore.getState().updateShape('g', { name: 'Named' } as Partial<Shape>)],
    ['a connector joined two of its shapes', () => useDocumentStore.getState().addShape(connector('c', 'a', 'b'))],
    ['it’s gone', () => useDocumentStore.getState().ungroupShape('g')],
  ])('yes: %s', (_what, change) => {
    const before = look();
    change();
    expect(samePicture(before, look())).toBe(false);
  });

  it('yes: a connector went in front of it', () => {
    draw([rect('a'), rect('b'), connector('c', 'a', 'b'), group('g', 'a', 'b')], ['c', 'g']);
    const before = look();
    useDocumentStore.setState({ shapeOrder: ['g', 'c'] });
    expect(samePicture(before, look())).toBe(false);
  });

  it('it isn’t the same diagram on another page, where “Open diagram” now has to go', () => {
    const before = look()!;
    draw([]);
    addClosedPage('moved', Object.values(before.shapes));
    expect(look()!.pageId).toBe('moved');
    expect(samePicture(before, { ...before, pageId: 'moved' })).toBe(false);
  });

  it('nothing is the same as nothing', () => {
    expect(samePicture(null, null)).toBe(true);
  });
});

describe('hearing that the diagrams changed', () => {
  let heard: ReturnType<typeof vi.fn<() => void>>;
  let stop: () => void;
  const settle = () => vi.advanceTimersByTime(DIAGRAMS_SETTLE_MS);

  beforeEach(() => {
    vi.useFakeTimers();
    draw([rect('a')]);
    heard = vi.fn<() => void>();
  });
  afterEach(() => stop());

  it('comes once the shapes are still, not at every step of a drag', () => {
    stop = watchDiagrams(heard);
    for (let x = 1; x <= 5; x++) {
      useDocumentStore.getState().updateShape('a', { x });
      vi.advanceTimersByTime(DIAGRAMS_SETTLE_MS - 1);
    }
    expect(heard).not.toHaveBeenCalled();
    settle();
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it('comes for a page that isn’t open, from this window or from other people', () => {
    h.session = new YjsDocument();
    stop = watchDiagrams(heard);
    addClosedPage('second', [rect('b')]);
    settle();
    expect(heard).toHaveBeenCalledTimes(1);
    h.session.seedPageShapes('second', [rect('b', 9)], ['b']);
    settle();
    expect(heard).toHaveBeenCalledTimes(2);
  });

  it('follows the document into its next session, and leaves the last one', () => {
    const before = (h.session = new YjsDocument());
    stop = watchDiagrams(heard);
    const after = (h.session = new YjsDocument());
    useCollaborationStore.setState((state) => ({ sessionEpoch: state.sessionEpoch + 1 }));
    settle();
    heard.mockClear();
    before.seedPageShapes('second', [rect('b')], ['b']);
    settle();
    expect(heard).not.toHaveBeenCalled();
    after.seedPageShapes('second', [rect('b')], ['b']);
    settle();
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it('stops for whoever stopped listening, and for good once nobody is', () => {
    h.session = new YjsDocument();
    const other = vi.fn();
    stop = watchDiagrams(heard);
    const stopOther = watchDiagrams(other);
    stop();
    useDocumentStore.getState().updateShape('a', { x: 1 });
    settle();
    expect(heard).not.toHaveBeenCalled();
    expect(other).toHaveBeenCalledTimes(1);
    useDocumentStore.getState().updateShape('a', { x: 2 });
    stopOther();
    expect(vi.getTimerCount()).toBe(0);
    h.session.seedPageShapes('second', [rect('b')], ['b']);
    usePageStore.setState({ pageOrder: [] });
    expect(vi.getTimerCount()).toBe(0);
  });
});
