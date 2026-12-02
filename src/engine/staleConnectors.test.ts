/**
 * DSK-88: a connector is flagged only when an end leaves its shape on the side
 * facing away from the shape at the other end, which a rebuild would turn
 * round. A side that merely differs from the rebuild's choice is left alone.
 */
import { describe, expect, it } from 'vitest';
import '../shapes/Rectangle';
import '../shapes/Text';
import '../shapes/Connector';
import type { ConnectorShape, Shape } from '../shapes/Shape';
import { countStaleConnectors, isConnectorStale } from './staleConnectors';

function rect(id: string, x: number, y: number, rotation = 0): Shape {
  return {
    id, type: 'rectangle', x, y, width: 80, height: 40, rotation, opacity: 1, locked: false,
    visible: true, fill: '#fff', stroke: '#000', strokeWidth: 1, cornerRadius: 0,
  } as unknown as Shape;
}

function connector(from: string, to: string, startAnchor: string, endAnchor: string, id = 'c'): ConnectorShape {
  return {
    id, type: 'connector', x: 0, y: 0, x2: 0, y2: 0, rotation: 0, opacity: 1, locked: false, visible: true,
    fill: null, stroke: '#000', strokeWidth: 1, startShapeId: from, endShapeId: to, startAnchor, endAnchor,
    startArrow: false, endArrow: true, routingMode: 'orthogonal',
  } as unknown as ConnectorShape;
}

const page = (...shapes: Shape[]) => Object.fromEntries(shapes.map((s) => [s.id, s]));

describe('which connectors face the wrong way (DSK-88)', () => {
  it('a connector whose ends face each other is fine', () => {
    const shapes = page(rect('a', 0, 0), rect('b', 300, 0));
    expect(isConnectorStale(connector('a', 'b', 'right', 'left'), shapes)).toBe(false);
  });

  it('after the shapes swap sides, both ends face away', () => {
    const shapes = page(rect('a', 300, 0), rect('b', 0, 0));
    expect(isConnectorStale(connector('a', 'b', 'right', 'left'), shapes)).toBe(true);
  });

  it('one end facing away is enough', () => {
    const shapes = page(rect('a', 0, 0), rect('b', 300, 0));
    expect(isConnectorStale(connector('a', 'b', 'right', 'right'), shapes)).toBe(true);
  });

  it('a side square to the other shape is a fair choice, not flagged', () => {
    // b is straight below a: leaving a's right side goes neither towards nor away.
    const shapes = page(rect('a', 0, 0), rect('b', 0, 300));
    expect(isConnectorStale(connector('a', 'b', 'right', 'top'), shapes)).toBe(false);
  });

  it('a centre anchor has no side, so it never faces away', () => {
    const shapes = page(rect('a', 300, 0), rect('b', 0, 0));
    expect(isConnectorStale(connector('a', 'b', 'center', 'center'), shapes)).toBe(false);
  });

  it('a side turns with its shape', () => {
    // Turned half round, a's "right" side faces left, towards b.
    const shapes = page(rect('a', 300, 0, Math.PI), rect('b', 0, 0));
    expect(isConnectorStale(connector('a', 'b', 'right', 'right'), shapes)).toBe(false);
    // A quarter turn with b straight below: square, not away, despite rounding.
    const quarter = page(rect('a', 0, 0, Math.PI / 2), rect('b', 0, 300));
    expect(isConnectorStale(connector('a', 'b', 'top', 'top'), quarter)).toBe(false);
  });

  it('a side a rebuild would keep is not flagged, so the dot always clears', () => {
    // Turned half round, a's "left" faces right, away from b, but a rebuild
    // picks sides from centres alone and would keep "left": nothing to offer.
    const shapes = page(rect('a', 300, 0, Math.PI), rect('b', 0, 0));
    expect(isConnectorStale(connector('a', 'b', 'left', 'right'), shapes)).toBe(false);
  });

  it("reads a custom anchor's side from its suffix", () => {
    const shapes = page(rect('a', 0, 0), rect('b', 300, 0));
    expect(isConnectorStale(connector('a', 'b', 'attr-0-left', 'left'), shapes)).toBe(true);
  });

  it('only connectors joining two shapes are checked', () => {
    const shapes = page(rect('a', 300, 0), rect('b', 0, 0));
    expect(isConnectorStale(connector('a', '', 'right', 'left'), shapes)).toBe(false);
    expect(isConnectorStale(connector('a', 'gone', 'right', 'left'), shapes)).toBe(false);
    expect(isConnectorStale(connector('a', 'a', 'right', 'left'), shapes)).toBe(false);
  });

  it('a shape without anchors (text) keeps whatever end the editor stored', () => {
    const text = { ...rect('t', 300, 0), type: 'text', width: 80, height: 20 } as unknown as Shape;
    const shapes = page(text, rect('b', 0, 0));
    // b's right side faces t, and t's side isn't read: nothing to flag.
    expect(isConnectorStale(connector('t', 'b', 'right', 'right'), shapes)).toBe(false);
  });

  it('counts the flagged connectors on a page', () => {
    const shapes = page(
      rect('a', 300, 0), rect('b', 0, 0),
      connector('a', 'b', 'right', 'left', 'c1'),
      connector('a', 'b', 'left', 'right', 'c2'),
    );
    expect(countStaleConnectors(shapes)).toBe(1);
  });
});
