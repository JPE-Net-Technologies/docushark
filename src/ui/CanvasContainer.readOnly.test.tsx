/**
 * Nothing can be pasted or dropped onto a read-only canvas (a viewer's
 * document, or one moving to Trash). The real canvas, with its real paste and
 * drop handlers: a pasted diagram, a dropped file, a shape dragged from the
 * picker, a file dropped on the desktop app's window, and the viewport
 * importer the PDF viewer's "Send page to canvas" uses. Each added shapes to a
 * read-only document, which the relay then dropped.
 *
 * The blob pipeline is stubbed (jsdom has no IndexedDB), so a dropped file
 * embeds as it does in the app.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render } from '@testing-library/react';

vi.mock('../storage/uploadLimits', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../storage/uploadLimits')>()),
  uploadRejectionReason: async () => null,
}));
vi.mock('../services/FileIntegrityValidator', () => ({ validateFileIntegrity: async () => ({ valid: true }) }));
vi.mock('../services/ThumbnailGenerator', () => ({ generateThumbnail: async () => null }));
vi.mock('../storage/BlobStorage', () => ({ blobStorage: { saveBlob: async () => 'f'.repeat(64) } }));
const desktopDrop = vi.hoisted(() => ({ handler: null as null | ((event: unknown) => void) }));
vi.mock('../platform/fileDrop', () => ({
  fileDrop: {
    onFileDrop: async (handler: (event: unknown) => void) => {
      desktopDrop.handler = handler;
      return () => {
        desktopDrop.handler = null;
      };
    },
  },
}));

import '../shapes/registerBuiltInShapes';
import { CanvasContainer } from './CanvasContainer';
import { useDocumentStore } from '../store/documentStore';
import { useSessionStore } from '../store/sessionStore';
import { useNotificationStore } from '../store/notificationStore';
import { importFilesAtViewportCenter } from '../services/canvasImportSeam';
import { registerImportAdapter, unregisterImportAdapter, type ImportAdapter } from '../shapes/import/ImportAdapter';
import { DEFAULT_RECTANGLE, type Shape } from '../shapes/Shape';
import { setMovingToTrash } from '../store/movingToTrash';
import { setNotLive } from '../store/notLive';
import { closeDocument, OPEN_DOC_ID, openEditableDocument, openReadOnlyDocument, READ_ONLY_REASONS } from '../test/openDocument';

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

const rect = (id: string, x: number): Shape => ({ ...DEFAULT_RECTANGLE, id, type: 'rectangle', x, y: 0, width: 100, height: 60 }) as Shape;

/** Claims text that starts with "graph", as the Mermaid adapter claims its own. */
const graphAdapter: ImportAdapter = {
  id: 'fake-graph',
  label: 'Fake',
  canImport: (raw) => raw.trimStart().startsWith('graph'),
  import: () => Promise.resolve({ shapes: [rect('g1', 0), rect('g2', 200)] }),
};

// jsdom's Blob has no text(); a dropped diagram file is read with it.
if (typeof Blob.prototype.text !== 'function') {
  Blob.prototype.text = function text(this: Blob) {
    return new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.readAsText(this);
    });
  };
}

const shapeCount = () => useDocumentStore.getState().shapeOrder.length;

