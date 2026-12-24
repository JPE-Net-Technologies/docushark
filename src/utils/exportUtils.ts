/**
 * Export utilities for PNG and SVG export.
 */

import { Box } from '../math/Box';
import { Shape, GroupShape, DEFAULT_GROUP, isGroup } from '../shapes/Shape';
import { withFrameContents } from '../shapes/frames';
import { shapeRegistry } from '../shapes/ShapeRegistry';
import { ContrastCache, normalizeAutoColorsForExport, preResolveAutoColors } from '../engine/ContrastResolver';
import { setRenderContext, type RenderContext } from '../engine/RenderContext';
import { calculateCombinedBounds } from '../shapes/utils/bounds';
import { collectConnectorLabelGapBoxes } from '../shapes/Connector';
import { groupHandler } from '../shapes/Group';
import { withPathRecording } from '../shapes/path/RecordedPath';
import { svgCanvasContext } from './svgExport/svgCanvas';
import { fontsOf } from '../fonts/canvasFont';
import { fontsReady } from '../fonts/fontLoader';
import { whenEquationsReady } from './equationLabel';
import { isLatexText } from './textUtils';
import { imagesArrive, missingFrom, type ImagesWait, type MissingImage } from './drawnImages';
import type { GroupLabelPosition } from '../shapes/GroupStyles';

/**
 * Export options for PNG and SVG export.
 */
export interface ExportOptions {
  /** Export format */
  format: 'png' | 'svg';
  /** Export scope */
  scope: 'all' | 'selection';
  /** Scale factor for PNG (1, 2, 3) */
  scale: number;
  /** Background color or null for transparent */
  background: string | null;
  /** Padding around content in pixels */
  padding: number;
  /** Output filename */
  filename: string;
  /** Flatten groups on export (render children individually, no group container). Default: false */
  flattenGroups?: boolean;
  /** Include whiteboard notes in export. Default: false */
  includeWhiteboard?: boolean;
  /**
   * How to resolve "Automatic" (AUTO) shape colours on export. `'auto'` (default)
   * picks dark/light ink from the background luminance; `'black'` / `'white'`
   * force the ink — useful on a transparent background where the surface is
   * unknown. Default: 'auto'.
   */
  autoInk?: 'auto' | 'black' | 'white';
  /** How long to wait for icons and file previews that aren't loaded yet. Default: 5 seconds. */
  imagesWait?: ImagesWait;
  /** Told which icons and file previews the picture went without. */
  onImagesMissing?: (images: MissingImage[]) => void;
}

/**
 * Data needed for export operations.
 */
export interface ExportData {
  /** All shapes in the document */
  shapes: Record<string, Shape>;
  /** Shape order (z-order) */
  shapeOrder: string[];
  /** Selected shape IDs (for selection export) */
  selectedIds: string[];
}

/**
 * Get the shapes to export based on scope.
 *
 * For selection export, handles groups intelligently:
 * - If a group is explicitly selected, export the entire group (container + children)
 * - If only some children of a group are selected (partial selection),
 *   export just those children without the group container
 * - This prevents exporting invisible group backgrounds for partial selections
 */
function getShapesToExport(data: ExportData, scope: 'all' | 'selection'): Shape[] {
  if (scope === 'selection' && data.selectedIds.length > 0) {
    const selectedIds = withExportedFrameContents(data);
    const selectedSet = new Set(selectedIds);
    const result: Shape[] = [];
    const handled = new Set<string>();

    for (const id of selectedIds) {
      if (handled.has(id)) continue;
      const shape = data.shapes[id];
      if (!shape || !shape.visible) continue;

      if (isGroup(shape)) {
        // Group is explicitly selected — include it (render will draw children)
        result.push(shape);
        handled.add(id);
        // Mark children as handled so they aren't double-exported
        for (const childId of shape.childIds) {
          handled.add(childId);
        }
      } else {
        // Check if this shape is a child of a group that is NOT selected
        const parentGroup = findParentGroup(shape, data.shapes);
        if (parentGroup && !selectedSet.has(parentGroup.id)) {
          // Partial selection — export the child individually
          result.push(shape);
        } else {
          // Either top-level shape or parent group is also selected
          // If parent group is selected, it's already handled above
          if (!parentGroup || !selectedSet.has(parentGroup.id)) {
            result.push(shape);
          }
        }
        handled.add(id);
      }
    }

    return result;
  }

  // All shapes in z-order
  return data.shapeOrder
    .map((id) => data.shapes[id])
    .filter((s): s is Shape => s !== undefined && s.visible);
}

