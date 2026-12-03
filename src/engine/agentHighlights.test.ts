/**
 * Agent-change highlights (DSK-14): which shapes are highlighted, how strongly,
 * when an idle canvas redraws them, and what one looks like.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  AGENT_BATCH_GAP_MS,
  AGENT_FADE_STEP_MS,
  AGENT_HIGHLIGHT_COLOR,
  AGENT_HIGHLIGHT_MS,
  AGENT_TAG_COLOR,
  activeAgentHighlights,
  agentHighlightAlpha,
  agentTagged,
  drawAgentOutline,
  drawAgentTag,
  nextAgentHighlightRedraw,
  type AgentHighlight,
} from './agentHighlights';
import '../shapes/Rectangle';
import '../shapes/Connector';
import type { ConnectorShape, RectangleShape, Shape } from '../shapes/Shape';

const NOW = Date.parse('2026-12-03T12:00:00Z');

function rect(id: string, extra: Omit<Partial<RectangleShape>, 'provenance'> & { provenance?: unknown } = {}): Shape {
  return {
    id, type: 'rectangle', x: 0, y: 0, width: 100, height: 60, rotation: 0, opacity: 1,
    locked: false, visible: true, fill: '#ffffff', stroke: '#000000', strokeWidth: 1, cornerRadius: 0,
    ...extra,
  } as Shape;
}
const byAgent = (at: number) => ({ provenance: { source: 'mcp', at } });

describe('agentHighlightAlpha', () => {
  it('is full just after an agent wrote the shape and fades out over the window', () => {
    const shape = rect('a', byAgent(NOW));
    expect(agentHighlightAlpha(shape, NOW, undefined)).toBe(1);
    expect(agentHighlightAlpha(shape, NOW + AGENT_HIGHLIGHT_MS / 2, undefined)).toBeCloseTo(0.5);
    expect(agentHighlightAlpha(shape, NOW + AGENT_HIGHLIGHT_MS - 1, undefined)).toBeGreaterThan(0);
    expect(agentHighlightAlpha(shape, NOW + AGENT_HIGHLIGHT_MS, undefined)).toBe(0);
    expect(agentHighlightAlpha(shape, NOW + 2 * AGENT_HIGHLIGHT_MS, undefined)).toBe(0);
  });

  it("is nothing for a person's shape, another source, or a malformed stamp", () => {
    expect(agentHighlightAlpha(rect('a'), NOW, undefined)).toBe(0);
    expect(agentHighlightAlpha(rect('a', { provenance: { source: 'import', at: NOW } }), NOW, undefined)).toBe(0);
    expect(agentHighlightAlpha(rect('a', { provenance: { source: 'mcp', at: 'now' } }), NOW, undefined)).toBe(0);
    expect(agentHighlightAlpha(rect('a', { provenance: { source: 'mcp', at: Number.NaN } }), NOW, undefined)).toBe(0);
    expect(agentHighlightAlpha(rect('a', { provenance: 'mcp' }), NOW, undefined)).toBe(0);
  });

  it('is nothing once that write was seen, and back for a later write', () => {
    const shape = rect('a', byAgent(NOW));
    expect(agentHighlightAlpha(shape, NOW + 1000, NOW)).toBe(0);
    const rewritten = rect('a', byAgent(NOW + 5000));
    expect(agentHighlightAlpha(rewritten, NOW + 5000, NOW)).toBe(1);
  });

  it("counts a write from a clock ahead of ours as just now", () => {
    expect(agentHighlightAlpha(rect('a', byAgent(NOW + 60_000)), NOW, undefined)).toBe(1);
  });
});

describe('activeAgentHighlights', () => {
  it('lists the unseen agent changes, not hidden, selected, seen or people\'s shapes', () => {
    const shapes: Record<string, Shape> = {
      fresh: rect('fresh', byAgent(NOW)),
      older: rect('older', byAgent(NOW - AGENT_HIGHLIGHT_MS / 4)),
      hidden: rect('hidden', { ...byAgent(NOW), visible: false }),
      picked: rect('picked', byAgent(NOW)),
      seen: rect('seen', byAgent(NOW)),
      expired: rect('expired', byAgent(NOW - AGENT_HIGHLIGHT_MS)),
      mine: rect('mine'),
    };
    const active = activeAgentHighlights(shapes, new Set(['picked']), NOW, { seen: NOW });
    expect(active.map((h) => [h.shape.id, h.alpha, h.at])).toEqual([
      ['fresh', 1, NOW],
      ['older', 0.75, NOW - AGENT_HIGHLIGHT_MS / 4],
    ]);
  });
});

describe('nextAgentHighlightRedraw', () => {
  it('is the next fade step, sooner when a highlight runs out first, and null with none', () => {
    expect(nextAgentHighlightRedraw([])).toBeNull();
    const shape = rect('a');
    expect(nextAgentHighlightRedraw([{ shape, alpha: 1, at: NOW }])).toBe(AGENT_FADE_STEP_MS);
    // 1% left = 6 s before it's gone.
    expect(nextAgentHighlightRedraw([{ shape, alpha: 1, at: NOW }, { shape, alpha: 0.01, at: NOW }])).toBe(6000);
    // Never zero, which would spin.
    expect(nextAgentHighlightRedraw([{ shape, alpha: 1e-9, at: NOW }])).toBe(1);
  });
});

/** A 2D context that records what's drawn, with the state each call saw. */
function recordingContext() {
  const calls: Array<{ op: string; args: unknown[]; alpha: number; lineWidth: number; style: string }> = [];
  const state = { globalAlpha: 1, lineWidth: 1, strokeStyle: '', fillStyle: '', font: '', textAlign: '', textBaseline: '', lineCap: '', lineJoin: '' };
  const stack: Array<typeof state> = [];
  const record = (op: string, style: 'strokeStyle' | 'fillStyle') => (...args: unknown[]) => {
    calls.push({ op, args, alpha: state.globalAlpha, lineWidth: state.lineWidth, style: state[style] });
  };
  const ctx = Object.assign(state, {
    save: () => stack.push({ ...state }),
    restore: () => Object.assign(state, stack.pop()),
    setLineDash: vi.fn(),
    beginPath: vi.fn(),
    moveTo: record('moveTo', 'strokeStyle'),
    lineTo: record('lineTo', 'strokeStyle'),
    stroke: record('stroke', 'strokeStyle'),
    fillRect: record('fillRect', 'fillStyle'),
    strokeRect: record('strokeRect', 'strokeStyle'),
    fillText: record('fillText', 'fillStyle'),
    measureText: () => ({ width: 30 }),
  });
  return { ctx: ctx as unknown as CanvasRenderingContext2D, calls, stack, state };
}

