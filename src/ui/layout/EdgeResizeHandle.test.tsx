/**
 * One handle resizes panels from their edges (DSK-294): by pointer, by keys,
 * and back to the default with a double-click. Its target is 24px for a mouse
 * and 44px for a finger, and it shows on hover only where hover is real.
 * jsdom lays nothing out, so the sizes are held by a contract on the CSS.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { useState } from 'react';

import { EdgeResizeHandle, RESIZE_KEY_STEP, type ResizeEdge } from './EdgeResizeHandle';

afterEach(cleanup);

const mouse = { pointerType: 'mouse', isPrimary: true, pointerId: 1, button: 0 };

function Sized({
  edge,
  start = 300,
  max = 500 as number | (() => number),
  onReset,
  onEnd,
}: {
  edge: ResizeEdge;
  start?: number;
  max?: number | (() => number);
  onReset?: () => void;
  onEnd?: (size: number) => void;
}) {
  const [size, setSize] = useState(start);
  return (
    <>
      <output data-testid="size">{size}</output>
      <EdgeResizeHandle
        edge={edge}
        size={size}
        min={200}
        max={max}
        onResize={setSize}
        {...(onEnd ? { onResizeEnd: onEnd } : {})}
        {...(onReset ? { onReset } : {})}
        label="Resize test"
      />
    </>
  );
}

const size = () => Number(screen.getByTestId('size').textContent);
const handle = () => screen.getByRole('separator', { name: 'Resize test' });

/** A mouse drag along the handle's axis by `by` px. */
function drag(by: number, axis: 'x' | 'y') {
  const at = (d: number) => (axis === 'x' ? { clientX: 400 + d, clientY: 0 } : { clientX: 0, clientY: 400 + d });
  fireEvent.pointerDown(handle(), { ...mouse, ...at(0) });
  fireEvent.pointerMove(document, { ...mouse, ...at(by) });
  fireEvent.pointerUp(document, { ...mouse, ...at(by) });
}

describe('EdgeResizeHandle', () => {
  it.each([
    ['right', 'x', 40, 340],
    ['left', 'x', 40, 260],
    ['bottom', 'y', 40, 340],
    ['top', 'y', 40, 260],
  ] as const)('on the %s edge, a drag of %s+%i px gives %i', (edge, axis, by, expected) => {
    render(<Sized edge={edge} />);
    drag(by, axis);
    expect(size()).toBe(expected);
  });

  it.each([
    ['right', 'ArrowRight', 300 + RESIZE_KEY_STEP],
    ['right', 'ArrowLeft', 300 - RESIZE_KEY_STEP],
    ['left', 'ArrowLeft', 300 + RESIZE_KEY_STEP],
    ['bottom', 'ArrowDown', 300 + RESIZE_KEY_STEP],
    ['top', 'ArrowUp', 300 + RESIZE_KEY_STEP],
    ['right', 'Home', 200],
    ['right', 'End', 500],
  ] as const)('on the %s edge, %s gives %i', (edge, key, expected) => {
    render(<Sized edge={edge} />);
    fireEvent.keyDown(handle(), { key });
    expect(size()).toBe(expected);
  });

  it('ignores the keys across its axis', () => {
    render(<Sized edge="right" />);
    fireEvent.keyDown(handle(), { key: 'ArrowUp' });
    expect(size()).toBe(300);
  });

  it('keeps a drag and the keys within the limits', () => {
    render(<Sized edge="right" />);
    drag(1000, 'x');
    expect(size()).toBe(500);
    drag(-1000, 'x');
    expect(size()).toBe(200);
  });

  it('reads a maximum given as a function when the key or the drag needs it', () => {
    let room = 600;
    render(<Sized edge="right" max={() => room} />);
    room = 350;
    fireEvent.keyDown(handle(), { key: 'End' });
    expect(size()).toBe(350);
    room = 420;
    drag(500, 'x');
    expect(size()).toBe(420);
  });

  it('measures a maximum that reads the page on mount and on focus, not on every render', () => {
    // A docked panel's maximum walks its row's layout. Read in render, it forced
    // a layout on every frame of a drag, as the panel re-renders on each move.
    let room = 600;
    const measure = vi.fn(() => room);
    const at = (s: number) => (
      <EdgeResizeHandle edge="right" size={s} min={200} max={measure} onResize={() => {}} label="Resize test" />
    );
    const { rerender } = render(at(300));
    expect(handle().getAttribute('aria-valuemax')).toBe('600');

    measure.mockClear();
    for (const s of [310, 320, 330]) rerender(at(s));
    expect(measure).not.toHaveBeenCalled();

    room = 450;
    fireEvent.focus(handle());
    expect(measure).toHaveBeenCalledTimes(1);
    expect(handle().getAttribute('aria-valuemax')).toBe('450');
  });

  it('reports the end of a drag, and of each key, with the size', () => {
    const onEnd = vi.fn();
    render(<Sized edge="right" onEnd={onEnd} />);
    drag(30, 'x');
    expect(onEnd).toHaveBeenLastCalledWith(330);
    fireEvent.keyDown(handle(), { key: 'ArrowRight' });
    expect(onEnd).toHaveBeenLastCalledWith(330 + RESIZE_KEY_STEP);
  });

  it('stops a drag, and gives the page back its cursor, when it unmounts mid-drag', () => {
    const onResize = vi.fn();
    const { unmount } = render(
      <EdgeResizeHandle edge="right" size={300} min={200} max={500} onResize={onResize} label="Resize test" />,
    );
    fireEvent.pointerDown(handle(), { ...mouse, clientX: 400 });
    expect(document.body.style.cursor).toBe('ew-resize');
    unmount();
    expect(document.body.style.cursor).toBe('');
    expect(document.body.style.userSelect).toBe('');
    fireEvent.pointerMove(document, { ...mouse, clientX: 450 });
    expect(onResize).not.toHaveBeenCalled();
  });

  it('goes back to the default on a double-click', () => {
    const onReset = vi.fn();
    render(<Sized edge="right" onReset={onReset} />);
    fireEvent.doubleClick(handle());
    expect(onReset).toHaveBeenCalledOnce();
  });

  it('is a focusable separator that says its size and limits', () => {
    render(<Sized edge="left" />);
    expect(handle().tabIndex).toBe(0);
    expect(handle().getAttribute('aria-orientation')).toBe('vertical');
    expect([handle().getAttribute('aria-valuenow'), handle().getAttribute('aria-valuemin'), handle().getAttribute('aria-valuemax')]).toEqual(['300', '200', '500']);
  });
});

