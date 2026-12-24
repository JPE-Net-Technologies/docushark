/**
 * Canvas content in PDF export: canvas pages embedded as images, and groups
 * embedded in prose.
 */

import type { JSONContent } from '@tiptap/core';
import { PDFDiagramEmbed } from '../../types/PDFExport';
import { equationsReady, exportPixelSize, exportToPng, getExportBounds, type ExportData, type ExportOptions } from '../exportUtils';
import { useDocumentStore } from '../../store/documentStore';
import { isGroup, type GroupShape, type Shape, type ConnectorShape } from '../../shapes/Shape';
import { normalizeAutoColorsForExport } from '../../engine/ContrastResolver';
import { checkPageBreak, newPage, type PDFCanvasPage, type PDFRenderContext } from './context';
import type { BreakAt } from './pager';
import { EQUATIONS } from './fallbackFonts';
import { blobToDataUrl, calculateScaledDimensions, rasterScale } from './images';
import { PDF_STYLE } from './style';
import { drawShapesAsVectors, prepareVectorFonts } from './diagramVectors';
import { isFrame } from '../../shapes/frames';
import { shapeRegistry } from '../../shapes/ShapeRegistry';

/** Room around a diagram's shapes in its picture. */
const DIAGRAM_PADDING = 20;
/** Room around an embedded group, for group labels outside its bounds. */
const GROUP_PADDING = 40;
/** The scale embedded groups have always been placed at. */
const GROUP_BASE_SCALE = 2;

/**
 * Shapes placed in the PDF (DSK-42, DSK-44): the box they fill, as their
 * pixels at `baseScale` have always placed them (96 to the inch, shrunk to
 * fit `maxWidth` by `maxHeight`), and how to draw them there.
 *
 * Drawing is vectors where the document has a jsPDF to draw on: the shapes'
 * own handlers, so their text stays text. Otherwise, or if that fails, a
 * picture with enough pixels for the export's DPI, never fewer than
 * `baseScale` gives. While only measuring nothing is drawn. Null when there's
 * nothing to place.
 */
async function placeShapes(
  ctx: PDFRenderContext,
  exportData: ExportData,
  scope: 'all' | 'selection',
  picture: { baseScale: number; padding: number; background: string; filename: string },
  maxWidth: number,
  maxHeight: number,
): Promise<{ width: number; height: number; draw: (x: number, y: number) => Promise<void> } | null> {
  const bounds = getExportBounds(exportData, scope);
  if (!bounds) return null;
  const laid = exportPixelSize(bounds, picture.padding, picture.baseScale);
  const size = calculateScaledDimensions(laid.width, laid.height, maxWidth, maxHeight);

  /** Wait for the equations the shapes are labelled with; one that doesn't load is drawn as its LaTeX. */
  const waitForEquations = async (): Promise<void> => {
    const { background, padding, filename } = picture;
    const options: ExportOptions = { format: 'png', scope, scale: 1, background, padding, filename };
    if (!(await equationsReady(exportData, options))) ctx.doc.noteLeftOut?.(EQUATIONS);
  };

  const asPicture = async (x: number, y: number): Promise<void> => {
    if (ctx.doc.measuring) return;
    const scale = rasterScale(
      bounds.width + picture.padding * 2,
      bounds.height + picture.padding * 2,
      size.width,
      ctx.imageDpi,
      picture.baseScale,
    );
    const blob = await exportToPng(exportData, {
      format: 'png',
      scope,
      scale,
      background: picture.background,
      padding: picture.padding,
      filename: picture.filename,
    });
    ctx.doc.addImage({
      imageData: await blobToDataUrl(blob),
      format: 'PNG',
      x,
      y,
      width: size.width,
      height: size.height,
      compression: ctx.imageCompression,
    });
  };

  const vectors = ctx.doc.vectors;
  if (!vectors || ctx.doc.measuring) return { ...size, draw: asPicture };
  return {
    ...size,
    draw: async (x, y) => {
      await waitForEquations();
      try {
        const fontFaces = await prepareVectorFonts(vectors, Object.values(exportData.shapes));
        drawShapesAsVectors(
          vectors,
          exportData,
          scope,
          picture.padding,
          picture.background,
          bounds,
          { x, y, ...size },
          fontFaces,
          ctx.imageDpi,
        );
      } catch (error) {
        console.warn('[PDF Export] Diagram could not be drawn as vectors; placing it as a picture', error);
        await asPicture(x, y);
      }
    },
  };
}

/**
 * A canvas page's frames in reading order (top to bottom, then left to
 * right): what "one page per frame" prints, one PDF page each (DSK-238).
 */
