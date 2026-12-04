/**
 * Auto layout and frames (DSK-302). A frame and everything inside it move as
 * one block, and a layout never moves a shape into or out of a frame (the
 * founder's decision, 2026-12-04). Inside means entirely inside (DSK-238).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import '../shapes/registerBuiltInShapes';
import { useDocumentStore } from './documentStore';
import { shapeRegistry } from '../shapes/ShapeRegistry';
import { FRAME_TYPE, frameBody } from '../shapes/library/frameShape';
import { Vec2 } from '../math/Vec2';
import { DEFAULT_CONNECTOR, DEFAULT_LINE, DEFAULT_RECTANGLE, type Shape } from '../shapes/Shape';

const box = (id: string, x: number, y: number, extra: Record<string, unknown> = {}): Shape =>
  ({ ...DEFAULT_RECTANGLE, id, type: 'rectangle', x, y, width: 60, height: 40, ...extra }) as Shape;

const link = (id: string, from: string, to: string): Shape =>
  ({ ...DEFAULT_CONNECTOR, id, type: 'connector', x: 0, y: 0, x2: 0, y2: 0, startShapeId: from, endShapeId: to }) as Shape;

const frame = (id: string, x: number, y: number, width: number, height: number): Shape =>
  ({ ...shapeRegistry.getHandler(FRAME_TYPE).create(new Vec2(x, y), id), width, height, label: id }) as Shape;

const store = () => useDocumentStore.getState();
const at = (id: string) => {
  const s = store().shapes[id]!;
  return { x: s.x, y: s.y };
};

function load(...shapes: Shape[]) {
  store().clear();
  for (const s of shapes) store().addShape(s);
}

/** True when `id` lies entirely inside frame `frameId`'s area. */
function within(frameId: string, id: string): boolean {
  const f = store().shapes[frameId]! as Shape & { width: number; height: number };
  const s = store().shapes[id]!;
  return frameBody(f).containsBox(shapeRegistry.getHandler(s.type).getBounds(s));
}

beforeEach(() => store().clear());

describe('a frame being laid out', () => {
  // A 400 × 300 frame at the origin holding a chain a → b → c; two loose
  // shapes, one linked to b from outside.
  function scene() {
    load(
      frame('F', 0, 0, 400, 300),
      box('a', -120, -80),
      box('b', 0, 0),
      box('c', 120, 80),
      link('ab', 'a', 'b'),
      link('bc', 'b', 'c'),
      box('x', 700, 500),
      box('y', -600, 400),
      link('bx', 'b', 'x'),
    );
  }

  it('moves with everything in it, as one block', () => {
    scene();
    const before = Object.fromEntries(['F', 'a', 'b', 'c'].map((id) => [id, at(id)]));
    store().autoLayoutShapes(['F', 'a', 'b', 'c', 'x', 'y']);
    const dx = at('F').x - before['F']!.x;
    const dy = at('F').y - before['F']!.y;
    expect(Math.hypot(dx, dy)).toBeGreaterThan(1);
    for (const id of ['a', 'b', 'c']) {
      expect(at(id).x).toBeCloseTo(before[id]!.x + dx, 6);
      expect(at(id).y).toBeCloseTo(before[id]!.y + dy, 6);
      expect(within('F', id)).toBe(true);
    }
  });

  it('carries what it holds when only the frame is selected', () => {
    scene();
    const before = Object.fromEntries(['F', 'a', 'b', 'c'].map((id) => [id, at(id)]));
    store().autoLayoutShapes(['F', 'x', 'y']);
    const dx = at('F').x - before['F']!.x;
    const dy = at('F').y - before['F']!.y;
    expect(Math.hypot(dx, dy)).toBeGreaterThan(1);
    for (const id of ['a', 'b', 'c']) {
      expect(at(id).x).toBeCloseTo(before[id]!.x + dx, 6);
      expect(at(id).y).toBeCloseTo(before[id]!.y + dy, 6);
    }
  });

  it("counts a link to what it holds as the frame's own", () => {
    scene();
    store().autoLayoutShapes(['F', 'x', 'y']);
    // x hangs off the frame (via b), so the layered layout puts it in the next
    // layer, below the frame; y, linked to nothing, isn't.
    const frameBox = shapeRegistry.getHandler(FRAME_TYPE).getBounds(store().shapes['F']!);
    const xBox = shapeRegistry.getHandler('rectangle').getBounds(store().shapes['x']!);
    expect(xBox.minY).toBeGreaterThanOrEqual(frameBox.maxY);
  });

  it('carries a frame inside it, a group, a line, and leaves a locked shape', () => {
    load(
      frame('F', 0, 0, 600, 400),
      frame('G', -150, 0, 200, 200),
      box('g1', -150, 0),
      box('h1', 120, -100),
      box('h2', 200, -100),
      { ...DEFAULT_LINE, id: 'ln', type: 'line', x: 100, y: 100, x2: 200, y2: 140 } as Shape,
      box('lock', 150, 120, { locked: true }),
      box('z', 900, 0),
    );
    store().groupShapes(['h1', 'h2'], 'grp');
    const before = Object.fromEntries(['F', 'G', 'g1', 'h1', 'h2', 'lock'].map((id) => [id, at(id)]));
    const line = { ...(store().shapes['ln'] as Shape & { x2: number; y2: number }) };
    store().autoLayoutShapes(['F', 'z']);
    const dx = at('F').x - before['F']!.x;
    const dy = at('F').y - before['F']!.y;
    expect(Math.hypot(dx, dy)).toBeGreaterThan(1);
    for (const id of ['G', 'g1', 'h1', 'h2']) {
      expect(at(id).x).toBeCloseTo(before[id]!.x + dx, 6);
      expect(at(id).y).toBeCloseTo(before[id]!.y + dy, 6);
    }
    const moved = store().shapes['ln'] as Shape & { x2: number; y2: number };
    expect([moved.x, moved.y, moved.x2, moved.y2]).toEqual([line.x + dx, line.y + dy, line.x2 + dx, line.y2 + dy]);
    // A locked shape stays put, as it does when the frame is dragged.
    expect(at('lock')).toEqual(before['lock']);
  });

  it('packs blocks with nothing between them as a grid, however linked inside', () => {
    // F's links are all inside it, so between F, y and z there are none: a
    // grid (two to a row), as for any shapes with nothing linking them.
    load(
      frame('F', 0, 0, 400, 300),
      box('a', -100, 0),
      box('b', 100, 0),
      link('ab', 'a', 'b'),
      box('y', 900, 0),
      box('z', 1800, 0),
    );
    store().autoLayoutShapes(['F', 'y', 'z']);
    const rows = new Set(['F', 'y', 'z'].map((id) => Math.round(at(id).y)));
    expect(rows.size).toBe(2);
  });
});

