/**
 * A diagram in the writing, in a real editor over the real stores. jsdom draws
 * nothing, so the export is a stand-in that records what it was asked to draw.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import { EditorContent } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { getExportBounds, type ExportData, type ExportOptions } from '../utils/exportUtils';

const h = vi.hoisted(() => ({
  draw: vi.fn<(data: ExportData, options: ExportOptions) => Promise<Blob>>(),
  paper: false,
  /** Who waits to hear that an equation is ready. */
  equations: new Set<() => void>(),
}));
vi.mock('../utils/equationLabel', async (original) => ({
  ...(await original<typeof import('../utils/equationLabel')>()),
  onEquationReady: (listener: () => void) => {
    h.equations.add(listener);
    return () => h.equations.delete(listener);
  },
}));
vi.mock('../utils/exportUtils', async (original) => ({
  ...(await original<typeof import('../utils/exportUtils')>()),
  exportToPng: h.draw,
}));
vi.mock('../paper/usePaperMode', async (original) => ({
  ...(await original<typeof import('../paper/usePaperMode')>()),
  usePaperModeActive: () => h.paper,
}));

import '../shapes/Rectangle';
import '../shapes/Group';
import { EmbeddedGroup } from '../tiptap/EmbeddedGroupExtension';
import { useCollaborationStore } from '../collaboration/collaborationStore';
import { DIAGRAMS_SETTLE_MS } from '../store/diagramSources';
import { useDocumentStore } from '../store/documentStore';
import { usePageStore } from '../store/pageStore';
import { useSessionStore } from '../store/sessionStore';
import { useThemeStore } from '../store/themeStore';
import type { Shape } from '../shapes/Shape';
import { device } from '../platform/device';
import { notifyBlobLoad } from '../storage/blobResolver';
import { GONE_AFTER_MS } from './useGroupImage';

const base = { rotation: 0, opacity: 1, locked: false, visible: true };
const rect = (id: string, extra: object = {}) =>
  ({ ...base, id, type: 'rectangle', x: 100, y: 50, width: 200, height: 100, fill: '#ffffff', stroke: '#000000', strokeWidth: 2, ...extra }) as unknown as Shape;
const group = (extra: object = {}) => ({ ...base, id: 'g', type: 'group', x: 0, y: 0, childIds: ['a'], name: 'Order steps', ...extra }) as unknown as Shape;

function draw(...shapes: Shape[]) {
  useDocumentStore.setState({
    shapes: Object.fromEntries(shapes.map((shape) => [shape.id, shape])),
    shapeOrder: shapes.map((shape) => shape.id).filter((id) => id !== 'a'),
  });
}

let editor: Editor;
let edits: number;
let urls: string[];
let released: string[];

function open(html = '<p>Before</p><div data-type="embedded-group" data-group-id="g" data-group-name="Its old name"></div><p>After</p>') {
  editor = new Editor({ extensions: [StarterKit, EmbeddedGroup], content: html });
  edits = 0;
  editor.on('transaction', ({ transaction }) => {
    if (transaction.docChanged) edits++;
  });
  return render(<EditorContent editor={editor} />);
}
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const picture = () => screen.queryByRole<HTMLImageElement>('img');

beforeEach(() => {
  vi.useFakeTimers();
  h.paper = false;
  h.draw.mockReset().mockImplementation(async (data, options) => {
    if (!getExportBounds(data, options.scope)) throw new Error('No shapes to export');
    return new Blob(['png']);
  });
  urls = [];
  released = [];
  vi.stubGlobal('URL', Object.assign(URL, {
    createObjectURL: () => urls[urls.push(`blob:${urls.length + 1}`) - 1],
    revokeObjectURL: (url: string) => released.push(url),
  }));
  usePageStore.setState({ pages: {}, pageOrder: [], activePageId: null });
  const page = usePageStore.getState().createPage('Canvas');
  usePageStore.getState().setActivePage(page);
  draw(rect('a'), rect('other'), group());
  useSessionStore.getState().clearSelection();
});