describe('the handle’s look (resizeHandle.css)', () => {
  const css = readFileSync(resolve(process.cwd(), 'src/ui/layout/resizeHandle.css'), 'utf8');
  /** The body of the first rule whose selector list is exactly `selector`, inside `within` if given. */
  const rule = (selector: string, within = css) =>
    within.match(new RegExp(`(?:^|\\})\\s*(?:/\\*[\\s\\S]*?\\*/\\s*)?${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`))?.[1] ?? '';
  /** The text of an @media block. */
  const media = (query: string) => {
    const at = css.indexOf(`@media ${query} {`);
    if (at < 0) return '';
    let depth = 0;
    for (let i = css.indexOf('{', at); i < css.length; i++) {
      if (css[i] === '{') depth++;
      else if (css[i] === '}' && --depth === 0) return css.slice(at, i + 1);
    }
    return '';
  };

  it('is 24px across for a mouse and 44px for a finger', () => {
    expect(rule('.edge-handle')).toMatch(/--edge-handle-hit:\s*24px/);
    expect(media('(pointer: coarse)')).toMatch(/--edge-handle-hit:\s*44px/);
    expect(rule('.edge-handle--left,\n.edge-handle--right')).toMatch(/width:\s*var\(--edge-handle-hit\)/);
    expect(rule('.edge-handle--top,\n.edge-handle--bottom')).toMatch(/height:\s*var\(--edge-handle-hit\)/);
  });

  it('is centred on the edge, so half its target lies outside the panel', () => {
    expect(rule('.edge-handle--left')).toMatch(/left:\s*calc\(var\(--edge-handle-hit\) \/ -2\)/);
    expect(rule('.edge-handle--right')).toMatch(/right:\s*calc\(var\(--edge-handle-hit\) \/ -2\)/);
  });

  it('lights up on hover only where hover is real, and stays quietly visible under a finger', () => {
    const outsideMedia = css.replace(/@media[^{]*\{(?:[^{}]*\{[^}]*\})*[^{}]*\}/g, '');
    expect(outsideMedia).not.toMatch(/:hover/);
    expect(media('(hover: hover) and (pointer: fine)')).toMatch(/\.edge-handle:hover/);
    expect(media('(hover: none), (pointer: coarse)')).toMatch(/opacity:\s*0\.6/);
    expect(css).toMatch(/\.edge-handle:focus-visible/);
  });
});

describe('what holds the handles doesn’t clip them', () => {
  const read = (path: string) => readFileSync(resolve(process.cwd(), path), 'utf8');

  it('the floating Layers panel lets its handles past its edges, and rounds its own regions instead', () => {
    const css = read('src/ui/LayerPanel.css');
    expect(css.match(/^\.layer-panel \{([^}]*)\}/m)?.[1]).toMatch(/overflow:\s*visible/);
    expect(css).toMatch(/\.layer-panel:not\(\.layer-panel--embedded\) > \.layer-panel-list \{[^}]*border-radius/);
    // The embedded list has no handles and still clips.
    expect(css.match(/^\.layer-panel\.layer-panel--embedded \{([^}]*)\}/m)?.[1]).toMatch(/overflow:\s*hidden/);
  });

  it('a flyout, whose content scrolls and so clips, keeps each handle’s whole strip inside', () => {
    const flyout = readFileSync(resolve(process.cwd(), 'src/ui/layout/FlyoutPanel.css'), 'utf8');
    const inFlyout = (edge: string) =>
      flyout.match(new RegExp(`\\.flyout-panel-content \\.edge-handle--${edge}\\s*\\{([^}]*)\\}`))?.[1] ?? '';
    for (const edge of ['left', 'right', 'top', 'bottom']) {
      expect(inFlyout(edge), edge).toMatch(new RegExp(`${edge}:\\s*0;`));
    }
  });

  it('the Split divider’s gutter hides with the canvas pane in a narrow window', () => {
    const narrow = read('src/ui/App.css').match(/@media \(max-width: 640px\) \{([\s\S]*?)\n\}/)?.[1] ?? '';
    expect(narrow).toContain('.canvas-area-wrapper--secondary');
    expect(narrow).toContain('.relaxed-split-gutter');
  });
});

