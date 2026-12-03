/**
 * Anchors that name a place on a shape (an ERD attribute's row, a height down a
 * sequence lifeline or activation bar) survive a rebuild of the routes. A
 * rebuild re-picked every bound connector's anchors from the shapes' relative
 * positions (`chooseConnectorAnchors`), so it replaced them with plain sides:
 * a connector lost the row it was attached to, and every message of an
 * imported sequence diagram jumped to the lifelines' heads. Now a named place
 * keeps its place and only turns to face the other shape. Lifeline and
 * activation heights are anchors named by a parameter: resolved on demand,
 * never listed, so the connector tool doesn't draw them.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Vec2 } from '../math/Vec2';
import '../shapes/Rectangle';
import '../shapes/Connector';
import { shapeRegistry } from '../shapes/ShapeRegistry';
import { createLibraryShapeHandler } from '../shapes/library/LibraryShapeHandler';
import { erdShapes } from '../shapes/library/erdShapes';
import { sequenceDiagramShapes, lifelineAnchorAt, activationAnchorAt } from '../shapes/library/sequenceDiagramShapes';
import { umlClassShapes } from '../shapes/library/umlClassShapes';
import { checkConnectorHealth, clipConnectorEndpoints, getConnectorEndPoint, getConnectorStartPoint } from '../shapes/Connector';
import { isConnectorStale } from './staleConnectors';
import { useDocumentStore } from '../store/documentStore';
import { mermaidAdapter } from '../shapes/import/adapters/mermaidAdapter';
import { applyImportResult } from '../services/importPipeline';
import type { ImportContext } from '../services/FileImportService';
import type { ConnectorShape, LibraryShape, Shape } from '../shapes/Shape';

for (const d of [...erdShapes, ...sequenceDiagramShapes, ...umlClassShapes]) {
  if (!shapeRegistry.hasHandler(d.type)) shapeRegistry.register(d.type, createLibraryShapeHandler(d), d.metadata);
}

function library(type: string, id: string, x: number, y: number, extra: Partial<LibraryShape> = {}): Shape {
  return { ...shapeRegistry.getHandler(type).create(new Vec2(x, y), id), x, y, ...extra } as Shape;
}

function connector(id: string, from: string, startAnchor: string, to: string, endAnchor: string): ConnectorShape {
  return {
    id, type: 'connector', x: 0, y: 0, x2: 0, y2: 0, rotation: 0, opacity: 1, locked: false, visible: true,
    fill: null, stroke: '#000', strokeWidth: 1, startShapeId: from, endShapeId: to, startAnchor, endAnchor, routingMode: 'straight',
  } as unknown as ConnectorShape;
}

function load(...shapes: Shape[]) {
  useDocumentStore.getState().loadSnapshot({
    shapes: Object.fromEntries(shapes.map((s) => [s.id, s])),
    shapeOrder: shapes.map((s) => s.id),
    version: 1,
  });
}
const shapes = () => useDocumentStore.getState().shapes;
const get = (id: string) => shapes()[id] as ConnectorShape;
const rebuild = () => useDocumentStore.getState().rebuildAllConnectorRoutes();

beforeEach(() => load());

describe('a rebuild of the routes', () => {
  it("keeps an ERD attribute's row, turning it to face the other shape, and clears its stale mark", () => {
    const members = [0, 1, 2].map((i) => ({ name: `c${i}`, type: 'int', isPrimaryKey: false }));
    load(
      library('erd-entity', 'e', 0, 0, { customProperties: { members } }),
      library('erd-entity', 'f', 400, 0),
      // Attached to row 2 on the side facing away from the other entity.
      connector('c', 'e', 'attr-2-left', 'f', 'left'),
    );
    expect(isConnectorStale(get('c'), shapes())).toBe(true);
    rebuild();
    expect(get('c').startAnchor).toBe('attr-2-right');
    expect(get('c').endAnchor).toBe('left');
    expect(isConnectorStale(get('c'), shapes())).toBe(false);
  });

  it('still re-picks plain sides', () => {
    load(library('erd-entity', 'e', 0, 0), library('erd-entity', 'f', 400, 0), connector('c', 'e', 'top', 'f', 'bottom'));
    rebuild();
    expect([get('c').startAnchor, get('c').endAnchor]).toEqual(['right', 'left']);
  });

  it("keeps a message's height down its lifelines, facing the other lifeline", () => {
    load(
      library('seq-lifeline', 'a', 0, 0),
      library('seq-lifeline', 'b', 300, 0),
      connector('m', 'b', lifelineAnchorAt(80, 'right'), 'a', lifelineAnchorAt(80, 'left')),
      connector('n', 'a', lifelineAnchorAt(120, 'line'), 'b', lifelineAnchorAt(120, 'line')),
    );
    rebuild();
    // From b back to a: leaves b's left and arrives on a's right, at the same height.
    expect([get('m').startAnchor, get('m').endAnchor]).toEqual(['lifeline-y80-left', 'lifeline-y80-right']);
    // A height with no side is kept as it is.
    expect([get('n').startAnchor, get('n').endAnchor]).toEqual(['lifeline-y120', 'lifeline-y120']);
    const { y: start } = getConnectorStartPoint(get('m'), shapes());
    const { y: end } = getConnectorEndPoint(get('m'), shapes());
    expect(start).toBeCloseTo(end, 6);
  });
});

describe('anchors named by a height', () => {
  it('resolve on lifelines and activation bars, turned with the shape', () => {
    const lifeline = library('seq-lifeline', 'a', 100, 50, { height: 50 }) as LibraryShape;
    const handler = shapeRegistry.getHandler('seq-lifeline');
    // The dashed line starts under the 50px head: 80px down it is 25 + 80 below the centre.
    expect(handler.resolveAnchor!(lifeline, lifelineAnchorAt(80, 'right'))).toMatchObject({ x: 104, y: 155 });
    expect(handler.resolveAnchor!(lifeline, lifelineAnchorAt(80, 'left'))).toMatchObject({ x: 96, y: 155 });
    const turned = handler.resolveAnchor!({ ...lifeline, rotation: Math.PI / 2 }, lifelineAnchorAt(80, 'line'))!;
    expect(turned.x).toBeCloseTo(100 - 105, 6);
    expect(turned.y).toBeCloseTo(50, 6);
    expect(handler.resolveAnchor!(lifeline, 'attr-1-left')).toBeNull();

    const bar = library('seq-activation', 'b', 0, 100, { width: 16, height: 80, customProperties: { nestLevel: 1 } }) as LibraryShape;
    expect(shapeRegistry.getHandler('seq-activation').resolveAnchor!(bar, activationAnchorAt(30, 'left'))).toMatchObject({ x: -8 + 4, y: 60 + 30 });
  });

  it("aren't listed, so the connector tool doesn't draw them, yet count as connected", () => {
    const a = library('seq-lifeline', 'a', 0, 0);
    const b = library('seq-lifeline', 'b', 300, 0);
    const anchors = shapeRegistry.getHandler('seq-lifeline').getAnchors!(a);
    expect(anchors.some((x) => x.position.startsWith('lifeline-y'))).toBe(false);
    const m = connector('m', 'a', lifelineAnchorAt(80, 'right'), 'b', lifelineAnchorAt(80, 'left'));
    const health = checkConnectorHealth(m, { a, b });
    expect([health.startStatus, health.endStatus]).toEqual(['connected', 'connected']);
  });
});

it("leaves a message to itself where its anchors put it (the ends aren't clipped toward each other)", () => {
  const bar = library('seq-activation', 'b', 0, 100, { width: 16, height: 80 });
  const self = connector('s', 'b', activationAnchorAt(20, 'right'), 'b', activationAnchorAt(40, 'right'));
  const points = [new Vec2(8, 80), new Vec2(8, 100)];
  expect(clipConnectorEndpoints(points, self, { b: bar })).toBe(points);
});

it('an imported sequence diagram keeps every message at its row through the import', async () => {
  const ctx: ImportContext = {
    engine: {
      camera: { screenToWorld: (p) => p, getViewportCenter: () => ({ x: 0, y: 0 }) as never, zoomToFit: () => {} },
      spatialIndex: { insert: () => {} },
      requestRender: () => {},
    },
  };
  const src = readFileSync(resolve(process.cwd(), 'src/shapes/import/adapters/__fixtures__/example-sequence.mermaid'), 'utf8');
  await applyImportResult('mermaid', await mermaidAdapter.import(src), ctx);
  const messages = Object.values(shapes()).filter((s): s is ConnectorShape => s.type === 'connector');
  expect(messages).toHaveLength(13);
  for (const m of messages) {
    expect(m.startAnchor).toMatch(/^(lifeline|activation)-y\d+/);
    expect(m.endAnchor).toMatch(/^(lifeline|activation)-y\d+/);
  }
});
