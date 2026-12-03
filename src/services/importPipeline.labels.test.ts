/**
 * An import places its connectors' labels on the routes it builds, clear of
 * each other. At the middle of every path, the labels of the Mermaid state
 * example sat on one another in seven places, where transitions run both ways
 * between two states or leave and reach one state together. Real adapter,
 * pipeline, store and router.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import '../shapes/Rectangle';
import '../shapes/Ellipse';
import '../shapes/Group';
import { shapeRegistry } from '../shapes/ShapeRegistry';
import { createLibraryShapeHandler } from '../shapes/library/LibraryShapeHandler';
import { flowchartShapes } from '../shapes/library/flowchartShapes';
import { activityDiagramShapes } from '../shapes/library/activityDiagramShapes';
import { mermaidAdapter } from '../shapes/import/adapters/mermaidAdapter';
import { applyImportResult, IMPORT_CHUNK_SIZE } from './importPipeline';
import { useDocumentStore } from '../store/documentStore';
import { getPointAlongPath, resolveConnectorPoints } from '../shapes/Connector';
import { measureFontText } from '../shapes/label/fontMeasure';
import { Box } from '../math/Box';
import { DEFAULT_RECTANGLE, type ConnectorShape, type Shape } from '../shapes/Shape';
import type { ImportContext } from './FileImportService';

for (const d of [...flowchartShapes, ...activityDiagramShapes]) {
  if (!shapeRegistry.hasHandler(d.type)) shapeRegistry.register(d.type, createLibraryShapeHandler(d), d.metadata);
}

const ctx: ImportContext = {
  engine: {
    camera: { screenToWorld: (p) => p, getViewportCenter: () => ({ x: 0, y: 0 }) as never, zoomToFit: vi.fn() },
    spatialIndex: { insert: vi.fn() },
    requestRender: vi.fn(),
  },
};

const fixture = (name: string) =>
  readFileSync(resolve(process.cwd(), 'src/shapes/import/adapters/__fixtures__', name), 'utf8');

/** Import `src` onto an empty page (with `extra` shapes); the connectors' label boxes as drawn. */
async function importLabels(src: string, extra: Shape[] = []): Promise<Array<{ label: string; box: Box; at: number | undefined }>> {
  const result = await mermaidAdapter.import(src);
  await applyImportResult('mermaid', { ...result, shapes: [...result.shapes, ...extra] }, ctx);
  const connectors = Object.values(useDocumentStore.getState().shapes).filter(
    (s): s is ConnectorShape => s.type === 'connector' && !!(s as ConnectorShape).label,
  );
  return connectors.map((c) => {
    const { point } = getPointAlongPath(resolveConnectorPoints(c), c.labelPosition ?? 0.5);
    const half = measureFontText(c.label!, '12px sans-serif') / 2 + 6;
    return { label: c.label!, box: new Box(point.x - half, point.y - 10, point.x + half, point.y + 10), at: c.labelPosition };
  });
}

const overlapping = (labels: Array<{ label: string; box: Box }>) => {
  const pairs: string[] = [];
  for (let i = 0; i < labels.length; i++)
    for (let j = i + 1; j < labels.length; j++)
      if (labels[i]!.box.intersectsStrict(labels[j]!.box)) pairs.push(`${labels[i]!.label} / ${labels[j]!.label}`);
  return pairs;
};

beforeEach(() => {
  useDocumentStore.getState().loadSnapshot({ shapes: {}, shapeOrder: [], version: 1 });
});

describe('imported labels', () => {
  it('sit clear of one another on the state example', async () => {
    const labels = await importLabels(fixture('example-state.mermaid'));
    expect(labels).toHaveLength(12);
    expect(overlapping(labels)).toEqual([]);
  });

  it('sit clear of one another on a flowchart whose edges run both ways', async () => {
    const labels = await importLabels(`flowchart TB
      A[Draft] -->|submit| B[Review]
      B -->|request changes| A
      B -->|approve| C[Published]
      B -->|reject| D[Archived]
      C -->|unpublish| B
      D -->|restore| A`);
    expect(overlapping(labels)).toEqual([]);
  });

  it('sit clear of one another in an import large enough to go in chunks', async () => {
    const far = Array.from({ length: IMPORT_CHUNK_SIZE }, (_, i) => ({
      ...DEFAULT_RECTANGLE, id: `far-${i}`, type: 'rectangle', x: 20_000 + (i % 20) * 200, y: Math.floor(i / 20) * 200, width: 100, height: 60,
    }) as Shape);
    const labels = await importLabels(fixture('example-state.mermaid'), far);
    expect(labels).toHaveLength(12);
    expect(overlapping(labels)).toEqual([]);
  });

  it('stay at the middle where nothing is in the way', async () => {
    const labels = await importLabels(fixture('example-pipeline.mermaid'));
    expect(labels.length).toBeGreaterThan(0);
    expect(labels.every((l) => l.at === undefined)).toBe(true);
  });

  it('keep a place the importer gave them', async () => {
    const shapes = (await mermaidAdapter.import('flowchart TB\n  A -->|one| B\n  B -->|two| A')).shapes.map((s) =>
      s.type === 'connector' ? ({ ...s, labelPosition: 0.5 } as Shape) : s,
    );
    await applyImportResult('mermaid', { shapes }, ctx);
    const connectors = Object.values(useDocumentStore.getState().shapes).filter((s) => s.type === 'connector') as ConnectorShape[];
    expect(connectors.map((c) => c.labelPosition)).toEqual([0.5, 0.5]);
  });
});
