/**
 * Two fingers that start on a shape pan or pinch; they don't select it
 * (DSK-304). The wait for a second finger is a per-device setting
 * (`twoFingerWaitMs`). Real engine, touches on its canvas.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../shapes/registerBuiltInShapes';
import { Engine } from './Engine';
import { useDocumentStore } from '../store/documentStore';
import { useSessionStore } from '../store/sessionStore';
import { useSettingsStore } from '../store/settingsStore';
import type { RectangleShape } from '../shapes/Shape';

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

// Big enough that every touch below lands on it, wherever the camera looks.
const sheet: RectangleShape = {
  id: 'sheet', type: 'rectangle', x: 0, y: 0, width: 100000, height: 100000, rotation: 0, opacity: 1,
  locked: false, visible: true, fill: '#ffffff', stroke: '#000000', strokeWidth: 1, cornerRadius: 0,
};

let engine: Engine;
let canvas: HTMLCanvasElement;

const touch = (type: string, pointerId: number, clientX: number, clientY = 200) =>
  canvas.dispatchEvent(
    new PointerEvent(type, {
      pointerId, pointerType: 'touch', isPrimary: pointerId === 1, clientX, clientY, button: 0,
      buttons: type === 'pointerup' ? 0 : 1, bubbles: true, cancelable: true,
    }),
  );
const selected = () => [...useSessionStore.getState().selectedIds];

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('requestAnimationFrame', () => 1);
  vi.stubGlobal('cancelAnimationFrame', () => {});
  useSettingsStore.getState().resetSettings();
  useSessionStore.getState().clearSelection();
  useDocumentStore.setState({ shapes: { sheet }, shapeOrder: ['sheet'] });
  canvas = document.createElement('canvas');
  vi.spyOn(canvas, 'getContext').mockReturnValue(stubContext(canvas) as unknown as RenderingContext);
  engine = new Engine(canvas);
  engine.resize(800, 600);
});

afterEach(() => {
  engine.destroy();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('two fingers on a shape', () => {
  it('pan or pinch, and select nothing', () => {
    touch('pointerdown', 1, 300);
    vi.advanceTimersByTime(30);
    touch('pointerdown', 2, 360);
    touch('pointermove', 1, 280);
    touch('pointermove', 2, 400);
    touch('pointerup', 1, 280);
    touch('pointerup', 2, 400);
    vi.advanceTimersByTime(1000);
    expect(selected()).toEqual([]);
  });
});

describe('one finger on a shape', () => {
  it('selects it with a tap', () => {
    touch('pointerdown', 1, 300);
    vi.advanceTimersByTime(60);
    touch('pointerup', 1, 300);
    expect(selected()).toEqual(['sheet']);
  });
});

describe('the setting', () => {
  it('defaults to a short wait and is kept within its range', () => {
    const settings = useSettingsStore.getState();
    expect(settings.twoFingerWaitMs).toBe(120);
    settings.setTwoFingerWait(1000);
    expect(useSettingsStore.getState().twoFingerWaitMs).toBe(400);
    settings.setTwoFingerWait(-5);
    expect(useSettingsStore.getState().twoFingerWaitMs).toBe(0);
  });

  it('at 0, selects with the first finger, as before', () => {
    useSettingsStore.getState().setTwoFingerWait(0);
    touch('pointerdown', 1, 300);
    expect(selected()).toEqual(['sheet']);
  });
});
