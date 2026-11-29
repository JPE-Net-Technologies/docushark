/**
 * Dragging in the Layers panel (DSK-24): every selected shape moves with the
 * dragged row, and the list scrolls when a drag nears its top or bottom edge.
 * jsdom has no layout, so rows and the list report their geometry here.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, createEvent, fireEvent, render } from '@testing-library/react';
import { LayerPanel } from './LayerPanel';
import { useDocumentStore } from '../store/documentStore';
import { useSessionStore } from '../store/sessionStore';
import { useHistoryStore } from '../store/historyStore';
import type { RectangleShape } from '../shapes/Shape';
import '../shapes/Rectangle';

function rect(id: string): RectangleShape {
  return {
    id, type: 'rectangle', x: 0, y: 0, width: 100, height: 60, rotation: 0, opacity: 1,
    locked: false, visible: true, fill: '#4a90d9', stroke: '#2c5282', strokeWidth: 2, cornerRadius: 0,
  };
}

const ROW_HEIGHT = 30;
const dataTransfer = () => ({ setData: vi.fn(), getData: vi.fn(), effectAllowed: '', dropEffect: '' });

/** A dragover at a height. jsdom has no DragEvent, so the position is set on the event itself. */
function dragOverAt(el: HTMLElement, clientY: number) {
  const event = createEvent.dragOver(el, { dataTransfer: dataTransfer() });
  Object.defineProperty(event, 'clientY', { value: clientY });
  fireEvent(el, event);
}

beforeEach(() => {
  useDocumentStore.getState().clear();
  useHistoryStore.getState().clear();
  act(() => useSessionStore.getState().clearSelection());
  for (const id of ['r1', 'r2', 'r3', 'r4']) useDocumentStore.getState().addShape(rect(id));
});

afterEach(cleanup);

/** The rows as listed, top to bottom. */
const listed = () =>
  [...document.querySelectorAll('.layer-item-id')].map((el) => {
    const id = useDocumentStore.getState().shapeOrder.find((sid) => sid.startsWith(el.textContent ?? '-'));
    return id ?? el.textContent ?? '';
  });

function openPanel() {
  const view = render(<LayerPanel />);
  fireEvent.click(view.container.querySelector('.layer-panel-header')!);
  const row = (id: string) => {
    const el = [...view.container.querySelectorAll('.layer-item-id')]
      .find((e) => id.startsWith(e.textContent ?? '-'))!
      .closest('[draggable]') as HTMLElement;
    el.getBoundingClientRect = () => ({ top: 0, bottom: ROW_HEIGHT, height: ROW_HEIGHT, left: 0, right: 200, width: 200 }) as DOMRect;
    return el;
  };
  const list = view.container.querySelector('.layer-panel-list') as HTMLElement;
  return { row, list };
}

describe('dragging several layers', () => {
  it('moves the whole selection with the dragged row, together, in one undo step', () => {
    act(() => useSessionStore.getState().select(['r1', 'r2']));
    const push = vi.spyOn(useHistoryStore.getState(), 'push');
    const { row } = openPanel();

    fireEvent.dragStart(row('r1'), { dataTransfer: dataTransfer() });
    // The top quarter of r4's row: above it, so in front of it (DSK-295).
    dragOverAt(row('r4'), 5);
    fireEvent.drop(row('r4'), { dataTransfer: dataTransfer() });

    expect(useDocumentStore.getState().shapeOrder).toEqual(['r3', 'r4', 'r1', 'r2']);
    expect(listed()).toEqual(['r2', 'r1', 'r4', 'r3']);
    expect(push).toHaveBeenCalledTimes(1);
    expect(push).toHaveBeenCalledWith('Move layers');
    push.mockRestore();
  });

  it('still moves one row alone when it is not part of the selection', () => {
    act(() => useSessionStore.getState().select(['r2', 'r3']));
    const { row } = openPanel();
    fireEvent.dragStart(row('r1'), { dataTransfer: dataTransfer() });
    // The lower half of r4's row: below it.
    dragOverAt(row('r4'), 25);
    fireEvent.drop(row('r4'), { dataTransfer: dataTransfer() });
    expect(useDocumentStore.getState().shapeOrder).toEqual(['r2', 'r3', 'r1', 'r4']);
    expect(listed()).toEqual(['r4', 'r1', 'r3', 'r2']);
  });

  it('refuses a drop onto one of the dragged shapes', () => {
    act(() => useSessionStore.getState().select(['r1', 'r2']));
    const { row } = openPanel();
    fireEvent.dragStart(row('r1'), { dataTransfer: dataTransfer() });
    dragOverAt(row('r2'), 5);
    fireEvent.drop(row('r2'), { dataTransfer: dataTransfer() });
    expect(useDocumentStore.getState().shapeOrder).toEqual(['r1', 'r2', 'r3', 'r4']);
  });

  it('drops nothing back onto the dragged row, after passing over another', () => {
    const { row } = openPanel();
    fireEvent.dragStart(row('r1'), { dataTransfer: dataTransfer() });
    dragOverAt(row('r4'), 25);
    // Back over the row being dragged: the place shown over r4 no longer applies.
    dragOverAt(row('r1'), 15);
    fireEvent.drop(row('r1'), { dataTransfer: dataTransfer() });
    expect(useDocumentStore.getState().shapeOrder).toEqual(['r1', 'r2', 'r3', 'r4']);
  });
});

