/**
 * Fit to content: the command fits the selected classes and entities to their
 * members, in one undo step, from the palette or the shape's right-click menu.
 * An older document can hold a class drawn smaller than its members; edits fit
 * a box as they happen (DSK-300), this fits the ones nobody has edited since.
 * Real stores, panel-free.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

vi.mock('./Engine', () => ({ hasCanvasClipboard: vi.fn(() => false), requestPasteAt: vi.fn() }));

import { Vec2 } from '../math/Vec2';
import '../shapes/Rectangle';
import { shapeRegistry } from '../shapes/ShapeRegistry';
import { createLibraryShapeHandler } from '../shapes/library/LibraryShapeHandler';
import { umlClassShape } from '../shapes/library/umlClassShapes';
import { contentFit } from '../shapes/library/growToFit';
import { canFitToContent, fitSelectionToContent } from './fitToContent';
import { getPaletteCommands } from './CommandRegistry';
import { ContextMenu } from '../ui/ContextMenu';
import { useDocumentStore } from '../store/documentStore';
import { useHistoryStore } from '../store/historyStore';
import { usePageStore } from '../store/pageStore';
import { useSessionStore } from '../store/sessionStore';
import { DEFAULT_RECTANGLE, type LibraryShape, type Shape } from '../shapes/Shape';

if (!shapeRegistry.hasHandler(umlClassShape.type)) {
  shapeRegistry.register(umlClassShape.type, createLibraryShapeHandler(umlClassShape), umlClassShape.metadata);
}

const attributes = (n: number) => Array.from({ length: n }, (_, i) => ({ name: `field${i}`, type: 'int', visibility: '-', isStatic: false }));

/** A class as an older document holds it: 160×120, whatever it lists. */
function cls(id: string, members: number, extra: Partial<LibraryShape> = {}): Shape {
  const made = shapeRegistry.getHandler('uml-class').create(new Vec2(0, 0), id) as LibraryShape;
  return { ...made, x: 200, y: 100, width: 160, height: 120, customProperties: { attributes: attributes(members) }, ...extra } as Shape;
}
const rect = (id: string): Shape => ({ ...DEFAULT_RECTANGLE, id, type: 'rectangle', x: 600, y: 0, width: 100, height: 60 }) as Shape;
const get = (id: string) => useDocumentStore.getState().shapes[id] as LibraryShape;
const needed = (id: string) => contentFit(get(id))!;

let clock = Date.parse('2026-12-03T12:00:00Z');

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  clock += 3_600_000;
  vi.setSystemTime(clock);
  usePageStore.getState().reset();
  useDocumentStore.getState().clear();
  useHistoryStore.setState({ pageHistory: {}, activePageId: null, isTracking: true });
  act(() => useSessionStore.getState().clearSelection());
  const page = usePageStore.getState().createPage('Page');
  usePageStore.getState().setActivePage(page);
  useHistoryStore.getState().setActivePage(page);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('Fit to content', () => {
  it('fits the selected classes and leaves other shapes; one undo puts them back', () => {
    useDocumentStore.getState().addShapes([cls('c', 14), rect('r')]);
    vi.setSystemTime(Date.now() + 1000);
    useSessionStore.getState().select(['c', 'r']);
    expect(canFitToContent()).toBe(true);
    fitSelectionToContent();
    expect(get('c').height).toBe(needed('c').height);
    expect(get('c').height).toBeGreaterThan(120);
    // The top-left corner stays put.
    expect(get('c').y - get('c').height / 2).toBe(100 - 60);
    expect(useDocumentStore.getState().shapes['r']).toMatchObject({ width: 100, height: 60 });
    act(() => useHistoryStore.getState().undo());
    expect([get('c').width, get('c').height]).toEqual([160, 120]);
  });

  it('has nothing to do for a class that fits, a locked one, or one whose size is locked', () => {
    useDocumentStore.getState().addShapes([
      cls('fits', 2),
      cls('locked', 14, { locked: true }),
      cls('sized', 14, { lockedSize: true }),
    ]);
    useSessionStore.getState().select(['fits', 'locked', 'sized']);
    expect(canFitToContent()).toBe(false);
    fitSelectionToContent();
    expect(get('locked').height).toBe(120);
    expect([get('sized').width, get('sized').height]).toEqual([160, 120]);
  });

  it('is in the command palette, available while it has something to fit', () => {
    useDocumentStore.getState().addShapes([cls('c', 14), cls('fits', 2)]);
    const command = () => getPaletteCommands().find((c) => c.id === 'arrange.fitToContent')!;
    useSessionStore.getState().select(['fits']);
    expect(command().canExecute!()).toBe(false);
    useSessionStore.getState().select(['c']);
    expect(command().canExecute!()).toBe(true);
    command().execute();
    expect(get('c').height).toBe(needed('c').height);
  });

  it("is on the shape's right-click menu while it has something to fit", () => {
    useDocumentStore.getState().addShapes([cls('c', 14)]);
    useSessionStore.getState().select(['c']);
    const onClose = vi.fn();
    render(<ContextMenu x={10} y={10} onClose={onClose} />);
    fireEvent.click(screen.getByText('Fit to content', { selector: '.context-menu-label' }));
    expect(get('c').height).toBe(needed('c').height);
    expect(onClose).toHaveBeenCalled();
    cleanup();
    render(<ContextMenu x={10} y={10} onClose={vi.fn()} />);
    expect(screen.queryByText('Fit to content', { selector: '.context-menu-label' })).toBeNull();
  });
});