export function framesInReadingOrder(shapes: Record<string, Shape>, shapeOrder: readonly string[]): string[] {
  const frames = shapeOrder.filter((id) => isFrame(shapes[id]));
  const top = (id: string) => shapeRegistry.getHandler(shapes[id]!.type).getBounds(shapes[id]!);
  return frames.sort((a, b) => top(a).minY - top(b).minY || top(a).minX - top(b).minX);
}

/** A diagram, centred, below what's already on the page. */
async function placeDiagram(
  ctx: PDFRenderContext,
  embedOptions: PDFDiagramEmbed,
  exportData: ExportData,
  at: BreakAt,
  themeBackground: string | undefined,
): Promise<void> {
  // One page per frame: each frame with what it holds, on a page of its own.
  if (embedOptions.framesAsPages) {
    const frames = framesInReadingOrder(exportData.shapes, exportData.shapeOrder);
    if (frames.length > 0) {
      for (let i = 0; i < frames.length; i++) {
        if (i > 0) newPage(ctx, at);
        await placeScope(ctx, embedOptions, { ...exportData, selectedIds: [frames[i]!] }, 'selection', at, themeBackground);
      }
      return;
    }
  }
  await placeScope(ctx, embedOptions, exportData, 'all', at, themeBackground);
}

/** The shapes `scope` names, centred, below what's already on the page. */
async function placeScope(
  ctx: PDFRenderContext,
  embedOptions: PDFDiagramEmbed,
  exportData: ExportData,
  scope: 'all' | 'selection',
  at: BreakAt,
  themeBackground: string | undefined,
): Promise<void> {
  const background = embedOptions.useThemeBackground && themeBackground ? themeBackground : '#ffffff';
  const footerSpace = ctx.showPageNumbers ? PDF_STYLE.pageNumberFooterHeight : 0;
  const maxHeight = ctx.pageHeight - ctx.marginTop - ctx.marginBottom - footerSpace - 20;
  const picture = await placeShapes(
    ctx,
    exportData,
    scope,
    { baseScale: embedOptions.scale, padding: DIAGRAM_PADDING, background, filename: 'diagram' },
    ctx.contentWidth,
    maxHeight,
  );
  if (!picture) return;

  checkPageBreak(ctx, picture.height + 10, at);

  const x = ctx.marginLeft + (ctx.contentWidth - picture.width) / 2;
  await picture.draw(x, ctx.y);
  ctx.y += picture.height + 10;
}

/**
 * Render all canvas pages as diagrams to PDF.
 * If canvasPages are provided, each page gets its own diagram with a title.
 * Falls back to the legacy single-page behavior using documentStore if no pages provided.
 */
export async function renderAllDiagramPages(
  ctx: PDFRenderContext,
  embedOptions: PDFDiagramEmbed,
  canvasPages?: PDFCanvasPage[],
  themeBackground?: string
): Promise<void> {
  if (canvasPages && canvasPages.length > 0) {
    for (let i = 0; i < canvasPages.length; i++) {
      const page = canvasPages[i]!;
      if (page.shapeOrder.length === 0) continue;

      // Page break before each canvas page (except the first diagram page)
      const at: BreakAt = { kind: 'section', section: 'diagram', index: i };
      if (i > 0) {
        newPage(ctx, at);
      }

      // (Canvas page/tab names are intentionally not printed — pages are
      // separated by the hard page break above, not a per-page title heading.)

      await renderDiagramPageToPdf(ctx, embedOptions, page.shapes, page.shapeOrder, at, themeBackground);
    }
  } else {
    // Legacy: single page from documentStore
    await renderDiagramToPdf(ctx, embedOptions, { kind: 'section', section: 'diagram', index: 0 }, themeBackground);
  }
}

/**
 * Render a single canvas page's shapes as a diagram image in the PDF.
 */
async function renderDiagramPageToPdf(
  ctx: PDFRenderContext,
  embedOptions: PDFDiagramEmbed,
  shapes: Record<string, Shape>,
  shapeOrder: string[],
  at: BreakAt,
  themeBackground?: string
): Promise<void> {
  try {
    if (shapeOrder.length === 0) {
      return;
    }

    const exportData: ExportData = {
      shapes: normalizeAutoColorsForExport(shapes),
      shapeOrder,
      selectedIds: [],
    };

    await placeDiagram(ctx, embedOptions, exportData, at, themeBackground);
  } catch (error) {
    console.error('[PDF Export] Failed to embed diagram page:', error);
  }
}

/**
 * Render the diagram to PDF (legacy single-page path using documentStore).
 */
