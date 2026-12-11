/**
 * The writing pages are part of the document (DSK-280): adding, renaming,
 * recolouring, reordering or deleting one saves the document like any other
 * edit. Before this, a local document lost such a change on reload unless
 * some other edit happened to save it.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { useAutoSave } from './useAutoSave';
import { usePersistenceStore } from '../store/persistenceStore';
import { useRichTextPagesStore } from '../store/richTextPagesStore';
import { withAutoSaveSuppressed } from '../store/autoSaveGuard';

function Harness() {
  useAutoSave();
  return null;
}

const pages = () => useRichTextPagesStore.getState();

beforeEach(() => {
  withAutoSaveSuppressed(() => {
    useRichTextPagesStore.setState({ pages: {}, pageOrder: [], activePageId: null });
    pages().createPage('One', undefined, 'p1');
    pages().createPage('Two', undefined, 'p2');
  });
});

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  vi.restoreAllMocks();
});

it('marks the document unsaved when a writing page is renamed, added, recoloured, moved or deleted', () => {
  const markDirty = vi.spyOn(usePersistenceStore.getState(), 'markDirty');
  render(<Harness />);

  pages().renamePage('p1', 'Overview');
  expect(markDirty).toHaveBeenCalledTimes(1);

  pages().createPage('Three', undefined, 'p3');
  pages().setPageColor('p2', '#ef4444');
  pages().movePages(['p3'], 0);
  pages().deletePage('p2');
  expect(markDirty).toHaveBeenCalledTimes(5);
});

it("leaves a page's text to the editor's own dirty flag, so typing keeps its save rhythm", () => {
  const markDirty = vi.spyOn(usePersistenceStore.getState(), 'markDirty');
  render(<Harness />);

  pages().updatePageContent('p1', '<p>typing</p>');
  expect(markDirty).not.toHaveBeenCalled();
});

it('does not when another page is opened, or when pages load', () => {
  const markDirty = vi.spyOn(usePersistenceStore.getState(), 'markDirty');
  render(<Harness />);

  pages().setActivePage('p2');
  withAutoSaveSuppressed(() =>
    pages().loadPages({ pages: pages().pages, pageOrder: ['p2', 'p1'], activePageId: 'p1' }),
  );
  expect(markDirty).not.toHaveBeenCalled();
});
