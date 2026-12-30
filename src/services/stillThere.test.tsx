/** What takes a while to add doesn't land in the document or on the page that somebody has gone on to meanwhile, and says so. */
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { Editor as TiptapEditor, type Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// jsdom has no IndexedDB, and draws no previews. Storing a file takes as long as a test says.
const waiting = vi.hoisted(() => ({ on: Promise.resolve(), stored: 0 }));
vi.mock('../storage/uploadLimits', async (original) => ({ ...(await original<object>()), uploadRejectionReason: async () => null, assertUploadable: async () => {} }));
vi.mock('./FileIntegrityValidator', () => ({ validateFileIntegrity: async () => ({ valid: true }) }));
vi.mock('./ThumbnailGenerator', () => ({ generateThumbnail: async () => null }));
vi.mock('../storage/BlobStorage', () => ({ blobStorage: { saveBlob: async () => ((waiting.stored += 1), await waiting.on, 'f'.repeat(64)) } }));
vi.mock('../utils/imageUtils', async (original) => ({
  ...(await original<object>()),
  processImageForUpload: async (file: File) => (await waiting.on, { blob: file, name: file.name, originalSize: 1, processedSize: 1, wasResized: false }),
}));

import '../shapes/Rectangle';
import { CustomShapeTool } from '../engine/tools/CustomShapeTool';
import { registerImportAdapter, unregisterImportAdapter } from '../shapes/import/ImportAdapter';
import { DEFAULT_FILE_SHAPE, DEFAULT_RECTANGLE, type FileShape, type Shape } from '../shapes/Shape';
import type { CustomShapeItem } from '../storage/ShapeLibraryTypes';
import { useCustomShapeLibraryStore } from '../store/customShapeLibraryStore';
import { useDocumentStore } from '../store/documentStore';
import { useHistoryStore } from '../store/historyStore';
import { useNotificationStore } from '../store/notificationStore';
import { usePageStore } from '../store/pageStore';
import { usePersistenceStore } from '../store/persistenceStore';
import { useRichTextPagesStore } from '../store/richTextPagesStore';
import { useSessionStore } from '../store/sessionStore';
import { ResizableImage } from '../tiptap/ResizableImageExtension';
import { FileUploadButton } from '../ui/FileUploadButton';
import { GalleryUploadButton } from '../ui/GalleryUploadButton';
import { ImageUploadButton } from '../ui/ImageUploadButton';
import { TiptapEditorProvider } from '../ui/TiptapEditorContext';
import { replaceSelectedImageWithFile } from '../ui/proseImageActions';
import { serializeShapes } from '../utils/shapeSerializer';
import { importFiles, type ImportContext } from './FileImportService';
import { replaceFileContents } from './FileReplaceService';
import { importDiagramText, routeImportFiles, IMPORT_CHUNK_SIZE } from './importPipeline';
import { sameDocument } from './stillThere';

const store = () => usePersistenceStore.getState();
const drawn = () => Object.keys(useDocumentStore.getState().shapes);
const notices = () => useNotificationStore.getState().notifications.map((notice) => notice.message);
const pdf = (name: string) => new File(['%PDF-1.4'], name, { type: 'application/pdf' });
const context: ImportContext = {
  engine: {
    camera: { screenToWorld: (point) => point, getViewportCenter: () => ({ x: 0, y: 0 }) as never, zoomToFit: () => {} },
    spatialIndex: { insert: () => {} },
    requestRender: () => {},
  },
};
const box = (id: string): Shape => ({ ...DEFAULT_RECTANGLE, id, type: 'rectangle', x: 0, y: 0, width: 10, height: 10 }) as Shape;
const MOVED_ON = 'you had gone on to another page or document by then';

/** The files take until this is called. */
let arrive: () => void;
/** A document of this device, open. */
function openPersonal(name: string): string {
  store().newDocument(name);
  store().saveDocument();
  return store().currentDocumentId!;
}
beforeEach(() => {
  waiting.on = new Promise((resolve) => (arrive = resolve));
  waiting.stored = 0;
  useNotificationStore.setState({ notifications: [] });
  openPersonal('Plan');
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

/** What somebody goes on to: another document, or another page of this one. */
const goOn = {
  'another document': () => void openPersonal('Another'),
  'another diagram': () => usePageStore.getState().setActivePage(usePageStore.getState().createPage()),
};

describe.each(Object.entries(goOn))('%s is open by then', (_, goesOn) => {
  it('a dropped file isn’t added to it, nor the ones after it', async () => {
    const added = importFiles([pdf('tides.pdf'), pdf('chart.pdf')], { x: 0, y: 0 } as never, context);
    goesOn();
    arrive();
    const { shapeIds, errors } = await added;
    expect([shapeIds, errors.map(({ error }) => error), drawn(), notices()]).toEqual([[], [MOVED_ON, MOVED_ON], [], [`Failed to import file(s): ${MOVED_ON}`]]);
    expect(waiting.stored).toBe(1); // nor is the other one stored for nothing
  });

  it('of files that were dropped together, the first ones stay where they are, and nothing is selected here', async () => {
    arrive();
    const insert = vi.spyOn(context.engine.spatialIndex, 'insert').mockImplementationOnce(goesOn);
    const { shapeIds } = await importFiles([pdf('tides.pdf'), pdf('chart.pdf')], { x: 0, y: 0 } as never, context);
    expect([shapeIds.length, insert.mock.calls.length, drawn(), useSessionStore.getState().getSelectedIds()]).toEqual([1, 1, [], []]);
    expect(notices()).toEqual([`Imported 1 file(s), 1 failed: ${MOVED_ON}`]);
  });

  it('nor is a diagram, whether it’s being read or drawn', async () => {
    const shapes = Array.from({ length: IMPORT_CHUNK_SIZE + 5 }, (_, i) => box(`s${i}`));
    registerImportAdapter({ id: 'slow', label: 'Slow', canImport: (raw) => raw === 'slow', import: async () => (await waiting.on, { shapes: shapes.slice(0, 2) }) });
    registerImportAdapter({ id: 'large', label: 'Large', canImport: (raw) => raw === 'large', import: async () => ({ shapes }) });
    try {
      const read = importDiagramText('slow', context);
      goesOn();
      arrive();
      await read;
      expect([drawn(), notices()]).toEqual([[], [`Import failed: ${MOVED_ON}`]]);
      useNotificationStore.setState({ notifications: [] });
      const large = importDiagramText('large', context);
      while (drawn().length === 0) await Promise.resolve(); // the first lot of them, and then it waits for a frame
      goesOn();
      await large;
      expect([drawn(), notices()]).toEqual([[], [`Import failed: only ${IMPORT_CHUNK_SIZE} of ${shapes.length} shapes were added, as ${MOVED_ON}`]]);
    } finally {
      unregisterImportAdapter('slow');
      unregisterImportAdapter('large');
    }
  });

  it('nor does one that’s to be replaced change there, where it’s a copy', async () => {
    const file = { ...DEFAULT_FILE_SHAPE, id: 'file-1', type: 'file', x: 0, y: 0, blobRef: 'a'.repeat(64), fileName: 'old.pdf', fileCategory: 'pdf' } as unknown as Shape;
    useDocumentStore.getState().addShape(file);
    const replaced = replaceFileContents('file-1', pdf('new.pdf'));
    goesOn();
    useDocumentStore.getState().addShape(file);
    arrive();
    expect(await replaced).toEqual({ success: false, error: MOVED_ON });
    expect([(useDocumentStore.getState().shapes['file-1'] as FileShape).fileName, notices()]).toEqual(['old.pdf', [`Failed to replace file: ${MOVED_ON}`]]);
  });
});

it('a dropped file is added where it was dropped, and is undone alone', async () => {
  const added = importFiles([pdf('tides.pdf')], { x: 0, y: 0 } as never, context);
  useHistoryStore.getState().push('Add shape');
  useDocumentStore.getState().addShape(box('mine'));
  const later = Date.now() + 10_000; // what's done in the same moment is one step
  vi.spyOn(Date, 'now').mockReturnValue(later);
  arrive();
  const { shapeIds } = await added;
  expect([drawn(), useSessionStore.getState().getSelectedIds()]).toEqual([['mine', ...shapeIds], shapeIds]);
  useHistoryStore.getState().undo();
  expect(drawn()).toEqual(['mine']);
});

it('files that are dropped together are one step for Undo, however long each takes', async () => {
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => (now += 10_000));
  arrive();
  await importFiles([pdf('tides.pdf'), pdf('chart.pdf')], { x: 0, y: 0 } as never, context);
  expect(drawn().length).toBe(2);
  useHistoryStore.getState().undo();
  expect(drawn()).toEqual([]);
});

it('one that’s to be replaced can be deleted meanwhile: that’s said, and there’s nothing to undo', async () => {
  useDocumentStore.getState().addShape({ ...DEFAULT_FILE_SHAPE, id: 'file-1', type: 'file', x: 0, y: 0, blobRef: 'a'.repeat(64), fileName: 'old.pdf', fileCategory: 'pdf' } as unknown as Shape);
  const replaced = replaceFileContents('file-1', pdf('new.pdf'));
  useDocumentStore.getState().deleteShape('file-1');
  arrive();
  expect(await replaced).toEqual({ success: false, error: 'it was deleted meanwhile' });
  expect([useHistoryStore.getState().canUndo(), notices()]).toEqual([false, ['Failed to replace file: it was deleted meanwhile']]);
});

it.each([
  ['the diagram is read slowly', async () => (await waiting.on, 'graph TD'), async () => {}],
  ['the diagram is drawn slowly', async () => 'graph TD', () => waiting.on],
])('files that are dropped with a diagram are for the same page: %s', async (_, text, importing) => {
  registerImportAdapter({ id: 'slow', label: 'Slow', canImport: () => true, import: async () => (await importing(), { shapes: [box('slow')] }) });
  try {
    const plan = Object.assign(new File([''], 'plan.mmd'), { text }); // jsdom's can't be read
    const added = routeImportFiles([plan, pdf('tides.pdf')], { x: 0, y: 0 } as never, context);
    await Promise.resolve();
    goOn['another diagram']();
    arrive();
    await added;
    expect(drawn()).toEqual([]);
  } finally {
    unregisterImportAdapter('slow');
  }
});

describe('in the text', () => {
  const run = vi.fn(() => true);
  /** Whatever it's asked to do, it's asked in a chain that ends in `run`. */
  const chain: Record<string, unknown> = new Proxy({}, { get: (_, key) => (key === 'run' ? run : () => chain) });
  const editor = { chain: () => chain, isDestroyed: false, state: {} } as unknown as Editor;
  const image = () => new File(['x'], 'tide.png', { type: 'image/png' });
  beforeEach(() => {
    run.mockClear();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal('alert', (said: string) => useNotificationStore.getState().error(said));
  });
  afterEach(() => vi.unstubAllGlobals());

  const ways: Array<[string, string, () => Promise<unknown> | void]> = [
    ...([['an image', '“tide.png”', ImageUploadButton], ['a file', '“tide.png”', FileUploadButton], ['a gallery', 'The gallery', GalleryUploadButton]] as const).map(
      ([what, called, Button]): (typeof ways)[number] => [what, called, () => {
        const { container } = render(<TiptapEditorProvider value={editor}><Button /></TiptapEditorProvider>);
        fireEvent.change(container.querySelector('input')!, { target: { files: [image()] } });
      }],
    ),
    ['an image in the place of another', '“tide.png”', () => replaceSelectedImageWithFile(editor, image())],
  ];
  const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve)));

  it.each(ways)('%s is added to the page it was chosen for, and to no other', async (_, called, choose) => {
    void choose();
    arrive();
    await settle();
    expect([run.mock.calls.length, notices()]).toEqual([1, []]);
    for (const goesOn of [
      () => void openPersonal('Another'),
      () => useRichTextPagesStore.getState().setActivePage(useRichTextPagesStore.getState().createPage()),
    ]) {
      cleanup();
      waiting.on = new Promise((resolve) => (arrive = resolve));
      useNotificationStore.setState({ notifications: [] });
      void choose();
      await settle();
      act(goesOn);
      arrive();
      await settle();
      expect([run.mock.calls.length, notices()]).toEqual([1, [`${called} wasn’t added: ${MOVED_ON}.`]]);
    }
  });
});

