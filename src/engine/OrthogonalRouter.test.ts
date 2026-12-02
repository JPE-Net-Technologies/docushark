import { describe, it, expect } from 'vitest';
import { calculateConnectorWaypoints } from './OrthogonalRouter';
import { SpatialIndex } from './SpatialIndex';
import { ConnectorShape, RectangleShape, Shape } from '../shapes/Shape';

// Register shape handlers so getBounds works for indexed shapes. Mirrors
// production, where the index is built from every shape (connectors included,
// then skipped as obstacles).
import '../shapes/Rectangle';
import '../shapes/Connector';

function rect(overrides: Partial<RectangleShape> & { id: string }): RectangleShape {
  return {
    type: 'rectangle',
    x: 0,
    y: 0,
    width: 80,
    height: 80,
    rotation: 0,
    opacity: 1,
    locked: false,
    visible: true,
    fill: '#4a90d9',
    stroke: '#2c5282',
    strokeWidth: 2,
    cornerRadius: 0,
    ...overrides,
  };
}

function orthoConnector(overrides: Partial<ConnectorShape> = {}): ConnectorShape {
  return {
    id: 'conn',
    type: 'connector',
    x: 0,
    y: 0,
    x2: 400,
    y2: 0,
    rotation: 0,
    opacity: 1,
    locked: false,
    visible: true,
    fill: null,
    stroke: '#333333',
    strokeWidth: 2,
    startShapeId: null,
    endShapeId: null,
    startAnchor: 'center',
    endAnchor: 'center',
    startArrow: false,
    endArrow: true,
    routingMode: 'orthogonal',
    ...overrides,
  };
}

function toRecord(shapes: Shape[]): Record<string, Shape> {
  const out: Record<string, Shape> = {};
  for (const s of shapes) out[s.id] = s;
  return out;
}

function indexOf(shapes: Shape[]): SpatialIndex {
  const index = new SpatialIndex();
  index.rebuild(shapes);
  return index;
}

describe('calculateConnectorWaypoints — spatial-index obstacle query', () => {
  it('produces identical waypoints with and without the index (obstacle in the path)', () => {
    // A tall rectangle straddling y=0 blocks the straight route from (0,0)→(400,0),
    // forcing the router to bend around it.
    const shapes = [
      rect({ id: 'blocker', x: 200, y: 0, width: 80, height: 220 }),
      orthoConnector(),
    ];
    const record = toRecord(shapes);
    const connector = record['conn'] as ConnectorShape;

    const scanned = calculateConnectorWaypoints(connector, record);
    const indexed = calculateConnectorWaypoints(connector, record, indexOf(shapes));

    expect(indexed).toEqual(scanned);
    // Sanity: the blocker actually forced a detour (more than a single elbow).
    expect((scanned ?? []).length).toBeGreaterThan(0);
  });

  it('ignores obstacles outside the corridor identically to a full scan', () => {
    // The blocker is in the corridor; the rest sit far outside the bbox of the
    // endpoints (grown by the stub/padding margin) and must not affect routing.
    const shapes = [
      rect({ id: 'blocker', x: 200, y: 0, width: 80, height: 220 }),
      rect({ id: 'far-up', x: 200, y: 1000, width: 80, height: 80 }),
      rect({ id: 'far-down', x: 200, y: -1000, width: 80, height: 80 }),
      rect({ id: 'far-right', x: 3000, y: 0, width: 80, height: 80 }),
      orthoConnector(),
    ];
    const record = toRecord(shapes);
    const connector = record['conn'] as ConnectorShape;

    // Route against only the in-corridor shapes (no far obstacles, no index)…
    const nearOnly = calculateConnectorWaypoints(
      connector,
      toRecord([record['blocker'] as Shape, connector])
    );
    // …must equal routing against the full scene through the index.
    const indexedFull = calculateConnectorWaypoints(connector, record, indexOf(shapes));

    expect(indexedFull).toEqual(nearOnly);
  });

  it('sees the shapes beside a joined shape that a route goes round', () => {
    // From the left side of one shape to the left side of another: the route
    // leaves leftwards, goes round its own shape and crosses to the far shape's
    // left. A corridor of the two endpoints alone left out the shapes beside
    // the joined ones (here 'below', under the start shape's level), so the
    // indexed route ran through one that a full scan avoids.
    const shapes = [
      rect({ id: 's0', x: -286, y: -233, width: 67, height: 61 }),
      rect({ id: 's1', x: 25, y: -252, width: 127, height: 45 }),
      rect({ id: 's2', x: 406, y: 156, width: 78, height: 53 }),
      rect({ id: 'below', x: 181, y: 165, width: 64, height: 49 }),
      rect({ id: 'from', x: -318, y: 92, width: 129, height: 71 }),
      rect({ id: 's5', x: 235, y: 45, width: 139, height: 65 }),
      rect({ id: 'to', x: 436, y: 65, width: 111, height: 43 }),
      orthoConnector({
        x: -382.5, y: 92, x2: 380.5, y2: 65,
        startShapeId: 'from', endShapeId: 'to', startAnchor: 'left', endAnchor: 'left',
      }),
    ];
    const record = toRecord(shapes);
    const connector = record['conn'] as ConnectorShape;

    const scanned = calculateConnectorWaypoints(connector, record);
    const indexed = calculateConnectorWaypoints(connector, record, indexOf(shapes));

    expect(indexed).toEqual(scanned);
    expect(scanned).toEqual([
      { x: -402.5, y: 92 },
      { x: -402.5, y: -4.5 },
      { x: 360.5, y: -4.5 },
      { x: 360.5, y: 65 },
    ]);
  });

  it('produces identical waypoints with and without the index (clear path)', () => {
    const shapes = [
      rect({ id: 'far', x: 200, y: 2000, width: 80, height: 80 }),
      orthoConnector(),
    ];
    const record = toRecord(shapes);
    const connector = record['conn'] as ConnectorShape;

    const scanned = calculateConnectorWaypoints(connector, record);
    const indexed = calculateConnectorWaypoints(connector, record, indexOf(shapes));

    expect(indexed).toEqual(scanned);
  });
});