/** Let the import's promises settle, as a person waiting a moment would. */
async function settle() {
  await act(async () => {
    for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

let canvas: HTMLCanvasElement;

function mountCanvas() {
  const view = render(<CanvasContainer />);
  canvas = view.container.querySelector('canvas')!;
  return view;
}

function paste(text: string) {
  canvas.focus();
  const event = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', { value: { getData: () => text, files: [] } });
  document.dispatchEvent(event);
}

function dropOn(target: Element, data: { files?: File[]; shapeType?: string }) {
  const files = data.files ?? [];
  fireEvent.drop(target, {
    dataTransfer: {
      types: data.shapeType ? ['application/docushark-shape'] : ['Files'],
      files: Object.assign(files, { item: (i: number) => files[i] }),
      getData: (type: string) => (type === 'application/docushark-shape' ? data.shapeType ?? '' : ''),
    },
  });
}

const textFile = () => new File(['hello'], 'note.txt', { type: 'text/plain' });

beforeEach(() => {
  vi.stubGlobal('requestAnimationFrame', () => 1);
  vi.stubGlobal('cancelAnimationFrame', () => {});
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
    return stubContext(this) as unknown as RenderingContext;
  } as never);
  registerImportAdapter(graphAdapter);
  useDocumentStore.setState({ shapes: {}, shapeOrder: [] });
  useSessionStore.getState().clearSelection();
  useNotificationStore.getState().dismissAll();
});

afterEach(() => {
  cleanup();
  unregisterImportAdapter(graphAdapter.id);
  closeDocument();
  useDocumentStore.setState({ shapes: {}, shapeOrder: [] });
  useSessionStore.getState().clearSelection();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe.each(READ_ONLY_REASONS)('a read-only canvas (%s)', (why) => {
  beforeEach(() => openReadOnlyDocument(why));

  it('a pasted diagram adds nothing, and says why', async () => {
    mountCanvas();
    paste('graph TD; A-->B');
    await settle();
    expect(shapeCount()).toBe(0);
    const said = useNotificationStore.getState().notifications.map((n) => n.message);
    expect(said).toContain(
      {
        'view-only': 'This document is view only, so nothing can be added to it.',
        'moving-to-trash': 'This document is moving to Trash, so nothing can be added to it.',
        'moving-to-personal': 'This document is moving to Personal, so nothing can be added to it.',
        'moving-to-workspace': 'This document is moving to the workspace, so nothing can be added to it.',
        'not-here-yet':
          'This document isn’t fully on this device yet, so nothing can be added to it. You can edit it once your workspace can be reached.',
        'content-lost': 'The workspace has lost this document’s content, so nothing can be added to it. You can edit it once a copy has been put back.',
      }[why],
    );
  });

  it('a dropped file adds nothing', async () => {
    const view = mountCanvas();
    dropOn(view.container.firstElementChild!, { files: [textFile()] });
    await settle();
    expect(shapeCount()).toBe(0);
  });

  it('a shape dragged from the picker adds nothing', async () => {
    const view = mountCanvas();
    dropOn(view.container.firstElementChild!, { shapeType: 'rectangle' });
    await settle();
    expect(shapeCount()).toBe(0);
  });

  it("a file dropped on the desktop app's window adds nothing", async () => {
    mountCanvas();
    await settle();
    expect(desktopDrop.handler).not.toBeNull();
    desktopDrop.handler!({ files: [{ fileName: 'note.txt', bytes: [104, 105] }], position: { x: 10, y: 10 } });
    await settle();
    expect(shapeCount()).toBe(0);
  });

  it('a desktop drop of a diagram and a file says why once', async () => {
    mountCanvas();
    await settle();
    const graph = Array.from(new TextEncoder().encode('graph TD; A-->B'));
    desktopDrop.handler!({
      files: [
        { fileName: 'flow.mmd', bytes: graph },
        { fileName: 'note.txt', bytes: [104, 105] },
      ],
      position: { x: 10, y: 10 },
    });
    await settle();
    expect(shapeCount()).toBe(0);
    const said = useNotificationStore.getState().notifications.map((n) => n.message);
    expect(said.filter((m) => m.includes('so nothing can be added to it'))).toHaveLength(1);
  });

  it("the PDF viewer's Send page to canvas adds nothing", async () => {
    mountCanvas();
    let imported = true;
    await act(async () => {
      imported = await importFilesAtViewportCenter([new File(['png'], 'page-1.png', { type: 'image/png' })]);
    });
    expect(imported).toBe(false);
    expect(shapeCount()).toBe(0);
  });
});

describe('a label being typed when the document turns read-only', () => {
  beforeEach(() => openEditableDocument());
  const labelOf = (id: string) => (useDocumentStore.getState().shapes[id] as { label?: string }).label ?? '';

  it.each([
    // A moment after opening, when the workspace turns out to be out of reach:
    // it's kept, as everything drawn in that moment is.
    ['isn’t fully here yet: kept', () => setNotLive(OPEN_DOC_ID, 'not-here-yet'), 'half a lab'],
    ['has lost its content: kept', () => setNotLive(OPEN_DOC_ID, 'content-lost'), 'half a lab'],
    // Trash has its copy of the document by then.
    ['is moving to Trash: dropped', () => setMovingToTrash(OPEN_DOC_ID, true), ''],
  ])('because it %s', (_, turnReadOnly, label) => {
    const view = mountCanvas();
    act(() => {
      useDocumentStore.getState().addShape(rect('r1', 0));
      useSessionStore.getState().startTextEdit('r1');
    });
    fireEvent.change(view.container.querySelector('textarea')!, { target: { value: 'half a lab' } });
    act(turnReadOnly);
    expect(labelOf('r1')).toBe(label);
    expect(view.container.querySelector('textarea')).toBeNull();
    expect(useSessionStore.getState().editingTextId).toBeNull();
    expect(useSessionStore.getState().activeTool).toBe('pan');
  });
});

describe('an editable canvas (the same paths, for contrast)', () => {
  beforeEach(() => openEditableDocument());

  it('a pasted diagram is added', async () => {
    mountCanvas();
    paste('graph TD; A-->B');
    await settle();
    expect(shapeCount()).toBe(2);
  });

  it('Import diagram… offers every kind of diagram there is an importer for, and adds the one picked', async () => {
    let offered = '';
    vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function (this: HTMLInputElement) {
      offered = this.accept;
      Object.defineProperty(this, 'files', { value: [new File(['graph TD; A-->B'], 'flow.mmd')] });
      this.dispatchEvent(new Event('change'));
    });
    mountCanvas();
    window.dispatchEvent(new CustomEvent('docushark:import-diagram'));
    await settle();
    expect(offered.split(',').sort()).toEqual(['.drawio', '.excalidraw', '.mermaid', '.mmd']);
    expect(shapeCount()).toBe(2);
  });

  it('a dropped file, a dragged shape and a desktop drop are added', async () => {
    const view = mountCanvas();
    dropOn(view.container.firstElementChild!, { files: [textFile()] });
    await settle();
    expect(shapeCount()).toBe(1);
    dropOn(view.container.firstElementChild!, { shapeType: 'rectangle' });
    await settle();
    expect(shapeCount()).toBe(2);
    desktopDrop.handler!({ files: [{ fileName: 'note.txt', bytes: [104, 105] }], position: { x: 10, y: 10 } });
    await settle();
    expect(shapeCount()).toBe(3);
  });

  it('a desktop drop of a diagram and a file adds both', async () => {
    mountCanvas();
    await settle();
    const graph = Array.from(new TextEncoder().encode('graph TD; A-->B'));
    desktopDrop.handler!({
      files: [
        { fileName: 'flow.mmd', bytes: graph },
        { fileName: 'note.txt', bytes: [104, 105] },
      ],
      position: { x: 10, y: 10 },
    });
    await settle();
    expect(shapeCount()).toBe(3);
  });

  it('Send page to canvas adds the page', async () => {
    mountCanvas();
    let imported = false;
    await act(async () => {
      imported = await importFilesAtViewportCenter([new File(['png'], 'page-1.png', { type: 'image/png' })]);
    });
    expect(imported).toBe(true);
    expect(shapeCount()).toBe(1);
  });
});