/**
 * The selection to export: a frame in it brings what lies inside it (DSK-238),
 * as it does when moved, so exporting a frame exports the frame and its
 * contents. With a frame, they go in stacking order, the frame behind what it
 * holds; any other selection is as it was.
 */
function withExportedFrameContents(data: ExportData): string[] {
  const widened = withFrameContents(data.selectedIds, data.shapes, data.shapeOrder);
  if (widened.length === data.selectedIds.length) return data.selectedIds;
  const rank = new Map(data.shapeOrder.map((id, i) => [id, i]));
  return widened.sort((a, b) => (rank.get(a) ?? Infinity) - (rank.get(b) ?? Infinity));
}

/**
 * Find the parent group of a shape, if any.
 */
function findParentGroup(
  shape: Shape,
  allShapes: Record<string, Shape>
): GroupShape | null {
  for (const candidate of Object.values(allShapes)) {
    if (candidate && isGroup(candidate)) {
      if (candidate.childIds.includes(shape.id)) {
        return candidate;
      }
    }
  }
  return null;
}

/**
 * Estimate label bounds expansion based on label position.
 * Returns the additional padding needed on each side [top, right, bottom, left].
 */
function estimateLabelExpansion(
  labelPosition: GroupLabelPosition,
  fontSize: number
): [number, number, number, number] {
  // Estimate label height (fontSize + some padding for text metrics)
  const labelHeight = fontSize * 1.5;
  // Estimate approximate label width (varies by text, use generous estimate)
  const labelWidth = 200;

  switch (labelPosition) {
    case 'top':
    case 'top-left':
    case 'top-right':
      return [labelHeight + 8, 0, 0, 0]; // Top expansion
    case 'bottom':
    case 'bottom-left':
    case 'bottom-right':
      return [0, 0, labelHeight + 8, 0]; // Bottom expansion
    case 'left':
      return [0, 0, 0, labelWidth]; // Left expansion
    case 'right':
      return [0, labelWidth, 0, 0]; // Right expansion
    case 'center':
    default:
      return [0, 0, 0, 0]; // No expansion needed
  }
}

/** The visible shapes a group holds, through the groups inside it, from the export's own shapes. */
function leavesOf(group: GroupShape, data: ExportData): Shape[] {
  const leaves: Shape[] = [];
  for (const id of group.childIds) {
    const child = data.shapes[id];
    if (!child || !child.visible) continue;
    if (isGroup(child)) leaves.push(...leavesOf(child, data));
    else leaves.push(child);
  }
  return leaves;
}

/**
 * Calculate the bounds for export.
 */
export function getExportBounds(data: ExportData, scope: 'all' | 'selection'): Box | null {
  const shapes = getShapesToExport(data, scope);
  if (shapes.length === 0) return null;

  // For groups, we need to include children in bounds calculation
  const allShapes: Shape[] = [];
  // Groups that draw beyond their children: a background (its padding) or a label.
  const groupsDrawingMore: GroupShape[] = [];

  const addShapeAndChildren = (shape: Shape) => {
    if (isGroup(shape)) {
      if (shape.label || shape.showBackground) {
        groupsDrawingMore.push(shape);
      }
      for (const childId of shape.childIds) {
        const child = data.shapes[childId];
        if (child && child.visible) {
          addShapeAndChildren(child);
        }
      }
    } else {
      allShapes.push(shape);
    }
  };

  for (const shape of shapes) {
    addShapeAndChildren(shape);
  }

  let bounds = calculateCombinedBounds(allShapes);
  if (!bounds) return null;

  // Text a shape draws outside its box: a time event's expression, a pin's name.
  for (const shape of allShapes) {
    const outside = shapeRegistry.getHandler(shape.type).getOutsideTextBounds?.(shape);
    if (outside) bounds = bounds.union(outside);
  }

  // Each such group as it draws: its children's box, its padding, and its label
  // beside that. Each group's own box joins the frame; growing the whole frame
  // per group gave a diagram of many groups a margin per group.
  for (const group of groupsDrawingMore) {
    const own = calculateCombinedBounds(leavesOf(group, data));
    if (!own) continue;
    let box = own.expand(group.backgroundPadding ?? DEFAULT_GROUP.backgroundPadding);
    if (group.label) {
      const labelPosition = group.labelPosition ?? DEFAULT_GROUP.labelPosition;
      const fontSize = group.labelFontSize ?? DEFAULT_GROUP.labelFontSize;
      const [top, right, bottom, left] = estimateLabelExpansion(labelPosition, fontSize);
      box = new Box(box.minX - left, box.minY - top, box.maxX + right, box.maxY + bottom);
    }
    bounds = bounds.union(box);
  }

  return bounds;
}

