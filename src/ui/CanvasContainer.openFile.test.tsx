/**
 * Opening a file from its card on the canvas. The press that opens it isn't
 * over when the file opens: a click still follows, and after a tap the
 * mousedown does too. The canvas took the keyboard back on each of them, so
 * Escape didn't close the file and Delete removed its card, behind the full
 * screen as well.
 *
 * The real canvas and its engine, with the events in the order a browser sends
 * them.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render } from '@testing-library/react';

// The file's bytes never arrive: what's tested is around it.
vi.mock('../storage/blobResolver', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../storage/blobResolver')>()),
  resolveBlobObjectUrl: () => new Promise(() => {}),
}));

import '../shapes/registerBuiltInShapes';
import { CanvasContainer } from './CanvasContainer';
import { DockedFileViewer } from './DockedFileViewer';
import { FileViewerHost } from './FileViewerHost';
import type { FileViewerMode } from './fileViewerMode';
import { useFileView } from './useFileView';
import { DEFAULT_FILE_SHAPE, type Shape } from '../shapes/Shape';
import { useDocumentStore } from '../store/documentStore';
import { useSessionStore } from '../store/sessionStore';
import { useUIPreferencesStore } from '../store/uiPreferencesStore';
import { closeDocument, openEditableDocument } from '../test/openDocument';

/** A 2D context that takes any call and draws nothing: jsdom has none. */
function stubContext(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
  const target = () => undefined;
  const stub: unknown = new Proxy(target, {
    get: (_target, prop) => {
      if (prop === 'canvas') return canvas;
      if (prop === 'measureText') return () => ({ width: 0, actualBoundingBoxAscent: 0, actualBoundingBoxDescent: 0 });
      if (prop === 'valueOf') return () => 0;
      if (prop === 'toString') return () => '';
      if (typeof prop === 'symbol' || prop === 'then') return undefined;
      return stub;
    },
    set: () => true,
    apply: () => stub,
  });
  return stub as CanvasRenderingContext2D;
}

/** A card big enough that every press here lands on it, wherever the camera looks. */
const card = {
  ...DEFAULT_FILE_SHAPE,
  id: 'f1',
  type: 'file',
  x: 0,
  y: 0,
  width: 100000,
  height: 100000,
  rotation: 0,
  opacity: 1,
  locked: false,
  visible: true,
  blobRef: 'a'.repeat(64),
  fileName: 'manual.txt',
  mimeType: 'text/plain',
  fileSize: 1,
  fileCategory: 'text',
} as unknown as Shape;

/** The canvas, with the open file as App shows it. */
function Page() {
  const view = useFileView();
  return (
    <div className="app-main">
      <CanvasContainer />
      {view?.placement && <DockedFileViewer file={view.file} fills={false} />}
      <FileViewerHost />
    </div>
  );
}

const canvas = () => document.querySelector('canvas')!;
const file = () => document.querySelector('.file-viewer-content');

/** A mousedown, with what the browser does for it unless the page says not to: it focuses what was pressed. */
function mouseDown() {
  if (fireEvent.mouseDown(canvas())) act(() => canvas().focus());
}

/** Press the canvas once. A finger's mouse events come only after it has lifted. */
function press(how: 'mouse' | 'finger') {
  const pointer = { pointerId: 1, isPrimary: true, button: 0, pointerType: how === 'mouse' ? 'mouse' : 'touch' };
  fireEvent.pointerDown(canvas(), pointer);
  if (how === 'mouse') mouseDown();
  fireEvent.pointerUp(canvas(), pointer);
  if (how === 'finger') mouseDown();
  fireEvent.mouseUp(canvas());
  fireEvent.click(canvas());
}

beforeEach(() => {
  vi.stubGlobal('requestAnimationFrame', () => 1);
  vi.stubGlobal('cancelAnimationFrame', () => {});
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
    return stubContext(this) as unknown as RenderingContext;
  } as never);
  openEditableDocument();
  useDocumentStore.setState({ shapes: { f1: card }, shapeOrder: ['f1'] });
  useUIPreferencesStore.getState().setDefaultLayout('relaxed');
  useSessionStore.getState().clearSelection();
  useSessionStore.getState().setRelaxedFocus('diagram');
});

afterEach(() => {
  cleanup();
  useSessionStore.getState().closeFileViewer();
  closeDocument();
  useUIPreferencesStore.getState().setFileViewerMode('docked');
  useDocumentStore.setState({ shapes: {}, shapeOrder: [] });
  useSessionStore.getState().clearSelection();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const presses = ['mouse', 'finger'] as const;

describe.each(presses)('a file opened from its card with a %s', (how) => {
  it.each<FileViewerMode>(['docked', 'floating', 'modal'])('has the keyboard when the presses are over: %s', (mode) => {
    useUIPreferencesStore.getState().setFileViewerMode(mode);
    render(<Page />);
    press(how);
    press(how);
    expect(file(), 'the card opened').not.toBeNull();
    expect(file()!.contains(document.activeElement)).toBe(true);

    fireEvent.keyDown(document.activeElement!, { key: 'Delete' });
    expect(useDocumentStore.getState().shapes['f1'], 'its card').toBeDefined();
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(file()).toBeNull();
  });

  it('leaves the keyboard to the canvas when that is pressed', () => {
    render(<Page />);
    press(how);
    press(how);
    press(how);
    expect(document.activeElement).toBe(canvas());
  });
});
