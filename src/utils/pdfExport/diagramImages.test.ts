/**
 * How long a PDF waits for the icons and file previews in its diagrams: once,
 * for all of them. An icon that never came used to hold up each one in turn.
 * Drawing takes none of that time: a slow PDF used to run out of it with its
 * icons still on their way.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ExportData, ExportOptions } from '../exportUtils';

const h = vi.hoisted(() => ({ limits: [] as number[], waits: 0, draws: 0 }));
vi.mock('../exportUtils', async (original) => ({
  ...(await original<typeof import('../exportUtils')>()),
  exportToPng: async (_data: ExportData, options: ExportOptions) => {
    h.limits.push(options.imagesWait!.leftMs);
    options.imagesWait!.leftMs -= h.waits;
    vi.setSystemTime(Date.now() + h.waits + h.draws);
    return new Blob(['png']);
  },
}));

import '../../shapes/Rectangle';
import '../../shapes/Group';
import { useDocumentStore } from '../../store/documentStore';
import type { Shape } from '../../shapes/Shape';
import { renderEmbeddedGroup } from './canvas';
import type { PDFRenderContext } from './context';

const newPdf = () =>
  ({
    doc: { measuring: false, addImage: vi.fn() },
    y: 10,
    pageHeight: 297,
    contentWidth: 170,
    marginLeft: 20,
    marginTop: 20,
    marginBottom: 20,
    imageDpi: 150,
    path: [],
    blocks: [],
    following: [],
    pager: {},
  }) as unknown as PDFRenderContext;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  Object.assign(h, { limits: [], waits: 0, draws: 0 });
  const base = { rotation: 0, opacity: 1, locked: false, visible: true, x: 0, y: 0 };
  useDocumentStore.setState({
    shapes: {
      a: { ...base, id: 'a', type: 'rectangle', width: 100, height: 50, strokeWidth: 2 },
      g: { ...base, id: 'g', type: 'group', childIds: ['a'] },
    } as unknown as Record<string, Shape>,
    shapeOrder: ['g'],
  });
});
afterEach(() => vi.useRealTimers());

it('is one wait for the whole document, not one for each diagram', async () => {
  const pdf = newPdf();
  h.waits = 4000;
  for (let i = 0; i < 3; i++) await renderEmbeddedGroup(pdf, { attrs: { groupId: 'g' } });
  expect(h.limits).toEqual([10_000, 6000, 2000]);
  // The next PDF has its own.
  await renderEmbeddedGroup(newPdf(), { attrs: { groupId: 'g' } });
  expect(h.limits[3]).toBe(10_000);
});

it('is only waiting, not the time the diagrams take to draw', async () => {
  const pdf = newPdf();
  h.draws = 9000;
  for (let i = 0; i < 3; i++) await renderEmbeddedGroup(pdf, { attrs: { groupId: 'g' } });
  expect(h.limits).toEqual([10_000, 10_000, 10_000]);
});
