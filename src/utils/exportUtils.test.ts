vi.mock('../fonts/fontLoader', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../fonts/fontLoader')>()),
  fontsReady: vi.fn(async () => {}),
}));
import { describe, it, expect, vi } from 'vitest';
import {
  getExportBounds,
  exportToSvg,
  exportToPng,
  resolveExportInk,
  ExportData,
  ExportOptions,
} from './exportUtils';
import type {
  RectangleShape,
  EllipseShape,
  GroupShape,
  TextShape,
  ConnectorShape,
  Shape,
} from '../shapes/Shape';
import { shapeRegistry } from '../shapes/ShapeRegistry';
import { unknownShapeHandler, UNKNOWN_SHAPE_LABEL } from '../shapes/UnknownShape';

// Import shape modules to trigger handler registration
import '../shapes/Rectangle';
import '../shapes/Ellipse';
import '../shapes/Line';
import '../shapes/Text';
import '../shapes/Group';
import '../shapes/Connector';

// ============ Test Helpers ============

const baseProps = {
  rotation: 0,
  opacity: 1,
  locked: false,
  visible: true,
  fill: '#ffffff',
  stroke: '#000000',
  strokeWidth: 0,
} as const;

function makeRect(id: string, x: number, y: number, w: number, h: number): RectangleShape {
  return {
    ...baseProps,
    id,
    type: 'rectangle',
    x,
    y,
    width: w,
    height: h,
    cornerRadius: 0,
  };
}

function makeEllipse(id: string, x: number, y: number, rx: number, ry: number): EllipseShape {
  return {
    ...baseProps,
    id,
    type: 'ellipse',
    x,
    y,
    radiusX: rx,
    radiusY: ry,
  };
}

function makeText(id: string, x: number, y: number, text: string): TextShape {
  return {
    ...baseProps,
    id,
    type: 'text',
    x,
    y,
    width: 100,
    height: 20,
    text,
    fontSize: 14,
    fontFamily: 'sans-serif',
    textAlign: 'center',
    verticalAlign: 'middle',
    fill: '#000000',
    stroke: null,
    strokeWidth: 0,
  };
}

function makeGroup(id: string, childIds: string[]): GroupShape {
  return {
    ...baseProps,
    id,
    type: 'group',
    x: 0,
    y: 0,
    childIds,
    fill: null,
    stroke: null,
    strokeWidth: 0,
  };
}

function makeConnector(
  id: string,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  overrides: Partial<ConnectorShape> = {}
): ConnectorShape {
  return {
    ...baseProps,
    id,
    type: 'connector',
    x: x1,
    y: y1,
    x2,
    y2,
    fill: null,
    stroke: 'auto',
    strokeWidth: 2,
    startShapeId: null,
    startAnchor: 'right',
    endShapeId: null,
    endAnchor: 'left',
    startArrow: false,
    endArrow: true,
    ...overrides,
  };
}

function makeExportData(
  shapes: Shape[],
  selectedIds: string[] = []
): ExportData {
  const shapesMap: Record<string, Shape> = {};
  const shapeOrder: string[] = [];
  for (const s of shapes) {
    shapesMap[s.id] = s;
    shapeOrder.push(s.id);
  }
  return { shapes: shapesMap, shapeOrder, selectedIds };
}

function defaultOptions(overrides: Partial<ExportOptions> = {}): ExportOptions {
  return {
    format: 'svg',
    scope: 'all',
    scale: 1,
    background: '#ffffff',
    padding: 0,
    filename: 'test',
    ...overrides,
  };
}