describe('agentTagged', () => {
  const at = (shape: Shape, when: number): AgentHighlight => ({ shape, alpha: 1, at: when });

  it("tags a batch of changes once, on the shape nearest its top-left", () => {
    const batch = [
      at(rect('middle', { x: 300, y: 200 }), NOW),
      at(rect('top-left', { x: 100, y: 100 }), NOW + 3),
      at(rect('bottom', { x: 100, y: 400 }), NOW + 5),
    ];
    expect(agentTagged(batch).map((h) => h.shape.id)).toEqual(['top-left']);
  });

  it('tags changes made apart separately, and a chain of close ones as one batch', () => {
    const highlights = [
      at(rect('first', { x: 0, y: 0 }), NOW),
      at(rect('chained', { x: 500, y: 0 }), NOW + AGENT_BATCH_GAP_MS),
      at(rect('still-chained', { x: 900, y: 0 }), NOW + 2 * AGENT_BATCH_GAP_MS),
      at(rect('later', { x: 900, y: 900 }), NOW + 3 * AGENT_BATCH_GAP_MS + 1),
    ];
    expect(agentTagged(highlights).map((h) => h.shape.id)).toEqual(['first', 'later']);
  });

  it("doesn't tag a connector, or a shape this build can't measure", () => {
    const connector = { ...rect('c'), type: 'connector' } as unknown as Shape;
    const unknown = { ...rect('u'), type: 'from-the-future' } as unknown as Shape;
    expect(agentTagged([at(connector, NOW), at(unknown, NOW + 1)])).toEqual([]);
    expect(agentTagged([at(unknown, NOW), at(rect('r', { x: 500, y: 500 }), NOW + 1)]).map((h) => h.shape.id)).toEqual(['r']);
  });
});