describe('a locked frame', () => {
  it('stays put, with what it holds', () => {
    load(
      frame('F', 0, 0, 400, 300),
      box('a', -100, 0),
      box('b', 100, 0),
      link('ab', 'a', 'b'),
      box('x', 700, 0),
      box('y', 900, 300),
      link('xy', 'x', 'y'),
      link('bx', 'b', 'x'),
    );
    store().updateShape('F', { locked: true });
    const before = ['F', 'a', 'b'].map(at);
    store().autoLayoutShapes(['F', 'x', 'y']);
    expect(['F', 'a', 'b'].map(at)).toEqual(before);
  });
});

describe('a link to a shape in a group inside a frame', () => {
  it("counts as the frame's own", () => {
    load(
      frame('F', 0, 0, 400, 300),
      box('g1', -60, 0),
      box('g2', 60, 0),
      box('x', 900, 900),
      box('y', -900, 900),
      link('g2x', 'g2', 'x'),
    );
    store().groupShapes(['g1', 'g2'], 'grp');
    store().autoLayoutShapes(['F', 'x', 'y']);
    // x hangs off the frame (through g2, a group's child), so it's laid out below it.
    const frameBox = shapeRegistry.getHandler(FRAME_TYPE).getBounds(store().shapes['F']!);
    const xBox = shapeRegistry.getHandler('rectangle').getBounds(store().shapes['x']!);
    expect(xBox.minY).toBeGreaterThanOrEqual(frameBox.maxY);
    expect(within('F', 'g1')).toBe(true);
    expect(within('F', 'g2')).toBe(true);
  });
});

