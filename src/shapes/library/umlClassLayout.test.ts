/**
 * A class box lays out its compartments by their rows (DSK-300). A class was
 * split into three equal compartments whatever they held: members past a
 * compartment's end were dropped without a sign, an interface's halves did the
 * same, and an abstract class never drew its methods. One layout now serves the
 * text, the outline's dividers and the fit used when members are edited.
 */
import { describe, expect, it } from 'vitest';
import { Vec2 } from '../../math/Vec2';
import { createLibraryShapeHandler } from './LibraryShapeHandler';
import { umlClassShapes, type UMLClassMember } from './umlClassShapes';
import { classBoxNeededHeight, classContentOf, fitClassBox, layoutClassBox } from './umlClassLayout';
import { withPathRecording } from '../path/RecordedPath';
import type { LibraryShape } from '../Shape';

const member = (name: string, extra: Partial<UMLClassMember> = {}): UMLClassMember => ({
  name,
  type: 'string',
  visibility: '-',
  isStatic: false,
  ...extra,
});
const members = (n: number, prefix: string) => Array.from({ length: n }, (_, i) => member(`${prefix}${i}`));
const line = (m: UMLClassMember) => `${m.visibility} ${m.name}${m.type ? `: ${m.type}` : ''}`;
const definitionOf = (type: string) => umlClassShapes.find((d) => d.type === type)!;

/** A `type` shape as the library makes it, at the origin, with this content and size. */
function make(type: string, customProperties: Record<string, unknown>, size: { width?: number; height?: number } = {}): LibraryShape {
  const made = createLibraryShapeHandler(definitionOf(type)).create(new Vec2(0, 0), 'c') as LibraryShape;
  return { ...made, x: 0, y: 0, ...size, customProperties };
}

