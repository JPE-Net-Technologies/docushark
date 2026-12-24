/**
 * Bringing a diagram into view from the writing: the canvas shows it, selected,
 * and has the keyboard. Left in the writing, the next key would replace the
 * picture this came from.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import '../../shapes/Rectangle';
import { registerCanvasFocus } from '../layout/focusRegions';
import { useDocumentStore } from '../../store/documentStore';
import { usePageStore } from '../../store/pageStore';
import { useSessionStore } from '../../store/sessionStore';
import type { Shape } from '../../shapes/Shape';
import { showGroup, showShape } from './showShape';

const rect = (id: string) =>
  ({ id, type: 'rectangle', x: 0, y: 0, width: 10, height: 10, rotation: 0, opacity: 1, locked: false, visible: true }) as unknown as Shape;
const canvas = vi.fn();
let release: () => void;
let region: HTMLElement;
/** jsdom has no layout: say whether the canvas is on screen. */
const onScreen = (shown: boolean) => (region.getClientRects = () => (shown ? [{}] : []) as unknown as DOMRectList);
const frame = () => vi.advanceTimersToNextFrame();

beforeEach(() => {
  vi.useFakeTimers();
  canvas.mockClear();
  release = registerCanvasFocus(canvas);
  region = document.body.appendChild(document.createElement('div'));
  region.dataset['focusRegion'] = 'canvas';
  usePageStore.setState({ pages: {}, pageOrder: [], activePageId: null });
  usePageStore.getState().setActivePage(usePageStore.getState().createPage('Canvas'));
  useDocumentStore.setState({ shapes: { a: rect('a') }, shapeOrder: ['a'] });
  useSessionStore.getState().clearSelection();
});

afterEach(() => {
  release();
  region.remove();
  vi.useRealTimers();
});

it('selects it and gives the canvas the keyboard, beside the writing', () => {
  onScreen(true);
  showShape('a');
  expect(useSessionStore.getState().getSelectedIds()).toEqual(['a']);
  expect(canvas).toHaveBeenCalledTimes(1);
});

it('waits for the canvas to come on screen, when the writing had it all', () => {
  onScreen(false);
  showShape('a');
  expect(canvas).not.toHaveBeenCalled();
  frame();
  expect(canvas).not.toHaveBeenCalled();
  frame();
  expect(canvas).toHaveBeenCalledTimes(1);
});

it('does the same for a diagram on a canvas page that isn’t open', () => {
  onScreen(true);
  const first = usePageStore.getState().activePageId!;
  usePageStore.getState().setActivePage(usePageStore.getState().createPage('Canvas p.2'));
  expect(useDocumentStore.getState().shapes['a']).toBeUndefined();
  showGroup(first, 'a');
  expect(useSessionStore.getState().getSelectedIds()).toEqual(['a']);
  expect(canvas).toHaveBeenCalledTimes(1);
});
