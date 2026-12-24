import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../shapes/Rectangle';
import '../shapes/Group';
import type { Shape } from '../shapes/Shape';
import { useDocumentStore } from '../store/documentStore';
import { useHistoryStore } from '../store/historyStore';
import { usePageStore } from '../store/pageStore';
import { useSessionStore } from '../store/sessionStore';
import { groupSelection, renameGroup, selectedGroup } from './groupCommands';

const rect = (id: string) =>
  ({ id, type: 'rectangle', x: 0, y: 0, width: 10, height: 10, rotation: 0, opacity: 1, locked: false, visible: true }) as unknown as Shape;
const shapes = () => useDocumentStore.getState().shapes;
const name = () => (shapes()['g'] as { name?: string }).name;
const select = (...ids: string[]) => useSessionStore.getState().select(ids);
const undo = () => useHistoryStore.getState().undo();
const canUndo = () => useHistoryStore.getState().canUndo();

beforeEach(() => {
  usePageStore.getState().reset();
  useDocumentStore.getState().clear();
  const page = usePageStore.getState().createPage('Canvas');
  usePageStore.getState().setActivePage(page);
  for (const id of ['a', 'b', 'c', 'd']) useDocumentStore.getState().addShape(rect(id));
  useDocumentStore.getState().groupShapes(['a', 'b'], 'g');
  useHistoryStore.setState({ pageHistory: {}, activePageId: page, isTracking: true });
  useSessionStore.getState().clearSelection();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('grouping the selection', () => {
  it('makes one group of it and selects that, in one step to undo', () => {
    select('c', 'g');
    const made = groupSelection()!;
    expect(shapes()[made.id]).toMatchObject({ type: 'group', childIds: ['g', 'c'] });
    expect(selectedGroup()?.id).toBe(made.id);
    undo();
    expect(shapes()[made.id]).toBeUndefined();
    expect(canUndo()).toBe(false);
  });

  it('leaves everything alone when there are not two shapes to group', () => {
    const before = shapes();
    for (const ids of [[], ['c'], ['a', 'b'], ['a', 'c']]) {
      select(...ids);
      expect(groupSelection()).toBeNull();
      expect(useSessionStore.getState().getSelectedIds()).toEqual(ids);
    }
    expect(shapes()).toBe(before);
    expect(canUndo()).toBe(false);
  });
});

describe('naming a group', () => {
  it('is one step to undo, and an empty name takes the name away', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    renameGroup('g', '  Order steps ');
    expect(name()).toBe('Order steps');
    // A moment later: steps this close together are taken as one.
    vi.setSystemTime(Date.now() + 1000);
    renameGroup('g', ' ');
    expect(name()).toBeUndefined();
    undo();
    expect(name()).toBe('Order steps');
    undo();
    expect(name()).toBeUndefined();
  });

  it('is no step at all when the name is the same, or it isn’t a group', () => {
    renameGroup('g', '');
    renameGroup('c', 'A rectangle');
    renameGroup('gone', 'Nothing');
    expect(canUndo()).toBe(false);
    expect(shapes()['c']).not.toHaveProperty('name');
  });
});
