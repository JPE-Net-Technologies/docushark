/**
 * A cancelled canvas operation in a shared document (DSK-29). rollbackTo
 * undoes the operation's steps through the undo manager, which reverts this
 * user's changes and keeps Yjs's undo chain intact, then forgets them: nothing
 * to undo or redo, and the steps from before the operation still work.
 */
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { CanvasUndoController } from './CanvasUndoController';
import type { Shape } from '../shapes/Shape';

function setup() {
  const doc = new Y.Doc();
  const shapes = doc.getMap<Shape>('shapes:p');
  const order = doc.getArray<string>('shapeOrder:p');
  const origin = {};
  const controller = new CanvasUndoController();
  controller.setActivePage('p', shapes, order, origin);
  const edit = (x: number) => doc.transact(() => shapes.set('a', { id: 'a', x } as unknown as Shape), origin);
  return { shapes, controller, edit };
}

describe('CanvasUndoController.rollbackTo (DSK-29)', () => {
  it('drops a cancelled operation’s steps and keeps the ones before it', () => {
    const { shapes, controller, edit } = setup();
    edit(1); // an earlier action
    const mark = controller.mark()!;
    controller.closeStep();
    edit(5); // the drag
    edit(7);
    controller.rollbackTo(mark);

    expect(shapes.get('a')).toMatchObject({ x: 1 });
    expect(controller.canRedo()).toBe(false);
    // One step left, the earlier action: undoing it removes the shape.
    controller.undo();
    expect(shapes.get('a')).toBeUndefined();
    expect(controller.canUndo()).toBe(false);
  });

  it('leaves the stack alone when the operation captured nothing', () => {
    const { controller, edit } = setup();
    edit(1);
    const mark = controller.mark()!;
    controller.rollbackTo(mark);
    expect(controller.canUndo()).toBe(true);
  });
});
