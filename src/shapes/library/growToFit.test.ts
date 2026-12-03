/**
 * Classes and entities grow to fit their members (DSK-300): the update that
 * writes their content also writes the size it needs, grows the box from its
 * top-left corner, and never shrinks it.
 */
import { describe, expect, it } from 'vitest';
import { withGrowToFit, withGrowToFitUpdate, contentFit, fittedToContent } from './growToFit';
import type { LibraryShape } from '../Shape';
import type { UMLClassMember } from './umlClassShapes';

/** 0.6 of the size per character, 0.7 in bold. */
const measure = (text: string, font: string) =>
  text.length * Number(/(\d+(?:\.\d+)?)px/.exec(font)![1]) * (font.includes('bold') ? 0.7 : 0.6);
const member = (name: string): UMLClassMember => ({ name, type: 'string', visibility: '-', isStatic: false });
const attributes = (n: number) => Array.from({ length: n }, (_, i) => member(`a${i}`));

function shape(type: string, extra: Partial<LibraryShape> = {}): LibraryShape {
  return { id: 's', type, x: 100, y: 50, width: 160, height: 120, rotation: 0, customProperties: {}, ...extra } as unknown as LibraryShape;
}

/** The world position of the box's top-left corner. */
function topLeft(s: { x: number; y: number; width: number; height: number; rotation: number }) {
  const [dx, dy] = [-s.width / 2, -s.height / 2];
  return { x: s.x + dx * Math.cos(s.rotation) - dy * Math.sin(s.rotation), y: s.y + dx * Math.sin(s.rotation) + dy * Math.cos(s.rotation) };
}

describe('growing to fit', () => {
  it('writes the members and the size they need in one update', () => {
    const before = shape('uml-class');
    const props = { attributes: attributes(9) };
    const update = withGrowToFit(before, props, measure);
    expect(update.customProperties).toBe(props);
    expect(update.height).toBe(contentFit({ type: 'uml-class', customProperties: props }, measure)!.height);
    expect(update.height).toBeGreaterThan(120);
    // Wide enough already: the width stays.
    expect(update.width).toBe(160);
  });

  it('leaves a size-locked or locked shape its size, whatever it holds', () => {
    for (const lock of [{ lockedSize: true }, { locked: true }]) {
      const update = withGrowToFit(shape('uml-class', lock), { attributes: attributes(9) }, measure);
      expect(Object.keys(update)).toEqual(['customProperties']);
    }
    const lifeline = shape('lifeline', { lockedSize: true, width: 40 });
    expect(Object.keys(withGrowToFitUpdate(lifeline, { label: 'AVeryLongParticipantName' }, measure))).toEqual(['label']);
  });

  it('leaves the size alone while the content fits', () => {
    const update = withGrowToFit(shape('uml-class'), { attributes: attributes(2) }, measure);
    expect(Object.keys(update)).toEqual(['customProperties']);
  });

  it('never shrinks a box: a size someone chose stands', () => {
    const big = shape('uml-class', { width: 400, height: 500 });
    expect(Object.keys(withGrowToFit(big, { attributes: attributes(9) }, measure))).toEqual(['customProperties']);
    // Taller than needed but too narrow: only the width grows.
    const update = withGrowToFit(big, { attributes: [member('x'.repeat(90))] }, measure);
    expect(update.height).toBe(500);
    expect(update.width).toBeGreaterThan(400);
  });

  it.each([0, Math.PI / 2, Math.PI / 6, -2.5])('grows from the top-left corner, turned by %f', (rotation) => {
    const before = shape('uml-class', { rotation });
    const update = withGrowToFit(before, { attributes: [member('x'.repeat(40)), ...attributes(9)] }, measure);
    expect(update.width).toBeGreaterThan(160);
    expect(update.height).toBeGreaterThan(120);
    const after = { ...before, ...update } as LibraryShape;
    expect(topLeft(after).x).toBeCloseTo(topLeft(before).x, 9);
    expect(topLeft(after).y).toBeCloseTo(topLeft(before).y, 9);
  });

  it('grows an entity, and a weak entity', () => {
    const members = Array.from({ length: 8 }, (_, i) => ({ name: `c${i}`, type: 'text', isPrimaryKey: false }));
    for (const type of ['erd-entity', 'erd-weak-entity']) {
      const update = withGrowToFit(shape(type, { width: 140, height: 100 }), { members }, measure);
      expect(update.height).toBe(contentFit({ type, customProperties: { members } }, measure)!.height);
      expect(update.height).toBeGreaterThan(100);
    }
  });

  it('changes nothing but the custom properties of any other shape', () => {
    expect(Object.keys(withGrowToFit(shape('erd-relationship'), { attributes: attributes(40) }, measure))).toEqual(['customProperties']);
    expect(contentFit({ type: 'uml-package', customProperties: {} }, measure)).toBeNull();
  });
});

describe('fitting to content, the command', () => {
  const DEFAULT = { width: 160, height: 120 };

  it('grows a box smaller than its content, from its top-left corner', () => {
    const before = shape('uml-class', { rotation: Math.PI / 6 });
    const props = { attributes: [member('x'.repeat(40)), ...attributes(9)] };
    const update = fittedToContent({ ...before, customProperties: props }, DEFAULT, measure)!;
    expect([update.width, update.height]).toEqual([
      contentFit({ type: 'uml-class', customProperties: props }, measure)!.width,
      contentFit({ type: 'uml-class', customProperties: props }, measure)!.height,
    ]);
    const after = { ...before, ...update } as LibraryShape;
    expect(topLeft(after).x).toBeCloseTo(topLeft(before).x, 9);
    expect(topLeft(after).y).toBeCloseTo(topLeft(before).y, 9);
  });

  it('shrinks a box larger than its content, but not below a new one', () => {
    const big = shape('uml-class', { width: 500, height: 400, customProperties: { attributes: attributes(2) } });
    const update = fittedToContent(big, DEFAULT, measure)!;
    expect([update.width, update.height]).toEqual([160, 120]);
    const tall = shape('uml-class', { width: 500, height: 900, customProperties: { attributes: attributes(9) } });
    expect(fittedToContent(tall, DEFAULT, measure)!.height).toBe(
      contentFit({ type: 'uml-class', customProperties: { attributes: attributes(9) } }, measure)!.height,
    );
  });

  it('leaves a box that already fits, and any other shape', () => {
    const fitted = shape('uml-class', { width: 160, height: 120, customProperties: { attributes: attributes(2) } });
    expect(fittedToContent(fitted, DEFAULT, measure)).toBeNull();
    expect(fittedToContent(shape('erd-relationship', { width: 999 }), DEFAULT, measure)).toBeNull();
  });
});
