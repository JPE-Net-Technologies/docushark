/**
 * Where floating elements hang by default (DSK-267): measured from the rows
 * the editor lays out, not a constant that drifts as rows are added.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { measureContentAnchor } from './contentAnchor';

function box(className: string, rect: { top: number; bottom: number; left?: number; right?: number }): HTMLElement {
  const el = document.createElement('div');
  el.className = className;
  const { top, bottom, left = 0, right = 1000 } = rect;
  el.getBoundingClientRect = () =>
    ({ top, bottom, left, right, width: right - left, height: bottom - top, x: left, y: top, toJSON: () => ({}) }) as DOMRect;
  document.body.appendChild(el);
  return el;
}

afterEach(() => {
  document.body.innerHTML = '';
});

describe('measureContentAnchor', () => {
  it('takes the lowest toolbar row at the top, and the editing area’s right edge', () => {
    Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true });
    box('unified-toolbar', { top: 0, bottom: 44 });
    box('page-strip', { top: 44, bottom: 82 });
    box('canvas-toolbar', { top: 82, bottom: 126, right: 760 });
    box('canvas-area-wrapper', { top: 82, bottom: 780, right: 760 });
    // A Properties panel docked to the right of the canvas isn't an editing area.
    box('property-panel', { top: 82, bottom: 780, left: 760, right: 1000 });
    // A phone's formatting bar at the bottom isn't a row at the top.
    box('document-editor-toolbar', { top: 740, bottom: 780 });
    expect(measureContentAnchor()).toEqual({ right: 760, rowsBottom: 126 });
  });

  it('ignores a collapsed area and falls back to the window’s edge', () => {
    Object.defineProperty(window, 'innerWidth', { value: 1122, configurable: true });
    box('unified-toolbar', { top: 0, bottom: 44 });
    box('canvas-area-wrapper is-collapsed', { top: 82, bottom: 780, right: 500 });
    expect(measureContentAnchor()).toEqual({ right: 1122, rowsBottom: 44 });
  });

  it('measures nothing where no row is on screen', () => {
    expect(measureContentAnchor()).toBeNull();
  });
});
