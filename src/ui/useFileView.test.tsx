/**
 * The open file, as App and the page strip read it. App draws again whenever
 * this changes, and everything under it: moving the open file's own card did
 * that on every step of the drag.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import { DEFAULT_FILE_SHAPE, type Shape } from '../shapes/Shape';
import { useDocumentStore } from '../store/documentStore';
import { useSessionStore } from '../store/sessionStore';
import { readCanvasCovered, useFileView, type FileView } from './useFileView';

const card = {
  ...DEFAULT_FILE_SHAPE,
  id: 'f1',
  type: 'file',
  x: 0,
  y: 0,
  blobRef: 'a'.repeat(64),
  fileName: 'manual.pdf',
  mimeType: 'application/pdf',
  fileSize: 1,
  fileCategory: 'pdf',
  label: '',
  preview: { thumbnail: 'blob://b', pageCount: 12 },
} as unknown as Shape;

let draws = 0;
let view: FileView | null = null;
function Reader() {
  view = useFileView();
  draws += 1;
  return null;
}

const update = (change: object) => act(() => useDocumentStore.getState().updateShape('f1', change as Partial<Shape>));

beforeEach(() => {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 });
  useDocumentStore.setState({ shapes: { f1: card }, shapeOrder: ['f1'] });
  useSessionStore.getState().openFileViewer('f1');
  render(<Reader />);
  draws = 0;
});

afterEach(() => {
  cleanup();
  useSessionStore.getState().closeFileViewer();
  useDocumentStore.setState({ shapes: {}, shapeOrder: [] });
});

describe('the open file’s card', () => {
  it('can be moved, resized and coloured without drawing what reads the open file', () => {
    update({ x: 5 });
    update({ x: 10, y: 3 });
    update({ width: 300, height: 200 });
    update({ fill: '#ffffff' });
    expect(useDocumentStore.getState().shapes['f1']).toMatchObject({ x: 10, y: 3, width: 300, fill: '#ffffff' });
    expect(draws).toBe(0);
  });

  it('is described as it is now, whatever of it changes', () => {
    expect(view!.file).toMatchObject({ sourceId: 'f1', fileName: 'manual.pdf', preview: { pageCount: 12 } });
    expect(view!.file.onReplace, 'its contents can be replaced').toBeTypeOf('function');
    // Another file put in its place.
    update({ blobRef: 'c'.repeat(64), fileName: 'readings.csv', mimeType: 'text/csv', fileSize: 2, fileCategory: 'spreadsheet', preview: undefined });
    expect(view!.file).toMatchObject({ blobRef: 'c'.repeat(64), fileName: 'readings.csv', mimeType: 'text/csv', fileSize: 2, fileCategory: 'spreadsheet' });
    expect(view!.file.preview).toBeUndefined();
    update({ label: 'March' });
    expect(view!.file.label).toBe('March');
  });

  it('gives a command the canvas back as soon as it’s deleted, before anything is drawn', () => {
    act(() => useSessionStore.getState().setRelaxedFocus('split'));
    expect(readCanvasCovered()).toBe(true);
    act(() => {
      useDocumentStore.getState().deleteShape('f1');
      expect(readCanvasCovered()).toBe(false);
    });
  });
});