describe('auto-scroll while dragging', () => {
  it('scrolls down near the bottom edge, up near the top, and stops in between', async () => {
    const { row, list } = openPanel();
    list.getBoundingClientRect = () => ({ top: 0, bottom: 200, height: 200, left: 0, right: 200, width: 200 }) as DOMRect;
    let scrollTop = 100;
    Object.defineProperty(list, 'scrollTop', { get: () => scrollTop, set: (v: number) => { scrollTop = v; }, configurable: true });
    const frames = () => act(async () => { await new Promise((r) => setTimeout(r, 120)); });

    fireEvent.dragStart(row('r2'), { dataTransfer: dataTransfer() });
    // Over a row near the bottom: rows stop their dragover from bubbling, so
    // the list has to see it on the way down.
    dragOverAt(row('r1'), 195);
    await frames();
    expect(scrollTop).toBeGreaterThan(100);

    const low = scrollTop;
    dragOverAt(list, 5);
    await frames();
    expect(scrollTop).toBeLessThan(low);

    dragOverAt(list, 100);
    const middle = scrollTop;
    await frames();
    expect(scrollTop).toBe(middle);

    dragOverAt(list, 195);
    fireEvent.dragEnd(row('r2'), { dataTransfer: dataTransfer() });
    const ended = scrollTop;
    await frames();
    expect(scrollTop).toBe(ended);
  });
});

describe('where a drop lands (DSK-295)', () => {
  it('moves a row down onto the next row’s lower half', () => {
    const { row } = openPanel();
    // Listed r4, r3, r2, r1: r4 to below r3.
    fireEvent.dragStart(row('r4'), { dataTransfer: dataTransfer() });
    dragOverAt(row('r3'), 25);
    fireEvent.drop(row('r3'), { dataTransfer: dataTransfer() });
    expect(listed()).toEqual(['r3', 'r4', 'r2', 'r1']);
  });

  it('moves a row to the top onto the first row’s upper half', () => {
    const { row } = openPanel();
    fireEvent.dragStart(row('r1'), { dataTransfer: dataTransfer() });
    dragOverAt(row('r4'), 5);
    fireEvent.drop(row('r4'), { dataTransfer: dataTransfer() });
    expect(listed()).toEqual(['r1', 'r4', 'r3', 'r2']);
  });

  it('draws the line on the side the row lands', () => {
    const { row } = openPanel();
    fireEvent.dragStart(row('r1'), { dataTransfer: dataTransfer() });
    dragOverAt(row('r3'), 5);
    expect(row('r3').classList.contains('drop-above')).toBe(true);
    dragOverAt(row('r3'), 25);
    expect(row('r3').classList.contains('drop-below')).toBe(true);
  });
});

describe('inside a group (DSK-295)', () => {
  beforeEach(() => {
    // r1 and r2 into a group, which takes r2's place: r3, r4 stay above it.
    useDocumentStore.getState().groupShapes(['r1', 'r2'], 'grp');
  });

  /** Opens the panel with every group open. */
  function openWithGroups() {
    const view = openPanel();
    for (const expand of view.list.querySelectorAll<HTMLElement>('.layer-item-expand-btn[title="Expand"]')) {
      fireEvent.click(expand);
    }
    return view;
  }

  it('lists a group’s shapes front first, as the top level is', () => {
    openWithGroups();
    const children = [...document.querySelectorAll('.layer-group-children .layer-item-id')].map((el) => el.textContent);
    // r2 is drawn over r1.
    expect(children).toEqual(['r2', 'r1']);
  });

  it('brings a grouped shape to the front of its group, in one undo step', () => {
    const push = vi.spyOn(useHistoryStore.getState(), 'push');
    const { row } = openWithGroups();
    fireEvent.click(row('r1').querySelector('[title="Bring to front"]')!);
    const group = useDocumentStore.getState().shapes['grp'] as unknown as { childIds: string[] };
    expect(group.childIds).toEqual(['r2', 'r1']);
    expect(push).toHaveBeenCalledTimes(1);
    push.mockClear();
    // Already in front: no step recorded for nothing.
    fireEvent.click(row('r1').querySelector('[title="Bring to front"]')!);
    expect(push).not.toHaveBeenCalled();
    push.mockRestore();
  });

  it('sends a grouped shape to the back of its group', () => {
    const { row } = openWithGroups();
    fireEvent.click(row('r2').querySelector('[title="Send to back"]')!);
    const group = useDocumentStore.getState().shapes['grp'] as unknown as { childIds: string[] };
    expect(group.childIds).toEqual(['r2', 'r1']);
  });
});