// ============ PNG Export ============

/**
 * Clean up canvas resources to free memory.
 * This is especially important for large exports.
 */
function cleanupCanvas(canvas: HTMLCanvasElement): void {
  // Clear canvas content
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
  }

  // Set dimensions to 0 to release memory
  canvas.width = 0;
  canvas.height = 0;

  // Remove from DOM if attached (shouldn't be, but defensive)
  if (canvas.parentNode) {
    canvas.parentNode.removeChild(canvas);
  }
}

/**
 * The pixel size of a PNG export of `bounds`: the shapes plus their padding,
 * at `scale`. The PDF lays a diagram out from this without drawing it (DSK-42).
 */
export function exportPixelSize(bounds: Box, padding: number, scale: number): { width: number; height: number } {
  return {
    width: Math.ceil((bounds.width + padding * 2) * scale),
    height: Math.ceil((bounds.height + padding * 2) * scale),
  };
}

/** Whether any text in `value`, however deep, may be an equation. */
function mayHoldEquation(value: unknown): boolean {
  if (typeof value === 'string') return isLatexText(value);
  return typeof value === 'object' && value !== null && Object.values(value).some(mayHoldEquation);
}

/**
 * Wait for the equations the export's shapes are labelled with, as `fontsReady`
 * does for fonts: an export draws once, and one that isn't ready is drawn as
 * its source. Drawing is what asks for them, each in the colour it will have,
 * so this draws the export out of sight. Returns whether they're all ready
 * (`limitMs` is how long it waits).
 */
export async function equationsReady(data: ExportData, options: ExportOptions, limitMs?: number): Promise<boolean> {
  if (!mayHoldEquation(data.shapes)) return true;
  const bounds = getExportBounds(data, options.scope);
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 1;
  const ctx = canvas.getContext('2d');
  if (!bounds || !ctx) return true;
  return whenEquationsReady(() => {
    ctx.save();
    drawExport(ctx, data, options, bounds, { width: 0, height: 0 });
    ctx.restore();
  }, limitMs);
}

/**
 * Export shapes to PNG.
 */
export async function exportToPng(
  data: ExportData,
  options: ExportOptions
): Promise<Blob> {
  const bounds = getExportBounds(data, options.scope);
  if (!bounds) {
    throw new Error('No shapes to export');
  }

  const { scale, padding } = options;

  // Calculate canvas size
  const { width, height } = exportPixelSize(bounds, padding, scale);

  // Create offscreen canvas
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;

  const ctx = canvas.getContext('2d');
  if (!ctx) {
    cleanupCanvas(canvas);
    throw new Error('Could not get canvas context');
  }

  try {
    // Text draws only in fonts that have arrived (DSK-246): wait for the ones
    // these shapes use, or the image would hold their fallbacks.
    await fontsReady(fontsOf(Object.values(data.shapes)));
    await equationsReady(data, options);

    const extent = { width: width / scale, height: height / scale };
    const draw = () => {
      ctx.setTransform(scale, 0, 0, scale, 0, 0);
      ctx.clearRect(0, 0, extent.width, extent.height);
      drawExport(ctx, data, options, bounds, extent);
    };
    let missing = missingFrom(draw);
    // If any icon or preview it shows wasn't here yet, wait for it, and draw again.
    if (missing.some((image) => image.loading())) {
      await imagesArrive(missing, options.imagesWait);
      missing = missingFrom(draw);
    }
    options.onImagesMissing?.(missing);

    // Convert to blob and cleanup
    return await new Promise((resolve, reject) => {
      canvas.toBlob(
        (blob) => {
          // Clean up canvas resources after blob is created
          cleanupCanvas(canvas);

          if (blob) {
            resolve(blob);
          } else {
            reject(new Error('Failed to create PNG blob'));
          }
        },
        'image/png',
        1.0
      );
    });
  } catch (error) {
    // Ensure cleanup on any error during rendering
    cleanupCanvas(canvas);
    throw error;
  }
}

