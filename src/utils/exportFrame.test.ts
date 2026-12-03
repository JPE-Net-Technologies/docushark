/**
 * Exporting a frame (DSK-238): a selection export with a frame in it brings
 * what lies inside the frame, as moving it does, in stacking order, so the
 * frame sits behind what it holds. A shape across the frame's edge isn't in
 * it, and any other selection exports as before.
 */
import { describe, expect, it } from 'vitest';
import '../shapes/registerBuiltInShapes';
import { exportToSvg, getExportBounds, type ExportData, type ExportOptions } from './exportUtils';
import { shapeRegistry } from '../shapes/ShapeRegistry';
import { FRAME_TYPE } from '../shapes/library/frameShape';
import { Vec2 } from '../math/Vec2';
import type { RectangleShape, Shape } from '../shapes/Shape';

const box = (id: string, x: number, fill: string, label: string): RectangleShape =>
  ({
    id, type: 'rectangle', x, y: 0, width: 40, height: 40, rotation: 0, opacity: 1, locked: false, visible: true,
    fill, stroke: '#000000', strokeWidth: 1, cornerRadius: 0, label,
  }) as RectangleShape;

// A 200 × 100 frame at the origin, filled, so its place in the stack shows.
const frame = { ...shapeRegistry.getHandler(FRAME_TYPE).create(new Vec2(0, 0), 'f'), width: 200, height: 100, label: 'Checkout', fill: '#eeeeee' } as Shape;

function page(selectedIds: string[]): ExportData {
  // The frame is stacked above what it holds, which a user can do.
  const shapes = [box('in', -40, '#ff0000', 'Inside'), box('edge', 95, '#00ff00', 'Edge'), box('out', 300, '#0000ff', 'Outside'), frame];
  return {
    shapes: Object.fromEntries(shapes.map((s) => [s.id, s])),
    shapeOrder: shapes.map((s) => s.id),
    selectedIds,
  };
}

const options = (): ExportOptions =>
  ({ format: 'svg', scope: 'selection', scale: 1, background: '#ffffff', padding: 0 }) as ExportOptions;

describe('exporting a selected frame', () => {
  it('brings what lies inside it, and nothing across its edge or outside', () => {
    const svg = exportToSvg(page(['f']), options());
    expect(svg).toContain('Checkout');
    expect(svg).toContain('Inside');
    expect(svg).not.toContain('Edge');
    expect(svg).not.toContain('Outside');
  });

  it('draws in stacking order', () => {
    const svg = exportToSvg(page(['f']), options());
    expect(svg.indexOf('Inside')).toBeLessThan(svg.indexOf('Checkout'));
  });

  it('is bounded by the frame and its title', () => {
    const bounds = getExportBounds(page(['f']), 'selection')!;
    const frameBounds = shapeRegistry.getHandler(FRAME_TYPE).getBounds(frame);
    expect([bounds.minX, bounds.minY, bounds.maxX, bounds.maxY]).toEqual([frameBounds.minX, frameBounds.minY, frameBounds.maxX, frameBounds.maxY]);
  });

  it('leaves another selection as it was', () => {
    const svg = exportToSvg(page(['out', 'in']), options());
    expect(svg).toContain('Inside');
    expect(svg).toContain('Outside');
    expect(svg).not.toContain('Checkout');
    // Selection order, as before.
    expect(svg.indexOf('Outside')).toBeLessThan(svg.indexOf('Inside'));
  });
});
