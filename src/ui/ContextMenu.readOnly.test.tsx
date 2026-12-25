/**
 * The canvas menu on a selection of a read-only document (a viewer's, or one
 * moving to Trash). Select all, then a right-click, opened the full menu:
 * Delete, Group, Lock, Bring to Front, Routing, Auto-layout, Replace File and
 * the rest all changed the document, which the workspace then dropped. The
 * menu keeps what reads: Select connected, Copy style, Export, Save to Library.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';

const engine = vi.hoisted(() => ({ hasCanvasClipboard: vi.fn(() => true), requestPasteAt: vi.fn() }));
vi.mock('../engine/Engine', () => engine);

import '../shapes/registerBuiltInShapes';
import { ContextMenu } from './ContextMenu';
import { useDocumentStore } from '../store/documentStore';
import { useSessionStore } from '../store/sessionStore';
import { DEFAULT_CONNECTOR, DEFAULT_FILE_SHAPE, type ConnectorShape, type FileShape, type GroupShape, type RectangleShape, type Shape } from '../shapes/Shape';
import { setMovingToTrash } from '../store/movingToTrash';
import { closeDocument, OPEN_DOC_ID, openEditableDocument, openReadOnlyDocument } from '../test/openDocument';

const box = (id: string, x: number): RectangleShape => ({
  id, type: 'rectangle', x, y: 0, width: 40, height: 30, rotation: 0, opacity: 1, locked: false, visible: true,
  fill: '#ffffff', stroke: '#000000', strokeWidth: 1, cornerRadius: 0,
});
const group = (id: string, childIds: string[]): GroupShape =>
  ({ id, type: 'group', x: 0, y: 0, width: 0, height: 0, rotation: 0, opacity: 1, locked: false, visible: true, childIds }) as unknown as GroupShape;
const link = (id: string, from: string, to: string): ConnectorShape =>
  ({ ...DEFAULT_CONNECTOR, id, type: 'connector', x: 20, y: 15, x2: 200, y2: 15, startShapeId: from, endShapeId: to }) as ConnectorShape;
const file = (id: string): FileShape =>
  ({ ...DEFAULT_FILE_SHAPE, id, type: 'file', x: 600, y: 0, rotation: 0, opacity: 1, locked: false, visible: true, fileName: 'spec.pdf', blobRef: 'f'.repeat(64) }) as unknown as FileShape;

beforeEach(() => {
  const shapes: Shape[] = [box('a', 0), box('b', 200), link('ab', 'a', 'b'), group('g', ['d']), box('d', 400), group('h', ['c']), box('c', 500), file('f')];
  useDocumentStore.setState({
    shapes: Object.fromEntries(shapes.map((s) => [s.id, s])),
    shapeOrder: ['a', 'b', 'ab', 'g', 'h', 'f'],
  });
});

afterEach(() => {
  cleanup();
  closeDocument();
  useSessionStore.getState().clearSelection();
  useDocumentStore.setState({ shapes: {}, shapeOrder: [] });
});

const openMenu = (selection: string[]) => {
  useSessionStore.getState().select(selection);
  render(<ContextMenu x={10} y={10} world={{ x: 300, y: 200 }} onClose={vi.fn()} onExport={vi.fn()} onSaveToLibrary={vi.fn()} />);
};
const label = (text: string) => screen.queryByText(text, { selector: '.context-menu-label' });

/** What changes the document, from the menu on a selection. */
const EDITING = [
  'Group', 'Insert in writing', 'Add to Group', 'Remove from Group', 'Auto-layout', 'Bring to Front', 'Send to Back',
  'Paste here', 'Paste style', 'Routing', 'Lock', 'Delete',
];

describe.each(['view-only', 'moving-to-trash', 'not-here-yet'] as const)('the menu on a selection of a read-only document (%s)', (why) => {
  beforeEach(() => openReadOnlyDocument(why));

  // Everything but group h, so that "Add to Group" has a group to offer.
  it('after Select all: nothing that edits, and what reads', () => {
    openMenu(['a', 'b', 'ab', 'g', 'f', 'd']);
    for (const text of EDITING) expect(label(text), text).toBeNull();
    for (const text of ['Select connected', 'Copy style', 'Save to Library...', 'Export Selection...']) {
      expect(label(text), text).not.toBeNull();
    }
  });

  it('on a group: no Ungroup; on a file: no Replace File', () => {
    openMenu(['g']);
    expect(label('Ungroup')).toBeNull();
    cleanup();
    openMenu(['f']);
    expect(label('Replace File...')).toBeNull();
  });
});

// The menu follows the gate while it is open, not only when it opens: a menu
// opened on an editable document, which then turns read-only (a demotion, or a
// move to Trash starting), drops its editing items at once.
describe('a menu open when the document turns read-only', () => {
  beforeEach(() => openEditableDocument());

  it('keeps what reads, and drops what edits', () => {
    openMenu(['a', 'b', 'ab', 'g', 'f', 'd']);
    expect(label('Delete')).not.toBeNull();
    act(() => setMovingToTrash(OPEN_DOC_ID, true));
    for (const text of EDITING) expect(label(text), text).toBeNull();
    for (const text of ['Select connected', 'Copy style', 'Save to Library...', 'Export Selection...']) {
      expect(label(text), text).not.toBeNull();
    }
  });
});

describe('the menu on a selection of an editable document (for contrast)', () => {
  beforeEach(() => openEditableDocument());

  it('offers the editing items', () => {
    openMenu(['a', 'b', 'ab', 'g', 'f', 'd']);
    for (const text of EDITING) expect(label(text), text).not.toBeNull();
    cleanup();
    openMenu(['g']);
    expect(label('Ungroup')).not.toBeNull();
    cleanup();
    openMenu(['f']);
    expect(label('Replace File...')).not.toBeNull();
  });
});