/**
 * Draw an export's shapes onto `ctx` (DSK-44): the background, every shape
 * through its own handler in z-order, then the deferred overlays (connector
 * labels). `exportToPng` draws on a canvas, and the PDF on jsPDF's context
 * through an adapter, so both show what the canvas shows.
 *
 * `ctx` is already scaled to the output. The drawing is in export units: the
 * shapes' `bounds`, `options.padding` on every side, and the background fills
 * `extent` from the origin.
 */
export function drawExport(
  ctx: CanvasRenderingContext2D,
  data: ExportData,
  options: ExportOptions,
  bounds: Box,
  extent: { width: number; height: number },
): void {
  const { padding, background } = options;

  // Fill background
  if (background) {
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, extent.width, extent.height);
  }

  // Translate to account for bounds offset and padding
  ctx.translate(padding - bounds.minX, padding - bounds.minY);

  // Resolve AUTO ("Automatic") colours to concrete ones before rendering.
  // The canvas handlers set ctx.fillStyle/strokeStyle directly, and an
  // unresolved `'auto'` is an invalid colour the canvas silently ignores —
  // which is why AUTO labels (default `labelColor: 'auto'`) rendered blank.
  const resolvedData: ExportData = { ...data, shapes: resolveAutoColorsForExport(data, options) };

  // Get shapes to render
  const shapes = getShapesToExport(resolvedData, options.scope);

  // Publish a render context so connectors clip their endpoints and break
  // their lines at every connector label box — and so the deferred label
  // overlay runs at all — exactly as the on-canvas renderer does (JP-353).
  const exportContext = {
    shapes: resolvedData.shapes,
    shapeOrder: Object.keys(resolvedData.shapes),
    pageBackground: background ?? '#ffffff',
    contrastCache: new ContrastCache(),
  };
  setRenderContext(exportContext);
  try {
    (exportContext as RenderContext).connectorLabelGapBoxes = collectConnectorLabelGapBoxes(
      ctx,
      resolvedData.shapes
    );

    // Pass 1: render bodies in z-order, collecting deferred overlays
    // (connector labels) so they can be drawn on top afterwards.
    const overlays: Shape[] = [];
    for (const shape of shapes) {
      renderShapeForExport(ctx, shape, resolvedData.shapes, 1, options.flattenGroups, overlays);
    }

    // Pass 2: deferred overlays (connector labels) on top of all bodies.
    // Without this, connector labels are missing from PNG export entirely.
    for (const shape of overlays) {
      const handler = shapeRegistry.getHandler(shape.type);
      if (handler.renderOverlay) {
        ctx.save();
        handler.renderOverlay(ctx, shape);
        ctx.restore();
      }
    }
  } finally {
    setRenderContext(null);
  }
}

/**
 * Wait for the icons and previews a drawing shows, for one that can't be wiped
 * and drawn again (the PDF, an SVG): they're asked for by drawing it out of sight.
 */
export async function imagesForDrawing(data: ExportData, options: ExportOptions, bounds: Box): Promise<void> {
  const ctx = document.createElement('canvas').getContext('2d');
  if (!ctx) return;
  const missing = missingFrom(() => drawExport(ctx, data, options, bounds, { width: bounds.width, height: bounds.height }));
  await imagesArrive(missing, options.imagesWait);
}

/**
 * Render a shape for export (handles groups recursively).
 */
