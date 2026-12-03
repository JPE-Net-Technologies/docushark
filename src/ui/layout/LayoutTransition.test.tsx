/**
 * A layout switch eases its panels in (DSK-37): what the new layout brings
 * fades and slides in from its side; what stays doesn't move; the canvas never
 * fades; reduced motion makes the switch instant. Real preferences store; the
 * animations are recorded (jsdom has no Web Animations).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import { LAYOUT_SLIDE_PX, LAYOUT_TRANSITION_MS, LayoutTransition, layoutItems } from './LayoutTransition';
import { useUIPreferencesStore } from '../../store/uiPreferencesStore';

const budget = vi.hoisted(() => ({ reduceMotion: false }));
vi.mock('../../platform/adaptiveBudget', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../platform/adaptiveBudget')>();
  return { ...actual, getAdaptiveBudget: () => ({ ...actual.getAdaptiveBudget(), reduceMotion: budget.reduceMotion }) };
});

/** Where each test element sits, across a 1000px row. */
const boxes: Record<string, { left: number; width: number }> = {
  row: { left: 0, width: 1000 },
  split: { left: 0, width: 1000 },
  pages: { left: 0, width: 240 },
  canvas: { left: 240, width: 520 },
  properties: { left: 760, width: 240 },
};

let animated: Array<{ id: string; keyframes: Keyframe[]; options: KeyframeAnimationOptions }>;

/**
 * A stand-in for the editor's layout row. Relaxed shows the canvas in a split
 * pane of its own; Designer docks Properties beside the canvas; Power adds
 * Pages on the left, keeping the canvas and Properties as they were.
 */
function Row() {
  const mode = useUIPreferencesStore((s) => s.layout.defaultMode);
  if (mode === 'relaxed') {
    return (
      <main className="app-main" data-box="row">
        <div data-box="split">
          <div className="canvas-area-wrapper" data-box="canvas" />
        </div>
      </main>
    );
  }
  return (
    <main className="app-main" data-box="row">
      {mode === 'power' && (
        <div style={{ display: 'contents' }}>
          <aside data-box="pages">Pages</aside>
        </div>
      )}
      <div className="canvas-area-wrapper" data-box="canvas" />
      <aside data-box="properties">Properties</aside>
    </main>
  );
}

beforeEach(() => {
  animated = [];
  budget.reduceMotion = false;
  useUIPreferencesStore.getState().reset();
  useUIPreferencesStore.getState().setDefaultLayout('relaxed');
  Element.prototype.animate = vi.fn(function (this: Element, keyframes: Keyframe[], options: KeyframeAnimationOptions) {
    animated.push({ id: this.getAttribute('data-box') ?? '?', keyframes, options });
    return {} as Animation;
  }) as unknown as Element['animate'];
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const box = boxes[this.getAttribute('data-box') ?? ''] ?? { left: 0, width: 0 };
    return { left: box.left, width: box.width, top: 0, height: 100, right: box.left + box.width, bottom: 100, x: box.left, y: 0 } as DOMRect;
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (Element.prototype as { animate?: unknown }).animate;
});

const show = () =>
  render(
    <>
      <Row />
      <LayoutTransition />
    </>,
  );

describe('switching layouts', () => {
  it('eases in the panels the new layout brings, each from its side', () => {
    show();
    act(() => useUIPreferencesStore.getState().setDefaultLayout('power'));
    expect(animated.map((a) => a.id)).toEqual(['pages', 'properties']);
    const [pages, properties] = animated;
    expect(pages!.keyframes[0]).toEqual({ opacity: 0, transform: `translateX(${-LAYOUT_SLIDE_PX}px)` });
    expect(properties!.keyframes[0]).toEqual({ opacity: 0, transform: `translateX(${LAYOUT_SLIDE_PX}px)` });
    expect(pages!.keyframes[1]).toEqual({ opacity: 1, transform: 'none' });
    expect(pages!.options).toEqual({ duration: LAYOUT_TRANSITION_MS, easing: 'ease-out' });
  });

  it('leaves the panels that stay where they are', () => {
    useUIPreferencesStore.getState().setDefaultLayout('power');
    show();
    // To Designer, Pages goes; the canvas and Properties stay.
    act(() => useUIPreferencesStore.getState().setDefaultLayout('designer'));
    expect(animated).toEqual([]);
  });

  it('never fades the canvas, even drawn afresh in a new pane', () => {
    useUIPreferencesStore.getState().setDefaultLayout('power');
    show();
    act(() => useUIPreferencesStore.getState().setDefaultLayout('relaxed'));
    expect(animated).toEqual([]);
  });

  it('is instant with reduced motion', () => {
    budget.reduceMotion = true;
    show();
    act(() => useUIPreferencesStore.getState().setDefaultLayout('power'));
    expect(animated).toEqual([]);
  });

  it('eases in nothing when the editor opens, or when something other than the layout changes', () => {
    useUIPreferencesStore.getState().setDefaultLayout('power');
    show();
    act(() => useUIPreferencesStore.getState().setPanelWidthFor('power', 'properties', 300));
    expect(animated).toEqual([]);
  });
});

describe("the layout row's items", () => {
  it('look through display: contents wrappers', () => {
    useUIPreferencesStore.getState().setDefaultLayout('power');
    show();
    const row = document.querySelector('.app-main')!;
    expect(layoutItems(row).map((el) => el.getAttribute('data-box'))).toEqual(['pages', 'canvas', 'properties']);
  });
});
