/**
 * A diagram in the writing, in the PDF. jsdom has no canvas, so the drawing is
 * a stand-in that records which shapes it was given.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { jsPDF, type ImageOptions } from 'jspdf';

const drawn = vi.hoisted(() => [] as string[][]);
const steps = vi.hoisted(() => [] as string[]);
vi.mock('../drawnImages', () => ({ imagesLoading: () => false, imagesLoaded: () => new Promise<void>((resolve) => setTimeout(() => resolve(void steps.push('icons and previews are here')))) }));
vi.mock('./diagramVectors', async (original) => ({
  ...(await original<typeof import('./diagramVectors')>()),
  prepareVectorFonts: async () => [],
  drawShapesAsVectors: () => void steps.push('drawn'),
}));
vi.mock('../exportUtils', async (original) => ({
  ...(await original<typeof import('../exportUtils')>()),
  exportToPng: async (data: { selectedIds: string[] }) => {
    drawn.push(data.selectedIds);
    return new Blob(['png'], { type: 'image/png' });
  },
}));

import '../../shapes/Rectangle';
import '../../shapes/Group';
import '../../shapes/Connector';
import { GROUP_PICTURE_PADDING } from '../../shapes/groupPicture';
import { DEFAULT_CONNECTOR, type Shape } from '../../shapes/Shape';
import { findGroup } from '../../store/diagramSources';
import { useDocumentStore } from '../../store/documentStore';
import { usePageStore } from '../../store/pageStore';
import { DEFAULT_PDF_OPTIONS } from '../../types/PDFExport';
import { getExportBounds } from '../exportUtils';
import { MeasureDoc } from './doc';
import { MM_PER_CSS_PX } from './images';
import { layOut } from './layout';

/** A jsPDF stand-in that draws: it keeps every image it's given. */
class DrawingDoc extends MeasureDoc {
  override readonly measuring: boolean = false;
  readonly images: ImageOptions[] = [];
  override addImage(options: ImageOptions): void {
    this.images.push(options);
  }
}

const base = { rotation: 0, opacity: 1, locked: false, visible: true };
const rect = (id: string, x: number) =>
  ({ ...base, id, type: 'rectangle', x, y: 0, width: 100, height: 60, fill: '#4a90d9', stroke: '#2c5282', strokeWidth: 2, cornerRadius: 0 }) as unknown as Shape;
const joined = [
  rect('a', 0),
  rect('b', 200),
  { ...DEFAULT_CONNECTOR, ...base, id: 'ab', type: 'connector', x: 50, y: 0, x2: 150, y2: 0, startShapeId: 'a', endShapeId: 'b' } as unknown as Shape,
  { ...base, id: 'g', type: 'group', x: 0, y: 0, childIds: ['a', 'b'] } as unknown as Shape,
];

class VectorDoc extends DrawingDoc {
  readonly vectors = new jsPDF({ unit: 'mm' });
}

async function print(doc = new DrawingDoc(new jsPDF({ unit: 'mm' }))) {
  const content = [{ type: 'embeddedGroup', attrs: { groupId: 'g', groupName: 'Joined' } }];
  await layOut(doc, 'helvetica', {
    options: DEFAULT_PDF_OPTIONS,
    richTextContent: { content: { type: 'doc', content }, version: 1 },
    themeBackground: undefined,
    richTextPages: [{ name: 'P', content: { content: { type: 'doc', content }, version: 1 } }],
    canvasPages: [],
  });
  return doc.images;
}

const page = (id: string, shapes: Shape[]) => ({
  id, name: id, createdAt: 0, modifiedAt: 0,
  shapes: Object.fromEntries(shapes.map((shape) => [shape.id, shape])),
  shapeOrder: ['ab', 'g'],
});

beforeEach(() => {
  drawn.length = 0;
  usePageStore.setState({
    pages: { open: page('open', []), other: page('other', joined) },
    pageOrder: ['open', 'other'],
    activePageId: 'open',
  });
  useDocumentStore.setState({ shapes: {}, shapeOrder: [] });
});

describe('a diagram in the writing, printed', () => {
  it('is there whichever canvas page is open, with the connectors that join its shapes', async () => {
    expect(await print()).toHaveLength(1);
    expect(drawn).toEqual([['ab', 'g']]);
  });

  it('is the size the writing shows it at, so its labels match the text beside them', async () => {
    const [picture] = await print();
    const bounds = getExportBounds(findGroup('g')!, 'selection')!;
    expect(picture!.width).toBeCloseTo((bounds.width + 2 * GROUP_PICTURE_PADDING) * MM_PER_CSS_PX, 6);
  });

  it('is drawn once its icons and file previews are here', async () => {
    steps.length = 0;
    await print(new VectorDoc(new jsPDF({ unit: 'mm' })));
    expect(steps).toEqual(['icons and previews are here', 'drawn']);
  });

  it('is left out once its group is gone', async () => {
    const quiet = vi.spyOn(console, 'warn').mockImplementation(() => {});
    usePageStore.setState((state) => ({ pages: { open: state.pages['open']! }, pageOrder: ['open'] }));
    expect(await print()).toHaveLength(0);
    quiet.mockRestore();
  });
});
