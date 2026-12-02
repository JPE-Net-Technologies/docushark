/**
 * How wide a docked panel may grow (DSK-90). The writing panel stopped at
 * 600px, narrower than Relaxed's reading column; now its maximum is its own,
 * as long as the row keeps NEIGHBOUR_ROOM for the canvas beside it.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { DockedPanel, NEIGHBOUR_ROOM } from './DockedPanel';
import { useUIPreferencesStore } from '../../store/uiPreferencesStore';

beforeEach(() => {
  localStorage.clear();
  useUIPreferencesStore.getState().reset();
});

afterEach(cleanup);

/** A panel in a row `rowWidth` wide (jsdom has no layout, so the row reports it). */
function mount(rowWidth: number, maxWidth = 1100) {
  const { container } = render(
    <div data-testid="row">
      <DockedPanel panelId="document" side="left" defaultWidth={320} maxWidth={maxWidth}>
        <div />
      </DockedPanel>
    </div>,
  );
  const row = screen.getByTestId('row');
  row.getBoundingClientRect = () => ({ width: rowWidth }) as DOMRect;
  // The frame is the row's item and carries the width; the panel inside clips.
  const panel = () => container.querySelector('.docked-panel-frame') as HTMLElement;
  const handle = screen.getByRole('separator', { name: 'Resize panel' });
  return { panel, handle };
}

const mouse = { pointerType: 'mouse', isPrimary: true, pointerId: 1, button: 0 };

describe('DockedPanel width', () => {
  it('grows past 600px up to its own maximum when the row has room', () => {
    const { panel, handle } = mount(2000);
    fireEvent.keyDown(handle, { key: 'End' });
    expect(panel().style.width).toBe('1100px');
  });

  it('leaves the neighbours their room in a narrower row', () => {
    const { panel, handle } = mount(1000);
    fireEvent.keyDown(handle, { key: 'End' });
    expect(panel().style.width).toBe(`${1000 - NEIGHBOUR_ROOM}px`);
  });

  it('stops a drag at the same limit', () => {
    const { panel, handle } = mount(1000);
    fireEvent.pointerDown(handle, { ...mouse, clientX: 320 });
    fireEvent.pointerMove(document, { ...mouse, clientX: 1500 });
    fireEvent.pointerUp(document, { ...mouse, clientX: 1500 });
    expect(panel().style.width).toBe(`${1000 - NEIGHBOUR_ROOM}px`);
  });

  it('counts other docked panels as taken, through a display: contents wrapper', () => {
    const { container } = render(
      <div data-testid="row2">
        <div style={{ display: 'contents' }}>
          <DockedPanel panelId="document" side="left" defaultWidth={320} maxWidth={1100}>
            <div />
          </DockedPanel>
        </div>
        <div data-testid="canvas" style={{ flexGrow: 1 }} />
        <div data-testid="properties" />
      </div>,
    );
    screen.getByTestId('row2').getBoundingClientRect = () => ({ width: 1200 }) as DOMRect;
    screen.getByTestId('canvas').getBoundingClientRect = () => ({ width: 600 }) as DOMRect;
    screen.getByTestId('properties').getBoundingClientRect = () => ({ width: 280 }) as DOMRect;
    const panel = container.querySelector('.docked-panel-frame') as HTMLElement;
    fireEvent.keyDown(panel.querySelector('[role="separator"]')!, { key: 'End' });
    expect(panel.style.width).toBe(`${1200 - 280 - NEIGHBOUR_ROOM}px`);
  });

  it('keeps its handle outside the box that clips its content (DSK-294)', () => {
    const { handle } = mount(1000);
    // The handle's target reaches past the edge; inside the clipping box that
    // half was cut off (JP-310).
    expect(handle.closest('.docked-panel')).toBeNull();
    expect(handle.parentElement?.classList.contains('docked-panel-frame')).toBe(true);
  });

  it('keeps a width saved in a wider window within the row', () => {
    const { panel } = mount(1000);
    expect(panel().style.maxWidth).toBe(`calc(100% - ${NEIGHBOUR_ROOM}px)`);
  });
});
