/**
 * What takes a while to add, such as a file that's stored first, isn't added to a
 * document that has begun to move to the workspace by then. The copy that's moved
 * was taken before, so it would be lost. It's said instead, and can be added after.
 */
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import type { Editor } from '@tiptap/core';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// jsdom has no IndexedDB, and draws no previews. Storing a file takes as long as a test says.
const waiting = vi.hoisted(() => ({ on: Promise.resolve() }));
vi.mock('../storage/uploadLimits', async (original) => ({ ...(await original<object>()), uploadRejectionReason: async () => null, assertUploadable: async () => {} }));
vi.mock('./FileIntegrityValidator', () => ({ validateFileIntegrity: async () => ({ valid: true }) }));
vi.mock('./ThumbnailGenerator', () => ({ generateThumbnail: async () => null }));
vi.mock('../storage/BlobStorage', () => ({ blobStorage: { saveBlob: async () => (await waiting.on, 'f'.repeat(64)) } }));
vi.mock('../utils/imageUtils', async (original) => ({
  ...(await original<object>()),
  processImageForUpload: async (file: File) => (await waiting.on, { blob: file, name: file.name, originalSize: 1, processedSize: 1, wasResized: false }),
}));

import '../shapes/Rectangle';
import { registerImportAdapter, unregisterImportAdapter } from '../shapes/import/ImportAdapter';
import { DEFAULT_FILE_SHAPE, DEFAULT_RECTANGLE, type Shape } from '../shapes/Shape';
import { useDocumentStore } from '../store/documentStore';
import { useHistoryStore } from '../store/historyStore';
import { useNotificationStore } from '../store/notificationStore';
import { usePersistenceStore } from '../store/persistenceStore';
import { useTransferStore } from '../store/transferStore';
import { FileUploadButton } from '../ui/FileUploadButton';
import { GalleryUploadButton } from '../ui/GalleryUploadButton';
import { ImageUploadButton } from '../ui/ImageUploadButton';
import { TiptapEditorProvider } from '../ui/TiptapEditorContext';
import { replaceSelectedImageWithFile } from '../ui/proseImageActions';
import { importFiles, type ImportContext } from './FileImportService';
import { replaceFileContents } from './FileReplaceService';
import { importDiagramText, IMPORT_CHUNK_SIZE } from './importPipeline';

const store = () => usePersistenceStore.getState();
const notices = () => useNotificationStore.getState().notifications.map((notice) => notice.message);
const pdf = (name: string) => new File(['%PDF-1.4'], name, { type: 'application/pdf' });
const image = () => new File(['x'], 'tide.png', { type: 'image/png' });
const context: ImportContext = {
  engine: {
    camera: { screenToWorld: (point) => point, getViewportCenter: () => ({ x: 0, y: 0 }) as never, zoomToFit: () => {} },
    spatialIndex: { insert: () => {} },
    requestRender: () => {},
  },
};
/** Whatever the editor of the text is asked to do, it's asked in a chain that ends in `run`. */
const run = vi.fn(() => true);
const chain: Record<string, unknown> = new Proxy({}, { get: (_, key) => (key === 'run' ? run : () => chain) });
const editor = { chain: () => chain, isDestroyed: false, state: {} } as unknown as Editor;
const press = (Button: typeof ImageUploadButton | typeof FileUploadButton | typeof GalleryUploadButton) => (): void => {
  const { container } = render(<TiptapEditorProvider value={editor}><Button /></TiptapEditorProvider>);
  fireEvent.change(container.querySelector('input')!, { target: { files: [image()] } });
};
/** What's in the document: its shapes, and how often something was put into its text. */
const content = () => JSON.stringify([useDocumentStore.getState().shapes, run.mock.calls.length]);
const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve)));
const beginToMove = () => act(() => useTransferStore.getState().begin(store().currentDocumentId!, 'to-relay'));
const WHY = 'This document is moving to the workspace, so nothing can be added to it.';

let arrive: () => void;
beforeEach(() => {
  waiting.on = new Promise((resolve) => (arrive = resolve));
  run.mockClear();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubGlobal('alert', (said: string) => useNotificationStore.getState().error(said));
  store().newDocument('Plan');
  const file = { ...DEFAULT_FILE_SHAPE, id: 'file-1', type: 'file', x: 0, y: 0, blobRef: 'a'.repeat(64), fileName: 'old.pdf', fileCategory: 'pdf' };
  useDocumentStore.getState().addShape(file as unknown as Shape);
  store().saveDocument();
  useNotificationStore.setState({ notifications: [] });
});
afterEach(() => {
  cleanup();
  useTransferStore.getState().reset();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each<[string, () => unknown]>([
  ['a file on the canvas', () => importFiles([pdf('tides.pdf')], { x: 0, y: 0 } as never, context)],
  ['a file in the place of another', () => replaceFileContents('file-1', pdf('new.pdf'))],
  ['an image', press(ImageUploadButton)],
  ['a file in the text', press(FileUploadButton)],
  ['a gallery', press(GalleryUploadButton)],
  ['an image in the place of another', () => replaceSelectedImageWithFile(editor, image())],
])('%s', async (_, add) => {
  const before = content();
  void add();
  await settle();
  beginToMove();
  arrive();
  await settle();
  expect([content(), useHistoryStore.getState().canUndo()]).toEqual([before, false]);
  expect(notices()).toEqual([expect.stringContaining(WHY)]);
  cleanup();
  act(() => useTransferStore.getState().reset());
  void add();
  await settle();
  expect(content()).not.toBe(before);
});

it('the rest of a large diagram', async () => {
  const shapes = Array.from({ length: IMPORT_CHUNK_SIZE + 5 }, (_, i) => ({ ...DEFAULT_RECTANGLE, id: `s${i}`, type: 'rectangle', x: 0, y: 0, width: 10, height: 10 }) as Shape);
  registerImportAdapter({ id: 'large', label: 'Large', canImport: (raw) => raw === 'large', import: async () => ({ shapes }) });
  const drawn = () => Object.keys(useDocumentStore.getState().shapes).length;
  try {
    const drawing = importDiagramText('large', context);
    while (drawn() === 1) await Promise.resolve(); // the first lot of them, and then it waits for a frame
    beginToMove();
    await drawing;
    expect([drawn(), notices()]).toEqual([1 + IMPORT_CHUNK_SIZE, [`Import failed: ${WHY}`]]);
  } finally {
    unregisterImportAdapter('large');
  }
});
