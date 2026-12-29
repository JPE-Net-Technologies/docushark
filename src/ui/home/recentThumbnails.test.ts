/** A card's preview is drawn once, and kept: what its shapes show has to be there first. */
import { beforeEach, expect, it, vi } from 'vitest';
import type { ExportData, ExportOptions } from '../../utils/exportUtils';

const steps = vi.hoisted(() => [] as string[]);
vi.mock('../../utils/exportUtils', async (original) => ({
  ...(await original<typeof import('../../utils/exportUtils')>()),
  imagesForDrawing: (_data: ExportData, options: ExportOptions) =>
    new Promise<void>((resolve) => setTimeout(() => resolve(void steps.push(`waited, for ${options.imagesWait!.leftMs} ms at most`)))),
  exportToSvg: () => (steps.push('drawn'), '<svg/>'),
}));

import '../../shapes/Rectangle';
import type { Shape } from '../../shapes/Shape';
import { useDocumentRegistry } from '../../store/documentRegistry';
import type { DiagramDocument } from '../../types/Document';
import type { DocumentRecord } from '../../types/DocumentRegistry';
import { getRecentPreview } from './recentThumbnails';

const shape = { id: 'a', type: 'rectangle', x: 0, y: 0, width: 100, height: 50, strokeWidth: 2, rotation: 0, opacity: 1, locked: false, visible: true, label: '=x^2' } as unknown as Shape;
const pageOf = (shapes: Shape[]) =>
  ({ activePageId: 'p', pageOrder: ['p'], pages: { p: { id: 'p', shapes: Object.fromEntries(shapes.map((s) => [s.id, s])), shapeOrder: shapes.map((s) => s.id) } } }) as unknown as DiagramDocument;
const preview = (id: string, content: DiagramDocument) => {
  vi.spyOn(useDocumentRegistry.getState(), 'getDocumentContent').mockReturnValue(content);
  return getRecentPreview({ id, type: 'local', modifiedAt: 1 } as unknown as DocumentRecord, 'light');
};

beforeEach(() => void (steps.length = 0));

it('waits a moment for its equations, icons and file previews, then draws', async () => {
  expect((await preview('drawn', pageOf([shape]))).uri).toContain('svg');
  expect(steps).toEqual(['waited, for 2000 ms at most', 'drawn']);
});

it('has nothing to wait for on an empty page', async () => {
  expect((await preview('empty', pageOf([]))).uri).toBeNull();
  expect(steps).toEqual([]);
});