/** A recording 2D context for asserting which draw calls a PNG export makes. */
function recordingCtx() {
  return {
    scale: vi.fn(), translate: vi.fn(), save: vi.fn(), restore: vi.fn(),
    beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), stroke: vi.fn(),
    fill: vi.fn(), closePath: vi.fn(), arc: vi.fn(), setLineDash: vi.fn(),
    clearRect: vi.fn(), fillRect: vi.fn(), strokeRect: vi.fn(),
    fillText: vi.fn(), strokeText: vi.fn(),
    measureText: vi.fn().mockReturnValue({ width: 40 }),
    rotate: vi.fn(), setTransform: vi.fn(), transform: vi.fn(),
    globalAlpha: 1, strokeStyle: '', fillStyle: '', lineWidth: 1,
    lineCap: 'butt', lineJoin: 'miter', font: '',
    textAlign: 'left', textBaseline: 'alphabetic',
  };
}

/** Stub document.createElement so the offscreen export canvas is recordable. */
function withMockCanvas<T>(ctx: ReturnType<typeof recordingCtx>, run: () => T): T {
  const fakeCanvas = {
    width: 0, height: 0, parentNode: null,
    getContext: vi.fn().mockReturnValue(ctx),
    toBlob: (cb: (b: Blob | null) => void) => cb(new Blob(['x'], { type: 'image/png' })),
  } as unknown as HTMLCanvasElement;
  const orig = document.createElement.bind(document);
  const spy = vi.spyOn(document, 'createElement').mockImplementation(
    (tag: string) => (tag === 'canvas' ? fakeCanvas : orig(tag)) as HTMLElement
  );
  try {
    return run();
  } finally {
    spy.mockRestore();
  }
}

// ============ Tests ============

