/**
 * A `useAutoSave()` caller re-renders when the save status changes, not on
 * every edit (DSK-26). App calls it, so a re-render per edit re-rendered the
 * whole app on every frame of a drag.
 */
import { it, expect, vi, afterEach } from 'vitest';
import { act, render, cleanup } from '@testing-library/react';
import { useAutoSave } from './useAutoSave';
import { useDocumentStore } from '../store/documentStore';
import type { RectangleShape } from '../shapes/Shape';
import '../shapes/Rectangle';

const renders = vi.fn();
function Harness() {
  renders(useAutoSave().status);
  return null;
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it('re-renders as edits make a save pending, not once per edit', () => {
  vi.useFakeTimers();
  useDocumentStore.getState().clear();
  useDocumentStore.getState().addShape({
    id: 'r', type: 'rectangle', x: 0, y: 0, width: 10, height: 10, rotation: 0, opacity: 1,
    locked: false, visible: true, fill: '#fff', stroke: '#000', strokeWidth: 1, cornerRadius: 0,
  } as RectangleShape);
  render(<Harness />);
  renders.mockClear();
  // A drag: one geometry change a frame.
  for (let x = 1; x <= 30; x++) act(() => useDocumentStore.getState().updateShape('r', { x }));
  // Twice at most: the status turning 'pending', and the document turning unsaved.
  expect(renders.mock.calls.length).toBeLessThanOrEqual(2);
  expect(renders).toHaveBeenLastCalledWith('pending');
});
