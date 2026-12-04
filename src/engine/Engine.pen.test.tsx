/**
 * The Pen wired into the app (DSK-236): the toolbar's button and `P` pick it,
 * and a stroke drawn on the real engine's canvas lands in the document as one
 * pen stroke.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import '../shapes/registerBuiltInShapes';
import { Engine } from './Engine';
import { getAllCommands } from './CommandRegistry';
import { CanvasToolbar } from '../ui/CanvasToolbar';
import { useDocumentStore } from '../store/documentStore';
import { useSessionStore } from '../store/sessionStore';
import { PEN_STROKE_TYPE } from '../shapes/PenStroke';

/** A 2D context that takes any call and draws nothing: jsdom has none. */
function stubContext(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
  const target = () => undefined;
  const stub: unknown = new Proxy(target, {
    get: (_target, prop) => {
      if (prop === 'canvas') return canvas;
      if (prop === 'measureText') return () => ({ width: 0, actualBoundingBoxAscent: 0, actualBoundingBoxDescent: 0 });
      if (prop === 'valueOf') return () => 0;
      if (prop === 'toString') return () => '';
      if (typeof prop === 'symbol' || prop === 'then') return undefined;
      return stub;
    },
    set: () => true,
    apply: () => stub,
  });
  return stub as CanvasRenderingContext2D;
}

afterEach(() => {
  cleanup();
  useSessionStore.getState().setActiveTool('select');
});

describe('picking the Pen', () => {
  it('from the toolbar', () => {
    render(<CanvasToolbar />);
    fireEvent.click(screen.getByRole('button', { name: /^Pen/ }), { detail: 1 });
    expect(useSessionStore.getState().activeTool).toBe('pen');
  });

  it('with P, a tool key the catalogue lists', () => {
    const pen = getAllCommands().find((c) => c.id === 'tool.pen');
    expect(pen).toMatchObject({ keys: 'P', reserved: true, scope: 'canvas' });
    pen!.execute();
    expect(useSessionStore.getState().activeTool).toBe('pen');
  });
});

describe('drawing on the canvas', () => {
  let engine: Engine;
  let canvas: HTMLCanvasElement;

  beforeEach(() => {
    vi.stubGlobal('requestAnimationFrame', () => 1);
    vi.stubGlobal('cancelAnimationFrame', () => {});
    useSessionStore.getState().clearSelection();
    useDocumentStore.setState({ shapes: {}, shapeOrder: [] });
    canvas = document.createElement('canvas');
    vi.spyOn(canvas, 'getContext').mockReturnValue(stubContext(canvas) as unknown as RenderingContext);
    engine = new Engine(canvas);
    engine.resize(800, 600);
  });

  afterEach(() => {
    engine.destroy();
    vi.unstubAllGlobals();
  });

  it('writes one pen stroke when the pointer lifts', () => {
    useSessionStore.getState().setActiveTool('pen');
    const pointer = (type: string, clientX: number, clientY: number) =>
      canvas.dispatchEvent(
        new PointerEvent(type, {
          pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX, clientY, button: 0,
          buttons: type === 'pointerup' ? 0 : 1, bubbles: true, cancelable: true,
        }),
      );
    pointer('pointerdown', 100, 100);
    for (let i = 1; i <= 20; i++) pointer('pointermove', 100 + i * 10, 100 + (i % 2) * 20);
    expect(Object.keys(useDocumentStore.getState().shapes)).toHaveLength(0);
    pointer('pointerup', 300, 100);

    const shapes = Object.values(useDocumentStore.getState().shapes);
    expect(shapes.map((s) => s.type)).toEqual([PEN_STROKE_TYPE]);
    expect(useSessionStore.getState().activeTool).toBe('pen');
  });

  it('draws again after a pinch that swallowed the drawing finger\'s lift', () => {
    vi.useFakeTimers();
    try {
      useSessionStore.getState().setActiveTool('pen');
      const finger = (type: string, pointerId: number, clientX: number, clientY = 100) =>
        canvas.dispatchEvent(
          new PointerEvent(type, {
            pointerId, pointerType: 'touch', isPrimary: pointerId === 1, clientX, clientY, button: 0,
            buttons: type === 'pointerup' ? 0 : 1, bubbles: true, cancelable: true,
          }),
        );
      // One finger draws (past the wait for a second finger)...
      finger('pointerdown', 1, 100);
      vi.advanceTimersByTime(200);
      for (let i = 1; i <= 10; i++) finger('pointermove', 1, 100 + i * 10, 100 + (i % 2) * 20);
      // ...a second joins to pinch, and the drawing finger lifts first.
      finger('pointerdown', 2, 400);
      finger('pointerup', 1, 200);
      finger('pointerup', 2, 400);
      // The next stroke draws.
      finger('pointerdown', 3, 100, 300);
      vi.advanceTimersByTime(200);
      for (let i = 1; i <= 10; i++) finger('pointermove', 3, 100 + i * 10, 300 + (i % 2) * 20);
      finger('pointerup', 3, 200, 300);

      const strokes = Object.values(useDocumentStore.getState().shapes).filter((s) => s.type === PEN_STROKE_TYPE);
      expect(strokes).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