describe('calculateConnectorWaypoints — spikes at the anchors', () => {
  it('keeps a stub that turns back past its own anchor (no route clears the start shape)', () => {
    // The relay's connected_shapes_invalidate_middle_segments: exit right with
    // the target on the left and nothing else on the page, so every simple
    // candidate cuts back through the start shape and the raw canonical route
    // is drawn. Its stub turns straight back, but the point after it lies
    // behind the anchor: trimming the stub would leave the route running back
    // through its own shape, so it stays.
    const shapes = [
      rect({ id: 'from', x: 0, y: 0, width: 36, height: 76 }),
      orthoConnector({ x: 18, y: 0, x2: -60, y2: 0, startShapeId: 'from', startAnchor: 'right', endAnchor: 'left' }),
    ];
    const record = toRecord(shapes);
    const route = calculateConnectorWaypoints(record['conn'] as ConnectorShape, record);
    expect(route?.[0]).toEqual({ x: 38, y: 0 });
  });
});

describe('calculateConnectorWaypoints — canonical orthogonal route (JP-167 Tier 1)', () => {
  // Fixed anchors (right → left) so the route direction is deterministic, not
  // inferred from relative position.
  function rightToLeft(overrides: Partial<ConnectorShape>): ConnectorShape {
    return orthoConnector({ startAnchor: 'right', endAnchor: 'left', ...overrides });
  }

  function fullPath(connector: ConnectorShape): Array<{ x: number; y: number }> {
    const wp = calculateConnectorWaypoints(connector, {}) ?? [];
    return [{ x: connector.x, y: connector.y }, ...wp, { x: connector.x2, y: connector.y2 }];
  }

  it('routes with axis-aligned segments only', () => {
    const path = fullPath(rightToLeft({ x: 0, y: 0, x2: 200, y2: 120 }));
    for (let i = 1; i < path.length; i++) {
      const a = path[i - 1]!;
      const b = path[i]!;
      const axisAligned = Math.abs(a.x - b.x) < 1e-6 || Math.abs(a.y - b.y) < 1e-6;
      expect(axisAligned).toBe(true);
    }
  });

  it('is deterministic for identical inputs', () => {
    const a = calculateConnectorWaypoints(rightToLeft({ x: 0, y: 0, x2: 200, y2: 120 }), {});
    const b = calculateConnectorWaypoints(rightToLeft({ x: 0, y: 0, x2: 200, y2: 120 }), {});
    expect(a).toEqual(b);
  });

  it('keeps the same topology under a small endpoint move (no jitter)', () => {
    const a = calculateConnectorWaypoints(rightToLeft({ x: 0, y: 0, x2: 200, y2: 120 }), {}) ?? [];
    const b = calculateConnectorWaypoints(rightToLeft({ x: 0, y: 0, x2: 208, y2: 126 }), {}) ?? [];
    // Same number of bends — the route doesn't flip to a different candidate.
    expect(a.length).toBe(b.length);
  });
});