describe('drawAgentOutline', () => {
  it('outlines the shape a little outside its bounds, at the given strength', () => {
    const { ctx, calls, stack, state } = recordingContext();
    drawAgentOutline(ctx, rect('a'), 0.5, 1);
    // The rectangle's bounds, its stroke included, are -50.5..50.5 × -30.5..30.5; 6px outside them.
    const outline = calls.find((c) => c.op === 'strokeRect')!;
    expect(outline.args).toEqual([-56.5, -36.5, 113, 73]);
    expect(outline).toMatchObject({ alpha: 0.5, lineWidth: 2, style: AGENT_HIGHLIGHT_COLOR });
    expect(calls.some((c) => c.op === 'fillText')).toBe(false);
    // The context is left as it was found.
    expect(stack).toHaveLength(0);
    expect(state.globalAlpha).toBe(1);
  });

  it('keeps its gap and line the same on screen at any zoom', () => {
    const { ctx, calls } = recordingContext();
    drawAgentOutline(ctx, rect('a'), 1, 2);
    expect(calls.find((c) => c.op === 'strokeRect')!.args).toEqual([-53.5, -33.5, 107, 67]);
    expect(calls.find((c) => c.op === 'strokeRect')!.lineWidth).toBe(1);
  });

  it("runs a wide, soft stroke along a connector's line", () => {
    const { ctx, calls, stack } = recordingContext();
    const connector = {
      id: 'c', type: 'connector', x: 0, y: 0, x2: 200, y2: 0, rotation: 0, opacity: 1,
      locked: false, visible: true, fill: null, stroke: '#000000', strokeWidth: 2,
      startShapeId: null, startAnchor: 'center', endShapeId: null, endAnchor: 'center',
      startArrow: false, endArrow: false,
    } as unknown as ConnectorShape;
    drawAgentOutline(ctx, connector, 1, 1);
    expect(calls.filter((c) => c.op === 'moveTo' || c.op === 'lineTo').map((c) => c.args)).toEqual([[0, 0], [200, 0]]);
    const stroke = calls.find((c) => c.op === 'stroke')!;
    expect(stroke).toMatchObject({ lineWidth: 8, style: AGENT_HIGHLIGHT_COLOR });
    expect(stroke.alpha).toBeCloseTo(0.35);
    expect(stack).toHaveLength(0);
  });

  it('draws nothing for a shape type this build does not know', () => {
    const { ctx, calls } = recordingContext();
    drawAgentOutline(ctx, { ...rect('a'), type: 'from-the-future' } as unknown as Shape, 1, 1);
    expect(calls).toEqual([]);
  });
});

describe('drawAgentTag', () => {
  it('puts "Agent" above the outline\'s top-left corner, white on a darker violet', () => {
    const { ctx, calls, stack, state } = recordingContext();
    drawAgentTag(ctx, rect('a'), 0.5, 1);
    const tag = calls.find((c) => c.op === 'fillText')!;
    expect(tag.args[0]).toBe('Agent');
    expect(tag).toMatchObject({ style: '#ffffff', alpha: 0.5 });
    // Above the outline's top-left corner (-56.5, -36.5).
    expect(tag.args[1]).toBeGreaterThan(-56.5);
    expect(tag.args[2]).toBeLessThan(-36.5);
    const back = calls.find((c) => c.op === 'fillRect')!;
    expect(back.style).toBe(AGENT_TAG_COLOR);
    expect((back.args[1] as number) + (back.args[3] as number)).toBeCloseTo(-36.5);
    expect(stack).toHaveLength(0);
    expect(state.globalAlpha).toBe(1);
  });

  it('keeps its text 10px on screen at any zoom', () => {
    const { ctx, state } = recordingContext();
    let font = '';
    const fillText = ctx.fillText.bind(ctx);
    ctx.fillText = (...args: Parameters<CanvasRenderingContext2D['fillText']>) => {
      font = state.font;
      fillText(...args);
    };
    drawAgentTag(ctx, rect('a'), 1, 2);
    expect(font).toBe('600 5px sans-serif');
  });
});