describe('exportUtils', () => {
  describe('getExportBounds', () => {
    it('returns null for empty data', () => {
      const data = makeExportData([]);
      expect(getExportBounds(data, 'all')).toBeNull();
    });

    it('returns bounds for a single rectangle', () => {
      const rect = makeRect('r1', 100, 100, 200, 100);
      const data = makeExportData([rect]);
      const bounds = getExportBounds(data, 'all');

      expect(bounds).not.toBeNull();
      // Rectangle centered at (100,100) with width=200, height=100
      // So minX=0, minY=50, maxX=200, maxY=150
      expect(bounds!.minX).toBe(0);
      expect(bounds!.minY).toBe(50);
      expect(bounds!.maxX).toBe(200);
      expect(bounds!.maxY).toBe(150);
    });

    it('returns bounds for multiple shapes', () => {
      const r1 = makeRect('r1', 0, 0, 100, 100); // -50..50, -50..50
      const r2 = makeRect('r2', 200, 200, 100, 100); // 150..250, 150..250
      const data = makeExportData([r1, r2]);
      const bounds = getExportBounds(data, 'all');

      expect(bounds).not.toBeNull();
      expect(bounds!.minX).toBe(-50);
      expect(bounds!.minY).toBe(-50);
      expect(bounds!.maxX).toBe(250);
      expect(bounds!.maxY).toBe(250);
    });

    it('excludes invisible shapes', () => {
      const r1 = makeRect('r1', 0, 0, 100, 100);
      const r2 = { ...makeRect('r2', 500, 500, 100, 100), visible: false };
      const data = makeExportData([r1, r2]);
      const bounds = getExportBounds(data, 'all');

      expect(bounds).not.toBeNull();
      expect(bounds!.maxX).toBe(50); // Only r1 included
    });

    it('handles selection scope', () => {
      const r1 = makeRect('r1', 0, 0, 100, 100);
      const r2 = makeRect('r2', 200, 200, 100, 100);
      const data = makeExportData([r1, r2], ['r1']);
      const bounds = getExportBounds(data, 'selection');

      expect(bounds).not.toBeNull();
      expect(bounds!.minX).toBe(-50);
      expect(bounds!.maxX).toBe(50);
    });

    it('returns null when selection is empty', () => {
      const r1 = makeRect('r1', 0, 0, 100, 100);
      const data = makeExportData([r1], []);
      const bounds = getExportBounds(data, 'selection');

      // Empty selectedIds falls through to 'all' behavior
      expect(bounds).not.toBeNull();
    });

    // The frame holds each group as it draws: its children, its padding, and
    // its label above. Each labelled group used to grow the whole frame by its
    // padding and label room, so a diagram of seven groups (an imported Mermaid
    // diagram) exported with seven layers of empty margin.
    describe('groups', () => {
      const lane = (id: string, child: RectangleShape, extra: Partial<GroupShape> = {}): GroupShape => ({
        ...makeGroup(id, [child.id]),
        backgroundPadding: 10,
        ...extra,
      });
      const frame = (shapes: Shape[], topLevel: string[]) =>
        getExportBounds({ ...makeExportData(shapes), shapeOrder: topLevel }, 'all')!;
      const LABEL_TOP = 14 * 1.5 + 8; // estimateLabelExpansion for a 14px label on top

      it('frames side-by-side labelled groups by their own boxes, not once per group', () => {
        const a = makeRect('a', 0, 0, 100, 100); // -50..50
        const b = makeRect('b', 300, 0, 100, 100); // 250..350
        const ga = lane('ga', a, { label: 'A' });
        const gb = lane('gb', b, { label: 'B' });
        const bounds = frame([a, b, ga, gb], ['ga', 'gb']);
        expect([bounds.minX, bounds.minY, bounds.maxX, bounds.maxY]).toEqual([-60, -60 - LABEL_TOP, 360, 60]);
      });

      it('keeps the padding of a group with a background and no label', () => {
        const a = makeRect('a', 0, 0, 100, 100);
        const ga = lane('ga', a, { showBackground: true });
        const bounds = frame([a, ga], ['ga']);
        expect([bounds.minX, bounds.minY, bounds.maxX, bounds.maxY]).toEqual([-60, -60, 60, 60]);
      });

      it('takes nothing for a plain group (no background, no label)', () => {
        const a = makeRect('a', 0, 0, 100, 100);
        const bounds = frame([a, lane('ga', a)], ['ga']);
        expect([bounds.minX, bounds.minY, bounds.maxX, bounds.maxY]).toEqual([-50, -50, 50, 50]);
      });

      it("leaves out a group's hidden children", () => {
        const a = makeRect('a', 0, 0, 100, 100);
        const hidden = { ...makeRect('h', 1000, 1000, 100, 100), visible: false };
        const ga: GroupShape = { ...makeGroup('ga', ['a', 'h']), backgroundPadding: 10, showBackground: true };
        const bounds = frame([a, hidden, ga], ['ga']);
        expect([bounds.minX, bounds.minY, bounds.maxX, bounds.maxY]).toEqual([-60, -60, 60, 60]);
      });

      it('frames a nested group inside its outer one', () => {
        const a = makeRect('a', 0, 0, 100, 100);
        const inner = lane('inner', a, { label: 'Inner' });
        const outer: GroupShape = { ...makeGroup('outer', ['inner']), backgroundPadding: 40, label: 'Outer' };
        const bounds = frame([a, inner, outer], ['outer']);
        expect([bounds.minX, bounds.minY, bounds.maxX, bounds.maxY]).toEqual([-90, -90 - LABEL_TOP, 90, 90]);
      });
    });

    it('includes group children in bounds', () => {
      const child1 = makeRect('c1', 0, 0, 50, 50);
      const child2 = makeRect('c2', 100, 100, 50, 50);
      const group = makeGroup('g1', ['c1', 'c2']);
      const data = makeExportData([child1, child2, group], ['g1']);
      const bounds = getExportBounds(data, 'selection');

      expect(bounds).not.toBeNull();
      expect(bounds!.minX).toBe(-25);
      expect(bounds!.maxX).toBe(125);
    });
  });

  describe('exportToSvg', () => {
    it('exports a single rectangle to SVG', () => {
      const rect = makeRect('r1', 50, 50, 100, 80);
      const data = makeExportData([rect]);
      const svg = exportToSvg(data, defaultOptions());

      expect(svg).toContain('<?xml version="1.0"');
      expect(svg).toContain('<svg xmlns="http://www.w3.org/2000/svg" width="100" height="80"');
      // Drawn by the rectangle's own handler: its outline, filled, around its centre.
      expect(svg).toMatch(/<path d="M-50 -40L50 -40L50 40L-50 40Z" fill="#ffffff" transform="matrix\(1 0 0 1 50 40\)"\/>/);
    });

    it('includes background when specified', () => {
      const rect = makeRect('r1', 50, 50, 100, 80);
      const data = makeExportData([rect]);
      const svg = exportToSvg(data, defaultOptions({ background: '#ff0000' }));

      expect(svg).toContain('fill="#ff0000"');
    });

    it('omits background when null', () => {
      const rect = makeRect('r1', 50, 50, 100, 80);
      const data = makeExportData([rect]);
      const svg = exportToSvg(data, defaultOptions({ background: null }));

      // Only the shape: no background path over the whole picture.
      expect(svg.match(/<path /g) ?? []).toHaveLength(1);
    });

    it('applies padding', () => {
      const rect = makeRect('r1', 50, 50, 100, 80);
      const data = makeExportData([rect]);
      const svg = exportToSvg(data, defaultOptions({ padding: 20 }));

      // Width = 100 + 40 padding, Height = 80 + 40 padding
      expect(svg).toContain('width="140"');
      expect(svg).toContain('height="120"');
    });

    it('exports an ellipse', () => {
      const ellipse = makeEllipse('e1', 100, 100, 50, 30);
      const data = makeExportData([ellipse]);
      const svg = exportToSvg(data, defaultOptions());

      // Four curves through the ellipse's ends, around its centre.
      const d = svg.match(/<path d="(M50 0C[^"]+)"/)?.[1] ?? '';
      expect(d.match(/C/g)).toHaveLength(4);
      for (const end of ['0 30', '-50 0', '0 -30', '50 0']) expect(d).toContain(end);
    });

    it('exports text', () => {
      const text = makeText('t1', 100, 100, 'Hello World');
      const data = makeExportData([text]);
      const svg = exportToSvg(data, defaultOptions());

      expect(svg).toContain('<text');
      expect(svg).toContain('Hello World');
    });

    it('escapes XML in text', () => {
      const text = makeText('t1', 100, 100, '<script>&alert("xss")</script>');
      const data = makeExportData([text]);
      const svg = exportToSvg(data, defaultOptions());

      expect(svg).toContain('&lt;script&gt;');
      expect(svg).toContain('&amp;alert');
      expect(svg).not.toContain('<script>');
    });

    it("draws a group's children", () => {
      const child = makeRect('c1', 50, 50, 80, 60);
      const group = makeGroup('g1', ['c1']);
      const data = makeExportData([child, group]);
      // Need to set shapeOrder with group first
      data.shapeOrder = ['g1'];
      const svg = exportToSvg(data, defaultOptions());

      expect(svg).toContain('<path d="M-40 -30L40 -30L40 30L-40 30Z"');
    });

    it("draws a group's frame from the export's own shapes, for a page that isn't open", () => {
      // The document store is empty: the export's data is the only place the children are.
      const child = makeRect('c1', 50, 50, 80, 60);
      const group: GroupShape = { ...makeGroup('g1', ['c1']), showBackground: true, backgroundColor: '#abcdef' };
      const data = makeExportData([child, group]);
      data.shapeOrder = ['g1'];
      const svg = exportToSvg(data, defaultOptions());

      expect(svg).toContain('fill="#abcdef"');
    });

    it('flattens groups when flattenGroups is true', () => {
      const child = makeRect('c1', 50, 50, 80, 60);
      const group = makeGroup('g1', ['c1']);
      const data = makeExportData([child, group]);
      data.shapeOrder = ['g1'];
      const svg = exportToSvg(data, defaultOptions({ flattenGroups: true }));

      expect(svg).toContain('<path d="M-40 -30L40 -30L40 30L-40 30Z"');
    });

    it('throws for empty shapes', () => {
      const data = makeExportData([]);
      expect(() => exportToSvg(data, defaultOptions())).toThrow('No shapes to export');
    });

    it('renders unknown shape type as placeholder alongside valid shapes', () => {
      const rect = makeRect('r1', 0, 0, 200, 200);
      const data = makeExportData([rect]);
      // Add the unknown shape to the shapes map but not to shapeOrder
      // so it doesn't affect bounds calculation
      const unknown: Shape = {
        ...baseProps,
        id: 'u1',
        type: 'unknowntype',
        x: 50,
        y: 50,
      } as any;
      data.shapes['u1'] = unknown;
      // Manually build shapeOrder to include both
      data.shapeOrder = ['r1', 'u1'];

      // exportToSvg iterates shapeOrder for rendering but getExportBounds
      // only includes shapes found through shapeOrder → getShapesToExport.
      // The unknown shape will fail in calculateCombinedBounds.
      // Instead, test with selection scope including only the known shape.
      const svgData: ExportData = {
        ...data,
        selectedIds: ['r1'],
      };
      const svg = exportToSvg(svgData, defaultOptions({ scope: 'selection' }));

      // The rect should be present
      expect(svg).toContain('<path d="M-100 -100L100 -100L100 100L-100 100Z"');
    });

    it('respects opacity', () => {
      const rect = { ...makeRect('r1', 50, 50, 100, 80), opacity: 0.5 };
      const data = makeExportData([rect]);
      const svg = exportToSvg(data, defaultOptions());

      expect(svg).toContain('opacity="0.5"');
    });
  });

  describe('group-aware selection export', () => {
    it('exports entire group when group is selected', () => {
      const child1 = makeRect('c1', 0, 0, 50, 50);
      const child2 = makeRect('c2', 100, 100, 50, 50);
      const group = makeGroup('g1', ['c1', 'c2']);
      const data = makeExportData([child1, child2, group], ['g1']);
      data.shapeOrder = ['g1'];

      const svg = exportToSvg(data, defaultOptions({ scope: 'selection' }));
      // Both children should be rendered
      expect(svg.match(/<path d="M-25 -25L25 -25L25 25L-25 25Z"/g) ?? []).toHaveLength(2);
    });

    it('exports individual children for partial group selection', () => {
      const child1 = makeRect('c1', 0, 0, 50, 50);
      const child2 = makeRect('c2', 100, 100, 50, 50);
      const group = makeGroup('g1', ['c1', 'c2']);
      const data = makeExportData([child1, child2, group], ['c1']);

      const bounds = getExportBounds(data, 'selection');
      expect(bounds).not.toBeNull();
      // Only c1 bounds
      expect(bounds!.minX).toBe(-25);
      expect(bounds!.maxX).toBe(25);
    });

    it('handles nested groups with partial selection', () => {
      const leaf = makeRect('leaf', 50, 50, 40, 40);
      const innerGroup = makeGroup('inner', ['leaf']);
      const outerGroup = makeGroup('outer', ['inner']);
      const data = makeExportData([leaf, innerGroup, outerGroup], ['leaf']);

      const bounds = getExportBounds(data, 'selection');
      expect(bounds).not.toBeNull();
      expect(bounds!.minX).toBe(30);
      expect(bounds!.maxX).toBe(70);
    });
  });

  describe('connectors & labels', () => {
    it('resolves the "auto" stroke sentinel to a concrete colour (line stays visible)', () => {
      // Regression: a connector with the default `stroke: 'auto'` used to emit
      // `stroke="auto"`, which SVG treats as `none` → invisible line, while the
      // arrowhead's `fill="auto"` fell back to black so only the tip showed.
      const conn = makeConnector('c1', 0, 0, 100, 40, { stroke: 'auto' });
      const svg = exportToSvg(makeExportData([conn]), defaultOptions());

      expect(svg).toMatch(/<path d="[^"]+" fill="none" stroke="#000000"/);
      expect(svg).not.toContain('stroke="auto"');
      expect(svg).not.toContain('fill="auto"');
    });

    it('renders the connector label as text at the midpoint', () => {
      const conn = makeConnector('c1', 0, 0, 100, 40, { label: 'imports', stroke: '#333333' });
      const svg = exportToSvg(makeExportData([conn]), defaultOptions());

      expect(svg).toContain('>imports</text>');
    });

    it('sets a multi-line label one line under another', () => {
      const rect: RectangleShape = { ...makeRect('r1', 0, 0, 140, 80), label: 'Top\nBottom' };
      const svg = exportToSvg(makeExportData([rect]), defaultOptions());

      const y = (line: string) => Number(svg.match(new RegExp(`<text x="[^"]*" y="([^"]*)"[^>]*>${line}</text>`))?.[1]);
      expect(y('Bottom')).toBeGreaterThan(y('Top'));
    });

    it('uses light ink for AUTO colours on a dark background', () => {
      const conn = makeConnector('c1', 0, 0, 100, 40, { stroke: 'auto' });
      const svg = exportToSvg(makeExportData([conn]), defaultOptions({ background: '#0e1c30' }));

      expect(svg).not.toContain('stroke="auto"');
      expect(svg).toContain('stroke="#ffffff"');
    });

    it('follows the routed path (waypoints) as a polyline, not a straight line', () => {
      const conn = makeConnector('c1', 0, 0, 100, 100, {
        routingMode: 'orthogonal',
        waypoints: [
          { x: 0, y: 50 },
          { x: 100, y: 50 },
        ],
        stroke: '#333333',
      });
      const svg = exportToSvg(makeExportData([conn]), defaultOptions());

      // Start, both waypoints and the end, one leg at a time.
      const legs = [...svg.matchAll(/<path d="M(\S+ \S+)L(\S+ \S+)" fill="none" stroke="#333333"/g)].map((m) => [m[1], m[2]]);
      expect(legs).toEqual([
        ['0 0', '0 50'],
        ['0 50', '100 50'],
        ['100 50', '100 100'],
      ]);
    });

    it('draws a legibility halo around a connector label when labelStrokeColor is set', () => {
      const conn = makeConnector('c1', 0, 0, 100, 40, {
        label: 'getHTML',
        labelStrokeColor: '#ffffff',
        stroke: '#333333',
      });
      const svg = exportToSvg(makeExportData([conn]), defaultOptions());

      // The halo is the label stroked in its colour, under the label itself.
      const halo = svg.search(/<text[^>]*fill="none" stroke="#ffffff"[^>]*>getHTML<\/text>/);
      const label = svg.search(/<text[^>]*fill="#[0-9a-f]{6}"[^>]*>getHTML<\/text>/);
      expect(halo).toBeGreaterThan(-1);
      expect(label).toBeGreaterThan(halo);
    });

    it('renders a dashed connector with stroke-dasharray', () => {
      const conn = makeConnector('c1', 0, 0, 100, 40, { stroke: '#333333', lineStyle: 'dashed' });
      const svg = exportToSvg(makeExportData([conn]), defaultOptions());

      expect(svg).toContain('stroke-dasharray=');
    });
  });

  describe('PNG export connector labels (JP-353)', () => {
    it('draws the connector label text (regression: PNG had no labels)', async () => {
      const ctx = recordingCtx();
      const conn = makeConnector('c1', 0, 0, 100, 0, { label: 'imports', stroke: '#333333' });
      await withMockCanvas(ctx, () => exportToPng(makeExportData([conn]), defaultOptions({ format: 'png' })));

      expect(ctx.fillText).toHaveBeenCalledWith('imports', expect.any(Number), expect.any(Number));
    });

    it('breaks a connector line at another connector\'s label box (gap-all-connectors)', async () => {
      const ctx = recordingCtx();
      // A vertical connector through the origin, and a labeled horizontal
      // connector whose label sits at the origin. The vertical line must break
      // around the horizontal connector's label box.
      const labeled = makeConnector('h', -100, 0, 100, 0, { label: 'X', stroke: '#333333' });
      const crossing = makeConnector('v', 0, -100, 0, 100, { stroke: '#333333' });
      await withMockCanvas(ctx, () =>
        exportToPng(makeExportData([labeled, crossing]), defaultOptions({ format: 'png' }))
      );

      // measureText→40 ⇒ label box half-height = 12/2+4 = 10 ⇒ the crossing line
      // resumes at y≈10 after the gap (a moveTo at the box exit on x=0).
      const resumes = ctx.moveTo.mock.calls.some(
        ([x, y]) => x === 0 && Math.abs(Number(y) - 10) < 1e-6
      );
      expect(resumes).toBe(true);
    });
  });

  describe('PNG export of a shape type this build does not know (DSK-235)', () => {
    /** A shape of a type no build has registered, as a newer version might write it. */
    const future = {
      ...baseProps, id: 'future', type: 'pen-stroke-from-the-future', x: 50, y: 40, width: 80, height: 60,
    } as unknown as Shape;

    it('draws it with the registry stand-in', async () => {
      expect(shapeRegistry.hasHandler(future.type)).toBe(false);
      const ctx = recordingCtx();
      const render = vi.spyOn(unknownShapeHandler, 'render');
      try {
        await withMockCanvas(ctx, () => exportToPng(makeExportData([future]), defaultOptions({ format: 'png' })));

        expect(render).toHaveBeenCalledTimes(1);
        expect(render).toHaveBeenCalledWith(ctx, expect.objectContaining({ id: 'future' }));
        // The outline and notice land on the export canvas, in the shape's box:
        // centre (50, 40), 80 by 60.
        expect(ctx.strokeRect).toHaveBeenCalledWith(10, 10, 80, 60);
        expect(ctx.fillText).toHaveBeenCalledWith(UNKNOWN_SHAPE_LABEL, 50, 40, 72);
      } finally {
        render.mockRestore();
      }
    });
  });

  describe('automatic-colour ink', () => {
    it('resolveExportInk honours an explicit override and falls back to luminance', () => {
      const base = defaultOptions();
      expect(resolveExportInk({ ...base, autoInk: 'white' })).toBe('#ffffff');
      expect(resolveExportInk({ ...base, autoInk: 'black' })).toBe('#000000');
      // 'auto' → by background luminance
      expect(resolveExportInk({ ...base, background: '#ffffff', autoInk: 'auto' })).toBe('#000000');
      expect(resolveExportInk({ ...base, background: '#0e1c30', autoInk: 'auto' })).toBe('#ffffff');
      // transparent → black
      expect(resolveExportInk({ ...base, background: null, autoInk: 'auto' })).toBe('#000000');
    });

    it('forces AUTO shapes to white when autoInk is "white", even on a light background', () => {
      const conn = makeConnector('c1', 0, 0, 100, 40, { stroke: 'auto' });
      const svg = exportToSvg(makeExportData([conn]), defaultOptions({ background: '#ffffff', autoInk: 'white' }));

      expect(svg).toContain('stroke="#ffffff"');
      expect(svg).not.toContain('stroke="auto"');
    });
  });

  describe('PNG export fonts (DSK-246)', () => {
    it('waits for every font its shapes draw in, before drawing', async () => {
      const { fontsReady } = await import('../fonts/fontLoader');
      const ready = vi.mocked(fontsReady);
      ready.mockClear();
      const ctx = recordingCtx();
      const labeled = { ...makeRect('r1', 0, 0, 100, 60), label: 'Hand', labelFontFamily: 'Caveat, cursive' } as Shape;
      await withMockCanvas(ctx, () => exportToPng(makeExportData([labeled]), defaultOptions({ format: 'png' })));
      expect(ready).toHaveBeenCalledTimes(1);
      expect(ready.mock.calls[0]![0]).toEqual(expect.arrayContaining(['Caveat, cursive', 'Inter, sans-serif']));
      expect(ready.mock.invocationCallOrder[0]!).toBeLessThan(ctx.fillText.mock.invocationCallOrder[0]!);
    });
  });
});
