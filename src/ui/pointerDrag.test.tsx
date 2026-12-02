/**
 * Drags by finger (DSK-286). The dividers and drag handles followed only a
 * mouse, so on an iPad the hover style showed and nothing moved. Each is
 * driven here with touch pointer events, as a touch screen sends them.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { Editor } from '@tiptap/react';
import { beginPointerDrag, followPointerDrag } from './pointerDrag';
import { RelaxedSplitHandle } from './layout/RelaxedSplitHandle';
import { DockedPanel } from './layout/DockedPanel';
import { PropertyPanel } from './PropertyPanel';
import { LayerPanel } from './LayerPanel';
import { StickyNote } from './StickyNote';
import { SearchReplacePanel } from './SearchReplacePanel';
import { useUIPreferencesStore } from '../store/uiPreferencesStore';
import { useWhiteboardStore } from '../store/whiteboardStore';
import { useDocumentStore } from '../store/documentStore';
import { useSessionStore } from '../store/sessionStore';
import { act } from '@testing-library/react';
import type { RectangleShape } from '../shapes/Shape';
import '../shapes/Rectangle';

afterEach(cleanup);

const finger = { pointerType: 'touch', isPrimary: true, pointerId: 7, button: 0 };

/** A finger presses `el` at `from`, moves to `to`, and lifts (or the system takes it back). */
function fingerDrag(el: Element, from: [number, number], to: [number, number], end: 'up' | 'cancel' = 'up'): void {
  fireEvent.pointerDown(el, { ...finger, clientX: from[0], clientY: from[1] });
  fireEvent.pointerMove(document, { ...finger, clientX: to[0], clientY: to[1] });
  if (end === 'up') fireEvent.pointerUp(document, { ...finger, clientX: to[0], clientY: to[1] });
  else fireEvent.pointerCancel(document, { ...finger });
}

describe('beginPointerDrag', () => {
  it('starts a drag for a finger, a pen and a mouse’s main button, not a secondary button or a second finger', () => {
    const started: boolean[] = [];
    render(<div data-testid="handle" onPointerDown={(e) => started.push(beginPointerDrag(e))} />);
    const handle = screen.getByTestId('handle');
    fireEvent.pointerDown(handle, finger);
    fireEvent.pointerDown(handle, { ...finger, pointerType: 'pen' });
    fireEvent.pointerDown(handle, { pointerType: 'mouse', isPrimary: true, button: 0 });
    fireEvent.pointerDown(handle, { pointerType: 'mouse', isPrimary: true, button: 2 });
    fireEvent.pointerDown(handle, { ...finger, isPrimary: false, pointerId: 8 });
    expect(started).toEqual([true, true, true, false, false]);
  });

  it('follows a drag until it ends, a cancel included, and stops listening after', () => {
    const onMove = vi.fn();
    const onEnd = vi.fn();
    const stop = followPointerDrag(onMove, onEnd);
    fireEvent.pointerMove(document, finger);
    fireEvent.pointerCancel(document, finger);
    expect([onMove.mock.calls.length, onEnd.mock.calls.length]).toEqual([1, 1]);
    stop();
    fireEvent.pointerMove(document, finger);
    fireEvent.pointerUp(document, finger);
    expect([onMove.mock.calls.length, onEnd.mock.calls.length]).toEqual([1, 1]);
  });
});

