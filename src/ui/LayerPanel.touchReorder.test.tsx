/**
 * A finger reorders Layers rows by the grip (DSK-294). The browser's own drag
 * and drop, which the mouse uses, isn't a dependable touch path, so a finger
 * or a pen drags by pointer events: the drag starts once the finger has moved
 * a few pixels, so a tap still selects, and the drop follows the mouse's rules.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render } from '@testing-library/react';

import { LayerPanel } from './LayerPanel';
import { useDocumentStore } from '../store/documentStore';
import { useSessionStore } from '../store/sessionStore';
import { useHistoryStore } from '../store/historyStore';
import type { RectangleShape } from '../shapes/Shape';
import '../shapes/Rectangle';

function rect(id: string): RectangleShape {
  return {
    id, type: 'rectangle', x: 0, y: 0, width: 100, height: 60, rotation: 0, opacity: 1,
    locked: false, visible: true, fill: '#4a90d9', stroke: '#2c5282', strokeWidth: 2, cornerRadius: 0, label: id,
  } as RectangleShape;
}

const finger = { pointerType: 'touch', isPrimary: true, pointerId: 3, button: 0 };
const mouse = { pointerType: 'mouse', isPrimary: true, pointerId: 1, button: 0 };

const row = (id: string) => document.querySelector<HTMLElement>(`.layer-item[data-layer-id="${id}"]`)!;
const grip = (id: string) => row(id).querySelector<HTMLElement>('.row-grip')!;
/** The list shows the top of the stack first. */
const shown = () => Array.from(document.querySelectorAll<HTMLElement>('.layer-item')).map((r) => r.dataset['layerId']);

/** Rows 30px tall, top to bottom in the order shown; the point finds the row under it. */
function layOut() {
  const rows = Array.from(document.querySelectorAll<HTMLElement>('.layer-item'));
  rows.forEach((r, i) => {
    r.getBoundingClientRect = () => ({ top: i * 30, bottom: i * 30 + 30, height: 30, left: 0, right: 200, width: 200 }) as DOMRect;
  });
  document.elementFromPoint = (_x: number, y: number) => rows[Math.floor(y / 30)] ?? null;
}

beforeEach(() => {
  useDocumentStore.getState().clear();
  useHistoryStore.getState().clear();
  act(() => useSessionStore.getState().clearSelection());
  useSessionStore.setState({ expandedLayerGroups: new Set(), layerListScroll: {}, sidePanelRequest: null });
  for (const id of ['a', 'b', 'c']) useDocumentStore.getState().addShape(rect(id));
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(cleanup);

describe('reordering Layers rows with a finger', () => {
  it('moves a row to where the finger lifts, in one undo step', () => {
    const push = vi.spyOn(useHistoryStore.getState(), 'push');
    render(<LayerPanel embedded />);
    layOut();
    expect(shown()).toEqual(['c', 'b', 'a']);
    // Press c's grip (row 0) and lift over the lower half of a's row (row 2).
    fireEvent.pointerDown(grip('c'), { ...finger, clientX: 10, clientY: 15 });
    fireEvent.pointerMove(document, { ...finger, clientX: 10, clientY: 40 });
    fireEvent.pointerMove(document, { ...finger, clientX: 10, clientY: 80 });
    expect(row('a').classList.contains('drop-below')).toBe(true);
    fireEvent.pointerUp(document, { ...finger, clientX: 10, clientY: 80 });
    expect(shown()).toEqual(['b', 'a', 'c']);
    expect(document.querySelector('.drop-below, .drop-above')).toBeNull();
    expect(push).toHaveBeenCalledTimes(1);
    expect(push).toHaveBeenCalledWith('Move layer');
    push.mockRestore();
  });

  it('leaves a tap alone: a finger that doesn’t move doesn’t drag', () => {
    render(<LayerPanel embedded />);
    layOut();
    fireEvent.pointerDown(grip('c'), { ...finger, clientX: 10, clientY: 15 });
    fireEvent.pointerMove(document, { ...finger, clientX: 12, clientY: 17 });
    expect(row('c').classList.contains('dragging')).toBe(false);
    fireEvent.pointerUp(document, { ...finger, clientX: 12, clientY: 17 });
    expect(shown()).toEqual(['c', 'b', 'a']);
    expect(row('c').classList.contains('dragging')).toBe(false);
  });

  it('drops nothing when the system takes the finger back', () => {
    render(<LayerPanel embedded />);
    layOut();
    fireEvent.pointerDown(grip('c'), { ...finger, clientX: 10, clientY: 15 });
    fireEvent.pointerMove(document, { ...finger, clientX: 10, clientY: 80 });
    fireEvent.pointerCancel(document, { ...finger });
    expect(shown()).toEqual(['c', 'b', 'a']);
  });

  it('leaves the mouse to the browser’s drag and drop', () => {
    render(<LayerPanel embedded />);
    layOut();
    fireEvent.pointerDown(grip('c'), { ...mouse, clientX: 10, clientY: 15 });
    fireEvent.pointerMove(document, { ...mouse, clientX: 10, clientY: 80 });
    fireEvent.pointerUp(document, { ...mouse, clientX: 10, clientY: 80 });
    expect(shown()).toEqual(['c', 'b', 'a']);
  });

  it('gives a group a grip a finger can drag it by', () => {
    useDocumentStore.getState().groupShapes(['a', 'b'], 'g');
    render(<LayerPanel embedded />);
    expect(row('g').querySelector('.row-grip')).not.toBeNull();
  });

  it('keeps the browser’s own drag from starting on the row while a finger drags', () => {
    render(<LayerPanel embedded />);
    layOut();
    fireEvent.pointerDown(grip('c'), { ...finger, clientX: 10, clientY: 15 });
    // fireEvent returns false when the default was prevented.
    expect(fireEvent.dragStart(row('c'))).toBe(false);
    fireEvent.pointerUp(document, { ...finger, clientX: 10, clientY: 15 });
  });

  it('keeps the dragged selection when a pen’s release clicks the grip', () => {
    act(() => useSessionStore.getState().select(['b', 'c']));
    const pen = { ...finger, pointerType: 'pen' };
    render(<LayerPanel embedded />);
    layOut();
    fireEvent.pointerDown(grip('c'), { ...pen, clientX: 10, clientY: 15 });
    fireEvent.pointerMove(document, { ...pen, clientX: 10, clientY: 80 });
    fireEvent.pointerUp(document, { ...pen, clientX: 10, clientY: 80 });
    fireEvent.click(grip('c'));
    expect([...useSessionStore.getState().selectedIds].sort()).toEqual(['b', 'c']);
  });
});
