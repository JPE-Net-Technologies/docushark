/**
 * Imported connectors' labels are placed along their paths clear of the shapes
 * and of each other: from the middle outwards, the first clear place, else the
 * least crowded.
 */
import { describe, expect, it } from 'vitest';
import { Box } from '../../math/Box';
import { Vec2 } from '../../math/Vec2';
import { placeLabels, type LabelToPlace } from './placeLabels';

/** A straight walk along a two-point path (the renderer's walk, for a straight line). */
const pointAt = (points: Vec2[], t: number) =>
  new Vec2(points[0]!.x + t * (points[1]!.x - points[0]!.x), points[0]!.y + t * (points[1]!.y - points[0]!.y));

const label = (id: string, from: [number, number], to: [number, number], width = 60, height = 20): LabelToPlace => ({
  id,
  points: [new Vec2(...from), new Vec2(...to)],
  width,
  height,
});

const boxAt = (l: LabelToPlace, t: number) => {
  const p = pointAt(l.points, t);
  return new Box(p.x - l.width / 2, p.y - l.height / 2, p.x + l.width / 2, p.y + l.height / 2);
};

describe('placing imported labels', () => {
  it('leaves a label with room at the middle of its line', () => {
    expect(placeLabels([label('a', [0, 0], [0, 200])], [], pointAt).get('a')).toBe(0.5);
  });

  it('moves apart two labels on one line, as a transition and its way back', () => {
    const there = label('there', [0, 0], [0, 120]);
    const back = label('back', [0, 120], [0, 0]);
    const places = placeLabels([there, back], [], pointAt);
    expect(places.get('there')).toBe(0.5);
    expect(boxAt(back, places.get('back')!).intersectsStrict(boxAt(there, 0.5))).toBe(false);
  });

  it('moves a label off a shape its middle would sit on', () => {
    const shape = new Box(-40, 90, 40, 130);
    const l = label('a', [0, 0], [0, 220]);
    const t = placeLabels([l], [shape], pointAt).get('a')!;
    expect(t).not.toBe(0.5);
    expect(boxAt(l, t).intersectsStrict(shape)).toBe(false);
  });

  it('takes the least crowded place when none is clear', () => {
    // A shape covering the whole line but its far end.
    const shape = new Box(-100, -10, 100, 150);
    const l = label('a', [0, 0], [0, 200]);
    expect(placeLabels([l], [shape], pointAt).get('a')).toBe(0.8);
  });

  it('places labels in the order given, the first keeping the middle', () => {
    const a = label('a', [-100, 50], [100, 50]);
    const b = label('b', [-100, 50], [100, 50]);
    const c = label('c', [-100, 50], [100, 50]);
    const places = placeLabels([a, b, c], [], pointAt);
    expect(places.get('a')).toBe(0.5);
    const boxes = [boxAt(a, places.get('a')!), boxAt(b, places.get('b')!), boxAt(c, places.get('c')!)];
    expect(boxes[0]!.intersectsStrict(boxes[1]!)).toBe(false);
    expect(boxes[0]!.intersectsStrict(boxes[2]!)).toBe(false);
    expect(boxes[1]!.intersectsStrict(boxes[2]!)).toBe(false);
  });
});
