/**
 * The save button beside the document's name follows a save as it happens,
 * and saves at once when pressed (DSK-203). It alone listens to the save, so a
 * save pulse doesn't re-render the name editor beside it (DSK-32).
 */
import { it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, act, fireEvent } from '@testing-library/react';
import { usePersistenceStore, AUTO_SAVE_DEBOUNCE } from '../store/persistenceStore';
import { useDocumentStore } from '../store/documentStore';
import { DocumentInfo } from './UnifiedToolbar';
import type { RectangleShape } from '../shapes/Shape';
import '../shapes/Rectangle';

const saveDocument = vi.fn(() => usePersistenceStore.setState({ isDirty: false, lastSavedAt: Date.now() }));

beforeEach(() => {
  vi.useFakeTimers();
  usePersistenceStore.setState({
    currentDocumentName: 'Plan', currentDocumentId: 'doc-1', autoSaveEnabled: true, isDirty: false, saveDocument,
  });
  useDocumentStore.getState().clear();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  saveDocument.mockClear();
});

it('follows a save as it happens, and saves at once when pressed', () => {
  const { container } = render(<DocumentInfo />);
  const label = () => container.querySelector('.document-status')!.getAttribute('aria-label');
  expect(label()).toMatch(/^All changes saved/);

  act(() =>
    useDocumentStore.getState().addShape({
      id: 'r', type: 'rectangle', x: 0, y: 0, width: 10, height: 10, rotation: 0, opacity: 1,
      locked: false, visible: true, fill: '#fff', stroke: '#000', strokeWidth: 1, cornerRadius: 0,
    } as RectangleShape)
  );
  expect(label()).toMatch(/^Unsaved changes/);
  act(() => vi.advanceTimersByTime(AUTO_SAVE_DEBOUNCE));
  expect(saveDocument).toHaveBeenCalledTimes(1);
  expect(label()).toMatch(/^All changes saved/);

  act(() => useDocumentStore.getState().updateShape('r', { x: 5 }));
  expect(label()).toMatch(/^Unsaved changes/);
  act(() => fireEvent.click(container.querySelector('.document-status')!));
  expect(saveDocument).toHaveBeenCalledTimes(2);
  expect(label()).toMatch(/^All changes saved/);
});