it('nothing goes to an editor that the text no longer has', async () => {
  const editor = { chain: vi.fn(), isDestroyed: false, state: {} };
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const replacing = replaceSelectedImageWithFile(editor as unknown as Editor, new File(['x'], 'tide.png', { type: 'image/png' }));
  editor.isDestroyed = true; // as when a new document goes live
  arrive();
  await replacing;
  expect([editor.chain.mock.calls, notices()]).toEqual([[], ['“tide.png” wasn’t added: the text was opened again meanwhile. Add it once more.']]);
});

it('an image takes the place of the one it was chosen for, and of no other', async () => {
  const editor = new TiptapEditor({ extensions: [StarterKit, ResizableImage], content: '<img src="blob://a"><p>between</p><img src="blob://b">' });
  const images = () => {
    const at: Array<[number, string]> = [];
    editor.state.doc.descendants((node, pos) => void (node.type.name === 'image' && at.push([pos, node.attrs['src'] as string])));
    return at;
  };
  vi.spyOn(console, 'error').mockImplementation(() => {});
  arrive();
  const file = new File(['x'], 'tide.png', { type: 'image/png' });
  const [[first], [second]] = images() as [[number, string], [number, string]];
  editor.commands.setNodeSelection(first);
  let replacing = replaceSelectedImageWithFile(editor, file);
  editor.commands.setNodeSelection(second);
  await replacing;
  const replaced = images().map(([, src]) => src);
  expect([replaced[0]!.includes('f'.repeat(64)), replaced[1], notices()]).toEqual([true, 'blob://b', []]);

  editor.commands.setNodeSelection(images()[1]![0]);
  replacing = replaceSelectedImageWithFile(editor, file);
  editor.commands.deleteSelection();
  await replacing;
  expect([images().length, notices()]).toEqual([1, ['“tide.png” wasn’t added: the image that it was for is gone.']]);
  editor.destroy();
});

