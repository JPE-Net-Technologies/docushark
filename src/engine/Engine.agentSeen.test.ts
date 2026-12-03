/**
 * The engine keeps agent-change highlights current (DSK-14): selecting a
 * shape marks its agent change seen, and the canvas stops highlighting it.
 * A destroyed engine stops tracking.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Engine } from './Engine';
import { useAgentSeenStore } from '../store/agentSeenStore';
import { useDocumentStore } from '../store/documentStore';
import { useSessionStore } from '../store/sessionStore';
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

const AT = Date.parse('2026-12-03T12:00:00Z');
const agentBox: RectangleShape = {
  id: 'box', type: 'rectangle', x: 0, y: 0, width: 100, height: 60, rotation: 0, opacity: 1,
  locked: false, visible: true, fill: '#ffffff', stroke: '#000000', strokeWidth: 1, cornerRadius: 0,
  provenance: { source: 'mcp', at: AT },
};

let engine: Engine;

/** What the engine's renderer treats as seen. */
const rendererSeen = () => (engine.renderer as unknown as { agentSeen: Record<string, number> }).agentSeen;

beforeEach(() => {
  vi.stubGlobal('requestAnimationFrame', () => 1);
  vi.stubGlobal('cancelAnimationFrame', () => {});
  localStorage.clear();
  useAgentSeenStore.setState({ seen: {} });
  useSessionStore.getState().clearSelection();
  useDocumentStore.setState({ shapes: { box: agentBox }, shapeOrder: ['box'] });
  const canvas = document.createElement('canvas');
  vi.spyOn(canvas, 'getContext').mockReturnValue(stubContext(canvas) as unknown as RenderingContext);
  engine = new Engine(canvas);
});

afterEach(() => {
  engine.destroy();
  useSessionStore.getState().clearSelection();
  useDocumentStore.setState({ shapes: {}, shapeOrder: [] });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('agent-change highlights in the engine (DSK-14)', () => {
  it("selecting an agent's shape marks its change seen, and the canvas learns it", () => {
    expect(rendererSeen()).toEqual({});
    useSessionStore.getState().select(['box']);
    expect(useAgentSeenStore.getState().seen).toEqual({ box: AT });
    expect(rendererSeen()).toEqual({ box: AT });
  });

  it('starts from what this device has already seen', () => {
    engine.destroy();
    useAgentSeenStore.setState({ seen: { box: AT } });
    const canvas = document.createElement('canvas');
    vi.spyOn(canvas, 'getContext').mockReturnValue(stubContext(canvas) as unknown as RenderingContext);
    engine = new Engine(canvas);
    expect(rendererSeen()).toEqual({ box: AT });
  });

  it('stops tracking once destroyed', () => {
    engine.destroy();
    useSessionStore.getState().select(['box']);
    expect(useAgentSeenStore.getState().seen).toEqual({});
    useAgentSeenStore.getState().markSeen('box', AT);
    expect(rendererSeen()).toEqual({});
  });
});
