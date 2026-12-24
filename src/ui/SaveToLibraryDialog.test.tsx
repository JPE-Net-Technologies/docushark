/**
 * The Save to library dialog sits beside the canvas all the time, closed. It
 * drew its preview there too, while rendering, on every change to a selected
 * shape. A browser that wouldn't let the canvas be read back threw, and the
 * throw took the whole app down: selecting a shape labelled with an equation
 * was enough.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { SaveToLibraryDialog } from './SaveToLibraryDialog';
import { useCustomShapeLibraryStore } from '../store/customShapeLibraryStore';
import { useDocumentStore } from '../store/documentStore';
import { useSessionStore } from '../store/sessionStore';
import { blobStorage } from '../storage/BlobStorage';
import type { RectangleShape } from '../shapes/Shape';
import { generateReadyThumbnail } from '../utils/shapeSerializer';
import '../shapes/Rectangle';

vi.mock('../utils/shapeSerializer', async (original) => {
  const real = await original<typeof import('../utils/shapeSerializer')>();
  return { ...real, generateReadyThumbnail: vi.fn(real.generateReadyThumbnail) };
});

const PREVIEW = 'data:image/png;base64,UFJFVklFVw==';
const rect: RectangleShape = {
  id: 'r', type: 'rectangle', x: 50, y: 40, width: 100, height: 80, rotation: 0, opacity: 1,
  locked: false, visible: true, fill: '#4a90d9', stroke: '#2c5282', strokeWidth: 2, cornerRadius: 0,
};

let readBack: ReturnType<typeof vi.spyOn>;
const refuse = () => {
  throw new DOMException('Tainted canvases may not be exported.', 'SecurityError');
};

beforeEach(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
    () => new Proxy({}, { get: () => () => ({ width: 1 }), set: () => true }) as unknown as null,
  );
  readBack = vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue(PREVIEW);
  useDocumentStore.setState({ shapes: { r: rect }, shapeOrder: ['r'] });
  useSessionStore.setState({ selectedIds: new Set(['r']) });
  useCustomShapeLibraryStore.setState({
    isInitialized: true,
    itemsCache: {},
    libraries: [{ id: 'mine', name: 'Mine', itemCount: 0, createdAt: 0, modifiedAt: 0 } as never],
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useSessionStore.setState({ selectedIds: new Set() });
  useDocumentStore.setState({ shapes: {}, shapeOrder: [] });
});

/** A change to the selected shape, as a drag makes on every frame. */
const nudge = (x: number) => act(() => useDocumentStore.setState({ shapes: { r: { ...rect, x } } }));

describe('the Save to library preview', () => {
  it('draws nothing while the dialog is closed, so nothing there can fail', () => {
    readBack.mockImplementation(refuse);
    expect(() => render(<SaveToLibraryDialog isOpen={false} onClose={() => {}} />)).not.toThrow();
    nudge(51);
    nudge(52);
    expect(HTMLCanvasElement.prototype.getContext).not.toHaveBeenCalled();
  });

  it('shows while the dialog is open, and follows the shape', async () => {
    const { container, rerender } = render(<SaveToLibraryDialog isOpen onClose={() => {}} />);
    await waitFor(() => expect(container.querySelector('img')?.getAttribute('src')).toBe(PREVIEW));
    readBack.mockReturnValue(`${PREVIEW}#moved`);
    nudge(60);
    await waitFor(() => expect(container.querySelector('img')?.getAttribute('src')).toBe(`${PREVIEW}#moved`));

    rerender(<SaveToLibraryDialog isOpen={false} onClose={() => {}} />);
    readBack.mockClear();
    nudge(70);
    expect(readBack).not.toHaveBeenCalled();
  });

  it('never goes back to how the shape was, when that preview takes longer', async () => {
    let finish!: (preview: string) => void;
    vi.mocked(generateReadyThumbnail).mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    const { container } = render(<SaveToLibraryDialog isOpen onClose={() => {}} />);
    nudge(60);
    await waitFor(() => expect(container.querySelector('img')?.getAttribute('src')).toBe(PREVIEW));
    await act(async () => finish(`${PREVIEW}#before`));
    expect(container.querySelector('img')?.getAttribute('src')).toBe(PREVIEW);
  });

  it('gives way to an icon when the canvas can’t be read, and the shape still saves', async () => {
    readBack.mockImplementation(refuse);
    const saveShapeItem = vi.spyOn(blobStorage, 'saveShapeItem').mockResolvedValue(undefined as never);
    const onClose = vi.fn();
    const { container, getByPlaceholderText, getByRole } = render(<SaveToLibraryDialog isOpen onClose={onClose} />);
    await waitFor(() => expect(readBack).toHaveBeenCalled());
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('.save-to-library-preview-placeholder')).not.toBeNull();

    fireEvent.change(getByPlaceholderText('Enter a name for this shape'), { target: { value: 'Mass and energy' } });
    fireEvent.click(getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    const [item] = saveShapeItem.mock.calls[0]!;
    expect(item).toMatchObject({ name: 'Mass and energy', libraryId: 'mine' });
    expect(item).not.toHaveProperty('thumbnail');
  });
});