describe("shapes inside a frame that isn't being laid out", () => {
  it('are laid out inside it', () => {
    // A tall frame; the chain sits near its top, so laid out in place
    // (centred where it was) the column would rise out of the frame.
    load(
      frame('F', 0, 0, 300, 600),
      box('a', -80, -250),
      box('b', 0, -250),
      box('c', 80, -250),
      link('ab', 'a', 'b'),
      link('bc', 'b', 'c'),
    );
    store().autoLayoutShapes(['a', 'b', 'c']);
    for (const id of ['a', 'b', 'c']) expect(within('F', id)).toBe(true);
    // Still a top-to-bottom chain.
    expect(at('a').y).toBeLessThan(at('b').y);
    expect(at('b').y).toBeLessThan(at('c').y);
  });

  it('are laid out inside the innermost frame holding them', () => {
    // G inside F, neither selected; the chain sits near G's top.
    load(
      frame('F', 0, 0, 900, 900),
      frame('G', 100, 0, 300, 600),
      box('a', 20, -250),
      box('b', 100, -250),
      box('c', 180, -250),
      link('ab', 'a', 'b'),
      link('bc', 'b', 'c'),
    );
    const frames = ['F', 'G'].map(at);
    store().autoLayoutShapes(['a', 'b', 'c']);
    expect(['F', 'G'].map(at)).toEqual(frames);
    for (const id of ['a', 'b', 'c']) expect(within('G', id)).toBe(true);
    expect(at('a').y).toBeLessThan(at('b').y);
    expect(at('b').y).toBeLessThan(at('c').y);
  });

  it("stay where they are when the layout can't fit inside it", () => {
    load(
      frame('F', 0, 0, 400, 120),
      box('a', -100, 0),
      box('b', 0, 0),
      box('c', 100, 0),
      link('ab', 'a', 'b'),
      link('bc', 'b', 'c'),
    );
    const before = ['a', 'b', 'c'].map(at);
    store().autoLayoutShapes(['a', 'b', 'c']);
    expect(['a', 'b', 'c'].map(at)).toEqual(before);
  });

  it('bring their frame along when arranged with shapes outside it', () => {
    // a and b can't leave F, so arranging them with p and q moves F, as a block.
    load(
      frame('F', 0, 0, 400, 400),
      box('a', -100, -100),
      box('b', 100, 100),
      link('ab', 'a', 'b'),
      box('p', 700, 0),
      box('q', 900, 0),
      link('pq', 'p', 'q'),
      link('bp', 'b', 'p'),
    );
    const before = Object.fromEntries(['F', 'a', 'b'].map((id) => [id, at(id)]));
    store().autoLayoutShapes(['a', 'b', 'p', 'q']);
    const dx = at('F').x - before['F']!.x;
    const dy = at('F').y - before['F']!.y;
    for (const id of ['a', 'b']) {
      expect(at(id).x).toBeCloseTo(before[id]!.x + dx, 6);
      expect(at(id).y).toBeCloseTo(before[id]!.y + dy, 6);
      expect(within('F', id)).toBe(true);
    }
    expect(within('F', 'p')).toBe(false);
    expect(within('F', 'q')).toBe(false);
  });

  it('are tidied inside it when a frame is selected with only what it holds', () => {
    // A marquee around a frame selects it and its shapes: arrange the shapes, in place.
    load(
      frame('F', 0, 0, 500, 500),
      box('a', 150, 150),
      box('b', -150, -150),
      box('c', 150, -150),
      link('ab', 'a', 'b'),
      link('bc', 'b', 'c'),
    );
    const frameAt = at('F');
    store().autoLayoutShapes(['F', 'a', 'b', 'c', 'ab', 'bc']);
    expect(at('F')).toEqual(frameAt);
    for (const id of ['a', 'b', 'c']) expect(within('F', id)).toBe(true);
    expect(at('a').y).toBeLessThan(at('b').y);
    expect(at('b').y).toBeLessThan(at('c').y);
  });
});

describe('loose shapes', () => {
  it('never land inside a frame', () => {
    // p and q either side of a frame: laid out in place, top to bottom, the
    // pair would stack in the middle, inside it.
    load(frame('G', 0, 0, 300, 300), box('p', -400, 0), box('q', 400, 0), link('pq', 'p', 'q'));
    store().autoLayoutShapes(['p', 'q']);
    expect(within('G', 'p')).toBe(false);
    expect(within('G', 'q')).toBe(false);
    expect(at('p').y).toBeLessThan(at('q').y);
  });
});

describe('radial layout', () => {
  it('makes a frame the hub when the hub is inside it, and carries what it holds', () => {
    load(
      frame('F', 0, 0, 400, 300),
      box('a', -120, -80),
      box('b', 0, 0),
      link('ab', 'a', 'b'),
      box('x', 700, 0),
      box('y', -700, 0),
      link('bx', 'b', 'x'),
      link('by', 'b', 'y'),
    );
    const before = Object.fromEntries(['F', 'a', 'b'].map((id) => [id, at(id)]));
    // b selected alone: the radial layout arranges its whole connected group around it.
    store().radialLayoutShapes(['b', 'a', 'x', 'y', 'ab', 'bx', 'by'], { root: 'b' });
    // The hub stays where it is: b's frame, and so everything in it.
    for (const id of ['F', 'a', 'b']) expect(at(id)).toEqual(before[id]);
    expect(within('F', 'x')).toBe(false);
    expect(within('F', 'y')).toBe(false);
  });

  it("keeps the hub's frame at the centre though another shape has more links", () => {
    // y has three links and F (through b) one: the hub is still b, so its frame.
    load(
      frame('F', 0, 0, 400, 300),
      box('a', -120, -80),
      box('b', 0, 0),
      link('ab', 'a', 'b'),
      box('y', 900, 0),
      box('p', 1200, 300),
      box('q', 1200, -300),
      link('by', 'b', 'y'),
      link('yp', 'y', 'p'),
      link('yq', 'y', 'q'),
    );
    const before = ['F', 'a', 'b'].map(at);
    store().radialLayoutShapes(['b', 'a', 'y', 'p', 'q', 'ab', 'by', 'yp', 'yq'], { root: 'b' });
    expect(['F', 'a', 'b'].map(at)).toEqual(before);
  });
});
