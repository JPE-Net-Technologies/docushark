/**
 * An agent's write stamp on a shape (DSK-14): it stays through people's edits
 * and the collaborative document, and a person's copy (a library shape, a
 * duplicated page, a paste) doesn't carry it.
 */
import { describe, expect, it } from 'vitest';
import { agentWriteAt, dropProvenance, provenanceOf } from './provenance';
import { YjsDocument } from '../collaboration/YjsDocument';
import { useDocumentStore } from '../store/documentStore';
import { serializeShapes, deserializeShapes } from '../utils/shapeSerializer';
import { Vec2 } from '../math/Vec2';
import './Rectangle';
import type { RectangleShape, Shape } from './Shape';

const AT = Date.parse('2026-12-03T12:00:00Z');
const agentRect = (id = 'a'): Shape => ({
  id, type: 'rectangle', x: 0, y: 0, width: 100, height: 60, rotation: 0, opacity: 1,
  locked: false, visible: true, fill: '#ffffff', stroke: '#000000', strokeWidth: 1, cornerRadius: 0,
  provenance: { source: 'mcp', at: AT },
}) as RectangleShape;

describe('provenance', () => {
  it("reads the agent's write time, and nothing from another source or a malformed stamp", () => {
    expect(agentWriteAt(agentRect())).toBe(AT);
    expect(provenanceOf(agentRect())).toEqual({ source: 'mcp', at: AT });
    expect(agentWriteAt({ provenance: { source: 'import', at: AT } })).toBeNull();
    expect(agentWriteAt({ provenance: { source: 'mcp' } })).toBeNull();
    expect(agentWriteAt({ provenance: null })).toBeNull();
    expect(agentWriteAt({})).toBeNull();
  });

  it("stays through a person's edit in the editor", () => {
    useDocumentStore.setState({ shapes: { a: agentRect() }, shapeOrder: ['a'] });
    useDocumentStore.getState().updateShape('a', { x: 40, fill: '#ff0000' });
    expect(agentWriteAt(useDocumentStore.getState().shapes['a']!)).toBe(AT);
    useDocumentStore.setState({ shapes: {}, shapeOrder: [] });
  });

  it('stays through the collaborative document, both ways', () => {
    const doc = new YjsDocument();
    doc.rebindActivePage('p1');
    doc.setShape(agentRect());
    // As the editor reads it in, and as it writes a person's edit back.
    expect(agentWriteAt(doc.rebindActivePage('p1').shapes[0]!)).toBe(AT);
    doc.setShape({ ...doc.getShape('a')!, x: 40 });
    expect(agentWriteAt(doc.getShape('a')!)).toBe(AT);
    doc.destroy();
  });

  it("is dropped from a person's copy", () => {
    const copy = dropProvenance({ ...agentRect(), id: 'b' });
    expect('provenance' in copy).toBe(false);
  });

  it('is dropped from a shape saved to the library and placed again', () => {
    const data = serializeShapes(['a'], { a: agentRect() })!;
    expect('provenance' in data.rootShape).toBe(false);
    const placed = deserializeShapes({ ...data, rootShape: { ...data.rootShape, ...{ provenance: { source: 'mcp', at: AT } } } as Shape }, new Vec2(0, 0));
    expect(placed.every((shape) => agentWriteAt(shape) === null)).toBe(true);
  });
});