describe('dragging with a finger', () => {
  it('resizes Split’s divider, and the drag ends when the finger lifts', () => {
    useUIPreferencesStore.getState().setRelaxedSplitCanvasWidth(null);
    render(<RelaxedSplitHandle />);
    fingerDrag(screen.getByRole('separator', { name: 'Resize prose editor' }), [500, 300], [400, 300]);
    // From the unmeasured 480px, 100px leftward widens the canvas.
    expect(useUIPreferencesStore.getState().relaxedSplitCanvasWidth).toBe(580);
    fireEvent.pointerMove(document, { ...finger, clientX: 300 });
    expect(useUIPreferencesStore.getState().relaxedSplitCanvasWidth).toBe(580);
  });

  it('ends Split’s drag when the system takes the finger back', () => {
    useUIPreferencesStore.getState().setRelaxedSplitCanvasWidth(null);
    render(<RelaxedSplitHandle />);
    fingerDrag(screen.getByRole('separator', { name: 'Resize prose editor' }), [500, 300], [450, 300], 'cancel');
    expect(useUIPreferencesStore.getState().relaxedSplitCanvasWidth).toBe(530);
    fireEvent.pointerMove(document, { ...finger, clientX: 300 });
    expect(useUIPreferencesStore.getState().relaxedSplitCanvasWidth).toBe(530);
  });

  it('keeps Split’s divider in its gutter, measuring the canvas pane beside it (DSK-294)', () => {
    useUIPreferencesStore.getState().setRelaxedSplitCanvasWidth(null);
    // Only the pane has a width: the gutter is zero wide.
    const offsetWidth = vi
      .spyOn(HTMLElement.prototype, 'offsetWidth', 'get')
      .mockImplementation(function (this: HTMLElement) {
        return this.dataset['testid'] === 'pane' ? 600 : 0;
      });
    render(
      <div>
        <RelaxedSplitHandle />
        <div data-testid="pane" />
      </div>,
    );
    const handle = screen.getByRole('separator', { name: 'Resize prose editor' });
    expect(handle.parentElement?.classList.contains('relaxed-split-gutter')).toBe(true);
    expect(handle.getAttribute('aria-valuenow')).toBe('600');
    offsetWidth.mockRestore();
  });

  it('resizes a docked panel', () => {
    const { container } = render(
      <DockedPanel panelId="properties" side="left" defaultWidth={320}>
        <div />
      </DockedPanel>,
    );
    const panel = () => container.querySelector('.docked-panel-frame') as HTMLElement;
    const before = parseInt(panel().style.width, 10);
    // A real width, or the comparison below would pass on NaN.
    expect(Number.isFinite(before)).toBe(true);
    // Docked left, the handle is on its right edge: rightward grows it.
    fingerDrag(screen.getByRole('separator', { name: 'Resize panel' }), [320, 200], [350, 200]);
    expect(parseInt(panel().style.width, 10)).toBe(before + 30);
  });

  it.each([
    ['with nothing selected', false],
    ['with a shape selected', true],
  ])('resizes the Properties panel %s', (_case, selected) => {
    useDocumentStore.getState().clear();
    act(() => useSessionStore.getState().clearSelection());
    if (selected) {
      const shape: RectangleShape = {
        id: 'p1', type: 'rectangle', x: 0, y: 0, width: 100, height: 60, rotation: 0, opacity: 1,
        locked: false, visible: true, fill: '#4a90d9', stroke: '#2c5282', strokeWidth: 2, cornerRadius: 0,
      };
      useDocumentStore.getState().addShape(shape);
      act(() => useSessionStore.getState().select(['p1']));
    }
    const { container } = render(<PropertyPanel />);
    const panel = () => container.querySelector('.property-panel') as HTMLElement;
    expect(!!container.querySelector('.property-panel-empty')).toBe(!selected);
    const before = parseInt(panel().style.width, 10);
    // Docked right, the handle is on its left edge: leftward grows it.
    fingerDrag(container.querySelector('.property-panel-resize-handle')!, [600, 200], [560, 200]);
    expect(parseInt(panel().style.width, 10)).toBe(before + 40);
  });

  it('resizes the Layers panel, in height and in width', () => {
    // The panel draws its handles once the page has a layer.
    const shape: RectangleShape = {
      id: 'r1', type: 'rectangle', x: 0, y: 0, width: 100, height: 60, rotation: 0, opacity: 1,
      locked: false, visible: true, fill: '#4a90d9', stroke: '#2c5282', strokeWidth: 2, cornerRadius: 0,
    };
    useDocumentStore.getState().clear();
    useDocumentStore.getState().addShape(shape);
    const { container } = render(<LayerPanel />);
    fireEvent.click(container.querySelector('.layer-panel-header')!);
    const panel = () => container.querySelector('.layer-panel') as HTMLElement;
    const [h, w] = [parseInt(panel().style.height, 10), parseInt(panel().style.width, 10)];
    fingerDrag(container.querySelector('.layer-panel-resize-handle-vertical')!, [100, 400], [100, 370]);
    fingerDrag(container.querySelector('.layer-panel-resize-handle-horizontal')!, [300, 500], [330, 500]);
    expect([parseInt(panel().style.height, 10), parseInt(panel().style.width, 10)]).toEqual([h + 30, w + 30]);
  });

  it('moves a sticky note by its toolbar and resizes it by its grip', () => {
    const id = useWhiteboardStore.getState().addNote(100, 100);
    const { container } = render(<StickyNote id={id} />);
    const note = () => {
      const state = useWhiteboardStore.getState();
      return state.boards[state.activeBoardId!]!.notes[id]!;
    };
    const { width, height } = note();
    fingerDrag(container.querySelector('.note-toolbar')!, [110, 110], [160, 130]);
    expect([note().x, note().y]).toEqual([150, 120]);
    fingerDrag(container.querySelector('.note-resize-handle')!, [300, 300], [340, 330]);
    expect([note().width, note().height]).toEqual([width + 40, height + 30]);
  });

  it('moves the search panel by its header', () => {
    const { container } = render(<SearchReplacePanel editor={{} as Editor} onClose={() => {}} />);
    const header = container.querySelector('.search-replace-header')!;
    const panel = header.parentElement as HTMLElement;
    expect([panel.style.left, panel.style.top]).toEqual([`${window.innerWidth - 420}px`, '120px']);
    // Pressed 50 × 20 into the panel (jsdom lays it out at the origin), dragged to 250, 120.
    fingerDrag(header, [50, 20], [250, 120]);
    expect([panel.style.left, panel.style.top]).toEqual(['200px', '100px']);
  });
});