async function renderDiagramToPdf(
  ctx: PDFRenderContext,
  embedOptions: PDFDiagramEmbed,
  at: BreakAt,
  themeBackground?: string
): Promise<void> {
  try {
    // Get shapes from documentStore
    const { shapes, shapeOrder } = useDocumentStore.getState();

    // Check if there are any shapes to export
    if (shapeOrder.length === 0) {
      return;
    }

    // Prepare export data (normalize AUTO colours → black for paper output)
    const exportData: ExportData = {
      shapes: normalizeAutoColorsForExport(shapes),
      shapeOrder,
      selectedIds: [], // Export all shapes
    };

    await placeDiagram(ctx, embedOptions, exportData, at, themeBackground);
  } catch (error) {
    console.error('[PDF Export] Failed to embed diagram:', error);
  }
}

/**
 * Get all shape IDs within a group (recursive for nested groups).
 *
 * Also includes connectors whose endpoints are both attached to shapes in the
 * group, even if the connector itself isn't listed in `childIds`. Connectors
 * routed between grouped shapes are visually part of the group; without this
 * pass they'd be silently dropped from the embedded-group render and show as
 * gaps against the page background.
 */
function getGroupShapeIds(groupId: string, shapes: Record<string, unknown>): string[] {
  const group = shapes[groupId] as GroupShape | undefined;
  if (!group || !isGroup(group)) return [];

  const ids: string[] = [];
  const collected = new Set<string>();

  const walk = (gid: string): void => {
    const g = shapes[gid] as GroupShape | undefined;
    if (!g || !isGroup(g)) return;
    for (const childId of g.childIds) {
      if (collected.has(childId)) continue;
      ids.push(childId);
      collected.add(childId);
      const child = shapes[childId];
      if (child && isGroup(child as GroupShape)) {
        walk(childId);
      }
    }
  };
  walk(groupId);

  // Sweep connectors whose endpoints both attach to shapes already collected.
  const memberSet = new Set<string>([groupId, ...ids]);
  for (const id in shapes) {
    if (memberSet.has(id)) continue;
    const shape = shapes[id] as Shape | undefined;
    if (!shape || shape.type !== 'connector') continue;
    const conn = shape as ConnectorShape;
    if (
      conn.startShapeId &&
      conn.endShapeId &&
      memberSet.has(conn.startShapeId) &&
      memberSet.has(conn.endShapeId)
    ) {
      ids.push(id);
      memberSet.add(id);
    }
  }

  return ids;
}

/**
 * Render an embedded group node to PDF.
 */
export async function renderEmbeddedGroup(ctx: PDFRenderContext, node: JSONContent): Promise<void> {
  const groupId = node.attrs?.['groupId'] as string | undefined;
  if (!groupId) {
    console.warn('[PDF Export] Embedded group node has no groupId');
    return;
  }

  try {
    // Get shapes from documentStore
    const { shapes, shapeOrder } = useDocumentStore.getState();

    const group = shapes[groupId];
    if (!group || !isGroup(group)) {
      console.warn('[PDF Export] Group not found:', groupId);
      return;
    }

    // Get all shapes within this group (including nested)
    const groupShapeIds = new Set([groupId, ...getGroupShapeIds(groupId, shapes)]);

    // Filter shapes to only include those in this group
    const groupShapes: Record<string, Shape> = {};
    for (const id of groupShapeIds) {
      if (shapes[id]) {
        groupShapes[id] = shapes[id];
      }
    }

    // Order shapes according to shapeOrder (maintain z-order)
    const groupShapeOrder = shapeOrder.filter((id) => groupShapeIds.has(id));

    const exportData: ExportData = {
      shapes: normalizeAutoColorsForExport(groupShapes),
      shapeOrder: groupShapeOrder,
      selectedIds: [groupId],
    };

    // Placed at its pixels at 2x, as always; drawn for the export's DPI (DSK-42).
    const footerSpace = ctx.showPageNumbers ? PDF_STYLE.pageNumberFooterHeight : 0;
    const maxHeight = ctx.pageHeight - ctx.marginTop - ctx.marginBottom - footerSpace - 20;
    const picture = await placeShapes(
      ctx,
      exportData,
      'selection',
      // Larger padding for group labels that may sit outside its bounds.
      { baseScale: GROUP_BASE_SCALE, padding: GROUP_PADDING, background: '#ffffff', filename: 'group' },
      ctx.contentWidth,
      maxHeight,
    );
    if (!picture) return;

    // Check if we need a page break
    checkPageBreak(ctx, picture.height + 10);

    // Centre it
    const x = ctx.marginLeft + (ctx.contentWidth - picture.width) / 2;
    await picture.draw(x, ctx.y);
    ctx.y += picture.height + 8;
  } catch (error) {
    console.error('[PDF Export] Failed to render embedded group:', error);
  }
}
