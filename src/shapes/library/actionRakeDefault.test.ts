/**
 * An action's Show Rake Symbol, while unset, reads in the Properties panel as
 * its default (`propertyDefault`), so the default has to be what the action is
 * drawn with: the rake on a call behaviour, none on the others. The panel used
 * to show the declared `true` for every action, rake or not. The rake is only
 * ever drawn on a call behaviour, and now only there does Show Rake take room
 * from the name: a simple action with it ticked wrapped its name early for a
 * rake it never drew.
 */
import { describe, expect, it } from 'vitest';
import { Vec2 } from '../../math/Vec2';
import { propertyDefault } from '../ShapeMetadata';
import { createLibraryShapeHandler } from './LibraryShapeHandler';
import { activityDiagramShapes } from './activityDiagramShapes';
import type { LibraryShape } from '../Shape';

const definition = activityDiagramShapes.find((d) => d.type === 'activity-action')!;
const showRake = definition.metadata.properties.find((p) => p.key === 'customProperties.showRake')!;
const handler = createLibraryShapeHandler(definition);

/**
 * Everything rendering `shape` does to a canvas, in order. The label engine
 * caches font metrics the first time it lays a name out, so the shape is drawn
 * once to warm it and the second, steady drawing is the one returned.
 */
function drawing(shape: LibraryShape): unknown[] {
  let calls: unknown[] = [];
  const ctx = new Proxy({} as Record<string, unknown>, {
    get(target, prop: string) {
      if (prop in target) return target[prop];
      if (prop === 'measureText') return (text: string) => ({ width: text.length * 6 });
      if (prop === 'getLineDash') return () => [];
      return (...args: unknown[]) => void calls.push([prop, ...args]);
    },
    set(target, prop: string, value) {
      calls.push(['set', prop, value]);
      target[prop] = value;
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
  handler.render(ctx, shape);
  calls = [];
  handler.render(ctx, shape);
  return calls;
}

/** A long name, so the room the rake takes from it shows in the drawing. */
const made = { ...handler.create(new Vec2(0, 0), 'a'), label: 'Validate the customer order' } as LibraryShape;
const action = (actionType: string, rake?: boolean) =>
  ({ ...made, customProperties: rake === undefined ? { actionType } : { actionType, showRake: rake } }) as LibraryShape;

describe('an action with Show Rake unset is drawn as its default says', () => {
  it.each(['simple', 'callBehavior', 'callOperation'])('%s', (actionType) => {
    const rake = propertyDefault(showRake, action(actionType)) as boolean;
    expect(drawing(action(actionType))).toEqual(drawing(action(actionType, rake)));
  });

  it('the default is the rake on a call behaviour, none on the others', () => {
    expect(['simple', 'callBehavior', 'callOperation'].map((t) => propertyDefault(showRake, action(t)))).toEqual([false, true, false]);
  });

  it('a call behaviour draws the rake, and makes room for it, unless it is turned off', () => {
    expect(drawing(action('callBehavior'))).not.toEqual(drawing(action('callBehavior', false)));
  });
});

describe('Show Rake changes nothing on an action that draws no rake', () => {
  it.each(['simple', 'callOperation'])('%s: ticked draws as unticked, the name keeping its room', (actionType) => {
    expect(drawing(action(actionType, true))).toEqual(drawing(action(actionType, false)));
  });
});
