/**
 * Where the use-case family's names sit (Shape Library Quality Review,
 * 2026-12, "seen, not fixed"): an actor's name below the figure, as UML
 * draws it, and a system boundary's name in its title bar. Both used to sit
 * in the middle of the shape: across the stick figure, wrapped to its 40px
 * width, and in the middle of the system, where its use cases go.
 */
import { describe, expect, it } from 'vitest';
import { Vec2 } from '../../math/Vec2';
import { createLibraryShapeHandler } from './LibraryShapeHandler';
import { umlUseCaseShapes } from './umlUseCaseShapes';
import type { LibraryShape } from '../Shape';

const definition = (type: string) => umlUseCaseShapes.find((d) => d.type === type)!;
const handlerOf = (type: string) => createLibraryShapeHandler(definition(type));

/** A new shape of `type` at (100, 200), with `overrides`. */
function make(type: string, overrides: Record<string, unknown> = {}): LibraryShape {
  return { ...handlerOf(type).create(new Vec2(100, 200), 'x'), ...overrides } as LibraryShape;
}

interface Drawn {
  text: string;
  x: number;
  y: number;
}

/**
 * Draw `shape` on a stand-in canvas that follows `translate`, `save` and
 * `restore` (the shapes here aren't rotated), recording each text with where
 * it lands on the page. Text measures 6px a character.
 */
function draw(shape: LibraryShape): Drawn[] {
  const drawn: Drawn[] = [];
  const state: Record<string, unknown> = {};
  let tx = 0;
  let ty = 0;
  const stack: Array<[number, number]> = [];
  const ctx = new Proxy(state, {
    get(target, prop: string) {
      if (prop in target) return target[prop];
      if (prop === 'measureText') return (text: string) => ({ width: text.length * 6 });
      if (prop === 'getLineDash') return () => [];
      if (prop === 'save') return () => void stack.push([tx, ty]);
      if (prop === 'restore') return () => void ([tx, ty] = stack.pop() ?? [0, 0]);
      if (prop === 'translate') {
        return (dx: number, dy: number) => {
          tx += dx;
          ty += dy;
        };
      }
      if (prop === 'fillText') return (text: string, x: number, y: number) => void drawn.push({ text, x: x + tx, y: y + ty });
      return () => {};
    },
    set(target, prop: string, value) {
      target[prop] = value;
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
  handlerOf(shape.type).render(ctx, shape);
  return drawn;
}

describe("an actor's name sits below the figure", () => {
  it('draws the name under the feet', () => {
    const actor = make('actor', { label: 'Customer' });
    const [line] = draw(actor);
    expect(line?.text).toBe('Customer');
    expect(line!.y).toBeGreaterThan(actor.y + actor.height / 2);
    // Just under them, not floating further down.
    expect(line!.y - (actor.y + actor.height / 2)).toBeLessThan(20);
  });

  it("wraps a long name at a readable width, not the figure's 40px", () => {
    const actor = make('actor', { label: 'Customer Service Agent' });
    expect(draw(actor).map((d) => d.text)).toEqual(['Customer Service', 'Agent']);
  });

  it('opens in-place editing below the figure', () => {
    const actor = make('actor', { label: 'Customer' });
    const target = handlerOf('actor').getLabelEditTarget!(actor)!;
    expect(target.worldRect.cy - target.worldRect.height / 2).toBeGreaterThan(actor.y + actor.height / 2);
    expect(target.worldRect.width).toBeGreaterThanOrEqual(120);
  });

  it('counts the name in an export, which would otherwise cut it off', () => {
    const actor = make('actor', { label: 'Customer' });
    const outside = handlerOf('actor').getOutsideTextBounds!(actor);
    expect(outside).not.toBeNull();
    expect(outside!.maxY).toBeGreaterThan(actor.y + actor.height / 2);
    expect(handlerOf('actor').getOutsideTextBounds!(make('actor', { label: '' }))).toBeNull();
  });

  it("takes its colour from what's behind the shape, not the shape's fill", () => {
    expect(handlerOf('actor').labelOnFill!(make('actor', { label: 'Customer' }))).toBe(false);
  });
});

describe("a system boundary's name sits in its title bar", () => {
  it('draws the name inside the 30px bar', () => {
    const boundary = make('system-boundary', { label: 'Online Shop' });
    const [line] = draw(boundary);
    const top = boundary.y - boundary.height / 2;
    expect(line?.text).toBe('Online Shop');
    expect(line!.y).toBeGreaterThan(top);
    expect(line!.y).toBeLessThan(top + 30);
  });

  it('opens in-place editing on the bar', () => {
    const boundary = make('system-boundary', { label: 'Online Shop' });
    const target = handlerOf('system-boundary').getLabelEditTarget!(boundary)!;
    expect(target.worldRect.height).toBe(30);
    expect(target.worldRect.cy).toBe(boundary.y - boundary.height / 2 + 15);
  });

  it('has no text outside itself', () => {
    expect(handlerOf('system-boundary').getOutsideTextBounds!(make('system-boundary', { label: 'Online Shop' }))).toBeNull();
  });
});

describe('a shape without a label box keeps the middle of its box', () => {
  it('the use case: name drawn, and edited, in the middle', () => {
    const useCase = make('use-case', { label: 'Pay' });
    const [line] = draw(useCase);
    expect(line).toMatchObject({ x: useCase.x, y: useCase.y });
    const target = handlerOf('use-case').getLabelEditTarget!(useCase)!;
    expect(target.worldRect).toEqual({ cx: useCase.x, cy: useCase.y, width: useCase.width, height: useCase.height });
  });
});
