/**
 * No command can change a read-only document (a viewer's, or one moving to
 * Trash), on any surface: the keys, the palette, the Tools grid and the menus
 * all read a command's `canExecute` and `execute` from the registry.
 *
 * Before, a read-only canvas relied on having no selection: the Pan tool can't
 * select. But Select all (Mod+A, the palette, the canvas menu) selects, and
 * then Delete, the arrow keys, Group, the align and layout commands all ran;
 * the `add.*` commands and Auto-layout canvas needed no selection at all. The
 * relay drops a viewer's writes, so those edits vanished.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../platform/opener', () => ({
  opener: { openDocs: vi.fn(async () => {}), openExternalUrl: vi.fn(async () => {}) },
}));

import '../shapes/registerBuiltInShapes';
import {
  createIconShapeAtCenter,
  createShapeAtCenter,
  dispatchKey,
  getAllCommands,
  getPaletteCommands,
  type Command,
} from './CommandRegistry';
import { useDocumentStore } from '../store/documentStore';
import { useSessionStore } from '../store/sessionStore';
import { closeDocument, openEditableDocument, openReadOnlyDocument } from '../test/openDocument';
import type { ConnectorShape, GroupShape, RectangleShape, Shape } from '../shapes/Shape';
import { DEFAULT_CONNECTOR } from '../shapes/Shape';

const box = (id: string, x: number, y: number): RectangleShape => ({
  id, type: 'rectangle', x, y, width: 40, height: 30, rotation: 0, opacity: 1, locked: false, visible: true,
  fill: '#ffffff', stroke: '#000000', strokeWidth: 1, cornerRadius: 0,
});

const group = (id: string, childIds: string[]): GroupShape =>
  ({ id, type: 'group', x: 0, y: 0, width: 0, height: 0, rotation: 0, opacity: 1, locked: false, visible: true, childIds }) as unknown as GroupShape;

const link = (id: string, from: string, to: string): ConnectorShape =>
  ({ ...DEFAULT_CONNECTOR, id, type: 'connector', x: 20, y: 15, x2: 200, y2: 115, startShapeId: from, endShapeId: to }) as ConnectorShape;

/** A page with loose shapes, a connector between two of them, and a group. */
function seedPage() {
  const shapes: Shape[] = [box('a', 0, 0), box('b', 200, 100), box('c', 400, 0), link('ab', 'a', 'b'), group('g', ['d', 'e'])];
  const nested: Shape[] = [box('d', 0, 300), box('e', 100, 300)];
  useDocumentStore.setState({
    shapes: Object.fromEntries([...shapes, ...nested].map((s) => [s.id, s])),
    shapeOrder: shapes.map((s) => s.id),
  });
}

const page = () => JSON.stringify({ shapes: useDocumentStore.getState().shapes, order: useDocumentStore.getState().shapeOrder });
const TOP_LEVEL = ['a', 'b', 'c', 'ab', 'g'];

/** The canvas on screen, as the add commands require (jsdom has no layout). */
let canvasRegion: HTMLElement;

beforeEach(() => {
  seedPage();
  useSessionStore.getState().clearSelection();
  canvasRegion = document.createElement('div');
  canvasRegion.dataset['focusRegion'] = 'canvas';
  canvasRegion.getClientRects = () => [new DOMRect(0, 0, 800, 600)] as unknown as DOMRectList;
  document.body.appendChild(canvasRegion);
});

afterEach(() => {
  canvasRegion.remove();
  closeDocument();
  useSessionStore.getState().clearSelection();
  useDocumentStore.setState({ shapes: {}, shapeOrder: [] });
});

/** The ids of the commands that changed the page when run with `selection`. */
function commandsThatEdit(selection: string[]): string[] {
  const changed: string[] = [];
  const before = page();
  for (const command of getAllCommands()) {
    if (command.reserved) continue;
    useSessionStore.getState().select(selection);
    // Every surface skips a command whose canExecute says no; run the rest.
    if (command.canExecute && !command.canExecute()) continue;
    command.execute();
    if (page() !== before) {
      changed.push(command.id);
      seedPage();
    }
  }
  return changed;
}

const key = (k: string, mods: Partial<KeyboardEventInit> = {}) =>
  new KeyboardEvent('keydown', { key: k, cancelable: true, ...mods });

