/**
 * The app root installs autosave without listening to it (DSK-32). A save
 * cycle turns the status pending, saving, saved and idle, and flips the
 * document's unsaved flag and its saved time. App listening to any of that
 * re-rendered App, and the canvas under it, several times a save. The status
 * is read where it's shown, through `useAutoSave()`.
 */
import { it, expect, vi, afterEach } from 'vitest';
import { act, render, cleanup } from '@testing-library/react';
import { useAutoSave, useAutoSaveInstall } from './useAutoSave';
import { useDocumentStore } from '../store/documentStore';
import { usePersistenceStore, AUTO_SAVE_DEBOUNCE } from '../store/persistenceStore';
import type { RectangleShape } from '../shapes/Shape';
import '../shapes/Rectangle';

const rootRenders = vi.fn();
function Root() {
  useAutoSaveInstall();
  rootRenders();
  return null;
}

const statuses = vi.fn();
function Indicator() {
  statuses(useAutoSave().status);
  return null;
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('saves on the same schedule, and a whole save cycle never re-renders the root', () => {
  vi.useFakeTimers();
  const saveDocument = vi
    .spyOn(usePersistenceStore.getState(), 'saveDocument')
    .mockImplementation(() => usePersistenceStore.setState({ isDirty: false, lastSavedAt: Date.now() }));
  usePersistenceStore.setState({ autoSaveEnabled: true, isDirty: false });
  useDocumentStore.getState().clear();
  render(
    <>
      <Root />
      <Indicator />
    </>
  );
  rootRenders.mockClear();

  act(() =>
    useDocumentStore.getState().addShape({
      id: 'r', type: 'rectangle', x: 0, y: 0, width: 10, height: 10, rotation: 0, opacity: 1,
      locked: false, visible: true, fill: '#fff', stroke: '#000', strokeWidth: 1, cornerRadius: 0,
    } as RectangleShape)
  );
  expect(statuses).toHaveBeenLastCalledWith('pending');
  act(() => vi.advanceTimersByTime(AUTO_SAVE_DEBOUNCE - 1));
  expect(saveDocument).not.toHaveBeenCalled();
  act(() => vi.advanceTimersByTime(1));
  expect(saveDocument).toHaveBeenCalledTimes(1);
  expect(statuses).toHaveBeenLastCalledWith('saved');
  act(() => vi.advanceTimersByTime(2000));
  expect(statuses).toHaveBeenLastCalledWith('idle');

  expect(rootRenders).not.toHaveBeenCalled();
});