it('of two copies of a picture, the one that was chosen is replaced', async () => {
  const editor = new TiptapEditor({ extensions: [StarterKit, ResizableImage], content: '<img src="blob://a"><p>between</p><img src="blob://a">' });
  arrive();
  editor.commands.setNodeSelection(editor.state.doc.content.size - 1);
  const replacing = replaceSelectedImageWithFile(editor, new File(['x'], 'tide.png', { type: 'image/png' }));
  editor.commands.setTextSelection(3);
  await replacing;
  const content = editor.getJSON().content!;
  expect([content.length, content[0]!.attrs!['src'], content[2]!.attrs!['src'] !== 'blob://a', notices()]).toEqual([3, 'blob://a', true, []]);
  editor.destroy();
});

it('a shape of one’s own library is placed where it was clicked, or not at all', async () => {
  const item = { id: 'buoy', name: 'Buoy', shapeData: serializeShapes(['one'], { one: box('one') })! } as CustomShapeItem;
  vi.spyOn(useCustomShapeLibraryStore.getState(), 'loadItemData').mockImplementation(async () => (await waiting.on, item.shapeData));
  useCustomShapeLibraryStore.setState({ itemsCache: { buoy: item } });
  const ctx = { addShape: vi.fn(), pushHistory: vi.fn(), select: vi.fn(), setActiveTool: vi.fn(), requestRender: vi.fn(), spatialIndex: { insert: vi.fn() } };
  const place = () => new CustomShapeTool('buoy', 'Buoy').onPointerDown({ button: 'left', worldPoint: { x: 0, y: 0 } } as never, ctx as never);
  let placing = place();
  goOn['another diagram']();
  arrive();
  await placing;
  expect([ctx.addShape.mock.calls, ctx.pushHistory.mock.calls, notices()]).toEqual([[], [], [`“Buoy” wasn’t added: ${MOVED_ON}.`]]);
  placing = place();
  await placing;
  expect(ctx.addShape).toHaveBeenCalledTimes(1);
});

it('a new document is the same one once it’s saved, and one that’s loaded again', () => {
  store().newDocument('Fresh');
  let isSame = sameDocument();
  store().saveDocument();
  expect([store().currentDocumentId === null, isSame()]).toEqual([false, true]);
  const id = store().currentDocumentId!;
  store().newDocument('Another');
  expect(isSame()).toBe(false);
  store().loadDocument(id);
  isSame = sameDocument();
  useRichTextPagesStore.getState().loadPages(useRichTextPagesStore.getState().serialize());
  expect(isSame()).toBe(true);
});
