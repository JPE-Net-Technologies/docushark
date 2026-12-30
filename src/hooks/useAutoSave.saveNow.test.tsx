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
import { cancelPendingAutoSave, flushAutoSaveNow, requestSaveNow } from '../store/autoSaveGuard';
import { usePageStore } from '../store/pageStore';
import { loadDocumentFromStorage, saveDocumentToStorage, usePersistenceStore } from '../store/persistenceStore';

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
  flushAutoSaveNow();
  expect(saveDocument).toHaveBeenCalledTimes(1);
  usePersistenceStore.setState({ isDirty: false });
  window.dispatchEvent(new Event('pagehide'));
  expect(saveDocument).toHaveBeenCalledTimes(1);
});

it('doesn’t save a document whose save was called off, as when it’s deleted', () => {
  const saveDocument = vi.fn();
  usePersistenceStore.setState({ saveDocument, autoSaveEnabled: true });
  render(<Harness />);
  usePageStore.setState((s) => ({ pageOrder: [...s.pageOrder] })); // a change
  cancelPendingAutoSave();
  expect(usePersistenceStore.getState().isDirty).toBe(true);
  flushAutoSaveNow();
  expect(saveDocument).not.toHaveBeenCalled();
});

it('saves the open document when Save now is requested', () => {
  const saveDocument = vi.fn();
  usePersistenceStore.setState({ saveDocument });
  usePersistenceStore.setState({ autoSaveEnabled: true });
  render(<Harness />);

  requestSaveNow();

  expect(saveDocument).toHaveBeenCalledTimes(1);
});

it('tries a save that failed again while its document is open, and never saves the next one for it', () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const store = usePersistenceStore.getState;
  usePersistenceStore.setState({ autoSaveEnabled: true });
  render(<Harness />);
  const make = (name: string) => {
    store().newDocument(name);
    store().saveDocument();
    return store().currentDocumentId!;
  };
  const kept = make('Kept');
  const mine = make('Mine');
  saveDocumentToStorage({ ...loadDocumentFromStorage(kept)!, modifiedAt: 1 });
  const write = Storage.prototype.setItem;
  let tries = 0;
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
    if (key.endsWith(mine)) {
      tries += 1;
      throw new DOMException('full', 'QuotaExceededError');
    }
    write.call(this, key, value);
  });
  usePageStore.getState().createPage(); // a change
  requestSaveNow();
  const triedOnce = tries;
  expect(triedOnce).toBeGreaterThan(0);

  store().loadDocument(kept);
  expect(tries).toBeGreaterThan(triedOnce);
  expect(store().currentDocumentId).toBe(kept);
  flushAutoSaveNow();
  window.dispatchEvent(new Event('pagehide'));
  window.dispatchEvent(new Event('beforeunload'));
  expect(loadDocumentFromStorage(kept)!.modifiedAt).toBe(1);
});