function renderShapeForExport(
  ctx: CanvasRenderingContext2D,
  shape: Shape,
  allShapes: Record<string, Shape>,
  parentOpacity: number,
  flattenGroups?: boolean,
  overlays?: Shape[]
): void {
  if (!shape.visible) return;

  const effectiveOpacity = shape.opacity * parentOpacity;

  if (isGroup(shape)) {
    if (!flattenGroups) {
      // 1. Render group background/border first
      ctx.save();
      ctx.globalAlpha = effectiveOpacity;
      groupHandler.render(ctx, shape);
      ctx.restore();
    }

    // 2. Render children with inherited opacity
    for (const childId of shape.childIds) {
      const child = allShapes[childId];
      if (child) {
        renderShapeForExport(ctx, child, allShapes, effectiveOpacity, flattenGroups, overlays);
      }
    }

    if (!flattenGroups) {
      // 3. Render group label on top
      ctx.save();
      groupHandler.renderLabel(ctx, shape, effectiveOpacity);
      ctx.restore();
    }
  } else {
    ctx.save();
    ctx.globalAlpha = effectiveOpacity;
    // A type this build doesn't know gets the registry's stand-in (DSK-235).
    const handler = shapeRegistry.getHandler(shape.type);
    handler.render(ctx, shape);
    ctx.restore();
    // Defer overlay-capable shapes (e.g. connector labels) to a top pass so
    // they are not buried — and so they appear in PNG export at all (JP-353).
    if (overlays && handler.renderOverlay) overlays.push(shape);
  }
}

// ============ SVG Export ============

/**
 * Choose a concrete ink for AUTO ("Automatic") colours given the export
 * background: dark ink on a light surface, light ink on a dark one. A
 * transparent (null) background is assumed to sit on a light surface.
 */
export function inkForBackground(background: string | null): string {
  if (!background) return '#000000';
  const hex = background.trim().replace(/^#/, '');
  const full =
    hex.length === 3
      ? hex
          .split('')
          .map((c) => c + c)
          .join('')
      : hex;
  if (full.length < 6) return '#000000'; // non-hex (named colour / rgba) → assume light
  const r = parseInt(full.slice(0, 2), 16);
  const g = parseInt(full.slice(2, 4), 16);
  const b = parseInt(full.slice(4, 6), 16);
  // Perceived luminance (sRGB-weighted), 0..1.
  const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return luminance < 0.5 ? '#ffffff' : '#000000';
}

/**
 * The concrete ink that AUTO ("Automatic") colours resolve to for an export,
 * honoring an explicit `autoInk` override (`'black'`/`'white'`) and otherwise
 * picking by background luminance.
 */
export function resolveExportInk(options: ExportOptions): string {
  if (options.autoInk === 'black') return '#000000';
  if (options.autoInk === 'white') return '#ffffff';
  return inkForBackground(options.background);
}

/**
 * Resolve AUTO ("Automatic") colours on every shape for a static export, since
 * neither the SVG string builder nor the offscreen-canvas PNG render runs the
 * live Renderer's contrast pass. Two stages, matching what the editor does:
 *   1. `preResolveAutoColors` — per-shape contrast for normal shapes, so an AUTO
 *      label/fill/stroke contrasts the surface it sits on (e.g. white label on a
 *      dark node) rather than collapsing to a flat ink.
 *   2. `normalizeAutoColorsForExport` — flat ink for anything still AUTO, namely
 *      connectors and groups (which resolve AUTO themselves at live render time
 *      and so are skipped by stage 1).
 * For a transparent background there's no surface to contrast against, so the
 * chosen ink's opposite is used as the notional page colour.
 */
function resolveAutoColorsForExport(data: ExportData, options: ExportOptions): Record<string, Shape> {
  const ink = resolveExportInk(options);
  const pageBackground = options.background ?? (ink === '#ffffff' ? '#000000' : '#ffffff');
  const contrasted = preResolveAutoColors(data.shapes, data.shapeOrder, pageBackground);
  return normalizeAutoColorsForExport(contrasted, ink);
}

/**
 * Export shapes as an SVG (DSK-44): drawn by the shapes' own handlers, as the
 * canvas, the PNG and the PDF are, through a canvas context that writes SVG.
 * It draws at once: await `equationsReady` first.
 */
export function exportToSvg(data: ExportData, options: ExportOptions): string {
  const bounds = getExportBounds(data, options.scope);
  if (!bounds) {
    throw new Error('No shapes to export');
  }

  const width = bounds.width + options.padding * 2;
  const height = bounds.height + options.padding * 2;

  const ctx = svgCanvasContext();
  withPathRecording(() => drawExport(ctx, data, options, bounds, { width, height }));
  const { defs, body } = ctx.svg();

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
${defs ? `<defs>${defs}</defs>\n` : ''}${body}
</svg>`;
}