/** Draw `shape`'s text: what's written (y from the box's top) and the horizontal lines drawn (underlines). */
function draw(shape: LibraryShape) {
  const top = -shape.height / 2;
  const texts: Array<{ text: string; y: number; font: string; maxWidth: number | undefined }> = [];
  const lines: Array<{ y: number; from: number; to: number }> = [];
  let at: { x: number; y: number } | null = null;
  const state: Record<string, unknown> = {};
  const ctx = new Proxy(state, {
    get(target, prop: string) {
      if (prop in target) return target[prop];
      if (prop === 'measureText') return (text: string) => ({ width: text.length * 6 });
      if (prop === 'moveTo') return (x: number, y: number) => void (at = { x, y });
      if (prop === 'lineTo') {
        return (x: number, y: number) => {
          if (at && at.y === y) lines.push({ y: y - top, from: at.x, to: x });
          at = { x, y };
        };
      }
      if (prop === 'fillText') {
        return (text: string, _x: number, y: number, maxWidth?: number) =>
          void texts.push({ text, y: y - top, font: String(target['font']), maxWidth });
      }
      return () => {};
    },
    set(target, prop: string, value) {
      target[prop] = value;
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
  definitionOf(shape.type).customRender!(ctx, shape, {} as Path2D);
  return { texts, lines, y: (text: string) => texts.find((t) => t.text === text)!.y };
}

/** The dividers in a class box's outline, from the box's top. Without a shape: as the picker and the drag preview build it. */
function dividers(type: string, width: number, height: number, shape?: LibraryShape): number[] {
  const path = withPathRecording(() => definitionOf(type).pathBuilder(width, height, shape));
  const commands = path.commands!;
  const ys: number[] = [];
  commands.forEach((c, i) => {
    const next = commands[i + 1];
    if (c[0] === 'moveTo' && next?.[0] === 'lineTo' && c[2] === next[2] && c[1] === -width / 2 && next[1] === width / 2) {
      ys.push(c[2] + height / 2);
    }
  });
  return ys;
}

describe('a class box', () => {
  it('draws every member, however many, inside its own compartment', () => {
    const attributes = members(12, 'attr');
    const methods = members(6, 'op');
    const shape = make('uml-class', { className: 'Order', attributes, methods }, { width: 160, height: 120 });
    const drawn = draw(shape);
    const [attrTop, methodTop] = dividers('uml-class', 160, 120, shape);
    for (const a of attributes) {
      expect(drawn.y(line(a))).toBeGreaterThan(attrTop!);
      expect(drawn.y(line(a))).toBeLessThan(methodTop!);
    }
    for (const m of methods) {
      expect(drawn.y(line(m))).toBeGreaterThan(methodTop!);
      expect(drawn.y(line(m))).toBeLessThan(120);
    }
  });

  it('sizes each compartment to its rows', () => {
    const content = { className: 'Order', attributes: members(3, 'a'), methods: members(1, 'm') };
    const height = classBoxNeededHeight(classContentOf({ type: 'uml-class', customProperties: content })!);
    // A 30px name band, then 10px of padding plus 14.3px per row in each compartment.
    expect(height).toBeCloseTo(30 + (3 * 14.3 + 10) + (14.3 + 10));
    const shape = make('uml-class', content, { height });
    expect(dividers('uml-class', 160, height, shape)).toEqual([30, expect.closeTo(30 + 3 * 14.3 + 10)]);
  });

  it('shares spare height evenly, so an empty box reads much as before', () => {
    // A new class: the name band, then two compartments of 45.
    expect(dividers('uml-class', 160, 120, make('uml-class', {}))).toEqual([30, 75]);
    // A new interface is drawn exactly as it was: stereotype, name, then the body in halves.
    expect(dividers('uml-interface', 160, 140, make('uml-interface', {}))).toEqual([20, 45, 92.5]);
    // An enumeration: stereotype, name, then its values.
    expect(dividers('uml-enum', 140, 100, make('uml-enum', {}))).toEqual([20, 45]);
  });

  it('outlines an empty box of its kind when there is no shape: the picker and the drag preview', () => {
    expect(dividers('uml-class', 160, 120)).toEqual([30, 75]);
    expect(dividers('uml-abstract-class', 160, 120)).toEqual([20, 45, 82.5]);
  });

  it('scales a box smaller than its content down rather than leaving rows out', () => {
    const shape = make('uml-class', { attributes: members(12, 'a'), methods: members(6, 'm') }, { height: 120 });
    const layout = layoutClassBox(classContentOf(shape)!, 120);
    expect(layout.scale).toBeLessThan(1);
    const drawn = draw(shape);
    expect(drawn.texts.filter((t) => t.text.startsWith('- '))).toHaveLength(18);
    expect(Math.max(...drawn.texts.map((t) => t.y + layout.lineHeight / 2))).toBeLessThanOrEqual(120);
    // The member font scales with the box.
    expect(drawn.texts.find((t) => t.text === '- a0: string')!.font).toMatch(new RegExp(`^${layout.memberFont}px `));
  });

  it("draws an abstract class's methods, in a compartment of their own", () => {
    const methods = [member('area()', { visibility: '+', type: 'number' }), member('draw()', { visibility: '+', type: 'void' })];
    const shape = make('uml-abstract-class', { className: 'Shape', attributes: [member('name')], methods });
    const drawn = draw(shape);
    const [, , methodTop] = dividers('uml-abstract-class', shape.width, shape.height, shape);
    for (const m of methods) expect(drawn.y(line(m))).toBeGreaterThan(methodTop!);
    // Its name is italic.
    expect(drawn.texts.find((t) => t.text === 'Shape')!.font).toMatch(/^italic bold 14px /);
  });

  it.each(['uml-class', 'uml-interface', 'uml-abstract-class'])('%s underlines a static member', (type) => {
    const shape = make(type, { methods: [member('create()', { isStatic: true, visibility: '+', type: 'Order' })] });
    const drawn = draw(shape);
    const y = drawn.y('+ create(): Order');
    expect(drawn.lines.some((l) => l.y > y && l.y < y + 11 && l.to - l.from === '+ create(): Order'.length * 6)).toBe(true);
  });

  it('squeezes a row too long for its box rather than drawing past the edge', () => {
    const shape = make('uml-class', { attributes: [member('a'.repeat(80))] }, { width: 160 });
    const row = draw(shape).texts.find((t) => t.text.startsWith('- aaa'))!;
    expect(row.maxWidth).toBe(160 - 12);
  });
});

describe('fitting a class box', () => {
  /** A measurer that tells fonts apart: 0.6 of the size per character, 0.7 in bold. */
  const measure = (text: string, font: string) =>
    text.length * Number(/(\d+(?:\.\d+)?)px/.exec(font)![1]) * (font.includes('bold') ? 0.7 : 0.6);

  it('is tall enough for every row at full size', () => {
    const content = classContentOf({ type: 'uml-interface', customProperties: { attributes: members(5, 'a'), methods: members(9, 'm') } })!;
    const fit = fitClassBox(content, measure);
    expect(fit.height).toBe(Math.ceil(classBoxNeededHeight(content)));
    expect(layoutClassBox(content, fit.height).scale).toBe(1);
    expect(layoutClassBox(content, fit.height - 1).scale).toBeLessThan(1);
  });

  it('is wide enough for its longest row, inset at both ends', () => {
    const long = member('aVeryLongAttributeName', { type: 'Map<string, number>' });
    const content = classContentOf({ type: 'uml-class', customProperties: { className: 'A', attributes: [member('id'), long] } })!;
    expect(fitClassBox(content, measure).width).toBe(Math.ceil(line(long).length * 11 * 0.6 + 12));
  });

  it('is wide enough for its name, measured in bold, with a margin either side', () => {
    const content = classContentOf({ type: 'uml-class', customProperties: { className: 'AbstractSingletonProxyFactoryBean' } })!;
    expect(fitClassBox(content, measure).width).toBe(Math.ceil('AbstractSingletonProxyFactoryBean'.length * 14 * 0.7 + 20));
  });

  it('is wide enough for its stereotype', () => {
    const content = classContentOf({ type: 'uml-class', customProperties: { className: 'A', stereotype: 'a long stereotype name' } })!;
    expect(fitClassBox(content, measure).width).toBe(Math.ceil('«a long stereotype name»'.length * 11 * 0.6 + 20));
  });
});
