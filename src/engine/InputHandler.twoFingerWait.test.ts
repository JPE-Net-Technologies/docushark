/**
 * Waiting for a second finger (DSK-304): a touch press is held back for a
 * moment, so a pinch or two-finger pan that starts on a shape never reaches the
 * tool as a press. A tap, a drag and a still hold reach it unchanged.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { InputHandler, type NormalizedPointerEvent } from './InputHandler';
import { Camera } from './Camera';

// What `ReturnType<typeof vi.fn>` was before Vitest 4: callable with anything.
type AnyMock = Mock<(...args: any[]) => any>;

function mockCanvas() {
  const listeners: Record<string, EventListener[]> = {};
  return {
    addEventListener: (type: string, fn: EventListener) => (listeners[type] ??= []).push(fn),
    removeEventListener: (type: string, fn: EventListener) => {
      const list = listeners[type] ?? [];
      const at = list.indexOf(fn);
      if (at >= 0) list.splice(at, 1);
    },
    setPointerCapture: () => {},
    releasePointerCapture: () => {},
    focus: () => {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600, right: 800, bottom: 600, x: 0, y: 0 }),
    fire: (type: string, init: PointerEventInit) => {
      const event = new PointerEvent(type, { bubbles: true, cancelable: true, button: 0, ...init });
      for (const fn of listeners[type] ?? []) fn(event);
    },
  };
}

const WAIT = 120;
let canvas: ReturnType<typeof mockCanvas>;
let seen: NormalizedPointerEvent[];
let longPress: AnyMock;
let handler: InputHandler;
let wait = WAIT;

const touch = (type: string, pointerId: number, clientX: number, clientY = 100) =>
  canvas.fire(type, { pointerId, pointerType: 'touch', isPrimary: pointerId === 1, clientX, clientY, buttons: type === 'pointerup' ? 0 : 1 });
const kinds = () => seen.map((e) => `${e.type}:${e.pointerId}`);

beforeEach(() => {
  vi.useFakeTimers();
  wait = WAIT;
  canvas = mockCanvas();
  seen = [];
  longPress = vi.fn(() => true);
  const camera = new Camera();
  camera.setViewport(800, 600);
  handler = new InputHandler(
    canvas as unknown as HTMLCanvasElement,
    camera,
    (event) => seen.push(event),
    () => false,
    () => {},
    longPress,
    { twoFingerWait: () => wait },
  );
});

afterEach(() => {
  handler.destroy();
  vi.useRealTimers();
});

describe('a second finger within the wait', () => {
  it('makes it a pinch: the tool sees nothing of either finger', () => {
    touch('pointerdown', 1, 100);
    vi.advanceTimersByTime(40);
    touch('pointerdown', 2, 200);
    touch('pointermove', 1, 90);
    touch('pointermove', 2, 230);
    vi.advanceTimersByTime(WAIT);
    touch('pointerup', 1, 90);
    // The finger left behind after the pinch isn't a drag of the selection either.
    touch('pointermove', 2, 260);
    touch('pointerup', 2, 260);
    vi.advanceTimersByTime(1000);
    expect(kinds()).toEqual([]);
    expect(longPress).not.toHaveBeenCalled();
  });

  it('counts even when the first finger has moved a little', () => {
    touch('pointerdown', 1, 100);
    touch('pointermove', 1, 102);
    touch('pointerdown', 2, 200);
    expect(kinds()).toEqual([]);
  });
});

describe('one finger', () => {
  it('lifted within the wait is a tap: press then lift, at once', () => {
    touch('pointerdown', 1, 100);
    vi.advanceTimersByTime(50);
    touch('pointerup', 1, 100);
    expect(kinds()).toEqual(['down:1', 'up:1']);
  });

  it('moved past the tap distance starts its drag without waiting', () => {
    touch('pointerdown', 1, 100);
    touch('pointermove', 1, 103);
    expect(kinds()).toEqual([]);
    touch('pointermove', 1, 120);
    expect(kinds()).toEqual(['down:1', 'move:1']);
    // The press reaches the tool where the finger first went down.
    expect(seen[0]!.screenPoint.x).toBe(100);
  });

  it('held still reaches the tool when the wait runs out', () => {
    touch('pointerdown', 1, 100);
    vi.advanceTimersByTime(WAIT - 1);
    expect(kinds()).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(kinds()).toEqual(['down:1']);
  });

  it('held longer still opens the menu, after the tool has the press', () => {
    touch('pointerdown', 1, 100);
    vi.advanceTimersByTime(600);
    expect(kinds()).toEqual(['down:1']);
    expect(longPress).toHaveBeenCalledTimes(1);
    // The menu took the press: its lift isn't a click.
    touch('pointerup', 1, 100);
    expect(kinds()).toEqual(['down:1']);
  });

  it('held past the long press (a wait set that long) opens the menu after the tool has the press', () => {
    wait = 600;
    touch('pointerdown', 1, 100);
    vi.advanceTimersByTime(500);
    expect(longPress).toHaveBeenCalledTimes(1);
    expect(kinds()).toEqual(['down:1']);
  });

  it('cancelled by the system while held never reaches the tool', () => {
    touch('pointerdown', 1, 100);
    touch('pointercancel', 1, 100);
    vi.advanceTimersByTime(1000);
    expect(kinds()).toEqual([]);
  });
});

describe('the wait', () => {
  it("isn't for a mouse or a pen: their press reaches the tool at once", () => {
    canvas.fire('pointerdown', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 100, clientY: 100, buttons: 1 });
    expect(kinds()).toEqual(['down:1']);
    canvas.fire('pointerup', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 100, clientY: 100, buttons: 0 });
    canvas.fire('pointerdown', { pointerId: 2, pointerType: 'pen', isPrimary: true, clientX: 100, clientY: 100, buttons: 1 });
    expect(kinds()).toEqual(['down:1', 'up:1', 'down:2']);
  });

  it('is off at 0: a press reaches the tool at once, as before', () => {
    wait = 0;
    touch('pointerdown', 1, 100);
    expect(kinds()).toEqual(['down:1']);
  });

  it('is read at each press, so a new setting applies to the next', () => {
    wait = 300;
    touch('pointerdown', 1, 100);
    vi.advanceTimersByTime(200);
    expect(kinds()).toEqual([]);
    vi.advanceTimersByTime(100);
    expect(kinds()).toEqual(['down:1']);
  });

  it('is gone with the handler', () => {
    touch('pointerdown', 1, 100);
    handler.destroy();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(1000);
    expect(kinds()).toEqual([]);
  });
});