afterEach(() => {
  cleanup();
  editor.destroy();
  useThemeStore.setState({ resolvedTheme: 'light' });
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('a diagram in the writing', () => {
  it('is a picture of the whole group, by name, at its own size', async () => {
    open();
    await pass(0);
    expect(picture()!.src).toBe('blob:1');
    expect(picture()!.alt).toBe('Diagram: Order steps');
    // 200 by 100, its 2px outline, and 12 of room on each side.
    expect(picture()!.style.aspectRatio).toMatch(/^2\d\d \/ 1\d\d$/);
    const [data, options] = h.draw.mock.calls[0]!;
    expect(Object.keys(data.shapes).sort()).toEqual(['a', 'g']);
    expect(options).toMatchObject({ scope: 'selection', scale: 2, background: null, autoInk: 'black' });
  });

  it('changes when the diagram does, and shows the last picture until then', async () => {
    open();
    await pass(0);
    let finish!: (blob: Blob) => void;
    h.draw.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    act(() => useDocumentStore.getState().updateShape('a', { width: 300 } as Partial<Shape>));
    await pass(DIAGRAMS_SETTLE_MS);
    expect(h.draw).toHaveBeenCalledTimes(2);
    expect(picture()!.src).toBe('blob:1');
    expect(released).toEqual([]);

    await act(async () => finish(new Blob(['png'])));
    expect(picture()!.src).toBe('blob:2');
    expect(released).toEqual(['blob:1']);
  });

  it('isn’t drawn again for a change somewhere else', async () => {
    open();
    await pass(0);
    act(() => useDocumentStore.getState().updateShape('other', { x: 900 } as Partial<Shape>));
    await pass(DIAGRAMS_SETTLE_MS);
    expect(h.draw).toHaveBeenCalledTimes(1);
  });

  it('skips a drawing nobody wants by the time its turn comes', async () => {
    let finish!: (blob: Blob) => void;
    h.draw.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    open();
    await pass(0);
    for (const width of [300, 400, 500]) {
      act(() => useDocumentStore.getState().updateShape('a', { width } as Partial<Shape>));
      await pass(DIAGRAMS_SETTLE_MS);
    }
    expect(h.draw).toHaveBeenCalledTimes(1);
    await act(async () => finish(new Blob(['png'])));
    await pass(0);
    expect(h.draw).toHaveBeenCalledTimes(2);
    expect(h.draw.mock.calls[1]![0].shapes['a']).toMatchObject({ width: 500 });
  });

  it('never edits the document: opening one, or a change to its diagram, writes nothing', async () => {
    open();
    await pass(0);
    act(() => useDocumentStore.getState().updateShape('a', { width: 300 } as Partial<Shape>));
    await pass(DIAGRAMS_SETTLE_MS);
    expect(picture()!.src).toBe('blob:2');
    expect(edits).toBe(0);
    expect(editor.getHTML()).not.toContain('blob:');
  });

  it('uses light ink on the dark theme, and dark ink on paper whatever the theme', async () => {
    useThemeStore.setState({ resolvedTheme: 'dark' });
    const view = open();
    await pass(0);
    expect(h.draw.mock.lastCall![1].autoInk).toBe('white');
    view.unmount();
    h.paper = true;
    open();
    await pass(0);
    expect(h.draw.mock.lastCall![1].autoInk).toBe('black');
  });

  it('is drawn with fewer pixels when it’s very large', async () => {
    draw(rect('a', { width: 6000, height: 4000 }), group());
    open();
    await pass(0);
    const { scale } = h.draw.mock.calls[0]![1];
    expect(6000 * 4000 * scale * scale).toBeLessThanOrEqual(8_000_000);
    expect(scale).toBeGreaterThan(0.5);
  });

  it('is no longer than a browser will draw', async () => {
    draw(rect('a', { width: 12000, height: 20 }), group());
    open();
    await pass(0);
    expect(12000 * h.draw.mock.calls[0]![1].scale).toBeLessThanOrEqual(8192);
  });

  it('is never the last diagram’s picture when an edit makes this one another’s', async () => {
    draw(rect('a'), group(), { ...group({ name: 'Another' }), id: 'h' } as Shape);
    open();
    await pass(0);
    expect(picture()!.src).toBe('blob:1');
    let finish!: (blob: Blob) => void;
    h.draw.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    act(() => void editor.chain().setNodeSelection(8).updateAttributes('embeddedGroup', { groupId: 'h' }).run());
    await pass(0);
    expect(screen.getByRole('img', { name: 'Diagram: Another' }).tagName).toBe('DIV');
    await act(async () => finish(new Blob(['png'])));
    expect(picture()!.src).toBe('blob:2');
  });

  it('is drawn again when an icon or a file’s preview it went without comes, even one that was missing', async () => {
    let here = false;
    h.draw.mockImplementationOnce(async (_data, options) => {
      options.onImagesMissing!([{ ready: () => here, loading: () => false }]);
      return new Blob(['png']);
    });
    open();
    await pass(0);
    expect(picture()!.src).toBe('blob:1');
    // Somebody else's.
    act(notifyBlobLoad);
    await pass(5000);
    expect(h.draw).toHaveBeenCalledTimes(1);
    here = true;
    act(notifyBlobLoad);
    await pass(0);
    expect(picture()!.src).toBe('blob:2');
    act(notifyBlobLoad);
    await pass(5000);
    expect(h.draw).toHaveBeenCalledTimes(2);
  });

  it('is drawn again when an equation on one of its shapes is ready, and then stops listening', async () => {
    let here = false;
    h.draw.mockImplementationOnce(async (_data, options) => {
      options.onImagesMissing!([{ ready: () => here, loading: () => !here, equation: true }]);
      return new Blob(['png']);
    });
    open();
    await pass(0);
    // Another one's.
    act(() => h.equations.forEach((tell) => tell()));
    await pass(0);
    expect(picture()!.src).toBe('blob:1');
    here = true;
    act(() => h.equations.forEach((tell) => tell()));
    await pass(0);
    expect(picture()!.src).toBe('blob:2');
    expect(h.equations.size).toBe(0);
  });

  it('is drawn again at once when what it went without came while it was being drawn', async () => {
    h.draw.mockImplementationOnce(async (_data, options) => {
      options.onImagesMissing!([{ ready: () => true, loading: () => false }]);
      return new Blob(['png']);
    });
    open();
    await pass(0);
    await pass(0);
    expect(picture()!.src).toBe('blob:2');
  });

  it('doesn’t keep the next one waiting for a drawing that never ends', async () => {
    draw(rect('a'), group(), { ...group({ name: 'Another' }), id: 'h' } as Shape);
    h.draw.mockImplementationOnce(() => new Promise(() => {}));
    open('<div data-type="embedded-group" data-group-id="g"></div><div data-type="embedded-group" data-group-id="h"></div>');
    await pass(0);
    expect(h.draw).toHaveBeenCalledTimes(1);
    await pass(5000);
    expect(screen.getByRole<HTMLImageElement>('img', { name: 'Diagram: Another' }).src).toBe('blob:1');
  });

  it('lets its picture go when the writing closes', async () => {
    const view = open();
    await pass(0);
    view.unmount();
    editor.destroy();
    await pass(0);
    expect(released).toEqual(['blob:1']);
  });
});

describe('the way to the diagram itself', () => {
  it('opens the canvas page it’s on, and selects it there', async () => {
    const second = usePageStore.getState().createPage('Canvas p.2');
    act(() => usePageStore.getState().setActivePage(second));
    expect(useDocumentStore.getState().shapes['g']).toBeUndefined();
    open();
    await pass(0);
    expect(picture()).not.toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Open diagram' }));
    await pass(50);
    expect(useDocumentStore.getState().shapes['g']).toBeDefined();
    expect(usePageStore.getState().activePageId).not.toBe(second);
    expect([...useSessionStore.getState().selectedIds]).toEqual(['g']);
  });

  it('isn’t a tap on the picture whose click lands on the button it brings up: that selects it', async () => {
    open();
    await pass(0);
    const button = screen.getByRole('button', { name: 'Open diagram' });
    fireEvent.pointerDown(picture()!);
    fireEvent.click(button, { detail: 1 });
    expect([...useSessionStore.getState().selectedIds]).toEqual([]);
    expect(editor.state.selection.toJSON()).toMatchObject({ type: 'node' });

    fireEvent.pointerDown(button);
    fireEvent.click(button, { detail: 1 });
    expect([...useSessionStore.getState().selectedIds]).toEqual(['g']);

    // That press was for that click only.
    useSessionStore.getState().clearSelection();
    fireEvent.click(button, { detail: 1 });
    expect([...useSessionStore.getState().selectedIds]).toEqual([]);
  });

  it('isn’t a tap on the picture after a press on the button that was let go elsewhere, either', async () => {
    open();
    await pass(0);
    const button = screen.getByRole('button', { name: 'Open diagram' });
    fireEvent.pointerDown(button);
    fireEvent.pointerDown(picture()!);
    fireEvent.click(button, { detail: 1 });
    expect([...useSessionStore.getState().selectedIds]).toEqual([]);
    expect(editor.state.selection.toJSON()).toMatchObject({ type: 'node' });
  });

  it('is a double-click too', async () => {
    open();
    await pass(0);
    fireEvent.doubleClick(picture()!);
    expect([...useSessionStore.getState().selectedIds]).toEqual(['g']);
  });
});

describe('when there is no picture to show', () => {
  it('says the group is gone, once it surely is, and shows it again after an undo', async () => {
    open();
    await pass(0);
    const { shapes, shapeOrder } = useDocumentStore.getState();
    act(() => useDocumentStore.getState().ungroupShape('g'));
    await pass(DIAGRAMS_SETTLE_MS);
    await pass(GONE_AFTER_MS - 1);
    expect(screen.queryByText(/no longer a group/)).toBeNull();
    await pass(1);
    // By the name the writing kept: the group's own went with it.
    expect(screen.getByText(/^Its old name is no longer a group on the canvas/)).toBeTruthy();
    expect(edits).toBe(0);

    act(() => useDocumentStore.setState({ shapes, shapeOrder }));
    await pass(DIAGRAMS_SETTLE_MS);
    expect(screen.queryByText(/no longer a group/)).toBeNull();
    expect(picture()).not.toBeNull();
  });

  it('waits for a shared document’s shapes to arrive before it says so', async () => {
    const before = useCollaborationStore.getState();
    useCollaborationStore.setState({ isActive: true, isAdopted: false });
    draw();
    open();
    await pass(0);
    await pass(10 * GONE_AFTER_MS);
    expect(screen.queryByText(/no longer a group/)).toBeNull();
    act(() => useCollaborationStore.setState({ isAdopted: true }));
    await pass(GONE_AFTER_MS);
    expect(screen.getByText(/no longer a group/)).toBeTruthy();
    useCollaborationStore.setState(before, true);
  });

  it('offers to take it out of the writing, where the writing can be edited', async () => {
    draw(rect('a'));
    open();
    await pass(0);
    editor.setEditable(false);
    await pass(GONE_AFTER_MS);
    expect(screen.getByText(/no longer a group/)).toBeTruthy();
    const remove = () => screen.queryByRole('button', { name: 'Remove it from the writing' });
    expect(remove()).toBeNull();
    act(() => editor.setEditable(true));
    await pass(GONE_AFTER_MS);
    fireEvent.click(remove()!);
    expect(editor.getHTML()).toBe('<p>Before</p><p>After</p>');
    // The button had the focus. Undo is the writing's now.
    await pass(50);
    expect(document.activeElement).toBe(editor.view.dom);
  });

  describe('taken out', () => {
    const diagram = (id: string) => `<div data-type="embedded-group" data-group-id="${id}"></div>`;
    /** Take out the one that's gone, then type a letter. What the writing holds: text, and the diagrams by id. */
    async function removeAndType(html: string, before = () => {}) {
      open(html);
      await pass(0);
      await pass(GONE_AFTER_MS);
      act(before);
      // The page stays where it is, wherever the caret is.
      editor.on('transaction', ({ transaction }) => expect(transaction.scrolledIntoView).toBe(false));
      fireEvent.click(screen.getByRole('button', { name: 'Remove it from the writing' }));
      act(() => editor.view.dispatch(editor.state.tr.insertText('x')));
      await pass(50);
      return editor.getJSON().content!.map((node) => node.attrs?.['groupId'] ?? node.content?.[0]?.text ?? '');
    }

    it('leaves the next diagram alone', async () => {
      const select = (at: number) => () => void editor.commands.setNodeSelection(at);
      expect(await removeAndType(`<p>Before</p>${diagram('gone')}${diagram('g')}<p>After</p>`, select(8))).toEqual(['Beforex', 'g', 'After']);
      cleanup();
      editor.destroy();
      // With no text to type in, it gets a line.
      expect(await removeAndType(`${diagram('gone')}${diagram('g')}`, select(0))).toEqual(['x', 'g']);
    });

    it('leaves the caret in the text it was in', async () => {
      const caret = () => void editor.commands.setTextSelection(3);
      expect(await removeAndType(`<p>Before</p><p>Then</p>${diagram('gone')}<p>After</p>`, caret)).toEqual(['Bexfore', 'Then', 'After']);
    });

    it('brings up no keyboard on a touch screen', async () => {
      const touch = vi.spyOn(device, 'isTouch').mockReturnValue(true);
      await removeAndType(`<p>Before</p>${diagram('gone')}<p>After</p>`);
      expect(document.activeElement).not.toBe(editor.view.dom);
      touch.mockRestore();
    });
  });

  it('says so when the group is hidden on the canvas', async () => {
    draw(rect('a'), group({ visible: false }));
    open();
    await pass(0);
    expect(screen.getByText('Order steps is hidden on the canvas, so there’s nothing to show here.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Open diagram' })).toBeTruthy();
    expect(h.draw).not.toHaveBeenCalled();
    act(() => useDocumentStore.getState().updateShape('g', { visible: true } as Partial<Shape>));
    await pass(DIAGRAMS_SETTLE_MS);
    expect(picture()!.src).toBe('blob:1');
  });

  it('says so when it couldn’t be drawn, and tries again when it changes', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.draw.mockRejectedValueOnce(new Error('no canvas'));
    open();
    await pass(0);
    expect(screen.getByText('Order steps couldn’t be drawn.')).toBeTruthy();
    act(() => useDocumentStore.getState().updateShape('a', { width: 300 } as Partial<Shape>));
    await pass(DIAGRAMS_SETTLE_MS);
    expect(picture()!.src).toMatch(/^blob:/);
    quiet.mockRestore();
  });
});
