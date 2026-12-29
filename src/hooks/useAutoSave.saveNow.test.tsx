/**
 * Save now reaches the real save (DSK-203).
 *
 * The command registry saves through `requestSaveNow` in the autoSaveGuard
 * leaf, so the engine never imports this hook. That only works if the hook
 * registers its save when it installs, which this pins.
 */
import { it, expect, vi, afterEach } from 'vitest';
import { render, cleanup } from '@testing-library/react';
import { useAutoSave } from './useAutoSave';
import { requestSaveNow } from '../store/autoSaveGuard';
import { usePageStore } from '../store/pageStore';
import { usePersistenceStore } from '../store/persistenceStore';

function Harness() {
  useAutoSave();
  return null;
}

const { saveDocument: real } = usePersistenceStore.getState();
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  usePersistenceStore.setState({ saveDocument: real });
});

it('has nothing more to store after a save: putting the app away stores nothing', () => {
  const saveDocument = vi.fn();
  usePersistenceStore.setState({ saveDocument });
  usePersistenceStore.setState({ autoSaveEnabled: true, isDirty: false });
  render(<Harness />);
  usePageStore.setState((s) => ({ pageOrder: [...s.pageOrder] })); // a change
  requestSaveNow();
  expect(saveDocument).toHaveBeenCalledTimes(1);
  usePersistenceStore.setState({ isDirty: false });
  window.dispatchEvent(new Event('pagehide'));
  expect(saveDocument).toHaveBeenCalledTimes(1);
});

it('saves the open document when Save now is requested', () => {
  const saveDocument = vi.fn();
  usePersistenceStore.setState({ saveDocument });
  usePersistenceStore.setState({ autoSaveEnabled: true });
  render(<Harness />);

  requestSaveNow();

  expect(saveDocument).toHaveBeenCalledTimes(1);
});