describe.each(['view-only', 'moving-to-trash'] as const)('a read-only document (%s)', (why) => {
  beforeEach(() => openReadOnlyDocument(why));

  it('no command changes the page, whatever is selected', () => {
    expect(commandsThatEdit(TOP_LEVEL)).toEqual([]);
    expect(commandsThatEdit(['g'])).toEqual([]);
    expect(commandsThatEdit([])).toEqual([]);
  });

  it('Select all, then Delete or Backspace, deletes nothing', () => {
    expect(dispatchKey(key('a', { ctrlKey: true }), 'canvas')).toBe(true);
    expect(useSessionStore.getState().getSelectedIds()).toHaveLength(TOP_LEVEL.length);
    const before = page();
    dispatchKey(key('Delete'), 'canvas');
    dispatchKey(key('Backspace'), 'canvas');
    expect(page()).toBe(before);
  });

  it('the palette offers no Add command, and running one adds nothing', () => {
    const palette = getPaletteCommands().filter((c) => c.id.startsWith('add.'));
    expect(palette.length).toBeGreaterThan(0);
    for (const command of palette) {
      expect(command.canExecute?.() ?? true, command.id).toBe(false);
      command.execute();
    }
    expect(useDocumentStore.getState().shapeOrder).toEqual(TOP_LEVEL);
  });

  it('an editing command run without asking canExecute first still edits nothing', () => {
    const before = page();
    for (const command of getAllCommands().filter((c) => c.edits)) {
      for (const selection of [TOP_LEVEL, ['g']]) {
        useSessionStore.getState().select(selection);
        command.execute();
      }
    }
    expect(page()).toBe(before);
  });

  it("the toolbar's shape and icon pickers add nothing (they call the helpers directly)", () => {
    createShapeAtCenter('rectangle');
    createIconShapeAtCenter('aws-lambda');
    expect(useDocumentStore.getState().shapeOrder).toEqual(TOP_LEVEL);
  });

  it('reading still works: select, copy, copy style, select connected, zoom', () => {
    const runnable = (id: string) => {
      const command = getAllCommands().find((c) => c.id === id) as Command;
      return command.canExecute ? command.canExecute() : true;
    };
    useSessionStore.getState().select(['a']);
    for (const id of ['edit.selectAll', 'edit.copy', 'edit.copyStyle', 'arrange.selectConnected', 'view.zoomToFit', 'view.zoomTo100', 'edit.clearSelection']) {
      expect(runnable(id), id).toBe(true);
    }
  });
});

describe('every editing command declares it, so the registry can gate it', () => {
  // A new command in the Editing category that changes the document must set
  // `edits`; these five only select or copy.
  const READS = ['edit.selectAll', 'edit.clearSelection', 'edit.copy', 'edit.copyStyle', 'arrange.selectConnected'];

  it('the Editing category is all `edits`, but for what only reads', () => {
    const undeclared = getAllCommands()
      .filter((c) => c.category === 'Editing' && !c.reserved && !READS.includes(c.id) && c.edits !== true)
      .map((c) => c.id);
    expect(undeclared).toEqual([]);
    for (const id of READS) expect(getAllCommands().find((c) => c.id === id)?.edits, id).toBeUndefined();
  });
});

describe('an editable document (the same commands, for contrast)', () => {
  beforeEach(() => openEditableDocument());

  it('the editing commands change the page', () => {
    const edited = commandsThatEdit(TOP_LEVEL);
    for (const id of ['add.rectangle', 'edit.delete', 'align.left', 'edit.group', 'arrange.autoLayoutCanvasTB']) {
      expect(edited, id).toContain(id);
    }
    expect(commandsThatEdit(['g'])).toContain('edit.ungroup');
  });

  it('the pickers add', () => {
    createShapeAtCenter('rectangle');
    createIconShapeAtCenter('aws-lambda');
    expect(useDocumentStore.getState().shapeOrder).toHaveLength(TOP_LEVEL.length + 2);
  });

  it('Select all, then Delete, deletes', () => {
    dispatchKey(key('a', { ctrlKey: true }), 'canvas');
    dispatchKey(key('Delete'), 'canvas');
    expect(useDocumentStore.getState().shapeOrder).toEqual([]);
  });
});
