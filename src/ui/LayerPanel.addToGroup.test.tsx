/**
 * "Add to Group" in the Layers panel's menu (DSK-25): the right-clicked shape,
 * or the selection it's part of, joins a group in one undo step.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { LayerPanel } from './LayerPanel';
import { useDocumentStore } from '../store/documentStore';
import { useSessionStore } from '../store/sessionStore';
import { useHistoryStore } from '../store/historyStore';
import type { RectangleShape } from '../shapes/Shape';
import '../shapes/Rectangle';

function rect(id: string): RectangleShape {
  return {
    id, type: 'rectangle', x: 0, y: 0, width: 100, height: 60, rotation: 0, opacity: 1,
    locked: false, visible: true, fill: '#4a90d9', stroke: '#2c5282', strokeWidth: 2, cornerRadius: 0,
  };
}

beforeEach(() => {
  useDocumentStore.getState().clear();
  useHistoryStore.getState().clear();
  act(() => useSessionStore.getState().clearSelection());
  // Open groups outlive the panel (DSK-26): start each test with them folded.
  useSessionStore.setState({ expandedLayerGroups: new Set() });
  for (const id of ['r1', 'r2', 'r3', 'r4']) useDocumentStore.getState().addShape(rect(id));
  // r1 and r2 into a named group.
  useDocumentStore.getState().groupShapes(['r1', 'r2'], 'grp');
  useDocumentStore.getState().updateShape('grp', { name: 'Header' } as never);
});

afterEach(cleanup);

/** Open the panel, expand its groups, and right-click the row of shape `id`. */
function rightClickRow(id: string) {
  const { container } = render(<LayerPanel />);
  fireEvent.click(container.querySelector('.layer-panel-header')!);
  for (const expand of container.querySelectorAll('.layer-item-expand-btn')) fireEvent.click(expand);
  const row = [...container.querySelectorAll('.layer-item-id')].find((el) => id.startsWith(el.textContent ?? '-'))!
    .closest('[draggable]')!;
  fireEvent.contextMenu(row);
  return container.querySelector('.layer-context-menu') as HTMLElement;
}

const childIds = () => (useDocumentStore.getState().shapes['grp'] as unknown as { childIds: string[] }).childIds;

describe('Add to Group', () => {
  it('adds the right-clicked shape to the chosen group, in one undo step', () => {
    const push = vi.spyOn(useHistoryStore.getState(), 'push');
    const menu = rightClickRow('r3');
    fireEvent.click(within(menu).getByRole('button', { name: 'Header' }));
    expect(childIds()).toEqual(['r1', 'r2', 'r3']);
    expect(useDocumentStore.getState().shapeOrder).not.toContain('r3');
    // One undo step, taken before the move.
    expect(push).toHaveBeenCalledTimes(1);
    expect(push).toHaveBeenCalledWith('Add to group');
    push.mockRestore();
  });

  it('adds the whole selection when the right-clicked shape is part of it', () => {
    act(() => useSessionStore.getState().select(['r3', 'r4']));
    const push = vi.spyOn(useHistoryStore.getState(), 'push');
    const menu = rightClickRow('r4');
    fireEvent.click(within(menu).getByRole('button', { name: 'Header' }));
    expect(childIds()).toEqual(['r1', 'r2', 'r3', 'r4']);
    expect(push).toHaveBeenCalledTimes(1);
    push.mockRestore();
  });

  it('is not offered for a shape already in the only group', () => {
    const menu = rightClickRow('r1');
    expect(within(menu).queryByText('Add to Group')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Header' })).toBeNull();
  });
});
