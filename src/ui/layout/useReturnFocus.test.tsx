/**
 * An overlay that takes focus gives it back when it closes (DSK-299): to what
 * had it, else to the canvas, and never over something that took it since.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';

import { useReturnFocus } from './useReturnFocus';
import { registerCanvasFocus } from './focusRegions';
import { ShapeSearchPanel } from '../ShapeSearchPanel';

/** An overlay that focuses its own field, as the palette and the search do. */
function Overlay({ open }: { open: boolean }) {
  useReturnFocus(open);
  if (!open) return null;
  return <input data-testid="overlay-field" ref={(el) => el?.focus()} />;
}

function Page({ initiallyOpen = false }: { initiallyOpen?: boolean }) {
  const [open, setOpen] = useState(initiallyOpen);
  const [showOpener, setShowOpener] = useState(true);
  return (
    <>
      {showOpener && <button data-testid="opener">Opener</button>}
      <button data-testid="other">Other</button>
      <button data-testid="toggle" onClick={() => setOpen((v) => !v)}>
        Toggle
      </button>
      <button data-testid="drop-opener" onClick={() => setShowOpener(false)}>
        Drop
      </button>
      <Overlay open={open} />
    </>
  );
}

/** The canvas's focus region on screen, with the canvas taking focus through its registration. */
function mountCanvas(): { canvas: HTMLElement; remove: () => void } {
  const region = document.createElement('div');
  region.dataset['focusRegion'] = 'canvas';
  // jsdom lays nothing out; a region on screen has boxes.
  region.getClientRects = () => [{}] as unknown as DOMRectList;
  const canvas = document.createElement('div');
  canvas.tabIndex = 0;
  region.appendChild(canvas);
  document.body.appendChild(region);
  const unregister = registerCanvasFocus(() => canvas.focus());
  return {
    canvas,
    remove: () => {
      unregister();
      region.remove();
    },
  };
}

/** Open or close the overlay without moving focus (fireEvent.click doesn't focus). */
const toggle = () => fireEvent.click(screen.getByTestId('toggle'));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('useReturnFocus', () => {
  it('gives focus back to what had it when the overlay opened', () => {
    render(<Page />);
    screen.getByTestId('opener').focus();
    toggle();
    expect(document.activeElement).toBe(screen.getByTestId('overlay-field'));
    toggle();
    expect(document.activeElement).toBe(screen.getByTestId('opener'));
  });

  it('leaves focus where something else put it', () => {
    render(<Page />);
    screen.getByTestId('opener').focus();
    toggle();
    screen.getByTestId('other').focus();
    toggle();
    expect(document.activeElement).toBe(screen.getByTestId('other'));
  });

  it('gives the canvas focus when nothing had it', () => {
    const { canvas, remove } = mountCanvas();
    render(<Page />);
    expect(document.activeElement).toBe(document.body);
    toggle();
    toggle();
    expect(document.activeElement).toBe(canvas);
    remove();
  });

  it('gives the canvas focus when what had it has gone', () => {
    const { canvas, remove } = mountCanvas();
    render(<Page />);
    screen.getByTestId('opener').focus();
    toggle();
    fireEvent.click(screen.getByTestId('drop-opener'));
    toggle();
    expect(document.activeElement).toBe(canvas);
    remove();
  });

  it('leaves focus on the body when there is no canvas on screen', () => {
    render(<Page />);
    toggle();
    toggle();
    expect(document.activeElement).toBe(document.body);
  });
});

describe('the shape search', () => {
  beforeEach(() => {
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(0);
      return 0;
    });
  });

  function SearchHarness() {
    const [open, setOpen] = useState(false);
    return (
      <>
        <div
          data-testid="canvas"
          tabIndex={0}
          onKeyDown={(e) => {
            if (e.key === 'f' && e.ctrlKey) setOpen(true);
          }}
        />
        <ShapeSearchPanel isOpen={open} onClose={() => setOpen(false)} />
      </>
    );
  }

  it('gives focus back to the canvas when Escape closes it', () => {
    render(<SearchHarness />);
    const canvas = screen.getByTestId('canvas');
    canvas.focus();
    fireEvent.keyDown(canvas, { key: 'f', ctrlKey: true });
    const field = document.querySelector('.shape-search-panel input')!;
    expect(document.activeElement).toBe(field);
    fireEvent.keyDown(field, { key: 'Escape' });
    expect(document.activeElement).toBe(canvas);
  });
});
