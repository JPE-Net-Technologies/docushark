/**
 * How long a PDF waits for the icons and file previews in its diagrams: once,
 * for all of them. An icon that never came used to hold up each one in turn.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ExportData, ExportOptions } from '../exportUtils';

const h = vi.hoisted(() => ({ limits: [] as number[], took: 0 }));
vi.mock('../exportUtils', async (original) => ({
  ...(await original<typeof import('../exportUtils')>()),
  exportToPng: async (_data: ExportData, options: ExportOptions) => {
    h.limits.push(options.imagesLimitMs!);
    vi.setSystemTime(Date.now() + h.took);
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
  h.limits = [];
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
  h.took = 4000;
  for (let i = 0; i < 4; i++) await renderEmbeddedGroup(pdf, { attrs: { groupId: 'g' } });
  expect(h.limits).toEqual([10_000, 6000, 2000, 0]);
  // The next PDF has its own.
  await renderEmbeddedGroup(newPdf(), { attrs: { groupId: 'g' } });
  expect(h.limits[4]).toBe(10_000);
});
