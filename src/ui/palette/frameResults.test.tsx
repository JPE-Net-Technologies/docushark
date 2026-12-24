/**
 * Frames in the command palette (DSK-238): a frame's title finds it, and
 * choosing it brings it into view, fitted, and selects it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../../shapes/registerBuiltInShapes';
import { FRAME_RESULTS_ID } from './frameResults';
import { getResultSources } from './resultSources';
import { useDocumentStore } from '../../store/documentStore';
import { useSessionStore } from '../../store/sessionStore';
import { shapeRegistry } from '../../shapes/ShapeRegistry';
import { FRAME_TYPE } from '../../shapes/library/frameShape';
import { Vec2 } from '../../math/Vec2';
import type { Shape } from '../../shapes/Shape';

const frame = (id: string, x: number, y: number, label: string): Shape =>
  ({ ...shapeRegistry.getHandler(FRAME_TYPE).create(new Vec2(x, y), id), width: 400, height: 200, label }) as Shape;

const source = () => getResultSources().find((s) => s.id === FRAME_RESULTS_ID)!;
const labels = (query: string) => source().search(query).map((r) => r.label);

beforeEach(() => {
  useSessionStore.getState().clearSelection();
  useSessionStore.getState().setCamera({ x: 0, y: 0, zoom: 1 });
  const rectangle = { ...shapeRegistry.getHandler('rectangle').create(new Vec2(0, 0), 'r'), label: 'Ideas board' } as Shape;
  const shapes = [frame('a', 1000, 500, 'Ideas'), frame('b', -800, 0, 'Launch plan'), rectangle, frame('c', 0, 900, '')];
  useDocumentStore.setState({
    shapes: Object.fromEntries(shapes.map((s) => [s.id, s])),
    shapeOrder: shapes.map((s) => s.id),
  });
});

describe('the Frames results', () => {
  it("find the page's frames by title, and nothing that isn't a frame", () => {
    expect(labels('ide')).toEqual(['Ideas']);
    expect(labels('plan')).toEqual(['Launch plan']);
    expect(labels('frame')).toEqual(['Frame']);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    document.querySelector('.canvas-area-wrapper')?.remove();
  });

  it('bring the chosen frame into view and select it, once the canvas is on screen', () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => frames.push(cb));
    source().search('launch')[0]!.run();
    // Not on screen yet: the view waits for it.
    expect(useSessionStore.getState().camera).toMatchObject({ x: 0, y: 0 });
    while (frames.length) frames.shift()!(0);
    const { camera, selectedIds } = useSessionStore.getState();
    const bounds = shapeRegistry.getHandler(FRAME_TYPE).getBounds(useDocumentStore.getState().shapes['b']!);
    expect([camera.x, camera.y]).toEqual([bounds.center.x, bounds.center.y]);
    expect(camera.zoom).toBeGreaterThan(0);
    expect([...selectedIds]).toEqual(['b']);
  });

  it('fit at once when the canvas is already on screen', () => {
    const pane = document.createElement('div');
    pane.className = 'canvas-area-wrapper';
    pane.dataset['focusRegion'] = 'canvas';
    pane.getClientRects = () => [{}] as unknown as DOMRectList;
    document.body.appendChild(pane);
    source().search('ideas')[0]!.run();
    const bounds = shapeRegistry.getHandler(FRAME_TYPE).getBounds(useDocumentStore.getState().shapes['a']!);
    expect(useSessionStore.getState().camera).toMatchObject({ x: bounds.center.x, y: bounds.center.y });
  });
});
